"use strict";
// 作者头像按托管平台解析：
//   GitHub（含企业版）用仓库提交接口把作者邮箱映射到账号头像；
//   GitLab（含自建）用公开的 /api/v4/avatars?email= 接口。
// 取不到头像时返回 null，由前端回落成首字母圆圈。任何网络失败都被吞掉，
// 头像解析绝不能让历史记录本身出错。

const REQUEST_TIMEOUT = 8000;
const MAX_IMAGE_BYTES = 512 * 1024;
const PLATFORM_TTL = 10 * 60 * 1000;
const MAX_CONCURRENCY = 6;
const USER_AGENT = "RevX";

const platformCache = new Map();
const emailUrlCache = new Map();
const imageCache = new Map();

const normalize = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();

// 远端地址的两种写法：带协议的 URL 与 scp 形式（git@host:owner/repo.git）。
function parseRemote(url) {
  const value = String(url || "").trim();
  if (!value) return null;
  let host = "";
  let pathname = "";
  let protocol = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    // parsed.host 不含用户名密码，地址里的凭据不会被带到请求里。
    host = parsed.host;
    pathname = parsed.pathname;
    protocol = parsed.protocol.replace(/:$/, "").toLowerCase();
  } else {
    const scp = /^(?:([^@/]+)@)?([^/:]+):(.+)$/.exec(value);
    if (!scp) return null;
    host = scp[2];
    pathname = scp[3];
    protocol = "ssh";
  }
  const hostWithPort = host.toLowerCase();
  const segments = pathname
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) return null;
  const repo = segments.at(-1).replace(/\.git$/i, "");
  const owner = segments.slice(0, -1).join("/");
  if (!repo || !owner) return null;
  return {
    host: hostWithPort.replace(/:\d+$/, ""),
    hostWithPort,
    protocol,
    owner,
    repo,
  };
}

function detectPlatform(url) {
  const remote = parseRemote(url);
  if (!remote) return null;
  const web = remote.protocol === "http" ? "http" : "https";
  if (remote.host === "github.com" || remote.host === "www.github.com") {
    if (remote.owner.includes("/")) return null;
    return {
      kind: "github",
      base: "https://api.github.com",
      owner: remote.owner,
      repo: remote.repo,
    };
  }
  if (remote.host.includes("github")) {
    if (remote.owner.includes("/")) return null;
    return {
      kind: "github",
      base: `${web}://${remote.hostWithPort}/api/v3`,
      owner: remote.owner,
      repo: remote.repo,
    };
  }
  if (remote.host === "gitlab.com" || remote.host.includes("gitlab"))
    return { kind: "gitlab", base: `${web}://${remote.hostWithPort}` };
  return null;
}

const withTimeout = (signal) =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
    : AbortSignal.timeout(REQUEST_TIMEOUT);

async function fetchJson(url, headers, signal) {
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, ...headers },
      signal: withTimeout(signal),
      redirect: "follow",
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function fetchImage(url, signal) {
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: withTimeout(signal),
      redirect: "follow",
    });
    if (!response.ok) return null;
    const type = (response.headers.get("content-type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!type.startsWith("image/")) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null;
    return `data:${type};base64,${buffer.toString("base64")}`;
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, worker) {
  let index = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (index < items.length) {
        const current = index++;
        await worker(items[current]);
      }
    },
  );
  await Promise.all(runners);
}

// GitHub 没有「按邮箱取头像」的公开接口，这里用仓库提交接口把邮箱映射到
// 账号头像：两次请求覆盖默认分支最近 200 个提交，结果按仓库缓存十分钟。
// 不指定分支，避免本地分支在远端不存在时整张映射为空。
async function githubEmailMap(platform, signal) {
  const key = `${platform.base}\0${platform.owner}/${platform.repo}`;
  const cached = platformCache.get(key);
  if (cached && Date.now() - cached.at < PLATFORM_TTL) return cached.map;
  const map = new Map();
  for (let page = 1; page <= 2; page += 1) {
    const query = new URLSearchParams({ per_page: "100", page: String(page) });
    const list = await fetchJson(
      `${platform.base}/repos/${platform.owner}/${platform.repo}/commits?${query}`,
      { Accept: "application/vnd.github+json" },
      signal,
    );
    if (!Array.isArray(list) || !list.length) break;
    for (const item of list) {
      const email = normalize(item?.commit?.author?.email);
      const avatar = item?.author?.avatar_url;
      if (email && typeof avatar === "string" && avatar && !map.has(email))
        map.set(email, avatar);
    }
    if (list.length < 100) break;
  }
  platformCache.set(key, { at: Date.now(), map });
  return map;
}

async function gitlabAvatarUrl(platform, email, signal) {
  const data = await fetchJson(
    `${platform.base}/api/v4/avatars?email=${encodeURIComponent(email)}`,
    { Accept: "application/json" },
    signal,
  );
  const url = data?.avatar_url;
  return typeof url === "string" && url ? url : null;
}

const withSize = (url, parameter) =>
  url.includes("?") ? `${url}&${parameter}` : `${url}?${parameter}`;

async function cachedImage(key, url, signal) {
  if (imageCache.has(key)) return imageCache.get(key);
  const data = await fetchImage(url, signal);
  // 只缓存成功的头像；失败留待下次重试。
  if (data) imageCache.set(key, data);
  return data;
}

async function resolveAvatars({ remoteUrl, emails, signal } = {}) {
  const wanted = [
    ...new Set(
      (Array.isArray(emails) ? emails : [])
        .map(normalize)
        .filter((email) => email && email.length <= 320),
    ),
  ].slice(0, 200);
  const out = {};
  for (const email of wanted) out[email] = null;
  if (!wanted.length) return out;
  const platform = detectPlatform(remoteUrl);
  if (!platform) return out;
  if (platform.kind === "github") {
    const map = await githubEmailMap(platform, signal);
    await mapLimit(wanted, MAX_CONCURRENCY, async (email) => {
      const url = map.get(email);
      if (!url) return;
      out[email] = await cachedImage(
        `github\0${url}`,
        withSize(url, "s=40"),
        signal,
      );
    });
    return out;
  }
  await mapLimit(wanted, MAX_CONCURRENCY, async (email) => {
    const key = `gitlab\0${platform.base}\0${email}`;
    let url = emailUrlCache.get(key);
    if (url === undefined) {
      url = await gitlabAvatarUrl(platform, email, signal);
      emailUrlCache.set(key, url);
    }
    if (!url) return;
    out[email] = await cachedImage(key, url, signal);
  });
  return out;
}

module.exports = { parseRemote, detectPlatform, resolveAvatars };
