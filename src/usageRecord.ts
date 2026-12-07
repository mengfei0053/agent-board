/** A single provider usage report. Null means unknown, not zero. */
export type RunnerUsage = {
  /** Deduplication key scoped to this runner invocation. */
  key: string;
  /** Fresh input only; cache reads and writes are separate buckets. */
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  total: number | null;
  costUsd: number | null;
  requests: number | null;
  model?: string;
  modelSource?: "reported" | "configured";
  provider?: string;
  source?: "pi.message_end" | "pi.session_child" | "claude.result" | "codex.turn" | "agy.result" | "agy.round";
  status?: "success" | "failed" | "aborted";
  /** Explicit failure diagnostic from the same final event; sanitized before storage. */
  errorMessage?: string;
  costSource?: "provider" | "pi-catalog" | "claude-cli";
  /** Whole response (Pi) or whole turn (Claude/Codex/AGY), never tool time used as TTFT. */
  durationMs?: number;
  /** Board-observed first nonempty text delta, relative to the response or AGY round start. */
  firstTokenMs?: number;
  /** Matched AGY output tokens and CLI duration from timed response steps only. */
  agyTimedOutput?: number;
  agyStepMs?: number;
};

export const usageColumns = [
  "run_key",
  "event_key",
  "occurred_ms",
  "agent",
  "model",
  "fresh_input",
  "output_tokens",
  "cache_read",
  "cache_write",
  "total_tokens",
  "cost_usd",
  "requests",
  "provider",
  "source",
  "status",
  "cost_source",
  "duration_ms",
  "first_token_ms",
  "error_message",
  "model_source",
  "agy_timed_output",
  "agy_step_ms",
] as const;

/** Keep a short diagnostic, not stack traces, structured response bodies or common credentials. */
export function usageErrorSummary(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const line = value.trim().split(/[\r\n]/, 1)[0];
  const summary = line
    .split(/\{\s*(?:"|\})|\[\s*[{"]|<!doctype\b|<html\b/i, 1)[0]
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/gi, "[链接已隐藏]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[凭据已隐藏]")
    .replace(/\b(?:authorization|(?:x[-_])?api[-_ ]?key(?:\s+provided)?|(?:access[-_]?)?token|password|secret)\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi, "[凭据已隐藏]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|glpat-)[a-z\d_-]+\b|\bAKIA[A-Z0-9]{16}\b/gi, "[凭据已隐藏]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  if (!summary) return;
  return summary.length > 500 ? `${summary.slice(0, 500)}…` : summary;
}

/** Only identifiers, never a URL, authorization header, free text, or a connection string. */
export function usageLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const s = value.trim();
  return /^[\p{L}\p{N}][\p{L}\p{N}._:+/@\[\]-]{0,191}$/u.test(s) &&
    !s.includes("://") &&
    !/(?:^|[/@:])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|glpat-|AKIA[A-Z0-9]{16}|Bearer:)/i.test(s) &&
    !/^[^/]+:[^/]+@/.test(s)
    ? s
    : undefined;
}
