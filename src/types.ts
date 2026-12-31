import type { ThemeId } from "./themes";
export type { ThemeId };
export type Theme = ThemeId;
export type Vcs = "svn" | "git";
export type Status =
  | "modified"
  | "added"
  | "deleted"
  | "unversioned"
  | "conflicted"
  | "missing"
  | "replaced"
  | "ignored"
  | "obstructed"
  | "incomplete"
  | "normal";
export interface FileEntry {
  directory?: boolean;
  symlink?: boolean;
  scanError?: string;
  id: string;
  path: string;
  status: Status;
  props: string;
  revision: number;
  treeConflict: boolean;
  copied: boolean;
  movedFrom?: string;
  movedTo?: string;
  lock?: { owner: string; comment: string } | null;
  /** Git only: the index already carries this change. */
  staged?: boolean;
}
export interface Workspace {
  id: string;
  name: string;
  path: string;
  wcRoot?: string;
  url: string;
  repositoryRoot: string;
  uuid: string;
  revision: number;
  vcs: Vcs;
  branch?: string;
  head?: string;
  detached?: boolean;
  upstream?: string | null;
  ahead?: number;
  behind?: number;
}
export interface Capabilities {
  vcs: Vcs;
  lock: boolean;
  properties: boolean;
  cleanup: boolean;
  syncCommit: boolean;
  keepLocks: boolean;
  ignoreRules: boolean;
  ignoreScopes: string[];
  branches: boolean;
  remote: boolean;
  stash: boolean;
  rebase: boolean;
  unstage: boolean;
  mergeAbort: boolean;
  tags: boolean;
  remotes: boolean;
  cherryPick: boolean;
  revertCommit: boolean;
  reset: boolean;
  amend: boolean;
  blame: boolean;
  reflog: boolean;
  hunkStaging: boolean;
  submodules: boolean;
  pullModes: string[];
  clone: boolean;
  checkout: boolean;
  partialUpdate: boolean;
  revisionLabel: "revision" | "sha";
  incomingUnit: "paths" | "commits";
}
export interface Settings {
  statusCat: boolean;
  autoCheckUpdates: boolean;
  updateCheckMinutes: number;
  theme: Theme;
  listWidth: number;
  svnPath: string;
  gitPath: string;
  externalTool: string;
  aiBaseUrl: string;
  aiModel: string;
  locale: "zh-CN";
}
export interface Diff {
  path: string;
  before: string;
  after: string;
  encoding?: string;
  eol?: string;
  binary?: boolean;
  large?: boolean;
  directory?: boolean;
  properties?: string;
  oldBytes?: number;
  newBytes?: number;
  size?: number;
  additions?: number;
  deletions?: number;
}
export interface LogPath {
  path: string;
  action: string;
  kind: string;
  copyFrom?: string;
  copyRevision?: number;
}
export interface LogEntry {
  /** SVN revision number, or a Git commit id. */
  revision: number | string;
  author: string;
  /** Git only: author email, used to resolve the hosting platform avatar. */
  email?: string;
  date: string;
  message: string;
  paths: LogPath[];
  /** Git only: parent commit ids, used to draw the commit graph. */
  parents?: string[];
  /** Git only: decorations such as "HEAD -> main", "origin/main", "tag: v1". */
  refs?: string[];
}
export interface Plan {
  entries: FileEntry[];
  paths: string[];
  fingerprint: string;
  warnings: string[];
}
export interface Credentials {
  username: string;
  password: string;
  trust?: string[];
}
export interface Task {
  id: string;
  method: string;
  workspaceId?: string;
  date: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  bytes?: number;
  error?: { code: string; message: string };
}
export interface Backup {
  id: string;
  date: string;
  reason: string;
  bytes: number;
  files: { path: string; directory?: boolean }[];
}
export interface Conflict {
  conflicts: Record<string, unknown>[];
  tree?: Record<string, unknown>;
  files: Record<string, { text: string; encoding: string }>;
  current: { text: string; encoding: string; binary?: boolean };
  fingerprint: string;
  kinds: string[];
}
export interface MemoryUsage {
  rss: number;
  heapUsed: number;
  heapLimit: number;
  level: "normal" | "high" | "critical";
}
export interface Envelope<T> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string };
}
export interface Bootstrap {
  version: number;
  settings: Settings;
  workspaces: Workspace[];
  engine?: string;
  engineError?: string;
  gitEngine?: string;
  gitEngineError?: string;
  capabilities: Record<Vcs, Capabilities>;
  incomingUpdates?: Record<
    string,
    { count?: number; checkedAt?: string; error?: string }
  >;
}
export interface RevxBridge {
  softwareUpdate(
    action: "status" | "check" | "download" | "cancel" | "install" | "release",
  ): Promise<Envelope<SoftwareUpdateState>>;
  startupReady(): void;
  bootstrap(): Promise<Envelope<Bootstrap>>;
  run(request: {
    id: string;
    method: string;
    params: Record<string, unknown>;
  }): Promise<Envelope<unknown>>;
  cancel(id: string): Promise<Envelope<boolean>>;
  copyText(text: string): Promise<Envelope<boolean>>;
  openWorkspace(): Promise<Envelope<Workspace | null>>;
  chooseCheckout(): Promise<Envelope<string | null>>;
  removeWorkspace(id: string): Promise<Envelope<boolean>>;
  settings(patch: Partial<Settings>): Promise<Envelope<Settings>>;
  chooseEngine(): Promise<Envelope<{ path: string; version: string } | null>>;
  chooseGitEngine(): Promise<
    Envelope<{ path: string; version: string } | null>
  >;
  chooseExternalTool(): Promise<Envelope<string | null>>;
  externalDiff(params: Record<string, unknown>): Promise<Envelope<boolean>>;
  ai(request: {
    action: "commitMessage" | "review";
    workspaceId: string;
    paths?: string[];
    staged?: boolean;
    baseUrl: string;
    model: string;
    apiKey: string;
  }): Promise<
    Envelope<{
      text: string;
      files: number;
      truncated: boolean;
      source: "staged" | "working";
    }>
  >;
  reveal(params: {
    workspaceId?: string;
    path?: string;
    backups?: boolean;
  }): Promise<Envelope<boolean>>;
  onEvent(callback: (event: Record<string, unknown>) => void): () => void;
}
export interface SoftwareUpdateState {
  sequence?: number;
  phase:
    | "idle"
    | "checking"
    | "unavailable"
    | "available"
    | "downloading"
    | "downloaded"
    | "installing"
    | "error";
  mode: "installed" | "portable" | "manual";
  currentVersion: string;
  version?: string;
  notes?: string;
  progress?: number;
  error?: string;
  reason?: string;
  releaseUrl: string;
}
declare global {
  interface Window {
    revx?: RevxBridge;
  }
}
