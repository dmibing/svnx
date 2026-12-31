import {
  lazy,
  Suspense,
  useEffect,
  useState,
  useRef,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  ArrowDown,
  Columns2,
  List,
  FileCode2,
  Copy,
  ExternalLink,
  AlertTriangle,
  Space,
} from "lucide-react";
import type { Capabilities, Diff, FileEntry, Vcs, Workspace } from "../types";
import { run, bridge, unwrap } from "../client";
import { revisionLabel } from "../history-comparison";
import { Badge } from "./FilesPanel";
import Select from "./Select";
import FileIcon from "./FileIcon";
import LightDiffView from "./LightDiffView";
const Editor = lazy(() => import("../Editor"));
const ConflictEditor = lazy(() => import("./ConflictEditor"));
export interface Comparison {
  path: string;
  oldRevision: string;
  newRevision: string;
  repositoryPath: string;
  peg?: number;
  label?: string;
  vcs?: Vcs;
}
export default function DiffView({
  workspace,
  file,
  dark,
  comparison,
  onError,
  onConflict,
  emptyState,
  onResolved,
  capabilities,
  diffMode,
  patch,
  onBlame,
}: {
  workspace: Workspace;
  file: FileEntry | null;
  capabilities: Capabilities;
  dark: boolean;
  comparison: Comparison | null;
  onError: (e: Error) => void;
  onConflict: () => void;
  onResolved: () => Promise<void>;
  emptyState?: { title: string; description: string; actions: ReactNode };
  /** Git only: which pair of versions the diff compares. */
  diffMode?: "head" | "working" | "staged";
  /** Git only: gutter actions for staging, unstaging and reverting changes. */
  patch?: {
    enabled: boolean;
    mode: "working" | "staged";
    busy?: boolean;
    onApply: (
      action: "stage" | "unstage" | "discard",
      patch: string,
    ) => Promise<void>;
  };
  onBlame?: () => void;
}) {
  const [data, setData] = useState<Diff | null>(null),
    [loading, setLoading] = useState(false),
    [inline, setInline] = useState(false),
    [ignore, setIgnore] = useState(false),
    [encoding, setEncoding] = useState("auto"),
    [loadLarge, setLoadLarge] = useState(false),
    [tab, setTab] = useState("content"),
    [heavy, setHeavy] = useState(false),
    [direction, setDirection] = useState({ index: 0, forward: true });
  const sequence = useRef(0);
  const target = comparison?.path ?? file?.path;
  const textConflict =
    !comparison && file?.status === "conflicted" && !file.treeConflict;
  useEffect(() => {
    setLoadLarge(false);
    setEncoding("auto");
    setData(null);
    setTab("content");
  }, [
    workspace.id,
    target,
    comparison?.newRevision,
    comparison?.oldRevision,
    diffMode,
  ]);
  const request = {
    workspaceId: workspace.id,
    path: target ?? "",
    ...(comparison
      ? {
          oldRevision: comparison.oldRevision,
          newRevision: comparison.newRevision,
          repositoryPath: comparison.repositoryPath,
          ...(comparison.peg !== undefined ? { peg: comparison.peg } : {}),
          ...(comparison.label ? { label: comparison.label } : {}),
        }
      : diffMode
        ? { mode: diffMode }
        : {}),
    encoding,
    loadLarge,
  };
  useEffect(() => {
    if (target === undefined || textConflict) return;
    const index = ++sequence.current,
      id = crypto.randomUUID();
    setLoading(true);
    run<Diff>("diff", request, { id })
      .then((result) => {
        if (index === sequence.current) setData(result);
      })
      .catch((e) => {
        if (index === sequence.current && e.code !== "CANCELLED") onError(e);
      })
      .finally(() => {
        if (index === sequence.current) setLoading(false);
      });
    return () => {
      sequence.current++;
      void bridge().cancel(id);
    };
  }, [
    workspace.id,
    target,
    comparison?.oldRevision,
    comparison?.newRevision,
    comparison?.repositoryPath,
    encoding,
    loadLarge,
    file,
    diffMode,
    textConflict,
  ]);
  if (textConflict && target !== undefined)
    return (
      <Suspense fallback={<div className="empty">正在加载冲突编辑器…</div>}>
        <ConflictEditor
          key={`${workspace.id}:${target}`}
          workspace={workspace}
          path={target}
          dark={dark}
          onResolved={onResolved}
          onOther={onConflict}
        />
      </Suspense>
    );
  if (target === undefined)
    return (
      <div className="empty diff-empty">
        <img src="./changes-empty.png" alt="" className="changes-empty-art" />
        <strong>{emptyState?.title || "选择文件查看差异"}</strong>
        <span>
          {emptyState?.description || "从左侧选择文件，查看修改前后的差异。"}
        </span>
        {emptyState?.actions}
      </div>
    );
  const external = () => {
    void bridge().externalDiff(request).then(unwrap).catch(onError);
  };
  const git = capabilities.vcs === "git";
  const originalLabel = comparison
    ? revisionLabel(comparison.oldRevision, capabilities)
    : git
      ? "HEAD"
      : "BASE";
  const targetLabel = comparison
    ? revisionLabel(comparison.newRevision, capabilities)
    : "工作副本";
  const targetCode = comparison
    ? revisionLabel(comparison.newRevision, capabilities)
    : "WORKING";
  const showProperties = capabilities.properties && tab === "properties";
  return (
    <>
      <div className="diff-heading">
        <FileIcon path={target || ""} />
        <span aria-label={target || "工作副本根目录"}>
          {target?.split("/").at(-1) || "工作副本根目录"}
        </span>
        {file && <Badge file={file} vcs={capabilities.vcs} />}
        {onBlame && (
          <button
            className="button subtle diff-blame"
            aria-label="查看文件责备"
            title="查看文件责备"
            onClick={onBlame}
          >
            责备
          </button>
        )}
        <button
          className="icon-button push-right"
          title="复制相对路径"
          onClick={() =>
            bridge()
              .copyText(target || "")
              .then(unwrap)
              .catch(onError)
          }
        >
          <Copy size={13} />
        </button>
        <button
          className="icon-button"
          title="使用外部差异工具"
          onClick={external}
        >
          <ExternalLink size={13} />
        </button>
      </div>
      <div className="diff-toolbar">
        <div>
          <span className={git ? "" : "mono"}>{originalLabel}</span>
          <span className="compare-arrow">→</span>
          <span>{targetLabel}</span>
        </div>
        <div>
          <button
            className="button subtle light-diff-toggle"
            title={heavy ? "返回轻量差异视图" : "使用编辑器查看差异"}
            onClick={() => setHeavy(!heavy)}
          >
            {heavy ? "返回轻量视图" : "打开编辑器"}
          </button>
          {capabilities.properties && (
            <button
              className={`text-toggle ${showProperties ? "toggled" : ""}`}
              onClick={() =>
                setTab(showProperties ? "content" : "properties")
              }
            >
              属性
            </button>
          )}
          <button
            className={ignore ? "icon-button toggled" : "icon-button"}
            aria-label="忽略空白"
            aria-pressed={ignore}
            title={
              ignore
                ? "已忽略行首尾空白差异，点击恢复显示"
                : "忽略行首尾空白差异"
            }
            onClick={() => setIgnore(!ignore)}
          >
            <Space size={16} />
          </button>
          <span className="toolbar-divider" />
          <button
            className={`icon-button ${!inline ? "toggled" : ""}`}
            title="并排对比"
            onClick={() => setInline(false)}
          >
            <Columns2 size={14} />
          </button>
          <button
            className={`icon-button ${inline ? "toggled" : ""}`}
            title="行内对比"
            onClick={() => setInline(true)}
          >
            <List size={15} />
          </button>
          <button
            className="icon-button"
            title="上一处变更"
            onClick={() =>
              setDirection((d) => ({ index: d.index + 1, forward: false }))
            }
          >
            <ArrowUp size={14} />
          </button>
          <button
            className="icon-button"
            title="下一处变更"
            onClick={() =>
              setDirection((d) => ({ index: d.index + 1, forward: true }))
            }
          >
            <ArrowDown size={14} />
          </button>
        </div>
      </div>
      {!comparison &&
        file &&
        (file.status === "conflicted" ||
          file.treeConflict ||
          file.props === "conflicted") && (
          <div className="conflict-banner">
            <AlertTriangle size={14} />
            <span>此路径存在冲突，需要先解决再提交。</span>
            <button onClick={onConflict}>解决冲突</button>
          </div>
        )}
      <div className="editor-container">
        {loading && (
          <div className="loading-strip" role="status">
            正在读取差异…
          </div>
        )}
        {!data ? (
          <div className="empty">
            {loading ? "正在加载…" : "未能读取差异，请刷新或重新选择文件。"}
          </div>
        ) : showProperties ? (
          <pre className="property-diff">
            {data.properties || "没有属性变更。"}
          </pre>
        ) : data.large ? (
          <div className="empty">
            <AlertTriangle size={25} />
            <strong>文件超过自动预览限制</strong>
            <span>超过 5 MB 的文件不自动加载；手动加载上限为 32 MB。</span>
            {!loadLarge && (
              <button className="button" onClick={() => setLoadLarge(true)}>
                仍然加载
              </button>
            )}
            <button
              className="button"
              onClick={() =>
                void bridge()
                  .reveal({ workspaceId: workspace.id, path: target })
                  .then(unwrap)
                  .catch(onError)
              }
            >
              在文件管理器中显示
            </button>
          </div>
        ) : data.binary ? (
          <div className="empty">
            <FileCode2 size={28} />
            <strong>二进制文件</strong>
            <span>
              BASE：{data.oldBytes?.toLocaleString()} 字节 · 当前：
              {data.newBytes?.toLocaleString()} 字节
            </span>
            <button
              className="button"
              onClick={() =>
                void bridge()
                  .reveal({ workspaceId: workspace.id, path: target })
                  .then(unwrap)
                  .catch(onError)
              }
            >
              在文件管理器中显示
            </button>
          </div>
        ) : data.directory ? (
          <div className="empty">
            <strong>目录</strong>
            <span>
              {capabilities.properties
                ? "可切换到“属性”查看目录属性变更。"
                : "目录没有可显示的文本差异。"}
            </span>
          </div>
        ) : (
          <>
            <div className="editor-labels">
              <span>
                原始内容<code>{originalLabel}</code>
              </span>
              {!inline && (
                <span>
                  修改内容<code>{targetCode}</code>
                </span>
              )}
            </div>
            <div
              className={`monaco-slot ${heavy ? "" : "light-diff-slot"}`}
            >
              {heavy ? (
                <Suspense
                  fallback={<div className="empty">正在加载差异编辑器…</div>}
                >
                  <Editor
                    file={data}
                    dark={dark}
                    inline={inline}
                    ignoreWhitespace={ignore}
                    direction={direction}
                  />
                </Suspense>
              ) : (
                <LightDiffView
                  file={data}
                  inline={inline}
                  ignoreWhitespace={ignore}
                  direction={direction}
                  patch={patch}
                />
              )}
            </div>
          </>
        )}
      </div>
      <div className="diff-footer">
        <span>{target}</span>
        <span>
          <Select
            label="文件编码"
            value={encoding}
            onValueChange={setEncoding}
            options={[
              {
                value: "auto",
                label: data?.encoding?.toUpperCase() || "自动编码",
              },
              { value: "utf-8", label: "UTF-8" },
              { value: "gb18030", label: "GB18030" },
              { value: "utf-16le", label: "UTF-16 LE" },
              { value: "utf-16be", label: "UTF-16 BE" },
            ]}
          />
          <span className="footer-divider" />
          {data?.eol || "LF"}
        </span>
      </div>
    </>
  );
}
