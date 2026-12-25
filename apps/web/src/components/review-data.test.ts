import { describe, expect, it, vi } from "vitest";
import type { WorkspaceChangeSetView, WorkspaceDiffView } from "../model.js";
import { combineLastTurnDiff, latestTurnPaths, loadReviewFileDiff, loadReviewSourceDiff, mergeLoadedReviewFileDiff, turnSetEvidenceDiff } from "./review-data.js";

describe("Review derived sources", () => {
  it("filters both exact mutable Git layers with the latest persisted turn paths", () => {
    const sets: WorkspaceChangeSetView[] = [changeSet("older", "turn-1", 10, "old.ts"), changeSet("new-a", "turn-2", 20, "src/a.ts"), changeSet("new-b", "turn-2", 21, "src/b.ts")];
    const paths = latestTurnPaths(sets);
    expect([...paths]).toEqual(["src/a.ts", "src/b.ts"]);
    const pushTarget = { remote: "team/upstream", remoteRef: "refs/heads/published/topic", hasUpstream: true };
    const result = combineLastTurnDiff({ ...diff("unstaged", ["src/a.ts", "ignore.ts"]), pushTarget }, diff("staged", ["src/b.ts"]), paths);
    expect(result.source).toBe("lastTurn");
    expect(result.pushTarget).toEqual(pushTarget);
    expect(result.files.map((file) => [file.source, file.path])).toEqual([["unstaged", "src/a.ts"], ["staged", "src/b.ts"]]);
  });

  it("fails closed when the two live layers were read at different repository revisions", () => {
    expect(() => combineLastTurnDiff(diff("unstaged", [], "revision-a"), diff("staged", [], "revision-b"), new Set())).toThrow(/changed/u);
  });

  it("renders TURN_SET from the selected persisted evidence without a live Git read", () => {
    const selected = changeSet("set-2", "turn-2", 20, "src/a.ts");
    const result = turnSetEvidenceDiff([changeSet("set-1", "turn-1", 10, "old.ts"), selected], ["set-2"]);
    expect(result).toMatchObject({ source: "turnSet", sourceRevision: "set-2" });
    expect(result.files).toEqual([expect.objectContaining({ path: "src/a.ts", source: "turnSet", evidenceId: "set-2:0" })]);
  });

  it("allows BRANCH to omit a base so Orchestrator can resolve the safe default", async () => {
    const getWorkspaceDiff = vi.fn(async () => ({
      source: "branch" as const,
      sourceRevision: "a".repeat(40),
      repositoryRevision: "branch-fence",
      headRevision: "b".repeat(40),
      mergeBaseRevision: "a".repeat(40),
      truncated: false,
      files: []
    }));
    await loadReviewSourceDiff(
      { getWorkspaceDiff } as never,
      "workspace-review",
      { kind: "branch", baseRef: null },
      [],
      false
    );
    expect(getWorkspaceDiff).toHaveBeenCalledWith("workspace-review", {
      source: "branch",
      ignoreWhitespace: false
    });
  });

  it("loads an omitted file under the same repository fence and clears truncation once all omitted files are loaded", async () => {
    const omittedFile = {
      path: "src/large.ts",
      source: "unstaged" as const,
      status: "modified" as const,
      binary: false,
      text: "",
      hunks: [],
      patchOmitted: true,
      omittedLineCount: 420
    };
    const siblingFile = {
      path: "src/small.ts",
      source: "unstaged" as const,
      status: "modified" as const,
      binary: false,
      text: "+ok",
      hunks: [{ oldStart: 1, oldCount: 0, newStart: 1, newCount: 1, heading: "", lines: [{ kind: "added" as const, oldLine: 0, newLine: 1, text: "ok" }] }]
    };
    const initial: WorkspaceDiffView = {
      source: "unstaged",
      repositoryRevision: "fence-1",
      truncated: true,
      omittedFileCount: 1,
      omittedLineCount: 420,
      totalFileCount: 2,
      files: [omittedFile, siblingFile]
    };
    const loadedPatch = {
      ...omittedFile,
      patchOmitted: undefined,
      omittedLineCount: undefined,
      text: "+loaded",
      hunks: [{ oldStart: 1, oldCount: 0, newStart: 1, newCount: 1, heading: "", lines: [{ kind: "added" as const, oldLine: 0, newLine: 1, text: "loaded" }] }]
    };
    const getWorkspaceDiff = vi.fn(async () => ({
      source: "unstaged" as const,
      repositoryRevision: "fence-1",
      truncated: false,
      files: [loadedPatch]
    }));

    const fetched = await loadReviewFileDiff({ getWorkspaceDiff }, "workspace-review", initial, omittedFile, true);
    expect(getWorkspaceDiff).toHaveBeenCalledWith("workspace-review", {
      source: "unstaged",
      paths: ["src/large.ts"],
      ignoreWhitespace: true,
      expectedRepositoryRevision: "fence-1"
    });

    const merged = mergeLoadedReviewFileDiff(initial, omittedFile, fetched);
    expect(merged.individuallyTooLarge).toBe(false);
    expect(merged.diff.truncated).toBe(false);
    expect(merged.diff.omittedFileCount).toBeUndefined();
    expect(merged.diff.omittedLineCount).toBeUndefined();
    expect(merged.diff.files[0]?.hunks).toHaveLength(1);
    expect(merged.diff.files[0]?.patchOmitted).toBeUndefined();
  });

  it("rejects a reload that loses or replaces the original side of a rename under the same fence", () => {
    const file = {
      source: "staged" as const, path: "after.txt", oldPath: "before.txt", status: "renamed" as const,
      binary: false, text: "", hunks: [], patchOmitted: true
    };
    const current: WorkspaceDiffView = { source: "staged", repositoryRevision: "same", files: [file], truncated: true };
    const fetched = { ...file, patchOmitted: false, text: "+changed" };
    for (const replacement of [
      { ...fetched, oldPath: "unrelated.txt" },
      { ...fetched, oldPath: file.path, status: "added" as const }
    ]) {
      expect(() => mergeLoadedReviewFileDiff(current, file, { ...current, files: [replacement] })).toThrow(/no longer available/u);
    }
    expect(mergeLoadedReviewFileDiff(current, file, { ...current, files: [fetched] }).diff.files).toEqual([fetched]);
  });

  it("rejects stale single-file reloads and marks files that still exceed the single-file safety cap", async () => {
    const omittedFile = {
      path: "pnpm-lock.yaml",
      source: "unstaged" as const,
      status: "modified" as const,
      binary: false,
      text: "",
      hunks: [],
      patchOmitted: true,
      omittedLineCount: 25_000
    };
    const initial: WorkspaceDiffView = {
      source: "unstaged",
      repositoryRevision: "fence-1",
      truncated: true,
      omittedFileCount: 1,
      omittedLineCount: 25_000,
      totalFileCount: 1,
      files: [omittedFile]
    };

    await expect(loadReviewFileDiff({
      getWorkspaceDiff: vi.fn(async () => ({
        source: "unstaged" as const,
        repositoryRevision: "fence-2",
        truncated: false,
        files: []
      }))
    }, "workspace-review", initial, omittedFile, false)).rejects.toThrow(/changed/u);

    const stillOmitted = mergeLoadedReviewFileDiff(initial, omittedFile, {
      source: "unstaged",
      repositoryRevision: "fence-1",
      truncated: true,
      omittedFileCount: 1,
      omittedLineCount: 25_000,
      totalFileCount: 1,
      files: [omittedFile]
    });
    expect(stillOmitted.individuallyTooLarge).toBe(true);
    expect(stillOmitted.diff.truncated).toBe(true);
    expect(stillOmitted.diff.files[0]?.patchOmitted).toBe(true);
  });
});

function changeSet(id: string, turnId: string, capturedAt: number, path: string): WorkspaceChangeSetView {
  return {
    id,
    runId: "run-1",
    turnId,
    changeCount: 1,
    changes: [{ path, kind: "updated" }],
    completeBaseline: true,
    gaps: [],
    capturedAt
  };
}

function diff(source: "unstaged" | "staged", paths: readonly string[], repositoryRevision = "revision-1"): WorkspaceDiffView {
  return {
    source,
    repositoryRevision,
    headRevision: "head-1",
    truncated: false,
    files: paths.map((path) => ({ path, source, status: "modified", binary: false, text: "", hunks: [] }))
  };
}
