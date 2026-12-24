import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveCliCommand } from "../cliPaths.js";
import { isSshPath } from "../sshWorkspace.js";
import type { Task } from "../types.js";
import {
  createAgyTranscriptFollower,
  formatAgyTranscriptLogEvent,
  toUsageStepUpdateEvent,
} from "./agyTranscript.js";
import { spawnLogged } from "./common.js";
import { fields } from "./eventFields.js";
import { mergeContinueWithoutSession } from "./promptForRun.js";
import type { Runner, RunnerStartOptions } from "./types.js";
import { createUsageParser } from "./usageFromEvent.js";

function agyPrompt(task: Pick<Task, "prompt" | "sessionId">, followUp?: string): string {
  return followUp && !task.sessionId
    ? mergeContinueWithoutSession(task.prompt, followUp)
    : followUp || task.prompt;
}

export function buildAgyArgs(
  task: Pick<Task, "prompt" | "sessionId" | "model" | "thinkingEffort">,
  opts?: Pick<RunnerStartOptions, "continuePrompt" | "logFile">,
): string[] {
  const followUp = opts?.continuePrompt?.trim();
  const args = ["--output-format", "stream-json", "--dangerously-skip-permissions"];
  if (followUp && task.sessionId) args.push("--resume", task.sessionId);
  if (task.model) args.push("--model", task.model);
  if (task.thinkingEffort) args.push("--effort", task.thinkingEffort);
  const logFile = opts?.logFile?.trim();
  if (logFile && !logFile.includes("\0")) args.push("--log-file", logFile);
  args.push(`--print=${agyPrompt(task, followUp)}`);
  return args;
}

function prepareLogFile(rawPath: string | undefined): string | undefined {
  const logPath = rawPath?.trim();
  if (!logPath || logPath.includes("\0")) return undefined;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, "");
    return logPath;
  } catch (err) {
    console.warn(`[agy] failed to prepare log file ${logPath}:`, err);
    return undefined;
  }
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  try { return fields(JSON.parse(line)); } catch { return undefined; }
}

// Persisted in Task.lastEvent, only for a failure before AGY accepted the prompt.
export const AGY_UNDELIVERED = "agy_prompt_undelivered";
export const AGY_UNCERTAIN = "agy_prompt_uncertain";
const CASCADE_TIMEOUT = "timeout waiting for cascade to start running";

function matchesUserInput(content: string, prompt: string): boolean {
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(content)?.[1] ?? content;
  return request.trim() === prompt.trim();
}

function failedBeforeSession(result: Record<string, unknown> | undefined): boolean {
  return result?.status === "ERROR" && result.num_turns === 0 &&
    result.conversation_id === "" && result.response === "" &&
    typeof result.error === "string" && result.error.startsWith("Eligibility check failed:");
}

// Match the CLI's terminal diagnostic, not individual tool permission errors.
const headlessPermissionDenial = /^(?:jetski|agy): no output produced\s*[—–-]\s*a tool required the "([\w.-]+)" permission that headless mode cannot prompt for, so it was auto-denied\./i;

export const agyRunner: Runner = {
  start(task, hooks, opts) {
    const resumed = Boolean(opts?.continuePrompt?.trim() && task.sessionId);
    if (opts?.continuePrompt?.trim() && !task.sessionId) {
      hooks.onLog(JSON.stringify({ type: "continue_new_session", kind: "agy" }));
    }
    const remote = isSshPath(task.cwd);
    const logFile = remote ? undefined : prepareLogFile(opts?.logFile);
    const args = buildAgyArgs(task, { ...opts, logFile });
    const parseUsage = createUsageParser("agy", () => performance.now(), {
      resumed,
      configuredModel: task.model,
    });
    const sentPrompt = agyPrompt(task, opts?.continuePrompt?.trim());
    let eligibilityFailed = false;
    let sawSessionActivity = false;
    let cascadeTimeout = false;
    let cascadeDiagnostic = false;
    let inputRecorded = false;
    const follower = createAgyTranscriptFollower({
      onStep: (step, { behindStdout }) => {
        // Includes USER_INPUT even if stdout is blocked or arrives out of order.
        if (step.type === "USER_INPUT" && step.status === "DONE" && step.userInput) {
          inputRecorded ||= matchesUserInput(step.userInput, sentPrompt);
        }
        sawSessionActivity = true;
        const usageEv = toUsageStepUpdateEvent(step);
        if (usageEv) parseUsage(usageEv);
        if (behindStdout || step.backgroundTask) {
          hooks.onLog(JSON.stringify(formatAgyTranscriptLogEvent(step)));
        }
        if (behindStdout) {
          hooks.onStatus({ lastEvent: "agy_transcript_step" });
        }
      },
    });
    if (!remote && resumed && task.sessionId) {
      follower.attach(task.sessionId, { fromEnd: true });
    }
    let deniedPermission: string | undefined;
    let hasResponse = false;
    const handle = spawnLogged(resolveCliCommand("agy"), args, task.cwd, {
      ...hooks,
      onLog: (line, source) => {
        if (source === "stderr") {
          deniedPermission ??= headlessPermissionDenial.exec(line.trim())?.[1];
          cascadeDiagnostic ||= line.trim() === `error: ${CASCADE_TIMEOUT}`;
        }
        hooks.onLog(line, source);
      },
      onStatus: (patch) => {
        const timedOut = cascadeTimeout || (cascadeDiagnostic && patch.status === "failed");
        if ((eligibilityFailed || timedOut) && (patch.status === "failed" || patch.status === "succeeded")) {
          // Drain any transcript writes between the result and process exit.
          follower.syncNow();
          if (timedOut) {
            // init and num_turns may describe an existing session. A timeout
            // alone proves neither delivery nor that work has not started.
            patch = {
              ...patch,
              status: "failed",
              lastEvent: inputRecorded ? "agy_cascade_timeout" : AGY_UNCERTAIN,
              error: inputRecorded
                ? "AGY 执行引擎启动超时。会话已记录本轮指令，执行进度未知，请先核对结果。"
                : "AGY 执行引擎启动超时，本轮指令送达状态不明。请核对上轮指令和执行结果后再提交。",
            };
          } else if (!sawSessionActivity) {
            patch = {
              ...patch,
              status: "failed",
              lastEvent: AGY_UNDELIVERED,
              error: "AGY 资格检查失败，本轮指令未送达。可点击「继续」重试，或输入新指令替代。",
            };
          }
        }
        // agy can report SUCCESS with an empty response and exit 0 after an auto-denial.
        if (patch.status === "succeeded" && deniedPermission && !hasResponse) {
          patch = {
            ...patch,
            status: "failed",
            error: `agy produced no output: headless mode automatically denied ${deniedPermission} permission because it cannot prompt for approval.`,
          };
        }
        hooks.onStatus(patch);
      },
    }, {
      cliKind: "agy",
      workspaceId: task.workspaceId,
      workspaceMcp: opts?.workspaceMcp,
      getStatus: () => task.status,
      // A resumed CLI can emit its final result and leave the process alive.
      settleLine: (line) => {
        const ev = parseEvent(line);
        return ev?.event === "result" && fields(ev.result)?.status === "SUCCESS";
      },
      settleExitGraceMs: 10_000,
      classifyLine: (line, h) => {
        const ev = parseEvent(line);
        if (!ev || typeof ev.event !== "string") return;
        // Only a standalone pre-session refusal is safe to retry. Any other
        // protocol activity, even an init without a response, rules it out.
        if (ev.event === "result" && failedBeforeSession(fields(ev.result))) {
          eligibilityFailed = true;
        } else {
          sawSessionActivity = true;
        }
        if (ev.event === "step_update") {
          const stepIndex = fields(ev.step_update)?.step_index;
          if (typeof stepIndex === "number" && Number.isSafeInteger(stepIndex)) {
            follower.noteStdoutStep(stepIndex);
          }
        }
        // Flush any transcript steps missed by blocked stdout before finalizing round usage.
        if (ev.event === "result") follower.syncNow();
        const usage = parseUsage(ev);
        if (usage) h.onUsage?.(usage);
        if (ev.event === "result") {
          const result = fields(ev.result);
          cascadeTimeout = result?.status === "ERROR" && result.error === CASCADE_TIMEOUT;
          if (result?.status === "SUCCESS" && typeof result.response === "string" && result.response.trim()) {
            hasResponse = true;
          }
        }
        const id = ev.event === "init" && typeof ev.conversation_id === "string"
          ? ev.conversation_id.trim() : "";
        if (id) {
          if (!remote) follower.attach(id, { fromEnd: false });
          if (id !== task.sessionId) {
            task.sessionId = id;
            h.onStatus({ sessionId: id });
          }
        }
        h.onStatus({ lastEvent: ev.event });
      },
    });
    handle.settled?.finally(() => follower.stop());
    return {
      ...handle,
      stop: () => {
        follower.stop();
        handle.stop();
      },
      stopAndWait: handle.stopAndWait
        ? async (timeoutMs) => {
            follower.stop();
            await handle.stopAndWait!(timeoutMs);
          }
        : undefined,
      getDiagnostics: () => {
        const state = follower.getState();
        return {
          maxStdoutStep: state.maxStdoutStep >= 0 ? state.maxStdoutStep : undefined,
          maxTranscriptStep: state.maxTranscriptStep >= 0 ? state.maxTranscriptStep : undefined,
          ...(logFile ? { logFile } : {}),
        };
      },
    };
  },
};
