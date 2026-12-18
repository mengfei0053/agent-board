import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { primeChild } from "../spawnCollect.js";
import { isSshPath, parseSshPath, sshMasterInvocation } from "../sshWorkspace.js";
import type { Task } from "../types.js";
import type { Runner, RunnerHandle, RunnerHooks, RunnerStartOptions } from "./types.js";

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** A stable, private local cwd keeps CLI session lookup away from the board's source tree. */
function prepareLocalDirectory(task: Task, socket: string): string {
  const key = createHash("sha256").update(JSON.stringify([task.workspaceId, task.id, task.cwd])).digest("hex");
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const cwd = resolve(base, "agent-board", "ssh", key);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const { host, path } = parseSshPath(task.cwd);
  // Only use this run's authenticated connection. Never fall back to a different
  // user, SSH config or host if the master has gone away. Send scripts on stdin.
  const command = `cd ${quote(path)} && sh -s`;
  const script = `#!/bin/sh
set -eu
run() {
  ssh -F /dev/null -T -S ${quote(socket)} -oBatchMode=yes -oProxyCommand=false -- ${quote(host)} ${quote(command)}
}
case $# in
  0) run ;;
  1) printf '%s\\n' "$1" | run ;;
  *) echo 'usage: ./remote [shell-script]' >&2; exit 2 ;;
esac
`;
  const tmp = join(cwd, randomUUID());
  writeFileSync(tmp, script, { flag: "wx", mode: 0o700 });
  renameSync(tmp, join(cwd, "remote"));
  return cwd;
}

function localSshPrompt(location: string, prompt: string): string {
  return `[SSH 远程项目]
你是本机 Agent，项目位于远端 ${JSON.stringify(location)}。当前目录只是本机临时工作目录，不是项目源码。
请先执行 ./remote 'pwd && ls -la' 确认项目，再用 ./remote 'cat README.md' 等命令读取文件。
每次调用都通过 SSH 从远程项目根目录开始。请通过 ./remote 在远端修改文件、执行 Git 操作、构建和测试，不要在本机目录创建项目副本。
多行脚本可用 ./remote <<'EOF' 传入。不要索取或输出 SSH 密码、私钥。

---

${prompt}`;
}

function startLocal(runner: Runner, input: Task, cwd: string, hooks: RunnerHooks, opts?: RunnerStartOptions) {
  const local = { ...input, cwd };
  // Without a session the CLI combines the original prompt and follow-up itself.
  if (opts?.continuePrompt && input.sessionId) {
    return runner.start(local, hooks, { ...opts, continuePrompt: localSshPrompt(input.cwd, opts.continuePrompt) });
  }
  local.prompt = localSshPrompt(input.cwd, input.prompt);
  return runner.start(local, hooks, opts);
}

/** Keep one authenticated connection for the run. Only the SSH client receives the credential. */
export function projectRunner(runner: Runner, task: Task): Runner {
  if (!isSshPath(task.cwd) || task.sshAgent !== "local") return runner;
  return { start(input, hooks, opts) {
    let inner: RunnerHandle | undefined;
    let stopped = false;
    let ready = false;
    let socketDir: string | undefined;
    let master: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    function close() {
      clearTimeout(timer);
      master?.stdin?.end();
      if (master && master.exitCode === null && !master.signalCode) master.kill();
      if (socketDir) {
        try { rmSync(socketDir, { force: true, recursive: true }); }
        catch (err) { console.warn("[ssh] control socket cleanup failed", err); }
      }
      socketDir = undefined;
    }
    function fail(reason: string) {
      if (stopped) return;
      stopped = true;
      close();
      if (!inner?.settled) finish();
      hooks.onStatus({
        status: "failed", lastEvent: inner ? "ssh_disconnected" : "spawn_error",
        error: reason, endedAt: new Date().toISOString(),
      });
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      close();
      inner?.stop();
      if (!inner?.settled) finish();
    }
    const handle: RunnerHandle = {
      stop, settled,
      stopAndWait: async timeout => {
        stop();
        await inner?.stopAndWait?.(timeout);
      },
      steer: prompt => inner?.steer?.(prompt) ?? false,
      getDiagnostics: () => inner?.getDiagnostics?.() ?? {},
    };
    try {
      // Keep the Unix socket path below OpenSSH's platform-specific length limit.
      socketDir = mkdtempSync("/tmp/agent-board-ssh-");
      const socket = join(socketDir, "control");
      const cwd = prepareLocalDirectory(input, socket);
      const ssh = sshMasterInvocation(input.cwd, input.workspaceId, socket);
      master = spawn(ssh.cmd, ssh.args, {
        env: ssh.env, detached: true, stdio: ["pipe", "pipe", "pipe", ssh.fd3 ? "pipe" : "ignore"],
      });
      primeChild(master, ssh.input, ssh.fd3);
      let diagnostic = "";
      master.stderr?.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-500); });
      master.once("error", error => fail(error.message));
      master.once("close", () => {
        if (stopped) return;
        if (!ready) return fail(`SSH 连接失败：${diagnostic.trim() || "请检查登录配置"}`);
        fail("SSH 连接已断开，本机 Agent 已停止，请检查连接后继续任务");
        inner?.stop();
      });
      timer = setTimeout(() => fail("连接远程项目超时"), 15000);
      let output = "";
      master.stdout?.on("data", chunk => {
        if (ready || stopped) return;
        output = (output + chunk).slice(-1024);
        if (!output.includes("agent-board-ready\n")) return;
        ready = true;
        clearTimeout(timer);
        try {
          inner = startLocal(runner, input, cwd, {
            ...hooks,
            onStatus(patch) {
              if (["succeeded", "failed", "stopped"].includes(patch.status || "")) {
                stopped = true;
                close();
                if (!inner?.settled) finish();
              }
              hooks.onStatus(patch);
            },
          }, opts);
          handle.pid = inner.pid;
          inner.settled?.then(finish, finish);
        } catch (err) { fail(String(err)); }
      });
    } catch (err) { queueMicrotask(() => fail(String(err))); }
    return handle;
  } };
}
