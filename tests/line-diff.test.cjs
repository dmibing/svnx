const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  computePlan,
  buildSplitRows,
  buildInlineRows,
  splitLines,
  MAX_LINES,
} = require("../src/line-diff.ts");

// Replays the edit script and checks that it rebuilds both sides exactly.
function verify(plan, { ignoreWhitespace = false } = {}) {
  const key = (line) =>
    ignoreWhitespace ? line.replace(/^[ \t]+|[ \t]+$/g, "") : line;
  let oldCursor = 0;
  let newCursor = 0;
  for (const op of plan.ops) {
    if (op.type === "equal") {
      assert.equal(op.oldIndex, oldCursor);
      assert.equal(op.newIndex, newCursor);
      assert.equal(key(plan.oldLines[oldCursor]), key(plan.newLines[newCursor]));
      oldCursor++;
      newCursor++;
    } else if (op.type === "del") {
      assert.equal(op.oldIndex, oldCursor);
      oldCursor++;
    } else {
      assert.equal(op.newIndex, newCursor);
      newCursor++;
    }
  }
  assert.equal(oldCursor, plan.oldLines.length);
  assert.equal(newCursor, plan.newLines.length);
}

function makeLines(count, seed = 0) {
  return Array.from(
    { length: count },
    (_, index) => `line ${index} ${(index * 7919 + seed) % 1000}`,
  );
}

test("identical text reports no change", () => {
  const plan = computePlan("a\nb\nc\n", "a\nb\nc\n", false);
  assert.equal(plan.status, "ok");
  assert.equal(plan.blockCount, 0);
  assert.equal(plan.additions, 0);
  assert.equal(plan.deletions, 0);
  verify(plan);
});

test("a single edited line is one change block", () => {
  const plan = computePlan("a\nb\nc\n", "a\nB\nc\n", false);
  assert.equal(plan.blockCount, 1);
  assert.equal(plan.additions, 1);
  assert.equal(plan.deletions, 1);
  verify(plan);
  const split = buildSplitRows(plan);
  assert.equal(split.rows.length, 3);
  assert.equal(split.rows[1].kind, "change");
  assert.deepEqual(split.blocks, [1]);
  const inline = buildInlineRows(plan);
  assert.deepEqual(
    inline.rows.map((row) => row.kind),
    ["equal", "del", "add", "equal"],
  );
});

test("large files keep a real comparison instead of one replaced block", () => {
  const before = makeLines(5000);
  const after = before.slice();
  after[10] = "changed near the top";
  after.splice(2500, 0, "inserted one", "inserted two");
  after[4800] = "changed near the end";
  const plan = computePlan(before.join("\n") + "\n", after.join("\n") + "\n", false);
  assert.equal(plan.status, "ok");
  assert.equal(plan.degraded, false);
  assert.ok(plan.blockCount <= 5, `blocks=${plan.blockCount}`);
  assert.ok(plan.additions <= 6, `additions=${plan.additions}`);
  assert.ok(plan.deletions <= 4, `deletions=${plan.deletions}`);
  verify(plan);
});

test("trailing whitespace can be ignored", () => {
  const before = "alpha\nbeta  \ngamma\n";
  const after = "alpha\nbeta\ngamma\n";
  assert.equal(computePlan(before, after, false).blockCount, 1);
  const plan = computePlan(before, after, true);
  assert.equal(plan.blockCount, 0);
  verify(plan, { ignoreWhitespace: true });
});

test("random edit scripts always rebuild both sides", () => {
  let seed = 12345;
  const random = (limit) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % limit;
  };
  for (let round = 0; round < 200; round++) {
    const before = makeLines(1 + random(40), round);
    const after = before.filter(() => random(10) > 2);
    for (let index = 0; index < after.length; index++)
      if (random(6) === 0) after[index] = `edited ${index}`;
    for (let index = 0; index < 3; index++)
      after.splice(random(after.length + 1), 0, `new ${index}`);
    const plan = computePlan(before.join("\n"), after.join("\n"), false);
    assert.equal(plan.status, "ok");
    verify(plan);
  }
});

test("completely different large files fall back to replaced blocks", () => {
  const before = makeLines(30000, 1);
  const after = makeLines(30000, 500);
  const plan = computePlan(before.join("\n"), after.join("\n"), false);
  assert.equal(plan.status, "ok");
  assert.equal(plan.degraded, true);
  verify(plan);
});

test("files beyond the line limit are reported as too large", () => {
  const before = makeLines(MAX_LINES + 1).join("\n");
  const plan = computePlan(before, before, false);
  assert.equal(plan.status, "too-large");
  assert.equal(splitLines("").length, 0);
});
