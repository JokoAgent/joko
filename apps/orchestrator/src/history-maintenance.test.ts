import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { EventPayload, SessionDescriptor } from "@joko/core";
import { OperationalStore, operationBodyHash, type ConnectionRecord } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { registerConnectServices } from "./connect-services.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { HistoryMaintenance, type HistoryBindingPreparation, type HistoryBindingReplacement } from "./history-maintenance.js";
import { cleanHistoryMaintenanceCopy, HistoryWorkCancelledError } from "./history-maintenance-worker.js";
import { SessionHost } from "./session-host.js";

const NOW = 1_000_000_000;
const OLD = 1_000;
const RECENT = NOW - 24 * 60 * 60_000;
const historyOwnerKey = "history-cleanup-fixture-owner";
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("HistoryMaintenance", () => {
  it("physically cleans frozen history, resets eligible active context, and retains files and task entries", async () => {
    const fixture = createFixture();
    createTask(fixture.store, "active-old", "active", OLD, visible("active private history"));
    createTask(fixture.store, "archived-old", "archived", OLD, visible("archived private history"));
    createTask(fixture.store, "deleted-old", "deleted", OLD, visible("deleted private history"));
    createTask(fixture.store, "archived-recent", "archived", RECENT, visible("recent retained history"));
    fixture.store.putObjective({ sessionId: "active-old", text: "private objective", updatedAt: OLD });
    addTerminalTurn(fixture.store, "active-old", () => bindObjectiveToAcceptedTurn(fixture.store, "active-old"));
    const retainedDerivation = reserveDerivedBinding(fixture.store, "active-old", "retained-derivation", {
      opaqueRef: "native/unadopted.jsonl", nativeSessionId: "unadopted", generation: 1
    });
    fixture.store.appendEvent({
      backendId: "runtime", targetId: "target-1", sessionId: "active-old",
      operationId: retainedDerivation.operationId, generation: 0, emittedAt: OLD,
      traceId: "derived-receipt-history", payload: { type: "session_changed" }
    });
    fixture.store.putArtifact({
      id: "artifact-retained",
      sha256: "a".repeat(64),
      byteLength: 42,
      mimeType: "text/plain",
      fileName: "retained.txt",
      storageKey: "managed/retained.txt",
      sessionId: "active-old",
      runId: "run-active-old",
      metadata: { source: "test" },
      createdAt: OLD
    });

    const sourceBinding = fixture.store.getSession("active-old").descriptor.binding;
    let replacement: HistoryBindingReplacement | undefined;
    const prepareBindings = vi.fn(async (requests: readonly {
      readonly sessionId: string;
      readonly operationId: string;
      readonly source: SessionDescriptor["binding"];
    }[]) => {
      const request = requests[0]!;
      replacement = {
        ...request,
        replacement: {
          opaqueRef: "native/active-old-empty.jsonl",
          nativeSessionId: "native-active-old-empty",
          generation: 1
        }
      };
      return [replacement];
    });
    const release = vi.fn();
    const removeSessionHistory = vi.fn(async () => undefined);
    const maintenance = new HistoryMaintenance({
      store: fixture.store,
      activeSessions: { prepare: prepareBindings, release },
      externalRecords: { removeSessionHistory },
      now: () => NOW,
      workDatabase: async (input) => cleanHistoryMaintenanceCopy(input)
    });

    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    expect(scan).toMatchObject({
      activeTaskCount: 1,
      archivedTaskCount: 1,
      deletedTaskCount: 1,
      messageCount: 3
    });

    const outcome = await maintenance.cleanup(scan.scanId, true, fixture.connection);
    expect(outcome).toMatchObject({
      outcome: "completed",
      result: {
        activeTaskCount: 1,
        archivedTaskCount: 1,
        deletedTaskCount: 1,
        messageCount: 3,
        backupCreated: true,
        skippedTaskCount: 0
      }
    });
    expect(prepareBindings).toHaveBeenCalledWith([expect.objectContaining({
      sessionId: "active-old",
      source: sourceBinding
    })], expect.any(Function));
    expect(release).toHaveBeenCalledWith(["active-old"]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(removeSessionHistory).toHaveBeenCalledWith(["active-old", "archived-old", "deleted-old"]);
    expect(existsSync(`${fixture.filePath}.history-backup`)).toBe(true);

    if (replacement === undefined) throw new Error("Expected the active binding replacement.");
    expect(fixture.store.getSession("active-old").descriptor.binding).toEqual(replacement.replacement);
    expect(fixture.store.getSession("archived-old").descriptor.archived).toBe(true);
    expect(fixture.store.getSession("deleted-old").descriptor.deletedAt).toBeDefined();
    expect(fixture.store.getArtifact("artifact-retained")).toMatchObject({
      blob: { fileName: "retained.txt" },
      sessionId: "active-old"
    });
    expect(fixture.store.getArtifact("artifact-retained").runId).toBeUndefined();
    expect(fixture.store.findObjective("active-old")).toBeUndefined();
    expect(fixture.store.findOperation("operation-active-old")).toBeUndefined();
    expect(fixture.store.getOperation(retainedDerivation.operationId).status).toBe("failed");
    expect(fixture.store.findNativeSessionDerivation(retainedDerivation.operationId)?.state).toBe("recorded");
    for (const [index, binding] of [replacement.source, replacement.replacement].entries()) {
      expect(() => reserveDerivedBinding(fixture.store, "archived-recent", `reject-adopted-${index}`, binding))
        .toThrow("An adopted native binding cannot belong to derivation cleanup.");
    }
    expect(fixture.store.listQueueItems({ sessionId: "active-old" })).toEqual([]);
    expect(fixture.store.listRuns({ sessionId: "active-old", includeCleared: true })).toEqual([]);
    for (const sessionId of ["active-old", "archived-old", "deleted-old"]) {
      expect(fixture.store.searchSessionMessages({
        scope: { sessionId },
        query: "private history"
      }).matches).toEqual([]);
    }
    expect(fixture.store.searchSessionMessages({
      scope: { targetId: "target-1" },
      query: "recent retained history"
    }).matches).toHaveLength(1);

    for (const sessionId of ["active-old", "archived-old", "deleted-old"]) {
      expect(fixture.store.listEvents({ sessionId }).map((event) => event.payload)).toEqual([
        { type: "history_pruned", activeContextReset: sessionId === "active-old" }
      ]);
    }
    expect(fixture.store.listEvents({ sessionId: "archived-recent" }).map((event) => event.payload.type))
      .toContain("message_complete");

    const backup = new DatabaseSync(`${fixture.filePath}.history-backup`, { readOnly: true });
    try {
      expect(backup.prepare("SELECT COUNT(*) AS count FROM artifacts WHERE id = 'artifact-retained'").get())
        .toEqual({ count: 1 });
      expect(backup.prepare(
        "SELECT COUNT(*) AS count FROM events WHERE json_extract(payload_json, '$.payload.type') = 'message_complete'"
      ).get()).toEqual({ count: 4 });
    } finally {
      backup.close();
    }
  });

  it("keeps yesterday's reply in an old task and fences new events by sequence at confirmation", async () => {
    const { store, connection } = createFixture();
    for (const id of ["recent-reply", "after-scan"]) createTask(store, id, "active", OLD, visible("old answer"));
    const answer = (sessionId: string, emittedAt: number) => store.appendEvent({
      sessionId, targetId: "target-1", backendId: "runtime", generation: 0, emittedAt,
      traceId: sessionId, payload: visible("new answer")
    });
    answer("recent-reply", RECENT);
    const maintenance = new HistoryMaintenance({ store, now: () => NOW,
      activeSessions: { prepare: async ([request]) => [{ ...request!, replacement: { opaqueRef: "fresh", generation: 1 } }],
        release: () => undefined, discard: async () => undefined },
      workDatabase: async input => cleanHistoryMaintenanceCopy(input) });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    expect(scan).toMatchObject({ activeTaskCount: 1, messageCount: 1 });
    answer("after-scan", OLD);
    expect(await maintenance.cleanup(scan.scanId, false, connection)).toMatchObject({
      outcome: "completed", result: { messageCount: 0, skippedTaskCount: 1 }
    });
    for (const id of ["recent-reply", "after-scan"]) {
      expect(store.listEvents({ sessionId: id }).filter(event => event.payload.type === "message_complete")).toHaveLength(2);
      expect(store.getSession(id).descriptor.binding.generation).toBe(0);
    }
  });

  it.each([
    ["1-month", "2026-03-31", "2026-02-28"],
    ["1-month", "2024-03-31", "2024-02-29"],
    ["3-months", "2026-05-31", "2026-02-28"],
    ["6-months", "2026-03-31", "2025-09-30"]
  ] as const)("clamps %s before %s to the last available UTC day %s", async (retention, today, cutoff) => {
    const { store, connection } = createFixture();
    const noon = (day: string) => Date.parse(day + "T12:00:00.123Z");
    createTask(store, "at-cutoff", "archived", noon(cutoff), visible("old enough"));
    createTask(store, "after-cutoff", "archived", noon(cutoff) + 1, visible("keep me"));
    const maintenance = new HistoryMaintenance({ store, now: () => noon(today),
      activeSessions: { prepare: async () => [], release: () => undefined },
      workDatabase: async input => cleanHistoryMaintenanceCopy(input) });
    const scan = maintenance.scan({ retention, includeActiveTasks: false });
    expect(scan).toMatchObject({ olderThan: noon(cutoff), archivedTaskCount: 1 });
    expect(await maintenance.cleanup(scan.scanId, false, connection)).toMatchObject({ result: { messageCount: 1 } });
    expect(store.listEvents({ sessionId: "after-cutoff" }).map(event => event.payload)).toContainEqual(visible("keep me"));
  });

  it("skips a task whose status or native binding changed after the scan", async () => {
    const fixture = createFixture();
    createTask(fixture.store, "archived-old", "archived", OLD, visible("keep after change"));
    const maintenance = new HistoryMaintenance({
      store: fixture.store,
      activeSessions: { prepare: async () => [], release: () => undefined },
      now: () => NOW,
      workDatabase: async (input) => cleanHistoryMaintenanceCopy(input)
    });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: false });
    const session = fixture.store.getSession("archived-old");
    fixture.store.updateSession("archived-old", { archived: false }, session.revision, NOW);

    const outcome = await maintenance.cleanup(scan.scanId, false, fixture.connection);
    expect(outcome).toMatchObject({
      outcome: "completed",
      result: { messageCount: 0, skippedTaskCount: 1, backupCreated: false }
    });
    expect(fixture.store.searchSessionMessages({
      scope: { sessionId: "archived-old" },
      query: "keep after change"
    }).matches).toHaveLength(1);
  });

  it("prunes both archived transcripts and preserves the channel's settled admission on replay", async () => {
    const { store, connection } = createFixture();
    createTask(store, "channel", "active", OLD, visible("old channel reply"));
    createTask(store, "ordinary", "archived", OLD, visible("old ordinary reply"));
    const initial = store.createMessagingConnection({ channel: "telegram", ownerProviderUserId: "42", configuration: {} });
    store.putMessagingRoute({ targetId: "target-1", fastMode: false, permissionMode: "ask", planMode: false });
    const channel = store.replaceMessagingCredential({ connectionId: initial.id, expectedRevision: initial.revision,
      expectedGeneration: initial.generation, credentialReferenceId: "test-ref", credentialGeneration: "1".repeat(64), enable: true });
    const conversation = store.ensureMessagingConversation({ connectionId: channel.id, expectedChannelGeneration: channel.generation,
      providerConversationId: "42", conversationKind: "direct" });
    store.bindMessagingConversation({ conversationId: conversation.id, expectedRevision: conversation.revision,
      expectedChannelGeneration: channel.generation, sessionId: "channel", expectedSessionGeneration: 0, routeScopeKey: "global" });
    const message = { connectionId: channel.id, expectedChannelGeneration: channel.generation, conversationId: conversation.id,
      providerRequestIds: ["telegram:update:7"], bodyHash: operationBodyHash({ text: "old input" }), protectedContent: false, occurredAt: OLD };
    const inbound = store.createMessagingInboundRequest(message).request;
    addTerminalTurn(store, "channel", () => {
      const queued = store.bindMessagingInboundAdmission({ requestId: inbound.id, expectedRevision: inbound.revision,
        conversationId: conversation.id, operationId: "operation-channel", runId: "run-channel", attemptId: "attempt-channel", queueItemId: "queue-channel" });
      store.updateMessagingInboundRequestStatus({ requestId: inbound.id, expectedRevision: queued.revision, status: "completed" });
    });
    store.updateSession("channel", { archived: true }, store.getSession("channel").revision, OLD);
    const maintenance = new HistoryMaintenance({ store, now: () => NOW,
      activeSessions: { prepare: async () => [], release: () => undefined }, workDatabase: async input => cleanHistoryMaintenanceCopy(input) });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: false });
    expect(await maintenance.cleanup(scan.scanId, false, connection)).toMatchObject({
      outcome: "completed", result: { archivedTaskCount: 2, messageCount: 2, skippedTaskCount: 0 }
    });
    for (const id of ["channel", "ordinary"]) expect(store.listEvents({ sessionId: id }).map(event => event.payload.type)).toEqual(["history_pruned"]);
    expect(store.createMessagingInboundRequest(message)).toMatchObject({ created: false, request: { id: inbound.id, status: "completed", queueItemId: "queue-channel" } });
  });

  it("prunes archived transcripts while retaining an Objective admission and a portable replacement receipt", async () => {
    const { store, connection } = createFixture();
    createTask(store, "objective", "active", OLD, visible("old objective conversation"));
    createTask(store, "imported", "archived", OLD, visible("old imported conversation"));
    createTask(store, "replaced", "deleted", OLD, visible("old replaced conversation"));
    store.putObjective({ sessionId: "objective", text: "Retain the original objective", updatedAt: OLD });
    addTerminalTurn(store, "objective", () => bindObjectiveToAcceptedTurn(store, "objective"));
    store.updateSession("objective", { archived: true }, store.getSession("objective").revision, OLD);
    const admission = { pendingOperationId: "operation-objective", pendingRunId: "run-objective",
      pendingAttemptId: "attempt-objective", pendingQueueItemId: "queue-objective" };
    expect(store.getObjective("objective")).toMatchObject(admission);

    const operationId = "imported-replacement";
    store.runOperation({ id: operationId, kind: "import_portable_session", body: { sessionId: "imported" } }, owner => {
      owner.preparePortableReplacementCleanup({ operationId, importedSessionId: "imported", replacedSessionId: "replaced", at: OLD });
      owner.appendEvent({ backendId: "runtime", targetId: "target-1", sessionId: "imported", operationId,
        generation: 0, emittedAt: OLD, traceId: "portable-replacement", payload: { type: "session_changed" } });
      return { sessionId: "imported" };
    });
    const maintenance = new HistoryMaintenance({ store, now: () => NOW,
      activeSessions: { prepare: async () => [], release: () => undefined }, workDatabase: async input => cleanHistoryMaintenanceCopy(input) });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: false });
    expect(await maintenance.cleanup(scan.scanId, false, connection)).toMatchObject({
      outcome: "completed", result: { archivedTaskCount: 2, deletedTaskCount: 1, messageCount: 3, skippedTaskCount: 0 }
    });
    for (const id of ["objective", "imported", "replaced"]) {
      expect(store.listEvents({ sessionId: id }).map(event => event.payload.type)).toEqual(["history_pruned"]);
    }
    expect(store.getObjective("objective")).toMatchObject(admission);
    expect(store.getQueueItem(admission.pendingQueueItemId)).toMatchObject({
      state: "completed", runId: admission.pendingRunId, attemptId: admission.pendingAttemptId
    });
    expect(store.getPortableReplacementCleanup(operationId)).toMatchObject({ importedSessionId: "imported", replacedSessionId: "replaced" });
    expect(store.getOperation(operationId).status).toBe("completed");
  });

  it("discards a skipped replacement while finalizing the adopted one only once across recovery", async () => {
    const { store, connection } = createFixture();
    for (const id of ["changed", "adopted"]) createTask(store, id, "active", OLD, visible(id));
    const discard = vi.fn(async () => undefined), finalize = vi.fn(async () => undefined);
    const maintenance = new HistoryMaintenance({ store, now: () => NOW, activeSessions: {
      prepare: async requests => requests.map(request => ({ ...request, replacement: { opaqueRef: "empty-" + request.sessionId, generation: 1 } })),
      discard, finalize, release: () => undefined
    }, workDatabase: async input => cleanHistoryMaintenanceCopy(input) });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    store.updateSession("changed", { title: "Renamed" }, store.getSession("changed").revision, NOW);
    expect(await maintenance.cleanup(scan.scanId, false, connection)).toMatchObject({ result: { activeTaskCount: 1, skippedTaskCount: 1 } });
    await maintenance.initialize();
    expect(discard).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ sessionId: "changed" })]);
    expect(finalize).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ sessionId: "adopted" })]);
    expect(store.listMaintenanceEffects(scan.scanId).filter(effect => effect.kind === "history_binding").map(effect => effect.state).sort())
      .toEqual(["completed", "skipped"]);
    expect(store.getSession("changed").descriptor.binding.generation).toBe(0);
    expect(store.listEvents({ sessionId: "changed" }).map(event => event.payload)).toContainEqual(visible("changed"));
  });

  it("does not replace active history with a binding reserved for native derivation cleanup", async () => {
    const fixture = createFixture();
    createTask(fixture.store, "active-old", "active", OLD, visible("retain this source history"));
    const source = fixture.store.getSession("active-old").descriptor.binding;
    const receipt = reserveDerivedBinding(fixture.store, "active-old", "reserved-replacement", {
      opaqueRef: "native/reserved.jsonl", nativeSessionId: "reserved", generation: 1
    });
    const replacement = receipt.binding;
    if (replacement === undefined) throw new Error("Expected the reserved derivation binding.");
    const maintenance = new HistoryMaintenance({
      store: fixture.store,
      activeSessions: {
        prepare: async (requests) => [{ ...requests[0]!, sessionId: "active-old", source, replacement }],
        release: () => undefined
      },
      now: () => NOW,
      workDatabase: async (input) => cleanHistoryMaintenanceCopy(input)
    });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    await expect(maintenance.cleanup(scan.scanId, false, fixture.connection)).rejects.toThrow("Task history maintenance failed.");
    expect(fixture.store.getSession("active-old").descriptor.binding).toEqual(source);
    expect(fixture.store.searchSessionMessages({ scope: { sessionId: "active-old" }, query: "retain this source history" }).matches)
      .toHaveLength(1);
    expect(fixture.store.findNativeSessionDerivation(receipt.operationId)?.state).toBe("recorded");
  });

  it("does not report a committed cleanup as failed when external cache reconciliation fails", async () => {
    const fixture = createFixture();
    createTask(fixture.store, "active-old", "active", OLD, visible("history to clear"));
    const source = fixture.store.getSession("active-old").descriptor.binding;
    const maintenance = new HistoryMaintenance({
      store: fixture.store,
      activeSessions: {
        prepare: async (requests) => [{
          ...requests[0]!,
          sessionId: "active-old", source,
          replacement: { opaqueRef: "native/empty.jsonl", generation: 1 }
        }],
        release: () => undefined
      },
      externalRecords: { removeSessionHistory: async () => { throw new Error("cache unavailable"); } },
      now: () => NOW,
      workDatabase: async (input) => cleanHistoryMaintenanceCopy(input)
    });

    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    await expect(maintenance.cleanup(scan.scanId, false, fixture.connection)).resolves.toMatchObject({ outcome: "completed" });
    expect(fixture.store.listEvents({ sessionId: "active-old" }).map((event) => event.payload.type))
      .toEqual(["history_pruned"]);
  });

  it("recovers a lost begin response and reconciles a committed external cleanup after restart", async () => {
    const fixture = createFixture();
    createTask(fixture.store, "archived-old", "archived", OLD, visible("history to reconcile"));
    let continueWork!: () => void;
    const workGate = new Promise<void>((resolve) => { continueWork = resolve; });
    const firstExternal = vi.fn(async () => { throw new Error("cache unavailable"); });
    const first = new HistoryMaintenance({
      store: fixture.store,
      activeSessions: { prepare: async () => [], release: () => undefined },
      externalRecords: { removeSessionHistory: firstExternal },
      now: () => NOW,
      workDatabase: async (input) => {
        await workGate;
        return cleanHistoryMaintenanceCopy(input);
      }
    });
    const scan = first.scan({ retention: "7-days", includeActiveTasks: false });
    const started = first.beginCleanup(scan.scanId, false, fixture.connection);
    const replayed = first.beginCleanup(scan.scanId, false, fixture.connection);
    expect(replayed.maintenanceId).toBe(started.maintenanceId);
    continueWork();
    await vi.waitFor(() => expect(first.getCleanup(started.maintenanceId)?.status).toBe("completed"));
    expect(firstExternal).toHaveBeenCalledWith(["archived-old"]);
    expect(fixture.store.listMaintenanceEffects(started.maintenanceId))
      .toContainEqual(expect.objectContaining({ id: "external-cache", state: "unknown" }));

    const filePath = fixture.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath, { now: () => OLD });
    fixture.replaceStore(reopened);
    const recoveredExternal = vi.fn(async () => undefined);
    const recovered = new HistoryMaintenance({
      store: reopened,
      activeSessions: { prepare: async () => [], release: () => undefined },
      externalRecords: { removeSessionHistory: recoveredExternal },
      now: () => NOW,
      workDatabase: async (input) => cleanHistoryMaintenanceCopy(input)
    });
    await recovered.initialize();

    expect(recoveredExternal).toHaveBeenCalledWith(["archived-old"]);
    expect(reopened.listMaintenanceEffects(started.maintenanceId))
      .toContainEqual(expect.objectContaining({ id: "external-cache", state: "completed" }));
    expect(reopened.listEvents({ sessionId: "archived-old" }).map((event) => event.payload.type))
      .toEqual(["history_pruned"]);
  });

  it("reports background progress and cancels before replacement without changing the source database", async () => {
    const fixture = createFixture();
    createTask(fixture.store, "archived-old", "archived", OLD, visible("history survives cancellation"));
    const maintenance = new HistoryMaintenance({
      store: fixture.store,
      activeSessions: { prepare: async () => [], release: () => undefined },
      now: () => NOW,
      workDatabase: async (_input, controls) => {
        controls?.onProgress?.("cleaning", 40);
        await new Promise<void>((_resolve, reject) => {
          if (controls?.signal?.aborted === true) {
            reject(new HistoryWorkCancelledError());
            return;
          }
          controls?.signal?.addEventListener("abort", () => reject(new HistoryWorkCancelledError()), { once: true });
        });
        throw new Error("unreachable");
      }
    });
    const scan = maintenance.scan({ retention: "7-days", includeActiveTasks: false });
    const started = maintenance.beginCleanup(scan.scanId, true, fixture.connection);
    await vi.waitFor(() => expect(maintenance.getCleanup(started.maintenanceId)).toMatchObject({
      status: "running",
      phase: "cleaning",
      percent: 40,
      cancellable: true
    }));

    maintenance.cancelCleanup(started.maintenanceId);
    await vi.waitFor(() => expect(maintenance.getCleanup(started.maintenanceId)?.status).toBe("cancelled"));
    expect(fixture.store.searchSessionMessages({
      scope: { sessionId: "archived-old" },
      query: "survives cancellation"
    }).matches).toHaveLength(1);
    expect(fixture.store.listEvents({ sessionId: "archived-old" }).some((event) => event.payload.type === "history_pruned"))
      .toBe(false);
    expect(existsSync(`${fixture.filePath}.history-backup`)).toBe(false);
  });

  it("keeps archived history when the original device is revoked while a native replacement is settling", async () => {
    const { store, filePath, connection } = createFixture();
    const observerKey = "history-cleanup-fixture-observer";
    store.createConnection({ id: "history-observer-device", name: "Observer", authKeyDigest: digestAuthKey(observerKey) });
    createTask(store, "active-old", "active", OLD, visible("original active context"));
    createTask(store, "archived-old", "archived", OLD, visible("archive must survive"));
    const artifacts = new ArtifactStore({ rootDirectory: path.join(path.dirname(filePath), "artifacts"),
      repository: new OperationalArtifactRepository(store), ingestRoots: [path.dirname(filePath)] });
    const host = new SessionHost(store, artifacts, []);
    let prepared!: () => void, unpause!: () => void;
    const preparedNative = new Promise<void>(resolve => { prepared = resolve; });
    const pending = new Promise<void>(resolve => { unpause = resolve; });
    const prepare = vi.fn(async ([request]: readonly HistoryBindingPreparation[], assertCurrent: () => void) => {
      assertCurrent();
      prepared();
      await pending;
      return [{ ...request!, replacement: { opaqueRef: "native/pending-reset", generation: 1 } }];
    });
    const discard = vi.fn(async () => undefined);
    const workDatabase = vi.fn(async (input: Parameters<typeof cleanHistoryMaintenanceCopy>[0]) => cleanHistoryMaintenanceCopy(input));
    const maintenance = new HistoryMaintenance({ store, activeSessions: { prepare, discard, release: () => undefined },
      now: () => NOW, workDatabase });
    try {
      await artifacts.initialize();
      await host.initialize();
      const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [], sessionHost: host,
        historyMaintenance: maintenance, connections: new ConnectionManager(store) } as unknown as OrchestratorApplication;
      const transport = createRouterTransport(router => registerConnectServices(router, application));
      const history = createClient(contract.HistoryMaintenanceService, transport), operations = createClient(contract.OperationService, transport);
      const auth = (key: string) => ({ headers: { authorization: `Bearer ${key}` } });
      const { scan } = await history.scanTaskHistory({ retention: contract.TaskHistoryRetention.SEVEN_DAYS, includeActiveTasks: true }, auth(historyOwnerKey));
      expect(scan).toMatchObject({ activeTaskCount: 1n, archivedTaskCount: 1n });
      const { progress } = await history.beginTaskHistoryCleanup({ scanId: scan!.scanId, backupEnabled: true }, auth(historyOwnerKey));
      expect(progress?.status).toBe(contract.TaskHistoryMaintenanceStatus.RUNNING);
      await preparedNative;
      await expect(operations.submitOperation({ operationId: "history-owner-device-revoked", mutation: {
        payload: { case: "revokeDevice", value: { deviceId: connection.deviceId } }
      } }, auth(observerKey))).resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
      unpause();
      await vi.waitFor(async () => expect(await history.getTaskHistoryCleanup({ maintenanceId: progress!.maintenanceId }, auth(observerKey)))
        .toMatchObject({ progress: { status: contract.TaskHistoryMaintenanceStatus.FAILED } }));
      await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
      expect(workDatabase).not.toHaveBeenCalled();
      expect(store.getSession("active-old").descriptor.binding.opaqueRef).not.toBe("native/pending-reset");
      expect(store.searchSessionMessages({ scope: { sessionId: "archived-old" }, query: "archive must survive" }).matches).toHaveLength(1);
      expect(store.listEvents({ sessionId: "archived-old" }).some(event => event.payload.type === "history_pruned")).toBe(false);
      expect(existsSync(`${filePath}.history-backup`)).toBe(false);
    } finally { unpause(); await maintenance.close(); await host.dispose(); }
  });
});

function createFixture(): {
  readonly store: OperationalStore;
  readonly filePath: string;
  readonly connection: ConnectionRecord;
  readonly replaceStore: (replacement: OperationalStore) => void;
} {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-history-maintenance-"));
  const filePath = path.join(directory, "operational.sqlite");
  let nextId = 0;
  let store = new OperationalStore(filePath, { now: () => OLD, idFactory: () => `generated-${++nextId}` });
  store.upsertBackend({
    id: "runtime",
    displayName: "Runtime",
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
  store.upsertTarget({
    id: "target-1",
    backendId: "runtime",
    displayName: "Workspace",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  const connection = store.createConnection({ id: "history-cleanup-device", name: "History owner", authKeyDigest: digestAuthKey(historyOwnerKey) });
  cleanups.push(() => {
    try { store.close(); } catch { /* A restart test may already have closed the prior handle. */ }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get store() { return store; },
    filePath,
    connection,
    replaceStore(replacement: OperationalStore) { store = replacement; }
  };
}

function createTask(
  store: OperationalStore,
  id: string,
  status: "active" | "archived" | "deleted",
  updatedAt: number,
  payload: EventPayload
): void {
  const descriptor: SessionDescriptor = {
    id,
    backendId: "runtime",
    targetId: "target-1",
    title: id,
    binding: { opaqueRef: `native/${id}.jsonl`, nativeSessionId: `native-${id}`, generation: 0 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: updatedAt,
    updatedAt
  };
  store.createSession(descriptor);
  store.appendEvent({
    id: `message-${id}`,
    backendId: descriptor.backendId,
    targetId: descriptor.targetId,
    sessionId: id,
    generation: 0,
    emittedAt: updatedAt,
    traceId: `test:${id}`,
    payload
  });
  if (status === "archived") {
    const session = store.getSession(id);
    store.updateSession(id, { archived: true }, session.revision, updatedAt);
  }
  if (status === "deleted") {
    const session = store.getSession(id);
    store.updateSession(id, { deletedAt: updatedAt }, session.revision, updatedAt);
  }
}

function visible(text: string): EventPayload {
  return { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] };
}

function addTerminalTurn(store: OperationalStore, sessionId: string, afterAdmission?: () => void): void {
  const runId = `run-${sessionId}`;
  const attemptId = `attempt-${sessionId}`;
  const queueItemId = `queue-${sessionId}`;
  const operationId = `operation-${sessionId}`;
  store.createRun({
    id: runId,
    sessionId,
    source: "user",
    state: "completed",
    createdAt: OLD,
    endedAt: OLD + 1
  });
  store.createAttempt({
    id: attemptId,
    runId,
    ordinal: 1,
    generation: store.getSession(sessionId).descriptor.binding.generation,
    startedAt: OLD
  });
  store.runOperation({ id: operationId, kind: "prompt", body: { sessionId, text: "private queued prompt" } }, (target) => {
    target.enqueueQueueItem({
      id: queueItemId,
      sessionId,
      runId,
      attemptId,
      operationId,
      disposition: "prompt",
      body: { text: "private queued prompt", images: [], files: [], mentions: [], disposition: "prompt" },
      createdAt: OLD
    });
    return { accepted: true };
  });
  afterAdmission?.();
  const backendInstanceGeneration = store.getBackend(store.getSession(sessionId).descriptor.backendId)
    .descriptor.instanceGeneration;
  store.claimNextQueueItem({ sessionId, backendInstanceGeneration, at: OLD + 1 });
  for (const state of ["backend_accepted", "completed"] as const) {
    store.updateQueueState({ queueItemId, state, attemptId, traceId: `test:${queueItemId}:${state}`, at: OLD + 1 });
  }
}

function bindObjectiveToAcceptedTurn(store: OperationalStore, sessionId: string): void {
  const objective = store.getObjective(sessionId);
  store.updateObjective({ sessionId, expectedRevision: objective.revision, expectedOwnerGeneration: objective.ownerGeneration,
    pending: { ownerGeneration: objective.ownerGeneration, operationId: `operation-${sessionId}`, runId: `run-${sessionId}`,
      attemptId: `attempt-${sessionId}`, queueItemId: `queue-${sessionId}` }, updatedAt: OLD });
}

function reserveDerivedBinding(
  store: OperationalStore, sourceSessionId: string, operationId: string, binding: SessionDescriptor["binding"]
) {
  const connection = store.createConnection({ id: `connection-${operationId}`, name: "Owner", authKeyDigest: operationId });
  const claim = store.claimAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, {
    id: operationId, kind: "clone_session", body: { sourceSessionId }
  });
  const source = store.getSession(sourceSessionId).descriptor;
  const receipt = store.recordNativeSessionDerivation({
    operationId, expectedBodyHash: claim.operation.bodyHash, sourceSessionId, sourceBinding: source.binding,
    sessionId: `derived-${operationId}`, backendId: source.backendId, backendInstanceGeneration: 0,
    targetId: source.targetId, effectiveWorkspaceRoot: "D:/workspace", binding
  });
  if (receipt.binding === undefined) throw new Error("Recorded derivation binding is missing.");
  store.failEffectOperation(operationId, claim.operation.bodyHash, new Error("Derived product was not adopted."));
  return receipt;
}
