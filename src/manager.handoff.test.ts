import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { clearHandlesForTests, createDraft, handoffTask, startTask, stopTask } from "./manager.js";
import { runners } from "./runners/index.js";
import {
  disableMemoryStoreForTests, enableMemoryStoreForTests, failNextPersistForTests,
  flushPersist, getTask, setPersistDryRunForTests, upsertTask,
} from "./store.js";
import { buildHandoffPrompt } from "./taskHandoff.js";
import type { Task } from "./types.js";

const originals = { ...runners };
let workspaceId: string;
let starts: Task[];

async function seed(patch: Partial<Task> = {}) {
  const draft = await createDraft({ kind: "pi", workspaceId, prompt: "Remove the old button", model: "old-model" });
  return upsertTask({
    ...draft,
    status: "stopped",
    iteration: 2,
    thinkingEffort: "high",
    sessionId: "foreign-session",
    error: "previous error",
    prompts: [...draft.prompts!, { iteration: 2, prompt: "Also remove its page" }],
    outputs: [{ iteration: 1, text: "Button removed" }, { iteration: 2, text: "Page cleanup pending" }],
    followups: [{ id: "todo-test", prompt: "Run the tests" }],
    ...patch,
  });
}

describe("task handoff", () => {
  beforeEach(() => {
    clearHandlesForTests();
    workspaceId = enableMemoryStoreForTests();
    starts = [];
    runners.claude = { start(task, _hooks, opts) {
      assert.equal(opts?.continuePrompt, undefined);
      starts.push(task);
      return { stop() {} };
    } };
  });

  afterEach(() => {
    clearHandlesForTests();
    Object.assign(runners, originals);
    disableMemoryStoreForTests();
  });

  it("starts a fresh Agent session with prior instructions and progress on the same task", async () => {
    const before = await seed();
    const next = await handoffTask(before.id, "claude", "  opus  ", 2);
    assert.equal(next.id, before.id);
    assert.equal(next.cwd, before.cwd);
    assert.equal(next.workspaceId, before.workspaceId);
    assert.equal(next.kind, "claude");
    assert.equal(next.model, "opus");
    assert.equal(next.status, "queued");
    assert.equal(next.iteration, 3);
    assert.equal(next.sessionId, undefined);
    assert.equal(next.error, undefined);
    assert.equal(next.prompt, before.prompt);
    assert.deepEqual(next.outputs, before.outputs);
    assert.deepEqual(next.prompts?.slice(0, 2), before.prompts);
    assert.match(next.prompts?.[2]?.prompt || "", /pi → claude/);
    assert.deepEqual(next.followups, before.followups);
    assert.equal(starts.length, 1);
    assert.equal(starts[0]?.sessionId, undefined);
    assert.equal(starts[0]?.model, "opus");
    for (const text of ["Remove the old button", "Also remove its page", "Button removed", "Page cleanup pending", "previous error"]) {
      assert.ok(starts[0]?.prompt.includes(text), text);
    }
    assert.ok(!starts[0]?.prompt.includes("foreign-session"));
    assert.ok(!starts[0]?.prompt.includes("Run the tests"));
  });

  it("keeps legacy output and does not require a source session", async () => {
    const task = await seed({ sessionId: undefined, status: "archived", outputs: undefined, output: "Legacy progress" });
    const next = await handoffTask(task.id, "claude", undefined, task.iteration);
    assert.equal(next.outputs?.[0]?.text, "Legacy progress");
    assert.match(starts[0]!.prompt, /Legacy progress/);
  });

  it("rejects active, stale, same-agent and hosted-bot targets before dispatch", async () => {
    const active = await seed({ status: "running" });
    await assert.rejects(handoffTask(active.id, "claude", "opus", 2), /请先停止/);
    const stopped = await seed();
    await assert.rejects(handoffTask(stopped.id, "claude", "opus", 1), /轮次已变化/);
    await assert.rejects(handoffTask(stopped.id, "pi", "other", 2), /请选择其他/);
    await assert.rejects(handoffTask(stopped.id, "grok", undefined, 2), /托管 Grok/);
    assert.deepEqual(getTask(stopped.id), stopped);
    assert.equal(starts.length, 0);
  });

  it("doesn't launch if the write fails", async () => {
    const task = await seed();
    await flushPersist();
    setPersistDryRunForTests(true);
    failNextPersistForTests("task", new Error("disk full"));
    await assert.rejects(handoffTask(task.id, "claude", "opus", 2), /disk full/);
    assert.deepEqual(getTask(task.id), task);
    assert.equal(starts.length, 0);
  });

  it("serializes duplicate handoffs", async () => {
    const task = await seed();
    const results = await Promise.allSettled([
      handoffTask(task.id, "claude", "opus", 2),
      handoffTask(task.id, "claude", "sonnet", 2),
    ]);
    assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected"]);
    assert.equal(starts.length, 1);
    assert.equal(getTask(task.id)?.model, "opus");
  });

  it("waits for a manually stopped runner to actually exit", async () => {
    let exited!: () => void;
    const settled = new Promise<void>((resolve) => { exited = resolve; });
    runners.pi = { start(_task, hooks) {
      hooks.onStatus({ status: "running" });
      return { stop() {}, settled };
    } };
    const task = await createDraft({ kind: "pi", workspaceId, prompt: "original", model: "old-model" });
    await startTask(task.id);
    await stopTask(task.id);
    const handoff = handoffTask(task.id, "claude", "opus", 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(starts.length, 0);
    exited();
    assert.equal((await handoff).kind, "claude");
    assert.equal(starts.length, 1);
  });

  it("keeps bounded excerpts of the original task and newest progress", async () => {
    const task = await seed({
      prompt: `START${"字".repeat(60_000)}END`,
      outputs: Array.from({ length: 30 }, (_, index) => ({ iteration: index + 1, text: `${"a".repeat(20_000)}tail-${index + 1}` })),
    });
    const prompt = buildHandoffPrompt(task);
    assert.ok(prompt.length < 32_000);
    assert.match(prompt, /START.*\n…（已截断）…\n.*END/);
    assert.match(prompt, /tail-30/);
    assert.match(prompt, /更早的轮次已省略/);
  });
});
