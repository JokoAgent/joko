// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import {
  WORKTREE_ENABLED_BY_PROJECT_MAX_KEYS,
  normalizeWorktreeProjectKey,
  sparseProfileProjectKey,
  resolveProjectWorktreeEnabled,
  withProjectWorktreeEnabled
} from "../local-state.js";
import type {
  LinkedWorktreeSummaryView,
  TargetWorktreeProbeView,
  TargetWorktreeWorkspaceSummaryView,
  TargetView,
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
    checkoutTargetBranch: vi.fn(async () => ({
      ok: true,
      conflictCode: "",
      previousBranch: "main",
      stashCommit: "",
      message: ""
    })),
    undoTargetBranchCheckout: vi.fn(async () => ({
      ok: true,
      conflictCode: "",
      message: ""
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

describe("NewTaskWorktreeBar & NewTaskBranchPopover", () => {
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
    expect(new Set(paths.map(path => sparseProfileProjectKey("owner", path))).size).toBe(paths.length);
    const map = withProjectWorktreeEnabled(withProjectWorktreeEnabled({}, paths[0]!, false), paths[1]!, true);
    expect(map).toEqual({ "/srv/project": false, "/srv/project ": true });
  });

  it("normalizes per-project keys on Windows, caps map at 200 projects, and resolves all 4 capsule modes", () => {
    expect(normalizeWorktreeProjectKey("C:\\Projects\\Joko\\")).toBe("c:/Projects/Joko");
    let map: Readonly<Record<string, boolean>> = {};
    for (let i = 0; i < 205; i += 1) {
      map = withProjectWorktreeEnabled(map, `/repos/project-${i}`, i % 2 === 0);
    }
    expect(Object.keys(map)).toHaveLength(WORKTREE_ENABLED_BY_PROJECT_MAX_KEYS);
    expect(resolveProjectWorktreeEnabled({ newSessionWorktreeEnabled: true, worktreeEnabledByProject: map }, "/repos/project-204")).toBe(true);
    expect(resolveProjectWorktreeEnabled({ newSessionWorktreeEnabled: true, worktreeEnabledByProject: map }, "/repos/unknown")).toBe(true);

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
