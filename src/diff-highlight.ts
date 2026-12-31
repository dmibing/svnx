import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import "./editor-language-support";
import { editorLanguage } from "./editor-language";
import { splitLines } from "./line-diff";

export type DiffSide = "old" | "new";

export interface HighlightSegment {
  text: string;
  /** null 表示沿用默认前景色 */
  className: string | null;
}

export interface DiffHighlighter {
  language: string;
  /** 取某一侧某一行的着色分段；没有可着色内容时返回 null */
  segments(
    side: DiffSide,
    lineNumber: number,
    text: string,
  ): HighlightSegment[] | null;
}

interface RawToken {
  offset: number;
  type: string;
}

// 行数不超过该值时整文件一次分词，跨行注释与字符串的状态才准确；
// 更大的文件按块惰性分词，只在滚动到附近时才付出代价。
const FULL_LIMIT = 8000;
const CHUNK_LINES = 500;
const CHUNK_CACHE = 48;

// Monarch 词法类型 → 样式类。先匹配到的规则优先，所以更具体的规则排在前面。
const TOKEN_RULES: Array<[RegExp, string]> = [
  [/^comment/, "tok-comment"],
  [/^string\.key/, "tok-property"],
  [/^string/, "tok-string"],
  [/^(regexp|regex)/, "tok-regexp"],
  [/^number/, "tok-number"],
  [/^keyword\.control/, "tok-control"],
  [/^(keyword|storage)/, "tok-keyword"],
  [/^(type|namespace|entity\.name\.type)/, "tok-type"],
  [
    /^(entity\.name\.function|entity\.name\.method|support\.function|function)/,
    "tok-function",
  ],
  [
    /^(constant|variable\.(predefined|other\.constant)|support\.constant)/,
    "tok-constant",
  ],
  [
    /^(variable|parameter|support\.variable|entity\.name\.variable)/,
    "tok-variable",
  ],
  [
    /^(key|property|attribute\.name|entity\.other\.attribute-name)/,
    "tok-property",
  ],
  [/^attribute\.value/, "tok-string"],
  [/^(tag|entity\.name\.tag)/, "tok-tag"],
  [/^(metatag|annotation|decorator)/, "tok-metatag"],
  [/^invalid/, "tok-invalid"],
  [/^(strong|bold)/, "tok-strong"],
  [/^(emphasis|italic)/, "tok-emphasis"],
  [/^(header|heading)/, "tok-heading"],
  [/^link/, "tok-link"],
];

function classFor(type: string): string | null {
  const name = type.toLowerCase();
  for (const [pattern, className] of TOKEN_RULES)
    if (pattern.test(name)) return className;
  return null;
}

function tokenizeLines(
  lines: string[],
  from: number,
  to: number,
  language: string,
): RawToken[][] | null {
  if (to <= from) return [];
  try {
    const result = monaco.editor.tokenize(
      lines.slice(from, to).join("\n"),
      language,
    ) as unknown;
    if (!Array.isArray(result)) return null;
    return result as RawToken[][];
  } catch {
    return null;
  }
}

class SideTokens {
  private readonly chunks = new Map<number, RawToken[][] | null>();
  private full: RawToken[][] | null | undefined;

  constructor(
    private readonly lines: string[],
    private readonly language: string,
  ) {}

  /** 小文件在创建高亮器时就完成整文件分词，避免首屏渲染时卡顿。 */
  prepare() {
    if (this.lines.length && this.lines.length <= FULL_LIMIT) this.tokensFor(1);
  }

  tokensFor(lineNumber: number): RawToken[] | null {
    const index = lineNumber - 1;
    if (index < 0 || index >= this.lines.length) return null;
    if (this.lines.length <= FULL_LIMIT) {
      if (this.full === undefined)
        this.full = tokenizeLines(
          this.lines,
          0,
          this.lines.length,
          this.language,
        );
      return this.full?.[index] ?? null;
    }
    const chunk = Math.floor(index / CHUNK_LINES);
    let tokens = this.chunks.get(chunk);
    if (tokens === undefined) {
      const from = chunk * CHUNK_LINES;
      if (this.chunks.size >= CHUNK_CACHE) {
        const oldest = this.chunks.keys().next().value;
        if (oldest !== undefined) this.chunks.delete(oldest);
      }
      tokens = tokenizeLines(
        this.lines,
        from,
        Math.min(from + CHUNK_LINES, this.lines.length),
        this.language,
      );
      this.chunks.set(chunk, tokens);
    }
    return tokens?.[index - chunk * CHUNK_LINES] ?? null;
  }
}

function toSegments(
  text: string,
  tokens: RawToken[] | null,
): HighlightSegment[] | null {
  if (!tokens || tokens.length === 0) return null;
  const out: HighlightSegment[] = [];
  let cursor = 0;
  let colored = false;
  const push = (value: string, className: string | null) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last && last.className === className) {
      last.text += value;
      return;
    }
    out.push({ text: value, className });
    if (className) colored = true;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const next = i + 1 < tokens.length ? tokens[i + 1].offset : text.length;
    const start = Math.min(Math.max(token.offset, cursor), text.length);
    const end = Math.min(Math.max(next, start), text.length);
    if (start > cursor) push(text.slice(cursor, start), null);
    if (end > start) push(text.slice(start, end), classFor(token.type));
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) push(text.slice(cursor), null);
  return colored ? out : null;
}

// Monaco 的基础语言贡献是懒加载的：只有显式注册后 `monaco.editor.tokenize`
// 才能同步拿到分词器，所以这里按语言直接引入定义并注册。
const LANGUAGE_MODULES: Record<
  string,
  () => Promise<{ language: monaco.languages.IMonarchLanguage }>
> = {
  csharp: () => import("monaco-editor/esm/vs/basic-languages/csharp/csharp"),
  vb: () => import("monaco-editor/esm/vs/basic-languages/vb/vb"),
  fsharp: () => import("monaco-editor/esm/vs/basic-languages/fsharp/fsharp"),
  razor: () => import("monaco-editor/esm/vs/basic-languages/razor/razor"),
  typescript: () =>
    import("monaco-editor/esm/vs/basic-languages/typescript/typescript"),
  javascript: () =>
    import("monaco-editor/esm/vs/basic-languages/javascript/javascript"),
  html: () => import("monaco-editor/esm/vs/basic-languages/html/html"),
  xml: () => import("monaco-editor/esm/vs/basic-languages/xml/xml"),
  css: () => import("monaco-editor/esm/vs/basic-languages/css/css"),
  scss: () => import("monaco-editor/esm/vs/basic-languages/scss/scss"),
  less: () => import("monaco-editor/esm/vs/basic-languages/less/less"),
  yaml: () => import("monaco-editor/esm/vs/basic-languages/yaml/yaml"),
  markdown: () =>
    import("monaco-editor/esm/vs/basic-languages/markdown/markdown"),
  mdx: () => import("monaco-editor/esm/vs/basic-languages/mdx/mdx"),
  graphql: () => import("monaco-editor/esm/vs/basic-languages/graphql/graphql"),
  ini: () => import("monaco-editor/esm/vs/basic-languages/ini/ini"),
  powershell: () =>
    import("monaco-editor/esm/vs/basic-languages/powershell/powershell"),
  bat: () => import("monaco-editor/esm/vs/basic-languages/bat/bat"),
  shell: () => import("monaco-editor/esm/vs/basic-languages/shell/shell"),
  sql: () => import("monaco-editor/esm/vs/basic-languages/sql/sql"),
  dockerfile: () =>
    import("monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile"),
};

const prepared = new Map<string, Promise<boolean>>();

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// 未注册分词器时 Monaco 会退回到空分词器：整行只有一个 type 为空的 token。
function isReady(language: string): boolean {
  try {
    const result = monaco.editor.tokenize("a b", language) as unknown;
    const line = Array.isArray(result)
      ? (result[0] as RawToken[] | undefined)
      : undefined;
    if (!Array.isArray(line)) return false;
    return line.length > 1 || line.some((token) => token.type !== "");
  } catch {
    return false;
  }
}

function prepare(language: string): Promise<boolean> {
  const cached = prepared.get(language);
  if (cached) return cached;
  const task = (async () => {
    if (language === "plaintext") return false;
    if (isReady(language)) return true;
    const loader = LANGUAGE_MODULES[language];
    if (loader) {
      try {
        const mod = await loader();
        monaco.languages.setMonarchTokensProvider(language, mod.language);
        return true;
      } catch {
        return false;
      }
    }
    // 其余语言（例如 json）的分词器在语言被首次使用后才异步注册：触发后等待就绪。
    try {
      monaco.editor.createModel("", language).dispose();
    } catch {
      /* 语言未注册时忽略 */
    }
    for (let attempt = 0; attempt < 24; attempt++) {
      await delay(25);
      if (isReady(language)) return true;
    }
    return false;
  })();
  prepared.set(language, task);
  return task;
}

export async function createDiffHighlighter(
  path: string,
  before: string,
  after: string,
): Promise<DiffHighlighter | null> {
  const language = editorLanguage(path, after || before);
  if (!(await prepare(language))) return null;
  const sides: Record<DiffSide, SideTokens> = {
    old: new SideTokens(splitLines(before), language),
    new: new SideTokens(splitLines(after), language),
  };
  sides.old.prepare();
  sides.new.prepare();
  return {
    language,
    segments(side, lineNumber, text) {
      if (!text) return null;
      return toSegments(text, sides[side].tokensFor(lineNumber));
    },
  };
}
