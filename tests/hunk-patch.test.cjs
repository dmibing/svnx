const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const { buildPatch } = require("../src/hunk-patch.ts");

const NO_NEWLINE = "\\ No newline at end of file";

// ---------- 纯函数用例 ----------

test("单行修改：stage 生成标准统一差异补丁", () => {
  const patch = buildPatch({
    path: "src/f.txt",
    before: "a\nb\nc\n",
    after: "a\nB\nc\n",
    selection: { dels: [2], adds: [2] },
    action: "stage",
  });
  assert.equal(
    patch,
    [
      "--- a/src/f.txt",
      "+++ b/src/f.txt",
      "@@ -1,3 +1,3 @@",
      " a",
      "-b",
      "+B",
      " c",
      "",
    ].join("\n"),
  );
});

test("单行修改：unstage 与 discard 生成反向应用补丁", () => {
  for (const action of ["unstage", "discard"]) {
    const patch = buildPatch({
      path: "src/f.txt",
      before: "a\nb\nc\n",
      after: "a\nB\nc\n",
      selection: { dels: [2], adds: [2] },
      action,
    });
    assert.equal(
      patch,
      [
        "--- a/src/f.txt",
        "+++ b/src/f.txt",
        "@@ -1,3 +1,3 @@",
        " a",
        "-b",
        "+B",
        " c",
        "",
      ].join("\n"),
    );
  }
});

test("纯新增：只包含选中的新增行，未选中的新增行不出现在补丁中", () => {
  const before = "a\nb\n";
  const after = "a\nX\nY\nb\n";
  // del 无；add 行号 2=X、3=Y
  const patch = buildPatch({
    path: "n.txt",
    before,
    after,
    selection: { dels: [], adds: [2] },
    action: "stage",
  });
  assert.equal(
    patch,
    ["--- a/n.txt", "+++ b/n.txt", "@@ -1,2 +1,3 @@", " a", "+X", " b", ""].join(
      "\n",
    ),
  );
  assert.ok(!patch.includes("+Y"));
});

test("纯删除：只移除选中的删除行", () => {
  const before = "a\nX\nY\nb\n";
  const after = "a\nb\n";
  // del 行号 2=X、3=Y
  const patch = buildPatch({
    path: "d.txt",
    before,
    after,
    selection: { dels: [3], adds: [] },
    action: "stage",
  });
  assert.equal(
    patch,
    ["--- a/d.txt", "+++ b/d.txt", "@@ -1,4 +1,3 @@", " a", " X", "-Y", " b", ""].join(
      "\n",
    ),
  );
});

test("替换块内只选部分行：未选中的 del 行作为上下文保留在结果侧", () => {
  const before = "h\nx1\nx2\nx3\nt\n";
  const after = "h\ny1\ny2\ny3\nt\n";
  const patch = buildPatch({
    path: "p.txt",
    before,
    after,
    selection: { dels: [3], adds: [3] },
    action: "stage",
  });
  assert.equal(
    patch,
    [
      "--- a/p.txt",
      "+++ b/p.txt",
      "@@ -1,5 +1,5 @@",
      " h",
      " x1",
      "-x2",
      " x3",
      "+y2",
      " t",
      "",
    ].join("\n"),
  );
});

test("替换块内只选中的 del 行：结果侧不加入对应新增行", () => {
  const patch = buildPatch({
    path: "p.txt",
    before: "h\nx1\nx2\nx3\nt\n",
    after: "h\ny1\ny2\ny3\nt\n",
    selection: { dels: [3], adds: [] },
    action: "stage",
  });
  assert.equal(
    patch,
    ["--- a/p.txt", "+++ b/p.txt", "@@ -1,5 +1,4 @@", " h", " x1", "-x2", " x3", " t", ""].join(
      "\n",
    ),
  );
});

test("替换块内只选中的 add 行：未选中的 del 行保留在结果侧", () => {
  const patch = buildPatch({
    path: "p.txt",
    before: "h\nx1\nx2\nx3\nt\n",
    after: "h\ny1\ny2\ny3\nt\n",
    selection: { dels: [], adds: [3] },
    action: "stage",
  });
  assert.equal(
    patch,
    ["--- a/p.txt", "+++ b/p.txt", "@@ -1,5 +1,6 @@", " h", " x1", " x2", " x3", "+y2", " t", ""].join(
      "\n",
    ),
  );
});

test("反向补丁：选中的 del 行进入 old 侧，选中的 add 行只进入 new 侧", () => {
  const patch = buildPatch({
    path: "p.txt",
    before: "h\nx1\nx2\nx3\nt\n",
    after: "h\ny1\ny2\ny3\nt\n",
    selection: { dels: [3], adds: [3] },
    action: "unstage",
  });
  assert.equal(
    patch,
    [
      "--- a/p.txt",
      "+++ b/p.txt",
      "@@ -1,5 +1,5 @@",
      " h",
      "-x2",
      " y1",
      "+y2",
      " y3",
      " t",
      "",
    ].join("\n"),
  );
});

test("多个更改块：间隔大于 2×context 分为两个 hunk", () => {
  const beforeLines = Array.from({ length: 16 }, (_, i) => `l${i + 1}`);
  const afterLines = beforeLines.slice();
  afterLines[2] = "L3";
  afterLines[9] = "L10"; // 两处修改之间隔 6 个 equal 行
  const patch = buildPatch({
    path: "m.txt",
    before: beforeLines.join("\n") + "\n",
    after: afterLines.join("\n") + "\n",
    selection: { dels: [3, 10], adds: [3, 10] },
    action: "stage",
    context: 3,
  });
  const headers = patch.split("\n").filter((line) => line.startsWith("@@"));
  // 间隔 6 <= 2×3，应当合并为一个 hunk
  assert.equal(headers.length, 1);
  assert.equal(headers[0], "@@ -1,13 +1,13 @@");

  const before2 = beforeLines.slice();
  const after2 = before2.slice();
  after2[2] = "L3";
  after2[10] = "L11"; // 间隔 7 个 equal 行 > 6
  const separated = buildPatch({
    path: "m.txt",
    before: before2.join("\n") + "\n",
    after: after2.join("\n") + "\n",
    selection: { dels: [3, 11], adds: [3, 11] },
    action: "stage",
    context: 3,
  });
  const separatedHeaders = separated
    .split("\n")
    .filter((line) => line.startsWith("@@"));
  assert.equal(separatedHeaders.length, 2);
  assert.equal(separatedHeaders[0], "@@ -1,6 +1,6 @@");
  assert.equal(separatedHeaders[1], "@@ -8,7 +8,7 @@");
});

test("只选多块中的一块时只生成该块所在的 hunk", () => {
  const beforeLines = Array.from({ length: 16 }, (_, i) => `l${i + 1}`);
  const afterLines = beforeLines.slice();
  afterLines[2] = "L3";
  afterLines[10] = "L11";
  const patch = buildPatch({
    path: "m.txt",
    before: beforeLines.join("\n") + "\n",
    after: afterLines.join("\n") + "\n",
    selection: { dels: [11], adds: [11] },
    action: "stage",
  });
  const headers = patch.split("\n").filter((line) => line.startsWith("@@"));
  assert.equal(headers.length, 1);
  assert.equal(headers[0], "@@ -8,7 +8,7 @@");
  assert.ok(!patch.includes("-l3"));
});

test("纯新增在文件开头且 context 为 0 时 hunk 头为 -0,0", () => {
  const patch = buildPatch({
    path: "t.txt",
    before: "a\n",
    after: "x\na\n",
    selection: { dels: [], adds: [1] },
    action: "stage",
    context: 0,
  });
  assert.equal(
    patch,
    ["--- a/t.txt", "+++ b/t.txt", "@@ -0,0 +1,1 @@", "+x", ""].join("\n"),
  );
});

test("CRLF：补丁正文行按原文件换行符输出", () => {
  const patch = buildPatch({
    path: "crlf.txt",
    before: "a\r\nb\r\nc\r\n",
    after: "a\r\nB\r\nc\r\n",
    selection: { dels: [2], adds: [2] },
    action: "stage",
  });
  assert.equal(
    patch,
    "--- a/crlf.txt\n+++ b/crlf.txt\n@@ -1,3 +1,3 @@\n a\r\n-b\r\n+B\r\n c\r\n",
  );
});

test("文件末尾无换行：两侧都追加 No newline 标记", () => {
  const patch = buildPatch({
    path: "eof.txt",
    before: "a\nb",
    after: "a\nB",
    selection: { dels: [2], adds: [2] },
    action: "stage",
  });
  assert.equal(
    patch,
    [
      "--- a/eof.txt",
      "+++ b/eof.txt",
      "@@ -1,2 +1,2 @@",
      " a",
      "-b",
      NO_NEWLINE,
      "+B",
      NO_NEWLINE,
      "",
    ].join("\n"),
  );
});

test("只有新文件末尾无换行时只在新侧追加标记", () => {
  const patch = buildPatch({
    path: "eof.txt",
    before: "a\nb\n",
    after: "a\nB",
    selection: { dels: [2], adds: [2] },
    action: "stage",
  });
  const lines = patch.split("\n");
  assert.deepEqual(lines, [
    "--- a/eof.txt",
    "+++ b/eof.txt",
    "@@ -1,2 +1,2 @@",
    " a",
    "-b",
    "+B",
    NO_NEWLINE,
    "",
  ]);
});

test("错误：选区为空、行号不是真实 del/add 行或操作非法时抛出中文错误", () => {
  const base = {
    path: "e.txt",
    before: "a\nb\nc\n",
    after: "a\nB\nc\n",
  };
  assert.throws(
    () => buildPatch({ ...base, selection: { dels: [], adds: [] }, action: "stage" }),
    /未选择任何变更行/,
  );
  assert.throws(
    () => buildPatch({ ...base, selection: { dels: [1], adds: [] }, action: "stage" }),
    /不是被删除的变更行/,
  );
  assert.throws(
    () => buildPatch({ ...base, selection: { dels: [], adds: [1] }, action: "stage" }),
    /不是新增的变更行/,
  );
  assert.throws(
    () =>
      buildPatch({
        path: "e.txt",
        before: "a\nb\n",
        after: "a\nX\nb\n",
        selection: { dels: [2], adds: [] },
        action: "stage",
      }),
    /不是被删除的变更行/,
  );
  assert.throws(
    () => buildPatch({ ...base, selection: { dels: [2], adds: [2] }, action: "merge" }),
    /不支持的补丁操作类型/,
  );
  assert.throws(
    () => buildPatch({ ...base, selection: { dels: [99], adds: [] }, action: "stage" }),
    /不是被删除的变更行/,
  );
});

// ---------- 真实 git 验证 ----------

function git(dir, args, input) {
  try {
    return cp.execFileSync("git", args, {
      cwd: dir,
      input: input === undefined ? undefined : Buffer.from(input, "utf8"),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error.stderr ? error.stderr.toString("utf8") : "";
    throw new Error(`git ${args.join(" ")} 失败：${stderr || error.message}`);
  }
}

function makeRepo(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "revx-hunk-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* 临时目录清理失败不影响断言 */
    }
  });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["config", "core.safecrlf", "false"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["config", "user.email", "hunk-test@example.com"]);
  git(dir, ["config", "user.name", "Hunk Test"]);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

// 与后端 electron/git.cjs 的 applyPatch 完全一致的命令
const APPLY_ARGS = {
  stage: ["apply", "--cached", "--recount", "-"],
  unstage: ["apply", "--cached", "--reverse", "--recount", "-"],
  discard: ["apply", "--reverse", "--recount", "-"],
};

function applyToRepo(dir, action, patch) {
  git(dir, APPLY_ARGS[action], patch);
}

const showIndex = (dir, file) =>
  git(dir, ["show", `:${file}`]).toString("utf8");

const readWork = (dir, file) =>
  fs.readFileSync(path.join(dir, file), "utf8");

function multiBlockFixture() {
  const beforeLines = Array.from({ length: 16 }, (_, i) => `l${i + 1}`);
  const afterLines = [
    "l1",
    "l2",
    "L3",
    ...beforeLines.slice(3, 14), // l4..l14
    "newA",
    "newB",
    "l15",
    "l16",
  ];
  // 旧行号：l3=3；新行号：L3=3、newA=15、newB=16
  return {
    before: beforeLines.join("\n") + "\n",
    after: afterLines.join("\n") + "\n",
    beforeLines,
    afterLines,
  };
}

test("真实 git：stage 只把选中行写入索引，工作区保持不变", (t) => {
  const { before, after, beforeLines, afterLines } = multiBlockFixture();
  const dir = makeRepo(t, { "doc.txt": before });
  fs.writeFileSync(path.join(dir, "doc.txt"), after, "utf8");

  // 1) 只暂存块 1（l3 -> L3）
  const patch1 = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [3] },
    action: "stage",
  });
  applyToRepo(dir, "stage", patch1);
  const expected1 = beforeLines.slice();
  expected1[2] = "L3";
  assert.equal(showIndex(dir, "doc.txt"), expected1.join("\n") + "\n");
  assert.equal(readWork(dir, "doc.txt"), after);

  // 2) 重置索引后只暂存 newA（新行 15）
  git(dir, ["reset", "-q", "HEAD"]);
  const patch2 = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [], adds: [15] },
    action: "stage",
  });
  applyToRepo(dir, "stage", patch2);
  const expected2 = [
    ...beforeLines.slice(0, 14),
    "newA",
    "l15",
    "l16",
  ].join("\n") + "\n";
  const staged2 = showIndex(dir, "doc.txt");
  assert.equal(staged2, expected2);
  assert.ok(!staged2.includes("newB"));
  assert.ok(!staged2.includes("L3"));
  // git diff --cached --name-only 能看到该文件的暂存改动
  assert.equal(
    git(dir, ["diff", "--cached", "--name-only"]).toString("utf8").trim(),
    "doc.txt",
  );

  // 3) 只暂存 newA 与 newB（新行 15、16）
  git(dir, ["reset", "-q", "HEAD"]);
  const patch3 = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [], adds: [15, 16] },
    action: "stage",
  });
  applyToRepo(dir, "stage", patch3);
  assert.equal(
    showIndex(dir, "doc.txt"),
    [...beforeLines.slice(0, 14), "newA", "newB", "l15", "l16"].join("\n") + "\n",
  );

  // 4) 全选两个块 => 索引等于工作区
  git(dir, ["reset", "-q", "HEAD"]);
  const patch4 = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [3, 15, 16] },
    action: "stage",
  });
  applyToRepo(dir, "stage", patch4);
  assert.equal(showIndex(dir, "doc.txt"), after);
  assert.equal(
    git(dir, ["diff", "--name-only"]).toString("utf8").trim(),
    "",
  );
  assert.equal(afterLines.join("\n") + "\n", after);
});

test("真实 git：替换块内只选部分行时 stage 正确写入索引", (t) => {
  const before = "h\nx1\nx2\nx3\nt\n";
  const after = "h\ny1\ny2\ny3\nt\n";
  const dir = makeRepo(t, { "p.txt": before });
  fs.writeFileSync(path.join(dir, "p.txt"), after, "utf8");

  const patch = buildPatch({
    path: "p.txt",
    before,
    after,
    selection: { dels: [3], adds: [3] },
    action: "stage",
  });
  applyToRepo(dir, "stage", patch);
  assert.equal(showIndex(dir, "p.txt"), "h\nx1\nx3\ny2\nt\n");
  assert.equal(readWork(dir, "p.txt"), after);

  git(dir, ["reset", "-q", "HEAD"]);
  const onlyAdd = buildPatch({
    path: "p.txt",
    before,
    after,
    selection: { dels: [], adds: [3] },
    action: "stage",
  });
  applyToRepo(dir, "stage", onlyAdd);
  assert.equal(showIndex(dir, "p.txt"), "h\nx1\nx2\nx3\ny2\nt\n");

  git(dir, ["reset", "-q", "HEAD"]);
  const onlyDel = buildPatch({
    path: "p.txt",
    before,
    after,
    selection: { dels: [3], adds: [] },
    action: "stage",
  });
  applyToRepo(dir, "stage", onlyDel);
  assert.equal(showIndex(dir, "p.txt"), "h\nx1\nx3\nt\n");
});

test("真实 git：unstage 把索引中的选中改动回退，工作区不变", (t) => {
  const { before, after, beforeLines } = multiBlockFixture();
  const dir = makeRepo(t, { "doc.txt": before });
  fs.writeFileSync(path.join(dir, "doc.txt"), after, "utf8");
  git(dir, ["add", "doc.txt"]);

  // 1) 全部改动都取消暂存 => 索引回到 HEAD，git diff --cached 为空
  const full = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [3, 15, 16] },
    action: "unstage",
  });
  applyToRepo(dir, "unstage", full);
  assert.equal(showIndex(dir, "doc.txt"), before);
  assert.equal(
    git(dir, ["diff", "--cached", "--name-only"]).toString("utf8").trim(),
    "",
  );
  assert.equal(readWork(dir, "doc.txt"), after);

  // 2) 只取消暂存块 1（l3 -> L3）
  git(dir, ["reset", "-q", "HEAD"]);
  git(dir, ["add", "doc.txt"]);
  const block1 = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [3] },
    action: "unstage",
  });
  applyToRepo(dir, "unstage", block1);
  const expected1 = [
    ...beforeLines.slice(0, 14),
    "newA",
    "newB",
    "l15",
    "l16",
  ].join("\n") + "\n";
  assert.equal(showIndex(dir, "doc.txt"), expected1);
  assert.equal(readWork(dir, "doc.txt"), after);

  // 3) 只取消暂存新增行 newA（新行 15）
  git(dir, ["reset", "-q", "HEAD"]);
  git(dir, ["add", "doc.txt"]);
  const onlyAdd = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [], adds: [15] },
    action: "unstage",
  });
  applyToRepo(dir, "unstage", onlyAdd);
  assert.equal(
    showIndex(dir, "doc.txt"),
    [
      "l1",
      "l2",
      "L3",
      ...beforeLines.slice(3, 14),
      "newB",
      "l15",
      "l16",
    ].join("\n") + "\n",
  );

  // 4) 只取消暂存删除行 l3（等价于把 l3 加回索引，不移除 L3）
  git(dir, ["reset", "-q", "HEAD"]);
  git(dir, ["add", "doc.txt"]);
  const onlyDel = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [] },
    action: "unstage",
  });
  applyToRepo(dir, "unstage", onlyDel);
  assert.equal(
    showIndex(dir, "doc.txt"),
    [
      "l1",
      "l2",
      "l3",
      "L3",
      ...beforeLines.slice(3, 14),
      "newA",
      "newB",
      "l15",
      "l16",
    ].join("\n") + "\n",
  );
});

test("真实 git：discard 只还原工作区中的选中改动，索引不变", (t) => {
  const { before, after, beforeLines } = multiBlockFixture();
  const dir = makeRepo(t, { "doc.txt": before });
  fs.writeFileSync(path.join(dir, "doc.txt"), after, "utf8");

  // 1) 只还原块 1（l3 -> L3 中的 l3 与 L3）
  const block1 = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [3] },
    action: "discard",
  });
  applyToRepo(dir, "discard", block1);
  const expected1 = [
    ...beforeLines.slice(0, 14),
    "newA",
    "newB",
    "l15",
    "l16",
  ].join("\n") + "\n";
  assert.equal(readWork(dir, "doc.txt"), expected1);
  assert.equal(showIndex(dir, "doc.txt"), before);

  // 2) 还原 newA、newB 两处新增
  fs.writeFileSync(path.join(dir, "doc.txt"), after, "utf8");
  const adds = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [], adds: [15, 16] },
    action: "discard",
  });
  applyToRepo(dir, "discard", adds);
  assert.equal(
    readWork(dir, "doc.txt"),
    ["l1", "l2", "L3", ...beforeLines.slice(3, 14), "l15", "l16"].join("\n") + "\n",
  );
  assert.equal(showIndex(dir, "doc.txt"), before);

  // 3) 全部还原 => 工作区回到索引内容，git diff 为空
  fs.writeFileSync(path.join(dir, "doc.txt"), after, "utf8");
  const all = buildPatch({
    path: "doc.txt",
    before,
    after,
    selection: { dels: [3], adds: [3, 16, 15] },
    action: "discard",
  });
  applyToRepo(dir, "discard", all);
  assert.equal(readWork(dir, "doc.txt"), before);
  assert.equal(git(dir, ["diff", "--name-only"]).toString("utf8").trim(), "");
});

test("真实 git：CRLF 文件的 stage / unstage / discard", (t) => {
  const before = "a\r\nb\r\nc\r\n";
  const after = "a\r\nB\r\nc\r\n";
  const dir = makeRepo(t, { "crlf.txt": before });
  fs.writeFileSync(path.join(dir, "crlf.txt"), after, "utf8");

  const stage = buildPatch({
    path: "crlf.txt",
    before,
    after,
    selection: { dels: [2], adds: [2] },
    action: "stage",
  });
  applyToRepo(dir, "stage", stage);
  assert.equal(showIndex(dir, "crlf.txt"), after);
  assert.equal(readWork(dir, "crlf.txt"), after);

  const unstage = buildPatch({
    path: "crlf.txt",
    before,
    after,
    selection: { dels: [2], adds: [2] },
    action: "unstage",
  });
  applyToRepo(dir, "unstage", unstage);
  assert.equal(showIndex(dir, "crlf.txt"), before);

  const discard = buildPatch({
    path: "crlf.txt",
    before,
    after,
    selection: { dels: [2], adds: [2] },
    action: "discard",
  });
  applyToRepo(dir, "discard", discard);
  assert.equal(readWork(dir, "crlf.txt"), before);
});

test("真实 git：文件末尾无换行（LF 与 CRLF）", (t) => {
  const before = "x\ny";
  const after = "x\nY";

  // LF 且末尾无换行：stage / discard / unstage
  const dir = makeRepo(t, { "eof.txt": before });
  fs.writeFileSync(path.join(dir, "eof.txt"), after, "utf8");

  applyToRepo(
    dir,
    "stage",
    buildPatch({
      path: "eof.txt",
      before,
      after,
      selection: { dels: [2], adds: [2] },
      action: "stage",
    }),
  );
  assert.equal(showIndex(dir, "eof.txt"), after);
  applyToRepo(
    dir,
    "unstage",
    buildPatch({
      path: "eof.txt",
      before,
      after,
      selection: { dels: [2], adds: [2] },
      action: "unstage",
    }),
  );
  assert.equal(showIndex(dir, "eof.txt"), before);
  applyToRepo(
    dir,
    "discard",
    buildPatch({
      path: "eof.txt",
      before,
      after,
      selection: { dels: [2], adds: [2] },
      action: "discard",
    }),
  );
  assert.equal(readWork(dir, "eof.txt"), before);

  // CRLF 且末尾无换行
  const crlfBefore = "x\r\ny";
  const crlfAfter = "x\r\nY";
  const dir2 = makeRepo(t, { "eof-crlf.txt": crlfBefore });
  fs.writeFileSync(path.join(dir2, "eof-crlf.txt"), crlfAfter, "utf8");
  applyToRepo(
    dir2,
    "stage",
    buildPatch({
      path: "eof-crlf.txt",
      before: crlfBefore,
      after: crlfAfter,
      selection: { dels: [2], adds: [2] },
      action: "stage",
    }),
  );
  assert.equal(showIndex(dir2, "eof-crlf.txt"), crlfAfter);
  applyToRepo(
    dir2,
    "discard",
    buildPatch({
      path: "eof-crlf.txt",
      before: crlfBefore,
      after: crlfAfter,
      selection: { dels: [2], adds: [2] },
      action: "discard",
    }),
  );
  assert.equal(readWork(dir2, "eof-crlf.txt"), crlfBefore);
});

test("真实 git：只有一侧末尾无换行（旧文件有换行、新文件无换行）", (t) => {
  const before = "a\nb\n";
  const after = "a\nB";
  const dir = makeRepo(t, { "eof2.txt": before });
  fs.writeFileSync(path.join(dir, "eof2.txt"), after, "utf8");
  applyToRepo(
    dir,
    "stage",
    buildPatch({
      path: "eof2.txt",
      before,
      after,
      selection: { dels: [2], adds: [2] },
      action: "stage",
    }),
  );
  assert.equal(showIndex(dir, "eof2.txt"), after);
  applyToRepo(
    dir,
    "discard",
    buildPatch({
      path: "eof2.txt",
      before,
      after,
      selection: { dels: [2], adds: [2] },
      action: "discard",
    }),
  );
  assert.equal(readWork(dir, "eof2.txt"), before);

  // 旧文件无换行、新文件有换行
  const beforeNo = "a\nb";
  const afterYes = "a\nB\n";
  const dir2 = makeRepo(t, { "eof3.txt": beforeNo });
  fs.writeFileSync(path.join(dir2, "eof3.txt"), afterYes, "utf8");
  applyToRepo(
    dir2,
    "stage",
    buildPatch({
      path: "eof3.txt",
      before: beforeNo,
      after: afterYes,
      selection: { dels: [2], adds: [2] },
      action: "stage",
    }),
  );
  assert.equal(showIndex(dir2, "eof3.txt"), afterYes);
  applyToRepo(
    dir2,
    "discard",
    buildPatch({
      path: "eof3.txt",
      before: beforeNo,
      after: afterYes,
      selection: { dels: [2], adds: [2] },
      action: "discard",
    }),
  );
  assert.equal(readWork(dir2, "eof3.txt"), beforeNo);
});

test("真实 git：多块文件只暂存第二块时第一块保留在工作区差异中", (t) => {
  const beforeLines = Array.from({ length: 15 }, (_, i) => `v${i + 1}`);
  const afterLines = beforeLines.slice();
  afterLines[1] = "V2";
  afterLines[12] = "V13";
  const before = beforeLines.join("\n") + "\n";
  const after = afterLines.join("\n") + "\n";
  const dir = makeRepo(t, { "m.txt": before });
  fs.writeFileSync(path.join(dir, "m.txt"), after, "utf8");

  applyToRepo(
    dir,
    "stage",
    buildPatch({
      path: "m.txt",
      before,
      after,
      selection: { dels: [13], adds: [13] },
      action: "stage",
    }),
  );
  const expected = beforeLines.slice();
  expected[12] = "V13";
  assert.equal(showIndex(dir, "m.txt"), expected.join("\n") + "\n");
  // 工作区仍有两处改动，其中块 1 未暂存
  assert.equal(
    git(dir, ["diff", "--name-only"]).toString("utf8").trim(),
    "m.txt",
  );
  assert.equal(
    git(dir, ["diff", "--cached", "--name-only"]).toString("utf8").trim(),
    "m.txt",
  );
  const staged = showIndex(dir, "m.txt");
  assert.ok(staged.includes("v2"));
  assert.ok(!staged.includes("V2"));
  assert.ok(staged.includes("V13"));
});
