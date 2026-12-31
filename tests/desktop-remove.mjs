import { _electron as electron, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const { GitService } = createRequire(import.meta.url)("../electron/git.cjs");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-remove-ui-"));
const data = path.join(temp, "data");
const cli = (cwd, args) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    detached: process.platform === "win32",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
};
const makeRepo = async (folder, name) => {
  const root = path.join(temp, folder);
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  cli(root, ["init", "-b", "main", "."]);
  cli(root, ["config", "user.name", "测试用户"]);
  cli(root, ["config", "user.email", "test@example.com"]);
  cli(root, ["config", "core.autocrlf", "false"]);
  await fs.writeFile(
    path.join(root, "src/main.ts"),
    "export const value = 1;\n",
  );
  cli(root, ["add", "-A"]);
  cli(root, ["commit", "-m", "初始化"]);
  await fs.writeFile(
    path.join(root, "src/main.ts"),
    "export const value = 2;\n",
  );
  const service = new GitService({
    executable: "git",
    backupDirectory: path.join(temp, "backups"),
  });
  return {
    root,
    workspace: {
      ...(await service.inspect(root)),
      id: `fixture-${folder}`,
      name,
      vcs: "git",
    },
  };
};
let app;
try {
  await fs.mkdir(data);
  const a = await makeRepo("repo-a", "甲项目");
  const b = await makeRepo("repo-b", "乙项目");
  await fs.writeFile(
    path.join(data, "settings.json"),
    JSON.stringify({
      version: 1,
      settings: {
        theme: "light",
        svnPath: "svn",
        gitPath: "git",
        listWidth: 370,
        locale: "zh-CN",
        autoCheckUpdates: false,
      },
      workspaces: [a.workspace, b.workspace],
    }),
  );
  app = await electron.launch({
    args: ["."],
    env: { ...process.env, REVX_TEST_DATA: data, REVX_DEV_URL: "" },
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.evaluate(() => localStorage.removeItem("revx.fileLayout"));
  await page.reload();
  const rows = page.locator(".project-entry");
  await expect(rows).toHaveCount(2, { timeout: 30000 });
  await expect(page.locator(".workspace-heading .breadcrumb")).toHaveText(
    "甲项目",
  );
  const rowA = rows.filter({ hasText: "甲项目" });
  const rowB = rows.filter({ hasText: "乙项目" });
  const removeA = rowA.getByRole("button", { name: "移除文件夹", exact: true });
  const removeB = rowB.getByRole("button", { name: "移除文件夹", exact: true });
  await expect(removeA).toBeVisible();
  await expect(removeB).toBeVisible();
  // The control sits at the right end of the row, inside it, at icon size.
  const rowBox = await rowB.boundingBox();
  const buttonBox = await removeB.boundingBox();
  expect(Math.round(buttonBox.width)).toBe(22);
  expect(Math.round(buttonBox.height)).toBe(22);
  const rightGap = rowBox.x + rowBox.width - (buttonBox.x + buttonBox.width);
  expect(rightGap).toBeGreaterThanOrEqual(10);
  expect(rightGap).toBeLessThanOrEqual(14);
  expect(buttonBox.y).toBeGreaterThanOrEqual(rowBox.y);
  expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(
    rowBox.y + rowBox.height,
  );
  await fs.mkdir("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/remove-folder-row.png" });

  // Asking about another folder must not switch the view, and cancelling keeps both.
  await removeB.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("移除文件夹");
  await expect(dialog).toContainText(/仅从侧栏移除\s*乙项目\s*的记录/);
  await expect(dialog).toContainText("不会被删除");
  await expect(page.locator(".workspace-heading .breadcrumb")).toHaveText(
    "甲项目",
  );
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(rows).toHaveCount(2);

  // Removing the active folder works while its own status query is in flight.
  await page
    .getByRole("button", { name: "刷新状态 (F5)", exact: true })
    .click();
  await removeA.click();
  const activeDialog = page.getByRole("dialog");
  await expect(activeDialog).toBeVisible();
  await activeDialog
    .getByRole("button", { name: "移除记录", exact: true })
    .click();
  await expect(activeDialog).toHaveCount(0);
  await expect(rows).toHaveCount(1);
  await expect(rows.filter({ hasText: "甲项目" })).toHaveCount(0);
  await expect(page.locator(".workspace-heading .breadcrumb")).toHaveText(
    "乙项目",
  );
  // Nothing on disk is touched and the record leaves the settings file.
  expect(await fs.readFile(path.join(a.root, "src/main.ts"), "utf8")).toBe(
    "export const value = 2;\n",
  );
  await fs.stat(a.root);
  const settings = JSON.parse(
    await fs.readFile(path.join(data, "settings.json"), "utf8"),
  );
  expect(settings.workspaces.map((w) => w.name)).toEqual(["乙项目"]);
  // It stays out of the list after a restart.
  await page.reload();
  await expect(rows).toHaveCount(1, { timeout: 30000 });
  await expect(rows.filter({ hasText: "甲项目" })).toHaveCount(0);

  // The last folder still goes through the context menu and empties the list.
  await rows
    .filter({ hasText: "乙项目" })
    .locator(".project")
    .click({ button: "right" });
  const lastDialog = page.getByRole("dialog");
  await expect(lastDialog).toBeVisible();
  await lastDialog
    .getByRole("button", { name: "移除记录", exact: true })
    .click();
  await expect(rows).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "打开你的项目" }),
  ).toBeVisible();
  const emptied = JSON.parse(
    await fs.readFile(path.join(data, "settings.json"), "utf8"),
  );
  expect(emptied.workspaces).toEqual([]);
  expect(await fs.readFile(path.join(b.root, "src/main.ts"), "utf8")).toBe(
    "export const value = 2;\n",
  );
  expect(errors).toEqual([]);
  console.log(
    "PASS: remove folder button on every row, dialog targets the folder without switching, active folder removal during a query, list and settings update, restart persistence, files untouched",
  );
} finally {
  if (app) await app.close().catch(() => {});
  await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
}
