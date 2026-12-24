/**
 * E2E E1–E4: workspace delete/edit, create draft/todo, move lane, bulk-delete skip.
 * Uses shared mock API harness (no production DB).
 */
import assert from "node:assert/strict";
import {
  createState,
  createMockServer,
  readBody,
  json,
  listen,
  launchBrowser,
  openWsContextMenu,
  dragCardToLane,
  makeTask,
} from "./harness.mjs";

async function waitDialog(page, action, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("dialog timeout")), timeout);
    page.once("dialog", async (dialog) => {
      clearTimeout(timer);
      const message = dialog.message();
      const type = dialog.type();
      if (action === "accept") await dialog.accept();
      else await dialog.dismiss();
      resolve({ message, type });
    });
  });
}

async function clickCtx(page, action) {
  await page.evaluate((a) => {
    document.querySelector(`[data-action="${a}"]`)?.click();
  }, action);
}

async function closeDetailIfOpen(page) {
  const open = await page.evaluate(() => {
    const m = document.getElementById("detail-modal");
    return m && !m.classList.contains("hidden");
  });
  if (open) {
    await page.click("#detail-close");
    await page.waitForFunction(() =>
      document.getElementById("detail-modal")?.classList.contains("hidden"),
    );
  }
}

async function selectWorkspace(page, id) {
  await page.evaluate((wsId) => {
    document.querySelector(`.ws-item[data-workspace-id="${wsId}"]`)?.click();
  }, id);
  await page.waitForFunction(
    (wsId) =>
      document.querySelector(`.ws-item[data-workspace-id="${wsId}"]`)?.classList.contains("active"),
    {},
    id,
  );
}

async function expectWorkspaceCounts(page, workspaceId, fullExpected) {
  // 侧栏不显示归档数量，也不计入总数
  const expected = fullExpected.slice(0, 4);
  await page.waitForFunction((id, counts) => {
    const item = document.querySelector(`.ws-item[data-workspace-id="${id}"]`);
    if (!item) return false;
    const actual = [...item.querySelectorAll(".ws-lane-count")].map((el) => Number(el.textContent));
    const total = counts.reduce((sum, count) => sum + count, 0);
    return JSON.stringify(actual) === JSON.stringify(counts)
      && item.querySelector(".ws-item-count")?.textContent === `${total} 个任务`;
  }, {}, workspaceId, expected);
}

async function createViaUi(page, { mode, title, prompt, model }) {
  if (mode === "todo") await page.click("#btn-new-todo");
  else await page.click("#btn-new");
  await page.waitForSelector("#create-modal:not(.hidden)");
  await page.click('input[name="title"]', { clickCount: 3 });
  await page.type('input[name="title"]', title);
  await page.click("#create-prompt", { clickCount: 3 });
  await page.type("#create-prompt", prompt);
  if (model) await page.type("#create-model", model);
  await Promise.all([
    page.waitForSelector("#detail-modal:not(.hidden)"),
    page.click("#create-submit"),
  ]);
}

async function main() {
  const state = createState();
  state.workspaces.get("ws_default").settings = { skills: ["docs/deploy.md"] };
  const sshRequests = [];
  const server = createMockServer(state, async (req, res, url) => {
    if (url.pathname !== "/api/browse/ssh" || req.method !== "POST") return false;
    sshRequests.push(await readBody(req));
    json(res, 200, { path: "/srv/my app", parent: "/srv", entries: [] });
    return true;
  });
  const { base } = await listen(server);
  console.log(`[e2e-board] mock server ${base}`);

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);

    // Clear sticky workspace selection from prior runs
    await page.goto(base + "/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => localStorage.removeItem("agent-board.workspaceId"));
    await page.goto(base + "/", { waitUntil: "networkidle2" });
    await page.waitForSelector(".ws-item");

    // ─── E1: right-click delete ───
    // E1a: cancel confirm → workspace stays
    {
      const dlgP = waitDialog(page, "dismiss");
      assert.equal((await openWsContextMenu(page, "ws_extra")).ok, true);
      await clickCtx(page, "delete");
      const dlg = await dlgP;
      assert.match(dlg.message, /删除工作区/);
      await page.waitForSelector('.ws-item[data-workspace-id="ws_extra"]');
      console.log("[e2e-board] E1a delete cancel ok");
    }

    // E1b: default workspace → error alert
    {
      const confirmP = waitDialog(page, "accept");
      assert.equal((await openWsContextMenu(page, "ws_default")).ok, true);
      await clickCtx(page, "delete");
      await confirmP;
      const alertP = waitDialog(page, "accept");
      const alert = await alertP;
      assert.match(alert.message, /cannot delete the default workspace|默认/);
      await page.waitForSelector('.ws-item[data-workspace-id="ws_default"]');
      console.log("[e2e-board] E1b default delete blocked ok");
    }

    // E1c: workspace with tasks → error alert
    {
      const task = makeTask({
        id: "task_on_extra",
        workspaceId: "ws_extra",
        cwd: "/tmp/agent-board-extra",
        title: "占用任务",
        status: "draft",
        prompt: "keep ws alive",
      });
      state.tasks.set(task.id, task);
      // refresh list so count updates (optional); delete checks server-side
      const confirmP = waitDialog(page, "accept");
      assert.equal((await openWsContextMenu(page, "ws_extra")).ok, true);
      await clickCtx(page, "delete");
      await confirmP;
      const alertP = waitDialog(page, "accept");
      const alert = await alertP;
      assert.match(alert.message, /still has tasks|任务/);
      await page.waitForSelector('.ws-item[data-workspace-id="ws_extra"]');
      state.tasks.delete(task.id);
      console.log("[e2e-board] E1c has-tasks delete blocked ok");
    }

    // E1d: empty non-default → deleted from sidebar
    {
      const confirmP = waitDialog(page, "accept");
      assert.equal((await openWsContextMenu(page, "ws_extra")).ok, true);
      await clickCtx(page, "delete");
      await confirmP;
      await page.waitForFunction(
        () => !document.querySelector('.ws-item[data-workspace-id="ws_extra"]'),
      );
      assert.equal(state.workspaces.has("ws_extra"), false);
      console.log("[e2e-board] E1d delete success ok");
    }

    // Restore ws_extra for later tests / edit
    {
      const now = new Date().toISOString();
      state.workspaces.set("ws_extra", {
        id: "ws_extra",
        name: "可删工作区",
        path: "/tmp/agent-board-extra",
        createdAt: now,
        updatedAt: now,
      });
      await page.reload({ waitUntil: "networkidle2" });
      await page.waitForSelector('.ws-item[data-workspace-id="ws_extra"]');
    }

    // ─── E2: right-click edit name/path reflects sidebar ───
    {
      await selectWorkspace(page, "ws_extra");
      assert.equal((await openWsContextMenu(page, "ws_extra")).ok, true);
      await clickCtx(page, "edit");
      await page.waitForSelector("#ws-modal:not(.hidden)");
      const title = await page.$eval("#ws-modal-title", (el) => el.textContent);
      assert.match(title || "", /编辑/);

      await page.click("#ws-name", { clickCount: 3 });
      await page.keyboard.press("Backspace");
      await page.type("#ws-name", "改名后的空间");
      await page.click("#ws-path", { clickCount: 3 });
      await page.keyboard.press("Backspace");
      await page.type("#ws-path", "/tmp/agent-board-renamed");
      await page.click("#ws-modal-submit");
      await page.waitForSelector("#ws-modal.hidden");

      await page.waitForFunction(() => {
        const name = document.querySelector(
          '.ws-item[data-workspace-id="ws_extra"] .ws-item-name',
        )?.textContent;
        const path = document.querySelector(
          '.ws-item[data-workspace-id="ws_extra"] .ws-item-path',
        )?.textContent;
        return name === "改名后的空间" && path === "/tmp/agent-board-renamed";
      });
      const banner = await page.evaluate(() => ({
        name: document.getElementById("ws-banner-name")?.textContent,
        path: document.getElementById("ws-banner-path")?.textContent,
      }));
      assert.equal(banner.name, "改名后的空间");
      assert.equal(banner.path, "/tmp/agent-board-renamed");
      assert.equal(state.workspaces.get("ws_extra")?.name, "改名后的空间");
      console.log("[e2e-board] E2 edit reflects sidebar ok");
    }

    // ─── E3: create draft / todo into lanes ───
    {
      await selectWorkspace(page, "ws_default");
      await createViaUi(page, {
        mode: "draft",
        title: "E3草稿初始",
        prompt: "写一份单元测试计划",
      });
      await page.waitForSelector("#detail-title-edit-btn");
      await page.click("#detail-title-edit-btn");
      await page.waitForSelector("#detail-title-editor:not([hidden])");
      await page.click("#detail-title-input", { clickCount: 3 });
      await page.keyboard.press("Backspace");
      await page.type("#detail-title-input", "E3草稿");
      await page.click("#detail-title-save");
      await page.waitForFunction(
        () =>
          document.getElementById("detail-title-editor")?.hidden === true &&
          document.getElementById("detail-title")?.textContent === "E3草稿",
      );
      await closeDetailIfOpen(page);
      await page.waitForFunction(() =>
        [...document.querySelectorAll("#list-draft .card .card-title")].some((el) =>
          (el.textContent || "").includes("E3草稿"),
        ),
      );
      const draftIds = [...state.tasks.values()]
        .filter((t) => t.title === "E3草稿")
        .map((t) => t.id);
      assert.equal(draftIds.length, 1);
      assert.equal(state.tasks.get(draftIds[0])?.status, "draft");
      await expectWorkspaceCounts(page, "ws_default", [1, 0, 0, 0, 0]);
      console.log("[e2e-board] E3 draft lane ok");

      await createViaUi(page, {
        mode: "todo",
        title: "E3Todo",
        prompt: "立刻开始跑检查",
      });
      await closeDetailIfOpen(page);
      await page.waitForFunction(() =>
        [...document.querySelectorAll("#list-todo .card .card-title")].some((el) =>
          (el.textContent || "").includes("E3Todo"),
        ),
      );
      const todo = [...state.tasks.values()].find((t) => t.title === "E3Todo");
      assert.ok(todo);
      assert.equal(todo.status, "queued");
      await expectWorkspaceCounts(page, "ws_default", [1, 1, 0, 0, 0]);
      console.log("[e2e-board] E3 todo lane ok");
    }

    // ─── E4: move to lane + bulk delete skips undeletable ───
    {
      // Seed a fresh draft for move (avoid relying on prior create alone)
      const moveId = "task_move_1";
      state.tasks.set(
        moveId,
        makeTask({
          id: moveId,
          workspaceId: "ws_default",
          cwd: "/tmp/agent-board-default",
          title: "待拖草稿",
          status: "draft",
          prompt: "move me",
        }),
      );
      await page.reload({ waitUntil: "networkidle2" });
      await page.waitForSelector(`.card[data-id="${moveId}"]`);
      await selectWorkspace(page, "ws_default");

      await dragCardToLane(page, moveId, "done");
      await page.waitForFunction(
        (id) => Boolean(document.querySelector(`#list-done .card[data-id="${id}"]`)),
        {},
        moveId,
      );
      assert.equal(state.tasks.get(moveId)?.status, "stopped");
      await expectWorkspaceCounts(page, "ws_default", [1, 1, 0, 1, 0]);
      console.log("[e2e-board] E4 move to done ok");

      // Bulk delete: draft (ok) + running (skip)
      const delOk = "task_del_ok";
      const delSkip = "task_del_skip";
      state.tasks.set(
        delOk,
        makeTask({
          id: delOk,
          workspaceId: "ws_default",
          cwd: "/tmp/agent-board-default",
          title: "可删草稿",
          status: "draft",
          prompt: "delete me",
        }),
      );
      state.tasks.set(
        delSkip,
        makeTask({
          id: delSkip,
          workspaceId: "ws_default",
          cwd: "/tmp/agent-board-default",
          title: "进行中不可删",
          status: "running",
          prompt: "keep me",
          summary: "busy",
        }),
      );
      await page.reload({ waitUntil: "networkidle2" });
      await page.waitForSelector(`.card[data-id="${delOk}"]`);
      await page.waitForSelector(`.card[data-id="${delSkip}"]`);
      await selectWorkspace(page, "ws_default");

      await page.evaluate((ids) => {
        for (const id of ids) {
          const check = document.querySelector(`.card[data-id="${id}"] .card-check`);
          if (check && !check.checked) check.click();
        }
      }, [delOk, delSkip]);
      await page.waitForSelector("#bulk-bar:not(.hidden)");

      const confirmP = waitDialog(page, "accept");
      await page.click("#bulk-delete");
      const confirm = await confirmP;
      assert.match(confirm.message, /确认删除/);
      assert.match(confirm.message, /跳过/);

      const alertP = waitDialog(page, "accept");
      const alert = await alertP;
      assert.match(alert.message, /跳过.*不可删|已删除/);

      await page.waitForFunction(
        (okId, skipId) =>
          !document.querySelector(`.card[data-id="${okId}"]`) &&
          Boolean(document.querySelector(`.card[data-id="${skipId}"]`)),
        {},
        delOk,
        delSkip,
      );
      assert.equal(state.tasks.has(delOk), false);
      assert.equal(state.tasks.has(delSkip), true);
      await expectWorkspaceCounts(page, "ws_default", [1, 1, 1, 1, 0]);
      console.log("[e2e-board] E4 bulk-delete skip ok");
    }

    // E5: worktree checkbox follows eligibility, defaults off, submit sets cwd.
    {
      state.workspaces.get("ws_default").gitWorktreeEligible = false;
      state.workspaces.get("ws_extra").gitWorktreeEligible = true;
      await selectWorkspace(page, "ws_default");
      await page.click("#btn-new");
      await page.waitForSelector("#create-modal:not(.hidden)");
      await page.waitForFunction(
        () => document.getElementById("create-use-worktree-label")?.dataset.elig === "no",
      );
      assert.equal(
        await page.$eval("#create-use-worktree-label", (el) => el.hidden),
        true,
      );
      await page.click("#create-close");
      await page.waitForSelector("#create-modal.hidden");

      await selectWorkspace(page, "ws_extra");
      await page.click("#btn-new");
      await page.waitForSelector("#create-modal:not(.hidden)");
      await page.waitForFunction(
        () => document.getElementById("create-use-worktree-label")?.dataset.elig === "yes",
      );
      assert.equal(await page.$eval("#create-use-worktree", (el) => el.checked), false);
      assert.equal(
        await page.$eval("#create-use-worktree-label", (el) => el.hidden),
        false,
      );
      assert.match(
        await page.$eval("#create-use-worktree-label", (el) => el.textContent || ""),
        /在 git worktree 中启动/,
      );
      await page.click("#create-close");
      await page.click("#btn-new");
      await page.waitForFunction(
        () => document.getElementById("create-use-worktree-label")?.dataset.elig === "yes",
      );
      assert.equal(await page.$eval("#create-use-worktree", (el) => el.checked), false);

      await page.click("#create-use-worktree");
      assert.equal(await page.$eval("#create-use-worktree", (el) => el.checked), true);
      await selectWorkspace(page, "ws_default");
      await page.waitForFunction(
        () => document.getElementById("create-use-worktree-label")?.dataset.elig === "no",
      );
      assert.equal(await page.$eval("#create-use-worktree", (el) => el.checked), false);
      assert.equal(
        await page.$eval("#create-use-worktree-label", (el) => el.hidden),
        true,
      );
      await selectWorkspace(page, "ws_extra");
      await page.waitForFunction(
        () => document.getElementById("create-use-worktree-label")?.dataset.elig === "yes",
      );
      assert.equal(await page.$eval("#create-use-worktree", (el) => el.checked), false);

      await page.click("#create-use-worktree");
      await page.click('input[name="title"]', { clickCount: 3 });
      await page.type('input[name="title"]', "worktree 任务");
      await page.click("#create-prompt", { clickCount: 3 });
      await page.type("#create-prompt", "在 worktree 里做");
      await Promise.all([
        page.waitForSelector("#detail-modal:not(.hidden)"),
        page.click("#create-submit"),
      ]);
      const created = [...state.tasks.values()].find((t) => t.title === "worktree 任务");
      assert.ok(created);
      assert.equal(created.workspaceId, "ws_extra");
      assert.match(created.cwd, /\/\.agent-board\/worktrees\/task_e2e_/);
      assert.equal(created.worktree?.owned, true);
      assert.equal(created.worktree?.branch, `agent-board/${created.id}`);

      const dlgP = waitDialog(page, "dismiss");
      await page.click("#delete-btn");
      const dlg = await dlgP;
      assert.match(dlg.message, /worktree/);
      assert.match(dlg.message, /移除/);
      assert.equal(state.tasks.has(created.id), true);
      await page.click("#detail-close");
      console.log("[e2e-board] E5 worktree checkbox ok");
    }

    // E6: database model picker with fuzzy search, thinking effort select (with default value), and Agent linkage in Create Draft & Create Todo.
    {
      const dropdownModels = () =>
        page.$$eval("#create-model-dropdown .model-option:not(.model-option-default)", (els) =>
          els.map((el) => el.dataset.value),
        );
      const effortOptions = () =>
        page.$$eval("#create-thinking-effort option", (els) => els.map((el) => el.value));
      await selectWorkspace(page, "ws_default");

      // Without a saved preference, the board leaves effort unset.
      await page.click("#btn-new");
      await page.waitForSelector("#create-modal:not(.hidden)");
      assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "");
      await page.click("#create-model");
      await page.waitForSelector("#create-model-dropdown:not(.hidden)");
      assert.deepEqual(await dropdownModels(), [
        "wb/cn:deepseek-v4.1-flash",
        "wb/cn:glm-5.3",
        "api/claude-haiku-4-5",
      ]);
      assert.equal(
        await page.$('#create-model-dropdown .model-option-efforts'),
        null,
      );

      // Fuzzy search filters options and clicking selects the model
      await page.type("#create-model", "glm");
      assert.deepEqual(await dropdownModels(), ["wb/cn:glm-5.3"]);
      await page.click('#create-model-dropdown .model-option[data-value="wb/cn:glm-5.3"]');
      assert.equal(await page.$eval("#create-model", (el) => el.value), "wb/cn:glm-5.3");
      assert.deepEqual(await effortOptions(), ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
      assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "");

      // Switching Agent updates the options without forcing a concrete effort.
      await page.select('#create-form select[name="kind"]', "claude");
      assert.equal(await page.$eval("#create-model", (el) => el.value), "");
      assert.deepEqual(await effortOptions(), ["", "low", "medium", "high", "xhigh", "max"]);
      assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "");
      await page.click("#create-model");
      assert.deepEqual(await dropdownModels(), ["sonnet", "opus", "haiku"]);

      // Free-text input not in DB model list is rejected/reverted on blur or submit
      await page.type("#create-model", "not-in-db-model");
      await page.click('input[name="title"]');
      await page.waitForFunction(() => document.getElementById("create-model")?.value === "");

      // Switch back to pi and create a draft with fuzzy-searched model and selected thinking effort
      await page.select('#create-form select[name="kind"]', "pi");
      await page.click("#create-model");
      await page.type("#create-model", "dpv41");
      assert.deepEqual(await dropdownModels(), ["wb/cn:deepseek-v4.1-flash"]);
      await page.keyboard.press("Enter");
      assert.equal(await page.$eval("#create-model", (el) => el.value), "wb/cn:deepseek-v4.1-flash");
      await page.select("#create-thinking-effort", "high");
      await page.type('input[name="title"]', "数据库模型草稿");
      await page.type("#create-prompt", "/");
      await page.waitForSelector("#create-skills [role=option]");
      assert.deepEqual(await page.$$eval("#create-skills button", rows => rows.map(r => r.textContent)), ["/docs/deploy.md", "/pi-review"]);
      await page.type("#create-prompt", "p"); // Without arrow navigation Tab completes the first match.
      await page.keyboard.press("Tab");
      assert.equal(await page.$eval("#create-prompt", el => el.value), "/docs/deploy.md ");
      assert.equal(await page.evaluate(() => document.activeElement.id), "create-prompt");
      await page.$eval("#create-prompt", el => el.select());
      await page.keyboard.type("/rev");
      await page.waitForSelector("#create-skills button");
      await page.click("#create-skills button");
      assert.equal(await page.$eval("#create-prompt", el => el.value), "/pi-review ");
      await page.type("#create-prompt", "use db model in draft");
      await Promise.all([
        page.waitForSelector("#detail-modal:not(.hidden)"),
        page.click("#create-submit"),
      ]);
      const createdDraft = [...state.tasks.values()].find((t) => t.title === "数据库模型草稿");
      assert.equal(createdDraft?.model, "wb/cn:deepseek-v4.1-flash");
      assert.equal(createdDraft?.thinkingEffort, "high");
      await closeDetailIfOpen(page);

      // Clearing the effort survives a model change and is sent explicitly.
      await page.click("#btn-new-todo");
      await page.waitForSelector("#create-modal:not(.hidden)");
      await page.select('#create-form select[name="kind"]', "codex");
      await page.select("#create-thinking-effort", "high");
      await page.select("#create-thinking-effort", "");
      await page.click("#create-model");
      assert.deepEqual(await dropdownModels(), ["gpt-6.1-terra", "gpt-6.1-sol"]);
      await page.click('#create-model-dropdown .model-option[data-value="gpt-6.1-terra"]');
      assert.equal(await page.$eval("#create-thinking-effort", (el) => el.value), "");
      await page.type('input[name="title"]', "数据库模型Todo");
      await page.type("#create-prompt", "use db model in todo");
      const [createRequest] = await Promise.all([
        page.waitForRequest(req => req.url().endsWith("/api/tasks") && req.method() === "POST"),
        page.waitForSelector("#detail-modal:not(.hidden)"),
        page.click("#create-submit"),
      ]);
      assert.equal(JSON.parse(createRequest.postData()).thinkingEffort, "");
      const createdTodo = [...state.tasks.values()].find((t) => t.title === "数据库模型Todo");
      assert.equal(createdTodo?.kind, "codex");
      assert.equal(createdTodo?.model, "gpt-6.1-terra");
      assert.equal(createdTodo?.thinkingEffort, undefined);
      assert.equal(createdTodo?.status, "queued");

      await page.type("#continue-prompt", "/");
      await page.waitForSelector("#continue-skills button");
      const highlightedSkill = () => page.$eval('#continue-skills [aria-selected="true"]', el => el.textContent);
      await page.keyboard.press("ArrowDown");
      assert.equal(await highlightedSkill(), "/codex-review");
      await page.keyboard.press("ArrowUp");
      assert.equal(await highlightedSkill(), "/docs/deploy.md");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Tab");
      assert.equal(await page.$eval("#continue-prompt", el => el.value), "/codex-review ");
      assert.equal(await page.$("#followup-queue .followup-item"), null);
      await page.$eval("#continue-prompt", el => el.select());
      await page.keyboard.press("Backspace");

      // While task is active, pressing Enter in #continue-prompt queues up to 5 pending prompts without stopping the task
      for (let i = 1; i <= 5; i++) {
        await page.click("#continue-prompt");
        await page.type("#continue-prompt", `待办提示词 ${i}`);
        await page.keyboard.press("Enter");
        await page.waitForFunction((n) => document.querySelectorAll(".followup-item").length === n
          && document.querySelector("#continue-prompt").value === "", {}, i);
      }
      assert.equal(state.tasks.get(createdTodo.id)?.status, "queued");
      const queuedTexts = await page.$$eval("#followup-queue .followup-text", (els) =>
        els.map((el) => el.textContent),
      );
      assert.deepEqual(queuedTexts, [
        "待办提示词 1",
        "待办提示词 2",
        "待办提示词 3",
        "待办提示词 4",
        "待办提示词 5",
      ]);
      // 6th item is rejected with limit error
      await page.type("#continue-prompt", "待办提示词 6");
      await page.keyboard.press("Enter");
      assert.equal(await page.$$eval("#followup-queue .followup-item", (els) => els.length), 5);
      await page.waitForSelector("#continue-error:not([hidden])");
      assert.match(await page.$eval("#continue-error", (el) => el.textContent || ""), /最多 5 条/);
      assert.equal(await page.$eval("#continue-prompt", (el) => el.value), "待办提示词 6");

      // Recreate the page, not just the modal: the only surviving queue is in the mock API.
      await closeDetailIfOpen(page);
      await page.reload({ waitUntil: "domcontentloaded" });
      const openTodo = async () => {
        const selector = `.card[data-id="${createdTodo.id}"]`;
        await page.waitForSelector(selector);
        await page.click(selector);
        await page.waitForSelector("#detail-modal:not(.hidden) .followup-item");
      };
      await openTodo();
      assert.deepEqual(await page.$$eval(".followup-text", els => els.map(el => el.textContent)), queuedTexts);
      const [first, second, third] = createdTodo.followups;

      // Right-side buttons on each todo item: "发送至当前会话" (without interrupting task) and "删除待办"
      const actionLabels = await page.$eval("#followup-queue .followup-item", (el) => ({
        send: el.querySelector(".followup-send")?.textContent?.trim(),
        remove: el.querySelector(".followup-remove")?.textContent?.trim(),
      }));
      assert.equal(actionLabels.send, "发送至当前会话");
      assert.equal(actionLabels.remove, "删除待办");

      // Click "删除待办" on item 2 ("待办提示词 2")
      await page.click(`.followup-remove[data-followup-id="${second.id}"]`);
      await page.waitForFunction(() => document.querySelectorAll(".followup-item").length === 4);
      assert.deepEqual(
        await page.$$eval("#followup-queue .followup-text", (els) => els.map((el) => el.textContent)),
        ["待办提示词 1", "待办提示词 3", "待办提示词 4", "待办提示词 5"],
      );

      // Click "发送至当前会话" on item 1 ("待办提示词 1") — sends to current session without interrupting task
      await page.click(`.followup-send[data-followup-id="${first.id}"]`);
      await page.waitForFunction(
        () => document.querySelectorAll("#followup-queue .followup-item").length === 3,
      );
      assert.equal(state.tasks.get(createdTodo.id)?.status, "queued");
      assert.match(state.tasks.get(createdTodo.id)?.prompts?.[0]?.prompt || "", /待办提示词 1/);
      assert.deepEqual(
        await page.$$eval("#followup-queue .followup-text", (els) => els.map((el) => el.textContent)),
        ["待办提示词 3", "待办提示词 4", "待办提示词 5"],
      );

      // Archived items are read-only except for an explicit continue of the stored head.
      await closeDetailIfOpen(page);
      createdTodo.status = "archived";
      createdTodo.updatedAt = new Date().toISOString();
      await openTodo();
      await page.waitForSelector(".followup-remove:disabled");
      assert.equal(await page.$(".followup-actions button:not(:disabled)"), null);
      await page.waitForSelector("#continue-btn:not(:disabled)");
      await page.select("#continue-thinking-effort", "high");
      const [request] = await Promise.all([
        page.waitForRequest(req => req.url().endsWith(`/followups/${third.id}/continue`)),
        page.click("#continue-btn"),
      ]);
      assert.deepEqual(JSON.parse(request.postData()), { thinkingEffort: "high" });
      await page.waitForFunction(() => document.querySelectorAll(".followup-item").length === 2);
      assert.equal(createdTodo.prompts.at(-1).prompt, third.prompt);
      await closeDetailIfOpen(page);
      // Empty continue retries an undelivered AGY turn before the next queued item.
      const retryTask = makeTask({
        id: "agy_retry", workspaceId: createdTodo.workspaceId, kind: "agy", status: "failed",
        lastEvent: "agy_prompt_undelivered", iteration: 2, sessionId: "fixture-retry",
      });
      retryTask.followups = [{ id: "later", prompt: "下一项" }];
      state.tasks.set(retryTask.id, retryTask);
      await page.reload({ waitUntil: "domcontentloaded" });
      const retrySelector = `.card[data-id="${retryTask.id}"]`;
      await page.waitForSelector(retrySelector);
      await page.click(retrySelector);
      await page.waitForSelector("#detail-modal:not(.hidden) .followup-item");
      assert.match(await page.$eval("#continue-btn", el => el.textContent), /未送达/);
      const [retry] = await Promise.all([
        page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/continue")),
        page.click("#continue-btn"),
      ]);
      assert.ok(retry.url().endsWith(`/api/tasks/${retryTask.id}/continue`));
      await closeDetailIfOpen(page);
      // A timeout after init is not proof of non-delivery. Review only edits the draft.
      const previous = "表格默认按时间倒序";
      const uncertain = makeTask({
        id: "agy_uncertain", workspaceId: createdTodo.workspaceId, kind: "agy", status: "failed",
        sessionId: "fixture-uncertain", lastEvent: "agy_prompt_uncertain", iteration: 2,
        prompts: [{ iteration: 1, prompt: "检查列表" }, { iteration: 2, prompt: previous }],
      });
      uncertain.followups = [{ id: "pending", prompt: "下一项" }];
      state.tasks.set(uncertain.id, uncertain);
      await page.reload({ waitUntil: "domcontentloaded" });
      const selector = `.card[data-id="${uncertain.id}"]`;
      await page.waitForSelector(selector);
      await page.click(selector);
      await page.waitForSelector("#agy-delivery-warning:not([hidden])");
      await page.click("#continue-btn");
      await page.waitForSelector("#continue-error:not([hidden])");
      await page.type("#continue-prompt", "先检查是否已完成");
      await page.click("#review-agy-prompt");
      await page.click("#review-agy-prompt");
      const reviewed = `${previous}\n\n先检查是否已完成`;
      assert.equal(await page.$eval("#continue-prompt", el => el.value), reviewed);
      assert.equal(uncertain.iteration, 2);
      assert.equal(uncertain.followups.length, 1);
      const [confirmed] = await Promise.all([
        page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(`/${uncertain.id}/continue`)),
        page.click("#continue-btn"),
      ]);
      assert.equal(JSON.parse(confirmed.postData()).prompt, reviewed);
      await closeDetailIfOpen(page);
      console.log("[e2e-board] E6 model picker, durable follow-ups, AGY delivery checks and manual continue ok");
    }

    // E7: sidebar counts group every status and follow SSE across workspaces.
    {
      const statuses = ["draft", "queued", "running", "blocked", "succeeded", "failed", "stopped", "archived"];
      const countState = createState({ tasks: statuses.map((status) => makeTask({
        id: status === "draft" ? "AbC123xYz9" : `count_${status}`,
        title: `状态任务 ${status}`, prompt: `搜索回归内容 ${status}`,
        workspaceId: "ws_default", status,
      })) });
      const streams = new Set();
      const agyTask = countState.tasks.get("count_running");
      agyTask.kind = "agy";
      agyTask.sessionId = "agy-session";
      const raceTask = countState.tasks.get("count_stopped");
      raceTask.followups = [{ id: "to-delete", prompt: "旧待办" }];
      let finishDelete;
      let deleteRequests = 0;
      const countServer = createMockServer(countState, (req, res, url) => {
        const interrupt = url.pathname.match(/^\/api\/tasks\/count_running\/followups\/([^/]+)\/interrupt$/);
        if (req.method === "POST" && interrupt) {
          const selected = agyTask.followups.find(({ id }) => id === interrupt[1]);
          assert.ok(selected);
          agyTask.followups = agyTask.followups.filter(({ id }) => id !== selected.id);
          agyTask.iteration++;
          agyTask.updatedAt = new Date().toISOString();
          json(res, 200, { task: agyTask });
          return true;
        }
        if (req.method === "DELETE" && url.pathname === `/api/tasks/${raceTask.id}/followups/to-delete`) {
          deleteRequests++;
          raceTask.followups = [];
          const snapshot = structuredClone(raceTask);
          finishDelete = () => json(res, 200, { task: snapshot });
          return true;
        }
        if (url.pathname !== "/api/events") return false;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`event: hello\ndata: ${JSON.stringify({
          tasks: [...countState.tasks.values()], workspaces: [...countState.workspaces.values()],
        })}\n\n`);
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return true;
      });
      const { base: countBase } = await listen(countServer);
      const countPage = await browser.newPage();
      const sendEvent = (event, payload) => {
        for (const stream of streams) stream.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      };
      try {
        await countPage.goto(countBase, { waitUntil: "networkidle2" });
        await expectWorkspaceCounts(countPage, "ws_default", [1, 1, 2, 3, 1]);
        await expectWorkspaceCounts(countPage, "ws_extra", [0, 0, 0, 0, 0]);

        // Delay a successful DELETE past a task switch and a newer SSE snapshot.
        const openRaceTask = () => countPage.click(`.card[data-id="${raceTask.id}"]`);
        await openRaceTask();
        await countPage.waitForSelector('.followup-remove[data-followup-id="to-delete"]');
        await Promise.all([
          countPage.waitForRequest(req => req.method() === "DELETE"),
          countPage.$eval(".followup-remove", btn => { btn.click(); btn.click(); }),
        ]);
        await closeDetailIfOpen(countPage);
        await countPage.click('.card[data-id="count_failed"]');
        await countPage.type("#continue-prompt", "另一任务的草稿");
        raceTask.followups = [{ id: "new-head", prompt: "新的待办" }];
        raceTask.updatedAt = new Date(Date.parse(raceTask.updatedAt) + 1000).toISOString();
        sendEvent("task_upsert", { task: { ...raceTask, boardSummary: true } });
        assert.equal(await countPage.$eval("#continue-prompt", el => el.value), "另一任务的草稿");
        await closeDetailIfOpen(countPage);
        await openRaceTask();
        await countPage.waitForSelector('.followup-remove[data-followup-id="new-head"]:disabled');
        finishDelete();
        await countPage.waitForSelector('.followup-remove[data-followup-id="new-head"]:not(:disabled)');
        assert.equal(deleteRequests, 1);

        // Even a succeeded update is display-only: no browser tab should drain the queue.
        const dispatches = [];
        countPage.on("request", req => {
          if (/\/(continue|steer)$/.test(req.url())) dispatches.push(req.url());
        });
        const longPrompt = "完整提示词".repeat(500);
        raceTask.followups = [{ id: "long-head", prompt: longPrompt }];
        const clipped = [{ id: "long-head", prompt: `${longPrompt.slice(0, 2000)}…` }];
        for (const status of ["succeeded", "failed", "blocked", "stopped"]) {
          raceTask.status = status;
          sendEvent("task_upsert", { task: { ...raceTask, boardSummary: true, title: status, followups: clipped } });
          await countPage.waitForFunction(s => document.querySelector("#detail-title").textContent === s, {}, status);
          assert.equal(await countPage.$eval(".followup-text", el => el.textContent), clipped[0].prompt);
        }
        assert.deepEqual(dispatches, []);
        await countPage.click("#continue-btn");
        await countPage.waitForFunction(() => document.querySelector("#followup-queue").hidden);
        assert.equal(raceTask.prompts.at(-1).prompt, longPrompt);
        assert.equal(dispatches.length, 1);
        assert.ok(dispatches[0].endsWith("/followups/long-head/continue"));
        await closeDetailIfOpen(countPage);

        // AGY queues by default; interrupting a chosen item must be explicit.
        await countPage.click(`.card[data-id="${agyTask.id}"]`);
        await countPage.type("#continue-prompt", "AGY 下一轮");
        await countPage.keyboard.press("Enter");
        await countPage.waitForSelector(".followup-waiting");
        assert.equal(await countPage.$eval(".followup-waiting", (el) => el.textContent), "本轮成功后自动发送");
        assert.equal(await countPage.$(".followup-send"), null);
        assert.ok(await countPage.$(".followup-remove:not(:disabled)"));
        assert.ok(await countPage.$("#continue-error[hidden]"));
        assert.equal(dispatches.length, 1);
        await countPage.type("#continue-prompt", "AGY 优先续跑");
        await countPage.keyboard.press("Enter");
        await countPage.waitForFunction(() => document.querySelectorAll(".followup-interrupt:not(:disabled)").length === 2);
        const [head, selected] = agyTask.followups;
        const interruptButton = `.followup-interrupt[data-followup-id="${selected.id}"]`;
        let interrupts = 0;
        countPage.on("request", (req) => { if (req.url().endsWith("/interrupt")) interrupts++; });
        const dismissed = waitDialog(countPage, "dismiss");
        await countPage.click(interruptButton);
        assert.match((await dismissed).message, /文件改动不会回滚/);
        assert.equal(interrupts, 0);
        const accepted = waitDialog(countPage, "accept");
        const [interruptRequest] = await Promise.all([
          countPage.waitForRequest((req) => req.url().endsWith(`/followups/${selected.id}/interrupt`)),
          countPage.click(interruptButton), accepted,
        ]);
        assert.deepEqual(JSON.parse(interruptRequest.postData()), { iteration: 1, sessionId: "agy-session" });
        await countPage.waitForFunction(() => document.querySelectorAll(".followup-item").length === 1);
        assert.deepEqual(agyTask.followups, [head]);
        assert.equal(interrupts, 1);

        // When a running round fails, repaint even though the queue itself hasn't changed.
        agyTask.status = "failed";
        agyTask.updatedAt = new Date().toISOString();
        sendEvent("task_upsert", { task: agyTask });
        await countPage.waitForSelector(".followup-send:not(:disabled)");
        assert.equal(await countPage.$eval(".followup-send", (el) => el.textContent), "续跑此待办");
        assert.equal(await countPage.$(".followup-waiting"), null);
        await countPage.click(".followup-send");
        await countPage.waitForFunction(() => document.querySelector("#followup-queue").hidden);
        assert.equal(agyTask.prompts.at(-1).prompt, "AGY 下一轮");
        assert.equal(agyTask.sessionId, "agy-session");
        assert.match(dispatches.at(-1), /\/followups\/[^/]+\/continue$/);
        assert.equal(dispatches.length, 2);
        await closeDetailIfOpen(countPage);
        // Keep E7's remaining count assertions based on the original running fixture.
        agyTask.status = "running";
        sendEvent("task_upsert", { task: agyTask });

        for (const search of ["AbC123xYz9", "123xY", "ABC123XYZ9", "  aBc123xYz9  ", "状态任务 draft", "搜索回归内容 draft"]) {
          await countPage.evaluate((value) => {
            const input = document.getElementById("search");
            input.value = value;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }, search);
          await countPage.waitForFunction(() => {
            const cards = [...document.querySelectorAll(".card[data-id]")];
            return cards.length === 1 && cards[0].dataset.id === "AbC123xYz9"
              && document.getElementById("count-draft")?.textContent === "1";
          });
          await expectWorkspaceCounts(countPage, "ws_default", [1, 1, 2, 3, 1]);
        }
        await countPage.evaluate(() => {
          const input = document.getElementById("search");
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await countPage.waitForFunction(() => document.querySelectorAll(".card[data-id]").length === 8);

        await countPage.type("#search", "no matching task");
        await countPage.waitForFunction(() => document.getElementById("count-draft")?.textContent === "0");
        await expectWorkspaceCounts(countPage, "ws_default", [1, 1, 2, 3, 1]);
        await selectWorkspace(countPage, "ws_extra");

        const task = countState.tasks.get("AbC123xYz9");
        for (const [status, expected] of [
          ["queued", [0, 2, 2, 3, 1]],
          ["running", [0, 1, 3, 3, 1]],
          ["succeeded", [0, 1, 2, 4, 1]],
          ["archived", [0, 1, 2, 3, 2]],
        ]) {
          task.status = status;
          sendEvent("task_upsert", { task });
          await expectWorkspaceCounts(countPage, "ws_default", expected);
          await expectWorkspaceCounts(countPage, "ws_extra", [0, 0, 0, 0, 0]);
        }

        task.workspaceId = "ws_extra";
        sendEvent("task_upsert", { task });
        await expectWorkspaceCounts(countPage, "ws_default", [0, 1, 2, 3, 1]);
        await expectWorkspaceCounts(countPage, "ws_extra", [0, 0, 0, 0, 1]);
        sendEvent("task_delete", { taskIds: [task.id] });
        await expectWorkspaceCounts(countPage, "ws_extra", [0, 0, 0, 0, 0]);
        console.log("[e2e-board] E7 workspace counts, search and live SSE updates ok");
      } finally {
        await countPage.close();
        for (const stream of streams) stream.end();
        await new Promise((resolve) => countServer.close(resolve));
      }
    }

    // SSH authentication defaults to local keys. Only the password request carries a secret.
    {
      await page.goto(base, { waitUntil: "networkidle2" });
      await page.click("#ws-add");
      await page.type("#ws-name", "开发机");
      await page.select("#ws-mode", "ssh");
      assert.equal(await page.$eval("#ws-auth", el => el.value), "key");
      await page.type("#ws-host", "dev");
      await page.click("#ws-path-pick");
      await page.waitForSelector("#folder-use:enabled");
      await page.click("#folder-use");
      assert.deepEqual(sshRequests[0], { path: "ssh://dev" });
      await page.select("#ws-auth", "password");
      await page.type("#ws-user", "tester");
      await page.type("#ws-port", "2222");
      await page.type("#ws-password", "fixture");
      const created = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/workspaces"));
      await page.click("#ws-modal-submit");
      const path = "ssh+password://tester@dev:2222/srv/my app";
      assert.deepEqual(JSON.parse((await created).postData()), { name: "开发机", path, password: "fixture" });
      await page.waitForSelector("#ws-modal.hidden");
      assert.equal(await page.$eval("#ws-password", el => el.value), "");
      const ws = [...state.workspaces.values()].find(item => item.path === path);
      assert.equal((await openWsContextMenu(page, ws.id)).ok, true);
      await clickCtx(page, "edit");
      await page.waitForSelector("#ws-modal:not(.hidden)");
      assert.equal(await page.$eval("#ws-auth", el => el.value), "password");
      assert.equal(await page.$eval("#ws-path", el => el.value), "/srv/my app");
      await page.click("#ws-path-pick");
      await page.waitForSelector("#folder-use:enabled");
      assert.deepEqual(sshRequests[1], { path, workspaceId: ws.id });
      console.log("[e2e-board] SSH workspace create, browse and edit ok");
    }
    console.log("[e2e-board] all E1–E7 passed");
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error("[e2e-board] failed:", err);
  process.exit(1);
});
