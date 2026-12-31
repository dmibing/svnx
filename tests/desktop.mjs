import { _electron as electron, expect } from "@playwright/test";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { highlightFixtures } from "./highlight-fixtures.mjs";
const require = createRequire(import.meta.url);
const { SvnService } = require("../electron/svn.cjs");
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "revx-desktop-"));
const repo = path.join(directory, "repo"),
  root = path.join(directory, "工作空间"),
  dataRoot = path.join(directory, "data");
function cli(command, args, cwd) {
  const r = spawnSync(command, args, {
    cwd,
    detached: process.platform === "win32",
    windowsHide: true,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}
let app;
const originalCsharp = [
  "namespace Sample;",
  "public class View",
  "{",
  ...Array.from({ length: 240 }, (_, i) =>
    i === 150
      ? '    public string Title => "Original title";'
      : `    // unchanged line ${i}`,
  ),
  "}",
].join("\n");
try {
  cli("svnadmin", ["create", repo]);
  await fs.mkdir(root);
  cli("svn", ["checkout", pathToFileURL(repo).href, "."], root);
  const service = new SvnService({
    backupDirectory: path.join(directory, "backups"),
  });
  service.register({ id: "integration", path: root });
  for (const [name, text] of Object.entries({
    "路由.ts": 'export const title = "工作空间";\n',
    "设置.ts": 'export const theme = "system";\n',
    "README.md": "# 工作空间\n",
    "theme.css": ":root { color: #333; }\n",
    "View.Designer.cs": originalCsharp,
  }))
    await fs.writeFile(path.join(root, name), text);
  await service.execute("add", {
    workspaceId: "integration",
    paths: ["路由.ts", "设置.ts", "README.md", "theme.css", "View.Designer.cs"],
  });
  const plan = await service.execute("commitPlan", {
    workspaceId: "integration",
    paths: ["路由.ts", "设置.ts", "README.md", "theme.css", "View.Designer.cs"],
  });
  await service.execute("commit", {
    workspaceId: "integration",
    paths: plan.paths,
    fingerprint: plan.fingerprint,
    message: "初始化工作空间",
  });
  await fs.writeFile(
    path.join(root, "路由.ts"),
    'export const title = "RevX 工作空间";\nexport const history = true;\n',
  );
  await fs.appendFile(path.join(root, "README.md"), "\n支持真实 SVN 操作。\n");
  await fs.writeFile(path.join(root, "新增.txt"), "新文件\n");
  await fs.writeFile(
    path.join(root, "View.Designer.cs"),
    originalCsharp.replace("Original title", "Updated title"),
  );
  await fs.mkdir(dataRoot);
  const w = {
    ...(await service.inspect(root)),
    id: "integration",
    name: "工作空间",
  };
  await fs.writeFile(
    path.join(dataRoot, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        theme: "light",
        svnPath: "svn",
        listWidth: 330,
        externalTool: "",
        locale: "zh-CN",
      },
      workspaces: [w],
    }),
  );
  app = await electron.launch({
    args: ["."],
    env: { ...process.env, REVX_TEST_DATA: dataRoot, REVX_DEV_URL: "" },
    timeout: 30000,
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const group = (label) =>
    page
      .locator(".file-group-header")
      .filter({ has: page.locator(`.group-label[aria-label="${label}"]`) });
  const openEditor = async () => {
    const toggle = page.getByRole("button", { name: "打开编辑器", exact: true });
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
    await expect(page.locator(".monaco-diff-editor")).toBeVisible({
      timeout: 20000,
    });
  };
  await expect(page.getByRole("heading", { name: /本地变更/ })).toBeVisible({
    timeout: 30000,
  });
  // Layout preference persists per profile; reset it so the suite is repeatable.
  await page.evaluate(() => localStorage.removeItem("revx.fileLayout"));
  await page.reload();
  await expect(page.getByRole("heading", { name: /本地变更/ })).toBeVisible({
    timeout: 30000,
  });
  // This suite exercises the flat list; files sit under folders by default.
  await page.getByRole("button", { name: "平铺显示", exact: true }).click();
  // Groups replace the old status filter: three modified files plus one untracked.
  await expect(page.locator(".commit-summary")).toHaveCount(0);
  await expect(page.locator(".commit-submit .button-count")).toHaveCount(0);
  await expect(page.locator(".sidebar-changes .commit-submit")).toHaveText(
    "✓ 提交",
  );
  await expect(page.locator(".file-group-header").first()).toHaveCSS(
    "height",
    "22px",
  );
  await expect(page.locator(".file-row").first()).toHaveCSS("height", "22px");
  await expect(page.locator(".file-row").first()).toHaveCSS(
    "padding-right",
    "12px",
  );
  expect(
    await page
      .locator(".file-list")
      .evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await expect(group("更改").locator(".group-count")).toHaveText("3");
  await expect(group("合并更改").locator(".group-count")).toHaveText("0");
  await expect(group("未跟踪的更改").locator(".group-count")).toHaveText("1");
  await expect(page.locator(".file-list-heading")).toHaveCount(0);
  await expect(page.locator(".list-summary")).toHaveCount(0);
  await expect(
    page.locator(".file-row input[type=checkbox]"),
  ).toHaveCount(0);
  await expect(page.locator(".file-row")).toHaveCount(4);
  await expect(page.locator(".workspace-tabs .tab span")).toHaveText("3");
  await expect(page.locator(".workspace-tabs .tab span").first()).toHaveText(
    "3",
  );
  await expect(page.locator(".projects .count").first()).toHaveText("3");
  await expect(
    page.locator(".workspace-actions .button-count:not(.incoming-count)"),
  ).toHaveText("3");
  // The lightweight diff view is the default; Monaco loads only on demand.
  await expect(page.locator(".light-diff")).toBeVisible({ timeout: 20000 });
  await openEditor();
  const whitespaceToggle = page.getByRole("button", {
    name: "忽略空白",
    exact: true,
  });
  await expect(whitespaceToggle.locator("svg")).toHaveCount(1);
  await expect(whitespaceToggle).toHaveAttribute("aria-pressed", "false");
  await whitespaceToggle.click();
  await expect(whitespaceToggle).toHaveAttribute("aria-pressed", "true");
  await whitespaceToggle.click();
  await expect(page.locator(".workspace-heading")).toHaveCSS("height", "74px");
  await expect(page.locator(".file-row").first()).toHaveCSS("height", "22px");
  await fs.mkdir("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/desktop-light.png" });
  // The filter box is hidden by default; the funnel reveals it below the toolbar.
  await expect(
    page.getByRole("textbox", { name: "搜索文件", exact: true }),
  ).toHaveCount(0);
  const filterToggle = page.getByRole("button", {
    name: "筛选文件",
    exact: true,
  });
  await expect(filterToggle).toHaveAttribute("aria-pressed", "false");
  await filterToggle.click();
  await expect(filterToggle).toHaveAttribute("aria-pressed", "true");
  const searchBox = await page
    .locator(".file-filter-row .search-input")
    .boundingBox();
  const providerBox = await page.locator(".project-entry").first().boundingBox();
  const commitBox = await page.locator(".commit-box").boundingBox();
  expect(searchBox.y).toBeGreaterThan(providerBox.y);
  expect(searchBox.y).toBeLessThan(commitBox.y);
  expect(searchBox.width).toBeGreaterThan(240);
  // The row stays a flex line: a global rule of equal specificity once turned
  // it into a block stack and pushed the input and the clear button out of the
  // box, under the commit box.
  await expect(page.locator(".file-filter-row .search-input")).toHaveCSS(
    "display",
    "flex",
  );
  const inputBox = await page
    .getByRole("textbox", { name: "搜索文件", exact: true })
    .boundingBox();
  const clearBox = await page
    .locator(".file-filter-row .search-clear")
    .boundingBox();
  for (const child of [inputBox, clearBox]) {
    expect(child.x).toBeGreaterThanOrEqual(searchBox.x);
    expect(child.x + child.width).toBeLessThanOrEqual(
      searchBox.x + searchBox.width,
    );
    expect(child.y).toBeGreaterThanOrEqual(searchBox.y);
    expect(child.y + child.height).toBeLessThanOrEqual(
      searchBox.y + searchBox.height,
    );
  }
  expect(searchBox.y + searchBox.height).toBeLessThanOrEqual(commitBox.y);
  // Icons live on the selected workspace entry row now.
  await expect(
    page.locator(".project-entry .project-entry-actions").getByRole("button", {
      name: "筛选文件",
      exact: true,
    }),
  ).toBeVisible();
  const firstFile = page.locator(".file-row").first();
  const fileBounds = await firstFile.boundingBox();
  await firstFile.click({ button: "right", position: { x: 90, y: 15 } });
  const fileMenu = page.getByRole("menu", { name: "文件操作", exact: true });
  await expect(fileMenu).toBeVisible();
  const menuBounds = await fileMenu.boundingBox();
  expect(Math.abs(menuBounds.x - (fileBounds.x + 90))).toBeLessThan(3);
  expect(Math.abs(menuBounds.y - (fileBounds.y + 15))).toBeLessThan(3);
  await page.getByRole("heading", { name: /本地变更/ }).click();
  await expect(fileMenu).toHaveCount(0);
  await page.getByRole("button", { name: "更多文件操作", exact: true }).click();
  await expect(fileMenu).toBeVisible();
  const viewport =
    page.viewportSize() ||
    (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  const moreBounds = await fileMenu.boundingBox();
  expect(moreBounds.y + moreBounds.height).toBeLessThanOrEqual(
    viewport.height - 7,
  );
  await page.keyboard.press("Escape");
  await expect(fileMenu).toHaveCount(0);
  await expect(
    page.locator(".file-row input[type=checkbox]"),
  ).toHaveCount(0);
  await page
    .getByRole("textbox", { name: "搜索文件", exact: true })
    .fill("路由");
  await expect(page.locator(".file-row")).toHaveCount(1);
  await expect(page.locator(".workspace-tabs .tab span")).toHaveText("1");
  await expect(page.locator(".workspace-tabs .tab span").first()).toHaveText(
    "1",
  );
  await page
    .getByRole("textbox", { name: "搜索文件", exact: true })
    .fill("不存在的文件");
  await expect(page.locator(".workspace-tabs .tab span")).toHaveText("0");
  await page.getByRole("textbox", { name: "搜索文件", exact: true }).fill("");
  await page
    .locator(".file-row")
    .filter({ hasText: "View.Designer.cs" })
    .click();
  await openEditor();
  await expect(page.locator('[aria-label="文件差异编辑器"]')).toHaveAttribute(
    "data-language",
    "csharp",
  );
  await expect(
    page.locator(".monaco-diff-editor .modified .view-lines"),
  ).toContainText("Updated title", { timeout: 10000 });
  await expect
    .poll(() =>
      page
        .locator(".monaco-diff-editor .modified .view-lines")
        .evaluate((root) =>
          [...root.querySelectorAll("span")].some(
            (span) =>
              span.textContent === "public" &&
              getComputedStyle(span).color !== "rgb(0, 0, 0)",
          ),
        ),
    )
    .toBe(true);
  await page.screenshot({ path: "artifacts/csharp-first-change.png" });
  const expandedWidth = await page
    .locator(".monaco-slot")
    .evaluate((el) => el.getBoundingClientRect().width);
  await page.getByRole("button", { name: "收起导航栏", exact: true }).click();
  await expect(page.locator("#workspace-sidebar")).toBeHidden();
  await expect
    .poll(() =>
      page
        .locator(".monaco-slot")
        .evaluate((el) => el.getBoundingClientRect().width),
    )
    .toBeGreaterThan(expandedWidth + 170);
  await page.getByRole("button", { name: "展开导航栏", exact: true }).click();
  await expect(page.locator("#workspace-sidebar")).toBeVisible();
  await expect(
    page.locator(".sidebar-label").getByRole("button", { name: "收起导航栏" }),
  ).toBeVisible();
  await expect(
    page.locator(".titlebar").getByRole("button", { name: "收起导航栏" }),
  ).toHaveCount(0);
  await expect(
    page.locator('.file-row [data-file-icon="csharp"]'),
  ).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator('.file-row [data-file-icon="csharp"] img:visible')
        .evaluate((img) => img.complete && img.naturalWidth > 0),
    )
    .toBe(true);
  await page.evaluate(() => {
    const slot = document.querySelector(".monaco-slot");
    const editor = slot.querySelector(".monaco-diff-editor");
    const baseline = slot.getBoundingClientRect().height;
    window.__diffRefreshChecks = [];
    window.__diffRefreshObserver = new MutationObserver(() => {
      if (document.querySelector(".loading-strip")) {
        window.__diffRefreshChecks.push({
          height: slot.getBoundingClientRect().height,
          baseline,
          sameEditor: slot.querySelector(".monaco-diff-editor") === editor,
        });
      }
    });
    window.__diffRefreshObserver.observe(
      document.querySelector(".editor-container"),
      { childList: true, subtree: true },
    );
  });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].emit("focus"),
  );
  await expect
    .poll(() => page.evaluate(() => window.__diffRefreshChecks.length))
    .toBeGreaterThan(0);
  await expect(page.locator(".loading-strip")).toHaveCount(0);
  const refreshChecks = await page.evaluate(() => {
    window.__diffRefreshObserver.disconnect();
    return window.__diffRefreshChecks;
  });
  expect(
    refreshChecks.every(
      (check) =>
        check.sameEditor && Math.abs(check.height - check.baseline) < 1,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "提交 3", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "提交 3 个路径", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("dialog")
    .getByLabel("提交说明", { exact: true })
    .fill("完善路由\n补充历史入口");
  await page
    .getByRole("button", { name: "提交 3 个路径", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "提交成功", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog").locator(".plan-file")).toHaveCount(3);
  await expect(
    page.getByRole("dialog").locator(".plan-file").filter({ hasText: "路由.ts" }),
  ).toBeVisible();
  await expect(
    page.getByRole("dialog").locator(".plan-file").filter({ hasText: "README.md" }),
  ).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "完成", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15000 });
  await page
    .locator(".workspace-actions")
    .getByRole("button", { name: /^更新/ })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "更新", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "更新结果", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "完成", exact: true })
    .click();
  await page.getByRole("button", { name: /偏好设置/ }).click();
  await page.getByRole("button", { name: "深色", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("combobox", { name: "更新检测间隔" }).click();
  await page.getByRole("option", { name: "每 10 分钟", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "更新检测间隔" })).toHaveText(
    "每 10 分钟",
  );
  await page.getByRole("checkbox", { name: "自动检测", exact: true }).uncheck();
  await expect(
    page.getByRole("combobox", { name: "更新检测间隔" }),
  ).toBeDisabled();
  const monitorSettings = await page.evaluate(
    async () => (await window.revx.bootstrap()).data.settings,
  );
  expect(monitorSettings.autoCheckUpdates).toBe(false);
  expect(monitorSettings.updateCheckMinutes).toBe(10);
  await page.getByRole("button", { name: "完成", exact: true }).click();
  const contrast = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const lum = (hex) => {
      const rgb = hex
        .trim()
        .replace("#", "")
        .match(/../g)
        .map((c) => parseInt(c, 16) / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
    };
    const background = lum(style.getPropertyValue("--bg"));
    return ["--text", "--soft", "--muted"].map((name) => {
      const l = lum(style.getPropertyValue(name));
      return (
        (Math.max(l, background) + 0.05) / (Math.min(l, background) + 0.05)
      );
    });
  });
  expect(Math.min(...contrast)).toBeGreaterThanOrEqual(4.5);
  await expect(page.locator(".file-name>span").first()).toHaveCSS(
    "font-size",
    "13px",
  );
  await page.screenshot({ path: "artifacts/desktop-dark.png" });
  await page.getByRole("button", { name: "版本历史", exact: true }).click();
  await expect(page.locator(".history-row").first()).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator(".history-row").first()).toContainText("完善路由");
  await page.locator(".history-row").first().click({ button: "right" });
  await expect(page.getByRole("menu", { name: "历史记录操作" })).toBeVisible();
  await page.getByRole("menuitem", { name: /还原到此版本/ }).click();
  await expect(page.locator("#update-revision")).toHaveValue("2");
  await expect(page.getByRole("dialog")).toContainText("不修改服务器历史");
  await page.keyboard.press("Escape");
  await page.locator(".history-row").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "与上一版本比较" }).click();
  const compareDialog = page.getByRole("dialog");
  await expect(compareDialog).toContainText("选择此提交中的路径查看差异");
  await compareDialog
    .locator(".historical-path")
    .filter({ hasText: "/路由.ts" })
    .click();
  await openEditor();
  await page.getByRole("button", { name: /返回历史/ }).click();
  await page.locator(".history-row").last().click();
  const previousRevision = await page
    .locator(".history-row.selected .history-revision")
    .textContent();
  await page.getByRole("textbox", { name: "搜索已加载历史" }).fill("初始化");
  await page
    .locator(".historical-path")
    .filter({ hasText: "/README.md" })
    .click();
  await page.getByRole("button", { name: /返回历史/ }).click();
  await expect(
    page.locator(".history-row.selected .history-revision"),
  ).toHaveText(previousRevision);
  await expect(
    page.getByRole("textbox", { name: "搜索已加载历史" }),
  ).toHaveValue("初始化");
  await page.getByRole("textbox", { name: "搜索已加载历史" }).fill("");
  await page.locator(".history-row").first().click();
  await expect(
    page.getByRole("combobox", { name: "原始版本", exact: true }),
  ).toHaveText("r1");
  await page.getByRole("combobox", { name: "目标版本", exact: true }).click();
  // Dark palette for Select menus is checked on the history version picker.
  await expect(page.locator(".select-content")).toHaveCSS(
    "background-color",
    "rgb(43, 43, 43)",
  );
  await expect(page.locator(".select-content")).toHaveCSS(
    "color",
    "rgb(232, 232, 232)",
  );
  await page.getByRole("option", { name: "r1", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "目标版本", exact: true }),
  ).toHaveText("r1");
  await expect(page.locator(".history-row").first()).toHaveCSS(
    "height",
    "58px",
  );
  await page.screenshot({ path: "artifacts/desktop-history.png" });
  await page.locator(".workspace-tabs .tab").first().click();
  // 全部可提交文件已在上一提交中入库；再次修改 README.md 验证文件历史入口。
  await fs.appendFile(path.join(root, "README.md"), "\n再次修改。\n");
  await page.getByRole("button", { name: "刷新状态 (F5)", exact: true }).click();
  await page.locator(".file-row").filter({ hasText: "README.md" }).click();
  await page.getByRole("button", { name: "更多文件操作", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "查看文件历史", exact: true })
    .click();
  await expect(page.locator(".history-list .history-row")).toHaveCount(2);
  await expect(page.locator(".change-panel .filter-row")).toContainText(
    "README.md",
  );
  await expect(page.locator(".history-list .history-row").first()).toContainText(
    "完善路由",
  );
  await page
    .locator(".historical-path")
    .filter({ hasText: "/README.md" })
    .click();
  await expect(page.locator(".history-files-summary")).toBeVisible();
  await page.getByRole("button", { name: "返回历史记录", exact: true }).click();
  await expect(page.locator(".history-list .history-row")).toHaveCount(2);
  await expect(page.locator(".history-files-summary")).toHaveCount(0);
  await page.locator(".workspace-tabs .tab").first().click();
  await fs.writeFile(
    path.join(root, "README.md"),
    "# 工作空间\n\n支持真实 SVN 操作。\n",
  );
  await page.getByRole("button", { name: "刷新状态 (F5)", exact: true }).click();
  // Untracked files sit in their own group instead of a status filter.
  await expect(
    page.getByRole("button", { name: "未跟踪的更改", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".workspace-tabs .tab span")).toHaveText("0");
  await expect(group("未跟踪的更改").locator(".group-count")).toHaveText("1");
  await expect(
    page.locator(".workspace-actions .button-count:not(.incoming-count)"),
  ).toHaveText("0");
  await page.locator(".file-row").filter({ hasText: "新增.txt" }).click();
  await page.getByRole("button", { name: "更多文件操作" }).click();
  await page
    .getByRole("menuitem", { name: "添加到版本控制", exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "添加", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Adding moves the file into the tracked group; empty groups stay visible.
  await expect(
    page.getByRole("button", { name: "未跟踪的更改", exact: true }),
  ).toBeVisible();
  await expect(group("未跟踪的更改").locator(".group-count")).toHaveText("0");
  await expect(group("更改").locator(".group-count")).toHaveText("1");
  await expect(page.locator(".file-row")).toHaveCount(1);
  await expect(
    page.locator(".file-row").filter({ hasText: "新增.txt" }),
  ).toBeVisible();
  const addedFiles = await service.execute("status", {
    workspaceId: "integration",
  });
  expect(addedFiles.find((file) => file.path === "新增.txt")?.status).toBe(
    "added",
  );
  const bridgeState = await page.evaluate(() => ({
    node: typeof window.require,
    bridge: typeof window.revx,
    theme: document.documentElement.dataset.theme,
  }));
  expect(bridgeState.node).toBe("undefined");
  expect(bridgeState.bridge).toBe("object");
  const files = await service.execute("status", { workspaceId: "integration" });
  expect(files.some((f) => f.path === "路由.ts")).toBe(false);
  expect(files.some((f) => f.path === "README.md")).toBe(false);
  expect(files.some((f) => f.path === "新增.txt")).toBe(true);
  await fs.writeFile(
    path.join(root, "Example.vue"),
    `<template>\n  <div class="title">{{ title }}</div>\n</template>\n<script setup lang="ts">\nconst title: string = "Vue sample";\n</script>\n<style scoped lang="scss">\n.title { color: red; }\n</style>\n`,
  );
  await service.execute("add", {
    workspaceId: "integration",
    paths: ["Example.vue"],
  });
  await page
    .getByRole("button", { name: "刷新状态 (F5)", exact: true })
    .click();
  await page.locator(".file-row").filter({ hasText: "Example.vue" }).click();
  await openEditor();
  await expect(page.locator('[aria-label="文件差异编辑器"]')).toHaveAttribute(
    "data-language",
    "vue",
  );
  await expect(
    page.locator(".monaco-diff-editor .modified .view-lines"),
  ).toContainText("Vue sample");
  await expect
    .poll(() =>
      page
        .locator(".monaco-diff-editor .modified .view-lines")
        .evaluate((root) =>
          [...root.querySelectorAll("span")].some(
            (span) =>
              span.textContent === "const" &&
              getComputedStyle(span).color !== getComputedStyle(root).color,
          ),
        ),
    )
    .toBe(true);
  await fs.mkdir(path.join(root, "highlight-fixtures"));
  for (const [name, , content] of highlightFixtures)
    await fs.writeFile(path.join(root, "highlight-fixtures", name), content);
  await service.execute("add", {
    workspaceId: "integration",
    paths: ["highlight-fixtures"],
  });
  await page
    .getByRole("button", { name: "刷新状态 (F5)", exact: true })
    .click();
  await openEditor();
  for (const [name, language] of highlightFixtures) {
    await page
      .getByRole("textbox", { name: "搜索文件", exact: true })
      .fill(`highlight-fixtures/${name}`);
    await expect(
      page.locator('[aria-label="文件差异编辑器"]'),
      name,
    ).toHaveAttribute("data-language", language);
    await expect
      .poll(
        () =>
          page
            .locator(".monaco-diff-editor .modified .view-lines")
            .evaluate(
              (root) =>
                new Set(
                  [...root.querySelectorAll("span[class]")].flatMap((span) =>
                    [...span.classList].filter((value) =>
                      /^mtk\d+$/.test(value),
                    ),
                  ),
                ).size,
            ),
        { message: `${name} must render multiple token colors` },
      )
      .toBeGreaterThan(1);
  }
  await page.getByRole("textbox", { name: "搜索文件", exact: true }).fill("");
  const remoteWriter = path.join(directory, "remote-writer");
  await fs.writeFile(path.join(root, "unknown.revxunknown"), "unknown type");
  await service.execute("add", {
    workspaceId: "integration",
    paths: ["unknown.revxunknown"],
  });
  await page
    .getByRole("button", { name: "刷新状态 (F5)", exact: true })
    .click();
  const unknownRow = page
    .locator(".file-row")
    .filter({ hasText: "unknown.revxunknown" });
  await page
    .getByRole("textbox", { name: "搜索文件", exact: true })
    .fill("unknown.revxunknown");
  await expect(unknownRow.locator('[data-file-icon="fallback"]')).toBeVisible();
  await unknownRow.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "直接删除（不备份）", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("不创建备份");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "直接删除", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await assertFileAbsent(path.join(root, "unknown.revxunknown"));
  async function assertFileAbsent(file) {
    try {
      await fs.stat(file);
      throw new Error("Expected deleted fixture");
    } catch (error) {
      expect(error.code).toBe("ENOENT");
    }
  }
  cli("svn", ["checkout", pathToFileURL(repo).href, remoteWriter]);
  await fs.writeFile(path.join(remoteWriter, "远端新增.txt"), "remote file\n");
  cli("svn", ["add", "远端新增.txt"], remoteWriter);
  cli("svn", ["commit", "-m", "remote update"], remoteWriter);
  await page.getByRole("button", { name: /偏好设置/ }).click();
  await page.getByRole("checkbox", { name: "自动检测", exact: true }).check();
  await expect(
    page.getByRole("combobox", { name: "更新检测间隔" }),
  ).toBeEnabled();
  await page.getByRole("combobox", { name: "更新检测间隔" }).click();
  await page.getByRole("option", { name: "每 5 分钟", exact: true }).click();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await expect(page.locator(".incoming-count")).toHaveText("1", {
    timeout: 15000,
  });
  await assertFileNotDownloaded();
  async function assertFileNotDownloaded() {
    try {
      await fs.stat(path.join(root, "远端新增.txt"));
      throw new Error("自动检测不应下载文件");
    } catch (error) {
      expect(error.code).toBe("ENOENT");
    }
  }
  await fs.writeFile(
    path.join(root, "preview-only.revxignoretest"),
    "keep local",
  );
  for (let index = 0; index < 40; index++)
    await fs.mkdir(path.join(root, `ignore-dir-${index}`));
  await page.getByLabel("更多工作副本操作", { exact: true }).click();
  await page
    .getByRole("menuitem", { name: "忽略规则（svn:ignore）", exact: true })
    .click();
  const ignoreDialog = page.getByRole("dialog", {
    name: "忽略规则",
    exact: true,
  });
  const ignoreText = ignoreDialog.getByRole("textbox", {
    name: "忽略规则内容",
    exact: true,
  });
  await expect(ignoreText).toBeEnabled();
  const originalViewport = await page.evaluate(() => ({
    width: innerWidth,
    height: innerHeight,
  }));
  await page.setViewportSize({ width: 1024, height: 700 });
  const geometry = await ignoreDialog.evaluate((el) => {
    const editor = el.querySelector(".ignore-editor"),
      textarea = el.querySelector("textarea"),
      directories = el.querySelector(".ignore-directories");
    return {
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height,
      textWidth: textarea.getBoundingClientRect().width,
      fits:
        textarea.getBoundingClientRect().right <=
        editor.getBoundingClientRect().right,
      directoryScrolls: directories.scrollHeight > directories.clientHeight,
      horizontalOverflow: editor.scrollWidth > editor.clientWidth,
    };
  });
  expect(geometry.width).toBeGreaterThan(geometry.height);
  expect(geometry.height).toBeLessThanOrEqual(640);
  expect(geometry.textWidth).toBeGreaterThan(450);
  expect(
    geometry.fits && geometry.directoryScrolls && !geometry.horizontalOverflow,
  ).toBe(true);
  await ignoreText.click();
  await ignoreText.pressSequentially("*.revxignoretest");
  await expect(ignoreText).toBeFocused();
  await ignoreText.press("Enter");
  await ignoreText.pressSequentially("*.anotherignore");
  await expect(ignoreText).toHaveValue("*.revxignoretest\n*.anotherignore");
  await expect(ignoreText).toBeFocused();
  await page.screenshot({ path: "artifacts/ignore-rules-compact.png" });
  await page.setViewportSize(originalViewport);
  await ignoreDialog
    .getByRole("button", { name: "预览匹配文件", exact: true })
    .click();
  await expect(ignoreDialog.getByLabel("忽略规则预览")).toContainText(
    "preview-only.revxignoretest",
  );
  await ignoreDialog
    .getByRole("button", { name: "保存忽略规则", exact: true })
    .click();
  await expect(ignoreDialog).toContainText("已保存为目录属性变更");
  let ruleState = await service.execute("ignoreRules", {
    workspaceId: "integration",
    directory: "",
  });
  expect(ruleState.own["svn:ignore"]).toContain("*.revxignoretest");
  const ignoredFiles = await service.execute("status", {
    workspaceId: "integration",
    showIgnored: true,
  });
  expect(
    ignoredFiles.find((f) => f.path === "preview-only.revxignoretest")?.status,
  ).toBe("ignored");
  await ignoreText.fill("");
  await ignoreDialog
    .getByRole("button", { name: "保存忽略规则", exact: true })
    .click();
  await expect(
    ignoreDialog.getByRole("button", { name: "保存忽略规则", exact: true }),
  ).toBeDisabled();
  await ignoreDialog
    .getByRole("combobox", { name: "忽略规则作用范围" })
    .click();
  await page
    .getByRole("option", { name: "此目录及子目录", exact: true })
    .click();
  await ignoreText.fill("*.revxglobaltest");
  await ignoreDialog
    .getByRole("button", { name: "保存忽略规则", exact: true })
    .click();
  await expect(
    ignoreDialog.getByRole("button", { name: "保存忽略规则", exact: true }),
  ).toBeDisabled();
  await ignoreDialog
    .locator(".ignore-directories")
    .getByRole("button", { name: "highlight-fixtures", exact: true })
    .click();
  await expect(ignoreText).toHaveValue("");
  await expect(ignoreText).toBeEnabled();
  await ignoreDialog.locator("summary").click();
  await expect(ignoreDialog.locator("details")).toContainText(
    "*.revxglobaltest",
  );
  await ignoreDialog
    .getByRole("button", { name: "定位来源目录", exact: true })
    .click();
  await expect(ignoreText).toHaveValue(/\*\.revxglobaltest/);
  await page.screenshot({ path: "artifacts/ignore-rules.png" });
  await ignoreDialog
    .getByRole("button", { name: "关闭弹窗", exact: true })
    .click();
  expect(errors).toEqual([]);
  console.log(
    JSON.stringify(
      {
        passed: true,
        checks: [
          "打包页面加载",
          "隔离 preload",
          "utilityProcess 真实 SVN",
          "74px 顶栏",
          "22px 文件行",
          "Monaco 本地 worker",
          "文件搜索",
          "多行提交说明",
          "提交全部可提交文件",
          "深色主题",
          "真实提交历史",
          "远端更新数量与自动检测开关、间隔保存",
          "新增与修改统一显示并保留状态标识",
          "C# 语法高亮",
          "自动定位首处差异",
          "紧凑历史行",
          "深色正文对比度至少 4.5:1",
        ],
        browserErrors: errors,
      },
      null,
      2,
    ),
  );
} finally {
  if (app) await app.close();
  if (path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep))
    await fs.rm(directory, { recursive: true, force: true });
}
