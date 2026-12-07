import { createHash } from "node:crypto";
import { usageLabel, type RunnerUsage } from "../usageRecord.js";
import { fields } from "./eventFields.js";

type Fields = Record<string, unknown>;
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function dollars(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function sum(...parts: (number | null)[]): number | null {
  let total = 0;
  for (const n of parts) {
    if (n === null) return null;
    total += n;
  }
  return count(total);
}

function claudeResult(ev: Fields): RunnerUsage | undefined {
  if (ev.type !== "result") return;
  const u = fields(ev.usage) ?? {};
  const input = count(u.input_tokens),
    output = count(u.output_tokens);
  const cacheRead = count(u.cache_read_input_tokens),
    cacheWrite = count(u.cache_creation_input_tokens);
  const models = Object.keys(fields(ev.modelUsage) ?? {});
  // The result can cover multiple calls AND models. Never use num_turns as a request count.
  const model = models.length > 1 ? undefined : usageLabel(models[0] ?? ev.model);
  let status: RunnerUsage["status"];
  if (ev.is_error === true) status = "failed";
  else if (ev.subtype === "success") status = "success";
  const costUsd = dollars(ev.total_cost_usd);
  return {
    key: `claude:result:${text(ev.uuid) ?? text(ev.id) ?? "summary"}`,
    source: "claude.result",
    model,
    provider: usageLabel(ev.provider),
    status,
    errorMessage: status === "failed" && Array.isArray(ev.errors) ? ev.errors.map(text).find(Boolean) : undefined,
    durationMs: count(ev.duration_ms) ?? undefined,
    costSource: costUsd === null ? undefined : "claude-cli",
    input,
    output,
    cacheRead,
    cacheWrite,
    total: sum(input, output, cacheRead, cacheWrite),
    costUsd,
    requests: null,
  };
}

const agyStatuses = new Map<unknown, NonNullable<RunnerUsage["status"]>>([
  ["SUCCESS", "success"], ["ERROR", "failed"], ["CANCELED", "aborted"], ["INTERRUPTED", "aborted"],
]);

type AgyOptions = { resumed?: boolean; configuredModel?: string };

function agyTokens(raw: unknown) {
  const u = fields(raw) ?? {};
  const parts = [count(u.input_tokens), count(u.output_tokens), count(u.cache_read_tokens)] as const;
  // The CLI can emit an all-zero summary without observing any model usage.
  return parts.some((n) => n !== null && n > 0) ? parts : undefined;
}

type AgyStep = { tokens: NonNullable<ReturnType<typeof agyTokens>>; durationMs: number | null };

function agyMillis(seconds: unknown) {
  return typeof seconds === "number" && seconds >= 0 ? count(Math.round(seconds * 1000)) : null;
}

function summarizeAgySteps(steps: Iterable<AgyStep>) {
  let input: number | null = 0, output: number | null = 0, cacheRead: number | null = 0;
  let timedOutput: number | null = 0, timedMs: number | null = 0;
  for (const { tokens: [stepInput, stepOutput, stepCache], durationMs } of steps) {
    input = sum(input, stepInput);
    output = sum(output, stepOutput);
    cacheRead = sum(cacheRead, stepCache);
    if (stepOutput !== null && durationMs) {
      timedOutput = sum(timedOutput, stepOutput);
      timedMs = sum(timedMs, durationMs);
    }
  }
  return { tokens: [input, output, cacheRead] as const, timedOutput, timedMs };
}

function agySteps(now: () => number, { resumed, configuredModel }: AgyOptions) {
  const started = now();
  const steps = new Map<number, AgyStep>();
  const models = new Set<string>(), providers = new Set<string>();
  let firstTokenMs: number | undefined;
  const collectLabels = (event: Fields) => {
    const model = usageLabel(event.model);
    const provider = usageLabel(event.provider) ?? usageLabel(event.model_provider);
    if (model) models.add(model);
    if (provider) providers.add(provider);
  };
  const observeStep = (step: Fields | undefined) => {
    if (step?.step_type !== "agent_response") return;
    collectLabels(step);
    if (firstTokenMs === undefined && (step.state === "ACTIVE" || step.state === "DONE") && text(step.text_delta)) {
      firstTokenMs = count(Math.round(now() - started)) ?? undefined;
    }
    const index = count(step.step_index);
    if (step.state !== "DONE" || index === null) return;
    const durationMs = agyMillis(step.duration_seconds);
    const prev = steps.get(index);
    if (prev) {
      // Allow real stdout step_update to supply durationMs if transcript backfill arrived first.
      if (prev.durationMs === null && durationMs !== null) {
        steps.set(index, { tokens: prev.tokens, durationMs });
      }
      return;
    }
    const tokens = agyTokens(step.usage);
    if (tokens) steps.set(index, { tokens, durationMs });
  };
  const finish = (result: Fields): RunnerUsage | undefined => {
    const status = agyStatuses.get(result.status);
    if (!status) return;
    collectLabels(result);
    const { tokens, timedOutput, timedMs } = summarizeAgySteps(steps.values());
    // A resumed CLI result is cumulative. Without step data we cannot isolate this round.
    const [input, output, cacheRead] = steps.size ? tokens : (!resumed && agyTokens(result.usage)) || [null, null, null];
    const reportedModel = models.size === 1 ? models.values().next().value : undefined;
    const model = reportedModel ?? (models.size === 0 ? usageLabel(configuredModel) : undefined);
    return {
      key: "agy:round",
      source: "agy.round",
      status,
      errorMessage: status === "failed" ? text(result.error) : undefined,
      durationMs: count(Math.round(now() - started)) ?? undefined,
      firstTokenMs,
      agyTimedOutput: timedMs ? timedOutput ?? undefined : undefined,
      agyStepMs: timedMs || undefined,
      model,
      modelSource: model ? (reportedModel ? "reported" : "configured") : undefined,
      provider: providers.size === 1 ? providers.values().next().value : undefined,
      input,
      output,
      cacheRead,
      cacheWrite: null,
      // CLI total excludes cache reads; its output already includes thinking.
      total: sum(input, output, cacheRead),
      costUsd: null,
      requests: null,
    };
  };
  return (ev: Fields) => {
    if (ev.event === "step_update") observeStep(fields(ev.step_update));
    if (ev.event !== "result") return;
    const result = fields(ev.result);
    if (result) return finish(result);
  };
}

function codexTurnError(ev: Fields): string | undefined {
  return text(ev.error) ?? text(fields(ev.error)?.message) ?? text(ev.message);
}

function codexTurns(now: () => number) {
  let turn = 0,
    started: number | undefined,
    turnKey: string | undefined;
  return (ev: Fields): RunnerUsage | undefined => {
    const id = text(ev.turn_id) ?? text(ev.turnId) ?? text(ev.id);
    if (ev.type === "turn.started") {
      turnKey = id ? `id:${id}` : `seq:${turn + 1}`;
      turn++;
      started = now();
      return;
    }
    if (ev.type !== "turn.completed" && ev.type !== "turn.failed") return;
    const u = fields(ev.usage) ?? {};
    const key = id ? `id:${id}` : (turnKey ?? `seq:${++turn}`);
    const durationMs =
      started !== undefined && (key === turnKey || turnKey?.startsWith("seq:"))
        ? (count(now() - started) ?? undefined)
        : undefined;
    started = undefined;
    const inclusive = count(u.input_tokens),
      output = count(u.output_tokens),
      cached = count(u.cached_input_tokens);
    const cacheRead = cached !== null && inclusive !== null && cached > inclusive ? null : cached;
    const failed = ev.type === "turn.failed";
    return {
      key: `codex:turn:${key}`,
      source: "codex.turn",
      status: failed ? "failed" : "success",
      errorMessage: failed ? codexTurnError(ev) : undefined,
      durationMs,
      model: usageLabel(ev.model),
      provider: usageLabel(ev.model_provider),
      input: inclusive !== null && cacheRead !== null ? inclusive - cacheRead : null,
      output,
      cacheRead,
      cacheWrite: null,
      total: count(u.total_tokens) ?? sum(inclusive, output),
      costUsd: null,
      requests: null,
    };
  };
}

const piStatus = new Map<string, NonNullable<RunnerUsage["status"]>>([
  ["error", "failed"],
  ["aborted", "aborted"],
  ["stop", "success"],
  ["length", "success"],
  ["toolUse", "success"],
]);
function messageKey(msg: Fields, id: string | undefined, ts: number | null, seq: number) {
  if (id) return `id:${id}`;
  if (ts !== null) return `time:${ts}`;
  if (seq) return `seq:${seq}`;
  return `hash:${createHash("sha256").update(JSON.stringify(msg)).digest("hex")}`;
}

function piMessages(now: () => number) {
  let messageNumber = 0,
    started: number | null = null,
    first: number | null = null;
  return (ev: Fields): RunnerUsage | undefined => {
    const msg = fields(ev.message);
    if (msg?.role !== "assistant") return;
    const ts = count(msg.timestamp); // SDK: wall clock at request start, NOT time of first token.
    if (ev.type === "message_start") {
      messageNumber++;
      started = ts;
      first = null;
      return;
    }
    if (ev.type === "message_update" && first === null && ts !== null && started === ts) {
      const update = fields(ev.assistantMessageEvent);
      if (update?.type === "text_delta" && typeof update.delta === "string" && update.delta.length)
        first = count(now() - ts);
      return; // No writes on streaming updates.
    }
    if (ev.type !== "message_end") return;
    const id = text(msg.responseId) ?? text(msg.id) ?? text(ev.id);
    const key = messageKey(msg, id, ts, messageNumber);
    const durationMs = count(msg.durationMs) ?? undefined;
    const firstTokenMs =
      ts === started && first !== null && (durationMs === undefined || first <= durationMs)
        ? first
        : undefined;
    started = first = null;
    return { ...piMessageUsage(msg, key), firstTokenMs };
  };
}

/** Normalize a final assistant message from either Pi RPC or a child session file. */
export function piMessageUsage(msg: Fields, key: string): RunnerUsage {
  const u = fields(msg.usage) ?? {};
  const input = count(u.input),
    output = count(u.output),
    cacheRead = count(u.cacheRead),
    cacheWrite = count(u.cacheWrite);
  const total = count(u.totalTokens) ?? sum(input, output, cacheRead, cacheWrite);
  const cost = fields(u.cost),
    reported = dollars(cost?.total);
  const costUsd = reported === 0 && cost?.totalFromProvider !== true ? null : reported;
  const status = piStatus.get(String(msg.stopReason));
  const costSource = cost?.totalFromProvider === true ? "provider" : "pi-catalog";
  // Local aborts and synthetic error messages aren't evidence of a provider request.
  const confirmed =
    text(msg.responseId) ||
    status === "success" ||
    [input, output, cacheRead, cacheWrite, total, costUsd].some((n) => n !== null && n > 0);
  return {
    key: `pi:message:${key}`,
    source: "pi.message_end",
    model: usageLabel(msg.responseModel) ?? usageLabel(msg.model),
    provider: usageLabel(msg.provider),
    status,
    errorMessage: status === "failed" ? text(msg.errorMessage) : undefined,
    durationMs: count(msg.durationMs) ?? undefined,
    costSource: costUsd === null ? undefined : costSource,
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    costUsd,
    requests: confirmed ? 1 : null,
  };
}

/** One parser per invocation; only final usage fields and explicit failure diagnostics. */
export function createUsageParser(kind: "claude" | "codex" | "pi" | "agy", now = Date.now, agyOptions: AgyOptions = {}) {
  const parse = { claude: claudeResult, codex: codexTurns(now), pi: piMessages(now), agy: () => agySteps(now, agyOptions) };
  const read = kind === "agy" ? parse.agy() : parse[kind];
  const seen = new Set<string>();
  return (event: unknown): RunnerUsage | undefined => {
    const ev = fields(event);
    if (!ev) return;
    const row = read(ev);
    if (!row || seen.has(row.key)) return;
    if (
      !row.status &&
      !row.requests &&
      [row.input, row.output, row.cacheRead, row.cacheWrite, row.total, row.costUsd].every((n) => n === null)
    )
      return;
    seen.add(row.key);
    return row;
  };
}
