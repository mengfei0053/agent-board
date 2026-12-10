import { getPool } from "./db.js";
import { HttpError } from "./httpError.js";
import { PROXY_ENV_KEYS, isRedactedProxyPlaceholder, type ProxyEnvKey } from "./proxyEnv.js";

export const PI_PROVIDER_PROXY_META_KEY = "pi_provider_proxy";
const PROVIDER_ID = /^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/i;
const MAX_RULES = 64;
const MAX_VALUE = 2048;
type ProxyValues = Partial<Record<ProxyEnvKey, string>>;
export type PiProviderProxyRule = { mode: "direct" } | { mode: "custom"; env: ProxyValues };
type Rules = Map<string, PiProviderProxyRule>;
let rules: Rules = new Map();

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

// Hide userinfo even when it contains an unescaped @.
function redactProxy(value: string): string {
  return value.replace(/^(\w[\w+.-]*:\/\/)[^/?#\s]*@/, "$1proxy:***@");
}

function parseEnv(input: unknown, previous: ProxyValues): ProxyValues {
  if (!record(input)) throw new HttpError(400, "Pi provider proxy env must be an object");
  const env: ProxyValues = {};
  for (const [name, raw] of Object.entries(input)) {
    if (!(PROXY_ENV_KEYS as readonly string[]).includes(name)) throw new HttpError(400, "Unknown Pi provider proxy variable");
    if (typeof raw !== "string" || raw.length > MAX_VALUE || /[\x00-\x1f\x7f]/.test(raw)) {
      throw new HttpError(400, "Invalid Pi provider proxy value");
    }
    const key = name as ProxyEnvKey;
    const value = raw.trim();
    if (!value) continue;
    if (key === "NO_PROXY") {
      env[key] = value;
      continue;
    }
    if (isRedactedProxyPlaceholder(value) && previous[key] && redactProxy(previous[key]) === value) {
      env[key] = previous[key];
      continue;
    }
    let proxy: URL | undefined;
    try { proxy = new URL(value); } catch { /* return only the generic error below */ }
    if (isRedactedProxyPlaceholder(value) || !proxy?.hostname || !/^(https?|socks5?):\/\//i.test(value) || /\s/.test(value)) {
      throw new HttpError(400, "Pi provider proxy URL must include a supported scheme and host");
    }
    env[key] = value;
  }
  if (!env.HTTP_PROXY && !env.HTTPS_PROXY && !env.ALL_PROXY) {
    throw new HttpError(400, "Custom Pi provider proxy requires HTTP_PROXY, HTTPS_PROXY or ALL_PROXY");
  }
  return env;
}

function parseRules(input: unknown, previous: Rules = new Map()): Rules {
  if (!record(input)) throw new HttpError(400, "piProviderProxy must be an object");
  const entries = Object.entries(input);
  if (entries.length > MAX_RULES) throw new HttpError(400, "Too many Pi provider proxy rules");
  const next: Rules = new Map();
  for (const [raw, value] of entries) {
    const provider = raw.trim().toLowerCase();
    if (!PROVIDER_ID.test(provider) || provider.length > 128 || next.has(provider)) {
      throw new HttpError(400, "Invalid or duplicate Pi provider ID");
    }
    if (!record(value)) throw new HttpError(400, "Invalid Pi provider proxy rule");
    if (value.mode === "direct" && Object.keys(value).length === 1) {
      next.set(provider, { mode: "direct" });
    } else if (value.mode === "custom" && Object.keys(value).length === 2 && "env" in value) {
      const prior = previous.get(provider);
      next.set(provider, { mode: "custom", env: parseEnv(value.env, prior?.mode === "custom" ? prior.env : {}) });
    } else {
      throw new HttpError(400, "Pi provider proxy mode must be direct or custom");
    }
  }
  return next;
}

export function loadPiProviderProxy(raw: string | undefined): void {
  try { rules = raw ? parseRules(JSON.parse(raw)) : new Map(); }
  catch { rules = new Map(); }
}

export async function loadPiProviderProxySettings(): Promise<void> {
  const result = await getPool().query<{ value: string }>(
    "SELECT value FROM meta WHERE key = $1", [PI_PROVIDER_PROXY_META_KEY],
  );
  loadPiProviderProxy(result.rows[0]?.value);
}

export function planPiProviderProxy(input: unknown) {
  const next = parseRules(input, rules);
  return { next, json: JSON.stringify(Object.fromEntries(next)) };
}

export function applyPiProviderProxy(next: Rules): void {
  rules = next;
}

export function getPiProviderProxySettings(): Record<string, PiProviderProxyRule> {
  return Object.fromEntries([...rules].map(([provider, rule]) => [provider,
    rule.mode === "direct" ? { ...rule } : {
      mode: "custom",
      env: Object.fromEntries(Object.entries(rule.env).map(([key, value]) => [key, key === "NO_PROXY" ? value : redactProxy(value)])),
    },
  ]));
}

export function applyPiProxyToChild(env: NodeJS.ProcessEnv, rule: PiProviderProxyRule): string[] {
  const values: ProxyValues = rule.mode === "direct" ? { NO_PROXY: "*" } : rule.env;
  const injected: string[] = [];
  for (const key of PROXY_ENV_KEYS) {
    const lower = key.toLowerCase();
    delete env[key];
    delete env[lower];
    let value = values[key];
    // Pi's HTTP dispatcher reads HTTP(S)_PROXY, and can inject its own httpProxy
    // setting when they are absent. Empty values deliberately block that fallback.
    if (key === "HTTP_PROXY") value ??= values.ALL_PROXY ?? "";
    if (key === "HTTPS_PROXY") value ??= values.ALL_PROXY ?? values.HTTP_PROXY ?? "";
    if (value !== undefined) env[key] = env[lower] = value;
    if (value) injected.push(key);
  }
  return injected;
}

/** A qualified model selects the longest matching provider ID; bare aliases inherit. */
export function piProviderProxyForModel(model: string | undefined) {
  const reference = model?.trim();
  if (!reference?.includes("/")) return;
  for (let slash = reference.lastIndexOf("/"); slash > 0; slash = reference.lastIndexOf("/", slash - 1)) {
    const provider = reference.slice(0, slash);
    const modelId = reference.slice(slash + 1);
    const rule = rules.get(provider.toLowerCase());
    if (rule && modelId) return { provider, rule };
  }
}
