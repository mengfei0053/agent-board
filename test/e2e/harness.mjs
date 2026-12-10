/**
 * Shared mock API + static server + puppeteer helpers for agent-board e2e.
 * No Postgres / production DB.
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const webRoot = join(root, "web");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export function json(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

export async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function serveStatic(req, res, urlPath) {
  let rel = urlPath === "/" ? "/index.html" : urlPath;
  if (rel === "/settings") rel = "/settings.html";
  if (rel === "/docs") rel = "/docs.html";
  if (/^\/workspaces\/[^/]+\/settings\/?$/.test(rel)) {
    rel = "/workspace-settings.html";
  }
  const abs = join(webRoot, rel.replace(/^\//, ""));
  if (!abs.startsWith(webRoot) || !existsSync(abs)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const data = readFileSync(abs);
  res.writeHead(200, { "content-type": MIME[extname(abs)] || "application/octet-stream" });
  res.end(data);
}

/** @typedef {{ id: string, name: string, path: string, createdAt: string, updatedAt: string, settings?: object }} Workspace */
/** @typedef {{ id: string, title: string, kind: string, cwd: string, workspaceId: string, prompt: string, model?: string, iteration: number, status: string, createdAt: string, updatedAt: string, prompts?: object[], followups?: { id: string, prompt: string }[], summary?: string, lastEvent?: string, endedAt?: string }} Task */

/**
 * In-memory board state for mock API.
 * @returns {{
 *   workspaces: Map<string, Workspace>,
 *   tasks: Map<string, Task>,
 *   defaultWorkspaceId: string,
 *   taskSeq: number,
 * }}
 */
export function createState(seed = {}) {
  const now = "2026-01-01T00:00:00.000Z";
  const wsDefault = seed.wsDefault || {
    id: "ws_default",
    name: "默认工作区",
    path: "/tmp/agent-board-default",
    createdAt: now,
    updatedAt: now,
  };
  const wsExtra = seed.wsExtra || {
    id: "ws_extra",
    name: "可删工作区",
    path: "/tmp/agent-board-extra",
    createdAt: "2026-01-01T00:01:00.000Z",
    updatedAt: "2026-01-01T00:01:00.000Z",
  };
  const workspaces = new Map([
    [wsDefault.id, { ...wsDefault }],
    [wsExtra.id, { ...wsExtra }],
  ]);
  /** @type {Map<string, Task>} */
  const tasks = new Map();
  for (const t of seed.tasks || []) tasks.set(t.id, { ...t });
  const settings = seed.settings || {
    cliPaths: {
      pi: { default: "pi", override: "", resolved: "/usr/bin/pi", label: "pi" },
      claude: { default: "claude", override: "", resolved: "", label: "Claude" },
      agent: { default: "agent", override: "", resolved: "", label: "Cursor" },
      devin: { default: "devin", override: "", resolved: "", label: "Devin" },
      codex: { default: "codex", override: "", resolved: "", label: "Codex" },
    },
    proxyEnv: {
      pi: {},
      claude: {},
      agent: {},
      devin: {},
      codex: {},
    },
    processEnv: {
      pi: {},
      claude: {},
      agent: {},
      devin: {},
      codex: {},
    },
    quickPrompts: seed.quickPrompts || [
      { id: "qp_demo", label: "总结一下", content: "请用三句话总结当前进度" },
    ],
    codexSandbox: true,
    agentDefaults: seed.agentDefaults || {
      pi: { model: "", thinkingEffort: "" },
      claude: { model: "", thinkingEffort: "" },
      cursor: { model: "", thinkingEffort: "" },
      devin: { model: "", thinkingEffort: "" },
      codex: { model: "", thinkingEffort: "" },
      kimi: { model: "", thinkingEffort: "" },
    },
  };
  /** @type {{ name: string, url: string, originalName?: string }[]} */
  const uploads = [];
  const agentModels = seed.agentModels || {
    pi: [
      { model: "wb/cn:deepseek-v4.1-flash", thinkingEfforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
      { model: "wb/cn:glm-5.3", thinkingEfforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
      { model: "api/claude-haiku-4-5", thinkingEfforts: [] },
    ],
    claude: [
      { model: "sonnet", thinkingEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { model: "opus", thinkingEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { model: "haiku", thinkingEfforts: ["low", "medium", "high", "xhigh", "max"] },
    ],
    cursor: [
      { model: "grok-4.7-high-fast", thinkingEfforts: ["high"] },
      { model: "composer-2.5", thinkingEfforts: [] },
    ],
    devin: [
      { model: "swe-2-high", thinkingEfforts: ["high"] },
      { model: "swe-2-medium", thinkingEfforts: ["medium"] },
    ],
    codex: [
      { model: "gpt-6.1-terra", thinkingEfforts: ["low", "medium", "high", "xhigh", "max"] },
      { model: "gpt-6.1-sol", thinkingEfforts: ["low", "medium", "high", "xhigh", "max"] },
    ],
  };
  return {
    workspaces,
    tasks,
    defaultWorkspaceId: seed.defaultWorkspaceId || wsDefault.id,
    taskSeq: seed.taskSeq || 1,
    settings,
    uploads,
    modelHistory: { pi: [], claude: [], cursor: [], devin: [], codex: [] },
    agentModels,
  };
}

/**
 * @param {ReturnType<typeof createState>} state
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, u: URL) => boolean | Promise<boolean>} [extra]
 */
export function createMockServer(state, extra) {
  return http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const { pathname } = u;

    if (extra) {
      const handled = await extra(req, res, u);
      if (handled) return;
    }

    if (pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const hello = {
        type: "hello",
        tasks: [...state.tasks.values()],
        workspaces: [...state.workspaces.values()],
      };
      res.write(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`);
      const iv = setInterval(() => {
        res.write(`: ping\n\n`);
      }, 15000);
      req.on("close", () => clearInterval(iv));
      return;
    }

    if (pathname === "/api/workspaces" && req.method === "GET") {
      return json(res, 200, {
        workspaces: [...state.workspaces.values()],
        defaultWorkspaceId: state.defaultWorkspaceId,
      });
    }

    if (pathname === "/api/workspaces" && req.method === "POST") {
      const body = await readBody(req);
      const id = `ws_${Date.now()}`;
      const now = new Date().toISOString();
      const ws = {
        id,
        name: String(body.name || "").trim() || "未命名",
        path: String(body.path || "").trim() || "/tmp/new",
        createdAt: now,
        updatedAt: now,
      };
      state.workspaces.set(id, ws);
      return json(res, 201, { workspace: ws });
    }

    if (pathname === "/api/workspaces/reorder" && req.method === "POST") {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const current = [...state.workspaces.values()];
      const seen = new Set();
      const ordered = [];
      for (const id of ids) {
        if (seen.has(id) || !state.workspaces.has(id)) continue;
        seen.add(id);
        ordered.push(state.workspaces.get(id));
      }
      for (const ws of current) {
        if (!seen.has(ws.id)) {
          seen.add(ws.id);
          ordered.push(ws);
        }
      }
      state.workspaces.clear();
      ordered.forEach((ws, idx) => {
        ws.sortOrder = idx;
        state.workspaces.set(ws.id, ws);
      });
      return json(res, 200, {
        workspaces: [...state.workspaces.values()],
        defaultWorkspaceId: state.defaultWorkspaceId,
      });
    }

    const wsOne = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
    if (wsOne) {
      const id = decodeURIComponent(wsOne[1]);
      const cur = state.workspaces.get(id);
      if (req.method === "GET") {
        if (!cur) return json(res, 404, { error: "not found" });
        return json(res, 200, { workspace: cur, defaultWorkspaceId: state.defaultWorkspaceId });
      }
      if (req.method === "PATCH") {
        if (!cur) return json(res, 404, { error: "not found" });
        const body = await readBody(req);
        if (typeof body.name === "string" && body.name.trim()) cur.name = body.name.trim();
        if (typeof body.path === "string" && body.path.trim()) cur.path = body.path.trim();
        if ("settings" in body) {
          const s = body.settings || {};
          const next = {};
          if (typeof s.systemPrompt === "string" && s.systemPrompt.trim()) {
            next.systemPrompt = s.systemPrompt.trim();
          }
          const skills = Array.isArray(s.skills)
            ? s.skills.map(String).map((x) => x.trim()).filter(Boolean)
            : [];
          if (skills.length) next.skills = skills;
          if (typeof s.mcp === "string" && s.mcp.trim()) next.mcp = s.mcp.trim();
          if (s.gitStatusEnabled === false) next.gitStatusEnabled = false;
          cur.settings = Object.keys(next).length ? next : undefined;
        }
        cur.updatedAt = new Date().toISOString();
        return json(res, 200, { workspace: cur });
      }
      if (req.method === "DELETE") {
        if (!cur) return json(res, 404, { error: "not found" });
        if (id === state.defaultWorkspaceId) {
          return json(res, 400, { error: "cannot delete the default workspace" });
        }
        for (const t of state.tasks.values()) {
          if (t.workspaceId === id) {
            return json(res, 400, {
              error: "workspace still has tasks; move or delete them first",
            });
          }
        }
        state.workspaces.delete(id);
        return json(res, 200, { deleted: [id] });
      }
    }

    const skillsRoute = /^\/api\/agents\/(\w+)\/skills$/.exec(pathname);
    if (skillsRoute && req.method === "GET") {
      return json(res, 200, { skills: [`${skillsRoute[1]}-review`] });
    }
    if ((pathname === "/api/agent-models" || pathname === "/api/models") && req.method === "GET") {
      const kind = u.searchParams.get("kind") || "";
      if (kind && state.agentModels[kind]) {
        const filtered = { pi: [], claude: [], cursor: [], devin: [], codex: [] };
        filtered[kind] = state.agentModels[kind];
        return json(res, 200, { models: filtered });
      }
      return json(res, 200, { models: state.agentModels });
    }

    if (pathname === "/api/model-history" && req.method === "GET") {
      return json(res, 200, { history: state.modelHistory });
    }

    if (pathname === "/api/model-history/import" && req.method === "POST") {
      const body = await readBody(req);
      for (const [kind, models] of Object.entries(body.history || {})) {
        const history = state.modelHistory[kind];
        if (history && Array.isArray(models)) {
          state.modelHistory[kind] = [...history, ...models.filter((m) => !history.includes(m))].slice(0, 20);
        }
      }
      return json(res, 200, { history: state.modelHistory });
    }

    if (pathname === "/api/tasks" && req.method === "GET") {
      const workspaceId = u.searchParams.get("workspaceId") || undefined;
      let list = [...state.tasks.values()];
      if (workspaceId) list = list.filter((t) => t.workspaceId === workspaceId);
      return json(res, 200, { tasks: list, workspaceId: workspaceId || null });
    }

    if (pathname === "/api/tasks" && req.method === "POST") {
      const body = await readBody(req);
      const wsId = String(body.workspaceId || state.defaultWorkspaceId);
      const ws = state.workspaces.get(wsId);
      if (!ws) return json(res, 400, { error: `workspace not found: ${wsId}` });
      if (!body.prompt?.trim()) return json(res, 400, { error: "prompt required" });
      const id = `task_e2e_${state.taskSeq++}`;
      const createdAt = new Date().toISOString();
      const plain = String(body.prompt).trim();
      /** @type {Task} */
      let task = {
        id,
        title: (body.title && String(body.title).trim()) || plain.slice(0, 48) || "task",
        kind: body.kind || "pi",
        cwd: ws.path,
        workspaceId: wsId,
        prompt: plain,
        model: (body.model && String(body.model).trim()) || "mock-model",
        thinkingEffort: (body.thinkingEffort && String(body.thinkingEffort).trim()) || undefined,
        iteration: 1,
        status: "draft",
        createdAt,
        updatedAt: createdAt,
        prompts: [{ iteration: 1, prompt: plain, at: createdAt }],
      };
      if (body.useGitWorktree === true) {
        if (!ws.gitWorktreeEligible) {
          return json(res, 400, { error: "cwd is not a git work tree root" });
        }
        const wtPath = `${ws.path}/.agent-board/worktrees/${id}`;
        task = {
          ...task,
          cwd: wtPath,
          worktree: {
            path: wtPath,
            branch: `agent-board/${id}`,
            baseHead: "abc123",
            owned: true,
          },
        };
      }
      if (body.start) {
        task = {
          ...task,
          status: "queued",
          summary: "starting",
          lastEvent: "start",
          updatedAt: new Date().toISOString(),
        };
      }
      state.tasks.set(id, task);
      const model = typeof body.model === "string" ? body.model.trim() : "";
      if (model) {
        const history = state.modelHistory[task.kind] || [];
        state.modelHistory[task.kind] = [model, ...history.filter((m) => m !== model)].slice(0, 20);
      }
      return json(res, 201, { task });
    }

    const taskOne = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskOne && req.method === "GET") {
      const id = decodeURIComponent(taskOne[1]);
      const task = state.tasks.get(id);
      if (!task) return json(res, 404, { error: "not found" });
      return json(res, 200, { task, logLineCount: 0, log: [] });
    }

    if (taskOne && req.method === "PATCH") {
      const id = decodeURIComponent(taskOne[1]);
      const task = state.tasks.get(id);
      if (!task) return json(res, 404, { error: "not found" });
      const body = await readBody(req);
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) return json(res, 400, { error: "title required" });
      if (title.length > 200) return json(res, 413, { error: "title exceeds 200 characters" });
      task.title = title;
      task.updatedAt = new Date().toISOString();
      return json(res, 200, { task });
    }

    const taskMove = pathname.match(/^\/api\/tasks\/([^/]+)\/move$/);
    if (taskMove && req.method === "POST") {
      const id = decodeURIComponent(taskMove[1]);
      const t = state.tasks.get(id);
      if (!t) return json(res, 404, { error: "not found" });
      const body = await readBody(req);
      const lane = body.lane;
      const now = new Date().toISOString();
      if (lane === "todo" || lane === "running") {
        if (["queued", "running", "blocked"].includes(t.status)) {
          return json(res, 200, { task: t });
        }
        Object.assign(t, {
          status: lane === "running" ? "running" : "queued",
          summary: "starting",
          lastEvent: "start",
          updatedAt: now,
        });
        return json(res, 200, { task: t });
      }
      if (lane === "draft") {
        Object.assign(t, {
          status: "draft",
          summary: "moved to draft",
          lastEvent: "move_draft",
          updatedAt: now,
        });
        return json(res, 200, { task: t });
      }
      if (lane === "archived") {
        const prior =
          t.status === "succeeded" || t.status === "failed" || t.status === "stopped"
            ? t.status
            : "stopped";
        Object.assign(t, {
          status: "archived",
          endedAt: t.endedAt || now,
          summary: t.summary ?? "archived",
          lastEvent: `archive:${prior}`,
          updatedAt: now,
        });
        return json(res, 200, { task: t });
      }
      // done
      if (["succeeded", "failed", "stopped"].includes(t.status)) {
        return json(res, 200, { task: t });
      }
      if (t.status === "draft") {
        Object.assign(t, {
          status: "stopped",
          endedAt: now,
          summary: "moved to done without running",
          lastEvent: "move_done",
          updatedAt: now,
        });
        return json(res, 200, { task: t });
      }
      Object.assign(t, {
        status: "stopped",
        endedAt: now,
        summary: "stopped",
        lastEvent: "stop",
        updatedAt: now,
      });
      return json(res, 200, { task: t });
    }

    if (pathname === "/api/tasks/batch-delete" && req.method === "POST") {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === "string") : [];
      if (!ids.length) return json(res, 400, { error: "ids required" });
      const deleted = [];
      const skipped = [];
      for (const id of [...new Set(ids)]) {
        const t = state.tasks.get(id);
        if (!t) continue;
        if (t.status === "queued" || t.status === "running") {
          skipped.push({
            id,
            status: t.status,
            reason: "Todo/进行中的任务不可删除，请先停止或等其结束",
          });
          continue;
        }
        state.tasks.delete(id);
        deleted.push(id);
      }
      if (!deleted.length && skipped.length) {
        return json(res, 400, { error: "没有可删除的任务", deleted, skipped });
      }
      return json(res, 200, { deleted, skipped, stopped: [] });
    }

    if (pathname === "/api/settings" && req.method === "GET") {
      return json(res, 200, state.settings);
    }

    if (pathname === "/api/settings" && req.method === "PUT") {
      const body = await readBody(req);
      if (body.clear) {
        for (const k of Object.keys(state.settings.cliPaths || {})) {
          state.settings.cliPaths[k].override = "";
        }
        state.settings.proxyEnv = {
          pi: {},
          claude: {},
          agent: {},
          devin: {},
          codex: {},
        };
        state.settings.piProviderProxy = {};
        state.settings.processEnv = {
          pi: {},
          claude: {},
          agent: {},
          devin: {},
          codex: {},
        };
        state.settings.quickPrompts = [];
        state.settings.codexSandbox = true;
        state.settings.agentDefaults = {
          pi: { model: "", thinkingEffort: "" },
          claude: { model: "", thinkingEffort: "" },
          cursor: { model: "", thinkingEffort: "" },
          devin: { model: "", thinkingEffort: "" },
          codex: { model: "", thinkingEffort: "" },
          kimi: { model: "", thinkingEffort: "" },
        };
        return json(res, 200, state.settings);
      }
      if (body.cliPaths && typeof body.cliPaths === "object") {
        for (const [k, v] of Object.entries(body.cliPaths)) {
          if (!state.settings.cliPaths[k]) {
            state.settings.cliPaths[k] = { default: k, override: "", resolved: "", label: k };
          }
          state.settings.cliPaths[k].override = String(v || "").trim();
        }
      }
      if (body.proxyEnv && typeof body.proxyEnv === "object") {
        state.settings.proxyEnv = body.proxyEnv;
      }
      if (body.piProviderProxy) {
        state.settings.piProviderProxy = body.piProviderProxy;
      }
      if (body.processEnv && typeof body.processEnv === "object") {
        state.settings.processEnv = body.processEnv;
      }
      if (Array.isArray(body.quickPrompts)) {
        state.settings.quickPrompts = body.quickPrompts
          .filter((x) => x && typeof x === "object")
          .map((x, i) => ({
            id: String(x.id || `qp_${i}`),
            label: String(x.label || "").trim(),
            content: String(x.content || ""),
          }))
          .filter((x) => x.label && x.content.trim());
      }
      if (typeof body.codexSandbox === "boolean") {
        state.settings.codexSandbox = body.codexSandbox;
      }
      if (body.agentDefaults && typeof body.agentDefaults === "object") {
        if (!state.settings.agentDefaults) state.settings.agentDefaults = {};
        for (const [rawKind, val] of Object.entries(body.agentDefaults)) {
          if (!val || typeof val !== "object") continue;
          const kind = rawKind === "agent" ? "cursor" : rawKind;
          state.settings.agentDefaults[kind] = {
            model: typeof val.model === "string" ? val.model.trim() : "",
            thinkingEffort: typeof val.thinkingEffort === "string" ? val.thinkingEffort.trim() : "",
          };
        }
      }
      return json(res, 200, state.settings);
    }

    if (pathname === "/api/uploads" && req.method === "POST") {
      const name = `e2e_${Date.now()}.png`;
      const url = `/uploads/${name}`;
      state.uploads.push({ name, url, originalName: "paste.png" });
      // Drain body
      await readBody(req);
      return json(res, 201, { name, url, size: 12, contentType: "image/png" });
    }

    const followups = pathname.match(/^\/api\/tasks\/([^/]+)\/followups(?:\/([^/]+))?$/);
    if (followups) {
      const t = state.tasks.get(decodeURIComponent(followups[1]));
      if (!t) return json(res, 404, { error: "not found" });
      if (t.status === "archived") return json(res, 409, { error: "归档任务只读" });
      const items = t.followups || [];
      if (req.method === "POST" && !followups[2]) {
        const { prompt } = await readBody(req);
        if (!prompt?.trim()) return json(res, 400, { error: "prompt required" });
        if (items.length >= 5) return json(res, 409, { error: "待办下一轮提示词最多 5 条" });
        t.followups = [...items, { id: randomUUID(), prompt: prompt.trim() }];
      } else if (req.method === "DELETE" && followups[2]) {
        const id = decodeURIComponent(followups[2]);
        if (!items.some((item) => item.id === id)) return json(res, 404, { error: "待办已不存在" });
        t.followups = items.filter((item) => item.id !== id);
      } else return json(res, 405, {});
      t.updatedAt = new Date().toISOString();
      return json(res, 200, { task: t });
    }

    const taskContinue = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/followups\/([^/]+))?\/continue$/);
    if (taskContinue && req.method === "POST") {
      const id = decodeURIComponent(taskContinue[1]);
      const t = state.tasks.get(id);
      if (!t) return json(res, 404, { error: "not found" });
      const body = await readBody(req);
      const queued = t.followups?.find((item) => item.id === decodeURIComponent(taskContinue[2] || ""));
      if (taskContinue[2] && !queued) return json(res, 404, { error: "待办已不存在" });
      if (queued && "prompt" in body) return json(res, 400, { error: "use the stored prompt" });
      if (body.model) {
        if (!t.sessionId) return json(res, 409, { error: "缺少原会话，无法切换模型" });
        t.model = body.model.trim();
        state.modelHistory[t.kind] = [t.model, ...state.modelHistory[t.kind].filter((m) => m !== t.model)].slice(0, 20);
      }
      const prompt = queued?.prompt || body.prompt?.trim() || "请基于当前上下文继续完成任务";
      if (queued) t.followups = t.followups.filter((item) => item.id !== queued.id);
      if (body.thinkingEffort != null) t.thinkingEffort = body.thinkingEffort.trim() || undefined;
      const now = new Date().toISOString();
      const iter = (t.iteration || 1) + 1;
      Object.assign(t, {
        status: "succeeded",
        iteration: iter,
        sessionId: t.sessionId || `sess_${id}`,
        updatedAt: now,
        endedAt: now,
        lastEvent: "continue",
        summary: "continued (mock)",
        prompts: [...(t.prompts || []), { iteration: iter, prompt, at: now }],
      });
      return json(res, 200, { task: t });
    }

    const taskSteer = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/followups\/([^/]+))?\/steer$/);
    if (taskSteer && req.method === "POST") {
      const id = decodeURIComponent(taskSteer[1]);
      const t = state.tasks.get(id);
      if (!t) return json(res, 404, { error: "not found" });
      const body = await readBody(req);
      const queued = t.followups?.find((item) => item.id === decodeURIComponent(taskSteer[2] || ""));
      if (taskSteer[2] && t.status === "archived") return json(res, 409, { error: "归档任务只读" });
      if (taskSteer[2] && !queued) return json(res, 404, { error: "待办已不存在" });
      if (queued && "prompt" in body) return json(res, 400, { error: "use the stored prompt" });
      const prompt = queued?.prompt || body.prompt?.trim();
      if (!prompt) return json(res, 400, { error: "prompt required" });
      if (t.status === "draft") return json(res, 409, { error: "草稿尚未启动" });
      if (queued) t.followups = t.followups.filter((item) => item.id !== queued.id);
      const now = new Date().toISOString();
      const curIter = t.iteration || 1;
      const prompts = Array.isArray(t.prompts)
        ? [...t.prompts]
        : [{ iteration: 1, prompt: t.prompt, at: t.createdAt }];
      const idx = prompts.findIndex((p) => p.iteration === curIter);
      if (idx >= 0) {
        prompts[idx] = {
          ...prompts[idx],
          prompt: `${prompts[idx].prompt}\n\n---\n\n【追加提示词】\n${prompt}`,
        };
      } else {
        prompts.push({ iteration: curIter, prompt, at: now });
      }
      Object.assign(t, {
        prompts,
        lastEvent: "steer",
        updatedAt: now,
      });
      return json(res, 200, { task: t });
    }

    const worktreeElig = pathname.match(/^\/api\/workspaces\/([^/]+)\/git-worktree-eligibility$/);
    if (worktreeElig && req.method === "GET") {
      const id = decodeURIComponent(worktreeElig[1]);
      const cur = state.workspaces.get(id);
      if (!cur) return json(res, 404, { error: "not found" });
      if (cur.gitWorktreeEligible) {
        return json(res, 200, { ok: true, root: cur.path, head: "abc123" });
      }
      return json(res, 200, { ok: false, reason: "cwd is not a git work tree root" });
    }

    const gitStatus = pathname.match(/^\/api\/workspaces\/([^/]+)\/git-status$/);
    if (gitStatus && req.method === "GET") {
      const id = decodeURIComponent(gitStatus[1]);
      const cur = state.workspaces.get(id);
      if (!cur) return json(res, 404, { error: "not found" });
      return json(res, 200, {
        workspaceId: id,
        root: cur.path,
        truncated: false,
        scannedDirs: 2,
        cached: false,
        caps: { maxDepth: 6, maxRepos: 32, maxDirs: 4000, maxFilesPerRepo: 200 },
        repos: [
          {
            path: cur.path,
            relPath: ".",
            branch: "main",
            detached: false,
            upstream: "origin/main",
            ahead: 1,
            behind: 0,
            upstreamGone: false,
            dirty: true,
            head: "abc1234",
            subject: "演示提交",
            noCommits: false,
            fileCount: 2,
            filesTruncated: false,
            error: null,
            files: [
              { code: " M", x: " ", y: "M", path: "README.md", label: "未暂存修改" },
              { code: "??", x: "?", y: "?", path: "notes.txt", label: "未跟踪" },
            ],
          },
        ],
      });
    }

    if (pathname.startsWith("/api/")) {
      return json(res, 404, { error: `mock missing ${pathname}` });
    }

    serveStatic(req, res, pathname);
  });
}

export async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { port, base: `http://127.0.0.1:${port}` };
}

export async function launchBrowser() {
  return puppeteer.launch({
    executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome-stable",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    defaultViewport: { width: 1280, height: 900 },
  });
}

/** Open workspace context menu for a given workspace id. */
export async function openWsContextMenu(page, workspaceId) {
  return page.evaluate((id) => {
    const item = document.querySelector(`.ws-item[data-workspace-id="${id}"]`);
    if (!item) return { ok: false, reason: "no item" };
    const rect = item.getBoundingClientRect();
    item.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 20,
        clientY: rect.top + 10,
        button: 2,
      }),
    );
    const menu = document.getElementById("ws-context-menu");
    return {
      ok: Boolean(menu && !menu.classList.contains("hidden")),
    };
  }, workspaceId);
}

/** Drag a card onto a swimlane via dragTaskId fallback (HTML5 DnD). */
export async function dragCardToLane(page, taskId, laneKey) {
  await page.evaluate(
    (id, lane) => {
      const card = document.querySelector(`.card[data-id="${id}"]`);
      const target = document.querySelector(`.lane[data-tab="${lane}"]`);
      if (!card || !target) throw new Error(`card or lane missing: ${id} → ${lane}`);
      const dt = new DataTransfer();
      dt.setData("text/plain", id);
      card.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
      card.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    taskId,
    laneKey,
  );
}

export function makeTask(partial) {
  const now = new Date().toISOString();
  return {
    id: partial.id,
    title: partial.title || partial.id,
    kind: partial.kind || "pi",
    cwd: partial.cwd || "/tmp/agent-board-default",
    workspaceId: partial.workspaceId,
    prompt: partial.prompt || "hello",
    model: partial.model || "mock-model",
    thinkingEffort: partial.thinkingEffort,
    iteration: partial.iteration || 1,
    status: partial.status || "draft",
    createdAt: partial.createdAt || now,
    updatedAt: partial.updatedAt || now,
    prompts: partial.prompts || [{ iteration: 1, prompt: partial.prompt || "hello", at: now }],
    summary: partial.summary,
    lastEvent: partial.lastEvent,
    endedAt: partial.endedAt,
    sessionId: partial.sessionId,
    outputs: partial.outputs,
  };
}
