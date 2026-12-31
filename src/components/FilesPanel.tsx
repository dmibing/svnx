import { useRef, useState, useEffect, useLayoutEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import FileIcon from "./FileIcon";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Search,
  RefreshCw,
  Filter,
  X,
  FileCode2,
  SearchX,
  RotateCcw,
  MoreHorizontal,
  Folder,
  FolderOpen,
  List,
  ListTree,
  ChevronRight,
  ChevronDown,
  ChevronsDownUp,
  ArrowUpFromLine,
  ArrowDownToLine,
  Minus,
  Plus,
  Loader2,
  Sparkles,
} from "lucide-react";
import type { Capabilities, FileEntry, Vcs } from "../types";
import { statusName, statusLetter } from "../i18n/zh-CN";
import { searchFiles, isChangeEntry } from "../file-filter";
import {
  groupChanges,
  type ChangeGroup,
  type ChangeGroupId,
} from "../change-groups";
import { buildFileTree, flattenFileTree, type FileNode } from "../file-tree";

export function Badge({
  file,
  vcs = "svn",
  showTitle = true,
}: {
  file: FileEntry;
  vcs?: Vcs;
  showTitle?: boolean;
}) {
  const status =
    file.treeConflict || file.props === "conflicted"
      ? "conflicted"
      : file.status;
  // Git draws files that are not in the index yet as added, SVN as unversioned.
  const visual =
    status === "unversioned"
      ? vcs === "git"
        ? "added"
        : "untracked"
      : status === "conflicted"
        ? "conflict"
        : status;
  return (
    <span
      className={`badge decoration-icon ${visual}`}
      aria-label={
        showTitle
          ? `${statusName(status, vcs)}${file.props === "modified" ? " · 属性已修改" : ""}${file.lock ? ` · 锁所有者 ${file.lock.owner}` : ""}${file.staged ? " · 已暂存" : ""}`
          : undefined
      }
    >
      {statusLetter(status, vcs)}
    </span>
  );
}

type PanelRow =
  | { kind: "group"; group: ChangeGroup }
  | { kind: "node"; node: FileNode; depth: number; group: ChangeGroupId };

const ROW_HEIGHT = 22;

export default function FilesPanel({
  files,
  selected,
  onSelect,
  query,
  onQuery,
  commitCount,
  commitMessage,
  onCommitMessage,
  onCommit,
  canCommit,
  onGenerateMessage,
  refresh,
  loading,
  onAction,
  onGroupAction,
  onCommitVariant,
  menu,
  setMenu,
  capabilities,
}: {
  files: FileEntry[];
  selected: string;
  onSelect: (f: FileEntry) => void;
  query: string;
  onQuery: (v: string) => void;
  commitCount: number;
  commitMessage: string;
  onCommitMessage: (v: string) => void;
  onCommit: () => void;
  canCommit: boolean;
  onGenerateMessage?: () => Promise<void>;
  refresh: () => void;
  loading: boolean;
  onAction: (action: string, target?: FileEntry) => void;
  onGroupAction?: (action: "stageAll" | "unstageAll" | "discardAll") => void;
  onCommitVariant?: (
    variant: "commit" | "amend" | "commitPush" | "commitSync",
  ) => void;
  menu: boolean;
  setMenu: (v: boolean) => void;
  capabilities: Capabilities;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  // Files sit under their folders by default; an explicit flat choice is kept.
  const [layout, setLayout] = useState(() =>
    localStorage.getItem("revx.fileLayout") === "list" ? "list" : "tree",
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [searchOpen, setSearchOpen] = useState(false);
  const [groupCollapsed, setGroupCollapsed] = useState<Set<ChangeGroupId>>(
    new Set(),
  );
  const [generatingMessage, setGeneratingMessage] = useState(false);
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 });
  const [menuPosition, setMenuPosition] = useState({ x: 0, y: 0 });
  const [commitMenu, setCommitMenu] = useState(false);
  const commitMenuRef = useRef<HTMLDivElement>(null);
  const commitTriggerRef = useRef<HTMLButtonElement>(null);
  const [commitMenuPosition, setCommitMenuPosition] = useState({ x: 0, y: 0 });
  useEffect(() => {
    if (!commitMenu) return;
    const outside = (event: Event) => {
      if (
        !commitMenuRef.current?.contains(event.target as Node) &&
        !commitTriggerRef.current?.contains(event.target as Node)
      )
        setCommitMenu(false);
    };
    const close = () => setCommitMenu(false);
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setCommitMenu(false);
      commitTriggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", key);
    };
  }, [commitMenu]);
  // The caret sits at the bottom of the sidebar, so the menu opens upwards.
  useLayoutEffect(() => {
    if (!commitMenu || !commitMenuRef.current || !commitTriggerRef.current)
      return;
    const anchor = commitTriggerRef.current.getBoundingClientRect();
    const rect = commitMenuRef.current.getBoundingClientRect();
    setCommitMenuPosition({
      x: Math.max(
        8,
        Math.min(anchor.right - rect.width, window.innerWidth - rect.width - 8),
      ),
      y: Math.max(8, anchor.top - rect.height - 4),
    });
    commitMenuRef.current
      .querySelector<HTMLButtonElement>("button")
      ?.focus({ preventScroll: true });
  }, [commitMenu]);

  useLayoutEffect(() => {
    setToolbarSlot(document.getElementById("project-entry-actions"));
  }, []);
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    setMenuPosition({
      x: Math.max(8, Math.min(menuPoint.x, window.innerWidth - rect.width - 8)),
      y: Math.max(
        8,
        Math.min(menuPoint.y, window.innerHeight - rect.height - 8),
      ),
    });
    menuRef.current
      .querySelector<HTMLButtonElement>("button")
      ?.focus({ preventScroll: true });
  }, [menu, menuPoint]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => {
      if (
        !menuRef.current?.contains(event.target as Node) &&
        !triggerRef.current?.contains(event.target as Node)
      )
        setMenu(false);
    };
    const close = () => setMenu(false);
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Tab") {
        setMenu(false);
        if (event.key === "Escape") triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", key);
    };
  }, [menu, setMenu]);
  useEffect(() => {
    setMenu(false);
    setCollapsed(new Set());
    setGroupCollapsed(new Set());
  }, [query]);
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const visible = useMemo(() => searchFiles(files, query), [files, query]);
  const groups = useMemo(
    () => groupChanges(visible, capabilities.vcs),
    [visible, capabilities.vcs],
  );
  const groupTrees = useMemo(
    () => groups.map((group) => ({ group, tree: buildFileTree(group.files) })),
    [groups],
  );
  const rows = useMemo<PanelRow[]>(() => {
    const result: PanelRow[] = [];
    for (const { group, tree } of groupTrees) {
      result.push({ kind: "group", group });
      if (groupCollapsed.has(group.id)) continue;
      if (layout === "tree") {
        for (const { node, depth } of flattenFileTree(tree, collapsed))
          result.push({ kind: "node", node, depth, group: group.id });
      } else {
        for (const file of group.files)
          result.push({
            kind: "node",
            depth: 0,
            group: group.id,
            node: { path: file.path, file, children: [], entries: [file] },
          });
      }
    }
    return result;
  }, [groupTrees, groupCollapsed, layout, collapsed]);
  const clean =
    !files.some((file) => isChangeEntry(file, capabilities.vcs)) && !query;
  const showEmpty = visible.length === 0;
  const collapseAll = () => {
    const paths: string[] = [];
    const collect = (nodes: FileNode[]) =>
      nodes.forEach((node) => {
        if (node.children.length) {
          paths.push(node.path);
          collect(node.children);
        }
      });
    groupTrees.forEach(({ tree }) => collect(tree));
    setCollapsed(new Set(paths));
  };
  const toggleDirectory = (path: string) =>
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const toggleGroupCollapsed = (id: ChangeGroupId) =>
    setGroupCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const generateMessage = async () => {
    if (!onGenerateMessage || generatingMessage) return;
    setGeneratingMessage(true);
    try {
      await onGenerateMessage();
    } finally {
      setGeneratingMessage(false);
    }
  };
  const virtual = useVirtualizer({
    count: rows.length,
    getItemKey: (index) => {
      const row = rows[index];
      return row.kind === "group"
        ? `group:${row.group.id}`
        : `${layout}:${row.group}:${row.node.path}:${
            row.node.file?.id ?? row.node.entries[0]?.id ?? ""
          }`;
    },
    getScrollElement: () => ref.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });
  // Git speaks of staging and the index, SVN of version control and locks, so
  // each mode offers only the actions that exist in it.
  const menuItems: [string, string][] =
    capabilities.vcs === "git"
      ? [
          ["add", "暂存更改"],
          ["unstage", "取消暂存"],
          ["untrack", "从版本控制移除（保留本地文件）"],
          ["untrackAndIgnore", "从版本控制移除并加入 .gitignore"],
          ["delete", "删除文件并暂存删除（保留备份）"],
          ["deleteDirect", "删除文件并暂存删除（不备份）"],
          ["move", "重命名／移动"],
          ["ignore", "加入 .gitignore"],
          ["ignoreRules", "管理 .gitignore"],
          ["history", "查看文件历史"],
          ["blame", "查看文件责备"],
          ["conflict", "解决冲突"],
          ["cleanup", "整理仓库"],
          ["reveal", "在文件管理器中显示"],
        ]
      : [
          ["add", "添加到版本控制"],
          ["untrack", "停止跟踪（保留本地文件）"],
          ["untrackAndIgnore", "停止跟踪并忽略（保留本地文件）"],
          ["delete", "删除并保留备份"],
          ["deleteDirect", "直接删除（不备份）"],
          ["move", "移动／重命名"],
          ["ignore", "忽略未跟踪文件"],
          ...(capabilities.ignoreRules
            ? ([["ignoreRules", "管理忽略规则"]] as [string, string][])
            : []),
          ...(capabilities.properties
            ? ([["properties", "查看／修改属性"]] as [string, string][])
            : []),
          ["history", "查看文件历史"],
          ["conflict", "解决冲突"],
          ...(capabilities.lock
            ? ([
                ["lock", "加锁"],
                ["unlock", "解锁"],
              ] as [string, string][])
            : []),
          ...(capabilities.partialUpdate
            ? ([["updateSelected", "更新所选路径"]] as [string, string][])
            : []),
          ...(capabilities.cleanup
            ? ([["cleanup", "清理工作副本"]] as [string, string][])
            : []),
          ["reveal", "在文件管理器中显示"],
        ];
  const revertLabel = capabilities.vcs === "git" ? "放弃更改" : "还原";
  return (
    <>
      {toolbarSlot &&
        createPortal(
          <>
            <button
              className="icon-button"
              title="筛选文件"
              aria-label="筛选文件"
              aria-pressed={searchOpen}
              onClick={() => {
                if (searchOpen) onQuery("");
                setSearchOpen(!searchOpen);
              }}
            >
              <Filter size={16} />
            </button>
            <button
              className="icon-button"
              aria-label={layout === "tree" ? "平铺显示" : "文件树显示"}
              title={
                layout === "tree"
                  ? "当前为文件树，点击改为平铺显示"
                  : "当前为平铺，点击改为文件树显示"
              }
              onClick={() => {
                const next = layout === "tree" ? "list" : "tree";
                setLayout(next);
                localStorage.setItem("revx.fileLayout", next);
              }}
            >
              {layout === "tree" ? <List size={16} /> : <ListTree size={16} />}
            </button>
            <button
              className="icon-button"
              title="折叠全部目录"
              aria-label="折叠全部目录"
              onClick={collapseAll}
            >
              <ChevronsDownUp size={16} />
            </button>
            <button
              className="icon-button"
              title="刷新状态 (F5)"
              aria-label="刷新状态 (F5)"
              onClick={refresh}
              disabled={loading}
            >
              <RefreshCw size={16} className={loading ? "spin" : ""} />
            </button>
          </>,
          toolbarSlot,
        )}
      {searchOpen && (
        <div className="file-filter-row">
          <div className="search-input">
            <Search size={14} />
            <input
              ref={searchInputRef}
              placeholder="搜索文件…"
              aria-label="搜索文件"
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onQuery("");
                  setSearchOpen(false);
                }
              }}
            />
            <button
              type="button"
              title="清除过滤"
              aria-label="清除过滤"
              className="icon-button search-clear"
              onClick={() => {
                onQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
      <div className="commit-box">
        <div className="commit-message-row">
          <textarea
            aria-label="提交说明"
            placeholder="提交说明…（Ctrl+Enter 提交）"
            rows={2}
            value={commitMessage}
            onChange={(e) => onCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (canCommit) onCommit();
              }
            }}
          />
          {onGenerateMessage && (
            <button
              type="button"
              className="icon-button commit-ai"
              title="用 AI 生成提交说明"
              aria-label="用 AI 生成提交说明"
              disabled={generatingMessage || !commitCount}
              aria-busy={generatingMessage}
              onClick={() => void generateMessage()}
            >
              {generatingMessage ? (
                <Loader2 className="spin" size={16} />
              ) : (
                <Sparkles size={16} />
              )}
            </button>
          )}
        </div>
        <div className="commit-submit-row">
          <button
            className="button primary commit-submit monaco-text-button"
            title={
              commitCount
                ? `提交全部 ${commitCount} 个可提交文件`
                : "没有可提交的变更"
            }
            disabled={!canCommit}
            onClick={onCommit}
          >
            ✓ 提交
          </button>
          {onCommitVariant && (
            <div className="menu-anchor">
              <button
                ref={commitTriggerRef}
                className="button primary commit-submit-caret monaco-text-button"
                aria-label="更多提交方式"
                aria-expanded={commitMenu}
                title="更多提交方式"
                onClick={() => setCommitMenu(!commitMenu)}
              >
                <ChevronDown size={14} />
              </button>
              {commitMenu &&
                createPortal(
                  <div
                    ref={commitMenuRef}
                    className="dropdown commit-menu"
                    role="menu"
                    aria-label="提交方式"
                    style={{
                      left: commitMenuPosition.x,
                      top: commitMenuPosition.y,
                    }}
                  >
                  {(
                    [
                      ["commit", "提交"],
                      ["amend", "提交（修补）"],
                      ["commitPush", "提交并推送"],
                      ["commitSync", "提交并同步"],
                    ] as const
                  ).map(([id, text]) => (
                    <button
                      key={id}
                      role="menuitem"
                      disabled={id !== "amend" && !canCommit}
                      onClick={() => {
                        setCommitMenu(false);
                        onCommitVariant(id);
                      }}
                    >
                      {text}
                    </button>
                  ))}
                  </div>,
                  document.body,
                )}
            </div>
          )}
        </div>
      </div>
      <div className="file-list" ref={ref}>
        {!showEmpty && (
          <div
            style={{ height: virtual.getTotalSize(), position: "relative" }}
          >
            {virtual.getVirtualItems().map((row) => {
              const item = rows[row.index];
              if (item.kind === "group") {
                const { group } = item;
                const expanded = !groupCollapsed.has(group.id);
                return (
                  <div
                    key={`group:${group.id}`}
                    className="resource-group file-group-header"
                    style={{
                      position: "absolute",
                      top: row.start,
                      width: "100%",
                      height: ROW_HEIGHT,
                    }}
                  >
                    <button
                      className="name tree-folder-label group-label"
                      aria-expanded={expanded}
                      aria-label={group.label}
                      onClick={() => toggleGroupCollapsed(group.id)}
                    >
                      {expanded ? (
                        <ChevronDown size={16} />
                      ) : (
                        <ChevronRight size={16} />
                      )}
                      <span>{group.label}</span>
                    </button>
                    <div className="actions group-actions">
                      {onGroupAction && capabilities.vcs === "git" && (
                        <>
                          {group.id === "changes" && (
                            <button
                              className="icon-button"
                              aria-label="暂存全部"
                              title="暂存全部"
                              onClick={() => onGroupAction("stageAll")}
                            >
                              <Plus size={14} />
                            </button>
                          )}
                          {group.id === "changes" && (
                            <button
                              className="icon-button"
                              aria-label="放弃全部更改"
                              title="放弃全部更改"
                              onClick={() => onGroupAction("discardAll")}
                            >
                              <RotateCcw size={14} />
                            </button>
                          )}
                          {group.id === "staged" && (
                            <button
                              className="icon-button"
                              aria-label="取消暂存全部"
                              title="取消暂存全部"
                              onClick={() => onGroupAction("unstageAll")}
                            >
                              <Minus size={14} />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                    <span className="count group-count">
                      {group.files.length}
                    </span>
                  </div>
                );
              }
              const { node, depth } = item;
              const file = node.file;
              if (layout === "tree" && node.children.length)
                return (
                  <div
                    key={`${item.group}:${node.path}`}
                    className={`file-row tree-folder ${file && selected === file.id ? "selected" : ""}`}
                    style={{
                      position: "absolute",
                      top: row.start,
                      width: "100%",
                      paddingLeft: 12 + depth * 16,
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      onSelect(file || node.entries[0]);
                      setMenuPoint({ x: event.clientX, y: event.clientY });
                      setMenu(true);
                    }}
                  >
                    <button
                      className="tree-folder-label"
                      aria-expanded={!collapsed.has(node.path)}
                      data-path={node.fullPath ?? node.path}
                      onClick={() => toggleDirectory(node.path)}
                    >
                      {!collapsed.has(node.path) ? (
                        <ChevronDown size={16} />
                      ) : (
                        <ChevronRight size={16} />
                      )}
                      {collapsed.has(node.path) ? (
                        <Folder size={16} />
                      ) : (
                        <FolderOpen size={16} />
                      )}
                      <span>{node.label ?? node.path.split("/").at(-1)}</span>
                    </button>
                    {file && (
                      <button
                        className="icon-button"
                        title="查看目录属性变更"
                        onClick={() => onSelect(file)}
                      >
                        <Badge file={file} vcs={capabilities.vcs} showTitle={false} />
                      </button>
                    )}
                  </div>
                );
              if (!file) return null;
              const actionLabel =
                capabilities.vcs === "git" ? "暂存" : "添加到版本控制";
              const stagedRow =
                capabilities.vcs === "git" && file.staged === true;
              return (
                <div
                  key={file.id}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${row.start}px)`,
                    ...(layout === "tree"
                      ? { paddingLeft: 12 + depth * 16 }
                      : {}),
                  }}
                  role="button"
                  tabIndex={0}
                  className={`file-row ${layout === "tree" ? "tree-file" : ""} ${selected === file.id ? "selected" : ""}`}
                  onClick={() => onSelect(file)}
                  onKeyDown={(e) => {
                    if (
                      e.target === e.currentTarget &&
                      (e.key === "Enter" || e.key === " ")
                    ) {
                      e.preventDefault();
                      onSelect(file);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    onSelect(file);
                    setMenuPoint({ x: e.clientX, y: e.clientY });
                    setMenu(true);
                  }}
                >
                  {file.directory ? (
                    <Folder size={16} />
                  ) : (
                    <FileIcon path={file.path} />
                  )}
                  <div
                    className="file-name"
                    data-path={file.path}
                    aria-label={
                      file.scanError ? `${file.path} · ${file.scanError}` : undefined
                    }
                  >
                    <span>
                      {file.path.split("/").at(-1) || "工作副本根目录"}
                      {file.scanError && (
                        <em className="property-indicator">读取失败</em>
                      )}
                      {file.props === "modified" && (
                        <em className="property-indicator">属性</em>
                      )}
                      {file.lock && <em className="property-indicator">锁</em>}
                    </span>
                  </div>
                  <div className="actions row-actions">
                    <button
                      className="icon-button"
                      title="打开文件"
                      aria-label="打开文件"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(file);
                      }}
                    >
                      <FileCode2 size={16} />
                    </button>
                    {!stagedRow && (
                      <button
                        className="icon-button"
                        title={revertLabel}
                        aria-label={revertLabel}
                        onClick={(e) => {
                          e.stopPropagation();
                          onAction("revert", file);
                        }}
                      >
                        <RotateCcw size={16} />
                      </button>
                    )}
                    <button
                      className="icon-button"
                      title={stagedRow ? "取消暂存" : actionLabel}
                      aria-label={stagedRow ? "取消暂存" : actionLabel}
                      onClick={(e) => {
                        e.stopPropagation();
                        onAction(stagedRow ? "unstage" : "add", file);
                      }}
                    >
                      {stagedRow ? (
                        <ArrowDownToLine size={16} />
                      ) : (
                        <ArrowUpFromLine size={16} />
                      )}
                    </button>
                  </div>
                  <Badge file={file} vcs={capabilities.vcs} showTitle={false} />
                </div>
              );
            })}
          </div>
        )}
        {showEmpty && (
          <div className="empty">
            {clean ? (
              <img src="./empty-state.png" alt="" className="empty-state-art" />
            ) : (
              <SearchX size={25} />
            )}
            <strong>{clean ? "空空如也" : "没有匹配的文件"}</strong>
            <span>
              {clean ? "没有待提交的变更，歇会儿吧。" : "调整搜索关键词后重试。"}
            </span>
            {!clean && (
              <button className="button subtle" onClick={() => onQuery("")}>
                清除搜索
              </button>
            )}
          </div>
        )}
      </div>
      <div className="file-actions">
        <button
          className="button subtle"
          disabled={!selected}
          onClick={() => onAction("revert")}
        >
          <RotateCcw size={13} />
          {revertLabel}
        </button>
        <button className="button subtle" onClick={() => onAction("browse")}>
          <Folder size={13} />
          浏览文件
        </button>
        <div className="menu-anchor">
          <button
            className="icon-button"
            title="更多文件操作"
            ref={triggerRef}
            aria-expanded={menu}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMenuPoint({ x: rect.left, y: rect.bottom + 4 });
              setMenu(!menu);
            }}
          >
            <MoreHorizontal size={17} />
          </button>
          {menu &&
            createPortal(
              <div
                ref={menuRef}
                className="dropdown file-context-menu"
                role="menu"
                aria-label="文件操作"
                style={{ left: menuPosition.x, top: menuPosition.y }}
              >
                {menuItems.map(([id, label]) => (
                  <button
                    key={id}
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      onAction(id);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>,
              document.body,
            )}
        </div>
      </div>
    </>
  );
}
