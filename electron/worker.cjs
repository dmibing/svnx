const { parentPort } = require("node:worker_threads");
const fs = require("node:fs/promises");
const path = require("node:path");
const { SvnService } = require("./svn.cjs");
const { GitService } = require("./git.cjs");
const { Scheduler } = require("./scheduler.cjs");
const { run, VcsError } = require("./runner.cjs");
const { usage, maybeCollect } = require("./memory.cjs");
const port = process.parentPort || parentPort;
let svn, git;
const registry = new Map();
const scheduler = new Scheduler();
const send = (message) => port.postMessage(message);
const serviceFor = (workspaceId) => {
  const service = registry.get(workspaceId);
  if (!service) throw new VcsError("工作副本未注册", "VALIDATION");
  return service;
};
const register = (workspace) => {
  const service = workspace.vcs === "git" ? git : svn;
  service.register(workspace);
  registry.set(workspace.id, service);
};
// Prefer the engine whose metadata directory sits in the chosen directory, so a
// Git repository nested in a Subversion working copy still opens as Git.
const detect = async (directory) => {
  const marker = async (name) =>
    !!(await fs.lstat(path.join(directory, name)).catch(() => null));
  if (await marker(".svn")) return svn;
  if (await marker(".git")) return git;
  try {
    return (await git.inspect(directory), git);
  } catch {}
  try {
    return (await svn.inspect(directory), svn);
  } catch {}
  throw new VcsError("请选择 SVN 工作副本或 Git 仓库目录", "VALIDATION");
};
port.on("message", async (event) => {
  const { id, method, params = {} } = process.parentPort ? event.data : event;
  if (method === "$cancel") {
    scheduler.cancel(params.id);
    return;
  }
  if (method === "$init") {
    svn = new SvnService({
      executable: params.svnExecutable || "svn",
      backupDirectory: params.backupDirectory,
    });
    git = new GitService({
      executable: params.gitExecutable || "git",
      backupDirectory: params.backupDirectory,
    });
    for (const workspace of params.workspaces || [])
      register({ ...workspace, vcs: workspace.vcs === "git" ? "git" : "svn" });
    send({ id, ok: true, data: true });
    return;
  }
  try {
    const data = await scheduler.submit(
      id,
      method === "$checkout" || method === "$clone"
        ? params.directory
        : method === "$inspect"
          ? params.path
          : registry.get(params.workspaceId)
            ? serviceFor(params.workspaceId).wcRoots.get(params.workspaceId) ||
              "__configuration__"
            : "__configuration__",
      async (signal) => {
        send({ type: "task", id, state: "running" });
        if (method === "$memory") return usage();
        if (method === "$inspect") {
          const service = await detect(params.path);
          return { ...(await service.inspect(params.path)), vcs: service === git ? "git" : "svn" };
        }
        if (method === "$register") {
          register(params);
          return true;
        }
        if (method === "$unregister") {
          const service = registry.get(params.id);
          service?.roots.delete(params.id);
          service?.wcRoots.delete(params.id);
          registry.delete(params.id);
          return true;
        }
        if (method === "$version") return svn.version(params.executable);
        if (method === "$executable") {
          const version = await svn.version(params.executable);
          svn.executable = params.executable;
          return version;
        }
        if (method === "$gitVersion") return git.version(params.executable);
        if (method === "$gitExecutable") {
          const version = await git.version(params.executable);
          git.executable = params.executable;
          return version;
        }
        if (method === "$checkout") {
          if (!/^(https?|svn|svn\+ssh|file):\/\//i.test(params.url))
            throw new VcsError("仓库地址协议不受支持", "VALIDATION");
          if (new URL(params.url).password)
            throw new VcsError(
              "请在认证窗口输入密码，不要写在地址中",
              "VALIDATION",
            );
          if ((await fs.readdir(params.directory)).length)
            throw new VcsError("检出目录必须为空", "VALIDATION");
          await run(
            svn.executable,
            [
              "checkout",
              "-r",
              params.revision || "HEAD",
              `${params.url}@`,
              ".",
            ],
            {
              cwd: params.directory,
              signal,
              credentials: params.credentials,
              progress: (bytes) => send({ type: "progress", id, bytes }),
            },
          );
          return { ...(await svn.inspect(params.directory)), vcs: "svn" };
        }
        if (method === "$clone") {
          if (!/^(https?|ssh|git|file):\/\//i.test(params.url))
            throw new VcsError("仓库地址协议不受支持", "VALIDATION");
          if (/(^|[^\w])https?:\/\/[^/@\s]+:[^/@\s]+@/.test(params.url))
            throw new VcsError(
              "请在认证窗口输入密码，不要写在地址中",
              "VALIDATION",
            );
          if ((await fs.readdir(params.directory)).length)
            throw new VcsError("克隆目录必须为空", "VALIDATION");
          const { runGit } = require("./git-runner.cjs");
          await runGit(
            git.executable,
            [
              "clone",
              ...(params.branch ? ["--branch", params.branch] : []),
              params.url,
              ".",
            ],
            {
              cwd: params.directory,
              signal,
              credentials: params.credentials,
              progress: (bytes) => send({ type: "progress", id, bytes }),
            },
          );
          return { ...(await git.inspect(params.directory)), vcs: "git" };
        }
        return serviceFor(params.workspaceId).execute(
          method,
          params,
          signal,
          (data) => send({ type: "progress", id, ...data }),
        );
      },
    );
    send({ id, ok: true, data });
    // Large status, diff and log payloads are released as soon as they ship.
    maybeCollect();
  } catch (e) {
    send({
      id,
      ok: false,
      error: {
        code: e.code || "VALIDATION",
        message: e.name === "ZodError" ? "请求参数不符合接口约束" : e.message,
      },
    });
  }
});
process.on("SIGTERM", () => {
  scheduler.close();
  process.exit(0);
});
