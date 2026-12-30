import { clone, create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { CollaborationGoalTreeSchema, CollaborationGoalStatus, CollaborationWorkerStatus, PermissionMode, encodeModelSpeed, type CollaborationService } from "@joko/contracts";
import type { Client } from "@connectrpc/connect";
import { describe, expect, it, vi } from "vitest";
import { CollaborationInterruptStopOutcome, PairedWorkerSchema, PairedWorkerOperationState, GetPairedWorkerOperationResponseSchema } from "@joko/contracts";
import { mobilePairedActions, mobilePairedOperation, mobilePairedOutcome, ownsMobilePairedOperation, pairedWorkerUpdate, validPairedOperation } from "./mobile-paired-workers";
import { createMobileCollaborationRpc, mobileWorkerInitialTask, mobileWorkerLabel, normalizeMobileWorkerForm, projectMobileCollaborationTree, type MobileWorkerForm, type MobileWorkerTarget } from "./mobile-collaboration";
import { MobileWorkerStorage, mobileWorkerFormIdentity } from "./mobile-worker-storage";

const tree = () => create(CollaborationGoalTreeSchema, {
  goal: { goalId: "goal", leadId: "lead", leadSessionId: "task", backendId: "backend", targetId: "target", sessionGeneration: 7n,
    backendInstanceGeneration: 2n, title: "Team", objective: "Coordinate work", status: CollaborationGoalStatus.ACTIVE,
    createdAt: { seconds: 1_792_000_000n }, updatedAt: { seconds: 1_792_000_001n }, revision: { value: 3n } },
  workers: [{ workerId: "worker", goalId: "goal", sessionId: "worker-task", sessionGeneration: 9n, backendInstanceGeneration: 2n,
    label: "developer", role: "developer", assignment: "", route: { backendId: "backend", targetId: "target", permissionMode: PermissionMode.AUTO },
    status: CollaborationWorkerStatus.IDLE, createdAt: { seconds: 1_792_000_000n }, updatedAt: { seconds: 1_792_000_001n }, revision: { value: 2n } }]
});
const form = { role: "developer", targetId: "target", initialTask: "", permissionMode: PermissionMode.AUTO };
describe("mobile collaboration contract and local recovery", () => {
  it("binds paired commands to the selected Worker and separates its execution route from the original action receipt", () => {
    const worker = create(PairedWorkerSchema, { workerId: "paired", deviceId: "device", deviceName: "Executing computer", label: "Reviewer", role: "review", state: "ready",
      project: { serverId: "server", targetId: "project", backendId: "pi", providerId: "private-provider", modelId: "model" },
      revision: { value: 8n }, executionDeviceReachable: true, executionTurnRunning: false });
    const goal = create(CollaborationGoalTreeSchema, { goal: { goalId: "goal", leadSessionId: "lead" } }).goal!;
    expect(mobilePairedActions({ ...worker, executionDeviceReachable: undefined })).toEqual([]);
    expect(mobilePairedActions({ ...worker, executionDeviceReachable: false })).not.toContain("interrupt");
    expect(mobilePairedActions(worker)).not.toContain("stop");
    const running = { ...worker, executionTurnRunning: true };
    const stop = pairedWorkerUpdate(goal, running, { kind: "stop" }, "stop-operation");
    expect(stop.command).toMatchObject({ case: "update", value: {
      workerId: "paired", expectedRevision: { value: 8n }, action: { case: "stop", value: true }
    } });
    const stopping = mobilePairedOperation(stop, { deviceId: "phone", profileId: "saved", connectionId: "conn",
      serverId: "lead-node", origin: "https://lead.local" });
    expect(validPairedOperation(stopping)).toBe(true);
    const schema = GetPairedWorkerOperationResponseSchema;
    const response = create(schema, { operationId: "stop-operation", workerId: "paired",
      state: PairedWorkerOperationState.APPLIED, interruptReceipt: { operationId: "stop-operation",
        stopOutcome: CollaborationInterruptStopOutcome.STOPPED } });
    const receipt = fromBinary(schema, toBinary(schema, response));
    expect(receipt.queueItemId).toBeUndefined();
    expect(receipt.interruptReceipt?.queueItemId).toBe("");
    expect(mobilePairedOutcome(receipt, "stop-operation", stopping)).toBe("applied");
    const explicitQueue = fromBinary(schema, toBinary(schema, { ...response, queueItemId: "" }));
    expect(() => mobilePairedOutcome(explicitQueue, "stop-operation", stopping)).toThrow("did not confirm");
    expect(() => mobilePairedOutcome({ ...receipt, queueItemId: "replacement" }, "stop-operation", stopping)).toThrow("did not confirm");
    expect(() => mobilePairedOutcome({ ...receipt, interruptReceipt: { ...receipt.interruptReceipt!, queueItemId: "replacement" } },
      "stop-operation", stopping)).toThrow("did not confirm");
    expect(() => mobilePairedOutcome({ ...receipt, interruptReceipt: undefined }, "stop-operation", stopping)).toThrow("did not confirm");
    const state = { ...worker, state: "sending" };
    expect(mobilePairedActions(state)).toContain("retry");
    for (const action of [{ kind: "send", message: " original " }, { kind: "interrupt", message: " replacement " }, { kind: "release" }, { kind: "archive" }, { kind: "retry" }] as const) {
      const request = pairedWorkerUpdate(goal, action.kind === "retry" ? state : worker, action, "operation");
      expect(request).toMatchObject({ operationId: "operation", goalId: "goal", callerLeadSessionId: "lead", command: { case: "update", value: { workerId: "paired",
        expectedRevision: { value: 8n }, action: { case: action.kind, value: action.kind === "send" || action.kind === "interrupt" ? action.message.trim() : true } } } });
      const owner = { deviceId: "phone", profileId: "saved", connectionId: "conn", serverId: "lead-node", origin: "https://lead.local" };
      const record = mobilePairedOperation(request, owner);
      expect(validPairedOperation(record)).toBe(true);
      expect(validPairedOperation({ ...record, message: "private" })).toBe(false);
      expect(validPairedOperation({ ...record, ownerDigest: undefined })).toBe(false);
      for (const other of [{ deviceId: "other-phone" }, { profileId: "replaced" }, { serverId: "another-node" }, { origin: "https://another.local" }]) {
        expect(ownsMobilePairedOperation(record, { ...owner, ...other })).toBe(false);
      }
      const pinned = { ...owner, endpointPublicKey: "verified-key" }, pinnedRecord = mobilePairedOperation(request, pinned);
      expect(ownsMobilePairedOperation(pinnedRecord, { ...pinned, origin: "https://verified-second-route.local" })).toBe(true);
      expect(ownsMobilePairedOperation(pinnedRecord, { ...pinned, endpointPublicKey: "replaced-key" })).toBe(false);
      const applied = create(GetPairedWorkerOperationResponseSchema, { operationId: "operation", workerId: "paired", state: PairedWorkerOperationState.APPLIED, queueItemId: "q",
        ...(action.kind === "interrupt" && { interruptReceipt: { operationId: "operation", queueItemId: "q", stopOutcome: CollaborationInterruptStopOutcome.UNCONFIRMED } }) });
      expect(mobilePairedOutcome(applied, "operation", record)).toBe("applied");
      expect(() => mobilePairedOutcome({ ...applied, workerId: "unrelated" }, "operation", record)).toThrow("Another Worker");
      if (action.kind === "interrupt") expect(() => mobilePairedOutcome({ ...applied, interruptReceipt: undefined }, "operation", record)).toThrow("did not confirm");
    }
    expect(() => pairedWorkerUpdate(goal, { ...worker, state: "released" }, { kind: "send", message: "late" }, "late-operation")).toThrow("cannot accept");
  });
  it("normalizes optional tasks without turning pending lead text into a worker assignment", () => {
    expect(normalizeMobileWorkerForm({ ...form, role: "  reviewer  " })).toMatchObject({ role: "reviewer", initialTask: "" });
    expect(mobileWorkerInitialTask("", "Lead input")).toBe("");
    expect(mobileWorkerInitialTask("Review files", "Lead input")).toContain("do not treat it as a replacement task.\nLead input");
    expect(mobileWorkerLabel("developer", tree().workers)).toBe("developer-2");
    expect(() => normalizeMobileWorkerForm({ ...form, role: "x".repeat(33) })).toThrow();
  });
  it("projects a ready waiting worker and rejects foreign membership, parent cycles and route collisions", () => {
    const value = tree(); expect(projectMobileCollaborationTree(value, "goal", "worker-task").workers[0]?.assignment).toBe("");
    expect(() => projectMobileCollaborationTree(value, "goal", "foreign")).toThrow("another task");
    const cycle = tree(); cycle.workers[0]!.parentWorkerId = "worker"; expect(() => projectMobileCollaborationTree(cycle, "goal", "task")).toThrow("parent");
    const duplicate = tree(); duplicate.workers.push({ ...duplicate.workers[0]!, workerId: "duplicate" });
    expect(() => projectMobileCollaborationTree(duplicate, "goal", "task")).toThrow("worker");
  });
  it("submits a saved Worker group and requires the same binding on the returned route", async () => {
    const result = tree(), worker = result.workers[0]!;
    worker.route = { ...worker.route!, taskModelGroupId: "review", providerId: "selected", modelId: "vision" };
    const createWorker = vi.fn(async () => ({ tree: result, worker }));
    const rpc = createMobileCollaborationRpc({ createCollaborationWorker: createWorker } as unknown as Client<typeof CollaborationService>,
      "task", 7n, signal => signal.throwIfAborted());
    const draft = { ...form, taskModelGroupId: "review" }, signal = new AbortController().signal;
    await rpc.createWorker(result.goal!, draft, "developer", "group-worker", signal);
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ taskModelGroupId: "review" }), { signal });
    expect(() => normalizeMobileWorkerForm({ ...draft, model: { providerId: "p", modelId: "m", fastMode: false } })).toThrow();
    worker.route.taskModelGroupId = "other";
    await expect(rpc.createWorker(result.goal!, draft, "developer", "changed", signal)).rejects.toThrow("requested role and route");
  });
  it.each(["fast", "ULTRAFAST", 0, null, undefined])("rejects an unknown worker model speed %s", speed => {
    expect(() => normalizeMobileWorkerForm({ ...form, model: { providerId: "provider", modelId: "model",
      fastMode: speed as unknown as NonNullable<MobileWorkerForm["model"]>["fastMode"] } })).toThrow("selected worker model");
  });
  it.each([false, true, "ultrafast"] as const)("sends empty initial work and exact speed %s while rejecting altered results or retired writes", async speed => {
    const result = tree(); result.workers[0]!.route = { ...result.workers[0]!.route!, providerId: "provider", modelId: "model", effort: "high", ...encodeModelSpeed(speed) };
    const createWorker = vi.fn(async () => ({ tree: result, worker: result.workers[0] }));
    const rpc = createMobileCollaborationRpc({ createCollaborationWorker: createWorker } as unknown as Client<typeof CollaborationService>, "task", 7n, signal => signal.throwIfAborted());
    const exact = { ...form, model: { providerId: "provider", modelId: "model", effortId: "high", fastMode: speed } }, signal = new AbortController().signal;
    await rpc.createWorker(result.goal!, exact, "developer", "request", signal);
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ operationId: "request", callerLeadSessionId: "task", assignment: "", providerId: "provider", effort: "high", ...encodeModelSpeed(speed) }), { signal });
    result.workers[0]!.route!.modelId = "foreign";
    await expect(rpc.createWorker(result.goal!, exact, "developer", "other", signal)).rejects.toThrow("requested role and route");
    const retired = new AbortController(); retired.abort(); await expect(rpc.createWorker(result.goal!, exact, "developer", "retired", retired.signal)).rejects.toThrow();
    expect(createWorker).toHaveBeenCalledTimes(2);
  });
  it("remembers only one Worker model or group per profile and Backend without retaining private form text", async () => {
    const values = new Map<string, string>();
    const storage = new MobileWorkerStorage({ getItem: async key => values.get(key) ?? null,
      setItem: async (key, value) => { values.set(key, value); }, removeItem: async key => { values.delete(key); } });
    const model = { providerId: "provider", modelId: "base", fastMode: false };
    const target: MobileWorkerTarget = { id: "target", name: "Project", backendId: "backend", backendName: "Backend",
      models: [], defaultModel: model, permissionModes: [PermissionMode.ASK, PermissionMode.AUTO], canSetEffort: true, canSetFastMode: true,
      modelGroups: { ownerKey: "profile-target", list: async () => ({ revision: "5", groups: [{ id: "review", name: "Review" }] }) } };
    await storage.remember("profile", target, { ...form, role: "Private role", initialTask: "Private task", taskModelGroupId: "review" });
    const reopened = new MobileWorkerStorage(storage.driver);
    expect(await reopened.defaults("profile", [target], target.id)).toEqual({ ...form, taskModelGroupId: "review" });
    expect([...values.values()].join("")).not.toContain("Private");
    for (const [profile, other] of [["different", target], ["profile", { ...target, backendId: "other" }]] as const) {
      expect(await reopened.defaults(profile, [other], target.id)).toEqual({ ...form, followDefault: true, permissionMode: PermissionMode.ASK, model });
    }
    expect(await reopened.defaults("profile", [{ ...target, modelGroups: undefined }], target.id)).toEqual({ ...form, model });
    await reopened.remember("profile", target, { ...form, model });
    expect(await storage.defaults("profile", [target], target.id)).toEqual({ ...form, model });
  });
  it("orders Worker preference changes from separate forms without dropping a Backend or reviving a removed profile", async () => {
    const values = new Map<string, string>();
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const driver = { getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        if (value.includes("delayed-group")) { started.resolve(); await finish.promise; }
        values.set(key, value);
      }, removeItem: async (key: string) => { values.delete(key); } };
    const first = new MobileWorkerStorage(driver), second = new MobileWorkerStorage(driver);
    const target: MobileWorkerTarget = { id: "target", name: "Project", backendId: "first", backendName: "First",
      models: [], permissionModes: [PermissionMode.ASK], canSetEffort: false, canSetFastMode: false,
      modelGroups: { ownerKey: "profile", list: async () => ({ revision: "5", groups: [] }) } };
    const other = { ...target, backendId: "second" };
    await Promise.all([first.remember("profile", target, { ...form, taskModelGroupId: "first-group" }),
      second.remember("profile", other, { ...form, taskModelGroupId: "second-group" })]);
    expect.soft((await first.defaults("profile", [target], target.id))?.taskModelGroupId).toBe("first-group");
    expect((await second.defaults("profile", [other], target.id))?.taskModelGroupId).toBe("second-group");
    await first.remember("retained", target, { ...form, taskModelGroupId: "retained-group" });
    const write = first.remember("profile", target, { ...form, taskModelGroupId: "delayed-group" });
    await started.promise;
    const removing = second.clearProfile({ profileId: "profile", connectionId: "connection", serverId: "server",
      deviceId: "phone", origin: "https://node.local", displayName: "Phone", endpointPublicKey: "node-key" });
    const reopen = first.defaults("profile", [target], target.id);
    finish.resolve();
    await Promise.all([write, removing]);
    expect.soft((await reopen)?.taskModelGroupId).toBeUndefined();
    expect((await second.defaults("profile", [target], target.id))?.taskModelGroupId).toBeUndefined();
    expect((await first.defaults("retained", [target], target.id))?.taskModelGroupId).toBe("retained-group");
  });
  it("remembers route settings without role/task text and converges stale preferences against the current catalog", async () => {
    const values = new Map<string, string>(), storage = new MobileWorkerStorage({ getItem: async key => values.get(key) ?? null, setItem: async (key, value) => { values.set(key, value); }, removeItem: async key => { values.delete(key); } });
    const target: MobileWorkerTarget = { id: "target", name: "Project", backendId: "backend", backendName: "Backend", models: [], permissionModes: [PermissionMode.ASK, PermissionMode.AUTO], canSetEffort: true, canSetFastMode: true };
    await storage.remember("profile", target, { ...form, role: "Private role", initialTask: "Private initial task", model: { providerId: "provider", modelId: "removed-model", fastMode: true } });
    const raw = [...values.values()][0]!; expect(raw).not.toContain("Private");
    expect(await storage.defaults("profile", [target], target.id)).toEqual(form);
    expect(await storage.defaults("other-profile", [target], target.id)).toEqual({ ...form, followDefault: true, permissionMode: PermissionMode.ASK });
    expect(await storage.defaults("other-profile", [{ ...target, defaultPermissionMode: PermissionMode.AUTO }], target.id)).toEqual({ ...form, followDefault: true });
    expect(await storage.defaults("profile", [{ ...target, permissionModes: [PermissionMode.ASK] }], target.id)).toEqual({ ...form, permissionMode: PermissionMode.ASK });
    const model = { providerId: "provider", modelId: "chosen", fastMode: "ultrafast" } as const;
    const route = { ...model, key: "chosen", backendId: "backend", providerName: "Provider", displayName: "Chosen", family: "",
      contextWindowTokens: 0n, maximumOutputTokens: 0n, efforts: [], supportsFastMode: false, supportsUltrafastMode: true };
    const catalog = { ...target, models: [route], defaultModel: { ...model, modelId: "default", fastMode: false } };
    await storage.remember("profile", catalog, { ...form, model });
    expect((await storage.defaults("profile", [catalog], target.id))?.model).toEqual(model);
    await storage.remember("profile", catalog, { ...form, model, followDefault: true });
    const reopened = new MobileWorkerStorage(storage.driver);
    expect(await reopened.defaults("profile", [catalog], target.id)).toEqual({
      ...form, model, followDefault: true, permissionMode: PermissionMode.ASK
    });
    expect(await reopened.defaults("profile", [{ ...catalog, defaultPermissionMode: PermissionMode.AUTO }], target.id))
      .toEqual({ ...form, model, followDefault: true });
    expect((await storage.defaults("profile", [{ ...catalog, models: [{ ...route, supportsUltrafastMode: false }] }], target.id))?.model)
      .toEqual({ ...model, fastMode: false });
    const identity = mobileWorkerFormIdentity({ profileId: "profile", connectionId: "connection", serverId: "node", deviceId: "phone",
      origin: "https://node.local", displayName: "Phone" }, "task", "7");
    await storage.save(identity, { ...form, initialTask: "Recover this work" });
    expect(await storage.read(identity)).toMatchObject({ initialTask: "Recover this work" });
    expect(await storage.read({ ...identity, generation: "8" })).toBeUndefined();
    await storage.clear({ ...identity, connectionId: "replacement" }); expect(await storage.read(identity)).toBeDefined();
    await storage.clear(identity); expect(await storage.read(identity)).toBeUndefined();
  });
  it("isolates Worker forms by device and runtime across reconnects and late receipts", async () => {
    const values = new Map<string, string>();
    const driver = { getItem: async (key: string) => values.get(key) ?? null, setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); } };
    const original = { profileId: "same", connectionId: "same", serverId: "same", deviceId: "same", origin: "https://node.local", displayName: "Phone", endpointPublicKey: "node-key" };
    const own = mobileWorkerFormIdentity(original, "task", "7"), other = mobileWorkerFormIdentity({ ...original, endpointPublicKey: "another-key" }, "task", "7");
    const storage = new MobileWorkerStorage(driver);
    const scoped = { ...form, sourceScope: JSON.stringify([own.ownerDigest, "lead", "worker"]), initialTask: "Private assignment" };
    await storage.save(own, scoped);
    expect(await storage.read(other)).toBeUndefined();
    expect(await storage.read(mobileWorkerFormIdentity(original, "task", "8"))).toBeUndefined();
    await storage.clear(other);
    expect(await storage.read(own)).toEqual(scoped);
    await storage.bind(own, scoped, "first");
    const reconnect = mobileWorkerFormIdentity({ ...original, origin: "https://verified-other-route.local" }, "task", "7");
    expect(await storage.read(reconnect)).toEqual(scoped);
    const later = { ...form, initialTask: "Later private assignment" }, foreign = { ...form, initialTask: "Another user" };
    await storage.save(own, later); await storage.save(other, foreign);
    await new MobileWorkerStorage(driver).clear(reconnect, "first");
    expect(await storage.read(own)).toEqual(later); expect(await storage.read(other)).toEqual(foreign);
    await storage.bind(own, later, "second"); await storage.clear(own, "second");
    expect(await storage.read(own)).toBeUndefined(); expect(await storage.read(other)).toEqual(foreign);
  });
});
