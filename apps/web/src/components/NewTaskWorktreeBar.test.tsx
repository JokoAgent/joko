// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import {
  WORKTREE_MODE_BY_PROJECT_MAX_KEYS,
  normalizeWorktreeProjectKey,
  worktreePreferenceKey,
  DEFAULT_UI_PREFERENCES,
  projectWorktreeOverride,
  withWorktreePreference
} from "../local-state.js";
import type {
  LinkedWorktreeSummaryView,
  TargetWorktreeProbeView,
  TargetWorktreeWorkspaceSummaryView,
  TargetView,
  WorktreeCleanupCandidateView,
  WorktreeSourceView
} from "../model.js";
import { planBranchSelection } from "./NewTaskBranchPopover.js";
import {
  NewTaskWorktreeBar,
  checkDraftBranchBeforeStart,
  resolveNewTaskWorktreeMode
} from "./NewTaskWorktreeBar.js";
import type { Translator } from "./types.js";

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

const sources: readonly WorktreeSourceView[] = [
  { ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true },
  { ref: "refs/heads/feature/dirty", commit: "b".repeat(40), name: "feature/dirty", remote: false, current: false },
  { ref: "refs/heads/feature/running", commit: "c".repeat(40), name: "feature/running", remote: false, current: false },
  { ref: "refs/heads/feature/free", commit: "d".repeat(40), name: "feature/free", remote: false, current: false }
];

const dirtyLinked: LinkedWorktreeSummaryView = {
  worktreeKey: "wt-dirty",
  pathDisplay: "/worktrees/wt-dirty",
  name: "wt-dirty",
  branch: "feature/dirty",
  headCommit: "b".repeat(40),
  managed: true,
  locked: false,
  dirtyFiles: 4,
  sessions: []
};

const runningLinked: LinkedWorktreeSummaryView = {
  worktreeKey: "wt-running",
  pathDisplay: "/worktrees/wt-running",
  name: "wt-running",
  branch: "feature/running",
  headCommit: "c".repeat(40),
  managed: true,
  locked: false,
  dirtyFiles: 0,
  sessions: [{ sessionId: "s-1", title: "Active Run", running: true }]
};

const probe: TargetWorktreeProbeView = {
  targetId: "target-1",
  eligibility: "eligible",
  currentBranch: "main",
  canRefreshRemote: true
};

const summary: TargetWorktreeWorkspaceSummaryView = {
  targetId: "target-1",
  eligibility: "eligible",
  repositoryRoot: "C:\\Projects\\Joko\\",
  mainCheckout: {
    branch: "main",
    headCommit: "a".repeat(40),
    dirtyFiles: 0,
    conflicts: 0,
    gitOperation: "",
    busy: false,
    sessions: []
  },
  linkedWorktrees: [dirtyLinked, runningLinked],
  clutter: {
    localBranchCount: 24,
    managedBranchCount: 14,
    worktreeCount: 7,
    idleWorktreeCount: 6,
    activeWorktreeCount: 1,
    failedCleanupCount: 0,
    estimatedIdleBytes: 64 * 1024 * 1024,
    estimatedIdleApproximate: true,
    tier: "urgent",
    protectedWorktreePaths: ["/worktrees/wt-running"]
  }
};

function makeController(): AppController {
  return {
    state: {
      effectiveLocale: "en"
    },
    projectCheckout: vi.fn(() => ({
      resume: vi.fn(async () => undefined),
      acknowledgeUnknown: vi.fn(async () => {}),
      review: vi.fn(async (sourceRef: string) => ({ sourceRef, revision: "a".repeat(64), status: summary.mainCheckout,
        files: [], stashes: [], destination: sourceRef.slice(11), carryAllowed: true, blocked: "" })),
      apply: vi.fn()
    })),
    listWorktreeCleanupOverview: vi.fn(async () => ({
      policy: { enabled: false, idleDays: 14 as const, deleteMergedBranches: true, customized: false },
      repos: [],
      totalSafeCount: 0,
      totalCautionCount: 0,
      totalProtectedCount: 0,
      totalReclaimableBytes: 0,
      totalReclaimableApproximate: false,
      isMacOs: false,
      scannedAtMs: 1
    })),
    setWorktreeAutoCleanupPolicy: vi.fn(async () => ({
      enabled: true,
      idleDays: 14 as const,
      deleteMergedBranches: true,
      customized: true
    })),
    cleanupIdleWorktrees: vi.fn(async () => ({
      removedCleanupIds: [],
      skipped: [],
      deletedBranches: [],
      recoverySnapshots: [],
      reclaimedBytes: 0
    }))
  } as unknown as AppController;
}

function cleanupCandidate(id: string, patch: Partial<WorktreeCleanupCandidateView> = {}): WorktreeCleanupCandidateView {
  return { cleanupId: id, repoKey: "repo", pathDisplay: "/worktrees/" + id, name: id, branch: "feature/" + id,
    headCommit: "a".repeat(40), managed: true, locked: false, hasKeepSentinel: false, dirtyFiles: 0,
    dirtyFilesKnown: true, merged: true, unpushedCommits: 0, idleDays: 21, estimatedBytes: 512,
    estimatedBytesKnown: true, estimatedBytesApproximate: false, category: "safe", protectedReason: "", activeSessions: [], ...patch };
}

async function openCleanup(candidates: WorktreeCleanupCandidateView[]) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const controller = makeController();
  const list = vi.mocked(controller.listWorktreeCleanupOverview);
  const empty = await list();
  list.mockClear().mockResolvedValue({ ...empty, repos: [{ repoKey: "repo", repoDisplayName: "Project", repoPathDisplay: "/project",
    targetIds: ["target-1"], candidates, safeCount: candidates.filter(item => item.category === "safe").length,
    cautionCount: 0, protectedCount: 0, safeReclaimableBytes: 1024, safeReclaimableApproximate: false }] });
  const cleanup = vi.mocked(controller.cleanupIdleWorktrees);
  const refresh = vi.fn();
  const show = (owner: string) => act(async () => root.render(<NewTaskWorktreeBar controller={controller} targetId="target-1" ownerKey={owner}
    probe={probe} sources={sources} summary={summary} loading={false} probeNeedsRetry={false} projectWorktreeEnabled
    wtOneOff={false} wtUseMainOnce={false} worktreeSourceRef="refs/heads/main" refreshWorktreeRemote={false}
    clutterSnoozed={false} disabled={false} t={(key, values) => translate("en", key, values)}
    onRetryProbe={vi.fn()} onSetProjectWorktreeEnabled={vi.fn()} onSelectExistingWorktree={vi.fn()} onSetOneOff={vi.fn()}
    onSetUseMainOnce={vi.fn()} onSelectSourceRef={vi.fn()} onSetRefreshRemote={vi.fn()} onRefreshWorkspaceSummary={refresh}
    onBranchUpdated={vi.fn()} onSnoozeClutter={vi.fn()} onPrepareDraft={vi.fn()} />));
  await show("original");
  const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  await click(".new-task-worktree-capsule__trigger");
  await click(".new-task-branch-popover__manage-btn");
  const check = (id: string) => host.querySelector<HTMLButtonElement>(`[role=checkbox][aria-label="Select feature/${id}"]`);
  const toggle = async (id: string) => act(async () => check(id)!.click());
  const button = (label: string) => [...host.querySelectorAll("button")].find(el => el.textContent === label);
  const press = async (label: string) => act(async () => button(label)!.click());
  return { host, list, cleanup, show, check, toggle, button, press, refresh };
}

describe("NewTaskWorktreeBar & NewTaskBranchPopover", () => {
  it.each([false, true])("reviews the project branch, stashes under that exact confirmation and undoes by receipt (origin %s)", async remote => {
    const source = remote ? { ...sources[3]!, name: "origin/feature/free", ref: "refs/remotes/origin/feature/free", remote } : sources[3]!;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const controller = makeController();
    const api = controller.projectCheckout("target-1");
    vi.mocked(controller.projectCheckout).mockReturnValue(api);
    const fresh = await api.review("", new AbortController().signal);
    vi.mocked(api.resume).mockResolvedValueOnce({ state: "unknown", operationId: "original-lost" });
    const dirty = { ...fresh, sourceRef: source.ref, destination: "feature/free", revision: "e".repeat(64),
      status: { ...fresh.status, dirtyFiles: 1 }, files: [{ path: "my draft.txt", status: " M" }], carryAllowed: false } as typeof fresh;
    const after = { ...fresh, revision: "c".repeat(64), status: { ...fresh.status, branch: "feature/free" } };
    vi.mocked(api.review).mockImplementation(async ref => ref ? dirty : fresh);
    vi.mocked(api.apply).mockResolvedValueOnce({ state: "complete", review: after, operationId: "first-op",
      previousBranch: "main", ok: true, conflictCode: "", stashCommit: "b".repeat(40), fetchedCommits: remote ? 1 : 0, undoApplied: false })
      .mockResolvedValueOnce({ state: "complete", review: fresh, operationId: "undo-first", previousBranch: "", ok: true,
        conflictCode: "", stashCommit: "", fetchedCommits: 0, undoApplied: true });
    const onSelect = vi.fn();
    await act(async () => root.render(<NewTaskWorktreeBar controller={controller} targetId="target-1" ownerKey="owner"
      probe={probe} sources={[...sources.slice(0, 3), source]} summary={summary} loading={false} probeNeedsRetry={false} projectWorktreeEnabled={false}
      wtOneOff={false} wtUseMainOnce={false} worktreeSourceRef="refs/heads/main" refreshWorktreeRemote={false}
      clutterSnoozed={false} disabled={false} t={t} onRetryProbe={vi.fn()} onSetProjectWorktreeEnabled={vi.fn()}
      onSelectExistingWorktree={vi.fn()} onSetOneOff={vi.fn()} onSetUseMainOnce={vi.fn()} onSelectSourceRef={onSelect}
      onSetRefreshRemote={vi.fn()} onRefreshWorkspaceSummary={vi.fn()} onBranchUpdated={vi.fn()} onSnoozeClutter={vi.fn()} />));
    await act(async () => host.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger")!.click());
    const button = (text: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.includes(text))!;
    expect(button(source.name).disabled).toBe(true);
    expect(api.acknowledgeUnknown).not.toHaveBeenCalled();
    await act(async () => button("worktreeBar.confirmCurrent").click());
    expect(api.acknowledgeUnknown).toHaveBeenCalledWith("original-lost", fresh, expect.any(AbortSignal));
    expect(api.apply).not.toHaveBeenCalled();
    await act(async () => button(source.name).click());
    expect(api.apply).not.toHaveBeenCalled();
    expect(api.review).toHaveBeenLastCalledWith(source.ref, expect.any(AbortSignal));
    expect(host.textContent).toContain("my draft.txt");
    expect(button("worktreeBar.carryAndSwitch").disabled).toBe(true);
    await act(async () => button("worktreeBar.stashAndSwitch").click());
    expect(api.apply).toHaveBeenCalledWith(dirty, { kind: "stash" }, expect.any(AbortSignal));
    expect(onSelect).toHaveBeenCalledWith("refs/heads/feature/free");
    if (remote) expect(host.textContent).toContain('worktreeBar.fetchedCommits:{"count":1}');
    else expect(host.textContent).not.toContain("worktreeBar.fetchedCommits");
    await act(async () => button("worktreeBar.undoSwitch").click());
    expect(api.apply).toHaveBeenLastCalledWith(after, { kind: "undo", operationId: "first-op" }, expect.any(AbortSignal));
    expect(onSelect).toHaveBeenLastCalledWith("refs/heads/main");
  });

  it.each(["current", "advanced", "undo", "external"] as const)(
    "refreshes the live project branch on opening and after a lost reply (%s)", async mode => {
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      roots.push(root);
      const controller = makeController();
      const api = controller.projectCheckout("target-1");
      vi.mocked(controller.projectCheckout).mockReturnValue(api);
      const initial = await api.review("", new AbortController().signal);
      const completed = { ...initial, revision: "c".repeat(64), status: { ...initial.status, branch: "feature/free" } };
      if (mode !== "external") vi.mocked(api.resume).mockResolvedValueOnce({ state: "pending", operationId: "lost" })
        .mockResolvedValueOnce({ state: "complete", review: completed, operationId: "lost", ok: true, conflictCode: "",
          previousBranch: mode === "undo" ? "" : "main", stashCommit: "", fetchedCommits: 0, undoApplied: mode === "undo" });
      vi.mocked(api.review).mockResolvedValueOnce(mode === "external" ? completed : initial).mockResolvedValueOnce(mode === "advanced"
        ? { ...completed, revision: "d".repeat(64), status: { ...completed.status, branch: "other" } } : completed);
      const select = vi.fn(), refresh = vi.fn();
      await act(async () => root.render(<NewTaskWorktreeBar controller={controller} targetId="target-1" ownerKey="owner"
        probe={probe} sources={sources} summary={summary} loading={false} probeNeedsRetry={false} projectWorktreeEnabled={false}
        wtOneOff={false} wtUseMainOnce={false} worktreeSourceRef="refs/heads/main" refreshWorktreeRemote={false}
        clutterSnoozed={false} disabled={false} t={t} onRetryProbe={vi.fn()} onSetProjectWorktreeEnabled={vi.fn()}
        onSelectExistingWorktree={vi.fn()} onSetOneOff={vi.fn()} onSetUseMainOnce={vi.fn()} onSelectSourceRef={select}
        onSetRefreshRemote={vi.fn()} onRefreshWorkspaceSummary={vi.fn()} onBranchUpdated={refresh} onSnoozeClutter={vi.fn()} />));
      await act(async () => host.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger")!.click());
      expect(select).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
      if (mode === "external") {
        expect(api.apply).not.toHaveBeenCalled();
        return;
      }
      refresh.mockClear();
      const retry = [...host.querySelectorAll("button")].find(node => node.textContent === "common.refresh")!;
      await act(async () => retry.click());
      expect(refresh).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
      expect(select).toHaveBeenCalledExactlyOnceWith(mode === "advanced" ? "refs/heads/other" : "refs/heads/feature/free");
      expect(host.textContent?.includes("worktreeBar.undoSwitch")).toBe(mode === "current");
      expect(api.apply).not.toHaveBeenCalled();
    });

  it("limits cleanup to the selected rows, reconfirms unpublished work and displays the actual outcomes", async () => {
    const f = await openCleanup([cleanupCandidate("safe"), cleanupCandidate("keep"),
      cleanupCandidate("local", { category: "caution", merged: false, unpushedCommits: 2 }),
      cleanupCandidate("dirty", { category: "caution", dirtyFiles: 1, unpushedCommits: 2 }),
      cleanupCandidate("locked", { category: "protected", locked: true })]);
    expect(f.list).toHaveBeenCalledWith(["target-1"], expect.any(AbortSignal));
    expect(f.check("safe")?.getAttribute("aria-checked")).toBe("true");
    expect(f.check("local")?.getAttribute("aria-checked")).toBe("false");
    expect(f.check("dirty")).toBeNull();
    expect(f.check("locked")).toBeNull();
    expect(f.host.textContent).toContain("/worktrees/locked");
    await f.toggle("keep");
    await f.toggle("local");
    await f.press("Clean selected (2)");
    expect(f.cleanup).not.toHaveBeenCalled();
    await f.press("Cancel");
    await f.press("Clean selected (2)");
    await f.toggle("safe");
    expect(f.button("Confirm cleanup")).toBeUndefined();
    await f.toggle("safe");
    await f.press("Clean selected (2)");
    expect(f.cleanup).not.toHaveBeenCalled();
    f.cleanup.mockImplementation(async ({ cleanupIds, allowUnpushed }) => ({
      removedCleanupIds: cleanupIds.filter(id => id === "local"), deletedBranches: [], reclaimedBytes: 0,
      recoverySnapshots: allowUnpushed ? [{ branch: "feature/local", pathDisplay: "/worktrees/local", ref: "refs/joko/recovery/test", commit: "a".repeat(40) }] : [],
      skipped: cleanupIds.includes("safe") ? [{ cleanupId: "safe", pathDisplay: "/worktrees/safe", reason: "active", message: "Another session is using this directory" }] : []
    }));
    f.list.mockRejectedValueOnce(new Error("Cannot refresh the list"));
    await f.press("Confirm cleanup");
    expect(f.cleanup.mock.calls.map(([input]) => input)).toEqual([
      { cleanupIds: ["safe"], allowUnpushed: false, deleteMergedBranches: true },
      { cleanupIds: ["local"], allowUnpushed: true, deleteMergedBranches: true }
    ]);
    expect(f.host.textContent).toContain("refs/joko/recovery/test");
    expect(f.host.textContent).toContain("Another session is using this directory");
    expect(f.host.textContent).toContain("Cleaned 1");
    expect(f.check("safe")).toBeNull();
    expect(f.refresh).toHaveBeenCalledOnce();
    await f.press("Retry");
    expect(f.check("safe")?.getAttribute("aria-checked")).toBe("true");
    expect(f.check("local")?.getAttribute("aria-checked")).toBe("false");
    expect(f.cleanup).toHaveBeenCalledTimes(2);
  });

  it("retains confirmed results after a later cleanup fails and retries only the overview", async () => {
    const f = await openCleanup([cleanupCandidate("safe"),
      cleanupCandidate("other", { category: "caution", merged: false, unpushedCommits: 1 })]);
    f.cleanup.mockResolvedValueOnce({ removedCleanupIds: ["safe"], skipped: [], deletedBranches: ["feature/safe"],
      recoverySnapshots: [], reclaimedBytes: 512 }).mockRejectedValueOnce(new Error("Connection interrupted"));
    await f.toggle("other");
    await f.press("Clean selected (2)");
    await f.press("Confirm cleanup");
    expect(f.host.querySelector('[role="status"]')?.textContent).toContain("Cleaned 1");
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain("could not be confirmed");
    expect(f.check("other")).toBeNull();
    expect(f.list).toHaveBeenCalledOnce();
    await f.press("Retry");
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.cleanup).toHaveBeenCalledTimes(2);
    expect(f.check("other")?.getAttribute("aria-checked")).toBe("false");
    expect(f.host.querySelector('[role="status"]')?.textContent).toContain("Cleaned 1");
  });

  it("explains locks, unavailable checks and active tasks without claiming uninspected files are dirty", async () => {
    const protectedRow = { category: "protected", dirtyFilesKnown: false, estimatedBytesKnown: false } as const;
    const f = await openCleanup([
      cleanupCandidate("locked", { ...protectedRow, protectedReason: "locked", locked: true }),
      cleanupCandidate("active", { ...protectedRow, protectedReason: "active-session" }),
      cleanupCandidate("unknown", { ...protectedRow, protectedReason: "check-unavailable" })
    ]);
    expect(f.host.textContent).toContain("LOCKED");
    expect(f.host.textContent).toContain("ACTIVE TASK");
    expect(f.host.textContent).toContain("CHECK UNAVAILABLE");
    expect(f.host.textContent).not.toContain("DIRTY");
    expect(f.button("Clean selected (0)")?.disabled).toBe(true);
    expect(f.cleanup).not.toHaveBeenCalled();
  });

  it("stops a multi-batch cleanup when the original project connection retires", async () => {
    const f = await openCleanup(Array.from({ length: 201 }, (_, index) => cleanupCandidate("wt" + index)));
    const first = Promise.withResolvers<Awaited<ReturnType<AppController["cleanupIdleWorktrees"]>>>();
    f.cleanup.mockReturnValueOnce(first.promise);
    await f.press("Clean selected (201)");
    expect(f.cleanup.mock.calls[0]?.[0].cleanupIds).toHaveLength(200);
    await f.show("replacement");
    expect(f.cleanup.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => first.resolve({ removedCleanupIds: [], skipped: [], deletedBranches: [], recoverySnapshots: [], reclaimedBytes: 0 }));
    expect(f.cleanup).toHaveBeenCalledOnce();
    expect(f.refresh).not.toHaveBeenCalled();
    expect(f.host.textContent).not.toContain("Cleaned");
  });

  it.each(["en", "zh-CN"] as const)("keeps at least one audit scope and fills a review-only cleanup draft in %s", async locale => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    const controller = makeController();
    const prepare = vi.fn<(prompt: string, action: "resolve" | "cleanup") => void>();
    const savePreference = vi.fn();
    const tr: Translator = (key, values) => translate(locale, key, values);
    await act(async () => root.render(<NewTaskWorktreeBar controller={controller} targetId="target-1" ownerKey="owner-1"
      probe={probe} sources={sources} summary={summary} loading={false} probeNeedsRetry={false} projectWorktreeEnabled
      wtOneOff={false} wtUseMainOnce={false} worktreeSourceRef="refs/heads/main" refreshWorktreeRemote={false}
      clutterSnoozed={false} disabled={false} t={tr} onRetryProbe={vi.fn()} onSetProjectWorktreeEnabled={savePreference}
      onSelectExistingWorktree={vi.fn()} onSetOneOff={vi.fn()} onSetUseMainOnce={vi.fn()} onSelectSourceRef={vi.fn()}
      onSetRefreshRemote={vi.fn()} onRefreshWorkspaceSummary={vi.fn()} onBranchUpdated={vi.fn()} onSnoozeClutter={vi.fn()}
      onPrepareDraft={prepare} />));
    const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
    await click(".new-task-worktree-capsule__trigger");
    await click(".new-task-branch-popover__manage-btn");
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent === tr("worktreeBar.review"))!.click());
    const scope = "fieldset [role=checkbox]";
    const choices = () => [...host.querySelectorAll<HTMLButtonElement>(scope)];
    const checked = () => choices().map(button => button.getAttribute("aria-checked"));
    expect(checked()).toEqual(["true", "true", "false"]);
    for (const index of [2, 0, 1, 2]) await act(async () => choices()[index]!.click());
    expect(checked()).toEqual(["false", "false", "true"]);
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === tr("worktreeBar.askAiToClean"))!.click());
    expect(prepare).toHaveBeenCalledOnce();
    const [prompt, action] = prepare.mock.calls[0]!;
    expect(action).toBe("cleanup");
    const required = locale === "en"
      ? ["unpushed commits", "stash", "wait for my confirmation", "active sessions", "draft pull requests", "running processes"]
      : ["未推送的提交", "Git stash 记录", "等待我确认", "活动会话", "草稿拉取请求", "运行中的进程"];
    for (const phrase of [...required, ".worktree-keep", "/worktrees/wt-running", summary.repositoryRoot!]) expect(prompt).toContain(phrase);
    expect(prompt).not.toContain(locale === "en" ? "merged local branches" : "已合并的本地分支");
    expect(prompt).not.toContain(locale === "en" ? "idle worktrees" : "闲置工作树");
    expect(host.querySelector(".new-task-branch-popover")).toBeNull();
    expect(controller.cleanupIdleWorktrees).not.toHaveBeenCalled();
    expect(controller.setWorktreeAutoCleanupPolicy).not.toHaveBeenCalled();
    expect(savePreference).not.toHaveBeenCalled();
  });

  it("isolates worktree and sparse profile preferences on literal POSIX siblings", () => {
    const paths = ["/srv/project", "/srv/project ", "/srv/project\\one", "/srv/project/one"];
    expect(paths.map(path => normalizeWorktreeProjectKey(path + "/"))).toEqual(paths);
    expect(new Set(paths.map(path => worktreePreferenceKey("owner", path))).size).toBe(paths.length);
    const keys = paths.map(path => worktreePreferenceKey("owner", path));
    const first = withWorktreePreference(DEFAULT_UI_PREFERENCES, keys[0]!, "main");
    const next = withWorktreePreference(first, keys[1]!, "immediate");
    expect(next.worktreeModeByProject).toEqual({ [keys[0]!]: "main", [keys[1]!]: "immediate" });
  });

  it("normalizes per-project keys on Windows, caps map at 200 projects, and resolves all 4 capsule modes", () => {
    expect(normalizeWorktreeProjectKey("C:\\Projects\\Joko\\")).toBe("c:/Projects/Joko");
    const key = (i: number) => worktreePreferenceKey("owner", `/repos/project-${i}`);
    let preferences = DEFAULT_UI_PREFERENCES;
    for (let i = 0; i < 205; i += 1) {
      preferences = withWorktreePreference(preferences, key(i), i % 2 === 0 ? "immediate" : "main");
    }
    expect(Object.keys(preferences.worktreeModeByProject)).toHaveLength(WORKTREE_MODE_BY_PROJECT_MAX_KEYS);
    expect(projectWorktreeOverride(preferences, key(4))).toBeUndefined();
    expect(projectWorktreeOverride(preferences, key(5))).toBe("main");
    expect(projectWorktreeOverride(preferences, key(204))).toBe("immediate");
    expect(projectWorktreeOverride(preferences, key(205))).toBeUndefined();

    expect(resolveNewTaskWorktreeMode({ projectWorktreeEnabled: false, wtOneOff: false, wtUseMainOnce: false })).toBe("main");
    expect(resolveNewTaskWorktreeMode({ projectWorktreeEnabled: true, wtOneOff: false, wtUseMainOnce: false })).toBe("new");
    expect(resolveNewTaskWorktreeMode({ projectWorktreeEnabled: true, wtOneOff: false, wtUseMainOnce: true })).toBe("main");
    expect(resolveNewTaskWorktreeMode({ projectWorktreeEnabled: false, wtOneOff: true, wtUseMainOnce: false })).toBe("oneoff");
    expect(resolveNewTaskWorktreeMode({ projectWorktreeEnabled: true, wtExistingWorktree: dirtyLinked, wtOneOff: false, wtUseMainOnce: false })).toBe("existing");
  });

  it("routes occupied branches while toggle is OFF into existing mode (or running prompt) without mutating project preference", () => {
    const enterIdle = planBranchSelection({
      source: sources[1]!, // feature/dirty (occupied, not running)
      projectWorktreeEnabled: false,
      wtOneOff: false,
      wtUseMainOnce: false,
      mainCheckout: summary.mainCheckout,
      linkedWorktrees: summary.linkedWorktrees
    });
    expect(enterIdle).toEqual({ kind: "enter-existing-worktree", worktree: dirtyLinked });

    const promptRunning = planBranchSelection({
      source: sources[2]!, // feature/running (occupied, running session)
      projectWorktreeEnabled: false,
      wtOneOff: false,
      wtUseMainOnce: false,
      mainCheckout: summary.mainCheckout,
      linkedWorktrees: summary.linkedWorktrees
    });
    expect(promptRunning).toEqual({
      kind: "prompt-running-worktree",
      worktree: runningLinked,
      sourceRef: "refs/heads/feature/running"
    });

    const cleanMain = planBranchSelection({
      source: sources[3]!, // feature/free (unoccupied)
      projectWorktreeEnabled: false,
      wtOneOff: false,
      wtUseMainOnce: false,
      mainCheckout: summary.mainCheckout,
      linkedWorktrees: summary.linkedWorktrees
    });
    expect(cleanMain).toEqual({
      kind: "checkout-main-clean",
      branch: "feature/free",
      sourceRef: "refs/heads/feature/free"
    });
  });

  it("keeps origin choices isolated only in Worktree mode and checks even the current branch in project mode", () => {
    const source = { ...sources[0]!, name: "origin/main", remote: true, ref: "refs/remotes/origin/main" };
    const plan = { source, projectWorktreeEnabled: false, wtOneOff: false, wtUseMainOnce: false,
      mainCheckout: summary.mainCheckout, linkedWorktrees: summary.linkedWorktrees };
    expect(planBranchSelection(plan)).toEqual({ kind: "checkout-main-clean", branch: "main", sourceRef: source.ref });
    expect(planBranchSelection({ ...plan, wtOneOff: true })).toEqual({ kind: "select-isolated-source", sourceRef: source.ref });
    expect(planBranchSelection({ ...plan, projectWorktreeEnabled: true })).toEqual({ kind: "select-isolated-source", sourceRef: source.ref });
  });

  it("renders DirtySourceWorktreeBanner in new mode with 1-click Enter existing worktree, and × sets wtUseMainOnce without clearing project preference", async () => {
    const onSetProjectWorktreeEnabled = vi.fn();
    const onSelectExistingWorktree = vi.fn();
    const onSetUseMainOnce = vi.fn();
    const controller = makeController();

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <NewTaskWorktreeBar
          controller={controller}
          targetId="target-1"
          ownerKey="owner-1"
          probe={probe}
          sources={sources}
          summary={summary}
          loading={false}
          probeNeedsRetry={false}
          projectWorktreeEnabled={true}
          wtExistingWorktree={undefined}
          wtOneOff={false}
          wtUseMainOnce={false}
          worktreeSourceRef="refs/heads/feature/dirty"
          refreshWorktreeRemote={false}
          clutterSnoozed={false}
          disabled={false}
          t={t}
          onRetryProbe={vi.fn()}
          onSetProjectWorktreeEnabled={onSetProjectWorktreeEnabled}
          onSelectExistingWorktree={onSelectExistingWorktree}
          onSetOneOff={vi.fn()}
          onSetUseMainOnce={onSetUseMainOnce}
          onSelectSourceRef={vi.fn()}
          onSetRefreshRemote={vi.fn()}
          onRefreshWorkspaceSummary={vi.fn()}
          onBranchUpdated={vi.fn()}
          onSnoozeClutter={vi.fn()}
          onPrepareDraft={vi.fn()}
        />
      );
    });

    expect(container.querySelector('[data-worktree-mode="new"]')).not.toBeNull();

    // Clicking × on "new" sets wtUseMainOnce=true without mutating saved project preference
    const clearBtn = container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__clear")!;
    await act(async () => clearBtn.click());
    expect(onSetUseMainOnce).toHaveBeenCalledWith(true);
    expect(onSetProjectWorktreeEnabled).not.toHaveBeenCalled();

    // Open popover -> DirtySourceWorktreeBanner renders and clicking [Enter existing worktree] enters dirtyLinked
    const trigger = container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger")!;
    await act(async () => trigger.click());

    const banner = container.querySelector('[data-testid="dirty-source-worktree-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("feature/dirty");

    const enterExistingBtn = banner!.querySelector("button")!;
    await act(async () => enterExistingBtn.click());
    expect(onSelectExistingWorktree).toHaveBeenCalledWith(dirtyLinked);
  });

  it("blocks send via checkDraftBranchBeforeStart when an existing linked worktree drifted to another branch", async () => {
    const linkedTarget = { id: "target-linked-1", revision: 2n } as unknown as TargetView;
    const drifted = await checkDraftBranchBeforeStart({
      controller: {
        resolveTargetLinkedWorktree: vi.fn(async () => ({
          target: linkedTarget,
          branch: "hotfix/drifted",
          headCommit: "e".repeat(40),
          busy: false
        }))
      },
      targetId: "target-1",
      existingWorktree: dirtyLinked,
      t
    });
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) {
      expect(drifted.actualBranch).toBe("hotfix/drifted");
      expect(drifted.errorMessage).toContain("feature/dirty");
      expect(drifted.errorMessage).toContain("hotfix/drifted");
    }

    const matched = await checkDraftBranchBeforeStart({
      controller: {
        resolveTargetLinkedWorktree: vi.fn(async () => ({
          target: linkedTarget,
          branch: "feature/dirty",
          headCommit: "b".repeat(40),
          busy: false
        }))
      },
      targetId: "target-1",
      existingWorktree: dirtyLinked,
      t
    });
    expect(matched).toEqual({
      ok: true,
      resolved: {
        target: linkedTarget,
        branch: "feature/dirty",
        headCommit: "b".repeat(40),
        busy: false
      }
    });
  });
});
