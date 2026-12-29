// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type {
  SessionView,
  WorkspaceDiffView,
  WorkspaceGitReviewSourcesView,
  WorkspaceView
} from "../model.js";
import { ChangesPanel } from "./Inspector.js";
import { ReviewLocalMerge } from "./ReviewLocalMerge.js";

const roots: Root[] = [];
beforeAll(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  document.body.className = "";
});

const commit2 = "2".repeat(40);
const commit1 = "1".repeat(40);
const baseCommit = "0".repeat(40);
const originMainOid = "9".repeat(40);

const session: SessionView = {
  id: "task-review-sources",
  backendId: "backend",
  targetId: "target",
  name: "Task",
  generation: 1n,
  state: "idle",
  pinned: false,
  archived: false,
  fastMode: false,
  planMode: false,
  permissionMode: "ask",
  updatedAt: 1
};

const workspace: WorkspaceView = {
  id: "workspace-1",
  targetId: "target",
  name: "Project",
  kind: "userProject",
  serverPath: "D:/project",
  trusted: true,
  branch: "feature/review-ui",
  head: commit2,
  dirty: false,
  entries: []
};

const sourcesFixture: WorkspaceGitReviewSourcesView = {
  workspaceId: workspace.id,
  branchCandidates: [
    { refName: "origin/main", oid: originMainOid, kind: "remote-default", isStaleRisk: false, remote: "origin" },
    { refName: "main", oid: baseCommit, kind: "local", isStaleRisk: true }
  ],
  branchCommits: [
    { oid: commit2, shortOid: commit2.slice(0, 7), title: "Second branch commit", authorTimeSeconds: 1_700_000_200 },
    { oid: commit1, shortOid: commit1.slice(0, 7), title: "First branch commit", authorTimeSeconds: 1_700_000_100 }
  ],
  recentCommits: [
    { oid: commit2, shortOid: commit2.slice(0, 7), title: "Second branch commit", authorTimeSeconds: 1_700_000_200 },
    { oid: commit1, shortOid: commit1.slice(0, 7), title: "First branch commit", authorTimeSeconds: 1_700_000_100 },
    { oid: baseCommit, shortOid: baseCommit.slice(0, 7), title: "Base commit", authorTimeSeconds: 1_700_000_000 }
  ],
  resolvedBaseRef: "origin/main",
  resolvedBaseOid: originMainOid,
  headOid: commit2,
  mergeBaseOid: baseCommit
};

describe("Inspector Git Review commit and branch selectors (D4-4A12)", () => {
  it("offers a local upstream, resets a retired preview and confirms only the reviewed target", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const sources: WorkspaceGitReviewSourcesView = { ...sourcesFixture, branchCandidates: [
      ...sourcesFixture.branchCandidates,
      { refName: "release", oid: baseCommit, kind: "upstream", isLocalUpstream: true, isStaleRisk: false },
      { refName: "origin/topic", oid: originMainOid, kind: "upstream", isStaleRisk: false }
    ] };
    const previewWorkspaceLocalMerge = vi.fn<AppController["previewWorkspaceLocalMerge"]>(async () => ({
      state: "ready", sourceBranch: workspace.branch!, targetBranch: "release", sourceOid: commit2, targetOid: baseCommit,
      commitCount: 2, fileCount: 1, excludesUncommitted: true, lease: "lease"
    }));
    const mergeWorkspaceBranch = vi.fn(async () => {});
    const refresh = vi.fn(async () => {});
    const render = (disabled: boolean) => act(async () => root.render(<ReviewLocalMerge
      controller={{ previewWorkspaceLocalMerge, mergeWorkspaceBranch }} t={key => key} sessionId={session.id}
      workspaceId={workspace.id} sourceBranch={workspace.branch!} sources={sources} disabled={disabled} refresh={refresh} />));
    const click = (key: string) => act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === key)!.click());
    await render(false);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="workspace.localMergeTarget"]')!.click());
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map(item => item.textContent)).not.toContain("origin/topic");
    await act(async () => options.find(item => item.textContent === "release")!.click());
    await click("workspace.localMergePreview");
    expect(host.textContent).toContain("workspace.localMergeExcluded");
    expect(mergeWorkspaceBranch).not.toHaveBeenCalled();
    await render(true);
    await render(false);
    expect(host.textContent).not.toContain("workspace.localMergeConfirm");
    await click("workspace.localMergePreview");
    await click("workspace.localMergeConfirm");
    expect(mergeWorkspaceBranch).toHaveBeenCalledExactlyOnceWith(workspace.id, session.id, "release", "lease");
    expect(refresh).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("renders branch base candidates, displays stale-base warning with switch-to-remote action, and lists mergeBase..HEAD commits", async () => {
    const getWorkspaceDiff = vi.fn<AppController["getWorkspaceDiff"]>(async (_wsId, query): Promise<WorkspaceDiffView> => ({
      files: [],
      source: query?.source ?? "unstaged",
      truncated: false,
      repositoryRevision: `rev-${query?.source ?? "unstaged"}-${query?.sourceRevision ?? "default"}`,
      resolvedBaseRef: query?.sourceRevision || "origin/main",
      sourceRevision: query?.sourceRevision === "main" ? baseCommit : originMainOid,
      headRevision: commit2,
      mergeBaseRevision: baseCommit
    }));
    const getWorkspaceGitReviewSources = vi.fn<AppController["getWorkspaceGitReviewSources"]>(async () => sourcesFixture);
    const api = {
      state: { effectiveLocale: "en", connectionGeneration: 1 },
      getWorkspaceDiff,
      getWorkspaceGitStatus: vi.fn(async () => ({
        repository: true, branch: "feature/review", head: commit2, detachedHead: false, operationInProgress: false, unmerged: false
      })),
      getWorkspaceGitReviewSources,
      listWorkspaceChangeSets: vi.fn(async () => []),
      previewWorkspaceRewind: vi.fn(),
      readWorkspaceDiffFile: vi.fn(),
      readWorkspaceDiffImage: vi.fn(),
      acquireArtifactUrl: vi.fn(),
      commitWorkspaceDiff: vi.fn(),
      pushWorkspaceBranch: vi.fn()
    };

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(
        <ChangesPanel
          controller={api as unknown as AppController}
          session={session}
          workspace={{ ...workspace, branch: undefined, head: undefined }}
          canDiff
          canLocalMerge
          canPushDiff={false}
          canCommitDiff={false}
          canDiffImagePreview={false}
          canStageDiff={false}
          canUnstageDiff={false}
          canRevertDiff={false}
          canRewind={false}
          t={(key, params) => params ? `${key}:${JSON.stringify(params)}` : key}
          runAction={vi.fn()}
        />
      );
    });

    // Switch Review source to branch.
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="workspace.reviewSource"]')!.click());
    await act(async () => {
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((option) => option.textContent === "workspace.reviewSourceBranch")!.click();
    });

    await vi.waitFor(() => expect(getWorkspaceGitReviewSources).toHaveBeenCalled());
    expect(host.querySelector(".git-head")?.textContent).toContain("feature/review");
    expect(host.querySelector('[aria-label="workspace.localMergeTarget"]')).not.toBeNull();
    const baseTrigger = host.querySelector<HTMLButtonElement>('[aria-label="workspace.reviewBaseSelect"]');
    expect(baseTrigger).not.toBeNull();

    // Open base branch dropdown and select stale local `main`.
    await act(async () => baseTrigger!.click());
    const staleOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent?.includes("main") && option.textContent?.includes("workspace.reviewBaseStaleTag"));
    expect(staleOption).toBeDefined();
    await act(async () => staleOption!.click());

    // Stale-base warning banner appears with quick switch button to `origin/main`.
    await vi.waitFor(() => {
      expect(host.querySelector(".review-source-warning--stale")?.textContent).toContain("workspace.reviewBaseStaleRiskWarning");
    });
    const switchBtn = host.querySelector<HTMLButtonElement>(".review-source-warning__action");
    expect(switchBtn?.textContent).toContain("origin/main");
    await act(async () => switchBtn!.click());
    await vi.waitFor(() => {
      expect(host.querySelector(".review-source-warning--stale")).toBeNull();
    });

    // Expand mergeBase..HEAD branch commits list and click the first branch commit to open commit view.
    const branchCommitsDetails = host.querySelector(".review-branch-commits");
    expect(branchCommitsDetails?.textContent).toContain("workspace.reviewBranchCommitsSummary");
    const commitButtons = [...host.querySelectorAll<HTMLButtonElement>(".review-branch-commits__item")];
    expect(commitButtons).toHaveLength(2);
    await act(async () => commitButtons[1]!.click());

    // Now in commit view with commit1 selected and grouped commit dropdown populated.
    await vi.waitFor(() => {
      expect(getWorkspaceDiff).toHaveBeenCalledWith(workspace.id, expect.objectContaining({
        source: "commit",
        sourceRevision: commit1
      }));
    });
    const commitSelect = host.querySelector<HTMLButtonElement>('[aria-label="workspace.reviewCommitSelect"]');
    expect(commitSelect).not.toBeNull();
    await act(async () => commitSelect!.click());
    const commitOptions = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((el) => el.textContent ?? "");
    expect(commitOptions.some((text) => text.includes("Second branch commit"))).toBe(true);
    expect(commitOptions.some((text) => text.includes("Base commit"))).toBe(true);
    // Select baseCommit from the Recent commits group.
    const baseOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent?.includes("Base commit"));
    await act(async () => baseOption!.click());
    await vi.waitFor(() => {
      expect(getWorkspaceDiff).toHaveBeenCalledWith(workspace.id, expect.objectContaining({
        source: "commit",
        sourceRevision: baseCommit
      }));
    });
  });
});
