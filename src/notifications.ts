import { createHmac } from "node:crypto";
import { getPool, hasPool, upsertMetaMany } from "./db.js";
import { HttpError } from "./httpError.js";
import {
  safeUrlForLog,
  sendNotificationHttp,
  type NotificationHttpTransport,
} from "./notificationHttp.js";
import { withSettingsLock } from "./settingsLock.js";
import type { Task, TaskStatus } from "./types.js";

export const NOTIFICATIONS_META_KEY = "notifications";

export const NOTIFICATION_EVENTS = [
  "succeeded",
  "failed",
  "blocked",
  "stopped",
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
export type NotificationEventsConfig = Record<NotificationEvent, boolean>;
export type NotificationUrgency = "low" | "normal" | "critical";
export type WebhookMethod = "POST" | "PUT";
export type NotificationChannel = "desknotify" | "webhook";

export type DesknotifyChannelConfig = {
  enabled: boolean;
  url: string;
  timeoutMs: number;
  icon: string;
  openTaskUrl: boolean;
  events: NotificationEventsConfig;
};

export type WebhookChannelConfig = {
  enabled: boolean;
  url: string;
  method: WebhookMethod;
  timeoutMs: number;
  secret: string;
  headers: Record<string, string>;
  bodyTemplate: string;
  events: NotificationEventsConfig;
};

export type NotificationSettings = {
  boardUrl: string;
  notifyOnFollowupIntermediate: boolean;
  desknotify: DesknotifyChannelConfig;
  webhook: WebhookChannelConfig;
};

export type WebhookChannelView = Omit<WebhookChannelConfig, "secret"> & {
  hasSecret: boolean;
};

export type NotificationSettingsView = {
  boardUrl: string;
  effectiveBoardUrl: string;
  notifyOnFollowupIntermediate: boolean;
  desknotify: DesknotifyChannelConfig;
  webhook: WebhookChannelView;
};

export type NotificationPayload = {
  event: string;
  status: NotificationEvent | "test";
  title: string;
  body: string;
  summary: string;
  error: string | null;
  urgency: NotificationUrgency;
  timestamp: string;
  url: string | null;
  task: {
    id: string;
    title: string;
    status: string;
    kind: string;
    workspaceId: string;
    workspaceName: string;
    cwd: string;
    iteration: number;
    model: string | null;
    exitCode: number | null;
  };
};

export type DesknotifyHealthResult = {
  ok: boolean;
  url: string;
  statusCode?: number;
  service?: string;
  version?: string;
  desktopSession?: boolean;
  notifySend?: boolean;
  actions?: string;
  error?: string;
  latencyMs: number;
};

export type NotificationDeliveryResult = {
  ok: boolean;
  channel: NotificationChannel;
  statusCode?: number;
  delivered?: boolean;
  backend?: string;
  detail: string;
  latencyMs: number;
};

export const DEFAULT_DESKNOTIFY_URL = "http://127.0.0.1:8787";
export const DEFAULT_BOARD_URL = "http://127.0.0.1:8791";
export const REDACTED_HEADER_VALUE = "••••••••";

const DESKNOTIFY_HTTP_TIMEOUT_MS = 3_000;
const DESKNOTIFY_MIN_TIMEOUT_MS = -1;
const DESKNOTIFY_MAX_TIMEOUT_MS = 600_000;
const DESKNOTIFY_MAX_TITLE_LEN = 200;
const DESKNOTIFY_MAX_BODY_LEN = 4_096;
const DESKNOTIFY_MAX_ICON_LEN = 512;

const WEBHOOK_MIN_TIMEOUT_MS = 500;
const WEBHOOK_MAX_TIMEOUT_MS = 30_000;
const MAX_URL_LEN = 2_048;
const MAX_SECRET_LEN = 512;
const MAX_HEADERS = 20;
const MAX_HEADER_NAME_LEN = 128;
const MAX_HEADER_VALUE_LEN = 2_048;
const MAX_TEMPLATE_LEN = 16_384;
const SNIPPET_LEN = 240;

const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const SENSITIVE_HEADER_RE = /(authorization|token|secret|api[-_]?key|key|cookie|password|credential)/i;
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
]);

const EVENT_META: Record<NotificationEvent, { label: string; urgency: NotificationUrgency }> = {
  succeeded: { label: "任务已完成", urgency: "normal" },
  failed: { label: "任务执行失败", urgency: "critical" },
  blocked: { label: "任务等待输入", urgency: "critical" },
  stopped: { label: "任务已停止", urgency: "low" },
};

export function defaultEvents(): NotificationEventsConfig {
  return {
    succeeded: true,
    failed: true,
    blocked: true,
    stopped: false,
  };
}

export function defaultNotificationSettings(): NotificationSettings {
  return {
    boardUrl: "",
    notifyOnFollowupIntermediate: false,
    desknotify: {
      enabled: false,
      url: DEFAULT_DESKNOTIFY_URL,
      timeoutMs: 5_000,
      icon: "",
      openTaskUrl: true,
      events: defaultEvents(),
    },
    webhook: {
      enabled: false,
      url: "",
      method: "POST",
      timeoutMs: 5_000,
      secret: "",
      headers: {},
      bodyTemplate: "",
      events: defaultEvents(),
    },
  };
}

type MetaUpsert = (entries: ReadonlyArray<readonly [string, string]>) => Promise<void>;

let stored: NotificationSettings = defaultNotificationSettings();
let defaultBoardUrl = DEFAULT_BOARD_URL;
let transport: NotificationHttpTransport = sendNotificationHttp;
let metaUpsert: MetaUpsert = upsertMetaMany;
let workspaceNameLookup: (workspaceId: string) => string | undefined = () => undefined;

export function setNotificationDefaultBoardUrl(url: string): void {
  const cleaned = url.trim().replace(/\/+$/, "");
  if (cleaned) defaultBoardUrl = cleaned;
}

export function setNotificationWorkspaceLookup(
  fn: (workspaceId: string) => string | undefined,
): void {
  workspaceNameLookup = fn;
}

/** @internal test helper */
export function setNotificationDepsForTests(deps: {
  transport?: NotificationHttpTransport | null;
  metaUpsert?: MetaUpsert | null;
  settings?: NotificationSettings | null;
  defaultBoardUrl?: string | null;
}): void {
  if ("transport" in deps) transport = deps.transport ?? sendNotificationHttp;
  if ("metaUpsert" in deps) metaUpsert = deps.metaUpsert ?? upsertMetaMany;
  if ("settings" in deps) stored = cloneSettings(deps.settings ?? defaultNotificationSettings());
  if ("defaultBoardUrl" in deps) defaultBoardUrl = deps.defaultBoardUrl ?? DEFAULT_BOARD_URL;
}

function cloneSettings(src: NotificationSettings): NotificationSettings {
  return {
    boardUrl: src.boardUrl,
    notifyOnFollowupIntermediate: src.notifyOnFollowupIntermediate,
    desknotify: {
      ...src.desknotify,
      events: { ...src.desknotify.events },
    },
    webhook: {
      ...src.webhook,
      headers: { ...src.webhook.headers },
      events: { ...src.webhook.events },
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasControlChars(value: string, allowWhitespace = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 127) return true;
    if (code >= 32) continue;
    if (allowWhitespace && (code === 9 || code === 10 || code === 13)) continue;
    return true;
  }
  return false;
}

function sanitizeSingleLine(text: string, maxLen: number): string {
  const collapsed = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function sanitizeMultiline(text: string, maxLen: number): string {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function validateHttpUrl(
  raw: unknown,
  field: string,
  opts: { allowEmpty?: boolean; rejectUserinfo?: boolean } = {},
): string {
  if (raw == null || raw === "") {
    if (opts.allowEmpty) return "";
    throw new HttpError(400, `${field} 不能为空`);
  }
  if (typeof raw !== "string") {
    throw new HttpError(400, `${field} 必须是字符串`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (opts.allowEmpty) return "";
    throw new HttpError(400, `${field} 不能为空`);
  }
  if (trimmed.length > MAX_URL_LEN) {
    throw new HttpError(400, `${field} 长度不能超过 ${MAX_URL_LEN} 个字符`);
  }
  if (hasControlChars(trimmed)) {
    throw new HttpError(400, `${field} 包含非法控制字符`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, `${field} 必须是合法的 http 或 https URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, `${field} 必须使用 http 或 https 协议`);
  }
  if (!parsed.hostname) {
    throw new HttpError(400, `${field} 缺少主机名`);
  }
  if (opts.rejectUserinfo && (parsed.username || parsed.password)) {
    throw new HttpError(400, `${field} 不能包含用户名或密码`);
  }
  return trimmed;
}

function parseIntRange(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new HttpError(400, `${field} 必须是整数`);
  }
  if (raw < min || raw > max) {
    throw new HttpError(400, `${field} 必须在 ${min} 到 ${max} 之间`);
  }
  return raw;
}

function parseEvents(raw: unknown, prev: NotificationEventsConfig): NotificationEventsConfig {
  if (raw === undefined) return { ...prev };
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "events 必须是对象");
  }
  const next: NotificationEventsConfig = { ...prev };
  for (const [k, v] of Object.entries(raw)) {
    if (!(NOTIFICATION_EVENTS as readonly string[]).includes(k)) {
      throw new HttpError(400, `未知的通知事件: ${k}`);
    }
    if (typeof v !== "boolean") {
      throw new HttpError(400, `events.${k} 必须是布尔值`);
    }
    next[k as NotificationEvent] = v;
  }
  return next;
}

function findPrevHeaderValue(
  prevHeaders: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(prevHeaders)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function parseWebhookHeaders(
  raw: unknown,
  prevHeaders: Record<string, string>,
): Record<string, string> {
  if (raw === undefined) return { ...prevHeaders };
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "webhook.headers 必须是键值对对象");
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) {
    throw new HttpError(400, `webhook.headers 最多配置 ${MAX_HEADERS} 项`);
  }
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!key || key.length > MAX_HEADER_NAME_LEN || !HEADER_NAME_RE.test(key)) {
      throw new HttpError(400, `非法请求头名称: ${rawKey}`);
    }
    const lower = key.toLowerCase();
    if (RESERVED_HEADERS.has(lower)) {
      throw new HttpError(400, `不允许覆盖系统请求头: ${key}`);
    }
    if (seenLower.has(lower)) {
      throw new HttpError(400, `存在重复的请求头: ${key}`);
    }
    seenLower.add(lower);
    if (typeof rawVal !== "string") {
      throw new HttpError(400, `请求头 ${key} 的值必须是字符串`);
    }
    const val = rawVal.trim();
    if (!val) continue;
    if (val === REDACTED_HEADER_VALUE) {
      const preserved = findPrevHeaderValue(prevHeaders, key);
      if (preserved === undefined) {
        throw new HttpError(400, `请求头 ${key} 为隐藏占位符，请重新填写实际值`);
      }
      out[key] = preserved;
      continue;
    }
    if (val.length > MAX_HEADER_VALUE_LEN || hasControlChars(val)) {
      throw new HttpError(400, `请求头 ${key} 的值不合法或过长`);
    }
    out[key] = val;
  }
  return out;
}

function parseBodyTemplate(raw: unknown, prev: string): string {
  if (raw === undefined) return prev;
  if (typeof raw !== "string") {
    throw new HttpError(400, "webhook.bodyTemplate 必须是字符串");
  }
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length > MAX_TEMPLATE_LEN) {
    throw new HttpError(400, `webhook.bodyTemplate 长度不能超过 ${MAX_TEMPLATE_LEN} 个字符`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new HttpError(400, "webhook.bodyTemplate 必须是合法的 JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new HttpError(400, "webhook.bodyTemplate 顶层必须是 JSON 对象或数组");
  }
  return trimmed;
}

function parseDesknotifySection(
  raw: unknown,
  prev: DesknotifyChannelConfig,
): DesknotifyChannelConfig {
  if (raw === undefined) return { ...prev, events: { ...prev.events } };
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "desknotify 必须是对象");
  }
  const enabled =
    "enabled" in raw
      ? typeof raw.enabled === "boolean"
        ? raw.enabled
        : (() => {
            throw new HttpError(400, "desknotify.enabled 必须是布尔值");
          })()
      : prev.enabled;

  const url =
    "url" in raw
      ? validateHttpUrl(raw.url, "desknotify.url", {
          allowEmpty: !enabled,
          rejectUserinfo: true,
        }) || (enabled ? "" : DEFAULT_DESKNOTIFY_URL)
      : prev.url;

  if (enabled && !url) {
    throw new HttpError(400, "启用 Desknotify 时必须填写服务地址");
  }

  const timeoutMs = parseIntRange(
    raw.timeoutMs,
    "desknotify.timeoutMs",
    DESKNOTIFY_MIN_TIMEOUT_MS,
    DESKNOTIFY_MAX_TIMEOUT_MS,
    prev.timeoutMs,
  );

  let icon = prev.icon;
  if ("icon" in raw) {
    if (raw.icon == null || raw.icon === "") {
      icon = "";
    } else if (typeof raw.icon !== "string") {
      throw new HttpError(400, "desknotify.icon 必须是字符串");
    } else {
      const cleaned = raw.icon.trim();
      if (cleaned.length > DESKNOTIFY_MAX_ICON_LEN || hasControlChars(cleaned)) {
        throw new HttpError(400, "desknotify.icon 不合法或过长");
      }
      icon = cleaned;
    }
  }

  const openTaskUrl =
    "openTaskUrl" in raw
      ? typeof raw.openTaskUrl === "boolean"
        ? raw.openTaskUrl
        : (() => {
            throw new HttpError(400, "desknotify.openTaskUrl 必须是布尔值");
          })()
      : prev.openTaskUrl;

  const events = parseEvents(raw.events, prev.events);
  return { enabled, url, timeoutMs, icon, openTaskUrl, events };
}

function parseWebhookSection(
  raw: unknown,
  prev: WebhookChannelConfig,
): WebhookChannelConfig {
  if (raw === undefined) {
    return { ...prev, headers: { ...prev.headers }, events: { ...prev.events } };
  }
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "webhook 必须是对象");
  }
  const enabled =
    "enabled" in raw
      ? typeof raw.enabled === "boolean"
        ? raw.enabled
        : (() => {
            throw new HttpError(400, "webhook.enabled 必须是布尔值");
          })()
      : prev.enabled;

  const url =
    "url" in raw
      ? validateHttpUrl(raw.url, "webhook.url", { allowEmpty: !enabled })
      : prev.url;

  if (enabled && !url) {
    throw new HttpError(400, "启用自定义 Webhook 时必须填写 URL");
  }

  let method = prev.method;
  if ("method" in raw && raw.method !== undefined) {
    if (typeof raw.method !== "string") {
      throw new HttpError(400, "webhook.method 必须是 POST 或 PUT");
    }
    const upper = raw.method.trim().toUpperCase();
    if (upper !== "POST" && upper !== "PUT") {
      throw new HttpError(400, "webhook.method 仅支持 POST 或 PUT");
    }
    method = upper;
  }

  const timeoutMs = parseIntRange(
    raw.timeoutMs,
    "webhook.timeoutMs",
    WEBHOOK_MIN_TIMEOUT_MS,
    WEBHOOK_MAX_TIMEOUT_MS,
    prev.timeoutMs,
  );

  let secret = prev.secret;
  if (raw.clearSecret === true) {
    secret = "";
  } else if ("secret" in raw && raw.secret !== undefined && raw.secret !== null) {
    if (typeof raw.secret !== "string") {
      throw new HttpError(400, "webhook.secret 必须是字符串");
    }
    const trimmed = raw.secret.trim();
    if (trimmed) {
      if (trimmed.length > MAX_SECRET_LEN || hasControlChars(trimmed)) {
        throw new HttpError(400, "webhook.secret 不合法或过长");
      }
      secret = trimmed;
    }
  }

  const headers = parseWebhookHeaders(raw.headers, prev.headers);
  const bodyTemplate = parseBodyTemplate(raw.bodyTemplate, prev.bodyTemplate);
  const events = parseEvents(raw.events, prev.events);

  return { enabled, url, method, timeoutMs, secret, headers, bodyTemplate, events };
}

/** Pure validation and merge against previous stored settings. */
export function parseNotificationSettings(
  raw: unknown,
  previous: NotificationSettings = defaultNotificationSettings(),
): NotificationSettings {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "通知配置必须是 JSON 对象");
  }
  const boardUrl =
    "boardUrl" in raw
      ? validateHttpUrl(raw.boardUrl, "boardUrl", {
          allowEmpty: true,
          rejectUserinfo: true,
        }).replace(/\/+$/, "")
      : previous.boardUrl;

  const notifyOnFollowupIntermediate =
    "notifyOnFollowupIntermediate" in raw
      ? typeof raw.notifyOnFollowupIntermediate === "boolean"
        ? raw.notifyOnFollowupIntermediate
        : (() => {
            throw new HttpError(400, "notifyOnFollowupIntermediate 必须是布尔值");
          })()
      : previous.notifyOnFollowupIntermediate;

  return {
    boardUrl,
    notifyOnFollowupIntermediate,
    desknotify: parseDesknotifySection(raw.desknotify, previous.desknotify),
    webhook: parseWebhookSection(raw.webhook, previous.webhook),
  };
}

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER_RE.test(name);
}

/** Never expose webhook secret or sensitive header values in API responses. */
export function redactNotificationSettings(
  cfg: NotificationSettings,
): NotificationSettingsView {
  const redactedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.webhook.headers)) {
    redactedHeaders[k] = isSensitiveHeaderName(k) ? REDACTED_HEADER_VALUE : v;
  }
  return {
    boardUrl: cfg.boardUrl,
    effectiveBoardUrl: cfg.boardUrl || defaultBoardUrl,
    notifyOnFollowupIntermediate: cfg.notifyOnFollowupIntermediate,
    desknotify: {
      ...cfg.desknotify,
      events: { ...cfg.desknotify.events },
    },
    webhook: {
      enabled: cfg.webhook.enabled,
      url: cfg.webhook.url,
      method: cfg.webhook.method,
      timeoutMs: cfg.webhook.timeoutMs,
      hasSecret: Boolean(cfg.webhook.secret),
      headers: redactedHeaders,
      bodyTemplate: cfg.webhook.bodyTemplate,
      events: { ...cfg.webhook.events },
    },
  };
}

/** Normalize base or full Desknotify URL into concrete /notify and /health endpoints. */
export function resolveDesknotifyUrls(rawUrl: string): {
  notifyUrl: string;
  healthUrl: string;
} {
  const valid = validateHttpUrl(rawUrl, "desknotify.url", { rejectUserinfo: true });
  const parsed = new URL(valid);
  const path = parsed.pathname.replace(/\/+$/, "");

  if (!path || path === "/") {
    return {
      notifyUrl: `${parsed.origin}/notify`,
      healthUrl: `${parsed.origin}/health`,
    };
  }
  if (path.endsWith("/notify")) {
    const prefix = path.slice(0, -"/notify".length);
    return {
      notifyUrl: `${parsed.origin}${path}`,
      healthUrl: `${parsed.origin}${prefix}/health`,
    };
  }
  if (path.endsWith("/v1/notifications")) {
    const prefix = path.slice(0, -"/v1/notifications".length);
    return {
      notifyUrl: `${parsed.origin}${path}`,
      healthUrl: `${parsed.origin}${prefix}/health`,
    };
  }
  return {
    notifyUrl: `${parsed.origin}${path}/notify`,
    healthUrl: `${parsed.origin}${path}/health`,
  };
}

export async function loadNotificationSettings(): Promise<void> {
  if (!hasPool()) {
    stored = defaultNotificationSettings();
    return;
  }
  const res = await getPool().query<{ value: string }>(
    "SELECT value FROM meta WHERE key = $1",
    [NOTIFICATIONS_META_KEY],
  );
  const raw = res.rows[0]?.value;
  if (!raw?.trim()) {
    stored = defaultNotificationSettings();
    return;
  }
  try {
    stored = parseNotificationSettings(JSON.parse(raw), defaultNotificationSettings());
  } catch (err) {
    console.warn("[notifications] invalid stored config, using defaults:", err);
    stored = defaultNotificationSettings();
  }
}

export function getNotificationSettingsView(): NotificationSettingsView {
  return redactNotificationSettings(stored);
}

export function saveNotificationSettings(
  raw: Record<string, unknown>,
): Promise<NotificationSettingsView> {
  return withSettingsLock(async () => {
    const next = parseNotificationSettings(raw, stored);
    try {
      await metaUpsert([[NOTIFICATIONS_META_KEY, JSON.stringify(next)]]);
    } catch {
      throw new HttpError(500, "保存通知配置失败");
    }
    stored = next;
    return redactNotificationSettings(stored);
  });
}

function buildTaskUrl(cfg: NotificationSettings, taskId: string): string | null {
  const base = (cfg.boardUrl || defaultBoardUrl).trim().replace(/\/+$/, "");
  if (!base) return null;
  return `${base}/?task=${encodeURIComponent(taskId)}`;
}

function buildSnippet(text: string | undefined): string {
  if (!text) return "";
  return sanitizeSingleLine(text, SNIPPET_LEN);
}

export function buildTaskNotificationPayload(
  task: Task,
  event: NotificationEvent,
  cfg: NotificationSettings,
  workspaceName?: string,
): NotificationPayload {
  const meta = EVENT_META[event];
  const space = workspaceName || workspaceNameLookup(task.workspaceId) || task.workspaceId || "默认工作区";
  const taskTitle = sanitizeSingleLine(task.title || task.id, 140);
  const title = sanitizeSingleLine(`[agent-board] ${meta.label} · ${taskTitle}`, DESKNOTIFY_MAX_TITLE_LEN);
  const headerLine = `${space} · ${task.kind} · 第 ${task.iteration ?? 1} 轮`;
  const errorSnippet = task.error ? buildSnippet(task.error) : "";
  const summarySnippet = buildSnippet(task.summary || task.output);

  const lines = [headerLine];
  if (event === "failed" && errorSnippet) {
    lines.push(`错误: ${errorSnippet}`);
  } else if (summarySnippet) {
    lines.push(summarySnippet);
  }
  const body = sanitizeMultiline(lines.join("\n"), DESKNOTIFY_MAX_BODY_LEN);
  const url = buildTaskUrl(cfg, task.id);

  return {
    event: `task.${event}`,
    status: event,
    title,
    body,
    summary: summarySnippet,
    error: task.error ?? null,
    urgency: meta.urgency,
    timestamp: new Date().toISOString(),
    url,
    task: {
      id: task.id,
      title: task.title,
      status: task.status,
      kind: task.kind,
      workspaceId: task.workspaceId,
      workspaceName: space,
      cwd: task.cwd,
      iteration: task.iteration ?? 1,
      model: task.model ?? null,
      exitCode: task.exitCode ?? null,
    },
  };
}

export function buildTestNotificationPayload(cfg: NotificationSettings): NotificationPayload {
  const base = (cfg.boardUrl || defaultBoardUrl).trim().replace(/\/+$/, "");
  return {
    event: "test",
    status: "test",
    title: "[agent-board] 测试通知",
    body: "通知配置已连通，任务状态变更后将按当前规则推送。",
    summary: "测试通知",
    error: null,
    urgency: "normal",
    timestamp: new Date().toISOString(),
    url: base ? `${base}/settings#notifications-section` : null,
    task: {
      id: "test-task",
      title: "测试通知",
      status: "succeeded",
      kind: "claude",
      workspaceId: "default",
      workspaceName: "agent-board",
      cwd: process.cwd(),
      iteration: 1,
      model: null,
      exitCode: 0,
    },
  };
}

function buildTemplateVars(payload: NotificationPayload): Record<string, string> {
  return {
    event: payload.event,
    status: payload.status,
    title: payload.title,
    body: payload.body,
    summary: payload.summary,
    error: payload.error ?? "",
    urgency: payload.urgency,
    timestamp: payload.timestamp,
    url: payload.url ?? "",
    "task.id": payload.task.id,
    "task.title": payload.task.title,
    "task.status": payload.task.status,
    "task.kind": payload.task.kind,
    "task.workspaceId": payload.task.workspaceId,
    "task.workspaceName": payload.task.workspaceName,
    "task.cwd": payload.task.cwd,
    "task.iteration": String(payload.task.iteration),
    "task.model": payload.task.model ?? "",
    "task.exitCode": payload.task.exitCode == null ? "" : String(payload.task.exitCode),
  };
}

function interpolateJsonNode(node: unknown, vars: Record<string, string>): unknown {
  if (typeof node === "string") {
    return node.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (match, key: string) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : match,
    );
  }
  if (Array.isArray(node)) {
    return node.map((item) => interpolateJsonNode(item, vars));
  }
  if (isPlainObject(node)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = interpolateJsonNode(v, vars);
    }
    return out;
  }
  return node;
}

/**
 * Render optional custom JSON template by interpolating string leaves after JSON.parse,
 * guaranteeing valid JSON output regardless of quotes/newlines in task content.
 */
export function renderWebhookBody(
  template: string,
  payload: NotificationPayload,
): string {
  if (!template.trim()) {
    return JSON.stringify(payload);
  }
  const parsed = JSON.parse(template) as unknown;
  const rendered = interpolateJsonNode(parsed, buildTemplateVars(payload));
  return JSON.stringify(rendered);
}

export function signWebhookPayload(secret: string, rawBody: string): string {
  const digest = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${digest}`;
}

export async function deliverToDesknotify(
  cfg: DesknotifyChannelConfig,
  payload: NotificationPayload,
): Promise<NotificationDeliveryResult> {
  const startedAt = Date.now();
  const { notifyUrl } = resolveDesknotifyUrls(cfg.url);
  const bodyObj: Record<string, unknown> = {
    title: sanitizeSingleLine(payload.title, DESKNOTIFY_MAX_TITLE_LEN) || "agent-board",
    body: sanitizeMultiline(payload.body, DESKNOTIFY_MAX_BODY_LEN),
    urgency: payload.urgency,
    timeout_ms: cfg.timeoutMs,
  };
  if (cfg.icon) bodyObj.icon = cfg.icon;
  if (cfg.openTaskUrl && payload.url) bodyObj.url = payload.url;

  try {
    const res = await transport({
      url: notifyUrl,
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(bodyObj),
      timeoutMs: DESKNOTIFY_HTTP_TIMEOUT_MS,
    });
    const latencyMs = Date.now() - startedAt;
    let parsed: Record<string, unknown> | null = null;
    try {
      const json = JSON.parse(res.body) as unknown;
      if (isPlainObject(json)) parsed = json;
    } catch {
      parsed = null;
    }

    if (res.statusCode >= 200 && res.statusCode < 300) {
      const delivered = typeof parsed?.delivered === "boolean" ? parsed.delivered : true;
      const backend = typeof parsed?.backend === "string" ? parsed.backend : undefined;
      const detail =
        typeof parsed?.detail === "string"
          ? parsed.detail
          : delivered
            ? "已发送到桌面通知"
            : "服务已接收（当前无桌面会话，跳过弹窗）";
      return {
        ok: true,
        channel: "desknotify",
        statusCode: res.statusCode,
        delivered,
        backend,
        detail,
        latencyMs,
      };
    }

    const errText = typeof parsed?.error === "string" ? parsed.error : `HTTP ${res.statusCode}`;
    return {
      ok: false,
      channel: "desknotify",
      statusCode: res.statusCode,
      detail: `Desknotify 返回错误: ${errText}`,
      latencyMs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      channel: "desknotify",
      detail: `无法连接 Desknotify (${safeUrlForLog(notifyUrl)}): ${msg}`,
      latencyMs: Date.now() - startedAt,
    };
  }
}

export async function deliverToWebhook(
  cfg: WebhookChannelConfig,
  payload: NotificationPayload,
): Promise<NotificationDeliveryResult> {
  const startedAt = Date.now();
  const url = validateHttpUrl(cfg.url, "webhook.url");
  const rawBody = renderWebhookBody(cfg.bodyTemplate, payload);
  const headers: Record<string, string> = {};
  let hasContentType = false;
  for (const [k, v] of Object.entries(cfg.headers)) {
    const lower = k.toLowerCase();
    if (lower === "content-type") hasContentType = true;
    if (lower === "x-agent-board-event") continue;
    if (cfg.secret && lower === "x-agent-board-signature") continue;
    headers[k] = v;
  }
  if (!hasContentType) {
    headers["Content-Type"] = "application/json; charset=utf-8";
  }
  headers["X-Agent-Board-Event"] = payload.event;
  if (cfg.secret) {
    headers["X-Agent-Board-Signature"] = signWebhookPayload(cfg.secret, rawBody);
  }

  try {
    const res = await transport({
      url,
      method: cfg.method,
      headers,
      body: rawBody,
      timeoutMs: cfg.timeoutMs,
    });
    const latencyMs = Date.now() - startedAt;
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return {
        ok: true,
        channel: "webhook",
        statusCode: res.statusCode,
        delivered: true,
        detail: `Webhook 推送成功 (HTTP ${res.statusCode})`,
        latencyMs,
      };
    }
    const snippet = sanitizeSingleLine(res.body, 160);
    return {
      ok: false,
      channel: "webhook",
      statusCode: res.statusCode,
      detail: snippet
        ? `Webhook 返回 HTTP ${res.statusCode}: ${snippet}`
        : `Webhook 返回 HTTP ${res.statusCode}`,
      latencyMs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      channel: "webhook",
      detail: `Webhook 请求失败 (${safeUrlForLog(url)}): ${msg}`,
      latencyMs: Date.now() - startedAt,
    };
  }
}

export async function checkDesknotifyHealth(
  urlOverride?: string,
): Promise<DesknotifyHealthResult> {
  const startedAt = Date.now();
  const rawUrl = urlOverride?.trim() || stored.desknotify.url || DEFAULT_DESKNOTIFY_URL;
  const { healthUrl } = resolveDesknotifyUrls(rawUrl);

  try {
    const res = await transport({
      url: healthUrl,
      method: "GET",
      timeoutMs: DESKNOTIFY_HTTP_TIMEOUT_MS,
    });
    const latencyMs = Date.now() - startedAt;
    let parsed: Record<string, unknown> | null = null;
    try {
      const json = JSON.parse(res.body) as unknown;
      if (isPlainObject(json)) parsed = json;
    } catch {
      parsed = null;
    }

    if (res.statusCode >= 200 && res.statusCode < 300 && parsed?.status === "ok") {
      return {
        ok: true,
        url: healthUrl,
        statusCode: res.statusCode,
        service: typeof parsed.service === "string" ? parsed.service : undefined,
        version: typeof parsed.version === "string" ? parsed.version : undefined,
        desktopSession: typeof parsed.desktop_session === "boolean" ? parsed.desktop_session : undefined,
        notifySend: typeof parsed.notify_send === "boolean" ? parsed.notify_send : undefined,
        actions: typeof parsed.actions === "string" ? parsed.actions : undefined,
        latencyMs,
      };
    }

    return {
      ok: false,
      url: healthUrl,
      statusCode: res.statusCode,
      error: `健康检查响应异常 (HTTP ${res.statusCode})`,
      latencyMs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      url: healthUrl,
      error: `连接失败: ${msg}`,
      latencyMs: Date.now() - startedAt,
    };
  }
}

export async function sendTestNotification(
  raw: Record<string, unknown>,
): Promise<NotificationDeliveryResult> {
  const channel = raw.channel;
  if (channel !== "desknotify" && channel !== "webhook") {
    throw new HttpError(400, "channel 必须是 desknotify 或 webhook");
  }
  // Allow testing unsaved form config while still inheriting saved secrets / redacted headers.
  const effective = isPlainObject(raw.config)
    ? parseNotificationSettings(raw.config, stored)
    : cloneSettings(stored);
  const payload = buildTestNotificationPayload(effective);

  if (channel === "desknotify") {
    if (!effective.desknotify.url) {
      throw new HttpError(400, "请先填写 Desknotify 服务地址");
    }
    return deliverToDesknotify(effective.desknotify, payload);
  }
  if (!effective.webhook.url) {
    throw new HttpError(400, "请先填写自定义 Webhook URL");
  }
  return deliverToWebhook(effective.webhook, payload);
}

function isNotificationEvent(status: TaskStatus): status is NotificationEvent {
  return (NOTIFICATION_EVENTS as readonly string[]).includes(status);
}

/**
 * Fire-and-forget dispatcher invoked when a task transitions to a notifiable status.
 * Returns a promise for tests; callers in manager.ts intentionally ignore failures.
 */
export async function notifyTaskTransition(
  task: Task,
  opts: {
    prevStatus?: TaskStatus;
    hasQueuedFollowup?: boolean;
    workspaceName?: string;
  } = {},
): Promise<NotificationDeliveryResult[]> {
  if (!isNotificationEvent(task.status)) return [];
  if (opts.prevStatus === task.status) return [];
  const cfg = stored;
  if (opts.hasQueuedFollowup && !cfg.notifyOnFollowupIntermediate) return [];

  const wantDesknotify = cfg.desknotify.enabled && cfg.desknotify.events[task.status];
  const wantWebhook = cfg.webhook.enabled && cfg.webhook.events[task.status];
  if (!wantDesknotify && !wantWebhook) return [];

  const payload = buildTaskNotificationPayload(task, task.status, cfg, opts.workspaceName);
  const deliveries: Array<Promise<NotificationDeliveryResult>> = [];
  if (wantDesknotify) deliveries.push(deliverToDesknotify(cfg.desknotify, payload));
  if (wantWebhook) deliveries.push(deliverToWebhook(cfg.webhook, payload));

  const results = await Promise.all(deliveries);
  for (const res of results) {
    if (!res.ok) {
      console.warn(`[notifications] ${res.channel} failed for task ${task.id}: ${res.detail}`);
    }
  }
  return results;
}
