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
  t.after(async () => {
    process.env.PATH = originalPath;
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
case "$*" in *'${password}'*|*'$(exit 9)'*) exit 3;; esac
case "$*" in *'-oStrictHostKeyChecking=yes'*) ;; *) exit 4;; esac
for arg do command="$arg"; done
exec /bin/sh -c "$command"
`, { mode: 0o700 });
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
require('node:fs').writeFileSync('received', JSON.stringify(process.argv.slice(2)));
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
  const waitDone = async () => {
    const end = Date.now() + 5000;
    while (["running", "queued"].includes(store.getTask(task.id)!.status) && Date.now() < end) await delay(25);
    const current = store.getTask(task.id)!;
    assert.equal(current.status, "succeeded", current.error);
    assert.equal(current.cwd, path);
    return JSON.parse(readFileSync(join(cwd, "received"), "utf8"));
  };
  assert.ok((await waitDone()).includes(input.prompt));
  await request(wsUrl, { path: path + "/child" }, 200, "PATCH");
  const resume = `/api/tasks/${task.id}/continue`;
  await request(resume, { prompt: "again" });
  const args = await waitDone();
  assert.ok(args.includes("again") && args.includes("--resume"));
  forgetSshPassword(workspaceId);
  await request(resume, { prompt: "missing password" }, 400);
  await request(wsUrl, { password }, 200, "PATCH");
  await store.flushPersist();
  for (const table of ["workspaces", "tasks", "task_logs"]) {
    const rows = (await store.getPool().query(`SELECT * FROM ${table}`)).rows;
    assert.ok(!JSON.stringify(rows).includes(password));
  }
});
