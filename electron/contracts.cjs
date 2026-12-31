const { z } = require("zod");
const segment = (v) => /(^|[\\/])(?:\.svn|\.git)([\\/]|$)/i.test(v);
const relative = z
  .string()
  .max(32768)
  .refine(
    (v) =>
      !v.includes("\0") &&
      !v.includes("\n") &&
      !v.includes("\r") &&
      !/^[a-z]:|^[\\/]|(^|[\\/])\.\.([\\/]|$)/.test(v) &&
      !segment(v),
    "路径必须在工作副本内，且不能指向 .svn 或 .git",
  );
const revision = z.string().regex(/^(HEAD|BASE|COMMITTED|PREV|\d+)$/);
// Git revisions are object names, optionally with a suffix such as ^ or ^2.
const gitRevision = z.string().regex(/^(HEAD|[0-9a-fA-F]{4,40})(\^\d{0,2})?$/);
const root = { workspaceId: z.string().min(1).max(100) };
const targets = { ...root, paths: z.array(relative).min(1).max(20000) };
const credentials = z
  .object({
    username: z.string().max(300),
    password: z.string().max(4096),
    trust: z
      .array(
        z.enum([
          "unknown-ca",
          "cn-mismatch",
          "expired",
          "not-yet-valid",
          "other",
        ]),
      )
      .max(5)
      .optional(),
  })
  .optional();
const gitCredentials = z
  .object({
    username: z.string().max(300),
    password: z.string().max(4096),
  })
  .optional();
const encoding = z
  .enum(["auto", "utf-8", "gb18030", "utf-16le", "utf-16be"])
  .default("auto");
const fingerprint = z.string().length(64);
const patterns = z
  .array(
    z
      .string()
      .min(1)
      .max(1000)
      .refine((s) => !/[\r\n]/.test(s)),
  )
  .max(1000);
// Compact change context for the optional AI assistant. Git prefers the index
// (staged changes) and falls back to the working tree; SVN has no index.
const aiContext = z.object({
  ...root,
  paths: z.array(relative).max(20000).optional(),
  staged: z.boolean().optional(),
});
const aiRequest = z.object({
  action: z.enum(["commitMessage", "review"]),
  workspaceId: z.string().min(1).max(100),
  paths: z.array(relative).max(20000).optional(),
  staged: z.boolean().optional(),
  baseUrl: z
    .string()
    .max(2000)
    .refine(
      (v) => /^https?:\/\/[^\s]+$/i.test(v),
      "接口地址必须是 http(s) 地址",
    ),
  model: z.string().min(1).max(200),
  apiKey: z.string().min(1).max(4096),
});
const schemas = {
  info: z.object(root),
  status: z.object({ ...root, showIgnored: z.boolean().optional() }),
  incoming: z.object(root),
  tree: z.object({ ...root, path: relative.default("") }),
  diff: z.object({
    ...root,
    credentials,
    path: relative,
    oldRevision: revision.optional(),
    newRevision: revision.optional(),
    repositoryPath: z.string().max(32768).optional(),
    peg: z.number().int().nonnegative().optional(),
    loadLarge: z.boolean().optional(),
    encoding,
  }),
  log: z.object({
    ...root,
    path: relative.default(""),
    start: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).default(100),
    credentials,
  }),
  commitPlan: z.object(targets),
  syncCommit: z.object({ ...targets, fingerprint, credentials }),
  commit: z.object({
    ...targets,
    fingerprint,
    message: z.string().trim().min(1).max(100000),
    keepLocks: z.boolean().optional(),
    credentials,
  }),
  revertPlan: z.object(targets),
  revert: z.object({ ...targets, fingerprint }),
  update: z.object({
    ...targets,
    revision: revision.default("HEAD"),
    credentials,
  }),
  add: z.object(targets),
  delete: z.object({ ...targets, backup: z.boolean().default(true) }),
  untrack: z.object(targets),
  untrackAndIgnore: z.object(targets),
  move: z.object({ ...root, path: relative, destination: relative }),
  ignore: z.object({ ...root, directory: relative.default(""), patterns }),
  properties: z.object({ ...root, path: relative }),
  ignoreRules: z.object({ ...root, directory: relative.default("") }),
  ignorePreview: z.object({
    ...root,
    directory: relative.default(""),
    property: z.enum(["svn:ignore", "svn:global-ignores"]),
    value: z.string().max(100000),
  }),
  saveIgnoreRules: z.object({
    ...root,
    directory: relative.default(""),
    property: z.enum(["svn:ignore", "svn:global-ignores"]),
    value: z.string().max(100000),
    fingerprint,
  }),
  setProperty: z.object({
    ...root,
    path: relative,
    name: z
      .string()
      .min(1)
      .max(300)
      .regex(/^[\w:.-]+$/),
    value: z.string().max(1000000).nullable(),
  }),
  cleanup: z.object(root),
  lock: z.object({
    ...targets,
    message: z.string().max(10000).default(""),
    credentials,
  }),
  unlock: z.object({ ...targets, credentials }),
  conflict: z.object({ ...root, path: relative }),
  resolve: z.object({
    ...root,
    path: relative,
    accept: z.enum(["working", "mine-full", "theirs-full", "base"]),
    content: z.string().max(10000000).optional(),
    encoding: z.string().optional(),
    fingerprint,
    kind: z.enum(["text", "property", "tree"]),
  }),
  aiContext,
  backups: z.object(root),
  restoreBackup: z.object({
    ...root,
    backupId: z.string().regex(/^[a-f0-9-]{36}$/),
  }),
};
const gitBranch = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (v) =>
      !v.startsWith("-") &&
      !v.includes("..") &&
      !/[~^:?*\[\\\s]/.test(v) &&
      !v.endsWith(".lock") &&
      !v.startsWith("/") &&
      !v.endsWith("/"),
    "分支名称无效",
  );
const gitTag = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (v) =>
      !v.startsWith("-") &&
      !v.includes("..") &&
      !/[~^:?*[\\\s]/.test(v) &&
      !v.endsWith(".lock") &&
      !v.endsWith(".") &&
      !v.startsWith("/") &&
      !v.endsWith("/"),
    "标签名称无效",
  );
const gitRemoteName = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, "远端名称无效");
const remoteUrl = z
  .string()
  .min(1)
  .max(2000)
  .refine((v) => !/[\s\0]/.test(v), "远端地址无效");
const gitSchemas = {
  info: z.object(root),
  status: z.object({ ...root, showIgnored: z.boolean().optional() }),
  incoming: z.object(root),
  tree: z.object({ ...root, path: relative.default("") }),
  diff: z.object({
    ...root,
    credentials: gitCredentials,
    path: relative,
    oldRevision: gitRevision.optional(),
    newRevision: gitRevision.optional(),
    repositoryPath: z.string().max(32768).optional(),
    // head: HEAD ↔ 工作区（默认，保持既有行为）；
    // working: 索引 ↔ 工作区（VS Code 的「更改」）；
    // staged: HEAD ↔ 索引（VS Code 的「暂存的更改」）。
    mode: z.enum(["head", "working", "staged"]).optional(),
    loadLarge: z.boolean().optional(),
    encoding,
  }),
  log: z.object({
    ...root,
    path: relative.default(""),
    // Git pages by skipping already loaded commits.
    start: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).default(100),
    search: z.string().max(200).optional(),
    author: z.string().max(200).optional(),
    all: z.boolean().optional(),
    credentials: gitCredentials,
  }),
  tags: z.object(root),
  createTag: z.object({
    ...root,
    name: gitTag,
    revision: gitRevision.default("HEAD"),
    message: z.string().max(10000).optional(),
    force: z.boolean().optional(),
  }),
  deleteTag: z.object({ ...root, name: gitTag }),
  checkoutRevision: z.object({ ...root, revision: gitRevision }),
  reset: z.object({
    ...root,
    revision: gitRevision,
    mode: z.enum(["soft", "mixed", "hard"]).default("mixed"),
  }),
  cherryPick: z.object({ ...root, revision: gitRevision }),
  cherryPickControl: z.object({
    ...root,
    action: z.enum(["continue", "abort", "skip"]),
  }),
  revertCommit: z.object({ ...root, revision: gitRevision }),
  revertControl: z.object({
    ...root,
    action: z.enum(["continue", "abort", "skip"]),
  }),
  amend: z.object({
    ...root,
    message: z.string().trim().min(1).max(100000),
    paths: z.array(relative).max(20000).optional(),
  }),
  renameBranch: z.object({ ...root, name: gitBranch, newName: gitBranch }),
  setUpstream: z.object({ ...root, upstream: z.string().max(255).nullable() }),
  remotes: z.object(root),
  addRemote: z.object({ ...root, name: gitRemoteName, url: remoteUrl }),
  removeRemote: z.object({ ...root, name: gitRemoteName }),
  setRemoteUrl: z.object({ ...root, name: gitRemoteName, url: remoteUrl }),
  compare: z.object({ ...root, from: gitRevision, to: gitRevision }),
  blame: z.object({
    ...root,
    path: relative,
    revision: gitRevision.optional(),
  }),
  reflog: z.object({
    ...root,
    limit: z.number().int().min(1).max(200).default(50),
  }),
  applyPatch: z.object({
    ...root,
    patch: z.string().min(1).max(8000000),
    mode: z.enum(["stage", "unstage", "discard"]),
  }),
  submodules: z.object(root),
  submoduleUpdate: z.object({
    ...root,
    path: relative.optional(),
    credentials: gitCredentials,
  }),
  clean: z.object({ ...root, directories: z.boolean().default(true) }),
  commitPlan: z.object(targets),
  revertPlan: z.object(targets),
  commit: z.object({
    ...targets,
    fingerprint,
    message: z.string().trim().min(1).max(100000),
    credentials: gitCredentials,
  }),
  revert: z.object({ ...targets, fingerprint }),
  update: z.object({
    ...root,
    paths: z.array(relative).max(20000).default([""]),
    revision: gitRevision.default("HEAD"),
    mode: z.enum(["ff", "merge", "rebase"]).default("ff"),
    credentials: gitCredentials,
  }),
  fetch: z.object({
    ...root,
    remote: gitRemoteName.optional(),
    prune: z.boolean().optional(),
    credentials: gitCredentials,
  }),
  push: z.object({
    ...root,
    setUpstream: z.boolean().optional(),
    remote: gitRemoteName.optional(),
    force: z.boolean().optional(),
    tags: z.boolean().optional(),
    credentials: gitCredentials,
  }),
  branches: z.object(root),
  switchBranch: z.object({
    ...root,
    name: gitBranch,
    create: z.boolean().optional(),
    // A new branch may start from HEAD, a commit or an existing branch.
    from: z.union([gitRevision, gitBranch]).optional(),
  }),
  deleteBranch: z.object({
    ...root,
    name: gitBranch,
    force: z.boolean().optional(),
  }),
  merge: z.object({
    ...root,
    name: gitBranch,
    noFf: z.boolean().optional(),
    squash: z.boolean().optional(),
    credentials: gitCredentials,
  }),
  // 合并 / 变基前的只读预览：统计将要带入的更改，不改动工作副本。
  mergePreview: z.object({
    ...root,
    name: gitBranch,
    mode: z.enum(["merge", "rebase"]).default("merge"),
  }),
  // 作者头像按托管平台解析；只读查询，取不到时返回空映射。
  avatars: z.object({
    ...root,
    emails: z.array(z.string().max(320)).max(200),
  }),
  mergeAbort: z.object(root),
  rebase: z.object({
    ...root,
    name: z.union([gitBranch, gitRevision]),
    credentials: gitCredentials,
  }),
  rebaseControl: z.object({
    ...root,
    action: z.enum(["continue", "abort", "skip"]),
  }),
  inProgress: z.object(root),
  unstage: z.object(targets),
  stash: z.object({
    ...root,
    message: z.string().max(10000).optional(),
    includeUntracked: z.boolean().optional(),
    keepIndex: z.boolean().optional(),
  }),
  stashApply: z.object({ ...root, index: z.number().int().nonnegative() }),
  stashList: z.object(root),
  stashPop: z.object({ ...root, index: z.number().int().nonnegative() }),
  stashDrop: z.object({ ...root, index: z.number().int().nonnegative() }),
  add: z.object(targets),
  delete: z.object({ ...targets, backup: z.boolean().default(true) }),
  untrack: z.object(targets),
  untrackAndIgnore: z.object(targets),
  move: z.object({ ...root, path: relative, destination: relative }),
  cleanup: z.object(root),
  ignore: z.object({ ...root, directory: relative.default(""), patterns }),
  ignoreRules: z.object({ ...root, directory: relative.default("") }),
  ignorePreview: z.object({
    ...root,
    directory: relative.default(""),
    property: z.literal("gitignore"),
    value: z.string().max(100000),
  }),
  saveIgnoreRules: z.object({
    ...root,
    directory: relative.default(""),
    property: z.literal("gitignore"),
    value: z.string().max(100000),
    fingerprint,
  }),
  conflict: z.object({ ...root, path: relative }),
  resolve: z.object({
    ...root,
    path: relative,
    accept: z.enum(["working", "mine-full", "theirs-full", "base"]),
    content: z.string().max(10000000).optional(),
    encoding: z.string().optional(),
    fingerprint,
    kind: z.enum(["text", "tree"]),
  }),
  aiContext,
  backups: z.object(root),
  restoreBackup: z.object({
    ...root,
    backupId: z.string().regex(/^[a-f0-9-]{36}$/),
  }),
};
// Feature switches the renderer uses to hide what the active engine cannot do.
const capabilities = {
  svn: {
    vcs: "svn",
    lock: true,
    properties: true,
    cleanup: true,
    syncCommit: true,
    keepLocks: true,
    ignoreRules: true,
    ignoreScopes: ["svn:ignore", "svn:global-ignores"],
    branches: false,
    remote: false,
    stash: false,
    rebase: false,
    unstage: false,
    mergeAbort: false,
    tags: false,
    remotes: false,
    cherryPick: false,
    revertCommit: false,
    reset: false,
    amend: false,
    blame: false,
    reflog: false,
    hunkStaging: false,
    submodules: false,
    pullModes: [],
    clone: false,
    checkout: true,
    partialUpdate: true,
    revisionLabel: "revision",
    incomingUnit: "paths",
  },
  git: {
    vcs: "git",
    lock: false,
    properties: false,
    cleanup: true,
    syncCommit: false,
    keepLocks: false,
    ignoreRules: true,
    ignoreScopes: ["gitignore"],
    branches: true,
    remote: true,
    stash: true,
    rebase: true,
    unstage: true,
    mergeAbort: true,
    tags: true,
    remotes: true,
    cherryPick: true,
    revertCommit: true,
    reset: true,
    amend: true,
    blame: true,
    reflog: true,
    hunkStaging: true,
    submodules: true,
    pullModes: ["ff", "merge", "rebase"],
    clone: true,
    checkout: false,
    partialUpdate: false,
    revisionLabel: "sha",
    incomingUnit: "commits",
  },
};
const schemasFor = (vcs) => (vcs === "git" ? gitSchemas : schemas);
module.exports = {
  schemas,
  gitSchemas,
  schemasFor,
  capabilities,
  aiRequest,
  relative,
  revision,
  gitRevision,
};
