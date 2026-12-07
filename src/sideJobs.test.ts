import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  finalizeRunningSideJobs,
  mergeSideJobs,
  sideJobsFromLogLine,
} from "./sideJobs.js";

const at = "2026-01-01T00:00:00.000Z";

describe("sideJobsFromLogLine", () => {
  it("returns [] for non-json / irrelevant", () => {
    assert.deepEqual(sideJobsFromLogLine("plain", at), []);
    assert.deepEqual(sideJobsFromLogLine("{", at), []);
    assert.deepEqual(
      sideJobsFromLogLine(JSON.stringify({ type: "result", result: "ok" }), at),
      [],
    );
  });

  it("handles pi tool_execution_start/end for agent tools", () => {
    const start = sideJobsFromLogLine(
      JSON.stringify({
        type: "tool_execution_start",
        toolName: "Agent",
        toolCallId: "t1",
        args: { description: "research X", subagent_type: "explore" },
      }),
      at,
    );
    assert.equal(start.length, 1);
    assert.equal(start[0].id, "t1");
    assert.equal(start[0].kind, "agent");
    assert.equal(start[0].status, "running");
    assert.match(start[0].title || "", /research X/);

    const end = sideJobsFromLogLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolName: "Agent",
        toolCallId: "t1",
        result: { status: "completed" },
      }),
      at,
    );
    assert.equal(end[0].status, "succeeded");
    assert.equal(end[0].endedAt, at);
  });

  it("classifies background bash and monitor", () => {
    const bg = sideJobsFromLogLine(
      JSON.stringify({
        type: "tool_start",
        name: "Bash",
        id: "b1",
        input: { command: "sleep 10", run_in_background: true },
      }),
      at,
    );
    assert.equal(bg[0]?.kind, "background");

    const mon = sideJobsFromLogLine(
      JSON.stringify({
        type: "tool_execution_start",
        toolName: "Await",
        toolCallId: "m1",
        args: { description: "wait job" },
      }),
      at,
    );
    assert.equal(mon[0]?.kind, "monitor");
  });

  it("walks claude assistant tool_use blocks", () => {
    const updates = sideJobsFromLogLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu1",
              name: "Task",
              input: { prompt: "subtask" },
            },
          ],
        },
      }),
      at,
    );
    assert.equal(updates[0]?.kind, "task");
    assert.equal(updates[0]?.title, "subtask");
  });

  it("recognizes AGY step_update subagents, workflows, schedules, and daemon commands without foreground noise", () => {
    // Foreground run_command is ignored
    const fg = sideJobsFromLogLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "ls -la" } },
        },
      }),
      at,
    );
    assert.deepEqual(fg, []);

    // Daemon run_command is classified as background
    const daemon = sideJobsFromLogLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 72,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "npx vite --port 4179", IsDaemon: true, toolSummary: "Start Vite preview" },
          },
        },
      }),
      at,
    );
    assert.equal(daemon.length, 1);
    assert.equal(daemon[0].id, "agy-step-72");
    assert.equal(daemon[0].kind, "background");
    assert.equal(daemon[0].title, "Start Vite preview");
    assert.equal(daemon[0].summary, "daemon");

    // invoke_subagent ACTIVE -> DONE
    const subStart = sideJobsFromLogLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 80,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "invoke_subagent",
          tool_info: {
            name: "invoke_subagent",
            parameters: { Role: "Codebase Researcher", TypeName: "research", Model: "flash" },
          },
        },
      }),
      at,
    );
    assert.equal(subStart[0]?.id, "agy-step-80");
    assert.equal(subStart[0]?.kind, "agent");
    assert.equal(subStart[0]?.title, "Codebase Researcher");
    assert.equal(subStart[0]?.summary, "type=research · model=flash");

    const subEnd = sideJobsFromLogLine(
      JSON.stringify({
        event: "step_update",
        step_update: { step_index: 80, state: "DONE", step_type: "tool", tool_name: "invoke_subagent" },
      }),
      "2026-01-01T00:01:00.000Z",
    );
    const mergedSub = mergeSideJobs(mergeSideJobs(undefined, subStart)!, subEnd);
    assert.equal(mergedSub?.[0]?.status, "succeeded");
    assert.equal(mergedSub?.[0]?.endedAt, "2026-01-01T00:01:00.000Z");

    // run_workflow and schedule
    const wf = sideJobsFromLogLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 81,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_workflow",
          tool_info: { name: "run_workflow", parameters: { Description: "Fan-out audit" } },
        },
      }),
      at,
    );
    assert.equal(wf[0]?.kind, "task");
    assert.equal(wf[0]?.title, "Fan-out audit");

    const sched = sideJobsFromLogLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 82,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "schedule",
          tool_info: { name: "schedule", parameters: { Prompt: "Check build", DurationSeconds: 60 } },
        },
      }),
      at,
    );
    assert.equal(sched[0]?.kind, "monitor");
    assert.equal(sched[0]?.summary, "timer=60s");
  });

  it("tracks AGY transcript background task start and finish under the same step id", () => {
    const startUpdates = sideJobsFromLogLine(
      JSON.stringify({
        type: "agy_transcript_step",
        stepIndex: 140,
        stepType: "GENERIC",
        status: "RUNNING",
        at: "2026-12-07T07:17:09Z",
        backgroundTask: {
          id: "conv/task-140",
          stepIndex: 140,
          state: "running",
          description: "npx vite --port 4179",
        },
      }),
      at,
    );
    const created = mergeSideJobs(undefined, startUpdates);
    assert.equal(created?.length, 1);
    assert.equal(created?.[0]?.id, "agy-step-140");
    assert.equal(created?.[0]?.kind, "background");
    assert.equal(created?.[0]?.status, "running");

    const endUpdates = sideJobsFromLogLine(
      JSON.stringify({
        type: "agy_transcript_step",
        stepIndex: 145,
        stepType: "SYSTEM_MESSAGE",
        status: "DONE",
        at: "2026-12-07T07:20:00Z",
        backgroundTask: {
          id: "conv/task-140",
          stepIndex: 140,
          state: "succeeded",
          exitCode: 0,
        },
      }),
      at,
    );
    const updated = mergeSideJobs(created!, endUpdates);
    assert.equal(updated?.length, 1);
    assert.equal(updated?.[0]?.id, "agy-step-140");
    assert.equal(updated?.[0]?.status, "succeeded");
    assert.equal(updated?.[0]?.summary, "exit 0");
  });
});

describe("mergeSideJobs / finalizeRunningSideJobs", () => {
  it("creates and updates jobs; returns null when unchanged", () => {
    assert.equal(mergeSideJobs(undefined, []), null);
    const first = mergeSideJobs(undefined, [
      {
        id: "t1",
        kind: "agent",
        title: "A",
        status: "running",
        startedAt: at,
      },
    ]);
    assert.ok(first);
    assert.equal(first!.length, 1);

    const second = mergeSideJobs(first!, [
      { id: "t1", status: "succeeded", endedAt: at },
    ]);
    assert.equal(second![0].status, "succeeded");
    assert.equal(second![0].title, "A");

    assert.equal(
      mergeSideJobs(second!, [{ id: "t1", status: "succeeded", endedAt: at }]),
      null,
    );
  });

  it("finalizes running/unknown side jobs", () => {
    assert.equal(finalizeRunningSideJobs(undefined, at), null);
    const jobs = [
      { id: "1", kind: "agent" as const, title: "a", status: "running" as const },
      {
        id: "2",
        kind: "task" as const,
        title: "b",
        status: "succeeded" as const,
        endedAt: at,
      },
      { id: "3", kind: "monitor" as const, title: "c", status: "unknown" as const },
    ];
    const next = finalizeRunningSideJobs(jobs, "end", "stopped");
    assert.ok(next);
    assert.equal(next!.find((j) => j.id === "1")?.status, "stopped");
    assert.equal(next!.find((j) => j.id === "2")?.status, "succeeded");
    assert.equal(next!.find((j) => j.id === "3")?.endedAt, "end");
    assert.equal(finalizeRunningSideJobs(next!, at), null);
  });
});
