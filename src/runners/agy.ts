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
  const args = ["--output-format", "stream-json"];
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

export const agyRunner: Runner = {
  start(task, hooks, opts) {
    if (opts?.continuePrompt?.trim() && !task.sessionId) {
      hooks.onLog(JSON.stringify({ type: "continue_new_session", kind: "agy" }));
    }
    const parseUsage = createUsageParser("agy");
    return spawnLogged(resolveCliCommand("agy"), buildAgyArgs(task, opts), task.cwd, hooks, {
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
        if (ev.event === "result") {
          const usage = parseUsage(ev);
          if (usage) h.onUsage?.(usage);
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
