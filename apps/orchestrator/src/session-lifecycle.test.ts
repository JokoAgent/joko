import { rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { CredentialVault } from "./credential-vault.js";
import { ExtensionCardsManager } from "./extension-cards/manager.js";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import {
  OperationalStore,
  PartnerStore,
  TaskShareStore,
  type ConnectionRecord,
  type OperationExecution
} from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { createConnectServices, eventWithServiceCursor, type ConnectServiceDependencies } from "./connect-services.js";
import { claimHistoryEffect, PeerDeletionAuthority, PeerHistoryAuthority } from "./history-operation-authority.js";
import { PartnerManager } from "./partner-manager.js";
import { savePersonalDevelopmentPurpose } from "./personal-development-purpose.js";
import type { SessionHost } from "./session-host.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("durable task lifecycle cleanup", () => {
  it.each(["clean", "dirty", "revoked", "changed"] as const)("rechecks an opted-in merged card before durable worktree cleanup (%s)", async mode => {
    const f = createFixture();
    const { store, sessionId } = f;
    let approved = true;
    const cards = new ExtensionCardsManager({
      store, vault: await CredentialVault.open(join(f.directory, "cards.key")),
      authority: () => approved ? { key: "original", name: "Reviews", runtime: { html: "index.html", tools: [], card: {} } } : undefined,
      redact: text => text, dispatch: async () => {}
    });
    try {
      const cardId = cards.registerCall("reviews", "original", sessionId, "tool");
      const update = await cards.cards.handleCardUpdate("reviews", "original", { type: "card-update", version: 1, callId: cardId,
        html: '<button data-joko-task-archive="acme/app#12" data-joko-task-archive-auto>Archive</button>' }, () => {});
      expect(update.accepted).toBe(true);
      await cards.finalizeCall(cardId);
      let checks = 0;
      const services = servicesFor(f, {
        extensionCards: cards,
        codeHostProviders: [{ capability: "code-host.pull-request", supports: () => true,
          getPullRequest: async () => ({ state: "merged", draft: false, title: "PR", headBranch: "fix" }) }],
        sessionWorktrees: { archive: f.archiveWorktree, release: f.releaseWorktree, previewRemoval: async () => {
          if (++checks > 1) {
            if (mode === "revoked") approved = false;
            if (mode === "changed") store.updateSession(sessionId, { pinned: true });
          }
          return { hasWorktree: true, gitOperation: false, dirty: checks > 1 && mode === "dirty" };
        } }
      });
      const review = await services.extensionCards.reviewArchive(create(contract.ExtensionCardServiceReviewArchiveRequestSchema, {
        cardId, sessionId, sessionGeneration: 0n, cardUpdatedAt: timestampFromMs(cards.get(sessionId, cardId).card.updatedAt)
      }), context());
      expect(review.status).toBe(contract.ExtensionCardArchiveStatus.READY);
      const request = archiveRequest(f.connection.id, "after-merge", sessionId);
      const payload = request.mutation!.payload;
      if (payload.case !== "archiveSession") throw new Error("Missing archive");
      payload.value.afterMerge = create(contract.ExtensionCardArchiveGuardSchema, { cardId, reviewDigest: review.reviewDigest });
      const submitted = services.operation.submitOperation(request, context());
      if (mode === "clean") {
        await submitted;
        expect(store.getSession(sessionId).descriptor.archived).toBe(true);
        expect(f.archiveWorktree).toHaveBeenCalledExactlyOnceWith(sessionId);
      } else {
        await expect(submitted).rejects.toThrow();
        expect(f.prepareSessionLifecycleClose).not.toHaveBeenCalled();
        expect(store.findSessionLifecycleCleanup("after-merge")).toBeUndefined();
        expect(store.getSession(sessionId).descriptor.archived).toBe(false);
      }
      expect(checks).toBe(2);
    } finally { await cards.dispose(); }
  });
  it("rejects generic archive before changing the original Partner task or closing its runtime", async () => {
    const fixture = createFixture();
    const profiles = new PartnerStore(":memory:");
    cleanups.push(() => profiles.close());
    const { worktree: _worktree, ...base } = fixture.store.getSession(fixture.sessionId).descriptor;
    const session = { ...base, id: "partner-task", binding: { opaqueRef: "native/partner-task", generation: 1 } };
    fixture.store.createSession(session);
    const profile = profiles.createPartner({ requestId: "canonical-archive-partner", expectedDirectoryRevision: profiles.directoryState().revision,
      displayName: "Partner", avatar: "mint-crane", identitySource: "Manage work through the Partner owner.",
      homeTargetId: session.targetId, templateId: "general", usesDirectoryDefaults: false, capabilities: {
        modelChain: [{ backendId: session.backendId, providerId: "provider", modelId: "model", fastMode: false }],
        permissionMode: "ask", planMode: false
      } });
    const linked = profiles.bindCanonicalSession({ partnerId: profile.id, expectedRevision: profile.revision,
      expectedProfileVersion: profile.profileVersion, sessionId: session.id });
    const ready = profiles.markReady(profile.id, linked.revision);
    const partners = new PartnerManager({ store: profiles, operationalStore: fixture.store, sessionHost: fixture.host,
      homesRoot: join(fixture.directory, "homes"), workspaceService: { register: async input => input, unregister: () => undefined } });
    const services = servicesFor(fixture, { partners });

    await expect(services.operation.submitOperation(archiveRequest(fixture.connection.id, "denied-partner-archive", session.id), context()))
      .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: "Use Partner settings to archive this Partner." });
    expect(fixture.store.findSessionLifecycleCleanup("denied-partner-archive")).toBeUndefined();
    expect(fixture.prepareSessionLifecycleClose).not.toHaveBeenCalled();
    expect(fixture.closeIfActive).not.toHaveBeenCalled();
    expect(fixture.store.getSession(session.id).descriptor).toEqual(session);
    expect(profiles.getPartner(profile.id)).toEqual(ready);

    fixture.store.updateSession(session.id, { archived: true });
    const restored = await services.operation.submitOperation(archiveRequest(fixture.connection.id, "restore-partner-task", session.id, false), context());
    expect(restored.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(partners.canonicalCaller(session.id)).toEqual(ready);
  });

  it("routes personal deletion through its owner after native retirement while preserving the original delete manifest", async () => {
    const fixture = createFixture(); personalPurpose(fixture);
    const settleSessionLifecycle = vi.fn(async (cleanup: ReturnType<OperationalStore["getSessionLifecycleCleanup"]>) => {
      expect(cleanup).toMatchObject({ disposition: "delete", closeCompleted: true, nativeCompleted: true });
      expect(fixture.deleteNativeSession).toHaveBeenCalledOnce();
      return fixture.store.advanceSessionLifecycleCleanup({ operationId: cleanup.operationId, phase: "worktree" });
    });
    const assertLocalDesktopConnection = vi.fn();
    const services = servicesFor(fixture, { personalDevelopmentCoordinator: { settleSessionLifecycle },
      personalDevelopmentNativeBroker: { assertLocalDesktopConnection } });
    const response = await services.operation.submitOperation(deleteRequest(fixture.connection.id, "delete-personal-owner", fixture.sessionId), context());
    expect(response.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(assertLocalDesktopConnection).toHaveBeenCalledWith(expect.objectContaining({ id: fixture.connection.id, authKeyDigest: fixture.connection.authKeyDigest, state: "active" }));
    expect(settleSessionLifecycle).toHaveBeenCalledOnce();
    expect(fixture.releaseWorktree).not.toHaveBeenCalled(); expect(fixture.archiveWorktree).not.toHaveBeenCalled();
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeDefined();
    expect(fixture.store.getSessionLifecycleCleanup("delete-personal-owner")).toMatchObject({ disposition: "delete", state: "completed" });
  });

  it("rejects another connection before personal archive or deletion effects", async () => {
    const fixture = createFixture(); personalPurpose(fixture);
    const services = servicesFor(fixture, { personalDevelopmentNativeBroker: { assertLocalDesktopConnection: () => {
      throw new ConnectError("Committed Desktop connection required.", Code.PermissionDenied);
    } } });
    await expect(services.operation.submitOperation(deleteRequest(fixture.connection.id, "denied-personal-delete", fixture.sessionId), context()))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(services.operation.submitOperation(archiveRequest(fixture.connection.id, "denied-personal-archive", fixture.sessionId), context()))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(fixture.closeIfActive).not.toHaveBeenCalled(); expect(fixture.deleteNativeSession).not.toHaveBeenCalled();
    expect(fixture.store.findSessionLifecycleCleanup("denied-personal-delete")).toBeUndefined();
  });
  it("waits for terminal process closure before releasing a task workspace and retries uncertain closure", async () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    fixture.closeTerminals.mockRejectedValueOnce(new Error("Terminal process closure is uncertain."));
    const services = servicesFor(fixture);
    const operationId = "delete-task-terminal-close";
    const pending = await services.operation.submitOperation(deleteRequest(fixture.connection.id, operationId, fixture.sessionId), context());
    expect(pending.operation?.state).toBe(contract.OperationState.RUNNING);
    expect(fixture.closeTerminals).toHaveBeenCalledExactlyOnceWith(fixture.sessionId);
    expect(fixture.releaseWorktree).not.toHaveBeenCalled();
    expect(fixture.deleteNativeSession).not.toHaveBeenCalled();
    expect(fixture.store.getSessionLifecycleCleanup(operationId).closeCompleted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fixture.closeTerminals).toHaveBeenCalledTimes(2);
    expect(fixture.releaseWorktree).toHaveBeenCalledOnce();
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeDefined();
  });

  it("continues after native deletion when workspace release fails without repeating completed phases", async () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    fixture.releaseWorktree.mockRejectedValueOnce(new Error("temporary workspace release failure"));
    const services = servicesFor(fixture);
    const operationId = "delete-session-worktree-retry";

    const pending = await services.operation.submitOperation(deleteRequest(
      fixture.connection.id,
      operationId,
      fixture.sessionId
    ), context());

    expect(pending.operation).toMatchObject({
      operationId,
      state: contract.OperationState.RUNNING,
      result: undefined
    });
    expect(fixture.closeIfActive).toHaveBeenCalledTimes(1);
    expect(fixture.deleteNativeSession).toHaveBeenCalledExactlyOnceWith(fixture.sessionId, operationId);
    expect(fixture.releaseWorktree).toHaveBeenCalledTimes(1);
    expect(fixture.closeGitSafety).not.toHaveBeenCalled();
    expect(fixture.store.getSessionLifecycleCleanup(operationId)).toMatchObject({
      state: "pending",
      closeCompleted: true,
      nativeCompleted: true,
      worktreeCompleted: false,
      gitSafetyCompleted: false
    });
    expect(fixture.store.getOperation(operationId).status).toBe("started");
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeUndefined();
    expect(() => fixture.store.createRun({
      id: "run-during-delete-retry",
      sessionId: fixture.sessionId,
      source: "user",
      state: "queued",
      createdAt: 10
    })).toThrow(/lifecycle transition is in progress/iu);

    await vi.advanceTimersByTimeAsync(2_000);

    expect(fixture.closeIfActive).toHaveBeenCalledTimes(1);
    expect(fixture.deleteNativeSession).toHaveBeenCalledTimes(1);
    expect(fixture.releaseWorktree).toHaveBeenCalledTimes(2);
    expect(fixture.closeGitSafety).toHaveBeenCalledTimes(1);
    expect(fixture.store.getSessionLifecycleCleanup(operationId).state).toBe("completed");
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeDefined();
    expect(fixture.store.getOperation(operationId)).toMatchObject({
      status: "completed",
      response: { accepted: true, resultCase: "session", entityId: fixture.sessionId }
    });
  });

  it("recovers a pending native deletion after service restart", async () => {
    const fixture = createFixture();
    fixture.releaseWorktree.mockRejectedValueOnce(new Error("process stopped after native deletion"));
    const firstServices = servicesFor(fixture);
    const operationId = "delete-session-restart-recovery";

    const pending = await firstServices.operation.submitOperation(deleteRequest(
      fixture.connection.id,
      operationId,
      fixture.sessionId
    ), context());
    expect(pending.operation?.state).toBe(contract.OperationState.RUNNING);
    expect(fixture.deleteNativeSession).toHaveBeenCalledTimes(1);
    expect(fixture.store.getSessionLifecycleCleanup(operationId)).toMatchObject({
      nativeCompleted: true,
      worktreeCompleted: false
    });
    fixture.disposeServices();

    servicesFor(fixture);
    await vi.waitFor(() => {
      expect(fixture.store.getOperation(operationId).status).toBe("completed");
    });

    expect(fixture.deleteNativeSession).toHaveBeenCalledTimes(1);
    expect(fixture.releaseWorktree).toHaveBeenCalledTimes(2);
    expect(fixture.store.getSessionLifecycleCleanup(operationId).state).toBe("completed");
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeDefined();
  });

  it("recovers only an admitted peer task deletion and its dependent Side Chat without a client credential", async () => {
    const fixture = createFixture(), { store } = fixture;
    const { worktree: _worktree, ...base } = store.getSession(fixture.sessionId).descriptor;
    const parent = store.createSession({ ...base, id: "parent", binding: { opaqueRef: "native/parent", generation: 1 } }).descriptor;
    const before = store.reviewSessionDeletion(parent.id);
    const anchor = store.appendEvent({ sessionId: parent.id, backendId: parent.backendId, targetId: parent.targetId, generation: 1,
      traceId: "parent-completion", payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Parent reply" }] } });
    const child = store.createSession({ ...parent, id: "dependent", binding: { opaqueRef: "native/dependent", generation: 1 },
      derivationOrigin: { kind: "fork", sourceSessionId: parent.id, sourceMessageId: anchor.id, sourceEventId: anchor.id, sideChat: true }
    }).descriptor;
    const after = store.reviewSessionDeletion(parent.id);
    expect(after.dependentSideChats).toBe(1);
    expect(after.proof).not.toBe(before.proof);
    const route = new AbortController();
    const origin = { serverId: "server", controllerDeviceId: "desktop", signal: route.signal, route: route.signal };
    const scope = "a".repeat(64);
    const connection = new PeerDeletionAuthority(origin, scope, vi.fn(), parent.id, "reviewed-token");
    const { operationId, body } = connection;
    const claim = { kind: "deleteSession", id: operationId, body };
    expect(() => claimHistoryEffect(store, new PeerHistoryAuthority(origin, scope, vi.fn()), claim)).toThrow();
    expect(() => claimHistoryEffect(store, connection, { ...claim, kind: "forkSession" })).toThrow();
    expect(() => claimHistoryEffect(store, connection, { ...claim, body: { ...body, sessionId: child.id } })).toThrow();
    expect(() => claimHistoryEffect(store, connection, { ...claim, id: "another" })).toThrow();
    expect(claimHistoryEffect(store, connection, claim).claimed).toBe(true);
    expect(store.getOperation(operationId).connectionId).toBeUndefined();
    for (const extra of [{ sessionId: child.id }, { deleteNativeSession: true }, { deleteArtifacts: true }]) {
      expect(() => store.prepareSessionLifecycleCleanup({ operationId, disposition: "delete", sessionId: parent.id, ...extra }))
        .toThrow("The original confirmed task deletion is required.");
      expect(store.findSessionLifecycleCleanup(operationId)).toBeUndefined();
    }
    store.prepareSessionLifecycleCleanup({ operationId, disposition: "delete", sessionId: parent.id });
    expect(store.findPendingSessionLifecycleCleanup(child.id)).toBeDefined();
    route.abort();
    servicesFor(fixture);
    await vi.waitFor(() => expect(store.getOperation(operationId).status).toBe("completed"));
    expect(store.getSession(parent.id).descriptor.deletedAt).toBeDefined();
    expect(store.getSession(child.id).descriptor.deletedAt).toBe(store.getSession(parent.id).descriptor.deletedAt);
    expect(store.getSession(fixture.sessionId).descriptor.deletedAt).toBeUndefined();
    expect(fixture.closeTerminals.mock.calls).toEqual([[child.id], [parent.id]]);
    expect(fixture.deleteNativeSession).not.toHaveBeenCalled();
  });

  it("retires only dependent Side Chats with the original parent deletion after service recovery", async () => {
    const fixture = createFixture(), { store, connection } = fixture;
    const { worktree: _worktree, ...base } = store.getSession(fixture.sessionId).descriptor;
    const parent = store.createSession({ ...base, id: "parent", binding: { opaqueRef: "native/parent", generation: 1 } }).descriptor;
    const anchor = store.appendEvent({ sessionId: parent.id, backendId: parent.backendId, targetId: parent.targetId, generation: 1,
      traceId: "parent-completion", payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Completed parent reply" }] } });
    const derived = (id: string, sideChat: boolean) => store.createSession({ ...parent, id,
      binding: { opaqueRef: `native/${id}`, generation: 1 },
      derivationOrigin: { kind: "fork", sourceSessionId: parent.id, sourceMessageId: anchor.id, sourceEventId: anchor.id,
        ...(sideChat ? { sideChat: true } : {}) }
    }).descriptor;
    const first = derived("side-first", true), second = derived("side-second", true), fork = derived("ordinary-fork", false);
    const shares = new TaskShareStore(store);
    const share = shares.create({ shareId: "side-share", sessionId: first.id, invitationSha256Hex: "a".repeat(64) });
    fixture.closeIfActive.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Second side chat still has a live runtime."));
    const service = servicesFor(fixture);
    const operationId = "delete-parent-with-side-chats";
    const request = create(contract.SubmitOperationRequestSchema, { operationId, connectionId: connection.id,
      mutation: { payload: { case: "deleteSession", value: { sessionId: parent.id } } } });
    const pending = await service.operation.submitOperation(request, context());
    expect(pending.operation?.state).toBe(contract.OperationState.RUNNING);
    expect(fixture.closeIfActive.mock.calls).toEqual([[first.id], [second.id]]);
    const group = store.listPendingSessionLifecycleCleanups();
    expect(group.filter(member => store.isDependentSideChatCleanup(member)).map(member => member.sessionId).sort())
      .toEqual([first.id, second.id]);
    expect(store.findPendingSessionLifecycleCleanup(first.id)?.closeCompleted).toBe(true);
    expect(store.findPendingSessionLifecycleCleanup(second.id)?.closeCompleted).toBe(false);
    for (const id of [parent.id, first.id, second.id]) expect(store.getSession(id).descriptor.deletedAt).toBeUndefined();
    expect(shares.get(share.shareId).status).toBe("active");

    fixture.disposeServices();
    const resumed = servicesFor(fixture);
    await vi.waitFor(() => expect(store.getOperation(operationId).status).toBe("completed"));
    expect(fixture.closeIfActive.mock.calls).toEqual([[first.id], [second.id], [second.id], [parent.id]]);
    const retired = store.getSession(parent.id);
    expect(retired.descriptor.deletedAt).toBeDefined();
    for (const id of [first.id, second.id]) {
      const child = store.getSession(id);
      expect(child.descriptor).toMatchObject({ archived: true, deletedAt: retired.descriptor.deletedAt });
      expect(child.revision).toBe(retired.revision);
    }
    expect(store.getSession(fork.id).descriptor.deletedAt).toBeUndefined();
    expect(shares.get(share.shareId).status).toBe("ended");
    expect(fixture.deleteNativeSession).not.toHaveBeenCalled();
    expect((await resumed.operation.submitOperation(request, context())).operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(fixture.closeIfActive).toHaveBeenCalledTimes(4);
  });

  it("replays native deletion with the same operation identity when its phase commit is interrupted", async () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    const originalAdvance = fixture.store.advanceSessionLifecycleCleanup.bind(fixture.store);
    let interruptNativePhase = true;
    vi.spyOn(fixture.store, "advanceSessionLifecycleCleanup").mockImplementation((input) => {
      if (input.phase === "native" && interruptNativePhase) {
        interruptNativePhase = false;
        throw new Error("simulated process stop before native phase persistence");
      }
      return originalAdvance(input);
    });
    const operationId = "delete-session-native-phase-replay";
    const services = servicesFor(fixture);

    const pending = await services.operation.submitOperation(deleteRequest(
      fixture.connection.id,
      operationId,
      fixture.sessionId
    ), context());
    expect(pending.operation?.state).toBe(contract.OperationState.RUNNING);
    expect(fixture.deleteNativeSession).toHaveBeenCalledExactlyOnceWith(fixture.sessionId, operationId);
    expect(fixture.store.getSessionLifecycleCleanup(operationId)).toMatchObject({
      closeCompleted: true,
      nativeCompleted: false
    });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(fixture.deleteNativeSession).toHaveBeenCalledTimes(2);
    expect(fixture.deleteNativeSession.mock.calls).toEqual([
      [fixture.sessionId, operationId],
      [fixture.sessionId, operationId]
    ]);
    expect(fixture.store.getSessionLifecycleCleanup(operationId).state).toBe("completed");
    expect(fixture.store.getOperation(operationId).status).toBe("completed");
  });

  it("continues from completed workspace release when Git cleanup fails", async () => {
    vi.useFakeTimers();
    const fixture = createFixture();
    fixture.closeGitSafety.mockRejectedValueOnce(new Error("temporary Git safety failure"));
    const services = servicesFor(fixture);
    const operationId = "delete-session-git-retry";

    const pending = await services.operation.submitOperation(deleteRequest(
      fixture.connection.id,
      operationId,
      fixture.sessionId,
      false
    ), context());
    expect(pending.operation?.state).toBe(contract.OperationState.RUNNING);
    expect(fixture.releaseWorktree).toHaveBeenCalledTimes(1);
    expect(fixture.closeGitSafety).toHaveBeenCalledTimes(1);
    expect(fixture.store.getSessionLifecycleCleanup(operationId)).toMatchObject({
      nativeCompleted: true,
      worktreeCompleted: true,
      gitSafetyCompleted: false
    });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(fixture.releaseWorktree).toHaveBeenCalledTimes(1);
    expect(fixture.closeGitSafety).toHaveBeenCalledTimes(2);
    expect(fixture.store.getSessionLifecycleCleanup(operationId).state).toBe("completed");
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeDefined();
  });

  it("recovers archive after workspace preservation succeeds but the final Store commit fails", async () => {
    const fixture = createFixture();
    const originalFinalize = fixture.store.finalizeSessionLifecycleCleanup.bind(fixture.store);
    vi.spyOn(fixture.store, "finalizeSessionLifecycleCleanup")
      .mockImplementationOnce(() => { throw new Error("simulated final Store commit failure"); })
      .mockImplementation((input) => originalFinalize(input));
    const firstServices = servicesFor(fixture);
    const operationId = "archive-session-finalize-recovery";

    const pending = await firstServices.operation.submitOperation(archiveRequest(
      fixture.connection.id,
      operationId,
      fixture.sessionId
    ), context());
    expect(pending.operation).toMatchObject({ state: contract.OperationState.RUNNING, result: undefined });
    expect(fixture.archiveWorktree).toHaveBeenCalledTimes(1);
    expect(fixture.store.getSessionLifecycleCleanup(operationId)).toMatchObject({
      state: "pending",
      closeCompleted: true,
      worktreeCompleted: true
    });
    expect(fixture.store.getSession(fixture.sessionId).descriptor.archived).toBe(false);
    expect(fixture.store.getOperation(operationId).status).toBe("started");
    fixture.disposeServices();

    servicesFor(fixture);
    await vi.waitFor(() => {
      expect(fixture.store.getOperation(operationId).status).toBe("completed");
    });

    expect(fixture.archiveWorktree).toHaveBeenCalledTimes(1);
    expect(fixture.store.getSessionLifecycleCleanup(operationId).state).toBe("completed");
    expect(fixture.store.getSession(fixture.sessionId).descriptor.archived).toBe(true);
    expect(fixture.store.getSession(fixture.sessionId).descriptor.deletedAt).toBeUndefined();
  });

  it("searches released paired Worker history only in all-status titles and messages on its original execution node", async () => {
    const fixture = createFixture();
    const services = servicesFor(fixture);
    const { store, sessionId } = fixture;
    const binding = (state: string, id = sessionId, openingRejected = false) => {
      store.setSetting("service", "paired-worker-executions-v1", "binding", { sessionId: id, state, openingRejected });
    };
    store.setSetting("service", sessionId, "paired-worker-execution-v1", "binding");
    store.appendEvent({
      id: "inbound-worker-message", sessionId, backendId: "backend", targetId: "target", generation: 0,
      traceId: "incoming-history", payload: { type: "message_complete", role: "assistant",
        blocks: [{ kind: "text", text: "pairedworkerwitness" }] }
    });
    const titles = async (searchQuery: string, archived?: boolean) =>
      (await services.session.listSessions(create(contract.ListSessionsRequestSchema, {
        searchQuery, ...(archived !== undefined && { archived })
      }), context())).sessions ?? [];
    const messages = (sessionStatus?: "active" | "archived", query = "pairedworkerwitness") =>
      store.searchSessionMessages({ scope: { owner: true }, query, ...(sessionStatus && { filters: { sessionStatus } }) }).matches;
    for (const [state, id, rejected] of [["ready", sessionId, false], ["released", "different", false],
      ["released", sessionId, true]] as const) {
      binding(state, id, rejected);
      expect(await titles("Lifecycle")).toEqual([]);
      expect(messages()).toEqual([]);
    }
    for (const state of ["released", "archived"]) {
      binding(state);
      expect(await titles("Lifecycle")).toMatchObject([{ sessionId, archived: false, collaborationWorker: true,
        pairedWorkerOrigin: { released: true } }]);
      expect(await titles("")).toEqual([]);
      expect(await titles(" ")).toEqual([]);
      for (const archived of [false, true]) {
        expect(await titles("Lifecycle", archived)).toEqual([]);
        expect(messages(archived ? "archived" : "active")).toEqual([]);
      }
      expect(messages()).toMatchObject([{ sessionId }]);
      expect(messages(undefined, '"pairedworkerwitness"')).toMatchObject([{ sessionId }]);
      expect(store.searchSessionMessages({ scope: { targetId: "target" }, query: "pairedworkerwitness" }).matches)
        .toMatchObject([{ sessionId }]);
    }
    binding("ready");
    expect(messages()).toEqual([]);
  });

  it("marks the current collaboration lead for deletion without ending the active goal", async () => {
    const fixture = createFixture();
    const services = servicesFor(fixture);
    const sessionId = fixture.sessionId;
    const detail = async () => (await services.session.getSession(
      create(contract.GetSessionRequestSchema, { sessionId }), context()
    )).session;
    expect((await detail())?.activeCollaborationLead).toBeUndefined();
    const goal = fixture.store.createCollaborationGoal({
      id: "goal-before-delete", leadSessionId: sessionId, expectedSessionGeneration: 0,
      title: "Keep collaboration", objective: "Check independent state", createdAt: 1
    });
    expect((await detail())?.activeCollaborationLead).toBe(true);
    fixture.store.updateSession(sessionId, { title: "Reviewed lead" });
    const event = fixture.store.listEvents({ sessionId, order: "desc", limit: 1 })[0]!;
    expect(event.payload.type).toBe("session_changed");
    const deps = { store: fixture.store, sessionHost: fixture.host } as unknown as ConnectServiceDependencies;
    const owner = eventWithServiceCursor(event, deps, 1n, "ownerCatalog").payload?.kind;
    expect(owner).toMatchObject({ case: "sessionChanged", value: { session: { sessionId, activeCollaborationLead: true } } });
    const shared = eventWithServiceCursor(event, deps, 1n, "sharedTask").payload?.kind;
    expect(shared).toMatchObject({ case: "sessionChanged", value: { session: { sessionId } } });
    if (shared?.case !== "sessionChanged") throw new Error("Missing shared session update");
    expect(shared.value.session?.activeCollaborationLead).toBeUndefined();
    const list = await services.session.listSessions(create(contract.ListSessionsRequestSchema), context());
    expect(list.sessions?.find(item => item.sessionId === sessionId)?.activeCollaborationLead).toBe(true);
    const deleted = await services.operation.submitOperation(
      deleteRequest(fixture.connection.id, "delete-lead-task", sessionId, false), context()
    );
    expect(deleted.operation?.state).toBe(contract.OperationState.SUCCEEDED);
    expect(fixture.store.getSession(sessionId).descriptor.deletedAt).toBeDefined();
    expect(fixture.store.findActiveCollaborationGoalByLeadSession(sessionId)).toEqual(goal);
    expect(fixture.deleteNativeSession).not.toHaveBeenCalled();
  });

  it("refuses ordinary unarchive for archived collaboration Worker sessions while allowing ordinary archived tasks", async () => {
    const fixture = createFixture();
    const services = servicesFor(fixture);
    const workerSessionId = "session-collab-worker";
    fixture.store.createSession({
      id: workerSessionId,
      backendId: "backend",
      targetId: "target",
      title: "Archived Worker",
      binding: { opaqueRef: "native/worker", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    const goal = fixture.store.createCollaborationGoal({
      id: "goal-unarchive-guard",
      leadSessionId: fixture.sessionId,
      expectedSessionGeneration: 0,
      title: "Guard Goal",
      objective: "Verify worker lifecycle",
      createdAt: 1
    });
    const worker = fixture.store.claimDeferredEffectOperation<{ readonly workerId: string }>(
      { id: "op-create-worker-guard", kind: "create_collaboration_worker", body: { workerId: "worker-unarchive-guard" } },
      (store) => {
        store.reserveCollaborationWorker({
          id: "worker-unarchive-guard",
          goalId: goal.id,
          callerLeadSessionId: fixture.sessionId,
          expectedGoalRevision: goal.revision,
          createOperationId: "op-create-worker-guard",
          backendId: "backend",
          targetId: "target",
          permissionMode: "ask",
          planMode: false,
          fastMode: false,
          label: "auditor",
          role: "reviewer",
          assignment: "Inspect",
          softLimit: 5,
          hardLimit: 8,
          createdAt: 1
        });
      }
    );
    const reservedWorker = fixture.store.getCollaborationWorker("worker-unarchive-guard");
    expect(worker.claimed).toBe(true);
    const bound = fixture.store.bindCollaborationWorkerSession({
      workerId: reservedWorker.id,
      callerLeadSessionId: fixture.sessionId,
      expectedRevision: reservedWorker.revision,
      sessionId: workerSessionId,
      expectedSessionGeneration: 0,
      expectedBackendInstanceGeneration: 0,
      updatedAt: 2
    });
    fixture.store.appendEvent({
      id: "worker-msg-1",
      sessionId: workerSessionId,
      targetId: "target",
      backendId: "backend",
      generation: 0,
      traceId: "worker-trace",
      payload: {
        type: "message_complete",
        role: "assistant",
        blocks: [{ kind: "text", text: "collaborationworkerwitness active transcript" }]
      }
    });

    // While active (unarchived), the local Worker carries collaborationWorker=true on getSession,
    // stays excluded from ordinary listSessions/title search and owner-wide message search,
    // but remains searchable when scoped directly to its own sessionId.
    const activeWorkerDetail = await services.session.getSession(
      create(contract.GetSessionRequestSchema, { sessionId: workerSessionId }),
      context()
    );
    expect(activeWorkerDetail.session?.collaborationWorker).toBe(true);
    expect(activeWorkerDetail.session?.activeCollaborationLead).toBeUndefined();
    const activeListed = await services.session.listSessions(
      create(contract.ListSessionsRequestSchema, { searchQuery: "Worker" }),
      context()
    );
    expect((activeListed.sessions ?? []).map((item) => item.sessionId)).not.toContain(workerSessionId);
    expect(fixture.store.searchSessionMessages({ scope: { owner: true }, query: "collaborationworkerwitness" }).matches).toEqual([]);
    expect(fixture.store.searchSessionMessages({ scope: { sessionId: workerSessionId }, query: "collaborationworkerwitness" }).matches).toHaveLength(1);

    const stopped = fixture.store.updateCollaborationWorkerState({
      workerId: reservedWorker.id,
      callerLeadSessionId: fixture.sessionId,
      expectedRevision: bound.revision,
      status: "stopped",
      updatedAt: 3
    });
    fixture.store.updateCollaborationWorkerState({
      workerId: reservedWorker.id,
      callerLeadSessionId: fixture.sessionId,
      expectedRevision: stopped.revision,
      status: "archived",
      runtimeReleased: true,
      updatedAt: 4
    });
    const storedWorkerSession = fixture.store.getSession(workerSessionId);
    fixture.store.updateSession(workerSessionId, { archived: true }, storedWorkerSession.revision, 3);

    // Once archived, the Worker appears in archived list/search as read-only history with collaborationWorker=true.
    const archivedListed = await services.session.listSessions(
      create(contract.ListSessionsRequestSchema, { archived: true, searchQuery: "Worker" }),
      context()
    );
    expect(archivedListed.sessions).toContainEqual(expect.objectContaining({
      sessionId: workerSessionId,
      archived: true,
      collaborationWorker: true
    }));
    expect(fixture.store.searchSessionMessages({ scope: { owner: true }, query: "collaborationworkerwitness" }).matches.map((m) => m.sessionId))
      .toEqual([workerSessionId]);

    await expect(services.operation.submitOperation(
      archiveRequest(fixture.connection.id, "unarchive-collab-worker", workerSessionId, false),
      context()
    )).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(fixture.store.getSession(workerSessionId).descriptor.archived).toBe(true);

    // Ordinary archived task still unarchives cleanly
    const ordinaryId = "session-ordinary-archived";
    fixture.store.createSession({
      id: ordinaryId,
      backendId: "backend",
      targetId: "target",
      title: "Ordinary Archived",
      binding: { opaqueRef: "native/ordinary", generation: 0 },
      pinned: false,
      archived: true,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
    await services.operation.submitOperation(
      archiveRequest(fixture.connection.id, "unarchive-ordinary-task", ordinaryId, false),
      context()
    );
    expect(fixture.store.getSession(ordinaryId).descriptor.archived).toBe(false);
  });
});

function servicesFor(fixture: ReturnType<typeof createFixture>, overrides: Record<string, unknown> = {}) {
  return createConnectServices({
    config: { publicOrigin: "https://orchestrator.example.test" },
    store: fixture.store,
    connections: {
      authenticate: () => fixture.connection,
      onRevoked: () => () => undefined,
      fence: () => undefined
    },
    artifacts: {},
    blobTransfers: {},
    artifactRepository: {},
    workspaces: {},
    workspaceChanges: {},
    sessionHost: fixture.host,
    sessionWorktrees: {
      archive: fixture.archiveWorktree,
      release: fixture.releaseWorktree
    },
    gitSafety: { closeSession: fixture.closeGitSafety },
    terminals: { closeSession: fixture.closeTerminals },
    scheduler: {
      prepareScheduleDeletion: (input: Parameters<OperationalStore["prepareScheduleDeletionCleanup"]>[0]) =>
        fixture.store.prepareScheduleDeletionCleanup(input),
      beginScheduleDeletion: async () => [],
      releaseScheduleDeletion: () => undefined
    },
    adapters: [],
    browserActivity: [],
    registerServiceCleanup: (cleanup: () => void) => {
      fixture.serviceCleanups.add(cleanup);
      return () => fixture.serviceCleanups.delete(cleanup);
    },
    close: async () => undefined,
    ...overrides
  } as unknown as OrchestratorApplication);
}

function personalPurpose(fixture: ReturnType<typeof createFixture>): void {
  const session = fixture.store.getSession(fixture.sessionId).descriptor;
  savePersonalDevelopmentPurpose(fixture.store, { format: 1, ownerId: "personal-owner", taskId: "personal-task", creationOperationId: "personal-create",
    sessionId: session.id, targetId: session.targetId, targetRevision: fixture.store.getTarget(session.targetId).revision.toString(),
    backendId: session.backendId, backendGeneration: 0, phase: "adopted", editing: "editing", binding: session.binding, worktree: session.worktree! });
}

function durableMutationHost(
  store: OperationalStore,
  connection: ConnectionRecord,
  effects: {
    readonly closeIfActive: (sessionId: string) => Promise<void>;
    readonly deleteNativeSession: (sessionId: string, operationId?: string) => Promise<void>;
    readonly prepareSessionLifecycleClose: (sessionId: string, disposition: "archive" | "delete") => Promise<void>;
  }
): SessionHost {
  return {
    ...effects,
    isPartnerSessionRetiring: () => false,
    assertSessionLifecycleIdle: () => undefined,
    async mutate<T>(input: {
      readonly operationId: string;
      readonly connection: ConnectionRecord;
      readonly kind: string;
      readonly body: unknown;
      readonly commit: (target: OperationalStore) => T;
      readonly precondition?: (target: OperationalStore) => void;
      readonly effect?: () => Promise<void>;
      readonly complete?: (commit: () => OperationExecution<T>) => Promise<OperationExecution<T>>;
      readonly preserveClaimOnEffectFailure?: (error: unknown) => boolean;
    }): Promise<OperationExecution<T>> {
      const claim = store.claimAuthorizedDeferredEffectOperation<T>(
        connection.id,
        connection.authKeyDigest,
        { id: input.operationId, kind: input.kind, body: input.body },
        input.precondition
      );
      if (!claim.claimed) return { replayed: true, value: claim.value, operation: claim.operation };
      try {
        await input.effect?.();
        const commit = () => store.completeAuthorizedDeferredEffectOperation(
          connection.id,
          connection.authKeyDigest,
          input.operationId,
          claim.operation.bodyHash,
          input.commit
        );
        return input.complete === undefined ? commit() : await input.complete(commit);
      } catch (error) {
        if (input.preserveClaimOnEffectFailure?.(error) !== true) {
          store.failEffectOperation(input.operationId, claim.operation.bodyHash, error);
        }
        throw error;
      }
    }
  } as unknown as SessionHost;
}

function deleteRequest(
  connectionId: string,
  operationId: string,
  sessionId: string,
  deleteNativeSession = true
) {
  return create(contract.SubmitOperationRequestSchema, {
    operationId,
    connectionId,
    mutation: create(contract.OperationMutationSchema, {
      payload: {
        case: "deleteSession",
        value: create(contract.DeleteSessionMutationSchema, {
          sessionId,
          deleteNativeSession,
          deleteArtifacts: true
        })
      }
    })
  });
}

function archiveRequest(connectionId: string, operationId: string, sessionId: string, archived = true) {
  return create(contract.SubmitOperationRequestSchema, {
    operationId,
    connectionId,
    mutation: create(contract.OperationMutationSchema, {
      payload: {
        case: "archiveSession",
        value: create(contract.ArchiveSessionMutationSchema, { sessionId, archived })
      }
    })
  });
}

function context(): never {
  return { requestHeader: new Headers(), signal: new AbortController().signal } as never;
}

function createFixture() {
  const directory = mkdtempSync(join(tmpdir(), "joko-session-lifecycle-"));
  const store = new OperationalStore(join(directory, "store.sqlite"));
  const serviceCleanups = new Set<() => void>();
  cleanups.push(() => {
    for (const cleanup of serviceCleanups) cleanup();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.upsertBackend({
    id: "backend",
    displayName: "Backend",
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
    id: "target",
    backendId: "backend",
    displayName: "Workspace",
    workspaceRoot: directory,
    managed: false,
    trusted: true
  });
  const sessionId = "session-lifecycle";
  store.createSession({
    id: sessionId,
    backendId: "backend",
    targetId: "target",
    title: "Lifecycle task",
    binding: { opaqueRef: "native/lifecycle", generation: 0 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    worktree: {
      leaseId: "lease-lifecycle",
      workspaceId: "workspace-lifecycle",
      path: join(directory, "worktree"),
      repositoryRoot: directory,
      branch: "joko/ephemeral/lifecycle",
      sourceRef: "refs/heads/main",
      sourceCommit: "a".repeat(40),
      sourceStrategy: "current_branch",
      sourceRefreshed: false,
      state: "active",
      acquiredAt: 1,
      updatedAt: 1
    },
    createdAt: 1,
    updatedAt: 1
  });
  const connection = store.createConnection({
    id: "connection",
    name: "Test client",
    authKeyDigest: "digest"
  });
  const closeIfActive = vi.fn(async (_sessionId: string) => undefined);
  const deleteNativeSession = vi.fn(async (_sessionId: string, _operationId?: string) => undefined);
  const prepareSessionLifecycleClose = vi.fn(async (_sessionId: string, _disposition: "archive" | "delete") => undefined);
  const archiveWorktree = vi.fn(async (id: string) => {
    store.updateSessionWorktreeState(id, "preserved", Date.now());
  });
  const releaseWorktree = vi.fn(async (_id: string) => undefined);
  const closeGitSafety = vi.fn(async (_id: string) => undefined);
  const closeTerminals = vi.fn(async (_id: string) => undefined);
  const host = Object.assign(
    durableMutationHost(store, connection, {
      closeIfActive,
      deleteNativeSession,
      prepareSessionLifecycleClose
    }),
    {
      sideChatSourceAllowed: () => false,
      historyForkSourceAllowed: () => false,
      historyRewindAllowed: () => false,
      localAppToolPolicy: () => undefined,
      inboxSnoozeAllowed: () => false,
      partnerSnoozeAllowed: () => false,
      composerDraftSync: () => false,
      isSessionActive: () => false,
      getSessionRuntimeModel: () => undefined,
      getSessionModelOptions: () => undefined,
      getSessionRuntimeControl: () => ({}),
      resolveContextDefaults: () => undefined
    }
  );
  return {
    directory,
    store,
    connection,
    sessionId,
    host,
    closeIfActive,
    deleteNativeSession,
    prepareSessionLifecycleClose,
    archiveWorktree,
    releaseWorktree,
    closeGitSafety,
    closeTerminals,
    serviceCleanups,
    disposeServices() {
      for (const cleanup of [...serviceCleanups]) cleanup();
      serviceCleanups.clear();
    }
  };
}
