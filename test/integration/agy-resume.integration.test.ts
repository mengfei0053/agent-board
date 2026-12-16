import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startTestDb, stopTestDb, testDataRoot } from "./harness.js";

test("AGY resumes only a confirmed undelivered turn, not an interrupted operation", { timeout: 20_000 }, async (t) => {
  await startTestDb();
  const cwd = testDataRoot();
  process.env.AGENT_BOARD_ALLOWED_ROOTS = cwd;
  process.env.ANTIGRAVITY_APP_DATA_DIR = cwd;
  const store = await import("../../src/store.js");
  const manager = await import("../../src/manager.js");
  const cli = await import("../../src/cliPaths.js");
  const { resolveAgyTranscriptPath } = await import("../../src/runners/agyTranscript.js");
  t.after(async () => {
    manager.clearHandlesForTests();
    cli._resetCliPathOverridesForTests();
    await store.flushPersist();
    await store.closePool();
    await stopTestDb();
  });
  await store.initStore();
  const bin = join(cwd, "fake-agy");
  const session = "fixture-resume";
  const transcript = resolveAgyTranscriptPath(session)!;
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync('mode', 'utf8');
const args = process.argv.slice(2);
const prompt = args.find(a => a.startsWith('--print=')).slice(8);
const session = ${JSON.stringify(session)};
const transcript = ${JSON.stringify(transcript)};
const emit = e => console.log(JSON.stringify(e));
fs.writeFileSync('received', JSON.stringify({prompt, resume: args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null}));
if (mode === 'ok' || mode === 'transcript') {
  const index = fs.existsSync(transcript) ? fs.readFileSync(transcript, 'utf8').trim().split('\\n').length : 0;
  fs.appendFileSync(transcript, JSON.stringify({type:'USER_INPUT', step_index:index, status:'DONE', content:prompt}) + '\\n');
}
if (mode === 'ok' || mode === 'initialized') emit({event:'init', conversation_id: session});
if (mode === 'ok') {
  emit({event:'result', result:{status:'SUCCESS', conversation_id:session, response:'ok'}});
} else {
  emit({event:'result', result:{status:'ERROR', conversation_id:'', num_turns:0, response:'',
    error:mode === 'unknown' ? 'EOF' : 'Eligibility check failed: Post fixture: EOF'}});
  process.exitCode = mode === 'zero-exit' ? 0 : 1;
}
`, { mode: 0o700 });
  cli._resetCliPathOverridesForTests({ agy: bin });
  assert.equal(cli.resolveCliCommand("agy"), bin);
  const task = await manager.createDraft({ kind: "agy", cwd, prompt: "准备测试页面" });
  async function run(mode: string, prompt?: string, first = false) {
    writeFileSync(join(cwd, "mode"), mode);
    if (first) await manager.startTask(task.id);
    else await manager.continueTask(task.id, prompt);
    const deadline = Date.now() + 3000;
    while (["queued", "running"].includes(store.getTask(task.id)!.status)) {
      assert.ok(Date.now() < deadline, `fake AGY did not settle: ${mode}`);
      await delay(10);
    }
    await store.flushPersist();
    const current = store.getTask(task.id)!;
    assert.equal(current.status, mode === "ok" ? "succeeded" : "failed");
    const received = JSON.parse(readFileSync(join(cwd, "received"), "utf8"));
    assert.equal(received.resume, first ? null : session);
    return { current, sent: received.prompt };
  }

  await run("ok", undefined, true);
  const request = "只添加三个按钮，由我点击。\n不要自动点击。";
  const failed = await run("offline", request);
  assert.match(failed.current.error ?? "", /未送达/);
  const saved = await store.getPool().query("SELECT last_event FROM tasks WHERE id = $1", [task.id]);
  assert.equal(saved.rows[0].last_event, "agy_prompt_undelivered");
  assert.equal((await run("offline", request)).sent, request);
  assert.equal((await run("offline", "继续")).sent, request);
  assert.equal((await run("ok")).sent, request);
  assert.equal((await run("ok", "继续")).sent, "继续", "successful delivery clears the retry");

  await run("zero-exit", request);
  assert.equal((await run("ok", "取消之前的要求，只读日志")).sent, "取消之前的要求，只读日志");
  for (const mode of ["transcript", "initialized", "unknown"]) {
    const { current } = await run(mode, request);
    assert.doesNotMatch(current.error ?? "", /未送达/, mode);
    assert.equal((await run("ok", "继续")).sent, "继续", mode);
  }
});
