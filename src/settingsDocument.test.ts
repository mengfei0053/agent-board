import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { applyGrokBotSettings, requireEnabledAgent } from "./grokBot.js";
import { _resetAgentDefaultsForTests } from "./agentDefaults.js";
import { _resetCliPathOverridesForTests } from "./cliPaths.js";
import { _resetCodexSandboxForTests } from "./codexSandbox.js";
import { childProcessEnv, _resetProxyEnvOverridesForTests } from "./proxyEnv.js";
import { _resetProcessEnvOverridesForTests } from "./processEnv.js";
import { loadPiProviderProxy, PI_PROVIDER_PROXY_META_KEY } from "./piProviderProxy.js";
import { _resetQuickPromptsForTests } from "./quickPrompts.js";
import {
  readSettingsDocument,
  setSettingsMetaUpsertForTests,
  setSettingsModelCatalogForTests,
  writeSettingsDocument,
} from "./settingsDocument.js";

const SECRET = "s3cret-pass";
const PROXY = `http://user:${SECRET}@127.0.0.1:8899`;
const PLACEHOLDER = "http://user:***@127.0.0.1:8899";

afterEach(() => {
  setSettingsMetaUpsertForTests(null);
  setSettingsModelCatalogForTests(null);
  _resetProxyEnvOverridesForTests({});
  loadPiProviderProxy(undefined);
  _resetProcessEnvOverridesForTests({});
  _resetCliPathOverridesForTests({});
  _resetQuickPromptsForTests([]);
  _resetCodexSandboxForTests(true);
  _resetAgentDefaultsForTests({});
  applyGrokBotSettings();
});

describe("settings document", () => {
  it("enables Grok only after a durable opt-in, and disables it on reset", async () => {
    assert.throws(() => requireEnabledAgent("grok"), /disabled/);
    const patch = { grokBot: { enabled: true, slug: "board-grok" } };
    setSettingsMetaUpsertForTests(async () => { throw Error("disk full"); });
    await assert.rejects(writeSettingsDocument(patch, { allowClear: false }), /write failed/);
    assert.throws(() => requireEnabledAgent("grok"), /disabled/);
    setSettingsMetaUpsertForTests(async () => {});
    await assert.rejects(writeSettingsDocument({ grokBot: { enabled: "true" } }, { allowClear: false }), /boolean/);
    await assert.rejects(writeSettingsDocument({ grokBot: { enabled: true, slug: "" } }, { allowClear: false }), /slug/);
    assert.deepEqual((await writeSettingsDocument(patch, { allowClear: false })).grokBot, patch.grokBot);
    assert.doesNotThrow(() => requireEnabledAgent("grok"));
    assert.equal((await writeSettingsDocument({ quickPrompts: [] }, { allowClear: false })).grokBot.enabled, true);
    assert.equal((await writeSettingsDocument({ clear: true }, { allowClear: true })).grokBot.enabled, false);
  });

  it("persists the team, preserves it for legacy writers, and clears only on explicit reset", async () => {
    let persisted: string | undefined;
    setSettingsMetaUpsertForTests(async entries => { persisted = entries.find(([k]) => k === "grok_bot")?.[1]; });
    const base = { enabled: true, slug: "review" };
    const save = (extra: Record<string, unknown>) => writeSettingsDocument({ grokBot: { ...base, ...extra } }, { allowClear: false });
    for (const teamId of [null, 7, "0", "01", "1e2", "-9", "9007199254740992", "--prod"]) {
      await assert.rejects(save({ teamId }), /Team ID/);
    }
    assert.equal((await save({ teamId: "321" })).grokBot.teamId, "321");
    assert.equal((await save({})).grokBot.teamId, "321");
    assert.deepEqual(JSON.parse(persisted!), { ...base, teamId: "321" });
    assert.deepEqual((await save({ teamId: "" })).grokBot, base);
    assert.deepEqual(JSON.parse(persisted!), base);
  });

  it("writes Pi provider rules atomically, preserves omitted rules and honors clear", async () => {
    let persisted: string | undefined;
    setSettingsMetaUpsertForTests(async (entries) => {
      persisted = entries.find(([key]) => key === PI_PROVIDER_PROXY_META_KEY)?.[1] ?? persisted;
    });
    const saved = await writeSettingsDocument({
      piProviderProxy: { remote: { mode: "custom", env: { HTTPS_PROXY: PROXY } }, local: { mode: "direct" } },
    }, { allowClear: true });
    assert.ok(persisted?.includes(SECRET));
    assert.ok(!JSON.stringify(saved).includes(SECRET));
    assert.deepEqual((await writeSettingsDocument({ quickPrompts: [] }, { allowClear: true })).piProviderProxy, saved.piProviderProxy);
    setSettingsMetaUpsertForTests(async () => { throw new Error(PROXY); });
    await assert.rejects(writeSettingsDocument({ piProviderProxy: {} }, { allowClear: true }), /settings write failed/);
    assert.deepEqual((await readSettingsDocument()).piProviderProxy, saved.piProviderProxy);
    setSettingsMetaUpsertForTests(async () => {});
    assert.deepEqual((await writeSettingsDocument({ clear: true }, { allowClear: true })).piProviderProxy, {});
  });

  it("redacts a new proxy credential and keeps a *** placeholder", async () => {
    const logs = captureConsole();
    setSettingsMetaUpsertForTests(async () => undefined);
    try {
      const saved = await writeSettingsDocument({
        proxyEnv: { codex: { HTTP_PROXY: PROXY } },
        quickPrompts: [{ id: "qp1", label: "Ship", content: "ship it" }],
      }, { allowClear: false });
      assert.equal(saved.proxyEnv.codex.HTTP_PROXY.override, PLACEHOLDER);
      assert.equal(saved.proxyEnv.codex.HTTP_PROXY.hasCredential, true);
      assert.equal(saved.quickPrompts[0]?.content, "ship it");
      assert.equal(JSON.stringify(saved).includes(SECRET), false);
      assert.equal(childProcessEnv("codex").HTTP_PROXY, PROXY);

      const kept = await writeSettingsDocument({
        proxyEnv: { codex: { HTTP_PROXY: PLACEHOLDER } },
      }, { allowClear: false });
      assert.equal(kept.proxyEnv.codex.HTTP_PROXY.override, PLACEHOLDER);
      assert.equal(kept.quickPrompts[0]?.label, "Ship");
      assert.equal(childProcessEnv("codex").HTTP_PROXY, PROXY);
      assert.equal(JSON.stringify(kept).includes(SECRET), false);

      const read = await readSettingsDocument();
      assert.equal(JSON.stringify(read).includes(SECRET), false);
      assert.equal(logs(), false);
    } finally {
      logs.restore();
    }
  });

  it("rejects clear without resetting, and hides persist failures that echo the secret", async () => {
    setSettingsMetaUpsertForTests(async () => undefined);
    await writeSettingsDocument({
      proxyEnv: { codex: { HTTP_PROXY: PROXY } },
    }, { allowClear: false });

    await assert.rejects(
      writeSettingsDocument({ clear: true, proxyEnv: { codex: { HTTP_PROXY: PROXY } } }, { allowClear: false }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "clear is not allowed");
        assert.equal(JSON.stringify(err).includes(SECRET), false);
        return true;
      },
    );
    assert.equal(childProcessEnv("codex").HTTP_PROXY, PROXY);

    setSettingsMetaUpsertForTests(async () => {
      throw new Error(`duplicate key ${PROXY}`);
    });
    await assert.rejects(
      writeSettingsDocument({ proxyEnv: { pi: { HTTP_PROXY: PROXY } } }, { allowClear: false }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "settings write failed");
        assert.equal("cause" in err && (err as { cause?: unknown }).cause !== undefined, false);
        assert.equal(JSON.stringify(err).includes(SECRET), false);
        return true;
      },
    );
    const afterFailure = await readSettingsDocument();
    assert.equal(afterFailure.proxyEnv.pi.HTTP_PROXY.configured, false);
    assert.equal(afterFailure.proxyEnv.codex.HTTP_PROXY.hasCredential, true);
  });

  it("lets HTTP clear and does not replace omitted settings groups", async () => {
    setSettingsMetaUpsertForTests(async () => undefined);
    await writeSettingsDocument({
      proxyEnv: { codex: { HTTP_PROXY: "http://127.0.0.1:1" } },
      quickPrompts: [{ label: "Keep", content: "kept" }],
      codexSandbox: false,
    }, { allowClear: true });
    const partial = await writeSettingsDocument({ cliPaths: { codex: "codex-bin" } }, { allowClear: true });
    assert.equal(partial.cliPaths.codex.override, "codex-bin");
    assert.equal(partial.proxyEnv.codex.HTTP_PROXY.override, "http://127.0.0.1:1");
    assert.equal(partial.quickPrompts[0]?.label, "Keep");
    assert.equal(partial.codexSandbox, false);

    const cleared = await writeSettingsDocument({ clear: true }, { allowClear: true });
    assert.equal(cleared.proxyEnv.codex.HTTP_PROXY.override, "");
    assert.equal(cleared.cliPaths.codex.override, "");
    assert.equal(cleared.codexSandbox, true);
    assert.equal(cleared.quickPrompts[0]?.label, "Keep");
  });

  it("writes custom process env per kind and resets it on clear", async () => {
    setSettingsMetaUpsertForTests(async () => undefined);
    const saved = await writeSettingsDocument({
      processEnv: {
        pi: { OPENAI_BASE_URL: "https://pi.example/v1" },
        codex: { OPENAI_BASE_URL: "https://codex.example/v1" },
      },
    }, { allowClear: true });
    assert.deepEqual(saved.processEnv.pi, { OPENAI_BASE_URL: "https://pi.example/v1" });
    assert.deepEqual(saved.processEnv.codex, { OPENAI_BASE_URL: "https://codex.example/v1" });
    assert.deepEqual(saved.processEnv.claude, {});
    assert.equal(childProcessEnv("pi").OPENAI_BASE_URL, "https://pi.example/v1");
    assert.equal(childProcessEnv("codex").OPENAI_BASE_URL, "https://codex.example/v1");

    const replaced = await writeSettingsDocument({
      processEnv: { pi: { PI_ONLY: "1" } },
    }, { allowClear: false });
    assert.deepEqual(replaced.processEnv.pi, { PI_ONLY: "1" });
    assert.deepEqual(replaced.processEnv.codex, { OPENAI_BASE_URL: "https://codex.example/v1" });

    await assert.rejects(
      writeSettingsDocument({ processEnv: { pi: { HTTP_PROXY: "http://x" } } }, { allowClear: false }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /reserved/);
        return true;
      },
    );
    const reread = await readSettingsDocument();
    assert.deepEqual(reread.processEnv.pi, { PI_ONLY: "1" });

    const cleared = await writeSettingsDocument({ clear: true }, { allowClear: true });
    assert.deepEqual(cleared.processEnv.pi, {});
    assert.deepEqual(cleared.processEnv.codex, {});
  });

  it("includes agentModels, thinkingEfforts, and modelHistory without leaking credentials", async () => {
    setSettingsMetaUpsertForTests(async () => undefined);
    setSettingsModelCatalogForTests({
      agentModels: {
        pi: [
          { model: "mgp/antigravity/gemini-4-argon", thinkingEfforts: ["high", "low", "medium"] },
          { model: `https://user:${SECRET}@example.com/model`, thinkingEfforts: ["max"] },
        ],
        claude: [{ model: "claude-sonnet-4-6", thinkingEfforts: ["medium", "high"] }],
      },
      modelHistory: {
        pi: ["mgp/antigravity/gemini-4-argon", `https://user:${SECRET}@example.com/model`],
      },
    });
    const doc = await readSettingsDocument();
    assert.equal(doc.agentModels.pi[0]?.model, "mgp/antigravity/gemini-4-argon");
    assert.deepEqual(doc.agentModels.pi[0]?.thinkingEfforts, ["low", "medium", "high"]);
    assert.deepEqual(doc.thinkingEfforts.pi, ["low", "medium", "high", "max"]);
    assert.deepEqual(doc.thinkingEfforts.codex, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(doc.thinkingEfforts.kimi, []);
    assert.equal(doc.modelHistory.pi[0], "mgp/antigravity/gemini-4-argon");
    assert.equal(JSON.stringify(doc).includes(SECRET), false);
  });

  it("writes per-agent default model and thinkingEffort and resets them on clear", async () => {
    setSettingsMetaUpsertForTests(async () => undefined);
    const saved = await writeSettingsDocument({
      agentDefaults: {
        pi: { model: "wb/cn:glm-5.3", thinkingEffort: "HIGH" },
        agent: { model: "grok-4.7-high-fast", thinkingEffort: "high" },
      },
    }, { allowClear: true });
    assert.deepEqual(saved.agentDefaults.pi, { model: "wb/cn:glm-5.3", thinkingEffort: "high" });
    assert.deepEqual(saved.agentDefaults.cursor, { model: "grok-4.7-high-fast", thinkingEffort: "high" });
    assert.deepEqual(saved.agentDefaults.claude, { model: "", thinkingEffort: "" });

    const partial = await writeSettingsDocument({
      agentDefaults: {
        pi: { thinkingEffort: "max" },
      },
    }, { allowClear: false });
    assert.deepEqual(partial.agentDefaults.pi, { model: "wb/cn:glm-5.3", thinkingEffort: "max" });
    assert.deepEqual(partial.agentDefaults.cursor, { model: "grok-4.7-high-fast", thinkingEffort: "high" });

    const cleared = await writeSettingsDocument({ clear: true }, { allowClear: true });
    assert.deepEqual(cleared.agentDefaults.pi, { model: "", thinkingEffort: "" });
    assert.deepEqual(cleared.agentDefaults.cursor, { model: "", thinkingEffort: "" });
  });
});

function captureConsole(): (() => boolean) & { restore(): void } {
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const lines: string[] = [];
  const push = (...args: unknown[]) => {
    lines.push(args.map((item) => {
      try {
        return typeof item === "string" ? item : JSON.stringify(item);
      } catch {
        return String(item);
      }
    }).join(" "));
  };
  console.log = push;
  console.warn = push;
  console.error = push;
  const done = () => lines.some((line) => line.includes(SECRET));
  done.restore = () => {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  };
  return done;
}
