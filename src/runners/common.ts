import { prepareWorkspaceMcp } from "./workspaceMcp.js";
import { hasManagedCursorMcp } from "../extensionFiles.js";
import { spawn } from "node:child_process";
import { isBoardMetaLine } from "../extractOutput.js";
import { childProcessEnv, lastInjectedProxyKeys } from "../proxyEnv.js";
import { applyPiProxyToChild, type PiProviderProxyRule } from "../piProviderProxy.js";
import { CLI_COMMAND_DEFAULTS, type CliCommandKey } from "../cliPaths.js";
import { isSshPath, sshAgentInvocation } from "../sshWorkspace.js";
import { primeChild } from "../spawnCollect.js";
import type { RunnerHandle, RunnerHooks } from "./types.js";
import type { TaskStatus } from "../types.js";
import {
  createStreamLineState,
  endStream,
  pushStreamBytes,
  type StreamLineState,
} from "../streamLines.js";

/** Consecutive 429 strikes before board kills the runner. */
export const RATE_LIMIT_STRIKE_LIMIT = 5;

const PROGRESS_TYPES = new Set([
  "turn.started",
  "turn.completed",
  "item.started",
  "item.completed",
  "agent_message",
  "agent.message",
  "message",
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "response.created",
  "response.completed",
  "assistant",
  "tool_call",
  "tool_result",
  "result",
]);

const ERROR_TYPES = new Set(["error", "turn.failed", "rate_limit", "exception"]);

export function lineLooksLike429(line: string): boolean {
  if (/\b429\b/.test(line)) return true;
  if (/too\s+many\s+requests/i.test(line)) return true;
  return false;
}

/** Inspect diagnostics, never quoted errors in assistant/tool payloads. */
function rateLimitDiagnostic(line: string): string {
  const trimmed = line.trim();
  try {
    const ev = JSON.parse(trimmed) as {
      type?: string;
      message?: unknown;
      error?: { message?: unknown } | string;
      status?: number | string;
    };
    if (!ev || !ERROR_TYPES.has(String(ev.type || "").toLowerCase())) return "";
    const message = typeof ev.message === "string" ? ev.message : "";
    const error = typeof ev.error === "string" ? ev.error : ev.error?.message;
    return [message, typeof error === "string" ? error : "", String(ev.status) === "429" ? "HTTP 429" : ""].join(" ");
  } catch {
    // A truncated JSON payload is not a trusted plain-text diagnostic either.
    return /^[{[]/.test(trimmed) ? "" : trimmed;
  }
}

/** Codex (and similar) already exhausted their own reconnect budget for 429. */
export function isExceededRetryLimit429(line: string): boolean {
  const diagnostic = rateLimitDiagnostic(line);
  return /exceeded\s+retry\s+limit/i.test(diagnostic) && lineLooksLike429(diagnostic);
}

export function is429StrikeLine(line: string): boolean {
  const diagnostic = rateLimitDiagnostic(line);
  if (!lineLooksLike429(diagnostic)) return false;
  // Structured events passed the error-type allowlist above.
  if (line.trim().startsWith("{")) return true;
  // stderr / reconnect banners
  return /reconnecting/i.test(diagnostic) ||
    /status[:\s]+429|HTTP\/?\S*\s*429|error[^\\n]{0,40}429/i.test(diagnostic);
}

export function isProgressLine(line: string): boolean {
  if (is429StrikeLine(line)) return false;
  const trimmed = line.trim();
  try {
    const ev = JSON.parse(trimmed) as {
      type?: string;
      item?: { type?: string; item_type?: string };
    };
    const t = String(ev.type || "");
    if (!t) return false;
    const lower = t.toLowerCase();
    if (ERROR_TYPES.has(lower) || lower.includes("error")) return false;
    if (PROGRESS_TYPES.has(lower) || PROGRESS_TYPES.has(t)) return true;
    const itemType = ev.item?.type || ev.item?.item_type;
    if (itemType && /agent_message|message|command_execution|tool/i.test(itemType)) {
      return !/error|fail/i.test(itemType);
    }
    // Any non-error typed JSONL event counts as progress (resets consecutive 429s).
    return true;
  } catch {
    return false;
  }
}

export function spawnLogged(
  cmd: string,
  args: string[],
  cwd: string,
  hooks: RunnerHooks,
  opts: {
    /** Agent kind — selects per-kind proxy overrides. */
    cliKind: CliCommandKey;
    workspaceId?: string;
    piProxyRule?: PiProviderProxyRule;
    /** Open child stdin as a pipe so the runner can send RPC commands. */
    stdinPipe?: boolean;
    workspaceMcp?: string;
    classifyLine?: (line: string, hooks: RunnerHooks) => void;
    getStatus: () => TaskStatus;
    /**
     * True for the agent's "this run is finished" line (e.g. pi's
     * `agent_settled`). Arms the settle watchdog: if the child then stays
     * silent but never exits, the board finishes the run instead of leaving
     * the task stuck in `running` forever.
     */
    settleLine?: (line: string) => boolean;
    /** Grace after the settle line before the child is reaped. */
    settleExitGraceMs?: number;
  },
): RunnerHandle {
  let stoppedByUser = false;
  let endedByWatchdog = false;
  let settledByWatchdog = false;
  let consecutive429 = 0;
  const remote = isSshPath(cwd);
  if (remote) cmd = CLI_COMMAND_DEFAULTS[opts.cliKind];
  const env = remote ? undefined : childProcessEnv(opts.cliKind, { NO_COLOR: "1", FORCE_COLOR: "0" });
  const providerProxy = opts.cliKind === "pi" ? opts.piProxyRule : undefined;
  const proxyKeys = !env ? [] : providerProxy ? applyPiProxyToChild(env, providerProxy) : lastInjectedProxyKeys;
  let cleanupMcp = () => {};
  let mcpArgCount = 0;
  const failSync = (err: unknown): RunnerHandle => {
    cleanupMcp();
    const error = err instanceof Error ? err.message : String(err);
    const settled = Promise.resolve();
    queueMicrotask(() => {
      hooks.onLog(JSON.stringify({ type: "spawn_error", error: error.slice(0, 500) }));
      hooks.onStatus({
        status: "failed",
        error,
        endedAt: new Date().toISOString(),
        lastEvent: "spawn_error",
      });
    });
    return {
      stop() {},
      settled,
      stopAndWait: async () => settled,
    };
  };
  if (remote && /^[\[{]/.test(opts.workspaceMcp?.trim() || "")) {
    return failSync(new Error("SSH 工作区暂不支持注入本机 MCP 配置"));
  }
  if (!remote) {
    try {
      const prepared = prepareWorkspaceMcp(opts.cliKind, cwd, opts.workspaceMcp);
      cleanupMcp = prepared.cleanup;
      mcpArgCount = prepared.args.length;
      args = [...prepared.args, ...args];
      if (opts.cliKind === "agent" && !prepared.args.includes("--approve-mcps") && hasManagedCursorMcp()) {
        args = ["--approve-mcps", ...args];
      }
      if (prepared.serverNames.length) hooks.onLog(JSON.stringify({
        type: "workspace_mcp_applied", servers: prepared.serverNames,
      }));
    } catch (error) { return failSync(error); }
  }
  if (cmd.includes("\0") || args.some((a) => a.includes("\0"))) {
    return failSync(new Error("spawn arguments must not contain NUL"));
  }
  const argvBytes = Buffer.byteLength(cmd) + args.reduce((n, a) => n + Buffer.byteLength(a), 0);
  if (argvBytes > 1_000_000) {
    return failSync(new Error(`spawn arguments too large (${argvBytes} bytes)`));
  }
  let child;
  try {
    const ssh = remote ? sshAgentInvocation(cwd, opts.workspaceId || "", [cmd, ...args], opts.stdinPipe) : undefined;
    child = spawn(ssh?.cmd ?? cmd, ssh?.args ?? args, {
      cwd: remote ? undefined : cwd,
      env: ssh?.env ?? env,
      stdio: [remote || opts.stdinPipe ? "pipe" : "ignore", "pipe", "pipe", ssh?.fd3 ? "pipe" : "ignore"],
      detached: true,
    });
    if (ssh) primeChild(child, ssh.input, ssh.fd3);
  } catch (err) {
    return failSync(err);
  }
  child.stdin?.on("error", () => {
    /* ignore broken pipe if child exits early */
  });

  let stdinClosed = !opts.stdinPipe;
  const writeStdin = (data: string): boolean => {
    if (closed || stoppedByUser || endedByWatchdog || settledByWatchdog || stdinClosed) {
      return false;
    }
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(data);
      return true;
    } catch {
      return false;
    }
  };
  const endStdin = (): void => {
    if (stdinClosed) return;
    stdinClosed = true;
    try {
      if (remote) child.stdin?.write("\0");
      else child.stdin?.end();
    } catch {
      /* ignore */
    }
  };

  hooks.onStatus({ status: "running", pid: child.pid, startedAt: new Date().toISOString() });
  const previewArg = (arg: string) => {
    if (arg.includes("\n") || arg.length > 80) return `[${arg.length} chars]`;
    return arg.replace(/\/\/([^/\s:@]+):([^/\s@]+)@/g, "//$1:***@");
  };
  hooks.onLog(
    JSON.stringify({
      type: "spawn",
      cmd,
      args: args.map((arg, index) => index < mcpArgCount && args[index - 1] === "-c" ? "[MCP config]" : previewArg(arg)),
      cwd,
      pid: child.pid,
      ...(proxyKeys.length
        ? { proxyEnvKeys: [...proxyKeys] }
        : {}),
    }),
  );

  let closed = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const markClosed = () => {
    if (closed) return;
    closed = true;
    clearSettleTimer();
    cleanupMcp();
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const signalGroup = (sig: NodeJS.Signals) => {
    // Once the child has exited, its pid may be reused. Never signal it again.
    if (closed || !child.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* ignore */
      }
    }
  };

  const cutPipesAndKill = () => {
    if (closed) return;
    try {
      child.stdin?.destroy();
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.stdout?.destroy();
      child.stderr?.destroy();
    } catch {
      /* ignore */
    }
    signalGroup("SIGTERM");
    const pid = child.pid;
    if (pid) {
      killTimer = setTimeout(() => {
        killTimer = null;
        if (closed) return;
        try {
          process.kill(-pid, 0);
          signalGroup("SIGKILL");
        } catch {
          try {
            process.kill(pid, 0);
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          } catch {
            /* already dead */
          }
        }
      }, 1200);
      killTimer.unref?.();
    }
    try {
      child.unref();
    } catch {
      /* ignore */
    }
  };

  const failForRateLimit = (reason: string, strike: number, sample: string) => {
    if (stoppedByUser || endedByWatchdog) return;
    endedByWatchdog = true;
    const error = "连续 429 次数过多，已自动结束";
    hooks.onLog(
      JSON.stringify({
        type: "rate_limit_kill",
        reason,
        consecutive429: strike,
        limit: RATE_LIMIT_STRIKE_LIMIT,
        sample: sample.slice(0, 400),
        error,
      }),
    );
    hooks.onStatus({
      status: "failed",
      error,
      lastEvent: "rate_limit_kill",
      endedAt: new Date().toISOString(),
      pid: undefined,
    });
    cutPipesAndKill();
  };

  const noteLineForRateLimit = (line: string) => {
    if (stoppedByUser || endedByWatchdog) return;
    if (isExceededRetryLimit429(line)) {
      // Codex already burned its reconnect budget (e.g. 1/5 exceeded … 429) — kill now.
      failForRateLimit("exceeded_retry_limit_429", Math.max(consecutive429, 1), line);
      return;
    }
    if (is429StrikeLine(line)) {
      consecutive429 += 1;
      hooks.onLog(
        JSON.stringify({
          type: "rate_limit_strike",
          consecutive429,
          limit: RATE_LIMIT_STRIKE_LIMIT,
        }),
      );
      if (consecutive429 >= RATE_LIMIT_STRIKE_LIMIT) {
        failForRateLimit("consecutive_429", consecutive429, line);
      }
      return;
    }
    if (isProgressLine(line)) {
      if (consecutive429 > 0) {
        hooks.onLog(
          JSON.stringify({
            type: "rate_limit_strike_reset",
            previous: consecutive429,
          }),
        );
      }
      consecutive429 = 0;
    }
  };

  const stdoutState = createStreamLineState();
  const stderrState = createStreamLineState();

  const emitLine = (line: string, stream: "stdout" | "stderr") => {
    if (!line.trim()) return;
    // Child text must not impersonate board lifecycle events (start/exit/…).
    const stored = isBoardMetaLine(line)
      ? JSON.stringify({
          type: "agent_stream",
          stream,
          note: "reserved board event type from child was not stored raw",
          preview: line.trim().slice(0, 180),
        })
      : line;
    hooks.onLog(stored, stream);
    // Trusted protocol (session id, result text) is stdout only.
    // stderr is logged and may still trip the 429 watchdog.
    if (stream === "stdout") {
      opts.classifyLine?.(line, hooks);
      // Any new stdout line means the run is still working: only a silent
      // settled process is a stuck one. Ignore passive extension UI widget ticks.
      if (opts.settleLine?.(line)) armSettleTimer();
      else if (!line.includes('"extension_ui_request"')) clearSettleTimer();
    }
    noteLineForRateLimit(line);
  };

  const settleExitGraceMs = opts.settleExitGraceMs ?? 30_000;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSettleTimer = () => {
    if (!settleTimer) return;
    clearTimeout(settleTimer);
    settleTimer = null;
  };
  const armSettleTimer = () => {
    if (settleTimer || closed || stoppedByUser || endedByWatchdog || settledByWatchdog) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (closed || stoppedByUser || endedByWatchdog || settledByWatchdog) return;
      const cur = opts.getStatus();
      if (cur === "stopped" || cur === "failed" || cur === "succeeded") return;
      settledByWatchdog = true;
      hooks.onLog(
        JSON.stringify({
          type: "settle_exit_watchdog",
          pid: child.pid,
          graceMs: settleExitGraceMs,
          reason: "agent settled but the process kept running",
        }),
      );
      hooks.onStatus({
        status: "succeeded",
        exitCode: 0,
        endedAt: new Date().toISOString(),
        lastEvent: "settle_exit_watchdog",
        pid: undefined,
      });
      // Status is already terminal; drop pipes so a late exit cannot re-open it.
      cutPipesAndKill();
    }, settleExitGraceMs);
    settleTimer.unref?.();
  };

  const feed = (state: StreamLineState, stream: "stdout" | "stderr", chunk: Buffer) => {
    if (stoppedByUser || endedByWatchdog || closed) return;
    const pushed = pushStreamBytes(state, chunk);
    // Complete lines in this chunk are delivered even when a later line is dropped.
    for (const line of pushed.lines) {
      emitLine(line, stream);
      if (stoppedByUser || endedByWatchdog || closed) return;
    }
    if (pushed.truncated) {
      hooks.onLog(JSON.stringify({ type: "stream_truncated", stream, reason: "line_too_long" }));
    }
    if (pushed.droppedLines > 0) {
      hooks.onLog(
        JSON.stringify({
          type: "stream_truncated",
          stream,
          reason: "too_many_lines",
          droppedLines: pushed.droppedLines,
        }),
      );
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => feed(stdoutState, "stdout", chunk));
  child.stderr?.on("data", (chunk: Buffer) => feed(stderrState, "stderr", chunk));

  child.on("error", (err) => {
    cleanupMcp();
    if (stoppedByUser || endedByWatchdog || closed) return;
    hooks.onStatus({
      status: "failed",
      error: String(err),
      endedAt: new Date().toISOString(),
      ...(child.pid === undefined ? { lastEvent: "spawn_error" } : {}),
    });
  });

  const drainTail = (state: StreamLineState, stream: "stdout" | "stderr") => {
    const rest = endStream(state).trim();
    if (!rest) return;
    emitLine(rest, stream);
  };

  child.on("close", (code) => {
    markClosed();
    if (stoppedByUser) {
      hooks.onLog(JSON.stringify({ type: "exit", code, stopped: true }));
      return;
    }
    if (endedByWatchdog) {
      hooks.onLog(JSON.stringify({ type: "exit", code, rateLimited: true }));
      return;
    }
    if (settledByWatchdog) {
      hooks.onLog(JSON.stringify({ type: "exit", code, settledReaped: true }));
      return;
    }
    drainTail(stdoutState, "stdout");
    if (endedByWatchdog) {
      hooks.onLog(JSON.stringify({ type: "exit", code, rateLimited: true }));
      return;
    }
    drainTail(stderrState, "stderr");
    if (endedByWatchdog) {
      hooks.onLog(JSON.stringify({ type: "exit", code, rateLimited: true }));
      return;
    }
    hooks.onLog(JSON.stringify({ type: "exit", code }));
    const cur = opts.getStatus();
    if (cur === "stopped" || cur === "failed") return;
    if (code === 0) {
      hooks.onStatus({ status: "succeeded", exitCode: code, endedAt: new Date().toISOString() });
    } else {
      hooks.onStatus({
        status: "failed",
        exitCode: code,
        error: `exit ${code}`,
        endedAt: new Date().toISOString(),
      });
    }
  });

  let resolveSettled: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const markSettled = () => resolveSettled();
  child.on("close", () => markSettled());
  child.on("error", () => {
    // close may not follow a sync-looking failure; don't leave shutdown hanging.
    setTimeout(markSettled, 50);
  });

  const stop = () => {
    if (closed || stoppedByUser || endedByWatchdog) return;
    stoppedByUser = true;
    // Cut pipes first so exit dumps cannot flood writeLog/SSE on this tick.
    cutPipesAndKill();
  };

  const stopAndWait = async (timeoutMs = 3_000) => {
    stop();
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (!closed) {
      signalGroup("SIGKILL");
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        /* ignore */
      }
    }
  };

  return {
    pid: child.pid,
    stop,
    writeStdin,
    endStdin,
    settled,
    stopAndWait,
  };
}
