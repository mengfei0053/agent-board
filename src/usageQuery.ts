import { databaseKind, getPool } from "./db.js";
import type { DatabaseClient } from "./databaseAdapter.js";
import { usageRange } from "./usageRange.js";
import { flushUsage } from "./usageStats.js";

type Query = Record<string, string>;
type Range = ReturnType<typeof usageRange>;
type Sql = { sql: string; values: (string | number)[] };
const numberOrNull = (v: unknown) => (v == null ? null : Number(v));

/** Compose only the fixed report templates below; all filter values travel separately as bindings. */
function select(client: DatabaseClient, scope: Sql, projection: string) {
  return client.query([scope.sql, projection].join(" "), scope.values);
}

function filters(q: Query, range: Range, dimensions: string[]): Sql {
  const values: (string | number)[] = [range.from, range.to];
  const conditions = ["e.occurred_ms >= $1", "e.occurred_ms < $2"];
  for (const column of dimensions) {
    // column names come only from the lists below
    const value = q[column];
    if ((column === "provider" || column === "model") && q[`${column}AgyUnknown`] === "1")
      conditions.push(`e.${column} IS NULL AND e.agent='agy'`);
    else if ((column === "provider" || column === "model") && q[`${column}OtherUnknown`] === "1")
      conditions.push(`e.${column} IS NULL AND e.agent<>'agy'`);
    else if (q[`${column}Unknown`] === "1" || (column === "status" && value === "unknown"))
      conditions.push(`e.${column} IS NULL`);
    else if (value !== undefined) conditions.push(`e.${column} = $${values.push(value)}`);
  }
  return { sql: conditions.join(" AND "), values };
}

// Codex includes reads in input and does not report a separately billed write bucket.
// Quotes fill *missing* costs only, never overwrite source data. NULL arithmetic is intentional.
const billedWrite = "CASE WHEN e.agent='codex' THEN 0 ELSE e.cache_write END";
const quote = `(e.fresh_input*p.input_rate + e.output_tokens*p.output_rate + e.cache_read*p.read_rate + (${billedWrite})*p.write_rate)/1000000.0`;
const candidate = "requests=1 AND status='success' AND duration_ms>0";
const elapsed = "(duration_ms-first_token_ms)";
const timed = `${candidate} AND output_tokens>=100 AND first_token_ms>=0 AND ${elapsed}>0 AND 1000.0*output_tokens/NULLIF(${elapsed},0)<=10000`;
const estimated = `${candidate} AND output_tokens>=200 AND first_token_ms IS NULL AND 1000.0*output_tokens/NULLIF(duration_ms,0)<=10000`;
const agyRound = "source='agy.round'";
const agyTimed = `${agyRound} AND status='success' AND agy_timed_output>0 AND agy_step_ms>0
  AND 1000.0*agy_timed_output/NULLIF(agy_step_ms,0)<=10000`;

function baseSql(where: string) {
  return `WITH priced AS (
    SELECT e.*, COALESCE(e.cost_usd, ${quote}) AS cost,
      CASE WHEN e.cost_usd IS NOT NULL THEN COALESCE(e.cost_source,'legacy-cli') WHEN ${quote} IS NOT NULL THEN 'local-price' END AS basis,
      e.fresh_input+e.cache_read+(${billedWrite}) AS cache_input,
      CASE WHEN ${agyRound} AND e.fresh_input+e.cache_read>0 THEN e.fresh_input+e.cache_read END AS agy_cache_input
    FROM usage_events e LEFT JOIN usage_prices p ON e.model=p.model WHERE ${where}
  ), sample AS (
    SELECT priced.*, CASE WHEN ${timed} THEN ${elapsed} END AS gen_ms, CASE WHEN ${estimated} THEN duration_ms END AS est_ms,
      CASE WHEN ${agyTimed} THEN agy_step_ms END AS agy_gen_ms,
      CASE WHEN ${agyRound} THEN 1 ELSE 0 END AS agy_round,
      CASE WHEN status='success' AND (requests=1 OR ${agyRound}) THEN first_token_ms END AS ttft
    FROM priced
  )`;
}

// Pi end records with a known outcome count as attempts, even without evidence
// of an upstream response. Turn summaries have no per-call outcome.
const piOutcome = "source IN ('pi.message_end','pi.session_child') AND status IN ('success','failed','aborted')";
const call = `(requests=1 OR (${piOutcome}))`;
const outcome = `(${call} AND status IN ('success','failed'))`;
const callCount = `SUM(CASE WHEN ${call} THEN 1 END)`;

const aggregates = {
  records: "COUNT(*)",
  oldest: "MIN(occurred_ms)",
  legacyRecords: "COUNT(*)-COUNT(source)",
  requests: "SUM(requests)",
  requestRecords: "COUNT(requests)",
  calls: callCount,
  callRecords: `COUNT(CASE WHEN ${call} THEN 1 END)`,
  failed: `SUM(CASE WHEN ${call} AND status IN ('success','failed','aborted') THEN CASE WHEN status='failed' THEN 1 ELSE 0 END END)`,
  failedRecords: `COUNT(CASE WHEN ${call} AND status IN ('success','failed','aborted') THEN 1 END)`,
  statusRecords: `COUNT(CASE WHEN ${outcome} THEN 1 END)`,
  successRate: `1.0*COUNT(CASE WHEN ${outcome} AND status='success' THEN 1 END)/NULLIF(COUNT(CASE WHEN ${outcome} THEN 1 END),0)`,
  tokens: "SUM(total_tokens)",
  tokenRecords: "COUNT(total_tokens)",
  costUsd: "SUM(cost)",
  costRecords: "COUNT(cost)",
  estimatedCosts: "COUNT(CASE WHEN basis<>'provider' THEN 1 END)",
  input: "SUM(fresh_input)",
  inputRecords: "COUNT(fresh_input)",
  output: "SUM(output_tokens)",
  outputRecords: "COUNT(output_tokens)",
  cacheRead: "SUM(cache_read)",
  cacheReadRecords: "COUNT(cache_read)",
  cacheWrite: "SUM(cache_write)",
  cacheWriteRecords: "COUNT(cache_write)",
  cacheRate: "1.0*SUM(CASE WHEN cache_input IS NOT NULL THEN cache_read END)/NULLIF(SUM(cache_input),0)",
  cacheRecords: "COUNT(cache_input)",
  agyCacheRate: "1.0*SUM(CASE WHEN agy_cache_input IS NOT NULL THEN cache_read END)/NULLIF(SUM(agy_cache_input),0)",
  agyCacheRecords: "COUNT(agy_cache_input)",
};
const performance = {
  measuredSpeed: "1000.0*SUM(CASE WHEN gen_ms IS NOT NULL THEN output_tokens END)/NULLIF(SUM(gen_ms),0)",
  estimatedSpeed: "1000.0*SUM(CASE WHEN est_ms IS NOT NULL THEN output_tokens END)/NULLIF(SUM(est_ms),0)",
  measuredSamples: "COUNT(gen_ms)",
  estimatedSamples: "COUNT(est_ms)",
  agyStepSpeed: "1000.0*SUM(CASE WHEN agy_gen_ms IS NOT NULL THEN agy_timed_output END)/NULLIF(SUM(agy_gen_ms),0)",
  agyStepSamples: "COUNT(agy_gen_ms)",
  firstTokenRecords: "COUNT(CASE WHEN agy_round=0 THEN ttft END)",
  agyFirstTokenRecords: "COUNT(CASE WHEN agy_round=1 THEN ttft END)",
};
const selectMetrics = (columns: Record<string, string>) =>
  Object.entries(columns)
    .map(([alias, expr]) => `${expr} AS "${alias}"`)
    .join(",");
const rollup = selectMetrics(aggregates);
function numbers(row: Record<string, unknown>, columns: Record<string, string> = aggregates) {
  return Object.fromEntries(Object.keys(columns).map((key) => [key, numberOrNull(row[key])]));
}

async function grouped(client: DatabaseClient, scope: Sql, dim: "agent" | "provider" | "model") {
  // Separate AGY's round-level first text from request-level first text; never mix medians.
  const unknown = dim === "agent" ? "0" : `CASE WHEN ${dim} IS NULL AND agent='agy' THEN 1 ELSE 0 END`;
  const mid = (agy: number) => `AVG(CASE WHEN agy_round=${agy} AND rn*2 BETWEEN n AND n+2 THEN ttft END)`;
  const partition = `${dim}, agy_unknown, agy_round`;
  const sql = `${scope.sql}, dimensions AS (SELECT sample.*, ${unknown} AS agy_unknown FROM sample),
    ranked AS (SELECT dimensions.*, ROW_NUMBER() OVER (PARTITION BY ${partition} ORDER BY ttft NULLS LAST) AS rn,
    COUNT(ttft) OVER (PARTITION BY ${partition}) AS n FROM dimensions)
    SELECT ${dim}, agy_unknown, ${rollup}, ${selectMetrics(performance)}, ${mid(0)} AS median, ${mid(1)} AS agy_median,
      COUNT(CASE WHEN model_source='configured' THEN 1 END) AS configured_models
    FROM ranked GROUP BY ${dim}, agy_unknown ORDER BY ${callCount} DESC NULLS LAST, ${dim} ASC NULLS LAST, agy_unknown`;
  const { rows } = await client.query(sql, scope.values);
  return rows.map((row) => {
    const perf = numbers(row, performance);
    const agyFirst = row.median == null && row.agy_median != null;
    const agySpeed = perf.measuredSpeed === null && perf.estimatedSpeed === null && perf.agyStepSpeed !== null;
    return {
      [dim]: row[dim],
      agyUnknown: Number(row.agy_unknown) === 1,
      configuredModelRecords: Number(row.configured_models),
      ...numbers(row),
      ...perf,
      firstTokenMs: numberOrNull(row.median ?? row.agy_median),
      firstTokenRecords: agyFirst ? perf.agyFirstTokenRecords : perf.firstTokenRecords,
      firstTokenBasis: agyFirst ? "agy-round" : null,
      speed: perf.measuredSpeed ?? perf.estimatedSpeed ?? perf.agyStepSpeed,
      speedEstimated: perf.measuredSpeed === null && (perf.estimatedSpeed !== null || agySpeed),
      speedBasis: agySpeed ? "agy-steps" : null,
    };
  });
}

async function chart(client: DatabaseClient, scope: Sql, bins: number[][]) {
  const values = [...scope.values];
  const bounds = bins.map(
    ([start, end]) => `(CAST($${values.push(start)} AS BIGINT),CAST($${values.push(end)} AS BIGINT))`,
  );
  const { rows } = await select(
    client,
    { ...scope, values },
    `, bins(lo,hi) AS (VALUES ${bounds.join(",")})
    SELECT lo, ${rollup} FROM bins JOIN sample ON occurred_ms>=lo AND occurred_ms<hi GROUP BY lo ORDER BY lo`,
  );
  return rows.map((row) => ({ start: Number(row.lo), ...numbers(row) }));
}

async function logPage(client: DatabaseClient, scope: Sql, page: number, pageSize: number) {
  const values = [...scope.values];
  const { rows } = await select(
    client,
    { ...scope, values },
    `SELECT occurred_ms AS at, agent, provider, model, source, status, requests,
    CASE WHEN status='failed' THEN error_message END AS "errorMessage",
    fresh_input AS input, output_tokens AS output, cache_read AS "cacheRead", cache_write AS "cacheWrite", total_tokens AS tokens,
    cost AS "costUsd", basis AS "costSource", duration_ms AS "durationMs", first_token_ms AS "firstTokenMs",
    model_source AS "modelSource", 1.0*cache_read/agy_cache_input AS "agyCacheRate",
    CASE WHEN agy_round=1 AND first_token_ms IS NOT NULL THEN 'agy-round' END AS "firstTokenBasis",
    CASE WHEN agy_gen_ms IS NOT NULL THEN 'agy-steps' END AS "speedBasis",
    COALESCE(1000.0*output_tokens/COALESCE(gen_ms,est_ms),1000.0*agy_timed_output/agy_gen_ms) AS speed,
    COALESCE(est_ms,agy_gen_ms) AS estimated
    FROM sample ORDER BY occurred_ms DESC, run_key DESC, event_key DESC LIMIT $${values.push(pageSize)} OFFSET $${values.push((page - 1) * pageSize)}`,
  );
  return rows.map(({ estimated: est, ...row }) => ({
    ...row,
    ...Object.fromEntries(
      [
        "at",
        "requests",
        "input",
        "output",
        "cacheRead",
        "cacheWrite",
        "tokens",
        "costUsd",
        "durationMs",
        "firstTokenMs",
        "agyCacheRate",
        "speed",
      ].map((k) => [k, numberOrNull(row[k])]),
    ),
    speedEstimated: est != null,
  }));
}

async function choices(client: DatabaseClient, q: Query, range: Range, dim: "provider" | "model") {
  const dims = ["agent", "status"];
  if (dim === "model") dims.push("provider");
  const scope = filters(q, range, dims);
  const sql = [
    `SELECT ${dim}, MAX(CASE WHEN agent='agy' THEN 1 ELSE 0 END) AS agy,
      MAX(CASE WHEN agent<>'agy' THEN 1 ELSE 0 END) AS other`,
    "FROM usage_events e WHERE",
    scope.sql,
    `GROUP BY ${dim} ORDER BY 1 NULLS LAST`,
  ].join(" ");
  const { rows } = await client.query(sql, scope.values);
  const unknown = rows.find((row) => row[dim] == null);
  return { values: rows.map((row) => row[dim]), agy: Number(unknown?.agy) === 1, other: Number(unknown?.other) === 1 };
}

/** One read snapshot: page totals, cards, bins and both independent groupings cannot race a new batch. */
export async function queryUsage(q: Query) {
  const range = usageRange(q);
  const scope = filters(q, range, ["agent", "status", "provider", "model"]);
  scope.sql = baseSql(scope.sql);
  await flushUsage();
  const client = await getPool().connect();
  try {
    await client.query(
      databaseKind() === "sqlite" ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const total = (await select(client, scope, `SELECT ${rollup} FROM sample`)).rows[0];
    const summary = numbers(total);
    const page = Math.min(range.page, Math.max(1, Math.ceil(Number(summary.records) / range.pageSize)));
    const providerChoices = await choices(client, q, range, "provider");
    const modelChoices = await choices(client, q, range, "model");
    const result = {
      summary,
      byAgent: await grouped(client, scope, "agent"),
      providers: await grouped(client, scope, "provider"),
      models: await grouped(client, scope, "model"),
      slots: range.bins.map(([start]) => start),
      trend: await chart(client, scope, range.bins),
      page,
      pageSize: range.pageSize,
      logs: await logPage(client, scope, page, range.pageSize),
      choices: {
        providers: providerChoices.values,
        models: modelChoices.values,
        agyUnknownProvider: providerChoices.agy,
        agyUnknownModel: modelChoices.agy,
        otherUnknownProvider: providerChoices.other,
        otherUnknownModel: modelChoices.other,
      },
    };
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
