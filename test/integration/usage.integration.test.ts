import { after, it } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestDb, stopTestDb } from "./harness.js";
import { closePool, ensureSchema } from "../../src/db.js";
import { recordUsage } from "../../src/usageStats.js";
import type { RunnerUsage } from "../../src/usageRecord.js";

await startTestDb();
await ensureSchema();
const { app } = await import("../../src/server.js");
after(async () => { await closePool(); await stopTestDb(); });
const day = 86400000;
const row: RunnerUsage = { key: "first", input: 2, output: 4, cacheRead: 8, cacheWrite: 0, total: 14, costUsd: 0.25, requests: 1 };
function url(from: number, to: number, extra = "") { return `/api/usage?from=${from}&to=${to}&bucket=day${extra}`; }
async function read(url: string) {
  const resp = await app.request(url);
  const body = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(body));
  return body;
}

it("deduplicates by run and event, weights cache rate, reports coverage, filters [from,to) and survives reopening", async () => {
  recordUsage("a", "pi", row, day);
  recordUsage("a", "pi", row, day + 1);
  recordUsage("b", "codex", { ...row, input: 18, cacheRead: 2, cacheWrite: null, total: 24, requests: null, costUsd: null }, 2 * day);
  recordUsage("c", "pi", row, 3 * day);
  const r = await read(url(day, 3 * day));
  const expected = { records: 2, requests: 1, requestRecords: 1, tokens: 38, tokenRecords: 2, costUsd: 0.25, costRecords: 1, cacheRate: 10/30, cacheRecords: 2 };
  for (const [key, value] of Object.entries(expected)) assert.equal(r.summary[key], value, key);
  assert.deepEqual(r.trend.map((r: {start: number}) => r.start), [day, 2 * day]);
  assert.equal(r.byAgent.length, 2);
  await closePool();
  const onlyCodex = await read(url(day, 3 * day, "&agent=codex"));
  assert.equal(onlyCodex.summary.requests, null);
  assert.equal(onlyCodex.summary.costUsd, null);
  assert.equal(onlyCodex.summary.tokens, 24);
  const empty = await read(url(4*day, 5*day));
  assert.deepEqual(empty.byAgent, []);
  assert.equal(empty.summary.tokens, null);
});

it("groups by local midnight across a daylight-saving transition", async () => {
  const start = Date.parse("2026-03-08T05:00:00Z"), next = start + 23 * 3600000;
  recordUsage("dst1", "pi", row, next - 1);
  recordUsage("dst2", "pi", row, next);
  const r = await read(url(start, next + day, "&timezone=America%2FNew_York&offset=-300"));
  assert.deepEqual(r.trend.map((r: {start: number}) => r.start), [start, next]);
});

it("collects Start and Continue separately, excludes stale callbacks and retains usage after task deletion", async (t) => {
  const { initStore, flushPersist, getDefaultWorkspaceId } = await import("../../src/store.js");
  const { createDraft, startTask, continueTask, removeTasks } = await import("../../src/manager.js");
  const { runners } = await import("../../src/runners/index.js");
  await initStore();
  const original = runners.pi;
  t.after(async () => { runners.pi = original; await flushPersist(); });
  let stale: (() => void) | undefined;
  runners.pi = { start(_task, hooks) {
    hooks.onUsage?.(row);
    hooks.onStatus({ status: "succeeded", sessionId: "test-session" });
    stale = () => hooks.onUsage?.({ ...row, key: "late" });
    return { stop() {} };
  } };
  const task = await createDraft({ kind: "pi", workspaceId: getDefaultWorkspaceId(), prompt: "test" });
  const from = Date.now();
  await startTask(task.id);
  stale?.();
  await continueTask(task.id, "continue");
  await removeTasks([task.id]);
  const r = await read(url(from, Date.now() + 100));
  assert.equal(r.summary.records, 2);
  assert.equal(r.summary.tokens, 28);
  assert.equal(r.summary.requests, 2);
});

it("collects AGY Start and Continue as separate rounds without counting duplicate results or stderr", { timeout: 10_000 }, async (t) => {
  const { initStore, flushPersist, getDefaultWorkspaceId, getTask } = await import("../../src/store.js");
  const { createDraft, startTask, continueTask } = await import("../../src/manager.js");
  const { runners } = await import("../../src/runners/index.js");
  const { _resetCliPathOverridesForTests } = await import("../../src/cliPaths.js");
  await initStore();
  const root = await mkdtemp(join(tmpdir(), "board-agy-usage-"));
  const cli = join(root, "agy");
  const original = runners.agy;
  t.after(async () => {
    runners.agy = original;
    _resetCliPathOverridesForTests();
    await flushPersist();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(cli, `#!${process.execPath}
const usage = (n, rounds = 1) => ({ input_tokens: n, output_tokens: 5 * rounds, cache_read_tokens: 100 * rounds, total_tokens: n + 5 * rounds });
const result = (n, rounds) => ({ event: "result", result: { conversation_id: "conv-agy", status: "SUCCESS",
  duration_seconds: 1.25, num_turns: 3, response: "OK", usage: usage(n, rounds) } });
const step = (update) => JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", step_index: 4, ...update } });
const resumed = process.argv.includes("--resume");
console.error(JSON.stringify(result(999)));
console.error(step({ state: "DONE", step_index: 99, usage: usage(999) }));
console.log(JSON.stringify({ event: "init", conversation_id: "conv-agy" }));
console.log(step({ state: "ACTIVE", text_delta: "OK" }));
const done = step({ state: "DONE", duration_seconds: 0.25, usage: usage(resumed ? 30 : 20) });
console.log(done);
console.log(done);
const final = JSON.stringify(result(resumed ? 50 : 20, resumed ? 2 : 1));
console.log(final);
process.stdout.write(final);
`, { mode: 0o755 });
  _resetCliPathOverridesForTests({ agy: cli });
  let settled: Promise<void> | undefined;
  runners.agy = { start(...args) {
    const handle = original.start(...args);
    settled = handle.settled;
    return handle;
  } };
  const task = await createDraft({ kind: "agy", workspaceId: getDefaultWorkspaceId(), prompt: "test" });
  const from = Date.now();
  await startTask(task.id);
  assert.ok(settled);
  await settled;
  assert.equal(getTask(task.id)?.sessionId, "conv-agy");
  await continueTask(task.id, "next");
  assert.ok(settled);
  await settled;
  assert.equal(getTask(task.id)?.status, "succeeded");

  const r = await read(url(from, Date.now() + 100, "&agent=agy"));
  assert.equal(r.summary.records, 2);
  assert.equal(r.summary.legacyRecords, 0);
  assert.equal(r.summary.tokens, 260);
  assert.equal(r.summary.calls, null);
  assert.equal(r.summary.requests, null);
  assert.equal(r.summary.costUsd, null);
  assert.equal(r.summary.agyCacheRate, 200 / 250);
  assert.deepEqual(r.logs.map((entry: { tokens: number }) => entry.tokens).sort((a: number, b: number) => a - b), [125, 135]);
  for (const entry of r.logs) {
    assert.equal(entry.source, "agy.round");
    assert.equal(entry.agent, "agy");
    assert.equal(entry.status, "success");
    assert.ok(entry.firstTokenMs >= 0 && entry.durationMs >= entry.firstTokenMs);
    assert.equal(entry.firstTokenBasis, "agy-round");
    assert.equal(entry.speed, 20);
    assert.equal(entry.speedBasis, "agy-steps");
    assert.equal(entry.model, null);
    assert.equal(entry.provider, null);
    assert.equal(entry.cacheWrite, null);
  }
});

it("interrupts a real AGY fixture via HTTP and resumes the stored prompt only after the child exits", { timeout: 10_000 }, async (t) => {
  const { initStore, flushPersist, getDefaultWorkspaceId, getTask } = await import("../../src/store.js");
  const { createDraft, startTask, stopTask } = await import("../../src/manager.js");
  const { _resetCliPathOverridesForTests } = await import("../../src/cliPaths.js");
  await initStore();
  const root = await mkdtemp(join(tmpdir(), "board-agy-interrupt-"));
  const cli = join(root, "agy");
  const trace = join(root, "trace");
  let taskId: string | undefined;
  t.after(async () => {
    if (taskId && ["queued", "running", "blocked"].includes(getTask(taskId)?.status ?? "")) await stopTask(taskId);
    _resetCliPathOverridesForTests();
    await flushPersist();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(cli, `#!${process.execPath}
const fs = require("node:fs");
const trace = ${JSON.stringify(trace)};
const args = process.argv.slice(2);
const result = () => console.log(JSON.stringify({ event: "result", result: {status: "SUCCESS", response: "done"} }));
if (args.includes("--resume")) {
  const [oldPid] = fs.readFileSync(trace, "utf8").split("\\n");
  try { process.kill(Number(oldPid), 0); process.exit(10); } catch (err) { if (err.code !== "ESRCH") throw err; }
  fs.appendFileSync(trace, "resumed " + args[args.indexOf("--resume") + 1] + " " + args.find(x => x.startsWith("--print=")) + "\\n");
  result();
} else {
  fs.writeFileSync(trace, String(process.pid) + "\\n");
  process.on("SIGTERM", () => setTimeout(() => { fs.appendFileSync(trace, "exited\\n"); process.exit(0); }, 60));
  console.log(JSON.stringify({ event: "init", conversation_id: "real-agy-session" }));
  setInterval(() => {}, 1000);
}
`, { mode: 0o755 });
  _resetCliPathOverridesForTests({ agy: cli });
  const task = await createDraft({ kind: "agy", workspaceId: getDefaultWorkspaceId(), prompt: "initial" });
  taskId = task.id;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 300; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.fail("Timed out waiting for AGY fixture");
  };
  const post = (path: string, body: unknown) => app.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  await startTask(task.id);
  await until(() => getTask(task.id)?.sessionId === "real-agy-session");
  const queue = `/api/tasks/${task.id}/followups`;
  const added = await post(queue, { prompt: "selected next turn" });
  assert.equal(added.status, 200);
  const { id } = (await added.json()).task.followups[0];
  const endpoint = `${queue}/${id}/interrupt`;
  assert.equal((await post(endpoint, { iteration: 0, sessionId: "real-agy-session" })).status, 400);
  assert.equal((await post(endpoint, { iteration: 2, sessionId: "real-agy-session" })).status, 409);
  const resumed = await post(endpoint, { iteration: 1, sessionId: "real-agy-session" });
  assert.equal(resumed.status, 200, await resumed.text());
  await until(() => getTask(task.id)?.status === "succeeded");
  assert.equal(getTask(task.id)?.iteration, 2);
  assert.deepEqual(getTask(task.id)?.followups, []);
  assert.match(await readFile(trace, "utf8"), /^\d+\nexited\nresumed real-agy-session --print=selected next turn\n$/);
});

it("imports linked Pi descendants once and counts failed attempts with known outcomes", async (t) => {
  const { createPiSessionScanner } = await import("../../src/piSessionUsage.js");
  const root = await mkdtemp(join(tmpdir(), "board-pi-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "workspace");
  await mkdir(dir);
  const at = Date.UTC(2026, 3, 1, 10);
  const line = (record: unknown) => `${JSON.stringify(record)}\n`;
  const header = (id: string, parentSession?: string) => line({ type: "session", id, parentSession, timestamp: new Date(at).toISOString() });
  const message = (id: string, stopReason: string, offset: number) => line({
    type: "message", id, timestamp: new Date(at + offset).toISOString(), message: {
      role: "assistant", stopReason, timestamp: at + offset, model: "child-model", provider: "test-provider",
      errorMessage: stopReason === "error" ? "Upstream timed out" : undefined,
      usage: { input: stopReason === "stop" ? 4 : 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  });
  const main = join(dir, "main.jsonl"), child = join(dir, "child.jsonl");
  await writeFile(main, header("board-root") + message("root-only", "stop", 100));
  await writeFile(child, header("child", main) + message("inherited", "stop", -100) + message("shared", "stop", 100));
  const grandchild = join(dir, "grandchild.jsonl");
  await writeFile(grandchild, header("grandchild", "child.jsonl") + message("shared", "error", 300));
  await writeFile(join(dir, "unrelated.jsonl"), header("other") + message("outside", "stop", 100));
  await symlink(child, join(dir, "linked.jsonl"));
  const owners = new Set(["board-root"]);
  const scan = createPiSessionScanner();
  assert.equal(await scan(root, owners), 2);
  assert.equal(await scan(root, owners), 0);
  const aborted = message("abort", "aborted", 400);
  await appendFile(child, aborted.slice(0, -1));
  assert.equal(await scan(root, owners), 0);
  await appendFile(child, "\n");
  assert.equal(await scan(root, owners), 1);
  // A new scanner can re-read the files without adding duplicate DB rows.
  await createPiSessionScanner()(root, owners);
  const r = await read(url(at, at + 1000));
  assert.equal(r.summary.records, 3);
  assert.equal(r.summary.calls, 3);
  assert.equal(r.summary.requests, 1);
  assert.equal(r.summary.failed, 1);
  assert.equal(r.models[0].statusRecords, 2);
  assert.equal(r.models[0].successRate, 0.5);
  assert.deepEqual(r.logs.map((entry: { at: number }) => entry.at), [at + 400, at + 300, at + 100]);
  assert.equal(r.logs[0].source, "pi.session_child");
  assert.equal(r.logs[0].errorMessage, null);
  assert.equal(r.logs[1].errorMessage, "Upstream timed out");
});

it("rejects invalid or excessive ranges, offsets, zones and unknown agents", async () => {
  for (const q of ["", "from=0&to=3600000&bucket=bogus", "from=0&to=4000000000&bucket=hour", "from=0&to=5&bucket=hour&offset=900", "from=0&to=1&bucket=day&timezone=unknown", "from=0&to=1&bucket=day&agent=unknown"]) {
    assert.equal((await app.request(`/api/usage?${q}`)).status, 400, q);
  }
});
