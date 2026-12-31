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
const { resolveAvatars } = require("./avatars.cjs");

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
  // A path with both index (X) and worktree (Y) changes is reported twice so
  // the UI can list it under both "staged" and "changes".
  const pushChange = (rel, xy, orig) => {
    if (rel === null) return;
    const x = xy[0] || ".";
    const y = xy[1] || ".";
    const moved = orig !== undefined ? { movedFrom: orig, movedTo: rel } : {};
    if (x !== "." && y !== ".") {
      entries.push({
        ...base(),
        id: `${rel}#index`,
        path: rel,
        status: mapXY(x, "."),
        staged: true,
        ...moved,
      });
      entries.push({
        ...base(),
        id: `${rel}#worktree`,
        path: rel,
        status: mapXY(".", y),
        staged: false,
      });
      return;
    }
    entries.push({
      ...base(),
      id: rel || ".",
      path: rel,
      status: mapXY(x, y),
      staged: x !== ".",
      ...moved,
    });
  };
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
      pushChange(rel, xy);
    } else if (token.startsWith("2 ")) {
      const parts = token.split(" ");
      const xy = parts[1] || "..";
      const rel = local(parts.slice(9).join(" "));
      const origRaw = tokens[++i] ?? "";
      const orig = local(origRaw);
      pushChange(rel, xy, orig);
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
    const parentsToken = tokens[i + 1] || "";
    const refsToken = tokens[i + 2] || "";
    const author = tokens[i + 3] || "未知作者";
    const email = tokens[i + 4] || "";
    const date = tokens[i + 5] || "";
    const message = tokens[i + 6] || "";
    i += 7;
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
            code === "A" ? "A" : code === "D" ? "D" : code === "R" ? "R" : "M";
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
      parents: parentsToken.split(" ").filter(Boolean),
      refs: refsToken
        .split(", ")
        .map((ref) => ref.trim())
        .filter(Boolean),
      author,
      email: email.trim() || undefined,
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
  if (out.endsWith(" "))
    out = out.replace(/ +$/, (m) => "\\ ".repeat(m.length));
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
    const output = decodeOutput(await runGit(executable, ["--version"])).trim();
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
    const url = (await probe(["config", "--get", "remote.origin.url"])) || "";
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
      relative
        .split(/[\\/]/)
        .some(
          (segment) => segment === ".." || segment.toLowerCase() === ".git",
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
      const args = ["status", "--porcelain=v2", "-z", "--branch", "-uall"];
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
            if (signal?.aborted) throw new VcsError("操作已取消", "CANCELLED");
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

    // A path may appear twice (index side and worktree side) after status is
    // split for partially staged files. Keep one entry per path, preferring
    // the staged entry.
    const dedupeEntries = (entries) => {
      const byPath = new Map();
      for (const entry of entries) {
        const existing = byPath.get(entry.path);
        if (!existing) byPath.set(entry.path, entry);
        else if (!existing.staged && entry.staged)
          byPath.set(entry.path, entry);
      }
      return [...byPath.values()];
    };

    const guarded = async (list) => {
      const rows = await Promise.all(
        list.map(async (rel) => {
          const full = await this.guard(root, rel);
          return { full, rel: relativeArg(root, full) };
        }),
      );
      const seen = new Set();
      return rows.filter((item) => {
        if (seen.has(item.rel)) return false;
        seen.add(item.rel);
        return true;
      });
    };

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
        chosen = dedupeEntries(chosen);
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
      // Discarding changes only affects entries with a working-tree change;
      // staged-only entries are preserved.
      if (operation === "revert")
        chosen = chosen.filter((entry) => entry.staged === false);
      chosen.sort((a, b) => a.path.localeCompare(b.path));
      chosen = dedupeEntries(chosen);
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
      for (let i = 0; i < tokens.length;) {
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

    const gitDirPath = async () =>
      (await text(["rev-parse", "--absolute-git-dir"])).trim();

    const conflictPaths = async () =>
      (await status())
        .filter((entry) => entry.status === "conflicted")
        .map((entry) => entry.path);

    const listRemotes = async () => {
      const names = (await text(["remote"]))
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean);
      const remotes = [];
      for (const name of names) {
        const fetchUrl = (await text(["remote", "get-url", name])).trim();
        let pushUrl = "";
        try {
          pushUrl = (await text(["remote", "get-url", "--push", name])).trim();
        } catch (error) {
          if (FATAL.has(error.code)) throw error;
          pushUrl = fetchUrl;
        }
        remotes.push({ name, fetchUrl, pushUrl: pushUrl || fetchUrl });
      }
      return remotes;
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
          throw new VcsError("文件状态已变化，请重新预览提交范围", "STALE");
        const commitGitDir = await gitDirPath();
        const [mergeHead, cherryHead, revertHead] = await Promise.all([
          readIfExists(path.join(commitGitDir, "MERGE_HEAD")),
          readIfExists(path.join(commitGitDir, "CHERRY_PICK_HEAD")),
          readIfExists(path.join(commitGitDir, "REVERT_HEAD")),
        ]);
        // While a merge, cherry-pick or revert is in progress git refuses a
        // partial commit, and staging an unresolved path would silently mark
        // it as resolved.
        const inProgress =
          mergeHead !== null || cherryHead !== null || revertHead !== null;
        if (inProgress) {
          const unresolved = (await status()).filter(
            (entry) => entry.status === "conflicted",
          );
          if (unresolved.length)
            throw new VcsError(
              `还有 ${unresolved.length} 个冲突文件未解决，请先解决冲突再提交`,
              "VALIDATION",
            );
        }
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
          if (!inProgress)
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
            if (inProgress) {
              output = decodeOutput(
                await cli(commitArgs([]), { env: { GIT_EDITOR: "true" } }),
              );
            } else if (total > PATH_ARG_LIMIT) {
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
            if (
              /nothing to commit|no changes added to commit/i.test(
                error.message,
              )
            )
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
          throw new VcsError("文件状态已变化，请重新预览还原范围", "STALE");
        const backup = await this.backup.create(
          root,
          current.paths.map((rel) => path.resolve(root, rel)),
          "还原前备份",
        );
        // Like VS Code's "Discard Changes": restore only the working tree
        // from the index, leaving staged content untouched.
        for (const chunk of splitChunks(current.paths))
          await cli(["restore", "--worktree", "--", ...chunk]);
        return {
          backupId: backup.id,
          output: "已放弃工作区更改，已暂存内容保留。未跟踪文件不会被删除。",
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
            [
              "pull",
              p.mode === "merge"
                ? "--no-rebase"
                : p.mode === "rebase"
                  ? "--rebase"
                  : "--ff-only",
            ],
            { credentials: p.credentials },
          );
        } catch (error) {
          // Merge and rebase pulls stop at conflicts so the UI can resolve them.
          if (p.mode !== "ff" && error.code === "CONFLICT")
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
          } else files.push({ path: entry.path, status: "C", conflict: true });
        }
        return { output, files, mode: p.mode, head };
      }
      case "fetch":
        return {
          output: await text(
            [
              "fetch",
              ...(p.prune === false ? [] : ["--prune"]),
              "--tags",
              ...(p.remote ? [p.remote] : []),
            ],
            { credentials: p.credentials },
          ),
        };
      case "push": {
        const state = await branchState();
        if (state.detached || !state.branch)
          throw new VcsError("当前不在任何分支上，无法推送", "VALIDATION");
        const args = ["push"];
        // Never use a bare --force: force-with-lease refuses to overwrite
        // remote work this checkout has not seen.
        if (p.force) args.push("--force-with-lease");
        if (p.tags) args.push("--follow-tags");
        if (p.setUpstream)
          args.push("--set-upstream", p.remote || "origin", state.branch);
        else if (p.remote) args.push(p.remote);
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
        const remoteRaw = await text([
          "for-each-ref",
          "--format=%(refname:short)%00%(objectname)",
          "refs/remotes",
        ]);
        const remoteBranches = remoteRaw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [name, sha] = line.split("\0");
            return { name, sha };
          })
          .filter((entry) => !/(^|\/)HEAD$/.test(entry.name));
        return {
          current: state.detached ? "" : state.branch,
          detached: state.detached,
          branches,
          remotes,
          remoteBranches,
        };
      }
      case "switchBranch": {
        if (p.create)
          return {
            output: await text([
              "switch",
              "-c",
              p.name,
              ...(p.from ? [p.from] : []),
            ]),
            branch: p.name,
          };
        // 远端分支：检出为同名本地分支并跟踪该远端分支。
        const refExists = (ref) =>
          text(["show-ref", "--verify", "--quiet", ref]).then(
            () => true,
            () => false,
          );
        if (
          p.name.includes("/") &&
          (await refExists(`refs/remotes/${p.name}`)) &&
          !(await refExists(`refs/heads/${p.name}`))
        ) {
          const short = p.name.slice(p.name.indexOf("/") + 1);
          if (await refExists(`refs/heads/${short}`))
            return { output: await text(["switch", short]), branch: short };
          return {
            output: await text(["switch", "-c", short, "--track", p.name]),
            branch: short,
          };
        }
        return { output: await text(["switch", p.name]), branch: p.name };
      }
      case "deleteBranch": {
        const state = await branchState();
        if (!state.detached && state.branch === p.name)
          throw new VcsError("不能删除当前分支", "VALIDATION");
        return {
          output: await text(["branch", p.force ? "-D" : "-d", p.name]),
        };
      }
      case "mergePreview": {
        // 预览只统计将要带入的更改：合并看来源分支相对合并基点的改动，
        // 变基看当前分支相对合并基点的改动。两者都是只读查询。
        const range =
          p.mode === "rebase" ? `${p.name}...HEAD` : `HEAD...${p.name}`;
        const files = await diffFiles(range, ["."], new Set());
        return { files, count: files.length, mode: p.mode, range };
      }
      case "avatars": {
        // 作者头像按托管平台解析；取不到时返回 null，前端回落成首字母圆圈。
        const origin = await originUrl();
        const url = origin || (await listRemotes())[0]?.fetchUrl || "";
        return {
          avatars: await resolveAvatars({
            remoteUrl: url,
            emails: p.emails,
            signal,
          }),
        };
      }
      case "merge": {
        const before = await revParseHead();
        let output = "";
        let conflicted = false;
        const mergeArgs = ["merge", "--no-edit"];
        if (p.noFf) mergeArgs.push("--no-ff");
        if (p.squash) mergeArgs.push("--squash");
        mergeArgs.push(p.name);
        try {
          output = await text(mergeArgs, {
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
        } else if (p.squash) {
          // Squash leaves the result staged instead of creating a commit.
          files = await diffFiles("HEAD", ["."], new Set());
        } else {
          if (before) {
            const head = await revParseHead();
            if (head && head !== before)
              files = await diffFiles(`${before}..HEAD`, ["."], new Set());
          }
        }
        return {
          output,
          files,
          conflicts,
          ...(p.squash ? { staged: true } : {}),
        };
      }
      case "mergeAbort": {
        const gitDir = (await text(["rev-parse", "--absolute-git-dir"])).trim();
        if (!(await readIfExists(path.join(gitDir, "MERGE_HEAD"))))
          throw new VcsError("当前没有进行中的合并", "VALIDATION");
        return { output: await text(["merge", "--abort"]) };
      }
      case "inProgress": {
        const gitDir = await gitDirPath();
        const isDirectory = (name) =>
          fs
            .stat(path.join(gitDir, name))
            .then((stat) => stat.isDirectory())
            .catch(() => false);
        const read = (name) => readIfExists(path.join(gitDir, name));
        const mergeHead = await read("MERGE_HEAD");
        const merge = mergeHead ? { head: mergeHead.trim() } : null;
        const cherryHead = await read("CHERRY_PICK_HEAD");
        const revertHead = await read("REVERT_HEAD");
        const sequencer = await isDirectory("sequencer");
        let cherryPick = null;
        let revert = null;
        if (revertHead) revert = { head: revertHead.trim() };
        else if (cherryHead) cherryPick = { head: cherryHead.trim() };
        else if (sequencer) {
          // A multi-commit sequence can pause between commits with only the
          // sequencer directory left behind.
          const seqHead = (await read("sequencer/head"))?.trim() || "";
          cherryPick = { head: seqHead };
        }
        const kind = (await isDirectory("rebase-merge"))
          ? "merge"
          : (await isDirectory("rebase-apply"))
            ? "apply"
            : "";
        if (!kind) return { rebase: null, merge, cherryPick, revert };
        const headName = (await read(`rebase-${kind}/head-name`))?.trim();
        const onto =
          (await read(`rebase-${kind}/onto`))?.trim() ||
          (await read(`rebase-${kind}/original-commit`))?.trim() ||
          null;
        return {
          rebase: {
            kind,
            branch: headName ? headName.replace(/^refs\/heads\//, "") : null,
            onto,
          },
          merge,
          cherryPick,
          revert,
        };
      }
      case "rebase": {
        const state = await branchState();
        if (state.detached || !state.branch)
          throw new VcsError("当前不在任何分支上，无法变基", "VALIDATION");
        const changes = await status();
        if (
          changes.some(
            (entry) => !["unversioned", "ignored"].includes(entry.status),
          )
        )
          throw new VcsError(
            "本地有未提交的修改，请先提交、储藏或放弃修改后再变基。",
            "DIRTY",
          );
        const before = await revParseHead();
        let output = "";
        let conflicted = false;
        try {
          output = await text(["rebase", p.name], {
            credentials: p.credentials,
          });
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
        const head = (await revParseHead()) || before;
        let files = [];
        if (head && before && head !== before)
          files = await diffFiles(`${before}..HEAD`, ["."], new Set(conflicts));
        for (const rel of conflicts)
          if (!files.some((file) => file.path === rel))
            files.push({ path: rel, status: "C", conflict: true });
        return { output, files, conflicts, head, branch: state.branch };
      }
      case "rebaseControl": {
        let output = "";
        let conflicted = false;
        try {
          output = await text(["rebase", `--${p.action}`], {
            // Continuing must not open an editor for the replayed message.
            ...(p.action === "continue" ? { env: { GIT_EDITOR: "true" } } : {}),
          });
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
        const gitDir = (await text(["rev-parse", "--absolute-git-dir"])).trim();
        const active =
          (await fs
            .stat(path.join(gitDir, "rebase-merge"))
            .then(() => true)
            .catch(() => false)) ||
          (await fs
            .stat(path.join(gitDir, "rebase-apply"))
            .then(() => true)
            .catch(() => false));
        return { output, conflicts, active };
      }
      case "unstage": {
        const entries = await status();
        const chosen = dedupeEntries(
          entries.filter(
            (entry) => entry.staged === true && selectedBy(entry.path),
          ),
        );
        if (!chosen.length)
          throw new VcsError("所选路径没有已暂存的更改", "VALIDATION");
        const list = await guarded(chosen.map((entry) => entry.path));
        const outputs = [];
        for (const chunk of splitChunks(list.map((item) => item.rel)))
          outputs.push(
            decodeOutput(await cli(["restore", "--staged", "--", ...chunk])),
          );
        return {
          output: outputs.join(""),
          paths: chosen.map((entry) => entry.path),
        };
      }
      case "stash": {
        const changes = await status();
        if (!changes.length)
          throw new VcsError("没有可暂存的本地修改", "VALIDATION");
        const args = [
          "stash",
          "push",
          ...(p.includeUntracked === false ? [] : ["--include-untracked"]),
          ...(p.keepIndex ? ["--keep-index"] : []),
          ...(p.message ? ["-m", p.message] : []),
        ];
        const output = await text(args);
        if (/No local changes to save/i.test(output))
          throw new VcsError("没有可暂存的本地修改", "VALIDATION");
        return { output };
      }
      case "stashList": {
        const raw = await text(["stash", "list", "--format=%H%x00%aI%x00%gs"]);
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
      case "stashApply": {
        let output = "";
        try {
          output = await text(["stash", "apply", `stash@{${p.index}}`]);
        } catch (error) {
          if (error.code === "CONFLICT") output = error.message;
          else throw error;
        }
        return { output };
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
          outputs.push(decodeOutput(await cli(["add", "-A", "--", ...chunk])));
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
          outputs.push(decodeOutput(await cli(["rm", "-f", "--", ...chunk])));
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
            if (!byDirectory.has(directory)) byDirectory.set(directory, []);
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
          throw new VcsError("规则已被其他操作修改，请重新加载后编辑", "STALE");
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
            const repoPath = parseRepositoryPath(p.repositoryPath ?? p.path);
            const cat = async (revision) => {
              try {
                return await cli(["show", `${revision}:${repoPath}`], {
                  maxBytes: max,
                });
              } catch (error) {
                if (error.code === "LIMIT" || error.code === "CANCELLED")
                  throw error;
                if (
                  /does not exist in|exists on disk, but not in/i.test(
                    error.message,
                  )
                )
                  return empty();
                throw error;
              }
            };
            [before, after] = await Promise.all([
              cat(p.oldRevision),
              cat(p.newRevision),
            ]);
          } else {
            const mode = p.mode || "head";
            const full = await this.guard(root, p.path);
            const stat = await fs.stat(full).catch((error) => {
              if (error.code === "ENOENT" || error.code === "ENOTDIR")
                return null;
              throw error;
            });
            directory = !!stat?.isDirectory();
            if (!directory) {
              const repoPath = `${prefix}${slashes(p.path)}`;
              const show = async (spec) => {
                try {
                  return await cli(["show", spec], { maxBytes: max });
                } catch (error) {
                  if (
                    error.code === "LIMIT" ||
                    error.code === "CANCELLED" ||
                    error.code === "ENGINE"
                  )
                    throw error;
                  // Missing from HEAD or the index (untracked, newly added,
                  // or no commits yet) is treated as empty content.
                  return empty();
                }
              };
              if (mode === "staged") {
                after = await show(`:${repoPath}`);
              } else {
                if ((stat?.size || 0) > max)
                  return {
                    path: p.path,
                    large: true,
                    size: stat.size,
                    before: "",
                    after: "",
                  };
                if (stat) after = await fs.readFile(full);
              }
              if (mode === "working") before = await show(`:${repoPath}`);
              else before = await show(`HEAD:${repoPath}`);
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
        const format = "%H%x00%P%x00%D%x00%an%x00%ae%x00%aI%x00%B%x00";
        const args = [
          "log",
          `--max-count=${p.limit}`,
          `--skip=${p.start || 0}`,
          "--date=iso-strict",
          "--name-status",
          "-M",
          "-z",
          `--format=${format}`,
        ];
        if (p.all) args.push("--all");
        if (p.search) args.push("-i", `--grep=${p.search}`);
        if (p.author) args.push(`--author=${p.author}`);
        args.push("--", p.path || ".");
        return parseLog((await cli(args)).toString("utf8"));
      }
      case "conflict": {
        const entries = await status();
        const entry = entries.find(
          (item) => item.path === p.path && item.status === "conflicted",
        );
        if (!entry) throw new VcsError("此路径没有未解决的冲突", "VALIDATION");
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
              throw new VcsError("只有文本冲突可以写入合并结果", "VALIDATION");
            if (/^(<{7}|={7}|>{7}|\|{7})/m.test(p.content))
              throw new VcsError("合并结果仍包含冲突标记", "VALIDATION");
            const decoded = decode(current);
            if (decoded.binary)
              throw new VcsError("二进制冲突不能作为文本保存", "VALIDATION");
            let next = iconv.encode(p.content, decoded.encoding);
            if (
              decoded.bom &&
              !next.subarray(0, 3).equals(Buffer.from([239, 187, 191]))
            )
              next = Buffer.concat([Buffer.from([239, 187, 191]), next]);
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
        const visible = selected.filter((entry) => entry.status !== "ignored");
        let entries = visible;
        let source = "working";
        if (p.staged !== false) {
          const staged = visible.filter((entry) => entry.staged === true);
          if (staged.length) {
            // Keep unresolved conflicts alongside staged entries so the
            // assistant still sees them; otherwise describe only the index.
            entries = visible.filter(
              (entry) => entry.staged === true || entry.status === "conflicted",
            );
            source = "staged";
          }
        }
        if (!entries.length)
          throw new VcsError("没有可分析的变更", "VALIDATION");
        const overview = entries
          .map((entry) => `${AI_LETTERS[entry.status] || "?"} ${entry.path}`)
          .join("\n");
        const diffPaths = entries
          .filter((entry) => entry.status !== "unversioned")
          .map((entry) => entry.path);
        let diffText = "";
        if (diffPaths.length) {
          const baseArgs =
            source === "staged" ? ["diff", "--cached", "-U3"] : ["diff", "-U3"];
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
      case "tags": {
        const raw = await text([
          "for-each-ref",
          "--format=%(refname:short)%00%(*objectname)%00%(objectname)%00%(creatordate:iso-strict)%00%(contents:subject)%00%(objecttype)",
          "refs/tags",
        ]);
        const tags = raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [name, peeled, object, date, message, objecttype] =
              line.split("\0");
            const annotated = objecttype === "tag";
            return {
              name,
              sha: annotated ? peeled || object : object,
              message: annotated ? message || "" : "",
              date: date || "",
              annotated,
            };
          });
        return { tags };
      }
      case "createTag": {
        const args = ["tag"];
        if (p.force) args.push("-f");
        if (p.message) args.push("-a", "-m", p.message);
        args.push(p.name, p.revision);
        const output = await text(args);
        let sha = "";
        try {
          sha = (await text(["rev-parse", `${p.name}^{commit}`])).trim();
        } catch (error) {
          if (FATAL.has(error.code)) throw error;
          sha = (await text(["rev-parse", p.name])).trim();
        }
        return { name: p.name, sha, output };
      }
      case "deleteTag":
        return {
          name: p.name,
          output: await text(["tag", "-d", p.name]),
        };
      case "checkoutRevision": {
        const output = await text(["checkout", "--detach", p.revision]);
        return { head: await revParseHead(), detached: true, output };
      }
      case "reset": {
        const output = await text(["reset", `--${p.mode}`, p.revision]);
        return { head: await revParseHead(), mode: p.mode, output };
      }
      case "cherryPick": {
        const before = await revParseHead();
        let output = "";
        let conflicted = false;
        try {
          output = await text(["cherry-pick", p.revision]);
        } catch (error) {
          if (error.code === "CONFLICT") {
            conflicted = true;
            output = error.message;
          } else throw error;
        }
        if (conflicted) return { conflicts: await conflictPaths(), output };
        const head = (await revParseHead()) || before;
        let files = [];
        if (head && before && head !== before)
          files = await diffFiles(`${before}..HEAD`, ["."], new Set());
        return { head, output, files };
      }
      case "cherryPickControl": {
        const gitDir = await gitDirPath();
        const cherryHead = await readIfExists(
          path.join(gitDir, "CHERRY_PICK_HEAD"),
        );
        const revertHead = await readIfExists(path.join(gitDir, "REVERT_HEAD"));
        const sequencer = await fs
          .stat(path.join(gitDir, "sequencer"))
          .then((stat) => stat.isDirectory())
          .catch(() => false);
        const active =
          cherryHead !== null || (sequencer && revertHead === null);
        if (!active) throw new VcsError("当前没有进行中的拣选", "VALIDATION");
        let output = "";
        try {
          output = await text(["cherry-pick", `--${p.action}`], {
            // Continuing must not open an editor for the picked message.
            ...(p.action === "continue" ? { env: { GIT_EDITOR: "true" } } : {}),
          });
        } catch (error) {
          if (error.code === "CONFLICT") output = error.message;
          else throw error;
        }
        // 冲突按当前内容解决后结果可能与 HEAD 完全一致，Git 会停在“空提交”
        // 上拒绝继续；用户已经点了“继续”，这里按 Git 的建议补一个空提交收尾。
        if (
          p.action === "continue" &&
          (await readIfExists(path.join(gitDir, "CHERRY_PICK_HEAD"))) !==
            null &&
          (await cli(["diff", "--cached", "--quiet", "HEAD"]).then(
            () => true,
            () => false,
          ))
        ) {
          const finished = await text(
            ["commit", "--allow-empty", "--no-edit"],
            {
              env: { GIT_EDITOR: "true" },
            },
          );
          output = `${output}\n${finished}`.trim();
        }
        return { head: await revParseHead(), output };
      }
      case "revertControl": {
        const revertGitDir = await gitDirPath();
        const revertHead = await readIfExists(
          path.join(revertGitDir, "REVERT_HEAD"),
        );
        const revertSequencer = await fs
          .stat(path.join(revertGitDir, "sequencer"))
          .then((stat) => stat.isDirectory())
          .catch(() => false);
        if (revertHead === null && !revertSequencer)
          throw new VcsError("当前没有进行中的还原", "VALIDATION");
        let output = "";
        try {
          output = await text(["revert", `--${p.action}`], {
            ...(p.action === "continue" ? { env: { GIT_EDITOR: "true" } } : {}),
          });
        } catch (error) {
          if (error.code === "CONFLICT") output = error.message;
          else throw error;
        }
        // 同拣选：还原结果与 HEAD 一致时 Git 会拒绝继续，这里补空提交收尾。
        if (
          p.action === "continue" &&
          (await readIfExists(path.join(revertGitDir, "REVERT_HEAD"))) !==
            null &&
          (await cli(["diff", "--cached", "--quiet", "HEAD"]).then(
            () => true,
            () => false,
          ))
        ) {
          const finished = await text(
            ["commit", "--allow-empty", "--no-edit"],
            {
              env: { GIT_EDITOR: "true" },
            },
          );
          output = `${output}\n${finished}`.trim();
        }
        return { head: await revParseHead(), output };
      }
      case "revertCommit": {
        const before = await revParseHead();
        let output = "";
        let conflicted = false;
        try {
          output = await text(["revert", "--no-edit", p.revision]);
        } catch (error) {
          if (error.code === "CONFLICT") {
            conflicted = true;
            output = error.message;
          } else throw error;
        }
        if (conflicted) return { conflicts: await conflictPaths(), output };
        const head = (await revParseHead()) || before;
        let files = [];
        if (head && before && head !== before)
          files = await diffFiles(`${before}..HEAD`, ["."], new Set());
        return { head, output, files };
      }
      case "amend": {
        const outputs = [];
        if (p.paths?.length) {
          const list = await guarded(p.paths);
          for (const chunk of splitChunks(list.map((item) => item.rel)))
            outputs.push(decodeOutput(await cli(["add", "--", ...chunk])));
        }
        outputs.push(
          decodeOutput(
            await cli(["commit", "--amend", "-m", p.message], {
              // Never let an amend fall through to an editor.
              env: { GIT_EDITOR: "true" },
            }),
          ),
        );
        return {
          head: await revParseHead(),
          output: outputs.join(""),
          message: p.message,
        };
      }
      case "renameBranch":
        return {
          name: p.newName,
          output: await text(["branch", "-m", p.name, p.newName]),
        };
      case "setUpstream": {
        const output = await text(
          p.upstream === null
            ? ["branch", "--unset-upstream"]
            : ["branch", `--set-upstream-to=${p.upstream}`],
        );
        return { upstream: p.upstream, output };
      }
      case "remotes":
        return { remotes: await listRemotes() };
      case "addRemote": {
        const output = await text(["remote", "add", p.name, p.url]);
        return { remotes: await listRemotes(), output };
      }
      case "removeRemote": {
        const output = await text(["remote", "remove", p.name]);
        return { remotes: await listRemotes(), output };
      }
      case "setRemoteUrl": {
        const output = await text(["remote", "set-url", p.name, p.url]);
        return { remotes: await listRemotes(), output };
      }
      case "compare": {
        const raw = await parseNameStatus([
          "diff",
          "--name-status",
          "-M",
          "-z",
          p.from,
          p.to,
        ]);
        return {
          files: raw.map((file) => ({
            path: file.path,
            action: file.status,
            ...(file.from !== undefined ? { oldPath: file.from } : {}),
          })),
        };
      }
      case "blame": {
        await this.guard(root, p.path);
        const args = ["blame", "--line-porcelain"];
        if (p.revision) args.push(p.revision);
        args.push("--", p.path);
        const raw = (await text(args)).replace(/\r\n/g, "\n");
        const lines = [];
        let current = null;
        for (const line of raw.split("\n")) {
          const header = /^(\^?[0-9a-fA-F]{40})\s+\d+\s+(\d+)/.exec(line);
          if (header) {
            current = {
              sha: header[1].replace(/^\^/, ""),
              number: Number(header[2]),
              author: "",
              date: "",
              message: "",
              text: "",
            };
            continue;
          }
          if (!current) continue;
          if (line.startsWith("\t")) {
            const uncommitted = /^0+$/.test(current.sha);
            lines.push({
              number: current.number,
              sha: current.sha,
              author: current.author,
              date: current.date,
              message: current.message,
              text: line.slice(1),
              ...(uncommitted ? { uncommitted: true } : {}),
            });
            current = null;
          } else if (line.startsWith("author ")) {
            current.author = line.slice(7);
          } else if (line.startsWith("author-time ")) {
            const seconds = Number(line.slice(12).trim());
            if (Number.isFinite(seconds))
              current.date = new Date(seconds * 1000).toISOString();
          } else if (line.startsWith("summary ")) {
            current.message = line.slice(8);
          }
        }
        return {
          path: p.path,
          ...(p.revision ? { revision: p.revision } : {}),
          lines,
        };
      }
      case "reflog": {
        const raw = await text([
          "reflog",
          "show",
          `--max-count=${p.limit}`,
          "--format=%H%x00%gD%x00%gs%x00%aI",
        ]);
        const entries = raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [sha, selector, gs = "", date = ""] = line.split("\0");
            const sep = gs.indexOf(": ");
            return {
              sha,
              selector,
              action: sep >= 0 ? gs.slice(0, sep) : gs,
              message: sep >= 0 ? gs.slice(sep + 2) : "",
              date,
            };
          });
        return { entries };
      }
      case "applyPatch": {
        const attempts =
          p.mode === "stage"
            ? [
                ["apply", "--cached", "--recount", "-"],
                ["apply", "--cached", "--3way", "--recount", "-"],
              ]
            : p.mode === "unstage"
              ? [["apply", "--cached", "--reverse", "--recount", "-"]]
              : [["apply", "--reverse", "--recount", "-"]];
        let failure = null;
        for (const args of attempts) {
          try {
            const output = decodeOutput(await cli(args, { input: p.patch }));
            return { output, applied: true };
          } catch (error) {
            if (FATAL.has(error.code)) throw error;
            failure = error;
          }
        }
        throw new VcsError(
          `无法应用补丁：${failure?.message || "补丁内容无效"}`,
          "VALIDATION",
        );
      }
      case "clean": {
        const preview = await text([
          "clean",
          "-n",
          ...(p.directories ? ["-d"] : []),
        ]);
        const removed = preview
          .split(/\r?\n/)
          .map((line) => /^Would remove (.+)$/.exec(line.trimEnd())?.[1])
          .filter(Boolean)
          .map((item) => item.replace(/\/$/, ""));
        // Never pass -x: ignored files are left untouched.
        const output = await text(["clean", p.directories ? "-fd" : "-f"]);
        return { removed, output };
      }
      case "submodules": {
        const raw = await text(["submodule", "status"]);
        const submodules = raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const match =
              /^([-+U ])([0-9a-f]{40})\s+(\S+)(?:\s+\((.*)\))?/.exec(line);
            if (!match) return null;
            const code = match[1];
            const status =
              code === "-"
                ? "uninitialized"
                : code === "+" || code === "U"
                  ? "modified"
                  : "initialized";
            return {
              path: match[3],
              sha: match[2],
              status,
              describe: match[4] || "",
            };
          })
          .filter(Boolean);
        return { submodules };
      }
      case "submoduleUpdate": {
        const args = ["submodule", "update", "--init", "--recursive"];
        if (p.path) args.push("--", p.path);
        const output = await text(args, { credentials: p.credentials });
        const updated = [];
        for (const line of output.split(/\r?\n/)) {
          const match = /^Submodule path '([^']+)'/.exec(line);
          if (match && !updated.includes(match[1])) updated.push(match[1]);
        }
        return { updated, output };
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
