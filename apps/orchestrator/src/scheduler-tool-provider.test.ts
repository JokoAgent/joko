import { hasExplicitTaskNotification } from "./session-task-activity.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { OperationalStore, PartnerRoutineStore, SCHEDULE_PLUGIN_EVENT_SCOPE } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BridgeToolCallContext, McpCallResult } from "./mcp-router.js";
import { RoutineEngine } from "./partner-routine-engine.js";
import { scheduleExtensionSnapshot, scheduleWorktreeConfiguration, withScheduleExtensionSnapshot } from "./schedule-extensions.js";
import { ScheduleHookScriptInstaller } from "./schedule-hook-script-installer.js";
import { SchedulePluginEventQueue, type SchedulePluginBatch, type SchedulePluginDispatchResult } from "./schedule-plugin-event-queue.js";
import { ScheduleRunNotificationController } from "./schedule-run-notifications.js";
import {
  SCHEDULER_TOOL_NAMES,
  SchedulerToolBridgeProvider,
  type SchedulerToolCoordinator
} from "./scheduler-tool-provider.js";

const NOW = Date.UTC(2026, 7, 25, 2, 30, 0);

const openStores: OperationalStore[] = [];
const temporaryRoots: string[] = [];
afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SchedulerToolBridgeProvider", () => {
  it("rejects incomplete persisted Schedule extension shapes", () => {
    expect(() => scheduleExtensionSnapshot({
      useWorktree: false,
      refreshWorktreeRemote: false
    })).toThrow("Stored Schedule extensions are invalid.");
    expect(() => scheduleWorktreeConfiguration({
      useWorktree: false
    })).toThrow("Stored Schedule isolated workspace configuration is invalid.");
  });

  it("captures the original account for a bound one-shot and preserves it on a timing edit", async () => {
    const { store, coordinator, runNotifications } = fixture();
    const account = { accountKey: "a".repeat(64), assertCurrent: vi.fn() };
    const captureScheduleSubscription = vi.fn(async () => account);
    const provider = new SchedulerToolBridgeProvider({ store, coordinator: () => coordinator, runNotifications, now: () => NOW,
      hookScripts: new ScheduleHookScriptInstaller(), captureScheduleSubscription });
    const created = resultData(await call(provider, "schedule_create", {
      name: "One-time review", prompt: "Review the update", bindToCurrentSession: true, runAt: NOW + 5_000
    })) as { id: string };
    expect(store.getSchedule(created.id).executionSnapshot).toMatchObject({ nativeSubscriptionAccountKey: account.accountKey });
    expect(captureScheduleSubscription).toHaveBeenCalledOnce();
    expect(account.assertCurrent).toHaveBeenCalledOnce();
    expect((await call(provider, "schedule_update", { id: created.id, runAt: NOW + 10_000 })).isError).toBe(false);
    expect(store.getSchedule(created.id).executionSnapshot).toMatchObject({ nativeSubscriptionAccountKey: account.accountKey });
    expect(captureScheduleSubscription).toHaveBeenCalledOnce();
  });

  it("advertises direct tools with read and mutation permissions separated", async () => {
    const { provider } = fixture();
    expect(provider.tools.map((tool) => tool.name)).toEqual(SCHEDULER_TOOL_NAMES);
    expect(provider.tools.map((tool) => tool.runtimeName)).toEqual(SCHEDULER_TOOL_NAMES);
    expect(provider.tools.filter((tool) => !tool.requiresPermission).map((tool) => tool.name)).toEqual([
      "schedule_list",
      "schedule_get",
      "schedule_list_event_sources",
      "schedule_list_runs"
    ]);
    expect(provider.tools.filter((tool) => tool.requiresPermission).map((tool) => tool.name)).toEqual([
      "schedule_create",
      "schedule_update",
      "schedule_delete",
      "schedule_pause",
      "schedule_resume",
      "schedule_run_now",
      "schedule_set_pre_run_hook",
      "schedule_notify_current_run",
      "schedule_silence_current_run",
      "interactive_card"
    ]);
    expect(provider.tools.find(tool => tool.name === "interactive_card")?.requiresNativeRoot).toBe(true);
    expect(errorData(await call(provider, "interactive_card", { op: "create", operationId: "foreign", card: { markdown: "Private" } })))
      .toMatchObject({ errorCode: "CARD_SCOPE_UNAVAILABLE" });
    expect(provider.includeForTarget("target-a")).toBe(true);
    expect(provider.includeForTarget("target-untrusted")).toBe(false);
    expect(provider.includeForTarget("missing")).toBe(false);
  });

  it("preserves the original plugin event batch across a lost dispatch receipt and filters before truncating", async () => {
    let now = NOW;
    const source = { id: "extension:calendar", name: "Team calendar", status: "listening" as const,
      events: [{ type: "change", name: "Change", fields: ["room", "note"] }] };
    const { store, provider } = fixture({ pluginEvents: { listSources: () => [source],
      validateSources: (...args) => queue.validateSources(...args) } });
    const admitted = new Set<string>();
    const dispatch = vi.fn(async (_schedule: unknown, batch: SchedulePluginBatch, current: () => boolean) => {
      expect(current()).toBe(true);
      if (admitted.has(batch.operationId)) return true;
      admitted.add(batch.operationId);
      throw new Error("Dispatch receipt lost");
    });
    const start = (): SchedulePluginEventQueue => {
      const instance = new SchedulePluginEventQueue(store, () => now, dispatch, () => true);
      instance.listSources = () => [source];
      instance.start();
      return instance;
    };
    let queue: SchedulePluginEventQueue = start();
    try {
      expect(resultData(await call(provider, "schedule_list_event_sources", {}))).toMatchObject([{ id: source.id }]);
      const rule = { sourceId: source.id, events: ["change"], filters: [{ field: "room", operator: "contains", value: "design" }] };
      expect((await call(provider, "schedule_create", { name: "Invalid", manual: true, prompt: "Observe",
        pluginEventSources: [{ ...rule, events: ["undeclared"] }] })).isError).toBe(true);
      const schedule = resultData(await call(provider, "schedule_create", { name: "Inbox", manual: true,
        prompt: "Observe", pluginEventSources: [rule] })) as { id: string };
      expect(schedule).toMatchObject({ pluginEventSources: [rule] });
      const updated = resultData(await call(provider, "schedule_update", { id: schedule.id, silentWhenIdle: true }));
      expect(updated).toMatchObject({ pluginEventSources: [rule] });
      const published = { id: "delivery", type: "change", occurredAt: now, data: { room: "x".repeat(1500) + "Design" } };
      expect(() => queue.publish(source.id, published, () => false)).toThrow("publisher changed");
      expect(queue.publish(source.id, published, () => true)).toEqual({ accepted: 1, duplicate: false });
      for (let i = 1; i < 23; i++) queue.publish(source.id, { ...published, id: "delivery-" + i }, () => true);
      expect(queue.publish(source.id, published, () => true)).toEqual({ accepted: 0, duplicate: true });
      now += 14_999; queue.tick(); expect(dispatch).not.toHaveBeenCalled();
      now++; queue.tick();
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
      const batch = dispatch.mock.calls[0]![1];
      expect(batch.events).toHaveLength(20); expect(batch.omitted).toBe(3);
      expect(batch.events[0]).toMatchObject({ truncated: true, fields: { room: "x".repeat(1000) } });

      queue.stop();
      queue = start();
      queue.tick();
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
      expect(dispatch.mock.calls[1]![1]).toEqual(batch); expect(admitted.size).toBe(1);
      await vi.waitFor(() => expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)?.value)
        .toMatchObject({ lastStarted: now }));
      expect(queue.publish(source.id, { ...published, id: "next" }, () => true).accepted).toBe(1);
      now += 14_999; queue.tick(); expect(dispatch).toHaveBeenCalledTimes(2);
      await call(provider, "schedule_pause", { id: schedule.id });
      await call(provider, "schedule_resume", { id: schedule.id });
      now += 60_000; queue.tick(); expect(dispatch).toHaveBeenCalledTimes(2);
    } finally { queue.stop(); }
  });

  it("retries a confirmed failed plugin task creation without losing the batch", async () => {
    let now = NOW;
    const source = { id: "extension:calendar", name: "Calendar", status: "listening" as const,
      events: [{ type: "change", name: "Change", fields: [] }] };
    const { store, provider } = fixture({ pluginEvents: { listSources: () => [source],
      validateSources: (...args) => queue.validateSources(...args) } });
    const dispatch = vi.fn<(schedule: unknown, batch: SchedulePluginBatch) => Promise<SchedulePluginDispatchResult>>()
      .mockImplementationOnce(async () => ({ retryAt: now + 15_000 }))
      .mockResolvedValueOnce("retry_creation").mockResolvedValue(true);
    const queue = new SchedulePluginEventQueue(store, () => now, dispatch, () => true);
    queue.listSources = () => [source];
    queue.start();
    try {
      const schedule = resultData(await call(provider, "schedule_create", { name: "Inbox", manual: true, prompt: "Observe",
        pluginEventSources: [{ sourceId: source.id, events: [], filters: [] }] })) as { id: string };
      const event = { type: "change", occurredAt: now, data: {} };
      queue.publish(source.id, { ...event, id: "first" }, () => true);
      now += 15_000; queue.tick();
      await vi.waitFor(() => expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)?.value)
        .toMatchObject({ preparing: { retryAt: now + 15_000 } }));
      queue.stop();
      queue.start();
      now += 14_999; queue.tick();
      expect(dispatch).toHaveBeenCalledTimes(1);
      now++; queue.tick();
      await vi.waitFor(() => expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)?.value)
        .toMatchObject({ preparing: { creationRetries: 1 } }));
      expect(dispatch.mock.calls[0]?.[1].operationId).toBe(dispatch.mock.calls[1]?.[1].operationId);
      queue.publish(source.id, { ...event, id: "second" }, () => true);
      now += 30_000; queue.tick();
      await vi.waitFor(() => expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)?.value)
        .toMatchObject({ lastStarted: now, pending: { events: [{ id: "second" }] } }));
      expect(dispatch.mock.calls[0]?.[1].events).toEqual(dispatch.mock.calls[2]?.[1].events);
      expect(dispatch.mock.calls[1]?.[1].operationId).not.toBe(dispatch.mock.calls[2]?.[1].operationId);

      // The next batch already passed its debounce while creation was retried.
      // Even after restart it must respect the prior admission, but only for 15 seconds.
      queue.stop();
      queue.start();
      now += 14_999; queue.tick();
      expect(dispatch).toHaveBeenCalledTimes(3);
      now++; queue.tick();
      await vi.waitFor(() => expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)?.value)
        .toMatchObject({ lastStarted: now }));
      expect(dispatch).toHaveBeenCalledTimes(4);
      expect(dispatch.mock.calls[3]![1].events.map(event => event.id)).toEqual(["second"]);
      expect(dispatch.mock.calls[3]![1].operationId).not.toBe(dispatch.mock.calls[2]![1].operationId);
    } finally { queue.stop(); }
  });

  it("rolls back both plugin-event subscribers when the routine snapshot write fails", async () => {
    const source = { id: "extension:calendar", name: "Calendar", status: "listening" as const,
      events: [{ type: "change", name: "Change", fields: [] }] };
    const { store, provider } = fixture({ pluginEvents: { listSources: () => [source],
      validateSources: (...args) => queue.validateSources(...args) } });
    const queue = new SchedulePluginEventQueue(store, () => NOW, async () => true, () => true);
    queue.listSources = () => [source];
    queue.start();
    const storage = new PartnerRoutineStore(join(store.getTarget("target-a").descriptor.workspaceRoot, "routine-state"), store);
    const execute = vi.fn(async () => ({}));
    let serial = 0;
    const engine = new RoutineEngine({ load: () => storage.load(), save: state => storage.save(state),
      commitEvent: (state, write) => storage.commitEvent(state, write), execute,
      now: () => NOW, id: () => `routine-test-${++serial}`, changed: () => undefined, onError: () => undefined });
    const saveSetting = store.setSetting.bind(store);
    const publish = () => engine.publish(source.id, { id: "exact-delivery", type: "change", occurredAt: NOW, data: {} });
    try {
      engine.attachScheduleEvents(queue);
      await engine.start();
      engine.registerSource(source);
      const routine = await engine.put("partner", { name: "Observe changes", prompt: "Summarize", enabled: true, silentWhenIdle: true,
        triggers: [{ id: "calendar", kind: "event", sourceId: source.id, eventType: "change", filters: [] }] });
      const schedule = resultData(await call(provider, "schedule_create", { name: "Observe", manual: true, prompt: "Summarize",
        pluginEventSources: [{ sourceId: source.id, events: ["change"], filters: [] }] })) as { id: string };
      const write = vi.spyOn(store, "setSetting").mockImplementation((scope, id, key, value, at) => {
        if (scope === "service" && id === "partner-routines" && key === "state.v1") {
          expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)).toBeDefined();
          throw new Error("Routine snapshot unavailable");
        }
        return saveSetting(scope, id, key, value, at);
      });
      try { await expect(publish()).rejects.toThrow("Routine snapshot unavailable"); }
      finally { write.mockRestore(); }
      expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)).toBeUndefined();
      expect((await storage.load())?.receipts).toEqual({});
      expect(engine.history(routine.id)).toEqual([]);
      expect(execute).not.toHaveBeenCalled();

      await expect(publish()).resolves.toEqual({ accepted: 2, duplicate: false });
      await expect(publish()).resolves.toEqual({ accepted: 0, duplicate: true });
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      expect(store.findSetting("service", SCHEDULE_PLUGIN_EVENT_SCOPE, schedule.id)?.value).toMatchObject({
        receipts: [[JSON.stringify([source.id, "exact-delivery"]), NOW]], pending: { events: [{ id: "exact-delivery" }] }
      });
    } finally { queue.stop(); await engine.stop(); }
  });

  it("keeps the saved model group, directories and original account when the agent edits only a notification", async () => {
    const { provider, store } = fixture();
    const { id } = resultData(await call(provider, "schedule_create", { name: "Review", manual: true, prompt: "Check changes" })) as { id: string };
    const saved = store.getSchedule(id);
    const retained = { taskModelGroupId: "work", nativeSubscriptionAccountKey: "a".repeat(64), extraDirectoryIds: ["docs"] };
    store.upsertSchedule({ ...saved, executionSnapshot: { ...(saved.executionSnapshot as Record<string, unknown>), ...retained }, expectedRevision: saved.revision });
    expect((await call(provider, "schedule_update", { id, notify: { desktop: false } })).isError).toBe(false);
    expect(store.getSchedule(id).executionSnapshot).toMatchObject(retained);
    expect((await call(provider, "schedule_update", { id, providerId: "another", model: "specific" })).isError).toBe(false);
    const changed = store.getSchedule(id).executionSnapshot;
    expect(changed).toMatchObject({ providerId: "another", modelId: "specific", extraDirectoryIds: ["docs"] });
    expect(changed).not.toHaveProperty("taskModelGroupId");
    expect(changed).not.toHaveProperty("nativeSubscriptionAccountKey");
  });

  it("creates a durable cron schedule from authenticated routing and caller execution defaults", async () => {
    const { store, provider } = fixture();
    const result = await call(provider, "schedule_create", {
      name: "Morning review",
      prompt: "Review open changes",
      cronExpr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      recurring: true,
      agentKind: "backend-a"
    });

    expect(result.isError).toBe(false);
    const created = resultData(result) as Record<string, unknown>;
    expect(created).toMatchObject({
      name: "Morning review",
      prompt: "Review open changes",
      kind: "cron",
      status: "active",
      cronExpr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      recurring: true,
      agentKind: "backend-a",
      providerId: "provider-a",
      model: "model-a",
      effort: "high",
      fastMode: true,
      permissionMode: "auto",
      planMode: true,
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      nextFireAt: Date.UTC(2026, 7, 26, 1)
    });
    const stored = store.getSchedule(String(created["id"]));
    expect(stored).toMatchObject({
      backendId: "backend-a",
      targetId: "target-a",
      sessionMode: "fresh",
      expression: "0 9 * * *",
      timezone: "Asia/Shanghai"
    });
    expect(stored.prompt).toEqual({
      text: "Review open changes",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt"
    });
    expect(stored.executionSnapshot).toEqual({
      providerId: "provider-a",
      modelId: "model-a",
      effort: "high",
      fastMode: true,
      permissionMode: "auto",
      planMode: true,
      useWorktree: false,
      refreshWorktreeRemote: false,
      scheduler: {
        format: 1,
        silentWhenIdle: false,
        notify: { desktop: true },
        executionMode: "agent"
      }
    });
  });

  it("supports interval, explicit one-shot, next-cron one-shot, and manual recurrences", async () => {
    const { provider } = fixture();
    const interval = resultData(await call(provider, "schedule_create", {
      name: "Interval",
      prompt: "poll",
      kind: "interval",
      intervalMs: 60_000,
      timezone: "UTC"
    })) as Record<string, unknown>;
    const oneShot = resultData(await call(provider, "schedule_create", {
      name: "Once",
      prompt: "run once",
      kind: "one_shot",
      runAt: NOW + 5_000,
      timezone: "UTC"
    })) as Record<string, unknown>;
    const cronOnce = resultData(await call(provider, "schedule_create", {
      name: "Next slot",
      prompt: "run next slot",
      cronExpr: "0 4 * * *",
      timezone: "UTC",
      recurring: false
    })) as Record<string, unknown>;
    const manual = resultData(await call(provider, "schedule_create", {
      name: "Manual",
      prompt: "only on demand",
      kind: "manual"
    })) as Record<string, unknown>;

    expect(interval).toMatchObject({ kind: "interval", intervalMs: 60_000, nextFireAt: NOW + 60_000 });
    expect(oneShot).toMatchObject({ kind: "one_shot", runAt: NOW + 5_000, recurring: false });
    expect(cronOnce).toMatchObject({ kind: "one_shot", cronExpr: "0 4 * * *", recurring: false });
    expect(manual).toMatchObject({ kind: "manual", manual: true, status: "active" });
    expect(manual).not.toHaveProperty("nextFireAt");
  });

  it("binds current task without accepting caller-controlled routing and supports persistent mode", async () => {
    const { store, provider } = fixture();
    const bound = resultData(await call(provider, "schedule_create", {
      name: "Heartbeat",
      prompt: "follow up",
      kind: "manual",
      bindToCurrentSession: true
    })) as Record<string, unknown>;
    expect(bound).toMatchObject({ targetSessionId: "session-a", persistentSession: false });
    expect(store.getSchedule(String(bound["id"]))).toMatchObject({ sessionMode: "bound", sessionId: "session-a" });

    const persistent = resultData(await call(provider, "schedule_create", {
      name: "Persistent",
      prompt: "continue",
      kind: "manual",
      persistentSession: true
    })) as Record<string, unknown>;
    expect(persistent).toMatchObject({ persistentSession: true });
    expect(store.getSchedule(String(persistent["id"]))).toMatchObject({ sessionMode: "persistent" });

    const conflict = await call(provider, "schedule_create", {
      name: "Wrong",
      prompt: "wrong",
      kind: "manual",
      bindToCurrentSession: true,
      targetSessionId: "session-a"
    });
    expect(errorData(conflict)).toMatchObject({ errorCode: "INVALID_PARAMS" });

    const crossTarget = await call(provider, "schedule_create", {
      name: "Wrong target",
      prompt: "wrong",
      kind: "manual",
      targetSessionId: "session-b"
    });
    expect(errorData(crossTarget)).toMatchObject({ errorCode: "INVALID_PARAMS" });
  });

  it("conceals schedules across target scopes for reads and mutations", async () => {
    const { store, provider } = fixture();
    const created = resultData(await call(provider, "schedule_create", baseCron())) as Record<string, unknown>;
    const id = String(created["id"]);

    const foreignGet = await call(provider, "schedule_get", { id }, context("session-b", "target-b"));
    expect(resultData(foreignGet)).toBeNull();
    const foreignDelete = await call(provider, "schedule_delete", { id }, context("session-b", "target-b"));
    expect(errorData(foreignDelete)).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(store.getSchedule(id).id).toBe(id);

    const list = resultData(await call(provider, "schedule_list", {}, context("session-b", "target-b")));
    expect(list).toEqual([]);
  });

  it("keeps a durable deletion pending when schedule cancellation fails", async () => {
    const abortSchedule = vi.fn(async () => {});
    abortSchedule.mockRejectedValueOnce(new Error("Cancellation not confirmed"));
    const retryPendingScheduleDeletion = vi.fn();
    const { store, provider } = fixture({ abortSchedule, retryPendingScheduleDeletion });
    const created = resultData(await call(provider, "schedule_create", baseCron())) as Record<string, unknown>;
    const id = String(created["id"]);
    expect((await call(provider, "schedule_delete", { id })).isError).toBe(true);
    const pending = store.findPendingScheduleDeletionCleanupForSchedule(id)!;
    expect(pending).toMatchObject({ state: "pending", disposition: "keep" });
    expect(retryPendingScheduleDeletion).toHaveBeenCalledWith(pending.operationId);
    expect(store.getSchedule(id).enabled).toBe(false);
    expect(resultData(await call(provider, "schedule_delete", { id }))).toEqual({ id, deleted: true });
    expect(store.findSchedule(id)).toBeUndefined();
    expect(store.getOperation(pending.operationId)).toMatchObject({ status: "completed", response: { id, deleted: true } });
  });

  it("patches only supplied fields and revision-fences pause and resume", async () => {
    const { store, provider } = fixture();
    const created = resultData(await call(provider, "schedule_create", baseCron())) as Record<string, unknown>;
    const id = String(created["id"]);
    const initialNext = created["nextFireAt"];
    const initialRevision = String(created["revision"]);

    const updated = resultData(await call(provider, "schedule_update", {
      id,
      expectedRevision: initialRevision,
      prompt: "new prompt",
      permissionMode: "ask"
    })) as Record<string, unknown>;
    expect(updated).toMatchObject({ prompt: "new prompt", cronExpr: "0 9 * * *", nextFireAt: initialNext });

    const stale = await call(provider, "schedule_pause", { id, expectedRevision: initialRevision });
    expect(errorData(stale)).toMatchObject({ errorCode: "CONFLICT" });

    const paused = resultData(await call(provider, "schedule_pause", {
      id,
      expectedRevision: updated["revision"]
    })) as Record<string, unknown>;
    expect(paused).toMatchObject({ status: "paused", enabled: false, nextFireAt: initialNext });
    const resumed = resultData(await call(provider, "schedule_resume", {
      id,
      expectedRevision: paused["revision"]
    })) as Record<string, unknown>;
    expect(resumed).toMatchObject({ status: "active", enabled: true, nextFireAt: initialNext });
    expect(store.getSchedule(id).enabled).toBe(true);
  });

  it("retains the monthly configured day through creation, editing, pause and later resume", async () => {
    let now = Date.UTC(2027, 1, 15);
    const { store, provider } = fixture({}, undefined, () => now);
    const created = resultData(await call(provider, "schedule_create", {
      ...baseCron(), cronExpr: "0 9 31 * *"
    })) as Record<string, unknown>;
    expect(created["nextFireAt"]).toBe(Date.UTC(2027, 1, 28, 9));
    const id = String(created["id"]);
    const edited = resultData(await call(provider, "schedule_update", {
      id, expectedRevision: created["revision"], cronExpr: "0 9 30 * *"
    })) as Record<string, unknown>;
    expect(edited["nextFireAt"]).toBe(Date.UTC(2027, 1, 28, 9));
    const paused = resultData(await call(provider, "schedule_pause", {
      id, expectedRevision: edited["revision"]
    })) as Record<string, unknown>;
    now = Date.UTC(2027, 1, 28, 9, 0, 30);
    const resumed = resultData(await call(provider, "schedule_resume", {
      id, expectedRevision: paused["revision"]
    })) as Record<string, unknown>;
    expect(resumed).toMatchObject({ status: "active", cronExpr: "0 9 30 * *", nextFireAt: Date.UTC(2027, 2, 30, 9) });
    expect(store.getSchedule(id)).toMatchObject({ expression: "0 9 30 * *", nextRunAt: Date.UTC(2027, 2, 30, 9) });
  });

  it("preserves service-validated isolated workspace fields across tool-authored patches", async () => {
    const { store, provider } = fixture();
    const created = resultData(await call(provider, "schedule_create", baseCron())) as Record<string, unknown>;
    const id = String(created["id"]);
    const initial = store.getSchedule(id);
    const isolated = store.upsertSchedule({
      ...initial,
      expectedRevision: initial.revision,
      executionSnapshot: {
        ...(initial.executionSnapshot as Readonly<Record<string, unknown>>),
        useWorktree: true,
        worktreeSourceRef: "refs/heads/main",
        refreshWorktreeRemote: true
      },
      now: NOW
    });

    const updated = resultData(await call(provider, "schedule_update", {
      id,
      expectedRevision: isolated.revision.toString(10),
      prompt: "Inspect the isolated checkout"
    })) as Record<string, unknown>;

    expect(updated).toMatchObject({
      useWorktree: true,
      worktreeSourceRef: "refs/heads/main",
      refreshWorktreeRemote: true
    });
    expect(store.getSchedule(id).executionSnapshot).toMatchObject({
      useWorktree: true,
      worktreeSourceRef: "refs/heads/main",
      refreshWorktreeRemote: true
    });
  });

  it("queues run-now through the coordinator and preserves the recurrence cadence", async () => {
    const runNowWithResult = vi.fn(async (_scheduleId: string, _operationId?: string) => ({
      runId: "run-now-1",
      sessionId: "session-a"
    }));
    const { provider } = fixture({ runNowWithResult });
    const created = resultData(await call(provider, "schedule_create", baseCron())) as Record<string, unknown>;
    const result = await call(provider, "schedule_run_now", { id: created["id"] });

    expect(resultData(result)).toMatchObject({
      scheduleId: created["id"],
      runId: "run-now-1",
      sessionId: "session-a",
      nextFireAt: created["nextFireAt"]
    });
    expect(runNowWithResult).toHaveBeenCalledOnce();
    expect(runNowWithResult.mock.calls[0]?.[0]).toBe(created["id"]);
    expect(runNowWithResult.mock.calls[0]?.[1]).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("returns bounded durable run history and rejects invalid limits", async () => {
    const { store, provider } = fixture();
    const created = resultData(await call(provider, "schedule_create", baseCron())) as Record<string, unknown>;
    const scheduleId = String(created["id"]);
    store.createRun({
      id: "run-history-1",
      sessionId: "session-a",
      source: "schedule",
      state: "completed",
      createdAt: NOW,
      startedAt: NOW,
      endedAt: NOW + 1
    });
    store.recordScheduleRun(scheduleId, "run-history-1", "success", { private: "not projected" }, NOW + 1);

    const runs = resultData(await call(provider, "schedule_list_runs", { scheduleId, limit: 1 }));
    expect(runs).toEqual([expect.objectContaining({
      scheduleId,
      runId: "run-history-1",
      sessionId: "session-a",
      firedAt: NOW + 1,
      status: "success"
    })]);
    expect(JSON.stringify(runs)).not.toContain("not projected");
    expect(errorData(await call(provider, "schedule_list_runs", { scheduleId, limit: 501 })))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
  });

  it("persists and patches notification, expiration, and managed hook extensions", async () => {
    const script = ["let body = '';", "process.stdin.setEncoding('utf8');",
      "for await (const chunk of process.stdin) body += chunk;", "JSON.parse(body);", "process.exit(0);"].join("\n");
    const generate = vi.fn(async () => script);
    const { store, provider } = fixture({}, new ScheduleHookScriptInstaller({ generate }));
    const created = resultData(await call(provider, "schedule_create", {
      name: "Quiet watcher",
      prompt: "check for changes",
      kind: "manual",
      silentWhenIdle: true,
      notify: { desktop: false },
      expireAt: NOW + 86_400_000
    })) as Record<string, unknown>;
    expect(created).toMatchObject({
      silentWhenIdle: true,
      notify: { desktop: false },
      expireAt: NOW + 86_400_000
    });

    const installed = resultData(await call(provider, "schedule_set_pre_run_hook", {
      scheduleId: created["id"],
      description: "Install a bounded local gate",
      timeoutMs: 5_000
    })) as Record<string, unknown>;
    expect(installed).toMatchObject({
      attached: true,
      test: { status: "passed", decision: "run", exitCode: 0 }
    });
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({
      backendId: "backend-a", providerId: "provider-a", modelId: "model-a",
      workspaceRoot: store.getTarget("target-a").descriptor.workspaceRoot
    }), undefined);
    expect(existsSync(String(installed["filePath"]))).toBe(true);
    const attached = resultData(await call(provider, "schedule_get", { id: created["id"] })) as Record<string, unknown>;
    expect(attached).toMatchObject({
      preRunHook: {
        command: installed["command"],
        filePath: installed["filePath"],
        timeoutMs: 5_000
      }
    });

    const detached = resultData(await call(provider, "schedule_update", {
      id: created["id"],
      expectedRevision: attached["revision"],
      expireAt: null,
      preRunHook: null
    })) as Record<string, unknown>;
    expect(detached).not.toHaveProperty("expireAt");
    expect(detached).not.toHaveProperty("preRunHook");
    expect(JSON.stringify(store.getSchedule(String(created["id"])).executionSnapshot)).not.toContain("preRunHook");
  });

  it("creates zero-token script schedules and rejects incompatible or credential-bearing configurations", async () => {
    const { store, provider } = fixture();
    const created = resultData(await call(provider, "schedule_create", {
      name: "Workspace probe",
      kind: "manual",
      executionMode: "script",
      scriptConfig: {
        command: "node scripts/probe.mjs",
        timeoutMs: 15_000,
        capabilities: ["sessions.dispatch", "usage.read"]
      }
    })) as Record<string, unknown>;
    expect(created).toMatchObject({
      name: "Workspace probe",
      prompt: "",
      executionMode: "script",
      scriptConfig: {
        command: "node scripts/probe.mjs",
        timeoutMs: 15_000,
        capabilities: ["sessions.dispatch", "usage.read"]
      },
      persistentSession: false,
      silentWhenIdle: false
    });
    expect(store.getSchedule(String(created["id"]))).toMatchObject({
      sessionMode: "fresh",
      prompt: { text: "" },
      executionSnapshot: {
        scheduler: {
          executionMode: "script",
          scriptConfig: {
            command: "node scripts/probe.mjs",
            capabilities: ["sessions.dispatch", "usage.read"]
          }
        }
      }
    });

    expect(errorData(await call(provider, "schedule_create", {
      name: "Missing prompt",
      kind: "manual"
    }))).toMatchObject({ errorCode: "INVALID_PARAMS" });
    const boundScript = resultData(await call(provider, "schedule_create", {
      name: "Bound script",
      kind: "manual",
      bindToCurrentSession: true,
      executionMode: "script",
      scriptConfig: { command: "node scripts/probe.mjs", capabilities: [] }
    })) as Record<string, unknown>;
    expect(boundScript).toMatchObject({ targetSessionId: "session-a", persistentSession: false });
    expect(store.getSchedule(String(boundScript["id"]))).toMatchObject({ sessionMode: "bound", sessionId: "session-a" });
    expect(errorData(await call(provider, "schedule_create", {
      name: "Unbound history", kind: "manual", executionMode: "script",
      scriptConfig: { command: "node scripts/probe.mjs", capabilities: ["feishu.read"] }
    }))).toMatchObject({ errorCode: "INVALID_PARAMS" });
    expect(errorData(await call(provider, "schedule_create", {
      name: "Persistent script", kind: "manual", persistentSession: true,
      executionMode: "script", scriptConfig: { command: "node scripts/probe.mjs", capabilities: [] }
    }))).toMatchObject({ errorCode: "INVALID_PARAMS" });
    expect(errorData(await call(provider, "schedule_create", {
      name: "Silent script",
      kind: "manual",
      silentWhenIdle: true,
      executionMode: "script",
      scriptConfig: { command: "node scripts/probe.mjs", capabilities: [] }
    }))).toMatchObject({ errorCode: "INVALID_PARAMS" });
    expect(errorData(await call(provider, "schedule_create", {
      name: "Unsafe script",
      kind: "manual",
      executionMode: "script",
      scriptConfig: { command: "node run.mjs sk-abcdefghijklmnop", capabilities: [] }
    }))).toMatchObject({ errorCode: "INVALID_ARGS" });

    const agent = resultData(await call(provider, "schedule_update", {
      id: created["id"],
      expectedRevision: created["revision"],
      executionMode: "agent",
      prompt: "Continue with the agent"
    })) as Record<string, unknown>;
    expect(agent).toMatchObject({ executionMode: "agent", prompt: "Continue with the agent" });
    expect(agent).not.toHaveProperty("scriptConfig");
  });

  it("changes attention for only the authenticated in-flight schedule run", async () => {
    const taskCard = vi.fn(async () => ({ cardId: "a".repeat(48), revision: 1 }));
    const { store, provider, runNotifications } = fixture({ resultDelivery: { authorizeCreation: () => undefined, taskCard } });
    const created = resultData(await call(provider, "schedule_create", {
      name: "Quiet task",
      prompt: "inspect",
      kind: "manual",
      bindToCurrentSession: true,
      notify: { desktop: true },
      silentWhenIdle: true
    })) as Record<string, unknown>;
    const scheduleId = String(created["id"]);

    const startRun = (runId: string, start = true): BridgeToolCallContext => {
      const sessionId = "session-a", attemptId = `${runId}-attempt`, queueItemId = `${runId}-input`;
      const operationId = `${runId}-operation`;
      store.runOperation({ id: operationId, kind: "schedule_test_input", body: { runId } }, tx => {
        tx.createRun({ id: runId, sessionId, source: "schedule", state: "queued", createdAt: NOW });
        tx.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 7, startedAt: NOW });
        tx.enqueueQueueItem({ id: queueItemId, sessionId, runId, attemptId, operationId, disposition: "prompt",
          body: { text: "Scheduled input", images: [], files: [], mentions: [], disposition: "prompt" } });
        tx.recordScheduleRun(scheduleId, runId, "queued", undefined, NOW);
        if (start) {
          expect(tx.claimNextQueueItem({ sessionId, backendInstanceGeneration: 0 })?.id).toBe(queueItemId);
          tx.updateRunState({ runId, state: "running", activeAttemptId: attemptId, traceId: `start:${runId}` });
        }
        return { runId };
      });
      return { ...context(sessionId, "target-a"), inputQueueItem: { id: queueItemId, runId, attemptId } };
    };
    const original = startRun("run-live-1"), queued = startRun("run-queued", false);
    const card = (scope: BridgeToolCallContext) => call(provider, "interactive_card", {
      op: "create", operationId: "status", card: { title: "Test", markdown: "Running" }
    }, { ...scope, assertCurrent: vi.fn(), assertNativeRoot: vi.fn() });
    expect(errorData(await card(queued))).toMatchObject({ errorCode: "CARD_SCOPE_UNAVAILABLE" });
    expect(resultData(await card(original))).toMatchObject({ cardId: "a".repeat(48), revision: 1 });
    expect(taskCard).toHaveBeenCalledWith("session-a", "run-live-1", expect.objectContaining({ text: "Running" }),
      expect.any(AbortSignal), expect.any(Function));
    expect(errorData(await call(provider, "schedule_notify_current_run", {}))).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(errorData(await call(provider, "schedule_notify_current_run", {}, queued))).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(errorData(await call(provider, "schedule_silence_current_run", { runId: "run-queued" }, original))).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(resultData(await call(provider, "schedule_notify_current_run", {}, original))).toEqual({
      notified: true,
      runId: "run-live-1"
    });
    const restarted = new ScheduleRunNotificationController(store);
    expect(restarted.hasOverride("run-live-1")).toBe(true);
    expect(() => store.transaction(tx => {
      tx.updateRunState({ runId: "run-live-1", state: "completed", traceId: "test:rolled-back" });
      throw new Error("Abort terminal transaction");
    })).toThrow("Abort terminal transaction");
    expect(restarted.hasOverride("run-live-1")).toBe(true);
    store.updateRunState({ runId: "run-live-1", state: "completed", traceId: "test:completed:1" });
    expect(store.findScheduleRunByRunId("run-live-1")?.readAt).toBeUndefined();
    expect(restarted.hasOverride("run-live-1")).toBe(false);
    expect(hasExplicitTaskNotification(store, "session-a")).toBe(true);
    store.cancelQueueItem({ queueItemId: queued.inputQueueItem!.id, traceId: "cancel-queued" });
    expect(errorData(await card(original))).toMatchObject({ errorCode: "CARD_SCOPE_UNAVAILABLE" });
    expect(taskCard).toHaveBeenCalledOnce();

    const second = startRun("run-live-2");
    const liveProvider = new SchedulerToolBridgeProvider({ store, coordinator: () => undefined, hookScripts: new ScheduleHookScriptInstaller(), runNotifications: restarted });
    expect(resultData(await call(liveProvider, "schedule_silence_current_run", { runId: "run-live-2" }, second))).toEqual({
      silenced: true,
      runId: "run-live-2"
    });
    expect(runNotifications.hasOverride("run-live-2")).toBe(true);
    store.updateRunState({ runId: "run-live-2", state: "aborted", traceId: "test:aborted:2" });
    expect(restarted.hasOverride("run-live-2")).toBe(false);
    expect(hasExplicitTaskNotification(store, "session-a")).toBe(false);
    expect(errorData(await call(provider, "schedule_silence_current_run", { runId: "missing" })))
      .toMatchObject({ errorCode: "NOT_FOUND" });
  });

  it("returns self-correcting structured errors without leaking internal failures", async () => {
    const { provider } = fixture();
    expect(errorData(await call(provider, "schedule_create", {
      name: "Bad cron",
      prompt: "test",
      cronExpr: "not cron",
      timezone: "UTC"
    }))).toEqual({
      ok: false,
      errorCode: "INVALID_PARAMS",
      message: "cronExpr or timezone is invalid."
    });
    expect(errorData(await call(provider, "schedule_get", { id: "missing", hidden: "value" })))
      .toMatchObject({ errorCode: "INVALID_ARGS", message: "Unexpected argument: hidden." });
    expect(errorData(await call(provider, "schedule_create", {
      name: "Wrong runtime",
      prompt: "test",
      kind: "manual",
      agentKind: "other"
    }))).toMatchObject({ errorCode: "INVALID_ARGS" });
  });

  it("creates and edits scoped PR triggers with the original managed hook and warns about other bound reviews", async () => {
    const { store, provider } = fixture();
    const { command, filePath } = resultData(await call(provider, "schedule_set_pre_run_hook", {
      script: "process.exit(2)", scheduleName: "Check PR"
    })) as { command: string; filePath: string };
    const url = "https://github.com/acme/repo/pull/42";
    const input = {
      name: "Check reviews", prompt: "Check this PR", intervalMs: 60_000, bindToCurrentSession: true,
      preRunHook: { command, filePath }, prTrigger: { url: "https://github.com/Acme/Repo/pull/42/", change: "review" }
    };
    const created = resultData(await call(provider, "schedule_create", input)) as { id: string };
    expect(created).toMatchObject({
      targetSessionId: "session-a", prTrigger: { url, change: "review" },
      prTriggerPreRunHookWarning: { message: expect.stringMatching(/status only.*review.*discussion comments.*"any"/u) }
    });
    expect(created).not.toHaveProperty("multiPrSessionWarning");
    const updated = resultData(await call(provider, "schedule_update", { id: created.id, prTrigger: { url, change: "ci" } }));
    expect(updated).toMatchObject({ prTrigger: { url, change: "ci" } });
    expect(scheduleExtensionSnapshot(store.getSchedule(created.id).executionSnapshot).followPullRequest).toEqual({ url, change: "checks" });
    const second = resultData(await call(provider, "schedule_create", {
      ...input, prTrigger: { url: "https://git.team.example/group/project/-/merge_requests/7", change: "any" }
    }));
    expect(second).toMatchObject({ multiPrSessionWarning: {
      targetSessionId: "session-a", siblingSchedules: [{ id: created.id, name: "Check reviews", prUrls: [url] }]
    } });
    expect(second).not.toHaveProperty("prTriggerPreRunHookWarning");
    const removed = resultData(await call(provider, "schedule_update", { id: created.id, prTrigger: null }));
    expect(removed).not.toHaveProperty("prTrigger");
    expect(removed).not.toHaveProperty("multiPrSessionWarning");
    expect(scheduleExtensionSnapshot(store.getSchedule(created.id).executionSnapshot).followPullRequest).toBeUndefined();
  });

  it("rejects malformed, unbound, one-shot, cross-target and unavailable PR watches without saving them", async () => {
    const { store, provider } = fixture({ canFollowPullRequestInTask: () => false });
    const prTrigger = { url: "https://github.com/acme/repo/pull/42", change: "any" };
    const input = { name: "PR", prompt: "Check", manual: true, bindToCurrentSession: true, prTrigger };
    for (const patch of [
      { prTrigger: { ...prTrigger, url: "https://example.com/not-a-pr" } },
      { prTrigger: { ...prTrigger, change: "unknown" } },
      { prTrigger: { ...prTrigger, untrusted: true } },
      { prTrigger: { ...prTrigger, url: "https://git.team.example/group/repo/-/merge_requests/9" } },
      { bindToCurrentSession: false },
      { manual: false, runAt: NOW + 60_000 }
    ]) expect(errorData(await call(provider, "schedule_create", { ...input, ...patch }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(errorData(await call(provider, "schedule_create", {
      ...input, bindToCurrentSession: false, targetSessionId: "session-b"
    }))).toMatchObject({ errorCode: "INVALID_PARAMS" });
    expect(errorData(await call(provider, "schedule_create", input))).toMatchObject({ errorCode: "UNAVAILABLE" });
    expect(store.listSchedules()).toEqual([]);
  });

  it("explains selective GitHub PR hook timing only on successful edits to the bound schedule", async () => {
    const { store, provider } = fixture();
    const { id } = resultData(await call(provider, "schedule_create", {
      name: "Review changes", prompt: "Check the changes", manual: true, bindToCurrentSession: true
    })) as { id: string };
    // Cover a trigger already saved by the schedule editor before the hook tool runs.
    const setRule = (change: "any" | "review" | "checks", url = "https://github.com/acme/repo/pull/42") => {
      const current = store.getSchedule(id);
      store.upsertSchedule({ ...current, expectedRevision: current.revision,
        executionSnapshot: withScheduleExtensionSnapshot(current.executionSnapshot, {
          ...scheduleExtensionSnapshot(current.executionSnapshot), followPullRequest: { url, change }
        }) });
    };
    setRule("review");
    const update = async (patch: Record<string, unknown>) => resultData(await call(provider, "schedule_update", { id, ...patch }));
    expect(await update({ name: "Review only" })).not.toHaveProperty("prTriggerPreRunHookWarning");
    const installed = resultData(await call(provider, "schedule_set_pre_run_hook", { scheduleId: id, script: "process.exit(2)" }));
    expect(installed).toMatchObject({
      attached: true, test: { status: "skipped" },
      prTriggerPreRunHookWarning: { message: expect.stringMatching(/no timed checks.*review.*discussion comments.*"any".*enable a recurrence/) }
    });
    const denied = await call(provider, "schedule_update", { id, intervalMs: 60_000 }, context("session-b", "target-b"));
    expect(errorData(denied)).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(denied.structuredContent).not.toHaveProperty("prTriggerPreRunHookWarning");
    expect(await update({ intervalMs: 60_000 })).toMatchObject({
      prTriggerPreRunHookWarning: { message: expect.stringMatching(/status only.*skip the pre-run hook.*review.*"any"/) }
    });
    setRule("any");
    expect(await update({ name: "Any activity" })).not.toHaveProperty("prTriggerPreRunHookWarning");
    setRule("review", "https://git.team.example/group/project/-/merge_requests/7");
    expect(await update({ name: "Merge request" })).not.toHaveProperty("prTriggerPreRunHookWarning");
    setRule("checks");
    expect(await update({ name: "Check results" })).toMatchObject({
      prTriggerPreRunHookWarning: { message: expect.stringMatching(/status only.*checks.*"any"/) }
    });
    expect(await update({ preRunHook: null })).not.toHaveProperty("prTriggerPreRunHookWarning");
  });

  it("replaces a GUI command-only hook and preserves its timeout and skip result", async () => {
    const { store, provider } = fixture();
    const { id } = resultData(await call(provider, "schedule_create", baseCron())) as { id: string };
    const schedule = store.getSchedule(id);
    store.upsertSchedule({ ...schedule, expectedRevision: schedule.revision,
      executionSnapshot: withScheduleExtensionSnapshot(schedule.executionSnapshot, {
        ...scheduleExtensionSnapshot(schedule.executionSnapshot),
        preRunHook: { command: "node check.mjs", filePath: "", timeoutMs: 8_000 }
      }) });
    const installed = resultData(await call(provider, "schedule_set_pre_run_hook", {
      scheduleId: id, script: "process.exit(2)"
    })) as { filePath: string; command: string };
    expect(installed).toMatchObject({ attached: true, test: { status: "skipped", exitCode: 2 } });
    expect(readFileSync(installed.filePath, "utf8")).toBe("process.exit(2)\n");
    expect(scheduleExtensionSnapshot(store.getSchedule(id).executionSnapshot).preRunHook)
      .toEqual({ command: installed.command, filePath: installed.filePath, timeoutMs: 8_000 });
  });

  it("retains the active hook and removes the unclaimed draft on a Schedule revision or commit failure", async () => {
    const { store, provider } = fixture();
    const { id } = resultData(await call(provider, "schedule_create", baseCron())) as { id: string };
    const installed = resultData(await call(provider, "schedule_set_pre_run_hook", {
      scheduleId: id, script: "process.exit(0)"
    })) as { filePath: string };
    const saved = store.getSchedule(id);
    const marker = join(store.getTarget("target-a").descriptor.workspaceRoot, "self-test-finished");
    let edited = false;
    const stale = await call(provider, "schedule_set_pre_run_hook", {
      scheduleId: id, script: 'import { writeFileSync } from "node:fs"; writeFileSync("self-test-finished", "done");'
    }, { ...context("session-a", "target-a"), assertCurrent: () => {
      if (!edited && existsSync(marker)) {
        store.upsertSchedule({ ...saved, name: "Edited during self-test", expectedRevision: saved.revision });
        edited = true;
      }
    } });
    expect(errorData(stale)).toMatchObject({ errorCode: "STALE_SCOPE" });
    expect(store.getSchedule(id)).toMatchObject({ name: "Edited during self-test", executionSnapshot: saved.executionSnapshot });
    const directory = dirname(installed.filePath);
    expect(readdirSync(directory)).toEqual([basename(installed.filePath)]);

    vi.spyOn(store, "upsertSchedule").mockImplementationOnce(() => { throw new Error("Schedule commit failed"); });
    expect((await call(provider, "schedule_set_pre_run_hook", { scheduleId: id, script: "process.exit(2)" })).isError).toBe(true);
    expect(store.getSchedule(id).executionSnapshot).toEqual(saved.executionSnapshot);
    expect(readFileSync(installed.filePath, "utf8")).toBe("process.exit(0)\n");
    expect(readdirSync(directory)).toEqual([basename(installed.filePath)]);
  });
});

describe("SchedulerToolBridgeProvider plugin-acp unbind", () => {
  it("allows a plugin-acp schedule bound to a task to unbind via targetSessionId:null and run immediately", async () => {
    const runNowWithResult = vi.fn(async (scheduleId: string) => ({
      runId: `run-${scheduleId}`,
      status: "queued" as const
    }));
    const { store, provider } = fixture({ runNowWithResult });
    const acpBackendId = `plugin-acp-${"a".repeat(32)}`;
    const acpRoot = mkdtempSync(join(tmpdir(), "joko-scheduler-acp-"));
    temporaryRoots.push(acpRoot);
    store.upsertBackend({
      id: acpBackendId,
      displayName: "Plugin ACP Engine",
      version: "1.0.0",
      health: "healthy",
      adapterKind: "plugin-acp",
      instanceGeneration: 0,
      installationState: "installed",
      authenticationState: "authenticated",
      capabilities: new Map(),
      models: [],
      tools: [],
      diagnostics: []
    });
    store.upsertTarget({
      id: "target-acp",
      backendId: acpBackendId,
      displayName: "ACP Workspace",
      workspaceRoot: acpRoot,
      managed: false,
      trusted: true
    });
    store.createSession({
      id: "session-acp",
      backendId: acpBackendId,
      targetId: "target-acp",
      title: "ACP Task",
      binding: { opaqueRef: "acp-session", generation: 7 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: NOW,
      updatedAt: NOW
    });

    const acpCtx = context("session-acp", "target-acp");
    const created = resultData(await call(provider, "schedule_create", {
      ...baseCron(),
      targetSessionId: "session-acp"
    }, acpCtx)) as { id: string; targetSessionId?: string };
    expect(created.targetSessionId).toBe("session-acp");
    expect(store.getSchedule(created.id).sessionMode).toBe("bound");

    const unbound = resultData(await call(provider, "schedule_update", {
      id: created.id,
      targetSessionId: null
    }, acpCtx)) as { id: string; targetSessionId?: string; agentKind?: string };
    expect(unbound.targetSessionId).toBeUndefined();
    expect(unbound.agentKind).toBe(acpBackendId);
    const saved = store.getSchedule(created.id);
    expect(saved).toMatchObject({
      backendId: acpBackendId,
      sessionMode: "fresh"
    });
    expect(saved.sessionId).toBeUndefined();

    const runResult = resultData(await call(provider, "schedule_run_now", { id: created.id }, acpCtx)) as {
      scheduleId: string;
      runId: string;
      status?: string;
    };
    expect(runResult).toMatchObject({
      scheduleId: created.id,
      runId: `run-${created.id}`,
      status: "queued"
    });
    expect(runNowWithResult).toHaveBeenCalledWith(created.id, expect.any(String));
  });

  it("exposes modelGroup/taskModelGroupId across schedule_create, schedule_update and publicSchedule while forbidding script model groups", async () => {
    const { store, provider } = fixture();
    const created = resultData(await call(provider, "schedule_create", {
      ...baseCron(),
      modelGroup: "team-fast"
    })) as Record<string, unknown>;
    expect(created).toMatchObject({
      modelGroup: "team-fast",
      taskModelGroupId: "team-fast"
    });
    expect(created).not.toHaveProperty("model");
    expect(store.getSchedule(String(created["id"])).executionSnapshot).toMatchObject({
      taskModelGroupId: "team-fast"
    });

    expect(errorData(await call(provider, "schedule_create", {
      ...baseCron(),
      modelGroup: "team-fast",
      executionMode: "script",
      scriptConfig: { command: "node check.mjs", capabilities: [] }
    }))).toMatchObject({ errorCode: "INVALID_PARAMS" });

    const cleared = resultData(await call(provider, "schedule_update", {
      id: created["id"],
      modelGroup: null,
      providerId: "provider-a",
      model: "model-a"
    })) as Record<string, unknown>;
    expect(cleared).not.toHaveProperty("modelGroup");
    expect(cleared).not.toHaveProperty("taskModelGroupId");
    expect(cleared).toMatchObject({ providerId: "provider-a", model: "model-a" });
  });

  it("enforces strict expectedRunId fencing in schedule_notify_current_run with zero fallback", async () => {
    const { store, provider, runNotifications } = fixture();
    const created = resultData(await call(provider, "schedule_create", {
      ...baseCron(),
      silentWhenIdle: true
    })) as { id: string };
    const scheduleId = created.id;
    store.runOperation({ id: "op-live", kind: "schedule_test_input", body: { runId: "run-live" } }, (tx) => {
      tx.createRun({ id: "run-live", sessionId: "session-a", source: "schedule", state: "queued", createdAt: NOW });
      tx.createAttempt({ id: "attempt-live", runId: "run-live", ordinal: 1, generation: 7, startedAt: NOW });
      tx.enqueueQueueItem({
        id: "queue-live",
        sessionId: "session-a",
        runId: "run-live",
        attemptId: "attempt-live",
        operationId: "op-live",
        disposition: "prompt",
        body: { text: "daily prompt", images: [], files: [], mentions: [], disposition: "prompt" },
        createdAt: NOW
      });
      tx.recordScheduleRun(scheduleId, "run-live", "queued", undefined, NOW);
      const backendGen = tx.getBackend("backend-a").descriptor.instanceGeneration;
      tx.claimNextQueueItem({ sessionId: "session-a", backendInstanceGeneration: backendGen });
      tx.updateRunState({ runId: "run-live", state: "running", activeAttemptId: "attempt-live", traceId: "start:run-live" });
      return { runId: "run-live" };
    });

    const liveContext: BridgeToolCallContext = {
      ...context("session-a", "target-a"),
      inputQueueItem: { id: "queue-live", runId: "run-live", attemptId: "attempt-live" }
    };

    expect(errorData(await call(provider, "schedule_notify_current_run", {
      runId: "run-live",
      expectedRunId: "run-other"
    }, liveContext))).toMatchObject({ errorCode: "INVALID_PARAMS" });
    expect(runNotifications.hasOverride("run-live")).toBe(false);

    expect(errorData(await call(provider, "schedule_notify_current_run", {
      expectedRunId: "run-stale"
    }, liveContext))).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(runNotifications.hasOverride("run-live")).toBe(false);

    expect(resultData(await call(provider, "schedule_notify_current_run", {
      expectedRunId: "run-live"
    }, liveContext))).toEqual({ notified: true, runId: "run-live" });
    expect(runNotifications.hasOverride("run-live")).toBe(true);
  });
});

function fixture(coordinatorOverrides: Partial<SchedulerToolCoordinator> = {}, hookScripts = new ScheduleHookScriptInstaller(), now = () => NOW) {
  const store = new OperationalStore(":memory:");
  openStores.push(store);
  const workspaceBase = mkdtempSync(join(tmpdir(), "joko-scheduler-tools-"));
  temporaryRoots.push(workspaceBase);
  store.upsertBackend({
    id: "backend-a",
    displayName: "Backend A",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  for (const [id, trusted] of [["target-a", true], ["target-b", true], ["target-untrusted", false]] as const) {
    const workspaceRoot = join(workspaceBase, id);
    mkdirSync(workspaceRoot, { recursive: true });
    store.upsertTarget({
      id,
      backendId: "backend-a",
      displayName: id,
      workspaceRoot,
      managed: false,
      trusted
    });
  }
  store.createSession({
    id: "session-a",
    backendId: "backend-a",
    targetId: "target-a",
    title: "Session A",
    binding: { opaqueRef: "session-a.jsonl", generation: 7 },
    pinned: false,
    archived: false,
    permissionMode: "auto",
    planMode: true,
    providerId: "provider-a",
    modelId: "model-a",
    effort: "high",
    fastMode: true,
    createdAt: NOW,
    updatedAt: NOW
  });
  store.createSession({
    id: "session-b",
    backendId: "backend-a",
    targetId: "target-b",
    title: "Session B",
    binding: { opaqueRef: "session-b.jsonl", generation: 7 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: NOW,
    updatedAt: NOW
  });
  const coordinator: SchedulerToolCoordinator = {
    canFollowPullRequestInTask: id => id === "session-a",
    runNowWithResult: async () => ({ runId: "run-default", sessionId: "session-a" }),
    ...coordinatorOverrides
  };
  const runNotifications = new ScheduleRunNotificationController(store);
  return {
    store,
    coordinator,
    runNotifications,
    provider: new SchedulerToolBridgeProvider({
      store,
      coordinator: () => coordinator,
      hookScripts,
      runNotifications,
      now
    })
  };
}

async function call(
  provider: SchedulerToolBridgeProvider,
  name: string,
  input: Readonly<Record<string, unknown>>,
  callContext = context("session-a", "target-a")
): Promise<McpCallResult> {
  return provider.callTool(name, input, undefined, callContext);
}

function context(sessionId: string, targetId: string): BridgeToolCallContext {
  return { sessionId, targetId, generation: 7 };
}

function baseCron(): Readonly<Record<string, unknown>> {
  return {
    name: "Daily",
    prompt: "daily prompt",
    cronExpr: "0 9 * * *",
    timezone: "UTC"
  };
}

function resultData(result: McpCallResult): unknown {
  expect(result.isError).toBe(false);
  return result.structuredContent?.["data"];
}

function errorData(result: McpCallResult): Readonly<Record<string, unknown>> {
  expect(result.isError).toBe(true);
  return result.structuredContent ?? {};
}
