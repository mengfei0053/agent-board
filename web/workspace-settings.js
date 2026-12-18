import { renderGitStatus } from "./git-status-view.js";

const form = document.getElementById("ws-settings-form");
const statusEl = document.getElementById("ws-settings-status");
const subtitleEl = document.getElementById("ws-subtitle");
const nameInput = document.getElementById("ws-name");
const pathInput = document.getElementById("ws-path");
const promptInput = document.getElementById("ws-system-prompt");
const skillsInput = document.getElementById("ws-skills");
const mcpInput = document.getElementById("ws-mcp");
const gitStatusEnabledInput = document.getElementById("ws-git-status-enabled");
const gitStatusHintEl = document.getElementById("ws-git-status-hint");
const gitStatusContentEl = document.getElementById("ws-git-status-content");
const btnClear = document.getElementById("btn-clear-ws-settings");

function workspaceIdFromPath() {
  const m = location.pathname.match(/^\/workspaces\/([^/]+)\/settings\/?$/);
  return m ? decodeURIComponent(m[1]) : "";
}

const workspaceId = workspaceIdFromPath();

function setStatus(msg, ok) {
  statusEl.textContent = msg;
  statusEl.classList.toggle("ok", ok === true);
  statusEl.classList.toggle("bad", ok === false);
  statusEl.classList.toggle("muted", ok !== true && ok !== false);
}

function syncGitStatusVisibility() {
  const enabled = !gitStatusEnabledInput || gitStatusEnabledInput.checked;
  if (gitStatusHintEl) {
    gitStatusHintEl.textContent = enabled
      ? "开启：扫描并展示此工作区下的 Git 仓库状态"
      : "关闭：不再读取或展示此工作区下的 Git 仓库状态";
  }
  if (gitStatusContentEl) {
    gitStatusContentEl.hidden = !enabled;
  }
}

let remotePath = "";
const sshAgent = document.getElementById("ws-ssh-agent");
function syncSshAgent() {
  const remote = remotePath && sshAgent.value === "remote";
  document.getElementById("ws-agent-hint").textContent = remote
    ? "使用远端安装和登录的 Agent CLI，无法读取看板本机附件。"
    : "使用本机 Agent、会话和配置。看板会自动提示 Agent 用 ./remote 'pwd && ls -la' 等命令访问远程项目，无需远端安装 Agent。";
  document.getElementById("ws-mcp-local").hidden = Boolean(remote);
  document.getElementById("ws-mcp-remote").hidden = !remote;
}
sshAgent.addEventListener("change", syncSshAgent);

function workspacePath() {
  if (remotePath) return remotePath;
  const path = pathInput.value.trim();
  if (/^ssh(?:\+password)?:\/\//i.test(path)) throw new Error("请在看板侧栏编辑工作区以配置 SSH 连接");
  return path;
}

function fillForm(ws) {
  nameInput.value = ws.name || "";
  pathInput.value = ws.path || "";
  remotePath = /^ssh(?:\+password)?:\/\//.test(ws.path) ? ws.path : "";
  pathInput.readOnly = Boolean(remotePath);
  document.getElementById("ws-ssh-note").hidden = !remotePath;
  document.getElementById("ws-git-section").hidden = Boolean(remotePath);
  document.querySelector('a[href="#ws-git-section"]').hidden = Boolean(remotePath);
  const s = ws.settings || {};
  sshAgent.value = s.sshAgent || "local";
  syncSshAgent();
  promptInput.value = s.systemPrompt || "";
  skillsInput.value = Array.isArray(s.skills) ? s.skills.join("\n") : "";
  mcpInput.value = s.mcp || "";
  if (gitStatusEnabledInput) {
    gitStatusEnabledInput.checked = s.gitStatusEnabled !== false;
  }
  syncGitStatusVisibility();
  subtitleEl.textContent = `${ws.name} · ${ws.path}`;
  document.title = `空间设置 · ${ws.name} · agent-board`;
}

async function load() {
  if (!workspaceId) {
    setStatus("无效的工作区 ID", false);
    form.querySelectorAll("input,textarea,button").forEach((el) => {
      el.disabled = true;
    });
    return;
  }
  setStatus("加载中…");
  try {
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    fillForm(data.workspace);
    setStatus("已加载，修改后点保存", null);
    void loadGitStatus(false);
  } catch (err) {
    setStatus(String(err.message || err), false);
  }
}

function collectSettings() {
  const systemPrompt = promptInput.value;
  const skills = skillsInput.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const mcp = mcpInput.value;
  const gitStatusEnabled = gitStatusEnabledInput ? Boolean(gitStatusEnabledInput.checked) : true;
  return { systemPrompt, skills, mcp, gitStatusEnabled, ...(remotePath ? { sshAgent: sshAgent.value } : {}) };
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  setStatus("保存中…");
  try {
    const body = {
      name: nameInput.value.trim(),
      path: workspacePath(),
      settings: collectSettings(),
    };
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    fillForm(data.workspace);
    setStatus("已保存", true);
    void loadGitStatus(true);
  } catch (err) {
    setStatus(String(err.message || err), false);
  }
});

btnClear.addEventListener("click", async () => {
  if (!window.confirm("清空本空间的提示词、Skills、MCP？名称与路径保留。")) return;
  promptInput.value = "";
  skillsInput.value = "";
  mcpInput.value = "";
  if (gitStatusEnabledInput) gitStatusEnabledInput.checked = true;
  syncGitStatusVisibility();
  setStatus("保存中…");
  try {
    const body = {
      name: nameInput.value.trim(),
      path: workspacePath(),
      settings: collectSettings(),
    };
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    fillForm(data.workspace);
    setStatus("空间配置已清空", true);
  } catch (err) {
    setStatus(String(err.message || err), false);
  }
});

const gitStatusBody = document.getElementById("git-status-body");
const gitStatusSummary = document.getElementById("git-status-summary");

async function loadGitStatus(refresh) {
  if (remotePath || !workspaceId || !gitStatusBody) return;
  if (gitStatusEnabledInput && !gitStatusEnabledInput.checked) {
    syncGitStatusVisibility();
    gitStatusBody.replaceChildren();
    return;
  }
  syncGitStatusVisibility();
  if (gitStatusSummary) {
    gitStatusSummary.textContent = "加载中…";
    gitStatusSummary.classList.remove("bad");
  }
  gitStatusBody.replaceChildren();
  try {
    const q = refresh ? "?refresh=1" : "";
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/git-status${q}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      renderGitStatus(gitStatusBody, gitStatusSummary, null, data.error || res.statusText || "加载失败");
      return;
    }
    renderGitStatus(gitStatusBody, gitStatusSummary, data, null);
  } catch (err) {
    renderGitStatus(gitStatusBody, gitStatusSummary, null, String(err?.message || err));
  }
}

gitStatusEnabledInput?.addEventListener("change", () => {
  syncGitStatusVisibility();
  if (gitStatusEnabledInput.checked) {
    void loadGitStatus(false);
  }
});

document.getElementById("git-refresh")?.addEventListener("click", () => {
  void loadGitStatus(true);
});

for (const navLink of document.querySelectorAll(".settings-nav-item")) {
  navLink.addEventListener("click", () => {
    for (const item of document.querySelectorAll(".settings-nav-item")) {
      item.classList.toggle("active", item === navLink);
    }
  });
}

load();
