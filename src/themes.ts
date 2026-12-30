import catalog from "../electron/themes.json";

export type ThemeId =
  | "system"
  | "light"
  | "dark"
  | "vscode-dark"
  | "vscode-light"
  | "monokai"
  | "solarized-light";

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  appearance: "light" | "dark" | "system";
  monaco: string;
}

export const themes = catalog.themes as ThemeDefinition[];
export const themeIds = themes.map((theme) => theme.id);
export const themeById = (id: string): ThemeDefinition | undefined =>
  themes.find((theme) => theme.id === id);

// "system" follows the OS; every other id is used as the data-theme value.
export function resolveThemeId(id: string, systemDark: boolean): ThemeId {
  if (id === "system" || !themeById(id)) return systemDark ? "dark" : "light";
  return id as ThemeId;
}

export function isDarkTheme(id: string, systemDark: boolean): boolean {
  const resolved = resolveThemeId(id, systemDark);
  return themeById(resolved)?.appearance === "dark";
}

// Monaco themes are registered in editor-language-support.ts under this prefix.
export function monacoThemeFor(id: string, systemDark: boolean): string {
  const resolved = resolveThemeId(id, systemDark);
  if (resolved === "light") return "vs";
  if (resolved === "dark") return "revx-dark";
  return `revx-${resolved}`;
}
