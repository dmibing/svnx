import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { version } from "../package.json";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  ChevronRight,
  CircleHelp,
  Clock3,
  Folder,
  FolderOpen,
  GitBranch,
  History,
  Loader2,
  Monitor,
  Moon,
  PanelBottom,
  Plus,
  Settings2,
  Sun,
  X,
  AlertTriangle,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import {
  useClient,
  bridge,
  unwrap,
  run,
  listen,
  capabilitiesFor,
} from "./client";
import type { FileEntry, Credentials } from "./types";
import { operationNames, errorHints, vcsNames } from "./i18n/zh-CN";
import FilesPanel from "./components/FilesPanel";
import DiffView from "./components/DiffView";
import HistoryFilesPanel from "./components/HistoryFilesPanel";
import StatusCat from "./components/StatusCat";
import type { HistoryComparison } from "./history-comparison";
import HistoryView from "./components/HistoryView";
import Operations, { type Execute } from "./components/Operations";
import {
  SettingsDialog,
  CheckoutDialog,
  AuthDialog,
} from "./components/ShellDialogs";
import Dialog from "./components/Dialog";
import AiDialog from "./components/AiDialog";
import CloneDialog from "./components/CloneDialog";
import { resolveThemeId, isDarkTheme } from "./themes";
import { askAi } from "./ai";
const IgnoreRulesDialog = lazy(() => import("./components/IgnoreRulesDialog"));
import { filterFiles, isVersionedChange, isCommittable } from "./file-filter";
export default function App() {
  const state = useClient(),
    {
      workspaces,
      selectedId,
      files,
      settings,
      tasks,
      engine,
      engineError,
      gitEngine,
      gitEngineError,
      memory,
      booted,
    } = state;
  const current = workspaces.find((w) => w.id === selectedId) || null,
    changes = files[selectedId] || [];
  const caps = current ? capabilitiesFor(current.vcs) : null,
    ready = current?.vcs === "git" ? !!gitEngine : !!engine;
  const [systemDark, setSystemDark] = useState(
      matchMedia("(prefers-color-scheme: dark)").matches,
    ),
    [sidebarCollapsed, setSidebarCollapsed] = useState(
      () => localStorage.getItem("revx.sidebarCollapsed") === "true",
    ),
    [view, setView] = useState<"changes" | "history">("changes"),
    [selected, setSelected] = useState<FileEntry | null>(null),
    [checked, setChecked] = useState<string[]>([]),
    [query, setQuery] = useState(""),
    [filter, setFilter] = useState("modified"),
    [menu, setMenu] = useState(false),
    [modal, setModal] = useState<{
      kind: string;
      paths: string[];
      revision?: string;
    } | null>(null),
    [comparison, setComparison] = useState<HistoryComparison | null>(null),
    [historyScope, setHistoryScope] = useState(""),
    [tasksOpen, setTasksOpen] = useState(false),
    [refreshing, setRefreshing] = useState(false),
    [error, setError] = useState<{ code?: string; message: string } | null>(
      null,
    ),
    [toast, setToast] = useState(""),
    [listWidth, setListWidth] = useState(settings.listWidth);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null),
    dragging = useRef(false),
    refreshLock = useRef(false);
  const dark = isDarkTheme(settings.theme, systemDark);
  const visibleChanges = filterFiles(changes, query, filter);
  const clean =
    !changes.some(isVersionedChange) &&
    !query &&
    ["all", "modified"].includes(filter);
  const untrackedCount = changes.filter(
    (file) => file.status === "unversioned",
  ).length;
  const visibleCount = visibleChanges.filter(isVersionedChange).length;
  const commitFiles = (
    checked.length ? changes.filter((f) => checked.includes(f.path)) : changes
  ).filter((file) => isCommittable(file, current?.vcs));
  const active = selected
    ? visibleChanges.find((f) => f.path === selected.path) ||
      (selected.status === "normal" ? selected : visibleChanges[0] || null)
    : visibleChanges[0] || null;
  const activeTasks = tasks.filter(
    (t) =>
      t.workspaceId === selectedId && ["queued", "running"].includes(t.state),
  );
  const incoming = state.incomingUpdates[selectedId];
  const updateHint = !settings.autoCheckUpdates
    ? "自动检测已关闭，可在偏好设置中开启"
    : incoming?.error
      ? `自动检测失败：${incoming.error}${incoming.checkedAt ? "；显示上次成功检测的数量" : ""}`
      : incoming?.checkedAt
        ? current?.vcs === "git"
          ? `落后远端 ${incoming.behind ?? incoming.count ?? 0} 个提交，领先 ${incoming.ahead ?? 0} 个；上次检测 ${new Date(incoming.checkedAt).toLocaleTimeString("zh-CN")}，每 ${settings.updateCheckMinutes} 分钟检测。`
          : `待更新 ${incoming.count || 0} 个路径；上次检测 ${new Date(incoming.checkedAt).toLocaleTimeString("zh-CN")}，每 ${settings.updateCheckMinutes} 分钟检测。此数量不代表所有目录基础版本已同步。`
        : "正在检测远端更新";
  const onError = useCallback((e: Error & { code?: string }) => {
    if (e.code === "CANCELLED") return;
    setError({ code: e.code, message: e.message });
  }, []);
  const notify = (text: string) => {
    setToast(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(""), 3500);
  };
  const refresh = useCallback(async () => {
    if (!selectedId || refreshLock.current || !ready) return;
    refreshLock.current = true;
    setRefreshing(true);
    try {
      await useClient.getState().refresh(selectedId);
    } catch (e) {
      onError(e as Error);
    } finally {
      refreshLock.current = false;
      setRefreshing(false);
    }
  }, [selectedId, ready, onError]);
  const execute: Execute = async (method, params = {}) => {
    const payload = { workspaceId: selectedId, ...params };
    try {
      const result = await run(method, payload);
      if (["ignore", "saveIgnoreRules"].includes(method) && selectedId) {
        await useClient.getState().refresh(selectedId, true);
        setChecked([]);
        setSelected(null);
      }
      if (method === "add" && selectedId) {
        await useClient.getState().refresh(selectedId);
        setFilter("modified");
        setQuery("");
        setChecked([]);
      }
      if (
        ![
          "status",
          "info",
          "diff",
          "tree",
          "log",
          "properties",
          "ignoreRules",
          "ignorePreview",
          "conflict",
          "backups",
          "commitPlan",
          "revertPlan",
        ].includes(method)
      ) {
        notify(`${operationNames[method] || method}完成`);
        if (
          [
            "commit",
            "revert",
            "delete",
            "untrack",
            "untrackAndIgnore",
            "move",
          ].includes(method)
        ) {
          setChecked([]);
          setSelected(null);
        }
        if (
          selectedId &&
          !["add", "ignore", "saveIgnoreRules"].includes(method)
        )
          void refresh();
      }
      return result;
    } catch (e) {
      const problem = e as Error & { code?: string };
      throw e;
    }
  };
  useEffect(() => {
    void state.initialize().catch(onError);
    if (!window.revx) return;
    return listen();
  }, []);
  useEffect(() => {
    if (booted || error) window.revx?.startupReady();
  }, [booted, error]);
  useEffect(() => {
    setSelected(null);
    setChecked([]);
    setQuery("");
    setFilter("modified");
    setComparison(null);
    setView("changes");
    setHistoryScope("");
    setError(null);
    if (selectedId) void refresh();
  }, [selectedId, engine, gitEngine]);
  useEffect(() => {
    document.documentElement.dataset.theme = resolveThemeId(
      settings.theme,
      systemDark,
    );
  }, [settings.theme, systemDark]);
  useEffect(() => {
    setListWidth(settings.listWidth);
  }, [settings.listWidth]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const change = () => setSystemDark(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (dragging.current) {
        const sidebar =
          document.querySelector(".sidebar-rail")?.getBoundingClientRect()
            .width ??
          document.querySelector(".sidebar")?.getBoundingClientRect().width ??
          216;
        setListWidth(Math.max(280, Math.min(520, e.clientX - sidebar)));
      }
    };
    const end = () => {
      if (!dragging.current) return;
      dragging.current = false;
      document.body.classList.remove("resizing");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
    };
  }, []);
  useEffect(() => {
    if (!booted || listWidth === settings.listWidth) return;
    const id = setTimeout(() => {
      void bridge()
        .settings({ listWidth })
        .then(unwrap)
        .then((settings) => useClient.getState().set({ settings }))
        .catch(onError);
    }, 400);
    return () => clearTimeout(id);
  }, [listWidth, booted]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (document.querySelector("[role=dialog]")) return;
      if (e.key === "F5") {
        e.preventDefault();
        void refresh();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        openCommit();
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        setModal({ kind: "settings", paths: [] });
      }
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  useEffect(() => {
    const close = (event: Event) =>
      document
        .querySelectorAll<HTMLDetailsElement>(".workspace-menu[open]")
        .forEach((menu) => {
          if (!menu.contains(event.target as Node)) menu.open = false;
        });
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape")
        document
          .querySelectorAll<HTMLDetailsElement>(".workspace-menu[open]")
          .forEach((menu) => {
            menu.open = false;
          });
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", key);
    };
  }, []);
  const closeModal = useCallback(() => setModal(null), []);
  useEffect(() => {
    setChecked([]);
    setSelected(null);
  }, [query, filter]);
  const openCommit = () => {
    const paths = commitFiles.map((f) => f.path);
    if (!paths.length) {
      notify("请先选择可提交的变更；未跟踪文件需先添加，冲突需先解决。");
      return;
    }
    setModal({ kind: "commit", paths });
  };
  const openWorkspace = () => {
    void bridge()
      .openWorkspace()
      .then(unwrap)
      .then((w) => {
        if (w) useClient.getState().set({ selectedId: w.id });
      })
      .catch(onError);
  };
  const action = (kind: string) => {
    if (!current) return;
    const paths = checked.length ? checked : active ? [active.path] : [];
    if (
      [
        "ignoreRules",
        "browse",
        "cleanup",
        "backups",
        "remove",
        "ai",
        "branch",
        "stash",
        "push",
      ].includes(kind)
    ) {
      setModal({ kind, paths: [] });
      return;
    }
    if (kind === "updateSelected") {
      setModal({ kind: "update", paths: paths.length ? paths : [""] });
      return;
    }
    if (kind === "reveal") {
      void bridge()
        .reveal({ workspaceId: current.id, path: paths[0] })
        .then(unwrap)
        .catch(onError);
      return;
    }
    if (kind === "history") {
      const target = active;
      if (!target) {
        notify("请先选择要查看历史的文件。");
        return;
      }
      if (
        ["unversioned", "added", "ignored"].includes(target.status) &&
        !target.copied
      ) {
        notify("该路径尚未提交到仓库，暂无历史记录。");
        return;
      }
      setHistoryScope(target.path);
      setView("history");
      setComparison(null);
      return;
    }
    if (!paths.length) {
      notify("请先选择文件或使用“浏览文件”选择目录。");
      return;
    }
    if (
      ["move", "properties", "conflict"].includes(kind) &&
      paths.length !== 1
    ) {
      notify("此操作需要只选择一个路径。");
      return;
    }
    setModal({ kind, paths });
  };
  if (!booted)
    return (
      <main className="startup-screen" role="status" aria-live="polite">
        <div className="startup-brand">
          <img src="./brand.png" alt="" />
          <span>RevX</span>
        </div>
        <p>{error ? "启动未完成" : "正在初始化工作区…"}</p>
        {error ? (
          <>
            <p role="alert">{error.message}</p>
            <button
              className="button"
              onClick={() => {
                setError(null);
                void state.initialize().catch(onError);
              }}
            >
              重试启动
            </button>
          </>
        ) : (
          <div className="startup-indicator" aria-hidden="true" />
        )}
      </main>
    );
  return (
    <div className="app-shell">
      <div className="app-body">
        {sidebarCollapsed && (
          <div className="sidebar-rail">
            <button
              className="icon-button"
              aria-label="展开导航栏"
              title="展开导航栏"
              aria-expanded={false}
              aria-controls="workspace-sidebar"
              onClick={() => {
                setSidebarCollapsed(false);
                localStorage.setItem("revx.sidebarCollapsed", "false");
              }}
            >
              <PanelLeftOpen size={17} />
            </button>
          </div>
        )}
        <aside
          id="workspace-sidebar"
          className="sidebar"
          style={sidebarCollapsed ? { display: "none" } : undefined}
        >
          <div className="sidebar-label">
            <span>工作副本</span>
            <div className="sidebar-heading-actions">
              <button
                className="icon-button"
                aria-label="收起导航栏"
                title="收起导航栏"
                aria-expanded={true}
                aria-controls="workspace-sidebar"
                onClick={() => {
                  setSidebarCollapsed(true);
                  localStorage.setItem("revx.sidebarCollapsed", "true");
                }}
              >
                <PanelLeftClose size={16} />
              </button>
              <button
                className="icon-button"
                title="打开已有项目"
                disabled={!engine && !gitEngine}
                onClick={openWorkspace}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>
          <nav className="projects">
            {workspaces.map((w) => (
              <button
                key={w.id}
                className={`project ${w.id === selectedId ? "active" : ""}`}
                onClick={() => state.set({ selectedId: w.id })}
                onContextMenu={(e) => {
                  e.preventDefault();
                  state.set({ selectedId: w.id });
                  setModal({ kind: "remove", paths: [] });
                }}
                title={w.path}
              >
                <FolderOpen size={17} />
                <span>{w.name}</span>
                <span className="vcs-badge">{vcsNames[w.vcs] || "SVN"}</span>
                <span className="count">
                  {files[w.id]
                    ? files[w.id].filter(isVersionedChange).length || (
                        <Check size={12} />
                      )
                    : "—"}
                </span>
              </button>
            ))}
          </nav>
          <button
            className="checkout-link"
            disabled={!engine && !gitEngine}
            onClick={openWorkspace}
          >
            <FolderOpen size={14} />
            打开已有项目
          </button>
          <button
            className="checkout-link"
            disabled={!gitEngine}
            onClick={() => setModal({ kind: "clone", paths: [] })}
          >
            <Plus size={14} />
            克隆 Git 仓库
          </button>
          <button
            className="checkout-link"
            disabled={!engine}
            onClick={() => setModal({ kind: "checkout", paths: [] })}
          >
            <Plus size={14} />
            检出 SVN 工作副本
          </button>
          <div className="sidebar-bottom">
            <button
              className="nav-item"
              onClick={() => setModal({ kind: "settings", paths: [] })}
            >
              <Settings2 size={16} />
              偏好设置<span className="shortcut">Ctrl ,</span>
            </button>
            <div className="sidebar-footer">
              <span className="sidebar-brand">
                <img src="./brand.png" alt="" aria-hidden="true" />
                RevX
              </span>
              <span className="sidebar-version-actions">
                <span>{version}</span>
                <button
                  className="icon-button"
                  title="使用帮助"
                  aria-label="使用帮助"
                  onClick={() => setModal({ kind: "help", paths: [] })}
                >
                  <CircleHelp size={14} />
                </button>
              </span>
            </div>
          </div>
        </aside>
        <main className="main">
          {!current ? (
            <div className="welcome">
              <img src="./brand.png" alt="RevX" />
              <h1>打开你的项目</h1>
              <p>检查变更，浏览差异，让每次提交清晰有序。</p>
              {!window.revx ? (
                <p className="inline-warning">
                  当前为浏览器预览。请使用 Electron 桌面客户端操作 SVN 或 Git。
                </p>
              ) : !engine && !gitEngine ? (
                <div className="welcome-warning">
                  <AlertTriangle size={18} />
                  <span>
                    {engineError || gitEngineError || "未检测到 SVN 或 Git"}
                  </span>
                  <button
                    className="button"
                    onClick={() => setModal({ kind: "settings", paths: [] })}
                  >
                    配置引擎
                  </button>
                </div>
              ) : (
                <div className="welcome-actions">
                  <button
                    className="button primary"
                    disabled={!booted}
                    onClick={openWorkspace}
                  >
                    <FolderOpen size={15} />
                    打开已有项目
                  </button>
                  <button
                    className="button"
                    disabled={!booted || !gitEngine}
                    onClick={() => setModal({ kind: "clone", paths: [] })}
                  >
                    <Plus size={15} />
                    克隆 Git 仓库
                  </button>
                  <button
                    className="button"
                    disabled={!booted || !engine}
                    onClick={() => setModal({ kind: "checkout", paths: [] })}
                  >
                    <Plus size={15} />
                    检出 SVN 工作副本
                  </button>
                </div>
              )}
              <small>所有版本库操作在本机执行，密码不会写入应用设置。</small>
            </div>
          ) : (
            <>
              <div className="workspace-heading">
                <div>
                  <div className="breadcrumb" title={current.name}>
                    <span>{current.name}</span>
                  </div>
                  <h1>
                    {view === "changes" ? "本地变更" : "版本历史"}
                    {current.vcs === "git" ? (
                      <span
                        className="revision"
                        title={`HEAD ${current.head || ""}${current.detached ? "（游离状态）" : ""}`}
                      >
                        {current.detached
                          ? "游离 HEAD"
                          : current.branch || "未知分支"}
                        {current.head ? ` · ${current.head.slice(0, 7)}` : ""}
                      </span>
                    ) : (
                      <span
                        className="revision"
                        title="工作副本根目录的基础版本；文件可能处于不同版本，此处不代表仓库最新版本。"
                      >
                        根目录 r{current.revision}
                      </span>
                    )}
                  </h1>
                  <div className="workspace-path" title={current.path}>
                    <Folder size={12} />
                    <span className="workspace-path-start">
                      {current.path.slice(
                        0,
                        Math.max(0, current.path.lastIndexOf("\\") + 1),
                      )}
                    </span>
                    <span className="workspace-path-end">
                      {current.path.split(/[\\/]/).at(-1)}
                    </span>
                    <button
                      className="icon-button"
                      title="复制工作副本路径"
                      aria-label="复制工作副本路径"
                      onClick={() =>
                        void bridge()
                          .copyText(current.path)
                          .then(unwrap)
                          .then(() => notify("路径已复制"))
                          .catch(onError)
                      }
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                </div>
                <div className="workspace-actions">
                  {caps?.branches && (
                    <button
                      className="button"
                      title="切换、创建、删除分支，或把分支合并到当前分支"
                      disabled={!ready}
                      onClick={() => setModal({ kind: "branch", paths: [] })}
                    >
                      <GitBranch size={15} />
                      分支
                    </button>
                  )}
                  {caps?.remote && (
                    <button
                      className="button"
                      title="推送当前分支到远端"
                      disabled={!ready}
                      onClick={() => setModal({ kind: "push", paths: [] })}
                    >
                      <ArrowUpFromLine size={15} />
                      推送
                    </button>
                  )}
                  <button
                    className="button"
                    title={updateHint}
                    disabled={!ready}
                    onClick={() => setModal({ kind: "update", paths: [""] })}
                  >
                    <ArrowDownToLine size={15} />
                    拉取
                    {settings.autoCheckUpdates &&
                      !!incoming?.count &&
                      incoming?.count !== undefined && (
                        <span
                          className="button-count incoming-count"
                          data-empty={incoming.count === 0}
                          aria-label={`${incoming.count} 个路径可更新`}
                          aria-live="polite"
                        >
                          {incoming.count > 99 ? "99+" : incoming.count}
                        </span>
                      )}
                    {settings.autoCheckUpdates && incoming?.error && (
                      <AlertTriangle size={13} aria-label="远端更新检测失败" />
                    )}
                  </button>
                  <button
                    className="button primary"
                    disabled={!ready || !commitFiles.length}
                    onClick={openCommit}
                  >
                    <ArrowUpFromLine size={15} />
                    提交
                    <span
                      className="button-count"
                      data-empty={commitFiles.length === 0}
                    >
                      {commitFiles.length}
                    </span>
                  </button>
                  <details className="workspace-menu">
                    <summary
                      className="icon-button"
                      title="更多工作副本操作"
                      aria-label="更多工作副本操作"
                    >
                      <MoreHorizontal size={16} />
                    </summary>
                    <div
                      className="dropdown workspace-dropdown"
                      role="menu"
                      aria-label="工作副本操作"
                    >
                      <button
                        role="menuitem"
                        onClick={(e) => {
                          e.currentTarget
                            .closest("details")
                            ?.removeAttribute("open");
                          setModal({ kind: "ai", paths: [] });
                        }}
                      >
                        AI 审核当前变更
                      </button>
                      {caps?.branches && (
                        <button
                          role="menuitem"
                          onClick={(e) => {
                            e.currentTarget
                              .closest("details")
                              ?.removeAttribute("open");
                            setModal({ kind: "branch", paths: [] });
                          }}
                        >
                          分支管理
                        </button>
                      )}
                      {caps?.stash && (
                        <button
                          role="menuitem"
                          onClick={(e) => {
                            e.currentTarget
                              .closest("details")
                              ?.removeAttribute("open");
                            setModal({ kind: "stash", paths: [] });
                          }}
                        >
                          暂存修改
                        </button>
                      )}
                      <button
                        role="menuitem"
                        onClick={(e) => {
                          e.currentTarget
                            .closest("details")
                            ?.removeAttribute("open");
                          setModal({ kind: "ignoreRules", paths: [] });
                        }}
                      >
                        忽略规则
                      </button>
                      <button
                        role="menuitem"
                        onClick={(e) => {
                          e.currentTarget
                            .closest("details")
                            ?.removeAttribute("open");
                          setModal({ kind: "remove", paths: [] });
                        }}
                      >
                        移除工作副本记录
                      </button>
                    </div>
                  </details>
                </div>
              </div>
              <div className="workspace-tabs">
                <button
                  aria-label="本地变更"
                  className={`tab ${view === "changes" ? "active" : ""}`}
                  onClick={() => {
                    setView("changes");
                    setComparison(null);
                  }}
                >
                  <GitBranch size={14} />
                  变更
                  <span data-empty={visibleCount === 0}>{visibleCount}</span>
                </button>
                <button
                  aria-label="版本历史"
                  className={`tab ${view === "history" ? "active" : ""}`}
                  onClick={() => {
                    setView("history");
                    setHistoryScope("");
                    setComparison(null);
                  }}
                >
                  <Clock3 size={14} />
                  历史记录
                </button>
                <div className="tabs-meta">
                  <span className="status-dot" />
                  {refreshing
                    ? "正在刷新"
                    : activeTasks.length
                      ? `${activeTasks.length} 个任务进行中`
                      : "工作副本已就绪"}
                </div>
              </div>
              {error && (
                <div className="error-banner" role="alert">
                  <AlertTriangle size={15} />
                  <div>
                    <strong>
                      {errorHints[error.code || ""] || "操作未完成"}
                    </strong>
                    <details>
                      <summary>查看详细信息</summary>
                      <pre>{error.message}</pre>
                    </details>
                  </div>
                  <button
                    className="icon-button"
                    title="关闭错误提示"
                    onClick={() => setError(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
              <div
                className="workbench"
                style={
                  { "--list-width": `${listWidth}px` } as React.CSSProperties
                }
              >
                {view === "history" && (
                  <div style={{ display: comparison ? "none" : "contents" }}>
                    <HistoryView
                      key={`${current.id}:${historyScope}`}
                      capabilities={caps!}
                      workspace={current}
                      scope={historyScope}
                      onRestore={(revision) =>
                        setModal({
                          kind: "update",
                          paths: [historyScope],
                          revision: String(revision),
                        })
                      }
                      onCompare={setComparison}
                      onError={onError}
                    />
                  </div>
                )}
                {(view !== "history" || comparison) && (
                  <>
                    <section className="change-panel">
                      {comparison ? (
                        <HistoryFilesPanel
                          comparison={comparison}
                          onSelect={setComparison}
                          onBack={() => setComparison(null)}
                        />
                      ) : (
                        <FilesPanel
                          capabilities={caps!}
                          files={changes}
                          selected={active?.path || ""}
                          checked={checked}
                          onSelect={(file) => {
                            setSelected(file);
                            setComparison(null);
                          }}
                          onCheck={setChecked}
                          query={query}
                          onQuery={setQuery}
                          filter={filter}
                          onFilter={setFilter}
                          refresh={() => void refresh()}
                          loading={refreshing}
                          onAction={action}
                          menu={menu}
                          setMenu={setMenu}
                        />
                      )}
                    </section>
                    <div
                      className="resize-handle"
                      role="separator"
                      aria-label="调整文件面板宽度"
                      aria-orientation="vertical"
                      title="拖动调整宽度，双击恢复推荐宽度（330px）"
                      onDoubleClick={() => setListWidth(330)}
                      tabIndex={0}
                      onPointerDown={() => {
                        dragging.current = true;
                        document.body.classList.add("resizing");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Home") {
                          e.preventDefault();
                          setListWidth(330);
                        }
                        if (e.key === "ArrowLeft")
                          setListWidth((w) => Math.max(280, w - 20));
                        if (e.key === "ArrowRight")
                          setListWidth((w) => Math.min(520, w + 20));
                      }}
                    />
                    <section className="diff-panel">
                      <DiffView
                        key={current.id}
                        capabilities={caps!}
                        workspace={current}
                        file={comparison ? null : active}
                        dark={dark}
                        comparison={comparison?.file ?? null}
                        onError={onError}
                        onConflict={() => action("conflict")}
                        onResolved={async () => {
                          await useClient.getState().refresh(selectedId, true);
                        }}
                        emptyState={{
                          title: clean ? "暂无待提交的变更" : "当前筛选无结果",
                          description: clean
                            ? untrackedCount
                              ? `另有 ${untrackedCount} 个未跟踪项，可切换筛选查看。`
                              : "工作副本已就绪，可以查看历史或浏览项目文件。"
                            : "调整搜索关键词或状态筛选后重试。",
                          actions: (
                            <div className="empty-actions">
                              {!clean && (
                                <button
                                  className="button"
                                  onClick={() => {
                                    setQuery("");
                                    setFilter("all");
                                  }}
                                >
                                  查看全部状态
                                </button>
                              )}
                              {untrackedCount > 0 && (
                                <button
                                  className="button"
                                  onClick={() => {
                                    setQuery("");
                                    setFilter("unversioned");
                                  }}
                                >
                                  查看未跟踪（{untrackedCount}）
                                </button>
                              )}
                              <button
                                className="button"
                                onClick={() => {
                                  setView("history");
                                  setHistoryScope("");
                                }}
                              >
                                查看历史
                              </button>
                              <button
                                className="button"
                                onClick={() => action("browse")}
                              >
                                浏览文件
                              </button>
                            </div>
                          ),
                        }}
                      />
                    </section>
                  </>
                )}
              </div>
            </>
          )}
          {tasksOpen && (
            <div className="task-panel formal-tasks">
              <div>
                <strong>任务记录（最近 100 项）</strong>
                <button
                  className="icon-button"
                  title="关闭任务记录"
                  onClick={() => setTasksOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>
              <div className="task-list">
                {tasks
                  .slice()
                  .reverse()
                  .map((t) => (
                    <div className="task-row" key={t.id}>
                      <span>
                        {new Date(t.date || Date.now()).toLocaleTimeString(
                          "zh-CN",
                        )}
                      </span>
                      <strong>{operationNames[t.method] || t.method}</strong>
                      <span className={`task-state ${t.state}`}>
                        {
                          {
                            queued: "排队中",
                            running: "正在执行",
                            completed: "已完成",
                            failed: "失败",
                            cancelled: "已取消",
                          }[t.state]
                        }
                      </span>
                      {["queued", "running"].includes(t.state) && (
                        <button
                          onClick={() =>
                            void bridge()
                              .cancel(t.id)
                              .then(unwrap)
                              .catch(onError)
                          }
                        >
                          取消
                        </button>
                      )}
                      {t.error && (
                        <details>
                          <summary>详情</summary>
                          <pre>{t.error.message}</pre>
                        </details>
                      )}
                    </div>
                  ))}
                {!tasks.length && (
                  <p className="muted-caption">暂无操作记录。</p>
                )}
              </div>
            </div>
          )}
          <footer className="statusbar">
            <button onClick={() => setTasksOpen(!tasksOpen)}>
              <PanelBottom size={13} />
              任务记录<span>{tasks.length}</span>
            </button>
            {!window.revx && <span className="demo-footer">浏览器预览</span>}
            {(settings.statusCat ?? true) && (
              <StatusCat
                quiet={Boolean(
                  current && (comparison || (view === "changes" && active)),
                )}
              />
            )}
            <div className="statusbar-right">
              <span
                className="footer-engine-status"
                title={engine || engineError || "未检测到 SVN"}
              >
                <span
                  className={engine ? "status-dot" : "status-dot offline"}
                />
                SVN{" "}
                {engine
                  ? engine.match(/\d+\.\d+(?:\.\d+)?/)?.[0] || engine
                  : "未检测到"}
              </span>
              <span
                className="footer-engine-status"
                title={gitEngine || gitEngineError || "未检测到 Git"}
              >
                <span
                  className={gitEngine ? "status-dot" : "status-dot offline"}
                />
                Git{" "}
                {gitEngine
                  ? gitEngine.match(/\d+\.\d+(?:\.\d+)?/)?.[0] || gitEngine
                  : "未检测到"}
              </span>
              {memory && (
                <span
                  className="footer-engine-status footer-memory"
                  title={`后台服务内存 ${(memory.rss / 1048576).toFixed(0)} MB；堆 ${(memory.heapUsed / 1048576).toFixed(0)} MB / 上限 ${(memory.heapLimit / 1048576).toFixed(0)} MB`}
                >
                  内存 {(memory.rss / 1048576).toFixed(0)} MB
                </span>
              )}
              <button
                title="切换主题"
                onClick={() => {
                  const next = dark ? "light" : "dark";
                  void bridge()
                    .settings({ theme: next })
                    .then(unwrap)
                    .then((settings) => state.set({ settings }))
                    .catch(onError);
                }}
              >
                {dark ? <Moon size={13} /> : <Sun size={13} />}
                <span>
                  {settings.theme === "system"
                    ? "跟随系统"
                    : dark
                      ? "深色"
                      : "浅色"}
                </span>
              </button>
            </div>
          </footer>
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <Check size={15} />
          {toast}
          <button
            className="icon-button"
            title="关闭提示"
            onClick={() => setToast("")}
          >
            <X size={13} />
          </button>
        </div>
      )}
      {modal?.kind === "settings" && (
        <SettingsDialog
          onClose={closeModal}
          onError={onError}
          onBackups={() => {
            if (!current) {
              notify("请先打开工作副本");
              return;
            }
            setModal({ kind: "backups", paths: [] });
          }}
        />
      )}
      {modal?.kind === "ignoreRules" && current && (
        <Suspense
          fallback={
            <Dialog title="忽略规则" onClose={closeModal}>
              <p className="modal-caption">正在加载编辑器…</p>
            </Dialog>
          }
        >
          <IgnoreRulesDialog
            capabilities={caps!}
            dark={dark}
            workspacePath={current.path}
            execute={execute}
            onClose={closeModal}
          />
        </Suspense>
      )}
      {modal?.kind === "checkout" && (
        <CheckoutDialog
          execute={execute}
          onClose={closeModal}
          onError={onError}
        />
      )}
      {modal?.kind === "help" && (
        <Dialog title="关于 RevX" onClose={closeModal}>
          <div className="help-brand">
            <img src="./brand.png" alt="RevX" className="app-icon" />
            <strong>revx</strong>
            <span>{version}</span>
          </div>
          <p className="modal-caption">
            Windows 优先的 SVN 与 Git
            客户端。支持本地变更、提交、更新、历史、差异、分支、暂存和冲突处理，并可选用 AI 生成提交说明与审核变更。
          </p>
          <div className="help-shortcuts">
            <span>
              刷新状态<kbd>F5</kbd>
            </span>
            <span>
              提交变更<kbd>Ctrl + Enter</kbd>
            </span>
            <span>
              偏好设置<kbd>Ctrl + ,</kbd>
            </span>
            <span>
              关闭弹窗<kbd>Esc</kbd>
            </span>
          </div>
          <p className="modal-note">
            项目记录可移除，本地目录不会删除。Git 模式支持分支与合并；SVN 模式暂不提供分支、标签和合并。
          </p>
          <footer>
            <button className="button primary" onClick={closeModal}>
              关闭
            </button>
          </footer>
        </Dialog>
      )}
      {modal?.kind === "ai" && current && (
        <AiDialog
          workspaceId={current.id}
          workspaceName={current.name}
          onClose={closeModal}
        />
      )}
      {modal?.kind === "clone" && (
        <CloneDialog
          execute={execute}
          onClose={closeModal}
          onError={onError}
        />
      )}
      {modal &&
        current &&
        !["settings", "checkout", "help", "ignoreRules", "ai", "clone"].includes(
          modal.kind,
        ) && (
          <Operations
            key={`${current.id}:${modal.kind}:${modal.paths.join()}`}
            kind={modal.kind}
            initialRevision={modal.revision}
            workspace={current}
            capabilities={caps!}
            paths={modal.paths}
            execute={execute}
            onGenerateMessage={async () =>
              (
                await askAi("commitMessage", current.id, {
                  paths: modal.paths,
                })
              ).text
            }
            onClose={closeModal}
            onError={onError}
            onSelect={(f) => {
              setSelected(f);
              setChecked([f.path]);
              setView("changes");
              setComparison(null);
            }}
          />
        )}
      {state.challenges[0] && (
        <AuthDialog
          key={state.challenges[0].id}
          certificate={state.challenges[0].code === "CERTIFICATE"}
          details={state.challenges[0].message}
          onClose={state.challenges[0].cancel}
          onSubmit={async (credentials) => {
            try {
              await state.challenges[0].retry(credentials);
            } catch (e) {
              onError(e as Error);
              throw e;
            }
          }}
        />
      )}
    </div>
  );
}
