import assert from "node:assert/strict";
import { createState, createMockServer, json, readBody, listen, launchBrowser, makeTask } from "./harness.mjs";

const original = makeTask({
  id: "handoff-task", kind: "pi", model: "pi-model", status: "succeeded", sessionId: "old-session",
  workspaceId: "ws_default", prompt: "Original requirements",
  outputs: [{ iteration: 1, text: "Existing progress" }],
  prompts: [{ iteration: 1, prompt: "Original requirements" }],
});
const running = makeTask({ id: "running-task", status: "running", workspaceId: "ws_default" });
const state = createState({ tasks: [original, running] });
state.agentModels.pi = [{ model: "pi-model", thinkingEfforts: [] }];
state.agentModels.claude = [{ model: "opus", thinkingEfforts: [] }];
let calls = 0;
let body;
const server = createMockServer(state, async (req, res, url) => {
  if (req.method !== "POST" || url.pathname !== `/api/tasks/${original.id}/handoff`) return false;
  calls++;
  body = await readBody(req);
  if (calls === 1) {
    json(res, 409, { error: "上一轮 Agent 进程尚未退出" });
    return true;
  }
  const task = {
    ...original, kind: "claude", model: "opus", iteration: 2, status: "queued", sessionId: undefined,
    updatedAt: new Date().toISOString(),
    prompts: [...original.prompts, { iteration: 2, prompt: "转交：pi → claude（opus）" }],
  };
  state.tasks.set(task.id, task);
  json(res, 200, { task });
  return true;
});
const { base } = await listen(server);
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(base, { waitUntil: "domcontentloaded" });
  const openTask = async (id) => {
    const card = `.card[data-id="${id}"]`;
    await page.waitForSelector(card);
    await page.click(card);
    await page.waitForFunction((id) => document.querySelector("#detail-task-id")?.textContent === id, {}, id);
  };
  await openTask(running.id);
  assert.equal(await page.$eval("#detail-handoff-btn", (btn) => btn.disabled), true);
  await page.click("#detail-close");
  await openTask(original.id);
  await page.click("#detail-handoff-btn");
  await page.waitForSelector("#handoff-dialog[open]");
  assert.equal(await page.$eval("#handoff-submit", (btn) => btn.disabled), true);
  const kinds = await page.$$eval("#handoff-kind option", (options) => options.map((option) => option.value));
  assert.ok(kinds.includes("claude"));
  assert.ok(!kinds.includes("pi") && !kinds.includes("grok"));
  await page.keyboard.press("Escape");
  await page.waitForSelector("#handoff-dialog[open]", { hidden: true });
  assert.equal(calls, 0);
  assert.equal(await page.$eval("#detail-modal", (el) => el.classList.contains("hidden")), false);
  await page.click("#detail-handoff-btn");
  await page.select("#handoff-kind", "claude");
  await page.click("#handoff-model");
  const option = '#handoff-model-dropdown:not(.hidden) [data-value="opus"]';
  await page.waitForSelector(option);
  assert.equal(await page.$('#handoff-model-dropdown [data-value="pi-model"]'), null);
  await page.click(option);
  await page.click("#handoff-submit");
  await page.waitForSelector("#handoff-error:not([hidden])");
  assert.match(await page.$eval("#handoff-error", (el) => el.textContent), /尚未退出/);
  assert.equal(await page.$eval("#handoff-model", (el) => el.value), "opus");
  await page.click("#handoff-submit");
  await page.waitForSelector("#handoff-dialog[open]", { hidden: true });
  await page.waitForFunction(() => document.querySelector("#detail-sub")?.textContent.includes("claude ·"));
  assert.deepEqual(body, { kind: "claude", model: "opus", iteration: 1 });
  const progress = await page.$eval("#detail-output", (el) => el.textContent);
  assert.match(progress, /Existing progress/);
  assert.match(progress, /pi → claude/);
  assert.deepEqual(errors, []);
  console.log("[e2e-handoff] passed");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
