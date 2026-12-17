import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSshPath, sshAgentInvocation, validateTaskDirectory } from "./sshWorkspace.js";

test("SSH locations separate the connection identity from literal POSIX paths", () => {
  assert.deepEqual(parseSshPath("ssh://dev", true), {
    authority: "ssh://dev", host: "dev", port: undefined, user: undefined, path: "", usePassword: false,
  });
  const target = parseSshPath("ssh+password://alice@dev.example:2022/a b/%2F#?$");
  assert.equal(target.authority, "ssh+password://alice@dev.example:2022");
  assert.equal(target.path, "/a b/%2F#?$");
  assert.equal(target.usePassword, true);
  assert.throws(() => validateTaskDirectory(target.authority + target.path, "unknown"), /请输入 SSH 密码/);
});

test("reject malformed SSH hosts, embedded credentials, control characters and invalid ports", () => {
  for (const invalid of [
    "ssh://host", "ssh://-oProxyCommand=bad/path", "ssh://a;b/path", "ssh://u@host name/path",
    "ssh://a:secret@host/path", "ssh+password://host/path", "ssh://u@host:0/", "ssh://dev:65536/",
    "ssh://foo@bar@dev/", "ssh://dev/abc\0", "ssh://dev/abc\n", "ssh://dev:1e3/path",
  ]) assert.throws(() => parseSshPath(invalid), /SSH|绝对路径/, invalid);
});

test("SSH runs a constant command with strict host verification, without interpolating prompts or paths", () => {
  const path = "/project '$(whoami)'";
  const argv = ["claude", "--print", "secret; $USER\n'`example`'"];
  const inv = sshAgentInvocation(`ssh://alice@dev:2222${path}`, "one", argv);
  assert.equal(inv.cmd, "ssh");
  assert.equal(inv.fd3, undefined);
  assert.ok(inv.args.includes("-oStrictHostKeyChecking=yes"));
  assert.ok(inv.args.includes("-oPreferredAuthentications=publickey"));
  assert.deepEqual(inv.args.slice(-7, -1), ["-p", "2222", "-l", "alice", "--", "dev"]);
  assert.equal(inv.args.at(-1), sshAgentInvocation("ssh://dev/", "two", ["pi"]).args.at(-1));
  assert.deepEqual(JSON.parse(inv.input), { path, argv, rpc: false });
});
