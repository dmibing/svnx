import { useEffect, useState, useRef, useMemo, useCallback } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Search, ChevronRight, FileCode2, ArrowLeft } from "lucide-react";
import type { Capabilities, LogEntry, Workspace } from "../types";
import { run, bridge } from "../client";
import {
  compareHistoryFile,
  revisionLabel,
  type HistoryComparison,
} from "../history-comparison";
export { revisionLabel } from "../history-comparison";
import Select from "./Select";
import Dialog from "./Dialog";
import FileIcon from "./FileIcon";
export default function HistoryView({
  workspace,
  scope,
  onCompare,
  onError,
  onRestore,
  capabilities,
}: {
  workspace: Workspace;
  scope: string;
  onCompare: (comparison: HistoryComparison) => void;
  onError: (error: Error) => void;
  onRestore: (revision: number | string) => void;
  capabilities: Capabilities;
}) {
  const git = capabilities.vcs === "git";
  const [entries, setEntries] = useState<LogEntry[]>([]),
    [selected, setSelected] = useState<LogEntry | null>(null),
    [query, setQuery] = useState(""),
    [loading, setLoading] = useState(false),
    [hasMore, setHasMore] = useState(true),
    [oldRev, setOldRev] = useState(""),
    [newRev, setNewRev] = useState("");
  const [context, setContext] = useState<{
    entry: LogEntry;
    x: number;
    y: number;
  } | null>(null);
  const [compareEntry, setCompareEntry] = useState<LogEntry | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<string | null>(null);
  const scopeKey = `${workspace.id}\0${scope}`;
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  useEffect(() => {
    if (!context) return;
    const close = () => setContext(null);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", key);
    };
  }, [context]);
  const rangeFor = (entry: LogEntry) => {
    const revision = String(entry.revision);
    return git
      ? { oldRev: `${revision}^`, newRev: revision }
      : {
          oldRev: String(Math.max(0, Number(entry.revision) - 1)),
          newRev: revision,
        };
  };
  const nextStart = (list: LogEntry[]) =>
    git
      ? list.length
      : Number(list.at(-1)?.revision ?? 0) - 1;
  const comparePrevious = (entry: LogEntry, p: LogEntry["paths"][number]) => {
    setCompareEntry(null);
    onCompare(compareHistoryFile(entry, p, capabilities));
  };
  const load = useCallback(
    async (start?: number) => {
      if (requestRef.current) return;
      const requestId = crypto.randomUUID();
      requestRef.current = requestId;
      setLoading(true);
      try {
        const next = await run<LogEntry[]>(
          "log",
          {
            workspaceId: workspace.id,
            path: scope,
            start,
            limit: 50,
          },
          { id: requestId },
        );
        if (
          currentScope.current !== scopeKey ||
          requestRef.current !== requestId
        )
          return;
        setEntries((previous) =>
          start === undefined
            ? next
            : [
                ...previous,
                ...next.filter(
                  (entry) =>
                    !previous.some((old) => old.revision === entry.revision),
                ),
              ],
        );
        if (start === undefined) {
          setSelected(next[0] || null);
          const range = next[0] ? rangeFor(next[0]) : null;
          setOldRev(range?.oldRev || "");
          setNewRev(range?.newRev || "");
        }
        setHasMore(
          next.length === 50 &&
            (git || Number(next.at(-1)?.revision || 0) > 0),
        );
      } catch (e) {
        if (
          requestRef.current === requestId &&
          (e as { code?: string }).code !== "CANCELLED"
        )
          onError(e as Error);
      } finally {
        if (requestRef.current === requestId) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [workspace.id, scope, scopeKey, onError],
  );
  useEffect(() => {
    setEntries([]);
    setSelected(null);
    setQuery("");
    setHasMore(true);
    if (listRef.current) listRef.current.scrollTop = 0;
    void load();
    return () => {
      const id = requestRef.current;
      requestRef.current = null;
      if (id)
        void bridge()
          .cancel(id)
          .catch(() => {});
    };
  }, [load]);
  const filtered = useMemo(
    () =>
      entries.filter((entry) =>
        `${entry.revision}${entry.author}${entry.message}${entry.date}`
          .toLowerCase()
          .includes(query.toLowerCase()),
      ),
    [entries, query],
  );
  const virtual = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 58,
    overscan: 6,
    getItemKey: (index) => filtered[index].revision,
  });
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query]);
  const revisionOptions = useMemo(() => {
    if (git) {
      return [
        ...new Set([
          ...entries.map((entry) => String(entry.revision)),
          ...(selected
            ? [String(selected.revision), `${selected.revision}^`]
            : []),
          ...(oldRev ? [oldRev] : []),
          ...(newRev ? [newRev] : []),
        ]),
      ].map((value) => ({
        value,
        label: revisionLabel(value, capabilities),
      }));
    }
    return [
      ...new Set([
        0,
        workspace.revision,
        ...entries.map((entry) => Number(entry.revision)),
        ...(selected
          ? [
              Math.max(0, Number(selected.revision) - 1),
              Number(selected.revision),
            ]
          : []),
      ]),
    ]
      .sort((a, b) => b - a)
      .map((revision) => ({
        value: String(revision),
        label: revisionLabel(revision, capabilities),
      }));
  }, [entries, selected, workspace.revision, git, oldRev, newRev, capabilities]);
  return (
    <>
      {context && (
        <div
          className="history-context-menu"
          role="menu"
          aria-label="历史记录操作"
          style={{ left: context.x, top: context.y }}
        >
          <button
            role="menuitem"
            onClick={() => {
              const entry = context.entry;
              setContext(null);
              onRestore(entry.revision);
            }}
          >
            还原到此版本（{revisionLabel(context.entry.revision, capabilities)}）
          </button>
          <button
            role="menuitem"
            disabled={
              !context.entry.paths.length ||
              (!git && Number(context.entry.revision) <= 0)
            }
            onClick={() => {
              const entry = context.entry;
              setContext(null);
              if (entry.paths.length === 1)
                comparePrevious(entry, entry.paths[0]);
              else setCompareEntry(entry);
            }}
          >
            与上一版本比较
          </button>
        </div>
      )}
      {compareEntry && (
        <Dialog
          title={`与上一版本比较 · ${revisionLabel(rangeFor(compareEntry).oldRev, capabilities)} → ${revisionLabel(compareEntry.revision, capabilities)}`}
          onClose={() => setCompareEntry(null)}
        >
          <p className="modal-caption">选择此提交中的路径查看差异。</p>
          {compareEntry.paths.map((p) => (
            <button
              key={p.path}
              className="historical-path"
              onClick={() => comparePrevious(compareEntry, p)}
            >
              <span>{p.path}</span>
              <span>{p.action}</span>
            </button>
          ))}
        </Dialog>
      )}
      <section className="change-panel">
        <div className="search-row">
          <div className="search-input">
            <Search size={14} />
            <input
              aria-label="搜索已加载历史"
              placeholder={
                git
                  ? "搜索已加载的说明、作者、SHA…"
                  : "搜索已加载的说明、作者、版本…"
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
        <div className="filter-row">
          <span title={scope}>{scope || "整个工作副本"}</span>
          <span>{entries.length} 条记录</span>
        </div>
        <div
          className="history-list"
          ref={listRef}
          onScroll={(event) => {
            const element = event.currentTarget;
            if (
              !query &&
              hasMore &&
              !loading &&
              entries.length &&
              element.scrollTop > 0 &&
              element.scrollHeight - element.scrollTop - element.clientHeight <
                174
            )
              void load(nextStart(entries));
          }}
        >
          <div style={{ height: virtual.getTotalSize(), position: "relative" }}>
            {virtual.getVirtualItems().map((row) => {
              const r = filtered[row.index];
              return (
                <button
                  key={r.revision}
                  style={{
                    position: "absolute",
                    top: row.start,
                    left: 0,
                    width: "100%",
                  }}
                  className={`history-row ${selected?.revision === r.revision ? "selected" : ""}`}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setSelected(r);
                    const range = rangeFor(r);
                    setOldRev(range.oldRev);
                    setNewRev(range.newRev);
                    setContext({
                      entry: r,
                      x: Math.max(
                        8,
                        Math.min(event.clientX, window.innerWidth - 240),
                      ),
                      y: Math.max(
                        8,
                        Math.min(event.clientY, window.innerHeight - 100),
                      ),
                    });
                  }}
                  onClick={() => {
                    setSelected(r);
                    const range = rangeFor(r);
                    setOldRev(range.oldRev);
                    setNewRev(range.newRev);
                  }}
                >
                  <div className="history-primary">
                    <span className="history-revision">
                      {revisionLabel(r.revision, capabilities)}
                    </span>
                    <strong title={r.message || "（无提交说明）"}>
                      {r.message || "（无提交说明）"}
                    </strong>
                  </div>
                  <div className="history-secondary">
                    <span className="history-author">
                      <span className="avatar">{r.author[0]}</span>
                      {r.author}
                    </span>
                    <small>
                      {new Date(r.date).toLocaleString("zh-CN", {
                        year: "numeric",
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </small>
                    <span className="history-path-count">
                      {r.paths.length} 个路径
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          {!entries.length && !loading && (
            <div className="empty">没有历史记录</div>
          )}
        </div>
        <div className="history-pagination">
          <button
            className="button"
            disabled={loading || !hasMore || !entries.length}
            onClick={() => void load(nextStart(entries))}
          >
            {loading
              ? "正在读取…"
              : hasMore
                ? "加载更多（50 条）"
                : "已显示全部历史"}
          </button>
        </div>
      </section>
      <section className="diff-panel">
        {selected ? (
          <div className="revision-detail">
            <div className="section-eyebrow">
              所选提交 · {revisionLabel(selected.revision, capabilities)}
            </div>
            <h2>{selected.message || "（无提交说明）"}</h2>
            <div className="revision-detail-meta">
              <span className="avatar">{selected.author[0]}</span>
              {selected.author}
              <span>{new Date(selected.date).toLocaleString("zh-CN")}</span>
              <code>{revisionLabel(selected.revision, capabilities)}</code>
            </div>
            <div className="revision-info">
              <div className="revision-compare-caption">
                <strong>比较版本</strong>
                <span>从原始版本到目标版本，选择下方文件查看差异</span>
              </div>
              <div className="revision-inputs">
                <div className="revision-choice">
                  <span>原始版本</span>
                  <Select
                    label="原始版本"
                    value={oldRev}
                    onValueChange={setOldRev}
                    options={revisionOptions}
                  />
                </div>
                <span className="revision-arrow" aria-hidden="true">
                  →
                </span>
                <div className="revision-choice">
                  <span>目标版本</span>
                  <Select
                    label="目标版本"
                    value={newRev}
                    onValueChange={setNewRev}
                    options={revisionOptions}
                  />
                </div>
              </div>
            </div>
            <h3>
              修改的路径 <span>{selected.paths.length}</span>
            </h3>
            {selected.paths.map((p) => (
              <button
                key={p.path}
                className="historical-path"
                onClick={() => {
                  const fallback = rangeFor(selected),
                    old = oldRev || fallback.oldRev,
                    next = newRev || fallback.newRev;
                  if (git) {
                    const pattern = /^(HEAD|[0-9a-fA-F]{4,40})(\^\d{0,2})?$/;
                    if (!pattern.test(old) || !pattern.test(next))
                      return onError(new Error("请选择有效的提交版本"));
                  } else if (!/^\d+$/.test(old) || !/^\d+$/.test(next)) {
                    return onError(new Error("请输入非负版本号"));
                  }
                  onCompare(
                    compareHistoryFile(selected, p, capabilities, old, next),
                  );
                }}
              >
                <FileIcon path={p.path} />
                <span>
                  {p.path}
                  {p.copyFrom && (
                    <small className="copy-history">
                      复制自 {p.copyFrom}@{p.copyRevision}
                    </small>
                  )}
                </span>
                <span className="badge modified">{p.action}</span>
                <ChevronRight size={13} />
              </button>
            ))}
            <p className="muted-caption">
              搜索只过滤当前已加载的记录。可继续加载历史；选择文件查看差异。
            </p>
          </div>
        ) : (
          <div className="empty">选择一条提交记录</div>
        )}
      </section>
    </>
  );
}
