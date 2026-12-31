const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  utilityProcess,
  nativeTheme,
  shell,
  clipboard,
  net,
  session,
} = require("electron");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const {
  schemasFor,
  revision,
  capabilities,
  aiRequest,
} = require("./contracts.cjs");
const { limits } = require("./memory.cjs");
const { themes } = require("./themes.json");
const {
  SoftwareUpdate,
  RELEASE_URL,
  repository,
} = require("./software-update.cjs");

// electron-updater downloads through Node, which ignores the Windows system
// proxy. Reuse the proxy Chromium resolves so an installed copy behind a
// proxy can still check, download and install updates.
async function applySystemProxy() {
  if (process.env.HTTPS_PROXY || process.env.https_proxy) return;
  try {
    const resolved =
      await session.defaultSession.resolveProxy("https://github.com");
    const match = /(?:^|;\s*)PROXY\s+([^;\s]+)/i.exec(resolved || "");
    if (!match) return;
    process.env.HTTPS_PROXY = `http://${match[1]}`;
    process.env.HTTP_PROXY = process.env.HTTP_PROXY || process.env.HTTPS_PROXY;
  } catch {
    /* Keep the direct connection when the proxy cannot be resolved. */
  }
}

// Bound V8 heap for every process this app starts; the worker gets its own cap.
app.commandLine.appendSwitch(
  "js-flags",
  `--max-old-space-size=${limits.rendererHeapMb} --expose-gc`,
);

let softwareUpdate,
  installingUpdate = false;
// Electron only understands light, dark and system; every custom theme maps to
// the appearance it was designed for.
const themeAppearance = new Map(
  themes.map((theme) => [theme.id, theme.appearance]),
);
function applyTheme(id) {
  const appearance = themeAppearance.get(id) || "system";
  nativeTheme.themeSource = appearance === "system" ? "system" : appearance;
}

// Separate Chromium caches when multiple development instances are running.
if (process.env.REVX_DEV_URL) {
  const sessionDirectory = fsSync.mkdtempSync(
    path.join(os.tmpdir(), "revx-dev-"),
  );
  app.setPath("sessionData", sessionDirectory);
}
let window, worker, config, configFile, checkoutDirectory;
const startupSignal = process.env.REVX_STARTUP_SIGNAL;
let startupCompleted = false;
function completeStartup() {
  if (startupCompleted) return;
  startupCompleted = true;
  // The launcher supplies a per-launch temporary directory. Never persist it.
  if (startupSignal && path.basename(startupSignal) === "startup.ready")
    fsSync.writeFileSync(startupSignal, "ready");
}
ipcMain.on("revx:startup-ready", (event) => {
  if (startupCompleted || !window || event.sender !== window.webContents)
    return;
  window.show();
  try {
    completeStartup();
  } catch {
    /* Launcher also watches process lifetime. */
  }
});
let writing = Promise.resolve();
const pending = new Map(),
  activeTasks = new Map(),
  watchers = new Map();
// Queries that never change the working copy. They must not broadcast
// "changed": the renderer refreshes on that event, and a query it runs while
// refreshing would then trigger the next refresh, looping forever.
const readMethods = new Set([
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
  "aiContext",
  "inProgress",
  "tags",
  "remotes",
  "compare",
  "blame",
  "reflog",
  "submodules",
  "mergePreview",
  "avatars",
]);
const defaults = {
  statusCat: true,
  theme: "system",
  listWidth: 330,
  svnPath: "svn",
  gitPath: "git",
  externalTool: "",
  locale: "zh-CN",
  autoCheckUpdates: true,
  updateCheckMinutes: 5,
  aiBaseUrl: "",
  aiModel: "",
};
let updateCheckTimer, memoryTimer;
const incomingUpdates = {};
const checkingUpdates = new Set();
async function checkIncoming(workspace) {
  if (!config.settings.autoCheckUpdates || checkingUpdates.has(workspace.id))
    return;
  checkingUpdates.add(workspace.id);
  try {
    const result = await rpc("incoming", { workspaceId: workspace.id });
    if (
      !config.settings.autoCheckUpdates ||
      !config.workspaces.some((w) => w.id === workspace.id)
    )
      return;
    incomingUpdates[workspace.id] = result;
    broadcast({ type: "incoming", workspaceId: workspace.id, result });
  } catch (error) {
    if (!config.settings.autoCheckUpdates) return;
    const result = { ...incomingUpdates[workspace.id], error: error.message };
    incomingUpdates[workspace.id] = result;
    broadcast({ type: "incoming", workspaceId: workspace.id, result });
  } finally {
    checkingUpdates.delete(workspace.id);
  }
}
function scheduleUpdateChecks() {
  clearInterval(updateCheckTimer);
  if (!config.settings.autoCheckUpdates) return;
  const checkAll = async () => {
    for (const workspace of config.workspaces) await checkIncoming(workspace);
  };
  updateCheckTimer = setInterval(
    checkAll,
    config.settings.updateCheckMinutes * 60000,
  );
  updateCheckTimer.unref();
  void checkAll();
}
// Report worker memory so the status bar can show it and the worker can scale
// its own budgets down before the heap limit is reached.
function scheduleMemoryReports() {
  clearInterval(memoryTimer);
  memoryTimer = setInterval(async () => {
    try {
      broadcast({ type: "memory", usage: await rpc("$memory") });
    } catch {
      /* The worker restarts with the app; a missed sample is harmless. */
    }
  }, 15000);
  memoryTimer.unref();
}
function broadcast(data) {
  if (window && !window.isDestroyed())
    window.webContents.send("revx:event", data);
}
async function save() {
  const text = JSON.stringify(config, null, 2);
  writing = writing
    .catch(() => {})
    .then(async () => {
      const temp = configFile + ".tmp";
      await fs.writeFile(temp, text, { mode: 0o600 });
      await fs.rename(temp, configFile);
    });
  return writing;
}
function rpc(method, params = {}, id = randomUUID()) {
  return new Promise((resolve, reject) => {
    if (!worker)
      return reject(
        Object.assign(new Error("后台服务不可用，请重启应用"), {
          code: "SERVICE",
        }),
      );
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, method, params });
  });
}
function watch(w) {
  if (watchers.has(w.id)) return;
  let timer;
  try {
    const handle = fsSync.watch(w.path, { recursive: true }, (_, filename) => {
      // Repository metadata changes constantly while commands run.
      if (
        filename
          ?.split(/[\\/]/)
          .some((part) => [".svn", ".git"].includes(part.toLowerCase()))
      )
        return;
      clearTimeout(timer);
      timer = setTimeout(
        () => broadcast({ type: "changed", workspaceId: w.id }),
        600,
      );
    });
    handle.on("error", () => {
      handle.close();
      watchers.delete(w.id);
    });
    watchers.set(w.id, {
      close() {
        clearTimeout(timer);
        handle.close();
      },
    });
  } catch {}
}
async function register(data) {
  const existing = config.workspaces.find(
    (w) => w.path.toLowerCase() === data.path.toLowerCase(),
  );
  const w = {
    ...data,
    vcs: data.vcs === "git" ? "git" : "svn",
    id: existing?.id || randomUUID(),
  };
  config.workspaces = [...config.workspaces.filter((x) => x.id !== w.id), w];
  await rpc("$register", w);
  watch(w);
  await save();
  broadcast({ type: "workspaces", workspaces: config.workspaces });
  void checkIncoming(w);
  return w;
}
function trusted(event) {
  if (
    !window ||
    event.sender !== window.webContents ||
    event.senderFrame !== window.webContents.mainFrame
  )
    throw new Error("拒绝未知窗口请求");
}
function handle(channel, callback) {
  ipcMain.handle(channel, async (event, ...args) => {
    trusted(event);
    try {
      return { ok: true, data: await callback(...args) };
    } catch (e) {
      return {
        ok: false,
        error: {
          code: e.code || "VALIDATION",
          message: e.name === "ZodError" ? "请求参数无效" : e.message,
        },
      };
    }
  });
}
const aiPrompts = {
  commitMessage: {
    system:
      "你是版本控制助手。根据提供的变更概览与差异，输出一条简洁的中文提交说明。只输出提交说明本身：首行不超过 50 个字，说明做了什么以及为什么；需要时用空行分隔正文要点。不要输出解释、代码块标记或引号。",
    user: (context) => `请为以下变更生成提交说明。\n\n${context.text}`,
  },
  review: {
    system:
      "你是严谨的代码审核助手。审核提供的变更，指出真实缺陷、风险与遗漏，按严重程度排序，用中文输出简短要点，每条一行并注明文件路径。如果没有发现问题，明确说明未发现阻塞性问题，并给出最多三条改进建议。不要复述差异全文。",
    user: (context) => `请审核以下变更。\n\n${context.text}`,
  },
};
async function setup() {
  const dataRoot = process.env.REVX_TEST_DATA || app.getPath("userData");
  await fs.mkdir(dataRoot, { recursive: true });
  configFile = path.join(dataRoot, "settings.json");
  try {
    config = JSON.parse(await fs.readFile(configFile, "utf8"));
    if (config.version !== 1 || !Array.isArray(config.workspaces))
      throw new Error();
    config.settings = { ...defaults, ...config.settings };
  } catch {
    config = { version: 1, settings: { ...defaults }, workspaces: [] };
  }
  // Workspaces recorded before Git support existed are Subversion working copies.
  config.workspaces = config.workspaces.map((w) => ({
    ...w,
    vcs: w.vcs === "git" ? "git" : "svn",
  }));
  worker = utilityProcess.fork(path.join(__dirname, "worker.cjs"), [], {
    stdio: "pipe",
    serviceName: "RevX 版本库服务",
    execArgv: [`--max-old-space-size=${limits.workerHeapMb}`, "--expose-gc"],
  });
  worker.on("message", (m) => {
    if (m.type) {
      broadcast(m);
      return;
    }
    const request = pending.get(m.id);
    if (!request) return;
    pending.delete(m.id);
    m.ok
      ? request.resolve(m.data)
      : request.reject(Object.assign(new Error(m.error.message), m.error));
  });
  worker.on("exit", () => {
    worker = null;
    for (const r of pending.values())
      r.reject(
        Object.assign(new Error("后台服务已退出，请重启并刷新工作副本"), {
          code: "SERVICE",
        }),
      );
    pending.clear();
    broadcast({
      type: "service-error",
      message: "后台服务已退出，请重启应用。",
    });
  });
  await rpc("$init", {
    svnExecutable: config.settings.svnPath,
    gitExecutable: config.settings.gitPath,
    backupDirectory: path.join(dataRoot, "backups"),
    workspaces: config.workspaces,
  });
  for (const w of config.workspaces) watch(w);
  applyTheme(config.settings.theme);
  handle("revx:bootstrap", async () => {
    let engine, engineError, gitEngine, gitEngineError;
    try {
      engine = await rpc("$version");
    } catch (e) {
      engineError = e.message;
    }
    try {
      gitEngine = await rpc("$gitVersion");
    } catch (e) {
      gitEngineError = e.message;
    }
    return {
      ...config,
      engine,
      engineError,
      gitEngine,
      gitEngineError,
      capabilities,
      incomingUpdates,
    };
  });
  const installed =
    app.isPackaged &&
    process.platform === "win32" &&
    // The marker was renamed with the product; accept the old name so an
    // existing 0.2.0 installation is still recognised after an in-place upgrade.
    ["revx-installed", "svnx-installed"].some((marker) =>
      fsSync.existsSync(path.join(process.resourcesPath, marker)),
    );
  const updater = installed ? require("electron-updater").autoUpdater : null;
  if (updater) {
    // app-update.yml ships the sanitised placeholder; point the updater at the
    // repository this build was actually released to.
    const [owner, repo] = repository.split("/");
    updater.setFeedURL({
      provider: "github",
      owner,
      repo,
      releaseType: "release",
    });
  }
  softwareUpdate = new SoftwareUpdate({
    currentVersion: app.getVersion(),
    mode: installed
      ? "installed"
      : process.env.PORTABLE_EXECUTABLE_FILE
        ? "portable"
        : "manual",
    updater,
    fetchRelease: async (url) => {
      const response = await net.fetch(url, {
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
        headers: { Accept: "application/vnd.github+json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (Number(response.headers.get("content-length")) > 1024 * 1024)
        throw new Error("Release metadata too large");
      const text = await response.text();
      if (text.length > 1024 * 1024)
        throw new Error("Release metadata too large");
      return JSON.parse(text);
    },
    busy: () => activeTasks.size > 0,
    install: () => {
      installingUpdate = true;
      setImmediate(() => {
        try {
          require("electron-updater").autoUpdater.quitAndInstall(true, true);
        } catch (error) {
          require("electron-updater").autoUpdater.emit("error", error);
        }
      });
    },
  });
  softwareUpdate.on("state", (state) => {
    if (state.phase !== "installing") installingUpdate = false;
    broadcast({ type: "software-update", state });
  });
  handle("revx:software-update", async (action) => {
    if (
      !["status", "check", "download", "cancel", "install", "release"].includes(
        action,
      )
    )
      throw new Error("不支持的更新操作");
    if (action === "check") {
      await applySystemProxy();
      return softwareUpdate.check();
    }
    if (action === "download") return softwareUpdate.download();
    if (action === "cancel") return softwareUpdate.cancel();
    if (action === "install") return softwareUpdate.apply();
    if (action === "release") await shell.openExternal(RELEASE_URL);
    return softwareUpdate.snapshot();
  });
  handle("revx:open", async () => {
    const r = await dialog.showOpenDialog(window, {
      title: "打开项目（SVN 工作副本或 Git 仓库）",
      properties: ["openDirectory"],
    });
    return r.canceled
      ? null
      : register(await rpc("$inspect", { path: r.filePaths[0] }));
  });
  handle("revx:checkout-directory", async () => {
    const r = await dialog.showOpenDialog(window, {
      title: "选择用于克隆或检出的空目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (r.canceled) return null;
    const selected = await fs.realpath(r.filePaths[0]);
    if ((await fs.readdir(selected)).length)
      throw new Error("请选择空目录，避免覆盖已有文件");
    checkoutDirectory = selected;
    return selected;
  });
  handle("revx:remove", async (id) => {
    if (typeof id !== "string") throw new Error("工作副本 ID 无效");
    // A query still in flight would fail against an unregistered workspace, so
    // let those end first; a write keeps blocking the removal.
    const running = () =>
      [...activeTasks.values()].filter((task) => task.workspaceId === id);
    const deadline = Date.now() + 5000;
    while (running().length) {
      if (running().some((task) => !readMethods.has(task.method)))
        throw new Error("请等待该工作副本任务结束");
      if (Date.now() > deadline) throw new Error("请等待该工作副本任务结束");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    config.workspaces = config.workspaces.filter((w) => w.id !== id);
    watchers.get(id)?.close();
    watchers.delete(id);
    await rpc("$unregister", { id });
    await save();
    broadcast({ type: "workspaces", workspaces: config.workspaces });
    return true;
  });
  handle("revx:settings", async (patch) => {
    if (
      !patch ||
      typeof patch !== "object" ||
      Object.keys(patch).some(
        (k) =>
          ![
            "theme",
            "statusCat",
            "listWidth",
            "autoCheckUpdates",
            "updateCheckMinutes",
            "aiBaseUrl",
            "aiModel",
          ].includes(k),
      )
    )
      throw new Error("不支持的设置");
    if (patch.theme && !themeAppearance.has(patch.theme))
      throw new Error("主题无效");
    if (patch.statusCat !== undefined && typeof patch.statusCat !== "boolean")
      throw new Error("猫咪摆件开关无效");
    if (
      patch.listWidth !== undefined &&
      (!Number.isFinite(patch.listWidth) ||
        patch.listWidth < 280 ||
        patch.listWidth > 520)
    )
      throw new Error("面板宽度无效");
    if (
      patch.autoCheckUpdates !== undefined &&
      typeof patch.autoCheckUpdates !== "boolean"
    )
      throw new Error("自动检测开关无效");
    if (
      patch.updateCheckMinutes !== undefined &&
      (!Number.isInteger(patch.updateCheckMinutes) ||
        patch.updateCheckMinutes < 1 ||
        patch.updateCheckMinutes > 60)
    )
      throw new Error("检测间隔应为 1 至 60 分钟");
    if (
      patch.aiBaseUrl !== undefined &&
      (typeof patch.aiBaseUrl !== "string" ||
        patch.aiBaseUrl.length > 2000 ||
        (patch.aiBaseUrl !== "" &&
          !/^https?:\/\/[^\s]+$/i.test(patch.aiBaseUrl)))
    )
      throw new Error("AI 接口地址必须是 http(s) 地址");
    if (
      patch.aiModel !== undefined &&
      (typeof patch.aiModel !== "string" || patch.aiModel.length > 200)
    )
      throw new Error("AI 模型名称无效");
    Object.assign(config.settings, patch);
    applyTheme(config.settings.theme);
    await save();
    if (
      patch.autoCheckUpdates !== undefined ||
      patch.updateCheckMinutes !== undefined
    )
      scheduleUpdateChecks();
    return config.settings;
  });
  handle("revx:engine", async () => {
    const r = await dialog.showOpenDialog(window, {
      title: "选择 SVN 1.14+ 可执行文件",
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [{ name: "SVN", extensions: ["exe"] }]
          : [],
    });
    if (r.canceled) return null;
    const version = await rpc("$executable", { executable: r.filePaths[0] });
    config.settings.svnPath = r.filePaths[0];
    await save();
    return { path: r.filePaths[0], version };
  });
  handle("revx:git-engine", async () => {
    const r = await dialog.showOpenDialog(window, {
      title: "选择 Git 2.20+ 可执行文件",
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [{ name: "Git", extensions: ["exe"] }]
          : [],
    });
    if (r.canceled) return null;
    const version = await rpc("$gitExecutable", {
      executable: r.filePaths[0],
    });
    config.settings.gitPath = r.filePaths[0];
    await save();
    return { path: r.filePaths[0], version };
  });
  handle("revx:external-tool", async () => {
    const r = await dialog.showOpenDialog(window, {
      title: "选择支持 old-file new-file 参数的差异工具",
      properties: ["openFile"],
    });
    if (r.canceled) return null;
    config.settings.externalTool = r.filePaths[0];
    await save();
    return r.filePaths[0];
  });
  handle("revx:reveal", async (p) => {
    if (p?.backups === true) {
      await fs.mkdir(path.join(dataRoot, "backups"), { recursive: true });
      await shell.openPath(path.join(dataRoot, "backups"));
      return true;
    }
    const w = config.workspaces.find((w) => w.id === p?.workspaceId);
    if (!w) throw new Error("工作副本不存在");
    if (p.path) {
      require("./contracts.cjs").relative.parse(p.path);
      const full = path.resolve(w.path, p.path);
      if (!full.startsWith(w.path + path.sep)) throw new Error("路径无效");
      shell.showItemInFolder(full);
    } else await shell.openPath(w.path);
    return true;
  });
  handle("revx:external-diff", async (p) => {
    if (!config.settings.externalTool)
      throw new Error("请先在设置中选择外部差异工具");
    const result = await rpc("diff", { ...p, loadLarge: true });
    if (result.binary || result.large || result.directory)
      throw new Error("请在文件管理器中使用专用工具查看二进制或超大文件");
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "revx-diff-"));
    const old = path.join(temp, "BASE-" + path.basename(p.path)),
      next = path.join(temp, "WORKING-" + path.basename(p.path));
    await fs.writeFile(old, result.before);
    await fs.writeFile(next, result.after);
    const child = spawn(config.settings.externalTool, [old, next], {
      shell: false,
      windowsHide: true,
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.on("exit", () =>
      fs.rm(temp, { recursive: true, force: true }).catch(() => {}),
    );
    return true;
  });
  handle("revx:cancel", (id) => {
    if (typeof id !== "string") throw new Error("任务 ID 无效");
    worker?.postMessage({ method: "$cancel", params: { id } });
    return true;
  });
  handle("revx:copy-text", (text) => {
    if (typeof text !== "string" || text.length > 32768 || text.includes("\0"))
      throw new Error("复制内容无效");
    clipboard.writeText(text);
    return true;
  });
  // Optional AI assistant: build a compact change context in the worker, then
  // call an OpenAI-compatible chat endpoint. The key is never logged or stored.
  handle("revx:ai", async (request) => {
    const p = aiRequest.parse(request);
    if (installingUpdate)
      throw new Error("正在准备重启升级，请稍后再使用 AI 助手。");
    if (!config.workspaces.some((w) => w.id === p.workspaceId))
      throw new Error("工作副本未注册");
    const context = await rpc("aiContext", {
      workspaceId: p.workspaceId,
      paths: p.paths,
      staged: p.staged,
    });
    const prompt = aiPrompts[p.action];
    let response;
    try {
      response = await net.fetch(
        `${p.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${p.apiKey}`,
          },
          body: JSON.stringify({
            model: p.model,
            messages: [
              { role: "system", content: prompt.system },
              { role: "user", content: prompt.user(context) },
            ],
            temperature: 0.2,
            max_tokens: 1500,
            stream: false,
          }),
          signal: AbortSignal.timeout(60000),
        },
      );
    } catch (error) {
      throw new Error(`无法连接模型接口：${error.message}`);
    }
    if (!response.ok) throw new Error(`模型接口返回 HTTP ${response.status}`);
    const body = await response.text();
    if (body.length > 1024 * 1024)
      throw new Error("模型返回内容过大，已放弃读取");
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error("模型返回内容不是合法 JSON");
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim())
      throw new Error("模型没有返回可用内容");
    return {
      text: content.trim(),
      files: context.files,
      truncated: context.truncated,
      source: context.source,
    };
  });
  handle("revx:run", async (request) => {
    if (installingUpdate)
      throw new Error("正在准备重启升级，请稍后再执行操作。");
    if (
      !request ||
      !/^[a-f0-9-]{36}$/.test(request.id) ||
      activeTasks.has(request.id)
    )
      throw new Error("请求 ID 无效");
    const { id, method, params } = request;
    if (method === "checkout" || method === "clone") {
      if (!checkoutDirectory || params?.directory !== checkoutDirectory)
        throw new Error("请先选择目标目录");
      if (method === "checkout") revision.parse(params.revision || "HEAD");
      if (typeof params.url !== "string" || params.url.length > 32768)
        throw new Error("仓库地址无效");
      if (
        method === "clone" &&
        params.branch !== undefined &&
        (typeof params.branch !== "string" ||
          params.branch.length > 255 ||
          params.branch.startsWith("-"))
      )
        throw new Error("分支名称无效");
    } else {
      const workspace = config.workspaces.find(
        (w) => w.id === params?.workspaceId,
      );
      if (!workspace) throw new Error("工作副本未注册");
      const schema = schemasFor(workspace.vcs)[method];
      if (!schema) throw new Error("操作不在允许列表中");
      schema.parse(params);
    }
    activeTasks.set(id, { workspaceId: params.workspaceId, method });
    broadcast({
      type: "task",
      id,
      method,
      workspaceId: params.workspaceId,
      state: "queued",
      date: new Date().toISOString(),
    });
    try {
      const data = await rpc(
        method === "checkout"
          ? "$checkout"
          : method === "clone"
            ? "$clone"
            : method,
        params,
        id,
      );
      const result =
        method === "checkout" || method === "clone"
          ? await register(data)
          : data;
      if (
        ["update", "commit", "push", "fetch", "merge", "switchBranch"].includes(
          method,
        )
      ) {
        const workspace = config.workspaces.find(
          (w) => w.id === params.workspaceId,
        );
        if (workspace) void checkIncoming(workspace);
      }
      broadcast({
        type: "task",
        id,
        method,
        workspaceId: params.workspaceId,
        state: "completed",
      });
      return result;
    } catch (e) {
      broadcast({
        type: "task",
        id,
        method,
        workspaceId: params.workspaceId,
        state: e.code === "CANCELLED" ? "cancelled" : "failed",
        error: { code: e.code, message: e.message },
      });
      throw e;
    } finally {
      activeTasks.delete(id);
      if (!readMethods.has(method))
        broadcast({ type: "changed", workspaceId: params.workspaceId });
    }
  });
}
function createWindow(startup = false) {
  window = new BrowserWindow({
    show: !startupSignal || startupCompleted,
    width: 1440,
    height: 940,
    minWidth: 1060,
    minHeight: 680,
    title: "RevX",
    icon: path.join(__dirname, "../build/icon.ico"),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#242424" : "#ffffff",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.session.webRequest.onHeadersReceived(
    (details, callback) => {
      const dev = !app.isPackaged && process.env.REVX_DEV_URL;
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "Content-Security-Policy": [
            "default-src 'self'; script-src 'self'" +
              (dev ? " 'unsafe-inline'" : "") +
              "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'" +
              (dev ? " ws://127.0.0.1:*" : "") +
              "; object-src 'none'; base-uri 'self'",
          ],
        },
      });
    },
  );
  window.webContents.session.setPermissionRequestHandler((_, __, callback) =>
    callback(false),
  );
  window.on("focus", () => broadcast({ type: "activated" }));
  window.on("close", (event) => {
    if ([...activeTasks.values()].some((t) => !readMethods.has(t.method))) {
      const answer = dialog.showMessageBoxSync(window, {
        type: "warning",
        buttons: ["继续等待", "取消任务并退出"],
        defaultId: 0,
        cancelId: 0,
        message: "仍有版本库任务正在运行",
        detail:
          "退出会中断任务。提交可能已在服务器完成，重新打开后请先检查历史。",
      });
      if (answer === 0) event.preventDefault();
      else
        for (const id of activeTasks.keys())
          worker?.postMessage({ method: "$cancel", params: { id } });
    }
  });
  if (startup)
    return window.loadFile(
      path.join(
        __dirname,
        app.isPackaged ? "../dist/startup.html" : "../public/startup.html",
      ),
    );
  return loadMainWindow();
}
function loadMainWindow() {
  if (!window || window.isDestroyed()) return;
  if (
    !app.isPackaged &&
    /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.REVX_DEV_URL || "")
  )
    return window.loadURL(process.env.REVX_DEV_URL);
  return window.loadFile(path.join(__dirname, "../dist/index.html"));
}
app
  .whenReady()
  .then(async () => {
    await createWindow(true);
    await setup();
    await loadMainWindow();
    scheduleUpdateChecks();
    scheduleMemoryReports();
  })
  .catch((e) => {
    try {
      completeStartup();
    } catch {}
    dialog.showErrorBox("RevX 启动失败", e.message);
    app.quit();
  });
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
let exiting = false;
app.on("before-quit", (event) => {
  try {
    completeStartup();
  } catch {}
  clearInterval(updateCheckTimer);
  clearInterval(memoryTimer);
  if (activeTasks.size && !exiting) {
    event.preventDefault();
    for (const id of activeTasks.keys())
      worker?.postMessage({ method: "$cancel", params: { id } });
    const poll = setInterval(() => {
      if (!activeTasks.size) {
        clearInterval(poll);
        exiting = true;
        app.quit();
      }
    }, 100);
    return;
  }
  for (const w of watchers.values()) w.close();
  if (!installingUpdate) softwareUpdate?.dispose();
  worker?.kill();
});
app.on("activate", () => {
  if (!BrowserWindow.getAllWindows().length) createWindow();
});
