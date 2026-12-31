import type { FileEntry } from "./types";

export interface FileNode {
  path: string;
  file?: FileEntry;
  children: FileNode[];
  entries: FileEntry[];
  // Set when a single-child folder chain is shown as one row.
  label?: string;
  fullPath?: string;
}

// Build once per filtered list; collapsed directories stay in the model.
export function buildFileTree(files: FileEntry[]): FileNode[] {
  const root: FileNode = { path: "", children: [], entries: [] };
  const nodes = new Map<string, FileNode>();
  for (const file of files) {
    if (!file.path) {
      root.children.push({ path: "", file, children: [], entries: [file] });
      continue;
    }
    let parent = root;
    const parts = file.path.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      let node = nodes.get(current);
      if (!node) {
        node = { path: current, children: [], entries: [] };
        nodes.set(current, node);
        parent.children.push(node);
      }
      node.entries.push(file);
      parent = node;
    }
    parent.file = file;
  }
  const sort = (items: FileNode[]) => {
    items.sort(
      (a, b) =>
        Number(b.children.length > 0) - Number(a.children.length > 0) ||
        a.path.localeCompare(b.path, "zh-CN", { numeric: true }),
    );
    for (const node of items) sort(node.children);
  };
  sort(root.children);
  return root.children;
}

export function flattenFileTree(nodes: FileNode[], collapsed: Set<string>) {
  const rows: { node: FileNode; depth: number }[] = [];
  const last = (value: string) => value.split("/").at(-1) || "";
  const visit = (items: FileNode[], depth: number) => {
    for (const node of items) {
      // A folder chain that holds a single folder becomes one row, so the files
      // sit directly underneath it instead of one indented row per level.
      let merged = node;
      let file = node.file;
      const segments = [last(node.path)];
      while (
        merged.children.length === 1 &&
        merged.children[0].children.length > 0
      ) {
        merged = merged.children[0];
        if (!file) file = merged.file;
        segments.push(last(merged.path));
      }
      const row: FileNode =
        merged === node
          ? node
          : {
              path: node.path,
              file,
              children: merged.children,
              entries: node.entries,
              label: segments.join("\\"),
              fullPath: merged.path,
            };
      rows.push({ node: row, depth });
      if (!collapsed.has(row.path)) visit(row.children, depth + 1);
    }
  };
  visit(nodes, 0);
  return rows;
}
