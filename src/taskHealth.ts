import { open, readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { readAgyTranscriptSnapshot } from "./runners/agyTranscript.js";
import type { RunnerDiagnostics } from "./runners/types.js";
import type { AgentKind, Task, TaskStatus } from "./types.js";

const ACTIVE_STATUSES = new Set<TaskStatus>(["queued", "running", "blocked"]);
const CLK_TCK = 100;
const PAGE_BYTES = 4096;
const MAX_CHILDREN = 20;
const MAX_SCAN_FDS = 512;
const PROC_BATCH_SIZE = 64;
const CLI_LOG_TAIL_BYTES = 16 * 1024;
const CMDLINE_MAX_CHARS = 160;
const LOG_LINE_MAX_CHARS = 220;
const WAITING_MODEL_SILENT_SEC = 120;
const STALE_UNKNOWN_SILENT_SEC = 180;
const STREAM_BEHIND_GRACE_MS = 5_000;

export type TaskHealthState =
  | "active"
  | "waiting_model"
  | "waiting_subprocess"
  | "stalled_stream"
  | "exited"
  | "idle"
  | "unknown";

export type TaskChildProcess = {
  pid: number;
  ppid: number;
  comm: string;
  cmdline: string;
  state: string;
};

export type TaskNetworkSummary = {
  established: number;
  sendQueueBytes: number;
  recvQueueBytes: number;
};

export type TaskCliLogSummary = {
  lastModifiedAt?: string;
  lastLine?: string;
};

export type TaskTranscriptSummary = {
  lastStepIndex: number;
  lastStepType: string;
  lastStepStatus: string;
  lastStepAt?: string;
  runningBackgroundSteps: number;
  streamBehind: boolean;
};

export type TaskHealthReport = {
  taskId: string;
  kind: AgentKind;
  status: TaskStatus;
  checkedAt: string;
  state: TaskHealthState;
  summary: string;
  silentSeconds: number | null;
  process: {
    pid: number | null;
    alive: boolean;
    state?: string;
    cpuSeconds?: number;
    rssBytes?: number;
    children: TaskChildProcess[];
    network?: TaskNetworkSummary;
  };
  cliLog?: TaskCliLogSummary;
  transcript?: TaskTranscriptSummary;
};

export type InspectTaskHealthOptions = {
  runner?: RunnerDiagnostics;
  cliLogFile?: string;
  appDataDir?: string;
  procRoot?: string;
  platform?: NodeJS.Platform;
  nowMs?: number;
};

type ParsedProcStat = {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  cpuSeconds: number;
  rssBytes: number;
};

export function redactDiagnosticText(raw: string, maxChars: number): string {
  const flat = raw
    .replace(/\/\/([^/\s:@]+):([^/\s@]+)@/g, "//$1:***@")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "sk-***")
    .replace(
      /(--?(?:api[-_]?key|token|password|secret|auth)\s*[=\s]\s*)([^\s'"]+)/gi,
      "$1***",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars)}…`;
}

export function parseProcStat(raw: string): ParsedProcStat | null {
  const trimmed = raw.trim();
  const openIdx = trimmed.indexOf("(");
  const closeIdx = trimmed.lastIndexOf(")");
  if (openIdx <= 0 || closeIdx <= openIdx) return null;
  const pid = Number(trimmed.slice(0, openIdx).trim());
  const comm = trimmed.slice(openIdx + 1, closeIdx);
  const rest = trimmed.slice(closeIdx + 1).trim().split(/\s+/);
  if (!Number.isSafeInteger(pid) || pid <= 0 || rest.length < 22) return null;
  const state = rest[0] || "";
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const rssPages = Number(rest[21]);
  if (!Number.isSafeInteger(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) {
    return null;
  }
  return {
    pid,
    comm,
    state,
    ppid,
    cpuSeconds: Math.round(((utime + stime) / CLK_TCK) * 10) / 10,
    rssBytes: Number.isFinite(rssPages) && rssPages >= 0 ? rssPages * PAGE_BYTES : 0,
  };
}

export function parseProcNetTcpTable(
  tableText: string,
  socketInodes: ReadonlySet<string>,
): TaskNetworkSummary {
  let established = 0;
  let sendQueueBytes = 0;
  let recvQueueBytes = 0;
  if (!socketInodes.size || !tableText) return { established, sendQueueBytes, recvQueueBytes };
  const lines = tableText.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i]?.trim().split(/\s+/);
    if (!cols || cols.length < 10) continue;
    const inode = cols[9];
    if (!inode || !socketInodes.has(inode)) continue;
    if (cols[3] !== "01") continue; // 01 = TCP_ESTABLISHED
    established += 1;
    const [txHex, rxHex] = (cols[4] || "").split(":");
    const tx = parseInt(txHex || "0", 16);
    const rx = parseInt(rxHex || "0", 16);
    if (Number.isFinite(tx) && tx > 0) sendQueueBytes += tx;
    if (Number.isFinite(rx) && rx > 0) recvQueueBytes += rx;
  }
  return { established, sendQueueBytes, recvQueueBytes };
}

async function readProcStatFile(procRoot: string, pid: number): Promise<ParsedProcStat | null> {
  try {
    const raw = await readFile(join(procRoot, String(pid), "stat"), "utf8");
    return parseProcStat(raw);
  } catch {
    return null;
  }
}

async function readProcCmdline(procRoot: string, pid: number): Promise<string> {
  try {
    const buf = await readFile(join(procRoot, String(pid), "cmdline"));
    if (!buf.length) return "";
    const text = buf.toString("utf8").replace(/\0+/g, " ");
    return redactDiagnosticText(text, CMDLINE_MAX_CHARS);
  } catch {
    return "";
  }
}

async function readProcDescendants(procRoot: string, rootPid: number): Promise<TaskChildProcess[]> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return [];
  }
  const pids = entries
    .filter((name) => /^\d+$/.test(name))
    .map((name) => Number(name))
    .filter((n) => Number.isSafeInteger(n) && n > 0);

  const byParent = new Map<number, ParsedProcStat[]>();
  for (let i = 0; i < pids.length; i += PROC_BATCH_SIZE) {
    const batch = pids.slice(i, i + PROC_BATCH_SIZE);
    const stats = await Promise.all(batch.map((pid) => readProcStatFile(procRoot, pid)));
    for (const st of stats) {
      if (!st) continue;
      let list = byParent.get(st.ppid);
      if (!list) {
        list = [];
        byParent.set(st.ppid, list);
      }
      list.push(st);
    }
  }

  const descendants: ParsedProcStat[] = [];
  const queue = [rootPid];
  const visited = new Set<number>([rootPid]);
  while (queue.length && descendants.length < MAX_CHILDREN) {
    const parent = queue.shift()!;
    for (const child of byParent.get(parent) || []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      descendants.push(child);
      if (descendants.length >= MAX_CHILDREN) break;
      queue.push(child.pid);
    }
  }

  return Promise.all(
    descendants.map(async (d) => ({
      pid: d.pid,
      ppid: d.ppid,
      comm: d.comm,
      cmdline: (await readProcCmdline(procRoot, d.pid)) || d.comm,
      state: d.state,
    })),
  );
}

async function readProcNetwork(procRoot: string, pid: number): Promise<TaskNetworkSummary | undefined> {
  let fdNames: string[];
  try {
    fdNames = await readdir(join(procRoot, String(pid), "fd"));
  } catch {
    return undefined;
  }
  const inodes = new Set<string>();
  const slice = fdNames.slice(0, MAX_SCAN_FDS);
  await Promise.all(
    slice.map(async (fd) => {
      try {
        const target = await readlink(join(procRoot, String(pid), "fd", fd));
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match?.[1]) inodes.add(match[1]);
      } catch {
        /* fd may have closed mid-scan */
      }
    }),
  );
  if (!inodes.size) return { established: 0, sendQueueBytes: 0, recvQueueBytes: 0 };

  const [tcp4, tcp6] = await Promise.all([
    readFile(join(procRoot, "net", "tcp"), "utf8").catch(() => ""),
    readFile(join(procRoot, "net", "tcp6"), "utf8").catch(() => ""),
  ]);
  const s4 = parseProcNetTcpTable(tcp4, inodes);
  const s6 = parseProcNetTcpTable(tcp6, inodes);
  return {
    established: s4.established + s6.established,
    sendQueueBytes: s4.sendQueueBytes + s6.sendQueueBytes,
    recvQueueBytes: s4.recvQueueBytes + s6.recvQueueBytes,
  };
}

async function readCliLogSummary(filePath: string | undefined): Promise<TaskCliLogSummary | undefined> {
  if (!filePath) return undefined;
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return undefined;
    const lastModifiedAt = st.mtime.toISOString();
    if (st.size === 0) return { lastModifiedAt };
    const fh = await open(filePath, "r");
    try {
      const start = Math.max(0, st.size - CLI_LOG_TAIL_BYTES);
      const len = st.size - start;
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim();
        if (line) {
          return { lastModifiedAt, lastLine: redactDiagnosticText(line, LOG_LINE_MAX_CHARS) };
        }
      }
      return { lastModifiedAt };
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

function isPidAliveFallback(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatSilentShort(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

function summarizeChildren(children: TaskChildProcess[]): string {
  const labels = children
    .slice(0, 2)
    .map((c) => {
      const cmd = c.cmdline || c.comm;
      return cmd.length > 48 ? `${cmd.slice(0, 48)}…` : cmd;
    });
  return children.length > 2 ? `${labels.join("、")} 等 ${children.length} 个` : labels.join("、");
}

export function synthesizeTaskHealth(input: {
  task: Pick<Task, "kind" | "status" | "pid" | "updatedAt">;
  silentSeconds: number | null;
  process: TaskHealthReport["process"];
  transcript?: TaskTranscriptSummary;
}): { state: TaskHealthState; summary: string } {
  const { task, silentSeconds, process: proc, transcript } = input;
  if (!ACTIVE_STATUSES.has(task.status)) {
    return { state: "idle", summary: "任务当前未在运行" };
  }
  if (task.kind === "grok") {
    if (silentSeconds !== null && silentSeconds >= WAITING_MODEL_SILENT_SEC) {
      return { state: "waiting_model", summary: `托管 Bot 运行中，已等待远程响应 ${formatSilentShort(silentSeconds)}` };
    }
    return { state: "active", summary: "托管 Bot 运行中" };
  }
  if (task.status === "queued" && proc.pid === null) {
    return { state: "active", summary: "任务已入队，正在启动" };
  }
  if (proc.pid === null || !proc.alive || proc.state === "Z") {
    return { state: "exited", summary: "主进程已退出或处于僵死状态" };
  }
  if (transcript?.streamBehind) {
    return {
      state: "stalled_stream",
      summary: `底层仍在推进（transcript 已到 step ${transcript.lastStepIndex}，stdout 事件流可能被后台命令阻塞）`,
    };
  }
  const net = proc.network;
  const childSuffix = proc.children.length ? ` · 含 ${proc.children.length} 个子进程（${summarizeChildren(proc.children)}）` : "";
  if (net && net.sendQueueBytes > 0) {
    return {
      state: "waiting_model",
      summary: `进程存活 · 正在上传请求（待发送 ${formatBytesShort(net.sendQueueBytes)}）${childSuffix}`,
    };
  }
  if (proc.children.length > 0) {
    return {
      state: "waiting_subprocess",
      summary: `进程存活 · 子进程运行中（${summarizeChildren(proc.children)}）`,
    };
  }
  if (net && net.established > 0 && silentSeconds !== null && silentSeconds >= WAITING_MODEL_SILENT_SEC) {
    return {
      state: "waiting_model",
      summary: `进程存活 · 存在活跃网络连接，正在等待模型响应（已静默 ${formatSilentShort(silentSeconds)}）`,
    };
  }
  if (silentSeconds !== null && silentSeconds >= STALE_UNKNOWN_SILENT_SEC) {
    return {
      state: "unknown",
      summary: `进程存活但已静默 ${formatSilentShort(silentSeconds)}，暂无活跃网络连接或子进程`,
    };
  }
  return { state: "active", summary: "主进程运行正常" };
}

export async function inspectTaskHealth(
  task: Task,
  opts: InspectTaskHealthOptions = {},
): Promise<TaskHealthReport> {
  const nowMs = opts.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const updatedMs = Date.parse(task.updatedAt || "");
  const silentSeconds = Number.isFinite(updatedMs)
    ? Math.max(0, Math.floor((nowMs - updatedMs) / 1000))
    : null;
  const pid = typeof task.pid === "number" && Number.isSafeInteger(task.pid) && task.pid > 0
    ? task.pid
    : null;
  const platform = opts.platform ?? process.platform;
  const procRoot = opts.procRoot ?? "/proc";

  let procInfo: TaskHealthReport["process"] = { pid, alive: false, children: [] };
  if (pid !== null && ACTIVE_STATUSES.has(task.status)) {
    if (platform === "linux") {
      const mainStat = await readProcStatFile(procRoot, pid);
      if (mainStat) {
        const [children, network] = await Promise.all([
          readProcDescendants(procRoot, pid),
          readProcNetwork(procRoot, pid),
        ]);
        procInfo = {
          pid,
          alive: mainStat.state !== "Z",
          state: mainStat.state,
          cpuSeconds: mainStat.cpuSeconds,
          rssBytes: mainStat.rssBytes,
          children,
          ...(network ? { network } : {}),
        };
      }
    } else {
      procInfo = { pid, alive: isPidAliveFallback(pid), children: [] };
    }
  }

  const cliLog = task.kind === "agy" ? await readCliLogSummary(opts.cliLogFile) : undefined;
  let transcript: TaskTranscriptSummary | undefined;
  if (task.kind === "agy" && task.sessionId) {
    const snap = readAgyTranscriptSnapshot(task.sessionId, { appDataDir: opts.appDataDir });
    if (snap) {
      const stepAtMs = snap.lastStepAt ? Date.parse(snap.lastStepAt) : NaN;
      const streamBehind = opts.runner?.maxStdoutStep !== undefined
        ? snap.lastStepIndex > opts.runner.maxStdoutStep
        : snap.runningBackgroundSteps > 0
          && Number.isFinite(stepAtMs)
          && Number.isFinite(updatedMs)
          && stepAtMs - updatedMs > STREAM_BEHIND_GRACE_MS;
      transcript = {
        ...snap,
        streamBehind,
      };
    }
  }

  const { state, summary } = synthesizeTaskHealth({
    task,
    silentSeconds,
    process: procInfo,
    transcript,
  });

  return {
    taskId: task.id,
    kind: task.kind,
    status: task.status,
    checkedAt,
    state,
    summary,
    silentSeconds,
    process: procInfo,
    ...(cliLog ? { cliLog } : {}),
    ...(transcript ? { transcript } : {}),
  };
}
