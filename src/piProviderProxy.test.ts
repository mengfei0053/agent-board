import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  applyPiProxyToChild, getPiProviderProxySettings, loadPiProviderProxy,
  piProviderProxyForModel, planPiProviderProxy, applyPiProviderProxy,
} from "./piProviderProxy.js";

const proxy = "http://user:secret@127.0.0.1:7890";
const masked = "http://proxy:***@127.0.0.1:7890";

afterEach(() => loadPiProviderProxy(undefined));

describe("Pi provider proxy rules", () => {
  it("redacts credentials and preserves an unchanged placeholder only on the same field", () => {
    const rule = { mode: "custom", env: { HTTP_PROXY: proxy } };
    const saved = planPiProviderProxy({ corporate: rule });
    applyPiProviderProxy(saved.next);
    assert.deepEqual(getPiProviderProxySettings(), { corporate: { mode: "custom", env: { HTTP_PROXY: masked } } });
    const reSave = planPiProviderProxy(getPiProviderProxySettings());
    assert.deepEqual(JSON.parse(reSave.json), { corporate: rule });
    assert.throws(() => planPiProviderProxy({ other: { mode: "custom", env: { HTTP_PROXY: masked } } }), /scheme and host/);
    assert.throws(() => planPiProviderProxy({ corporate: { mode: "custom", env: { HTTPS_PROXY: masked } } }), /scheme and host/);
    loadPiProviderProxy(saved.json);
    assert.deepEqual(piProviderProxyForModel("corporate/large")?.rule, rule);
  });

  it("matches the longest provider ID, without matching an unqualified model or other provider", () => {
    applyPiProviderProxy(planPiProviderProxy({
      hub: { mode: "custom", env: { HTTPS_PROXY: proxy } },
      "hub/local": { mode: "direct" },
    }).next);
    assert.equal(piProviderProxyForModel("HUB/Local/team/model")?.rule.mode, "direct");
    assert.equal(piProviderProxyForModel("hub/team/model")?.rule.mode, "custom");
    assert.equal(piProviderProxyForModel("model"), undefined);
    assert.equal(piProviderProxyForModel("elsewhere/model"), undefined);
  });

  it("replaces the inherited upper/lowercase values, including for ALL_PROXY and direct", () => {
    const base = { HTTP_PROXY: "old-http", https_proxy: "old-https", NO_PROXY: "old-no", all_proxy: "old-all", HOME: "/home/test" };
    const custom = { ...base } as NodeJS.ProcessEnv;
    applyPiProxyToChild(custom, { mode: "custom", env: { ALL_PROXY: proxy, NO_PROXY: "localhost" } });
    assert.deepEqual(custom, {
      HOME: base.HOME, HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy,
      ALL_PROXY: proxy, all_proxy: proxy, NO_PROXY: "localhost", no_proxy: "localhost",
    });
    const direct = { ...base } as NodeJS.ProcessEnv;
    applyPiProxyToChild(direct, { mode: "direct" });
    assert.deepEqual(direct, {
      HOME: base.HOME, HTTP_PROXY: "", http_proxy: "", HTTPS_PROXY: "", https_proxy: "", NO_PROXY: "*", no_proxy: "*",
    });
  });

  it("validates rules without echoing submitted values or allowing arbitrary env keys", () => {
    for (const invalid of [null, [], { a: { mode: "custom", env: { NO_PROXY: "localhost" } } },
      { a: { mode: "direct", env: {} } }, { a: { mode: "custom", env: { NODE_OPTIONS: "bad" } } },
      { a: { mode: "custom", env: { HTTP_PROXY: `ftp://secret@host` } } },
      { a: { mode: "direct" }, A: { mode: "direct" } },
    ]) {
      assert.throws(() => planPiProviderProxy(invalid), (error: Error) => !error.message.includes("secret"));
    }
  });
});
