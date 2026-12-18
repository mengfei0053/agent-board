import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { jsonOf, startTestDb, stopTestDb, testDataRoot } from "./harness.js";

test("SSH workspace: browse, validate, save, run and resume without persisting a password", async (t) => {
  await startTestDb();
  const { app } = await import("../../src/server.js");
  const store = await import("../../src/store.js");
  const { forgetSshPassword } = await import("../../src/sshWorkspace.js");
  const root = testDataRoot();
  const originalPath = process.env.PATH;
  const originalCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = join(root, "cache");
  t.after(async () => {
    process.env.PATH = originalPath;
    if (originalCache) process.env.XDG_CACHE_HOME = originalCache;
    else delete process.env.XDG_CACHE_HOME;
    await store.flushPersist();
    await store.closePool();
    await stopTestDb();
  });
  await store.initStore();
  // Run the actual helper via a loopback shell, never access real credentials or the network.
  const bin = join(root, "bin");
  const cwd = join(root, "远程 project '$(exit 9)");
  mkdirSync(bin);
  mkdirSync(join(cwd, "child"), { recursive: true });
  process.env.PATH = `${bin}:${originalPath}`;
  const password = " fixture secret $() ";
  writeFileSync(join(bin, "sshpass"), `#!/bin/sh
[ "$1" = -d ] && [ "$2" = 3 ] || exit 2
IFS= read -r pass <&3
[ "$pass" = '${password}' ] || exit 5
shift 2
exec "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, "ssh"), `#!/bin/sh
case "$*" in *'${password}'*) exit 3;; esac
for arg do command="$arg"; done
case "$*" in
  *'-oProxyCommand=false'*) exec /bin/sh -c "$command" ;;
  *'$(exit 9)'*) exit 3 ;;
  *'-oStrictHostKeyChecking=yes'*) exec /bin/sh -c "$command" ;;
  *) exit 4 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
const fs = require('node:fs');
const local = fs.existsSync('./remote');
const target = local ? require('node:child_process').execFileSync('./remote', ['pwd'], {encoding:'utf8'}).trim() : process.cwd();
fs.writeFileSync(require('node:path').join(target, 'received'), JSON.stringify({cwd: process.cwd(), args: process.argv.slice(2)}));
console.log(JSON.stringify({type:'result', result:'ssh done'}));
`, { mode: 0o700 });
  const request = async (url: string, body: object, expected = 200, method = "POST") => {
    const res = await app.request(url, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await jsonOf(res);
    assert.ok(!JSON.stringify(data).includes(password));
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  };
  const key = `ssh://dev${cwd}`;
  const path = `ssh+password://user@dev:2222${cwd}`;
  const browse = "/api/browse/ssh";
  assert.deepEqual((await request(browse, { path: key })).entries, ["child"]);
  await request(browse, { path: key + "/missing" }, 400);
  await request(browse, { path, password: "wrong" }, 400);
  await request("/api/workspaces", { name: "remote", path }, 400);
  const { workspace } = await request("/api/workspaces", { name: "remote", path, password }, 201);
  const workspaceId = workspace.id;
  assert.equal(workspace.path, path);
  assert.equal((await request(browse, { path, workspaceId })).path, cwd);
  await request(browse, { path: path.replace("dev:", "other:"), workspaceId }, 400);
  const wsUrl = `/api/workspaces/${workspaceId}`;
  await request(wsUrl, { path, password: "wrong" }, 400, "PATCH");
  assert.equal((await request(browse, { path, workspaceId })).path, cwd, "failed edits keep the working password");
  assert.equal((await jsonOf(await app.request(`${wsUrl}/git-status`))).disabled, true);
  const input = { workspaceId, prompt: "do not expand: $(exit 9)", kind: "claude" };
  await request("/api/tasks", { ...input, useGitWorktree: true }, 400);
  const { task } = await request("/api/tasks", { ...input, start: true }, 201);
  const waitDone = async (id: string, project: string) => {
    const end = Date.now() + 5000;
    while (["running", "queued"].includes(store.getTask(id)!.status) && Date.now() < end) await delay(25);
    const current = store.getTask(id)!;
    assert.equal(current.status, "succeeded", current.error);
    const received = readFileSync(join(project, "received"), "utf8");
    assert.ok(!received.includes(password));
    return JSON.parse(received);
  };
  assert.equal(task.sshAgent, "local");
  const first = await waitDone(task.id, cwd);
  assert.notEqual(first.cwd, cwd);
  assert.ok(first.cwd.startsWith(join(root, "cache")));
  assert.ok(first.args.at(-1).includes("./remote 'pwd && ls -la'"));
  assert.ok(first.args.at(-1).includes(path));
  assert.ok(first.args.at(-1).endsWith(input.prompt));
  assert.equal(store.getTask(task.id)?.prompt, input.prompt);
  assert.ok(!readFileSync(join(first.cwd, "remote"), "utf8").includes(password));
  await request(wsUrl, { settings: { sshAgent: "unknown" } }, 400, "PATCH");
  await request(wsUrl, { path: path + "/child", settings: { sshAgent: "remote" } }, 200, "PATCH");
  const resume = `/api/tasks/${task.id}/continue`;
  await request(resume, { prompt: "again" });
  const again = await waitDone(task.id, cwd);
  assert.equal(again.cwd, first.cwd);
  assert.equal(store.getTask(task.id)?.cwd, path);
  assert.ok(again.args.at(-1).endsWith("again") && again.args.includes("--resume"));
  assert.equal(again.args.at(-1).split("[SSH 远程项目]").length, 2);
  const { task: remote } = await request("/api/tasks", { ...input, start: true }, 201);
  assert.equal(remote.sshAgent, "remote");
  const received = await waitDone(remote.id, join(cwd, "child"));
  assert.equal(received.cwd, join(cwd, "child"));
  assert.equal(received.args.at(-1), input.prompt);
  forgetSshPassword(workspaceId);
  await request(resume, { prompt: "missing password" }, 400);
  await request(wsUrl, { password }, 200, "PATCH");
  await store.flushPersist();
  const saved = await store.getPool().query("SELECT id, ssh_agent FROM tasks");
  assert.equal(saved.rows.find(row => row.id === task.id)?.ssh_agent, "local");
  assert.equal(saved.rows.find(row => row.id === remote.id)?.ssh_agent, "remote");
  // Simulate a session created before the CLI host was recorded.
  await store.getPool().query("UPDATE tasks SET ssh_agent = NULL WHERE id = $1", [remote.id]);
  await store.closePool();
  store.disableMemoryStoreForTests();
  await store.initStore();
  assert.equal(store.getTask(task.id)?.sshAgent, "local");
  assert.equal(store.getTask(remote.id)?.sshAgent, "remote");
  for (const table of ["workspaces", "tasks", "task_logs"]) {
    const rows = (await store.getPool().query(`SELECT * FROM ${table}`)).rows;
    assert.ok(!JSON.stringify(rows).includes(password));
  }
});
