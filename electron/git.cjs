const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const iconv = require("iconv-lite");
const { Minimatch } = require("minimatch");
const { VcsError, decodeOutput } = require("./runner.cjs");
const { runGit } = require("./git-runner.cjs");
const { gitSchemas } = require("./contracts.cjs");
const { BackupStore } = require("./backup.cjs");
const { diffBudget, statusEntryBudget, limits } = require("./memory.cjs");
const { decode, hash } = require("./svn.cjs");

const empty = () => Buffer.alloc(0);
const slashes = (value) => value.replaceAll("\\", "/");
const PATH_ARG_LIMIT = 16000;
const UNSUPPORTED = new Set([
  "properties",
  "setProperty",
  "lock",
  "unlock",
  "syncCommit",
]);
const AI_LETTERS = {
  modified: "M",
  added: "A",
  deleted: "D",
  replaced: "R",
  conflicted: "C",
  missing: "!",
  unversioned: "?",
  ignored: "?",
};
const FATAL = new Set(["CANCELLED", "LIMIT", "ENGINE"]);

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
  );
}

function relativeArg(root, full) {
  return slashes(path.relative(root, full)) || ".";
}

function splitChunks(items, limit = PATH_ARG_LIMIT) {
  const chunks = [];
  let current = [];
  let length = 0;
  for (const item of items) {
    if (current.length && length + item.length + 1 > limit) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    current.push(item);
    length += item.length + 1;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function parseBranchHeader(buffer) {
  const state = {
    head: "",
    branch: "",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
  };
  for (const token of buffer.toString("utf8").split("\0")) {
    if (token.startsWith("# branch.oid ")) {
      const value = token.slice(13).trim();
      state.head = value === "(initial)" ? "" : value;
    } else if (token.startsWith("# branch.head ")) {
      const value = token.slice(14).trim();
      if (value === "(detached)") {
        state.detached = true;
        state.branch = "";
      } else state.branch = value;
    } else if (token.startsWith("# branch.upstream ")) {
      state.upstream = token.slice(18).trim() || null;
    } else if (token.startsWith("# branch.ab ")) {
      const match = /\+(\d+) -(\d+)/.exec(token);
      if (match) {
        state.ahead = Number(match[1]);
        state.behind = Number(match[2]);
      }
    }
  }
  return state;
}

function mapXY(x, y) {
  if (x === "R" || x === "C") return "replaced";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A") return "added";
  if (x === "M" || y === "M" || x === "T" || y === "T") return "modified";
  if (y === "A") return "added";
  return "modified";
}

// Parses `git status --porcelain=v2 -z` output. Porcelain v2 paths are always
// relative to the repository top level, so they are rebased onto the workspace.
function parseStatus(buffer, prefix) {
  const tokens = buffer.toString("utf8").split("\0");
  const entries = [];
  const local = (raw) => {
    if (!prefix) return raw;
    if (!raw.startsWith(prefix)) return null;
    return raw.slice(prefix.length);
  };
  const base = () => ({
    props: "none",
    revision: 0,
    treeConflict: false,
    copied: false,
    lock: null,
  });
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.startsWith("# ")) continue;
    if (token.startsWith("? ")) {
      const rel = local(token.slice(2));
      if (rel === null) continue;
      entries.push({
        ...base(),
        id: rel || ".",
        path: rel,
        status: "unversioned",
        staged: false,
      });
    } else if (token.startsWith("! ")) {
      const rel = local(token.slice(2));
      if (rel === null) continue;
      entries.push({
        ...base(),
        id: rel || ".",
        path: rel,
        status: "ignored",
        staged: false,
      });
    } else if (token.startsWith("u ")) {
      const parts = token.split(" ");
      const rel = local(parts.slice(10).join(" "));
      if (rel === null) continue;
      entries.push({
        ...base(),
        id: rel || ".",
        path: rel,
        status: "conflicted",
        staged: false,
      });
    } else if (token.startsWith("1 ")) {
      const parts = token.split(" ");
      const xy = parts[1] || "..";
      const rel = local(parts.slice(8).join(" "));
      if (rel === null) continue;
      entries.push({
        ...base(),
        id: rel || ".",
        path: rel,
        status: mapXY(xy[0], xy[1]),
        staged: xy[0] !== ".",
      });
    } else if (token.startsWith("2 ")) {
      const parts = token.split(" ");
      const xy = parts[1] || "..";
      const rel = local(parts.slice(9).join(" "));
      const origRaw = tokens[++i] ?? "";
      if (rel === null) continue;
      const orig = local(origRaw);
      const entry = {
        ...base(),
        id: rel || ".",
        path: rel,
        status: mapXY(xy[0], xy[1]),
        staged: xy[0] !== ".",
      };
      if (orig !== null) {
        entry.movedFrom = orig;
        entry.movedTo = rel;
      }
      entries.push(entry);
    }
  }
  return entries;
}

function parseLog(raw) {
  const tokens = raw.split("\0");
  const isSha = (token) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(token);
  const commits = [];
  let i = 0;
  while (i < tokens.length) {
    while (i < tokens.length && tokens[i] === "") i++;
    if (i >= tokens.length) break;
    if (!isSha(tokens[i])) {
      i++;
      continue;
    }
    const sha = tokens[i];
    const author = tokens[i + 1] || "未知作者";
    const date = tokens[i + 2] || "";
    const message = tokens[i + 3] || "";
    i += 4;
    const paths = [];
    while (i < tokens.length) {
      const token = tokens[i];
      if (token === "") {
        i++;
        continue;
      }
      if (isSha(token)) break;
      let status = token.startsWith("\n") ? token.slice(1) : token;
      if (!status) {
        i++;
        continue;
      }
      const code = status[0];
      if (code === "R" || code === "C") {
        const from = tokens[i + 1] ?? "";
        const to = tokens[i + 2] ?? "";
        i += 3;
        if (paths.length < limits.maxLogPathsPerCommit) {
          paths.push(
            code === "R"
              ? {
                  path: slashes(to),
                  action: "R",
                  kind: "file",
                  copyFrom: slashes(from),
                  copyRevision: undefined,
                }
              : {
                  path: slashes(to),
                  action: "A",
                  kind: "file",
                  copyFrom: slashes(from),
                  copyRevision: undefined,
                },
          );
        }
      } else if ("AMDTUX".includes(code)) {
        const file = tokens[i + 1] ?? "";
        i += 2;
        if (paths.length < limits.maxLogPathsPerCommit) {
          const action =
            code === "A"
              ? "A"
              : code === "D"
                ? "D"
                : code === "R"
                  ? "R"
                  : "M";
          paths.push({
            path: slashes(file).replace(/^\/+/, ""),
            action,
            kind: "file",
            copyRevision: undefined,
          });
        }
      } else i++;
    }
    commits.push({
      revision: sha,
      author,
      date,
      message: message.replace(/\s+$/, ""),
      paths,
    });
  }
  return commits;
}

function parseRepositoryPath(value) {
  if (typeof value !== "string" || value.includes("\0"))
    throw new VcsError("历史路径无效", "VALIDATION");
  const cleaned = slashes(value).replace(/^\/+/, "");
  const segments = cleaned.split("/");
  if (
    !cleaned ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        /^[a-zA-Z]:/.test(segment),
    )
  )
    throw new VcsError("历史路径无效", "VALIDATION");
  return cleaned;
}

async function readIfExists(file) {
  try {
    return (await fs.readFile(file, "utf8")).replace(/\r\n?/g, "\n");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

const ES_IGNORE = {
  "*": "\\*",
  "?": "\\?",
  "[": "\\[",
  "]": "\\]",
  "\\": "\\\\",
  "#": "\\#",
  "!": "\\!",
};

function escapeIgnore(name) {
  let out = "";
  for (const ch of name) out += ES_IGNORE[ch] || ch;
  if (out.endsWith(" ")) out = out.replace(/ +$/, (m) => "\\ ".repeat(m.length));
  return out;
}

async function appendIgnore(file, patterns) {
  const raw = (await readIfExists(file)) ?? "";
  const lines = new Set(raw.split("\n"));
  const additions = [];
  for (const pattern of patterns) {
    if (lines.has(pattern)) continue;
    lines.add(pattern);
    additions.push(pattern);
  }
  if (!additions.length) return;
  const base = raw === "" ? "" : raw.endsWith("\n") ? raw : raw + "\n";
  await fs.writeFile(file, base + additions.join("\n") + "\n", "utf8");
}

async function readIgnoreRules(root, directory) {
  const file = path.join(directory, ".gitignore");
  const ownText = (await readIfExists(file)) ?? "";
  const inherited = [];
  let cursor = directory;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    if (!isInside(root, parent)) break;
    const parentFile = path.join(parent, ".gitignore");
    const value = await readIfExists(parentFile);
    if (value !== null) inherited.push({ source: parentFile, value });
    cursor = parent;
    if (path.resolve(cursor) === path.resolve(root)) break;
  }
  const own = { gitignore: ownText };
  return {
    own,
    inherited,
    fingerprint: hash({ own, inherited }),
    file,
  };
}

function compileIgnoreRules(value) {
  const rules = [];
  for (const rawLine of String(value).replace(/\r\n?/g, "\n").split("\n")) {
    if (!rawLine.trim() || rawLine.startsWith("#")) continue;
    let line = rawLine.replace(/(?<!\\)\s+$/, "");
    if (!line) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    if (!line) continue;
    let directoryOnly = false;
    if (line.endsWith("/")) {
      directoryOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (!line) continue;
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    }
    if (line.includes("/")) anchored = true;
    if (!line) continue;
    rules.push({
      negate,
      directoryOnly,
      anchored,
      matcher: new Minimatch(line, {
        dot: true,
        nonegate: true,
        nocomment: true,
        platform: "linux",
      }),
    });
  }
  return rules;
}

function matchesIgnore(rules, relPath, isDirectory) {
  const segments = relPath.split("/");
  let ignored = false;
  for (const rule of rules) {
    let hit = false;
    if (rule.anchored) {
      const candidates = [];
      for (let i = 1; i < segments.length; i++)
        candidates.push(segments.slice(0, i).join("/"));
      if (!rule.directoryOnly || isDirectory) candidates.push(relPath);
      hit = candidates.some((candidate) => rule.matcher.match(candidate));
    } else {
      for (let i = 0; i < segments.length; i++) {
        const isLast = i === segments.length - 1;
        if (rule.directoryOnly && isLast && !isDirectory) continue;
        if (rule.matcher.match(segments[i])) {
          hit = true;
          break;
        }
      }
    }
    if (hit) ignored = !rule.negate;
  }
  return ignored;
}

function sliceUtf8(value, maxBytes) {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  let end = Math.max(0, Math.floor(maxBytes));
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

class GitService {
  constructor({ executable = "git", backupDirectory }) {
    this.executable = executable;
    this.roots = new Map();
    this.wcRoots = new Map();
    this.backup = new BackupStore(backupDirectory);
  }
  async version(executable = this.executable) {
    const output = decodeOutput(
      await runGit(executable, ["--version"]),
    ).trim();
    const match = /git version (\d+)\.(\d+)/i.exec(output);
    if (
      !match ||
      Number(match[1]) < 2 ||
      (Number(match[1]) === 2 && Number(match[2]) < 20)
    )
      throw new VcsError(`需要 Git 2.20+，当前为 ${output}`, "ENGINE");
    return output;
  }
  async inspect(directory) {
    const probe = async (args) => {
      try {
        return decodeOutput(
          await runGit(this.executable, args, { cwd: directory }),
        ).trim();
      } catch (error) {
        if (FATAL.has(error.code)) throw error;
        return null;
      }
    };
    const top = await probe(["rev-parse", "--show-toplevel"]);
    if (!top) throw new VcsError("请选择 Git 仓库目录", "VALIDATION");
    const selected = await fs.realpath(directory);
    const wcRoot = await fs.realpath(top);
    const url =
      (await probe(["config", "--get", "remote.origin.url"])) || "";
    let state = {
      head: "",
      branch: "",
      detached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
    };
    try {
      state = parseBranchHeader(
        await runGit(
          this.executable,
          ["status", "--porcelain=v2", "--branch", "-z", "-uno"],
          { cwd: directory },
        ),
      );
    } catch (error) {
      if (FATAL.has(error.code)) throw error;
    }
    return {
      path: selected,
      wcRoot,
      name: path.basename(selected),
      url,
      repositoryRoot: url,
      uuid: "",
      revision: 0,
      vcs: "git",
      branch: state.branch,
      head: state.head,
      detached: state.detached,
      upstream: state.upstream,
      ahead: state.ahead,
      behind: state.behind,
    };
  }
  register(workspace) {
    this.roots.set(workspace.id, path.resolve(workspace.path));
    this.wcRoots.set(
      workspace.id,
      path.resolve(workspace.wcRoot || workspace.path),
    );
  }
  async guard(root, relative) {
    if (
      typeof relative !== "string" ||
      relative.includes("\0") ||
      relative.includes("\n") ||
      relative.includes("\r") ||
      relative.split(/[\\/]/).some(
        (segment) =>
          segment === ".." || segment.toLowerCase() === ".git",
      ) ||
      path.isAbsolute(relative) ||
      /^[a-zA-Z]:/.test(relative)
    )
      throw new VcsError("非法工作副本路径", "VALIDATION");
    const full = path.resolve(root, relative || ".");
    if (!isInside(root, full))
      throw new VcsError("路径超出工作副本", "VALIDATION");
    let cursor = full;
    while (cursor !== root) {
      try {
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink())
          throw new VcsError("不允许操作符号链接路径", "VALIDATION");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) throw new VcsError("路径边界错误", "VALIDATION");
      cursor = parent;
    }
    return full;
  }
  async execute(method, input, signal, onProgress = () => {}) {
    if (UNSUPPORTED.has(method))
      throw new VcsError("Git 模式不支持此操作", "VALIDATION");
    if (!gitSchemas[method]) throw new VcsError("不支持的操作", "VALIDATION");
    const p = gitSchemas[method].parse(input);
    const root = this.roots.get(p.workspaceId);
    if (!root) throw new VcsError("工作副本未注册", "VALIDATION");
    const cli = (args, extra = {}) =>
      runGit(this.executable, args, {
        cwd: root,
        signal,
        credentials: p.credentials,
        progress: (bytes) => onProgress({ bytes }),
        ...extra,
      });
    const text = async (args, extra) => decodeOutput(await cli(args, extra));

    let prefixCache;
    const getPrefix = async () => {
      if (prefixCache !== undefined) return prefixCache;
      try {
        prefixCache = slashes(
          (await text(["rev-parse", "--show-prefix"])).trim(),
        );
      } catch (error) {
        if (FATAL.has(error.code)) throw error;
        prefixCache = "";
      }
      return prefixCache;
    };
    const toRepoPath = async (rel) => `${await getPrefix()}${slashes(rel)}`;
    const revParseHead = async () => {
      try {
        return (await text(["rev-parse", "--verify", "HEAD"])).trim();
      } catch (error) {
        if (FATAL.has(error.code)) throw error;
        return "";
      }
    };
    const branchState = async () =>
      parseBranchHeader(
        await cli(["status", "--porcelain=v2", "--branch", "-z", "-uno"]),
      );
    const originUrl = async () => {
      try {
        return (await text(["config", "--get", "remote.origin.url"])).trim();
      } catch (error) {
        if (FATAL.has(error.code)) throw error;
        return "";
      }
    };

    const status = async (showIgnored = false) => {
      const prefix = await getPrefix();
      const args = [
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "-uall",
      ];
      if (showIgnored) args.push("--ignored");
      const entries = parseStatus(await cli(args), prefix);
      const budget = statusEntryBudget();
      if (entries.length > budget)
        throw new VcsError(
          `工作区变更超过 ${budget} 项上限，为控制内存已停止加载；请缩小范围或使用命令行`,
          "LIMIT",
        );
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(entries.length, 8) }, async () => {
          while (cursor < entries.length) {
            if (signal?.aborted)
              throw new VcsError("操作已取消", "CANCELLED");
            const entry = entries[cursor++];
            const full = path.resolve(root, entry.path);
            if (!isInside(root, full))
              throw new VcsError("路径超出工作副本", "VALIDATION");
            const stat = await fs.lstat(full).catch((error) => {
              if (
                ["ENOENT", "EACCES", "EPERM", "EINVAL", "ENOTDIR"].includes(
                  error.code,
                )
              )
                return null;
              throw error;
            });
            entry.directory = stat ? stat.isDirectory() : false;
            entry.symlink = stat ? stat.isSymbolicLink() : false;
          }
        }),
      );
      return entries;
    };

    const guarded = async (list) =>
      Promise.all(
        list.map(async (rel) => {
          const full = await this.guard(root, rel);
          return { full, rel: relativeArg(root, full) };
        }),
      );

    const inHead = async (rel) => {
      const repoPath = await toRepoPath(rel);
      try {
        await cli(["cat-file", "-e", `HEAD:${repoPath}`]);
        return true;
      } catch (error) {
        if (FATAL.has(error.code)) throw error;
        return false;
      }
    };

    const snapshot = async (entries) => {
      const rows = [];
      for (const entry of entries) {
        const full = await this.guard(root, entry.path);
        let stat;
        try {
          stat = await fs.lstat(full);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        rows.push([
          entry.path,
          entry.status,
          entry.staged,
          stat?.mtimeMs,
          stat?.size,
        ]);
      }
      return hash(rows);
    };

    const selectedBy = (entryPath) =>
      p.paths.some(
        (chosen) =>
          chosen === "" ||
          entryPath === chosen ||
          entryPath.startsWith(chosen + "/"),
      );

    const plan = async (operation, { allowEmpty = false } = {}) => {
      const all = await status();
      let chosen = all.filter((entry) => selectedBy(entry.path));
      if (operation === "commit") {
        if (chosen.some((entry) => entry.status === "conflicted"))
          throw new VcsError(
            "所选文件包含冲突项，请先解决后再提交",
            "VALIDATION",
          );
        chosen.sort((a, b) => a.path.localeCompare(b.path));
        if (!chosen.length) {
          if (allowEmpty)
            return {
              entries: [],
              paths: [],
              fingerprint: await snapshot([]),
              warnings: [],
            };
          throw new VcsError("所选路径没有可操作的变更，请刷新", "VALIDATION");
        }
        const extras = [
          ...new Set(
            chosen
              .map((entry) => entry.movedFrom)
              .filter(
                (moved) =>
                  moved && !chosen.some((entry) => entry.path === moved),
              ),
          ),
        ];
        const paths = [
          ...new Set([...chosen.map((entry) => entry.path), ...extras]),
        ].sort((a, b) => a.localeCompare(b));
        return {
          entries: chosen,
          paths,
          fingerprint: await snapshot(chosen),
          warnings: chosen.some((entry) => entry.status === "deleted")
            ? ["删除将包含所选路径下的全部内容，请核对影响范围。"]
            : [],
        };
      }
      chosen = chosen.filter(
        (entry) => !["unversioned", "ignored"].includes(entry.status),
      );
      chosen.sort((a, b) => a.path.localeCompare(b.path));
      if (!chosen.length) {
        if (allowEmpty)
          return {
            entries: [],
            paths: [],
            fingerprint: await snapshot([]),
            warnings: [],
          };
        throw new VcsError("所选路径没有可操作的变更，请刷新", "VALIDATION");
      }
      return {
        entries: chosen,
        paths: chosen.map((entry) => entry.path),
        fingerprint: await snapshot(chosen),
        warnings: chosen.some((entry) => entry.status === "deleted")
          ? ["删除将包含所选路径下的全部内容，请核对影响范围。"]
          : [],
      };
    };

    const parseNameStatus = async (args) => {
      const prefix = await getPrefix();
      const tokens = (await cli(args)).toString("utf8").split("\0");
      const local = (raw) => {
        if (!prefix) return raw;
        if (!raw.startsWith(prefix)) return null;
        return raw.slice(prefix.length);
      };
      const files = [];
      for (let i = 0; i < tokens.length; ) {
        const code = tokens[i++];
        if (!code) continue;
        const kind = code[0];
        if (kind === "R" || kind === "C") {
          const from = tokens[i++] ?? "";
          const to = tokens[i++] ?? "";
          const localTo = local(to);
          if (localTo === null) continue;
          files.push({
            path: localTo,
            from: local(from) ?? undefined,
            status: kind,
          });
        } else {
          const raw = tokens[i++] ?? "";
          const localPath = local(raw);
          if (localPath === null) continue;
          files.push({ path: localPath, status: kind });
        }
      }
      return files;
    };

    const diffFiles = async (range, targets, conflicted) => {
      const raw = await parseNameStatus([
        "diff",
        "--name-status",
        "-z",
        range,
        "--",
        ...targets,
      ]);
      return raw.map((file) =>
        conflicted.has(file.path)
          ? { path: file.path, status: "C", conflict: true }
          : { path: file.path, status: file.status, conflict: false },
      );
    };

    switch (method) {
      case "info": {
        const state = await branchState();
        const url = await originUrl();
        const top = await fs.realpath(
          (await text(["rev-parse", "--show-toplevel"])).trim(),
        );
        return {
          vcs: "git",
          url,
          repositoryRoot: url,
          uuid: "",
          revision: 0,
          path: root,
          wcRoot: top,
          branch: state.branch,
          head: state.head,
          detached: state.detached,
          upstream: state.upstream,
          ahead: state.ahead,
          behind: state.behind,
        };
      }
      case "status":
        return status(!!p.showIgnored);
      case "incoming": {
        await text(["fetch", "--prune"]);
        const state = await branchState();
        if (!state.upstream)
          return {
            count: 0,
            paths: [],
            checkedAt: new Date().toISOString(),
            ahead: 0,
            behind: 0,
            branch: state.branch,
            upstream: null,
          };
        const behind =
          Number((await text(["rev-list", "--count", "HEAD..@{u}"])).trim()) ||
          0;
        const ahead =
          Number((await text(["rev-list", "--count", "@{u}..HEAD"])).trim()) ||
          0;
        return {
          count: behind,
          paths: [],
          checkedAt: new Date().toISOString(),
          ahead,
          behind,
          branch: state.branch,
          upstream: state.upstream,
        };
      }
      case "tree": {
        const directory = await this.guard(root, p.path);
        return (await fs.readdir(directory, { withFileTypes: true }))
          .filter(
            (entry) =>
              entry.name.toLowerCase() !== ".git" && !entry.isSymbolicLink(),
          )
          .map((entry) => ({
            path: relativeArg(root, path.join(directory, entry.name)),
            name: entry.name,
            directory: entry.isDirectory(),
          }))
          .sort(
            (a, b) =>
              Number(b.directory) - Number(a.directory) ||
              a.name.localeCompare(b.name),
          );
      }
      case "commitPlan":
        return plan("commit");
      case "revertPlan":
        return plan("revert");
      case "commit": {
        const current = await plan("commit", { allowEmpty: true });
        if (!current.paths.length)
          throw new VcsError("没有可提交的变更", "VALIDATION");
        if (current.fingerprint !== p.fingerprint)
          throw new VcsError(
            "文件状态已变化，请重新预览提交范围",
            "STALE",
          );
        const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-commit-"));
        try {
          const messageFile = path.join(temp, "message");
          await fs.writeFile(messageFile, p.message, {
            encoding: "utf8",
            mode: 0o600,
          });
          // Rename sources (movedFrom) are only passed to the commit pathspec:
          // they no longer exist in the index or worktree, so git add would reject them.
          const addPaths = current.entries.map((entry) => entry.path);
          for (const chunk of splitChunks(addPaths))
            await cli(["add", "-A", "--", ...chunk]);
          const total = current.paths.reduce(
            (sum, item) => sum + item.length + 1,
            0,
          );
          let output;
          const commitArgs = (pathArgs) => [
            "commit",
            "--file",
            messageFile,
            ...pathArgs,
          ];
          try {
            if (total > PATH_ARG_LIMIT) {
              const listFile = path.join(temp, "paths");
              await fs.writeFile(listFile, current.paths.join("\0") + "\0", {
                encoding: "utf8",
                mode: 0o600,
              });
              try {
                output = decodeOutput(
                  await cli(
                    commitArgs([
                      `--pathspec-from-file=${listFile}`,
                      "--pathspec-file-nul",
                    ]),
                  ),
                );
              } catch (error) {
                if (
                  !/unknown option|unknown switch|invalid option|usage: git commit/i.test(
                    error.message,
                  )
                )
                  throw error;
                // Very old Git lacks --pathspec-from-file; the paths were
                // already staged in chunks above, so attempt one commit.
                output = decodeOutput(
                  await cli(commitArgs(["--", ...current.paths])),
                );
              }
            } else {
              output = decodeOutput(
                await cli(commitArgs(["--", ...current.paths])),
              );
            }
          } catch (error) {
            if (/nothing to commit|no changes added to commit/i.test(error.message))
              throw new VcsError("没有可提交的变更", "VALIDATION");
            throw error;
          }
          const sha = (await text(["rev-parse", "HEAD"])).trim();
          return { output, paths: current.paths, sha };
        } finally {
          await fs.rm(temp, { recursive: true, force: true });
        }
      }
      case "revert": {
        const current = await plan("revert");
        if (current.fingerprint !== p.fingerprint)
          throw new VcsError(
            "文件状态已变化，请重新预览还原范围",
            "STALE",
          );
        const backup = await this.backup.create(
          root,
          current.paths.map((rel) => path.resolve(root, rel)),
          "还原前备份",
        );
        const reset = [];
        const checkout = [];
        for (const entry of current.entries)
          (await inHead(entry.path) ? checkout : reset).push(entry.path);
        for (const chunk of splitChunks(reset))
          await cli(["reset", "-q", "HEAD", "--", ...chunk]);
        for (const chunk of splitChunks(checkout))
          await cli(["checkout", "HEAD", "--", ...chunk]);
        return {
          backupId: backup.id,
          output: "已还原。新增文件和未跟踪文件不会被删除。",
        };
      }
      case "update": {
        const selected = p.paths.length ? p.paths : [""];
        const targets = [];
        for (const rel of selected) {
          const full = await this.guard(root, rel);
          const local = relativeArg(root, full);
          if (!targets.includes(local)) targets.push(local);
        }
        const before = await revParseHead();
        if (p.revision !== "HEAD") {
          const outputs = [];
          for (const chunk of splitChunks(targets))
            outputs.push(
              decodeOutput(
                await cli([
                  "restore",
                  `--source=${p.revision}`,
                  "--staged",
                  "--worktree",
                  "--",
                  ...chunk,
                ]),
              ),
            );
          const head = (await revParseHead()) || before;
          const files = await diffFiles("HEAD", targets, new Set());
          return {
            output: outputs.join("").trim() || `已还原到提交 ${p.revision}。`,
            files,
            mode: p.mode,
            head,
          };
        }
        let output = "";
        try {
          output = await text(
            ["pull", p.mode === "merge" ? "--no-rebase" : "--ff-only"],
            { credentials: p.credentials },
          );
        } catch (error) {
          if (p.mode === "merge" && error.code === "CONFLICT")
            output = error.message;
          else throw error;
        }
        const head = (await revParseHead()) || before;
        let files = [];
        if (head && before && head !== before)
          files = await diffFiles(`${before}..HEAD`, ["."], new Set());
        const conflicts = (await status()).filter(
          (entry) => entry.status === "conflicted",
        );
        for (const entry of conflicts) {
          const existing = files.find((file) => file.path === entry.path);
          if (existing) {
            existing.conflict = true;
            existing.status = "C";
          } else
            files.push({ path: entry.path, status: "C", conflict: true });
        }
        return { output, files, mode: p.mode, head };
      }
      case "fetch":
        return {
          output: await text(["fetch", "--prune", "--tags"], {
            credentials: p.credentials,
          }),
        };
      case "push": {
        const state = await branchState();
        if (state.detached || !state.branch)
          throw new VcsError("当前不在任何分支上，无法推送", "VALIDATION");
        const args = p.setUpstream
          ? ["push", "--set-upstream", "origin", state.branch]
          : ["push"];
        const output = await text(args, { credentials: p.credentials });
        const after = await branchState();
        return {
          output,
          branch: after.branch || state.branch,
          upstream: after.upstream,
        };
      }
      case "branches": {
        const state = await branchState();
        const raw = await text([
          "for-each-ref",
          "--format=%(refname:short)%00%(objectname)%00%(upstream:short)%00%(HEAD)",
          "refs/heads",
        ]);
        const branches = raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [name, sha, upstream, head] = line.split("\0");
            return {
              name,
              current:
                head === "*" || (!state.detached && name === state.branch),
              sha,
              upstream: upstream || null,
            };
          });
        const names = (await text(["remote"]))
          .split(/\r?\n/)
          .map((name) => name.trim())
          .filter(Boolean);
        const remotes = [];
        for (const name of names) {
          let url = "";
          try {
            url = (await text(["remote", "get-url", name])).trim();
          } catch (error) {
            if (FATAL.has(error.code)) throw error;
            url = "";
          }
          remotes.push({ name, url });
        }
        return {
          current: state.detached ? "" : state.branch,
          detached: state.detached,
          branches,
          remotes,
        };
      }
      case "switchBranch": {
        const args = p.create
          ? ["switch", "-c", p.name, ...(p.from ? [p.from] : [])]
          : ["switch", p.name];
        return { output: await text(args), branch: p.name };
      }
      case "deleteBranch": {
        const state = await branchState();
        if (!state.detached && state.branch === p.name)
          throw new VcsError("不能删除当前分支", "VALIDATION");
        return {
          output: await text(["branch", p.force ? "-D" : "-d", p.name]),
        };
      }
      case "merge": {
        const before = await revParseHead();
        let output = "";
        let conflicted = false;
        try {
          output = await text(["merge", "--no-edit", p.name], {
            credentials: p.credentials,
          });
        } catch (error) {
          if (error.code === "CONFLICT") {
            conflicted = true;
            output = error.message;
          } else throw error;
        }
        let files = [];
        let conflicts = [];
        if (conflicted) {
          const changes = await status();
          conflicts = changes
            .filter((entry) => entry.status === "conflicted")
            .map((entry) => entry.path);
          const set = new Set(conflicts);
          files = await diffFiles("HEAD", ["."], set);
          for (const rel of conflicts)
            if (!files.some((file) => file.path === rel))
              files.push({ path: rel, status: "C", conflict: true });
        } else {
          if (before) {
            const head = await revParseHead();
            if (head && head !== before)
              files = await diffFiles(`${before}..HEAD`, ["."], new Set());
          }
        }
        return { output, files, conflicts };
      }
      case "stash": {
        const changes = await status();
        if (!changes.length)
          throw new VcsError("没有可暂存的本地修改", "VALIDATION");
        const args = [
          "stash",
          "push",
          "--include-untracked",
          ...(p.message ? ["-m", p.message] : []),
        ];
        const output = await text(args);
        if (/No local changes to save/i.test(output))
          throw new VcsError("没有可暂存的本地修改", "VALIDATION");
        return { output };
      }
      case "stashList": {
        const raw = await text([
          "stash",
          "list",
          "--format=%H%x00%aI%x00%gs",
        ]);
        return raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line, index) => {
            const [sha, date, ...rest] = line.split("\0");
            return {
              index,
              message: rest.join("\0").trim(),
              date,
              sha,
            };
          });
      }
      case "stashPop": {
        let output = "";
        let conflicted = false;
        try {
          output = await text(["stash", "pop", `stash@{${p.index}}`]);
        } catch (error) {
          if (error.code === "CONFLICT") {
            conflicted = true;
            output = error.message;
          } else throw error;
        }
        const conflicts = conflicted
          ? (await status())
              .filter((entry) => entry.status === "conflicted")
              .map((entry) => entry.path)
          : [];
        return { output, conflicts };
      }
      case "stashDrop":
        return {
          output: await text(["stash", "drop", `stash@{${p.index}}`]),
          conflicts: [],
        };
      case "add": {
        const list = await guarded(p.paths);
        const chunks = splitChunks(list.map((item) => item.rel));
        const outputs = [];
        for (const chunk of chunks)
          outputs.push(
            decodeOutput(await cli(["add", "-A", "--", ...chunk])),
          );
        return { output: outputs.join("") };
      }
      case "delete": {
        const list = await guarded(p.paths);
        if (list.some((item) => item.full === root))
          throw new VcsError("不能删除工作副本根目录", "VALIDATION");
        const backup =
          p.backup === false
            ? null
            : await this.backup.create(
                root,
                list.map((item) => item.full),
                "删除前备份",
              );
        const outputs = [];
        for (const chunk of splitChunks(list.map((item) => item.rel)))
          outputs.push(
            decodeOutput(await cli(["rm", "-f", "--", ...chunk])),
          );
        return { backupId: backup?.id, output: outputs.join("") };
      }
      case "untrackAndIgnore":
      case "untrack": {
        const list = await guarded(p.paths);
        if (list.some((item) => item.full === root))
          throw new VcsError("不能停止跟踪工作副本根目录", "VALIDATION");
        const unique = [
          ...new Map(list.map((item) => [item.rel, item])).values(),
        ].sort((a, b) => a.rel.length - b.rel.length);
        const chosen = [];
        for (const item of unique) {
          if (chosen.some((parent) => item.rel.startsWith(parent.rel + "/")))
            continue;
          chosen.push(item);
        }
        const outputs = [];
        for (const chunk of splitChunks(chosen.map((item) => item.rel)))
          outputs.push(
            decodeOutput(
              await cli(["rm", "--cached", "-r", "--force", "--", ...chunk]),
            ),
          );
        if (method === "untrackAndIgnore") {
          const byDirectory = new Map();
          for (const item of chosen) {
            const dirname = path.posix.dirname(item.rel);
            const directory = dirname === "." ? "" : dirname;
            if (!byDirectory.has(directory))
              byDirectory.set(directory, []);
            byDirectory
              .get(directory)
              .push(escapeIgnore(path.posix.basename(item.rel)));
          }
          try {
            for (const [directory, patterns] of byDirectory) {
              const dirFull = directory
                ? await this.guard(root, directory)
                : root;
              await appendIgnore(path.join(dirFull, ".gitignore"), patterns);
            }
          } catch (error) {
            throw new VcsError(
              "已停止跟踪并保留本地内容，但忽略规则未保存，请刷新后补充忽略规则。" +
                error.message,
              error.code || "GIT",
            );
          }
        }
        return { output: outputs.join("") };
      }
      case "move": {
        if (!p.path || !p.destination || p.path === p.destination)
          throw new VcsError("请输入不同的源和目标路径", "VALIDATION");
        const source = await this.guard(root, p.path);
        const destination = await this.guard(root, p.destination);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        return {
          output: decodeOutput(
            await cli([
              "mv",
              "--",
              relativeArg(root, source),
              relativeArg(root, destination),
            ]),
          ),
        };
      }
      case "cleanup":
        await cli(["gc", "--auto", "--quiet"]);
        return { output: "整理完成。未删除任何未跟踪或忽略的文件。" };
      case "ignore": {
        const directory = await this.guard(root, p.directory);
        const stat = await fs.stat(directory).catch(() => null);
        if (!stat?.isDirectory())
          throw new VcsError("忽略规则只能设置在目录上", "VALIDATION");
        await appendIgnore(path.join(directory, ".gitignore"), p.patterns);
        return { output: "已保存忽略规则。" };
      }
      case "ignoreRules": {
        const directory = await this.guard(root, p.directory);
        const stat = await fs.stat(directory).catch(() => null);
        if (!stat?.isDirectory())
          throw new VcsError("忽略规则只能设置在目录上", "VALIDATION");
        return readIgnoreRules(root, directory);
      }
      case "ignorePreview": {
        const target = await this.guard(root, p.directory);
        const stat = await fs.stat(target).catch(() => null);
        if (!stat?.isDirectory())
          throw new VcsError("忽略规则只能设置在目录上", "VALIDATION");
        const rules = compileIgnoreRules(p.value);
        const prefix = await getPrefix();
        const pathArg = relativeArg(root, target);
        const entries = parseStatus(
          await cli([
            "status",
            "--porcelain=v2",
            "-z",
            "--ignored=matching",
            "-uall",
            "--",
            pathArg,
          ]),
          prefix,
        );
        const limit = 5000;
        let scanned = 0;
        let truncated = false;
        const matches = [];
        const seen = new Set();
        const inspect = async (full) => {
          if (signal?.aborted) throw new VcsError("操作已取消", "CANCELLED");
          if (scanned >= limit) {
            truncated = true;
            return;
          }
          const info = await fs.lstat(full).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (
            !info ||
            info.isSymbolicLink() ||
            path.basename(full).toLowerCase() === ".git"
          )
            return;
          if (!isInside(target, full)) return;
          scanned++;
          const rel = slashes(path.relative(target, full));
          if (!rel) return;
          const isDirectory = info.isDirectory();
          if (matchesIgnore(rules, rel, isDirectory)) {
            matches.push({ path: rel, directory: isDirectory });
            return;
          }
          if (isDirectory) {
            let children = [];
            try {
              children = (await fs.readdir(full)).sort();
            } catch (error) {
              if (["EACCES", "EPERM", "ENOENT"].includes(error.code)) return;
              throw error;
            }
            for (const child of children) {
              if (truncated) break;
              if (child.toLowerCase() === ".git") continue;
              await inspect(path.join(full, child));
            }
          }
        };
        for (const entry of entries) {
          if (!["unversioned", "ignored"].includes(entry.status)) continue;
          const full = path.resolve(root, entry.path);
          if (!isInside(target, full) || seen.has(full)) continue;
          seen.add(full);
          await inspect(full);
          if (truncated) break;
        }
        return { matches, scanned, truncated, limit };
      }
      case "saveIgnoreRules": {
        const target = await this.guard(root, p.directory);
        const stat = await fs.stat(target).catch(() => null);
        if (!stat?.isDirectory())
          throw new VcsError("忽略规则只能设置在目录上", "VALIDATION");
        const current = await readIgnoreRules(root, target);
        if (current.fingerprint !== p.fingerprint)
          throw new VcsError(
            "规则已被其他操作修改，请重新加载后编辑",
            "STALE",
          );
        const file = path.join(target, ".gitignore");
        const normalized = p.value.replace(/\r\n?/g, "\n");
        if (!normalized.trim()) await fs.rm(file, { force: true });
        else {
          const body = normalized.endsWith("\n")
            ? normalized
            : normalized + "\n";
          await fs.writeFile(file, body, "utf8");
        }
        return readIgnoreRules(root, target);
      }
      case "diff": {
        const max = diffBudget(p.loadLarge);
        const prefix = await getPrefix();
        let before = empty();
        let after = empty();
        let directory = false;
        try {
          if (p.oldRevision !== undefined && p.newRevision !== undefined) {
            const repoPath = parseRepositoryPath(
              p.repositoryPath ?? p.path,
            );
            const cat = async (revision) => {
              try {
                return await cli(["show", `${revision}:${repoPath}`], {
                  maxBytes: max,
                });
              } catch (error) {
                if (error.code === "LIMIT" || error.code === "CANCELLED")
                  throw error;
                if (/does not exist in|exists on disk, but not in/i.test(error.message))
                  return empty();
                throw error;
              }
            };
            [before, after] = await Promise.all([
              cat(p.oldRevision),
              cat(p.newRevision),
            ]);
          } else {
            const full = await this.guard(root, p.path);
            const stat = await fs.stat(full).catch((error) => {
              if (error.code === "ENOENT" || error.code === "ENOTDIR")
                return null;
              throw error;
            });
            directory = !!stat?.isDirectory();
            if (!directory) {
              if ((stat?.size || 0) > max)
                return {
                  path: p.path,
                  large: true,
                  size: stat.size,
                  before: "",
                  after: "",
                };
              if (stat) after = await fs.readFile(full);
              const repoPath = `${prefix}${slashes(p.path)}`;
              try {
                before = await cli(["show", `HEAD:${repoPath}`], {
                  maxBytes: max,
                });
              } catch (error) {
                if (error.code === "LIMIT" || error.code === "CANCELLED")
                  throw error;
                if (error.code === "ENGINE") throw error;
                // Missing from HEAD (untracked, newly added, or no commits yet).
                before = empty();
              }
            }
          }
        } catch (error) {
          if (error.code === "LIMIT")
            return { path: p.path, large: true, before: "", after: "" };
          throw error;
        }
        const a = decode(before, p.encoding);
        const b = decode(after, p.encoding);
        return {
          path: p.path,
          before: a.text,
          after: b.text,
          binary: !!(a.binary || b.binary),
          directory,
          encoding: b.encoding === "binary" ? a.encoding : b.encoding,
          eol: /\r\n/.test(b.text || a.text) ? "CRLF" : "LF",
          properties: "",
          oldBytes: before.length,
          newBytes: after.length,
          additions: Math.max(
            0,
            b.text.split("\n").length - a.text.split("\n").length,
          ),
          deletions: Math.max(
            0,
            a.text.split("\n").length - b.text.split("\n").length,
          ),
        };
      }
      case "log": {
        if (p.path) await this.guard(root, p.path);
        const format = "%H%x00%an%x00%aI%x00%B%x00";
        return parseLog(
          (
            await cli([
              "log",
              `--max-count=${p.limit}`,
              `--skip=${p.start || 0}`,
              "--date=iso-strict",
              "--name-status",
              "-M",
              "-z",
              `--format=${format}`,
              "--",
              p.path || ".",
            ])
          ).toString("utf8"),
        );
      }
      case "conflict": {
        const entries = await status();
        const entry = entries.find(
          (item) => item.path === p.path && item.status === "conflicted",
        );
        if (!entry)
          throw new VcsError("此路径没有未解决的冲突", "VALIDATION");
        const full = await this.guard(root, p.path);
        const repoPath = await toRepoPath(entry.path);
        const stage = async (stageNumber) => {
          try {
            return await cli(["show", `:${stageNumber}:${repoPath}`]);
          } catch (error) {
            if (error.code === "CANCELLED" || error.code === "LIMIT")
              throw error;
            return null;
          }
        };
        const [base, ours, theirs] = await Promise.all([
          stage(1),
          stage(2),
          stage(3),
        ]);
        const files = {};
        if (base) files["prev-base-file"] = decode(base);
        if (ours) files["prev-wc-file"] = decode(ours);
        if (theirs) files["cur-base-file"] = decode(theirs);
        const current = await fs.readFile(full).catch((error) => {
          if (error.code === "ENOENT" || error.code === "EISDIR")
            return empty();
          throw error;
        });
        return {
          conflicts: [],
          tree: undefined,
          files,
          current: decode(current),
          fingerprint: hash(current),
          kinds: [ours && theirs ? "text" : "tree"],
        };
      }
      case "resolve": {
        const entries = await status();
        const entry = entries.find(
          (item) => item.path === p.path && item.status === "conflicted",
        );
        if (!entry)
          throw new VcsError(
            "此冲突已被其他操作处理，请刷新后重新检查",
            "STALE",
          );
        const full = await this.guard(root, p.path);
        const current = await fs.readFile(full).catch((error) => {
          if (error.code === "ENOENT" || error.code === "EISDIR")
            return empty();
          throw error;
        });
        if (hash(current) !== p.fingerprint)
          throw new VcsError(
            "冲突文件已被外部修改，请重新打开冲突面板",
            "STALE",
          );
        if (p.kind === "tree" && p.accept !== "working")
          throw new VcsError(
            "树冲突仅支持修复结构后确认当前工作副本",
            "VALIDATION",
          );
        await this.backup.create(root, [full], "冲突解决前备份");
        if (p.accept === "working") {
          if (p.content !== undefined) {
            if (p.kind !== "text")
              throw new VcsError(
                "只有文本冲突可以写入合并结果",
                "VALIDATION",
              );
            if (/^(<{7}|={7}|>{7}|\|{7})/m.test(p.content))
              throw new VcsError("合并结果仍包含冲突标记", "VALIDATION");
            const decoded = decode(current);
            if (decoded.binary)
              throw new VcsError(
                "二进制冲突不能作为文本保存",
                "VALIDATION",
              );
            let next = iconv.encode(p.content, decoded.encoding);
            if (
              decoded.bom &&
              !next.subarray(0, 3).equals(Buffer.from([239, 187, 191]))
            )
              next = Buffer.concat([
                Buffer.from([239, 187, 191]),
                next,
              ]);
            await fs.writeFile(full, next);
          }
        } else if (p.accept === "mine-full") {
          await cli(["checkout", "--ours", "--", p.path]);
        } else if (p.accept === "theirs-full") {
          await cli(["checkout", "--theirs", "--", p.path]);
        } else if (p.accept === "base") {
          const repoPath = await toRepoPath(entry.path);
          let base;
          try {
            base = await cli(["show", `:1:${repoPath}`]);
          } catch (error) {
            throw new VcsError(
              "没有可用的共同基线版本，请选择其他解决方式",
              "VALIDATION",
            );
          }
          await fs.writeFile(full, base);
        }
        await cli(["add", "-A", "--", p.path]);
        return { output: `已解决冲突：${p.path}` };
      }
      case "aiContext": {
        const all = await status();
        const selected = p.paths?.length
          ? all.filter((entry) =>
              p.paths.some(
                (chosen) =>
                  chosen === "" ||
                  entry.path === chosen ||
                  entry.path.startsWith(chosen + "/"),
              ),
            )
          : all;
        const visible = selected.filter(
          (entry) => entry.status !== "ignored",
        );
        let entries = visible;
        let source = "working";
        if (p.staged !== false) {
          const staged = visible.filter((entry) => entry.staged === true);
          if (staged.length) {
            // Keep unresolved conflicts alongside staged entries so the
            // assistant still sees them; otherwise describe only the index.
            entries = visible.filter(
              (entry) =>
                entry.staged === true || entry.status === "conflicted",
            );
            source = "staged";
          }
        }
        if (!entries.length)
          throw new VcsError("没有可分析的变更", "VALIDATION");
        const overview = entries
          .map(
            (entry) =>
              `${AI_LETTERS[entry.status] || "?"} ${entry.path}`,
          )
          .join("\n");
        const diffPaths = entries
          .filter((entry) => entry.status !== "unversioned")
          .map((entry) => entry.path);
        let diffText = "";
        if (diffPaths.length) {
          const baseArgs =
            source === "staged"
              ? ["diff", "--cached", "-U3"]
              : ["diff", "-U3"];
          // git diff has no --pathspec-from-file option (verified on Git 2.52),
          // so very long path lists are split into chunks and concatenated.
          const outputs = [];
          for (const chunk of splitChunks(diffPaths))
            outputs.push(
              decodeOutput(await cli([...baseArgs, "--", ...chunk])),
            );
          diffText = outputs.join("");
        }
        const cap = limits.maxAiContextBytes;
        const base = [
          `# 变更概览（${entries.length} 个路径）`,
          overview,
          "",
          "# 差异",
        ].join("\n");
        const suffix = "\n…（差异超过上限，已截断）";
        let truncated = false;
        let text = diffText ? base + "\n" + diffText : base;
        if (Buffer.byteLength(text, "utf8") > cap) {
          truncated = true;
          if (diffText) {
            const room = Math.max(
              0,
              cap - Buffer.byteLength(base + suffix, "utf8"),
            );
            text = base + sliceUtf8(diffText, room) + suffix;
          } else text = sliceUtf8(base, cap);
        }
        return {
          text,
          files: entries.length,
          truncated,
          source,
          bytes: Buffer.byteLength(text, "utf8"),
        };
      }
      case "backups":
        return this.backup.list(root);
      case "restoreBackup":
        return this.backup.restore(root, p.backupId, (relative) =>
          this.guard(root, relative),
        );
      default:
        throw new VcsError("未知操作", "VALIDATION");
    }
  }
}

module.exports = { GitService };
