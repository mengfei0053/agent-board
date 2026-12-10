import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { customProcessEnvForKind } from "../processEnv.js";
import type { AgentKind } from "../types.js";


const MAX_CONFIG_BYTES = 262_144;

function readCapped(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function readTomlModel(path: string): string | undefined {
  try {
    const text = readCapped(path);
    if (text == null) return undefined;
    // Prefer top-level `model = "..."` (ignore [profiles.*] blocks roughly by first match)
    const m = text.match(/^\s*(?:default_)?model\s*=\s*"([^"]+)"/m);
    if (m?.[1]?.trim()) return m[1].trim();
  } catch {
    /* ignore */
  }
  return undefined;
}

function readJson(path: string): any | null {
  try {
    const text = readCapped(path);
    if (text == null) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readPiDefaultModel(cwd?: string): string | undefined {
  const root = customProcessEnvForKind("pi").PI_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
  const user = readJson(join(root, "settings.json"));
  const project = cwd ? readJson(join(cwd, ".pi/settings.json")) : null;
  const model = project?.defaultModel ?? user?.defaultModel ?? user?.model;
  if (typeof model !== "string" || !model.trim()) return undefined;
  const id = model.trim();
  const provider = project?.defaultProvider ?? user?.defaultProvider;
  const prefix = typeof provider === "string" ? provider.trim() : "";
  return prefix && !id.toLowerCase().startsWith(`${prefix.toLowerCase()}/`) ? `${prefix}/${id}` : id;
}

export function resolveDefaultModel(kind: AgentKind, cwd?: string): string | undefined {
  if (kind === "pi") return readPiDefaultModel(cwd);
  const home = homedir();
  if (kind === "cursor") {
    const s = readJson(join(home, ".cursor/cli-config.json"));
    const m =
      s?.selectedModel?.modelId ||
      s?.model?.modelId ||
      s?.model?.displayModelId ||
      s?.model;
    if (typeof m === "string" && m.trim()) return m.trim();
  }
  if (kind === "devin") {
    const s = readJson(join(home, ".config/devin/config.json"));
    const m = s?.agent?.model || s?.model;
    if (typeof m === "string" && m.trim()) return m.trim();
  }

  if (kind === "codex") {
    const m = readTomlModel(join(home, ".codex/config.toml"));
    if (m) return m;
  }
  if (kind === "kimi") {
    const root = process.env.KIMI_CODE_HOME || join(home, ".kimi-code");
    const m = readTomlModel(join(root, "config.toml"));
    if (m) return m;
  }
  if (kind === "claude") {
    const s = readJson(join(home, ".claude/settings.json"));
    const m = s?.model || s?.defaultModel;
    if (typeof m === "string" && m.trim()) return m.trim();
    // fallback: most recent lastModelUsage key across projects
    const root = readJson(join(home, ".claude.json"));
    const projects = root?.projects;
    if (projects && typeof projects === "object") {
      let best: { model: string; tokens: number } | null = null;
      for (const proj of Object.values(projects) as any[]) {
        const usage = proj?.lastModelUsage;
        if (!usage || typeof usage !== "object") continue;
        for (const [model, u] of Object.entries(usage) as [string, any][]) {
          const tokens = Number(u?.outputTokens || 0) + Number(u?.inputTokens || 0);
          if (!best || tokens > best.tokens) best = { model, tokens };
        }
      }
      if (best?.model) return best.model;
    }
  }
  return undefined;
}
