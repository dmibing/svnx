import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Diff } from "../types";
import {
  buildInlineRows,
  buildSplitRows,
  computePlan,
  type InlineRow,
  type SplitRow,
} from "../line-diff";
import { buildPatch, type PatchSelection } from "../hunk-patch";
import type { DiffHighlighter } from "../diff-highlight";

export type PatchApplyAction = "stage" | "unstage" | "discard";

export interface LightDiffPatch {
  enabled: boolean;
  /** "working" = 索引↔工作区（VS Code 的「更改」）；"staged" = HEAD↔索引（VS Code 的「暂存的更改」） */
  mode: "working" | "staged";
  busy?: boolean;
  onApply: (action: PatchApplyAction, patch: string) => Promise<void>;
}

export interface LightDiffViewProps {
  file: Diff;
  inline: boolean;
  ignoreWhitespace: boolean;
  direction: { index: number; forward: boolean };
  patch?: LightDiffPatch;
}

interface RowMark {
  dels: number[];
  adds: number[];
}

interface LineSelection {
  dels: ReadonlySet<number>;
  adds: ReadonlySet<number>;
}

const EMPTY_SELECTION: LineSelection = { dels: new Set(), adds: new Set() };
const NO_MARK: RowMark = { dels: [], adds: [] };

const ROW_HEIGHT = 21;
const GUTTER = 70;
/** 并排视图中间分隔条的宽度（像素）。 */
const SASH = 5;
/** 拖动分隔条时任一侧的最小 / 最大宽度占比，避免把某一侧拖没。 */
const MIN_RATIO = 0.15;
const MAX_RATIO = 0.85;

/**
 * 挑出可能最宽的若干行，交给隐藏的量尺行由浏览器精确量出宽度。
 * 评分把制表符按 8 列、全角字符按 2 列估算，只用于筛选候选行。
 */
const widestLines = (lines: string[], count = 24) => {
  const scored: { line: string; score: number }[] = [];
  for (const line of lines) {
    let score = 0;
    for (const character of line) {
      const code = character.codePointAt(0) ?? 0;
      score += character === "\t" ? 8 : code > 0x2e7f ? 2 : 1;
    }
    if (score) scored.push({ line, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, count).map((item) => item.line);
};

const ACTION_LABELS: Record<PatchApplyAction, [string, string]> = {
  stage: ["暂存", "暂存所选行"],
  discard: ["还原", "还原所选行"],
  unstage: ["取消暂存", "取消暂存所选行"],
};

export default function LightDiffView({
  file,
  inline,
  ignoreWhitespace,
  direction,
  patch,
}: LightDiffViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const panesRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const [viewport, setViewport] = useState(0);
  const [charWidth, setCharWidth] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [ratio, setRatio] = useState(0.5);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const [highlighter, setHighlighter] = useState<DiffHighlighter | null>(null);
  useEffect(() => {
    let cancelled = false;
    setHighlighter(null);
    void import("../diff-highlight")
      .then((mod) =>
        mod.createDiffHighlighter(file.path, file.before, file.after),
      )
      .then((created) => {
        if (!cancelled) setHighlighter(created);
      })
      .catch(() => {
        if (!cancelled) setHighlighter(null);
      });
    return () => {
      cancelled = true;
    };
  }, [file.path, file.before, file.after]);
  const patchEnabled = Boolean(patch?.enabled);
  const patchMode = patch?.mode;
  const [selection, setSelection] = useState<LineSelection>(EMPTY_SELECTION);
  const anchorRef = useRef<number | null>(null);
  const plan = useMemo(
    () => computePlan(file.before, file.after, ignoreWhitespace),
    [file.before, file.after, ignoreWhitespace],
  );
  const built = useMemo(
    () => (inline ? buildInlineRows(plan) : buildSplitRows(plan)),
    [plan, inline],
  );
  const rows = built.rows;
  const blockStarts = built.blocks;
  const sizerLines = useMemo(
    () => ({
      old: widestLines(plan.oldLines),
      new: widestLines(plan.newLines),
    }),
    [plan],
  );
  // 并排且未开启自动换行时拆成左右两栏：各自滚动条，行高固定以便严格对齐。
  const panes = !inline && !wrap;
  // 每个更改块对应的 before 删除行 / after 新增行（1 基行号）。
  const blockLines = useMemo(() => {
    const out: Array<{ dels: number[]; adds: number[] }> = [];
    if (plan.status !== "ok") return out;
    let current: { dels: number[]; adds: number[] } | null = null;
    for (const op of plan.ops) {
      if (op.type === "equal") {
        current = null;
        continue;
      }
      if (!current) {
        current = { dels: [], adds: [] };
        out.push(current);
      }
      if (op.type === "del") current.dels.push(op.oldIndex! + 1);
      else current.adds.push(op.newIndex! + 1);
    }
    return out;
  }, [plan]);
  // 每一行可被选中的变更行号；未启用补丁时为空。
  const marks = useMemo<RowMark[]>(() => {
    if (!patchEnabled) return [];
    return rows.map((row) => {
      if (inline) {
        const line = row as InlineRow;
        if (line.kind === "add") return { dels: [], adds: [line.number] };
        if (line.kind === "del") return { dels: [line.number], adds: [] };
        return NO_MARK;
      }
      const split = row as SplitRow;
      if (split.kind === "equal") return NO_MARK;
      return {
        dels: split.old ? [split.old.number] : [],
        adds: split.new ? [split.new.number] : [],
      };
    });
  }, [rows, inline, patchEnabled]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () => setViewport(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [plan.status, panes]);
  useLayoutEffect(() => {
    const probe = probeRef.current;
    if (!probe) return;
    const width = probe.getBoundingClientRect().width / 40;
    if (width > 0) setCharWidth(width);
  }, [plan.status, panes]);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (rightRef.current) rightRef.current.scrollTop = 0;
  }, [file.path, file.before, file.after, inline, ignoreWhitespace]);
  useEffect(() => {
    virtualizer.measure();
  }, [wrap, panes, viewport, charWidth, inline, virtualizer]);
  useEffect(() => {
    anchorRef.current = null;
    setSelection((prev) =>
      prev.dels.size || prev.adds.size ? EMPTY_SELECTION : prev,
    );
  }, [
    file.path,
    file.before,
    file.after,
    inline,
    ignoreWhitespace,
    patchMode,
    patchEnabled,
  ]);
  const lastDirection = useRef(direction.index);
  useEffect(() => {
    if (direction.index === lastDirection.current) return;
    lastDirection.current = direction.index;
    if (!direction.index || !plan.blockCount) return;
    const step = direction.index - 1;
    const target = direction.forward
      ? step % plan.blockCount
      : (plan.blockCount - 1 - (step % plan.blockCount) + plan.blockCount) %
        plan.blockCount;
    const rowIndex = blockStarts[target];
    if (rowIndex !== undefined)
      virtualizer.scrollToIndex(rowIndex, { align: "center" });
  }, [direction, blockStarts, plan.blockCount, virtualizer]);
  if (plan.status === "too-large")
    return (
      <div className="light-diff">
        <div className="light-diff-fallback" role="status">
          <strong>文件较大，请打开编辑器或使用外部工具查看</strong>
          <span>
            轻量差异视图仅在文件不超过 6 万行且文本不超过 8 MB 时渲染。
          </span>
        </div>
      </div>
    );
  const hasSelection = selection.dels.size > 0 || selection.adds.size > 0;
  const markSelected = (mark: RowMark) =>
    mark.dels.some((line) => selection.dels.has(line)) ||
    mark.adds.some((line) => selection.adds.has(line));
  const clearSelection = () => {
    anchorRef.current = null;
    setSelection((prev) =>
      prev.dels.size || prev.adds.size ? EMPTY_SELECTION : prev,
    );
  };
  const toggleRow = (rowIndex: number, event: MouseEvent<HTMLDivElement>) => {
    if (!patchEnabled) return;
    const mark = marks[rowIndex];
    if (!mark || (!mark.dels.length && !mark.adds.length)) return;
    if (event.shiftKey && anchorRef.current !== null) {
      const from = Math.min(anchorRef.current, rowIndex);
      const to = Math.max(anchorRef.current, rowIndex);
      const dels = new Set<number>();
      const adds = new Set<number>();
      for (let i = from; i <= to; i++) {
        const item = marks[i];
        if (!item) continue;
        for (const line of item.dels) dels.add(line);
        for (const line of item.adds) adds.add(line);
      }
      setSelection({ dels, adds });
      return;
    }
    const dels = new Set(selection.dels);
    const adds = new Set(selection.adds);
    const allSelected =
      mark.dels.every((line) => dels.has(line)) &&
      mark.adds.every((line) => adds.has(line)) &&
      mark.dels.length + mark.adds.length > 0;
    for (const line of mark.dels) {
      if (allSelected) dels.delete(line);
      else dels.add(line);
    }
    for (const line of mark.adds) {
      if (allSelected) adds.delete(line);
      else adds.add(line);
    }
    setSelection({ dels, adds });
    anchorRef.current = rowIndex;
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !patchEnabled || !hasSelection) return;
    event.preventDefault();
    event.stopPropagation();
    clearSelection();
  };
  const applyAction = async (action: PatchApplyAction, blockIndex: number) => {
    if (!patchEnabled || !patch || patch.busy) return;
    const block = blockLines[blockIndex];
    const target: PatchSelection = hasSelection
      ? { dels: [...selection.dels], adds: [...selection.adds] }
      : { dels: block?.dels ?? [], adds: block?.adds ?? [] };
    const text = buildPatch({
      path: file.path,
      before: file.before,
      after: file.after,
      selection: target,
      action,
    });
    try {
      await patch.onApply(action, text);
    } finally {
      anchorRef.current = null;
      setSelection(EMPTY_SELECTION);
    }
  };
  // 轻量视图的语法着色：分词结果按「侧 + 行号」缓存，未就绪时退回纯文本。
  const renderText = (
    side: "old" | "new",
    cell: { number: number; text: string },
  ) => {
    const segments = highlighter?.segments(side, cell.number, cell.text);
    if (!segments) return cell.text || " ";
    return segments.map((segment, index) =>
      segment.className ? (
        <span key={index} className={segment.className}>
          {segment.text}
        </span>
      ) : (
        <Fragment key={index}>{segment.text}</Fragment>
      ),
    );
  };
  const renderActions = (blockIndex: number | undefined, rowIndex: number) => {
    if (!patchEnabled || !patch || blockIndex === undefined) return null;
    if (blockStarts[blockIndex] !== rowIndex) return null;
    const actions: PatchApplyAction[] =
      patch.mode === "working" ? ["stage", "discard"] : ["unstage"];
    return (
      <span className="light-diff-actions" role="group" aria-label="更改块操作">
        {actions.map((action) => {
          const label = ACTION_LABELS[action][hasSelection ? 1 : 0];
          return (
            <button
              key={action}
              type="button"
              className={`light-diff-action ${action}`}
              aria-label={label}
              disabled={Boolean(patch.busy)}
              onClick={(event) => {
                event.stopPropagation();
                void applyAction(action, blockIndex);
              }}
            >
              {label}
            </button>
          );
        })}
      </span>
    );
  };
  const splitCell = (split: SplitRow, side: "old" | "new") => {
    const cell = side === "old" ? split.old : split.new;
    const kind = !cell
      ? "empty"
      : split.kind === "equal"
        ? "equal"
        : side === "old"
          ? "del"
          : "add";
    return (
      <div className={`light-diff-cell ${kind}`}>
        {cell && (
          <>
            <span className="light-diff-number">{cell.number}</span>
            <span className="light-diff-text">{renderText(side, cell)}</span>
          </>
        )}
      </div>
    );
  };
  // 每一栏渲染同一批虚拟行；并排视图下左右两栏各渲染同一行的一侧。
  const renderRows = (side: "left" | "right" | "single") =>
    virtualizer.getVirtualItems().map((item) => {
      const row = rows[item.index];
      const style = {
        position: "absolute" as const,
        top: 0,
        left: 0,
        right: 0,
        minHeight: ROW_HEIGHT,
        ...(wrap ? {} : { height: ROW_HEIGHT }),
        transform: `translateY(${item.start}px)`,
      };
      const mark = patchEnabled ? marks[item.index] : undefined;
      const selectable =
        !!mark && (mark.dels.length > 0 || mark.adds.length > 0);
      const selected = !!mark && markSelected(mark);
      const onClick = selectable
        ? (event: MouseEvent<HTMLDivElement>) => toggleRow(item.index, event)
        : undefined;
      const onMouseDown = selectable
        ? (event: MouseEvent<HTMLDivElement>) => {
            if (event.shiftKey) event.preventDefault();
          }
        : undefined;
      if (inline) {
        const line = row as InlineRow;
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={virtualizer.measureElement}
            className={`light-diff-row inline ${line.kind}${selectable ? " selectable" : ""}${selected ? " selected" : ""}`}
            style={style}
            aria-selected={selectable ? selected : undefined}
            onClick={onClick}
            onMouseDown={onMouseDown}
          >
            <span className="light-diff-number">{line.number}</span>
            <span className="light-diff-sign">
              {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
            </span>
            <span className="light-diff-text">
              {renderText(line.kind === "add" ? "new" : "old", line)}
            </span>
            {renderActions(line.block, item.index)}
          </div>
        );
      }
      const split = row as SplitRow;
      if (side !== "single")
        return (
          <div
            key={item.key}
            data-index={item.index}
            ref={side === "left" ? virtualizer.measureElement : undefined}
            className={`light-diff-row split pane${selectable ? " selectable" : ""}${selected ? " selected" : ""}`}
            style={style}
            aria-selected={selectable ? selected : undefined}
            onClick={onClick}
            onMouseDown={onMouseDown}
          >
            {splitCell(split, side === "left" ? "old" : "new")}
            {side === "right" && renderActions(split.block, item.index)}
          </div>
        );
      return (
        <div
          key={item.key}
          data-index={item.index}
          ref={virtualizer.measureElement}
          className={`light-diff-row split${selectable ? " selectable" : ""}${selected ? " selected" : ""}`}
          style={{ ...style, gridTemplateColumns: columns }}
          aria-selected={selectable ? selected : undefined}
          onClick={onClick}
          onMouseDown={onMouseDown}
        >
          {splitCell(split, "old")}
          {splitCell(split, "new")}
          {renderActions(split.block, item.index)}
        </div>
      );
    });
  // 并排视图：左右两栏垂直方向保持对齐（各自滚动条），水平方向互不影响。
  const syncScroll = (source: "left" | "right") => {
    const left = scrollRef.current;
    const right = rightRef.current;
    if (!left || !right) return;
    const from = source === "left" ? left : right;
    const to = source === "left" ? right : left;
    if (Math.abs(from.scrollTop - to.scrollTop) < 1) return;
    to.scrollTop = from.scrollTop;
  };
  const clampRatio = (value: number) =>
    Math.min(MAX_RATIO, Math.max(MIN_RATIO, value));
  const ratioFromClientX = (clientX: number) => {
    const box = panesRef.current?.getBoundingClientRect();
    if (!box) return;
    const available = box.width - SASH;
    if (available <= 0) return;
    setRatio(clampRatio((clientX - box.left - SASH / 2) / available));
  };
  const sashPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    draggingRef.current = true;
    setDragging(true);
    ratioFromClientX(event.clientX);
  };
  const sashPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    ratioFromClientX(event.clientX);
  };
  const sashPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const sashKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === "ArrowLeft" ? -0.02 : event.key === "ArrowRight" ? 0.02 : 0;
    if (!step) return;
    event.preventDefault();
    setRatio((current) => clampRatio(Math.round((current + step) * 100) / 100));
  };
  const measured = viewport > 0 && charWidth > 0;
  const sideWidth = (characters: number) =>
    Math.max(
      Math.floor(viewport / 2),
      Math.min(Math.ceil(characters * charWidth) + GUTTER, viewport),
    );
  const left = measured ? sideWidth(plan.oldMax) : 0;
  const right = measured ? sideWidth(plan.newMax) : 0;
  const innerWidth = wrap
    ? "100%"
    : !measured
      ? "100%"
      : inline
        ? `${Math.max(viewport, Math.ceil(Math.max(plan.oldMax, plan.newMax) * charWidth) + GUTTER)}px`
        : `${left + right}px`;
  const columns = wrap || !measured ? "1fr 1fr" : `${left}px ${right}px`;
  // 双栏模式下的隐藏量尺：与真实行同样式，撑出每一栏的内容宽度。
  const renderSizer = (lines: string[]) => (
    <div className="light-diff-sizer" aria-hidden>
      {lines.map((line, index) => (
        <div className="light-diff-row split pane" key={index}>
          <div className="light-diff-cell equal">
            <span className="light-diff-number">{index + 1}</span>
            <span className="light-diff-text">{line}</span>
          </div>
        </div>
      ))}
    </div>
  );
  return (
    <div
      className={`light-diff${wrap ? " wrap" : ""}${hasSelection ? " has-selection" : ""}${dragging ? " dragging" : ""}`}
    >
      <div className="light-diff-summary">
        <span>
          {plan.blockCount
            ? `共 ${plan.blockCount} 处变更 · +${plan.additions} −${plan.deletions}`
            : "没有文本差异"}
        </span>
        {plan.degraded && (
          <span className="light-diff-degraded">
            变更范围过大，部分区间按整段变更显示
          </span>
        )}
        <label className="light-diff-wrap">
          <input
            type="checkbox"
            checked={wrap}
            onChange={(event) => setWrap(event.target.checked)}
          />
          自动换行
        </label>
      </div>
      {panes ? (
        <div className="light-diff-panes" ref={panesRef}>
          <div
            className="light-diff-pane left"
            ref={scrollRef}
            tabIndex={0}
            aria-label="文件差异（轻量视图）左侧"
            onKeyDown={handleKeyDown}
            onScroll={() => syncScroll("left")}
            style={{ flex: `${ratio} 1 0` }}
          >
            <span className="light-diff-probe-slot" aria-hidden>
              <span className="light-diff-probe" ref={probeRef}>
                {"0".repeat(40)}
              </span>
            </span>
            <div
              className="light-diff-inner"
              style={{
                height: virtualizer.getTotalSize(),
                width: "max-content",
                minWidth: "100%",
              }}
            >
              {renderSizer(sizerLines.old)}
              {renderRows("left")}
            </div>
          </div>
          <div
            className="light-diff-sash"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左右两侧宽度"
            aria-valuenow={Math.round(ratio * 100)}
            aria-valuemin={Math.round(MIN_RATIO * 100)}
            aria-valuemax={Math.round(MAX_RATIO * 100)}
            tabIndex={0}
            style={{ flex: `0 0 ${SASH}px` }}
            onPointerDown={sashPointerDown}
            onPointerMove={sashPointerMove}
            onPointerUp={sashPointerEnd}
            onPointerCancel={sashPointerEnd}
            onKeyDown={sashKeyDown}
          />
          <div
            className="light-diff-pane right"
            ref={rightRef}
            tabIndex={0}
            aria-label="文件差异（轻量视图）右侧"
            onKeyDown={handleKeyDown}
            onScroll={() => syncScroll("right")}
            style={{ flex: `${1 - ratio} 1 0` }}
          >
            <div
              className="light-diff-inner"
              style={{
                height: virtualizer.getTotalSize(),
                width: "max-content",
                minWidth: "100%",
              }}
            >
              {renderSizer(sizerLines.new)}
              {renderRows("right")}
            </div>
          </div>
        </div>
      ) : (
        <div
          className="light-diff-scroll"
          ref={scrollRef}
          tabIndex={0}
          aria-label="文件差异（轻量视图）"
          onKeyDown={handleKeyDown}
        >
          <span className="light-diff-probe-slot" aria-hidden>
            <span className="light-diff-probe" ref={probeRef}>
              {"0".repeat(40)}
            </span>
          </span>
          <div
            className="light-diff-inner"
            style={{
              height: virtualizer.getTotalSize(),
              width: innerWidth,
              minWidth: "100%",
            }}
          >
            {renderRows("single")}
          </div>
        </div>
      )}
    </div>
  );
}
