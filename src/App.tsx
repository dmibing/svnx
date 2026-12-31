import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { version } from "../package.json";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  Download,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Pencil,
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
import type { FileEntry, Credentials, Vcs, Workspace } from "./types";
import { operationNames, errorHints, vcsNames } from "./i18n/zh-CN";
import FilesPanel from "./components/FilesPanel";
import StatusMenu from "./components/StatusMenus";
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
import GitActions from "./components/GitActions";
import {
  TagsDialog,
  RemotesDialog,
  ReflogDialog,
  BlameView,
  SubmodulesDialog,
} from "./components/GitPanels";
import { resolveThemeId, isDarkTheme } from "./themes";
import { askAi } from "./ai";
const IgnoreRulesDialog = lazy(() => import("./components/IgnoreRulesDialog"));
import {
  searchFiles,
  isChangeEntry,
  isCommittable,
  isVersionedChange,
} from "./file-filter";

// Dialogs that belong to Git only; they never reach the shared Operations
// dialog, which speaks SVN and Git-neutral wording.
const gitActionKinds = [
  "amend",
  "commitPush",
  "commitSync",
  "reset",
  "clean",
  "discardAll",
  "cherryPick",
  "revertCommit",
  "checkoutRevision",
  "branchFrom",
  "tagFrom",
  "pushTo",
  "compareRefs",
];
const gitPanelKinds = ["tags", "remotes", "reflog", "submodules", "blame"];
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
  // One click switches the whole window between SVN and Git; nothing from the
  // other engine is listed, offered or labelled while a mode is active.
  const [mode, setModeState] = useState<Vcs | null>(() => {
    const saved = localStorage.getItem("revx.vcsMode");
    return saved === "git" || saved === "svn" ? saved : null;
  });
  const setMode = (next: Vcs) => {
    setModeState(next);
    localStorage.setItem("revx.vcsMode", next);
  };
  // Records written before Git support existed carry no engine; they are SVN.
  const vcsOf = (w: Workspace): Vcs => (w.vcs === "git" ? "git" : "svn");
  const chosen = workspaces.find((w) => w.id === selectedId) || null;
  const modeVcs: Vcs = mode ?? (chosen ? vcsOf(chosen) : "svn");
  const visibleWorkspaces = workspaces.filter((w) => vcsOf(w) === modeVcs);
  const current = visibleWorkspaces.find((w) => w.id === selectedId) || null,
    changes = current ? files[current.id] || [] : [];
  const caps = current ? capabilitiesFor(current.vcs) : null,
    ready = current?.vcs === "git" ? !!gitEngine : !!engine;
  const switchMode = (next: Vcs) => {
    if (next === modeVcs) return;
    setMode(next);
    const first = workspaces.find((w) => vcsOf(w) === next);
    state.set({ selectedId: first ? first.id : "" });
  };
  const [systemDark, setSystemDark] = useState(
      matchMedia("(prefers-color-scheme: dark)").matches,
    ),
    [sidebarCollapsed, setSidebarCollapsed] = useState(
      () => localStorage.getItem("revx.sidebarCollapsed") === "true",
    ),
    [changesExpanded, setChangesExpanded] = useState(true),
    [view, setView] = useState<"changes" | "history">("changes"),
    [selected, setSelected] = useState<FileEntry | null>(null),
    [query, setQuery] = useState(""),
    [commitMessage, setCommitMessage] = useState(""),
    [menu, setMenu] = useState(false),
    [modal, setModal] = useState<{
      kind: string;
      paths: string[];
      revision?: string;
      workspaceId?: string;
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
  const visibleChanges = searchFiles(changes, query);
  const vcs = current?.vcs;
  const clean = !changes.some((file) => isChangeEntry(file, vcs)) && !query;
  const untrackedCount = changes.filter(
    (file) => file.status === "unversioned",
  ).length;
  const visibleCount = visibleChanges.filter((file) =>
    isChangeEntry(file, vcs),
  ).length;
  // A partially staged file is listed twice (index and working tree), so
  // paths are de-duplicated before they reach a plan.
  const commitFiles = changes.filter(
    (file, index, list) =>
      isCommittable(file, current?.vcs) &&
      list.findIndex((other) => other.path === file.path) === index,
  );
  const canCommit =
    ready && commitFiles.length > 0 && commitMessage.trim().length > 0;
  // Without an explicit selection, prefer a tracked change; only fall back to
  // untracked files while searching, so a clean tree keeps its empty state.
  const fallback =
    visibleChanges.find((file) => isChangeEntry(file, vcs)) ||
    (query ? visibleChanges[0] : null) ||
    null;
  const active = selected
    ? visibleChanges.find((f) => f.id === selected.id) ||
      (selected.status === "normal" ? selected : fallback)
    : fallback;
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
  // 合并结果必须说明来源、目标与影响范围，不能只说「完成」。
  const mergeSummary = (
    params: Record<string, unknown>,
    result: unknown,
  ): string => {
    const data = result as {
      files?: unknown[];
      conflicts?: string[];
      staged?: boolean;
    } | null;
    if (!data || typeof data !== "object") return "";
    const name = String(params.name ?? "");
    const target = current?.detached
      ? "当前 HEAD"
      : current?.branch || "当前分支";
    const conflicts = data.conflicts?.length || 0;
    if (conflicts)
      return `合并 ${name} 到 ${target} 停在 ${conflicts} 个冲突文件上，需要先解决冲突`;
    const files = data.files?.length || 0;
    if (!files) return `${name} 的提交已在 ${target} 中，无需合并`;
    return `已将 ${name} 合并到 ${target}，更改 ${files} 个文件${data.staged ? "，结果已暂存" : ""}`;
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
      // 冲突流程的状态必须立刻重查，否则侧栏横幅会停留在旧状态。
      if (
        [
          "commit",
          "resolve",
          "merge",
          "mergeAbort",
          "rebase",
          "rebaseControl",
          "cherryPick",
          "cherryPickControl",
          "revertCommit",
          "revertControl",
        ].includes(method)
      )
        loadProgress();
      if (["ignore", "saveIgnoreRules"].includes(method) && selectedId) {
        await useClient.getState().refresh(selectedId, true);
        setSelected(null);
      }
      if (method === "add" && selectedId) {
        await useClient.getState().refresh(selectedId);
        setQuery("");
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
        notify(
          (method === "merge" && mergeSummary(params, result)) ||
            `${operationNames[method] || method}完成`,
        );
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
          setSelected(null);
        }
        if (method === "commit") setCommitMessage("");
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
    setQuery("");
    setCommitMessage("");
    setComparison(null);
    setView("changes");
    setChangesExpanded(true);
    setHistoryScope("");
    setError(null);
    if (selectedId) void refresh();
  }, [selectedId, engine, gitEngine]);
  // Opening, cloning or checking out a project of the other kind follows it.
  useEffect(() => {
    const picked = workspaces.find((w) => w.id === selectedId);
    if (picked && vcsOf(picked) !== modeVcs) setMode(vcsOf(picked));
  }, [selectedId, workspaces]);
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
        const left =
          document.querySelector(".sidebar")?.getBoundingClientRect().left ?? 0;
        setListWidth(Math.max(280, Math.min(520, e.clientX - left)));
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
    setSelected(null);
  }, [query]);
  const openCommit = () => {
    const paths = commitFiles.map((f) => f.path);
    if (!paths.length) {
      notify("没有可提交的变更；未跟踪文件需先添加，冲突需先解决。");
      return;
    }
    setModal({ kind: "commit", paths });
  };
  const uniquePaths = (list: FileEntry[]) => [
    ...new Set(list.map((file) => file.path)),
  ];
  // Status bar menus, as in Visual Studio: the branch picker and the network
  // operations fly up from the bottom-right corner.
  const [statusMenu, setStatusMenu] = useState<{
    kind: "branch" | "network";
    anchor: HTMLElement;
  } | null>(null);
  const [branchItems, setBranchItems] = useState<
    { name: string; current: boolean }[]
  >([]);
  const [remoteBranchItems, setRemoteBranchItems] = useState<
    { name: string }[]
  >([]);
  const [branchTab, setBranchTab] = useState<"local" | "remote">("local");
  const [branchActionMenu, setBranchActionMenu] = useState<{
    anchor: HTMLElement;
    name: string;
    remote: boolean;
    current: boolean;
  } | null>(null);
  const [branchDelete, setBranchDelete] = useState<{
    name: string;
    force: boolean;
  } | null>(null);
  // 合并与变基都要先确认，并说明将要更改的文件数。
  const [mergeConfirm, setMergeConfirm] = useState<{
    name: string;
    mode: "merge" | "rebase";
    count: number | null;
    loading: boolean;
    error: string;
  } | null>(null);
  // An unfinished merge, rebase, cherry-pick or revert stays visible above
  // the change list, so resolving a conflict leads straight to the next step.
  const [progress, setProgress] = useState<{
    rebase: { branch: string | null } | null;
    merge: { head: string } | null;
    cherryPick: { head: string } | null;
    revert: { head: string } | null;
  } | null>(null);
  const loadProgress = useCallback(() => {
    if (!selectedId || current?.vcs !== "git") {
      setProgress(null);
      return;
    }
    void run<{
      rebase: { branch: string | null } | null;
      merge: { head: string } | null;
      cherryPick: { head: string } | null;
      revert: { head: string } | null;
    }>("inProgress", { workspaceId: selectedId })
      .then((value) => setProgress(value))
      .catch(() => setProgress(null));
  }, [selectedId, current?.vcs]);
  useEffect(() => {
    loadProgress();
  }, [loadProgress, changes]);
  const progressKind = progress?.merge
    ? "合并"
    : progress?.rebase
      ? "变基"
      : progress?.cherryPick
        ? "拣选"
        : progress?.revert
          ? "还原"
          : "";
  const controlProgress = (action: "continue" | "abort" | "skip") => {
    const method = progress?.rebase
      ? "rebaseControl"
      : progress?.cherryPick
        ? "cherryPickControl"
        : "revertControl";
    void execute(method, { action }).catch(onError);
  };
  const openBranchPicker = (anchor: HTMLElement) => {
    setStatusMenu({ kind: "branch", anchor });
    setBranchTab("local");
    if (!selectedId) return;
    void run<{
      branches?: { name: string; current: boolean }[];
      remoteBranches?: { name: string }[];
    }>("branches", { workspaceId: selectedId })
      .then((result) => {
        setBranchItems(result.branches || []);
        setRemoteBranchItems(result.remoteBranches || []);
      })
      .catch(onError);
  };
  const branchMenuItems = useMemo(() => {
    const branches =
      branchTab === "remote"
        ? remoteBranchItems.map((branch) => ({
            id: `switch:${branch.name}`,
            label: branch.name,
            checked: false,
          }))
        : branchItems.map((branch) => ({
            id: `switch:${branch.name}`,
            label: branch.name,
            checked: branch.current,
          }));
    return [
      ...branches,
      { id: "manage", label: "管理分支…", separatorBefore: true },
    ];
  }, [branchItems, remoteBranchItems, branchTab]);
  const openBranchActions = (item: { id: string }, anchor: HTMLElement) => {
    if (!item.id.startsWith("switch:")) return;
    const name = item.id.slice("switch:".length);
    // 当前分支没有可对自身执行的操作。
    if (branchItems.some((branch) => branch.name === name && branch.current))
      return;
    setBranchActionMenu({
      anchor,
      name,
      remote: remoteBranchItems.some((branch) => branch.name === name),
      current: branchItems.some(
        (branch) => branch.name === name && branch.current,
      ),
    });
  };
  const branchActionItems = useMemo(() => {
    if (!branchActionMenu) return [];
    if (branchActionMenu.remote)
      return [
        { id: "checkout", label: "检出为本地分支" },
        { id: "merge", label: "合并到当前分支" },
      ];
    const items = [
      { id: "merge", label: "合并到当前分支" },
      { id: "rebase", label: "变基当前分支到此" },
    ];
    if (!branchActionMenu.current)
      items.push({ id: "delete", label: "删除分支…" });
    return items;
  }, [branchActionMenu]);
  const selectBranchAction = (id: string) => {
    const menu = branchActionMenu;
    setBranchActionMenu(null);
    setStatusMenu(null);
    if (!menu) return;
    if (id === "checkout") {
      void execute("switchBranch", { name: menu.name }).catch(onError);
      return;
    }
    if (id === "merge") {
      openMergeConfirm(menu.name, "merge");
      return;
    }
    if (id === "rebase") {
      openMergeConfirm(menu.name, "rebase");
      return;
    }
    if (id === "delete") setBranchDelete({ name: menu.name, force: false });
  };
  const openMergeConfirm = (name: string, mode: "merge" | "rebase") => {
    setMergeConfirm({ name, mode, count: null, loading: true, error: "" });
    void run<{ count: number }>("mergePreview", {
      workspaceId: selectedId,
      name,
      mode,
    })
      .then((result) =>
        setMergeConfirm((current) =>
          current && current.name === name && current.mode === mode
            ? { ...current, count: result.count, loading: false }
            : current,
        ),
      )
      .catch((e) =>
        setMergeConfirm((current) =>
          current && current.name === name && current.mode === mode
            ? { ...current, loading: false, error: (e as Error).message }
            : current,
        ),
      );
  };
  const confirmMerge = () => {
    const target = mergeConfirm;
    setMergeConfirm(null);
    if (!target) return;
    void execute(target.mode, { name: target.name }).catch(onError);
  };
  const networkMenuItems = [
    { id: "fetch", label: "提取" },
    { id: "pull", label: "拉取" },
    { id: "push", label: "推送" },
    { id: "sync", label: "同步（先拉取再推送）" },
  ];
  const selectStatusMenu = (id: string) => {
    setStatusMenu(null);
    if (id === "manage") {
      setModal({ kind: "branch", paths: [] });
      return;
    }
    if (id.startsWith("switch:")) {
      void execute("switchBranch", {
        name: id.slice("switch:".length),
      }).catch(onError);
      return;
    }
    if (id === "fetch") {
      void runQuietly("fetch");
      return;
    }
    if (id === "pull") {
      void execute("update", {
        paths: [""],
        revision: "HEAD",
        mode: "merge",
      }).catch(onError);
      return;
    }
    if (id === "push") {
      void execute("push", {}).catch(onError);
      return;
    }
    void sync();
  };
  const confirmBranchDelete = () => {
    const target = branchDelete;
    setBranchDelete(null);
    if (!target) return;
    void execute("deleteBranch", {
      name: target.name,
      ...(target.force ? { force: true } : {}),
    }).catch(onError);
  };
  const runQuietly = (method: string, params: Record<string, unknown> = {}) => {
    void execute(method, params).catch(onError);
  };
  const commitVariant = (
    variant: "commit" | "amend" | "commitPush" | "commitSync",
  ) => {
    if (variant === "commit") {
      openCommit();
      return;
    }
    if (variant === "amend") {
      setModal({ kind: "amend", paths: uniquePaths(changes) });
      return;
    }
    const paths = uniquePaths(commitFiles);
    if (!paths.length) {
      notify("没有可提交的变更；未跟踪文件需先暂存，冲突需先解决。");
      return;
    }
    setModal({ kind: variant, paths });
  };
  const groupAction = (kind: "stageAll" | "unstageAll" | "discardAll") => {
    if (kind === "stageAll") {
      const paths = uniquePaths(
        changes.filter((file) => !file.staged && isChangeEntry(file, vcs)),
      );
      if (!paths.length) return notify("没有可暂存的更改");
      runQuietly("add", { paths });
      return;
    }
    if (kind === "unstageAll") {
      const paths = uniquePaths(changes.filter((file) => file.staged === true));
      if (!paths.length) return notify("没有已暂存的更改");
      runQuietly("unstage", { paths });
      return;
    }
    const paths = uniquePaths(
      changes.filter((file) => !file.staged && isVersionedChange(file)),
    );
    if (!paths.length) return notify("没有可放弃的工作区更改");
    setModal({ kind: "discardAll", paths });
  };
  const applyPatch = useCallback(
    async (action: "stage" | "unstage" | "discard", patch: string) => {
      await run("applyPatch", {
        workspaceId: selectedId,
        patch,
        mode: action,
      });
      await useClient.getState().refresh(selectedId, true);
    },
    [selectedId],
  );
  const patchActions = useMemo(
    () =>
      current?.vcs === "git" && caps?.hunkStaging
        ? {
            enabled: true,
            mode: (active?.staged ? "staged" : "working") as
              "working" | "staged",
            busy: refreshing,
            onApply: applyPatch,
          }
        : undefined,
    [current?.vcs, caps?.hunkStaging, active?.staged, refreshing, applyPatch],
  );
  const sync = async () => {
    try {
      await execute("update", { paths: [""], revision: "HEAD", mode: "merge" });
      await execute("push", {});
    } catch (e) {
      onError(e as Error);
    }
  };
  const menuItem = (label: string, run: () => void) => (
    <button
      role="menuitem"
      onClick={(event) => {
        event.currentTarget.closest("details")?.removeAttribute("open");
        run();
      }}
    >
      {label}
    </button>
  );
  const openWorkspace = () => {
    void bridge()
      .openWorkspace()
      .then(unwrap)
      .then((w) => {
        if (!w) return;
        setMode(w.vcs === "git" ? "git" : "svn");
        useClient.getState().set({ selectedId: w.id });
      })
      .catch(onError);
  };
  const action = (kind: string, target?: FileEntry) => {
    if (!current) return;
    const subject = target || active;
    const paths = subject ? [subject.path] : [];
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
    if (kind === "blame") {
      if (!paths.length) return notify("请先选择要查看责备的文件。");
      setModal({ kind: "blame", paths });
      return;
    }
    if (kind === "history") {
      const target = subject;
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
  // A dialog may target another folder: removing it must not switch the view.
  const modalWorkspace = modal?.workspaceId
    ? workspaces.find((w) => w.id === modal.workspaceId) || null
    : null;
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
          style={
            sidebarCollapsed ? { display: "none" } : { width: `${listWidth}px` }
          }
        >
          <div className="sidebar-label">
            <span>工作副本</span>
            <div className="sidebar-heading-actions">
              <div
                className="vcs-switch"
                role="group"
                aria-label="版本控制模式"
              >
                {(["svn", "git"] as Vcs[]).map((kind) => (
                  <button
                    key={kind}
                    className={modeVcs === kind ? "active" : ""}
                    aria-pressed={modeVcs === kind}
                    title={`切换到 ${vcsNames[kind]} 模式`}
                    onClick={() => switchMode(kind)}
                  >
                    {vcsNames[kind]}
                  </button>
                ))}
              </div>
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
            </div>
          </div>
          <nav className="projects">
            {visibleWorkspaces.map((w) => (
              <Fragment key={w.id}>
                <div
                  className={`project-entry ${w.id === selectedId ? "active" : ""}`}
                >
                  <button
                    className="project-toggle"
                    aria-label={
                      w.id === selectedId
                        ? changesExpanded
                          ? "收起变更文件"
                          : "展开变更文件"
                        : `切换到 ${w.name}`
                    }
                    title={
                      w.id === selectedId
                        ? changesExpanded
                          ? "收起变更文件"
                          : "展开变更文件"
                        : `切换到 ${w.name}`
                    }
                    aria-expanded={
                      w.id === selectedId ? changesExpanded : undefined
                    }
                    aria-controls={
                      w.id === selectedId ? "sidebar-changes" : undefined
                    }
                    onClick={() => {
                      if (w.id === selectedId)
                        setChangesExpanded((value) => !value);
                      else {
                        state.set({ selectedId: w.id });
                        setChangesExpanded(true);
                      }
                    }}
                  >
                    {w.id === selectedId && changesExpanded ? (
                      <ChevronDown size={14} />
                    ) : (
                      <ChevronRight size={14} />
                    )}
                  </button>
                  <button
                    className={`project ${w.id === selectedId ? "active" : ""}`}
                    onClick={() => state.set({ selectedId: w.id })}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setModal({
                        kind: "remove",
                        paths: [],
                        workspaceId: w.id,
                      });
                    }}
                  >
                    <FolderOpen size={17} />
                    <span>{w.name}</span>
                    <span className="vcs-badge">
                      {vcsNames[w.vcs] || "SVN"}
                    </span>
                    <span className="count">
                      {files[w.id]
                        ? files[w.id].filter((file) =>
                            isChangeEntry(file, vcsOf(w)),
                          ).length || <Check size={12} />
                        : "—"}
                    </span>
                  </button>
                  {w.id === selectedId && (
                    <div
                      className="project-entry-actions"
                      id="project-entry-actions"
                    />
                  )}
                  <button
                    className="icon-button project-remove"
                    title="移除文件夹"
                    aria-label="移除文件夹"
                    onClick={() =>
                      setModal({
                        kind: "remove",
                        paths: [],
                        workspaceId: w.id,
                      })
                    }
                  >
                    <X size={16} />
                  </button>
                </div>
                {w.id === selectedId && changesExpanded && (
                  <div id="sidebar-changes" className="sidebar-changes">
                    {progressKind && (
                      <div className="progress-banner" role="status">
                        <strong>{progressKind}进行中</strong>
                        <span>
                          {progress?.merge
                            ? "解决冲突并暂存后提交即可完成合并。"
                            : "解决冲突并暂存后可以继续，也可以跳过或中止。"}
                        </span>
                        <div className="progress-banner-actions">
                          {progress?.merge ? (
                            <button
                              className="button subtle danger-text"
                              onClick={() =>
                                void execute("mergeAbort").catch(onError)
                              }
                            >
                              中止合并
                            </button>
                          ) : (
                            <>
                              <button
                                className="button subtle danger-text"
                                onClick={() => controlProgress("abort")}
                              >
                                中止{progressKind}
                              </button>
                              <button
                                className="button subtle"
                                onClick={() => controlProgress("skip")}
                              >
                                跳过当前提交
                              </button>
                              <button
                                className="button subtle primary"
                                onClick={() => controlProgress("continue")}
                              >
                                继续{progressKind}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                    <FilesPanel
                      capabilities={caps!}
                      files={changes}
                      selected={active?.id || ""}
                      onSelect={(file) => {
                        setSelected(file);
                        setView("changes");
                        setComparison(null);
                      }}
                      query={query}
                      onQuery={setQuery}
                      commitCount={commitFiles.length}
                      commitMessage={commitMessage}
                      onCommitMessage={setCommitMessage}
                      onCommit={openCommit}
                      canCommit={canCommit}
                      onGenerateMessage={
                        current
                          ? async () => {
                              try {
                                const result = await askAi(
                                  "commitMessage",
                                  current.id,
                                  {
                                    paths: commitFiles.map((file) => file.path),
                                  },
                                );
                                if (result.text.trim())
                                  setCommitMessage(result.text.trim());
                              } catch (e) {
                                onError(e as Error);
                              }
                            }
                          : undefined
                      }
                      refresh={() => void refresh()}
                      loading={refreshing}
                      onAction={action}
                      onGroupAction={vcs === "git" ? groupAction : undefined}
                      onCommitVariant={
                        vcs === "git" ? commitVariant : undefined
                      }
                      menu={menu}
                      setMenu={setMenu}
                    />
                  </div>
                )}
              </Fragment>
            ))}
          </nav>
          <div className="sidebar-bottom">
            <div
              className="sidebar-actions"
              role="group"
              aria-label="工作区操作"
            >
              <button
                className="icon-button"
                aria-label="打开已有项目"
                title="打开已有项目"
                disabled={!engine && !gitEngine}
                onClick={openWorkspace}
              >
                <FolderOpen size={16} />
              </button>
              {modeVcs === "git" ? (
                <button
                  className="icon-button"
                  aria-label="克隆 Git 仓库"
                  title="克隆 Git 仓库"
                  disabled={!gitEngine}
                  onClick={() => setModal({ kind: "clone", paths: [] })}
                >
                  <Download size={16} />
                </button>
              ) : (
                <button
                  className="icon-button"
                  aria-label="检出 SVN 工作副本"
                  title="检出 SVN 工作副本"
                  disabled={!engine}
                  onClick={() => setModal({ kind: "checkout", paths: [] })}
                >
                  <Download size={16} />
                </button>
              )}
              <button
                className="icon-button"
                aria-label="偏好设置"
                title="偏好设置（Ctrl + ,）"
                onClick={() => setModal({ kind: "settings", paths: [] })}
              >
                <Settings2 size={16} />
              </button>
              <button
                className="icon-button"
                aria-label="使用帮助"
                title="使用帮助"
                onClick={() => setModal({ kind: "help", paths: [] })}
              >
                <CircleHelp size={16} />
              </button>
            </div>
            <div className="sidebar-footer">
              <span className="sidebar-brand">
                <img src="./brand.png" alt="" aria-hidden="true" />
                RevX
              </span>
              <span className="sidebar-version-actions">
                <span>{version}</span>
              </span>
            </div>
          </div>
        </aside>
        {!sidebarCollapsed && (
          <div
            className="resize-handle sidebar-resize"
            role="separator"
            aria-label="调整侧栏宽度"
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
        )}
        <main className="main">
          {!current ? (
            <div className="welcome">
              <img src="./brand.png" alt="RevX" />
              <h1>打开你的项目</h1>
              <p>检查变更，浏览差异，让每次提交清晰有序。</p>
              {!window.revx ? (
                <p className="inline-warning">
                  当前为浏览器预览。请使用 Electron 桌面客户端操作{" "}
                  {vcsNames[modeVcs]}。
                </p>
              ) : !(modeVcs === "git" ? gitEngine : engine) ? (
                <div className="welcome-warning">
                  <AlertTriangle size={18} />
                  <span>
                    {(modeVcs === "git" ? gitEngineError : engineError) ||
                      `未检测到 ${vcsNames[modeVcs]}`}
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
                  {modeVcs === "git" ? (
                    <button
                      className="button"
                      disabled={!booted || !gitEngine}
                      onClick={() => setModal({ kind: "clone", paths: [] })}
                    >
                      <Plus size={15} />
                      克隆 Git 仓库
                    </button>
                  ) : (
                    <button
                      className="button"
                      disabled={!booted || !engine}
                      onClick={() => setModal({ kind: "checkout", paths: [] })}
                    >
                      <Plus size={15} />
                      检出 SVN 工作副本
                    </button>
                  )}
                </div>
              )}
              <small>所有版本库操作在本机执行，密码不会写入应用设置。</small>
            </div>
          ) : (
            <>
              <div className="workspace-heading">
                <div>
                  <div className="breadcrumb">
                    <span>{current.name}</span>
                  </div>
                  <h1>
                    {view === "changes" ? "本地变更" : "版本历史"}
                    {current.vcs === "git" ? (
                      <span
                        className="revision"
                        aria-label={`HEAD ${current.head || ""}${current.detached ? "（游离状态）" : ""}`}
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
                  <div className="workspace-path">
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
                    {current.vcs === "git" ? "拉取" : "更新"}
                    {settings.autoCheckUpdates &&
                      !!incoming?.count &&
                      incoming?.count !== undefined && (
                        <span
                          className="button-count incoming-count"
                          data-empty={incoming.count === 0}
                          aria-label={
                            current.vcs === "git"
                              ? `${incoming.count} 个提交可拉取`
                              : `${incoming.count} 个路径可更新`
                          }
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
                      {caps?.vcs === "git" && (
                        <>
                          {menuItem("拉取（变基）", () =>
                            runQuietly("update", {
                              paths: [""],
                              revision: "HEAD",
                              mode: "rebase",
                            }),
                          )}
                          {menuItem("抓取", () => runQuietly("fetch"))}
                          {menuItem("抓取并清理已删除的远端分支", () =>
                            runQuietly("fetch", { prune: true }),
                          )}
                          {menuItem("同步（先拉取再推送）", () => void sync())}
                          {menuItem("推送到…", () =>
                            setModal({ kind: "pushTo", paths: [] }),
                          )}
                          {menuItem("标签…", () =>
                            setModal({ kind: "tags", paths: [] }),
                          )}
                          {menuItem("远端…", () =>
                            setModal({ kind: "remotes", paths: [] }),
                          )}
                          {menuItem("恢复已丢失的提交（reflog）", () =>
                            setModal({ kind: "reflog", paths: [] }),
                          )}
                          {menuItem("子模块…", () =>
                            setModal({ kind: "submodules", paths: [] }),
                          )}
                          {menuItem("比较两个引用…", () =>
                            setModal({ kind: "compareRefs", paths: [] }),
                          )}
                          {menuItem("清理未跟踪文件", () =>
                            setModal({ kind: "clean", paths: [] }),
                          )}
                        </>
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
                          储藏修改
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
                        {current.vcs === "git"
                          ? "忽略规则（.gitignore）"
                          : "忽略规则（svn:ignore）"}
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
                        移除文件夹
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
                      onCommitAction={(kind, sha) =>
                        setModal({ kind, paths: [], revision: sha })
                      }
                      onError={onError}
                    />
                  </div>
                )}
                {(view !== "history" || comparison) && (
                  <>
                    {comparison && (
                      <>
                        <section className="change-panel">
                          <HistoryFilesPanel
                            comparison={comparison}
                            onSelect={setComparison}
                            onBack={() => setComparison(null)}
                          />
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
                      </>
                    )}
                    <section className="diff-panel">
                      <DiffView
                        key={current.id}
                        capabilities={caps!}
                        workspace={current}
                        file={comparison ? null : active}
                        dark={dark}
                        comparison={comparison?.file ?? null}
                        diffMode={
                          current.vcs === "git"
                            ? active?.staged
                              ? "staged"
                              : "working"
                            : undefined
                        }
                        patch={comparison ? undefined : patchActions}
                        onBlame={
                          current.vcs === "git" && active && !comparison
                            ? () =>
                                setModal({
                                  kind: "blame",
                                  paths: [active.path],
                                })
                            : undefined
                        }
                        onError={onError}
                        onConflict={() => action("conflict")}
                        onResolved={async () => {
                          await useClient.getState().refresh(selectedId, true);
                        }}
                        emptyState={{
                          title: clean ? "暂无待提交的变更" : "没有匹配的文件",
                          description: clean
                            ? untrackedCount && vcs !== "git"
                              ? `另有 ${untrackedCount} 个未跟踪项，可在左侧列表中查看。`
                              : "工作副本已就绪，可以查看历史或浏览项目文件。"
                            : "调整搜索关键词后重试。",
                          actions: (
                            <div className="empty-actions">
                              {!clean && (
                                <button
                                  className="button"
                                  onClick={() => setQuery("")}
                                >
                                  清除搜索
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
              {current?.vcs === "git" && (
                <button
                  className="footer-sync"
                  onClick={(event) =>
                    current.upstream
                      ? setStatusMenu({
                          kind: "network",
                          anchor: event.currentTarget,
                        })
                      : setModal({ kind: "push", paths: [] })
                  }
                  title={
                    current.upstream
                      ? "同步：先拉取再推送"
                      : "当前分支没有上游，发布分支"
                  }
                >
                  {current.upstream
                    ? `↑${current.ahead ?? incoming?.ahead ?? 0} ↓${
                        current.behind ?? incoming?.behind ?? 0
                      }`
                    : "发布分支"}
                </button>
              )}
              {/* Bottom-right Git status, as in Visual Studio: pending
                  changes, then the branch that opens the branch dialog. */}
              {current?.vcs === "git" && (
                <span
                  className="footer-changes"
                  aria-label={`${uniquePaths(changes).length} 个未提交的更改`}
                >
                  <Pencil size={12} aria-hidden />
                  {uniquePaths(changes).length}
                </span>
              )}
              {current?.vcs === "git" && caps?.branches && (
                <button
                  className="footer-branch"
                  aria-label={`分支 ${current.branch || "（未知）"}`}
                  title="切换分支，或管理分支"
                  onClick={(event) => openBranchPicker(event.currentTarget)}
                >
                  <GitBranch size={13} aria-hidden />
                  {current.branch || "（未知）"}
                  <ChevronUp size={12} aria-hidden />
                </button>
              )}
              <StatusMenu
                anchor={statusMenu?.anchor ?? null}
                title={statusMenu?.kind === "branch" ? "分支" : "网络操作"}
                items={
                  statusMenu?.kind === "branch"
                    ? branchMenuItems
                    : networkMenuItems
                }
                busy={refreshing}
                onSelect={selectStatusMenu}
                onItemContextMenu={
                  statusMenu?.kind === "branch" ? openBranchActions : undefined
                }
                tabs={
                  statusMenu?.kind === "branch"
                    ? [
                        { id: "local", label: "本地" },
                        { id: "remote", label: "远程" },
                      ]
                    : undefined
                }
                activeTab={branchTab}
                className={
                  statusMenu?.kind === "branch"
                    ? "status-menu-branches"
                    : undefined
                }
                onTabChange={(id) =>
                  setBranchTab(id === "remote" ? "remote" : "local")
                }
                onClose={() => setStatusMenu(null)}
              />
              {branchActionMenu && (
                <StatusMenu
                  anchor={branchActionMenu.anchor}
                  title={branchActionMenu.name}
                  items={branchActionItems}
                  busy={refreshing}
                  onSelect={selectBranchAction}
                  onClose={() => setBranchActionMenu(null)}
                />
              )}
              {branchDelete && (
                <Dialog title="删除分支" onClose={() => setBranchDelete(null)}>
                  <p className="modal-caption">
                    确定删除本地分支 {branchDelete.name}
                    ？未合并的分支需要勾选强制删除。
                  </p>
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={branchDelete.force}
                      onChange={(event) =>
                        setBranchDelete({
                          ...branchDelete,
                          force: event.target.checked,
                        })
                      }
                    />
                    强制删除未合并的分支
                  </label>
                  <footer>
                    <button
                      className="button"
                      onClick={() => setBranchDelete(null)}
                    >
                      取消
                    </button>
                    <button
                      className="button primary"
                      onClick={confirmBranchDelete}
                    >
                      确认删除
                    </button>
                  </footer>
                </Dialog>
              )}
              {mergeConfirm && (
                <Dialog
                  title={
                    mergeConfirm.mode === "merge" ? "合并分支" : "变基分支"
                  }
                  onClose={() => setMergeConfirm(null)}
                >
                  <p className="modal-caption">
                    {mergeConfirm.mode === "merge"
                      ? `将 ${mergeConfirm.name} 合并到 ${current?.detached ? "当前 HEAD" : current?.branch || "当前分支"}`
                      : `将 ${current?.detached ? "当前 HEAD" : current?.branch || "当前分支"} 变基到 ${mergeConfirm.name}`}
                  </p>
                  <p className="modal-note">
                    {mergeConfirm.loading
                      ? "正在计算受影响的文件…"
                      : mergeConfirm.error
                        ? `无法预览此操作：${mergeConfirm.error}`
                        : `此${mergeConfirm.mode === "merge" ? "合并" : "变基"}将更改 ${mergeConfirm.count} 个文件`}
                  </p>
                  <footer>
                    <button
                      className="button"
                      onClick={() => setMergeConfirm(null)}
                    >
                      取消
                    </button>
                    <button
                      className="button primary"
                      disabled={mergeConfirm.loading}
                      onClick={confirmMerge}
                    >
                      {mergeConfirm.mode === "merge" ? "合并" : "变基"}
                    </button>
                  </footer>
                </Dialog>
              )}
              <span
                className="footer-engine-status"
                aria-label={
                  (modeVcs === "git"
                    ? gitEngine || gitEngineError
                    : engine || engineError) || `未检测到 ${vcsNames[modeVcs]}`
                }
              >
                <span
                  className={
                    (modeVcs === "git" ? gitEngine : engine)
                      ? "status-dot"
                      : "status-dot offline"
                  }
                />
                {vcsNames[modeVcs]}{" "}
                {(modeVcs === "git" ? gitEngine : engine)
                  ? (modeVcs === "git" ? gitEngine : engine).match(
                      /\d+\.\d+(?:\.\d+)?/,
                    )?.[0] || (modeVcs === "git" ? gitEngine : engine)
                  : "未检测到"}
              </span>
              {memory && (
                <span
                  className="footer-engine-status footer-memory"
                  aria-label={`后台服务内存 ${(memory.rss / 1048576).toFixed(0)} MB；堆 ${(memory.heapUsed / 1048576).toFixed(0)} MB / 上限 ${(memory.heapLimit / 1048576).toFixed(0)} MB`}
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
          vcs={modeVcs}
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
            {modeVcs === "git"
              ? "Windows 优先的 Git 客户端。支持本地变更、暂存、提交、拉取、推送、历史、差异、分支、合并、变基、储藏和冲突处理，并可选用 AI 生成提交说明与审核变更。"
              : "Windows 优先的 SVN 客户端。支持本地变更、提交、更新、历史、差异、锁定、属性和冲突处理，并可选用 AI 生成提交说明与审核变更。"}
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
            项目记录可移除，本地目录不会删除。
            {modeVcs === "git"
              ? "当前为 Git 模式；切换到 SVN 模式后只显示 SVN 工作副本与 SVN 操作。"
              : "当前为 SVN 模式；切换到 Git 模式后只显示 Git 仓库与 Git 操作。"}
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
          vcs={current.vcs}
          onClose={closeModal}
        />
      )}
      {modal?.kind === "clone" && (
        <CloneDialog execute={execute} onClose={closeModal} onError={onError} />
      )}
      {modal && current && gitActionKinds.includes(modal.kind) && (
        <GitActions
          key={`${current.id}:${modal.kind}:${modal.revision ?? ""}`}
          kind={modal.kind}
          workspace={current}
          capabilities={caps!}
          revision={modal.revision}
          paths={modal.paths}
          initialMessage={
            modal.kind === "commitPush" || modal.kind === "commitSync"
              ? commitMessage
              : undefined
          }
          onClose={closeModal}
          onError={onError}
          onDone={() => void refresh()}
          onCompareFile={({ path, from, to }) => {
            setComparison({
              commit: {
                revision: to,
                author: "",
                date: new Date().toISOString(),
                message: `比较 ${from} → ${to}`,
                paths: [{ path, action: "M", kind: "file" }],
              },
              file: {
                path,
                repositoryPath: path,
                oldRevision: from,
                newRevision: to,
                vcs: "git",
              },
            });
            setView("history");
          }}
        />
      )}
      {modal?.kind === "tags" && current && (
        <TagsDialog
          workspaceId={current.id}
          workspaceName={current.name}
          onClose={closeModal}
          onDone={() => void refresh()}
          onError={onError}
        />
      )}
      {modal?.kind === "remotes" && current && (
        <RemotesDialog
          workspaceId={current.id}
          workspaceName={current.name}
          onClose={closeModal}
          onDone={() => void refresh()}
          onError={onError}
        />
      )}
      {modal?.kind === "reflog" && current && (
        <ReflogDialog
          workspaceId={current.id}
          workspaceName={current.name}
          onClose={closeModal}
          onRestore={(sha) =>
            setModal({ kind: "reset", paths: [], revision: sha })
          }
          onError={onError}
        />
      )}
      {modal?.kind === "submodules" && current && (
        <SubmodulesDialog
          workspaceId={current.id}
          workspaceName={current.name}
          onClose={closeModal}
          onDone={() => void refresh()}
          onError={onError}
        />
      )}
      {modal?.kind === "blame" && current && (
        <BlameView
          workspaceId={current.id}
          path={modal.paths[0] || ""}
          onClose={closeModal}
          onError={onError}
        />
      )}
      {modal &&
        current &&
        ![
          "settings",
          "checkout",
          "help",
          "ignoreRules",
          "ai",
          "clone",
          ...gitActionKinds,
          ...gitPanelKinds,
        ].includes(modal.kind) && (
          <Operations
            key={`${modal.workspaceId ?? current.id}:${modal.kind}:${modal.paths.join()}`}
            kind={modal.kind}
            initialRevision={modal.revision}
            initialMessage={modal.kind === "commit" ? commitMessage : undefined}
            workspace={modalWorkspace ?? current}
            capabilities={
              modalWorkspace ? capabilitiesFor(vcsOf(modalWorkspace)) : caps!
            }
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
              setView("changes");
              setComparison(null);
            }}
          />
        )}
      {state.challenges[0] && (
        <AuthDialog
          key={state.challenges[0].id}
          vcs={current?.vcs || modeVcs}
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
