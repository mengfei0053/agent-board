/**
 * Shared setup for API integration tests:
 * - embedded Postgres (isolated, no production DB)
 * - dynamic import of app after DATABASE_URL is set
 * - fake runners (no real CLI spawn)
 */
import { mkdtempSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRepoDataPath } from "../../src/db.js";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import type { Runner, RunnerHooks, RunnerStartOptions } from "../../src/runners/types.js";
import type { Task } from "../../src/types.js";

export type RunnerCall = {
  prompt: string;
  model?: string;
  thinkingEffort?: string;
  kind: Task["kind"];
  cwd: string;
  continuePrompt?: string;
  workspaceMcp?: string;
  sessionId?: string;
  workspaceId: string;
};

export type RunnerProtocolEvent =
  | { kind: "start"; taskId: string; continuePrompt?: string }
  | { kind: "status"; taskId: string; status: string; sessionId?: string; exitCode?: number }
  | { kind: "log"; taskId: string; line: string }
  | { kind: "stop"; taskId: string };

let pg: EmbeddedPostgres | null = null;
let pgDir = "";
let databaseUrl = "";
let testDataDir = "";
export const runnerCalls: RunnerCall[] = [];
export const runnerProtocol: RunnerProtocolEvent[] = [];

/** When true, fake runner stays "running" until stop() is called. */
let holdRunning = false;

export function getDatabaseUrl(): string {
  return databaseUrl;
}

export function setFakeRunnerHold(hold: boolean): void {
  holdRunning = hold;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        reject(new Error("no port"));
        return;
      }
      const port = addr.port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function startTestDb(): Promise<string> {
  if (databaseUrl) return databaseUrl;
  testDataDir = mkdtempSync(join(tmpdir(), "agent-board-data-"));
  const backend = process.env.TEST_DATABASE_BACKEND || "postgres";
  if (backend === "sqlite") {
    databaseUrl = `sqlite:${join(testDataDir, "test.db")}`;
  } else if (backend === "postgres") {
    const port = await freePort();
    pgDir = mkdtempSync(join(tmpdir(), "agent-board-pg-"));
    pg = new EmbeddedPostgres({
      databaseDir: pgDir,
      user: "postgres",
      password: "postgres",
      port,
      persistent: false,
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase("agent_board_test");
    databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/agent_board_test`;
  } else {
    throw new Error("TEST_DATABASE_BACKEND must be postgres or sqlite");
  }
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_DIR = testDataDir;
  process.env.UPLOADS_DIR = join(testDataDir, "uploads");
  process.env.AGENT_BOARD_REFUSE_REPO_DATA = "1";
  process.env.AGENT_BOARD_SKIP_MODEL_SYNC = "1";
  process.env.AGENT_BOARD_WEBHOOK_SECRET = "test-webhook-secret";
  if (isRepoDataPath(process.env.DATA_DIR) || isRepoDataPath(process.env.UPLOADS_DIR)) {
    throw new Error("integration tests refused to use the repo data directory");
  }
  return databaseUrl;
}

export async function stopTestDb(): Promise<void> {
  if (pg) {
    try {
      await pg.stop();
    } catch {
      /* ignore */
    }
    pg = null;
  }
  if (pgDir && existsSync(pgDir)) {
    try {
      rmSync(pgDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  pgDir = "";
  databaseUrl = "";
  if (testDataDir && existsSync(testDataDir)) {
    try {
      rmSync(testDataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  testDataDir = "";
}

export function testDataRoot(): string {
  return testDataDir;
}

function makeFakeRunner(): Runner {
  return {
    start(task: Task, hooks: RunnerHooks, opts?: RunnerStartOptions) {
      runnerCalls.push({
        prompt: task.prompt,
        model: task.model,
        thinkingEffort: task.thinkingEffort,
        kind: task.kind,
        cwd: task.cwd,
        continuePrompt: opts?.continuePrompt,
        workspaceMcp: opts?.workspaceMcp,
        sessionId: task.sessionId,
        workspaceId: task.workspaceId,
      });
      runnerProtocol.push({
        kind: "start",
        taskId: task.id,
        continuePrompt: opts?.continuePrompt,
      });
      const sessionId = task.sessionId || `fake-sess-${task.id}`;
      hooks.onStatus({
        status: "running",
        sessionId,
        startedAt: new Date().toISOString(),
        pid: 4242,
      });
      runnerProtocol.push({
        kind: "status",
        taskId: task.id,
        status: "running",
        sessionId,
      });

      let settled = false;
      const settleOk = () => {
        if (settled) return;
        settled = true;
        const line = JSON.stringify({
          type: "agent_end",
          message: { content: [{ type: "text", text: "fake done" }] },
        });
        hooks.onLog(line);
        runnerProtocol.push({ kind: "log", taskId: task.id, line });
        hooks.onStatus({
          status: "succeeded",
          exitCode: 0,
          endedAt: new Date().toISOString(),
          pid: undefined,
        });
        runnerProtocol.push({
          kind: "status",
          taskId: task.id,
          status: "succeeded",
          exitCode: 0,
          sessionId,
        });
      };

      if (!holdRunning) {
        queueMicrotask(settleOk);
      }

      return {
        pid: 4242,
        stop() {
          runnerProtocol.push({ kind: "stop", taskId: task.id });
          if (settled) return;
          settled = true;
          hooks.onStatus({
            status: "stopped",
            endedAt: new Date().toISOString(),
            pid: undefined,
          });
          runnerProtocol.push({
            kind: "status",
            taskId: task.id,
            status: "stopped",
            sessionId,
          });
        },
      };
    },
  };
}

export function installFakeRunners(runners: Record<string, Runner>): void {
  runnerCalls.length = 0;
  runnerProtocol.length = 0;
  holdRunning = false;
  const fake = makeFakeRunner();
  for (const k of Object.keys(runners)) {
    runners[k] = fake;
  }
}

export function freshWorkspacePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-board-ws-"));
  return dir;
}

export async function readSseHello(res: Response): Promise<unknown> {
  if (!res.body) throw new Error("no body");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const m = /event:\s*hello\s*\ndata:\s*(\{[\s\S]*?\})\s*\n/.exec(buf);
      if (m) return JSON.parse(m[1]);
      if (buf.length > 2_000_000) throw new Error("SSE buffer overflow waiting for hello");
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  throw new Error(`hello event not found in: ${buf.slice(0, 500)}`);
}

export async function jsonOf(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`not JSON (${res.status}): ${text.slice(0, 300)}`);
  }
}

/** Ensure mkdir exists for static path checks */
export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}
