import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fetchAgentModelsFromCli, parseAgyModelsOutput } from "../agentModels.js";
import { _resetCliPathOverridesForTests } from "../cliPaths.js";
import { extractTextFromEventLine } from "../extractOutput.js";
import { _resetProxyEnvOverridesForTests } from "../proxyEnv.js";
import { setSettingsMetaUpsertForTests, writeSettingsDocument } from "../settingsDocument.js";
import type { Task } from "../types.js";
import type { RunnerUsage } from "../usageRecord.js";
import { agyRunner, buildAgyArgs } from "./agy.js";
import { resolveAgyTranscriptPath } from "./agyTranscript.js";

const proxy = "http://127.0.0.1:7900";

test("agy task arguments skip permission prompts and resume only the requested conversation", () => {
  const defaults = ["--output-format", "stream-json", "--dangerously-skip-permissions"];
  assert.deepEqual(buildAgyArgs({ prompt: "--model=not-a-flag", sessionId: "old" }), [
    ...defaults, "--print=--model=not-a-flag",
  ]);
  assert.deepEqual(buildAgyArgs({ prompt: "original", sessionId: "known", model: "gemini", thinkingEffort: "high" }, {
    continuePrompt: "  next step  ",
  }), [...defaults, "--resume", "known", "--model", "gemini", "--effort", "high", "--print=next step"]);
  assert.deepEqual(buildAgyArgs({ prompt: "original", sessionId: "known", model: "gemini-4-neon-xhigh" }, {
    continuePrompt: "next step",
  }), [...defaults, "--resume", "known", "--model", "gemini-4-neon-xhigh", "--print=next step"]);
  const fresh = buildAgyArgs({ prompt: "original" }, { continuePrompt: "next step" });
  assert.deepEqual(fresh.slice(0, -1), defaults);
  assert.match(fresh.at(-1) ?? "", /^--print=original[\s\S]*next step$/);
  assert.deepEqual(
    buildAgyArgs({ prompt: "hi" }, { logFile: "/tmp/task-1.log" }),
    [...defaults, "--log-file", "/tmp/task-1.log", "--print=hi"],
  );
});

test("agy extracts successful final text, not reasoning or errors", () => {
  const text = (event: object) => extractTextFromEventLine(JSON.stringify(event));
  assert.equal(text({ event: "result", result: { status: "SUCCESS", response: " Answer " } }), "Answer");
  assert.equal(text({ event: "result", result: { status: "ERROR", response: "failure" } }), undefined);
  assert.equal(text({ event: "step_update", step_update: { text_delta: "reasoning" } }), undefined);
});

test("agy distinguishes headless permission failure from successful or empty responses", { timeout: 10_000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "board-agy-denial-"));
  const bin = join(cwd, "agy-fixture");
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    setSettingsMetaUpsertForTests(null);
    _resetCliPathOverridesForTests();
  });
  writeFileSync(bin, `#!${process.execPath}
const mode = process.argv.find(a => a.startsWith("--print=")).slice(8);
const response = mode === "recovered" ? "Done" : "";
console.log(JSON.stringify({event: "result", result: {status: "SUCCESS", response, denied_actions: [{action: "read_file"}]}}));
const diagnostic = 'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.';
if (mode === "denied" || mode === "recovered") process.stderr.write(diagnostic);
if (mode === "stdout-only") console.log(diagnostic);
`);
  chmodSync(bin, 0o700);
  setSettingsMetaUpsertForTests(async () => {});
  await writeSettingsDocument({ cliPaths: { agy: bin } }, { allowClear: false });

  for (const mode of ["denied", "recovered", "empty", "stdout-only"]) {
    const task: Task = {
      id: "t", title: "test", kind: "agy", workspaceId: "ws", cwd, prompt: "first",
      sessionId: "conv-test", iteration: 2, status: "queued", createdAt: "", updatedAt: "",
    };
    const statuses: string[] = [];
    const handle = agyRunner.start(task, {
      onStatus: (patch) => {
        if (patch.status) statuses.push(patch.status);
        Object.assign(task, patch);
      },
      onLog: () => {},
    }, { continuePrompt: mode });
    await handle.settled;
    assert.equal(task.exitCode, 0, mode);
    assert.equal(task.status, mode === "denied" ? "failed" : "succeeded", mode);
    if (mode === "denied") {
      assert.match(task.error ?? "", /headless mode automatically denied read_file permission/);
      assert.ok(!statuses.includes("succeeded"), "a failed round must not emit a success update");
    } else {
      assert.equal(task.error, undefined, mode);
    }
  }
});

test("agy models parses tab-separated CLI IDs, not banners or display names", () => {
  assert.deepEqual(parseAgyModelsOutput("Fetching available models...\r\nmodel-high\tModel (High)\r\nmodel-high\tDuplicate\nprovider/my-model\tModel\n"), [
    { model: "model-high", thinkingEfforts: [] }, { model: "provider/my-model", thinkingEfforts: [] },
  ]);
});

test("saved agy proxy overrides reach the task, resume and model-listing processes", { timeout: 10_000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "board-agy-"));
  const bin = join(cwd, "agy-fixture");
  const cli = `#!${process.execPath}
const e = process.env;
const keys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"];
const allowed = ${JSON.stringify([proxy, "http://127.0.0.1:20112"])};
if (!allowed.includes(e.HTTP_PROXY) || keys.slice(0, 4).some(k => e[k] !== e.HTTP_PROXY) || keys.slice(4).some(k => e[k] !== "local.test")) process.exit(4);
if (process.argv[2] === "models") {
  console.log("model-test\\tTest model");
} else {
  if (e.HTTP_PROXY !== allowed[Number(process.argv.includes("--resume"))]) process.exit(5);
  console.log(JSON.stringify({event: "init", conversation_id: "conv-test"}));
  console.log(JSON.stringify({event: "result", result: {status: "SUCCESS", response: process.argv.find(a => a.startsWith("--print=")).slice(8)}}));
}`;
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    setSettingsMetaUpsertForTests(null);
    _resetCliPathOverridesForTests();
    _resetProxyEnvOverridesForTests();
  });
  writeFileSync(bin, cli);
  chmodSync(bin, 0o700);
  setSettingsMetaUpsertForTests(async () => {});
  const saveProxy = (url: string) => writeSettingsDocument({
    cliPaths: { agy: bin },
    proxyEnv: { agy: { HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: "local.test" } },
  }, { allowClear: false });
  const saved = await saveProxy(proxy);
  assert.equal(saved.proxyEnv.agy.HTTPS_PROXY.effective, proxy);
  assert.equal(saved.cliPaths.agy.effective, bin);
  assert.deepEqual(await fetchAgentModelsFromCli("agy"), [{ model: "model-test", thinkingEfforts: [] }]);
  const task: Task = {
    id: "t", title: "test", kind: "agy", workspaceId: "ws", cwd, prompt: "first",
    iteration: 1, status: "queued", createdAt: "", updatedAt: "",
  };
  const run = async (prompt?: string) => {
    const logs: string[] = [];
    const handle = agyRunner.start(task, {
      onStatus: (patch) => { Object.assign(task, patch); },
      onLog: (line) => logs.push(line),
    }, { continuePrompt: prompt });
    await handle.settled;
    assert.equal(task.status, "succeeded", logs.join("\n"));
    assert.equal(task.sessionId, "conv-test");
    assert.deepEqual(logs.map(extractTextFromEventLine).filter(Boolean), [prompt || "first"]);
    assert.match(logs[0], /"proxyEnvKeys":\["HTTP_PROXY","HTTPS_PROXY","NO_PROXY"\]/);
  };
  await run();
  await saveProxy("http://127.0.0.1:20112");
  await run("next");
});

test("agy backfills head-of-line blocked steps and usage from transcript.jsonl and forwards --log-file", { timeout: 10_000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "board-agy-hol-"));
  const appDataDir = join(cwd, "agy-data");
  const logFile = join(cwd, "logs", "task-hol.log");
  const sessionId = "conv-hol-1";
  const transcriptPath = resolveAgyTranscriptPath(sessionId, appDataDir)!;
  const bin = join(cwd, "agy-fixture");
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    rmSync(cwd, { recursive: true, force: true });
    setSettingsMetaUpsertForTests(null);
    _resetCliPathOverridesForTests();
  });

  // Pre-seed prior round step 10 in transcript.jsonl so resume baseline skips it.
  mkdirSync(dirname(transcriptPath), { recursive: true });
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      step_index: 10,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-4-neon-xhigh",
      input_tokens: 9000,
      output_tokens: 900,
      cache_read_tokens: 90000,
    })}\n`,
  );

  // Fixture emits step 11 on stdout, then simulates AGY stream-json head-of-line block:
  // steps 11 (bg), 12 (PLANNER_RESPONSE), 13 (bg finish) are written ONLY to transcript.jsonl,
  // followed by the final stdout result event.
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const logIdx = process.argv.indexOf("--log-file");
if (logIdx < 0 || !process.argv[logIdx + 1]) process.exit(6);
fs.appendFileSync(process.argv[logIdx + 1], "I1207 15:00:00.000 1 fixture started\\n");
const transcriptPath = ${JSON.stringify(transcriptPath)};
console.log(JSON.stringify({ event: "init", conversation_id: ${JSON.stringify(sessionId)} }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 11, state: "ACTIVE", step_type: "tool", tool_name: "run_command" } }));
fs.appendFileSync(transcriptPath, JSON.stringify({
  step_index: 11, type: "GENERIC", status: "RUNNING", created_at: "2026-12-07T07:00:00Z",
  content: "Tool is running as a background task with task id: conv-hol-1/task-11\\nTask Description: npx vite --port 4179"
}) + "\\n");
fs.appendFileSync(transcriptPath, JSON.stringify({
  step_index: 12, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-07T07:01:00Z",
  model: "gemini-4-neon-xhigh", input_tokens: 420, output_tokens: 85, cache_read_tokens: 12000,
  content: "截图核对完成"
}) + "\\n");
fs.appendFileSync(transcriptPath, JSON.stringify({
  step_index: 13, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-07T07:01:30Z",
  content: 'Task id "conv-hol-1/task-11" finished with result:\\nCommand exited with code 0.'
}) + "\\n");
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "All done" } }));
`);
  chmodSync(bin, 0o700);
  setSettingsMetaUpsertForTests(async () => {});
  await writeSettingsDocument({ cliPaths: { agy: bin } }, { allowClear: false });

  const task: Task = {
    id: "t-hol", title: "hol", kind: "agy", workspaceId: "ws", cwd, prompt: "first",
    sessionId, iteration: 2, status: "queued", createdAt: "", updatedAt: "",
  };
  const logs: string[] = [];
  const usages: RunnerUsage[] = [];
  const lastEvents: string[] = [];
  const handle = agyRunner.start(task, {
    onUsage: (u) => usages.push(u),
    onStatus: (patch) => {
      if (patch.lastEvent) lastEvents.push(patch.lastEvent);
      Object.assign(task, patch);
    },
    onLog: (line) => logs.push(line),
  }, { continuePrompt: "继续", logFile });
  await handle.settled;

  assert.equal(task.status, "succeeded");
  assert.ok(existsSync(logFile));
  assert.match(readFileSync(logFile, "utf8"), /fixture started/);

  const transcriptEvents = logs
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e?.type === "agy_transcript_step");
  assert.deepEqual(transcriptEvents.map((e) => e.stepIndex), [11, 12, 13]);
  assert.ok(lastEvents.includes("agy_transcript_step"));

  // Resumed round must capture step 12 from transcript backfill, never prior step 10.
  assert.equal(usages.length, 1);
  assert.equal(usages[0].input, 420);
  assert.equal(usages[0].output, 85);
  assert.equal(usages[0].cacheRead, 12000);
  assert.equal(usages[0].model, "gemini-4-neon-xhigh");
});
