import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { _resetCliPathOverridesForTests } from "../cliPaths.js";
import { applyPiProviderProxy, loadPiProviderProxy, planPiProviderProxy } from "../piProviderProxy.js";
import { _resetProcessEnvOverridesForTests } from "../processEnv.js";
import { _resetProxyEnvOverridesForTests } from "../proxyEnv.js";
import type { Task } from "../types.js";
import { piRunner } from "./pi.js";

it("selects the Pi model provider proxy on fresh and resumed child processes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "board-pi-proxy-"));
  const cli = join(cwd, "pi");
  const boardProxy = "http://127.0.0.1:8080";
  const customProxy = "http://127.0.0.1:7890";
  writeFileSync(cli, `#!${process.execPath}
process.stdout.write(JSON.stringify({ type: 'probe', args: process.argv.slice(2), http: process.env.http_proxy,
  https: process.env.HTTPS_PROXY, bypass: process.env.NO_PROXY }) + '\\n');
`, { mode: 0o755 });
  _resetCliPathOverridesForTests({ pi: cli });
  _resetProxyEnvOverridesForTests({ pi: { HTTP_PROXY: boardProxy, HTTPS_PROXY: boardProxy, NO_PROXY: "board" } });
  _resetProcessEnvOverridesForTests({ pi: { PI_CODING_AGENT_DIR: cwd } });
  applyPiProviderProxy(planPiProviderProxy({
    remote: { mode: "custom", env: { HTTPS_PROXY: customProxy, NO_PROXY: "local" } },
    internal: { mode: "direct" },
  }).next);
  writeFileSync(join(cwd, "settings.json"), JSON.stringify({ defaultProvider: "remote", defaultModel: "model" }));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ defaultProvider: "internal", defaultModel: "model" }));
  const run = async (model?: string, resume = false) => {
    const events: any[] = [];
    const task: Task = {
      id: "probe", title: "probe", kind: "pi", cwd, workspaceId: "test", prompt: "test", model, iteration: 1,
      status: "queued", createdAt: "2026-01-01", updatedAt: "2026-01-01", ...(resume ? { sessionId: "previous" } : {}),
    };
    const handle = piRunner.start(task, {
      onStatus() {}, onLog(line) {
        if (line.startsWith('{"type":"probe"')) events.push(JSON.parse(line));
      },
    }, resume ? { continuePrompt: "next" } : undefined);
    await handle.settled;
    assert.equal(events.length, 1);
    return events[0];
  };
  try {
    const projectDefault = await run();
    assert.equal(projectDefault.http, "");
    assert.equal(projectDefault.https, "");
    assert.equal(projectDefault.bypass, "*");
    assert.ok(projectDefault.args.includes("internal/model"));
    const resumed = await run("remote/vendor/model", true);
    assert.equal(resumed.https, customProxy);
    assert.equal(resumed.http, "");
    assert.equal(resumed.bypass, "local");
    assert.ok(resumed.args.includes("previous"));
    assert.ok(resumed.args.includes("remote/vendor/model"));
    assert.equal(resumed.args[resumed.args.indexOf("--provider") + 1], "remote");
    const inherited = await run("unconfigured/model");
    assert.equal(inherited.https, boardProxy);
    assert.equal(inherited.bypass, "board");
    assert.ok(!inherited.args.includes("--provider"));
  } finally {
    loadPiProviderProxy(undefined);
    _resetCliPathOverridesForTests({});
    _resetProxyEnvOverridesForTests({});
    _resetProcessEnvOverridesForTests({});
    rmSync(cwd, { recursive: true, force: true });
  }
});
