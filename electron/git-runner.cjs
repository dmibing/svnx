const { spawn } = require("node:child_process");
const { VcsError, decodeOutput } = require("./runner.cjs");
const { outputBudget } = require("./memory.cjs");
const CONFIG_ARGS = ["-c", "core.quotepath=false", "-c", "core.longpaths=true"];
const CANCEL_MESSAGE =
  "任务已取消。提交可能已在远端完成，请先核对历史，勿直接重试。";
const STDERR_LIMIT = 1024 * 1024;

function classify(text) {
  const value = String(text || "");
  if (
    /authentication failed|could not read Username|terminal prompts disabled|\b403\b|HTTP Basic: Access denied|401 Unauthorized/i.test(
      value,
    )
  )
    return "AUTH";
  if (/could not resolve host|failed to connect|unable to access/i.test(value))
    return "NETWORK";
  if (/CONFLICT|merge conflict|needs merge/i.test(value)) return "CONFLICT";
  if (
    /non-fast-forward|divergent branches|diverging branches|not possible to fast-forward|rejected[^\n]*fetch first/i.test(
      value,
    )
  )
    return "DIVERGED";
  if (
    /local changes would be overwritten|would be overwritten by (checkout|merge|switch|pull)|cannot switch with uncommitted/i.test(
      value,
    )
  )
    return "DIRTY";
  if (/no upstream branch|has no upstream/i.test(value)) return "NO_UPSTREAM";
  if (
    /path ['"]?[^'"\n]*['"]? is unmerged|\bis unmerged\b|Committing is not possible because you have unmerged files/i.test(
      value,
    )
  )
    return "UNMERGED";
  return "GIT";
}

function runGit(
  executable,
  args,
  {
    cwd,
    signal,
    credentials,
    progress,
    maxBytes = outputBudget(),
    timeout = 0,
    env: extraEnv,
    input,
  } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(new VcsError(CANCEL_MESSAGE, "CANCELLED"));
    const command = args[0] || "git";
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C.UTF-8",
      ...(extraEnv || {}),
    };
    // Credentials only travel through the environment for HTTPS transports;
    // they never appear on the command line.
    if (credentials && credentials.username !== undefined) {
      const token = Buffer.from(
        `${credentials.username}:${credentials.password ?? ""}`,
      ).toString("base64");
      env.GIT_CONFIG_COUNT = "1";
      env.GIT_CONFIG_KEY_0 = "http.extraHeader";
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${token}`;
    }
    const child = spawn(executable, [...CONFIG_ARGS, ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform === "win32",
      env,
    });
    const out = [];
    const err = [];
    let size = 0;
    let errSize = 0;
    let killedForLimit = false;
    let timedOut = false;
    let timer;
    const stop = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        const killer = spawn(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true },
        );
        killer.on("error", () => child.kill());
      } else child.kill("SIGTERM");
    };
    const abort = () => stop();
    signal?.addEventListener("abort", abort, { once: true });
    if (timeout)
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeout);
    child.stdin.on("error", () => {});
    // `input` feeds commands that read from stdin (for example git apply).
    // It never touches the command line, so it cannot be parsed as an option.
    if (input === undefined || input === null) child.stdin.end();
    else
      child.stdin.end(
        Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8"),
      );
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        killedForLimit = true;
        stop();
      } else out.push(chunk);
      progress?.(chunk.length);
    });
    child.stderr.on("data", (chunk) => {
      if (errSize >= STDERR_LIMIT) return;
      err.push(chunk);
      errSize += chunk.length;
    });
    const cleanup = () => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
    };
    child.on("error", (error) => {
      cleanup();
      reject(
        new VcsError(
          error.code === "ENOENT"
            ? "找不到 Git，请在设置中选择 Git 可执行文件"
            : error.message,
          "ENGINE",
        ),
      );
    });
    child.on("close", (code) => {
      cleanup();
      if (signal?.aborted)
        return reject(new VcsError(CANCEL_MESSAGE, "CANCELLED"));
      if (killedForLimit)
        return reject(
          new VcsError(
            "结果超过资源限制，请缩小操作范围或使用外部工具",
            "LIMIT",
          ),
        );
      if (timedOut)
        return reject(new VcsError(`${command}: 操作超时`, "GIT"));
      if (code !== 0) {
        const stderr = decodeOutput(Buffer.concat(err)).trim();
        // Merge and stash notices are printed on stdout, so keep a bounded
        // tail of stdout in the error text as well.
        const stdout = decodeOutput(Buffer.concat(out)).trim().slice(-16384);
        let message = [stderr, stdout].filter(Boolean).join("\n").trim();
        if (credentials?.password)
          message = message.split(credentials.password).join("[已隐藏]");
        message = message.replace(
          /(https?:\/\/)[^/@\s]+:[^/@\s]+@/g,
          "$1[已隐藏]@",
        );
        return reject(
          new VcsError(
            `${command}: ${message || `Git 退出码 ${code}`}`,
            classify(message),
          ),
        );
      }
      resolve(Buffer.concat(out));
    });
  });
}

module.exports = { runGit, classify };
