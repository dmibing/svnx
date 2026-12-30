import "monaco-editor/esm/vs/basic-languages/vb/vb.contribution";
import "monaco-editor/esm/vs/basic-languages/fsharp/fsharp.contribution";
import "monaco-editor/esm/vs/basic-languages/razor/razor.contribution";
import "monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution";
import "monaco-editor/esm/vs/basic-languages/less/less.contribution";
import "monaco-editor/esm/vs/basic-languages/ini/ini.contribution";
import "monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution";
import "monaco-editor/esm/vs/basic-languages/bat/bat.contribution";
import "monaco-editor/esm/vs/basic-languages/shell/shell.contribution";
import "monaco-editor/esm/vs/basic-languages/sql/sql.contribution";
import "monaco-editor/esm/vs/basic-languages/graphql/graphql.contribution";
import "monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution";
import "monaco-editor/esm/vs/basic-languages/mdx/mdx.contribution";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import "monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css";
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution";
import "monaco-editor/esm/vs/basic-languages/css/css.contribution";
import "monaco-editor/esm/vs/basic-languages/html/html.contribution";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution";
import "monaco-editor/esm/vs/basic-languages/scss/scss.contribution";
import {
  conf as htmlConfiguration,
  language as htmlLanguage,
} from "monaco-editor/esm/vs/basic-languages/html/html";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution";
import "monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution";
import "monaco-editor/esm/vs/basic-languages/xml/xml.contribution";
import "monaco-editor/esm/vs/language/json/monaco.contribution";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
  getWorker: (_moduleId: string, label: string) =>
    label === "json" ? new JsonWorker() : new EditorWorker(),
};
monaco.languages.json.jsonDefaults.setDiagnosticsOptions({
  validate: false,
  enableSchemaRequest: false,
});
// One Monaco theme per application theme; names come from src/themes.ts.
const revxThemes: Record<string, monaco.editor.IStandaloneThemeData> = {
  "revx-dark": {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#242424",
      "editor.foreground": "#E8E8E8",
      "editorGutter.background": "#242424",
      "editorLineNumber.foreground": "#999999",
      "editorLineNumber.activeForeground": "#DDDDDD",
      "editor.selectionBackground": "#30466D",
      "editor.inactiveSelectionBackground": "#2C3440",
      "editor.lineHighlightBackground": "#2B2B2B",
      "diffEditor.insertedTextBackground": "#365B3D66",
      "diffEditor.removedTextBackground": "#713D3D66",
      "diffEditor.insertedLineBackground": "#203928",
      "diffEditor.removedLineBackground": "#422A2A",
      "diffEditorGutter.insertedLineBackground": "#304E37",
      "diffEditorGutter.removedLineBackground": "#633A3A",
      "diffEditor.diagonalFill": "#353535",
      "editorWidget.background": "#2B2B2B",
      "scrollbarSlider.background": "#68686855",
      "scrollbarSlider.hoverBackground": "#88888888",
    },
  },
  "revx-vscode-dark": {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#1E1E1E",
      "editor.foreground": "#D4D4D4",
      "editorGutter.background": "#1E1E1E",
      "editorLineNumber.foreground": "#858585",
      "editorLineNumber.activeForeground": "#C6C6C6",
      "editor.selectionBackground": "#264F78",
      "editor.inactiveSelectionBackground": "#3A3D41",
      "editor.lineHighlightBackground": "#2A2D2E",
      "diffEditor.insertedTextBackground": "#487E0266",
      "diffEditor.removedTextBackground": "#F14C4C66",
      "diffEditor.insertedLineBackground": "#1E3A1E",
      "diffEditor.removedLineBackground": "#3D1F1F",
      "diffEditorGutter.insertedLineBackground": "#2B4A2B",
      "diffEditorGutter.removedLineBackground": "#5A2B2B",
      "diffEditor.diagonalFill": "#333333",
      "editorWidget.background": "#252526",
      "scrollbarSlider.background": "#79797966",
      "scrollbarSlider.hoverBackground": "#64646499",
    },
  },
  "revx-vscode-light": {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#FFFFFF",
      "editor.foreground": "#333333",
      "editorGutter.background": "#FFFFFF",
      "editorLineNumber.foreground": "#237893",
      "editorLineNumber.activeForeground": "#0B216F",
      "editor.selectionBackground": "#ADD6FF",
      "editor.inactiveSelectionBackground": "#E5EBF1",
      "editor.lineHighlightBackground": "#F3F3F3",
      "diffEditor.insertedTextBackground": "#9CCC2C55",
      "diffEditor.removedTextBackground": "#FF000033",
      "diffEditor.insertedLineBackground": "#E6FFE6",
      "diffEditor.removedLineBackground": "#FFEBEB",
      "diffEditorGutter.insertedLineBackground": "#D3F2D3",
      "diffEditorGutter.removedLineBackground": "#FFD6D6",
      "diffEditor.diagonalFill": "#E5E5E5",
      "editorWidget.background": "#F3F3F3",
      "scrollbarSlider.background": "#64646444",
      "scrollbarSlider.hoverBackground": "#64646466",
    },
  },
  "revx-monokai": {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#272822",
      "editor.foreground": "#F8F8F2",
      "editorGutter.background": "#272822",
      "editorLineNumber.foreground": "#90908A",
      "editorLineNumber.activeForeground": "#F8F8F2",
      "editor.selectionBackground": "#49483E",
      "editor.inactiveSelectionBackground": "#3E3D32",
      "editor.lineHighlightBackground": "#3E3D32",
      "diffEditor.insertedTextBackground": "#A6E22E44",
      "diffEditor.removedTextBackground": "#F9267244",
      "diffEditor.insertedLineBackground": "#2C3A1C",
      "diffEditor.removedLineBackground": "#3D1F2C",
      "diffEditorGutter.insertedLineBackground": "#3A4A24",
      "diffEditorGutter.removedLineBackground": "#55263A",
      "diffEditor.diagonalFill": "#49483E",
      "editorWidget.background": "#2F302A",
      "scrollbarSlider.background": "#75715E66",
      "scrollbarSlider.hoverBackground": "#75715E99",
    },
  },
  "revx-solarized-light": {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#FDF6E3",
      "editor.foreground": "#586E75",
      "editorGutter.background": "#EEE8D5",
      "editorLineNumber.foreground": "#93A1A1",
      "editorLineNumber.activeForeground": "#586E75",
      "editor.selectionBackground": "#EEE8D5",
      "editor.inactiveSelectionBackground": "#E8E1CB",
      "editor.lineHighlightBackground": "#EEE8D5",
      "diffEditor.insertedTextBackground": "#85990044",
      "diffEditor.removedTextBackground": "#DC322F33",
      "diffEditor.insertedLineBackground": "#EEF0D8",
      "diffEditor.removedLineBackground": "#FAE6E4",
      "diffEditorGutter.insertedLineBackground": "#E1E4C2",
      "diffEditorGutter.removedLineBackground": "#F5D2CE",
      "diffEditor.diagonalFill": "#DDD6C1",
      "editorWidget.background": "#EEE8D5",
      "scrollbarSlider.background": "#93A1A155",
      "scrollbarSlider.hoverBackground": "#93A1A188",
    },
  },
};
for (const [name, theme] of Object.entries(revxThemes))
  monaco.editor.defineTheme(name, theme);
monaco.languages.register({ id: "vue", extensions: [".vue"] });
monaco.languages.setLanguageConfiguration("vue", htmlConfiguration);
monaco.languages.setMonarchTokensProvider("vue", {
  ...htmlLanguage,
  tokenizer: {
    ...htmlLanguage.tokenizer,
    root: [
      [
        /<script\b[^>]*>/,
        { token: "tag", next: "@vueScript", nextEmbedded: "typescript" },
      ],
      [
        /<style\b[^>]*\blang\s*=\s*["']scss["'][^>]*>/,
        { token: "tag", next: "@vueStyle", nextEmbedded: "scss" },
      ],
      [
        /<style\b[^>]*>/,
        { token: "tag", next: "@vueStyle", nextEmbedded: "css" },
      ],
      [
        /\{\{/,
        {
          token: "delimiter",
          next: "@vueExpression",
          nextEmbedded: "typescript",
        },
      ],
      ...htmlLanguage.tokenizer.root,
    ],
    vueScript: [
      [
        /<\/script\s*>/,
        { token: "@rematch", next: "@pop", nextEmbedded: "@pop" },
      ],
      [/[^<]+/, ""],
      [/</, ""],
    ],
    vueStyle: [
      [
        /<\/style\s*>/,
        { token: "@rematch", next: "@pop", nextEmbedded: "@pop" },
      ],
      [/[^<]+/, ""],
      [/</, ""],
    ],
    vueExpression: [
      [/\}\}/, { token: "delimiter", next: "@pop", nextEmbedded: "@pop" }],
      [/[^}]+/, ""],
      [/}/, ""],
    ],
  },
});

// Embedded sections keep their own lexer while HTML remains responsible for markup.
const embeddedEnd = (end: RegExp): monaco.languages.IMonarchLanguageRule[] => [
  [end, { token: "@rematch", next: "@pop", nextEmbedded: "@pop" }],
  [/./, ""],
];
for (const id of ["aspnet", "t4", "svelte", "astro"]) {
  monaco.languages.register({ id });
  monaco.languages.setLanguageConfiguration(id, htmlConfiguration);
  const rules: monaco.languages.IMonarchLanguageRule[] =
    id === "aspnet"
      ? [
          [/<%@.*?%>/, "metatag"],
          [
            /<script\b[^>]*\brunat\s*=\s*["']server["'][^>]*>/,
            { token: "tag", next: "@serverScript", nextEmbedded: "csharp" },
          ],
          [
            /<%[=:#]?/,
            {
              token: "delimiter",
              next: "@serverBlock",
              nextEmbedded: "csharp",
            },
          ],
        ]
      : id === "t4"
        ? [
            [/<#@.*?#>/, "metatag"],
            [
              /<#[=+]?/,
              { token: "delimiter", next: "@t4Block", nextEmbedded: "csharp" },
            ],
          ]
        : [
            ...(id === "astro"
              ? ([
                  [
                    /^---\s*$/,
                    {
                      token: "delimiter",
                      next: "@frontmatter",
                      nextEmbedded: "typescript",
                    },
                  ],
                ] as monaco.languages.IMonarchLanguageRule[])
              : []),
            [
              /<script\b[^>]*>/,
              {
                token: "tag",
                next: "@componentScript",
                nextEmbedded: "typescript",
              },
            ],
            [
              /<style\b[^>]*\blang\s*=\s*["']scss["'][^>]*>/,
              { token: "tag", next: "@componentStyle", nextEmbedded: "scss" },
            ],
            [
              /<style\b[^>]*>/,
              { token: "tag", next: "@componentStyle", nextEmbedded: "css" },
            ],
            [
              /\{/,
              {
                token: "delimiter",
                next: "@componentExpression",
                nextEmbedded: "typescript",
              },
            ],
          ];
  monaco.languages.setMonarchTokensProvider(id, {
    ...htmlLanguage,
    tokenizer: {
      ...htmlLanguage.tokenizer,
      root: [...rules, ...htmlLanguage.tokenizer.root],
      serverScript: embeddedEnd(/<\/script\s*>/),
      serverBlock: embeddedEnd(/%>/),
      t4Block: embeddedEnd(/#>/),
      componentScript: embeddedEnd(/<\/script\s*>/),
      componentStyle: embeddedEnd(/<\/style\s*>/),
      componentExpression: embeddedEnd(/\}/),
      frontmatter: embeddedEnd(/^---\s*$/),
    },
  });
}
monaco.languages.register({ id: "solution" });
monaco.languages.setMonarchTokensProvider("solution", {
  tokenizer: {
    root: [
      [/^#.*$/, "comment"],
      [
        /\b(Project|EndProject|Global|EndGlobal|GlobalSection|EndGlobalSection|ProjectSection|EndProjectSection)\b/,
        "keyword",
      ],
      [/"[^"\r\n]*"/, "string"],
      [/\{[0-9A-Fa-f-]+\}/, "number.hex"],
      [/\b\d+(?:\.\d+)*\b/, "number"],
      [/[=(),]/, "delimiter"],
    ],
  },
});
