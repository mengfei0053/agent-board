import { resolveCliCommand } from "../cliPaths.js";
import type { Task } from "../types.js";
import { spawnLogged } from "./common.js";
import { fields } from "./eventFields.js";
import { mergeContinueWithoutSession } from "./promptForRun.js";
import type { Runner, RunnerStartOptions } from "./types.js";
import { createUsageParser } from "./usageFromEvent.js";

export function buildAgyArgs(
  task: Pick<Task, "prompt" | "sessionId" | "model" | "thinkingEffort">,
  opts?: Pick<RunnerStartOptions, "continuePrompt">,
): string[] {
  const followUp = opts?.continuePrompt?.trim();
  const args = ["--output-format", "stream-json", "--dangerously-skip-permissions"];
  if (followUp && task.sessionId) args.push("--resume", task.sessionId);
  if (task.model) args.push("--model", task.model);
  if (task.thinkingEffort) args.push("--effort", task.thinkingEffort);
  const prompt = followUp && !task.sessionId
    ? mergeContinueWithoutSession(task.prompt, followUp)
    : followUp || task.prompt;
  args.push(`--print=${prompt}`);
  return args;
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  try { return fields(JSON.parse(line)); } catch { return undefined; }
}

// Match the CLI's terminal diagnostic, not individual tool permission errors.
const headlessPermissionDenial = /^(?:jetski|agy): no output produced\s*[—–-]\s*a tool required the "([\w.-]+)" permission that headless mode cannot prompt for, so it was auto-denied\./i;

export const agyRunner: Runner = {
  start(task, hooks, opts) {
    if (opts?.continuePrompt?.trim() && !task.sessionId) {
      hooks.onLog(JSON.stringify({ type: "continue_new_session", kind: "agy" }));
    }
    const args = buildAgyArgs(task, opts);
    const parseUsage = createUsageParser("agy", () => performance.now(), {
      resumed: Boolean(opts?.continuePrompt?.trim() && task.sessionId),
      configuredModel: task.model,
    });
    let deniedPermission: string | undefined;
    let hasResponse = false;
    return spawnLogged(resolveCliCommand("agy"), args, task.cwd, {
      ...hooks,
      onLog: (line, source) => {
        if (source === "stderr") {
          deniedPermission ??= headlessPermissionDenial.exec(line.trim())?.[1];
        }
        hooks.onLog(line, source);
      },
      onStatus: (patch) => {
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
        const usage = parseUsage(ev);
        if (usage) h.onUsage?.(usage);
        if (ev.event === "result") {
          const result = fields(ev.result);
          if (result?.status === "SUCCESS" && typeof result.response === "string" && result.response.trim()) {
            hasResponse = true;
          }
        }
        const id = ev.event === "init" && typeof ev.conversation_id === "string"
          ? ev.conversation_id.trim() : "";
        if (id && id !== task.sessionId) {
          task.sessionId = id;
          h.onStatus({ sessionId: id });
        }
        h.onStatus({ lastEvent: ev.event });
      },
    });
  },
};
