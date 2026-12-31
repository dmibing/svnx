const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { GitService } = require("../electron/git.cjs");
const { runGit } = require("../electron/git-runner.cjs");
const { parseRemote, detectPlatform } = require("../electron/avatars.cjs");
const memory = require("../electron/memory.cjs");

let directory;
let counter = 0;

function cli(args, cwd, allowFailure = false) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    detached: process.platform === "win32",
    env: { ...process.env, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
  });
  if (!allowFailure)
    assert.equal(
      result.status,
      0,
      "git " + args.join(" ") + "\n" + result.stderr,
    );
  return result.stdout;
}

async function initRepo(dir) {
  await fs.mkdir(dir, { recursive: true });
  cli(["init", "-b", "main", "."], dir);
  cli(["config", "user.name", "测试用户"], dir);
  cli(["config", "user.email", "test@example.com"], dir);
  cli(["config", "core.autocrlf", "false"], dir);
  return dir;
}

async function write(dir, rel, data) {
  const full = path.join(dir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
  return full;
}

function commit(repo, message) {
  cli(["add", "-A"], repo);
  cli(["commit", "-m", message], repo);
  return cli(["rev-parse", "HEAD"], repo).trim();
}

function serve(repo, { id = "test" } = {}) {
  const service = new GitService({
    backupDirectory: path.join(directory, "backups-" + ++counter),
  });
  service.register({ id, path: repo, wcRoot: repo });
  return {
    service,
    exec: (method, params = {}) =>
      service.execute(method, { workspaceId: id, ...params }),
  };
}

async function remoteSetup(name) {
  const base = path.join(directory, name);
  const bare = path.join(base, "origin.git");
  const repo = path.join(base, "local");
  const other = path.join(base, "other");
  await fs.mkdir(bare, { recursive: true });
  cli(["init", "--bare", "-b", "main", "."], bare);
  await initRepo(repo);
  cli(["remote", "add", "origin", bare], repo);
  await write(repo, "a.txt", "base\n");
  commit(repo, "初始提交");
  cli(["push", "-u", "origin", "main"], repo);
  cli(["clone", bare, other], base);
  cli(["config", "user.name", "另一用户"], other);
  cli(["config", "user.email", "other@example.com"], other);
  cli(["config", "core.autocrlf", "false"], other);
  return { base, bare, repo, other };
}

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "revx-git-test-"));
});

after(async () => {
  if (directory) {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
    await fs.rm(resolved, { recursive: true, force: true });
  }
});

test("version, inspect and non-repository rejection", async () => {
  const { repo, bare } = await remoteSetup("inspect");
  await write(repo, "docs/readme.txt", "readme\n");
  commit(repo, "文档");
  cli(["push"], repo);
  const { service, exec } = serve(repo);
  assert.match(await service.version(), /^git version 2\./);
  const info = await service.inspect(repo);
  assert.equal(info.vcs, "git");
  assert.equal(info.path, await fs.realpath(repo));
  assert.equal(info.wcRoot, await fs.realpath(repo));
  assert.equal(info.name, "local");
  assert.equal(info.url, bare);
  assert.equal(info.repositoryRoot, bare);
  assert.equal(info.uuid, "");
  assert.equal(info.revision, 0);
  assert.equal(info.branch, "main");
  assert.equal(info.head, cli(["rev-parse", "HEAD"], repo).trim());
  assert.equal(info.detached, false);
  assert.equal(info.upstream, "origin/main");
  assert.equal(info.ahead, 0);
  assert.equal(info.behind, 0);
  const nested = await service.inspect(path.join(repo, "docs"));
  assert.equal(nested.path, await fs.realpath(path.join(repo, "docs")));
  assert.equal(nested.wcRoot, await fs.realpath(repo));
  assert.equal(nested.name, "docs");
  const plain = path.join(directory, "plain-not-repo");
  await fs.mkdir(plain, { recursive: true });
  await assert.rejects(
    service.inspect(plain),
    (e) => e.code === "VALIDATION" && /请选择 Git 仓库目录/.test(e.message),
  );
  const result = await exec("info");
  assert.equal(result.vcs, "git");
  assert.equal(result.branch, "main");
  assert.equal(result.wcRoot, await fs.realpath(repo));
  assert.equal(result.url, bare);
  const bad = new GitService({
    executable: path.join(directory, "no-such-git.exe"),
    backupDirectory: path.join(directory, "backups-bad"),
  });
  await assert.rejects(
    bad.version(),
    (e) => e.code === "ENGINE" && /找不到 Git/.test(e.message),
  );
});

test("status maps modified, added, deleted, untracked, ignored and renamed entries", async () => {
  const repo = await initRepo(path.join(directory, "status-repo"));
  await write(repo, ".gitignore", "*.log\n");
  await write(repo, "a.txt", "one\n");
  await write(repo, "b.txt", "two\n");
  await write(repo, "del.txt", "delete me\n");
  await write(
    repo,
    "old name.txt",
    "rename content line 1\nrename content line 2\n",
  );
  await write(repo, "sub/nested.txt", "nested\n");
  commit(repo, "初始提交");
  const { exec } = serve(repo);
  await fs.appendFile(path.join(repo, "a.txt"), "changed\n");
  await write(repo, "added.txt", "new\n");
  cli(["add", "added.txt"], repo);
  await fs.rm(path.join(repo, "del.txt"));
  await write(repo, "untracked.txt", "u\n");
  await write(repo, "ignored.log", "l\n");
  cli(["mv", "old name.txt", "new name.txt"], repo);
  const entries = await exec("status");
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const modified = byPath.get("a.txt");
  assert.equal(modified.status, "modified");
  assert.equal(modified.staged, false);
  assert.equal(modified.directory, false);
  assert.equal(modified.symlink, false);
  const added = byPath.get("added.txt");
  assert.equal(added.status, "added");
  assert.equal(added.staged, true);
  const deleted = byPath.get("del.txt");
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.staged, false);
  const untracked = byPath.get("untracked.txt");
  assert.equal(untracked.status, "unversioned");
  assert.equal(untracked.staged, false);
  const renamed = byPath.get("new name.txt");
  assert.equal(renamed.status, "replaced");
  assert.equal(renamed.staged, true);
  assert.equal(renamed.movedFrom, "old name.txt");
  assert.equal(renamed.movedTo, "new name.txt");
  assert.ok(!byPath.has("ignored.log"));
  for (const entry of entries) {
    assert.equal(entry.props, "none");
    assert.equal(entry.revision, 0);
    assert.equal(entry.treeConflict, false);
    assert.equal(entry.copied, false);
    assert.equal(entry.lock, null);
    assert.equal(typeof entry.staged, "boolean");
    assert.equal(typeof entry.directory, "boolean");
    assert.equal(typeof entry.symlink, "boolean");
  }
  const withIgnored = await exec("status", { showIgnored: true });
  assert.equal(
    withIgnored.find((entry) => entry.path === "ignored.log").status,
    "ignored",
  );
  cli(["add", "a.txt"], repo);
  const staged = (await exec("status")).find((entry) => entry.path === "a.txt");
  assert.equal(staged.status, "modified");
  assert.equal(staged.staged, true);
});

test("partial commit keeps unselected staged changes out of the commit", async () => {
  const repo = await initRepo(path.join(directory, "commit-repo"));
  await write(repo, "a.txt", "a1\n");
  await write(repo, "b.txt", "b1\n");
  await write(repo, "old.txt", "old content line 1\nold content line 2\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await fs.appendFile(path.join(repo, "a.txt"), "a2\n");
  cli(["add", "a.txt"], repo);
  await fs.appendFile(path.join(repo, "b.txt"), "b2\n");
  await write(repo, "new.txt", "new file\n");
  const plan = await exec("commitPlan", { paths: ["b.txt"] });
  assert.deepEqual(plan.paths, ["b.txt"]);
  assert.equal(plan.entries.length, 1);
  assert.match(plan.fingerprint, /^[a-f0-9]{64}$/);
  const result = await exec("commit", {
    paths: plan.paths,
    fingerprint: plan.fingerprint,
    message: "只提交 b",
  });
  assert.match(result.sha, /^[a-f0-9]{40}$/);
  assert.equal(result.sha, cli(["rev-parse", "HEAD"], repo).trim());
  assert.equal(
    cli(["show", "--name-only", "--format=", "HEAD"], repo).trim(),
    "b.txt",
  );
  assert.equal(cli(["log", "-1", "--format=%s"], repo).trim(), "只提交 b");
  const afterPartial = await exec("status");
  assert.equal(
    afterPartial.find((entry) => entry.path === "a.txt").staged,
    true,
  );
  assert.equal(
    afterPartial.find((entry) => entry.path === "new.txt").status,
    "unversioned",
  );
  const stale = await exec("commitPlan", { paths: ["a.txt"] });
  await fs.appendFile(path.join(repo, "a.txt"), "a3\n");
  await assert.rejects(
    exec("commit", {
      paths: stale.paths,
      fingerprint: stale.fingerprint,
      message: "过期",
    }),
    (e) => e.code === "STALE" && /重新预览提交范围/.test(e.message),
  );
  const untracked = await exec("commitPlan", { paths: ["new.txt"] });
  assert.deepEqual(untracked.paths, ["new.txt"]);
  await exec("commit", {
    paths: untracked.paths,
    fingerprint: untracked.fingerprint,
    message: "中文提交说明\n\n第二行说明",
  });
  assert.equal(
    cli(["log", "-1", "--format=%B"], repo).trim(),
    "中文提交说明\n\n第二行说明",
  );
  assert.equal(
    cli(["log", "-1", "--name-only", "--format="], repo).trim(),
    "new.txt",
  );
  await fs.rm(path.join(repo, "b.txt"));
  const removePlan = await exec("commitPlan", { paths: ["b.txt"] });
  assert.equal(removePlan.entries[0].status, "deleted");
  assert.deepEqual(removePlan.warnings, [
    "删除将包含所选路径下的全部内容，请核对影响范围。",
  ]);
  await exec("commit", {
    paths: removePlan.paths,
    fingerprint: removePlan.fingerprint,
    message: "删除 b",
  });
  assert.match(
    cli(["show", "--name-status", "--format=", "HEAD"], repo).trim(),
    /^D\s+b\.txt$/,
  );
  await write(repo, "dir/one.txt", "1\n");
  await write(repo, "dir/two.txt", "2\n");
  const dirPlan = await exec("commitPlan", { paths: ["dir"] });
  assert.deepEqual(dirPlan.paths, ["dir/one.txt", "dir/two.txt"]);
  await exec("commit", {
    paths: dirPlan.paths,
    fingerprint: dirPlan.fingerprint,
    message: "新增目录",
  });
  cli(["mv", "old.txt", "moved.txt"], repo);
  const renamePlan = await exec("commitPlan", { paths: ["moved.txt"] });
  assert.ok(renamePlan.paths.includes("moved.txt"));
  assert.ok(renamePlan.paths.includes("old.txt"));
  assert.equal(renamePlan.entries[0].movedFrom, "old.txt");
  await exec("commit", {
    paths: renamePlan.paths,
    fingerprint: renamePlan.fingerprint,
    message: "重命名",
  });
  assert.match(
    cli(["show", "--name-status", "-M", "--format=", "HEAD"], repo).trim(),
    /^R\d+\s+old\.txt\s+moved\.txt$/m,
  );
  await assert.rejects(
    exec("commitPlan", { paths: ["dir/one.txt"] }),
    (e) =>
      e.code === "VALIDATION" && /所选路径没有可操作的变更/.test(e.message),
  );
  await assert.rejects(
    exec("commit", {
      paths: ["dir/one.txt"],
      fingerprint: "0".repeat(64),
      message: "空",
    }),
    (e) => e.code === "VALIDATION" && /没有可提交的变更/.test(e.message),
  );
});

test("revert discards working tree changes and keeps staged content with backups", async () => {
  const repo = await initRepo(path.join(directory, "revert-repo"));
  await write(repo, "a.txt", "original\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await fs.writeFile(path.join(repo, "a.txt"), "changed\n");
  await write(repo, "added.txt", "added content\n");
  cli(["add", "added.txt"], repo);
  await write(repo, "untracked.txt", "keep\n");
  await assert.rejects(
    exec("revertPlan", { paths: ["untracked.txt"] }),
    (e) => e.code === "VALIDATION",
  );
  const plan = await exec("revertPlan", {
    paths: ["a.txt", "added.txt", "untracked.txt"],
  });
  assert.deepEqual(plan.paths, ["a.txt"]);
  await assert.rejects(
    exec("revertPlan", { paths: ["added.txt"] }),
    (e) => e.code === "VALIDATION",
  );
  const result = await exec("revert", {
    paths: plan.paths,
    fingerprint: plan.fingerprint,
  });
  assert.match(result.backupId, /^[a-f0-9-]{36}$/);
  assert.equal(
    result.output,
    "已放弃工作区更改，已暂存内容保留。未跟踪文件不会被删除。",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "original\n",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "added.txt"), "utf8"),
    "added content\n",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "untracked.txt"), "utf8"),
    "keep\n",
  );
  const entries = await exec("status");
  assert.ok(!entries.some((entry) => entry.path === "a.txt"));
  const addedAfter = entries.find((entry) => entry.path === "added.txt");
  assert.equal(addedAfter.status, "added");
  assert.equal(addedAfter.staged, true);
  const backups = await exec("backups");
  assert.equal(backups[0].reason, "还原前备份");
  await exec("restoreBackup", { backupId: result.backupId });
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "changed\n",
  );
  await fs.writeFile(path.join(repo, "a.txt"), "second change\n");
  const stale = await exec("revertPlan", { paths: ["a.txt"] });
  await fs.writeFile(path.join(repo, "a.txt"), "third change\n");
  await assert.rejects(
    exec("revert", { paths: stale.paths, fingerprint: stale.fingerprint }),
    (e) => e.code === "STALE",
  );
});

test("incoming, fetch, fast-forward and merge pulls, and revision restore", async () => {
  const { repo, other } = await remoteSetup("update");
  const { exec } = serve(repo);
  let incoming = await exec("incoming");
  assert.equal(incoming.count, 0);
  assert.equal(incoming.ahead, 0);
  assert.equal(incoming.behind, 0);
  assert.equal(incoming.branch, "main");
  assert.equal(incoming.upstream, "origin/main");
  assert.deepEqual(incoming.paths, []);
  await fs.writeFile(path.join(other, "a.txt"), "remote change\n");
  await write(other, "c.txt", "new remote file\n");
  commit(other, "远端提交");
  cli(["push"], other);
  incoming = await exec("incoming");
  assert.equal(incoming.count, 1);
  assert.equal(incoming.behind, 1);
  assert.equal(incoming.ahead, 0);
  assert.ok(incoming.checkedAt);
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "base\n");
  const updated = await exec("update", {
    paths: [""],
    revision: "HEAD",
    mode: "ff",
  });
  assert.equal(updated.mode, "ff");
  assert.equal(updated.head, cli(["rev-parse", "HEAD"], repo).trim());
  const files = new Map(updated.files.map((file) => [file.path, file]));
  assert.equal(files.get("a.txt").status, "M");
  assert.equal(files.get("a.txt").conflict, false);
  assert.equal(files.get("c.txt").status, "A");
  assert.equal(files.get("c.txt").conflict, false);
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "remote change\n",
  );
  assert.equal((await exec("incoming")).count, 0);
  const history = await exec("log", { path: "a.txt", limit: 10 });
  const first = history[history.length - 1].revision;
  const headBefore = cli(["rev-parse", "HEAD"], repo).trim();
  const restored = await exec("update", {
    paths: ["a.txt"],
    revision: first.slice(0, 10),
  });
  assert.equal(restored.head, headBefore);
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), headBefore);
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "base\n");
  assert.equal(
    restored.files.find((file) => file.path === "a.txt").status,
    "M",
  );
  const afterRestore = await exec("status");
  assert.equal(
    afterRestore.find((entry) => entry.path === "a.txt").status,
    "modified",
  );
  await exec("update", { paths: ["a.txt"], revision: restored.head });
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "remote change\n",
  );
  assert.ok(!(await exec("status")).some((entry) => entry.path === "a.txt"));
  await fs.writeFile(path.join(other, "a.txt"), "remote second\n");
  commit(other, "远端第二提交");
  cli(["push"], other);
  await write(repo, "local.txt", "local file\n");
  commit(repo, "本地提交");
  const localHead = cli(["rev-parse", "HEAD"], repo).trim();
  const merged = await exec("update", {
    paths: [""],
    revision: "HEAD",
    mode: "merge",
  });
  assert.equal(merged.mode, "merge");
  assert.notEqual(merged.head, localHead);
  assert.ok(merged.files.some((file) => file.path === "a.txt"));
  assert.ok(merged.files.every((file) => file.conflict === false));
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "remote second\n",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "local.txt"), "utf8"),
    "local file\n",
  );
  await write(other, "d.txt", "fetched\n");
  const otherHead = commit(other, "远端新增");
  cli(["push"], other);
  const fetched = await exec("fetch");
  assert.equal(typeof fetched.output, "string");
  assert.equal(cli(["rev-parse", "origin/main"], repo).trim(), otherHead);
  await assert.rejects(fs.stat(path.join(repo, "d.txt")), { code: "ENOENT" });
  const afterFetch = await exec("incoming");
  assert.equal(afterFetch.count, 1);
  assert.equal(afterFetch.behind, 1);
  assert.ok(afterFetch.ahead >= 1);
});

test("incoming without upstream and failing fetch report results and errors", async () => {
  const repo = await initRepo(path.join(directory, "incoming-local"));
  await write(repo, "a.txt", "a\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  const incoming = await exec("incoming");
  assert.equal(incoming.count, 0);
  assert.equal(incoming.upstream, null);
  assert.equal(incoming.ahead, 0);
  assert.equal(incoming.behind, 0);
  assert.equal(incoming.branch, "main");
  assert.deepEqual(incoming.paths, []);
  cli(
    ["remote", "add", "origin", path.join(directory, "does-not-exist.git")],
    repo,
  );
  await assert.rejects(
    exec("incoming"),
    (e) => /^fetch:/.test(e.message) && !!e.code,
  );
});

test("fast-forward pull surfaces DIVERGED on diverged branches", async () => {
  const { repo, other } = await remoteSetup("diverged");
  const { exec } = serve(repo);
  await write(repo, "local.txt", "local\n");
  commit(repo, "本地");
  await write(other, "remote.txt", "remote\n");
  commit(other, "远端");
  cli(["push"], other);
  await assert.rejects(
    exec("update", { paths: [""], revision: "HEAD", mode: "ff" }),
    (e) => e.code === "DIVERGED",
  );
});

test("fetch, push, set upstream and NO_UPSTREAM handling", async () => {
  const { repo, other, bare } = await remoteSetup("push");
  const { exec } = serve(repo);
  await write(other, "d.txt", "fetched\n");
  const otherHead = commit(other, "远端新增");
  cli(["push"], other);
  const fetched = await exec("fetch");
  assert.equal(typeof fetched.output, "string");
  assert.equal(cli(["rev-parse", "origin/main"], repo).trim(), otherHead);
  await assert.rejects(fs.stat(path.join(repo, "d.txt")), { code: "ENOENT" });
  await exec("update", { paths: [""], revision: "HEAD", mode: "ff" });
  await fs.writeFile(path.join(repo, "a.txt"), "pushed\n");
  commit(repo, "本地推送");
  const mainHead = cli(["rev-parse", "HEAD"], repo).trim();
  const pushed = await exec("push");
  assert.equal(pushed.branch, "main");
  assert.equal(pushed.upstream, "origin/main");
  assert.equal(typeof pushed.output, "string");
  assert.equal(cli(["rev-parse", "refs/heads/main"], bare).trim(), mainHead);
  await exec("switchBranch", { name: "feature", create: true });
  await write(repo, "feature.txt", "feature\n");
  commit(repo, "特性提交");
  await assert.rejects(
    exec("push"),
    (e) => e.code === "NO_UPSTREAM" && /no upstream branch/i.test(e.message),
  );
  const established = await exec("push", { setUpstream: true });
  assert.equal(established.branch, "feature");
  assert.equal(established.upstream, "origin/feature");
  assert.equal(
    cli(["rev-parse", "refs/heads/feature"], bare).trim(),
    cli(["rev-parse", "HEAD"], repo).trim(),
  );
});

test("branches, switching, creation, deletion and clean merge", async () => {
  const { repo, bare } = await remoteSetup("branches");
  const { service, exec } = serve(repo);
  let state = await exec("branches");
  assert.equal(state.current, "main");
  assert.equal(state.detached, false);
  assert.equal(state.branches.length, 1);
  assert.equal(state.branches[0].name, "main");
  assert.equal(state.branches[0].current, true);
  assert.equal(state.branches[0].sha, cli(["rev-parse", "main"], repo).trim());
  assert.equal(state.branches[0].upstream, "origin/main");
  assert.deepEqual(
    state.remotes.map((remote) => remote.name),
    ["origin"],
  );
  assert.equal(state.remotes[0].url, bare);
  const switched = await exec("switchBranch", { name: "dev", create: true });
  assert.equal(switched.branch, "dev");
  assert.equal((await exec("branches")).current, "dev");
  await exec("switchBranch", { name: "main" });
  const fromSha = cli(["rev-parse", "main"], repo).trim();
  await exec("switchBranch", { name: "topic", create: true, from: fromSha });
  assert.equal(cli(["rev-parse", "topic"], repo).trim(), fromSha);
  await exec("switchBranch", { name: "main" });
  await assert.rejects(
    exec("deleteBranch", { name: "main" }),
    (e) => e.code === "VALIDATION" && /不能删除当前分支/.test(e.message),
  );
  await exec("deleteBranch", { name: "dev" });
  assert.ok(
    !(await exec("branches")).branches.some((branch) => branch.name === "dev"),
  );
  await exec("switchBranch", { name: "wip", create: true });
  await write(repo, "wip.txt", "wip\n");
  commit(repo, "wip 提交");
  await exec("switchBranch", { name: "main" });
  await assert.rejects(exec("deleteBranch", { name: "wip" }));
  await exec("deleteBranch", { name: "wip", force: true });
  assert.ok(
    !(await exec("branches")).branches.some((branch) => branch.name === "wip"),
  );
  await exec("switchBranch", { name: "feature", create: true });
  await write(repo, "feature.txt", "feature\n");
  commit(repo, "特性");
  await exec("switchBranch", { name: "main" });
  const merged = await exec("merge", { name: "feature" });
  assert.deepEqual(merged.conflicts, []);
  const featureFile = merged.files.find((file) => file.path === "feature.txt");
  assert.equal(featureFile.status, "A");
  assert.equal(featureFile.conflict, false);
  assert.equal(
    await fs.readFile(path.join(repo, "feature.txt"), "utf8"),
    "feature\n",
  );
  cli(["checkout", "--detach", "HEAD"], repo);
  const detached = await exec("branches");
  assert.equal(detached.detached, true);
  assert.equal(detached.current, "");
  const info = await service.inspect(repo);
  assert.equal(info.detached, true);
  assert.equal(info.branch, "");
  await exec("switchBranch", { name: "main" });
});

test("merge conflicts, conflict inspection and all resolve strategies", async () => {
  const repo = await initRepo(path.join(directory, "conflict-repo"));
  await write(repo, "a.txt", "base\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  const startConflict = async (tag, mainText, sideText) => {
    cli(["switch", "main"], repo);
    cli(["switch", "-c", tag], repo);
    await fs.writeFile(path.join(repo, "a.txt"), sideText);
    cli(["commit", "-am", "side " + tag], repo);
    cli(["switch", "main"], repo);
    await fs.writeFile(path.join(repo, "a.txt"), mainText);
    cli(["commit", "-am", "main " + tag], repo);
    const merged = await exec("merge", { name: tag });
    assert.deepEqual(merged.conflicts, ["a.txt"]);
    assert.ok(
      merged.files.some(
        (file) => file.path === "a.txt" && file.conflict && file.status === "C",
      ),
    );
    assert.match(merged.output, /CONFLICT/);
    return merged;
  };
  const conflictedEntry = async () =>
    (await exec("status")).find((entry) => entry.path === "a.txt");
  await startConflict("side1", "main1\n", "side1\n");
  assert.equal((await conflictedEntry()).status, "conflicted");
  const conflictContext = await exec("aiContext");
  assert.equal(conflictContext.source, "working");
  assert.ok(conflictContext.text.includes("C a.txt"));
  const conflict = await exec("conflict", { path: "a.txt" });
  assert.deepEqual(conflict.kinds, ["text"]);
  assert.equal(conflict.files["prev-base-file"].text, "base\n");
  assert.equal(conflict.files["prev-wc-file"].text, "main1\n");
  assert.equal(conflict.files["cur-base-file"].text, "side1\n");
  assert.match(conflict.current.text, /<<<<<<<|=======/);
  assert.ok(conflict.current.text.includes("side1"));
  assert.match(conflict.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(conflict.conflicts, []);
  assert.equal(conflict.tree, undefined);
  await assert.rejects(
    exec("resolve", {
      path: "a.txt",
      kind: "text",
      accept: "working",
      fingerprint: "0".repeat(64),
      content: "x\n",
    }),
    (e) => e.code === "STALE" && /冲突文件已被外部修改/.test(e.message),
  );
  await assert.rejects(
    exec("resolve", {
      path: "a.txt",
      kind: "text",
      accept: "working",
      fingerprint: conflict.fingerprint,
      content: "<<<<<<< HEAD\nx\n",
    }),
    (e) => e.code === "VALIDATION" && /冲突标记/.test(e.message),
  );
  await assert.rejects(
    exec("resolve", {
      path: "a.txt",
      kind: "tree",
      accept: "mine-full",
      fingerprint: conflict.fingerprint,
    }),
    (e) => e.code === "VALIDATION",
  );
  await exec("resolve", {
    path: "a.txt",
    kind: "text",
    accept: "working",
    fingerprint: conflict.fingerprint,
    content: "merged1\n",
  });
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "merged1\n",
  );
  const resolved = await conflictedEntry();
  assert.equal(resolved.status, "modified");
  assert.equal(resolved.staged, true);
  await assert.rejects(
    exec("conflict", { path: "a.txt" }),
    (e) => e.code === "VALIDATION" && /此路径没有未解决的冲突/.test(e.message),
  );
  cli(["commit", "-m", "解决合并冲突 working"], repo);
  await startConflict("side2", "main2\n", "side2\n");
  const second = await exec("conflict", { path: "a.txt" });
  await exec("resolve", {
    path: "a.txt",
    kind: "text",
    accept: "mine-full",
    fingerprint: second.fingerprint,
  });
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "main2\n");
  cli(["commit", "-m", "解决合并冲突 mine"], repo);
  await startConflict("side3", "main3\n", "side3\n");
  const third = await exec("conflict", { path: "a.txt" });
  await exec("resolve", {
    path: "a.txt",
    kind: "text",
    accept: "theirs-full",
    fingerprint: third.fingerprint,
  });
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "side3\n");
  cli(["commit", "-m", "解决合并冲突 theirs"], repo);
  await startConflict("side4", "main4\n", "side4\n");
  const fourth = await exec("conflict", { path: "a.txt" });
  assert.equal(fourth.files["prev-base-file"].text, "side3\n");
  await exec("resolve", {
    path: "a.txt",
    kind: "text",
    accept: "base",
    fingerprint: fourth.fingerprint,
  });
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "side3\n");
  cli(["commit", "-m", "解决合并冲突 base"], repo);
  const backups = await exec("backups");
  assert.ok(backups.some((backup) => backup.reason === "冲突解决前备份"));
});

test("merge pull conflict is reported in update result and resolves with theirs-full", async () => {
  const { repo, other } = await remoteSetup("merge-conflict");
  const { exec } = serve(repo);
  await fs.writeFile(path.join(other, "a.txt"), "theirs\n");
  commit(other, "远端修改");
  cli(["push"], other);
  await fs.writeFile(path.join(repo, "a.txt"), "ours\n");
  commit(repo, "本地修改");
  const before = cli(["rev-parse", "HEAD"], repo).trim();
  const updated = await exec("update", {
    paths: [""],
    revision: "HEAD",
    mode: "merge",
  });
  assert.equal(updated.mode, "merge");
  assert.equal(updated.head, before);
  const conflictedFile = updated.files.find((file) => file.path === "a.txt");
  assert.ok(conflictedFile);
  assert.equal(conflictedFile.conflict, true);
  assert.equal(conflictedFile.status, "C");
  assert.equal(
    (await exec("status")).find((entry) => entry.path === "a.txt").status,
    "conflicted",
  );
  const conflict = await exec("conflict", { path: "a.txt" });
  assert.equal(conflict.files["prev-wc-file"].text, "ours\n");
  assert.equal(conflict.files["cur-base-file"].text, "theirs\n");
  await exec("resolve", {
    path: "a.txt",
    kind: "text",
    accept: "theirs-full",
    fingerprint: conflict.fingerprint,
  });
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "theirs\n");
  assert.equal(
    (await exec("status")).find((entry) => entry.path === "a.txt").status,
    "modified",
  );
});

test("stash, stash list, pop, drop and pop conflicts", async () => {
  const repo = await initRepo(path.join(directory, "stash-repo"));
  await write(repo, "a.txt", "original\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await assert.rejects(
    exec("stash"),
    (e) => e.code === "VALIDATION" && /没有可暂存的本地修改/.test(e.message),
  );
  await fs.writeFile(path.join(repo, "a.txt"), "stash me\n");
  await write(repo, "untracked.txt", "untracked\n");
  const pushed = await exec("stash", { message: "我的暂存" });
  assert.match(pushed.output, /stash|Saved/i);
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "original\n",
  );
  await assert.rejects(fs.stat(path.join(repo, "untracked.txt")), {
    code: "ENOENT",
  });
  let list = await exec("stashList");
  assert.equal(list.length, 1);
  assert.equal(list[0].index, 0);
  assert.match(list[0].sha, /^[a-f0-9]{40}$/);
  assert.ok(list[0].message.includes("我的暂存"));
  assert.ok(list[0].date);
  const popped = await exec("stashPop", { index: 0 });
  assert.deepEqual(popped.conflicts, []);
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "stash me\n",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "untracked.txt"), "utf8"),
    "untracked\n",
  );
  assert.equal((await exec("stashList")).length, 0);
  await exec("stash", { message: "待删除" });
  list = await exec("stashList");
  assert.equal(list.length, 1);
  const dropped = await exec("stashDrop", { index: 0 });
  assert.match(dropped.output, /Dropped/);
  assert.deepEqual(dropped.conflicts, []);
  assert.equal((await exec("stashList")).length, 0);
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "original\n",
  );
  await assert.rejects(fs.stat(path.join(repo, "untracked.txt")), {
    code: "ENOENT",
  });
  await write(repo, "only-untracked.txt", "u\n");
  await exec("stash", { message: "仅未跟踪" });
  assert.equal((await exec("stashList")).length, 1);
  await exec("stashDrop", { index: 0 });
  await fs.writeFile(path.join(repo, "a.txt"), "local change\n");
  await exec("stash", { message: "冲突暂存" });
  await fs.writeFile(path.join(repo, "a.txt"), "committed change\n");
  commit(repo, "提交冲突变更");
  const conflictPop = await exec("stashPop", { index: 0 });
  assert.deepEqual(conflictPop.conflicts, ["a.txt"]);
  assert.match(conflictPop.output, /CONFLICT/);
  assert.equal(
    (await exec("status")).find((entry) => entry.path === "a.txt").status,
    "conflicted",
  );
  assert.equal((await exec("stashList")).length, 1);
});

test("add, delete, untrack, untrackAndIgnore, move and cleanup", async () => {
  const repo = await initRepo(path.join(directory, "files-repo"));
  await write(repo, "tracked.txt", "tracked\n");
  await write(repo, "remove.txt", "remove\n");
  await write(repo, "keep-local.txt", "keep\n");
  await write(repo, "ignore-me.txt", "ignored later\n");
  await write(repo, "sub/deep.txt", "deep\n");
  await write(repo, "a[1].txt", "brackets\n");
  await write(
    repo,
    "move-me.txt",
    "move content line 1\nmove content line 2\n",
  );
  commit(repo, "初始");
  const { exec } = serve(repo);
  await write(repo, "new.txt", "new\n");
  const added = await exec("add", { paths: ["new.txt"] });
  assert.equal(typeof added.output, "string");
  const afterAdd = (await exec("status")).find(
    (entry) => entry.path === "new.txt",
  );
  assert.equal(afterAdd.status, "added");
  assert.equal(afterAdd.staged, true);
  const direct = await exec("delete", { paths: ["remove.txt"], backup: false });
  assert.equal(direct.backupId, undefined);
  await assert.rejects(fs.stat(path.join(repo, "remove.txt")), {
    code: "ENOENT",
  });
  const backed = await exec("delete", { paths: ["keep-local.txt"] });
  assert.match(backed.backupId, /^[a-f0-9-]{36}$/);
  const backupList = await exec("backups");
  assert.equal(backupList[0].reason, "删除前备份");
  assert.equal(backupList[0].files[0].bytes, Buffer.byteLength("keep\n"));
  await assert.rejects(fs.stat(path.join(repo, "keep-local.txt")), {
    code: "ENOENT",
  });
  await assert.rejects(
    exec("delete", { paths: [""], backup: false }),
    (e) => e.code === "VALIDATION" && /根目录/.test(e.message),
  );
  await assert.rejects(
    exec("untrack", { paths: [""] }),
    (e) => e.code === "VALIDATION" && /根目录/.test(e.message),
  );
  await exec("untrack", { paths: ["tracked.txt"] });
  assert.equal(
    await fs.readFile(path.join(repo, "tracked.txt"), "utf8"),
    "tracked\n",
  );
  const untrackedEntry = (await exec("status")).find(
    (entry) => entry.path === "tracked.txt",
  );
  assert.equal(untrackedEntry.status, "deleted");
  assert.equal(untrackedEntry.staged, true);
  await exec("untrackAndIgnore", {
    paths: ["ignore-me.txt", "sub/deep.txt", "a[1].txt"],
  });
  assert.equal(
    await fs.readFile(path.join(repo, "ignore-me.txt"), "utf8"),
    "ignored later\n",
  );
  const rootRules = await exec("ignoreRules", { directory: "" });
  const rootLines = rootRules.own.gitignore.split("\n").filter(Boolean);
  assert.ok(rootLines.includes("ignore-me.txt"));
  const escapedBracket =
    "a" + String.fromCharCode(92) + "[1" + String.fromCharCode(92) + "].txt";
  assert.ok(rootLines.includes(escapedBracket));
  const subRules = await exec("ignoreRules", { directory: "sub" });
  assert.ok(subRules.own.gitignore.split("\n").includes("deep.txt"));
  const beforeCommit = await exec("status", { showIgnored: true });
  for (const rel of ["ignore-me.txt", "sub/deep.txt", "a[1].txt"])
    assert.ok(
      beforeCommit.some(
        (entry) => entry.path === rel && entry.status === "ignored",
      ),
    );
  // git rm --cached stages the removals; once committed the files are
  // untracked on disk and matched by the saved ignore rules.
  commit(repo, "停止跟踪并忽略");
  const visible = await exec("status");
  assert.ok(
    !visible.some((entry) =>
      ["ignore-me.txt", "sub/deep.txt", "a[1].txt"].includes(entry.path),
    ),
  );
  const ignored = await exec("status", { showIgnored: true });
  for (const rel of ["ignore-me.txt", "sub/deep.txt", "a[1].txt"])
    assert.equal(ignored.find((entry) => entry.path === rel).status, "ignored");
  const moved = await exec("move", {
    path: "move-me.txt",
    destination: "renamed/moved.txt",
  });
  assert.equal(typeof moved.output, "string");
  assert.equal(
    await fs.readFile(path.join(repo, "renamed/moved.txt"), "utf8"),
    "move content line 1\nmove content line 2\n",
  );
  await assert.rejects(fs.stat(path.join(repo, "move-me.txt")), {
    code: "ENOENT",
  });
  const movedEntry = (await exec("status")).find(
    (entry) => entry.path === "renamed/moved.txt",
  );
  assert.equal(movedEntry.status, "replaced");
  assert.equal(movedEntry.movedFrom, "move-me.txt");
  assert.equal(movedEntry.movedTo, "renamed/moved.txt");
  await assert.rejects(
    exec("move", { path: "new.txt", destination: "new.txt" }),
    (e) => e.code === "VALIDATION",
  );
  const cleaned = await exec("cleanup");
  assert.equal(cleaned.output, "整理完成。未删除任何未跟踪或忽略的文件。");
  assert.equal(await fs.readFile(path.join(repo, "new.txt"), "utf8"), "new\n");
});

test("ignore rules read, write, save, stale fingerprint and preview semantics", async () => {
  const repo = await initRepo(path.join(directory, "ignore-repo"));
  await write(repo, "tracked.txt", "tracked\n");
  await write(repo, "keep.txt", "keep\n");
  await write(repo, "sub/keep-b.txt", "b\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await exec("ignore", { directory: "", patterns: ["*.tmp", "*.log"] });
  await exec("ignore", { directory: "", patterns: ["*.log", "*.bak"] });
  const rootRules = await exec("ignoreRules", { directory: "" });
  assert.equal(rootRules.file, path.join(repo, ".gitignore"));
  assert.equal(rootRules.own.gitignore, "*.tmp\n*.log\n*.bak\n");
  assert.deepEqual(rootRules.inherited, []);
  assert.match(rootRules.fingerprint, /^[a-f0-9]{64}$/);
  await exec("ignore", { directory: "sub", patterns: ["*.cache"] });
  const subRules = await exec("ignoreRules", { directory: "sub" });
  assert.equal(subRules.own.gitignore, "*.cache\n");
  assert.equal(subRules.inherited.length, 1);
  assert.equal(subRules.inherited[0].source, path.join(repo, ".gitignore"));
  assert.equal(subRules.inherited[0].value, "*.tmp\n*.log\n*.bak\n");
  assert.notEqual(subRules.fingerprint, rootRules.fingerprint);
  await assert.rejects(
    exec("saveIgnoreRules", {
      directory: "sub",
      property: "gitignore",
      value: "*.x\n",
      fingerprint: rootRules.fingerprint,
    }),
    (e) => e.code === "STALE" && /规则已被其他操作修改/.test(e.message),
  );
  const saved = await exec("saveIgnoreRules", {
    directory: "sub",
    property: "gitignore",
    value: "*.x\n*.y\n",
    fingerprint: subRules.fingerprint,
  });
  assert.equal(saved.own.gitignore, "*.x\n*.y\n");
  assert.equal(
    await fs.readFile(path.join(repo, "sub", ".gitignore"), "utf8"),
    "*.x\n*.y\n",
  );
  const cleared = await exec("saveIgnoreRules", {
    directory: "sub",
    property: "gitignore",
    value: "  \n",
    fingerprint: saved.fingerprint,
  });
  assert.equal(cleared.own.gitignore, "");
  await assert.rejects(fs.stat(path.join(repo, "sub", ".gitignore")), {
    code: "ENOENT",
  });
  await write(repo, "note.log", "l\n");
  await write(repo, "keep.log", "k\n");
  await write(repo, "sub/top.log", "t\n");
  await write(repo, "sub/deep/b.log", "d\n");
  await write(repo, "build/out.bin", "b\n");
  const preview = await exec("ignorePreview", {
    directory: "",
    property: "gitignore",
    value: "# comment\n\n*.log\n!keep.log\nbuild/\n",
  });
  const paths = preview.matches.map((match) => match.path);
  assert.equal(preview.limit, 5000);
  assert.equal(preview.truncated, false);
  assert.ok(preview.scanned >= 5);
  assert.ok(paths.includes("note.log"));
  assert.ok(paths.includes("sub/deep/b.log"));
  assert.ok(paths.includes("build/out.bin"));
  assert.ok(!paths.includes("keep.log"));
  assert.ok(!paths.includes("keep.txt"));
  const anchored = await exec("ignorePreview", {
    directory: "",
    property: "gitignore",
    value: "sub/*.log\n",
  });
  const anchoredPaths = anchored.matches.map((match) => match.path);
  assert.ok(anchoredPaths.includes("sub/top.log"));
  assert.ok(!anchoredPaths.includes("sub/deep/b.log"));
  await write(repo, "onlyfile", "f\n");
  const directoryOnly = await exec("ignorePreview", {
    directory: "",
    property: "gitignore",
    value: "onlyfile/\n",
  });
  assert.ok(!directoryOnly.matches.some((match) => match.path === "onlyfile"));
});

test("diff for working tree, history, binary and large files; log pagination and renames", async () => {
  const repo = await initRepo(path.join(directory, "diff-repo"));
  await write(repo, "doc.txt", "line1\nline2\n");
  const first = commit(repo, "初始");
  const { exec } = serve(repo);
  await fs.writeFile(path.join(repo, "doc.txt"), "line1\nline2\nline3\n");
  const working = await exec("diff", { path: "doc.txt" });
  assert.equal(working.path, "doc.txt");
  assert.equal(working.before, "line1\nline2\n");
  assert.equal(working.after, "line1\nline2\nline3\n");
  assert.equal(working.binary, false);
  assert.equal(working.directory, false);
  assert.equal(working.encoding, "utf-8");
  assert.equal(working.eol, "LF");
  assert.equal(working.properties, "");
  assert.equal(working.oldBytes, 12);
  assert.equal(working.newBytes, 18);
  assert.equal(working.additions, 1);
  assert.equal(working.deletions, 0);
  await write(repo, "new.txt", "hello\n");
  const untracked = await exec("diff", { path: "new.txt" });
  assert.equal(untracked.before, "");
  assert.equal(untracked.after, "hello\n");
  const dirDiff = await exec("diff", { path: "" });
  assert.equal(dirDiff.directory, true);
  await fs.writeFile(path.join(repo, "binary.bin"), Buffer.from([1, 0, 2, 3]));
  assert.equal((await exec("diff", { path: "binary.bin" })).binary, true);
  await fs.writeFile(
    path.join(repo, "large.txt"),
    Buffer.alloc(5 * 1024 * 1024 + 1, 65),
  );
  const large = await exec("diff", { path: "large.txt" });
  assert.equal(large.large, true);
  assert.equal(large.before, "");
  assert.equal(large.after, "");
  assert.ok(large.size > 5 * 1024 * 1024);
  const second = commit(repo, "第二次提交");
  const log = await exec("log", { path: "doc.txt" });
  assert.ok(log.length >= 2);
  assert.equal(log[0].revision, second);
  assert.equal(log[0].author, "测试用户");
  assert.equal(log[0].message, "第二次提交");
  assert.ok(log[0].date);
  assert.deepEqual(log[0].paths, [
    { path: "doc.txt", action: "M", kind: "file", copyRevision: undefined },
  ]);
  const historyDiff = await exec("diff", {
    path: "doc.txt",
    oldRevision: first.slice(0, 7),
    newRevision: second.slice(0, 7),
    repositoryPath: "doc.txt",
  });
  assert.equal(historyDiff.before, "line1\nline2\n");
  assert.equal(historyDiff.after, "line1\nline2\nline3\n");
  const newHistory = await exec("diff", {
    path: "new.txt",
    oldRevision: first,
    newRevision: second,
    repositoryPath: "new.txt",
  });
  assert.equal(newHistory.before, "");
  assert.equal(newHistory.after, "hello\n");
  await assert.rejects(
    exec("diff", {
      path: "doc.txt",
      oldRevision: first,
      newRevision: second,
      repositoryPath: "../escape",
    }),
    (e) => e.code === "VALIDATION" && /历史路径无效/.test(e.message),
  );
  const largeHistory = await exec("diff", {
    path: "large.txt",
    oldRevision: second,
    newRevision: second,
    repositoryPath: "large.txt",
  });
  assert.equal(largeHistory.large, true);
  for (let i = 1; i <= 3; i++) {
    await write(repo, "page.txt", "page " + i + "\n");
    cli(["add", "-A"], repo);
    cli(["commit", "-m", "分页 " + i], repo);
  }
  const pageCommits = cli(["log", "-3", "--format=%H", "--", "page.txt"], repo)
    .trim()
    .split("\n");
  const page1 = await exec("log", { path: "page.txt", limit: 1 });
  assert.equal(page1.length, 1);
  assert.equal(page1[0].revision, pageCommits[0]);
  const page2 = await exec("log", { path: "page.txt", limit: 1, start: 1 });
  assert.equal(page2[0].revision, pageCommits[1]);
  const both = await exec("log", { path: "page.txt", limit: 2, start: 0 });
  assert.deepEqual(
    both.map((entry) => entry.revision),
    [pageCommits[0], pageCommits[1]],
  );
  assert.equal((await exec("log", { path: "page.txt" })).length, 3);
  cli(["mv", "doc.txt", "renamed.txt"], repo);
  cli(["commit", "-m", "重命名文档"], repo);
  const renameLog = await exec("log", { path: "", limit: 5 });
  const renameEntry = renameLog.find((entry) =>
    entry.paths.some((item) => item.action === "R"),
  );
  assert.ok(renameEntry);
  const renamed = renameEntry.paths.find((item) => item.action === "R");
  assert.equal(renamed.path, "renamed.txt");
  assert.equal(renamed.copyFrom, "doc.txt");
  assert.equal(renamed.copyRevision, undefined);
});

test("path guard rejects traversal, .git, absolute paths and symlinks; unsupported methods fail", async () => {
  const repo = await initRepo(path.join(directory, "guard-repo"));
  await write(repo, "a.txt", "a\n");
  commit(repo, "初始");
  const { service, exec } = serve(repo);
  const badPaths = [
    "../outside",
    "sub/../../outside",
    ".git/config",
    ".git",
    "a/../b",
    path.join(repo, "a.txt"),
    "C:/Windows/x",
  ];
  for (const bad of badPaths)
    await assert.rejects(
      service.guard(repo, bad),
      (e) => e.code === "VALIDATION",
      bad,
    );
  await assert.rejects(exec("diff", { path: ".git/config" }));
  await assert.rejects(exec("diff", { path: "../outside" }));
  await assert.rejects(exec("add", { paths: [".git/config"] }));
  await assert.rejects(
    exec("delete", { paths: [""] }),
    (e) => e.code === "VALIDATION",
  );
  const outside = path.join(directory, "outside-guard");
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "secret.txt"), "secret\n");
  const link = path.join(repo, "linked");
  await fs.symlink(outside, link, "junction");
  await assert.rejects(
    service.guard(repo, "linked"),
    (e) => e.code === "VALIDATION" && /符号链接/.test(e.message),
  );
  await assert.rejects(
    exec("diff", { path: "linked/secret.txt" }),
    (e) => e.code === "VALIDATION",
  );
  await assert.rejects(
    exec("add", { paths: ["linked"] }),
    (e) => e.code === "VALIDATION",
  );
  for (const method of [
    "properties",
    "setProperty",
    "lock",
    "unlock",
    "syncCommit",
  ])
    await assert.rejects(
      exec(method, {}),
      (e) => e.code === "VALIDATION" && /Git 模式不支持此操作/.test(e.message),
      method,
    );
  await assert.rejects(
    exec("not-a-method"),
    (e) => e.code === "VALIDATION" && /不支持的操作/.test(e.message),
  );
  await assert.rejects(
    service.execute("status", { workspaceId: "missing" }),
    (e) => e.code === "VALIDATION" && /工作副本未注册/.test(e.message),
  );
});

test("git runner injects HTTPS credentials via environment and classifies failures", async () => {
  const repo = await initRepo(path.join(directory, "runner-repo"));
  const header = await runGit("git", ["config", "--get", "http.extraHeader"], {
    cwd: repo,
    credentials: { username: "user", password: "s3cret-token" },
  });
  assert.equal(
    header.toString("utf8").trim(),
    "Authorization: Basic " +
      Buffer.from("user:s3cret-token").toString("base64"),
  );
  await assert.rejects(
    runGit(path.join(directory, "missing-git.exe"), ["--version"]),
    (e) => e.code === "ENGINE" && /找不到 Git/.test(e.message),
  );
  await assert.rejects(
    runGit("git", ["rev-parse", "--verify", "no-such-ref"], { cwd: repo }),
    (e) => /^rev-parse:/.test(e.message) && e.code === "GIT",
  );
  await assert.rejects(
    runGit("git", ["ls-remote", "http://127.0.0.1:1/nope.git"], {
      cwd: repo,
      credentials: { username: "user", password: "s3cret-token" },
      timeout: 20000,
    }),
    (e) => e.code === "NETWORK" && !e.message.includes("s3cret-token"),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runGit("git", ["--version"], { signal: controller.signal }),
    (e) => e.code === "CANCELLED" && /勿直接重试/.test(e.message),
  );
});

test("commit with a very long path list uses pathspec-from-file", async () => {
  const repo = await initRepo(path.join(directory, "long-commit-repo"));
  await write(repo, "seed.txt", "seed\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  cli(["config", "core.longpaths", "true"], repo);
  const names = [];
  for (let i = 0; i < 420; i++) {
    const name =
      "long-path-padding-" +
      String(i).padStart(4, "0") +
      "-" +
      "x".repeat(36) +
      ".txt";
    names.push(name);
    await write(repo, name, "file " + i + "\n");
  }
  const total = names.reduce((sum, name) => sum + name.length + 1, 0);
  assert.ok(total > 16000);
  const plan = await exec("commitPlan", { paths: names });
  assert.equal(plan.paths.length, names.length);
  const result = await exec("commit", {
    paths: plan.paths,
    fingerprint: plan.fingerprint,
    message: "一次提交大量长路径",
  });
  assert.match(result.sha, /^[a-f0-9]{40}$/);
  const listed = cli(["show", "--name-only", "--format=", "HEAD"], repo)
    .trim()
    .split("\n");
  assert.equal(listed.length, names.length);
  assert.equal((await exec("status")).length, 0);
});

test("aiContext prefers staged changes, falls back to working tree, filters paths and truncates", async () => {
  const repo = await initRepo(path.join(directory, "ai-repo"));
  await write(repo, ".gitignore", "*.log\n");
  await write(repo, "a.txt", "line1\n");
  await write(repo, "b.txt", "b1\n");
  await write(repo, "sub/s.txt", "s1\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await assert.rejects(
    exec("aiContext"),
    (e) => e.code === "VALIDATION" && /没有可分析的变更/.test(e.message),
  );
  await write(repo, "ignored.log", "log\n");
  await assert.rejects(
    exec("aiContext"),
    (e) => e.code === "VALIDATION" && /没有可分析的变更/.test(e.message),
  );
  await fs.writeFile(path.join(repo, "a.txt"), "line1\nline2\n");
  await write(repo, "u.txt", "untracked\n");
  const working = await exec("aiContext");
  assert.equal(working.source, "working");
  assert.equal(working.truncated, false);
  assert.equal(working.files, 2);
  assert.equal(working.bytes, Buffer.byteLength(working.text, "utf8"));
  assert.ok(working.text.startsWith("# 变更概览（2 个路径）"));
  assert.ok(working.text.includes("M a.txt"));
  assert.ok(working.text.includes("? u.txt"));
  assert.ok(working.text.includes("# 差异"));
  const workingDiff = working.text.split("# 差异")[1];
  assert.ok(workingDiff.includes("+line2"));
  assert.ok(workingDiff.includes("diff --git a/a.txt b/a.txt"));
  assert.ok(!workingDiff.includes("u.txt"));
  assert.ok(!working.text.includes("ignored.log"));
  cli(["add", "a.txt"], repo);
  await fs.writeFile(path.join(repo, "b.txt"), "b1\nb2\n");
  const staged = await exec("aiContext");
  assert.equal(staged.source, "staged");
  assert.equal(staged.files, 1);
  assert.ok(staged.text.startsWith("# 变更概览（1 个路径）"));
  assert.ok(staged.text.includes("M a.txt"));
  assert.ok(!staged.text.includes("b.txt"));
  const stagedDiff = staged.text.split("# 差异")[1];
  assert.ok(stagedDiff.includes("+line2"));
  assert.equal(typeof staged.bytes, "number");
  assert.equal(staged.bytes, Buffer.byteLength(staged.text, "utf8"));
  const onlyB = await exec("aiContext", { paths: ["b.txt"] });
  assert.equal(onlyB.source, "working");
  assert.equal(onlyB.files, 1);
  assert.ok(onlyB.text.includes("M b.txt"));
  assert.ok(!onlyB.text.includes("a.txt"));
  assert.ok(onlyB.text.split("# 差异")[1].includes("+b2"));
  const forced = await exec("aiContext", { staged: false });
  assert.equal(forced.source, "working");
  assert.equal(forced.files, 3);
  assert.ok(forced.text.split("# 差异")[1].includes("+b2"));
  await fs.writeFile(path.join(repo, "sub/s.txt"), "s1\ns2\n");
  cli(["add", "sub/s.txt"], repo);
  const scoped = await exec("aiContext", { paths: ["sub"] });
  assert.equal(scoped.source, "staged");
  assert.equal(scoped.files, 1);
  assert.ok(scoped.text.includes("M sub/s.txt"));
  assert.ok(!scoped.text.includes("a.txt"));
  await write(repo, "only-new.txt", "fresh\n");
  const untrackedOnly = await exec("aiContext", { paths: ["only-new.txt"] });
  assert.equal(untrackedOnly.source, "working");
  assert.equal(untrackedOnly.files, 1);
  assert.ok(untrackedOnly.text.includes("? only-new.txt"));
  assert.equal(untrackedOnly.text.split("# 差异")[1], "");
  await write(repo, "big.txt", "seed\n");
  commit(repo, "添加大文件");
  await fs.writeFile(path.join(repo, "big.txt"), "中文行内容\n".repeat(12000));
  const truncated = await exec("aiContext", { paths: ["big.txt"] });
  assert.equal(truncated.source, "working");
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.text.endsWith("…（差异超过上限，已截断）"));
  assert.equal(truncated.bytes, Buffer.byteLength(truncated.text, "utf8"));
  assert.ok(truncated.bytes <= memory.limits.maxAiContextBytes);
});

test("unstage returns staged changes to the working tree", async () => {
  const repo = await initRepo(path.join(directory, "unstage-repo"));
  await write(repo, "a.txt", "one\n");
  commit(repo, "初始提交");
  const { exec } = serve(repo);
  await fs.appendFile(path.join(repo, "a.txt"), "two\n");
  await write(repo, "new.txt", "new\n");
  await exec("add", { paths: ["a.txt", "new.txt"] });
  assert.equal(
    (await exec("status")).find((entry) => entry.path === "a.txt").staged,
    true,
  );
  const result = await exec("unstage", { paths: ["a.txt", "new.txt"] });
  assert.deepEqual(result.paths.sort(), ["a.txt", "new.txt"]);
  const byPath = new Map(
    (await exec("status")).map((entry) => [entry.path, entry]),
  );
  assert.equal(byPath.get("a.txt").staged, false);
  assert.equal(byPath.get("a.txt").status, "modified");
  assert.equal(byPath.get("new.txt").status, "unversioned");
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "one\ntwo\n",
  );
  await assert.rejects(
    exec("unstage", { paths: ["a.txt"] }),
    (e) => e.code === "VALIDATION" && /没有已暂存的更改/.test(e.message),
  );
});

test("rebase replays commits and stops, continues, skips or aborts on conflicts", async () => {
  const repo = await initRepo(path.join(directory, "rebase-repo"));
  await write(repo, "f.txt", "base\n");
  await write(repo, "g.txt", "base\n");
  commit(repo, "基础");
  const { exec } = serve(repo);
  assert.deepEqual(await exec("inProgress"), {
    rebase: null,
    merge: null,
    cherryPick: null,
    revert: null,
  });

  // A clean rebase replays the branch on top of the target.
  cli(["switch", "-c", "topic"], repo);
  await write(repo, "g.txt", "topic\n");
  commit(repo, "主题");
  cli(["switch", "main"], repo);
  await write(repo, "f.txt", "main\n");
  commit(repo, "主干");
  cli(["switch", "topic"], repo);
  const before = cli(["rev-parse", "HEAD"], repo).trim();
  const clean = await exec("rebase", { name: "main" });
  assert.deepEqual(clean.conflicts, []);
  assert.notEqual(cli(["rev-parse", "HEAD"], repo).trim(), before);
  assert.equal(cli(["log", "-1", "--format=%s"], repo).trim(), "主题");
  assert.equal(await fs.readFile(path.join(repo, "f.txt"), "utf8"), "main\n");
  assert.equal((await exec("inProgress")).rebase, null);

  // Uncommitted changes block a rebase.
  await fs.appendFile(path.join(repo, "g.txt"), "dirty\n");
  await assert.rejects(
    exec("rebase", { name: "main" }),
    (e) => e.code === "DIRTY" && /未提交的修改/.test(e.message),
  );
  cli(["checkout", "--", "g.txt"], repo);

  // A conflicting rebase stops, and continues once the conflict is resolved.
  cli(["switch", "-c", "clash", "main~1"], repo);
  await write(repo, "f.txt", "clash\n");
  commit(repo, "冲突分支");
  const stopped = await exec("rebase", { name: "main" });
  assert.deepEqual(stopped.conflicts, ["f.txt"]);
  const state = await exec("inProgress");
  assert.equal(state.rebase.branch, "clash");
  assert.equal(state.merge, null);
  await write(repo, "f.txt", "resolved\n");
  await exec("add", { paths: ["f.txt"] });
  const continued = await exec("rebaseControl", { action: "continue" });
  assert.equal(continued.active, false);
  assert.deepEqual(continued.conflicts, []);
  assert.equal(
    await fs.readFile(path.join(repo, "f.txt"), "utf8"),
    "resolved\n",
  );
  assert.equal((await exec("inProgress")).rebase, null);

  // Aborting restores the branch exactly.
  cli(["switch", "-c", "abort-me", "main~1"], repo);
  await write(repo, "f.txt", "abort-me\n");
  commit(repo, "待中止");
  const head = cli(["rev-parse", "HEAD"], repo).trim();
  await exec("rebase", { name: "main" });
  const aborted = await exec("rebaseControl", { action: "abort" });
  assert.equal(aborted.active, false);
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), head);
  assert.equal(
    await fs.readFile(path.join(repo, "f.txt"), "utf8"),
    "abort-me\n",
  );

  // Skipping drops the conflicting commit and finishes the rebase.
  cli(["switch", "-c", "skip-me", "main~1"], repo);
  await write(repo, "f.txt", "skip-me\n");
  commit(repo, "待跳过");
  await exec("rebase", { name: "main" });
  const skipped = await exec("rebaseControl", { action: "skip" });
  assert.equal(skipped.active, false);
  assert.equal(
    cli(["rev-parse", "--abbrev-ref", "HEAD"], repo).trim(),
    "skip-me",
  );
  assert.equal(await fs.readFile(path.join(repo, "f.txt"), "utf8"), "main\n");
});

test("author email reaches the log and avatars stay empty without a platform", async () => {
  const repo = await initRepo(path.join(directory, "avatar-repo"));
  await write(repo, "a.txt", "a\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  const [entry] = await exec("log", { path: "", limit: 1 });
  assert.equal(entry.author, "测试用户");
  assert.equal(entry.email, "test@example.com");
  // 没有远端就没有托管平台，头像一律为空，前端回落成首字母圆圈。
  const result = await exec("avatars", { emails: ["test@example.com"] });
  assert.deepEqual(result.avatars, { "test@example.com": null });
});

test("avatar platform detection reads every remote url form", () => {
  assert.deepEqual(parseRemote("https://github.com/owner/svnx.git"), {
    host: "github.com",
    hostWithPort: "github.com",
    protocol: "https",
    owner: "owner",
    repo: "svnx",
  });
  assert.deepEqual(parseRemote("git@github.com:owner/svnx.git"), {
    host: "github.com",
    hostWithPort: "github.com",
    protocol: "ssh",
    owner: "owner",
    repo: "svnx",
  });
  // 地址里的凭据不能被带到请求里，子群组路径原样保留。
  const withCredentials = parseRemote(
    "https://user:token@gitlab.com/group/sub/svnx.git",
  );
  assert.equal(withCredentials.host, "gitlab.com");
  assert.equal(withCredentials.owner, "group/sub");
  assert.equal(withCredentials.repo, "svnx");
  assert.equal(parseRemote("not a url"), null);
  assert.equal(parseRemote("C:\\path\\to\\repo"), null);

  assert.deepEqual(detectPlatform("https://github.com/owner/svnx.git"), {
    kind: "github",
    base: "https://api.github.com",
    owner: "owner",
    repo: "svnx",
  });
  assert.deepEqual(detectPlatform("git@gitlab.com:group/sub/svnx.git"), {
    kind: "gitlab",
    base: "https://gitlab.com",
  });
  assert.deepEqual(
    detectPlatform("https://gitlab.example.com/group/svnx.git"),
    {
      kind: "gitlab",
      base: "https://gitlab.example.com",
    },
  );
  assert.deepEqual(detectPlatform("http://gitlab.example.com/group/svnx.git"), {
    kind: "gitlab",
    base: "http://gitlab.example.com",
  });
  assert.equal(detectPlatform("https://git.example.com/owner/svnx.git"), null);
  assert.equal(detectPlatform("https://gitee.com/owner/svnx.git"), null);
  assert.equal(detectPlatform(""), null);
});

test("merge preview counts the files a merge or a rebase would bring in", async () => {
  const repo = await initRepo(path.join(directory, "merge-preview-repo"));
  await write(repo, "base.txt", "base\n");
  commit(repo, "基础");
  cli(["switch", "-c", "feature"], repo);
  await write(repo, "base.txt", "feature side\n");
  await write(repo, "feature.txt", "feature\n");
  commit(repo, "特性");
  cli(["switch", "main"], repo);
  await write(repo, "main.txt", "main\n");
  commit(repo, "主干");
  const { exec } = serve(repo);
  const head = cli(["rev-parse", "HEAD"], repo).trim();

  // 合并：来源分支相对合并基点的改动。
  const merge = await exec("mergePreview", { name: "feature" });
  assert.equal(merge.mode, "merge");
  assert.equal(merge.count, merge.files.length);
  assert.deepEqual(merge.files.map((file) => file.path).sort(), [
    "base.txt",
    "feature.txt",
  ]);

  // 变基：当前分支相对合并基点的改动。
  const rebase = await exec("mergePreview", {
    name: "feature",
    mode: "rebase",
  });
  assert.equal(rebase.mode, "rebase");
  assert.deepEqual(
    rebase.files.map((file) => file.path),
    ["main.txt"],
  );

  // 预览是只读的：HEAD 与工作副本都不变。
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), head);
  assert.equal((await exec("status")).length, 0);

  // 不存在的分支必须报错，而不是报告 0 个文件。
  await assert.rejects(exec("mergePreview", { name: "missing" }));
});

test("a conflicted merge can be aborted", async () => {
  const repo = await initRepo(path.join(directory, "merge-abort-repo"));
  await write(repo, "f.txt", "base\n");
  commit(repo, "基础");
  cli(["switch", "-c", "side"], repo);
  await write(repo, "f.txt", "side\n");
  commit(repo, "侧支");
  cli(["switch", "main"], repo);
  await write(repo, "f.txt", "main\n");
  commit(repo, "主干");
  const { exec } = serve(repo);
  const merged = await exec("merge", { name: "side" });
  assert.deepEqual(merged.conflicts, ["f.txt"]);
  const state = await exec("inProgress");
  assert.ok(state.merge);
  assert.equal(state.rebase, null);
  await exec("mergeAbort");
  assert.deepEqual(await exec("inProgress"), {
    rebase: null,
    merge: null,
    cherryPick: null,
    revert: null,
  });
  assert.equal(await fs.readFile(path.join(repo, "f.txt"), "utf8"), "main\n");
  await assert.rejects(
    exec("mergeAbort"),
    (e) => e.code === "VALIDATION" && /没有进行中的合并/.test(e.message),
  );
});

test("tags lists lightweight and annotated tags, creates and deletes them", async () => {
  const repo = await initRepo(path.join(directory, "tags-repo"));
  await write(repo, "a.txt", "a\n");
  const first = commit(repo, "初始");
  const { exec } = serve(repo);
  assert.deepEqual((await exec("tags")).tags, []);
  const light = await exec("createTag", { name: "v0.1", revision: first });
  assert.equal(light.name, "v0.1");
  assert.equal(light.sha, first);
  await write(repo, "b.txt", "b\n");
  const second = commit(repo, "第二次");
  const annotated = await exec("createTag", {
    name: "v1.0",
    revision: "HEAD",
    message: "正式发布",
  });
  assert.equal(annotated.sha, second);
  const listed = await exec("tags");
  const byName = new Map(listed.tags.map((tag) => [tag.name, tag]));
  assert.equal(byName.get("v0.1").annotated, false);
  assert.equal(byName.get("v0.1").sha, first);
  assert.equal(byName.get("v0.1").message, "");
  assert.ok(byName.get("v0.1").date);
  assert.equal(byName.get("v1.0").annotated, true);
  assert.equal(byName.get("v1.0").sha, second);
  assert.equal(byName.get("v1.0").message, "正式发布");
  assert.ok(byName.get("v1.0").date);
  const moved = await exec("createTag", {
    name: "v0.1",
    revision: second,
    message: "移动标签",
    force: true,
  });
  assert.equal(moved.sha, second);
  const afterMove = (await exec("tags")).tags.find(
    (tag) => tag.name === "v0.1",
  );
  assert.equal(afterMove.annotated, true);
  assert.equal(afterMove.sha, second);
  await assert.rejects(exec("createTag", { name: "v1.0", revision: first }));
  const removed = await exec("deleteTag", { name: "v0.1" });
  assert.equal(removed.name, "v0.1");
  assert.match(removed.output, /Deleted tag/i);
  assert.ok(!(await exec("tags")).tags.some((tag) => tag.name === "v0.1"));
});

test("checkoutRevision detaches and reset supports soft, mixed and hard", async () => {
  const repo = await initRepo(path.join(directory, "reset-repo"));
  await write(repo, "a.txt", "v1\n");
  const first = commit(repo, "第一");
  await write(repo, "a.txt", "v2\n");
  const second = commit(repo, "第二");
  await write(repo, "a.txt", "v3\n");
  commit(repo, "第三");
  const { exec } = serve(repo);
  const detached = await exec("checkoutRevision", { revision: first });
  assert.equal(detached.detached, true);
  assert.equal(detached.head, first);
  assert.equal(typeof detached.output, "string");
  assert.equal((await exec("branches")).detached, true);
  await exec("switchBranch", { name: "main" });
  const soft = await exec("reset", { revision: second, mode: "soft" });
  assert.equal(soft.head, second);
  assert.equal(soft.mode, "soft");
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "v3\n");
  assert.ok(
    (await exec("status")).some(
      (entry) => entry.path === "a.txt" && entry.staged,
    ),
  );
  const mixed = await exec("reset", { revision: "HEAD", mode: "mixed" });
  assert.equal(mixed.head, second);
  assert.equal(mixed.mode, "mixed");
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "v3\n");
  assert.ok(!(await exec("status")).some((entry) => entry.staged));
  const hard = await exec("reset", { revision: second, mode: "hard" });
  assert.equal(hard.mode, "hard");
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "v2\n");
  assert.equal((await exec("status")).length, 0);
});

test("cherryPick picks commits and handles conflicts with continue, abort and skip", async () => {
  const repo = await initRepo(path.join(directory, "cherry-repo"));
  await write(repo, "a.txt", "base\n");
  await write(repo, "shared.txt", "base\n");
  const base = commit(repo, "基础");
  const { exec } = serve(repo);
  cli(["switch", "-c", "clean-side", base], repo);
  await write(repo, "clean.txt", "clean\n");
  const cleanSha = commit(repo, "干净提交");
  cli(["switch", "main"], repo);
  const beforeClean = cli(["rev-parse", "HEAD"], repo).trim();
  const picked = await exec("cherryPick", { revision: cleanSha });
  assert.notEqual(picked.head, beforeClean);
  assert.equal(typeof picked.output, "string");
  assert.ok(
    picked.files.some(
      (file) => file.path === "clean.txt" && file.status === "A",
    ),
  );
  assert.equal(
    await fs.readFile(path.join(repo, "clean.txt"), "utf8"),
    "clean\n",
  );
  assert.equal((await exec("inProgress")).cherryPick, null);
  await assert.rejects(
    exec("cherryPickControl", { action: "abort" }),
    (e) => e.code === "VALIDATION" && /没有进行中的拣选/.test(e.message),
  );
  // continue after resolving a conflict
  cli(["switch", "-c", "clash", base], repo);
  await write(repo, "shared.txt", "clash\n");
  const clashSha = commit(repo, "冲突提交");
  cli(["switch", "main"], repo);
  await write(repo, "shared.txt", "main change\n");
  commit(repo, "主干修改");
  const conflicted = await exec("cherryPick", { revision: clashSha });
  assert.deepEqual(conflicted.conflicts, ["shared.txt"]);
  assert.match(conflicted.output, /CONFLICT/);
  const state = await exec("inProgress");
  assert.equal(state.cherryPick.head, clashSha);
  assert.equal(state.revert, null);
  await write(repo, "shared.txt", "resolved pick\n");
  await exec("add", { paths: ["shared.txt"] });
  const continued = await exec("cherryPickControl", { action: "continue" });
  assert.equal(continued.head, cli(["rev-parse", "HEAD"], repo).trim());
  assert.equal(cli(["log", "-1", "--format=%s"], repo).trim(), "冲突提交");
  assert.equal(
    await fs.readFile(path.join(repo, "shared.txt"), "utf8"),
    "resolved pick\n",
  );
  assert.equal((await exec("inProgress")).cherryPick, null);
  // abort restores HEAD
  cli(["switch", "-c", "clash2", base], repo);
  await write(repo, "shared.txt", "clash2\n");
  const clash2 = commit(repo, "冲突提交二");
  cli(["switch", "main"], repo);
  await write(repo, "shared.txt", "main change 2\n");
  commit(repo, "主干修改二");
  const headBeforeAbort = cli(["rev-parse", "HEAD"], repo).trim();
  const conflict2 = await exec("cherryPick", { revision: clash2 });
  assert.deepEqual(conflict2.conflicts, ["shared.txt"]);
  const aborted = await exec("cherryPickControl", { action: "abort" });
  assert.equal(aborted.head, headBeforeAbort);
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), headBeforeAbort);
  assert.equal(
    await fs.readFile(path.join(repo, "shared.txt"), "utf8"),
    "main change 2\n",
  );
  assert.equal((await exec("inProgress")).cherryPick, null);
  // skip drops the conflicting commit
  cli(["switch", "-c", "clash3", base], repo);
  await write(repo, "shared.txt", "clash3\n");
  const clash3 = commit(repo, "冲突提交三");
  cli(["switch", "main"], repo);
  await write(repo, "shared.txt", "main change 3\n");
  commit(repo, "主干修改三");
  const headBeforeSkip = cli(["rev-parse", "HEAD"], repo).trim();
  const conflict3 = await exec("cherryPick", { revision: clash3 });
  assert.deepEqual(conflict3.conflicts, ["shared.txt"]);
  const skipped = await exec("cherryPickControl", { action: "skip" });
  assert.equal(skipped.head, headBeforeSkip);
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), headBeforeSkip);
  assert.equal(
    await fs.readFile(path.join(repo, "shared.txt"), "utf8"),
    "main change 3\n",
  );
  assert.equal((await exec("inProgress")).cherryPick, null);
});

test("continue finishes a pick or revert whose resolved result is empty", async () => {
  const repo = await initRepo(path.join(directory, "empty-continue-repo"));
  await write(repo, "shared.txt", "line 1\nline 2\nline 3\n");
  commit(repo, "基础");
  cli(["switch", "-c", "side"], repo);
  await write(repo, "shared.txt", "line 1\nline 2\nline 3 侧改动\n");
  const pick = commit(repo, "侧提交");
  cli(["switch", "main"], repo);
  await write(repo, "shared.txt", "line 1\nline 2\nline 3 主干改动\n");
  commit(repo, "主干提交");
  const { exec } = serve(repo);
  const conflicted = await exec("cherryPick", { revision: pick });
  assert.deepEqual(conflicted.conflicts, ["shared.txt"]);
  // Resolving with the current content leaves nothing to commit.
  await write(repo, "shared.txt", "line 1\nline 2\nline 3 主干改动\n");
  await exec("add", { paths: ["shared.txt"] });
  const continued = await exec("cherryPickControl", { action: "continue" });
  assert.equal(continued.head, cli(["rev-parse", "HEAD"], repo).trim());
  assert.equal(cli(["log", "-1", "--format=%s"], repo).trim(), "侧提交");
  assert.equal((await exec("inProgress")).cherryPick, null);

  await write(repo, "shared.txt", "line 1\nline 2\nline 3 改动 Z\n");
  const target = commit(repo, "改动 Z");
  await write(repo, "shared.txt", "line 1\nline 2\nline 3 改动 W\n");
  commit(repo, "改动 W");
  try {
    cli(["revert", "--no-edit", target], repo);
  } catch {
    // The revert conflicts with the later change on the same line.
  }
  await write(repo, "shared.txt", "line 1\nline 2\nline 3 改动 W\n");
  await exec("add", { paths: ["shared.txt"] });
  await exec("revertControl", { action: "continue" });
  assert.match(cli(["log", "-1", "--format=%s"], repo).trim(), /^Revert/);
  assert.equal((await exec("inProgress")).revert, null);
});

test("revertCommit reverts clean commits, reports conflicts, and amend rewrites HEAD", async () => {
  const repo = await initRepo(path.join(directory, "revert-commit-repo"));
  await write(repo, "a.txt", "base\n");
  await write(repo, "f.txt", "base\n");
  commit(repo, "基础");
  const { exec } = serve(repo);
  await write(repo, "g.txt", "g\n");
  const addSha = commit(repo, "新增 g");
  const beforeRevert = cli(["rev-parse", "HEAD"], repo).trim();
  const reverted = await exec("revertCommit", { revision: addSha });
  assert.notEqual(reverted.head, beforeRevert);
  assert.equal(typeof reverted.output, "string");
  assert.ok(
    reverted.files.some((file) => file.path === "g.txt" && file.status === "D"),
  );
  await assert.rejects(fs.stat(path.join(repo, "g.txt")), { code: "ENOENT" });
  await write(repo, "f.txt", "A\n");
  const shaA = commit(repo, "修改 f 为 A");
  await write(repo, "f.txt", "B\n");
  commit(repo, "修改 f 为 B");
  const headBefore = cli(["rev-parse", "HEAD"], repo).trim();
  const conflicted = await exec("revertCommit", { revision: shaA });
  assert.deepEqual(conflicted.conflicts, ["f.txt"]);
  assert.match(conflicted.output, /CONFLICT/);
  const state = await exec("inProgress");
  assert.equal(state.revert.head, shaA);
  assert.equal(state.cherryPick, null);
  cli(["revert", "--abort"], repo);
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), headBefore);
  assert.equal((await exec("inProgress")).revert, null);
  await write(repo, "amended.txt", "amended\n");
  const amend = await exec("amend", {
    message: "改写提交说明",
    paths: ["amended.txt"],
  });
  assert.equal(amend.message, "改写提交说明");
  assert.equal(amend.head, cli(["rev-parse", "HEAD"], repo).trim());
  assert.equal(cli(["log", "-1", "--format=%s"], repo).trim(), "改写提交说明");
  assert.ok(
    cli(["show", "--name-only", "--format=", "HEAD"], repo).includes(
      "amended.txt",
    ),
  );
  await write(repo, "unstaged.txt", "keep\n");
  await exec("amend", { message: "再次改写" });
  assert.equal(cli(["log", "-1", "--format=%s"], repo).trim(), "再次改写");
  assert.ok(
    !cli(["show", "--name-only", "--format=", "HEAD"], repo).includes(
      "unstaged.txt",
    ),
  );
});

test("renameBranch renames branches and setUpstream sets and clears upstream", async () => {
  const { repo } = await remoteSetup("rename-upstream");
  const { exec } = serve(repo);
  const renamed = await exec("renameBranch", {
    name: "main",
    newName: "trunk",
  });
  assert.equal(renamed.name, "trunk");
  assert.equal(typeof renamed.output, "string");
  assert.equal((await exec("branches")).current, "trunk");
  assert.equal(
    cli(["rev-parse", "--abbrev-ref", "HEAD"], repo).trim(),
    "trunk",
  );
  const unset = await exec("setUpstream", { upstream: null });
  assert.equal(unset.upstream, null);
  assert.equal(
    (await exec("branches")).branches.find((branch) => branch.name === "trunk")
      .upstream,
    null,
  );
  const set = await exec("setUpstream", { upstream: "origin/main" });
  assert.equal(set.upstream, "origin/main");
  assert.equal(
    (await exec("branches")).branches.find((branch) => branch.name === "trunk")
      .upstream,
    "origin/main",
  );
});

test("remotes lists, adds, updates and removes remotes", async () => {
  const { repo, bare } = await remoteSetup("remotes-repo");
  const { exec } = serve(repo);
  const initial = await exec("remotes");
  assert.equal(initial.remotes.length, 1);
  assert.equal(initial.remotes[0].name, "origin");
  assert.equal(initial.remotes[0].fetchUrl, bare);
  assert.equal(initial.remotes[0].pushUrl, bare);
  const mirrorBare = path.join(directory, "remotes-repo", "mirror.git");
  await fs.mkdir(mirrorBare, { recursive: true });
  cli(["init", "--bare", "-b", "main", "."], mirrorBare);
  const added = await exec("addRemote", { name: "mirror", url: mirrorBare });
  assert.deepEqual(added.remotes.map((remote) => remote.name).sort(), [
    "mirror",
    "origin",
  ]);
  assert.equal(typeof added.output, "string");
  assert.equal(
    added.remotes.find((remote) => remote.name === "mirror").fetchUrl,
    mirrorBare,
  );
  const otherUrl = path.join(directory, "remotes-repo", "other.git");
  const updated = await exec("setRemoteUrl", { name: "mirror", url: otherUrl });
  assert.equal(
    updated.remotes.find((remote) => remote.name === "mirror").fetchUrl,
    otherUrl,
  );
  assert.equal(
    updated.remotes.find((remote) => remote.name === "mirror").pushUrl,
    otherUrl,
  );
  const removed = await exec("removeRemote", { name: "mirror" });
  assert.deepEqual(
    removed.remotes.map((remote) => remote.name),
    ["origin"],
  );
});

test("compare lists file actions including renames between revisions", async () => {
  const repo = await initRepo(path.join(directory, "compare-repo"));
  await write(repo, "a.txt", "line1\nline2\nline3\n");
  await write(repo, "gone.txt", "bye\n");
  const first = commit(repo, "第一");
  await fs.rename(path.join(repo, "a.txt"), path.join(repo, "renamed.txt"));
  await fs.appendFile(path.join(repo, "renamed.txt"), "line4\n");
  await fs.rm(path.join(repo, "gone.txt"));
  await write(repo, "added.txt", "new\n");
  const second = commit(repo, "第二");
  const { exec } = serve(repo);
  const result = await exec("compare", { from: first, to: second });
  const byPath = new Map(result.files.map((file) => [file.path, file]));
  const renamed = byPath.get("renamed.txt");
  assert.equal(renamed.action, "R");
  assert.equal(renamed.oldPath, "a.txt");
  assert.equal(byPath.get("gone.txt").action, "D");
  assert.equal(byPath.get("added.txt").action, "A");
  assert.equal(byPath.get("added.txt").oldPath, undefined);
});

test("blame reports line authors, dates, messages and uncommitted lines", async () => {
  const repo = await initRepo(path.join(directory, "blame-repo"));
  await write(repo, "doc.txt", "first line\nsecond line\n");
  const first = commit(repo, "初始文档");
  const { exec } = serve(repo);
  await fs.writeFile(path.join(repo, "doc.txt"), "first line\nmodified line\n");
  const result = await exec("blame", { path: "doc.txt" });
  assert.equal(result.path, "doc.txt");
  assert.equal(result.revision, undefined);
  assert.equal(result.lines.length, 2);
  const [one, two] = result.lines;
  assert.equal(one.number, 1);
  assert.equal(one.sha, first);
  assert.equal(one.author, "测试用户");
  assert.ok(one.date);
  assert.equal(one.message, "初始文档");
  assert.equal(one.text, "first line");
  assert.equal(one.uncommitted, undefined);
  assert.equal(two.number, 2);
  assert.match(two.sha, /^0{40}$/);
  assert.equal(two.uncommitted, true);
  assert.equal(two.text, "modified line");
  const historic = await exec("blame", { path: "doc.txt", revision: first });
  assert.equal(historic.revision, first);
  assert.equal(historic.lines.length, 2);
  assert.ok(
    historic.lines.every((line) => line.sha === first && !line.uncommitted),
  );
  assert.equal(historic.lines[1].text, "second line");
});

test("reflog returns selectors, actions and messages", async () => {
  const repo = await initRepo(path.join(directory, "reflog-repo"));
  await write(repo, "a.txt", "a\n");
  const first = commit(repo, "第一次提交");
  await write(repo, "a.txt", "b\n");
  const second = commit(repo, "第二次提交");
  const { exec } = serve(repo);
  const result = await exec("reflog", { limit: 10 });
  assert.ok(result.entries.length >= 2);
  assert.equal(result.entries[0].sha, second);
  assert.equal(result.entries[0].selector, "HEAD@{0}");
  assert.equal(result.entries[0].action, "commit");
  assert.ok(result.entries[0].message.includes("第二次提交"));
  assert.ok(result.entries[0].date);
  assert.equal(result.entries[1].sha, first);
  assert.equal(result.entries[1].selector, "HEAD@{1}");
  const limited = await exec("reflog", { limit: 1 });
  assert.equal(limited.entries.length, 1);
});

test("applyPatch stages, unstages and discards via stdin without shell arguments", async () => {
  const repo = await initRepo(path.join(directory, "patch-repo"));
  await write(repo, "a.txt", "one\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await fs.writeFile(path.join(repo, "a.txt"), "two\n");
  const patch = cli(["diff"], repo);
  assert.match(patch, /-one\n\+two/);
  const staged = await exec("applyPatch", { patch, mode: "stage" });
  assert.equal(staged.applied, true);
  assert.equal(typeof staged.output, "string");
  let entry = (await exec("status")).find((item) => item.path === "a.txt");
  assert.equal(entry.staged, true);
  assert.equal(entry.status, "modified");
  const unstaged = await exec("applyPatch", { patch, mode: "unstage" });
  assert.equal(unstaged.applied, true);
  entry = (await exec("status")).find((item) => item.path === "a.txt");
  assert.equal(entry.staged, false);
  assert.equal(entry.status, "modified");
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "two\n");
  const discarded = await exec("applyPatch", { patch, mode: "discard" });
  assert.equal(discarded.applied, true);
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "one\n");
  assert.equal((await exec("status")).length, 0);
  await assert.rejects(
    exec("applyPatch", { patch: "this is not a patch\n", mode: "stage" }),
    (e) => e.code === "VALIDATION" && /无法应用补丁/.test(e.message),
  );
});

test("clean removes untracked files and directories but never ignored files", async () => {
  const repo = await initRepo(path.join(directory, "clean-repo"));
  await write(repo, ".gitignore", "*.log\n");
  await write(repo, "tracked.txt", "t\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await write(repo, "loose.txt", "loose\n");
  await write(repo, "untracked-dir/inner.txt", "inner\n");
  await write(repo, "ignored.log", "ignored\n");
  const filesOnly = await exec("clean", { directories: false });
  assert.deepEqual(filesOnly.removed, ["loose.txt"]);
  await assert.rejects(fs.stat(path.join(repo, "loose.txt")), {
    code: "ENOENT",
  });
  assert.equal(
    await fs.readFile(path.join(repo, "untracked-dir/inner.txt"), "utf8"),
    "inner\n",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "ignored.log"), "utf8"),
    "ignored\n",
  );
  const dirs = await exec("clean", { directories: true });
  assert.deepEqual(dirs.removed, ["untracked-dir"]);
  await assert.rejects(fs.stat(path.join(repo, "untracked-dir")), {
    code: "ENOENT",
  });
  assert.equal(
    await fs.readFile(path.join(repo, "ignored.log"), "utf8"),
    "ignored\n",
  );
  assert.equal(
    await fs.readFile(path.join(repo, "tracked.txt"), "utf8"),
    "t\n",
  );
});

test("submodules lists status and submoduleUpdate initializes them", async () => {
  const base = path.join(directory, "submodules-repo");
  const sub = path.join(base, "sub");
  await initRepo(sub);
  await write(sub, "s.txt", "sub\n");
  const subSha = commit(sub, "子模块提交");
  const repo = await initRepo(path.join(base, "super"));
  await write(repo, "a.txt", "a\n");
  commit(repo, "初始");
  cli(
    ["-c", "protocol.file.allow=always", "submodule", "add", sub, "libs/sub"],
    repo,
  );
  cli(["commit", "-m", "添加子模块"], repo);
  cli(["config", "protocol.file.allow", "always"], repo);
  const { exec } = serve(repo);
  const listed = await exec("submodules");
  assert.equal(listed.submodules.length, 1);
  const entry = listed.submodules[0];
  assert.equal(entry.path, "libs/sub");
  assert.equal(entry.sha, subSha);
  assert.equal(entry.status, "initialized");
  assert.ok(entry.describe.length > 0);
  cli(["submodule", "deinit", "-f", "libs/sub"], repo);
  const uninit = await exec("submodules");
  assert.equal(uninit.submodules[0].status, "uninitialized");
  cli(["config", "protocol.file.allow", "always"], repo);
  const updated = await exec("submoduleUpdate", { path: "libs/sub" });
  assert.ok(updated.updated.includes("libs/sub"));
  assert.equal(typeof updated.output, "string");
  assert.equal(
    (await fs.readFile(path.join(repo, "libs/sub", "s.txt"), "utf8")).replace(
      /\r\n/g,
      "\n",
    ),
    "sub\n",
  );
  const after = await exec("submodules");
  assert.equal(after.submodules[0].status, "initialized");
  const all = await exec("submoduleUpdate");
  assert.deepEqual(all.updated, []);
});

test("push supports explicit remote, force-with-lease and follow-tags", async () => {
  const { base, repo, other, bare } = await remoteSetup("push-options");
  const { exec } = serve(repo);
  const mirror = path.join(base, "mirror.git");
  await fs.mkdir(mirror, { recursive: true });
  cli(["init", "--bare", "-b", "main", "."], mirror);
  await exec("addRemote", { name: "mirror", url: mirror });
  const mainHead = cli(["rev-parse", "HEAD"], repo).trim();
  const mirrored = await exec("push", { remote: "mirror", setUpstream: true });
  assert.equal(mirrored.upstream, "mirror/main");
  assert.equal(cli(["rev-parse", "refs/heads/main"], mirror).trim(), mainHead);
  await exec("setUpstream", { upstream: "origin/main" });
  const amended = await exec("amend", { message: "改写后提交" });
  assert.notEqual(amended.head, mainHead);
  const forced = await exec("push", { force: true });
  assert.equal(typeof forced.output, "string");
  assert.equal(
    cli(["rev-parse", "refs/heads/main"], bare).trim(),
    amended.head,
  );
  cli(["fetch", "origin"], other);
  cli(["reset", "--hard", "origin/main"], other);
  await write(other, "other.txt", "other\n");
  commit(other, "远端新提交");
  cli(["push"], other);
  await assert.rejects(exec("push", { force: true }), (e) =>
    /stale info|rejected|force-with-lease/i.test(e.message),
  );
  await exec("fetch", { remote: "origin" });
  const remoteHead = cli(["rev-parse", "origin/main"], repo).trim();
  await exec("reset", { revision: remoteHead, mode: "hard" });
  await write(repo, "tagged.txt", "tagged\n");
  commit(repo, "带标签提交");
  const tagTarget = cli(["rev-parse", "HEAD"], repo).trim();
  await exec("createTag", {
    name: "v9.9",
    revision: "HEAD",
    message: "发布 9.9",
  });
  const pushedTags = await exec("push", { tags: true });
  assert.equal(typeof pushedTags.output, "string");
  assert.equal(
    cli(["rev-parse", "refs/tags/v9.9^{commit}"], bare).trim(),
    tagTarget,
  );
});

test("pull --rebase rebases local commits and merge supports --no-ff and --squash", async () => {
  const { repo, other } = await remoteSetup("pull-rebase");
  const { exec } = serve(repo);
  await write(repo, "local.txt", "local\n");
  commit(repo, "本地提交");
  await write(other, "remote.txt", "remote\n");
  commit(other, "远端提交");
  cli(["push"], other);
  const rebased = await exec("update", {
    paths: [""],
    revision: "HEAD",
    mode: "rebase",
  });
  assert.equal(rebased.mode, "rebase");
  assert.equal(rebased.head, cli(["rev-parse", "HEAD"], repo).trim());
  assert.equal(
    cli(["log", "-2", "--format=%s"], repo).trim(),
    "本地提交\n远端提交",
  );
  assert.equal(
    cli(["log", "-1", "--format=%P"], repo).trim().split(" ").length,
    1,
  );
  assert.ok(rebased.files.some((file) => file.path === "remote.txt"));
  cli(["switch", "-c", "feature"], repo);
  await write(repo, "feature.txt", "feature\n");
  commit(repo, "特性提交");
  cli(["switch", "main"], repo);
  const mainBefore = cli(["rev-parse", "HEAD"], repo).trim();
  const noFf = await exec("merge", { name: "feature", noFf: true });
  assert.deepEqual(noFf.conflicts, []);
  assert.ok(noFf.files.some((file) => file.path === "feature.txt"));
  assert.notEqual(cli(["rev-parse", "HEAD"], repo).trim(), mainBefore);
  assert.equal(
    cli(["log", "-1", "--format=%P"], repo).trim().split(" ").length,
    2,
  );
  cli(["switch", "-c", "squashed", "main"], repo);
  await write(repo, "sq1.txt", "1\n");
  commit(repo, "压一");
  await write(repo, "sq2.txt", "2\n");
  commit(repo, "压二");
  cli(["switch", "main"], repo);
  const squashBase = cli(["rev-parse", "HEAD"], repo).trim();
  const squashed = await exec("merge", { name: "squashed", squash: true });
  assert.equal(squashed.staged, true);
  assert.deepEqual(squashed.conflicts, []);
  assert.equal(cli(["rev-parse", "HEAD"], repo).trim(), squashBase);
  assert.ok(squashed.files.some((file) => file.path === "sq1.txt"));
  assert.ok(squashed.files.some((file) => file.path === "sq2.txt"));
  const staged = await exec("status");
  assert.ok(staged.some((entry) => entry.path === "sq1.txt" && entry.staged));
  assert.ok(staged.some((entry) => entry.path === "sq2.txt" && entry.staged));
});

test("stash options control untracked files and keep-index; stashApply keeps the entry", async () => {
  const repo = await initRepo(path.join(directory, "stash-options-repo"));
  await write(repo, "a.txt", "a0\n");
  await write(repo, "b.txt", "b0\n");
  commit(repo, "初始");
  const { exec } = serve(repo);
  await fs.writeFile(path.join(repo, "a.txt"), "a1\n");
  await write(repo, "untracked.txt", "u\n");
  await exec("stash", { message: "不含未跟踪", includeUntracked: false });
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "a0\n");
  assert.equal(
    await fs.readFile(path.join(repo, "untracked.txt"), "utf8"),
    "u\n",
  );
  assert.equal((await exec("stashList")).length, 1);
  const applied = await exec("stashApply", { index: 0 });
  assert.equal(typeof applied.output, "string");
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "a1\n");
  assert.equal((await exec("stashList")).length, 1);
  await exec("stashDrop", { index: 0 });
  cli(["checkout", "--", "a.txt"], repo);
  await fs.rm(path.join(repo, "untracked.txt"));
  await fs.writeFile(path.join(repo, "a.txt"), "staged a\n");
  cli(["add", "a.txt"], repo);
  await fs.writeFile(path.join(repo, "b.txt"), "worktree b\n");
  await exec("stash", { message: "保留索引", keepIndex: true });
  const state = new Map(
    (await exec("status")).map((entry) => [entry.path, entry]),
  );
  assert.equal(state.get("a.txt").staged, true);
  assert.equal(state.get("b.txt"), undefined);
  assert.equal(
    await fs.readFile(path.join(repo, "a.txt"), "utf8"),
    "staged a\n",
  );
  assert.equal(await fs.readFile(path.join(repo, "b.txt"), "utf8"), "b0\n");
  assert.equal((await exec("stashList")).length, 1);
  await exec("stashDrop", { index: 0 });
  await exec("reset", { revision: "HEAD", mode: "hard" });
  await fs.writeFile(path.join(repo, "b.txt"), "apply b\n");
  await exec("stash", { message: "apply 测试" });
  const appliedAgain = await exec("stashApply", { index: 0 });
  assert.equal(typeof appliedAgain.output, "string");
  assert.equal(
    await fs.readFile(path.join(repo, "b.txt"), "utf8"),
    "apply b\n",
  );
  assert.equal((await exec("stashList")).length, 1);
  await exec("stashDrop", { index: 0 });
});

test("log exposes parents, refs and supports search, author and all", async () => {
  const repo = await initRepo(path.join(directory, "log-meta-repo"));
  await write(repo, "a.txt", "a\n");
  const root = commit(repo, "初始 Alpha");
  const { exec } = serve(repo);
  cli(["switch", "-c", "side"], repo);
  await write(repo, "side.txt", "side\n");
  cli(["add", "-A"], repo);
  cli(
    [
      "-c",
      "user.name=王五",
      "-c",
      "user.email=wang@example.com",
      "commit",
      "-m",
      "侧支 Beta",
    ],
    repo,
  );
  const sideSha = cli(["rev-parse", "HEAD"], repo).trim();
  cli(["switch", "main"], repo);
  await write(repo, "main.txt", "main\n");
  const mainSha = commit(repo, "主干 Gamma");
  await exec("createTag", { name: "v1", revision: root });
  const all = await exec("log", { path: "", limit: 20, all: true });
  const bySha = new Map(all.map((entry) => [entry.revision, entry]));
  assert.ok(bySha.has(mainSha));
  assert.ok(bySha.has(sideSha));
  assert.ok(bySha.has(root));
  assert.deepEqual(bySha.get(root).parents, []);
  assert.deepEqual(bySha.get(sideSha).parents, [root]);
  assert.deepEqual(bySha.get(mainSha).parents, [root]);
  assert.ok(bySha.get(mainSha).refs.includes("HEAD -> main"));
  assert.ok(bySha.get(sideSha).refs.includes("side"));
  assert.ok(bySha.get(root).refs.includes("tag: v1"));
  assert.equal(bySha.get(mainSha).author, "测试用户");
  assert.equal(bySha.get(mainSha).message, "主干 Gamma");
  assert.ok(bySha.get(mainSha).date);
  assert.deepEqual(
    bySha.get(mainSha).paths.map((item) => item.path),
    ["main.txt"],
  );
  const current = await exec("log", { path: "", limit: 20 });
  assert.ok(!current.some((entry) => entry.revision === sideSha));
  assert.ok(current.some((entry) => entry.revision === root));
  const searched = await exec("log", {
    path: "",
    limit: 20,
    all: true,
    search: "beta",
  });
  assert.deepEqual(
    searched.map((entry) => entry.revision),
    [sideSha],
  );
  const authored = await exec("log", {
    path: "",
    limit: 20,
    all: true,
    author: "王五",
  });
  assert.deepEqual(
    authored.map((entry) => entry.revision),
    [sideSha],
  );
  const combined = await exec("log", {
    path: "",
    limit: 20,
    all: true,
    author: "王五",
    search: "ALPHA",
  });
  assert.deepEqual(combined, []);
});

test("diff mode distinguishes HEAD, index and working tree; status splits partial staging", async () => {
  const repo = await initRepo(path.join(directory, "diff-mode-repo"));
  await write(repo, "a.txt", "head\n");
  await write(repo, "single.txt", "base\n");
  const first = commit(repo, "初始");
  const { exec } = serve(repo);
  await write(repo, "a.txt", "staged\n");
  cli(["add", "a.txt"], repo);
  await write(repo, "a.txt", "working\n");
  const head = await exec("diff", { path: "a.txt" });
  assert.equal(head.before, "head\n");
  assert.equal(head.after, "working\n");
  const working = await exec("diff", { path: "a.txt", mode: "working" });
  assert.equal(working.before, "staged\n");
  assert.equal(working.after, "working\n");
  const staged = await exec("diff", { path: "a.txt", mode: "staged" });
  assert.equal(staged.before, "head\n");
  assert.equal(staged.after, "staged\n");
  assert.equal(staged.oldBytes, Buffer.byteLength("head\n"));
  assert.equal(staged.newBytes, Buffer.byteLength("staged\n"));
  assert.equal(typeof staged.additions, "number");
  assert.equal(typeof staged.deletions, "number");
  await write(repo, "new.txt", "fresh\n");
  const stagedNew = await exec("diff", { path: "new.txt", mode: "staged" });
  assert.equal(stagedNew.before, "");
  assert.equal(stagedNew.after, "");
  const workingNew = await exec("diff", { path: "new.txt", mode: "working" });
  assert.equal(workingNew.before, "");
  assert.equal(workingNew.after, "fresh\n");
  await write(repo, "single.txt", "changed\n");
  const entries = await exec("status");
  const indexEntry = entries.find((entry) => entry.id === "a.txt#index");
  const worktreeEntry = entries.find((entry) => entry.id === "a.txt#worktree");
  assert.ok(indexEntry && worktreeEntry);
  assert.equal(indexEntry.path, "a.txt");
  assert.equal(indexEntry.staged, true);
  assert.equal(indexEntry.status, "modified");
  assert.equal(worktreeEntry.path, "a.txt");
  assert.equal(worktreeEntry.staged, false);
  assert.equal(worktreeEntry.status, "modified");
  const singleEntries = entries.filter((entry) => entry.path === "single.txt");
  assert.equal(singleEntries.length, 1);
  assert.equal(singleEntries[0].id, "single.txt");
  assert.equal(singleEntries[0].staged, false);
  const plan = await exec("commitPlan", { paths: ["a.txt"] });
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0].path, "a.txt");
  assert.equal(plan.entries[0].staged, true);
  assert.deepEqual(plan.paths, ["a.txt"]);
  const revertPlan = await exec("revertPlan", {
    paths: ["a.txt", "new.txt", "single.txt"],
  });
  assert.deepEqual(revertPlan.paths, ["a.txt", "single.txt"]);
  const discarded = await exec("revert", {
    paths: revertPlan.paths,
    fingerprint: revertPlan.fingerprint,
  });
  assert.equal(
    discarded.output,
    "已放弃工作区更改，已暂存内容保留。未跟踪文件不会被删除。",
  );
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "staged\n");
  assert.equal(
    await fs.readFile(path.join(repo, "single.txt"), "utf8"),
    "base\n",
  );
  const afterRevert = await exec("status");
  const remaining = afterRevert.find((entry) => entry.path === "a.txt");
  assert.equal(remaining.id, "a.txt");
  assert.equal(remaining.staged, true);
  assert.equal(remaining.status, "modified");
  assert.equal(remaining.movedFrom, undefined);
  const second = commit(repo, "第二次");
  const compared = await exec("diff", {
    path: "a.txt",
    oldRevision: first,
    newRevision: second,
    repositoryPath: "a.txt",
    mode: "working",
  });
  assert.equal(compared.before, "head\n");
  assert.equal(compared.after, "staged\n");
});
