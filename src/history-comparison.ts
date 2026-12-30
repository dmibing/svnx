import type { Capabilities, LogEntry, LogPath, Vcs } from "./types";
import type { Comparison } from "./components/DiffView";

// Keep navigation context separate from the repository diff request.
export interface HistoryComparison {
  commit: LogEntry;
  file: Comparison;
}

export function revisionLabel(
  revision: number | string,
  capabilities: Capabilities | Vcs,
): string {
  const vcs = typeof capabilities === "string" ? capabilities : capabilities.vcs;
  if (vcs !== "git") return `r${revision}`;
  const raw = String(revision ?? "");
  if (!raw) return "";
  if (raw === "WORKING") return "工作副本";
  if (raw === "HEAD" || raw === "BASE") return raw;
  const match = /^([0-9a-fA-F]+)([\^~].*)?$/.exec(raw);
  if (!match) return raw.length > 7 ? raw.slice(0, 7) : raw;
  return `${match[1].slice(0, 7)}${match[2] || ""}`;
}

export function compareHistoryFile(
  commit: LogEntry,
  path: LogPath,
  capabilities: Capabilities | Vcs,
  oldRevision?: string,
  newRevision?: string,
): HistoryComparison {
  const vcs = typeof capabilities === "string" ? capabilities : capabilities.vcs;
  if (vcs === "git") {
    const sha = String(commit.revision);
    return {
      commit,
      file: {
        path: path.path.replace(/^\//, ""),
        repositoryPath: path.path.replace(/^\//, ""),
        oldRevision: oldRevision ?? `${sha}^`,
        newRevision: newRevision ?? sha,
        vcs,
      },
    };
  }
  const revision = Number(commit.revision) || 0;
  return {
    commit,
    file: {
      path: path.path.replace(/^\//, ""),
      repositoryPath: path.path,
      oldRevision: oldRevision ?? String(Math.max(0, revision - 1)),
      newRevision: newRevision ?? String(revision),
      peg: path.action === "D" ? Math.max(0, revision - 1) : revision,
      vcs,
    },
  };
}
