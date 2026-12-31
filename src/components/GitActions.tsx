import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import Dialog from "./Dialog";
import Select from "./Select";
import { run } from "../client";
import { revisionLabel } from "../history-comparison";
import type { Capabilities, LogEntry, Plan, Workspace } from "../types";

// Git actions that VS Code exposes from the Source Control view, its commit
// button dropdown and the commit graph's context menu. Every dialog here is
// self-contained: it calls the backend, reports errors inline and asks the
// caller to refresh through onDone().
const titles: Record<string, string> = {
  amend: "修补上一次提交",
  commitPush: "提交并推送",
  commitSync: "提交并同步",
  reset: "重置到提交",
  clean: "清理未跟踪文件",
  discardAll: "放弃全部更改",
  cherryPick: "拣选提交",
  revertCommit: "还原提交",
  checkoutRevision: "检出提交",
  branchFrom: "从提交创建分支",
  tagFrom: "从提交创建标签",
  pushTo: "推送到远端",
  compareRefs: "比较两个引用",
};

interface RemoteItem {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

function collectRefs(value: unknown, into: string[]) {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") into.push(item);
      else if (item && typeof item === "object") {
        const name = (item as Record<string, unknown>).name;
        if (typeof name === "string") into.push(name);
      }
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>))
      collectRefs(entry, into);
  }
}

export default function GitActions({
  kind,
  workspace,
  capabilities,
  revision,
  paths,
  initialMessage,
  onClose,
  onError,
  onDone,
  onCompareFile,
}: {
  kind: string;
  workspace: Workspace;
  capabilities: Capabilities;
  revision?: string;
  paths: string[];
  initialMessage?: string;
  onClose: () => void;
  onError: (error: Error) => void;
  onDone: () => void;
  onCompareFile?: (file: { path: string; from: string; to: string }) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [message, setMessage] = useState(initialMessage || "");
  const [stageAll, setStageAll] = useState(false);
  const [mode, setMode] = useState<"soft" | "mixed" | "hard">("mixed");
  const [name, setName] = useState("");
  const [tagMessage, setTagMessage] = useState("");
  const [remotes, setRemotes] = useState<RemoteItem[]>([]);
  const [remote, setRemote] = useState("origin");
  const [force, setForce] = useState(false);
  const [tags, setTags] = useState(false);
  const [upstream, setUpstream] = useState(false);
  const [refs, setRefs] = useState<string[]>([]);
  const [from, setFrom] = useState(revision || "HEAD");
  const [to, setTo] = useState("HEAD");
  const [files, setFiles] = useState<
    { path: string; action: string; oldPath?: string }[] | null
  >(null);
  const label = revision ? revisionLabel(revision, capabilities) : "";

  useEffect(() => {
    if (kind !== "amend") return;
    let cancelled = false;
    void run<LogEntry[]>("log", { workspaceId: workspace.id, limit: 1 })
      .then((entries) => {
        if (!cancelled) setMessage(entries[0]?.message || "");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [kind, workspace.id]);

  useEffect(() => {
    if (kind === "pushTo") {
      let cancelled = false;
      void run<{ remotes: RemoteItem[] }>("remotes", { workspaceId: workspace.id })
        .then((result) => {
          if (cancelled) return;
          const list = result.remotes || [];
          setRemotes(list);
          if (list.length && !list.some((item) => item.name === "origin"))
            setRemote(list[0].name);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
    if (kind === "compareRefs") {
      let cancelled = false;
      void Promise.all([
        run<unknown>("branches", { workspaceId: workspace.id }).catch(() => null),
        run<{ tags: { name: string }[] }>("tags", { workspaceId: workspace.id }).catch(
          () => null,
        ),
      ]).then(([branches, tagList]) => {
        if (cancelled) return;
        const collected: string[] = [];
        collectRefs(branches, collected);
        for (const tag of tagList?.tags || []) collected.push(tag.name);
        setRefs([...new Set(collected)]);
      });
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, [kind, workspace.id]);

  const describe = (value: unknown) => {
    const problem = value as Error & { code?: string };
    return problem?.message || "操作未完成";
  };

  const act = async (
    operation: () => Promise<string | void>,
    close = true,
  ) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await operation();
      if (typeof result === "string" && result) setNotice(result);
      onDone();
      if (close) onClose();
    } catch (e) {
      setError(describe(e));
      onError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const footer = (onConfirm: () => void, confirmLabel: string, danger = false) => (
    <footer>
      <button className="button" disabled={busy} onClick={onClose}>
        取消
      </button>
      <button
        className={`button ${danger ? "danger" : "primary"}`}
        disabled={busy}
        onClick={onConfirm}
      >
        {busy && <Loader2 className="spin" size={14} />} {confirmLabel}
      </button>
    </footer>
  );

  const submit = () => {
    if (kind === "amend") {
      void act(async () => {
        await run("amend", {
          workspaceId: workspace.id,
          message: message.trim(),
          ...(stageAll && paths.length ? { paths } : {}),
        });
        return "已修补上一次提交";
      });
      return;
    }
    if (kind === "commitPush" || kind === "commitSync") {
      void act(async () => {
        const plan = await run<Plan>("commitPlan", {
          workspaceId: workspace.id,
          paths,
        });
        if (!plan.paths.length) throw new Error("没有可提交的变更");
        await run("commit", {
          workspaceId: workspace.id,
          paths: plan.paths,
          fingerprint: plan.fingerprint,
          message: message.trim(),
        });
        if (kind === "commitSync")
          await run("update", {
            workspaceId: workspace.id,
            paths: [""],
            revision: "HEAD",
            mode: "merge",
          });
        await run("push", { workspaceId: workspace.id });
        return kind === "commitSync" ? "已提交、同步并推送" : "已提交并推送";
      });
      return;
    }
    if (kind === "reset") {
      void act(async () => {
        await run("reset", { workspaceId: workspace.id, revision, mode });
        return "已重置";
      });
      return;
    }
    if (kind === "clean") {
      void act(async () => {
        const result = await run<{ removed: string[] }>("clean", {
          workspaceId: workspace.id,
          directories: true,
        });
        return result.removed?.length
          ? `已删除 ${result.removed.length} 个未跟踪路径`
          : "没有需要清理的未跟踪文件";
      });
      return;
    }
    if (kind === "discardAll") {
      void act(async () => {
        const plan = await run<Plan>("revertPlan", {
          workspaceId: workspace.id,
          paths,
        });
        if (!plan.paths.length) throw new Error("没有可放弃的工作区更改");
        await run("revert", {
          workspaceId: workspace.id,
          paths: plan.paths,
          fingerprint: plan.fingerprint,
        });
        return "已放弃工作区更改";
      });
      return;
    }
    if (kind === "cherryPick") {
      void act(async () => {
        const result = await run<{ conflicts?: string[] }>("cherryPick", {
          workspaceId: workspace.id,
          revision,
        });
        return result.conflicts?.length
          ? `拣选停在 ${result.conflicts.length} 个冲突文件上；解决冲突并暂存后可继续。`
          : "已拣选提交";
      });
      return;
    }
    if (kind === "revertCommit") {
      void act(async () => {
        const result = await run<{ conflicts?: string[] }>("revertCommit", {
          workspaceId: workspace.id,
          revision,
        });
        return result.conflicts?.length
          ? `还原停在 ${result.conflicts.length} 个冲突文件上；解决冲突并暂存后可继续。`
          : "已还原提交";
      });
      return;
    }
    if (kind === "checkoutRevision") {
      void act(async () => {
        await run("checkoutRevision", { workspaceId: workspace.id, revision });
        return "已检出该提交（游离 HEAD）";
      });
      return;
    }
    if (kind === "branchFrom") {
      void act(async () => {
        await run("switchBranch", {
          workspaceId: workspace.id,
          name: name.trim(),
          create: true,
          from: revision,
        });
        return `已创建并切换到分支 ${name.trim()}`;
      });
      return;
    }
    if (kind === "tagFrom") {
      void act(async () => {
        await run("createTag", {
          workspaceId: workspace.id,
          name: name.trim(),
          revision,
          ...(tagMessage.trim() ? { message: tagMessage.trim() } : {}),
        });
        return `已创建标签 ${name.trim()}`;
      });
      return;
    }
    if (kind === "pushTo") {
      void act(async () => {
        await run("push", {
          workspaceId: workspace.id,
          remote,
          ...(force ? { force: true } : {}),
          ...(tags ? { tags: true } : {}),
          ...(upstream ? { setUpstream: true } : {}),
        });
        return `已推送到 ${remote}`;
      });
      return;
    }
    if (kind === "compareRefs") {
      void act(async () => {
        const result = await run<{
          files: { path: string; action: string; oldPath?: string }[];
        }>("compare", { workspaceId: workspace.id, from, to });
        setFiles(result.files || []);
      }, false);
    }
  };

  const confirmLabel: Record<string, string> = {
    amend: "修补提交",
    commitPush: "提交并推送",
    commitSync: "提交并同步",
    reset: "重置",
    clean: "删除未跟踪文件",
    discardAll: "放弃更改",
    cherryPick: "拣选",
    revertCommit: "还原提交",
    checkoutRevision: "检出",
    branchFrom: "创建分支",
    tagFrom: "创建标签",
    pushTo: "推送",
    compareRefs: "比较",
  };

  return (
    <Dialog
      title={titles[kind] || kind}
      subtitle={workspace.name}
      onClose={onClose}
      busy={busy}
      wide={kind === "compareRefs"}
    >
      {kind === "amend" && (
        <>
          <p className="modal-caption">
            修补会改写最近一次提交；只应修补尚未推送到共享仓库的提交。
          </p>
          <label className="field-label" htmlFor="amend-message">
            提交说明
          </label>
          <textarea
            id="amend-message"
            rows={4}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          {paths.length > 0 && (
            <label className="check-label">
              <input
                type="checkbox"
                checked={stageAll}
                onChange={(event) => setStageAll(event.target.checked)}
              />
              同时暂存当前 {paths.length} 个更改并一并修补
            </label>
          )}
        </>
      )}
      {(kind === "commitPush" || kind === "commitSync") && (
        <>
          <p className="modal-caption">
            {kind === "commitSync"
              ? "先提交，再拉取远端提交，最后推送。"
              : "先提交，然后把新提交推送到远端。"}
          </p>
          <p className="modal-note">将提交 {paths.length} 个路径。</p>
          <label className="field-label" htmlFor="commit-message">
            提交说明
          </label>
          <textarea
            id="commit-message"
            rows={4}
            placeholder="描述这次修改的内容与原因…"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
        </>
      )}
      {kind === "reset" && (
        <>
          <p className="modal-caption">
            把当前分支重置到提交 {label}。
          </p>
          <label className="check-label">
            <input
              type="radio"
              name="reset-mode"
              checked={mode === "soft"}
              onChange={() => setMode("soft")}
            />
            保留更改与暂存（--soft）
          </label>
          <label className="check-label">
            <input
              type="radio"
              name="reset-mode"
              checked={mode === "mixed"}
              onChange={() => setMode("mixed")}
            />
            保留更改但取消暂存（--mixed）
          </label>
          <label className="check-label">
            <input
              type="radio"
              name="reset-mode"
              checked={mode === "hard"}
              onChange={() => setMode("hard")}
            />
            丢弃全部更改（--hard）
          </label>
          {mode === "hard" && (
            <p className="inline-warning">
              --hard 会丢弃工作区与暂存区中的全部更改，且无法通过本应用撤销。
            </p>
          )}
        </>
      )}
      {kind === "clean" && (
        <p className="modal-caption">
          将删除所有未跟踪的文件与目录；已被忽略的文件不会受影响。
        </p>
      )}
      {kind === "discardAll" && (
        <p className="modal-caption">
          将放弃 {paths.length} 个路径的工作区更改；已暂存的内容会保留，未跟踪文件不会被删除。
        </p>
      )}
      {kind === "cherryPick" && (
        <p className="modal-caption">
          把提交 {label} 的更改应用到当前分支。
        </p>
      )}
      {kind === "revertCommit" && (
        <p className="modal-caption">
          新建一个提交来撤销 {label} 的更改，不会改写已有历史。
        </p>
      )}
      {kind === "checkoutRevision" && (
        <p className="modal-caption">
          检出 {label} 后会进入游离 HEAD 状态；未提交的更改会保留，但可能与该提交冲突。
        </p>
      )}
      {kind === "branchFrom" && (
        <>
          <p className="modal-caption">从提交 {label} 创建并切换到新分支。</p>
          <label className="field-label" htmlFor="branch-name">
            新分支名称
          </label>
          <input
            id="branch-name"
            value={name}
            placeholder="新分支名称"
            onChange={(event) => setName(event.target.value)}
          />
        </>
      )}
      {kind === "tagFrom" && (
        <>
          <p className="modal-caption">在提交 {label} 上创建标签。</p>
          <label className="field-label" htmlFor="tag-name">
            标签名称
          </label>
          <input
            id="tag-name"
            value={name}
            placeholder="v1.0.0"
            onChange={(event) => setName(event.target.value)}
          />
          <label className="field-label" htmlFor="tag-message">
            附注说明（可选，填写后创建附注标签）
          </label>
          <input
            id="tag-message"
            value={tagMessage}
            onChange={(event) => setTagMessage(event.target.value)}
          />
        </>
      )}
      {kind === "pushTo" && (
        <>
          <p className="modal-caption">选择要推送到的远端。</p>
          {remotes.length ? (
            <Select
              label="远端"
              value={remote}
              onValueChange={setRemote}
              options={remotes.map((item) => ({
                value: item.name,
                label: `${item.name} · ${item.fetchUrl}`,
              }))}
            />
          ) : (
            <p className="modal-note">还没有远端，可先在“远端”中添加。</p>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              checked={upstream}
              onChange={(event) => setUpstream(event.target.checked)}
            />
            推送后把该远端分支设为上游
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={tags}
              onChange={(event) => setTags(event.target.checked)}
            />
            同时推送关联标签
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={force}
              onChange={(event) => setForce(event.target.checked)}
            />
            强制推送（--force-with-lease，远端有他人提交时会拒绝）
          </label>
        </>
      )}
      {kind === "compareRefs" && (
        <>
          <p className="modal-caption">
            比较两个引用之间的差异；不会切换当前分支。
          </p>
          <label className="field-label" htmlFor="compare-from">
            原始引用
          </label>
          <input
            id="compare-from"
            list="compare-refs"
            value={from}
            onChange={(event) => setFrom(event.target.value)}
          />
          <label className="field-label" htmlFor="compare-to">
            目标引用
          </label>
          <input
            id="compare-to"
            list="compare-refs"
            value={to}
            onChange={(event) => setTo(event.target.value)}
          />
          <datalist id="compare-refs">
            {refs.map((ref) => (
              <option key={ref} value={ref} />
            ))}
          </datalist>
          {files && (
            <>
              <p className="modal-note">共 {files.length} 个文件有差异。</p>
              {files.map((file) => (
                <button
                  key={file.path}
                  className="historical-path"
                  onClick={() => {
                    onCompareFile?.({ path: file.path, from, to });
                    onClose();
                  }}
                >
                  <span>
                    {file.path}
                    {file.oldPath && (
                      <small className="copy-history">原路径 {file.oldPath}</small>
                    )}
                  </span>
                  <span className="badge modified">{file.action}</span>
                </button>
              ))}
              {!files.length && <p className="modal-note">两个引用之间没有差异。</p>}
            </>
          )}
        </>
      )}
      {error && (
        <p className="inline-warning" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="modal-note" role="status">
          {notice}
        </p>
      )}
      {footer(submit, confirmLabel[kind] || "确定", [
        "reset",
        "clean",
        "discardAll",
        "checkoutRevision",
      ].includes(kind) && (kind !== "reset" || mode === "hard"))}
    </Dialog>
  );
}
