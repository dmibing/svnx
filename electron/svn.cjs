const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { XMLParser } = require("fast-xml-parser");
const iconv = require("iconv-lite");
const { run, SvnError, decodeOutput, nativeEncoding } = require("./runner.cjs");
const { schemas } = require("./contracts.cjs");
const { BackupStore } = require("./backup.cjs");
const { updateResult } = require("./update-result.cjs");
const { readRules, previewRules } = require("./ignore-rules.cjs");
const { clientIgnorePatterns, ignoreMatcher } = require("./client-ignores.cjs");
const { limits } = require("./memory.cjs");
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  htmlEntities: true,
});
const array = (value) =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const hash = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
const peg = (value) => `${value}@`;
const letters = {
  modified: "M",
  added: "A",
  deleted: "D",
  replaced: "R",
  conflicted: "C",
  missing: "!",
  unversioned: "?",
};
const empty = () => Buffer.alloc(0);
const decode = (buffer, encoding = "auto") => {
  if (encoding !== "auto")
    return { text: iconv.decode(buffer, encoding), encoding };
  if (buffer[0] === 0xff && buffer[1] === 0xfe)
    return { text: iconv.decode(buffer, "utf-16le"), encoding: "utf-16le" };
  if (buffer[0] === 0xfe && buffer[1] === 0xff)
    return { text: iconv.decode(buffer, "utf-16be"), encoding: "utf-16be" };
  if (buffer.includes(0)) return { binary: true, text: "", encoding: "binary" };
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(buffer),
      encoding: "utf-8",
      bom: buffer.subarray(0, 3).equals(Buffer.from([239, 187, 191])),
    };
  } catch {
    return { text: iconv.decode(buffer, "gb18030"), encoding: "gb18030" };
  }
};
class SvnService {
  constructor({ executable = "svn", backupDirectory }) {
    this.executable = executable;
    this.roots = new Map();
    this.wcRoots = new Map();
    this.backup = new BackupStore(backupDirectory);
  }
  async version(executable = this.executable) {
    const output = decodeOutput(
      await run(executable, ["--version", "--quiet"]),
    ).trim();
    if (!/^1\.(1[4-9]|[2-9]\d)\./.test(output))
      throw new SvnError(`需要 SVN 1.14+，当前为 ${output}`, "ENGINE");
    return output;
  }
  async inspect(directory) {
    const info = parser.parse(
      (
        await run(this.executable, ["info", "--xml", "."], { cwd: directory })
      ).toString("utf8"),
    ).info.entry;
    if (!info?.["wc-info"]?.["wcroot-abspath"])
      throw new SvnError("请选择已检出的 SVN 工作副本目录", "VALIDATION");
    // 用户选择的目录是工作区边界；wcroot 仅用于共享管理数据与调度锁。
    const selected = await fs.realpath(directory);
    const wcRoot = await fs.realpath(info["wc-info"]["wcroot-abspath"]);
    return {
      path: selected,
      wcRoot,
      name: path.basename(selected),
      url: info.url,
      repositoryRoot: info.repository.root,
      uuid: info.repository.uuid,
      revision: Number(info.revision),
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
        .some((s) => s === ".." || s.toLowerCase() === ".svn") ||
      path.isAbsolute(relative)
    )
      throw new SvnError("非法工作副本路径", "VALIDATION");
    const full = path.resolve(root, relative || ".");
    const rel = path.relative(root, full);
    if (rel.startsWith("..") || path.isAbsolute(rel))
      throw new SvnError("路径超出工作副本", "VALIDATION");
    let cursor = full;
    while (cursor !== root) {
      try {
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink())
          throw new SvnError("不允许操作符号链接路径", "VALIDATION");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) throw new SvnError("路径边界错误", "VALIDATION");
      cursor = parent;
    }
    return full;
  }
  async execute(method, input, signal, onProgress = () => {}) {
    if (!schemas[method]) throw new SvnError("不支持的操作", "VALIDATION");
    const p = schemas[method].parse(input);
    const root = this.roots.get(p.workspaceId);
    if (!root) throw new SvnError("工作副本未注册", "VALIDATION");
    const cli = (args, extra = {}) =>
      run(this.executable, args, {
        cwd: root,
        signal,
        credentials: p.credentials,
        progress: (bytes) => onProgress({ bytes }),
        ...extra,
      });
    const xml = async (args) =>
      parser.parse((await cli(args)).toString("utf8"));
    const local = async (relative) => {
      await this.guard(root, relative);
      return peg(relative || ".");
    };
    const targets = async () => Promise.all(p.paths.map(local));
    const batch = async (command, flags, list) => {
      const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-targets-"));
      try {
        const file = path.join(temp, "paths");
        const text = list.join("\n");
        const encoded = iconv.encode(text, nativeEncoding);
        if (iconv.decode(encoded, nativeEncoding) !== text)
          throw new SvnError(
            "当前 SVN 的系统代码页不能表示所选路径，请使用支持该路径编码的 SVN 环境",
            "ENCODING",
          );
        await fs.writeFile(file, encoded, { mode: 0o600 });
        return await cli([command, ...flags, "--targets", file]);
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    };
    const status = async (scope = root) => {
      const data = await xml([
        "status",
        "--xml",
        "--ignore-externals",
        ...(p.showIgnored ? ["--no-ignore"] : []),
        peg(path.relative(root, scope) || "."),
      ]);
      const entries = [
        ...array(data.status?.target).flatMap((t) => array(t.entry)),
        ...array(data.status?.changelist).flatMap((t) => array(t.entry)),
      ];
      const files = entries
        .map((entry) => {
          const s = entry["wc-status"];
          const absolute = path.isAbsolute(entry.path)
            ? entry.path
            : path.join(root, entry.path);
          const relative = path.relative(root, absolute).replaceAll("\\", "/");
          return {
            id: relative || ".",
            path: relative || "",
            status:
              s.item === "normal" && s.props === "modified"
                ? "modified"
                : s.item,
            props: s.props,
            revision: Number(s.revision) || 0,
            treeConflict: s["tree-conflicted"] === "true",
            copied: s.copied === "true",
            switched: s.switched === "true",
            movedFrom: s["moved-from"]
              ? path
                  .relative(root, path.resolve(root, s["moved-from"]))
                  .replaceAll("\\", "/")
              : undefined,
            movedTo: s["moved-to"]
              ? path
                  .relative(root, path.resolve(root, s["moved-to"]))
                  .replaceAll("\\", "/")
              : undefined,
            lock: s.lock
              ? { owner: s.lock.owner, comment: s.lock.comment || "" }
              : null,
            changelist: entry.changelist,
          };
        })
        .filter(
          (e) =>
            !["normal", "none", "external"].includes(e.status) ||
            e.props === "modified" ||
            e.props === "conflicted" ||
            e.treeConflict ||
            e.lock,
        );
      // SVN reports an unversioned directory only once, even at depth infinity.
      // Expand it locally so its children can be searched and selected separately.
      const seen = new Set(files.map((file) => file.path));
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(files.length, 8) }, async () => {
          while (cursor < files.length) {
            if (signal?.aborted) throw new SvnError("操作已取消", "CANCELLED");
            const entry = files[cursor++];
            const stat = await fs
              .lstat(path.resolve(root, entry.path))
              .catch((error) => {
                if (
                  ["ENOENT", "EACCES", "EPERM", "EINVAL"].includes(error.code)
                )
                  return null;
                throw error;
              });
            if (stat) {
              entry.directory = stat.isDirectory();
              entry.symlink = stat.isSymbolicLink();
            }
          }
        }),
      );
      const clientPatterns = files.some(
        (entry) => entry.status === "unversioned" && entry.directory,
      )
        ? await clientIgnorePatterns()
        : [];
      const rulesByParent = new Map();
      const inheritedMatch = async (entry) => {
        const parent = path.dirname(path.resolve(root, entry.path));
        if (!rulesByParent.has(parent))
          rulesByParent.set(
            parent,
            readRules(xml, parent, hash).then((rules) =>
              ignoreMatcher([
                ...clientPatterns,
                ...[
                  rules.own["svn:global-ignores"],
                  ...rules.inherited.map((rule) => rule.value),
                ].flatMap((value) => value.split(/\s+/).filter(Boolean)),
              ]),
            ),
          );
        return rulesByParent.get(parent);
      };
      const expand = async (entry, ignored) => {
        if (signal?.aborted) throw new SvnError("操作已取消", "CANCELLED");
        const full = await this.guard(root, entry.path);
        let stat;
        try {
          stat = await fs.lstat(full);
        } catch (error) {
          if (error.code === "ENOENT") return;
          throw error;
        }
        if (!stat.isDirectory()) return;
        entry.directory = true;
        let children;
        try {
          children = await fs.readdir(full, { withFileTypes: true });
        } catch (error) {
          if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) {
            entry.scanError = "目录暂时无法读取，请检查权限后刷新";
            return;
          }
          throw error;
        }
        // A nested working copy is a separate boundary, not loose files to add.
        if (children.some((child) => child.name.toLowerCase() === ".svn")) {
          entry.scanError = "这是独立工作副本，请单独打开";
          return;
        }
        let inspected = 0;
        for (const child of children) {
          if (++inspected % 256 === 0)
            await new Promise((resolve) => setImmediate(resolve));
          if (signal?.aborted) throw new SvnError("操作已取消", "CANCELLED");
          if (child.isSymbolicLink()) continue;
          const relative = `${entry.path}/${child.name}`;
          if (seen.has(relative)) continue;
          seen.add(relative);
          const file = {
            ...entry,
            id: relative,
            path: relative,
            directory: child.isDirectory(),
            status: ignored(child.name) ? "ignored" : "unversioned",
          };
          if (file.status === "ignored" && !p.showIgnored) continue;
          files.push(file);
          if (file.directory && file.status !== "ignored")
            await expand(file, ignored);
        }
      };
      for (const entry of [...files]) {
        if (entry.status !== "unversioned" || !entry.directory || entry.symlink)
          continue;
        // guard rejects links; leave existing SVN entries visible without following them.
        const full = path.resolve(root, entry.path);
        if ((await fs.lstat(full).catch(() => null))?.isSymbolicLink())
          continue;
        await expand(entry, await inheritedMatch(entry));
      }
      return files;
    };
    const info = async () => (await xml(["info", "--xml", "."])).info.entry;
    const snapshot = async (entries) => {
      const result = [];
      for (const entry of entries) {
        const file = await this.guard(root, entry.path);
        let stat;
        try {
          stat = await fs.lstat(file);
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        result.push([
          entry.path,
          entry.status,
          entry.props,
          entry.treeConflict,
          entry.copied,
          entry.movedFrom,
          entry.movedTo,
          stat?.mtimeMs,
          stat?.size,
        ]);
      }
      return hash(result);
    };
    const plan = async (operation) => {
      const all = await status();
      let chosen = all.filter((e) => p.paths.includes(e.path));
      if (!chosen.length)
        throw new SvnError("所选路径没有可操作的变更，请刷新", "VALIDATION");
      if (operation === "commit") {
        if (
          chosen.some(
            (e) =>
              [
                "conflicted",
                "missing",
                "obstructed",
                "incomplete",
                "unversioned",
                "ignored",
              ].includes(e.status) ||
              e.treeConflict ||
              e.props === "conflicted",
          )
        )
          throw new SvnError(
            "所选文件包含未添加、缺失或冲突项，请先处理后再提交",
            "VALIDATION",
          );
        const dependencies = all.filter(
          (e) =>
            e.status === "added" &&
            chosen.some((c) => c.path.startsWith(e.path + "/")),
        );
        chosen = [
          ...new Map(
            [...chosen, ...dependencies].map((e) => [e.path, e]),
          ).values(),
        ];
        for (const e of chosen)
          if (["deleted", "replaced"].includes(e.status))
            chosen.push(
              ...all.filter(
                (c) => c.path.startsWith(e.path + "/") && !chosen.includes(c),
              ),
            );
        if (
          chosen.some(
            (e) =>
              (e.movedFrom &&
                !chosen.some(
                  (c) => c.path === e.movedFrom.replaceAll("\\", "/"),
                )) ||
              (e.movedTo &&
                !chosen.some(
                  (c) => c.path === e.movedTo.replaceAll("\\", "/"),
                )),
          )
        )
          throw new SvnError("移动操作的源和目标必须一起提交", "VALIDATION");
      } else {
        chosen = all.filter(
          (e) =>
            chosen.some(
              (c) => e.path === c.path || e.path.startsWith(c.path + "/"),
            ) && !["unversioned", "ignored"].includes(e.status),
        );
      }
      chosen.sort((a, b) => a.path.localeCompare(b.path));
      return {
        entries: chosen,
        paths: chosen.map((e) => e.path),
        fingerprint: await snapshot(chosen),
        warnings: chosen.some((e) => ["deleted", "replaced"].includes(e.status))
          ? ["目录删除／替换将包含该目录下的全部内容，请核对影响范围。"]
          : [],
      };
    };
    switch (method) {
      case "info": {
        const entry = await info();
        return {
          url: entry.url,
          revision: Number(entry.revision),
          repositoryRoot: entry.repository.root,
          uuid: entry.repository.uuid,
          path: root,
          wcRoot: entry["wc-info"]["wcroot-abspath"],
        };
      }
      case "incoming": {
        const data = parser.parse(
          (
            await cli(
              ["status", "--xml", "--show-updates", "--ignore-externals", "."],
              { timeout: 30000 },
            )
          ).toString("utf8"),
        );
        const entries = [
          ...array(data.status?.target).flatMap((target) =>
            array(target.entry),
          ),
          ...array(data.status?.changelist).flatMap((list) =>
            array(list.entry),
          ),
        ];
        const changed = await Promise.all(
          entries.map(async (entry) => {
            const status = entry["repos-status"];
            if (!status) return null;
            const propsChanged = ![undefined, "none", "normal"].includes(
              status.props,
            );
            if (["none", "normal"].includes(status.item) && !propsChanged)
              return null;
            // Parent directories also report modified for changed children; count
            // their own property changes, additions and deletions, not that summary.
            if (status.item === "modified" && !propsChanged) {
              const localPath = path.isAbsolute(entry.path)
                ? entry.path
                : path.join(root, entry.path);
              if ((await fs.stat(localPath).catch(() => null))?.isDirectory())
                return null;
            }
            return entry.path;
          }),
        );
        const paths = [...new Set(changed.filter((value) => value !== null))];
        return {
          count: paths.length,
          paths,
          checkedAt: new Date().toISOString(),
        };
      }
      case "status":
        return status();
      case "tree": {
        const directory = await this.guard(root, p.path);
        return (await fs.readdir(directory, { withFileTypes: true }))
          .filter((e) => e.name !== ".svn" && !e.isSymbolicLink())
          .map((e) => ({
            path: path
              .relative(root, path.join(directory, e.name))
              .replaceAll("\\", "/"),
            name: e.name,
            directory: e.isDirectory(),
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
        const current = await plan("commit");
        if (current.fingerprint !== p.fingerprint)
          throw new SvnError("文件状态已变化，请重新预览提交范围", "STALE");
        const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-commit-"));
        try {
          await fs.writeFile(path.join(temp, "message"), p.message, {
            mode: 0o600,
          });
          await fs.writeFile(
            path.join(temp, "targets"),
            iconv.encode(
              (await Promise.all(current.paths.map(local))).join("\n"),
              nativeEncoding,
            ),
            { mode: 0o600 },
          );
          return {
            output: decodeOutput(
              await cli([
                "commit",
                "--depth",
                "empty",
                "--encoding",
                "UTF-8",
                "--file",
                path.join(temp, "message"),
                "--targets",
                path.join(temp, "targets"),
                ...(p.keepLocks ? ["--no-unlock"] : []),
              ]),
            ),
            paths: current.paths,
          };
        } finally {
          await fs.rm(temp, { recursive: true, force: true });
        }
      }
      case "revert": {
        const current = await plan("revert");
        if (current.fingerprint !== p.fingerprint)
          throw new SvnError("文件状态已变化，请重新预览还原范围", "STALE");
        const backup = await this.backup.create(
          root,
          await Promise.all(current.paths.map((f) => this.guard(root, f))),
          "还原前备份",
        );
        await batch("revert", ["--depth", "infinity"], await targets());
        return {
          backupId: backup.id,
          output: "已还原。新增文件和未跟踪文件不会被删除。",
        };
      }
      case "syncCommit":
      case "update": {
        let selectedPaths = p.paths;
        if (method === "syncCommit") {
          const current = await plan("commit");
          if (current.fingerprint !== p.fingerprint)
            throw new SvnError("提交范围已变化，请重新检查后再拉取", "STALE");
          // A directory target updates only its own base and properties. Added
          // entries have no repository base and must keep their local schedule.
          selectedPaths = current.entries
            .filter((entry) => entry.status !== "added")
            .map((entry) => entry.path);
        }
        const list = await Promise.all(selectedPaths.map(local));
        const output = [];
        let chunk = [],
          length = 0;
        for (const target of list) {
          if (length + target.length > 16000 && chunk.length) {
            output.push(
              decodeOutput(
                await cli([
                  "update",
                  ...(method === "syncCommit" ? ["--depth", "empty"] : []),
                  "--accept",
                  "postpone",
                  "-r",
                  p.revision || "HEAD",
                  "--",
                  ...chunk,
                ]),
              ),
            );
            chunk = [];
            length = 0;
          }
          chunk.push(target);
          length += target.length + 3;
        }
        if (chunk.length)
          output.push(
            decodeOutput(
              await cli([
                "update",
                ...(method === "syncCommit" ? ["--depth", "empty"] : []),
                "--accept",
                "postpone",
                "-r",
                p.revision || "HEAD",
                "--",
                ...chunk,
              ]),
            ),
          );
        return updateResult(output.join("\n"));
      }
      case "add":
        return {
          output: decodeOutput(
            await batch(
              "add",
              ["--parents", "--depth", "infinity"],
              await Promise.all(
                p.paths
                  .filter(
                    (target, index, paths) =>
                      paths.indexOf(target) === index &&
                      !paths.some((parent) => target.startsWith(parent + "/")),
                  )
                  .map(local),
              ),
            ),
          ),
        };
      case "untrackAndIgnore":
      case "untrack": {
        // Validate every target before scheduling any removal. Parent selections
        // subsume descendants so SVN never processes the same entry twice.
        const full = await Promise.all(p.paths.map((f) => this.guard(root, f)));
        if (full.includes(root))
          throw new SvnError("不能停止跟踪工作副本根目录", "VALIDATION");
        const unique = [
          ...new Set(
            full.map((target) =>
              path.relative(root, target).replaceAll("\\", "/"),
            ),
          ),
        ].sort((a, b) => a.length - b.length);
        const chosen = [];
        for (const target of unique) {
          if (chosen.some((parent) => target.startsWith(`${parent}/`)))
            continue;
          await fs.lstat(await this.guard(root, target));
          await xml(["info", "--xml", "--", await local(target)]);
          chosen.push(target);
        }
        const ignores = new Map();
        if (method === "untrackAndIgnore") {
          for (const target of chosen) {
            const parent =
              path.posix.dirname(target) === "."
                ? ""
                : path.posix.dirname(target);
            if (!ignores.has(parent)) {
              await xml(["info", "--xml", "--", await local(parent)]);
              await readRules(xml, await this.guard(root, parent), hash);
              ignores.set(parent, []);
            }
            ignores
              .get(parent)
              .push(
                [...path.posix.basename(target)]
                  .map(
                    (c) =>
                      ({ "*": "[*]", "?": "[?]", "[": "[[]", "]": "[]]" })[c] ||
                      c,
                  )
                  .join(""),
              );
          }
        }
        const output = decodeOutput(
          await batch(
            "delete",
            ["--keep-local", "--force"],
            await Promise.all(chosen.map(local)),
          ),
        );
        try {
          for (const [parent, patterns] of ignores) {
            const currentRules = await readRules(
              xml,
              await this.guard(root, parent),
              hash,
            );
            await this.setProperty(
              cli,
              await local(parent),
              "svn:ignore",
              [
                ...new Set([
                  ...currentRules.own["svn:ignore"]
                    .split(/\r?\n/)
                    .filter(Boolean),
                  ...patterns,
                ]),
              ].join("\n"),
            );
          }
        } catch (error) {
          throw new SvnError(
            `已停止跟踪并保留本地内容，但忽略规则未全部保存，请刷新并补充忽略规则。${error.message}`,
            error.code || "SVN",
          );
        }
        return { output };
      }
      case "delete": {
        const full = await Promise.all(p.paths.map((f) => this.guard(root, f)));
        if (full.includes(root))
          throw new SvnError("不能删除工作副本根目录", "VALIDATION");
        const backup =
          p.backup === false
            ? null
            : await this.backup.create(root, full, "删除前备份");
        return {
          backupId: backup?.id,
          output: decodeOutput(
            await batch("delete", ["--force"], await targets()),
          ),
        };
      }
      case "move": {
        if (!p.path || !p.destination || p.path === p.destination)
          throw new SvnError("请输入不同的源和目标路径", "VALIDATION");
        await this.guard(root, p.destination);
        return {
          output: decodeOutput(
            await cli(["move", "--", await local(p.path), p.destination]),
          ),
        };
      }
      case "cleanup":
        return {
          output:
            decodeOutput(await cli(["cleanup", "."])) ||
            "清理完成。未删除任何未跟踪或忽略的文件。",
        };
      case "lock":
        return {
          output: decodeOutput(
            await batch("lock", ["--message", p.message], await targets()),
          ),
        };
      case "unlock":
        return {
          output: decodeOutput(await batch("unlock", [], await targets())),
        };
      case "ignore": {
        const target = await local(p.directory);
        const rules = await readRules(
          xml,
          await this.guard(root, p.directory),
          hash,
        );
        const text = rules.own["svn:ignore"];
        const next = [
          ...new Set([...text.split(/\r?\n/).filter(Boolean), ...p.patterns]),
        ].join("\n");
        return this.setProperty(cli, target, "svn:ignore", next);
      }
      case "ignoreRules":
      case "ignorePreview":
      case "saveIgnoreRules": {
        const target = await this.guard(root, p.directory);
        if (!(await fs.stat(target)).isDirectory())
          throw new SvnError("忽略规则只能设置在目录上", "VALIDATION");
        const current = await readRules(xml, target, hash);
        if (method === "ignoreRules") return current;
        if (method === "ignorePreview")
          return previewRules({
            xml,
            target,
            property: p.property,
            value: p.value,
            signal,
          });
        if (current.fingerprint !== p.fingerprint)
          throw new SvnError("规则已被其他操作修改，请重新加载后编辑", "STALE");
        if (!p.value.trim() && !current.own[p.property]) return current;
        await this.setProperty(
          cli,
          `${target}@`,
          p.property,
          p.value.trim() ? p.value.replaceAll("\r\n", "\n") : null,
        );
        return readRules(xml, target, hash);
      }
      case "properties": {
        const result = await xml([
          "proplist",
          "--xml",
          "--verbose",
          await local(p.path),
        ]);
        return array(result.properties?.target?.property).map((e) => ({
          name: e.name,
          value:
            e.encoding === "base64"
              ? Buffer.from(e["#text"] || "", "base64").toString("utf8")
              : String(e["#text"] || ""),
        }));
      }
      case "setProperty":
        return this.setProperty(cli, await local(p.path), p.name, p.value);
      case "log": {
        const data = await xml([
          "log",
          "--xml",
          "--verbose",
          "--limit",
          String(p.limit),
          "-r",
          `${p.start ?? "HEAD"}:0`,
          await local(p.path),
        ]);
        return array(data.log?.logentry).map((e) => ({
          revision: Number(e.revision),
          author: String(e.author || "未知作者"),
          date: String(e.date || ""),
          message: String(e.msg || ""),
          paths: array(e.paths?.path).map((f) => ({
            path: f["#text"],
            action: f.action,
            kind: f.kind,
            copyFrom: f["copyfrom-path"],
            copyRevision: f["copyfrom-rev"]
              ? Number(f["copyfrom-rev"])
              : undefined,
          })),
        }));
      }
      case "diff":
        return this.diff({ p, root, cli, xml, local, status, info });
      case "conflict": {
        const target = await local(p.path);
        const data = (await xml(["info", "--xml", target])).info.entry;
        const conflicts = array(data.conflict);
        const tree = data["tree-conflict"];
        const current = await fs
          .readFile(await this.guard(root, p.path))
          .catch((e) => {
            if (e.code === "ENOENT" || e.code === "EISDIR") return empty();
            throw e;
          });
        const files = {};
        for (const conflict of conflicts)
          for (const key of [
            "prev-base-file",
            "prev-wc-file",
            "cur-base-file",
            "prop-file",
          ])
            if (conflict[key]) {
              const full = path.isAbsolute(conflict[key])
                ? conflict[key]
                : path.join(root, conflict[key]);
              const relative = path.relative(root, full);
              try {
                files[key] = decode(
                  await fs.readFile(await this.guard(root, relative)),
                );
              } catch (e) {
                if (e.code !== "ENOENT") throw e;
              }
            }
        return {
          conflicts,
          tree,
          files,
          current: decode(current),
          fingerprint: hash(current),
          kinds: [
            ...new Set([
              ...conflicts.map((c) => c.type),
              ...(tree ? ["tree"] : []),
            ]),
          ],
        };
      }
      case "resolve": {
        const latest = (await xml(["info", "--xml", await local(p.path)])).info
          .entry;
        if (
          !array(latest.conflict).some(
            (conflict) => conflict.type === p.kind,
          ) &&
          !(p.kind === "tree" && latest["tree-conflict"])
        )
          throw new SvnError(
            "此冲突已被其他操作处理，请刷新后重新检查",
            "STALE",
          );
        const full = await this.guard(root, p.path);
        const current = await fs.readFile(full).catch((e) => {
          if (["ENOENT", "EISDIR"].includes(e.code)) return empty();
          throw e;
        });
        if (hash(current) !== p.fingerprint)
          throw new SvnError(
            "冲突文件已被外部修改，请重新打开冲突面板",
            "STALE",
          );
        if (p.kind === "tree" && p.accept !== "working")
          throw new SvnError(
            "树冲突仅支持修复结构后确认当前工作副本",
            "VALIDATION",
          );
        await this.backup.create(root, [full], "冲突解决前备份");
        if (p.content !== undefined) {
          if (p.kind !== "text")
            throw new SvnError("只有文本冲突可以写入合并结果", "VALIDATION");
          if (/^(<{7}|={7}|>{7}|\|{7})/m.test(p.content))
            throw new SvnError("合并结果仍包含冲突标记", "VALIDATION");
          const decoded = decode(current);
          if (decoded.binary)
            throw new SvnError("二进制冲突不能作为文本保存", "VALIDATION");
          let next = iconv.encode(p.content, decoded.encoding);
          if (
            decoded.bom &&
            !next.subarray(0, 3).equals(Buffer.from([239, 187, 191]))
          )
            next = Buffer.concat([Buffer.from([239, 187, 191]), next]);
          await fs.writeFile(full, next);
        }
        return {
          output: decodeOutput(
            await cli([
              "resolve",
              "--depth",
              "empty",
              "--accept",
              p.accept,
              peg(full),
            ]),
          ),
        };
      }
      case "aiContext": {
        const all = await status();
        const selected = p.paths?.length
          ? all.filter((entry) =>
              p.paths.some(
                (chosen) =>
                  entry.path === chosen ||
                  entry.path.startsWith(chosen + "/"),
              ),
            )
          : all;
        const entries = selected.filter((entry) => entry.status !== "ignored");
        if (!entries.length)
          throw new SvnError("没有可分析的变更", "VALIDATION");
        const tracked = entries.filter(
          (entry) => entry.status !== "unversioned",
        );
        const overview = entries
          .map(
            (entry) =>
              `${letters[entry.status] || "?"} ${entry.path || "."}`,
          )
          .join("\n");
        // `svn diff` accepts positional targets only: it rejects --targets and
        // a trailing empty peg revision, and silently skips a missing path.
        const flags = ["--internal-diff", "--depth", "infinity"];
        const diffOf = async (targets) =>
          decodeOutput(await cli(["diff", ...flags, ...targets]));
        const plain = [];
        for (const entry of tracked) {
          if (!entry.path) continue;
          try {
            await this.guard(root, entry.path);
            plain.push(
              entry.path.startsWith("-") ? `./${entry.path}` : entry.path,
            );
          } catch {
            // Listed in the overview, but this working copy refuses to address it.
          }
        }
        // Keep each command line well below the platform argument limit.
        const chunked = async () => {
          const parts = [];
          let chunk = [];
          let size = 0;
          for (const item of plain) {
            if (chunk.length >= 40 || size + item.length > 4000) {
              parts.push(await diffOf(chunk));
              chunk = [];
              size = 0;
            }
            chunk.push(item);
            size += item.length + 1;
          }
          if (chunk.length) parts.push(await diffOf(chunk));
          return parts.filter(Boolean).join("\n");
        };
        let diff = "";
        if (tracked.length) {
          try {
            // Without a selection the whole working copy is one cheap call.
            diff = p.paths?.length ? await chunked() : await diffOf(["."]);
          } catch (error) {
            if (error?.code === "CANCELLED") throw error;
            try {
              diff = await chunked();
            } catch (inner) {
              if (inner?.code === "CANCELLED") throw inner;
              diff = "";
            }
          }
        }
        const cap = limits.maxAiContextBytes;
        const truncated = Buffer.byteLength(diff) > cap;
        const clipped = truncated
          ? Buffer.from(diff)
              .subarray(0, cap)
              .toString("utf8")
              .replace(/\uFFFD+$/, "")
          : diff;
        const text = [
          `# 变更概览（${entries.length} 个路径）`,
          overview,
          "",
          "# 差异",
          truncated ? clipped + "\n…（差异超过上限，已截断）" : diff,
        ].join("\n");
        return {
          text,
          files: entries.length,
          truncated,
          source: "working",
          bytes: Buffer.byteLength(text),
        };
      }
      case "backups":
        return this.backup.list(root);
      case "restoreBackup":
        return this.backup.restore(root, p.backupId, (relative) =>
          this.guard(root, relative),
        );
      default:
        throw new SvnError("未知操作", "VALIDATION");
    }
  }
  async setProperty(cli, target, name, value) {
    if (value === null)
      return {
        output: decodeOutput(await cli(["propdel", name, "--", target])),
      };
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-property-"));
    try {
      const file = path.join(temp, "value");
      await fs.writeFile(file, value, { mode: 0o600 });
      return {
        output: decodeOutput(
          await cli([
            "propset",
            name,
            "--file",
            file,
            ...(name.startsWith("svn:") ? ["--encoding", "UTF-8"] : []),
            "--",
            target,
          ]),
        ),
      };
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
  async diff({ p, root, cli, xml, local, status, info }) {
    const max = p.loadLarge ? 32 * 1024 ** 2 : 5 * 1024 ** 2;
    let before = empty(),
      after = empty(),
      props = "",
      directory = false;
    try {
      if (p.oldRevision !== undefined && p.newRevision !== undefined) {
        const rootInfo = await info();
        const repoPath = p.repositoryPath;
        if (!repoPath?.startsWith("/") || repoPath.split("/").includes(".."))
          throw new SvnError("历史路径无效", "VALIDATION");
        const url =
          rootInfo.repository.root.replace(/\/$/, "") +
          repoPath.split("/").map(encodeURIComponent).join("/");
        const target = `${url}@${p.peg ?? p.newRevision}`;
        const cat = async (revision) => {
          try {
            return await cli(["cat", "-r", revision, target], {
              maxBytes: max,
            });
          } catch (e) {
            if (/E160013|E200009|E195012|E195007|E170000/.test(e.message))
              return empty();
            throw e;
          }
        };
        [before, after] = await Promise.all([
          cat(p.oldRevision),
          cat(p.newRevision),
        ]);
        try {
          props = decodeOutput(
            await cli(
              [
                "diff",
                "--internal-diff",
                "--properties-only",
                "-r",
                `${p.oldRevision}:${p.newRevision}`,
                target,
              ],
              { maxBytes: max },
            ),
          );
        } catch (e) {
          if (!/E160013|E195012|E195007|E200009/.test(e.message)) throw e;
        }
      } else {
        const full = await this.guard(root, p.path);
        let entry = (await status(full)).find((e) => e.path === p.path);
        // SVN cannot query a child beneath an unversioned parent directly.
        if (!entry) entry = (await status()).find((e) => e.path === p.path);
        let stat;
        try {
          stat = await fs.stat(full);
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
        directory = stat?.isDirectory() || false;
        if ((stat?.size || 0) > max && !directory)
          return {
            path: p.path,
            large: true,
            size: stat.size,
            before: "",
            after: "",
          };
        if (!directory) {
          if (stat) after = await fs.readFile(full);
          if (
            !entry ||
            !["added", "unversioned", "ignored"].includes(entry.status) ||
            entry.copied
          ) {
            try {
              before = await cli(["cat", "-r", "BASE", await local(p.path)], {
                maxBytes: max,
              });
            } catch (e) {
              if (/E200009|E145001/.test(e.message)) directory = true;
              else throw e;
            }
          }
        }
        if (!entry || !["unversioned", "ignored"].includes(entry.status)) {
          try {
            props = decodeOutput(
              await cli(
                [
                  "diff",
                  "--internal-diff",
                  "--properties-only",
                  "--",
                  p.path || ".",
                ],
                { maxBytes: max },
              ),
            );
          } catch (e) {
            if (!/E200009/.test(e.message)) throw e;
          }
        }
      }
    } catch (e) {
      if (e.code === "LIMIT")
        return { path: p.path, large: true, before: "", after: "" };
      throw e;
    }
    const a = decode(before, p.encoding),
      b = decode(after, p.encoding);
    return {
      path: p.path,
      before: a.text,
      after: b.text,
      binary: !!(a.binary || b.binary),
      directory,
      encoding: b.encoding === "binary" ? a.encoding : b.encoding,
      eol: /\r\n/.test(b.text || a.text) ? "CRLF" : "LF",
      properties: props,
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
}
module.exports = { SvnService, decode, parser, array, hash };
