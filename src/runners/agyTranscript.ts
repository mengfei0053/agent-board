import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { customProcessEnvForKind } from "../processEnv.js";
import { fields } from "./eventFields.js";

const SESSION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,199}$/i;
const DEFAULT_POLL_MS = 2_000;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_REMAINDER_CHARS = 4 * 1024 * 1024;
const TAIL_SNAPSHOT_BYTES = 256 * 1024;
const BASELINE_TAIL_BYTES = 64 * 1024;
const MAX_SUMMARY_CHARS = 200;
const MAX_BG_DESC_CHARS = 180;

const BG_START_RE = /Tool is running as a background task with task id:\s*(\S+)/i;
const BG_DESC_RE = /^Task Description:\s*(.+)$/im;
const BG_FINISH_RE = /Task id\s+"([^"]+)"\s+finished with result:/i;
const BG_EXIT_CODE_RE = /Command exited with code\s+(-?\d+)/i;
const BG_TASK_STEP_RE = /\/task-(\d+)$/i;

export type AgyTranscriptUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
};

export type AgyTranscriptToolCall = {
  name: string;
  args?: Record<string, unknown>;
};

export type AgyTranscriptBackgroundTask = {
  id: string;
  stepIndex?: number;
  state: "running" | "succeeded" | "failed" | "stopped";
  description?: string;
  exitCode?: number;
};

export type AgyTranscriptStep = {
  stepIndex: number;
  type: string;
  status: string;
  createdAt?: string;
  model?: string;
  summary?: string;
  /** Local delivery check only; never copied into transcript log events. */
  userInput?: string;
  usage?: AgyTranscriptUsage;
  toolCalls?: AgyTranscriptToolCall[];
  backgroundTask?: AgyTranscriptBackgroundTask;
};

export type AgyTranscriptSnapshot = {
  lastStepIndex: number;
  lastStepType: string;
  lastStepStatus: string;
  lastStepAt?: string;
  runningBackgroundSteps: number;
};

export type AgyTranscriptFollowerOptions = {
  appDataDir?: string;
  pollIntervalMs?: number;
  onStep: (step: AgyTranscriptStep, info: { behindStdout: boolean }) => void;
};

export type AgyTranscriptFollower = {
  attach: (sessionId: string, opts?: { fromEnd?: boolean }) => void;
  noteStdoutStep: (stepIndex: number) => void;
  syncNow: () => void;
  stop: () => void;
  getState: () => { maxStdoutStep: number; maxTranscriptStep: number; sessionId?: string };
};

export function resolveAgyAppDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (explicit) return explicit;
  const configured = customProcessEnvForKind("agy").ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (configured) return configured;
  return join(homedir(), ".gemini", "antigravity-cli");
}

export function resolveAgyTranscriptPath(
  sessionId: string | undefined,
  appDataDir?: string,
): string | null {
  const id = sessionId?.trim();
  if (!id || !SESSION_ID_RE.test(id)) return null;
  const root = appDataDir?.trim() || resolveAgyAppDataDir();
  return join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * AGY transcript tool_calls stringify primitive arg values as JSON literals
 * (e.g. `"\"npx vite\""`, `"true"`). Unwrap safely when possible.
 */
function unwrapTranscriptArg(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    trimmed === "true" ||
    trimmed === "false" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function parseToolCalls(raw: unknown): AgyTranscriptToolCall[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const list: AgyTranscriptToolCall[] = [];
  for (const item of raw) {
    const obj = fields(item);
    const name = typeof obj?.name === "string" ? obj.name.trim() : "";
    if (!name) continue;
    const rawArgs = fields(obj?.args);
    let args: Record<string, unknown> | undefined;
    if (rawArgs) {
      args = {};
      for (const [k, v] of Object.entries(rawArgs)) {
        args[k] = unwrapTranscriptArg(v);
      }
    }
    list.push(args ? { name, args } : { name });
  }
  return list.length ? list : undefined;
}

function parseUsage(raw: Record<string, unknown>): AgyTranscriptUsage | undefined {
  const inputTokens = nonNegInt(raw.input_tokens);
  const outputTokens = nonNegInt(raw.output_tokens);
  const cacheReadTokens = nonNegInt(raw.cache_read_tokens);
  if ([inputTokens, outputTokens, cacheReadTokens].some((n) => n !== null && n > 0)) {
    return { inputTokens, outputTokens, cacheReadTokens };
  }
  return undefined;
}

function clipOneLine(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars)}…`;
}

function parseBackgroundTask(
  stepIndex: number,
  type: string,
  status: string,
  content: string,
): AgyTranscriptBackgroundTask | undefined {
  if (!content) return undefined;
  if (type === "GENERIC" && status === "RUNNING") {
    const started = BG_START_RE.exec(content);
    if (!started?.[1]) return undefined;
    const descMatch = BG_DESC_RE.exec(content);
    return {
      id: started[1],
      stepIndex,
      state: "running",
      description: descMatch?.[1] ? clipOneLine(descMatch[1], MAX_BG_DESC_CHARS) : undefined,
    };
  }
  if (type === "SYSTEM_MESSAGE") {
    const finished = BG_FINISH_RE.exec(content);
    if (!finished?.[1]) return undefined;
    const taskId = finished[1];
    const stepMatch = BG_TASK_STEP_RE.exec(taskId);
    const targetStep = stepMatch ? Number(stepMatch[1]) : undefined;
    const codeMatch = BG_EXIT_CODE_RE.exec(content);
    const exitCode = codeMatch ? Number(codeMatch[1]) : undefined;
    let state: AgyTranscriptBackgroundTask["state"] = "succeeded";
    if (typeof exitCode === "number" && Number.isFinite(exitCode)) {
      state = exitCode === 0 ? "succeeded" : "failed";
    } else if (/stopped|terminated|canceled|cancelled/i.test(content)) {
      state = "stopped";
    }
    return {
      id: taskId,
      ...(typeof targetStep === "number" && Number.isSafeInteger(targetStep) ? { stepIndex: targetStep } : {}),
      state,
      ...(typeof exitCode === "number" && Number.isFinite(exitCode) ? { exitCode } : {}),
    };
  }
  return undefined;
}

export function parseAgyTranscriptLine(line: string): AgyTranscriptStep | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let obj: Record<string, unknown> | undefined;
  try {
    obj = fields(JSON.parse(trimmed));
  } catch {
    return null;
  }
  if (!obj) return null;
  const stepIndex = nonNegInt(obj.step_index);
  const type = typeof obj.type === "string" ? obj.type.trim() : "";
  const status = typeof obj.status === "string" ? obj.status.trim() : "";
  if (stepIndex === null || !type || !status) return null;

  const createdAt = typeof obj.created_at === "string" && obj.created_at.trim()
    ? obj.created_at.trim()
    : undefined;
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : undefined;
  const content = typeof obj.content === "string" ? obj.content : "";
  const usage = type === "PLANNER_RESPONSE" ? parseUsage(obj) : undefined;
  const toolCalls = type === "PLANNER_RESPONSE" ? parseToolCalls(obj.tool_calls) : undefined;
  const backgroundTask = parseBackgroundTask(stepIndex, type, status, content);
  const summary = type === "PLANNER_RESPONSE" && content.trim()
    ? clipOneLine(content, MAX_SUMMARY_CHARS)
    : backgroundTask?.description;

  return {
    stepIndex,
    type,
    status,
    createdAt,
    model,
    summary,
    ...(type === "USER_INPUT" ? { userInput: content } : {}),
    usage,
    toolCalls,
    backgroundTask,
  };
}

/** Convert a transcript PLANNER_RESPONSE step into a step_update payload for usage backfill. */
export function toUsageStepUpdateEvent(step: AgyTranscriptStep): Record<string, unknown> | null {
  if (step.type !== "PLANNER_RESPONSE" || step.status !== "DONE" || !step.usage) return null;
  return {
    event: "step_update",
    step_update: {
      step_type: "agent_response",
      state: "DONE",
      step_index: step.stepIndex,
      ...(step.model ? { model: step.model } : {}),
      usage: {
        input_tokens: step.usage.inputTokens,
        output_tokens: step.usage.outputTokens,
        cache_read_tokens: step.usage.cacheReadTokens,
      },
    },
  };
}

/** Build a compact board-meta progress line for log/SSE and sideJob extraction. */
export function formatAgyTranscriptLogEvent(step: AgyTranscriptStep): Record<string, unknown> {
  return {
    type: "agy_transcript_step",
    stepIndex: step.stepIndex,
    stepType: step.type,
    status: step.status,
    ...(step.createdAt ? { at: step.createdAt } : {}),
    ...(step.model ? { model: step.model } : {}),
    ...(step.summary ? { summary: step.summary } : {}),
    ...(step.usage ? { usage: step.usage } : {}),
    ...(step.toolCalls?.length
      ? {
          toolCalls: step.toolCalls.map((tc) => ({
            name: tc.name,
            ...(tc.args ? { args: compactToolArgs(tc.args) } : {}),
          })),
        }
      : {}),
    ...(step.backgroundTask ? { backgroundTask: step.backgroundTask } : {}),
  };
}

function compactToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    "CommandLine",
    "IsDaemon",
    "toolSummary",
    "Role",
    "TypeName",
    "Model",
    "Prompt",
    "Description",
    "TaskName",
    "CronExpression",
    "DurationSeconds",
  ]) {
    if (!(key in args)) continue;
    const val = args[key];
    out[key] = typeof val === "string" ? clipOneLine(val, MAX_BG_DESC_CHARS) : val;
  }
  return out;
}

function readTailChunkSync(filePath: string, maxBytes: number): { size: number; text: string; fromStart: boolean } | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0) return { size: 0, text: "", fromStart: true };
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    return {
      size: st.size,
      text: buf.subarray(0, bytesRead).toString("utf8"),
      fromStart: start === 0,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Read the tail of an AGY transcript file for on-demand health diagnostics. */
export function readAgyTranscriptSnapshot(
  sessionId: string | undefined,
  opts?: { appDataDir?: string },
): AgyTranscriptSnapshot | null {
  const filePath = resolveAgyTranscriptPath(sessionId, opts?.appDataDir);
  if (!filePath) return null;
  const chunk = readTailChunkSync(filePath, TAIL_SNAPSHOT_BYTES);
  if (!chunk || !chunk.text) return null;
  const lines = chunk.text.split("\n");
  // Drop the first fragment when we sought into the middle of the file.
  if (!chunk.fromStart && lines.length > 0) lines.shift();

  let last: AgyTranscriptStep | null = null;
  const activeBgSteps = new Set<number>();
  for (const raw of lines) {
    const step = parseAgyTranscriptLine(raw);
    if (!step) continue;
    last = step;
    if (step.backgroundTask?.state === "running" && step.backgroundTask.stepIndex !== undefined) {
      activeBgSteps.add(step.backgroundTask.stepIndex);
    } else if (
      step.backgroundTask &&
      step.backgroundTask.state !== "running" &&
      step.backgroundTask.stepIndex !== undefined
    ) {
      activeBgSteps.delete(step.backgroundTask.stepIndex);
    }
  }
  if (!last) return null;
  return {
    lastStepIndex: last.stepIndex,
    lastStepType: last.type,
    lastStepStatus: last.status,
    lastStepAt: last.createdAt,
    runningBackgroundSteps: activeBgSteps.size,
  };
}

/**
 * Incrementally follow an AGY session's transcript.jsonl while a run is active.
 * Captures steps that AGY's stream-json stdout stops emitting after a background
 * tool step stays RUNNING (head-of-line blocking).
 */
export function createAgyTranscriptFollower(opts: AgyTranscriptFollowerOptions): AgyTranscriptFollower {
  const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
  let stopped = false;
  let sessionId: string | undefined;
  let filePath: string | null = null;
  let inode = "";
  let offset = 0;
  let remainder = "";
  let baselineStep = -1;
  let maxStdoutStep = -1;
  let maxTranscriptStep = -1;
  const seenStates = new Map<number, string>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  };

  const resetReader = (nextOffset: number, nextInode: string) => {
    offset = nextOffset;
    inode = nextInode;
    remainder = "";
  };

  const captureBaseline = (targetPath: string) => {
    let fd: number | null = null;
    try {
      fd = openSync(targetPath, "r");
      const st = fstatSync(fd);
      if (!st.isFile()) return;
      const curInode = `${st.dev}:${st.ino}`;
      resetReader(st.size, curInode);
      const start = Math.max(0, st.size - BASELINE_TAIL_BYTES);
      const len = st.size - start;
      if (len <= 0) return;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(fd, buf, 0, len, start);
      const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
      if (start > 0 && lines.length > 0) lines.shift();
      for (const raw of lines) {
        const step = parseAgyTranscriptLine(raw);
        if (step && step.stepIndex > baselineStep) baselineStep = step.stepIndex;
      }
      if (baselineStep > maxTranscriptStep) maxTranscriptStep = baselineStep;
    } catch {
      // File may not exist yet; poll will pick it up once AGY creates it.
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  };

  const dispatchLines = (lines: string[]) => {
    for (const raw of lines) {
      if (stopped) return;
      const step = parseAgyTranscriptLine(raw);
      if (!step) continue;
      if (step.stepIndex > maxTranscriptStep) maxTranscriptStep = step.stepIndex;
      if (step.stepIndex <= baselineStep) continue;
      if (seenStates.get(step.stepIndex) === step.status) continue;
      seenStates.set(step.stepIndex, step.status);
      opts.onStep(step, { behindStdout: step.stepIndex > maxStdoutStep });
    }
  };

  const syncNow = () => {
    if (stopped || !filePath) return;
    let fd: number | null = null;
    try {
      fd = openSync(filePath, "r");
      const st = fstatSync(fd);
      if (!st.isFile()) return;
      const curInode = `${st.dev}:${st.ino}`;
      if ((inode && curInode !== inode) || st.size < offset) {
        resetReader(0, curInode);
      } else if (!inode) {
        inode = curInode;
      }
      while (!stopped && offset < st.size) {
        const toRead = Math.min(MAX_CHUNK_BYTES, st.size - offset);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        const text = remainder + buf.subarray(0, bytesRead).toString("utf8");
        const parts = text.split("\n");
        const nextRemainder = parts.pop() ?? "";
        remainder = nextRemainder.length > MAX_REMAINDER_CHARS ? "" : nextRemainder;
        dispatchLines(parts);
      }
    } catch {
      // Missing/transient ENOENT before first step is written; retry next tick.
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  };

  const attach = (nextSessionId: string, attachOpts?: { fromEnd?: boolean }) => {
    if (stopped) return;
    const trimmed = nextSessionId.trim();
    if (!trimmed || trimmed === sessionId) return;
    const resolved = resolveAgyTranscriptPath(trimmed, opts.appDataDir);
    if (!resolved) return;
    sessionId = trimmed;
    filePath = resolved;
    if (attachOpts?.fromEnd) {
      captureBaseline(resolved);
    } else {
      resetReader(0, "");
    }
    stopTimer();
    if (pollMs > 0) {
      timer = setInterval(syncNow, pollMs);
      timer.unref?.();
    }
  };

  return {
    attach,
    noteStdoutStep: (stepIndex: number) => {
      if (Number.isSafeInteger(stepIndex) && stepIndex > maxStdoutStep) {
        maxStdoutStep = stepIndex;
      }
    },
    syncNow,
    stop: () => {
      stopped = true;
      stopTimer();
    },
    getState: () => ({ maxStdoutStep, maxTranscriptStep, sessionId }),
  };
}
