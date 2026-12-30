// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { OperationSchema, OperationState, PartnerGlanceRowSchema, type ApplyOfflineInboxIntentMutation } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AppController, ControllerState } from "./controller.js";
import { emptySnapshot, type ConnectionProfile, type ScheduleRunHistoryView, type ScheduleView, type SessionView } from "./model.js";
import { TaskInboxPage } from "./components/TaskInboxPage.js";
import { machineCacheFromSnapshot, normalizeMachineCache } from "./machine-federation.js";
import { cachedInboxSources, inboxSectionForSource, liveInboxSources, webPartnerTasks } from "./task-inbox-sources.js";
import { useOfflineTaskInbox, usePairedTaskInbox } from "./offline-task-inbox.js";

it.each(["indefinitely", "complete"] as const)("keeps an offline inbox action through another profile and replays its exact operation only on the originating device (%s)", async choice => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, write: () => Promise<void>) => write() } });
  const task = { id: "session", backendId: "backend", targetId: "target", generation: 7n, updatedAt: 100, lastUserInputAt: 90,
    archived: false, inboxSnoozeAllowed: true, attention: { unread: true, updatedAt: 125 } } as SessionView;
  const snapshot = { ...emptySnapshot(), revision: 3n, sessions: [task] };
  const origin: ConnectionProfile = { id: "connection", deviceId: "device", serverId: "server", name: "test", origin: "http://localhost" };
  const report = vi.fn(), refresh = vi.fn(async () => {});
  const transport = vi.fn(async (profile: ConnectionProfile, id: string, intent?: ApplyOfflineInboxIntentMutation) =>
    create(OperationSchema, { operationId: id, connectionId: profile.id, state: OperationState.SUCCEEDED, mutation: intent
      ? { payload: { case: "applyOfflineInboxIntent", value: intent } } : undefined }));
  const root = createRoot(document.createElement("div"));
  let view: ReturnType<typeof useOfflineTaskInbox>;
  function Probe({ controller }: { controller: AppController }) {
    view = useOfflineTaskInbox(controller, report, "Rejected");
    return null;
  }
  async function show(profile: ConnectionProfile, state: ControllerState["connectionState"]) {
    const controller = { state: { activeProfile: profile, connectionGeneration: 1, connectionState: state, snapshot, route: { kind: "taskInbox" } },
      refresh, offlineInboxOperation: transport } as unknown as AppController;
    await act(async () => root.render(<Probe controller={controller} />));
  }
  try {
    await show(origin, "connected");
    await show(origin, "offline");
    expect(view!.offline).toBe(true);
    await act(async () => view!.queue(task, choice));
    const [queued] = view!.entries;
    expect(queued).toMatchObject({ sent: false, activityAt: choice === "complete" ? 125 : 100, userInputAt: 90 });
    if (choice === "complete") expect(view!.project(task).archived).toBe(true);
    else expect(view!.project(task).snooze?.setAt).toBeDefined();
    await show({ ...origin, serverId: "another" }, "connected");
    expect(view!.entries).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
    await show(origin, "connected");
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.slice(0, 3)).toMatchObject([origin, queued!.operationId,
      { sessionId: "session", runtimeGeneration: 7n, choice: { case: choice } }]);
    expect(view!.entries).toEqual([]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    if (oldLocks) Object.defineProperty(navigator, "locks", oldLocks); else Reflect.deleteProperty(navigator, "locks");
    localStorage.clear(); vi.unstubAllGlobals();
  }
});

it.each(["complete", "reopen"] as const)("keeps a paired offline receipt on its original device when that device becomes active (%s)", async choice => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, write: () => Promise<void>) => write() } });
  const local: ConnectionProfile = { id: "local", deviceId: "local-device", serverId: "local-node", name: "Local", origin: "http://localhost" };
  const peer: ConnectionProfile = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Paired", origin: "https://peer.example" };
  const task = { id: "same-task", name: "Original task", backendId: "backend", targetId: "target", generation: 7n, state: "idle",
    updatedAt: 100, lastUserInputAt: 90, archived: false, pinned: false, taskTags: [], inboxSnoozeAllowed: true,
    ...(choice === "reopen" ? { inboxCompletion: { keepOpen: true, showCompleted: true, handledAt: 256, retentionKey: "a".repeat(64) } } : {}),
    attention: { kind: "done", unread: true, updatedAt: 125 } } as unknown as SessionView;
  const snapshot = { ...emptySnapshot(), revision: 3n, generation: 1n, sessions: [task] };
  const caches = [machineCacheFromSnapshot(local, snapshot), machineCacheFromSnapshot(peer, snapshot)];
  const restored = normalizeMachineCache(JSON.parse(JSON.stringify(caches[1])))!;
  const [original] = cachedInboxSources(peer, [restored])!;
  expect(original!.session.inboxCompletion).toEqual(task.inboxCompletion);
  const report = vi.fn(), refresh = vi.fn(async () => {});
  const submit = vi.fn(async (profile: ConnectionProfile, id: string, intent?: ApplyOfflineInboxIntentMutation) =>
    create(OperationSchema, { operationId: id, connectionId: profile.id, state: OperationState.RUNNING,
      mutation: intent && { payload: { case: "applyOfflineInboxIntent", value: intent } } }));
  const read = vi.fn(async (_profile: ConnectionProfile, id: string, _intent?: ApplyOfflineInboxIntentMutation) =>
    create(OperationSchema, { operationId: id, connectionId: peer.id, state: OperationState.SUCCEEDED,
      mutation: { payload: { case: "applyOfflineInboxIntent", value: submit.mock.calls[0]![2]! } } }));
  const root = createRoot(document.createElement("div"));
  let paired: ReturnType<typeof usePairedTaskInbox>, primary: ReturnType<typeof useOfflineTaskInbox>;
  function Probe({ controller }: { controller: AppController }) {
    primary = useOfflineTaskInbox(controller, report, "Rejected");
    paired = usePairedTaskInbox(controller, report, "Rejected");
    return null;
  }
  async function show(activeProfile: ConnectionProfile, pairedProfile = peer, presence: NonNullable<ControllerState["machinePresenceByProfile"]>[string] = "offline") {
    const profiles = [local, pairedProfile];
    const controller = { state: { activeProfile, profiles, machinePresenceByProfile: { local: "online", peer: presence, [activeProfile.id]: "current" },
      machineCaches: caches, connectionGeneration: 1, connectionState: "connected", snapshot, route: { kind: "taskInbox" } },
    refresh, offlineInboxOperation: read, remoteInboxOperation: submit } as unknown as AppController;
    await act(async () => root.render(<Probe controller={controller} />));
  }
  try {
    await show(local);
    await act(async () => paired!.queue(peer, { ...original!, session: { ...original!.session, generation: 6n } }, choice));
    expect(paired!.entries(peer)).toEqual([]);
    if (choice === "reopen") {
      const wrong = { ...original!.session, inboxCompletion: { ...task.inboxCompletion!, handledAt: 257 } };
      await act(async () => paired!.queue(peer, { ...original!, session: wrong }, choice));
      expect(paired!.entries(peer)).toEqual([]);
    }
    await act(async () => paired!.queue(peer, original!, choice));
    const [queued] = paired!.entries(peer)!;
    expect(queued).toMatchObject({ sent: false, activityAt: 125, userInputAt: 90 });
    expect(primary!.entries).toEqual([]);
    await show(local, peer, "accessDenied");
    expect(paired!.entries(peer)).toBeUndefined();
    const replacement = { ...peer, deviceId: "replacement-device" };
    await show(local, replacement, "online");
    expect(paired!.entries(replacement)).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    await show(local, peer, "online");
    expect(submit.mock.calls[0]?.slice(0, 3)).toMatchObject([peer, queued!.operationId,
      { sessionId: task.id, targetId: task.targetId, backendId: task.backendId, runtimeGeneration: 7n, choice: { case: choice } }]);
    if (choice === "reopen") expect(submit.mock.calls[0]?.[2]).toMatchObject({
      retentionKey: "a".repeat(64), choice: { case: "reopen", value: { seconds: 0n, nanos: 256_000_000 } }
    });
    expect(submit.mock.calls.filter(call => call[2] !== undefined)).toHaveLength(1);
    expect(paired!.entries(peer)).toMatchObject([{ operationId: queued!.operationId, sent: true }]);
    await show(peer);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.slice(0, 3)).toEqual([peer, queued!.operationId, undefined]);
    expect(primary!.entries).toEqual([]);
    expect(paired!.entries(local)).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    if (oldLocks) Object.defineProperty(navigator, "locks", oldLocks); else Reflect.deleteProperty(navigator, "locks");
    localStorage.clear(); vi.unstubAllGlobals();
  }
});

it("excludes active and archived collaboration Workers from live and paired inboxes, keeping ordinary Unarchive", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const activeWorker = { id: "worker-active", name: "Active Worker", backendId: "b", targetId: "t", generation: 1n, updatedAt: 10, archived: false, pinned: false, state: "idle", inboxSnoozeAllowed: true, collaborationWorker: true } as unknown as SessionView;
  const archivedWorker = { id: "worker-archived", name: "Archived Worker", backendId: "b", targetId: "t", generation: 1n, updatedAt: 20, archived: true, pinned: false, state: "archived", inboxSnoozeAllowed: false, collaborationWorker: true } as unknown as SessionView;
  const archivedOrdinary = { id: "ordinary-archived", name: "Archived Ordinary", backendId: "b", targetId: "t", generation: 1n, updatedAt: 30, archived: true, pinned: false, state: "archived", inboxSnoozeAllowed: false } as unknown as SessionView;
  const snapshot = { ...emptySnapshot(), sessions: [activeWorker, archivedWorker, archivedOrdinary] };
  const sources = liveInboxSources(snapshot);
  expect(sources.map((item) => item.session.id)).toEqual(["ordinary-archived"]);
  const peer: ConnectionProfile = { id: "peer", deviceId: "paired", serverId: "peer-node", name: "Paired", origin: "https://peer.example" };
  const cache = machineCacheFromSnapshot(peer, { ...snapshot, generation: 1n, revision: 1n });
  expect(cache.sessions.map(row => row.id)).toContain("worker-archived");
  expect(cachedInboxSources(peer, [cache])?.map(item => item.session.id)).toEqual(["ordinary-archived"]);

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onDone = vi.fn();
  try {
    await act(async () => {
      root.render(<TaskInboxPage
        snapshot={snapshot}
        editable
        offline={false}
        pendingEntries={[]}
        locale="en"
        navigationOpen
        onOpenNavigation={() => undefined}
        onSnooze={() => undefined}
        onDone={onDone}
        t={(key) => key}
      />);
    });
    const rows = Array.from(container.querySelectorAll("li"));
    const workerRow = rows.find((row) => row.textContent?.includes("Archived Worker"));
    const ordinaryRow = rows.find((row) => row.textContent?.includes("Archived Ordinary"));
    expect(workerRow).toBeUndefined();
    expect(ordinaryRow).toBeDefined();
    expect(rows.filter(row => row.textContent?.includes("session.unarchive"))).toEqual([ordinaryRow]);
    expect(ordinaryRow?.textContent).toContain("session.unarchive");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("preserves silent tasks and explicit notification overrides in the original computer cache", () => {
  const profile: ConnectionProfile = { id: "peer", deviceId: "paired", serverId: "server", name: "Original", origin: "https://peer.example" };
  const sessions: SessionView[] = (["silent", "notify", "default"] as const).map(inboxPolicy => ({
    id: inboxPolicy, name: inboxPolicy, state: "idle", backendId: "backend", targetId: "target", projectId: "project",
    generation: 1n, updatedAt: 1200, lastUserInputAt: 1100, pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
    taskActivity: { runId: "new", inboxPolicy, completionNotification: "none", completedReplySummary: "Private summary" },
    inboxSnoozeAllowed: true, inboxAutoRunHoldUntil: 2000, inboxCompletion: { keepOpen: true, showCompleted: false,
      handledAt: inboxPolicy === "silent" ? 1300 : undefined, retentionKey: "a".repeat(64) }
  }));
  const snapshot = { ...emptySnapshot(), generation: 1n, revision: 3n, sessions,
    targets: [{ id: "project", projectNotificationsMuted: true, name: "Muted" } as import("./model.js").TargetView] };
  const cache = machineCacheFromSnapshot(profile, snapshot);
  expect(JSON.stringify(cache)).not.toContain("Private summary");
  const restored = normalizeMachineCache(JSON.parse(JSON.stringify(cache)))!;
  for (const sources of [liveInboxSources(snapshot), cachedInboxSources(profile, [restored])!]) {
    expect(Object.fromEntries(sources.map(source => [source.session.id, inboxSectionForSource(source, 1500)])))
      .toStrictEqual({ silent: undefined, notify: "inbox", default: undefined });
  }
  expect(normalizeMachineCache({ ...cache, sessions: [{ ...cache.sessions[0],
    inbox: { ...cache.sessions[0]!.inbox, inboxPolicy: "invented" } }] })).toBeUndefined();
});

it("retires the original error on its deadline live and after a cold reload without losing the acknowledgement time", async () => {
  const profile: ConnectionProfile = { id: "peer", deviceId: "paired", serverId: "server", name: "Original", origin: "https://peer.example" };
  const cursor = { opaqueToken: "source", sequence: 1n, generation: 1n };
  const task: SessionView = { id: "task", name: "Pinned", backendId: "backend", targetId: "target", generation: 1n,
    state: "idle", updatedAt: 1000, pinned: true, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
    inboxSnoozeAllowed: true, attention: { kind: "error", unread: true, updatedAt: 1900, errorExpiresAt: 2000,
      subjectCursor: cursor, attentionCursor: { ...cursor, sequence: 2n }, readThroughCursor: cursor } };
  const snapshot = { ...emptySnapshot(), revision: 3n, generation: 1n, sessions: [task] };
  const cache = machineCacheFromSnapshot(profile, snapshot);
  const restored = normalizeMachineCache(JSON.parse(JSON.stringify(cache)))!;
  for (const [source] of [liveInboxSources(snapshot), cachedInboxSources(profile, [restored])!]) {
    expect(inboxSectionForSource(source!, 1999)).toBe("inbox");
    expect(inboxSectionForSource(source!, 2000)).toBeUndefined();
    expect(source!.unreadActivityAt).toBe(1900);
  }
  expect(task.attention?.unread).toBe(true);
  expect(normalizeMachineCache({ ...cache, sessions: [{ ...cache.sessions[0], errorExpiresAt: -1 }] })).toBeUndefined();
  const [waiting] = liveInboxSources({ ...snapshot, sessions: [{ ...task, state: "waiting" }] });
  expect(inboxSectionForSource(waiting!, 2000)).toBe("inbox");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: 1999 });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const onDone = vi.fn();
  try {
    await act(async () => root.render(<TaskInboxPage snapshot={snapshot} editable offline={false}
      pendingEntries={[]} locale="en" navigationOpen onOpenNavigation={() => undefined} onSnooze={() => undefined}
      onDone={onDone} t={key => key} />));
    expect(container.querySelector("li")?.textContent).toContain(task.name);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(container.querySelector("li")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("keeps schedule notices separate from the acknowledgement time through an offline reload", () => {
  const profile: ConnectionProfile = { id: "peer", deviceId: "paired", serverId: "server", name: "Original", origin: "https://peer.example" };
  const sessions: SessionView[] = ["stopped", "recovered", "quiet", "dismissed", "failed", "interrupted", "done", "other"].map(id => ({
    id, name: id, state: "idle", backendId: "backend", targetId: "target", generation: 1n, updatedAt: 900,
    projectId: id === "failed" || id === "interrupted" ? "muted" : undefined, pinned: true, archived: false,
    permissionMode: "ask", planMode: false, fastMode: false, inboxSnoozeAllowed: true
  }));
  const run = (sessionId: string, state: ScheduleRunHistoryView["state"], at = 1000): ScheduleRunHistoryView => ({
    sessionId, state, id: String(at), runId: String(at), scheduledAt: at, triggeredAt: at, finishedAt: at + 10,
    resultText: "Private schedule output", zeroCost: true, costAttribution: "zero"
  });
  const schedule = (...history: ScheduleRunHistoryView[]): ScheduleView => ({
    id: history[0]!.sessionId, name: "Check", history, enabled: false, targetId: "target", backendId: "backend",
    source: "user", sessionMode: "fresh", kind: "manual", expression: "", timezone: "UTC", inputText: "Check",
    executionMode: "agent", permissionMode: "ask", planMode: false, useWorktree: false, refreshWorktreeRemote: false,
    extraDirectoryIds: [], silentWhenIdle: false, notifyDesktop: false, overlapPolicy: "skip", misfirePolicy: "skip", unreadRunCount: 1
  });
  const snapshot = { ...emptySnapshot(), generation: 1n, revision: 3n, sessions,
    targets: [{ id: "muted", projectNotificationsMuted: true, name: "Muted" } as import("./model.js").TargetView],
    schedules: [
      schedule(run("stopped", "aborted")), schedule(run("recovered", "failed"), { ...run("recovered", "completed", 1100), readAt: 1200 }),
      schedule({ ...run("quiet", "failed"), preRun: { decision: "block", status: "failed", transientQuiet: true,
        durationMs: 1, stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } }),
      schedule({ ...run("dismissed", "failed"), failureDismissedAt: 1100 }), schedule(run("failed", "failed")),
      schedule(run("interrupted", "interrupted")), schedule(run("done", "completed")),
      { ...schedule(run("other", "failed")), sessionId: "stopped", sessionMode: "bound" as const }
    ] };
  const cache = machineCacheFromSnapshot(profile, snapshot);
  expect(JSON.stringify(cache)).not.toContain("Private schedule output");
  const restored = normalizeMachineCache(JSON.parse(JSON.stringify(cache)))!;
  for (const sources of [liveInboxSources(snapshot), cachedInboxSources(profile, [restored])!]) {
    expect(sources.map(source => source.unreadActivityAt)).toEqual(sessions.map(() => 1010));
    expect(sources.filter(source => source.unread).map(source => source.session.id).sort()).toEqual(["done", "failed", "interrupted"]);
    expect(sources.filter(source => source.awaiting).map(source => source.session.id).sort()).toEqual(["failed", "interrupted"]);
    expect(sources.filter(source => inboxSectionForSource(source, 1500) === "inbox").map(source => source.session.id).sort())
      .toEqual(["done", "failed", "interrupted"]);
  }
  const rows = sessions.map(session => create(PartnerGlanceRowSchema, {
    sessionId: session.id, targetId: session.targetId, generation: session.generation, online: true
  }));
  const { inbox } = webPartnerTasks(rows, snapshot, 1500).grouped;
  expect(inbox.filter(item => item.unread).map(item => item.row.sessionId)).toEqual(["done"]);
  expect(inbox.filter(item => !item.unread).map(item => item.row.sessionId)).toEqual(["failed", "interrupted"]);
  expect(normalizeMachineCache({ ...cache, sessions: [{ ...cache.sessions[0],
    inbox: { ...cache.sessions[0]!.inbox, scheduleNotice: "invented" } }] })).toBeUndefined();
});

it("binds a cached timed follow-up to the original device and retires only its temporary grouping", () => {
  const profile: ConnectionProfile = { id: "peer", deviceId: "paired", serverId: "server", name: "Original", origin: "https://peer.example" };
  const task: SessionView = { id: "task", name: "Bound", backendId: "backend", targetId: "target", generation: 1n,
    state: "idle", updatedAt: 1_000, pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
    inboxSnoozeAllowed: true, inboxAutoRunHoldUntil: 61_000 };
  const cache = machineCacheFromSnapshot(profile, { ...emptySnapshot(), revision: 3n, generation: 1n, sessions: [task] });
  const restored = normalizeMachineCache(JSON.parse(JSON.stringify(cache)))!;
  expect(cachedInboxSources({ ...profile, deviceId: "replacement" }, [restored])).toBeUndefined();
  const [original] = cachedInboxSources(profile, [restored])!;
  expect(inboxSectionForSource(original!, 60_999)).toBe("working");
  expect(inboxSectionForSource({ ...original!, awaiting: true }, 60_999)).toBe("inbox");
  expect(inboxSectionForSource(original!, 61_000)).toBe("inbox");
  expect(normalizeMachineCache({ ...cache, sessions: [{ ...cache.sessions[0],
    inbox: { ...cache.sessions[0]!.inbox, inboxAutoRunHoldUntil: "invalid" } }] })).toBeUndefined();
});
