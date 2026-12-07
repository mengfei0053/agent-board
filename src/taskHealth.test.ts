import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { resolveAgyTranscriptPath } from "./runners/agyTranscript.js";
import {
  inspectTaskHealth,
  parseProcNetTcpTable,
  parseProcStat,
  redactDiagnosticText,
  synthesizeTaskHealth,
} from "./taskHealth.js";
import type { Task } from "./types.js";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "Test task",
    kind: "agy",
    workspaceId: "ws-1",
    cwd: "/tmp",
    prompt: "do work",
    iteration: 1,
    status: "running",
    createdAt: "2026-12-07T06:00:00.000Z",
    updatedAt: "2026-12-07T07:00:00.000Z",
    pid: 1000,
    ...overrides,
  };
}

function writeProcEntry(
  procRoot: string,
  pid: number,
  ppid: number,
  comm: string,
  state: string,
  cmdline: string[],
  opts?: { utime?: number; stime?: number; rss?: number; socketInodes?: string[] },
) {
  const dir = join(procRoot, String(pid));
  mkdirSync(join(dir, "fd"), { recursive: true });
  const rest = new Array(22).fill("0");
  rest[0] = state;
  rest[1] = String(ppid);
  rest[11] = String(opts?.utime ?? 120);
  rest[12] = String(opts?.stime ?? 30);
  rest[21] = String(opts?.rss ?? 1000);
  writeFileSync(join(dir, "stat"), `${pid} (${comm}) ${rest.join(" ")}\n`);
  writeFileSync(join(dir, "cmdline"), cmdline.join("\0") + "\0");
  for (const [idx, inode] of (opts?.socketInodes ?? []).entries()) {
    symlinkSync(`socket:[${inode}]`, join(dir, "fd", String(10 + idx)));
  }
}

describe("taskHealth parsers and redaction", () => {
  it("parses Linux /proc/<pid>/stat even when comm contains spaces and parentheses", () => {
    const rest = new Array(22).fill("0");
    rest[0] = "S";
    rest[1] = "42";
    rest[11] = "250";
    rest[12] = "50";
    rest[21] = "2048";
    const parsed = parseProcStat(`999 (npm exec (vite)) ${rest.join(" ")}\n`);
    assert.deepEqual(parsed, {
      pid: 999,
      comm: "npm exec (vite)",
      state: "S",
      ppid: 42,
      cpuSeconds: 3,
      rssBytes: 2048 * 4096,
    });
    assert.equal(parseProcStat("invalid"), null);
  });

  it("parses /proc/net/tcp established sockets and hex tx/rx queues", () => {
    const table = [
      "  sl  local_address rem_address   st tx_queue:rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:9EB4 0100007F:1EDC 01 0035E000:00000010 00:00000000 00000000  1000        0 1989086 1",
      "   1: 0100007F:1053 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1989087 1",
      "   2: 0100007F:E56C 0100007F:1EDC 01 00000000:00000000 00:00000000 00000000  1000        0 9999999 1",
    ].join("\n");
    const net = parseProcNetTcpTable(table, new Set(["1989086", "1989087"]));
    assert.deepEqual(net, {
      established: 1,
      sendQueueBytes: 0x0035e000,
      recvQueueBytes: 0x10,
    });
  });

  it("redacts credentials and tokens from command lines and log lines", () => {
    const clean = redactDiagnosticText(
      "curl https://alice:secret123@example.com --token=mysecretvalue -H 'Authorization: Bearer abcdef123456' sk-proj-99999999",
      200,
    );
    assert.doesNotMatch(clean, /secret123|mysecretvalue|abcdef123456|99999999/);
    assert.match(clean, /alice:\*\*\*@example\.com/);
    assert.match(clean, /Bearer \*\*\*/);
    assert.match(clean, /sk-\*\*\*/);
  });
});

describe("inspectTaskHealth & synthesizeTaskHealth", () => {
  it("reports idle for finished tasks and exited when running pid is missing", async (t) => {
    const procRoot = mkdtempSync(join(tmpdir(), "board-health-proc-"));
    t.after(() => rmSync(procRoot, { recursive: true, force: true }));

    const done = await inspectTaskHealth(makeTask({ status: "succeeded", pid: undefined }), {
      procRoot,
      platform: "linux",
    });
    assert.equal(done.state, "idle");

    const dead = await inspectTaskHealth(makeTask({ status: "running", pid: 44444 }), {
      procRoot,
      platform: "linux",
    });
    assert.equal(dead.state, "exited");
    assert.equal(dead.process.alive, false);
  });

  it("detects child processes, active upload queue, CLI log tail, and stalled AGY stdout", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "board-health-full-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const procRoot = join(dir, "proc");
    mkdirSync(join(procRoot, "net"), { recursive: true });
    writeProcEntry(procRoot, 1000, 1, "agy", "S", ["agy", "--print=go"], {
      utime: 500,
      stime: 100,
      socketInodes: ["123456"],
    });
    writeProcEntry(procRoot, 1001, 1000, "sh", "S", ["sh", "-c", "vite --port 4179"]);
    writeProcEntry(procRoot, 1002, 1001, "node", "S", ["node", "vite.js", "--port", "4179"]);
    writeFileSync(
      join(procRoot, "net", "tcp"),
      [
        "  sl  local_address rem_address   st tx_queue:rx_queue tr tm->when retrnsmt   uid  timeout inode",
        "   0: 0100007F:9EB4 0100007F:1EDC 01 00400000:00000000 00:00000000 00000000  1000        0 123456 1",
      ].join("\n"),
    );

    const cliLogFile = join(dir, "task-1.log");
    writeFileSync(cliLogFile, "I1207 15:01:00.000 1 http_helpers.go:817] URL: https://api.example.com --token=hidden123\n");

    const appDataDir = join(dir, "agy-data");
    const sessionId = "conv-stalled-1";
    const transcriptPath = resolveAgyTranscriptPath(sessionId, appDataDir)!;
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 123,
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-07T07:00:00Z",
          content: "Tool is running as a background task with task id: conv-stalled-1/task-123\nTask Description: vite",
        }),
        JSON.stringify({
          step_index: 124,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-07T07:02:00Z",
        }),
      ].join("\n") + "\n",
    );

    const task = makeTask({ sessionId, updatedAt: "2026-12-07T07:00:00.000Z" });
    const stalled = await inspectTaskHealth(task, {
      procRoot,
      platform: "linux",
      cliLogFile,
      appDataDir,
      runner: { maxStdoutStep: 123 },
      nowMs: Date.parse("2026-12-07T07:03:00.000Z"),
    });
    assert.equal(stalled.state, "stalled_stream");
    assert.equal(stalled.process.alive, true);
    assert.equal(stalled.process.cpuSeconds, 6);
    assert.equal(stalled.process.children.length, 2);
    assert.equal(stalled.process.network?.established, 1);
    assert.equal(stalled.process.network?.sendQueueBytes, 0x400000);
    assert.equal(stalled.transcript?.streamBehind, true);
    assert.equal(stalled.transcript?.lastStepIndex, 124);
    assert.match(stalled.cliLog?.lastLine ?? "", /--token=\*\*\*/);
    assert.doesNotMatch(stalled.cliLog?.lastLine ?? "", /hidden123/);

    // When stdout is NOT behind, active send queue classifies as waiting_model
    const uploading = await inspectTaskHealth(task, {
      procRoot,
      platform: "linux",
      cliLogFile,
      appDataDir,
      runner: { maxStdoutStep: 124 },
      nowMs: Date.parse("2026-12-07T07:03:00.000Z"),
    });
    assert.equal(uploading.state, "waiting_model");
    assert.match(uploading.summary, /正在上传请求/);
  });

  it("synthesizes waiting_subprocess, waiting_model, unknown, and grok states cleanly", () => {
    const task = makeTask({ kind: "claude", updatedAt: "2026-12-07T07:00:00.000Z" });
    assert.equal(
      synthesizeTaskHealth({
        task,
        silentSeconds: 30,
        process: {
          pid: 10,
          alive: true,
          children: [{ pid: 11, ppid: 10, comm: "vite", cmdline: "vite --port 4179", state: "S" }],
        },
      }).state,
      "waiting_subprocess",
    );
    assert.equal(
      synthesizeTaskHealth({
        task,
        silentSeconds: 150,
        process: {
          pid: 10,
          alive: true,
          children: [],
          network: { established: 2, sendQueueBytes: 0, recvQueueBytes: 0 },
        },
      }).state,
      "waiting_model",
    );
    assert.equal(
      synthesizeTaskHealth({
        task,
        silentSeconds: 240,
        process: {
          pid: 10,
          alive: true,
          children: [],
          network: { established: 0, sendQueueBytes: 0, recvQueueBytes: 0 },
        },
      }).state,
      "unknown",
    );
    assert.equal(
      synthesizeTaskHealth({
        task: makeTask({ kind: "grok", pid: undefined }),
        silentSeconds: 200,
        process: { pid: null, alive: false, children: [] },
      }).state,
      "waiting_model",
    );
  });

  it("can inspect the current live Node process via real /proc on Linux", async () => {
    if (process.platform !== "linux") return;
    const report = await inspectTaskHealth(makeTask({ kind: "claude", pid: process.pid, updatedAt: new Date().toISOString() }));
    assert.equal(report.process.alive, true);
    assert.equal(report.process.pid, process.pid);
    assert.ok((report.process.rssBytes ?? 0) > 0);
  });
});
