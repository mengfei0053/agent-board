const EVENTS = ["succeeded", "failed", "blocked", "stopped"];

const WEBHOOK_PRESETS = {
  default: "",
  feishu: JSON.stringify(
    {
      msg_type: "text",
      content: {
        text: "{{title}}\n{{body}}\n{{url}}",
      },
    },
    null,
    2,
  ),
  wecom: JSON.stringify(
    {
      msgtype: "markdown",
      markdown: {
        content: "### {{title}}\n{{body}}\n[查看任务]({{url}})",
      },
    },
    null,
    2,
  ),
  dingtalk: JSON.stringify(
    {
      msgtype: "markdown",
      markdown: {
        title: "{{title}}",
        text: "### {{title}}\n\n{{body}}\n\n[查看任务]({{url}})",
      },
    },
    null,
    2,
  ),
  bark: JSON.stringify(
    {
      title: "{{title}}",
      body: "{{body}}",
      url: "{{url}}",
    },
    null,
    2,
  ),
  slack: JSON.stringify(
    {
      text: "*{{title}}*\n{{body}}\n{{url}}",
    },
    null,
    2,
  ),
};

const els = {
  section: document.getElementById("notifications-section"),
  pill: document.getElementById("notify-summary-pill"),
  boardUrl: document.getElementById("notify-board-url"),
  followupIntermediate: document.getElementById("notify-followup-intermediate"),

  deskEnabled: document.getElementById("notify-desknotify-enabled"),
  deskBadge: document.getElementById("notify-desknotify-badge"),
  deskUrl: document.getElementById("notify-desknotify-url"),
  deskTimeout: document.getElementById("notify-desknotify-timeout"),
  deskIcon: document.getElementById("notify-desknotify-icon"),
  deskOpenUrl: document.getElementById("notify-desknotify-open-url"),
  deskHealthBtn: document.getElementById("btn-notify-desknotify-health"),
  deskTestBtn: document.getElementById("btn-notify-desknotify-test"),
  deskStatus: document.getElementById("notify-desknotify-status"),

  hookEnabled: document.getElementById("notify-webhook-enabled"),
  hookUrl: document.getElementById("notify-webhook-url"),
  hookMethod: document.getElementById("notify-webhook-method"),
  hookTimeout: document.getElementById("notify-webhook-timeout"),
  hookSecret: document.getElementById("notify-webhook-secret"),
  hookClearSecretWrap: document.getElementById("notify-webhook-clear-secret-wrap"),
  hookClearSecret: document.getElementById("notify-webhook-clear-secret"),
  hookHeaders: document.getElementById("notify-webhook-headers"),
  hookTemplate: document.getElementById("notify-webhook-template"),
  hookTestBtn: document.getElementById("btn-notify-webhook-test"),
  hookStatus: document.getElementById("notify-webhook-status"),

  saveBtn: document.getElementById("btn-notify-save"),
  saveStatus: document.getElementById("notify-save-status"),
};

function setStatusLine(el, text, ok) {
  if (!el) return;
  el.textContent = text;
  if (ok === true) el.className = "settings-status ok";
  else if (ok === false) el.className = "settings-status bad";
  else el.className = "settings-status muted";
}

function formatHeadersText(headers) {
  if (!headers || typeof headers !== "object") return "";
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

function parseHeadersText(rawText) {
  const headers = {};
  const lines = String(rawText || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const sep = line.indexOf(":");
    if (sep <= 0) {
      throw new Error(`自定义请求头第 ${i + 1} 行格式不正确，请使用 "Header-Name: Value"`);
    }
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim();
    if (!key) {
      throw new Error(`自定义请求头第 ${i + 1} 行缺少名称`);
    }
    headers[key] = val;
  }
  return headers;
}

function readEventChecks(channel) {
  const out = {};
  for (const ev of EVENTS) {
    const box = document.querySelector(
      `input[data-notify-channel="${channel}"][data-notify-event="${ev}"]`,
    );
    out[ev] = Boolean(box?.checked);
  }
  return out;
}

function writeEventChecks(channel, events) {
  for (const ev of EVENTS) {
    const box = document.querySelector(
      `input[data-notify-channel="${channel}"][data-notify-event="${ev}"]`,
    );
    if (box) box.checked = Boolean(events?.[ev]);
  }
}

function parseIntField(input, label, fallback) {
  const raw = String(input?.value ?? "").trim();
  if (!raw) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new Error(`${label} 必须是整数`);
  }
  return num;
}

function renderSummaryPill(data) {
  if (!els.pill) return;
  const active = [];
  if (data.desknotify?.enabled) active.push("Desknotify");
  if (data.webhook?.enabled) active.push("Webhook");
  els.pill.textContent = active.length ? `已启用 · ${active.join(" + ")}` : "未启用";
}

function renderNotificationSettings(data) {
  if (!data) return;
  els.boardUrl.value = data.boardUrl || "";
  els.boardUrl.placeholder = data.effectiveBoardUrl || "http://127.0.0.1:8791";
  els.followupIntermediate.checked = Boolean(data.notifyOnFollowupIntermediate);

  const desk = data.desknotify || {};
  els.deskEnabled.checked = Boolean(desk.enabled);
  els.deskUrl.value = desk.url || "http://127.0.0.1:8787";
  els.deskTimeout.value = desk.timeoutMs != null ? String(desk.timeoutMs) : "5000";
  els.deskIcon.value = desk.icon || "";
  els.deskOpenUrl.checked = desk.openTaskUrl !== false;
  writeEventChecks("desknotify", desk.events);

  const hook = data.webhook || {};
  els.hookEnabled.checked = Boolean(hook.enabled);
  els.hookUrl.value = hook.url || "";
  els.hookMethod.value = hook.method === "PUT" ? "PUT" : "POST";
  els.hookTimeout.value = hook.timeoutMs != null ? String(hook.timeoutMs) : "5000";
  els.hookSecret.value = "";
  els.hookSecret.placeholder = hook.hasSecret
    ? "已保存签名密钥，留空沿用原值"
    : "可选；设置后附带 X-Agent-Board-Signature";
  if (els.hookClearSecretWrap) els.hookClearSecretWrap.hidden = !hook.hasSecret;
  if (els.hookClearSecret) els.hookClearSecret.checked = false;
  els.hookHeaders.value = formatHeadersText(hook.headers);
  els.hookTemplate.value = hook.bodyTemplate || "";
  writeEventChecks("webhook", hook.events);

  renderSummaryPill(data);
}

function collectDesknotifyPayload() {
  return {
    enabled: Boolean(els.deskEnabled.checked),
    url: els.deskUrl.value.trim(),
    timeoutMs: parseIntField(els.deskTimeout, "Desknotify 停留时间", 5000),
    icon: els.deskIcon.value.trim(),
    openTaskUrl: Boolean(els.deskOpenUrl.checked),
    events: readEventChecks("desknotify"),
  };
}

function collectWebhookPayload() {
  return {
    enabled: Boolean(els.hookEnabled.checked),
    url: els.hookUrl.value.trim(),
    method: els.hookMethod.value === "PUT" ? "PUT" : "POST",
    timeoutMs: parseIntField(els.hookTimeout, "Webhook 超时时间", 5000),
    secret: els.hookSecret.value.trim(),
    clearSecret: Boolean(els.hookClearSecret?.checked),
    headers: parseHeadersText(els.hookHeaders.value),
    bodyTemplate: els.hookTemplate.value.trim(),
    events: readEventChecks("webhook"),
  };
}

function collectFullPayload() {
  return {
    boardUrl: els.boardUrl.value.trim(),
    notifyOnFollowupIntermediate: Boolean(els.followupIntermediate.checked),
    desknotify: collectDesknotifyPayload(),
    webhook: collectWebhookPayload(),
  };
}

function renderDesknotifyHealthBadge(result) {
  if (!els.deskBadge) return;
  if (result.ok) {
    const parts = ["在线"];
    if (result.version) parts.push(`v${result.version}`);
    if (result.actions) parts.push("支持点击跳转");
    els.deskBadge.textContent = parts.join(" · ");
    els.deskBadge.className = "settings-badge";
    return;
  }
  els.deskBadge.textContent = "未连通";
  els.deskBadge.className = "settings-badge settings-badge-warn";
}

async function apiJson(url, options) {
  const res = await fetch(url, { cache: "no-store", ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

async function checkDesknotifyHealth({ silent = false } = {}) {
  if (!els.deskHealthBtn) return;
  els.deskHealthBtn.disabled = true;
  if (!silent) setStatusLine(els.deskStatus, "正在检测 Desknotify 服务…");
  try {
    const data = await apiJson("/api/settings/notifications/desknotify-health", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: els.deskUrl.value.trim() }),
    });
    renderDesknotifyHealthBadge(data);
    if (!silent) {
      if (data.ok) {
        const flags = [];
        if (data.version) flags.push(`v${data.version}`);
        if (data.desktopSession === false) flags.push("当前无桌面会话");
        if (data.actions) flags.push(`actions=${data.actions}`);
        setStatusLine(
          els.deskStatus,
          `连接正常（${data.latencyMs}ms${flags.length ? ` · ${flags.join("，")}` : ""}）`,
          true,
        );
      } else {
        setStatusLine(els.deskStatus, data.error || "Desknotify 不可达", false);
      }
    }
  } catch (err) {
    renderDesknotifyHealthBadge({ ok: false });
    if (!silent) {
      setStatusLine(els.deskStatus, err instanceof Error ? err.message : String(err), false);
    }
  } finally {
    els.deskHealthBtn.disabled = false;
  }
}

async function testChannel(channel) {
  const isDesk = channel === "desknotify";
  const btn = isDesk ? els.deskTestBtn : els.hookTestBtn;
  const statusEl = isDesk ? els.deskStatus : els.hookStatus;
  let config;
  try {
    config = isDesk
      ? { boardUrl: els.boardUrl.value.trim(), desknotify: collectDesknotifyPayload() }
      : { boardUrl: els.boardUrl.value.trim(), webhook: collectWebhookPayload() };
  } catch (err) {
    setStatusLine(statusEl, err instanceof Error ? err.message : String(err), false);
    return;
  }
  btn.disabled = true;
  setStatusLine(statusEl, isDesk ? "正在发送测试桌面通知…" : "正在发送测试 Webhook…");
  try {
    const data = await apiJson("/api/settings/notifications/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel, config }),
    });
    const suffix = typeof data.latencyMs === "number" ? `（${data.latencyMs}ms）` : "";
    setStatusLine(statusEl, `${data.detail}${suffix}`, Boolean(data.ok));
    if (isDesk && data.ok) {
      void checkDesknotifyHealth({ silent: true });
    }
  } catch (err) {
    setStatusLine(statusEl, err instanceof Error ? err.message : String(err), false);
  } finally {
    btn.disabled = false;
  }
}

async function saveNotifications() {
  let payload;
  try {
    payload = collectFullPayload();
  } catch (err) {
    setStatusLine(els.saveStatus, err instanceof Error ? err.message : String(err), false);
    return;
  }
  els.saveBtn.disabled = true;
  setStatusLine(els.saveStatus, "保存中…");
  try {
    const saved = await apiJson("/api/settings/notifications", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    renderNotificationSettings(saved);
    setStatusLine(els.saveStatus, "通知配置已保存并立即生效。", true);
  } catch (err) {
    setStatusLine(els.saveStatus, err instanceof Error ? err.message : String(err), false);
  } finally {
    els.saveBtn.disabled = false;
  }
}

async function initNotificationSettings() {
  if (!els.section) return;

  els.saveBtn?.addEventListener("click", () => void saveNotifications());
  els.deskHealthBtn?.addEventListener("click", () => void checkDesknotifyHealth({ silent: false }));
  els.deskTestBtn?.addEventListener("click", () => void testChannel("desknotify"));
  els.hookTestBtn?.addEventListener("click", () => void testChannel("webhook"));

  els.section.addEventListener("keydown", (event) => {
    // Keep Enter inside notification inputs from submitting the outer Agent settings form.
    if (event.key !== "Enter" || event.target.tagName !== "INPUT") return;
    event.preventDefault();
    if (!els.saveBtn.disabled) void saveNotifications();
  });

  for (const btn of els.section.querySelectorAll("[data-webhook-preset]")) {
    btn.addEventListener("click", () => {
      const key = btn.dataset.webhookPreset;
      if (!(key in WEBHOOK_PRESETS)) return;
      els.hookTemplate.value = WEBHOOK_PRESETS[key];
      setStatusLine(
        els.hookStatus,
        key === "default" ? "已切回默认结构化 JSON（留空即生效）。" : `已填入 ${btn.textContent.trim()} 模板，可按需微调后测试并保存。`,
      );
    });
  }

  try {
    const data = await apiJson("/api/settings/notifications");
    renderNotificationSettings(data);
    void checkDesknotifyHealth({ silent: true });
  } catch (err) {
    setStatusLine(
      els.saveStatus,
      `加载通知配置失败：${err instanceof Error ? err.message : String(err)}`,
      false,
    );
  }
}

void initNotificationSettings();
