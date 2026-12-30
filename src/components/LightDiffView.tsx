import { useEffect, useMemo, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Diff } from "../types";

export interface LightDiffViewProps {
  file: Diff;
  inline: boolean;
  ignoreWhitespace: boolean;
  direction: { index: number; forward: boolean };
}

const MAX_LINES = 20000;
const MAX_CHARS = 2 * 1024 * 1024;
const MAX_LCS_CELLS = 4_000_000;
const ROW_HEIGHT = 21;

interface LineCell {
  number: number;
  text: string;
}
interface SplitRow {
  kind: "equal" | "change" | "add" | "del";
  old?: LineCell;
  new?: LineCell;
  block?: number;
}
interface InlineRow {
  kind: "equal" | "add" | "del";
  number: number;
  text: string;
  block?: number;
}
interface DiffResult {
  status: "ok" | "too-large";
  splitRows: SplitRow[];
  inlineRows: InlineRow[];
  splitBlocks: number[];
  inlineBlocks: number[];
  blockCount: number;
  additions: number;
  deletions: number;
  degraded: boolean;
  oldColumns: number;
  newColumns: number;
  inlineColumns: number;
}

function splitLines(text: string) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function computeDiff(
  before: string,
  after: string,
  ignoreWhitespace: boolean,
): DiffResult {
  const empty = {
    splitRows: [] as SplitRow[],
    inlineRows: [] as InlineRow[],
    splitBlocks: [] as number[],
    inlineBlocks: [] as number[],
    blockCount: 0,
    additions: 0,
    deletions: 0,
    degraded: false,
    oldColumns: 40,
    newColumns: 40,
    inlineColumns: 40,
  };
  if (before.length + after.length > MAX_CHARS)
    return { ...empty, status: "too-large" };
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  if (oldLines.length > MAX_LINES || newLines.length > MAX_LINES)
    return { ...empty, status: "too-large" };
  const oldMax = oldLines.reduce((max, line) => Math.max(max, line.length), 0);
  const newMax = newLines.reduce((max, line) => Math.max(max, line.length), 0);
  const normalize = (line: string) =>
    ignoreWhitespace ? line.replace(/^[ \t]+|[ \t]+$/g, "") : line;
  const n = oldLines.length;
  const m = newLines.length;
  const degrade = n * m > MAX_LCS_CELLS;
  let ops: { type: "equal" | "del" | "add"; oldIndex?: number; newIndex?: number }[];
  if (degrade) {
    ops = [];
    for (let i = 0; i < n; i++) ops.push({ type: "del", oldIndex: i });
    for (let j = 0; j < m; j++) ops.push({ type: "add", newIndex: j });
  } else {
    const width = m + 1;
    const dp = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (normalize(oldLines[i]) === normalize(newLines[j]))
          dp[i * width + j] = dp[(i + 1) * width + j + 1] + 1;
        else
          dp[i * width + j] = Math.max(
            dp[(i + 1) * width + j],
            dp[i * width + j + 1],
          );
      }
    }
    ops = [];
    let i = 0,
      j = 0;
    while (i < n && j < m) {
      if (normalize(oldLines[i]) === normalize(newLines[j])) {
        ops.push({ type: "equal", oldIndex: i, newIndex: j });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ type: "del", oldIndex: i });
        i++;
      } else {
        ops.push({ type: "add", newIndex: j });
        j++;
      }
    }
    while (i < n) ops.push({ type: "del", oldIndex: i++ });
    while (j < m) ops.push({ type: "add", newIndex: j++ });
  }
  const splitRows: SplitRow[] = [];
  const inlineRows: InlineRow[] = [];
  let blockCount = 0;
  let blockIndex = -1;
  let inChange = false;
  let additions = 0;
  let deletions = 0;
  let cursor = 0;
  while (cursor < ops.length) {
    const op = ops[cursor];
    if (op.type === "equal") {
      inChange = false;
      const oldCell = {
        number: op.oldIndex! + 1,
        text: oldLines[op.oldIndex!],
      };
      const newCell = {
        number: op.newIndex! + 1,
        text: newLines[op.newIndex!],
      };
      splitRows.push({ kind: "equal", old: oldCell, new: newCell });
      inlineRows.push({
        kind: "equal",
        number: oldCell.number,
        text: oldCell.text,
      });
      cursor++;
      continue;
    }
    const dels: LineCell[] = [];
    const adds: LineCell[] = [];
    while (cursor < ops.length && ops[cursor].type !== "equal") {
      const current = ops[cursor++];
      if (current.type === "del")
        dels.push({
          number: current.oldIndex! + 1,
          text: oldLines[current.oldIndex!],
        });
      else
        adds.push({
          number: current.newIndex! + 1,
          text: newLines[current.newIndex!],
        });
    }
    if (!inChange) {
      blockIndex = blockCount++;
      inChange = true;
    }
    additions += adds.length;
    deletions += dels.length;
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      splitRows.push({
        kind: dels[k] && adds[k] ? "change" : dels[k] ? "del" : "add",
        old: dels[k],
        new: adds[k],
        block: blockIndex,
      });
    }
    for (const line of dels)
      inlineRows.push({
        kind: "del",
        number: line.number,
        text: line.text,
        block: blockIndex,
      });
    for (const line of adds)
      inlineRows.push({
        kind: "add",
        number: line.number,
        text: line.text,
        block: blockIndex,
      });
  }
  const collectBlocks = (rows: { block?: number }[]) => {
    const starts: number[] = [];
    rows.forEach((row, index) => {
      if (row.block !== undefined && starts[row.block] === undefined)
        starts[row.block] = index;
    });
    return starts;
  };
  const oldColumns = Math.min(500, Math.max(24, oldMax + 8));
  const newColumns = Math.min(500, Math.max(24, newMax + 8));
  return {
    status: "ok",
    splitRows,
    inlineRows,
    splitBlocks: collectBlocks(splitRows),
    inlineBlocks: collectBlocks(inlineRows),
    blockCount,
    additions,
    deletions,
    degraded: degrade,
    oldColumns,
    newColumns,
    inlineColumns: Math.min(1000, Math.max(40, Math.max(oldMax, newMax) + 10)),
  };
}

export default function LightDiffView({
  file,
  inline,
  ignoreWhitespace,
  direction,
}: LightDiffViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const diff = useMemo(
    () => computeDiff(file.before, file.after, ignoreWhitespace),
    [file.before, file.after, ignoreWhitespace],
  );
  const rows = inline ? diff.inlineRows : diff.splitRows;
  const blockStarts = inline ? diff.inlineBlocks : diff.splitBlocks;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [file.path, file.before, file.after, inline, ignoreWhitespace]);
  const lastDirection = useRef(direction.index);
  useEffect(() => {
    if (direction.index === lastDirection.current) return;
    lastDirection.current = direction.index;
    if (!direction.index || !diff.blockCount) return;
    const step = direction.index - 1;
    const target = direction.forward
      ? step % diff.blockCount
      : (diff.blockCount - 1 - (step % diff.blockCount) + diff.blockCount) %
        diff.blockCount;
    const rowIndex = blockStarts[target];
    if (rowIndex !== undefined)
      virtualizer.scrollToIndex(rowIndex, { align: "center" });
  }, [direction, blockStarts, diff.blockCount, virtualizer]);
  if (diff.status === "too-large")
    return (
      <div className="light-diff">
        <div className="light-diff-fallback" role="status">
          <strong>文件较大，请打开编辑器或使用外部工具查看</strong>
          <span>轻量差异视图仅在文件不超过 2 万行且文本不超过 2 MB 时渲染。</span>
        </div>
      </div>
    );
  const totalColumns = inline
    ? diff.inlineColumns
    : diff.oldColumns + diff.newColumns;
  return (
    <div className="light-diff">
      <div className="light-diff-summary">
        <span>
          {diff.blockCount
            ? `共 ${diff.blockCount} 处变更 · +${diff.additions} −${diff.deletions}`
            : "没有文本差异"}
        </span>
        {diff.degraded && (
          <span className="light-diff-degraded">
            文件行数较多，已按整段变更显示
          </span>
        )}
      </div>
      <div
        className="light-diff-scroll"
        ref={scrollRef}
        tabIndex={0}
        aria-label="文件差异（轻量视图）"
      >
        <div
          className="light-diff-inner"
          style={{
            height: virtualizer.getTotalSize(),
            width: `${totalColumns}ch`,
            minWidth: "100%",
          }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            const style = {
              position: "absolute" as const,
              top: 0,
              left: 0,
              right: 0,
              height: ROW_HEIGHT,
              transform: `translateY(${item.start}px)`,
            };
            if (inline) {
              const line = row as InlineRow;
              return (
                <div
                  key={item.key}
                  className={`light-diff-row inline ${line.kind}`}
                  style={style}
                >
                  <span className="light-diff-number">{line.number}</span>
                  <span className="light-diff-sign">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                  </span>
                  <span className="light-diff-text">{line.text || " "}</span>
                </div>
              );
            }
            const split = row as SplitRow;
            return (
              <div
                key={item.key}
                className="light-diff-row split"
                style={{
                  ...style,
                  gridTemplateColumns: `${diff.oldColumns}fr ${diff.newColumns}fr`,
                }}
              >
                <div
                  className={`light-diff-cell ${split.old ? (split.kind === "equal" ? "equal" : "del") : "empty"}`}
                >
                  {split.old && (
                    <>
                      <span className="light-diff-number">
                        {split.old.number}
                      </span>
                      <span className="light-diff-text">
                        {split.old.text || " "}
                      </span>
                    </>
                  )}
                </div>
                <div
                  className={`light-diff-cell ${split.new ? (split.kind === "equal" ? "equal" : "add") : "empty"}`}
                >
                  {split.new && (
                    <>
                      <span className="light-diff-number">
                        {split.new.number}
                      </span>
                      <span className="light-diff-text">
                        {split.new.text || " "}
                      </span>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
