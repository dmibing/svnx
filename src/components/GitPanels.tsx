import { useEffect, useRef, useState, type JSX } from "react";
import { FolderOpen, Globe, History, Tag, X } from "lucide-react";
import Dialog from "./Dialog";
import { run } from "../client";
import "../git.css";
import "../git-panels.css";

interface TagItem {
  name: string;
  sha: string;
  message?: string;
  date?: string;
  annotated?: boolean;
}

interface RemoteItem {
  name: string;
  fetchUrl: string;
  pushUrl?: string;
}

interface ReflogEntry {
  sha: string;
  selector: string;
  action: string;
  message?: string;
  date?: string;
}

interface BlameLine {
  number: number;
  sha: string;
  author?: string;
  date?: string;
  message?: string;
  text: string;
  uncommitted?: boolean;
}

interface SubmoduleItem {
  path: string;
  sha: string;
  status: "initialized" | "uninitialized" | "modified";
  describe?: string;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function shortSha(sha?: string) {
  const value = (sha || "").trim();
  return value ? value.slice(0, 7) : "（无提交）";
}

function formatDate(value?: string, style: "full" | "short" = "full") {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (style === "short") {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return date.toLocaleString("zh-CN");
}

function subject(message?: string) {
  return (message || "").split(/\r?\n/)[0].trim();
}

function ErrorAlert({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p className="warning-box" role="alert">
      {message}
    </p>
  );
}

const submoduleStatusLabels: Record<string, string> = {
  initialized: "已初始化",
  uninitialized: "未初始化",
  modified: "已修改",
};

export function TagsDialog({
  workspaceId,
  workspaceName,
  onClose,
  onDone,
  onError,
}: {
  workspaceId: string;
  workspaceName: string;
  onClose(): void;
  onDone(): void;
  onError(error: Error): void;
}): JSX.Element {
  const [tags, setTags] = useState<TagItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [revision, setRevision] = useState("HEAD");
  const [message, setMessage] = useState("");
  const [force, setForce] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const request = useRef(0);

  const report = (value: unknown) => {
    const next = toError(value);
    setError(next.message);
    onError(next);
  };

  const load = async (silent = false) => {
    const id = ++request.current;
    if (!silent) setLoading(true);
    try {
      const result = await run<{ tags: TagItem[] }>("tags", { workspaceId });
      if (id !== request.current) return;
      setTags(result?.tags ?? []);
    } catch (e) {
      if (id !== request.current) return;
      report(e);
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  useEffect(() => {
    setError("");
    setConfirmDelete(null);
    void load();
    return () => {
      request.current++;
    };
  }, [workspaceId]);

  const create = async () => {
    const tagName = name.trim();
    if (!tagName || busy) return;
    setBusy(true);
    setError("");
    try {
      await run("createTag", {
        workspaceId,
        name: tagName,
        revision: revision.trim() || "HEAD",
        ...(message.trim() ? { message: message.trim() } : {}),
        ...(force ? { force: true } : {}),
      });
      await load(true);
      setName("");
      setRevision("HEAD");
      setMessage("");
      setForce(false);
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  const checkout = async (tag: TagItem) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setConfirmDelete(null);
    try {
      await run("checkoutRevision", { workspaceId, revision: tag.name });
      await load(true);
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (tagName: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await run("deleteTag", { workspaceId, name: tagName });
      setConfirmDelete(null);
      await load(true);
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="标签"
      subtitle={workspaceName}
      wide
      busy={busy}
      onClose={onClose}
    >
      <ErrorAlert message={error} />
      <p className="modal-caption">
        标签用于标记特定提交；检出标签后仓库会处于分离头指针状态。
      </p>
      <div className="git-panel-section">
        <h3 className="field-label">创建标签</h3>
        <div className="git-panels-form">
          <label className="git-panels-field">
            <span className="git-panels-field-label">标签名称</span>
            <input
              className="text-input"
              placeholder="例如 v1.0.0"
              aria-label="标签名称"
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="git-panels-field">
            <span className="git-panels-field-label">起点修订</span>
            <input
              className="text-input"
              placeholder="HEAD"
              aria-label="起点修订"
              value={revision}
              disabled={busy}
              onChange={(event) => setRevision(event.target.value)}
            />
          </label>
          <label className="git-panels-field git-panels-field-wide">
            <span className="git-panels-field-label">附注说明（可选）</span>
            <input
              className="text-input"
              placeholder="填写后创建附注标签"
              aria-label="附注说明"
              value={message}
              disabled={busy}
              onChange={(event) => setMessage(event.target.value)}
            />
          </label>
        </div>
        <div className="git-panels-form-actions">
          <label className="check-label git-panels-check">
            <input
              type="checkbox"
              checked={force}
              disabled={busy}
              onChange={(event) => setForce(event.target.checked)}
            />
            覆盖同名标签
          </label>
          <button
            className="button primary"
            disabled={busy || !name.trim()}
            onClick={() => void create()}
          >
            创建标签
          </button>
        </div>
      </div>
      <div className="git-panel-section">
        <h3 className="field-label">标签列表 · {tags.length}</h3>
        {loading ? (
          <p className="modal-caption">正在读取标签…</p>
        ) : tags.length ? (
          <div className="git-branch-list git-panels-list">
            {tags.map((tag) => {
              const confirming = confirmDelete === tag.name;
              return (
                <div className="git-stash-row git-panel-row" key={tag.name}>
                  <div className="git-panel-main">
                    <div className="git-panel-line">
                      <Tag size={14} className="git-panel-icon" />
                      <span className="git-panel-title">{tag.name}</span>
                      <span className="git-panel-sha">{shortSha(tag.sha)}</span>
                      {tag.annotated && <span className="git-tag">附注</span>}
                      {tag.date && (
                        <span className="git-panel-date">
                          {formatDate(tag.date)}
                        </span>
                      )}
                    </div>
                    {tag.message && (
                      <p className="git-panel-desc">{tag.message}</p>
                    )}
                  </div>
                  <span className="git-branch-actions">
                    <button
                      className="button subtle"
                      disabled={busy}
                      onClick={() => void checkout(tag)}
                    >
                      检出
                    </button>
                    {confirming ? (
                      <>
                        <button
                          className="button danger"
                          disabled={busy}
                          onClick={() => void remove(tag.name)}
                        >
                          确认删除
                        </button>
                        <button
                          className="button subtle"
                          disabled={busy}
                          onClick={() => setConfirmDelete(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        className="button subtle danger-text"
                        disabled={busy}
                        onClick={() => setConfirmDelete(tag.name)}
                      >
                        删除
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty git-panels-empty">还没有标签</div>
        )}
      </div>
      <footer>
        <button className="button" disabled={busy} onClick={onClose}>
          关闭
        </button>
      </footer>
    </Dialog>
  );
}

export function RemotesDialog({
  workspaceId,
  workspaceName,
  onClose,
  onDone,
  onError,
}: {
  workspaceId: string;
  workspaceName: string;
  onClose(): void;
  onDone(): void;
  onError(error: Error): void;
}): JSX.Element {
  const [remotes, setRemotes] = useState<RemoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [url, setUrl] = useState("");
  const [name, setName] = useState("origin");
  const [editing, setEditing] = useState<{ name: string; url: string } | null>(
    null,
  );
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const request = useRef(0);

  const report = (value: unknown) => {
    const next = toError(value);
    setError(next.message);
    onError(next);
  };

  const load = async (silent = false) => {
    const id = ++request.current;
    if (!silent) setLoading(true);
    try {
      const result = await run<{ remotes: RemoteItem[] }>("remotes", {
        workspaceId,
      });
      if (id !== request.current) return;
      setRemotes(result?.remotes ?? []);
    } catch (e) {
      if (id !== request.current) return;
      report(e);
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  useEffect(() => {
    setError("");
    setEditing(null);
    setConfirmRemove(null);
    void load();
    return () => {
      request.current++;
    };
  }, [workspaceId]);

  const add = async () => {
    const remoteUrl = url.trim();
    const remoteName = name.trim() || "origin";
    if (!remoteUrl || busy) return;
    setBusy(true);
    setError("");
    try {
      await run("addRemote", {
        workspaceId,
        name: remoteName,
        url: remoteUrl,
      });
      await load(true);
      setUrl("");
      setName("origin");
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  const saveUrl = async () => {
    if (!editing || busy) return;
    const nextUrl = editing.url.trim();
    if (!nextUrl) return;
    const target = editing.name;
    setBusy(true);
    setError("");
    try {
      await run("setRemoteUrl", {
        workspaceId,
        name: target,
        url: nextUrl,
      });
      await load(true);
      setEditing(null);
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (remoteName: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await run("removeRemote", { workspaceId, name: remoteName });
      setConfirmRemove(null);
      if (editing?.name === remoteName) setEditing(null);
      await load(true);
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="远端"
      subtitle={workspaceName}
      wide
      busy={busy}
      onClose={onClose}
    >
      <ErrorAlert message={error} />
      <p className="modal-caption">
        先填写远端地址，再确认远端名称（默认 origin）。
      </p>
      <div className="git-panel-section">
        <h3 className="field-label">添加远端</h3>
        <div className="git-panels-form">
          <label className="git-panels-field">
            <span className="git-panels-field-label">远端地址</span>
            <input
              className="text-input"
              placeholder="https://github.com/example/project.git"
              aria-label="远端地址"
              value={url}
              disabled={busy}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label className="git-panels-field">
            <span className="git-panels-field-label">远端名称</span>
            <input
              className="text-input"
              placeholder="origin"
              aria-label="远端名称"
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
        </div>
        <div className="git-panels-form-actions">
          <button
            className="button primary"
            disabled={busy || !url.trim()}
            onClick={() => void add()}
          >
            添加远端
          </button>
        </div>
      </div>
      <div className="git-panel-section">
        <h3 className="field-label">远端列表 · {remotes.length}</h3>
        {loading ? (
          <p className="modal-caption">正在读取远端…</p>
        ) : remotes.length ? (
          <div className="git-branch-list git-panels-list">
            {remotes.map((remote) => {
              const isEditing = editing?.name === remote.name;
              const confirming = confirmRemove === remote.name;
              return (
                <div
                  className="git-stash-row git-panel-row"
                  key={remote.name}
                >
                  <div className="git-panel-main">
                    <div className="git-panel-line">
                      <Globe size={14} className="git-panel-icon" />
                      <span className="git-panel-title">{remote.name}</span>
                    </div>
                    {isEditing ? (
                      <div className="git-inline-form git-panel-edit">
                        <input
                          className="text-input"
                          placeholder="远端地址"
                          aria-label={`修改 ${remote.name} 的远端地址`}
                          value={editing.url}
                          disabled={busy}
                          onChange={(event) =>
                            setEditing({
                              name: remote.name,
                              url: event.target.value,
                            })
                          }
                        />
                      </div>
                    ) : (
                      <>
                        <p className="git-panel-desc git-panel-url">
                          {remote.fetchUrl || "（无地址）"}
                        </p>
                        {remote.pushUrl &&
                          remote.pushUrl !== remote.fetchUrl && (
                            <p className="git-panel-desc git-panel-url">
                              推送地址：{remote.pushUrl}
                            </p>
                          )}
                      </>
                    )}
                  </div>
                  <span className="git-branch-actions">
                    {isEditing ? (
                      <>
                        <button
                          className="button subtle"
                          disabled={busy || !editing.url.trim()}
                          onClick={() => void saveUrl()}
                        >
                          保存
                        </button>
                        <button
                          className="button subtle"
                          disabled={busy}
                          onClick={() => setEditing(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : confirming ? (
                      <>
                        <button
                          className="button danger"
                          disabled={busy}
                          onClick={() => void remove(remote.name)}
                        >
                          确认移除
                        </button>
                        <button
                          className="button subtle"
                          disabled={busy}
                          onClick={() => setConfirmRemove(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="button subtle"
                          disabled={busy}
                          onClick={() => {
                            setConfirmRemove(null);
                            setEditing({
                              name: remote.name,
                              url: remote.fetchUrl || "",
                            });
                          }}
                        >
                          修改地址
                        </button>
                        <button
                          className="button subtle danger-text"
                          disabled={busy}
                          onClick={() => {
                            setEditing(null);
                            setConfirmRemove(remote.name);
                          }}
                        >
                          移除
                        </button>
                      </>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty git-panels-empty">还没有远端</div>
        )}
      </div>
      <footer>
        <button className="button" disabled={busy} onClick={onClose}>
          关闭
        </button>
      </footer>
    </Dialog>
  );
}

export function ReflogDialog({
  workspaceId,
  workspaceName,
  onClose,
  onRestore,
  onError,
}: {
  workspaceId: string;
  workspaceName: string;
  onClose(): void;
  onRestore(sha: string): void;
  onError(error: Error): void;
}): JSX.Element {
  const [entries, setEntries] = useState<ReflogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const request = useRef(0);

  const report = (value: unknown) => {
    const next = toError(value);
    setError(next.message);
    onError(next);
  };

  const load = async () => {
    const id = ++request.current;
    setLoading(true);
    try {
      const result = await run<{ entries: ReflogEntry[] }>("reflog", {
        workspaceId,
        limit: 100,
      });
      if (id !== request.current) return;
      setEntries(result?.entries ?? []);
    } catch (e) {
      if (id !== request.current) return;
      report(e);
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  useEffect(() => {
    setError("");
    void load();
    return () => {
      request.current++;
    };
  }, [workspaceId]);

  return (
    <Dialog
      title="引用日志"
      subtitle={workspaceName}
      wide
      onClose={onClose}
    >
      <ErrorAlert message={error} />
      <p className="modal-caption">
        恢复会把当前分支重置到该提交，未提交的更改会丢失。
      </p>
      <div className="git-panel-section">
        <h3 className="field-label">操作记录 · {entries.length}</h3>
        {loading ? (
          <p className="modal-caption">正在读取操作记录…</p>
        ) : entries.length ? (
          <div className="git-branch-list git-panels-list">
            {entries.map((entry, index) => (
              <div
                className="git-stash-row git-panel-row"
                key={entry.selector || `${entry.sha}-${index}`}
              >
                <div className="git-panel-main">
                  <div className="git-panel-line">
                    <History size={14} className="git-panel-icon" />
                    <span className="git-panel-title git-panel-mono">
                      {entry.selector}
                    </span>
                    <span className="git-panel-sha">
                      {shortSha(entry.sha)}
                    </span>
                    {entry.action && (
                      <span className="git-tag">{entry.action}</span>
                    )}
                    {entry.date && (
                      <span className="git-panel-date">
                        {formatDate(entry.date)}
                      </span>
                    )}
                  </div>
                  <p className="git-panel-desc">
                    {entry.message || "（无说明）"}
                  </p>
                </div>
                <span className="git-branch-actions">
                  <button
                    className="button subtle"
                    disabled={!entry.sha}
                    onClick={() => onRestore(entry.sha)}
                  >
                    恢复到此提交
                  </button>
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty git-panels-empty">没有可恢复的记录</div>
        )}
      </div>
      <footer>
        <button className="button" onClick={onClose}>
          关闭
        </button>
      </footer>
    </Dialog>
  );
}

export function BlameView({
  workspaceId,
  path,
  revision,
  onClose,
  onError,
}: {
  workspaceId: string;
  path: string;
  revision?: string;
  onClose(): void;
  onError(error: Error): void;
}): JSX.Element {
  const [lines, setLines] = useState<BlameLine[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const request = useRef(0);

  useEffect(() => {
    const id = ++request.current;
    setLoading(true);
    setError("");
    setSelected(null);
    setLines([]);
    run<{ lines: BlameLine[] }>("blame", {
      workspaceId,
      path,
      ...(revision ? { revision } : {}),
    })
      .then((result) => {
        if (id !== request.current) return;
        setLines(result?.lines ?? []);
      })
      .catch((e) => {
        if (id !== request.current) return;
        const next = toError(e);
        setError(next.message);
        onError(next);
      })
      .finally(() => {
        if (id === request.current) setLoading(false);
      });
    return () => {
      request.current++;
    };
  }, [workspaceId, path, revision]);

  const selectedLine = selected
    ? selected === "__uncommitted__"
      ? lines.find((line) => line.uncommitted) || null
      : lines.find(
          (line) => !line.uncommitted && line.sha === selected,
        ) || null
    : null;

  return (
    <section className="git-blame-view" aria-label="责备视图">
      <header className="git-blame-header">
        <div>
          <span className="section-eyebrow">
            责备{revision ? ` · ${revision}` : ""}
          </span>
          <strong className="git-blame-path">{path}</strong>
        </div>
        <button className="button subtle" onClick={onClose}>
          <X size={14} />
          关闭
        </button>
      </header>
      <ErrorAlert message={error} />
      {loading ? (
        <div className="empty">正在读取责备信息…</div>
      ) : !lines.length ? (
        <div className="empty">没有可显示的代码行</div>
      ) : (
        <>
          <div className="git-blame-scroll">
            <div className="git-blame-code">
              {lines.map((line, index) => {
                const prev = index > 0 ? lines[index - 1] : null;
                const groupStart =
                  !prev ||
                  prev.uncommitted !== line.uncommitted ||
                  prev.sha !== line.sha;
                const key = line.uncommitted
                  ? "__uncommitted__"
                  : line.sha || `line-${line.number}`;
                const active = selected === key;
                return (
                  <button
                    type="button"
                    key={`${index}-${line.number}`}
                    className={`git-blame-line${active ? " selected" : ""}${line.uncommitted ? " uncommitted" : ""}`}
                    aria-pressed={active}
                    aria-label={
                      line.uncommitted
                        ? `第 ${line.number} 行，未提交`
                        : `第 ${line.number} 行，${line.author || "未知作者"}，${formatDate(line.date, "short")}`
                    }
                    onClick={() => setSelected(key)}
                  >
                    <span className="git-blame-number" aria-hidden="true">
                      {line.number}
                    </span>
                    <span className="git-blame-text">{line.text}</span>
                    {line.uncommitted ? (
                      <span
                        className="git-blame-uncommitted"
                        aria-hidden="true"
                      >
                        未提交
                      </span>
                    ) : groupStart ? (
                      <span
                        className="git-blame-decoration"
                        aria-hidden="true"
                      >
                        {`${line.author || "未知作者"} · ${formatDate(line.date, "short")} · ${subject(line.message) || "（无提交说明）"}`}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
          {selectedLine && (
            <footer className="git-blame-detail" aria-label="提交详情">
              {selectedLine.uncommitted ? (
                <>
                  <strong>未提交的更改</strong>
                  <p className="git-blame-detail-message">
                    这些行尚未提交到任何提交。
                  </p>
                </>
              ) : (
                <>
                  <div className="git-blame-detail-head">
                    <strong>{selectedLine.author || "未知作者"}</strong>
                    <span>{formatDate(selectedLine.date)}</span>
                    <code className="git-blame-detail-sha">
                      {selectedLine.sha || "（无提交）"}
                    </code>
                  </div>
                  <pre className="git-blame-detail-message">
                    {selectedLine.message || "（无提交说明）"}
                  </pre>
                </>
              )}
            </footer>
          )}
        </>
      )}
    </section>
  );
}

export function SubmodulesDialog({
  workspaceId,
  workspaceName,
  onClose,
  onDone,
  onError,
}: {
  workspaceId: string;
  workspaceName: string;
  onClose(): void;
  onDone(): void;
  onError(error: Error): void;
}): JSX.Element {
  const [submodules, setSubmodules] = useState<SubmoduleItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);

  const report = (value: unknown) => {
    const next = toError(value);
    setError(next.message);
    onError(next);
  };

  const load = async (silent = false) => {
    const id = ++request.current;
    if (!silent) setLoading(true);
    try {
      const result = await run<{ submodules: SubmoduleItem[] }>(
        "submodules",
        { workspaceId },
      );
      if (id !== request.current) return;
      setSubmodules(result?.submodules ?? []);
    } catch (e) {
      if (id !== request.current) return;
      report(e);
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  useEffect(() => {
    setError("");
    void load();
    return () => {
      request.current++;
    };
  }, [workspaceId]);

  const update = async (path?: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await run("submoduleUpdate", {
        workspaceId,
        ...(path ? { path } : {}),
      });
      await load(true);
      onDone();
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="子模块"
      subtitle={workspaceName}
      wide
      busy={busy}
      onClose={onClose}
    >
      <ErrorAlert message={error} />
      <div className="git-panel-section git-panels-section-head">
        <h3 className="field-label">子模块 · {submodules.length}</h3>
        <button
          className="button"
          disabled={busy || loading || !submodules.length}
          onClick={() => void update()}
        >
          更新全部
        </button>
      </div>
      <p className="modal-caption">
        更新会把子模块检出到仓库记录的提交；未初始化的子模块会先初始化。
      </p>
      {loading ? (
        <p className="modal-caption">正在读取子模块…</p>
      ) : submodules.length ? (
        <div className="git-branch-list git-panels-list">
          {submodules.map((sub) => (
            <div className="git-stash-row git-panel-row" key={sub.path}>
              <div className="git-panel-main">
                <div className="git-panel-line">
                  <FolderOpen size={14} className="git-panel-icon" />
                  <span className="git-panel-title">{sub.path}</span>
                  <span className="git-panel-sha">{shortSha(sub.sha)}</span>
                  <span
                    className={`git-submodule-status ${sub.status}`}
                  >
                    {submoduleStatusLabels[sub.status] || sub.status}
                  </span>
                </div>
                {sub.describe && (
                  <p className="git-panel-desc">{sub.describe}</p>
                )}
              </div>
              <span className="git-branch-actions">
                <button
                  className="button subtle"
                  disabled={busy}
                  onClick={() => void update(sub.path)}
                >
                  更新
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="empty git-panels-empty">没有子模块</div>
      )}
      <footer>
        <button className="button" disabled={busy} onClick={onClose}>
          关闭
        </button>
      </footer>
    </Dialog>
  );
}
