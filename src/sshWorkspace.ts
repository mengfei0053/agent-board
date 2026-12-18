import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { HttpError } from "./httpError.js";
import { resolveAllowedDirectory } from "./paths.js";
import { spawnCollect } from "./spawnCollect.js";

// Workspace.path and Task.cwd snapshot the same location. Never put a secret in either.
const passwords = new Map<string, { authority: string; password: string }>();
const helper = readFileSync(new URL("./sshRemote.py", import.meta.url), "utf8");
const remoteCommand = `python3 -I -c '${helper.replaceAll("'", "'\\''")}'`;

export function isSshPath(path: string): boolean {
  return path.startsWith("ssh://") || path.startsWith("ssh+password://");
}

export function parseSshPath(raw: string, allowHome = false) {
  const match = /^(ssh(?:\+password)?):\/\/(?:([A-Za-z0-9_][A-Za-z0-9_.-]*)@)?([A-Za-z0-9_][A-Za-z0-9_.-]*)(?::([0-9]{1,5}))?(\/.*)?$/u.exec(raw);
  if (!match || raw.length > 4000 || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new HttpError(400, "SSH 地址无效，请检查用户名、主机和远程绝对路径");
  }
  const [, scheme, user, host, port, path = ""] = match;
  const usePassword = scheme === "ssh+password";
  if (usePassword && !user) throw new HttpError(400, "SSH 密码登录需要用户名");
  if (port && (+port < 1 || +port > 65535)) throw new HttpError(400, "SSH 端口范围为 1–65535");
  if (!path && !allowHome) throw new HttpError(400, "请指定远程绝对路径");
  const authority = `${scheme}://${user ? user + "@" : ""}${host}${port ? ":" + Number(port) : ""}`;
  return { authority, host, port, user, path, usePassword };
}

type Target = ReturnType<typeof parseSshPath>;

function passwordFor(target: Target, workspaceId?: string, supplied?: unknown): string | undefined {
  if (!target.usePassword) return undefined;
  if (supplied !== undefined && supplied !== "") {
    if (typeof supplied !== "string" || supplied.length > 4096 || /[\r\n\0]/.test(supplied)) {
      throw new HttpError(400, "SSH 密码格式无效");
    }
    return supplied;
  }
  const saved = workspaceId ? passwords.get(workspaceId) : undefined;
  if (saved?.authority === target.authority) return saved.password;
  throw new HttpError(400, "请输入 SSH 密码。看板重启后请编辑工作区重新输入密码。");
}

export function forgetSshPassword(id: string): void {
  passwords.delete(id);
}

export function validateTaskDirectory(cwd: string, workspaceId: string): string {
  if (!isSshPath(cwd)) return resolveAllowedDirectory(cwd, "cwd");
  // The helper chdirs on every launch; never fall back to a local directory.
  passwordFor(parseSshPath(cwd), workspaceId);
  return cwd;
}

function sshInvocation(target: Target, password: string | undefined, request: object, masterSocket?: string) {
  const args = [
    "-T", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10", "-oConnectionAttempts=1",
    "-oServerAliveInterval=15", "-oServerAliveCountMax=3", "-oClearAllForwardings=yes",
    "-oForwardAgent=no", "-oForwardX11=no", "-oPermitLocalCommand=no",
    ...(masterSocket ? ["-M", "-S", masterSocket, "-oControlPersist=no"] : ["-oControlPath=none"]),
    "-oNumberOfPasswordPrompts=1", "-oStdinNull=no", "-oRemoteCommand=none",
    ...(target.usePassword ? ["-oBatchMode=no", "-oPreferredAuthentications=password"]
      : ["-oBatchMode=yes", "-oPreferredAuthentications=publickey"]),
    ...(target.port ? ["-p", String(Number(target.port))] : []),
    ...(target.user ? ["-l", target.user] : []),
    "--", target.host, remoteCommand,
  ];
  // Don't expose board secrets to ssh, config helpers or SendEnv rules.
  const env: NodeJS.ProcessEnv = { SSH_ASKPASS_REQUIRE: "never" };
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "SSH_AUTH_SOCK", "SystemRoot", "USERPROFILE"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // sshpass reads a dedicated anonymous pipe. Neither argv nor env contains the password.
  return {
    env,
    cmd: password ? "sshpass" : "ssh",
    args: password ? ["-d", "3", "ssh", ...args] : args,
    fd3: password ? password + "\n" : undefined,
    input: JSON.stringify({ path: target.path, ...request }) + "\n",
  };
}

export function sshMasterInvocation(cwd: string, workspaceId: string, socket: string) {
  const target = parseSshPath(cwd);
  return sshInvocation(target, passwordFor(target, workspaceId), { master: true }, socket);
}

export function sshAgentInvocation(cwd: string, workspaceId: string, argv: string[], rpc = false) {
  const target = parseSshPath(cwd);
  return sshInvocation(target, passwordFor(target, workspaceId), { argv, rpc });
}

async function inspectDirectory(target: Target, password: string | undefined, browse: boolean) {
  const { cmd, args, input, fd3, env } = sshInvocation(target, password, { browse });
  const result = await spawnCollect(cmd, args, { input, fd3, env, timeoutMs: 15000, maxBytes: 2_000_000 });
  if (result.timedOut) throw new HttpError(400, "SSH 连接超时");
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(-500);
    if (/spawn sshpass ENOENT/.test(detail)) throw new HttpError(400, "密码登录需要在看板所在机器安装 sshpass");
    if (/spawn ssh ENOENT/.test(detail)) throw new HttpError(400, "请在看板所在机器安装 OpenSSH 客户端");
    if (target.usePassword && result.code === 5) throw new HttpError(400, "SSH 用户名或密码错误");
    if (/host key verification failed/i.test(detail)) {
      throw new HttpError(400, "SSH 主机密钥校验失败，请先在看板所在机器上用 ssh 核对主机指纹并加入 known_hosts");
    }
    throw new HttpError(400, `SSH 连接或目录检查失败：${detail || `exit ${result.code}`}`);
  }
  let data;
  try { data = JSON.parse(result.stdout); } catch { /* invalid response below */ }
  if (typeof data?.path !== "string" || !posix.isAbsolute(data.path) || !Array.isArray(data.entries) ||
      !data.entries.every((name: unknown) => typeof name === "string" && !name.includes("/"))) {
    throw new HttpError(400, "SSH 目录响应无效，请检查远端 shell 启动输出");
  }
  parseSshPath(target.authority + data.path);
  return { path: data.path as string, parent: data.path === "/" ? null : posix.dirname(data.path), entries: data.entries as string[] };
}

export function browseSsh(raw: string, workspaceId?: string, supplied?: unknown) {
  const target = parseSshPath(raw, true);
  return inspectDirectory(target, passwordFor(target, workspaceId, supplied), true);
}

/** Only replace the in-memory credential after validation AND durable workspace save. */
export async function prepareWorkspaceLocation(id: string, raw: string, supplied?: unknown) {
  if (!isSshPath(raw)) {
    return { path: resolveAllowedDirectory(raw, "path"), commit: () => forgetSshPassword(id) };
  }
  const target = parseSshPath(raw);
  const password = passwordFor(target, id, supplied);
  const { path } = await inspectDirectory(target, password, false);
  return {
    path: target.authority + path,
    commit() {
      if (password) passwords.set(id, { authority: target.authority, password });
      else forgetSshPassword(id);
    },
  };
}
