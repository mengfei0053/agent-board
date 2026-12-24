import { rmSync } from "node:fs";
import { join } from "node:path";
import { logsDir } from "./db.js";
import { requireEnabledAgent, validateGrokOptions } from "./grokBot.js";
import { customAlphabet, nanoid } from "nanoid";
import { recordUsage } from "./usageStats.js";
import type { RunnerUsage } from "./usageRecord.js";
import {
  appendLog,
  deleteTasks,
  getDefaultWorkspaceId,
  getTask,
  getWorkspace,
  listTasks,
  listWorkspaces,
  logLineCount,
  readLogTail as storeReadLogTail,
  removeLog,
  clearTaskLogs,
  saveTaskDurable,
  setTasksDeletedListener,
  truncateLogLine,
  upsertTask,
} from "./store.js";
import { publish } from "./bus.js";
import { runners } from "./runners/index.js";
import { AGY_UNCERTAIN, AGY_UNDELIVERED } from "./runners/agy.js";
import type { AgentKind, BoardLane, CreateTaskInput, SideJob, Task, TaskAttachment, TaskStatus, Workspace } from "./types.js";
import { resolveDefaultModel } from "./runners/resolveDefaultModel.js";
import { getAgentDefault } from "./agentDefaults.js";
import { applyWorkspaceToPrompt } from "./workspaceApply.js";
import type { RunnerDiagnostics, RunnerHandle } from "./runners/types.js";
import {
  appendSteerToPrompt,
  encodeStreamLogLine,
  extractFinalOutput,
  extractOutputsByIteration,
  extractPromptsByIteration,
  extractTextFromEventLine,
  latestOutputText,
  mergeOutputTurns,
  mergePromptTurns,
  summarizeOutput,
  upsertOutputTurn,
  upsertPromptTurn,
} from "./extractOutput.js";
import {
  finalizeRunningSideJobs,
  mergeSideJobs,
  sideJobsFromLogLine,
} from "./sideJobs.js";
import {
  appendAttachmentsToPrompt,
  expandUploadUrlsInPrompt,
  removeUploadsIfUnreferenced,
  stripImageMarkdown,
} from "./uploads.js";
import { resolveAllowedDirectory } from "./paths.js";
import { isSshPath, validateTaskDirectory } from "./sshWorkspace.js";
import { projectRunner } from "./runners/localSsh.js";
import { HttpError } from "./httpError.js";
import { ArchivedReadonlyError } from "./taskErrors.js";
import { buildHandoffPrompt } from "./taskHandoff.js";
import { notifyTaskTransition } from "./notifications.js";
import {
  addOwnedWorktree,
  cleanupOwnedWorktree,
  getGitWorktreeEligibility,
  type OwnedWorktreeCleanup,
  type WorktreeCleanupWarning,
} from "./gitWorktree.js";
import { assertTextLimit, BOARD_FIELD_CHARS, MAX_MODEL_CHARS, MAX_PROMPT_CHARS, MAX_TITLE_CHARS } from "./limits.js";

const handles = new Map<string, RunnerHandle>();
/** A stopped or terminal runner may still be exiting when another Agent takes over. */
const exitingRunners = new Map<string, Promise<void>>();

function trackRunnerExit(id: string, handle: RunnerHandle | undefined) {
  if (!handle?.settled) return;
  const previous = exitingRunners.get(id);
  const exit = Promise.all([previous, handle.settled]).then(() => {
    if (exitingRunners.get(id) === exit) exitingRunners.delete(id);
  });
  void exit.catch(() => {}); // A rejected exit is not confirmation that the runner quit.
  exitingRunners.set(id, exit);
}

/** Guard manual starts/continues if an AGY interruption times out before exit. */
const agyExiting = new Map<string, Promise<void>>();
/** Serializes start/move/stop/continue for one task across awaits. */
const taskOpTail = new Map<string, Promise<unknown>>();
let draining = false;

export function isDraining(): boolean {
  return draining;
}

export function beginDraining(): void {
  draining = true;
}

function withTaskLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = taskOpTail.get(id) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  taskOpTail.set(
    id,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}
/** Coalesce rapid output/sideJob patches so stop/SSE stay responsive. */
type PendingPatch = { runId: number; partial: Partial<Task> };
const pendingPatch = new Map<string, PendingPatch>();
const patchTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Bumped on start/continue/stop/move/natural end so a delayed patch cannot cross runs. */
const taskRunIds = new Map<string, number>();
const steeredOutputPrefix = new Map<
  string,
  { runId: number; iteration: number; prefix: string }
>();

function currentRunId(id: string): number {
  return taskRunIds.get(id) ?? 0;
}

function bumpRun(id: string): number {
  const next = currentRunId(id) + 1;
  taskRunIds.set(id, next);
  steeredOutputPrefix.delete(id);
  return next;
}

/** Take and disarm any deferred output/sideJob patch for this task. */
function takePendingPatch(id: string): PendingPatch | undefined {
  const timer = patchTimers.get(id);
  if (timer) clearTimeout(timer);
  patchTimers.delete(id);
  const partial = pendingPatch.get(id);
  pendingPatch.delete(id);
  return partial;
}

/**
 * Drop a deferred patch without writing. Used when the task is leaving the store
 * so a later timer cannot patch() a missing id or overwrite a reused one.
 */
function cancelPendingPatch(id: string): void {
  takePendingPatch(id);
}

function flushPendingPatch(id: string) {
  const pending = takePendingPatch(id);
  if (!pending || Object.keys(pending.partial).length === 0) return;
  // This runs from a timer, outside the request that deleted the task.
  // Missing ids are a no-op here. patch() itself still throws, so start/stop/move
  // do not swallow a real "task missing" bug.
  if (!getTask(id)) return;
  if (pending.runId !== currentRunId(id)) return;
  patch(id, pending.partial);
}

function schedulePatch(id: string, partial: Partial<Task>, immediate = false) {
  const runId = currentRunId(id);
  const cur = pendingPatch.get(id);
  const base = cur && cur.runId === runId ? cur.partial : {};
  if (cur && cur.runId !== runId) takePendingPatch(id);
  pendingPatch.set(id, { runId, partial: { ...base, ...partial } });
  if (immediate) {
    flushPendingPatch(id);
    return;
  }
  if (patchTimers.has(id)) return;
  patchTimers.set(
    id,
    setTimeout(() => flushPendingPatch(id), 200),
  );
}


function now() {
  return new Date().toISOString();
}

function writeLog(id: string, line: string, source?: "stdout" | "stderr") {
  // Tag child streams so reload can tell stdout from stderr. Board lines stay raw.
  const stored =
    source === "stdout" || source === "stderr" ? encodeStreamLogLine(source, line) : line;
  appendLog(id, stored);
  const at = now();
  const cur = getTask(id);
  // After terminal status, keep logs in DB but do not flood SSE/UI with upserts.
  const terminal = cur && ["stopped", "succeeded", "failed", "archived"].includes(cur.status);
  if (!terminal) {
    // Never push multi-MB agent_end dumps over SSE — UI freezes.
    publish({ type: "task_log", taskId: id, line: truncateLogLine(stored), at });
  }
  if (!cur || terminal) return;
  // stderr is diagnostics only. It must not become task output or side jobs.
  if (source === "stderr") return;

  const patchPartial: Partial<Task> = {};
  const piece = extractTextFromEventLine(line);
  if (piece) {
    const iter = cur.iteration ?? 1;
    const steerState = steeredOutputPrefix.get(id);
    const activePrefix =
      steerState && steerState.runId === currentRunId(id) && steerState.iteration === iter
        ? steerState.prefix
        : "";
    const fullText = activePrefix ? `${activePrefix}\n\n---\n\n${piece}` : piece;
    const prevTurn = cur.outputs?.find((o) => o.iteration === iter);
    if (!prevTurn || prevTurn.text !== fullText) {
      const pending = pendingPatch.get(id);
      const baseOutputs =
        (pending && pending.runId === currentRunId(id) ? pending.partial.outputs : undefined) ||
        cur.outputs;
      const outputs = upsertOutputTurn(baseOutputs, { iteration: iter, text: fullText, at });
      const latest = latestOutputText(outputs);
      patchPartial.output = latest;
      patchPartial.outputs = outputs;
      patchPartial.summary = summarizeOutput(latest);
    }
  }
  try {
    const pendingSides = pendingPatch.get(id);
    const baseSides =
      (pendingSides && pendingSides.runId === currentRunId(id)
        ? (pendingSides.partial.sideJobs as Task["sideJobs"])
        : undefined) || cur.sideJobs;
    const updates = sideJobsFromLogLine(line, at);
    const merged = mergeSideJobs(baseSides, updates);
    if (merged) patchPartial.sideJobs = merged;
  } catch {
    /* never break the log stream on parse errors */
  }
  if (Object.keys(patchPartial).length) schedulePatch(id, patchPartial);
}

function patch(id: string, partial: Partial<Task>): Task {
  const cur = getTask(id);
  if (!cur) throw new Error(`task ${id} missing`);
  const next: Task = { ...cur, ...partial, updatedAt: now() };
  upsertTask(next);
  publish({ type: "task_upsert", task: next });
  return next;
}

function isTerminalStatus(status: TaskStatus | undefined): boolean {
  return status === "succeeded" || status === "failed" || status === "stopped";
}

function applyStatus(id: string, partial: Partial<Task>): Task {
  const cur = getTask(id);
  if (!cur) throw new Error(`task ${id} missing`);
  const merged: Partial<Task> = { ...partial };
  const terminal = isTerminalStatus(merged.status);
  // Commit the deferred output/sideJobs snapshot before settling this run.
  if (terminal) flushPendingPatch(id);
  const fresh = getTask(id) ?? cur;
  const prevStatus = fresh.status;
  // Keep the first real start time across continue / re-runs.
  if (merged.startedAt && fresh.startedAt) {
    merged.startedAt = fresh.startedAt;
  }
  if (terminal && !merged.endedAt) {
    merged.endedAt = now();
  }
  if (terminal) {
    const endedAt = merged.endedAt || now();
    merged.endedAt = endedAt;
    merged.pid = undefined;
    const closed = finalizeRunningSideJobs(
      (merged.sideJobs as SideJob[] | undefined) || fresh.sideJobs,
      endedAt,
      merged.status === "failed" ? "failed" : "stopped",
    );
    if (closed) merged.sideJobs = closed;
  }
  const next = patch(id, merged);
  let hasQueuedFollowup = false;
  if (terminal) {
    refreshOutputFromLogs(id);
    trackRunnerExit(id, handles.get(id));
    handles.delete(id);
    bumpRun(id);
    cancelPendingPatch(id);
    if (next.status === "succeeded" && next.followups?.length) {
      hasQueuedFollowup = !draining;
      scheduleFollowup(id);
    }
  }
  const finalTask = getTask(id) ?? next;
  if (!draining && prevStatus !== finalTask.status) {
    void notifyTaskTransition(finalTask, {
      prevStatus,
      hasQueuedFollowup,
      workspaceName: getWorkspace(finalTask.workspaceId)?.name,
    }).catch((err) => console.warn("[notifications] dispatch failed", id, err));
  }
  return finalTask;
}

export function refreshOutputFromLogs(id: string): Task | undefined {
  const cur = getTask(id);
  if (!cur) return undefined;
  const lines = readLogTail(id, 2500, 1_500_000);
  const curIter = cur.iteration ?? 1;
  const extracted = extractOutputsByIteration(lines, curIter);
  const fallbackAt = cur.endedAt || cur.updatedAt;
  const stamped = extracted.map((o) => {
    if (fallbackAt && o.iteration === curIter && !o.at) {
      return { ...o, at: fallbackAt };
    }
    return o;
  });
  // Merge — never replace prior rounds when the log tail lost start/continue markers.
  const outputs = mergeOutputTurns(cur.outputs, stamped, curIter);
  const out = latestOutputText(outputs) || extractFinalOutput(lines) || cur.output || "";
  if (!out && !outputs.length) return cur;
  return patch(id, {
    output: out || undefined,
    outputs,
    summary: out ? summarizeOutput(out) : cur.summary,
  });
}

/** Statuses that still own a live/soon-live runner (cannot delete). */
const UNDELETABLE: TaskStatus[] = ["queued", "running"];
const ACTIVE: TaskStatus[] = ["queued", "running", "blocked"];

export function isUndeletableStatus(status: TaskStatus): boolean {
  return UNDELETABLE.includes(status);
}

// A fresh key for every invocation, including after a restart or Continue.
function usageHook(task: Task, runId: number) {
  const key = nanoid();
  return (usage: RunnerUsage) => {
    if (currentRunId(task.id) === runId) recordUsage(key, task.kind, usage);
  };
}

const SAFE_TASK_LOG_ID_RE = /^[a-z0-9_-]{1,80}$/i;

export function agyCliLogPath(taskId: string): string | undefined {
  if (!SAFE_TASK_LOG_ID_RE.test(taskId)) return undefined;
  return join(logsDir(), "agy", `${taskId}.log`);
}

function removeAgyCliLog(taskId: string): void {
  const path = agyCliLogPath(taskId);
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    /* best-effort cleanup */
  }
}

export function getTaskRuntimeDiagnostics(id: string): {
  task: Task;
  runner?: RunnerDiagnostics;
  cliLogFile?: string;
} | undefined {
  const task = getTask(id);
  if (!task) return undefined;
  const runner = handles.get(id)?.getDiagnostics?.();
  const cliLogFile = runner?.logFile ?? (task.kind === "agy" ? agyCliLogPath(id) : undefined);
  return { task, runner, cliLogFile };
}

function spawnRunner(task: Task, prompt = task.prompt): Task {
  const id = task.id;
  const runner = projectRunner(runners[task.kind], task);
  const withUploads = appendAttachmentsToPrompt(
    expandUploadUrlsInPrompt(prompt),
    task.attachments,
  );
  const wsSettings = getWorkspace(task.workspaceId)?.settings;
  const runnerPrompt = task.kind === "grok" ? prompt : applyWorkspaceToPrompt(wsSettings, withUploads);
  if (runnerPrompt !== withUploads) {
    writeLog(
      id,
      JSON.stringify({
        type: "workspace_settings_applied",
        workspaceId: task.workspaceId,
        note: "prepended workspace systemPrompt/skills/mcp to runner prompt",
      }),
    );
  }
  const runnerTask: Task = { ...task, prompt: runnerPrompt };
  const runId = currentRunId(id);
  const handle = runner.start(runnerTask, {
    onUsage: usageHook(task, runId),
    onStatus: (p) => {
      if (currentRunId(id) !== runId) return;
      applyStatus(id, p);
    },
    onLog: (line, source) => {
      if (currentRunId(id) !== runId) return;
      writeLog(id, line, source);
    },
  }, {
    workspaceMcp: task.kind === "grok" ? undefined : wsSettings?.mcp,
    logFile: task.kind === "agy" ? agyCliLogPath(id) : undefined,
  });
  if (currentRunId(id) !== runId) {
    trackRunnerExit(id, handle);
    try { handle.stop(); } catch { /* ignore */ }
    return getTask(id)!;
  }
  handles.set(id, handle);
  if (handle.pid && currentRunId(id) === runId) patch(id, { pid: handle.pid });
  return getTask(id)!;
}

function resolveCreateCwd(input: CreateTaskInput): Pick<Task, "workspaceId" | "cwd" | "sshAgent"> {
  if (input.workspaceId) {
    const ws = getWorkspace(input.workspaceId);
    if (!ws) throw new Error(`workspace not found: ${input.workspaceId}`);
    const cwd = validateTaskDirectory(ws.path, ws.id);
    if (isSshPath(cwd)) {
      if (input.kind === "grok") throw new HttpError(400, "托管 Grok Bot 无法使用 SSH 工作区");
      const sshAgent = ws.settings?.sshAgent ?? "local";
      rejectRemoteAttachments(sshAgent, input.attachments);
      return { workspaceId: ws.id, cwd, sshAgent };
    }
    return { workspaceId: ws.id, cwd };
  }
  const cwd = input.cwd?.trim() || "";
  if (!cwd) throw new Error("workspaceId or cwd required");
  const resolved = resolveAllowedDirectory(cwd, "cwd");
  // Prefer matching existing workspace by path; else attach to default
  const match = listWorkspaces().find((w) => w.path === resolved || w.path === cwd);
  if (match) return { workspaceId: match.id, cwd: resolveAllowedDirectory(match.path, "cwd") };
  return { workspaceId: getDefaultWorkspaceId(), cwd: resolved };
}

function beginFreshRun(id: string): void {
  flushPendingPatch(id);
  bumpRun(id);
  cancelPendingPatch(id);
}

async function patchDurable(id: string, partial: Partial<Task>): Promise<Task> {
  const cur = getTask(id);
  if (!cur) throw new Error(`task ${id} missing`);
  const next: Task = { ...cur, ...partial, updatedAt: now() };
  await saveTaskDurable(next);
  const stored = getTask(id) ?? next;
  publish({ type: "task_upsert", task: stored });
  return stored;
}

let nextTaskIdForTests: string | null = null;

/** Unit/integration tests: the next createDraft uses this id once. */
export function setNextTaskIdForTests(id: string | null): void {
  nextTaskIdForTests = id;
}

/**
 * Alphanumeric only: task ids seed pi session ids (which must start/end
 * alphanumeric) and appear in argv, so "-"/"_" edges are a footgun.
 */
const makeTaskId = customAlphabet(
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  10,
);

function allocateTaskId(): string {
  const forced = nextTaskIdForTests;
  nextTaskIdForTests = null;
  if (forced != null) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(forced)) {
      throw new HttpError(400, "invalid task id");
    }
    return forced;
  }
  return makeTaskId();
}

function rejectRemoteAttachments(sshAgent: Task["sshAgent"], attachments?: TaskAttachment[]): void {
  if (sshAgent === "remote" && attachments?.length) throw new HttpError(400, "远端 Agent 暂不支持本机附件");
}

function resolveCreateModelAndEffort(input: Pick<CreateTaskInput, "kind" | "model" | "thinkingEffort">, sshAgent: Task["sshAgent"]): {
  model?: string;
  thinkingEffort?: string;
} {
  if (input.kind === "grok") return {}; // The deployed bot selects its own model.
  const agentDefault = getAgentDefault(input.kind);
  return {
    model: input.model?.trim() || agentDefault.model || (sshAgent === "remote" ? undefined : resolveDefaultModel(input.kind)),
    thinkingEffort: (input.thinkingEffort?.trim() ?? agentDefault.thinkingEffort) || undefined,
  };
}

/** Create a draft — do not spawn. */
export async function createDraft(input: CreateTaskInput): Promise<Task> {
  requireEnabledAgent(input.kind);
  validateGrokOptions(input.kind, input);
  const id = allocateTaskId();
  const { workspaceId, cwd, sshAgent } = resolveCreateCwd(input);
  const plainPrompt = stripImageMarkdown(input.prompt) || input.prompt.trim();
  const title = input.title?.trim() || plainPrompt.slice(0, 48) || `${input.kind} task`;
  const createdAt = now();
  const attachments = input.attachments?.length ? input.attachments : undefined;

  let taskCwd = cwd;
  let worktree: Task["worktree"];
  // Opt-in only. A false/omitted flag must not touch git.
  if (input.useGitWorktree === true) {
    const eligibility = await getGitWorktreeEligibility(cwd);
    if (!eligibility.ok) throw new HttpError(400, eligibility.reason);
    const created = await addOwnedWorktree(eligibility.root, id, eligibility.head);
    taskCwd = created.path;
    worktree = {
      path: created.path,
      branch: created.branch,
      baseHead: created.baseHead,
      owned: true,
    };
  }

  const { model, thinkingEffort } = resolveCreateModelAndEffort(input, sshAgent);
  const task: Task = {
    id,
    title,
    kind: input.kind,
    workspaceId,
    cwd: taskCwd,
    ...(sshAgent ? { sshAgent } : {}),
    prompt: input.prompt,
    model,
    thinkingEffort,
    iteration: 1,
    status: "draft",
    createdAt,
    updatedAt: createdAt,
    prompts: [{ iteration: 1, prompt: input.prompt, at: createdAt }],
    attachments,
    ...(worktree ? { worktree } : {}),
  };
  try {
    await saveTaskDurable(task);
  } catch (err) {
    // Roll back only when the row never became durable. createAndStart failing
    // after this save keeps the draft and its worktree.
    if (worktree?.owned) {
      await cleanupOwnedWorktree({
        taskId: id,
        path: worktree.path,
        branch: worktree.branch,
        owned: true,
      });
    }
    throw err;
  }
  publish({ type: "task_upsert", task: getTask(id) ?? task });
  writeLog(id, JSON.stringify({ type: "draft_created" }));
  if (worktree) {
    writeLog(
      id,
      JSON.stringify({
        type: "worktree_created",
        path: worktree.path,
        branch: worktree.branch,
        baseHead: worktree.baseHead,
      }),
    );
  }
  return getTask(id)!;
}

/** Start a draft (or re-queue a terminal task as a fresh run without continue). */
export function startTask(id: string): Promise<Task> {
  return withTaskLock(id, () => startTaskBody(id));
}

async function startTaskBody(id: string): Promise<Task> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  if (t.status === "archived") throw new ArchivedReadonlyError();
  if (t.status === "queued" || t.status === "running") {
    throw new Error("task is already running");
  }
  requireEnabledAgent(t.kind);
  if (t.status === "blocked") {
    throw new Error("task is blocked; stop it before starting again");
  }
  requireAgyProcessExited(id);
  validateTaskDirectory(t.cwd, t.workspaceId);

  beginFreshRun(id);
  const existing = handles.get(id);
  if (existing) {
    trackRunnerExit(id, existing);
    try {
      existing.stop();
    } catch {
      /* ignore */
    }
    handles.delete(id);
  }

  const startedAt = now();
  const runAtQueue = currentRunId(id);
  clearTaskLogs([id]);
  await patchDurable(id, {
    status: "queued",
    iteration: 1,
    prompts: [{ iteration: 1, prompt: t.prompt, at: startedAt }],
    sessionId: undefined,
    error: undefined,
    exitCode: undefined,
    endedAt: undefined,
    output: undefined,
    outputs: [],
    summary: "starting",
    lastEvent: "start",
    pid: undefined,
    sideJobs: [],
  });
  const after = getTask(id);
  if (!after || after.status !== "queued" || currentRunId(id) !== runAtQueue) {
    return after ?? t;
  }
  writeLog(id, JSON.stringify({ type: "start", from: t.status }));
  return spawnRunner(getTask(id)!);
}

export function handoffTask(id: string, kind: AgentKind, model: string | undefined, expectedIteration: number): Promise<Task> {
  return withTaskLock(id, async () => {
    const task = getTask(id);
    if (!task) throw new Error("not found");
    if (task.iteration !== expectedIteration) {
      throw new HttpError(409, "任务轮次已变化，请重新打开转交弹框");
    }
    if (!isTerminalStatus(task.status) && task.status !== "archived") {
      throw new HttpError(409, "请先停止或完成当前任务，再转交给其他 Agent");
    }
    if (kind === task.kind) throw new HttpError(400, "请选择其他 Agent");
    if (kind === "grok") throw new HttpError(400, "托管 Grok Bot 无法沿用任务的本地工作目录和模型设置");
    if (task.kind === "grok" && task.status !== "succeeded") {
      throw new HttpError(409, "无法确认托管 Grok Bot 已结束远程执行，请在任务成功后转交");
    }
    if (model !== undefined) {
      assertTextLimit(model, MAX_MODEL_CHARS, "model");
      if (!model.trim()) throw new HttpError(400, "model required");
      if (model.includes("\0")) throw new HttpError(400, "invalid model");
    }
    requireAgyProcessExited(id);
    if (draining) throw new HttpError(503, "看板正在关闭，无法转交任务");
    const exiting = exitingRunners.get(id);
    if (exiting && !await waitForRunnerExit(exiting).catch(() => false)) {
      throw new HttpError(409, "上一轮 Agent 进程尚未退出，请稍后重试");
    }
    if (draining) throw new HttpError(503, "看板正在关闭，无法转交任务");
    if (!getTask(id)) throw new Error("not found");
    validateTaskDirectory(task.cwd, task.workspaceId);

    flushPendingPatch(id);
    const current = getTask(id)!;
    const lines = readLogTail(id, 2500, 1_500_000);
    const prompts = mergePromptTurns(current.prompts, extractPromptsByIteration(lines, current.prompt));
    const outputs = mergeOutputTurns(
      current.outputs ?? (current.output ? [{ iteration: current.iteration, text: current.output }] : []),
      extractOutputsByIteration(lines, current.iteration),
      current.iteration,
    );
    const context = buildHandoffPrompt({ ...current, prompts, outputs });
    const iteration = current.iteration + 1;
    const next = resolveCreateModelAndEffort({ kind, model }, task.sshAgent);
    const prompt = `转交：${current.kind} → ${kind}${next.model ? `（${next.model}）` : ""}，根据已有任务上下文继续。`;
    beginFreshRun(id);
    await patchDurable(id, {
      kind,
      ...next,
      status: "queued",
      sessionId: undefined,
      iteration,
      prompts: upsertPromptTurn(prompts, { iteration, prompt, at: now() }),
      outputs,
      error: undefined,
      exitCode: undefined,
      endedAt: undefined,
      output: undefined,
      summary: `转交给 ${kind}（第 ${iteration} 轮）`,
      lastEvent: "handoff",
      pid: undefined,
    });
    writeLog(id, JSON.stringify({ type: "continue", iteration, prompt, handoffFrom: current.kind, kind, model: next.model }));
    try {
      return spawnRunner(getTask(id)!, context);
    } catch (err) {
      return applyStatus(id, { status: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  });
}

export function continueTask(
  id: string,
  prompt?: string,
  model?: string,
  thinkingEffort?: string,
  attachments?: TaskAttachment[],
): Promise<Task> {
  return withTaskLock(id, () => continueTaskBody(id, prompt, model, thinkingEffort, attachments));
}

const DEFAULT_CONTINUE = "请基于当前上下文继续完成任务";

function undeliveredAgyTurn(task: Task, requested: string) {
  if (task.kind !== "agy" || task.status !== "failed") return;
  if (requested !== DEFAULT_CONTINUE && !/^(继续(?:执行)?(?:任务)?|continue)[。.!！]?$/i.test(requested)) return;
  if (task.lastEvent === AGY_UNCERTAIN) {
    throw new HttpError(409, "上轮指令送达状态不明，不能直接继续。请核对执行结果并输入具体指令。");
  }
  // Only retry the current, positively undelivered turn. A fresh run already
  // gets the initial prompt via mergeContinueWithoutSession.
  if (task.lastEvent !== AGY_UNDELIVERED || !task.iteration || task.iteration === 1) return;
  const turn = task.prompts?.find(turn => turn.iteration === task.iteration);
  if (!turn?.prompt.trim()) throw new HttpError(409, "无法恢复未送达的指令，请重新输入具体要求");
  return turn;
}

async function continueTaskBody(
  id: string,
  prompt?: string,
  model?: string,
  thinkingEffort?: string,
  attachments?: TaskAttachment[],
  followupId?: string,
): Promise<Task> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  if (t.status === "draft") {
    throw new Error("draft has no session yet; start it first (drag to Todo)");
  }
  if (t.status === "queued" || t.status === "running") {
    throw new Error("task is still running; stop it before continue");
  }
  requireAgyProcessExited(id);
  requireEnabledAgent(t.kind);
  validateGrokOptions(t.kind, { model, thinkingEffort, attachments });
  const nextModel = model === undefined ? t.model : model.trim();
  if (model !== undefined) {
    assertTextLimit(model, MAX_MODEL_CHARS, "model");
    if (!nextModel) throw new HttpError(400, "model required");
  }
  const nextThinkingEffort =
    thinkingEffort === undefined
      ? t.thinkingEffort
      : thinkingEffort.trim() || undefined;
  const changingModel = nextModel !== t.model;
  if (changingModel && !t.sessionId?.trim()) {
    throw new HttpError(409, "缺少原会话，无法在保留上下文的情况下切换模型");
  }
  if (changingModel && t.status === "blocked") {
    throw new HttpError(409, "请先停止任务，再切换下一轮模型");
  }
  validateTaskDirectory(t.cwd, t.workspaceId);
  rejectRemoteAttachments(t.sshAgent, attachments);
  const requested = prompt?.trim() || DEFAULT_CONTINUE;
  const retry = undeliveredAgyTurn(t, requested);

  beginFreshRun(id);
  const existing = handles.get(id);
  if (existing) {
    trackRunnerExit(id, existing);
    try {
      existing.stop();
    } catch {
      /* ignore */
    }
    handles.delete(id);
  }

  // Persist the effective prompt so another pre-session failure remains retryable.
  const continuePrompt = retry?.prompt ?? requested;
  const nextIter = (t.iteration ?? 1) + 1;
  const continuedAt = now();
  const prompts = upsertPromptTurn(t.prompts, {
    iteration: nextIter,
    prompt: continuePrompt,
    at: continuedAt,
  });
  const mergedAttachments = attachments?.length
    ? [
        ...(t.attachments || []),
        ...attachments.filter((a) => !(t.attachments || []).some((prev) => prev.name === a.name)),
      ]
    : t.attachments;

  const runAtQueue = currentRunId(id);
  await patchDurable(id, {
    status: "queued",
    iteration: nextIter,
    // Commit dequeue and the new prompt turn together, never on an SSE acknowledgement.
    ...(followupId ? { followups: t.followups?.filter((f) => f.id !== followupId) } : {}),
    model: nextModel,
    thinkingEffort: nextThinkingEffort,
    ...(mergedAttachments?.length ? { attachments: mergedAttachments } : {}),
    error: undefined,
    exitCode: undefined,
    endedAt: undefined,
    output: undefined,
    // keep outputs history; new iteration fills in as events arrive
    prompts,
    summary: `continuing (iteration ${nextIter})`,
    lastEvent: "continue",
    pid: undefined,
  });
  const after = getTask(id);
  if (!after || after.status !== "queued" || currentRunId(id) !== runAtQueue) {
    return after ?? t;
  }

  writeLog(
    id,
    JSON.stringify({
      type: "continue",
      iteration: nextIter,
      prompt: continuePrompt,
      ...(retry ? { retryOf: retry.iteration, requestedPrompt: requested } : {}),
      sessionId: t.sessionId,
      model: nextModel,
      previousModel: t.model,
      thinkingEffort: nextThinkingEffort,
    }),
  );

  const fresh = getTask(id)!;
  const runId = currentRunId(id);
  const runner = projectRunner(runners[fresh.kind], fresh);
  const hasSession = Boolean(fresh.sessionId);
  // An uncertain first launch may have run even without returning a session ID.
  // Start with the reviewed text instead of merging in the original command.
  const reviewedStart = !hasSession && t.kind === "agy" && t.lastEvent === AGY_UNCERTAIN;
  const basePrompt = appendAttachmentsToPrompt(
    expandUploadUrlsInPrompt(reviewedStart ? continuePrompt : fresh.prompt),
    reviewedStart ? attachments : fresh.attachments,
  );
  // Re-apply workspace prefix only when continuing without a session (fresh run).
  const wsSettings = getWorkspace(fresh.workspaceId)?.settings;
  const runnerPrompt = fresh.kind === "grok" ? fresh.prompt : applyWorkspaceToPrompt(wsSettings, basePrompt, {
    continueWithSession: hasSession,
  });
  const contPrompt = fresh.kind === "grok" ? continuePrompt : appendAttachmentsToPrompt(
    expandUploadUrlsInPrompt(continuePrompt),
    attachments,
  );
  const runnerTask: Task = {
    ...fresh,
    prompt: runnerPrompt,
  };
  const restoreFollowup = (p: Partial<Task>): Partial<Task> =>
    followupId ? { ...p, followups: t.followups } : p;
  let handle: RunnerHandle;
  try {
    handle = runner.start(
      runnerTask,
      {
        onUsage: usageHook(fresh, runId),
        onStatus: (p) => {
          if (currentRunId(id) !== runId) return;
          // An asynchronous spawn error also means the CLI never received the queued prompt.
          applyStatus(id, p.status === "failed" && p.lastEvent === "spawn_error" ? restoreFollowup(p) : p);
        },
        onLog: (line, source) => {
          if (currentRunId(id) !== runId) return;
          writeLog(id, line, source);
        },
      },
      {
        continuePrompt: reviewedStart ? undefined : contPrompt,
        workspaceMcp: fresh.kind === "grok" ? undefined : wsSettings?.mcp,
        logFile: fresh.kind === "agy" ? agyCliLogPath(id) : undefined,
      },
    );
  } catch (err) {
    // A synchronous launch failure did not hand the prompt to a runner.
    applyStatus(id, restoreFollowup({ status: "failed", error: err instanceof Error ? err.message : String(err) }));
    throw err;
  }
  if (currentRunId(id) !== runId) {
    trackRunnerExit(id, handle);
    try { handle.stop(); } catch { /* ignore */ }
    return getTask(id)!;
  }
  handles.set(id, handle);
  if (handle.pid && currentRunId(id) === runId) patch(id, { pid: handle.pid });
  return getTask(id)!;
}

/**
 * Send a prompt directly to the active session without stopping the running task.
 * If the task has already finished by the time this is called, falls back to continueTask.
 */
export function steerTask(
  id: string,
  prompt: string,
  attachments?: TaskAttachment[],
): Promise<Task> {
  return withTaskLock(id, () => steerTaskBody(id, prompt, attachments));
}

async function steerTaskBody(
  id: string,
  prompt: string,
  attachments?: TaskAttachment[],
  followupId?: string,
): Promise<Task> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  if (t.status === "archived") throw new ArchivedReadonlyError();
  const trimmed = prompt?.trim() || "";
  if (!trimmed) throw new HttpError(400, "prompt required");
  if (t.status === "draft") {
    throw new HttpError(409, "草稿尚未启动，请先开始任务");
  }
  if (!ACTIVE.includes(t.status)) {
    return continueTaskBody(id, trimmed, undefined, undefined, attachments, followupId);
  }
  rejectRemoteAttachments(t.sshAgent, attachments);
  const h = handles.get(id);
  const expandedPrompt = appendAttachmentsToPrompt(
    expandUploadUrlsInPrompt(trimmed),
    attachments,
  );
  if (!h?.steer || !h.steer(expandedPrompt)) {
    throw new HttpError(
      409,
      "当前任务不支持运行中直接发送至会话，将保留在待办列表中等待本轮结束后继续",
    );
  }
  flushPendingPatch(id);
  const fresh = getTask(id) ?? t;
  const curIter = fresh.iteration ?? 1;
  const existingOutput = fresh.outputs?.find((o) => o.iteration === curIter)?.text?.trim();
  if (existingOutput) {
    steeredOutputPrefix.set(id, {
      runId: currentRunId(id),
      iteration: curIter,
      prefix: existingOutput,
    });
  }
  const prevPrompt =
    fresh.prompts?.find((p) => p.iteration === curIter)?.prompt ||
    (curIter <= 1 ? fresh.prompt : "");
  const nextPrompt = appendSteerToPrompt(prevPrompt, trimmed);
  const prevAt =
    fresh.prompts?.find((p) => p.iteration === curIter)?.at ||
    fresh.startedAt ||
    fresh.createdAt;
  const prompts = upsertPromptTurn(fresh.prompts, {
    iteration: curIter,
    prompt: nextPrompt,
    at: prevAt,
  });
  const mergedAttachments = attachments?.length
    ? [
        ...(fresh.attachments || []),
        ...attachments.filter(
          (a) => !(fresh.attachments || []).some((prev) => prev.name === a.name),
        ),
      ]
    : fresh.attachments;
  const updated = await patchDurable(id, {
    prompts,
    ...(followupId ? { followups: fresh.followups?.filter((f) => f.id !== followupId) } : {}),
    ...(mergedAttachments?.length ? { attachments: mergedAttachments } : {}),
    lastEvent: "steer",
  });
  writeLog(
    id,
    JSON.stringify({
      type: "steer",
      iteration: curIter,
      prompt: trimmed,
      sessionId: fresh.sessionId,
    }),
  );
  return getTask(id) ?? updated;
}

function followupTask(id: string, allowArchived = false): Task {
  const task = getTask(id);
  if (!task) throw new HttpError(404, "task not found");
  if (!allowArchived && task.status === "archived") throw new ArchivedReadonlyError();
  return task;
}

export function enqueueFollowup(id: string, text: string): Promise<Task> {
  return withTaskLock(id, async () => {
    const task = followupTask(id);
    if (task.status === "draft") throw new HttpError(409, "请先开始任务");
    const prompt = text.trim();
    if (!prompt) throw new HttpError(400, "prompt required");
    assertTextLimit(prompt, MAX_PROMPT_CHARS, "prompt");
    const items = task.followups ?? [];
    if (items.length >= 5) throw new HttpError(409, "待办下一轮提示词最多 5 条");
    const updated = await patchDurable(id, { followups: [...items, { id: nanoid(), prompt }] });
    // Completion can race with Enter (or with the durable write).
    if (updated.status === "succeeded") scheduleFollowup(id);
    return updated;
  });
}

export function deleteFollowup(id: string, followupId: string): Promise<Task> {
  return withTaskLock(id, async () => {
    const task = followupTask(id);
    if (!task.followups?.some((f) => f.id === followupId)) throw new HttpError(404, "待办已不存在");
    return patchDurable(id, { followups: task.followups.filter((f) => f.id !== followupId) });
  });
}

export function dispatchFollowup(id: string, followupId: string, mode: "steer" | "continue", model?: string, thinkingEffort?: string): Promise<Task> {
  return withTaskLock(id, async () => {
    const task = followupTask(id, mode === "continue");
    const item = task.followups?.find((f) => f.id === followupId);
    if (!item) throw new HttpError(404, "待办已不存在");
    if (mode === "steer" && ACTIVE.includes(task.status)) {
      return steerTaskBody(id, item.prompt, undefined, item.id);
    }
    if (task.status !== "archived" && !isTerminalStatus(task.status)) {
      throw new HttpError(409, "请先结束当前任务，再继续待办");
    }
    return continueTaskBody(id, item.prompt, model, thinkingEffort, undefined, item.id);
  });
}

const INTERRUPT_TIMEOUT_MS = 3_000;

function requireAgyProcessExited(id: string): void {
  if (agyExiting.has(id)) throw new HttpError(409, "上一轮 AGY 进程尚未退出，待办已保留");
}

async function waitForRunnerExit(settled: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      settled.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), INTERRUPT_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function interruptAgyFollowup(id: string, followupId: string, expected: { iteration: number; sessionId: string }): Promise<Task> {
  return withTaskLock(id, async () => {
    const task = followupTask(id);
    if (task.kind !== "agy" || !ACTIVE.includes(task.status) || (task.iteration ?? 1) !== expected.iteration) {
      throw new HttpError(409, "当前 AGY 轮次已变化，请刷新后重试；待办未发送");
    }
    const item = task.followups?.find((f) => f.id === followupId);
    if (!item) throw new HttpError(404, "待办已不存在");
    if (!task.sessionId?.trim()) throw new HttpError(409, "尚未取得 AGY 会话 ID，待办已保留");
    if (task.sessionId !== expected.sessionId) throw new HttpError(409, "AGY 会话已变化，待办未发送");
    requireAgyProcessExited(id);
    if (draining) throw new HttpError(503, "看板正在关闭，待办已保留");
    validateTaskDirectory(task.cwd, task.workspaceId);
    const handle = handles.get(id);
    if (!handle?.settled) throw new HttpError(409, "无法确认当前 AGY 进程退出，待办已保留");

    const exited = handle.settled.then(() => {
      if (agyExiting.get(id) === exited) agyExiting.delete(id);
    }, () => { /* Without a confirmed exit, keep the guard and never resume. */ });
    agyExiting.set(id, exited);
    // Suppress terminal callbacks from the cancelled run, including the automatic FIFO dispatch.
    flushPendingPatch(id);
    const stoppingRun = bumpRun(id);
    cancelPendingPatch(id);
    try {
      handle.stop(); // spawnLogged sends SIGTERM and escalates to SIGKILL if needed.
    } catch {
      throw new HttpError(409, "停止 AGY 进程失败，未启动下一轮；待办已保留");
    }
    if (!await waitForRunnerExit(handle.settled).catch(() => false)) {
      // Do not auto-resume after a timeout. Reconcile the status if the child exits later.
      void handle.settled.then(() => withTaskLock(id, async () => {
        if (currentRunId(id) === stoppingRun && handles.get(id) === handle) await stopTaskBody(id, true);
      })).catch((err) => console.warn("[followup] AGY exit reconciliation failed", id, err));
      throw new HttpError(504, "等待 AGY 进程退出超时，未启动下一轮；待办已保留");
    }
    const stopped = await stopTaskBody(id, true, true);
    if (draining) throw new HttpError(503, "看板正在关闭，待办已保留");
    if (stopped.status !== "stopped" || stopped.sessionId !== task.sessionId) {
      throw new HttpError(409, "无法确认原 AGY 会话，待办已保留");
    }
    return continueTaskBody(id, item.prompt, undefined, undefined, undefined, item.id);
  });
}

function scheduleFollowup(id: string): void {
  const runId = currentRunId(id);
  void withTaskLock(id, async () => {
    const task = getTask(id);
    const first = task?.followups?.[0];
    if (draining || !first || task?.status !== "succeeded" || currentRunId(id) !== runId) return;
    await continueTaskBody(id, first.prompt, undefined, undefined, undefined, first.id);
  }).catch((err) => console.warn("[followup] auto-continue failed", id, err));
}

/** Resume only clean completions, not interrupted, stopped or failed runs. */
export function resumeSucceededFollowups(): void {
  for (const task of listTasks()) {
    if (task.status === "succeeded" && task.followups?.length) scheduleFollowup(task.id);
  }
}

export function stopTask(id: string): Promise<Task> {
  return withTaskLock(id, () => stopTaskBody(id));
}

async function stopTaskBody(
  id: string,
  processExited = false,
  suppressNotify = false,
): Promise<Task> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  if (t.status === "archived") throw new ArchivedReadonlyError();
  // Flush first, then read sideJobs so a just-merged job is not dropped.
  flushPendingPatch(id);
  const fresh = getTask(id) ?? t;
  const prevStatus = fresh.status;
  // Invalidate runner callbacks and stop the process before the durable
  // write, so a slow commit cannot observe a new running status or a new run.
  bumpRun(id);
  cancelPendingPatch(id);
  const h = handles.get(id);
  trackRunnerExit(id, h);
  handles.delete(id);
  try {
    if (!processExited) h?.stop();
  } catch (err) {
    console.warn("[stop] kill failed", id, err);
  }
  const endedAt = now();
  const sideJobs = finalizeRunningSideJobs(fresh.sideJobs, endedAt, "stopped") ?? fresh.sideJobs;
  try {
    const updated = await patchDurable(id, {
      status: "stopped" satisfies TaskStatus,
      endedAt,
      summary: fresh.summary ?? "stopped by user",
      sideJobs,
      pid: undefined,
    });
    const finalTask = getTask(id) ?? updated;
    if (!draining && !suppressNotify && prevStatus !== "stopped") {
      void notifyTaskTransition(finalTask, {
        prevStatus,
        workspaceName: getWorkspace(finalTask.workspaceId)?.name,
      }).catch((err) => console.warn("[notifications] dispatch failed", id, err));
    }
    return finalTask;
  } catch (err) {
    const cur = getTask(id);
    if (cur && (cur.status === "queued" || cur.status === "running" || cur.status === "blocked")) {
      upsertTask({
        ...cur,
        status: "failed",
        error: "进程已停止，但状态写入失败",
        endedAt,
        pid: undefined,
        updatedAt: now(),
      });
    }
    throw err;
  }
}

/**
 * Move a card to a board lane.
 * draft → todo|running: start runner
 * * → draft: park as draft (stop if needed)
 * * → done: stop if active → stopped; archived → restore prior terminal status
 * * → archived: park as archived (stop if needed)
 */
export function moveTask(id: string, lane: BoardLane): Promise<Task> {
  return withTaskLock(id, () => moveTaskBody(id, lane));
}

async function moveTaskBody(id: string, lane: BoardLane): Promise<Task> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  if (!["draft", "todo", "running", "done", "archived"].includes(lane)) {
    throw new Error("lane must be draft|todo|running|done|archived");
  }

  if (lane === "todo" || lane === "running") {
    if (t.status === "queued" || t.status === "running" || t.status === "blocked") {
      return t; // already in-flight
    }
    return startTaskBody(id);
  }

  if (lane === "draft") {
    if (t.status === "draft") return t;
    flushPendingPatch(id);
    bumpRun(id);
    cancelPendingPatch(id);
    const h = handles.get(id);
    trackRunnerExit(id, h);
    handles.delete(id);
    if (h || ACTIVE.includes(t.status)) {
      try {
        h?.stop();
      } catch {
        /* ignore */
      }
    }
    return patchDurable(id, {
      status: "draft",
      pid: undefined,
      endedAt: undefined,
      summary: "moved to draft",
      lastEvent: "move_draft",
    });
  }

  if (lane === "archived") {
    if (t.status === "archived") return t;
    flushPendingPatch(id);
    bumpRun(id);
    cancelPendingPatch(id);
    const h = handles.get(id);
    trackRunnerExit(id, h);
    handles.delete(id);
    if (h || ACTIVE.includes(t.status)) {
      try {
        h?.stop();
      } catch {
        /* ignore */
      }
    }
    return commitArchived(getTask(id) ?? t);
  }

  // done
  if (["succeeded", "failed", "stopped"].includes(t.status)) return t;
  if (t.status === "archived") {
    const m = /^archive:(succeeded|failed|stopped)$/.exec(t.lastEvent || "");
    const restored = (m?.[1] as TaskStatus | undefined) || "stopped";
    return patchDurable(id, {
      status: restored,
      lastEvent: "move_done",
      summary: t.summary ?? "restored from archive",
    });
  }
  if (t.status === "draft") {
    return patchDurable(id, {
      status: "stopped",
      endedAt: now(),
      summary: "moved to done without running",
      lastEvent: "move_done",
    });
  }
  return stopTaskBody(id);
}

export function updateTaskTitle(id: string, title: string): Promise<Task> {
  return withTaskLock(id, () => updateTaskTitleBody(id, title));
}

async function updateTaskTitleBody(id: string, title: string): Promise<Task> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  const nextTitle = title.trim();
  if (!nextTitle) throw new HttpError(400, "title required");
  assertTextLimit(nextTitle, MAX_TITLE_CHARS, "title");
  flushPendingPatch(id);
  const fresh = getTask(id) ?? t;
  if (fresh.title === nextTitle) return fresh;
  return patchDurable(id, { title: nextTitle });
}

const TERMINAL_ARCHIVE: TaskStatus[] = ["succeeded", "failed", "stopped"];

/**
 * Phone archive. Holds the same per-task lock as `moveTask` and re-reads status
 * inside that lock, so a continue/start that was already waiting cannot be
 * archived, and an archive that wins the lock cannot be continued afterwards.
 * Already archived, draft, queued, running, and blocked are rejected without
 * stopping a process. Web `moveTask(..., "archived")` still stops an active card.
 */
export function archiveTerminalTask(id: string): Promise<{ taskId: string }> {
  return withTaskLock(id, () => archiveTerminalBody(id));
}

async function archiveTerminalBody(id: string): Promise<{ taskId: string }> {
  const t = getTask(id);
  if (!t) throw new Error("not found");
  assertTerminalArchive(t);
  if (handles.has(id)) throw new HttpError(400, "task is still running");
  const fresh = getTask(id);
  if (!fresh) throw new Error("not found");
  assertTerminalArchive(fresh);
  if (handles.has(id)) throw new HttpError(400, "task is still running");
  await commitArchived(fresh);
  const after = getTask(id);
  if (!after || after.status !== "archived") {
    throw new HttpError(400, "task is still running");
  }
  return { taskId: id };
}

function assertTerminalArchive(t: Task): void {
  if (t.status === "archived") throw new ArchivedReadonlyError();
  if (t.status === "draft") throw new HttpError(400, "draft cannot be archived");
  if (!TERMINAL_ARCHIVE.includes(t.status)) {
    throw new HttpError(400, "task is still running");
  }
}

async function commitArchived(t: Task): Promise<Task> {
  const prior = TERMINAL_ARCHIVE.includes(t.status) ? t.status : "stopped";
  const archived = await patchDurable(t.id, {
    status: "archived",
    pid: undefined,
    endedAt: t.endedAt || now(),
    summary: t.summary ?? "archived",
    lastEvent: `archive:${prior}`,
  });
  clearTaskLogs([t.id]);
  removeAgyCliLog(t.id);
  return archived;
}

type RemoveTasksResult = {
  deleted: string[];
  stopped: string[];
  skipped: { id: string; status: TaskStatus; reason: string }[];
  warnings: WorktreeCleanupWarning[];
};

/** Stop live processes if needed, then remove tasks + logs. Skips queued/running. */
export async function removeTasks(ids: string[]): Promise<RemoveTasksResult> {
  const stopped: string[] = [];
  const skipped: { id: string; status: TaskStatus; reason: string }[] = [];
  const deletable: string[] = [];
  const worktreeCleanups: OwnedWorktreeCleanup[] = [];
  const unique = [...new Set(ids.filter(Boolean))];

  for (const id of unique) {
    const t = getTask(id);
    if (!t) continue;
    if (isUndeletableStatus(t.status)) {
      skipped.push({
        id,
        status: t.status,
        reason: "Todo/进行中的任务不可删除，请先停止或等其结束",
      });
      continue;
    }
    const h = handles.get(id);
    if (h || t.status === "blocked") {
      try {
        h?.stop();
      } catch {
        /* ignore */
      }
      handles.delete(id);
      stopped.push(id);
    }
    deletable.push(id);
    if (t.worktree?.owned === true) {
      worktreeCleanups.push({
        taskId: t.id,
        path: t.worktree.path,
        branch: t.worktree.branch,
        owned: true,
      });
    }
  }

  // After stop(), which may have logged and armed a new timer. Discard — do not
  // flush — because the row is about to disappear. deleteTasks repeats this for
  // any other caller that removes rows from the store.
  for (const id of deletable) cancelPendingPatch(id);

  const attachmentNames = deletable.flatMap((id) => getTask(id)?.attachments?.map((a) => a.name) || []);
  const deleted = await deleteTasks(deletable);
  for (const id of deleted) {
    removeLog(id);
    removeAgyCliLog(id);
  }
  if (attachmentNames.length) {
    try {
      await removeUploadsIfUnreferenced(attachmentNames, listTasks());
    } catch (err) {
      console.warn("[uploads] unreferenced cleanup failed:", err);
    }
  }
  if (deleted.length) publish({ type: "task_delete", taskIds: deleted });
  const warnings: WorktreeCleanupWarning[] = [];
  const deletedSet = new Set(deleted);
  for (const item of worktreeCleanups) {
    if (!deletedSet.has(item.taskId)) continue;
    // Captured before deleteTasks. Logging stays on the process console
    // because the task log row is already gone.
    const warning = await cleanupOwnedWorktree(item);
    if (warning) warnings.push(warning);
  }
  return { deleted, stopped, skipped, warnings };
}

function clipBoardText(s: string | undefined): string | undefined {
  if (!s || s.length <= BOARD_FIELD_CHARS) return s;
  return `${s.slice(0, BOARD_FIELD_CHARS)}…`;
}

/** List/hello payload: keep card fields, clip long prompt/output bodies. */
export type BoardTaskSummary = Task & {
  /** List/SSE payload. Must not replace an open detail's full text. */
  boardSummary: true;
  outputTruncated?: boolean;
  promptTruncated?: boolean;
};

export function presentBoardTask(t: Task): BoardTaskSummary {
  const outputTruncated = Boolean(t.output && t.output.length > BOARD_FIELD_CHARS)
    || Boolean(t.outputs?.some((o) => o.text.length > BOARD_FIELD_CHARS));
  const promptTruncated = Boolean(t.prompt && t.prompt.length > BOARD_FIELD_CHARS)
    || Boolean(t.prompts?.some((p) => p.prompt.length > BOARD_FIELD_CHARS));
  return {
    ...t,
    prompt: clipBoardText(t.prompt) || t.prompt,
    followups: (t.followups ?? []).map((f) => ({ ...f, prompt: clipBoardText(f.prompt) || "" })),
    output: clipBoardText(t.output),
    outputs: t.outputs?.map((o) => ({ ...o, text: clipBoardText(o.text) || "" })),
    prompts: t.prompts?.map((p) => ({ ...p, prompt: clipBoardText(p.prompt) || "" })),
    boardSummary: true,
    ...(outputTruncated ? { outputTruncated: true } : {}),
    ...(promptTruncated ? { promptTruncated: true } : {}),
  };
}

export function boardSnapshot(workspaceId?: string): Task[] {
  return listTasks(workspaceId).map(presentBoardTask);
}

export function workspaceSnapshot(): Workspace[] {
  return listWorkspaces();
}

export function readLogTail(id: string, maxLines = 400, maxTotalChars?: number): string[] {
  return storeReadLogTail(id, maxLines, maxTotalChars);
}

function ensureTaskPrompts(t: Task, extractSource: string[]): PromptTurnPatch | undefined {
  const extracted = extractPromptsByIteration(extractSource, t.prompt);
  const merged = mergePromptTurns(t.prompts, extracted);
  if (!merged.length) return undefined;
  const prev = t.prompts || [];
  const changed =
    prev.length !== merged.length ||
    merged.some((p, i) => prev[i]?.iteration !== p.iteration || prev[i]?.prompt !== p.prompt);
  return changed ? { prompts: merged } : undefined;
}

type PromptTurnPatch = { prompts: NonNullable<Task["prompts"]> };

export function taskWithOutput(id: string): {
  task: Task;
  log: string[];
  logLineCount: number;
} | undefined {
  const t = getTask(id);
  if (!t) return undefined;
  const count = logLineCount(t.id);
  // Keep open-detail payload small: do not embed multi-MB raw logs here.
  // Callers that need logs use taskLogTail() / GET /api/tasks/:id/log.
  const extractSource = readLogTail(t.id, 800, 1_000_000);
  const promptPatch = ensureTaskPrompts(t, extractSource);

  if (t.outputs?.length || t.output) {
    if (!t.outputs?.length && t.output) {
      const extracted = extractOutputsByIteration(extractSource, t.iteration ?? 1);
      const outputs = mergeOutputTurns(t.outputs, extracted, t.iteration ?? 1);
      if (outputs.length) {
        const task = patch(id, {
          outputs,
          output: latestOutputText(outputs) || t.output,
          ...(promptPatch || {}),
        });
        return { task, log: [], logLineCount: count };
      }
    }
    if (promptPatch) {
      const task = patch(id, promptPatch);
      return { task, log: [], logLineCount: count };
    }
    return { task: t, log: [], logLineCount: count };
  }
  const extracted = extractOutputsByIteration(extractSource, t.iteration ?? 1);
  const outputs = mergeOutputTurns(t.outputs, extracted, t.iteration ?? 1);
  const out = latestOutputText(outputs);
  if (!out) {
    if (promptPatch) {
      const task = patch(id, promptPatch);
      return { task, log: [], logLineCount: count };
    }
    return { task: t, log: [], logLineCount: count };
  }
  const summary = t.summary && t.summary !== "agent settled" && t.summary !== "starting"
    ? t.summary
    : summarizeOutput(out);
  const task = patch(id, { output: out, outputs, summary, ...(promptPatch || {}) });
  return { task, log: [], logLineCount: count };
}

/** Capped log tail for the raw-log viewer popup (not the main detail modal). */
export function taskLogTail(id: string, maxLines = 500): {
  log: string[];
  logLineCount: number;
} | undefined {
  if (!getTask(id)) return undefined;
  return {
    log: readLogTail(id, maxLines),
    logLineCount: logLineCount(id),
  };
}

/**
 * Create draft then immediately start (queued → runner).
 * A start failure after the draft is durable does not roll the worktree back;
 * the user can delete the draft.
 */
export async function createAndStart(input: CreateTaskInput): Promise<Task> {
  const draft = await createDraft(input);
  return startTask(draft.id);
}

/** Stop runners and flush deferred patches. Used by process shutdown. */
export async function shutdownManager(deadlineMs = 4_000): Promise<void> {
  beginDraining();
  const waits: Promise<void>[] = [];
  for (const id of [...handles.keys()]) {
    const h = handles.get(id);
    handles.delete(id);
    if (h?.stopAndWait) {
      waits.push(h.stopAndWait(deadlineMs).catch(() => undefined));
    } else {
      try {
        h?.stop();
      } catch {
        /* ignore */
      }
    }
  }
  await Promise.race([
    Promise.all(waits),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, deadlineMs);
      timer.unref?.();
    }),
  ]);
  for (const id of [...patchTimers.keys()]) flushPendingPatch(id);
  pendingPatch.clear();
}


/** True when a deferred output/sideJob patch is still queued for this task. */
export function hasPendingPatchForTests(id: string): boolean {
  return patchTimers.has(id) || pendingPatch.has(id);
}

/** Integration tests: drop live runner handles and pending patches. */
export function clearHandlesForTests(): void {
  for (const id of [...handles.keys()]) {
    const h = handles.get(id);
    handles.delete(id);
    try {
      h?.stop();
    } catch {
      /* ignore */
    }
  }
  for (const id of [...patchTimers.keys()]) {
    flushPendingPatch(id);
  }
  pendingPatch.clear();
  taskRunIds.clear();
  steeredOutputPrefix.clear();
  agyExiting.clear();
  exitingRunners.clear();
  taskOpTail.clear();
  draining = false;
}

setTasksDeletedListener((ids) => {
  for (const id of ids) {
    cancelPendingPatch(id);
    taskRunIds.delete(id);
    steeredOutputPrefix.delete(id);
    exitingRunners.delete(id);
  }
});
