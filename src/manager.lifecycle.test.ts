import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner, RunnerHooks } from "./runners/types.js";
import { runners } from "./runners/index.js";
import {
  clearHandlesForTests,
  createDraft,
  dispatchFollowup,
  enqueueFollowup,
  interruptAgyFollowup,
  moveTask,
  resumeSucceededFollowups,
  startTask,
  steerTask,
  stopTask,
} from "./manager.js";
import {
  appendLog,
  disableMemoryStoreForTests,
  durableWaiterCountForTests,
  enableMemoryStoreForTests,
  getTask,
  readLogTail,
  setDurableDelayForTests,
  upsertTask,
} from "./store.js";

const originalPi = runners.pi;
const originalAgy = runners.agy;
let workspaceId = "";

function deferredVoid() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("task operation lock and fresh runs", () => {
  beforeEach(() => {
    workspaceId = enableMemoryStoreForTests();
    clearHandlesForTests();
    runners.pi = originalPi;
  });

  afterEach(() => {
    setDurableDelayForTests(null);
    clearHandlesForTests();
    runners.pi = originalPi;
    runners.agy = originalAgy;
    disableMemoryStoreForTests();
  });

  it("does not leave a runner running after move-to-draft overlaps start", async () => {
    const events: string[] = [];
    const held: Runner = {
      start(_task, hooks) {
        events.push("start");
        hooks.onStatus({ status: "running", pid: 9, startedAt: new Date().toISOString() });
        return {
          stop() {
            events.push("stop");
          },
        };
      },
    };
    runners.pi = held;
    const draft = await createDraft({
      kind: "pi",
      workspaceId,
      prompt: "overlap",
      title: "overlap",
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setDurableDelayForTests(gate);
    const startP = startTask(draft.id);
    const deadline = Date.now() + 1000;
    while (durableWaiterCountForTests() < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(durableWaiterCountForTests(), 1);
    const moveP = moveTask(draft.id, "draft");
    setDurableDelayForTests(null);
    release();
    await startP;
    await moveP;
    assert.equal(getTask(draft.id)?.status, "draft");
    assert.deepEqual(events, ["start", "stop"]);
  });

  it("fresh start resets iteration and drops prior round logs", async () => {
    runners.pi = {
      start(_task, hooks) {
        hooks.onStatus({ status: "running", pid: 3 });
        return { stop() {} };
      },
    };
    const draft = await createDraft({
      kind: "pi",
      workspaceId,
      prompt: "original",
      title: "fresh",
    });
    const cur = getTask(draft.id)!;
    upsertTask({
      ...cur,
      iteration: 3,
      status: "stopped",
      prompts: [
        { iteration: 1, prompt: "original", at: cur.createdAt },
        { iteration: 2, prompt: "old-continue", at: cur.createdAt },
        { iteration: 3, prompt: "older", at: cur.createdAt },
      ],
      outputs: [{ iteration: 2, text: "old answer" }],
      output: "old answer",
    });
    appendLog(draft.id, JSON.stringify({ type: "continue", iteration: 2, prompt: "old-continue" }));
    appendLog(draft.id, JSON.stringify({ type: "result", result: "old answer" }));
    const started = await startTask(draft.id);
    assert.equal(started.iteration, 1);
    assert.equal(started.prompts?.length, 1);
    assert.equal(started.prompts?.[0]?.prompt, "original");
    assert.equal(started.output, undefined);
    const lines = readLogTail(draft.id, 50);
    assert.equal(lines.some((l) => l.includes("old-continue")), false);
    assert.ok(lines.some((l) => l.includes('"start"')));
  });

  it("drains durable followups FIFO once per successful run without a browser", async () => {
    const hooks: RunnerHooks[] = [];
    const sent: string[] = [];
    runners.pi = {
      start(_task, callbacks, opts) {
        hooks.push(callbacks);
        if (opts?.continuePrompt) sent.push(opts.continuePrompt);
        callbacks.onStatus({ status: "running" });
        return { stop() {} };
      },
    };
    const { id } = await createDraft({ kind: "pi", workspaceId, prompt: "initial" });
    await startTask(id);
    await enqueueFollowup(id, "first");
    const { followups } = await enqueueFollowup(id, "second");
    hooks[0]!.onStatus({ status: "blocked" });
    assert.deepEqual(sent, []);
    await assert.rejects(dispatchFollowup(id, followups![0]!.id, "steer"), /不支持/);
    hooks[0]!.onStatus({ status: "succeeded" });
    hooks[0]!.onStatus({ status: "succeeded" }); // stale runner callback
    await assert.rejects(dispatchFollowup(id, followups![0]!.id, "continue"), /已不存在/);
    assert.deepEqual(sent, ["first"]);
    assert.deepEqual(getTask(id)?.followups, followups!.slice(1));
    hooks[1]!.onStatus({ status: "succeeded" });
    await new Promise<void>((done) => setImmediate(done));
    assert.deepEqual(sent, ["first", "second"]);
    assert.deepEqual(getTask(id)?.followups, []);
    assert.deepEqual(getTask(id)?.prompts?.map(p => p.prompt), ["initial", "first", "second"]);
  });

  it("continues an AGY followup in the original session only after a successful round", async () => {
    const runs: { sessionId?: string; prompt?: string; hooks: RunnerHooks }[] = [];
    runners.agy = {
      start(task, hooks, opts) {
        runs.push({ sessionId: task.sessionId, prompt: opts?.continuePrompt, hooks });
        hooks.onStatus({ status: "running", sessionId: "agy-session" });
        return { stop() {} };
      },
    };
    const { id } = await createDraft({ kind: "agy", workspaceId, prompt: "initial" });
    await startTask(id);
    await enqueueFollowup(id, "send later");
    assert.equal(runs.length, 1);
    runs[0]!.hooks.onStatus({ status: "succeeded" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(runs.map(({ sessionId, prompt }) => [sessionId, prompt]), [
      [undefined, undefined], ["agy-session", "send later"],
    ]);
    assert.equal(getTask(id)?.iteration, 2);
    assert.deepEqual(getTask(id)?.followups, []);
  });

  it("interrupts only the confirmed AGY round, waits for exit, and dispatches the selected followup first", async () => {
    const sessionId = "agy-original";
    const pending = deferredVoid();
    const stopping = deferredVoid();
    let reportSession = () => {};
    const runs: { sessionId?: string; prompt?: string }[] = [];
    runners.agy = {
      start(task, hooks, opts) {
        runs.push({ sessionId: task.sessionId, prompt: opts?.continuePrompt });
        const first = runs.length === 1;
        hooks.onStatus(first ? { status: "running" } : { status: "running", sessionId });
        if (first) reportSession = () => hooks.onStatus({ sessionId });
        return {
          stop() {
            if (!first) return;
            hooks.onStatus({ status: "succeeded" }); // late status must not drain the FIFO head
            stopping.resolve();
          },
          settled: first ? pending.promise : Promise.resolve(),
        };
      },
    };
    const { id } = await createDraft({ kind: "agy", workspaceId, prompt: "first round" });
    await startTask(id);
    await enqueueFollowup(id, "first queued");
    await enqueueFollowup(id, "selected");
    const { followups } = await enqueueFollowup(id, "last queued");
    const selected = followups![1]!;
    const expected = { iteration: 1, sessionId };
    await assert.rejects(interruptAgyFollowup(id, selected.id, expected), /尚未取得/);
    reportSession();
    await assert.rejects(interruptAgyFollowup(id, selected.id, { ...expected, iteration: 2 }), /轮次已变化/);
    await assert.rejects(interruptAgyFollowup(id, selected.id, { ...expected, sessionId: "stale" }), /会话已变化/);
    const request = interruptAgyFollowup(id, selected.id, expected);
    await stopping.promise;
    const duplicate = assert.rejects(interruptAgyFollowup(id, selected.id, expected), /轮次已变化/);
    assert.equal(runs.length, 1);
    assert.deepEqual(getTask(id)?.followups, followups);
    pending.resolve();
    const resumed = await request;
    await duplicate;
    assert.equal(resumed.iteration, 2);
    assert.equal(resumed.sessionId, sessionId);
    assert.deepEqual(runs, [{ sessionId: undefined, prompt: undefined }, { sessionId, prompt: "selected" }]);
    assert.deepEqual(resumed.followups, [followups![0], followups![2]]);
  });

  it("preserves the AGY queue on an exit timeout and blocks manual resume until exit", async () => {
    const pending = deferredVoid();
    const sessionId = "agy-slow";
    let starts = 0;
    runners.agy = { start(_task, hooks) {
      starts++;
      hooks.onStatus({ status: "running", sessionId });
      return { stop() {}, settled: pending.promise };
    } };
    const { id } = await createDraft({ kind: "agy", workspaceId, prompt: "initial" });
    await startTask(id);
    const { followups } = await enqueueFollowup(id, "try later");
    const item = followups![0]!;
    await assert.rejects(interruptAgyFollowup(id, item.id, { iteration: 1, sessionId }), /退出超时/);
    assert.deepEqual(getTask(id)?.followups, followups);
    await stopTask(id);
    await assert.rejects(dispatchFollowup(id, item.id, "continue"), /尚未退出/);
    pending.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(starts, 1);
    await dispatchFollowup(id, item.id, "continue");
    assert.equal(starts, 2);
  });

  it("preserves AGY queue order when resuming fails before the CLI starts", async () => {
    const sessionId = "agy-fail";
    let starts = 0;
    runners.agy = { start(_task, hooks) {
      if (++starts === 1) hooks.onStatus({ status: "running", sessionId });
      else queueMicrotask(() => hooks.onStatus({ status: "failed", lastEvent: "spawn_error" }));
      return { stop() {}, settled: Promise.resolve() };
    } };
    const { id } = await createDraft({ kind: "agy", workspaceId, prompt: "initial" });
    await startTask(id);
    await enqueueFollowup(id, "first");
    const { followups } = await enqueueFollowup(id, "selected");
    await interruptAgyFollowup(id, followups![1]!.id, { iteration: 1, sessionId });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(getTask(id)?.status, "failed");
    assert.deepEqual(getTask(id)?.followups, followups);
  });

  it("resumes a persisted successful queue but leaves a failed task for manual retry", async () => {
    const sent: string[] = [];
    runners.pi = {
      start(_task, hooks, opts) {
        sent.push(opts!.continuePrompt!);
        hooks.onStatus({ status: "failed" });
        return { stop() {} };
      },
    };
    const task = await createDraft({ kind: "pi", workspaceId, prompt: "initial" });
    upsertTask({ ...task, status: "succeeded", followups: [{ id: "a", prompt: "one" }, { id: "b", prompt: "two" }] });
    resumeSucceededFollowups();
    resumeSucceededFollowups();
    await new Promise<void>((done) => setImmediate(done));
    assert.deepEqual(sent, ["one"]);
    assert.equal(getTask(task.id)?.status, "failed");
    assert.deepEqual(getTask(task.id)?.followups, [{ id: "b", prompt: "two" }]);
    await dispatchFollowup(task.id, "b", "continue");
    assert.deepEqual(sent, ["one", "two"]);
  });

  it("keeps the queued prompt retryable when a runner cannot launch", async () => {
    const task = await createDraft({ kind: "pi", workspaceId, prompt: "initial" });
    const followups = [{ id: "a", prompt: "retry me" }];
    upsertTask({ ...task, status: "stopped", followups });
    runners.pi = { start() { throw new Error("launch failed"); } };
    await assert.rejects(dispatchFollowup(task.id, "a", "continue"), /launch failed/);
    assert.equal(getTask(task.id)?.status, "failed");
    assert.deepEqual(getTask(task.id)?.followups, followups);
  });

  it("rejects start when cwd is no longer an allowed directory", async () => {
    const draft = await createDraft({
      kind: "pi",
      workspaceId,
      prompt: "cwd",
      title: "cwd",
    });
    const file = join(mkdtempSync(join(tmpdir(), "ab-cwd-")), "not-a-dir");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, "x");
    upsertTask({ ...getTask(draft.id)!, cwd: file, status: "stopped" });
    await assert.rejects(startTask(draft.id), /not a directory|not found|outside/);
    assert.notEqual(getTask(draft.id)?.status, "queued");
  });

  it("steers a running task without interrupting it and appends to the current round prompt", async () => {
    const steeredPrompts: string[] = [];
    runners.pi = {
      start(_task, hooks) {
        hooks.onStatus({ status: "running", pid: 77, sessionId: "sess-live" });
        return {
          stop() {},
          steer(prompt: string) {
            steeredPrompts.push(prompt);
            return true;
          },
        };
      },
    };
    const draft = await createDraft({
      kind: "pi",
      workspaceId,
      prompt: "先分析主文档",
      title: "steer-test",
    });
    const started = await startTask(draft.id);
    assert.equal(started.status, "running");

    const steered = await steerTask(draft.id, "  两个进样器说明书也需要分析  ");
    assert.equal(steered.status, "running");
    assert.equal(steered.iteration, 1);
    assert.deepEqual(steeredPrompts, ["两个进样器说明书也需要分析"]);
    assert.match(steered.prompts?.[0]?.prompt || "", /先分析主文档/);
    assert.match(steered.prompts?.[0]?.prompt || "", /【追加提示词】\n两个进样器说明书也需要分析/);
  });
});
