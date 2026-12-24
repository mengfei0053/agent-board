import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  createAgyTranscriptFollower,
  formatAgyTranscriptLogEvent,
  parseAgyTranscriptLine,
  readAgyTranscriptSnapshot,
  resolveAgyTranscriptPath,
  toUsageStepUpdateEvent,
  type AgyTranscriptStep,
} from "./agyTranscript.js";

function makeTranscriptFile(root: string, sessionId: string, lines: object[]): string {
  const path = resolveAgyTranscriptPath(sessionId, root)!;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
  return path;
}

describe("agyTranscript path and line parsing", () => {
  it("validates session ids and rejects traversal or invalid characters", () => {
    const root = "/tmp/agy-root";
    assert.equal(
      resolveAgyTranscriptPath("fb53508e-0157-4a98-94c6-24b48d6bc062", root),
      "/tmp/agy-root/brain/fb53508e-0157-4a98-94c6-24b48d6bc062/.system_generated/logs/transcript.jsonl",
    );
    for (const bad of ["", "  ", "../escape", "a/b", "a\\b", ".hidden", "id\0bad"]) {
      assert.equal(resolveAgyTranscriptPath(bad, root), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });

  it("keeps USER_INPUT available for local matching but out of transcript log events", () => {
    const step = parseAgyTranscriptLine(JSON.stringify({
      step_index: 1, type: "USER_INPUT", status: "DONE", content: "private instruction",
    }));
    assert.equal(step?.userInput, "private instruction");
    assert.doesNotMatch(JSON.stringify(formatAgyTranscriptLogEvent(step!)), /private instruction/);
  });

  it("parses PLANNER_RESPONSE usage, summary, and JSON-quoted tool_calls", () => {
    const step = parseAgyTranscriptLine(JSON.stringify({
      step_index: 121,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-07T06:53:18Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 13157,
      cache_read_tokens: 185722,
      output_tokens: 291,
      content: "已完成配置。\n接下来启动本地预览。",
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: "\"npx vite --port 4179 --strictPort\"",
            IsDaemon: "true",
            WaitMsBeforeAsync: "2500",
            toolSummary: "\"Start Vite dev server\"",
          },
        },
      ],
    }));
    assert.ok(step);
    assert.equal(step.stepIndex, 121);
    assert.equal(step.model, "gemini-4-neon-xhigh");
    assert.equal(step.summary, "已完成配置。 接下来启动本地预览。");
    assert.deepEqual(step.usage, { inputTokens: 13157, outputTokens: 291, cacheReadTokens: 185722 });
    assert.deepEqual(step.toolCalls?.[0], {
      name: "run_command",
      args: {
        CommandLine: "npx vite --port 4179 --strictPort",
        IsDaemon: true,
        WaitMsBeforeAsync: 2500,
        toolSummary: "Start Vite dev server",
      },
    });
    assert.deepEqual(toUsageStepUpdateEvent(step), {
      event: "step_update",
      step_update: {
        step_type: "agent_response",
        state: "DONE",
        step_index: 121,
        model: "gemini-4-neon-xhigh",
        usage: { input_tokens: 13157, output_tokens: 291, cache_read_tokens: 185722 },
      },
    });
  });

  it("parses background task start and completion messages", () => {
    const started = parseAgyTranscriptLine(JSON.stringify({
      step_index: 140,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-07T07:17:09Z",
      content: "Created At: 2026-12-07T15:17:09+08:00\nTool is running as a background task with task id: conv-1/task-140\nTask Description: cd /app && npx vite --port 4179",
    }));
    assert.deepEqual(started?.backgroundTask, {
      id: "conv-1/task-140",
      stepIndex: 140,
      state: "running",
      description: "cd /app && npx vite --port 4179",
    });

    const finishedOk = parseAgyTranscriptLine(JSON.stringify({
      step_index: 145,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-07T07:20:00Z",
      content: "[Message] Task id \"conv-1/task-140\" finished with result:\nDuration: 11s\nCommand exited with code 0.",
    }));
    assert.deepEqual(finishedOk?.backgroundTask, {
      id: "conv-1/task-140",
      stepIndex: 140,
      state: "succeeded",
      exitCode: 0,
    });

    const finishedFail = parseAgyTranscriptLine(JSON.stringify({
      step_index: 146,
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      content: "Task id \"conv-1/task-141\" finished with result:\nCommand exited with code 1.",
    }));
    assert.deepEqual(finishedFail?.backgroundTask, {
      id: "conv-1/task-141",
      stepIndex: 141,
      state: "failed",
      exitCode: 1,
    });
  });

  it("ignores malformed or incomplete lines", () => {
    assert.equal(parseAgyTranscriptLine("not json"), null);
    assert.equal(parseAgyTranscriptLine("{}"), null);
    assert.equal(parseAgyTranscriptLine(JSON.stringify({ step_index: -1, type: "GENERIC", status: "DONE" })), null);
    assert.equal(parseAgyTranscriptLine(JSON.stringify({ step_index: 1, type: "", status: "DONE" })), null);
  });
});

describe("createAgyTranscriptFollower & readAgyTranscriptSnapshot", () => {
  it("skips prior round steps on resume, captures head-of-line blocked steps, and handles partial writes", (t) => {
    const root = mkdtempSync(join(tmpdir(), "board-agy-transcript-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sessionId = "conv-resume-1";
    const file = makeTranscriptFile(root, sessionId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T06:00:00Z" },
      { step_index: 10, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 999, output_tokens: 99 },
    ]);

    const seen: Array<{ step: AgyTranscriptStep; behindStdout: boolean }> = [];
    const follower = createAgyTranscriptFollower({
      appDataDir: root,
      pollIntervalMs: 0,
      onStep: (step, info) => seen.push({ step, behindStdout: info.behindStdout }),
    });
    t.after(() => follower.stop());

    follower.attach(sessionId, { fromEnd: true });
    follower.syncNow();
    assert.equal(seen.length, 0, "prior round steps must not be replayed");

    // Stdout reports step 11 (background vite), then stalls.
    follower.noteStdoutStep(11);
    const step11 = JSON.stringify({
      step_index: 11,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-07T07:00:00Z",
      content: "Tool is running as a background task with task id: conv-resume-1/task-11\nTask Description: npx vite",
    });
    const step12 = JSON.stringify({
      step_index: 12,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-07T07:02:00Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 500,
      output_tokens: 80,
      cache_read_tokens: 10000,
      content: "正在检查截图",
    });
    // Append step 11 plus half of step 12 (simulate partial line write)
    appendFileSync(file, `${step11}\n${step12.slice(0, 30)}`);
    follower.syncNow();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].step.stepIndex, 11);
    assert.equal(seen[0].behindStdout, false);

    // Finish writing step 12
    appendFileSync(file, `${step12.slice(30)}\n`);
    follower.syncNow();
    follower.syncNow(); // idempotent
    assert.equal(seen.length, 2);
    assert.equal(seen[1].step.stepIndex, 12);
    assert.equal(seen[1].behindStdout, true);
    const formatted = formatAgyTranscriptLogEvent(seen[1].step);
    assert.equal(formatted.type, "agy_transcript_step");
    assert.equal(formatted.stepIndex, 12);
    assert.equal(follower.getState().maxTranscriptStep, 12);

    // Snapshot reflects running background step until finished message arrives
    const snapRunning = readAgyTranscriptSnapshot(sessionId, { appDataDir: root });
    assert.equal(snapRunning?.lastStepIndex, 12);
    assert.equal(snapRunning?.runningBackgroundSteps, 1);

    appendFileSync(
      file,
      `${JSON.stringify({
        step_index: 13,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-07T07:03:00Z",
        content: 'Task id "conv-resume-1/task-11" finished with result:\nCommand exited with code 0.',
      })}\n`,
    );
    const snapDone = readAgyTranscriptSnapshot(sessionId, { appDataDir: root });
    assert.equal(snapDone?.lastStepIndex, 13);
    assert.equal(snapDone?.runningBackgroundSteps, 0);
  });
});
