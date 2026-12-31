export interface LineCell {
  number: number;
  text: string;
}
export interface SplitRow {
  kind: "equal" | "change" | "add" | "del";
  old?: LineCell;
  new?: LineCell;
  block?: number;
}
export interface InlineRow {
  kind: "equal" | "add" | "del";
  number: number;
  text: string;
  block?: number;
}
export type OpType = "equal" | "del" | "add";
export interface Op {
  type: OpType;
  oldIndex?: number;
  newIndex?: number;
}
export interface Plan {
  status: "ok" | "too-large";
  ops: Op[];
  degraded: boolean;
  oldLines: string[];
  newLines: string[];
  oldMax: number;
  newMax: number;
  additions: number;
  deletions: number;
  blockCount: number;
}

export const MAX_LINES = 60000;
export const MAX_CHARS = 8 * 1024 * 1024;
// Myers needs O((N+M)·D) work; beyond this budget the remaining range is shown
// as one replaced block instead of freezing the window.
export const WORK_BUDGET = 40_000_000;

type Work =
  | { kind: "range"; a0: number; a1: number; b0: number; b1: number }
  | { kind: "ops"; ops: Op[] };

export function splitLines(text: string) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const maxLength = (lines: string[]) =>
  lines.reduce((max, line) => Math.max(max, line.length), 0);
const trimEnds = (line: string) => line.replace(/^[ \t]+|[ \t]+$/g, "");

// Myers' linear-space refinement: find the middle snake of a range, then
// recurse on both sides. Returns the split point, or null when the edit
// distance is too large for the work budget.
function middleSnake(
  a: string[],
  b: string[],
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  budget: { work: number },
): { x: number; y: number } | null {
  const n = a1 - a0;
  const m = b1 - b0;
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const max = Math.ceil((n + m) / 2);
  const offset = max + 1;
  const size = 2 * max + 3;
  const forward = new Int32Array(size);
  const backward = new Int32Array(size);
  for (let d = 0; d <= max; d++) {
    budget.work += 2 * (d + 1);
    if (budget.work > WORK_BUDGET) return null;
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d ||
        (k !== d && forward[offset + k - 1] < forward[offset + k + 1])
          ? forward[offset + k + 1]
          : forward[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
        budget.work++;
      }
      forward[offset + k] = x;
      if (odd) {
        const back = delta - k;
        if (
          back >= -(d - 1) &&
          back <= d - 1 &&
          x + backward[offset + back] >= n
        )
          return { x: a0 + x, y: b0 + y };
      }
    }
    for (let k = -d; k <= d; k += 2) {
      let u =
        k === -d ||
        (k !== d && backward[offset + k - 1] < backward[offset + k + 1])
          ? backward[offset + k + 1]
          : backward[offset + k - 1] + 1;
      let v = u - k;
      while (u < n && v < m && a[a1 - 1 - u] === b[b1 - 1 - v]) {
        u++;
        v++;
        budget.work++;
      }
      backward[offset + k] = u;
      if (!odd) {
        const front = delta - k;
        if (front >= -d && front <= d && forward[offset + front] + u >= n)
          return { x: a1 - u, y: b1 - v };
      }
    }
  }
  return null;
}

function diffOps(
  a: string[],
  b: string[],
  budget: { work: number },
): { ops: Op[]; degraded: boolean } {
  const out: Op[] = [];
  let degraded = false;
  const stack: Work[] = [
    { kind: "range", a0: 0, a1: a.length, b0: 0, b1: b.length },
  ];
  const flush = (tail: Op[]) => {
    tail.reverse();
    for (const op of tail) out.push(op);
  };
  const replace = (a0: number, a1: number, b0: number, b1: number) => {
    for (let i = a0; i < a1; i++) out.push({ type: "del", oldIndex: i });
    for (let j = b0; j < b1; j++) out.push({ type: "add", newIndex: j });
  };
  while (stack.length) {
    const item = stack.pop()!;
    if (item.kind === "ops") {
      for (const op of item.ops) out.push(op);
      continue;
    }
    let { a0, a1, b0, b1 } = item;
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
      out.push({ type: "equal", oldIndex: a0, newIndex: b0 });
      a0++;
      b0++;
    }
    const tail: Op[] = [];
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
      a1--;
      b1--;
      tail.push({ type: "equal", oldIndex: a1, newIndex: b1 });
    }
    if (a0 === a1 || b0 === b1) {
      replace(a0, a1, b0, b1);
      flush(tail);
      continue;
    }
    const split = middleSnake(a, b, a0, a1, b0, b1, budget);
    if (!split) {
      degraded = true;
      replace(a0, a1, b0, b1);
      flush(tail);
      continue;
    }
    tail.reverse();
    stack.push({ kind: "ops", ops: tail });
    stack.push({ kind: "range", a0: split.x, a1, b0: split.y, b1 });
    stack.push({ kind: "range", a0, a1: split.x, b0, b1: split.y });
  }
  return { ops: out, degraded };
}

export function computePlan(
  before: string,
  after: string,
  ignoreWhitespace: boolean,
): Plan {
  const empty = (status: Plan["status"]): Plan => ({
    status,
    ops: [],
    degraded: false,
    oldLines: [],
    newLines: [],
    oldMax: 0,
    newMax: 0,
    additions: 0,
    deletions: 0,
    blockCount: 0,
  });
  if (before.length + after.length > MAX_CHARS) return empty("too-large");
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  if (oldLines.length > MAX_LINES || newLines.length > MAX_LINES)
    return empty("too-large");
  const oldKeys = ignoreWhitespace ? oldLines.map(trimEnds) : oldLines;
  const newKeys = ignoreWhitespace ? newLines.map(trimEnds) : newLines;
  const { ops, degraded } = diffOps(oldKeys, newKeys, { work: 0 });
  let additions = 0;
  let deletions = 0;
  let blockCount = 0;
  let inChange = false;
  for (const op of ops) {
    if (op.type === "equal") {
      inChange = false;
      continue;
    }
    if (!inChange) {
      blockCount++;
      inChange = true;
    }
    if (op.type === "add") additions++;
    else deletions++;
  }
  return {
    status: "ok",
    ops,
    degraded,
    oldLines,
    newLines,
    oldMax: maxLength(oldLines),
    newMax: maxLength(newLines),
    additions,
    deletions,
    blockCount,
  };
}

const cell = (lines: string[], index: number): LineCell => ({
  number: index + 1,
  text: lines[index],
});

export function buildSplitRows(plan: Plan) {
  const rows: SplitRow[] = [];
  const blocks: number[] = [];
  const ops = plan.ops;
  let blockIndex = -1;
  let cursor = 0;
  while (cursor < ops.length) {
    const op = ops[cursor];
    if (op.type === "equal") {
      rows.push({
        kind: "equal",
        old: cell(plan.oldLines, op.oldIndex!),
        new: cell(plan.newLines, op.newIndex!),
      });
      cursor++;
      continue;
    }
    const dels: LineCell[] = [];
    const adds: LineCell[] = [];
    while (cursor < ops.length && ops[cursor].type !== "equal") {
      const current = ops[cursor++];
      if (current.type === "del")
        dels.push(cell(plan.oldLines, current.oldIndex!));
      else adds.push(cell(plan.newLines, current.newIndex!));
    }
    blockIndex++;
    if (blocks[blockIndex] === undefined) blocks[blockIndex] = rows.length;
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++)
      rows.push({
        kind: dels[k] && adds[k] ? "change" : dels[k] ? "del" : "add",
        old: dels[k],
        new: adds[k],
        block: blockIndex,
      });
  }
  return { rows, blocks };
}

export function buildInlineRows(plan: Plan) {
  const rows: InlineRow[] = [];
  const blocks: number[] = [];
  const ops = plan.ops;
  let blockIndex = -1;
  let cursor = 0;
  while (cursor < ops.length) {
    const op = ops[cursor];
    if (op.type === "equal") {
      rows.push({
        kind: "equal",
        number: op.oldIndex! + 1,
        text: plan.oldLines[op.oldIndex!],
      });
      cursor++;
      continue;
    }
    if (blocks[blockIndex + 1] === undefined) blocks[++blockIndex] = rows.length;
    while (cursor < ops.length && ops[cursor].type !== "equal") {
      const current = ops[cursor++];
      if (current.type === "del")
        rows.push({
          kind: "del",
          number: current.oldIndex! + 1,
          text: plan.oldLines[current.oldIndex!],
          block: blockIndex,
        });
      else
        rows.push({
          kind: "add",
          number: current.newIndex! + 1,
          text: plan.newLines[current.newIndex!],
          block: blockIndex,
        });
    }
  }
  return { rows, blocks };
}
