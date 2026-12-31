import { _electron as electron, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const { GitService } = createRequire(import.meta.url)("../electron/git.cjs");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-git-ui-"));
const root = path.join(temp, "repo"),
  data = path.join(temp, "data");
const cli = (args) => {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    detached: process.platform === "win32",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr);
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
  const lines = Array.from({ length: 3000 }, (_, index) => `line ${index + 1}`);
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.writeFile(path.join(root, "src/big.cs"), lines.join("\n") + "\n");
  await fs.writeFile(
    path.join(root, "src/main.ts"),
    "export const value = 1;\n",
  );
  cli(["add", "-A"]);
  cli(["commit", "-m", "初始化"]);
  const edited = lines.slice();
  edited[10] = "line 11 changed";
  edited[2990] = "line 2991 changed";
  await fs.writeFile(path.join(root, "src/big.cs"), edited.join("\n") + "\n");
  await fs.writeFile(
    path.join(root, "src/main.ts"),
    "export const value = 2;\n",
  );
  cli(["add", "src/main.ts"]);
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
        listWidth: 370,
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
  await page.evaluate(() => localStorage.removeItem("revx.fileLayout"));
  await page.reload();

  // Git shows the staged and the unstaged list only; untracked files live in
  // the unstaged list and are marked as added.
  await expect(page.locator(".file-group-header")).toHaveCount(2, {
    timeout: 30000,
  });
  const group = (label) =>
    page
      .locator(".file-group-header")
      .filter({ has: page.locator(`.group-label[aria-label="${label}"]`) });
  await expect(group("暂存的更改").locator(".group-count")).toHaveText("1");
  await expect(group("更改").locator(".group-count")).toHaveText("2");
  await expect(
    page.getByRole("button", { name: "未跟踪的更改", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "合并更改", exact: true }),
  ).toHaveCount(0);
  const untracked = page
    .locator(".file-row")
    .filter({ has: page.locator('.file-name[data-path="notes.txt"]') });
  await expect(untracked.locator(".badge")).toHaveText("A");

  // A 3000-line file with two edits is compared line by line, and the two
  // panes each carry their own scrollbars.
  await page.locator('.file-name[data-path="src/big.cs"]').click();
  await expect(page.locator(".light-diff-summary")).toContainText(
    "共 2 处变更",
    { timeout: 30000 },
  );
  await expect(page.locator(".light-diff-summary")).toContainText("+2");
  await expect(page.locator(".light-diff-cell.del").first()).toBeVisible();
  await expect(page.locator(".light-diff-cell.add").first()).toBeVisible();
  await expect(page.locator(".light-diff-pane")).toHaveCount(2);
  await expect(page.locator(".light-diff-sash")).toHaveCount(1);
  for (const side of ["left", "right"]) {
    const pane = page.locator(`.light-diff-pane.${side}`);
    await expect(
      pane
        .locator(".light-diff-row.split.pane")
        .first()
        .locator(".light-diff-cell"),
    ).toHaveCount(1);
    const metrics = await pane.evaluate((element) => ({
      overflowX: getComputedStyle(element).overflowX,
      overflowY: getComputedStyle(element).overflowY,
      overflow: element.scrollWidth - element.clientWidth,
    }));
    expect(metrics.overflowX).toBe("auto");
    expect(metrics.overflowY).toBe("auto");
    expect(metrics.overflow).toBeLessThanOrEqual(1);
  }

  // The panes follow each other vertically.
  await page.locator(".light-diff-pane.left").evaluate((element) => {
    element.scrollTop = 420;
  });
  await expect
    .poll(() =>
      page
        .locator(".light-diff-pane.right")
        .evaluate((element) => element.scrollTop),
    )
    .toBe(420);

  // Dragging the sash resizes both panes.
  const leftWidth = () =>
    page
      .locator(".light-diff-pane.left")
      .evaluate((element) => element.clientWidth);
  const before = await leftWidth();
  const sash = await page.locator(".light-diff-sash").boundingBox();
  await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    sash.x + sash.width / 2 - 120,
    sash.y + sash.height / 2,
    {
      steps: 6,
    },
  );
  await page.mouse.up();
  expect(await leftWidth()).toBeLessThan(before - 60);

  // The context menu speaks Git and hides every SVN-only action.
  await page
    .locator('.file-name[data-path="src/main.ts"]')
    .click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "暂存更改", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "取消暂存", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", {
      name: "从版本控制移除（保留本地文件）",
      exact: true,
    }),
  ).toBeVisible();
  for (const name of [
    "添加到版本控制",
    "加锁",
    "解锁",
    "查看／修改属性",
    "更新所选路径",
    "清理工作副本",
  ])
    await expect(page.getByRole("menuitem", { name, exact: true })).toHaveCount(
      0,
    );
  await page.getByRole("menuitem", { name: "取消暂存", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("从暂存区移回工作区");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "取消暂存", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(group("暂存的更改").locator(".group-count")).toHaveText("0");
  await expect(group("更改").locator(".group-count")).toHaveText("3");

  // Branch management lists the local branches and creates new ones.
  await page.getByRole("button", { name: "分支", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("本地分支");
  await expect(page.getByRole("dialog")).toContainText("创建分支");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // One click switches the whole window; nothing of the other engine remains.
  const sidebar = page.locator("#workspace-sidebar");
  await page.locator(".vcs-switch button", { hasText: "SVN" }).click();
  await expect(page.locator(".project-entry")).toHaveCount(0);
  await expect(
    sidebar.getByRole("button", { name: "检出 SVN 工作副本" }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole("button", { name: "克隆 Git 仓库" }),
  ).toHaveCount(0);
  await expect(page.locator(".footer-engine-status")).toHaveCount(1);
  await expect(page.locator(".footer-engine-status")).toContainText("SVN");
  await page.locator(".vcs-switch button", { hasText: "Git" }).click();
  await expect(page.locator(".project-entry")).toHaveCount(1);
  await expect(
    sidebar.getByRole("button", { name: "克隆 Git 仓库" }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole("button", { name: "检出 SVN 工作副本" }),
  ).toHaveCount(0);
  await expect(page.locator(".footer-engine-status")).toContainText("Git");

  await fs.mkdir("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/git-mode-light.png" });
  expect(errors).toEqual([]);
  console.log(
    "PASS: Git lists, added marker, real large-file diff with both panes, Git-only menu, unstage, branch dialog and one-click mode switch",
  );
} finally {
  if (app) await app.close();
  await fs.rm(temp, { recursive: true, force: true });
}
