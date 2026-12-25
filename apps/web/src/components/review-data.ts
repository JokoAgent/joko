import type {
  OperationApi,
  WorkspaceChangeSetView,
  WorkspaceDiffView,
  WorkspaceFileDiffView
} from "../model.js";
import type { ReviewSourceDescriptor } from "./review-source.js";

export async function loadReviewSourceDiff(
  api: Pick<OperationApi, "getWorkspaceDiff">,
  workspaceId: string,
  descriptor: ReviewSourceDescriptor,
  changeSets: readonly WorkspaceChangeSetView[],
  ignoreWhitespace: boolean,
  expected?: WorkspaceDiffView
): Promise<WorkspaceDiffView> {
  const expectedRepositoryRevision = expected?.repositoryRevision;
  if (descriptor.kind === "unstaged" || descriptor.kind === "staged") {
    return api.getWorkspaceDiff(workspaceId, {
      source: descriptor.kind,
      ignoreWhitespace,
      ...(expectedRepositoryRevision === undefined ? {} : { expectedRepositoryRevision })
    });
  }
  if (descriptor.kind === "commit" || descriptor.kind === "branch") {
    const sourceRevision = descriptor.kind === "commit" ? descriptor.commitOid : descriptor.baseRef;
    if (descriptor.kind === "commit" && sourceRevision === null) throw new Error("A commit source is required.");
    return api.getWorkspaceDiff(workspaceId, {
      source: descriptor.kind,
      ...(sourceRevision === null ? {} : { sourceRevision }),
      ignoreWhitespace,
      ...(expectedRepositoryRevision === undefined ? {} : { expectedRepositoryRevision }),
      ...(expected?.mergeBaseRevision === undefined ? {} : { expectedMergeBaseRevision: expected.mergeBaseRevision })
    });
  }
  if (descriptor.kind === "turn-set") {
    return turnSetEvidenceDiff(changeSets, descriptor.changeSetIds);
  }
  const paths = latestTurnPaths(changeSets);
  const relativePaths = [...paths];
  const unstaged = await api.getWorkspaceDiff(workspaceId, {
    source: "unstaged",
    paths: relativePaths,
    ignoreWhitespace,
    ...(expectedRepositoryRevision === undefined ? {} : { expectedRepositoryRevision })
  });
  const staged = await api.getWorkspaceDiff(workspaceId, {
    source: "staged",
    paths: relativePaths,
    ignoreWhitespace,
    expectedRepositoryRevision: unstaged.repositoryRevision
  });
  return combineLastTurnDiff(unstaged, staged, paths);
}

export function latestTurnChangeSets(changeSets: readonly WorkspaceChangeSetView[]): readonly WorkspaceChangeSetView[] {
  const latest = [...changeSets].sort((left, right) => right.capturedAt - left.capturedAt)[0];
  if (latest === undefined) return [];
  if (latest.turnId === "") return [latest];
  return changeSets
    .filter((candidate) => candidate.turnId === latest.turnId && candidate.runId === latest.runId)
    .sort((left, right) => left.capturedAt - right.capturedAt);
}

export function latestTurnPaths(changeSets: readonly WorkspaceChangeSetView[]): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const changeSet of latestTurnChangeSets(changeSets)) {
    for (const change of changeSet.changes ?? []) {
      if (change.path !== "") paths.add(change.path);
      if (change.oldPath !== undefined && change.oldPath !== "") paths.add(change.oldPath);
    }
  }
  return paths;
}

export function combineLastTurnDiff(
  unstaged: WorkspaceDiffView,
  staged: WorkspaceDiffView,
  paths: ReadonlySet<string>
): WorkspaceDiffView {
  if (unstaged.repositoryRevision === "" || unstaged.repositoryRevision !== staged.repositoryRevision) {
    throw new Error("Review changed while the last-turn diff was being assembled. Refresh and retry.");
  }
  if (unstaged.headRevision !== staged.headRevision) {
    throw new Error("Review HEAD changed while the last-turn diff was being assembled. Refresh and retry.");
  }
  const files = [...unstaged.files, ...staged.files].filter((file) =>
    paths.has(file.path) || (file.oldPath !== undefined && paths.has(file.oldPath))
  );
  const truncated = unstaged.truncated || staged.truncated;
  const droppedFiles = Math.max(0, (unstaged.totalFileCount ?? unstaged.files.length) - unstaged.files.length)
    + Math.max(0, (staged.totalFileCount ?? staged.files.length) - staged.files.length);
  const omittedFilesInSelection = files.filter((file) => file.patchOmitted === true);
  const omittedFileCount = omittedFilesInSelection.length + droppedFiles;
  const omittedLineCount = omittedFilesInSelection.reduce((sum, file) => sum + (file.omittedLineCount ?? 0), 0);
  const totalFileCount = files.length + droppedFiles;
  return {
    files,
    truncated,
    ...(omittedFileCount > 0 ? { omittedFileCount } : {}),
    ...(omittedLineCount > 0 ? { omittedLineCount } : {}),
    ...(truncated || droppedFiles > 0 ? { totalFileCount } : {}),
    repositoryRevision: unstaged.repositoryRevision,
    source: "lastTurn",
    ...(unstaged.pushTarget === undefined ? {} : { pushTarget: unstaged.pushTarget }),
    ...(unstaged.headRevision === undefined ? {} : { headRevision: unstaged.headRevision })
  };
}

export async function loadReviewFileDiff(
  api: Pick<OperationApi, "getWorkspaceDiff">,
  workspaceId: string,
  diff: WorkspaceDiffView,
  file: WorkspaceFileDiffView,
  ignoreWhitespace: boolean
): Promise<WorkspaceDiffView> {
  if (file.source === "turnSet" || file.source === "unspecified") {
    throw new Error("Persisted Review evidence cannot be reloaded as a live Git diff.");
  }
  const fetched = await api.getWorkspaceDiff(workspaceId, {
    source: file.source,
    ...(diff.sourceRevision === undefined || diff.sourceRevision === "" ? {} : { sourceRevision: diff.sourceRevision }),
    paths: [file.path],
    ignoreWhitespace,
    ...(diff.repositoryRevision === "" ? {} : { expectedRepositoryRevision: diff.repositoryRevision }),
    ...(diff.mergeBaseRevision === undefined || diff.mergeBaseRevision === "" ? {} : { expectedMergeBaseRevision: diff.mergeBaseRevision })
  });
  if (diff.repositoryRevision !== "" && fetched.repositoryRevision !== diff.repositoryRevision) {
    throw new Error("Review changed while this file diff was being loaded. Refresh and retry.");
  }
  if (diff.mergeBaseRevision !== undefined && fetched.mergeBaseRevision !== diff.mergeBaseRevision) {
    throw new Error("Review merge base changed while this file diff was being loaded. Refresh and retry.");
  }
  return fetched;
}

export function mergeLoadedReviewFileDiff(
  current: WorkspaceDiffView,
  target: WorkspaceFileDiffView,
  fetched: WorkspaceDiffView
): { readonly diff: WorkspaceDiffView; readonly individuallyTooLarge: boolean } {
  const sameFile = (file: WorkspaceFileDiffView) => file.path === target.path
    && (file.oldPath ?? file.path) === (target.oldPath ?? target.path)
    && (file.status === "renamed") === (target.status === "renamed");
  const loaded = fetched.files.find((candidate) =>
    sameFile(candidate) && (candidate.source === target.source || candidate.source === "unspecified")
  );
  if (loaded === undefined) {
    throw new Error("The requested file diff is no longer available in this Review snapshot.");
  }
  const normalized: WorkspaceFileDiffView = loaded.source === "unspecified"
    ? { ...loaded, source: target.source }
    : loaded;
  if (normalized.patchOmitted === true) {
    const nextFiles = current.files.map((item) =>
      sameFile(item) && item.source === target.source
        ? { ...item, patchOmitted: true, ...(normalized.omittedLineCount === undefined ? {} : { omittedLineCount: normalized.omittedLineCount }) }
        : item
    );
    return {
      diff: { ...current, files: nextFiles },
      individuallyTooLarge: true
    };
  }
  const nextFiles = current.files.map((item) =>
    sameFile(item) && item.source === target.source ? normalized : item
  );
  const droppedFiles = Math.max(0, (current.totalFileCount ?? current.files.length) - current.files.length);
  const remainingOmittedFiles = nextFiles.filter((item) => item.patchOmitted === true);
  const nextOmittedFileCount = remainingOmittedFiles.length + droppedFiles;
  const targetOmittedLines = target.omittedLineCount ?? 0;
  const nextOmittedLineCount = droppedFiles === 0
    ? remainingOmittedFiles.reduce((sum, item) => sum + (item.omittedLineCount ?? 0), 0)
    : Math.max(0, (current.omittedLineCount ?? targetOmittedLines) - targetOmittedLines);
  const hadUntrackedTruncation = current.truncated && current.omittedFileCount === undefined && current.omittedLineCount === undefined;
  const nextTruncated = droppedFiles > 0 || remainingOmittedFiles.length > 0 || hadUntrackedTruncation;
  const { omittedFileCount: _prevFiles, omittedLineCount: _prevLines, totalFileCount: _prevTotal, ...rest } = current;
  return {
    diff: {
      ...rest,
      files: nextFiles,
      truncated: nextTruncated,
      ...(nextOmittedFileCount > 0 ? { omittedFileCount: nextOmittedFileCount } : {}),
      ...(nextOmittedLineCount > 0 ? { omittedLineCount: nextOmittedLineCount } : {}),
      ...(nextTruncated || current.totalFileCount !== undefined ? { totalFileCount: current.totalFileCount ?? nextFiles.length } : {})
    },
    individuallyTooLarge: false
  };
}

export function turnSetEvidenceDiff(
  changeSets: readonly WorkspaceChangeSetView[],
  selectedIds: readonly string[]
): WorkspaceDiffView {
  const selected = new Set(selectedIds);
  const files: WorkspaceFileDiffView[] = [];
  for (const changeSet of changeSets) {
    if (!selected.has(changeSet.id)) continue;
    for (const [index, change] of (changeSet.changes ?? []).entries()) {
      const evidenceId = `${changeSet.id}:${index}`;
      if (change.diff !== undefined) {
        files.push({ ...change.diff, source: "turnSet", evidenceId });
        continue;
      }
      files.push({
        path: change.path,
        ...(change.oldPath === undefined ? {} : { oldPath: change.oldPath }),
        source: "turnSet",
        evidenceId,
        status: change.kind === "created"
          ? "untracked"
          : change.kind === "deleted" ? "deleted" : change.kind === "renamed" ? "renamed" : "modified",
        binary: false,
        text: "",
        hunks: []
      });
    }
  }
  return {
    files,
    truncated: false,
    repositoryRevision: `turn-set:${selectedIds.join(",")}`,
    source: "turnSet",
    sourceRevision: selectedIds.join(",")
  };
}
