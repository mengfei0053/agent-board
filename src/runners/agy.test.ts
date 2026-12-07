import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchAgentModelsFromCli, parseAgyModelsOutput } from "../agentModels.js";
import { _resetCliPathOverridesForTests } from "../cliPaths.js";
import { extractTextFromEventLine } from "../extractOutput.js";
import { _resetProxyEnvOverridesForTests } from "../proxyEnv.js";
import { setSettingsMetaUpsertForTests, writeSettingsDocument } from "../settingsDocument.js";
import type { Task } from "../types.js";
import { agyRunner, buildAgyArgs } from "./agy.js";

const proxy = "http://127.0.0.1:7900";

test("agy task arguments skip permission prompts and resume only the requested conversation", () => {
  const defaults = ["--output-format", "stream-json", "--dangerously-skip-permissions"];
  assert.deepEqual(buildAgyArgs({ prompt: "--model=not-a-flag", sessionId: "old" }), [
    ...defaults, "--print=--model=not-a-flag",
  ]);
  assert.deepEqual(buildAgyArgs({ prompt: "original", sessionId: "known", model: "gemini", thinkingEffort: "high" }, {
    continuePrompt: "  next step  ",
  }), [...defaults, "--resume", "known", "--model", "gemini", "--effort", "high", "--print=next step"]);
  const fresh = buildAgyArgs({ prompt: "original" }, { continuePrompt: "next step" });
  assert.deepEqual(fresh.slice(0, -1), defaults);
  assert.match(fresh.at(-1) ?? "", /^--print=original[\s\S]*next step$/);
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
