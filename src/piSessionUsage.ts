import { constants } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { customProcessEnvForKind } from "./processEnv.js";
import { fields } from "./runners/eventFields.js";
import { piMessageUsage } from "./runners/usageFromEvent.js";
import { listTasks } from "./store.js";
import type { RunnerUsage } from "./usageRecord.js";
import { persistPiSessionUsage } from "./usageStats.js";

const headerLimit = 16 * 1024;
const chunkLimit = 2 * 1024 * 1024;
const passLimit = 64 * 1024 * 1024;
const sessionId = /^[a-z0-9][a-z0-9._-]{0,199}$/i;
type UsageEntry = { at: number; usage: RunnerUsage };
type Session = {
  id: string;
  parent?: string;
  born: number;
  inode: string;
  offset: number;
  size: number;
  checked?: number;
  discarding?: boolean;
};

function json(data: Buffer) {
  try { return fields(JSON.parse(data.toString("utf8"))); }
  catch { return undefined; }
}

function timestamp(value: unknown): number {
  if (typeof value === "string") return Date.parse(value);
  return typeof value === "number" && Number.isSafeInteger(value) ? value : NaN;
}

async function read(file: FileHandle, offset: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, offset);
  return buffer.subarray(0, bytesRead);
}

async function sessionFiles(root: string) {
  const paths: string[] = [];
  for (const item of await readdir(root, { withFileTypes: true }).catch((err) => {
    if (err.code === "ENOENT") return [];
    throw err;
  })) {
    if (!item.isDirectory()) continue;
    const dir = join(root, item.name);
    const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (child.isFile() && child.name.endsWith(".jsonl")) paths.push(join(dir, child.name));
    }
  }
  return paths.sort();
}

async function withSessionFile<T>(path: string, fn: (file: FileHandle, size: number, inode: string) => Promise<T>) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err) => {
    if (["ENOENT", "ELOOP", "EACCES"].includes(err.code)) return undefined;
    throw err;
  });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return;
    return await fn(file, stat.size, `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`);
  } finally { await file.close(); }
}

async function readHeader(path: string, file: FileHandle, size: number, inode: string): Promise<Session | undefined> {
  const buffer = await read(file, 0, Math.min(headerLimit, size));
  const lineEnd = buffer.indexOf(10);
  if (lineEnd < 0) return;
  const header = json(buffer.subarray(0, lineEnd));
  if (header?.type !== "session" || typeof header.id !== "string" || !sessionId.test(header.id)) return;
  const born = timestamp(header.timestamp);
  if (!Number.isFinite(born) || born < 0) return;
  const parent = typeof header.parentSession === "string" && header.parentSession
    ? resolve(dirname(path), header.parentSession) : undefined;
  return { id: header.id, parent, born, inode, offset: lineEnd + 1, size };
}

function isBoardChild(path: string, sessions: Map<string, Session>, roots: ReadonlySet<string>) {
  const child = sessions.get(path);
  if (!child?.parent || roots.has(child.id)) return false;
  const visited = new Set([path]);
  let parent: string | undefined = child.parent;
  while (parent && !visited.has(parent)) {
    visited.add(parent);
    const header = sessions.get(parent);
    if (!header) return false;
    if (roots.has(header.id)) return true;
    parent = header.parent;
  }
  return false;
}

function assistantRecord(data: Buffer, session: Session): UsageEntry | undefined {
  const entry = json(data);
  if (entry?.type !== "message" || typeof entry.id !== "string" || !sessionId.test(entry.id)) return;
  const message = fields(entry.message);
  if (message?.role !== "assistant") return;
  // A fork can copy its parent's conversation. Only count messages produced after the fork.
  const written = timestamp(entry.timestamp);
  const started = timestamp(message.timestamp);
  if (!Number.isFinite(written) || written < session.born || (Number.isFinite(started) && started < session.born)) return;
  const usage = piMessageUsage(message, entry.id);
  if (!usage.status && !usage.requests && usage.total === null && usage.costUsd === null) return;
  return { at: Number.isFinite(started) ? started : written, usage: { ...usage, source: "pi.session_child" } };
}

async function readUsageChunk(file: FileHandle, session: Session, limit: number) {
  const data = await read(file, session.offset, Math.min(limit, session.size - session.offset));
  let index = 0;
  let discarding = session.discarding;
  const records: UsageEntry[] = [];
  for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, index)) {
    if (!discarding) {
      const row = assistantRecord(data.subarray(index, end), session);
      if (row) records.push(row);
    }
    discarding = false;
    index = end + 1;
  }
  if (index === 0 && data.length === chunkLimit) {
    // Ignore oversized lines without getting stuck on them or parsing a suffix as a new entry.
    index = data.length;
    discarding = true;
  }
  return { records, index, discarding };
}

/** Only reads usage for descendants of registered Board sessions. Offsets are cached in memory;
 * deterministic database keys also make restarts and repeated imports safe. */
export function createPiSessionScanner() {
  const sessions = new Map<string, Session>();
  let lastPath = "";
  return async (root: string, roots: ReadonlySet<string>) => {
    if (!roots.size) return 0;
    const paths = await sessionFiles(root);
    const currentPaths = new Set(paths);
    for (const path of sessions.keys()) if (!currentPaths.has(path)) sessions.delete(path);
    for (const path of paths) {
      const stat = await lstat(path).catch(() => undefined);
      if (!stat?.isFile()) { sessions.delete(path); continue; }
      const cached = sessions.get(path);
      const inode = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      if (cached && cached.inode === inode && cached.size <= stat.size) {
        cached.size = stat.size;
        continue;
      }
      const header = await withSessionFile(path, (file, size, identity) => readHeader(path, file, size, identity));
      if (header) sessions.set(path, header);
      else sessions.delete(path);
    }
    // Resume after the last file processed so a large backlog cannot starve new sessions.
    const split = paths.findIndex((path) => path > lastPath);
    const ordered = split > 0 ? paths.slice(split).concat(paths.slice(0, split)) : paths;
    let budget = passLimit;
    let imported = 0;
    for (const path of ordered) {
      const session = sessions.get(path);
      if (!session || session.offset >= session.size || session.checked === session.size || !isBoardChild(path, sessions, roots)) continue;
      await withSessionFile(path, async (file, size, inode) => {
        if (session.inode !== inode || size < session.size) return;
        budget -= Math.min(chunkLimit, session.size - session.offset);
        const { records, index, discarding } = await readUsageChunk(file, session, chunkLimit);
        if (records.length) await persistPiSessionUsage(session.id, records);
        session.discarding = discarding;
        session.offset += index;
        session.checked = index ? undefined : session.size;
        imported += records.length;
      });
      lastPath = path;
      if (budget <= 0) break;
    }
    return imported;
  };
}

const scan = createPiSessionScanner();
let running: Promise<number> | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

export function syncPiSessionUsage() {
  if (running) return running;
  const configured = customProcessEnvForKind("pi").PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR;
  const roots = new Set(listTasks().filter((task) => task.kind === "pi" && task.sessionId).map((task) => task.sessionId!));
  const piHome = configured && isAbsolute(configured) ? configured : join(homedir(), ".pi", "agent");
  running = scan(join(piHome, "sessions"), roots).finally(() => { running = undefined; });
  return running;
}

export function startPiSessionUsage() {
  const run = () => { void syncPiSessionUsage().catch(() => console.warn("[usage] could not import Pi child sessions")); };
  timer = setInterval(run, 60_000);
  timer.unref();
  run();
}

export function stopPiSessionUsage() {
  clearInterval(timer);
  timer = undefined;
  return running;
}
