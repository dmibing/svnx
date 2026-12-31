import { create } from "zustand";
import type {
  Bootstrap,
  Capabilities,
  Envelope,
  FileEntry,
  MemoryUsage,
  Settings,
  Task,
  Vcs,
  Workspace,
} from "./types";
const hiddenTasks = new Set([
  "status",
  "incoming",
  "info",
  "tree",
  "diff",
  "log",
  "properties",
  "ignoreRules",
  "ignorePreview",
  "conflict",
  "backups",
  "commitPlan",
  "revertPlan",
  "branches",
  "stashList",
  "inProgress",
  "tags",
  "remotes",
  "reflog",
  "blame",
  "compare",
  "submodules",
  "mergePreview",
  "avatars",
]);
export function unwrap<T>(result: Envelope<T>): T {
  if (!result.ok)
    throw Object.assign(
      new Error(result.error?.message || "操作失败"),
      result.error,
    );
  return result.data;
}
export const bridge = () => {
  if (!window.revx)
    throw new Error("请通过 Electron 桌面客户端使用真实的版本库功能。");
  return window.revx;
};
const pending = new Map<string, Promise<unknown>>();
export interface Challenge {
  id: string;
  code: string;
  message: string;
  retry: (credentials: import("./types").Credentials) => Promise<void>;
  cancel: () => void;
}
export async function run<T = unknown>(
  method: string,
  params: Record<string, unknown>,
  options: { id?: string; dedupe?: boolean } = {},
): Promise<T> {
  const key = JSON.stringify([method, params]);
  if (options.dedupe && pending.has(key)) return pending.get(key) as Promise<T>;
  const promise = bridge()
    .run({ id: options.id || crypto.randomUUID(), method, params })
    .then(async (response) => {
      if (response.ok) return response.data as T;
      if (!["AUTH", "CERTIFICATE"].includes(response.error?.code || ""))
        return unwrap(response) as T;
      return new Promise<T>((resolve, reject) => {
        const id = crypto.randomUUID();
        const finish = () => {
          const state = useClient.getState();
          state.set({
            challenges: state.challenges.filter((c) => c.id !== id),
          });
        };
        const challenge: Challenge = {
          id,
          code: response.error!.code,
          message: response.error!.message,
          retry: async (credentials) => {
            const value = unwrap(
              await bridge().run({
                id: crypto.randomUUID(),
                method,
                params: { ...params, credentials },
              }),
            ) as T;
            finish();
            resolve(value);
          },
          cancel: () => {
            finish();
            reject(
              Object.assign(new Error("已取消认证"), { code: "CANCELLED" }),
            );
          },
        };
        const state = useClient.getState();
        state.set({ challenges: [...state.challenges, challenge] });
      });
    });
  if (options.dedupe) {
    pending.set(key, promise);
    void promise.finally(() => pending.delete(key)).catch(() => {});
  }
  return promise;
}
interface State {
  incomingUpdates: Record<
    string,
    {
      count?: number;
      checkedAt?: string;
      error?: string;
      ahead?: number;
      behind?: number;
      branch?: string;
      upstream?: string | null;
    }
  >;
  settings: Settings;
  workspaces: Workspace[];
  selectedId: string;
  files: Record<string, FileEntry[]>;
  tasks: Task[];
  challenges: Challenge[];
  capabilities: Record<Vcs, Capabilities> | null;
  engine: string;
  engineError: string;
  gitEngine: string;
  gitEngineError: string;
  memory: MemoryUsage | null;
  booted: boolean;
  set: (patch: Partial<State>) => void;
  refresh: (id: string, fresh?: boolean) => Promise<void>;
  initialize: () => Promise<void>;
}
// Keep only the most recently used workspaces in memory; large status lists are
// the biggest renderer allocation, so older ones are dropped on purpose.
const statusWorkspacesKept = 3;
const touched = new Map<string, number>();
function trimFiles(
  files: Record<string, FileEntry[]>,
  current: string,
): Record<string, FileEntry[]> {
  const ids = Object.keys(files);
  if (ids.length <= statusWorkspacesKept) return files;
  touched.set(current, Date.now());
  const keep = new Set(
    [current, ...ids].slice(0, statusWorkspacesKept + 1).filter(Boolean),
  );
  const ranked = [...new Set([current, ...ids])]
    .filter(Boolean)
    .sort((a, b) => (touched.get(b) || 0) - (touched.get(a) || 0))
    .slice(0, statusWorkspacesKept);
  for (const id of ranked) keep.add(id);
  const next: Record<string, FileEntry[]> = {};
  for (const id of keep) if (files[id]) next[id] = files[id];
  return next;
}
export const useClient = create<State>((set, get) => ({
  incomingUpdates: {},
  settings: {
    statusCat: true,
    autoCheckUpdates: true,
    updateCheckMinutes: 5,
    theme: "system",
    listWidth: 330,
    svnPath: "svn",
    gitPath: "git",
    externalTool: "",
    aiBaseUrl: "",
    aiModel: "",
    locale: "zh-CN",
  },
  workspaces: [],
  selectedId: "",
  files: {},
  tasks: [],
  challenges: [],
  capabilities: null,
  engine: "",
  engineError: "",
  gitEngine: "",
  gitEngineError: "",
  memory: null,
  booted: false,
  set: (patch) => set(patch),
  refresh: async (id, fresh = false) => {
    const entries = await run<FileEntry[]>(
      "status",
      { workspaceId: id },
      { dedupe: !fresh },
    );
    set((s) => ({ files: trimFiles({ ...s.files, [id]: entries }, id) }));
    // The renderer runs with --expose-gc; reclaim after a large status list.
    if (get().memory && get().memory!.level !== "normal")
      (window as unknown as { gc?: () => void }).gc?.();
    const info = await run<Partial<Workspace>>(
      "info",
      { workspaceId: id },
      { dedupe: true },
    );
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === id ? { ...w, ...info } : w,
      ),
    }));
  },
  initialize: async () => {
    if (!window.revx) {
      set({ booted: true });
      return;
    }
    const data: Bootstrap = unwrap(await bridge().bootstrap());
    set({
      ...data,
      capabilities: data.capabilities,
      engine: data.engine || "",
      engineError: data.engineError || "",
      gitEngine: data.gitEngine || "",
      gitEngineError: data.gitEngineError || "",
      selectedId: data.workspaces[0]?.id || "",
      booted: true,
    });
  },
}));
export function capabilitiesFor(vcs: Vcs): Capabilities {
  const all = useClient.getState().capabilities;
  // Records written before Git support existed carry no engine; they are SVN.
  const found = all?.[vcs === "git" ? "git" : "svn"];
  if (!found) throw new Error("能力信息尚未加载，请重启应用。");
  return found;
}
export function listen() {
  return bridge().onEvent((event) => {
    const state = useClient.getState();
    if (event.type === "incoming") {
      state.set({
        incomingUpdates: {
          ...state.incomingUpdates,
          [String(event.workspaceId)]:
            event.result as State["incomingUpdates"][string],
        },
      });
    } else if (event.type === "workspaces") {
      const workspaces = event.workspaces as Workspace[];
      state.set({
        workspaces,
        selectedId: workspaces.some((w) => w.id === state.selectedId)
          ? state.selectedId
          : workspaces.at(-1)?.id || "",
      });
    } else if (event.type === "task") {
      const old = state.tasks.find((t) => t.id === event.id);
      if (hiddenTasks.has(String(event.method)) || (!event.method && !old))
        return;
      const next = { ...old, ...event } as unknown as Task;
      state.set({
        tasks: [...state.tasks.filter((t) => t.id !== next.id), next].slice(
          -100,
        ),
      });
    } else if (event.type === "progress") {
      state.set({
        tasks: state.tasks.map((t) =>
          t.id === event.id
            ? { ...t, bytes: (t.bytes || 0) + Number(event.bytes) }
            : t,
        ),
      });
    } else if (event.type === "memory") {
      state.set({ memory: event.usage as MemoryUsage });
    } else if (event.type === "changed" || event.type === "activated") {
      const id = String(event.workspaceId || state.selectedId);
      const workspace = state.workspaces.find((w) => w.id === id);
      const ready = workspace?.vcs === "git" ? state.gitEngine : state.engine;
      if (id && ready) void state.refresh(id).catch(() => {});
    } else if (event.type === "service-error") {
      state.set({ engineError: String(event.message) });
    }
  });
}
