import { computePlan, type Op } from "./line-diff.ts";

export interface PatchSelection {
  /** before 侧被删除行的 1 基行号 */
  dels: number[];
  /** after 侧新增行的 1 基行号 */
  adds: number[];
}

export type PatchAction = "stage" | "unstage" | "discard";

export interface BuildPatchInput {
  path: string;
  /** 完整旧文本 */
  before: string;
  /** 完整新文本 */
  after: string;
  selection: PatchSelection;
  action: PatchAction;
  /** 上下文行数，默认 3 */
  context?: number;
}

const NO_NEWLINE = "\\ No newline at end of file";

type Tag = " " | "-" | "+";

interface OpMeta {
  op: Op;
  /** 该操作在补丁正文里的行前缀；null 表示此行不参与补丁 */
  tag: Tag | null;
  line: string;
  /** 该行在补丁里的换行符；null 表示源文件末尾无换行 */
  eol: string | null;
  inOld: boolean;
  inNew: boolean;
}

/**
 * 返回每一行（与 splitLines 对齐）在原文中的换行符。
 * 最后一行没有换行时返回 null。
 */
function lineEndings(text: string, lineCount: number): (string | null)[] {
  const out: (string | null)[] = [];
  let cursor = 0;
  for (let i = 0; i < lineCount; i++) {
    const nl = text.indexOf("\n", cursor);
    if (nl === -1) {
      out.push(null);
      break;
    }
    const crlf = nl > cursor && text[nl - 1] === "\r";
    out.push(crlf ? "\r\n" : "\n");
    cursor = nl + 1;
  }
  return out;
}

function toLineSet(values: unknown, label: string): Set<number> {
  const set = new Set<number>();
  if (values === undefined || values === null) return set;
  if (!Array.isArray(values))
    throw new Error(`所选${label}行号必须是数组`);
  for (const value of values) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
      throw new Error(`所选${label}行号无效：${String(value)}`);
    set.add(value);
  }
  return set;
}

/**
 * 根据选区生成可被 `git apply --recount` 应用的统一差异补丁。
 *
 * - stage：正向应用到索引，目标当前等于 before 侧。
 * - unstage / discard：反向应用（--reverse），目标当前等于 after 侧。
 */
export function buildPatch(input: BuildPatchInput): string {
  const { path, before, after, selection, action } = input;
  if (action !== "stage" && action !== "unstage" && action !== "discard")
    throw new Error("不支持的补丁操作类型，无法生成补丁");
  if (typeof path !== "string" || !path.trim())
    throw new Error("文件路径为空，无法生成补丁");
  if (typeof before !== "string" || typeof after !== "string")
    throw new Error("缺少文件内容，无法生成补丁");
  const context = Math.max(0, Math.floor(input.context ?? 3) || 0);

  const dels = toLineSet(selection?.dels, "删除");
  const adds = toLineSet(selection?.adds, "新增");
  if (!dels.size && !adds.size)
    throw new Error("未选择任何变更行，无法生成补丁");

  const plan = computePlan(before, after, false);
  if (plan.status !== "ok")
    throw new Error("文件过大，无法生成行级补丁");
  const ops = plan.ops;
  const oldLines = plan.oldLines;
  const newLines = plan.newLines;
  const beforeEol = lineEndings(before, oldLines.length);
  const afterEol = lineEndings(after, newLines.length);

  const actualDels = new Set<number>();
  const actualAdds = new Set<number>();
  for (const op of ops) {
    if (op.type === "del") actualDels.add(op.oldIndex! + 1);
    else if (op.type === "add") actualAdds.add(op.newIndex! + 1);
  }
  for (const line of dels)
    if (!actualDels.has(line))
      throw new Error(`第 ${line} 行不是被删除的变更行，无法生成补丁`);
  for (const line of adds)
    if (!actualAdds.has(line))
      throw new Error(`第 ${line} 行不是新增的变更行，无法生成补丁`);

  const reverse = action !== "stage";
  const metas: OpMeta[] = [];
  const selectedOp: boolean[] = [];

  for (const op of ops) {
    let tag: Tag | null;
    let line: string;
    let selected = false;
    if (op.type === "equal") {
      tag = " ";
      line = oldLines[op.oldIndex!];
    } else if (op.type === "del") {
      selected = dels.has(op.oldIndex! + 1);
      tag = selected ? "-" : reverse ? null : " ";
      line = oldLines[op.oldIndex!];
    } else {
      selected = adds.has(op.newIndex! + 1);
      tag = selected ? "+" : reverse ? " " : null;
      line = newLines[op.newIndex!];
    }
    selectedOp.push(selected);
    if (tag === null) {
      metas.push({ op, tag, line, eol: null, inOld: false, inNew: false });
      continue;
    }
    // 反向补丁里，'-' 行来自 before（还原被删除行），其余行来自 after；
    // 正向补丁里，'+' 行来自 after，其余行来自 before。
    const eol = reverse
      ? tag === "-"
        ? beforeEol[op.oldIndex!]
        : afterEol[op.newIndex!]
      : tag === "+"
        ? afterEol[op.newIndex!]
        : beforeEol[op.oldIndex!];
    metas.push({
      op,
      tag,
      line,
      eol: eol ?? null,
      inOld: tag === " " || tag === "-",
      inNew: tag === " " || tag === "+",
    });
  }

  // old 侧 / new 侧累计行数，用于计算 hunk 头部的起始行号与行数。
  const oldCum = new Array<number>(ops.length + 1).fill(0);
  const newCum = new Array<number>(ops.length + 1).fill(0);
  let lastOld = -1;
  let lastNew = -1;
  for (let i = 0; i < ops.length; i++) {
    oldCum[i + 1] = oldCum[i] + (metas[i].inOld ? 1 : 0);
    newCum[i + 1] = newCum[i] + (metas[i].inNew ? 1 : 0);
    if (metas[i].inOld) lastOld = i;
    if (metas[i].inNew) lastNew = i;
  }
  const oldNoNewline = lastOld >= 0 && metas[lastOld].eol === null;
  const newNoNewline = lastNew >= 0 && metas[lastNew].eol === null;

  // 找出包含选中行的更改块（连续的非 equal 操作），再向上下各扩展最多 context 行。
  const ranges: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor < ops.length) {
    if (ops[cursor].type === "equal") {
      cursor++;
      continue;
    }
    const start = cursor;
    let picked = false;
    while (cursor < ops.length && ops[cursor].type !== "equal") {
      if (selectedOp[cursor]) picked = true;
      cursor++;
    }
    if (!picked) continue;
    ranges.push({
      start: Math.max(0, start - context),
      end: Math.min(ops.length - 1, cursor - 1 + context),
    });
  }
  if (!ranges.length)
    throw new Error("未找到包含所选行的更改块，无法生成补丁");

  const hunks: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const tail = hunks.at(-1);
    if (tail && range.start <= tail.end + 1) tail.end = Math.max(tail.end, range.end);
    else hunks.push({ ...range });
  }

  const filePath = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const out: string[] = [`--- a/${filePath}\n`, `+++ b/${filePath}\n`];
  for (const hunk of hunks) {
    const oldCount = oldCum[hunk.end + 1] - oldCum[hunk.start];
    const newCount = newCum[hunk.end + 1] - newCum[hunk.start];
    if (!oldCount && !newCount) continue;
    const oldStart = oldCount > 0 ? oldCum[hunk.start] + 1 : oldCum[hunk.start];
    const newStart = newCount > 0 ? newCum[hunk.start] + 1 : newCum[hunk.start];
    out.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n`,
    );
    for (let i = hunk.start; i <= hunk.end; i++) {
      const meta = metas[i];
      if (!meta.tag) continue;
      out.push(meta.tag + meta.line);
      out.push(meta.eol === null ? "\n" : meta.eol);
      const oldMarker = meta.inOld && i === lastOld && oldNoNewline;
      const newMarker = meta.inNew && i === lastNew && newNoNewline;
      if (oldMarker || newMarker) out.push(NO_NEWLINE + "\n");
    }
  }
  return out.join("");
}
