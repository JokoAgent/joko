// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import {
  emptySnapshot,
  type ConnectionProfile,
  type MachineCacheView,
  type ScheduleRunHistoryView,
  type ScheduleView,
  type TargetView
} from "../model.js";
import { filterScheduleHistoryRuns, foldSkippedHistoryEntries, groupScheduleHistoryRuns } from "./schedule-history-grouping.js";
import {
  buildDuplicateScheduleDraft,
  buildScheduleHealthSparkbar,
  filterSchedulesBySearch,
  resolveEffectiveScheduleScope,
  SCHEDULE_SCOPE_ALL,
  SCHEDULE_SCOPE_KEY,
  selectAggregatedScheduleBuckets
} from "./scheduler-multi-device.js";
import { SchedulesRoute } from "./SchedulesPage.js";
import { SessionScheduleNotice } from "./SessionScheduleNotice.js";
import type { Translator } from "./types.js";

const roots: Root[] = [];

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
});

const t: Translator = (key, values) => values ? `${key}:${JSON.stringify(values)}` : key;

const localProfile: ConnectionProfile = { id: "local", serverId: "node-local", deviceId: "dev-local", name: "Local Mac", origin: "http://127.0.0.1:4319" };
const remoteOnline: ConnectionProfile = { id: "remote-a", serverId: "node-a", deviceId: "dev-a", name: "Build Server", origin: "https://a.example" };
const remoteOffline: ConnectionProfile = { id: "remote-b", serverId: "node-b", deviceId: "dev-b", name: "Lab Box", origin: "https://b.example" };
const remoteRevoked: ConnectionProfile = { id: "remote-revoked", serverId: "node-rev", deviceId: "dev-rev", name: "Revoked Box", origin: "https://rev.example" };

function target(id: string, name: string, backendId = "backend-1"): TargetView {
  return {
    id, revision: 1n, backendId, name, workspaceId: `ws-${id}`, workspaceName: name,
    trusted: true, pinned: false, archived: false
  };
}

function schedule(id: string, name: string, patch: Partial<ScheduleView> = {}): ScheduleView {
  return {
    id, name, source: "user", backendId: "backend-1", targetId: "target-1",
    sessionMode: "fresh", enabled: true, kind: "cron", expression: "0 9 * * *", timezone: "UTC",
    inputText: `Run ${name}`, executionMode: "agent", permissionMode: "ask", planMode: false,
    useWorktree: false, refreshWorktreeRemote: false, extraDirectoryIds: [], silentWhenIdle: false,
    notifyDesktop: true, overlapPolicy: "queue", misfirePolicy: "runOnce", unreadRunCount: 0, history: [],
    ...patch
  };
}

function run(id: string, state: ScheduleRunHistoryView["state"], triggeredAt = 1_000): ScheduleRunHistoryView {
  return {
    id, runId: `run-${id}`, sessionId: "", state, scheduledAt: triggeredAt, triggeredAt,
    finishedAt: triggeredAt + 50, durationMs: 50, zeroCost: true, costAttribution: "zero"
  };
}

describe("multi-device scheduler logic", () => {
  it("excludes revoked and identity-mismatched nodes from aggregation even when caches exist", () => {
    const activeSnap = { ...emptySnapshot(), targets: [target("target-1", "App")], schedules: [schedule("s-local", "Local job")] };
    const remoteSnap = { ...emptySnapshot(), targets: [target("target-r", "Remote App")], schedules: [schedule("s-remote", "Remote job", { targetId: "target-r" })] };
    const offlineCache: MachineCacheView = {
      profileId: remoteOffline.id, serverId: remoteOffline.serverId, name: remoteOffline.name, origin: remoteOffline.origin, updatedAt: 500, sessions: [],
      schedules: [{
        id: "s-cached", name: "Cached nightly", targetId: "target-c", targetName: "Lab Repo", source: "user", backendId: "backend-1",
        sessionMode: "fresh", enabled: true, kind: "cron", expression: "0 2 * * *", timezone: "UTC", inputText: "Audit lab",
        executionMode: "agent", permissionMode: "ask", planMode: false, silentWhenIdle: false, notifyDesktop: true,
        overlapPolicy: "queue", misfirePolicy: "runOnce", unreadRunCount: 0
      }]
    };
    const revokedCache: MachineCacheView = { ...offlineCache, profileId: remoteRevoked.id, serverId: remoteRevoked.serverId, name: remoteRevoked.name };

    const buckets = selectAggregatedScheduleBuckets({
      profiles: [remoteOffline, remoteRevoked, remoteOnline, localProfile],
      activeProfile: localProfile,
      activeConnected: true,
      activeSnapshot: activeSnap,
      remoteSnapshots: { [remoteOnline.id]: { profile: remoteOnline, epoch: 1, snapshot: remoteSnap } },
      machineCaches: [offlineCache, revokedCache],
      presenceByProfile: {
        [localProfile.id]: "current",
        [remoteOnline.id]: "online",
        [remoteOffline.id]: "offline",
        [remoteRevoked.id]: "accessDenied"
      }
    });

    expect(buckets.map((bucket) => [bucket.profile.id, bucket.status, bucket.schedules.map((s) => s.id)])).toEqual([
      ["local", "online", ["s-local"]],
      ["remote-a", "online", ["s-remote"]],
      ["remote-b", "offline", ["s-cached"]]
    ]);
  });

  it("keeps un-scoped ?focus= links on the active node and falls back when a remembered device is revoked", () => {
    const presence = {
      [localProfile.id]: "current" as const,
      [remoteOnline.id]: "online" as const,
      [remoteRevoked.id]: "accessDenied" as const
    };
    expect(resolveEffectiveScheduleScope({
      route: { kind: "schedules", scheduleId: "local-task" },
      profiles: [localProfile, remoteOnline],
      activeProfile: localProfile,
      presenceByProfile: presence,
      persistedScope: SCHEDULE_SCOPE_ALL
    })).toEqual({ kind: "single", profileId: "local", serverId: "node-local" });

    expect(resolveEffectiveScheduleScope({
      route: { kind: "schedules" },
      profiles: [localProfile, remoteRevoked],
      activeProfile: localProfile,
      presenceByProfile: presence,
      persistedScope: remoteRevoked.id
    })).toEqual({ kind: "single", profileId: "local", serverId: "node-local" });

    expect(resolveEffectiveScheduleScope({
      route: { kind: "schedules" },
      profiles: [localProfile, remoteOnline],
      activeProfile: localProfile,
      presenceByProfile: presence,
      persistedScope: SCHEDULE_SCOPE_ALL
    })).toEqual({ kind: "all" });
  });

  it("strips machine-bound fields when duplicating a schedule across devices", () => {
    const source = schedule("s-1", "Nightly PR check", {
      sessionMode: "bound",
      sessionId: "session-src",
      extraDirectoryIds: ["extra-1"],
      useWorktree: true,
      worktreeSourceRef: "main",
      refreshWorktreeRemote: true,
      preRunHook: { command: "node check.mjs", filePath: "/repo/.joko/check.mjs" },
      followPullRequest: { url: "https://github.com/org/repo/pull/1", change: "any" },
      taskModelGroupId: "group-1"
    });
    const destTarget = target("target-dest", "Dest Repo", "backend-dest");
    const draft = buildDuplicateScheduleDraft({
      source,
      targetTargets: [destTarget],
      targetSessions: [],
      targetModels: [],
      targetBackends: [],
      sameDevice: false,
      copyName: "Nightly PR check (copy)"
    });
    expect(draft).toMatchObject({
      name: "Nightly PR check (copy)",
      targetId: "target-dest",
      backendId: "backend-dest",
      sessionMode: "fresh",
      sessionId: "",
      extraDirectoryIds: [],
      useWorktree: false,
      refreshWorktreeRemote: false
    });
    expect(draft.original).toBeUndefined();
    expect(draft.worktreeSourceRef).toBeUndefined();
    expect(draft.preRunHook).toBeUndefined();
    expect(draft.followPullRequest).toBeUndefined();
    expect(draft.taskModelGroupId).toBeUndefined();
  });

  it("filters history runs, folds consecutive skipped runs, builds a 10-run sparkbar, and searches schedules", () => {
    const history = [
      run("r1", "completed", 500),
      run("r2", "skipped", 400),
      run("r3", "skipped", 300),
      run("r4", "failed", 200),
      run("r5", "skipped", 100)
    ];
    expect(filterScheduleHistoryRuns(history, "actionable").map((r) => r.id)).toEqual(["r1", "r4"]);
    expect(filterScheduleHistoryRuns(history, "failed").map((r) => r.id)).toEqual(["r4"]);
    const folded = foldSkippedHistoryEntries(groupScheduleHistoryRuns(history, false));
    expect(folded.map((entry) => entry.kind)).toEqual(["run", "skippedCluster", "run", "run"]);
    expect(buildScheduleHealthSparkbar(history, 3).map((bar) => bar.id)).toEqual(["r3", "r2", "r1"]);

    const targets = [target("t1", "Alpha Repo"), target("t2", "Beta Repo")];
    const items = [schedule("a", "Deploy", { targetId: "t1" }), schedule("b", "Cleanup", { targetId: "t2" })];
    expect(filterSchedulesBySearch(items, "alpha", targets).map((s) => s.id)).toEqual(["a"]);
  });
});

describe("MultiDeviceSchedulesPage & deep links", () => {
  it("renders all-devices view with offline controls, run history, partial mark-all-read and refreshed remote deletion warnings", async () => {
    window.localStorage.setItem(SCHEDULE_SCOPE_KEY, SCHEDULE_SCOPE_ALL);
    const localSched = schedule("s-local", "Local Digest", {
      unreadRunCount: 1,
      history: [run("h1", "completed", 300), run("h2", "skipped", 200), run("h3", "skipped", 100)]
    });
    const remoteSched = schedule("s-remote", "Remote Build", { targetId: "target-r", unreadRunCount: 1 });
    const offlineCache: MachineCacheView = {
      profileId: remoteOffline.id, serverId: remoteOffline.serverId, name: remoteOffline.name, origin: remoteOffline.origin, updatedAt: 100, sessions: [],
      schedules: [{
        id: "s-offline", name: "Offline Backup", targetId: "target-o", targetName: "Lab Repo", source: "user", backendId: "backend-1",
        sessionMode: "fresh", enabled: true, kind: "manual", expression: "", timezone: "UTC", inputText: "Backup",
        executionMode: "agent", permissionMode: "ask", planMode: false, silentWhenIdle: false, notifyDesktop: true,
        overlapPolicy: "queue", misfirePolicy: "runOnce", unreadRunCount: 0
      }]
    };
    let merging = false;
    const remoteReview = {
      preview: vi.fn(async () => ({ generatedSessionIds: ["original"], inflightCount: 0,
        worktreeRemoval: { clean: 0, dirty: 1, gitOperationCount: merging ? 1 : 0, unknown: 0 } })),
      remove: vi.fn(async () => ({ scheduleId: remoteSched.id, disposition: "delete", generatedSessionIds: ["original"],
        completedSessionIds: ["original"], failures: [], inflightCount: 0 }))
    };
    const prepareLocal = vi.fn(async () => ({ clean: 0, dirty: 0, unknown: 0 }));
    const markAllLocal = vi.fn(async () => 1);
    const markAllRemote = vi.fn(async () => { throw new Error("remote failed"); });
    const refreshMachines = vi.fn(async () => undefined);
    const controller = {
      state: {
        ready: true,
        connectionState: "connected",
        connectionGeneration: 1,
        activeProfile: localProfile,
        profiles: [localProfile, remoteOnline, remoteOffline, remoteRevoked],
        machineCaches: [offlineCache],
        machinePresenceByProfile: {
          [localProfile.id]: "current",
          [remoteOnline.id]: "online",
          [remoteOffline.id]: "offline",
          [remoteRevoked.id]: "accessDenied"
        },
        remoteMachineSnapshots: {
          [remoteOnline.id]: {
            profile: remoteOnline,
            epoch: 1,
            snapshot: { ...emptySnapshot(), targets: [target("target-r", "CI Repo")], schedules: [remoteSched],
              workspaces: [{ id: "ws-target-r", targetId: "target-r", name: "CI Repo", kind: "userProject", trusted: true }] }
          }
        },
        snapshot: { ...emptySnapshot(), targets: [target("target-1", "App")], schedules: [localSched] },
        preferences: DEFAULT_UI_PREFERENCES,
        effectiveLocale: "en",
        route: { kind: "schedules" as const },
        discoveredNodes: [],
        discoveryState: "idle" as const,
        managedOrchestratorStatus: undefined,
        automaticConnectionAvailable: false,
        systemLocale: "en" as const,
        extensionNotifications: []
      },
      navigate: vi.fn(),
      refresh: vi.fn(async () => undefined),
      refreshMachines,
      openMachineSchedules: vi.fn(async () => undefined),
      openMachineSession: vi.fn(async () => undefined),
      getSchedulerRuntime: vi.fn(async () => ({ instanceId: "i1", inFlight: 0, slotsInUse: 0, maxConcurrentRuns: 4, runs: [], waiting: [] })),
      listScheduleRunHistory: vi.fn(async () => ({ history: localSched.history, totalSize: 3 })),
      markAllScheduleRunsRead: markAllLocal,
      multiDeviceSchedules: {
        runSchedule: vi.fn(async () => undefined),
        setScheduleEnabled: vi.fn(async () => undefined),
        saveSchedule: vi.fn(async () => undefined),
        beginRemoteDeletion: vi.fn(() => remoteReview),
        markScheduleRunRead: vi.fn(async () => undefined),
        markScheduleRunsRead: vi.fn(async () => 0),
        markAllScheduleRunsRead: markAllRemote,
        acknowledgeSessionAttention: vi.fn(async () => undefined),
        acknowledgeSessionError: vi.fn(async () => undefined),
        deleteScheduleRun: vi.fn(async () => undefined),
        restartScheduleRun: vi.fn(async () => undefined),
        listScheduleRunHistory: vi.fn(async () => ({ history: [], totalSize: 0 })),
        getSchedulerRuntime: vi.fn(async () => ({ instanceId: "i2", inFlight: 0, slotsInUse: 0, maxConcurrentRuns: 4, runs: [], waiting: [] })),
        promoteScheduleToProject: vi.fn(async () => undefined),
        cloneProjectScheduleToUser: vi.fn(async () => undefined),
        removeProjectSchedule: vi.fn(async () => undefined),
        listPendingProjectAutomations: vi.fn(async () => ["target-r"]),
        reviewProjectAutomations: vi.fn(async () => ({
          serverId: remoteOnline.serverId, connectionId: remoteOnline.id, targetId: "target-r",
          state: "pending", configHash: "file", reviewToken: "remote-review", entries: [], removedNames: ["Retired"],
          activeNames: ["Retired"], hasApproval: true
        })),
        reconcileProjectAutomations: vi.fn(async () => undefined),
        probeTargetWorktree: vi.fn(async () => ({ eligibility: "notGitRepository" as const, canRefreshRemote: false })),
        listTargetWorktreeSources: vi.fn(async () => []),
        refreshProfile: vi.fn(async () => undefined)
      }
    } as unknown as AppController;

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const pendingActions: Promise<void>[] = [];
    await act(async () => root.render(
      <SchedulesRoute
        controller={controller}
        route={{ kind: "schedules" }}
        t={t}
        runAction={(_key, action) => { pendingActions.push(Promise.resolve(action())); }}
        onOpenNavigation={vi.fn()}
        prepareSessionRemoval={prepareLocal}
      />
    ));

    // Renders online + offline device sections, excludes revoked device.
    expect(container.querySelector('[data-device-id="local"]')).not.toBeNull();
    expect(container.querySelector('[data-device-id="remote-a"]')).not.toBeNull();
    expect(container.querySelector('[data-device-id="remote-b"]')).not.toBeNull();
    expect(container.querySelector('[data-device-id="remote-revoked"]')).toBeNull();

    // Sparkbar & folded skipped cluster rendered for local schedule.
    expect(container.querySelectorAll(".schedule-sparkbar__bar")).toHaveLength(3);
    expect(container.querySelector(".schedule-history-skipped-cluster")).not.toBeNull();

    const review = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("scheduler.reviewFiles"))!;
    await act(async () => review.click());
    expect(controller.multiDeviceSchedules!.reviewProjectAutomations).toHaveBeenCalledWith("remote-a", "target-r", expect.anything());
    const approve = [...document.querySelectorAll("button")].find(button => button.textContent === "scheduler.reviewApprove")!;
    await act(async () => approve.click());
    expect(controller.multiDeviceSchedules!.reconcileProjectAutomations).toHaveBeenCalledWith("remote-a", "target-r",
      expect.objectContaining({ preview: expect.objectContaining({ reviewToken: "remote-review" }) }));

    // Multi-device mark-all-read warns on partial device failure.
    const markAllButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("scheduler.markAllRunsRead"))!;
    await act(async () => { markAllButton.click(); await Promise.all(pendingActions.splice(0)); });
    expect(markAllLocal).toHaveBeenCalledTimes(1);
    expect(markAllRemote).toHaveBeenCalledWith("remote-a");
    expect(container.querySelector(".schedule-project-notice.is-warning")?.textContent).toContain("scheduler.markAllDevicesReadPartial");

    const row = container.querySelector<HTMLElement>("#schedule-row-remote-a-s-remote")!;
    await act(async () => row.querySelector("summary")!.click());
    await act(async () => [...row.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(button => button.textContent === "common.delete")!.click());
    expect(controller.multiDeviceSchedules!.beginRemoteDeletion).toHaveBeenCalledExactlyOnceWith(
      controller.state.remoteMachineSnapshots![remoteOnline.id], remoteSched);
    const dialog = container.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await act(async () => [...dialog.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find(button => button.textContent?.includes("scheduler.deleteOptionDelete"))!.click());
    expect(dialog.textContent).toContain("session.deleteDirtyWorktreeWarning");
    const confirm = () => act(async () => [...dialog.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent === "scheduler.deleteConfirmWithTasks")!.click());
    merging = true;
    await confirm();
    expect(dialog.textContent).toContain("session.deleteGitOperationWarning");
    expect(remoteReview.remove).not.toHaveBeenCalled();
    await confirm();
    expect(remoteReview.remove).toHaveBeenCalledExactlyOnceWith("delete");
    expect(remoteReview.preview).toHaveBeenCalledTimes(3);
    expect(prepareLocal).not.toHaveBeenCalled();

    // Selecting offline cached schedule shows read-only banner, disables Run/Edit, keeps Duplicate enabled.
    const offlineRowButton = container.querySelector<HTMLButtonElement>("#schedule-row-remote-b-s-offline .schedule-master__row-main")!;
    await act(async () => { offlineRowButton.click(); });
    expect(container.querySelector(".schedule-offline-banner")).not.toBeNull();
    const detailActions = container.querySelector(".schedule-detail__actions")!;
    const runBtn = [...detailActions.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("scheduler.runNow"))!;
    const dupBtn = [...detailActions.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("scheduler.duplicate"))!;
    expect(runBtn.disabled).toBe(true);
    expect(dupBtn.disabled).toBe(false);
  });

  it("includes profileId and serverId in SessionScheduleNotice deep link hash", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const failedRun = { ...run("fail-1", "failed", 10), sessionId: "sess-1", error: "Boom" };
    await act(async () => root.render(
      <SessionScheduleNotice
        ownerId="node-a"
        profileId="remote-a"
        serverId="node-a"
        sessionId="sess-1"
        schedules={[schedule("sched-1", "Build", { history: [failedRun] })]}
        markRead={vi.fn(async () => undefined)}
        t={t}
      />
    ));
    const historyBtn = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === "scheduler.history")!;
    await act(async () => { historyBtn.click(); });
    expect(window.location.hash).toBe("#/schedules?focus=sched-1&profile=remote-a&server=node-a");
  });
});
