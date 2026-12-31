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
const LANE = 10;

interface RowGraph {
  before: (string | null)[];
  after: (string | null)[];
  column: number;
  edges: { from: number; to: number }[];
  merge: boolean;
}

// Lanes follow the first parent of every commit; extra parents open or reuse a
// lane, which is what draws the branches of the graph.
function computeGraph(entries: LogEntry[]): RowGraph[] {
  const rows: RowGraph[] = [];
  let lanes: (string | null)[] = [];
  for (const entry of entries) {
    const sha = String(entry.revision);
    const before = lanes.slice();
    let column = before.indexOf(sha);
    if (column === -1) {
      column = before.length;
      before.push(sha);
    }
    const parents = (entry.parents || []).map(String);
    const after = before.slice();
    for (let index = 0; index < after.length; index++)
      if (after[index] === sha && index !== column) after[index] = null;
    after[column] = parents[0] ?? null;
    const edges: { from: number; to: number }[] = [];
    for (const parent of parents.slice(1)) {
      let target = after.indexOf(parent);
      if (target === -1) {
        target = after.length;
        after.push(parent);
      }
      edges.push({ from: column, to: target });
    }
    while (after.length && after[after.length - 1] === null) after.pop();
    rows.push({ before, after, column, edges, merge: parents.length > 1 });
    lanes = after;
  }
  return rows;
}

export default function HistoryView({
  workspace,
  scope,
  onCompare,
  onError,
  onRestore,
  onCommitAction,
  capabilities,
}: {
  workspace: Workspace;
  scope: string;
  onCompare: (comparison: HistoryComparison) => void;
  onError: (error: Error) => void;
  onRestore: (revision: number | string) => void;
  onCommitAction?: (kind: string, sha: string) => void;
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
  // 作者头像按托管平台解析；取不到时保留首字母圆圈。
  const [avatars, setAvatars] = useState<Record<string, string>>({});
  const requestedAvatars = useRef<Set<string>>(new Set());
  const avatarScope = useRef(workspace.id);
  useEffect(() => {
    avatarScope.current = workspace.id;
    requestedAvatars.current = new Set();
    setAvatars({});
  }, [workspace.id]);
  useEffect(() => {
    if (!git) return;
    const fresh = [
      ...new Set(
        entries
          .map((entry) => (entry.email || "").trim().toLowerCase())
          .filter((email) => email && !requestedAvatars.current.has(email)),
      ),
    ].slice(0, 200);
    if (!fresh.length) return;
    for (const email of fresh) requestedAvatars.current.add(email);
    const scope = workspace.id;
    void run<{ avatars: Record<string, string | null> }>("avatars", {
      workspaceId: scope,
      emails: fresh,
    })
      .then((result) => {
        if (avatarScope.current !== scope) return;
        const found = Object.entries(result.avatars || {}).filter(
          (entry): entry is [string, string] =>
            typeof entry[1] === "string" && entry[1].length > 0,
        );
        if (found.length)
          setAvatars((previous) => ({
            ...previous,
            ...Object.fromEntries(found),
          }));
      })
      .catch(() => {});
  }, [entries, git, workspace.id]);
  const renderAvatar = (entry: LogEntry) => {
    const url = entry.email
      ? avatars[entry.email.trim().toLowerCase()]
      : undefined;
    return url ? (
      <img className="avatar" src={url} alt="" />
    ) : (
      <span className="avatar">{entry.author[0]}</span>
    );
  };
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
    git ? list.length : Number(list.at(-1)?.revision ?? 0) - 1;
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
          next.length === 50 && (git || Number(next.at(-1)?.revision || 0) > 0),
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
  const graph = useMemo(
    () => (git ? computeGraph(filtered) : []),
    [git, filtered],
  );
  const laneCount = useMemo(
    () =>
      graph.reduce(
        (most, row) => Math.max(most, row.before.length, row.after.length),
        1,
      ),
    [graph],
  );
  const searchServer = async (term: string) => {
    if (!git || !term.trim()) return;
    setLoading(true);
    try {
      const next = await run<LogEntry[]>("log", {
        workspaceId: workspace.id,
        path: scope,
        limit: 50,
        search: term.trim(),
      });
      setEntries(next);
      setSelected(next[0] || null);
      setHasMore(next.length === 50);
    } catch (e) {
      onError(e as Error);
    } finally {
      setLoading(false);
    }
  };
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
  }, [
    entries,
    selected,
    workspace.revision,
    git,
    oldRev,
    newRev,
    capabilities,
  ]);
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
            还原到此版本（{revisionLabel(context.entry.revision, capabilities)}
            ）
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
          {git &&
            onCommitAction &&
            (
              [
                ["compareRefs", "与…比较"],
                ["cherryPick", "拣选提交"],
                ["revertCommit", "还原提交"],
                ["reset", "重置到此提交…"],
                ["branchFrom", "从此提交创建分支"],
                ["tagFrom", "从此提交创建标签"],
                ["checkoutRevision", "检出此提交"],
              ] as const
            ).map(([kind, text]) => (
              <button
                key={kind}
                role="menuitem"
                onClick={() => {
                  const sha = String(context.entry.revision);
                  setContext(null);
                  onCommitAction(kind, sha);
                }}
              >
                {text}
              </button>
            ))}
          {git && (
            <button
              role="menuitem"
              onClick={() => {
                const sha = String(context.entry.revision);
                setContext(null);
                void bridge()
                  .copyText(sha)
                  .catch(() => {});
              }}
            >
              复制提交 SHA
            </button>
          )}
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
                  ? "搜索说明、作者、SHA（回车搜索全部历史）"
                  : "搜索已加载的说明、作者、版本…"
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void searchServer(query);
              }}
            />
          </div>
        </div>
        <div className="filter-row">
          <span>{scope || "整个工作副本"}</span>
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
                    ...(git ? { paddingLeft: laneCount * LANE + 20 } : {}),
                  }}
                  className={`history-row${git ? " has-graph" : ""} ${
                    selected?.revision === r.revision ? "selected" : ""
                  }`}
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
                  {git && graph[row.index] && (
                    <span
                      className="history-graph"
                      style={{ width: laneCount * LANE }}
                      aria-hidden="true"
                    >
                      <svg
                        width={laneCount * LANE}
                        height="100%"
                        className="history-graph-lines"
                      >
                        {graph[row.index].before.map((lane, index) =>
                          lane === null ? null : (
                            <line
                              key={`b${index}`}
                              x1={index * LANE + LANE / 2}
                              x2={index * LANE + LANE / 2}
                              y1="0"
                              y2={
                                graph[row.index].after[index] === lane
                                  ? "100%"
                                  : "50%"
                              }
                              className={`graph-lane lane-${index % 5}`}
                              vectorEffect="non-scaling-stroke"
                            />
                          ),
                        )}
                        {graph[row.index].after.map((lane, index) =>
                          lane === null ||
                          graph[row.index].before[index] === lane ? null : (
                            <line
                              key={`a${index}`}
                              x1={index * LANE + LANE / 2}
                              x2={index * LANE + LANE / 2}
                              y1="50%"
                              y2="100%"
                              className={`graph-lane lane-${index % 5}`}
                              vectorEffect="non-scaling-stroke"
                            />
                          ),
                        )}
                        {graph[row.index].edges.map((edge) => (
                          <line
                            key={`e${edge.from}-${edge.to}`}
                            x1={edge.from * LANE + LANE / 2}
                            y1="50%"
                            x2={edge.to * LANE + LANE / 2}
                            y2="100%"
                            className={`graph-lane lane-${edge.to % 5}`}
                            vectorEffect="non-scaling-stroke"
                          />
                        ))}
                      </svg>
                      <span
                        className={`history-graph-dot${
                          graph[row.index].merge ? " merge" : ""
                        }`}
                        style={{
                          left: graph[row.index].column * LANE + LANE / 2 - 3,
                        }}
                      />
                    </span>
                  )}
                  <div className="history-primary">
                    <span className="history-revision">
                      {revisionLabel(r.revision, capabilities)}
                    </span>
                    <strong>{r.message || "（无提交说明）"}</strong>
                    {(r.refs || []).map((ref) => (
                      <span
                        key={ref}
                        className={`history-ref${
                          ref.startsWith("tag:")
                            ? " tag"
                            : ref.includes("HEAD")
                              ? " head"
                              : ""
                        }`}
                      >
                        {ref.replace(/^tag:\s*/, "")}
                      </span>
                    ))}
                  </div>
                  <div className="history-secondary">
                    <span className="history-author">
                      {renderAvatar(r)}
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
              {renderAvatar(selected)}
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
