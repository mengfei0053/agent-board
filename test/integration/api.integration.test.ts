/**
 * API integration tests (I1–I7 high + I8–I11 medium + I12 low) against embedded Postgres + fake runners.
 */
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  startTestDb,
  stopTestDb,
  installFakeRunners,
  runnerCalls,
  runnerProtocol,
  setFakeRunnerHold,
  freshWorkspacePath,
  readSseHello,
  jsonOf,
  ensureDir,
} from "./harness.js";
import { execFileSync } from "node:child_process";
import { writeFileSync, existsSync, readdirSync, unlinkSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clearGitStatusCacheForTests, gitReadOnlyEnv } from "../../src/gitStatus.js";
import { browseHome } from "../../src/fsbrowse.js";
import { ensureSchema, isRepoDataPath, jsonDbPath, logsDir, databaseKind, arrayPredicate, arrayParameter } from "../../src/db.js";

await startTestDb();

const { app } = await import("../../src/server.js");
const {
  initStore,
  resetStoreForTests,
  flushPersist,
  closePool,
  getPool,
  appendLog,
  purgeArchivedTaskLogs,
  pruneTaskLogsForTests,
  logLineCount,
  getTask,
  saveTaskDurable,
} = await import("../../src/store.js");
const { clearHandlesForTests, setNextTaskIdForTests } = await import("../../src/manager.js");
const { runners } = await import("../../src/runners/index.js");
const { syncAgentModels, upsertAgentModelsForKind } = await import("../../src/agentModels.js");

await initStore();
installFakeRunners(runners as Record<string, (typeof runners)[keyof typeof runners]>);

async function waitSettled(taskId: string, timeoutMs = 3000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await app.request(`/api/tasks/${taskId}`);
    const body = await jsonOf(res);
    const st = body.task?.status;
    if (st && !["queued", "running", "blocked"].includes(st)) {
      return body.task;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`task ${taskId} did not settle`);
}

describe("integration I1–I12", () => {
  beforeEach(async () => {
    clearHandlesForTests();
    installFakeRunners(runners as Record<string, (typeof runners)[keyof typeof runners]>);
    await resetStoreForTests();
  });

  after(async () => {
    clearHandlesForTests();
    await flushPersist();
    await closePool();
    await stopTestDb();
  });

  it("gates Grok create, start and continue at the board, not just in the picker", async () => {
    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    const jsonRequest = (url: string, method: string, body: unknown) => app.request(url, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const create = () => jsonRequest("/api/tasks", "POST", { kind: "grok", workspaceId, prompt: "hello" });
    const configure = async (enabled: boolean) => assert.equal((await jsonRequest("/api/settings", "PUT", {
      grokBot: { enabled, slug: "test-bot" },
    })).status, 200);
    assert.equal((await create()).status, 409);
    await configure(true);
    const created = await create();
    assert.equal(created.status, 201);
    const { task } = await jsonOf(created);
    const start = () => jsonRequest(`/api/tasks/${task.id}/start`, "POST", {});
    const resume = () => jsonRequest(`/api/tasks/${task.id}/continue`, "POST", { prompt: "continue" });
    await configure(false);
    assert.equal((await start()).status, 409);
    await configure(true);
    assert.equal((await start()).status, 200);
    await waitSettled(task.id);
    assert.equal((await jsonRequest(`/api/tasks/${task.id}/continue`, "POST", { model: "other" })).status, 400);
    assert.equal(getTask(task.id)?.iteration, 1);
    assert.equal((await resume()).status, 200);
    await waitSettled(task.id);
    await configure(false);
    assert.equal((await resume()).status, 409);
    assert.equal(getTask(task.id)?.iteration, 2);
  });

  it("hands off the same task to a different Agent with board history and a fresh session", async () => {
    const { defaultWorkspaceId: workspaceId } = await jsonOf(await app.request("/api/workspaces"));
    const post = (path: string, body: unknown) => app.request(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const created = await post("/api/tasks", { kind: "pi", workspaceId, prompt: "original task", start: true });
    assert.equal(created.status, 201);
    const { task: { id } } = await jsonOf(created);
    await waitSettled(id);
    // Use a supported assistant event instead of the generic fake runner's agent_end envelope.
    appendLog(id, JSON.stringify({ type: "message_end", message: { role: "assistant", content: "Existing progress" } }));
    const original = await waitSettled(id);
    assert.equal(original.outputs[0]?.text, "Existing progress");
    const path = `/api/tasks/${id}/handoff`;
    assert.equal((await post(path, { kind: "unknown", iteration: 1 })).status, 400);
    assert.equal((await post(path, { kind: "claude" })).status, 400);
    assert.equal((await post(path, { kind: "claude", iteration: 2 })).status, 409);
    const response = await post(path, { kind: "claude", model: "opus", iteration: 1 });
    assert.equal(response.status, 200);
    const next = await waitSettled(id);
    assert.equal(next.kind, "claude");
    assert.equal(next.model, "opus");
    assert.equal(next.cwd, original.cwd);
    assert.equal(next.iteration, 2);
    assert.equal(next.outputs[0].text, original.outputs[0].text);
    assert.match(next.prompts[1].prompt, /pi → claude/);
    assert.equal(runnerCalls.at(-1)?.sessionId, undefined);
    assert.equal(runnerCalls.at(-1)?.continuePrompt, undefined);
    assert.match(runnerCalls.at(-1)?.prompt || "", /original task[\s\S]*Existing progress/);
  });

  it("model history is durable, survives task deletion, and backfills existing tasks", async () => {
    const workspaces = await jsonOf(await app.request("/api/workspaces"));
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "pi", workspaceId: workspaces.defaultWorkspaceId, prompt: "history", model: "  custom:model  " }),
    });
    assert.equal(created.status, 201);
    const { task } = await jsonOf(created);
    const stored = await getPool().query("SELECT model FROM model_history WHERE kind = 'pi'");
    assert.deepEqual(stored.rows, [{ model: "custom:model" }]);

    await getPool().query("DELETE FROM model_history");
    await ensureSchema();
    const recovered = await jsonOf(await app.request("/api/model-history"));
    assert.deepEqual(recovered.history.pi, ["custom:model"]);
    const deleted = await app.request("/api/tasks/batch-delete", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [task.id] }),
    });
    assert.equal(deleted.status, 200);
    await flushPersist();
    await closePool();
    const reloaded = await jsonOf(await app.request("/api/model-history"));
    assert.deepEqual(reloaded.history.pi, ["custom:model"]);
    assert.deepEqual(reloaded.history.claude, []);
  });

  it("model history shows the latest 20 per Agent and ignores status-update recency", async () => {
    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    const now = Date.now();
    for (const [index, model] of ["old-model", "new-model"].entries()) {
      const task = await jsonOf(await app.request("/api/tasks", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "pi", workspaceId, prompt: "history", model }),
      }));
      await saveTaskDurable({ ...getTask(task.task.id)!, createdAt: new Date(now + index * 1000).toISOString() });
    }
    const old = (await jsonOf(await app.request("/api/tasks"))).tasks.find((t: any) => t.model === "old-model");
    await saveTaskDurable({ ...getTask(old.id)!, summary: "updated later", updatedAt: new Date(now + 5000).toISOString() });
    assert.deepEqual((await jsonOf(await app.request("/api/model-history"))).history.pi, ["new-model", "old-model"]);

    for (let n = 1; n <= 25; n++) {
      await getPool().query(`INSERT INTO model_history (kind, model, last_used_at) VALUES ($1, $2, $3)`,
        ["claude", `model-${n}`, new Date(now + n * 1000).toISOString()]);
    }
    const { history } = await jsonOf(await app.request("/api/model-history"));
    assert.equal(history.claude.length, 20);
    assert.equal(history.claude[0], "model-25");
    assert.equal(history.claude[19], "model-6");
    assert.deepEqual(history.codex, []);
  });

  it("model history import validates atomically and merges without overwriting timestamps", async () => {
    const importHistory = (history: unknown) => app.request("/api/model-history/import", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ history }),
    });
    for (const invalid of [null, [], { unknown: ["x"] }, { pi: ["valid"], claude: [false] }, { pi: [""] }, { pi: ["x".repeat(201)] }, { pi: Array(21).fill("x") }]) {
      assert.equal((await importHistory(invalid)).status, 400);
    }
    assert.equal((await getPool().query("SELECT * FROM model_history")).rowCount, 0);
    const imported = await jsonOf(await importHistory({ pi: [" first ", "second", "first"], codex: ["shared"] }));
    assert.deepEqual(imported.history.pi, ["first", "second"]);
    assert.deepEqual(imported.history.codex, ["shared"]);
    const timestamps = await getPool().query("SELECT model, last_used_at FROM model_history ORDER BY kind, model");
    await importHistory({ pi: ["second", "first"], codex: ["shared"] });
    assert.deepEqual((await getPool().query("SELECT model, last_used_at FROM model_history ORDER BY kind, model")).rows, timestamps.rows);
    await Promise.all([importHistory({ pi: ["parallel-a"] }), importHistory({ pi: ["parallel-b"] })]);
    const merged = await jsonOf(await app.request("/api/model-history"));
    assert.equal(merged.history.pi.length, 4);
    assert.ok(merged.history.pi.includes("parallel-a"));
    assert.ok(merged.history.pi.includes("parallel-b"));
  });

  it("syncAgentModels replaces available models and thinking efforts and skips failed agents", async () => {
    const firstSync = await syncAgentModels(async (kind) => {
      if (kind === "pi") {
        return [
          { model: "wb/cn:deepseek-v4.1-flash", thinkingEfforts: ["low", "medium", "high"] },
          { model: "api/claude-haiku-4-5", thinkingEfforts: [] },
        ];
      }
      if (kind === "claude") {
        return [{ model: "sonnet", thinkingEfforts: ["low", "medium", "high", "max"] }];
      }
      if (kind === "cursor") {
        return [{ model: "grok-4.7-high", thinkingEfforts: ["high"] }];
      }
      if (kind === "devin") {
        return [{ model: "swe-2-high", thinkingEfforts: ["high"] }];
      }
      if (kind === "agy") return [{ model: "gemini-test", thinkingEfforts: [] }];
      return [{ model: "gpt-6.1-terra", thinkingEfforts: ["low", "medium", "high", "xhigh"] }];
    });
    assert.deepEqual([...firstSync.updated].sort(), ["agy", "claude", "codex", "cursor", "devin", "kimi", "pi"]);
    assert.equal(firstSync.failed.length, 0);

    const initialResp = await jsonOf(await app.request("/api/agent-models"));
    assert.deepEqual(initialResp.models.pi, [
      { model: "api/claude-haiku-4-5", thinkingEfforts: [] },
      { model: "wb/cn:deepseek-v4.1-flash", thinkingEfforts: ["low", "medium", "high"] },
    ]);
    assert.deepEqual(initialResp.models.claude, [
      { model: "sonnet", thinkingEfforts: ["low", "medium", "high", "max"] },
    ]);

    assert.deepEqual(initialResp.models.agy, [{ model: "gemini-test", thinkingEfforts: [] }]);

    // Second sync: pi updates efforts, adds a model, and removes a stale one; failed agents keep old rows.
    const secondSync = await syncAgentModels(async (kind) => {
      if (kind === "pi") {
        return [
          { model: "wb/cn:deepseek-v4.1-flash", thinkingEfforts: ["low", "medium", "high", "max"] },
          { model: "wb/cn:glm-5.3", thinkingEfforts: ["medium", "high"] },
        ];
      }
      if (kind === "claude") {
        throw new Error("claude probe timeout");
      }
      if (kind === "cursor") {
        return [];
      }
      if (kind === "devin") {
        return [{ model: "swe-2-high", thinkingEfforts: ["high"] }];
      }
      return [{ model: "gpt-6.1-terra", thinkingEfforts: ["low", "medium", "high", "xhigh"] }];
    });
    assert.ok(secondSync.updated.includes("pi"));
    assert.ok(secondSync.failed.includes("claude"));
    assert.ok(secondSync.failed.includes("cursor"));

    const afterResp = await jsonOf(await app.request("/api/agent-models"));
    assert.deepEqual(afterResp.models.pi, [
      { model: "wb/cn:deepseek-v4.1-flash", thinkingEfforts: ["low", "medium", "high", "max"] },
      { model: "wb/cn:glm-5.3", thinkingEfforts: ["medium", "high"] },
    ]);
    assert.deepEqual(afterResp.models.claude, [
      { model: "sonnet", thinkingEfforts: ["low", "medium", "high", "max"] },
    ]);
    assert.deepEqual(afterResp.models.cursor, [
      { model: "grok-4.7-high", thinkingEfforts: ["high"] },
    ]);

    const onlyClaude = await jsonOf(await app.request("/api/agent-models?kind=claude"));
    assert.deepEqual(onlyClaude.models.claude, [
      { model: "sonnet", thinkingEfforts: ["low", "medium", "high", "max"] },
    ]);
    assert.deepEqual(onlyClaude.models.pi, []);

    const badKind = await app.request("/api/agent-models?kind=unknown");
    assert.equal(badKind.status, 400);

    // A smaller successful list must also remove models without affecting other agents.
    await upsertAgentModelsForKind("pi", [
      { model: "wb/cn:glm-5.3", thinkingEfforts: ["medium", "high"] },
    ]);
    const smallerResp = await jsonOf(await app.request("/api/agent-models"));
    assert.deepEqual(smallerResp.models, {
      ...afterResp.models,
      pi: [{ model: "wb/cn:glm-5.3", thinkingEfforts: ["medium", "high"] }],
    });
  });

  it("refreshes models on demand with saved CLI and proxy settings and keeps failed agents' models", async () => {
    const dir = freshWorkspacePath();
    const agy = join(dir, "agy");
    const missing = join(dir, "missing");
    const probeLog = join(dir, "probes");
    const jsonHeaders = { "content-type": "application/json" };
    const endpoint = "/api/agent-models/refresh";
    const refresh = (body = "{}") => app.request(endpoint, { method: "POST", headers: jsonHeaders, body });
    try {
      writeFileSync(agy, `#!/bin/sh
[ "$1" = models ] && [ "$HTTPS_PROXY" = http://127.0.0.1:7900 ] || exit 1
printf 'agy\\n' >> "$(dirname "$0")/probes"
sleep 0.2
printf 'gemini-refreshed\\tGemini Refreshed\\n'
`, { mode: 0o755 });
      const settings = await app.request("/api/settings", {
        method: "PUT", headers: jsonHeaders,
        body: JSON.stringify({
          cliPaths: { pi: missing, claude: missing, agent: missing, devin: missing, codex: missing, kimi: missing, agy },
          proxyEnv: { agy: { HTTPS_PROXY: "http://127.0.0.1:7900" } },
        }),
      });
      assert.equal(settings.status, 200);
      await upsertAgentModelsForKind("agy", [{ model: "gemini-old", thinkingEfforts: [] }]);
      await upsertAgentModelsForKind("claude", [{ model: "sonnet", thinkingEfforts: ["high"] }]);
      assert.equal((await app.request(endpoint, { method: "POST", body: "{}" })).status, 415);
      assert.equal((await refresh('{"kind":"agy"}')).status, 400);
      assert.equal(existsSync(probeLog), false);

      const responses = await Promise.all([refresh(), refresh()]);
      assert.ok(responses.every((res) => res.status === 200));
      const [first, second] = await Promise.all(responses.map(jsonOf));
      assert.deepEqual(first, second);
      assert.equal(readFileSync(probeLog, "utf8"), "agy\n", "concurrent refreshes share one probe");
      assert.deepEqual(first.updated, ["agy"]);
      assert.deepEqual([...first.failed].sort(), ["claude", "codex", "cursor", "devin", "kimi", "pi"]);
      assert.deepEqual(first.models.agy, [{ model: "gemini-refreshed", thinkingEfforts: [] }]);
      assert.deepEqual(first.models.claude, [{ model: "sonnet", thinkingEfforts: ["high"] }]);
      const stored = await jsonOf(await app.request("/api/agent-models"));
      assert.deepEqual(stored.models, first.models);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("model sync preserves stored rows when the incoming list is empty or normalizes to empty", async () => {
    await upsertAgentModelsForKind("pi", [{ model: "existing", thinkingEfforts: ["high"] }]);
    const before = await getPool().query("SELECT * FROM agent_models ORDER BY kind, model");
    assert.equal(await upsertAgentModelsForKind("pi", []), 0);
    assert.equal(await upsertAgentModelsForKind("pi", [{ model: "  ", thinkingEfforts: [] }]), 0);
    const sync = await syncAgentModels(async () => [{ model: "  ", thinkingEfforts: [] }]);
    assert.deepEqual(sync.updated, []);
    assert.deepEqual([...sync.failed].sort(), ["agy", "claude", "codex", "cursor", "devin", "kimi", "pi"]);
    assert.deepEqual((await getPool().query("SELECT * FROM agent_models ORDER BY kind, model")).rows, before.rows);
  });

  it("model sync rolls back stale-model deletion and effort updates when a database write fails", async () => {
    await upsertAgentModelsForKind("pi", [
      { model: "existing", thinkingEfforts: ["low"] },
      { model: "stale", thinkingEfforts: [] },
    ]);
    const before = await getPool().query("SELECT * FROM agent_models ORDER BY kind, model");
    if (databaseKind() === "sqlite") {
      await getPool().query(`CREATE TRIGGER reject_model_sync_test BEFORE INSERT ON agent_models
        WHEN NEW.model = 'rejected' BEGIN SELECT RAISE(ABORT, 'rejected model'); END`);
    } else {
      await getPool().query("ALTER TABLE agent_models ADD CONSTRAINT reject_model_sync_test CHECK (model <> 'rejected')");
    }
    try {
      const sync = await syncAgentModels(async (kind) => kind === "pi" ? [
        { model: "existing", thinkingEfforts: ["high"] },
        { model: "rejected", thinkingEfforts: [] },
      ] : []);
      assert.ok(sync.failed.includes("pi"));
      assert.deepEqual(sync.updated, []);
      assert.deepEqual((await getPool().query("SELECT * FROM agent_models ORDER BY kind, model")).rows, before.rows);
    } finally {
      if (databaseKind() === "sqlite") await getPool().query("DROP TRIGGER reject_model_sync_test");
      else await getPool().query("ALTER TABLE agent_models DROP CONSTRAINT reject_model_sync_test");
    }
  });

  it("I1 workspace CRUD + settings persist to Postgres", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);

    const create = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "集成空间", path }),
    });
    assert.equal(create.status, 201);
    const { workspace } = await jsonOf(create);
    assert.equal(workspace.name, "集成空间");
    assert.equal(workspace.path, path);

    const patch = await app.request(`/api/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        settings: {
          systemPrompt: "你是空间助手",
          skills: ["skill-a", "skill-b"],
          mcp: '{"mcpServers":{"demo":{"command":"node"}}}',
        },
      }),
    });
    assert.equal(patch.status, 200);
    const patched = await jsonOf(patch);
    assert.equal(patched.workspace.settings.systemPrompt, "你是空间助手");
    assert.deepEqual(patched.workspace.settings.skills, ["skill-a", "skill-b"]);

    await flushPersist();
    const pg = getPool();
    const row = await pg.query(
      `SELECT name, path, settings FROM workspaces WHERE id = $1`,
      [workspace.id],
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0].name, "集成空间");
    assert.equal(row.rows[0].path, path);
    const settings =
      typeof row.rows[0].settings === "string"
        ? JSON.parse(row.rows[0].settings)
        : row.rows[0].settings;
    assert.equal(settings.systemPrompt, "你是空间助手");
    assert.deepEqual(settings.skills, ["skill-a", "skill-b"]);

    const got = await app.request(`/api/workspaces/${workspace.id}`);
    assert.equal(got.status, 200);
    const listed = await app.request("/api/workspaces");
    const listBody = await jsonOf(listed);
    assert.ok(listBody.workspaces.some((w: any) => w.id === workspace.id));

    // rename
    const rename = await app.request(`/api/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "改名空间" }),
    });
    assert.equal(rename.status, 200);
    assert.equal((await jsonOf(rename)).workspace.name, "改名空间");

    // delete empty workspace
    const del = await app.request(`/api/workspaces/${workspace.id}`, {
      method: "DELETE",
    });
    assert.equal(del.status, 200);
    assert.equal((await app.request(`/api/workspaces/${workspace.id}`)).status, 404);
  });

  it("persists Pi provider proxy rules and reloads redacted settings", async () => {
    const response = await app.request("/api/settings", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ piProviderProxy: {
        direct: { mode: "direct" },
        remote: { mode: "custom", env: { HTTPS_PROXY: "http://user:proxy-secret@127.0.0.1:7890" } },
      } }),
    });
    assert.equal(response.status, 200);
    const expected = { direct: { mode: "direct" }, remote: { mode: "custom", env: { HTTPS_PROXY: "http://proxy:***@127.0.0.1:7890" } } };
    const saved = await jsonOf(response);
    assert.deepEqual(saved.piProviderProxy, expected);
    assert.equal(JSON.stringify(saved).includes("proxy-secret"), false);
    const { rows } = await getPool().query<{ value: string }>("SELECT value FROM meta WHERE key = $1", ["pi_provider_proxy"]);
    assert.match(rows[0]!.value, /proxy-secret/);
    const { loadPiProviderProxy, loadPiProviderProxySettings } = await import("../../src/piProviderProxy.js");
    loadPiProviderProxy(undefined);
    await loadPiProviderProxySettings();
    assert.deepEqual((await jsonOf(await app.request("/api/settings"))).piProviderProxy, expected);
  });

  it("I2 task lifecycle draft → start → move → batch-delete (fake runner)", async () => {
    const path = freshWorkspacePath();
    const createWs = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "任务空间", path }),
    });
    const { workspace } = await jsonOf(createWs);

    const draftRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "写一个 hello",
        title: "hello 任务",
        start: false,
      }),
    });
    assert.equal(draftRes.status, 201);
    const { task: draft } = await jsonOf(draftRes);
    assert.equal(draft.status, "draft");

    const patchTitleRes = await app.request(`/api/tasks/${draft.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "已编辑的标题" }),
    });
    assert.equal(patchTitleRes.status, 200);
    assert.equal((await jsonOf(patchTitleRes)).task.title, "已编辑的标题");

    const emptyTitleRes = await app.request(`/api/tasks/${draft.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "   " }),
    });
    assert.equal(emptyTitleRes.status, 400);

    const startRes = await app.request(`/api/tasks/${draft.id}/start`, {
      method: "POST",
    });
    assert.equal(startRes.status, 200);
    assert.ok(runnerCalls.length >= 1);

    const settled = await waitSettled(draft.id);
    assert.equal(settled.status, "succeeded");
    assert.ok(settled.sessionId);

    const moveRes = await app.request(`/api/tasks/${draft.id}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lane: "archived" }),
    });
    assert.equal(moveRes.status, 200);
    assert.equal((await jsonOf(moveRes)).task.status, "archived");

    const delRes = await app.request("/api/tasks/batch-delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [draft.id] }),
    });
    assert.equal(delRes.status, 200);
    const delBody = await jsonOf(delRes);
    assert.ok(delBody.deleted.includes(draft.id));
    assert.equal((await app.request(`/api/tasks/${draft.id}`)).status, 404);
  });

  it("distinguishes an omitted effort from explicitly clearing it on create and continue", async () => {
    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    const request = (url: string, body: object, method = "POST") => app.request(url, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await request("/api/settings", {
      agentDefaults: { agy: { thinkingEffort: "xhigh" } },
    }, "PUT")).status, 200);
    const base = { kind: "agy", workspaceId, prompt: "Check the board", model: "gemini-4-neon-xhigh" };
    const unsetRes = await request("/api/tasks", { ...base, thinkingEffort: "" });
    assert.equal(unsetRes.status, 201);
    const { task: unset } = await jsonOf(unsetRes);
    assert.equal(unset.thinkingEffort, undefined);
    assert.equal((await request(`/api/tasks/${unset.id}/start`, {})).status, 200);
    assert.equal((await waitSettled(unset.id)).thinkingEffort, undefined);
    assert.equal(runnerCalls.at(-1)?.thinkingEffort, undefined);

    const defaultRes = await request("/api/tasks", { ...base, start: true });
    assert.equal(defaultRes.status, 201);
    const { task } = await jsonOf(defaultRes);
    assert.equal((await waitSettled(task.id)).thinkingEffort, "xhigh");
    const resume = `/api/tasks/${task.id}/continue`;
    assert.equal((await request(resume, {})).status, 200);
    assert.equal((await waitSettled(task.id)).thinkingEffort, "xhigh");
    assert.equal(runnerCalls.at(-1)?.thinkingEffort, "xhigh");

    assert.equal((await request(resume, { thinkingEffort: "" })).status, 200);
    const continued = await waitSettled(task.id);
    assert.equal(continued.thinkingEffort, undefined);
    assert.equal(continued.model, base.model);
    assert.equal(continued.sessionId, runnerCalls.at(-1)?.sessionId);
    assert.equal(runnerCalls.at(-1)?.thinkingEffort, undefined);
  });

  it("I3 continue: workspace prefix on first start, skipped when session exists", async () => {
    const path = freshWorkspacePath();
    const createWs = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "注入空间", path }),
    });
    const { workspace } = await jsonOf(createWs);
    await app.request(`/api/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        settings: {
          systemPrompt: "SPACE_PROMPT_MARKER",
          skills: ["inject-skill"],
          mcp: "mcp-config-marker",
        },
      }),
    });

    const draftRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "USER_PROMPT_BODY",
        start: false,
      }),
    });
    const { task } = await jsonOf(draftRes);

    runnerCalls.length = 0;
    await app.request(`/api/tasks/${task.id}/start`, { method: "POST" });
    await waitSettled(task.id);
    assert.ok(runnerCalls.length >= 1);
    assert.match(runnerCalls[0].prompt, /SPACE_PROMPT_MARKER/);
    assert.match(runnerCalls[0].prompt, /inject-skill/);
    assert.match(runnerCalls[0].prompt, /mcp-config-marker/);
    assert.match(runnerCalls[0].prompt, /USER_PROMPT_BODY/);

    const afterStart = await jsonOf(await app.request(`/api/tasks/${task.id}`));
    assert.ok(afterStart.task.sessionId);

    runnerCalls.length = 0;
    const cont = await app.request(`/api/tasks/${task.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "CONTINUE_PROMPT_BODY" }),
    });
    assert.equal(cont.status, 200);
    await waitSettled(task.id);
    assert.ok(runnerCalls.length >= 1);
    // With session: workspace prefix must NOT be re-applied to the runner task prompt
    assert.doesNotMatch(runnerCalls[0].prompt, /SPACE_PROMPT_MARKER/);
    assert.equal(runnerCalls[0].continuePrompt, "CONTINUE_PROMPT_BODY");
  });

  it("followups: enqueue, delete, steer while running, and continue after stop", async () => {
    const post = (url: string, body?: unknown) => app.request(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    setFakeRunnerHold(true);
    const steered: string[] = [];
    const fake = runners.pi;
    runners.pi = {
      start: (...args) => ({
        ...fake.start(...args),
        steer(prompt) { steered.push(prompt); return true; },
      }),
    };
    const created = await post("/api/tasks", { kind: "pi", workspaceId, prompt: "original", start: true });
    assert.equal(created.status, 201);
    const { task } = await jsonOf(created);
    const queue = `/api/tasks/${task.id}/followups`;
    const enqueue = async (prompt: string) => {
      const res = await post(queue, { prompt });
      assert.equal(res.status, 200);
      const updated = (await jsonOf(res)).task;
      assert.equal(updated.id, task.id);
      const item = updated.followups.at(-1);
      assert.equal(item.prompt, prompt.trim());
      assert.ok(item.id);
      return item;
    };
    const first = await enqueue("  steer this  ");
    const removed = await enqueue("discard this");
    const last = await enqueue("continue with this");
    const deleted = await app.request(`${queue}/${removed.id}`, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.deepEqual((await jsonOf(deleted)).task.followups, [first, last]);
    assert.equal((await post(`${queue}/${removed.id}/steer`)).status, 404);
    assert.equal((await post(`${queue}/${first.id}/continue`)).status, 409);
    const sent = await post(`${queue}/${first.id}/steer`);
    assert.equal(sent.status, 200);
    assert.deepEqual((await jsonOf(sent)).task.followups, [last]);
    assert.deepEqual(steered, [first.prompt]);
    assert.equal(runnerCalls.length, 1);

    assert.equal((await post(`/api/tasks/${task.id}/stop`)).status, 200);
    setFakeRunnerHold(false);
    const continued = await post(`${queue}/${last.id}/continue`, { model: "  next-model  ", thinkingEffort: " high " });
    assert.equal(continued.status, 200);
    const updated = (await jsonOf(continued)).task;
    assert.deepEqual(updated.followups ?? [], []);
    assert.equal(updated.model, "next-model");
    assert.equal(updated.thinkingEffort, "high");
    await waitSettled(task.id);
    assert.equal(runnerCalls.length, 2);
    assert.equal(runnerCalls[1].continuePrompt, last.prompt);
  });

  it("followups: validates input before dispatch and preserves task error statuses", async () => {
    const queue = "/api/tasks/missing/followups";
    const post = (url: string, body: string) => app.request(url, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    for (const [body, status] of [
      ["{", 400], ["[]", 400], ["{}", 400], ['{"prompt":42}', 400], ['{"prompt":" "}', 400],
      [JSON.stringify({ prompt: "x".repeat(100_001) }), 413],
    ] as const) {
      assert.equal((await post(queue, body)).status, status);
    }
    assert.equal((await post(queue, '{"prompt":"valid"}')).status, 404);
    assert.equal((await app.request(`${queue}/missing`, { method: "DELETE" })).status, 404);
    for (const mode of ["steer", "continue"]) {
      const url = `${queue}/missing/${mode}`;
      for (const [body, status] of [
        ["{", 400], ['{"model":" "}', 400], ['{"thinkingEffort":5}', 400],
        [JSON.stringify({ model: "x".repeat(201) }), 413],
        [JSON.stringify({ thinkingEffort: "x".repeat(33) }), 413],
      ] as const) {
        assert.equal((await post(url, body)).status, status);
      }
      const missing = await post(url, "");
      assert.equal(missing.status, 404);
      assert.match((await jsonOf(missing)).error, /not found/);
    }
  });

  it("continue changes only the model, preserves history, and durably remembers the new selection", async () => {
    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    const { task } = await jsonOf(await app.request("/api/tasks", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "codex", workspaceId, prompt: "original", model: "old-model", start: true }),
    }));
    const first = await waitSettled(task.id);
    runnerCalls.length = 0;
    const response = await app.request(`/api/tasks/${task.id}/continue`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "next turn", model: "  new-model  " }),
    });
    assert.equal(response.status, 200);
    const continued = await waitSettled(task.id);
    assert.equal(continued.model, "new-model");
    assert.equal(continued.sessionId, first.sessionId);
    assert.equal(continued.cwd, first.cwd);
    assert.equal(continued.kind, "codex");
    assert.equal(continued.iteration, 2);
    assert.deepEqual(continued.prompts[0], first.prompts[0]);
    assert.deepEqual(continued.outputs[0], first.outputs[0]);
    assert.equal(continued.prompts[1].prompt, "next turn");
    assert.equal(runnerCalls.length, 1);
    assert.equal(runnerCalls[0]?.model, "new-model");
    assert.equal(runnerCalls[0]?.sessionId, first.sessionId);
    assert.equal(runnerCalls[0]?.kind, first.kind);
    assert.equal(runnerCalls[0]?.cwd, first.cwd);
    assert.equal(runnerCalls[0]?.continuePrompt, "next turn");
    await flushPersist();
    const saved = await getPool().query("SELECT model, session_id FROM tasks WHERE id = $1", [task.id]);
    assert.deepEqual(saved.rows, [{ model: "new-model", session_id: first.sessionId }]);
    assert.deepEqual((await jsonOf(await app.request("/api/model-history"))).history.codex, ["new-model", "old-model"]);

    // An omitted model keeps the latest choice, even with an empty request body.
    const again = await app.request(`/api/tasks/${task.id}/continue`, { method: "POST" });
    assert.equal(again.status, 200);
    await waitSettled(task.id);
    assert.equal(runnerCalls.at(-1)?.model, "new-model");
    assert.equal(runnerCalls.at(-1)?.sessionId, first.sessionId);
  });

  it("continue rejects invalid models and session/executor changes before any mutation", async () => {
    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    const { task } = await jsonOf(await app.request("/api/tasks", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "pi", workspaceId, prompt: "original", model: "old-model", start: true }),
    }));
    await waitSettled(task.id);
    const before = structuredClone(getTask(task.id));
    runnerCalls.length = 0;
    const invalid = [
      { model: 123 }, { model: [] }, { model: {} }, { model: false },
      { model: null }, { model: "" }, { model: "   " },
      { model: "new-model", kind: "codex" }, { sessionId: "another" },
      { cwd: "/tmp" }, { workspaceId: "another" },
    ];
    for (const body of invalid) {
      const response = await app.request(`/api/tasks/${task.id}/continue`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.deepEqual(getTask(task.id), before);
    }
    const oversized = await app.request(`/api/tasks/${task.id}/continue`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "x".repeat(201) }),
    });
    assert.equal(oversized.status, 413);
    assert.equal(runnerCalls.length, 0);
    assert.deepEqual(getTask(task.id), before);

    await saveTaskDurable({ ...getTask(task.id)!, sessionId: undefined });
    const missingSession = await app.request(`/api/tasks/${task.id}/continue`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "new-model" }),
    });
    assert.equal(missingSession.status, 409);
    assert.match((await jsonOf(missingSession)).error, /缺少原会话/);
    assert.equal(getTask(task.id)?.iteration, 1);
    assert.equal(getTask(task.id)?.model, "old-model");
    assert.equal(runnerCalls.length, 0);
    assert.deepEqual((await jsonOf(await app.request("/api/model-history"))).history.pi, ["old-model"]);
  });

  it("loads current native MCP settings on first launch, resume, and after clearing", async () => {
    const { workspace } = await jsonOf(await app.request("/api/workspaces", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "MCP runtime", path: freshWorkspacePath() }),
    }));
    const initial = JSON.stringify({ mcpServers: { tool: { url: "https://first.example/mcp" } } });
    const updated = JSON.stringify({ mcpServers: { tool: { command: "node", args: ["server.js"] } } });
    const save = (mcp: string) => app.request(`/api/workspaces/${workspace.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { mcp } }),
    });
    assert.equal((await save("{")).status, 400);
    assert.equal((await save(initial)).status, 200);
    const { task } = await jsonOf(await app.request("/api/tasks", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "codex", workspaceId: workspace.id, prompt: "MCP test", start: false }),
    }));
    runnerCalls.length = 0;
    await app.request(`/api/tasks/${task.id}/start`, { method: "POST" });
    await waitSettled(task.id);
    assert.equal(runnerCalls.at(-1)?.workspaceMcp, initial);
    assert.equal(runnerCalls.at(-1)?.prompt, "MCP test");
    for (const mcp of [updated, ""]) {
      assert.equal((await save(mcp)).status, 200);
      const response = await app.request(`/api/tasks/${task.id}/continue`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "next" }),
      });
      assert.equal(response.status, 200);
      await waitSettled(task.id);
      assert.equal(runnerCalls.at(-1)?.workspaceMcp, mcp || undefined);
      assert.ok(runnerCalls.at(-1)?.sessionId);
    }
  });

  it("I4 webhook auth: disabled / unauthorized / ok", async () => {
    const path = freshWorkspacePath();
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "hook空间", path }),
      }),
    );

    const bad = await app.request("/api/hooks/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong",
      },
      body: JSON.stringify({
        prompt: "from hook",
        agent: "pi",
        workspaceId: workspace.id,
      }),
    });
    assert.equal(bad.status, 401);

    const okBearer = await app.request("/api/hooks/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-webhook-secret",
      },
      body: JSON.stringify({
        prompt: "from hook bearer",
        agent: "pi",
        workspaceId: workspace.id,
        start: false,
      }),
    });
    assert.equal(okBearer.status, 201);
    assert.equal((await jsonOf(okBearer)).task.status, "draft");

    const okHeader = await app.request("/webhook/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-secret": "test-webhook-secret",
      },
      body: JSON.stringify({
        prompt: "from hook header",
        kind: "pi",
        workspaceId: workspace.id,
        lane: "draft",
      }),
    });
    assert.equal(okHeader.status, 201);

    const prev = process.env.AGENT_BOARD_WEBHOOK_SECRET;
    delete process.env.AGENT_BOARD_WEBHOOK_SECRET;
    try {
      const disabled = await app.request("/api/hooks/tasks", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-webhook-secret",
        },
        body: JSON.stringify({
          prompt: "x",
          agent: "pi",
          workspaceId: workspace.id,
        }),
      });
      assert.equal(disabled.status, 503);
    } finally {
      process.env.AGENT_BOARD_WEBHOOK_SECRET = prev;
    }
  });

  it("I5 PUT /api/settings round-trip", async () => {
    const put = await app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cliPaths: { pi: "/tmp/fake-pi" },
        quickPrompts: [{ label: "总结", content: "一句话总结" }],
        codexSandbox: false,
      }),
    });
    assert.equal(put.status, 200);
    const body = await jsonOf(put);
    assert.equal(body.cliPaths.pi.override, "/tmp/fake-pi");
    assert.equal(body.codexSandbox, false);
    assert.ok(Array.isArray(body.quickPrompts));
    assert.ok(body.quickPrompts.some((q: any) => q.content === "一句话总结"));

    const got = await jsonOf(await app.request("/api/settings"));
    assert.equal(got.cliPaths.pi.override, "/tmp/fake-pi");

    const cleared = await app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    assert.equal(cleared.status, 200);
    const after = await jsonOf(cleared);
    assert.equal(after.cliPaths.pi.override, "");
  });

  it("I6 uploads HTTP image + attachment + fetch", async () => {
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
      0x00, 0x05, 0xfe, 0x02, 0xfe, 0xa7, 0x35, 0x81, 0x84, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
      0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const fd = new FormData();
    fd.append("file", new File([png], "dot.png", { type: "image/png" }));
    const up = await app.request("/api/uploads", { method: "POST", body: fd });
    assert.equal(up.status, 201);
    const saved = await jsonOf(up);
    assert.ok(saved.name || saved.url);
    const name = saved.name || String(saved.url).split("/").pop();
    const get = await app.request(`/uploads/${name}`);
    assert.equal(get.status, 200);
    assert.match(get.headers.get("content-type") || "", /image\/png/);

    const fd2 = new FormData();
    fd2.append("file", new File([Buffer.from("hello attach")], "note.txt", { type: "text/plain" }));
    const up2 = await app.request("/api/uploads?as=attachment", { method: "POST", body: fd2 });
    assert.equal(up2.status, 201);
    const att = await jsonOf(up2);
    assert.ok(att.name);
    const get2 = await app.request(`/uploads/${att.name}?download=1&filename=note.txt`);
    assert.equal(get2.status, 200);
    assert.match(get2.headers.get("content-disposition") || "", /attachment/);
  });

  it("I7 SSE hello event includes tasks and workspaces", async () => {
    const path = freshWorkspacePath();
    await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "SSE空间", path }),
    });
    const ac = new AbortController();
    const res = await app.request("/api/events", { signal: ac.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
    const hello = (await readSseHello(res)) as {
      type: string;
      tasks: unknown[];
      workspaces: { name: string }[];
    };
    ac.abort();
    assert.equal(hello.type, "hello");
    assert.ok(Array.isArray(hello.tasks));
    assert.ok(Array.isArray(hello.workspaces));
    assert.ok(hello.workspaces.some((w) => w.name === "SSE空间"));
  });
  it("I8 JSON → PG migration imports tasks/logs and archives db.json", async () => {
    const migId = "mig_task_json_1";
    const payload = {
      tasks: [
        {
          id: migId,
          title: "migrated",
          kind: "pi",
          cwd: "/tmp/mig",
          prompt: "from-json-db",
          iteration: 1,
          status: "stopped",
          createdAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          endedAt: "2026-01-02T00:01:00.000Z",
          summary: "migrated task",
        },
      ],
    };
    assert.equal(isRepoDataPath(logsDir()), false);
    mkdirSync(logsDir(), { recursive: true });
    writeFileSync(jsonDbPath(), JSON.stringify(payload), "utf8");
    writeFileSync(
      join(logsDir(), `${migId}.jsonl`),
      `${JSON.stringify({ type: "start" })}\nmigrated-log-line\n`,
      "utf8",
    );

    clearHandlesForTests();
    installFakeRunners(runners as Record<string, (typeof runners)[keyof typeof runners]>);
    await resetStoreForTests();

    const got = await jsonOf(await app.request(`/api/tasks/${migId}`));
    assert.equal(got.task?.prompt, "from-json-db");
    assert.equal(got.task?.title, "migrated");
    assert.ok(got.logLineCount >= 1);
    const logBody = await jsonOf(await app.request(`/api/tasks/${migId}/log?lines=100`));
    assert.ok(
      (logBody.log || []).some(
        (l: string) => l.includes("migrated-log-line") || l.includes('"start"'),
      ),
    );

    assert.equal(existsSync(jsonDbPath()), false);
    const archived = readdirSync(join(jsonDbPath(), "..")).filter((f) =>
      f.startsWith("db.json.migrated-"),
    );
    assert.ok(archived.length >= 1);
    for (const f of archived) {
      try {
        unlinkSync(join(jsonDbPath(), "..", f));
      } catch {
        /* ignore */
      }
    }
  });

  it("I9 archive purge clears task_logs but keeps task row", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "归档日志空间", path }),
      }),
    );
    const { task } = await jsonOf(
      await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pi",
          workspaceId: workspace.id,
          prompt: "keep-me",
          title: "archive-log",
          start: false,
        }),
      }),
    );
    appendLog(task.id, "line-before-archive-1");
    appendLog(task.id, "line-before-archive-2");
    await flushPersist();
    assert.ok(logLineCount(task.id) >= 2);

    const move = await app.request(`/api/tasks/${task.id}/move`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lane: "archived" }),
    });
    assert.equal(move.status, 200);
    assert.equal((await jsonOf(move)).task.status, "archived");

    const purged = await purgeArchivedTaskLogs();
    assert.ok(purged.tasks >= 1);
    assert.equal(logLineCount(task.id), 0);

    const still = getTask(task.id);
    assert.ok(still);
    assert.equal(still!.prompt, "keep-me");
    assert.equal(still!.status, "archived");

    const api = await jsonOf(await app.request(`/api/tasks/${task.id}`));
    assert.equal(api.task.prompt, "keep-me");
    assert.equal(api.logLineCount, 0);
  });

  it("I10 browse rejects paths outside home", async () => {
    const bad = await app.request("/api/browse?path=/tmp");
    assert.equal(bad.status, 400);
    const badBody = await jsonOf(bad);
    assert.match(String(badBody.error), /outside home/i);

    const ok = await app.request(`/api/browse?path=${encodeURIComponent(browseHome)}`);
    assert.equal(ok.status, 200);
    const body = await jsonOf(ok);
    assert.equal(body.path, browseHome);
    assert.equal(body.parent, null);
    assert.ok(Array.isArray(body.entries));
  });

  it("I11 fake runner protocol: status/log order, continuePrompt, stop while held", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "协议空间", path }),
      }),
    );

    // happy path protocol
    runnerProtocol.length = 0;
    const { task } = await jsonOf(
      await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pi",
          workspaceId: workspace.id,
          prompt: "proto-run",
          start: true,
        }),
      }),
    );
    const settled = await waitSettled(task.id);
    assert.equal(settled.status, "succeeded");
    const kinds = runnerProtocol.filter((e) => e.taskId === task.id).map((e) => e.kind);
    assert.deepEqual(
      kinds.slice(0, 4),
      ["start", "status", "log", "status"],
    );
    const statuses = runnerProtocol
      .filter((e) => e.taskId === task.id && e.kind === "status")
      .map((e) => (e as { status: string }).status);
    assert.deepEqual(statuses, ["running", "succeeded"]);

    // continuePrompt plumbing
    runnerCalls.length = 0;
    runnerProtocol.length = 0;
    const cont = await app.request(`/api/tasks/${task.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "MORE_PLEASE" }),
    });
    assert.equal(cont.status, 200);
    await waitSettled(task.id);
    assert.equal(runnerCalls[0]?.continuePrompt, "MORE_PLEASE");
    assert.equal(
      runnerProtocol.find((e) => e.kind === "start" && e.taskId === task.id)?.continuePrompt,
      "MORE_PLEASE",
    );

    // stop while held running
    setFakeRunnerHold(true);
    runnerProtocol.length = 0;
    const held = await jsonOf(
      await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pi",
          workspaceId: workspace.id,
          prompt: "hold-me",
          start: true,
        }),
      }),
    );
    // wait until running
    const startWait = Date.now();
    let running = false;
    while (Date.now() - startWait < 2000) {
      const t = (await jsonOf(await app.request(`/api/tasks/${held.task.id}`))).task;
      if (t.status === "running") {
        running = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(running, "expected running while held");
    const stopRes = await app.request(`/api/tasks/${held.task.id}/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);
    const stopped = await waitSettled(held.task.id);
    assert.equal(stopped.status, "stopped");
    assert.ok(runnerProtocol.some((e) => e.kind === "stop" && e.taskId === held.task.id));
    setFakeRunnerHold(false);
  });

  it("I12 GET /api/health smoke", async () => {
    const res = await app.request("/api/health");
    assert.equal(res.status, 200);
    const body = await jsonOf(res);
    assert.equal(body.ok, true);
  });

  it("M3 rejects bad task input and oversized bodies", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "校验空间", path }),
      }),
    );

    const strFalse = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "x",
        start: "false",
      }),
    });
    assert.equal(strFalse.status, 400);

    const rel = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "pi", cwd: "relative/path", prompt: "x" }),
    });
    assert.equal(rel.status, 400);

    const fileCwd = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "pi", cwd: "/etc/hosts", prompt: "x" }),
    });
    assert.equal(fileCwd.status, 400);

    const overPrompt = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "p".repeat(100_001),
      }),
    });
    assert.equal(overPrompt.status, 413);

    const huge = await app.request("/api/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "5000000",
      },
      body: JSON.stringify({ kind: "pi", workspaceId: workspace.id, prompt: "x" }),
    });
    assert.equal(huge.status, 413);
  });

  it("S2 serves html attachments as download, not inline html", async () => {
    const fd = new FormData();
    fd.append(
      "file",
      new File([Buffer.from("<script>alert(1)</script>")], "x.html", { type: "text/html" }),
    );
    const up = await app.request("/api/uploads?as=attachment", { method: "POST", body: fd });
    assert.equal(up.status, 201);
    const saved = await jsonOf(up);
    const get = await app.request(`/uploads/${saved.name}`);
    assert.equal(get.status, 200);
    assert.match(get.headers.get("content-disposition") || "", /attachment/i);
    assert.equal(get.headers.get("x-content-type-options"), "nosniff");
    assert.equal(get.headers.get("content-type"), "application/octet-stream");
  });

  it("M2 create does not report success when persist fails", async () => {
    const { failNextPersistForTests } = await import("../../src/store.js");
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "故障空间", path }),
      }),
    );
    failNextPersistForTests("task");
    const res = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "should-not-stick",
        start: false,
      }),
    });
    assert.equal(res.status, 500);
    const listed = await jsonOf(await app.request("/api/tasks"));
    assert.ok(!(listed.tasks || []).some((t: { prompt?: string }) => t.prompt === "should-not-stick"));
    const health = await app.request("/api/health");
    assert.equal(health.status, 503);
    const recover = freshWorkspacePath();
    const again = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "恢复空间", path: recover }),
    });
    assert.equal(again.status, 201);
    const health2 = await app.request("/api/health");
    assert.equal(health2.status, 200);
    await assert.rejects(flushPersist(), /persist failed/);
    const health3 = await app.request("/api/health");
    assert.equal(health3.status, 200);
  });

  it("M1 prune keeps board meta in original order with an exact line budget", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "裁剪空间", path }),
      }),
    );
    const { task } = await jsonOf(
      await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pi",
          workspaceId: workspace.id,
          prompt: "trim",
          start: false,
        }),
      }),
    );
    const start = JSON.stringify({ type: "start" });
    const cont = JSON.stringify({ type: "continue", iteration: 2 });
    const exit = JSON.stringify({ type: "exit", code: 0 });
    appendLog(task.id, start);
    appendLog(task.id, "A");
    appendLog(task.id, "B");
    appendLog(task.id, cont);
    // Trigger the coarse database prune path (> keep + 50), not just exact trimming.
    for (let index = 0; index < 60; index++) appendLog(task.id, `filler-${index}`);
    appendLog(task.id, "C");
    appendLog(task.id, exit);
    await flushPersist();
    await pruneTaskLogsForTests(task.id, 4);
    const rows = await getPool().query<{ line: string }>(
      `SELECT line FROM task_logs WHERE task_id = $1 ORDER BY id ASC`,
      [task.id],
    );
    assert.deepEqual(
      rows.rows.map((r) => r.line),
      [start, cont, "C", exit],
    );
  });

  it("R2-M1 DB prune applies the character budget under the line cap", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "字符预算", path }),
      }),
    );
    const { task } = await jsonOf(
      await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "pi", workspaceId: workspace.id, prompt: "chars", start: false }),
      }),
    );
    for (let i = 0; i < 6; i++) appendLog(task.id, `L${i}${"x".repeat(1000)}`);
    await flushPersist();
    await pruneTaskLogsForTests(task.id, 100, 2500);
    const rows = await getPool().query<{ line: string }>(
      `SELECT line FROM task_logs WHERE task_id = $1 ORDER BY id ASC`,
      [task.id],
    );
    const total = rows.rows.reduce((n, r) => n + r.line.length, 0);
    assert.ok(rows.rows.length < 6);
    assert.ok(total <= 2500);
  });

  it("R2-M2 keeps degrade until a failed task batch is retried", async () => {
    const { failNextPersistForTests, upsertTask, isPersistDegraded } = await import("../../src/store.js");
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "批次故障", path }),
      }),
    );
    const make = async (prompt: string) => {
      const { task } = await jsonOf(
        await app.request("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "pi", workspaceId: workspace.id, prompt, start: false }),
        }),
      );
      return task;
    };
    const a = await make("batch-a");
    const b = await make("batch-b");
    await flushPersist();
    failNextPersistForTests("task");
    failNextPersistForTests("task");
    upsertTask({ ...a, title: "title-a2", updatedAt: new Date().toISOString() });
    upsertTask({ ...b, title: "title-b2", updatedAt: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(isPersistDegraded(), true);
    const other = freshWorkspacePath();
    ensureDir(other);
    const again = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "无关成功", path: other }),
    });
    assert.equal(again.status, 201);
    const health = await app.request("/api/health");
    assert.equal(health.status, 503);
    await flushPersist().catch(() => undefined);
    const rows = await getPool().query<{ title: string }>(
      `SELECT title FROM tasks WHERE ${arrayPredicate("id", 1)} ORDER BY title ASC`,
      [arrayParameter([a.id, b.id])],
    );
    assert.deepEqual(rows.rows.map((r) => r.title), ["title-a2", "title-b2"]);
    const health2 = await app.request("/api/health");
    assert.equal(health2.status, 200);
  });

  it("R2-M12 invalid continue JSON does not start the task", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "继续校验", path }),
      }),
    );
    const created = await jsonOf(
      await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pi",
          workspaceId: workspace.id,
          prompt: "base",
          start: true,
        }),
      }),
    );
    const settled = await waitSettled(created.task.id);
    assert.equal(settled.status, "succeeded");
    const callsBefore = runnerCalls.length;
    const bad = await app.request(`/api/tasks/${created.task.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{\"prompt\":",
    });
    assert.equal(bad.status, 400);
    assert.equal(runnerCalls.length, callsBefore);
    const empty = await app.request(`/api/tasks/${created.task.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "",
    });
    assert.equal(empty.status, 200);
  });

  it("R2-M12 rejects workspace settings of the wrong type", async () => {
    const path = freshWorkspacePath();
    ensureDir(path);
    const { workspace } = await jsonOf(
      await app.request("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "设置类型", path }),
      }),
    );
    const primed = await app.request(`/api/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { systemPrompt: "keep-me" } }),
    });
    assert.equal(primed.status, 200);
    const bad = await app.request(`/api/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: "bad" }),
    });
    assert.equal(bad.status, 400);
    const got = await jsonOf(await app.request(`/api/workspaces/${workspace.id}`));
    assert.equal(got.workspace.settings.systemPrompt, "keep-me");
  });

  it("R2-M13 concurrent settings patches keep both CLI keys", async () => {
    const { setSettingsBarrierForTests } = await import("../../src/settingsLock.js");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setSettingsBarrierForTests(gate);
    const a = app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cliPaths: { pi: "/tmp/pi-from-a" } }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const b = app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cliPaths: { claude: "/tmp/claude-from-b" } }),
    });
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
    const body = await jsonOf(await app.request("/api/settings"));
    assert.equal(body.cliPaths.pi.override, "/tmp/pi-from-a");
    assert.equal(body.cliPaths.claude.override, "/tmp/claude-from-b");
    setSettingsBarrierForTests(null);
  });

  it("I13 git-status lists every repo under the workspace and ignores client paths", async () => {
    clearGitStatusCacheForTests();
    const path = freshWorkspacePath();
    ensureDir(path);
    const git = (cwd: string, args: string[]) => {
      execFileSync("git", args, {
        cwd,
        stdio: "pipe",
        env: gitReadOnlyEnv({
          ...process.env,
          GIT_AUTHOR_NAME: "Tester",
          GIT_AUTHOR_EMAIL: "tester@example.com",
          GIT_COMMITTER_NAME: "Tester",
          GIT_COMMITTER_EMAIL: "tester@example.com",
        }),
      });
    };
    git(path, ["init", "-b", "main"]);
    writeFileSync(join(path, "README.md"), "a\n");
    git(path, ["add", "README.md"]);
    git(path, ["commit", "-m", "init readme"]);
    writeFileSync(join(path, "README.md"), "changed\n");
    const nested = join(path, "pkgs", "lib");
    mkdirSync(nested, { recursive: true });
    git(nested, ["init", "-b", "dev"]);
    writeFileSync(join(nested, "lib.txt"), "lib\n");
    git(nested, ["add", "lib.txt"]);
    git(nested, ["commit", "-m", "lib init"]);

    const create = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "git 空间", path }),
    });
    assert.equal(create.status, 201);
    const { workspace } = await jsonOf(create);

    const missing = await app.request("/api/workspaces/does-not-exist/git-status");
    assert.equal(missing.status, 404);

    const res = await app.request(
      `/api/workspaces/${workspace.id}/git-status?path=/etc&refresh=1`,
    );
    assert.equal(res.status, 200);
    const body = await jsonOf(res);
    assert.equal(body.workspaceId, workspace.id);
    assert.equal(body.root, path);
    assert.equal(body.caps.maxDepth, 6);
    assert.equal(body.caps.maxRepos, 32);
    assert.equal(body.caps.maxDirs, 4000);
    assert.equal(body.caps.maxFilesPerRepo, 200);
    assert.equal(body.repos.length, 2);
    const top = body.repos.find((repo: { relPath: string }) => repo.relPath === ".");
    const child = body.repos.find((repo: { relPath: string }) => repo.relPath === join("pkgs", "lib"));
    assert.equal(top.branch, "main");
    assert.equal(top.dirty, true);
    assert.equal(top.subject, "init readme");
    assert.ok(top.files.some((file: { path: string; code: string }) => file.path === "README.md" && file.code === " M"));
    assert.equal(child.branch, "dev");
    assert.equal(child.dirty, false);
    assert.ok(body.repos.every((repo: { path: string }) => repo.path === path || repo.path.startsWith(path + "/")));

    const cached = await jsonOf(await app.request(`/api/workspaces/${workspace.id}/git-status`));
    assert.equal(cached.cached, true);

    rmSync(path, { recursive: true, force: true });
    const gone = await app.request(`/api/workspaces/${workspace.id}/git-status?refresh=1`);
    assert.equal(gone.status, 400);
  });

function gitEnv(): NodeJS.ProcessEnv {
  return gitReadOnlyEnv({
    ...process.env,
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  });
}

function gitExec(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), stdio: "pipe" }).toString("utf8");
}

function initGitRepo(dir: string, commit = true): void {
  gitExec(dir, ["init", "-b", "main"]);
  if (!commit) return;
  writeFileSync(join(dir, "README.md"), "hi\n");
  gitExec(dir, ["add", "README.md"]);
  gitExec(dir, ["commit", "-m", "init"]);
}

function worktreeNames(root: string): string[] {
  const dir = join(root, ".agent-board", "worktrees");
  if (!existsSync(dir)) return [];
  return readdirSync(dir);
}

describe("git worktree HTTP", () => {
  const roots: string[] = [];

  beforeEach(async () => {
    clearHandlesForTests();
    installFakeRunners(runners as Record<string, (typeof runners)[keyof typeof runners]>);
    await resetStoreForTests();
    setNextTaskIdForTests(null);
    clearGitStatusCacheForTests();
  });

  after(async () => {
    setNextTaskIdForTests(null);
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  async function makeWorkspace(path: string): Promise<{ id: string; path: string }> {
    roots.push(path);
    const create = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "wt", path }),
    });
    assert.equal(create.status, 201);
    const { workspace } = await jsonOf(create);
    return workspace;
  }

  async function taskCount(): Promise<number> {
    const body = await jsonOf(await app.request("/api/tasks"));
    return body.tasks.length;
  }

  it("reports eligibility and round-trips an opted-in create", async () => {
    const path = freshWorkspacePath();
    initGitRepo(path);
    const workspace = await makeWorkspace(path);
    const head = gitExec(path, ["rev-parse", "HEAD"]).trim();

    const elig = await app.request(`/api/workspaces/${workspace.id}/git-worktree-eligibility`);
    assert.equal(elig.status, 200);
    const eligBody = await jsonOf(elig);
    assert.equal(eligBody.ok, true);
    assert.equal(eligBody.root, workspace.path);
    assert.equal(eligBody.head, head);

    const missing = await app.request("/api/workspaces/nope/git-worktree-eligibility");
    assert.equal(missing.status, 404);

    const off = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "stay on the root",
        title: "off",
        useGitWorktree: false,
      }),
    });
    assert.equal(off.status, 201);
    const offTask = (await jsonOf(off)).task;
    assert.equal(offTask.cwd, workspace.path);
    assert.equal(offTask.worktree, undefined);

    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "use a worktree",
        title: "on",
        useGitWorktree: true,
        start: true,
      }),
    });
    assert.equal(created.status, 201);
    const task = (await jsonOf(created)).task;
    assert.equal(task.workspaceId, workspace.id);
    assert.equal(task.cwd, join(workspace.path, ".agent-board", "worktrees", task.id));
    assert.equal(task.worktree.owned, true);
    assert.equal(task.worktree.branch, `agent-board/${task.id}`);
    assert.equal(task.worktree.baseHead, head);
    assert.equal(existsSync(task.cwd), true);
    assert.equal(gitExec(task.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), task.worktree.branch);

    await flushPersist();
    const row = await getPool().query(`SELECT cwd, worktree FROM tasks WHERE id = $1`, [task.id]);
    const stored = typeof row.rows[0].worktree === "string" ? JSON.parse(row.rows[0].worktree) : row.rows[0].worktree;
    assert.equal(row.rows[0].cwd, task.cwd);
    assert.equal(stored.branch, task.worktree.branch);
    assert.equal(stored.owned, true);

    const hook = await app.request("/api/hooks/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-webhook-secret",
      },
      body: JSON.stringify({
        prompt: "webhook worktree",
        agent: "pi",
        workspaceId: workspace.id,
        useGitWorktree: true,
      }),
    });
    assert.equal(hook.status, 201);
    const hooked = (await jsonOf(hook)).task;
    assert.equal(hooked.cwd, join(workspace.path, ".agent-board", "worktrees", hooked.id));
    assert.equal(hooked.worktree.owned, true);

    const del = await app.request("/api/tasks/batch-delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [task.id] }),
    });
    assert.equal(del.status, 200);
    const delBody = await jsonOf(del);
    assert.deepEqual(delBody.warnings, []);
    assert.equal(existsSync(task.cwd), false);
    assert.throws(() => gitExec(workspace.path, ["show-ref", "--verify", "--quiet", `refs/heads/${task.worktree.branch}`]));
  });

  it("returns 400 for ineligible, unborn, invalid boolean, and existing path without leftovers", async () => {
    const plain = freshWorkspacePath();
    writeFileSync(join(plain, "note.txt"), "x\n");
    const plainWs = await makeWorkspace(plain);
    const plainElig = await jsonOf(await app.request(`/api/workspaces/${plainWs.id}/git-worktree-eligibility`));
    assert.equal(plainElig.ok, false);

    const plainCreate = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: plainWs.id,
        prompt: "nope",
        useGitWorktree: true,
      }),
    });
    assert.equal(plainCreate.status, 400);
    assert.match((await jsonOf(plainCreate)).error, /git work tree root/);
    assert.equal(await taskCount(), 0);
    assert.deepEqual(worktreeNames(plain), []);

    const unbornPath = freshWorkspacePath();
    initGitRepo(unbornPath, false);
    const unbornWs = await makeWorkspace(unbornPath);
    const unbornElig = await jsonOf(await app.request(`/api/workspaces/${unbornWs.id}/git-worktree-eligibility`));
    assert.equal(unbornElig.ok, false);
    assert.match(unbornElig.reason, /no commits/);
    const unbornCreate = await app.request("/webhook/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-secret": "test-webhook-secret",
      },
      body: JSON.stringify({
        prompt: "unborn",
        agent: "pi",
        workspaceId: unbornWs.id,
        useGitWorktree: true,
      }),
    });
    assert.equal(unbornCreate.status, 400);
    assert.match((await jsonOf(unbornCreate)).error, /no commits/);
    assert.equal(await taskCount(), 0);
    assert.deepEqual(worktreeNames(unbornPath), []);

    const repo = freshWorkspacePath();
    initGitRepo(repo);
    const ws = await makeWorkspace(repo);
    const badBool = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: ws.id,
        prompt: "bad",
        useGitWorktree: "yes",
      }),
    });
    assert.equal(badBool.status, 400);
    assert.match((await jsonOf(badBool)).error, /useGitWorktree must be a boolean/);
    const badHook = await app.request("/api/hooks/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-webhook-secret",
      },
      body: JSON.stringify({
        prompt: "bad",
        agent: "pi",
        workspaceId: ws.id,
        useGitWorktree: 1,
      }),
    });
    assert.equal(badHook.status, 400);
    assert.match((await jsonOf(badHook)).error, /useGitWorktree must be a boolean/);
    assert.equal(await taskCount(), 0);
    assert.deepEqual(worktreeNames(repo), []);

    const id = "exists-http-1";
    const dest = join(repo, ".agent-board", "worktrees", id);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "keep.txt"), "keep\n");
    setNextTaskIdForTests(id);
    const existsRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: ws.id,
        prompt: "exists",
        useGitWorktree: true,
      }),
    });
    assert.equal(existsRes.status, 400);
    assert.match((await jsonOf(existsRes)).error, /already exists/);
    assert.equal(await taskCount(), 0);
    assert.equal(readFileSync(join(dest, "keep.txt"), "utf8"), "keep\n");
  });

  it("keeps a dirty worktree on delete and returns a warning", async () => {
    const path = freshWorkspacePath();
    initGitRepo(path);
    const workspace = await makeWorkspace(path);
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "pi",
        workspaceId: workspace.id,
        prompt: "dirty",
        title: "dirty",
        useGitWorktree: true,
      }),
    });
    assert.equal(created.status, 201);
    const task = (await jsonOf(created)).task;
    writeFileSync(join(task.cwd, "wip.txt"), "wip\n");
    const del = await app.request("/api/tasks/batch-delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [task.id] }),
    });
    assert.equal(del.status, 200);
    const body = await jsonOf(del);
    assert.ok(body.deleted.includes(task.id));
    assert.equal(body.warnings[0].code, "worktree_cleanup_skipped_dirty");
    assert.equal(existsSync(join(task.cwd, "wip.txt")), true);
    assert.equal(await taskCount(), 0);
  });

  it("returns 500 when git cannot be spawned and does not leave a task", async () => {
    const path = freshWorkspacePath();
    initGitRepo(path);
    const workspace = await makeWorkspace(path);
    const saved = process.env.PATH;
    process.env.PATH = join(freshWorkspacePath(), "missing-bin");
    try {
      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "pi",
          workspaceId: workspace.id,
          prompt: "no git",
          useGitWorktree: true,
        }),
      });
      assert.equal(res.status, 500);
      assert.match((await jsonOf(res)).error, /git /);
    } finally {
      process.env.PATH = saved;
    }
    assert.equal(await taskCount(), 0);
    assert.deepEqual(worktreeNames(path), []);
  });
});

describe("task health diagnostics", () => {
  it("returns 404 for unknown tasks and a health snapshot for existing tasks", async () => {
    const missing = await app.request("/api/tasks/does-not-exist/health");
    assert.equal(missing.status, 404);

    const workspaceId = (await jsonOf(await app.request("/api/workspaces"))).defaultWorkspaceId;
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "agy",
        workspaceId,
        prompt: "check health endpoint",
      }),
    });
    assert.equal(created.status, 201);
    const task = (await jsonOf(created)).task;

    const res = await app.request(`/api/tasks/${task.id}/health`);
    assert.equal(res.status, 200);
    const body = await jsonOf(res);
    assert.equal(body.health.taskId, task.id);
    assert.equal(body.health.kind, "agy");
    assert.equal(body.health.state, "idle");
    assert.equal(body.health.process.alive, false);
    assert.deepEqual(body.health.process.children, []);
  });
});
});

