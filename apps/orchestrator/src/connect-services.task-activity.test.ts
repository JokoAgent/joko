import { createClient, createRouterTransport, Code } from "@connectrpc/connect";
import { followTaskActivity, type TaskActivityPort } from "@joko/connection-transport";
import { TaskActivityService, type TaskActivityState } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrchestratorApplication } from "./application.js";
import { ConnectionManager } from "./connection-manager.js";
import { createConnectServices } from "./connect-services.js";
import { TaskActivityRegistry } from "./task-activity.js";
import { observeCollaborationLeadActivity } from "./collaboration-lead-activity.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture() {
  const store = new OperationalStore(":memory:", { now: () => 1_000 }); cleanup.push(() => store.close());
  store.upsertBackend({ id: "backend", displayName: "Backend", version: "1", health: "healthy", adapterKind: "fixture", instanceGeneration: 1,
    installationState: "installed", authenticationState: "not_required", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "backend", displayName: "Workspace", workspaceRoot: process.cwd(), managed: false, trusted: true });
  for (const id of ["task-a", "task-b"]) store.createSession({ id, backendId: "backend", targetId: "target", title: id,
    binding: { opaqueRef: `native/${id}`, generation: 1 }, pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  const connections = new ConnectionManager(store, { now: () => 1_000, maxPairingRequests: 100 });
  const application = { config: { publicOrigin: "http://127.0.0.1:4318" }, store, connections,
    artifacts: {}, blobTransfers: {}, artifactRepository: {}, workspaces: {}, sessionHost: {}, scheduler: {}, adapters: [], browserActivity: [], close: async () => {} } as unknown as OrchestratorApplication;
  const client = (shutdown?: AbortSignal) => createClient(TaskActivityService, createRouterTransport(router =>
    router.service(TaskActivityService, createConnectServices(application, shutdown).taskActivity)));
  const pair = (id: string, kind: "desktop" | "mobile" | "web" = "web") => {
    const challenge = connections.issuePairing(id, { id, defaultName: id, kind });
    return connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: id });
  };
  const watch = (who: ReturnType<typeof pair>, ids: string[], api = client()) => {
    const abort = new AbortController(), states: TaskActivityState[] = [], errors: unknown[] = [];
    let done = false;
    const running = (async () => {
      try { for await (const response of api.watchTaskActivity({ viewedSessionIds: ids }, { signal: abort.signal, headers: { authorization: `Bearer ${who.authKey}` } })) {
        if (response.state) states.push(response.state);
      } } catch (error) { if (!abort.signal.aborted) errors.push(error); }
      finally { done = true; }
    })();
    const close = async () => { abort.abort(); await running; }; cleanup.push(close);
    return { states, errors, close, get last() { return states.at(-1); }, get done() { return done; } };
  };
  return { store, connections, client, pair, watch };
}

describe("authenticated task-page activity", () => {
  it("carries the worktree invalidation across reconnects without changing task views or publishing project choices", async () => {
    const f = fixture(), owner = f.pair("desktop", "desktop"), registry = f.connections.taskActivity;
    const observer = f.watch(owner, []);
    await vi.waitFor(() => expect(observer.last?.worktreePreferencesRevision).toBe(0n));
    registry.worktreePreferencesChanged();
    await vi.waitFor(() => expect(observer.last?.worktreePreferencesRevision).toBe(1n));
    const change = observer.last!;
    expect(change.activeDevices).toEqual([]);
    registry.storageSettingsChanged();
    await vi.waitFor(() => expect(observer.last!.revision).toBeGreaterThan(change.revision));
    expect(observer.last!.worktreePreferencesRevision).toBe(1n);
    await observer.close();
    registry.worktreePreferencesChanged();
    const reopened = f.watch(owner, []);
    await vi.waitFor(() => expect(reopened.last?.worktreePreferencesRevision).toBe(2n));
    expect(reopened.last?.generation).toBe(change.generation);
    expect(reopened.last?.activeDevices).toEqual([]);
  });

  it("keeps the original phone viewing its task across a delayed draft protection change", async () => {
    const f = fixture(), phone = f.pair("phone", "mobile"), api = f.client(), registry = f.connections.taskActivity;
    const abort = new AbortController();
    let refresh!: () => void, finish!: (value: string[]) => void, admit!: () => void;
    const incoming = new Promise<void>(resolve => { admit = resolve; });
    const read = vi.fn(async () => ["task-a"]);
    const watching = () => registry.hasConnectionTaskView("task-a", phone.connection);
    let hold = false;
    const opened: AbortSignal[] = [];
    const port: TaskActivityPort = {
      revoke: vi.fn(),
      archiveDrafts: { read, subscribe(handler) { refresh = handler; return () => {}; } },
      async *watch(ids, signal, archiveProtection) {
        opened.push(signal);
        if (hold) await incoming;
        signal.throwIfAborted();
        for await (const response of api.watchTaskActivity({ viewedSessionIds: [...ids], archiveProtection },
          { signal, headers: { authorization: `Bearer ${phone.authKey}` } })) {
          yield response.state!;
        }
      }
    };
    const probe = f.watch(phone, [], api);
    await vi.waitFor(() => expect(probe.last?.generation).toBeDefined());
    const generation = probe.last!.generation;
    await probe.close();
    const running = followTaskActivity(port, ["task-a"], generation, abort.signal, () => {});
    cleanup.push(async () => { admit(); abort.abort(); await running; });
    await vi.waitFor(() => expect(registry.archiveProtection()).toMatchObject({ ready: true, drafts: new Set(["task-a"]) }));
    expect(watching()).toBe(true);
    const original = opened.at(-1)!;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    hold = true;
    refresh();
    await vi.waitFor(() => expect(opened.at(-1)).not.toBe(original));
    expect(original.aborted).toBe(false);
    expect(watching()).toBe(true);
    admit();
    await vi.waitFor(() => expect(original.aborted).toBe(true));
    expect(registry.archiveProtection().ready).toBe(false);
    expect(watching()).toBe(true);
    expect(registry.hasConnectionTaskView("task-b", phone.connection)).toBe(false);
    finish(["task-b"]);
    await vi.waitFor(() => expect(registry.archiveProtection()).toMatchObject({ ready: true, drafts: new Set(["task-b"]) }));
    expect(watching()).toBe(true);
    expect(registry.hasConnectionTaskView("task-b", phone.connection)).toBe(false);
    abort.abort();
    await running;
    await vi.waitFor(() => expect(watching()).toBe(false));
    expect(opened.every(signal => signal.aborted)).toBe(true);
  });

  it("measures and publishes the original node's database warning, rejects stale writes and replays only the owner's receipt", async () => {
    const f = fixture(), owner = f.pair("owner"), second = f.pair("other"), api = f.client(), observer = f.watch(second, [], api);
    const auth = { headers: { authorization: `Bearer ${owner.authKey}` } };
    const other = { headers: { authorization: `Bearer ${second.authKey}` } };
    await vi.waitFor(() => expect(observer.last?.databaseWarning?.settings).toMatchObject({ thresholdGib: 10, disabled: false }));
    const generation = observer.last!.generation;
    await expect(api.measureDatabaseWarning({ generation })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(api.measureDatabaseWarning({ generation: generation + 1n }, auth)).rejects.toMatchObject({ code: Code.Aborted });
    const first = await api.measureDatabaseWarning({ generation }, auth);
    expect(first.state?.revision).toBe(0n);
    expect(first.state?.databaseBytes).toBeUndefined();
    const update = { generation, requestId: "warn-1", expectedRevision: 0n,
      action: { case: "update", value: { thresholdGib: 1.25, disabled: true } } } as const;
    await expect(api.controlDatabaseWarning({ ...update, generation: generation + 1n }, auth)).rejects.toMatchObject({ code: Code.Aborted });
    for (const value of [{}, { thresholdGib: 0.99 }, { thresholdGib: 1024.1 }, { thresholdGib: NaN }, { thresholdGib: Infinity }]) {
      await expect(api.controlDatabaseWarning({ ...update, action: { case: "update", value } }, auth))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
    }
    await expect(api.controlDatabaseWarning({ ...update, expectedRevision: undefined }, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const changed = await api.controlDatabaseWarning(update, auth);
    expect(changed.replayed).toBe(false); expect(changed.committedRevision).toBeGreaterThan(0n);
    await vi.waitFor(() => expect(observer.last?.databaseWarning).toMatchObject({
      revision: changed.committedRevision, settings: { thresholdGib: 1.25, disabled: true } }));
    await expect(api.controlDatabaseWarning(update, other)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(api.controlDatabaseWarning({ ...update, action: { case: "reset", value: true } }, auth))
      .rejects.toMatchObject({ code: Code.AlreadyExists });
    const enable = await api.controlDatabaseWarning({ generation, requestId: "warn-2", expectedRevision: changed.committedRevision,
      action: { case: "update", value: { disabled: false } } }, other);
    expect(enable.state?.settings).toMatchObject({ thresholdGib: 1.25, disabled: false });
    const reset = await api.controlDatabaseWarning({ generation, requestId: "warn-3", expectedRevision: enable.committedRevision,
      action: { case: "reset", value: true } }, other);
    expect(reset.committedRevision).toBeGreaterThan(enable.committedRevision);
    await vi.waitFor(() => expect(observer.last?.databaseWarning).toMatchObject({ revision: reset.committedRevision,
      settings: { thresholdGib: 10, disabled: false } }));
    await expect(api.controlDatabaseWarning(update, auth)).resolves.toMatchObject({ replayed: true,
      committedRevision: changed.committedRevision, state: { revision: reset.committedRevision, settings: { thresholdGib: 10 } } });
    await expect(api.controlDatabaseWarning({ ...update, requestId: "warn-4" }, auth)).rejects.toMatchObject({ code: Code.Aborted });
    expect(f.store.findOperation("warn-4")).toMatchObject({ status: "failed" });
    await expect(api.controlDatabaseWarning({ ...update, requestId: "warn-4" }, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await api.measureDatabaseWarning({ generation }, auth)).state).toEqual(reset.state);
    f.connections.revokeDevice("owner");
    await expect(api.controlDatabaseWarning(update, auth)).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it("observes only the original active Lead while a local Worker is running", async () => {
    const f = fixture();
    const goal = f.store.createCollaborationGoal({ leadSessionId: "task-a", expectedSessionGeneration: 1,
      title: "Review", objective: "Check the package." });
    const operationId = "reserve-reviewer";
    f.store.claimDeferredEffectOperation({ id: operationId, kind: "collaboration_test", body: { goalId: goal.id } });
    const worker = f.store.reserveCollaborationWorker({ goalId: goal.id, callerLeadSessionId: "task-a", expectedGoalRevision: goal.revision,
      createOperationId: operationId, backendId: "backend", targetId: "target", fastMode: false, permissionMode: "ask", planMode: false,
      label: "Reader", role: "review", assignment: "Check the original files.", softLimit: 4, hardLimit: 8 });
    f.store.bindCollaborationWorkerSession({ workerId: worker.id, callerLeadSessionId: "task-a", expectedRevision: worker.revision,
      sessionId: "task-b", expectedSessionGeneration: 1, expectedBackendInstanceGeneration: 1 });
    const paired = { observeLeadActivity: vi.fn(async () => []) };
    f.connections.taskActivity.setCollaborationObserver(publish => observeCollaborationLeadActivity(f.store, paired, publish));
    const observer = f.watch(f.pair("phone", "mobile"), []);
    await vi.waitFor(() => expect(observer.last?.activeCollaborationLeadSessionIds).toEqual([]));

    f.store.createRun({ id: "worker-turn", sessionId: "task-b", source: "user", state: "running", createdAt: 1_000 });
    await vi.waitFor(() => expect(observer.last?.activeCollaborationLeadSessionIds).toEqual(["task-a"]));
    expect(f.store.listRuns({ sessionId: "task-a", activeOnly: true })).toEqual([]);
    expect(observer.last?.activeDevices).toEqual([]);

    f.store.updateRunState({ runId: "worker-turn", state: "completed", endedAt: 1_000, traceId: "finished-worker" });
    await vi.waitFor(() => expect(observer.last?.activeCollaborationLeadSessionIds).toEqual([]));
    await observer.close();
    expect(paired.observeLeadActivity).toHaveBeenCalled();
  });

  it("separates list observers from actual task pages and deduplicates independently releasable panes and connections", async () => {
    const f = fixture(), owner = f.pair("owner"), remote = f.pair("phone", "mobile"), sameDevice = f.pair("phone", "mobile");
    const observer = f.watch(owner, []); await vi.waitFor(() => expect(observer.last?.activeDevices).toEqual([]));
    const cursor = f.store.health().globalCursor;
    const first = f.watch(remote, ["task-a"]), second = f.watch(sameDevice, ["task-b"]);
    await vi.waitFor(() => expect(second.last?.activeDevices.map(d => d.deviceId)).toEqual(["phone"]));
    await vi.waitFor(() => expect(observer.last?.activeDevices.map(d => d.deviceId)).toEqual(["phone"]));
    expect(f.store.health().globalCursor).toBe(cursor);
    expect(observer.last?.generation).toBeGreaterThan(0n);
    expect(Object.keys(observer.last!.activeDevices[0]!).sort()).toEqual(["$typeName", "deviceId", "displayName"]);
    await first.close(); expect(f.connections.taskActivity.snapshot().activeDevices).toHaveLength(1);
    await second.close(); await vi.waitFor(() => expect(observer.last?.activeDevices).toEqual([]));
    expect(observer.states.map(state => state.revision)).toEqual([...observer.states.map(state => state.revision)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0));
    expect(observer.errors).toEqual([]);
  });

  it("excludes only the committed local Desktop host and includes a separately paired Desktop", async () => {
    const f = fixture();
    const local = f.connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
      desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Local Desktop", platform: "win32", appVersion: "0.1.0", desktopHostAuthKey: "h".repeat(43) });
    f.connections.confirmTrustedDesktopConnection(local.connection.id, local.authKey);
    const observer = f.watch(local, ["task-a"]); await vi.waitFor(() => expect(observer.last?.activeDevices).toEqual([]));
    const remote = f.pair("remote-desktop", "desktop"), view = f.watch(remote, ["task-b"]);
    await vi.waitFor(() => expect(view.last?.activeDevices.map(d => d.deviceId)).toEqual(["remote-desktop"]));
    await vi.waitFor(() => expect(observer.last?.activeDevices.map(d => d.deviceId)).toEqual(["remote-desktop"]));
  });

  it("updates actual Device names and closes every revoked connection without retiring another Device", async () => {
    const f = fixture(), observer = f.watch(f.pair("observer"), []), a = f.pair("a"), anotherA = f.pair("a"), b = f.pair("b");
    const av = f.watch(a, ["task-a"]), a2v = f.watch(anotherA, ["task-b"]), bv = f.watch(b, ["task-a"]);
    await vi.waitFor(() => expect(observer.last?.activeDevices).toHaveLength(2));
    f.store.renameDevice("a", "Renamed phone");
    await vi.waitFor(() => expect(observer.last?.activeDevices[0]?.displayName).toBe("Renamed phone"));
    f.connections.revokeDevice("a");
    await vi.waitFor(() => expect(observer.last?.activeDevices.map(d => d.deviceId)).toEqual(["b"]));
    await vi.waitFor(() => expect(av.done && a2v.done).toBe(true)); expect(bv.done).toBe(false);
    expect(() => f.connections.taskActivity.open(a.connection, ["task-a"])).toThrow(/revoked/u);
  });

  it("retires deleted tasks and all views on transport shutdown, while new streams observe the latest state", async () => {
    const f = fixture(), owner = f.pair("owner"), remote = f.pair("remote"), shutdown = new AbortController();
    const observer = f.watch(owner, []), view = f.watch(remote, ["task-a"], f.client(shutdown.signal));
    await vi.waitFor(() => expect(observer.last?.activeDevices).toHaveLength(1));
    f.store.updateSession("task-a", { deletedAt: 2_000 });
    await vi.waitFor(() => expect(observer.last?.activeDevices).toEqual([]));
    const next = f.watch(remote, ["task-b"], f.client(shutdown.signal));
    await vi.waitFor(() => expect(observer.last?.activeDevices).toHaveLength(1));
    shutdown.abort(); await vi.waitFor(() => expect(view.done && next.done).toBe(true));
    await vi.waitFor(() => expect(observer.last?.activeDevices).toEqual([]));
    const reconnected = f.watch(remote, []); await vi.waitFor(() => expect(reconnected.last?.activeDevices).toEqual([]));
    expect(reconnected.last!.revision).toBeGreaterThan(0n);
  });

  it("rejects unauthenticated, unknown, deleted and invalid views before publishing any lease", async () => {
    const f = fixture(), remote = f.pair("remote"), api = f.client();
    const read = async (ids: string[], authKey = remote.authKey) => {
      for await (const _ of api.watchTaskActivity({ viewedSessionIds: ids }, { headers: { authorization: `Bearer ${authKey}` } })) throw new Error("Unexpected projection");
    };
    await expect(read([], "task-share-guest-proof")).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(read(["missing"])).rejects.toMatchObject({ code: Code.NotFound });
    await expect(read(["task-a", "task-a"])).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(read(Array.from({ length: 17 }, (_, i) => `task-${i}`))).rejects.toMatchObject({ code: Code.InvalidArgument });
    f.store.updateSession("task-a", { deletedAt: 2_000 });
    await expect(read(["task-a"])).rejects.toMatchObject({ code: Code.NotFound });
    expect(f.connections.taskActivity.snapshot().activeDevices).toEqual([]);
  });

  it("shares one bounded refresh across observers and skips sessions without a view", () => {
    const f = fixture();
    const remotes = Array.from({ length: 8 }, (_, index) => f.pair(`remote-${index}`).connection);
    const current = vi.fn(f.connections.fence.bind(f.connections));
    const registry = new TaskActivityRegistry(f.store, { current, local: () => false,
      onRevoked: f.connections.onRevoked.bind(f.connections) });
    const listeners = remotes.flatMap(connection => Array.from({ length: 25 }, () => {
      const release = registry.open(connection, ["task-a"]);
      const observe = vi.fn(() => registry.snapshot());
      cleanup.push(release, registry.subscribe(observe));
      return observe;
    }));
    for (const listener of listeners) listener.mockClear();
    const findSession = vi.spyOn(f.store, "findSession");
    current.mockClear();
    f.store.updateSession("task-b", { title: "A different task" });
    expect(findSession).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
    f.store.renameDevice(remotes[0]!.deviceId, "Renamed");
    expect(current).toHaveBeenCalledTimes(remotes.length);
    expect(findSession).not.toHaveBeenCalled();
    const updated = registry.snapshot();
    expect(updated.activeDevices[0]?.displayName).toBe("Renamed");
    expect(listeners.every(listener => listener.mock.results[0]?.value === updated)).toBe(true);
    f.store.updateSession("task-a", { deletedAt: 2_000 });
    expect(findSession).toHaveBeenCalledTimes(1);
    expect(registry.snapshot().activeDevices).toEqual([]);
  });

  it("removes a failed admission and never spends another connection's view capacity", () => {
    const f = fixture(), remote = f.pair("remote").connection, other = f.pair("other").connection;
    const detachOnFailure = vi.fn();
    const onRevoked = vi.fn(f.connections.onRevoked.bind(f.connections)).mockReturnValueOnce(detachOnFailure);
    const registry = new TaskActivityRegistry(f.store, { current: f.connections.fence.bind(f.connections),
      local: vi.fn(() => false).mockImplementationOnce(() => { throw new Error("Unavailable projection"); }), onRevoked });
    expect(() => registry.open(remote, ["task-a"])).toThrow("Unavailable projection");
    expect(detachOnFailure).toHaveBeenCalledOnce();
    const views = Array.from({ length: 32 }, () => registry.open(remote, ["task-a"]));
    cleanup.push(...views);
    expect(() => registry.open(remote, [])).toThrow(/capacity/u);
    cleanup.push(registry.open(other, ["task-a"]));
    expect(onRevoked).toHaveBeenCalledTimes(34);
  });

  it("stops observing collaboration lead activity cleanly without throwing when the store closes", async () => {
    const f = fixture();
    let releasePaired!: () => void;
    const paired = {
      observeLeadActivity: vi.fn(() => new Promise<never[]>(resolve => { releasePaired = () => resolve([]); }))
    };
    const published: Array<readonly string[]> = [];
    const stop = observeCollaborationLeadActivity(f.store, paired, ids => published.push(ids));
    cleanup.push(stop);
    expect(published).toEqual([[]]);

    // Trigger a microtask publish right before closing the store, plus let the pending paired read resolve after close.
    f.store.createRun({ id: "late-turn", sessionId: "task-b", source: "user", state: "running", createdAt: 1_000 });
    f.store.close();
    releasePaired();
    await new Promise<void>(resolve => setTimeout(resolve, 25));
    expect(published).toEqual([[]]);
  });
});
