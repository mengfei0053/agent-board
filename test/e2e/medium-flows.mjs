/**
 * E2E E5–E7: global settings, detail continue + quick prompts, image upload mock.
 */
import assert from "node:assert/strict";
import {
  createState,
  createMockServer,
  listen,
  launchBrowser,
  makeTask,
} from "./harness.mjs";


async function main() {
  const state = createState({
    quickPrompts: [
      { id: "qp_sum", label: "总结一下", content: "请用三句话总结当前进度" },
    ],
    tasks: [
      makeTask({
        id: "task_done_1",
        workspaceId: "ws_default",
        title: "已完成任务",
        prompt: "完成某功能",
        status: "succeeded",
        iteration: 2,
        sessionId: "sess_e2e_1",
        createdAt: "2026-01-01T00:50:00.000Z",
        endedAt: "2026-01-01T01:10:00.000Z",
        summary: "done",
        prompts: [
          { iteration: 1, prompt: "完成某功能", at: "2026-01-01T00:58:22.000Z" },
          { iteration: 2, prompt: "补充验证", at: "2026-01-01T01:09:00.000Z" },
        ],
        outputs: [
          { iteration: 1, text: "第一轮结果", at: "2026-01-01T01:00:00.000Z" },
          { iteration: 2, text: "验证完成", at: "2026-01-01T01:10:00.000Z" },
        ],
      }),
      makeTask({
        id: "task_done_2",
        workspaceId: "ws_default",
        title: "更晚创建但较早完成",
        prompt: "另一个任务",
        status: "succeeded",
        iteration: 1,
        sessionId: "sess_e2e_2",
        createdAt: "2026-01-02T00:00:00.000Z",
        endedAt: "2026-01-02T01:00:00.000Z",
        summary: "done 2",
      }),
      makeTask({
        id: "task_live_duration",
        workspaceId: "ws_default",
        status: "running",
        prompts: [{ iteration: 1, prompt: "持续执行", at: new Date(Date.now() - 10000).toISOString() }],
      }),
    ],
  });
  const server = createMockServer(state);
  const { base } = await listen(server);
  console.log(`[e2e-medium] mock server ${base}`);

  const browser = await launchBrowser();
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);

  try {
    // —— E5 global settings ——
    await page.goto(`${base}/settings`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#settings-form");
    await page.waitForFunction(
      () => document.getElementById("settings-status")?.textContent?.includes("已加载"),
    );

    // edit pi CLI path + default model & thinking effort
    await page.click('#agent-tab-pi');
    const cliInput = await page.waitForSelector('input[data-cli-key="pi"]');
    await cliInput.click({ clickCount: 3 });
    await cliInput.type("/tmp/e2e-fake-pi");

    const piModelInput = await page.waitForSelector('input[data-default-model="pi"]');
    await piModelInput.click();
    await page.waitForSelector('[data-default-model-dropdown="pi"]:not(.hidden)');
    await page.mousedown?.('[data-default-model-dropdown="pi"] [data-model-value="wb/cn:glm-5.3"]').catch(() => {});
    await page.evaluate(() => {
      const opt = document.querySelector('[data-default-model-dropdown="pi"] [data-model-value="wb/cn:glm-5.3"]');
      opt?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await page.select('select[data-default-effort="pi"]', "high");

    const providers = await page.$$eval('#pi-provider-proxy-options option', (els) => els.map((el) => el.value));
    assert.equal(providers.filter((id) => id === "wb").length, 1);
    const addProvider = async (id) => {
      await page.type("#pi-provider-proxy-id", id);
      await page.click("#pi-provider-proxy-add");
    };
    await addProvider("wb");
    await addProvider("internal");
    const wbMode = '[data-pi-provider-row="wb"] [data-pi-provider-mode]';
    const wbProxy = '[data-pi-provider-row="wb"] [data-pi-provider-env="HTTP_PROXY"]';
    await page.select(wbMode, "custom");
    await page.type(wbProxy, "http://127.0.0.1:7890");

    // also configure claude default model & effort
    await page.click('#agent-tab-claude');
    await page.waitForSelector('input[data-default-model="claude"]');
    await page.evaluate(() => {
      const input = document.querySelector('input[data-default-model="claude"]');
      input?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      const opt = document.querySelector('[data-default-model-dropdown="claude"] [data-model-value="opus"]');
      opt?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    await page.select('select[data-default-effort="claude"]', "max");
    await page.click('#agent-tab-pi');

    // add a custom process environment variable
    await page.click('[data-add-process-env="pi"]');
    const envRows = await page.$$('[data-process-env-list="pi"] [data-process-env-row]');
    const envRow = envRows[envRows.length - 1];
    const envKey = await envRow.$('[data-process-env-key]');
    const envValue = await envRow.$('[data-process-env-value]');
    await envKey.type("OPENAI_BASE_URL");
    await envValue.type("https://e2e.example/v1");

    // add a quick prompt
    await page.click("#btn-add-quick-prompt");
    await page.waitForSelector('.quick-prompt-item[data-quick-idx]');
    const items = await page.$$(".quick-prompt-item");
    const last = items[items.length - 1];
    const label = await last.$('[data-quick-field="label"]');
    const content = await last.$('[data-quick-field="content"]');
    await label.click({ clickCount: 3 });
    await label.type("复盘");
    await content.click({ clickCount: 3 });
    await content.type("请输出今日复盘");

    await page.click("#btn-save-settings");
    await page.waitForFunction(
      () => document.getElementById("settings-status")?.textContent?.includes("已保存"),
    );
    assert.equal(state.settings.cliPaths.pi.override, "/tmp/e2e-fake-pi");
    assert.deepEqual(state.settings.agentDefaults.pi, { model: "wb/cn:glm-5.3", thinkingEffort: "high" });
    assert.deepEqual(state.settings.agentDefaults.claude, { model: "opus", thinkingEffort: "max" });
    assert.equal(state.settings.processEnv.pi.OPENAI_BASE_URL, "https://e2e.example/v1");
    assert.deepEqual(state.settings.piProviderProxy, {
      wb: { mode: "custom", env: { HTTP_PROXY: "http://127.0.0.1:7890" } },
      internal: { mode: "direct" },
    });
    assert.ok(state.settings.quickPrompts.some((q) => q.label === "复盘" && q.content.includes("复盘")));

    // reload and verify
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => document.getElementById("settings-status")?.textContent?.includes("已加载"),
    );
    const cliVal = await page.$eval('input[data-cli-key="pi"]', (el) => el.value);
    assert.equal(cliVal, "/tmp/e2e-fake-pi");
    const piDefModel = await page.$eval('input[data-default-model="pi"]', (el) => el.value);
    const piDefEffort = await page.$eval('select[data-default-effort="pi"]', (el) => el.value);
    assert.equal(piDefModel, "wb/cn:glm-5.3");
    assert.equal(piDefEffort, "high");
    assert.equal(await page.$eval(wbProxy, (el) => el.value), "http://127.0.0.1:7890");
    assert.equal(await page.$eval('[data-pi-provider-row="internal"] [data-pi-provider-mode]', (el) => el.value), "direct");
    await page.select(wbMode, "inherit");
    await page.click("#btn-save-settings");
    await page.waitForFunction(() => document.getElementById("settings-status")?.textContent?.includes("已保存"));
    assert.deepEqual(state.settings.piProviderProxy, { internal: { mode: "direct" } });
    const envKeys = await page.$$eval(
      '[data-process-env-list="pi"] [data-process-env-key]',
      (els) => els.map((e) => e.value),
    );
    assert.ok(envKeys.includes("OPENAI_BASE_URL"));
    const labels = await page.$$eval(
      '[data-quick-field="label"]',
      (els) => els.map((e) => e.value),
    );
    assert.ok(labels.includes("复盘"));
    console.log("[e2e-medium] E5 global settings OK");

    // —— E6 detail continue + quick prompts ——
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('.card[data-id="task_done_1"]');
    const doneOrderBefore = await page.$$eval(
      "#list-done .card[data-id]",
      (els) => els.map((el) => el.getAttribute("data-id")),
    );
    assert.deepEqual(doneOrderBefore, ["task_done_2", "task_done_1"]);
    await page.click('.card[data-id="task_done_1"]');
    await page.waitForSelector("#detail-modal:not(.hidden)");
    await page.waitForSelector("#continue-row:not([hidden])");
    const lastReplyShown = await page.$eval(
      "#detail-last-reply-at",
      (el) => el.textContent?.trim() || "",
    );
    assert.equal(lastReplyShown, "2026/01/01 09:10:00");
    assert.equal(await page.$eval("#detail-total-duration", (el) => el.textContent), "2分钟38秒");
    const turnEndShown = await page.$eval(
      "#detail-output .output-turn-head .output-turn-end",
      (el) => el.textContent?.trim() || "",
    );
    assert.equal(turnEndShown, "结束时间 2026/01/01 09:00:00 · 时长 1分钟38秒");

    await page.waitForFunction(() => {
      const el = document.querySelector("#detail-meta-grid [data-copy-cmd]");
      const cmd = el?.getAttribute("data-copy-cmd") || "";
      return cmd.includes("/tmp/e2e-fake-pi") && cmd.includes("--session-id") && cmd.includes("sess_e2e_1");
    });
    const resumeCmd = await page.$eval(
      "#detail-meta-grid [data-copy-cmd]",
      (el) => el.getAttribute("data-copy-cmd"),
    );
    assert.equal(
      resumeCmd,
      "cd /tmp/agent-board-default && /tmp/e2e-fake-pi --session-id sess_e2e_1",
    );
    const resumeShown = await page.$eval(
      "#detail-meta-grid [data-copy-cmd] code",
      (el) => el.textContent,
    );
    assert.equal(resumeShown, resumeCmd);
    const resumeLabel = await page.$eval(
      "#detail-meta-grid",
      (grid) => [...grid.querySelectorAll(".meta-k")].some((el) => el.textContent === "继续会话"),
    );
    assert.equal(resumeLabel, true);

    // quick prompt buttons loaded from /api/settings
    await page.waitForFunction(() => {
      const box = document.getElementById("continue-quick-prompts");
      return box && !box.hidden && box.querySelector(".quick-prompt-btn");
    });
    await page.click('.quick-prompt-btn[data-target="continue-prompt"]');
    const filled = await page.$eval("#continue-prompt", (el) => el.value);
    assert.ok(filled.includes("三句话") || filled.includes("复盘"), `unexpected continue fill: ${filled}`);

    await page.click("#continue-prompt", { clickCount: 3 });
    await page.type("#continue-prompt", "E2E_CONTINUE_MARKER");
    await Promise.all([
      page.waitForFunction(() => {
        const hint = document.getElementById("continue-hint")?.textContent || "";
        // after continue, paintDetail refreshes; task stays succeeded in mock
        return true;
      }),
      page.click("#continue-btn"),
    ]);
    // allow fetch to complete
    await page.waitForFunction(
      () => {
        const t = window.__e2eContinueDone;
        return true;
      },
      { timeout: 2000 },
    ).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    const contTask = state.tasks.get("task_done_1");
    assert.ok(contTask);
    assert.ok(
      (contTask.prompts || []).some((p) => String(p.prompt).includes("E2E_CONTINUE_MARKER")),
      `prompts=${JSON.stringify(contTask.prompts)}`,
    );
    assert.ok((contTask.iteration || 1) >= 2);
    const doneOrderAfter = await page.$$eval(
      "#list-done .card[data-id]",
      (els) => els.map((el) => el.getAttribute("data-id")),
    );
    assert.deepEqual(doneOrderAfter, ["task_done_1", "task_done_2"]);
    console.log("[e2e-medium] E6 continue + quick prompts OK");

    // close detail
    await page.click("#detail-close");
    await page.waitForFunction(() =>
      document.getElementById("detail-modal")?.classList.contains("hidden"),
    );

    // A failed continuation must not present the previous answer as the current reply.
    const failedRoundError = "agy produced no output: headless mode automatically denied read_file permission.";
    state.tasks.set("task_failed_round", {
      ...makeTask({
        id: "task_failed_round",
        workspaceId: "ws_default",
        kind: "agy",
        status: "failed",
        iteration: 2,
        prompt: "核对 D04",
        outputs: [{ iteration: 1, text: "第一轮核对结果", at: "2026-01-01T01:00:00.000Z" }],
      }),
      output: "第一轮核对结果",
      error: failedRoundError,
      exitCode: 0,
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('.card[data-id="task_failed_round"]');
    await page.click('.card[data-id="task_failed_round"]');
    const firstRound = '#detail-output [data-iteration="1"]';
    const failedRound = '#detail-output [data-iteration="2"]';
    await page.waitForSelector(failedRound);
    assert.equal(await page.$eval(`${firstRound} .output-turn-reply-label`, (el) => el.textContent), "历史回复");
    assert.equal((await page.$eval(`${firstRound} .output-turn-body`, (el) => el.textContent)).trim(), "第一轮核对结果");
    assert.equal(await page.$eval(`${failedRound} .output-turn-body`, (el) => el.textContent), "本轮执行失败，未生成回复");
    assert.equal(await page.$eval("#output-hint", (el) => el.textContent), "共 2 轮 · 第 2 轮失败，未生成回复");
    await page.waitForSelector("#detail-error:not([hidden])");
    assert.equal(await page.$eval("#detail-error", (el) => el.textContent), failedRoundError);
    await page.click("#detail-close");

    // Total duration advances even when the agent has no new SSE events.
    await page.click('.card[data-id="task_live_duration"]');
    await page.waitForSelector("#detail-modal:not(.hidden)");
    await page.waitForFunction(() => document.getElementById("detail-total-duration")?.textContent !== "—");
    const liveDuration = await page.$eval("#detail-total-duration", (el) => el.textContent);
    await page.waitForFunction((previous) => {
      const value = document.getElementById("detail-total-duration")?.textContent;
      return value && value !== "—" && value !== previous;
    }, { timeout: 4000 }, liveDuration);
    await page.click("#detail-close");

    // —— E7 image upload mock on create form + default model/effort on create modal ——
    await page.click("#btn-new");
    await page.waitForSelector("#create-modal:not(.hidden)");
    await page.waitForSelector("#create-prompt");
    await page.waitForFunction(
      () => document.getElementById("create-model")?.value === "wb/cn:glm-5.3",
    );
    assert.equal(await page.$eval("#create-model", (el) => el.value), "wb/cn:glm-5.3");
    assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "high");

    // switching Agent in create modal applies that agent's default model and thinking effort
    await page.select('#create-form select[name="kind"]', "claude");
    assert.equal(await page.$eval("#create-model", (el) => el.value), "opus");
    assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "max");
    await page.select('#create-form select[name="kind"]', "pi");
    assert.equal(await page.$eval("#create-model", (el) => el.value), "wb/cn:glm-5.3");
    assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "high");

    const uploaded = await page.evaluate(async () => {
      const bytes = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
        0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
        0x00, 0x05, 0xfe, 0x02, 0xfe, 0xa7, 0x35, 0x81, 0x84, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
        0x44, 0xae, 0x42, 0x60, 0x82,
      ]);
      const file = new File([bytes], "dot.png", { type: "image/png" });
      const input = document.querySelector('.prompt-img-file[data-for="create-prompt"]');
      if (!input) return { ok: false, reason: "no file input" };
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      // wait for markdown insert
      for (let i = 0; i < 50; i++) {
        const v = document.getElementById("create-prompt")?.value || "";
        if (v.includes("/uploads/")) return { ok: true, value: v };
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        ok: false,
        reason: "timeout",
        value: document.getElementById("create-prompt")?.value || "",
        status: document.querySelector('.prompt-img-status[data-for="create-prompt"]')?.textContent || "",
      };
    });
    assert.ok(uploaded.ok, `image upload failed: ${JSON.stringify(uploaded)}`);
    assert.match(uploaded.value, /!\[.*\]\(\/uploads\/e2e_\d+\.png\)/);
    assert.ok(state.uploads.length >= 1);
    console.log("[e2e-medium] E7 image upload mock OK");
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
  console.log("[e2e-medium] all passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
