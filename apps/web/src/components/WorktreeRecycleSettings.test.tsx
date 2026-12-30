// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type {
  CleanupIdleWorktreesInput,
  WorktreeAutoCleanupDays,
  WorktreeAutoCleanupPolicyView,
  WorktreeCleanupCandidateView,
  WorktreeCleanupOverviewView,
  WorktreeRecycleRecordView
} from "../model.js";
import type { Translator } from "./types.js";
import { WorktreeCleanupResults, WorktreeRecycleSettings, chunkCleanupIds } from "./WorktreeRecycleSettings.js";

const roots: Root[] = [];
const t: Translator = (key, values) => values === undefined ? key : `${key}:${JSON.stringify(values)}`;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function row(id: string, state: WorktreeRecycleRecordView["state"], reason: WorktreeRecycleRecordView["reason"]): WorktreeRecycleRecordView {
  return {
    id,
    generation: "1",
    sessionId: `session-${id}`,
    displayName: `Worktree ${id}`,
    pathDisplay: `/worktrees/${id}`,
    state,
    reason,
    failures: state === "paused" ? 2 : 0,
    nextAttemptAt: 1_000
  };
}

function candidate(id: string, overrides: Partial<WorktreeCleanupCandidateView> = {}): WorktreeCleanupCandidateView {
  return {
    cleanupId: id,
    repoKey: "repo-1",
    pathDisplay: `/worktrees/${id}`,
    name: `wt-${id}`,
    branch: `joko/ephemeral/${id}`,
    headCommit: "a".repeat(40),
    managed: true,
    locked: false,
    hasKeepSentinel: false,
    dirtyFiles: 0,
    dirtyFilesKnown: true,
    merged: true,
    unpushedCommits: 0,
    idleDays: 21,
    estimatedBytes: 1024 * 1024,
    estimatedBytesKnown: true,
    estimatedBytesApproximate: false,
    category: "safe",
    protectedReason: "",
    activeSessions: [],
    ...overrides
  };
}

function makeController(
  listWorktreeRecycleStatus: AppController["listWorktreeRecycleStatus"],
  controlWorktreeRecycle?: AppController["controlWorktreeRecycle"],
  cleanupMocks?: {
    readonly listWorktreeCleanupOverview: AppController["listWorktreeCleanupOverview"];
    readonly setWorktreeAutoCleanupPolicy: AppController["setWorktreeAutoCleanupPolicy"];
    readonly cleanupIdleWorktrees: AppController["cleanupIdleWorktrees"];
  }
): AppController {
  return {
    state: {
      ready: true,
      connectionState: "connected",
      activeProfile: { id: "p1", serverId: "s1", origin: "http://127.0.0.1:4312" }
    },
    listWorktreeRecycleStatus,
    controlWorktreeRecycle: controlWorktreeRecycle ?? vi.fn(async () => undefined),
    ...(cleanupMocks ?? {})
  } as unknown as AppController;
}

describe("WorktreeRecycleSettings disclosure & idle auto-cleanup", () => {
  it.each(["en", "zh-CN"] as const)("explains missing snapshots and counts same-name branches in separate repositories in %s", async locale => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const receipt = { removedCleanupIds: ["removed"], skipped: [], reclaimedBytes: 16,
      deletedBranches: ["joko/ephemeral/task"], recoverySnapshots: [] };
    await act(async () => root.render(<WorktreeCleanupResults t={(key, values) => translate(locale, key, values)}
      receipts={[receipt, { ...receipt, removedCleanupIds: ["other"], skipped: [
        { cleanupId: "keep", pathDisplay: "/task", reason: "snapshot-failed", message: "" }
      ] }]} />));
    expect(host.textContent).toContain(locale === "en" ? "deleted 2 merged" : "删除 2 个已合并分支");
    expect(host.textContent).toContain("/task");
    expect(host.textContent).toContain(locale === "en" ? "Could not save a recovery snapshot" : "无法保存恢复快照");
    expect(host.textContent).not.toContain("snapshot-failed");
  });

  async function mountBatches() {
    const policy = { enabled: false, idleDays: 14, deleteMergedBranches: true, customized: false } as const;
    const candidates = Array.from({ length: 201 }, (_, i) => candidate("candidate-" + i));
    const list = vi.fn<AppController["listWorktreeCleanupOverview"]>().mockResolvedValue({
      policy, repos: [{ repoKey: "repo", repoDisplayName: "Project", repoPathDisplay: "/project", targetIds: ["target"],
        candidates, safeCount: 201, cautionCount: 0, protectedCount: 0, safeReclaimableBytes: 201, safeReclaimableApproximate: false }],
      totalSafeCount: 201, totalCautionCount: 0, totalProtectedCount: 0, totalReclaimableBytes: 201,
      totalReclaimableApproximate: false, isMacOs: false, scannedAtMs: 1
    });
    const cleanup = vi.fn<AppController["cleanupIdleWorktrees"]>();
    const controller = makeController(vi.fn(async () => []), undefined, {
      listWorktreeCleanupOverview: list, setWorktreeAutoCleanupPolicy: vi.fn(), cleanupIdleWorktrees: cleanup
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const show = (connectionGeneration: number) => act(async () => {
      root.render(<WorktreeRecycleSettings controller={{ ...controller, state: { ...controller.state, connectionGeneration } }} t={t} />);
    });
    await show(1);
    const clean = () => act(async () => [...host.querySelectorAll("button")]
      .find(button => button.textContent?.includes("worktreeCleanup.cleanAllSafe"))!.click());
    const result = { removedCleanupIds: ["candidate-0"], skipped: [{ cleanupId: "candidate-1", pathDisplay: "/busy",
      reason: "active-session", message: "A task resumed" }], reclaimedBytes: 10, deletedBranches: [], recoverySnapshots: [] };
    return { list, cleanup, show, clean, host, result };
  }

  it("retires the original cleanup before a second batch on a new connection to the same profile", async () => {
    const f = await mountBatches();
    const first = Promise.withResolvers<Awaited<ReturnType<AppController["cleanupIdleWorktrees"]>>>();
    f.cleanup.mockReturnValueOnce(first.promise);
    await f.clean();
    expect(f.cleanup.mock.calls[0]?.[0].cleanupIds).toHaveLength(200);
    await f.show(2);
    expect(f.cleanup.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => first.resolve(f.result));
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.host.textContent).not.toContain("A task resumed");
  });

  it("retains earlier removal and skip receipts through a later failure and a failed reload", async () => {
    const f = await mountBatches();
    f.cleanup.mockResolvedValueOnce(f.result).mockRejectedValueOnce(new Error("lost reply"));
    await f.clean();
    expect(f.cleanup).toHaveBeenCalledTimes(2);
    expect(f.host.querySelector('[role="status"]')?.textContent).toContain('"removed":1');
    expect(f.host.textContent).toContain("/busy");
    expect(f.host.textContent).toContain("A task resumed");
    expect(f.host.textContent).toContain("worktreeRecycle.actionFailed");
    expect(f.host.textContent).not.toContain("worktreeCleanup.cleanAllSafe");
    f.list.mockRejectedValueOnce(new Error("offline"));
    await act(async () => f.host.querySelector<HTMLButtonElement>('[aria-label="common.refresh"]')!.click());
    expect(f.host.textContent).toContain("worktreeRecycle.loadFailed");
    expect(f.host.textContent).toContain("A task resumed");
    expect(f.cleanup).toHaveBeenCalledTimes(2);
  });

  it("hides the Show details toggle when all rows are passive waiting/inUse records", async () => {
    const controller = makeController(vi.fn(async () => [
      row("passive-1", "waiting", "inUse"),
      row("passive-2", "waiting", "inUse")
    ]));
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => root.render(<WorktreeRecycleSettings controller={controller} t={t} />));

    expect(container.textContent).toContain('worktreeRecycle.passiveOnlySummary:{"count":2}');
    expect(container.textContent).not.toContain("worktreeRecycle.showDetails");
    expect(container.querySelector(".worktree-recycle-list")).toBeNull();
  });

  it("shows details toggle only for actionable rows and excludes passive waiting/inUse rows when expanded", async () => {
    let currentRows: readonly WorktreeRecycleRecordView[] = [
      row("passive-1", "waiting", "inUse"),
      row("failed-1", "paused", "failed")
    ];
    const controller = makeController(
      vi.fn(async () => currentRows),
      vi.fn(async () => {
        currentRows = [row("passive-1", "waiting", "inUse")];
        return undefined;
      })
    );
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => root.render(<WorktreeRecycleSettings controller={controller} t={t} />));

    const toggle = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("worktreeRecycle.showDetails"));
    expect(toggle).toBeDefined();

    await act(async () => toggle!.click());

    const items = [...container.querySelectorAll(".worktree-recycle-item")];
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain("Worktree failed-1");
    expect(container.querySelector(".worktree-recycle-list")?.textContent).not.toContain("Worktree passive-1");

    const retryBtn = [...items[0]!.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === "worktreeRecycle.retry")!;
    await act(async () => retryBtn.click());

    expect(container.querySelector(".worktree-recycle-list")).toBeNull();
    expect(container.textContent).not.toContain("worktreeRecycle.showDetails");
    expect(container.textContent).not.toContain("worktreeRecycle.hideDetails");
  });

  it("allows selecting 7d/14d/30d while auto-clean is OFF, batches >200 safe cleanups sequentially, and supports opt-in unpushed recovery cleanup", async () => {
    expect(chunkCleanupIds(["a", "b", "c", "d", "e"], 2)).toEqual([["a", "b"], ["c", "d"], ["e"]]);

    let policy: WorktreeAutoCleanupPolicyView = {
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false
    };
    const safeCandidates = Array.from({ length: 205 }, (_, i) => candidate(`safe-${i}`));
    const unpushedClean = candidate("unpushed-clean", {
      category: "caution",
      merged: false,
      unpushedCommits: 2
    });
    const dirtyCaution = candidate("dirty-caution", {
      category: "caution",
      dirtyFiles: 3
    });

    const listWorktreeCleanupOverview = vi.fn(async (): Promise<WorktreeCleanupOverviewView> => ({
      policy,
      repos: [{
        repoKey: "repo-1",
        repoDisplayName: "joko",
        repoPathDisplay: "/repos/joko",
        targetIds: ["target-1"],
        candidates: [...safeCandidates, unpushedClean, dirtyCaution],
        safeCount: safeCandidates.length,
        cautionCount: 2,
        protectedCount: 0,
        safeReclaimableBytes: 205 * 1024 * 1024,
        safeReclaimableApproximate: true
      }],
      totalSafeCount: safeCandidates.length,
      totalCautionCount: 2,
      totalProtectedCount: 0,
      totalReclaimableBytes: 205 * 1024 * 1024,
      totalReclaimableApproximate: true,
      isMacOs: true,
      scannedAtMs: 1_000
    }));

    const setWorktreeAutoCleanupPolicy = vi.fn(async (patch: {
      readonly enabled?: boolean;
      readonly idleDays?: WorktreeAutoCleanupDays;
      readonly deleteMergedBranches?: boolean;
    }): Promise<WorktreeAutoCleanupPolicyView> => {
      policy = {
        ...policy,
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.idleDays === undefined ? {} : { idleDays: patch.idleDays }),
        ...(patch.deleteMergedBranches === undefined ? {} : { deleteMergedBranches: patch.deleteMergedBranches }),
        customized: true
      };
      return policy;
    });

    const cleanupIdleWorktrees = vi.fn(async (input: CleanupIdleWorktreesInput) => ({
      removedCleanupIds: [...input.cleanupIds],
      skipped: [],
      deletedBranches: [],
      recoverySnapshots: input.allowUnpushed ? [{
        pathDisplay: "/worktrees/unpushed-clean",
        branch: "joko/ephemeral/unpushed-clean",
        ref: "refs/joko/worktree-recovery/direct-cleanup/snap-1",
        commit: "b".repeat(40)
      }] : [],
      reclaimedBytes: input.cleanupIds.length * 1024 * 1024
    }));

    const controller = makeController(
      vi.fn(async () => []),
      undefined,
      { listWorktreeCleanupOverview, setWorktreeAutoCleanupPolicy, cleanupIdleWorktrees }
    );

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => root.render(<WorktreeRecycleSettings controller={controller} t={t} />));

    // macOS APFS footnote rendered
    expect(container.textContent).toContain("worktreeCleanup.macosApfsNote");

    // Pick 30d BEFORE enabling Auto-clean
    const btn30 = container.querySelector<HTMLButtonElement>('button[data-idle-days="30"]')!;
    expect(btn30.disabled).toBe(false);
    await act(async () => btn30.click());
    expect(setWorktreeAutoCleanupPolicy).toHaveBeenCalledWith({ idleDays: 30 }, expect.any(AbortSignal));

    // Batch clean 205 safe items -> chunks of 200 and 5 sequentially
    const cleanAllBtn = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("worktreeCleanup.cleanAllSafe"))!;
    await act(async () => cleanAllBtn.click());
    expect(cleanupIdleWorktrees).toHaveBeenCalledTimes(2);
    expect(cleanupIdleWorktrees.mock.calls[0]?.[0].cleanupIds).toHaveLength(200);
    expect(cleanupIdleWorktrees.mock.calls[0]?.[0].allowUnpushed).toBe(false);
    expect(cleanupIdleWorktrees.mock.calls[1]?.[0].cleanupIds).toHaveLength(5);

    // Expand repo and opt in clean unpushed managed worktree (dirty worktree has no opt-in checkbox)
    const repoToggle = container.querySelector<HTMLButtonElement>(".worktree-cleanup-repo__toggle")!;
    await act(async () => repoToggle.click());
    const unpushedChecks = [...container.querySelectorAll<HTMLInputElement>('.worktree-cleanup-candidate input[type="checkbox"]')];
    expect(unpushedChecks).toHaveLength(1);
    await act(async () => unpushedChecks[0]!.click());

    const cleanUnpushedBtn = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("worktreeCleanup.cleanSelectedUnpushed"))!;
    await act(async () => cleanUnpushedBtn.click());
    const press = (label: string) => act(async () => [...container.querySelectorAll("button")].find(btn => btn.textContent === label)!.click());
    expect(cleanupIdleWorktrees).toHaveBeenCalledTimes(2);
    await press("common.cancel");
    expect(cleanupIdleWorktrees).toHaveBeenCalledTimes(2);
    await act(async () => cleanUnpushedBtn.click());
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.textContent).not.toContain("worktreeBar.confirmUnpushed");
    await act(async () => cleanUnpushedBtn.click());
    await press("worktreeBar.confirm");
    expect(cleanupIdleWorktrees).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("refs/joko/worktree-recovery/direct-cleanup/snap-1");
    expect(cleanupIdleWorktrees).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cleanupIds: ["unpushed-clean"],
        allowUnpushed: true
      }),
      expect.any(AbortSignal)
    );
  });
});
