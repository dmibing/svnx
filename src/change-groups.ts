import type { FileEntry, Vcs } from "./types";
import { isVersionedChange } from "./file-filter";

export type ChangeGroupId = "staged" | "changes" | "conflicts" | "untracked";

export interface ChangeGroup {
  id: ChangeGroupId;
  label: string;
  files: FileEntry[];
}

export const isConflictEntry = (file: FileEntry) =>
  file.status === "conflicted" ||
  Boolean(file.treeConflict) ||
  file.props === "conflicted";

// Mainstream Git clients (VS Code, SourceTree, GitKraken) show two lists —
// staged and unstaged — with untracked files inside the unstaged one, plus a
// conflict list while a merge is unresolved. SVN has no index, so unversioned
// paths stay in their own group.
export function groupChanges(files: FileEntry[], vcs: Vcs): ChangeGroup[] {
  const buckets: Record<ChangeGroupId, FileEntry[]> = {
    staged: [],
    changes: [],
    conflicts: [],
    untracked: [],
  };
  for (const file of files) {
    if (vcs === "git") {
      // Conflicts stay in the unstaged list with their own C marker, so Git
      // only ever shows the staged and the unstaged list.
      if (file.staged === true) buckets.staged.push(file);
      else if (
        isVersionedChange(file) ||
        isConflictEntry(file) ||
        file.status === "unversioned"
      )
        buckets.changes.push(file);
      continue;
    }
    if (isConflictEntry(file)) buckets.conflicts.push(file);
    else if (isVersionedChange(file)) buckets.changes.push(file);
    else if (file.status === "unversioned") buckets.untracked.push(file);
  }
  const order: { id: ChangeGroupId; label: string }[] =
    vcs === "git"
      ? [
          { id: "staged", label: "暂存的更改" },
          { id: "changes", label: "更改" },
        ]
      : [
          { id: "changes", label: "更改" },
          { id: "conflicts", label: "合并更改" },
          { id: "untracked", label: "未跟踪的更改" },
        ];
  return order.map(({ id, label }) => ({ id, label, files: buckets[id] }));
}
