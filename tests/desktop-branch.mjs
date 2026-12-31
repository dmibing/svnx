import { _electron as electron, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const { GitService } = createRequire(import.meta.url)("../electron/git.cjs");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-branch-"));
const root = path.join(temp, "repo"),
  data = path.join(temp, "data"),
  remote = path.join(temp, "remote.git");
const run = (args, cwd = root) => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    detached: process.platform === "win32",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout;
};
const tryRun = (args) => {
  try {
    return run(args).trim();
  } catch {
    return "";
  }
};
const cli = (args, cwd = root) => run(args, cwd);
const head = () => cli(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
const status = () => cli(["status", "--porcelain"]).trim();
const branches = () =>
  cli(["branch", "--format=%(refname:short)"])
    .split(/\r?\n/)
    .map((name) => name.trim())
    .filter(Boolean);
const fileText = () => fs.readFile(path.join(root, "src/app.ts"), "utf8");
const escapeRegExp = (value) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
let app;
try {
  await fs.mkdir(root);
  await fs.mkdir(data);
  cli(["init", "-b", "main", "."]);
  cli(["config", "user.name", "测试用户"]);
  cli(["config", "user.email", "test@example.com"]);
  cli(["config", "core.autocrlf", "false"]);
  const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
  const write = (text) =>
    fs.writeFile(path.join(root, "src/app.ts"), text, "utf8");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await write(lines.join("\n") + "\n");
  await fs.writeFile(path.join(root, "README.md"), "# 说明\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "初始化"]);

  // A branch that conflicts with main on the same line.
  cli(["switch", "-c", "feature"]);
  const feature = lines.slice();
  feature[2] = "line 3 功能分支改动";
  await write(feature.join("\n") + "\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "功能分支改动"]);
  const featureSha = cli(["rev-parse", "feature"]).trim();

  // Two commits on main that touch the same line again.
  cli(["switch", "main"]);
  const first = lines.slice();
  first[2] = "line 3 主干改动";
  await write(first.join("\n") + "\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "主干改动"]);
  const second = lines.slice();
  second[2] = "line 3 主干再次改动";
  await write(second.join("\n") + "\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "主干再次改动"]);

  // A branch that merges cleanly, and one that is not merged into main.
  cli(["switch", "-c", "docs"]);
  await fs.mkdir(path.join(root, "docs"), { recursive: true });
  await fs.writeFile(path.join(root, "docs/guide.md"), "# 指南\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "文档分支改动"]);
  cli(["switch", "-c", "topic", "main"]);
  await fs.writeFile(path.join(root, "topic.txt"), "主题\n");
  cli(["add", "-A"]);
  cli(["commit", "-m", "主题分支改动"]);
  cli(["switch", "main"]);
  cli(["init", "--bare", remote], temp);
  cli(["remote", "add", "origin", remote]);
  cli(["push", "-u", "origin", "main"]);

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
  const dialog = page.getByRole("dialog");
  const banner = page.locator(".progress-banner");
  const row = (name) =>
    page
      .locator(".git-branch-row")
      .filter({
        has: page.locator(".git-branch-name", {
          hasText: new RegExp(`^${escapeRegExp(name)}$`),
        }),
      });
  const commitRow = (message) =>
    page.locator(".history-row").filter({ hasText: message }).first();
  const conflictRow = () =>
    page
      .locator(".file-row")
      .filter({ has: page.locator('.file-name[data-path="src/app.ts"]') });

  // The status bar carries the branch, like Visual Studio.
  await expect(page.locator(".footer-branch")).toContainText("main", {
    timeout: 30000,
  });
  await expect(page.locator(".footer-changes")).toBeVisible();

  // The branch picker switches branches without opening the dialog.
  await page.locator(".footer-branch").click();
  const picker = page.getByRole("menu", { name: "分支" });
  await expect(
    picker.getByRole("menuitem", { name: "feature", exact: true }),
  ).toBeVisible();
  await expect(
    picker.getByRole("menuitem", { name: "main", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await picker.getByRole("menuitem", { name: "docs", exact: true }).click();
  await expect.poll(() => head()).toBe("docs");
  await expect(page.locator(".footer-branch")).toContainText("docs");
  await expect(page.getByRole("menu", { name: "分支" })).toHaveCount(0);

  // The toolbar button opens the full branch dialog.
  await page.getByRole("button", { name: "分支", exact: true }).click();
  await expect(dialog).toContainText("当前分支");
  await dialog.getByRole("button", { name: "切换到分支 main" }).click();
  await expect(dialog).toContainText("已切换到分支 main");
  expect(head()).toBe("main");
  await expect(dialog).toContainText("本地分支 · 4");

  // Create, reject an invalid name, and rename.
  await dialog.getByLabel("新分支名称").fill("release/1.0");
  await dialog.getByRole("button", { name: "创建分支", exact: true }).click();
  await expect(dialog).toContainText("已创建分支 release/1.0");
  expect(head()).toBe("release/1.0");
  await expect(dialog).toContainText("本地分支 · 5");
  await dialog.getByLabel("新分支名称").fill("bad name");
  await expect(
    dialog.getByRole("button", { name: "创建分支", exact: true }),
  ).toBeDisabled();
  await expect(dialog).toContainText("分支名称不能以");
  await dialog.getByLabel("新分支名称").fill("");
  await dialog.getByRole("button", { name: "重命名", exact: true }).click();
  await dialog.getByLabel("新的分支名称").fill("release/1.1");
  await dialog.getByRole("button", { name: "确认重命名" }).click();
  await expect(dialog).toContainText(
    "已把分支 release/1.0 重命名为 release/1.1",
  );
  expect(head()).toBe("release/1.1");
  await expect(dialog.getByLabel("新的分支名称")).toHaveCount(0);

  // A branch can start from another branch.
  await dialog.getByLabel("新分支名称").fill("from-feature");
  await dialog.getByRole("button", { name: "指定起点" }).click();
  await dialog.getByLabel("分支起点").fill("feature");
  await dialog.getByRole("button", { name: "创建分支", exact: true }).click();
  await expect(dialog).toContainText("已创建分支 from-feature");
  expect(cli(["rev-parse", "HEAD"]).trim()).toBe(featureSha);

  // Merge a branch that does not conflict, then delete it.
  await dialog.getByRole("button", { name: "切换到分支 main" }).click();
  await expect(dialog).toContainText("已切换到分支 main");
  await row("docs").hover();
  await row("docs").getByRole("button", { name: "合并到当前" }).click();
  await expect(dialog).toContainText("将分支 docs 合并到当前分支？");
  await dialog.getByRole("button", { name: "确认合并" }).click();
  await expect(dialog).toContainText("已将分支 docs 合并到当前分支");
  expect(cli(["ls-files", "docs/guide.md"]).trim()).toBe("docs/guide.md");
  await row("docs").hover();
  await row("docs").getByRole("button", { name: "删除", exact: true }).click();
  await dialog.getByRole("button", { name: "确认删除" }).click();
  await expect(dialog).toContainText("已删除分支 docs");
  expect(branches()).not.toContain("docs");

  // An unmerged branch needs the explicit force option.
  await row("topic").hover();
  await row("topic").getByRole("button", { name: "删除", exact: true }).click();
  await dialog.getByRole("button", { name: "确认删除" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(branches()).toContain("topic");
  await dialog.getByLabel("强制删除未合并的分支").check();
  await dialog.getByRole("button", { name: "确认删除" }).click();
  await expect(dialog).toContainText("已删除分支 topic");
  expect(branches()).not.toContain("topic");

  // A branch without an upstream is published from the status bar.
  await dialog.getByLabel("新分支名称").fill("publish-me");
  await dialog.getByRole("button", { name: "创建分支", exact: true }).click();
  await expect(dialog).toContainText("已创建分支 publish-me");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".footer-sync")).toHaveText("发布分支");
  await page.locator(".footer-sync").click();
  await expect(dialog).toContainText("未设置");
  await page.getByRole("button", { name: "建立上游并推送" }).click();
  await expect
    .poll(() => tryRun(["ls-remote", "--heads", "origin", "publish-me"]))
    .not.toBe("");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".footer-sync")).toContainText("↑");

  // With an upstream the same indicator opens the network operations.
  await page.locator(".footer-sync").click();
  const network = page.getByRole("menu", { name: "网络操作" });
  for (const name of ["提取", "拉取", "推送", "同步（先拉取再推送）"])
    await expect(
      network.getByRole("menuitem", { name, exact: true }),
    ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(network).toHaveCount(0);

  // Back on main for the conflict scenarios.
  await page.locator(".footer-branch").click();
  await page.getByRole("menuitem", { name: "main", exact: true }).click();
  await expect.poll(() => head()).toBe("main");

  // ---- Merge conflict: compare, merge by hand, then commit to finish ----
  await page.getByRole("button", { name: "分支", exact: true }).click();
  await row("feature").hover();
  await row("feature").getByRole("button", { name: "合并到当前" }).click();
  await dialog.getByRole("button", { name: "确认合并" }).click();
  await expect(dialog).toContainText("合并已停在");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(banner).toContainText("合并进行中");
  expect(status()).toContain("UU src/app.ts");
  expect(await fileText()).toContain("<<<<<<<");

  // The conflicted file opens the merge editor with both versions side by side.
  await conflictRow().click();
  await expect(page.locator(".merge-view")).toBeVisible();
  await expect(page.locator(".merge-toolbar").first()).toContainText(
    "左侧：本地内容",
  );
  await expect(page.locator(".merge-sources")).toContainText(
    "line 3 主干再次改动",
  );
  await expect(page.locator(".merge-sources")).toContainText(
    "line 3 功能分支改动",
  );
  await expect(page.locator(".merge-block-toolbar")).toContainText(
    "剩余 1 个冲突块",
  );
  await expect(
    page.getByRole("button", { name: "保存并标记解决", exact: true }),
  ).toBeDisabled();

  // Manual merge: take the incoming side for the block, then edit the result.
  await page
    .getByRole("button", { name: "本块采用右侧", exact: true })
    .click();
  await expect(page.locator(".merge-block-toolbar")).toContainText(
    "冲突标记已清除",
  );
  const resultArea = page.locator(
    ".merge-result .monaco-editor textarea.inputarea",
  );
  await resultArea.focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("// 手动合并\n");
  await page
    .getByRole("button", { name: "保存并标记解决", exact: true })
    .click();
  await expect(page.locator(".merge-view")).toHaveCount(0);
  const merged = await fileText();
  expect(merged).toContain("line 3 功能分支改动");
  expect(merged).toContain("// 手动合并");
  expect(merged).not.toContain("<<<<<<<");
  expect(status()).not.toContain("UU");

  // The banner keeps the next step in sight: commit finishes the merge.
  await expect(banner).toContainText("合并进行中");
  await page.locator(".commit-message-row textarea").fill("合并 feature");
  await page.locator(".commit-submit").click();
  await expect(dialog).toContainText("提交");
  await dialog.locator("#message").fill("合并 feature");
  await dialog.getByRole("button", { name: /^提交 \d+ 个路径$/ }).click();
  await expect(
    page.getByRole("heading", { name: "提交成功", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  expect(tryRun(["rev-parse", "--verify", "MERGE_HEAD"])).toBe("");
  expect(
    cli(["rev-list", "--parents", "-1", "HEAD"]).trim().split(" ").length,
  ).toBe(3);

  // ---- Cherry-pick conflict: resolve in the editor, then continue ----
  await page.getByRole("button", { name: "版本历史" }).click();
  await expect(page.locator(".history-row").first()).toBeVisible({
    timeout: 30000,
  });
  await commitRow("主干改动").click({ button: "right" });
  await page.getByRole("menuitem", { name: "拣选提交", exact: true }).click();
  await dialog.getByRole("button", { name: "拣选", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(banner).toContainText("拣选进行中");
  expect(status()).toContain("UU src/app.ts");
  await conflictRow().click();
  await expect(page.locator(".merge-view")).toBeVisible();
  await expect(page.locator(".merge-sources")).toContainText(
    "line 3 功能分支改动",
  );
  await page
    .getByRole("button", { name: "本块采用左侧", exact: true })
    .click();
  await page
    .getByRole("button", { name: "保存并标记解决", exact: true })
    .click();
  await expect(page.locator(".merge-view")).toHaveCount(0);
  await banner.getByRole("button", { name: "继续拣选" }).click();
  await expect(banner).toHaveCount(0);
  expect(status()).toBe("");
  expect(cli(["log", "-1", "--pretty=%s"]).trim()).toContain("主干改动");

  // ---- Revert conflict: resolve in the editor, then continue ----
  await page.getByRole("button", { name: "版本历史" }).click();
  await expect(page.locator(".history-row").first()).toBeVisible({
    timeout: 30000,
  });
  await commitRow("主干改动").click({ button: "right" });
  await page.getByRole("menuitem", { name: "还原提交", exact: true }).click();
  await dialog.getByRole("button", { name: "还原提交", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(banner).toContainText("还原进行中");
  await conflictRow().click();
  await expect(page.locator(".merge-view")).toBeVisible();
  await page
    .getByRole("button", { name: "本块采用右侧", exact: true })
    .click();
  await page
    .getByRole("button", { name: "保存并标记解决", exact: true })
    .click();
  await expect(page.locator(".merge-view")).toHaveCount(0);
  await banner.getByRole("button", { name: "继续还原" }).click();
  await expect(banner).toHaveCount(0);
  expect(status()).toBe("");
  expect(cli(["log", "-1", "--pretty=%s"]).trim()).toContain("Revert");

  // ---- Rebase conflict: the editor opens, and the rebase can be aborted ----
  await page.getByRole("button", { name: "分支", exact: true }).click();
  await row("feature").hover();
  await row("feature").getByRole("button", { name: "变基到此" }).click();
  await expect(dialog).toContainText("把当前分支变基到 feature？");
  await dialog.getByRole("button", { name: "确认变基" }).click();
  await expect(dialog).toContainText("变基已停在");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(banner).toContainText("变基进行中");
  await conflictRow().click();
  await expect(page.locator(".merge-view")).toBeVisible();
  await page
    .getByRole("button", { name: "使用左侧全部内容", exact: true })
    .click();
  await expect(page.locator(".merge-block-toolbar")).toContainText(
    "冲突标记已清除",
  );
  await banner.getByRole("button", { name: "中止变基" }).click();
  await expect(banner).toHaveCount(0);
  expect(status()).toBe("");
  expect(head()).toBe("main");

  expect(errors).toEqual([]);
  console.log(
    "PASS: branch picker and dialog, create, rename, switch, clean merge, delete with force, publish, network menu, and conflict compare, manual merge and continue for merge, cherry-pick, revert and rebase",
  );
} finally {
  if (app) await app.close();
  await fs.rm(temp, { recursive: true, force: true });
}
