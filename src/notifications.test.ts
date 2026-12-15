import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  clearHandlesForTests,
  createDraft,
  enqueueFollowup,
  startTask,
  stopTask,
} from "./manager.js";
import { safeUrlForLog, sendNotificationHttp } from "./notificationHttp.js";
import {
  REDACTED_HEADER_VALUE,
  buildTaskNotificationPayload,
  checkDesknotifyHealth,
  defaultNotificationSettings,
  deliverToDesknotify,
  deliverToWebhook,
  getNotificationSettingsView,
  notifyTaskTransition,
  parseNotificationSettings,
  redactNotificationSettings,
  renderWebhookBody,
  resolveDesknotifyUrls,
  saveNotificationSettings,
  sendTestNotification,
  setNotificationDepsForTests,
  signWebhookPayload,
} from "./notifications.js";
import { runners } from "./runners/index.js";
import type { Runner } from "./runners/types.js";
import { app } from "./server.js";
import { disableMemoryStoreForTests, enableMemoryStoreForTests } from "./store.js";
import type { Task } from "./types.js";

function sampleTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-abc",
    title: "修复\n登录\t校验 \"引号\" Bug",
    kind: "claude",
    workspaceId: "ws-1",
    cwd: "/tmp/demo",
    prompt: "fix login",
    iteration: 2,
    status: "succeeded",
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:01:00.000Z",
    summary: "已修复登录校验并通过单测",
    exitCode: 0,
    ...overrides,
  };
}

function startLocalServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        handler(req, Buffer.concat(chunks).toString("utf8"), res);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

describe("notifications core validation & redaction", () => {
  afterEach(() => {
    setNotificationDepsForTests({
      transport: null,
      metaUpsert: null,
      settings: null,
      defaultBoardUrl: null,
    });
  });

  it("normalizes desknotify endpoints across base and explicit paths", () => {
    assert.deepEqual(resolveDesknotifyUrls("http://127.0.0.1:8787"), {
      notifyUrl: "http://127.0.0.1:8787/notify",
      healthUrl: "http://127.0.0.1:8787/health",
    });
    assert.deepEqual(resolveDesknotifyUrls("http://127.0.0.1:8787/"), {
      notifyUrl: "http://127.0.0.1:8787/notify",
      healthUrl: "http://127.0.0.1:8787/health",
    });
    assert.deepEqual(resolveDesknotifyUrls("http://127.0.0.1:8787/notify"), {
      notifyUrl: "http://127.0.0.1:8787/notify",
      healthUrl: "http://127.0.0.1:8787/health",
    });
    assert.deepEqual(resolveDesknotifyUrls("http://127.0.0.1:8787/v1/notifications"), {
      notifyUrl: "http://127.0.0.1:8787/v1/notifications",
      healthUrl: "http://127.0.0.1:8787/health",
    });
    assert.deepEqual(resolveDesknotifyUrls("http://127.0.0.1:8787/proxy/notify"), {
      notifyUrl: "http://127.0.0.1:8787/proxy/notify",
      healthUrl: "http://127.0.0.1:8787/proxy/health",
    });
  });

  it("rejects invalid URLs, ranges, headers, and templates", () => {
    assert.throws(
      () => parseNotificationSettings({ desknotify: { enabled: true, url: "ftp://127.0.0.1:8787" } }),
      /http 或 https/,
    );
    assert.throws(
      () => parseNotificationSettings({ desknotify: { enabled: true, url: "http://u:p@127.0.0.1:8787" } }),
      /用户名或密码/,
    );
    assert.throws(
      () => parseNotificationSettings({ desknotify: { timeoutMs: -2 } }),
      /-1 到 600000/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { enabled: true, url: "" } }),
      /不能为空/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { method: "DELETE" } }),
      /POST 或 PUT/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { timeoutMs: 200 } }),
      /500 到 30000/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { headers: { Host: "evil.test" } } }),
      /不允许覆盖/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { headers: { "Bad Header": "1" } } }),
      /非法请求头名称/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { bodyTemplate: "{not json" } }),
      /合法的 JSON/,
    );
    assert.throws(
      () => parseNotificationSettings({ webhook: { events: { unknown: true } } }),
      /未知的通知事件/,
    );
  });

  it("redacts webhook secret & sensitive headers and preserves them across saves", () => {
    const first = parseNotificationSettings({
      webhook: {
        enabled: true,
        url: "https://hooks.example.com/notify?token=abc",
        secret: "my-super-secret",
        headers: {
          Authorization: "Bearer real-token-123",
          "X-App": "agent-board",
        },
      },
    });

    const view = redactNotificationSettings(first);
    assert.equal(view.webhook.hasSecret, true);
    assert.equal("secret" in view.webhook, false);
    assert.equal(view.webhook.headers.Authorization, REDACTED_HEADER_VALUE);
    assert.equal(view.webhook.headers["X-App"], "agent-board");
    assert.equal(JSON.stringify(view).includes("my-super-secret"), false);
    assert.equal(JSON.stringify(view).includes("real-token-123"), false);

    // Omitting secret & keeping redacted header placeholder preserves real credentials.
    const second = parseNotificationSettings(
      {
        webhook: {
          enabled: true,
          url: "https://hooks.example.com/notify?token=abc",
          secret: "",
          headers: {
            Authorization: REDACTED_HEADER_VALUE,
            "X-App": "updated",
          },
        },
      },
      first,
    );
    assert.equal(second.webhook.secret, "my-super-secret");
    assert.equal(second.webhook.headers.Authorization, "Bearer real-token-123");
    assert.equal(second.webhook.headers["X-App"], "updated");

    // Explicit clearSecret wipes secret.
    const third = parseNotificationSettings({ webhook: { clearSecret: true } }, second);
    assert.equal(third.webhook.secret, "");

    // Unknown header using placeholder is rejected.
    assert.throws(
      () => parseNotificationSettings({ webhook: { headers: { "X-New-Token": REDACTED_HEADER_VALUE } } }, third),
      /隐藏占位符/,
    );
  });

  it("renders JSON webhook templates safely with quotes, backslashes, and newlines", () => {
    const cfg = defaultNotificationSettings();
    const task = sampleTask({
      title: 'Fix "quoted" \\ path\nline2',
      error: 'Error:\n"bad"\tvalue',
      status: "failed",
    });
    const payload = buildTaskNotificationPayload(task, "failed", cfg, "my-space");
    const template = JSON.stringify({
      msg_type: "text",
      content: {
        text: "{{title}}\n{{body}}\n{{url}} · {{unknown.var}}",
      },
    });
    const rendered = renderWebhookBody(template, payload);
    const parsed = JSON.parse(rendered) as { msg_type: string; content: { text: string } };
    assert.equal(parsed.msg_type, "text");
    assert.match(parsed.content.text, /Fix "quoted" \\ path line2/);
    assert.match(parsed.content.text, /http:\/\/127\.0\.0\.1:8791\/\?task=task-abc/);
    assert.match(parsed.content.text, /\{\{unknown\.var\}\}/);
  });

  it("strips credentials and query strings in safeUrlForLog", () => {
    assert.equal(
      safeUrlForLog("https://user:pass@hooks.example.com/hook?secret=123"),
      "https://hooks.example.com/hook",
    );
  });
});

describe("notifications real HTTP delivery", () => {
  afterEach(() => {
    setNotificationDepsForTests({
      transport: null,
      metaUpsert: null,
      settings: null,
      defaultBoardUrl: null,
    });
  });

  it("sends Desknotify requests with Content-Length and sanitized title", async () => {
    const received: Array<{ path: string; method: string; contentLength: string | undefined; body: string }> = [];
    const srv = await startLocalServer((req, body, res) => {
      received.push({
        path: req.url || "",
        method: req.method || "",
        contentLength: req.headers["content-length"],
        body,
      });
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          status: "ok",
          service: "desknotify",
          version: "0.4.4",
          desktop_session: true,
          notify_send: true,
          actions: "dbus",
        }));
        return;
      }
      if (req.url === "/notify") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, delivered: true, backend: "dbus", detail: "shown" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const health = await checkDesknotifyHealth(srv.baseUrl);
      assert.equal(health.ok, true);
      assert.equal(health.version, "0.4.4");
      assert.equal(health.actions, "dbus");

      const cfg = parseNotificationSettings({
        boardUrl: "http://127.0.0.1:8791",
        desknotify: {
          enabled: true,
          url: srv.baseUrl,
          timeoutMs: 6000,
          icon: "dialog-information",
          openTaskUrl: true,
        },
      });
      const payload = buildTaskNotificationPayload(sampleTask(), "succeeded", cfg, "demo-ws");
      const res = await deliverToDesknotify(cfg.desknotify, payload);
      assert.equal(res.ok, true);
      assert.equal(res.delivered, true);
      assert.equal(res.backend, "dbus");

      const postReq = received.find((r) => r.path === "/notify");
      assert.ok(postReq);
      assert.equal(postReq.method, "POST");
      assert.equal(Number(postReq.contentLength), Buffer.byteLength(postReq.body, "utf8"));
      const parsedBody = JSON.parse(postReq.body) as Record<string, unknown>;
      assert.equal(typeof parsedBody.title, "string");
      assert.equal(/[\u0000-\u001f\u007f]/.test(String(parsedBody.title)), false);
      assert.equal(parsedBody.urgency, "normal");
      assert.equal(parsedBody.timeout_ms, 6000);
      assert.equal(parsedBody.icon, "dialog-information");
      assert.equal(parsedBody.url, "http://127.0.0.1:8791/?task=task-abc");
    } finally {
      await srv.close();
    }
  });

  it("sends Webhook requests with HMAC signature, custom headers, and error/timeout reporting", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenBody = "";
    let seenMethod = "";

    const srv = await startLocalServer((req, body, res) => {
      if (req.url === "/ok") {
        seenHeaders = req.headers;
        seenBody = body;
        seenMethod = req.method || "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      if (req.url === "/fail") {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("upstream boom");
        return;
      }
      if (req.url === "/slow") {
        setTimeout(() => {
          res.writeHead(200);
          res.end("late");
        }, 1200);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const cfg = parseNotificationSettings({
        webhook: {
          enabled: true,
          url: `${srv.baseUrl}/ok`,
          method: "PUT",
          timeoutMs: 2000,
          secret: "hook-secret",
          headers: {
            Authorization: "Bearer tok",
            "X-Env": "dev",
          },
          bodyTemplate: JSON.stringify({ title: "{{title}}", status: "{{status}}", ws: "{{task.workspaceName}}" }),
        },
      });
      const payload = buildTaskNotificationPayload(sampleTask({ status: "failed", error: "compile err" }), "failed", cfg, "backend");
      const okRes = await deliverToWebhook(cfg.webhook, payload);
      assert.equal(okRes.ok, true);
      assert.equal(seenMethod, "PUT");
      assert.equal(seenHeaders.authorization, "Bearer tok");
      assert.equal(seenHeaders["x-env"], "dev");
      assert.equal(seenHeaders["x-agent-board-event"], "task.failed");
      const expectedSig = `sha256=${createHmac("sha256", "hook-secret").update(seenBody, "utf8").digest("hex")}`;
      assert.equal(seenHeaders["x-agent-board-signature"], expectedSig);
      assert.equal(signWebhookPayload("hook-secret", seenBody), expectedSig);
      const parsed = JSON.parse(seenBody) as Record<string, string>;
      assert.equal(parsed.status, "failed");
      assert.equal(parsed.ws, "backend");

      const failRes = await deliverToWebhook({ ...cfg.webhook, url: `${srv.baseUrl}/fail` }, payload);
      assert.equal(failRes.ok, false);
      assert.equal(failRes.statusCode, 500);
      assert.match(failRes.detail, /upstream boom/);

      const slowRes = await deliverToWebhook({ ...cfg.webhook, url: `${srv.baseUrl}/slow`, timeoutMs: 500 }, payload);
      assert.equal(slowRes.ok, false);
      assert.match(slowRes.detail, /timed out/);
    } finally {
      await srv.close();
    }
  });
});

describe("notifications manager lifecycle & HTTP API", () => {
  let workspaceId = "";
  const originalPi = runners.pi;

  beforeEach(() => {
    workspaceId = enableMemoryStoreForTests();
    clearHandlesForTests();
    setNotificationDepsForTests({
      metaUpsert: async () => undefined,
      settings: defaultNotificationSettings(),
    });
  });

  afterEach(() => {
    clearHandlesForTests();
    runners.pi = originalPi;
    setNotificationDepsForTests({
      transport: null,
      metaUpsert: null,
      settings: null,
      defaultBoardUrl: null,
    });
    disableMemoryStoreForTests();
  });

  it("dispatches notifications on task status transitions and respects followup suppression", async () => {
    const sent: Array<{ url: string; body: string }> = [];
    setNotificationDepsForTests({
      transport: async (req) => {
        sent.push({ url: req.url, body: req.body || "" });
        return { statusCode: 200, body: '{"ok":true,"delivered":true,"backend":"dbus","detail":"shown"}' };
      },
      settings: parseNotificationSettings({
        notifyOnFollowupIntermediate: false,
        desknotify: {
          enabled: true,
          url: "http://127.0.0.1:8787",
          events: { succeeded: true, failed: true, blocked: true, stopped: false },
        },
        webhook: {
          enabled: true,
          url: "https://hooks.example.com/events",
          events: { succeeded: true, failed: true, blocked: false, stopped: true },
        },
      }),
    });

    let emitStatus: (p: Partial<Task>) => void = () => {
      throw new Error("runner not started");
    };
    const mockRunner: Runner = {
      start: (_task, cb) => {
        emitStatus = cb.onStatus;
        cb.onStatus({ status: "running" });
        return { stop() {} };
      },
    };
    runners.pi = mockRunner;

    const draft = await createDraft({ kind: "pi", workspaceId, title: "跑单测", prompt: "run tests" });
    await startTask(draft.id);
    // Queue a followup before round 1 succeeds: intermediate notification should be skipped.
    await enqueueFollowup(draft.id, "第二轮");
    emitStatus({ status: "succeeded", summary: "round 1 ok" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 0);

    // Now round 2 succeeds with no more followups: both desknotify and webhook fire.
    emitStatus({ status: "succeeded", summary: "round 2 done" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 2);
    assert.ok(sent.some((s) => s.url === "http://127.0.0.1:8787/notify"));
    assert.ok(sent.some((s) => s.url === "https://hooks.example.com/events"));

    // Blocked fires only desknotify (webhook blocked=false).
    const draft2 = await createDraft({ kind: "pi", workspaceId, title: "需确认", prompt: "ask user" });
    await startTask(draft2.id);
    sent.length = 0;
    emitStatus({ status: "blocked", summary: "need approval" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, "http://127.0.0.1:8787/notify");

    // Manual stop fires only webhook (desknotify stopped=false, webhook stopped=true).
    sent.length = 0;
    await stopTask(draft2.id);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, "https://hooks.example.com/events");

    // When notifyOnFollowupIntermediate=true, intermediate round succeeds DO notify.
    await saveNotificationSettings({ notifyOnFollowupIntermediate: true });
    const draft3 = await createDraft({ kind: "pi", workspaceId, title: "多轮通知", prompt: "round 1" });
    await startTask(draft3.id);
    await enqueueFollowup(draft3.id, "round 2");
    sent.length = 0;
    emitStatus({ status: "succeeded", summary: "intermediate done" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent.length, 2);
  });

  it("rejects malformed notification HTTP API payloads with 400", async () => {
    const badPut = await app.request("/api/settings/notifications", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ webhook: { enabled: true, url: "not-a-url" } }),
    });
    assert.equal(badPut.status, 400);

    const badHealth = await app.request("/api/settings/notifications/desknotify-health", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: 123 }),
    });
    assert.equal(badHealth.status, 400);

    const badTest = await app.request("/api/settings/notifications/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "email" }),
    });
    assert.equal(badTest.status, 400);
  });

  it("serves GET/PUT/health/test notification API routes with secret redaction", async () => {
    const requests: Array<{ url: string; headers?: Record<string, string> }> = [];
    setNotificationDepsForTests({
      transport: async (req) => {
        requests.push({ url: req.url, headers: req.headers });
        if (req.url.endsWith("/health")) {
          return {
            statusCode: 200,
            body: JSON.stringify({ status: "ok", service: "desknotify", version: "0.4.4", actions: "dbus" }),
          };
        }
        return { statusCode: 200, body: '{"ok":true,"delivered":true,"backend":"dbus","detail":"shown"}' };
      },
    });

    const putRes = await app.request("/api/settings/notifications", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        boardUrl: "http://127.0.0.1:8791",
        desknotify: { enabled: true, url: "http://127.0.0.1:8787" },
        webhook: {
          enabled: true,
          url: "https://hooks.example.com/notify",
          secret: "top-secret",
          headers: { Authorization: "Bearer secret-jwt" },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const saved = (await putRes.json()) as Record<string, unknown>;
    assert.equal(JSON.stringify(saved).includes("top-secret"), false);
    assert.equal(JSON.stringify(saved).includes("secret-jwt"), false);

    const getRes = await app.request("/api/settings/notifications");
    assert.equal(getRes.status, 200);
    const fetched = (await getRes.json()) as { webhook: { hasSecret: boolean; headers: Record<string, string> } };
    assert.equal(fetched.webhook.hasSecret, true);
    assert.equal(fetched.webhook.headers.Authorization, REDACTED_HEADER_VALUE);

    const healthRes = await app.request("/api/settings/notifications/desknotify-health", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1:8787" }),
    });
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; version: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, "0.4.4");

    // Testing webhook with redacted header placeholder inherits real Authorization header.
    const testRes = await app.request("/api/settings/notifications/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel: "webhook",
        config: {
          webhook: {
            enabled: true,
            url: "https://hooks.example.com/notify",
            headers: { Authorization: REDACTED_HEADER_VALUE },
          },
        },
      }),
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as { ok: boolean };
    assert.equal(testJson.ok, true);
    const hookReq = requests.find((r) => r.url === "https://hooks.example.com/notify");
    assert.equal(hookReq?.headers?.Authorization, "Bearer secret-jwt");
    assert.ok(hookReq?.headers?.["X-Agent-Board-Signature"]?.startsWith("sha256="));

    // Direct helper smoke check
    const savedView = getNotificationSettingsView();
    assert.equal(savedView.desknotify.enabled, true);
    const directRes = await sendTestNotification({ channel: "desknotify" });
    assert.equal(directRes.ok, true);
    const skipped = await notifyTaskTransition(sampleTask({ status: "running" }));
    assert.deepEqual(skipped, []);
    await saveNotificationSettings({ desknotify: { enabled: false }, webhook: { enabled: false } });
    assert.equal(getNotificationSettingsView().desknotify.enabled, false);
    assert.equal(typeof sendNotificationHttp, "function");
  });
});
