import { useState } from "react";
import { FolderOpen, Loader2 } from "lucide-react";
import Dialog from "./Dialog";
import { bridge, unwrap, useClient } from "../client";
import type { Execute } from "./Operations";
import type { Workspace } from "../types";

export default function CloneDialog({
  execute,
  onClose,
  onError,
}: {
  execute: Execute;
  onClose: () => void;
  onError: (e: Error) => void;
}) {
  const [url, setUrl] = useState("");
  const [directory, setDirectory] = useState("");
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title="克隆 Git 仓库" onClose={onClose} busy={busy}>
      <p className="modal-caption">
        克隆到本地空目录。支持 HTTP(S)、SSH、git 和本地文件协议；中断后可重新打开目录继续。
      </p>
      <label className="field-label" htmlFor="clone-url">
        仓库地址
      </label>
      <input
        id="clone-url"
        className="text-input"
        placeholder="https://github.com/example/project.git"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <label className="field-label">本地目录</label>
      <div className="choose-path">
        <span>{directory || "尚未选择"}</span>
        <button
          className="button"
          disabled={busy}
          onClick={() =>
            void bridge()
              .chooseCheckout()
              .then(unwrap)
              .then((value) => {
                if (value) setDirectory(value);
              })
              .catch(onError)
          }
        >
          <FolderOpen size={14} />
          选择空目录
        </button>
      </div>
      <label className="field-label" htmlFor="clone-branch">
        分支（可选）
      </label>
      <input
        id="clone-branch"
        className="text-input"
        placeholder="默认分支"
        value={branch}
        onChange={(e) => setBranch(e.target.value)}
      />
      <footer>
        <button className="button" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          className="button primary"
          disabled={busy || !directory || !/^(https?|ssh|git|file):\/\//i.test(url)}
          onClick={async () => {
            setBusy(true);
            try {
              const workspace = (await execute("clone", {
                url,
                directory,
                ...(branch.trim() ? { branch: branch.trim() } : {}),
              })) as Workspace;
              useClient.getState().set({ selectedId: workspace.id });
              onClose();
            } catch (e) {
              onError(e as Error);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy && <Loader2 className="spin" size={14} />}开始克隆
        </button>
      </footer>
    </Dialog>
  );
}
