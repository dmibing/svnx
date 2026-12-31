import { _electron as electron, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const { GitService } = createRequire(import.meta.url)("../electron/git.cjs");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-git-pro-"));
const root = path.join(temp, "repo"),
  data = path.join(temp, "data"),
  remote = path.join(temp, "remote.git");
const cli = (args, cwd = root) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    detached: process.platform === "win32",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout;
};
let app;
try {
  await fs.mkdir(root);
  await fs.mkdir(data);
  cli(["init", "-b", "main", "."]);
  cli(["config", "user.name", "测试用户"]);
  cli(["config", "user.email", "test@example.com"]);
  cli(["config", "core.autocrlf", "false"]);
  const lines = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`);
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, "src/app.ts"), lines.join("\n") + "\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "初始化"]);
  await fs.writeFile(path.join(root, "README.md"), "# 说明\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "补充文档"]);
  cli(["tag", "v1.0"]);
  cli(["init", "--bare", remote], temp);
  cli(["remote", "add", "origin", remote]);
  cli(["push", "-u", "origin", "main"]);

  // Two separate change blocks in one file, plus an untracked file.
  const edited = lines.slice();
  edited[2] = "line 3 changed";
  edited[19] = "line 20 changed";
  await fs.writeFile(path.join(root, "src/app.ts"), edited.join("\n") + "\n");
  await fs.writeFile(path.join(root, "notes.txt"), "notes\n");

  const service = new GitService({
    executable: "git",
    backupDirectory: path.join(temp, "backups"),
  });
  const workspace = {
    ...(await service.inspect(root)),
    id: "fixture",
    name: "测试仓库",
    vcs: "git",
  };
  await fs.writeFile(
    path.join(data, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        theme: "light",
        svnPath: "svn",
        gitPath: "git",
        listWidth: 380,
        locale: "zh-CN",
        autoCheckUpdates: false,
      },
      workspaces: [workspace],
    }),
  );
  app = await electron.launch({
    args: ["."],
    env: { ...process.env, REVX_TEST_DATA: data, REVX_DEV_URL: "" },
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.evaluate(() => localStorage.setItem("revx.fileLayout", "list"));
  await page.reload();

  const group = (label) =>
    page
      .locator(".file-group-header")
      .filter({ has: page.locator(`.group-label[aria-label="${label}"]`) });
  await expect(page.locator(".file-group-header")).toHaveCount(2, {
    timeout: 30000,
  });
  await expect(group("暂存的更改").locator(".group-count")).toHaveText("0");
  await expect(group("更改").locator(".group-count")).toHaveText("2");

  // The diff editor offers per-change actions; staging one block leaves the
  // file in both lists, exactly like VS Code.
  const row = (index) => page.locator(".file-row").nth(index);
  await expect(row(0).locator(".file-name")).toHaveAttribute(
    "data-path",
    "src/app.ts",
  );
  await row(0).click();
  await expect(page.locator(".light-diff-summary")).toContainText("共 2 处变更", {
    timeout: 30000,
  });
  const firstBlockRow = page
    .locator(".light-diff-row")
    .filter({ has: page.locator(".light-diff-actions") })
    .first();
  await firstBlockRow.hover();
  await firstBlockRow
    .getByRole("button", { name: "暂存", exact: true })
    .click();
  await expect(group("暂存的更改").locator(".group-count")).toHaveText("1", {
    timeout: 30000,
  });
  await expect(group("更改").locator(".group-count")).toHaveText("2");

  // Staged list shows HEAD against the index, the changes list the index
  // against the working tree, so each side now reports a single change.
  await row(0).click();
  await expect(page.locator(".light-diff-summary")).toContainText("共 1 处变更", {
    timeout: 30000,
  });
  await row(1).click();
  await expect(page.locator(".light-diff-summary")).toContainText("共 1 处变更", {
    timeout: 30000,
  });

  // Group headers carry the VS Code actions.
  await group("暂存的更改").hover();
  await group("暂存的更改")
    .getByRole("button", { name: "取消暂存全部" })
    .click();
  await expect(group("暂存的更改").locator(".group-count")).toHaveText("0", {
    timeout: 30000,
  });
  await expect(group("更改").locator(".group-count")).toHaveText("2");

  // The commit button is a split button with the VS Code variants.
  await page.getByRole("button", { name: "更多提交方式" }).click();
  for (const name of ["提交", "提交（修补）", "提交并推送", "提交并同步"])
    await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "提交（修补）", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("修补上一次提交");
  await expect(page.locator("#amend-message")).toHaveValue("补充文档");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The workspace menu speaks Git and opens the new panels.
  await page.locator(".workspace-menu > summary").click();
  for (const name of [
    "拉取（变基）",
    "抓取",
    "同步（先拉取再推送）",
    "推送到…",
    "标签…",
    "远端…",
    "恢复已丢失的提交（reflog）",
    "子模块…",
    "比较两个引用…",
    "清理未跟踪文件",
  ])
    await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();

  await page.getByRole("menuitem", { name: "标签…", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("v1.0");
  await page.getByRole("button", { name: "关闭弹窗" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.locator(".workspace-menu > summary").click();
  await page.getByRole("menuitem", { name: "远端…", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("origin");
  await page.getByRole("button", { name: "关闭弹窗" }).click();

  await page.locator(".workspace-menu > summary").click();
  await page
    .getByRole("menuitem", { name: "恢复已丢失的提交（reflog）", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("HEAD@{");
  await page.getByRole("button", { name: "关闭弹窗" }).click();

  // Blame is reachable from the file menu.
  await row(0).click({ button: "right" });
  await page.getByRole("menuitem", { name: "查看文件责备", exact: true }).click();
  await expect(page.locator('[aria-label="责备视图"]')).toBeVisible();
  await expect(page.locator('[aria-label="责备视图"]')).toContainText("line 1");
  await page.getByRole("button", { name: "关闭", exact: true }).click();

  // The status bar shows the sync state.
  await expect(page.locator(".footer-sync")).toBeVisible();

  // History draws the graph and offers the commit actions.
  await page.getByRole("button", { name: "版本历史" }).click();
  await expect(page.locator(".history-graph").first()).toBeVisible({
    timeout: 30000,
  });
  await page.locator(".history-row").first().click({ button: "right" });
  for (const name of [
    "拣选提交",
    "还原提交",
    "重置到此提交…",
    "从此提交创建分支",
    "从此提交创建标签",
    "检出此提交",
    "复制提交 SHA",
  ])
    await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "重置到此提交…", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("重置到提交");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  expect(errors).toEqual([]);
  console.log(
    "PASS: hunk staging with VS Code diff modes, split commit menu, tags, remotes, reflog, blame, sync indicator and commit graph actions",
  );
} finally {
  if (app) await app.close();
  await fs.rm(temp, { recursive: true, force: true });
}
