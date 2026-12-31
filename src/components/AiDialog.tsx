import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import Dialog from "./Dialog";
import { askAi, type AiResult } from "../ai";
import "../ai.css";

export default function AiDialog({
  workspaceId,
  workspaceName,
  vcs,
  onClose,
}: {
  workspaceId: string;
  workspaceName: string;
  vcs: "svn" | "git";
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AiResult | null>(null);
  const [error, setError] = useState("");
  const review = async () => {
    setBusy(true);
    setError("");
    try {
      setResult(await askAi("review", workspaceId));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="AI 审核当前变更"
      subtitle={workspaceName}
      wide
      busy={busy}
      onClose={onClose}
    >
      <p className="modal-caption">
        {vcs === "git"
          ? "把当前暂存的变更（没有暂存内容时取全部本地变更）发送给已配置的模型做只读分析，不会修改工作区，也不会上传仓库地址或凭据。"
          : "把当前全部本地变更发送给已配置的模型做只读分析，不会修改工作区，也不会上传仓库地址或凭据。"}
      </p>
      {error && (
        <p role="alert" className="warning-box">
          {error}
        </p>
      )}
      {result && (
        <>
          <p className="modal-note">
            已分析 {result.files} 个路径（
            {vcs === "git" && result.source === "staged"
              ? "当前暂存"
              : "本地变更"}
            ）
            {result.truncated
              ? "；差异超过上限已截断，结论可能不完整。"
              : "。"}
          </p>
          <pre className="ai-result">{result.text}</pre>
        </>
      )}
      <footer>
        <button className="button" disabled={busy} onClick={onClose}>
          关闭
        </button>
        <button className="button primary" disabled={busy} onClick={() => void review()}>
          {busy ? <Loader2 className="spin" size={14} /> : <Sparkles size={14} />}
          {result ? "重新审核" : "开始审核"}
        </button>
      </footer>
    </Dialog>
  );
}
