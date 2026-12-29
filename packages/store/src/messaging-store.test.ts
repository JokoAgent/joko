import { createCipheriv } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  OperationalStore,
  StaleGenerationError,
  StoreError,
  messagingConversationContextAad,
  operationBodyHash,
  type MessagingDeliveryRecord
} from "./index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("OperationalStore messaging", () => {
  it("counts exactly five waiting member requests without consuming an owner slot", () => {
    const { store, sessionId, connectionId, generation, conversationId } = createActiveFixture({ kind: "group" });
    for (let i = 0; i <= 5; ++i) {
      const suffix = `chat-queue-${i}`;
      const { request } = store.createMessagingInboundRequest({ connectionId, expectedChannelGeneration: generation,
        conversationId, providerRequestIds: [`provider-${i}`], bodyHash: operationBodyHash({ text: suffix }),
        protectedContent: false, occurredAt: 20 + i, receivedAt: 20 + i });
      seedQueueLineage(store, sessionId, suffix, suffix, 20 + i, i !== 0);
      store.bindMessagingInboundAdmission({ requestId: request.id, expectedRevision: request.revision, conversationId,
        operationId: `operation-${suffix}`, runId: `run-${suffix}`, attemptId: `attempt-${suffix}`,
        queueItemId: `queue-${suffix}`, updatedAt: 20 + i });
      expect(store.messagingMemberQueueFull(conversationId)).toBe(i === 5);
      expect(store.messagingMemberQueueFull("another-chat")).toBe(false);
    }
  });

  it.each([undefined, 0, 30, 50, 100])("pauses group members at the inclusive limit %s and resumes only on owner speech or explicit reset", memberLimit => {
    const f = createActiveFixture({ kind: "group" });
    const { connectionId, generation, conversationId } = f;
    const chat = f.store.getMessagingConversation(conversationId);
    const draft = { connectionId, conversationId, expectedGeneration: generation,
      expectedRouteRevision: f.store.getMessagingRoute("global").revision, overrides: { fastMode: false, members: true, memberLimit } };
    const initial = f.store.putMessagingChatSettings(draft);
    const enabled = () => f.store.messagingGroupMembersEnabled(connectionId, generation, chat.providerConversationId);
    expect(enabled()).toBe(true);
    expect(f.store.messagingGroupMembersEnabled(connectionId, generation + 1, chat.providerConversationId)).toBe(false);
    expect(f.store.messagingGroupMembersEnabled(connectionId, generation, "-199")).toBe(false);
    if (memberLimit === 0) {
      for (let i = 0; i < 101; ++i) expect(f.store.noteMessagingChatSpeaker(chat, false)).toBe(false);
      expect(f.store.getMessagingChatSettings(chat)).toEqual(initial);
      return;
    }
    const count = memberLimit ?? 10;
    for (let i = 1; i < count; ++i) expect(f.store.noteMessagingChatSpeaker(chat, false)).toBe(false);
    expect(f.store.noteMessagingChatSpeaker(chat, true)).toBe(false);
    for (let i = 1; i < count; ++i) expect(f.store.noteMessagingChatSpeaker(chat, false)).toBe(false);
    expect(f.store.getMessagingChatSettings(chat).revision).toBe(initial.revision);
    expect(f.store.noteMessagingChatSpeaker(chat, false)).toBe(true);
    f.reopen();
    expect(enabled()).toBe(false);
    expect(() => f.store.noteMessagingChatSpeaker(chat, false)).toThrow(/paused/);
    expect(() => f.store.putMessagingChatSettings({ ...draft, expectedRevision: initial.revision, resumeMembers: true })).toThrow();
    f.store.noteMessagingChatSpeaker(chat, true);
    expect(enabled()).toBe(true);
    for (let i = 0; i < count; ++i) f.store.noteMessagingChatSpeaker(chat, false);
    const paused = f.store.getMessagingChatSettings(chat);
    const edited = f.store.putMessagingChatSettings({ ...draft, expectedRevision: paused.revision,
      overrides: { ...draft.overrides, planMode: true } });
    expect(edited.membersPaused).toBe(true);
    expect(f.store.putMessagingChatSettings({ ...draft, expectedRevision: edited.revision, resumeMembers: true }).membersPaused).toBe(false);
  });

  it("requires the reviewed controller and source when binding an explicit chat model and clears both on reset", () => {
    const f = createActiveFixture({ kind: "group" });
    const { store, connectionId, generation, conversationId } = f;
    const conversation = store.getMessagingConversation(conversationId);
    const topic = store.ensureMessagingConversation({ id: "another-topic", connectionId, expectedChannelGeneration: generation,
      providerConversationId: conversation.providerConversationId, providerThreadId: "topic", conversationKind: "group", observedAt: 20 });
    const modelSource = { controllerDeviceId: "controller", key: "a".repeat(64) };
    const draft = { connectionId, conversationId, expectedGeneration: generation,
      expectedRouteRevision: store.resolveMessagingRoute(connectionId).revision, overrides: { fastMode: false, modelSource } };
    expect(() => store.putMessagingChatSettings({ ...draft, overrides: { ...draft.overrides,
      modelSource: { ...modelSource, key: "bad" } } })).toThrow(/source/);
    const saved = store.putMessagingChatSettings(draft);
    const route = store.resolveMessagingRoute(connectionId, topic);
    expect(route.modelSource).toEqual(modelSource);
    expect(route.modelId).toBeUndefined();
    const binding = { conversationId: topic.id, expectedRevision: topic.revision,
      expectedChannelGeneration: generation, sessionId: conversation.sessionId!,
      expectedSessionGeneration: conversation.sessionGeneration!, routeScopeKey: route.scopeKey };
    expect(() => store.bindMessagingConversation(binding)).toThrow(/model selection/);
    expect(() => store.bindMessagingConversation({ ...binding, resolvedRoute: { ...route, providerId: "p", modelId: "m",
      modelSource: { ...modelSource, controllerDeviceId: "someone-else" } } })).toThrow(/model selection/);
    expect(store.getMessagingConversation(topic.id).status).toBe("observed");
    store.putMessagingChatSettings({ ...draft, expectedRevision: saved.revision, overrides: { fastMode: false } });
    expect(store.getMessagingChatSettings(topic).overrides.modelSource).toBeUndefined();
  });

  it("shares chat overrides across topics, fences stale edits and preserves the bound task", () => {
    const f = createActiveFixture({ kind: "group" });
    const { connectionId, generation, conversationId } = f;
    const original = f.store.getMessagingConversation(conversationId);
    const topic = (id: string, chat: string) => f.store.ensureMessagingConversation({
      id, connectionId, expectedChannelGeneration: generation, providerConversationId: chat,
      providerThreadId: id, conversationKind: "group", observedAt: 17
    });
    const sibling = topic("second", "-100"), other = topic("third", "-101");
    f.store.upsertTarget({ id: "target-2", backendId: "backend-1", displayName: "Other",
      workspaceRoot: "D:/other", trusted: true, managed: false });
    const expectedRouteRevision = f.store.resolveMessagingRoute(connectionId).revision;
    const draft = { connectionId, conversationId, expectedGeneration: generation, expectedRouteRevision,
      overrides: { targetId: "target-2", providerId: "p", modelId: "m", effort: "high", fastMode: "ultrafast" as const,
        permissionMode: "acceptEdits" as const, planMode: true, members: true, memberLimit: 30 } };
    const saved = f.store.putMessagingChatSettings(draft);
    expect(() => f.store.putMessagingChatSettings({ ...draft, conversationId: sibling.id })).toThrow();
    expect(() => f.store.putMessagingChatSettings({ ...draft, expectedGeneration: generation + 1 })).toThrow(StaleGenerationError);
    expect(() => f.store.putMessagingChatSettings({ ...draft, conversationId: other.id,
      overrides: { fastMode: false, memberLimit: 1 } })).toThrow(/member policy/);
    f.reopen();
    expect(f.store.getMessagingChatSettings(sibling)).toEqual({ ...saved, conversationId: sibling.id });
    expect(f.store.resolveMessagingRoute(connectionId, sibling)).toMatchObject({
      targetId: "target-2", modelId: "m", providerId: "p", effort: "high", fastMode: "ultrafast",
      permissionMode: "acceptEdits", planMode: true, revision: saved.revision
    });
    expect(f.store.getMessagingConversation(original.id)).toEqual(original);
    expect(f.store.resolveMessagingRoute(connectionId, other)).toEqual(f.store.getMessagingRoute("global"));
    const base = f.store.putMessagingRoute({ connectionId, targetId: "target-1", providerId: "new", modelId: "model",
      fastMode: true, permissionMode: "ask", planMode: false });
    expect(() => f.store.putMessagingChatSettings({ ...draft, expectedRevision: saved.revision })).toThrow();
    const reset = f.store.putMessagingChatSettings({ ...draft, expectedRouteRevision: base.revision,
      expectedRevision: saved.revision, overrides: { fastMode: false } });
    expect(f.store.resolveMessagingRoute(connectionId, sibling)).toEqual({ ...base, revision: reset.revision });
    const current = f.store.getMessagingConnection(connectionId);
    const changed = f.store.replaceMessagingConfiguration({ connectionId, expectedRevision: current.revision,
      expectedGeneration: generation, configuration: {}, ownerProviderUserId: "99" });
    expect(f.store.getMessagingChatSettings(f.store.getMessagingConversation(sibling.id)).revision).toBeUndefined();
    expect(() => f.store.resolveMessagingRoute(connectionId, sibling)).toThrow(/no longer current/);
    const fresh = f.store.putMessagingChatSettings({ ...draft, expectedGeneration: changed.generation,
      expectedRouteRevision: base.revision });
    expect(fresh.overrides).toEqual(draft.overrides);
    f.store.replaceMessagingCredential({ connectionId, expectedGeneration: changed.generation, expectedRevision: changed.revision,
      credentialReferenceId: "second-ref", credentialGeneration: "2".repeat(64), enable: true });
    expect(f.store.getMessagingChatSettings(sibling).revision).toBeUndefined();
    expect(() => f.store.putMessagingChatSettings({ ...draft, expectedGeneration: changed.generation + 1 })).toThrow(/current/);
  });

  it("does not grant member access on a direct chat or accept a foreign chat id", () => {
    const f = createActiveFixture();
    const expectedRouteRevision = f.store.getMessagingRoute("global").revision;
    const input = { connectionId: f.connectionId, conversationId: f.conversationId,
      expectedGeneration: f.generation, expectedRouteRevision, overrides: { members: true, fastMode: false } };
    expect(() => f.store.putMessagingChatSettings(input)).toThrow(/member policy/);
    const other = f.store.createMessagingConnection({ id: "other", channel: "telegram", configuration: {} });
    expect(() => f.store.putMessagingChatSettings({ ...input, connectionId: other.id,
      expectedGeneration: other.generation, overrides: { fastMode: false } })).toThrow(/current/);
  });

  it("paginates inbound requests with equal timestamps without losing earlier rows", () => {
    const fixture = createActiveFixture();
    for (const id of ["request-a", "request-c", "request-b"]) {
      fixture.store.createMessagingInboundRequest({
        id, connectionId: fixture.connectionId, expectedChannelGeneration: fixture.generation,
        conversationId: fixture.conversationId, providerRequestIds: [id],
        bodyHash: operationBodyHash({ id }), protectedContent: false, occurredAt: 30, receivedAt: 30
      });
    }
    const page = (offset: number) => fixture.store.listMessagingInboundRequests({
      connectionId: fixture.connectionId, statuses: ["preparing"], limit: 2, offset
    }).map(({ id }) => id);
    expect(page(0)).toEqual(["request-c", "request-b"]);
    expect(page(2)).toEqual(["request-a"]);
  });

  it("reopens raw Telegram pages before cursor acknowledgement and commits cursor advancement with batch removal", () => {
    const fixture = createActiveFixture();
    const updates = [{ update_id: 9, message: { message_id: 81, media_group_id: "album-one",
      chat: { id: 42, type: "private" }, from: { id: 42 }, photo: [{ file_id: "photo-one" }] } }];
    fixture.store.saveMessagingPollBatch({ connectionId: fixture.connectionId, channelGeneration: fixture.generation,
      nextCursor: "10", updates });
    fixture.reopen();
    expect(fixture.store.getMessagingConnection(fixture.connectionId).cursor).toBeUndefined();
    expect(fixture.store.findMessagingPollBatch(fixture.connectionId, fixture.generation)).toEqual({ nextCursor: "10", updates });
    const connection = fixture.store.getMessagingConnection(fixture.connectionId);
    const acknowledge = (store: OperationalStore) => {
      store.updateMessagingConnectionRuntime({ connectionId: connection.id, expectedRevision: connection.revision,
        expectedGeneration: connection.generation, runtimeStatus: "connected", cursor: "10", updatedAt: 20 });
      store.clearMessagingPollBatch(connection.id, connection.generation);
    };
    expect(() => fixture.store.transaction(store => { acknowledge(store); throw new Error("interrupted acknowledgement"); }))
      .toThrow("interrupted acknowledgement");
    fixture.reopen();
    expect(fixture.store.getMessagingConnection(fixture.connectionId).cursor).toBeUndefined();
    expect(fixture.store.findMessagingPollBatch(fixture.connectionId, fixture.generation)).toEqual({ nextCursor: "10", updates });
    fixture.store.transaction(acknowledge);
    fixture.reopen();
    expect(fixture.store.getMessagingConnection(fixture.connectionId).cursor).toBe("10");
    expect(fixture.store.findMessagingPollBatch(fixture.connectionId, fixture.generation)).toBeUndefined();
  });

  it("retires retained Telegram raw pages with their transport generation and rejects late old-generation writes", () => {
    const fixture = createActiveFixture();
    const batch = { connectionId: fixture.connectionId, channelGeneration: fixture.generation,
      nextCursor: "10", updates: [{ update_id: 9, message: { message_id: 81, text: "retained page" } }] };
    fixture.store.saveMessagingPollBatch(batch);
    fixture.reopen();
    const connection = fixture.store.getMessagingConnection(fixture.connectionId);
    const disabled = fixture.store.setMessagingConnectionEnabled({ connectionId: connection.id,
      expectedRevision: connection.revision, expectedGeneration: connection.generation, enabled: false, updatedAt: 20 });
    fixture.reopen();
    expect(fixture.store.findMessagingPollBatch(connection.id, disabled.generation)).toBeUndefined();
    expect(() => fixture.store.findMessagingPollBatch(connection.id, connection.generation)).toThrow(StaleGenerationError);
    expect(() => fixture.store.saveMessagingPollBatch(batch)).toThrow(StaleGenerationError);
    // Check physical retirement as well as generation-fenced access: an old
    // provider page must not remain hidden in the operational inbox table.
    fixture.store.close();
    const reader = new DatabaseSync(fixture.filePath, { readOnly: true });
    try {
      expect(reader.prepare("SELECT COUNT(*) AS count FROM messaging_poll_batches WHERE connection_id = ?")
        .get(connection.id)?.["count"]).toBe(0);
    } finally { reader.close(); }
  });

  it("persists an enabled connection offline with a bounded failure and clears it on recovery", () => {
    const fixture = createFixture();
    const initial = fixture.store.createMessagingConnection({
      id: "wecom-offline",
      channel: "wecom",
      configuration: { format: 1, botId: "wecom-bot" },
      createdAt: 10
    });
    const enabled = fixture.store.replaceMessagingCredential({
      connectionId: initial.id,
      expectedRevision: initial.revision,
      expectedGeneration: initial.generation,
      credentialReferenceId: "managed-wecom-secret",
      credentialGeneration: "1".repeat(64),
      enable: true,
      updatedAt: 11
    });

    const offline = fixture.store.updateMessagingConnectionRuntime({
      connectionId: enabled.id,
      expectedRevision: enabled.revision,
      expectedGeneration: enabled.generation,
      runtimeStatus: "offline",
      error: { code: "network", summary: "WeCom is temporarily unavailable." },
      updatedAt: 12
    });
    expect(offline).toMatchObject({
      enabled: true,
      runtimeStatus: "offline",
      errorCode: "network",
      errorSummary: "WeCom is temporarily unavailable."
    });

    const connected = fixture.store.updateMessagingConnectionRuntime({
      connectionId: offline.id,
      expectedRevision: offline.revision,
      expectedGeneration: offline.generation,
      runtimeStatus: "connected",
      providerAccountId: "wecom-bot",
      error: null,
      connectedAt: 13,
      updatedAt: 13
    });
    expect(connected).toMatchObject({ runtimeStatus: "connected" });
    expect(connected.errorCode).toBeUndefined();
    expect(connected.errorSummary).toBeUndefined();
  });

  it("separates credential replacement from offline state and snapshots routes only when a conversation binds", () => {
    const fixture = createFixture();
    const initial = fixture.store.createMessagingConnection({
      id: "telegram-1",
      channel: "telegram",
      ownerProviderUserId: "42",
      configuration: { groupActivation: { "-100": "mention" } },
      createdAt: 10
    });
    expect(initial).toMatchObject({ generation: 1, enabled: false, runtimeStatus: "idle" });
    const route = fixture.store.putMessagingRoute({
      targetId: "target-1",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      updatedAt: 11
    });
    const configured = fixture.store.replaceMessagingCredential({
      connectionId: initial.id,
      expectedRevision: initial.revision,
      expectedGeneration: initial.generation,
      credentialReferenceId: "managed-credential-ref-1",
      credentialGeneration: "1".repeat(64),
      ownerProviderUserId: "42",
      enable: true,
      updatedAt: 12
    });
    const observed = fixture.store.ensureMessagingConversation({
      id: "conversation-1",
      connectionId: configured.id,
      expectedChannelGeneration: configured.generation,
      providerConversationId: "-100",
      providerThreadId: "55",
      conversationKind: "group",
      observedAt: 13
    });
    fixture.store.createSession({
      id: "messaging-session-1",
      backendId: "backend-1",
      targetId: "target-1",
      title: "Telegram group",
      providerId: "resolved-provider",
      modelId: "resolved-model",
      effort: "off",
      binding: { opaqueRef: "service/messaging/conversation-1", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 14,
      updatedAt: 14
    });
    const bound = fixture.store.bindMessagingConversation({
      conversationId: observed.id,
      expectedRevision: observed.revision,
      expectedChannelGeneration: configured.generation,
      sessionId: "messaging-session-1",
      expectedSessionGeneration: 0,
      routeScopeKey: route.scopeKey,
      updatedAt: 15
    });
    expect(bound).toMatchObject({
      status: "active",
      sessionId: "messaging-session-1",
      targetId: "target-1",
      backendId: "backend-1",
      permissionMode: "ask",
      providerId: "resolved-provider",
      modelId: "resolved-model",
      effort: "off"
    });

    const changedRoute = fixture.store.putMessagingRoute({
      expectedRevision: route.revision,
      targetId: "target-1",
      providerId: "later-provider",
      modelId: "later-model",
      effort: "high",
      fastMode: true,
      permissionMode: "auto",
      planMode: true,
      updatedAt: 16
    });
    expect(changedRoute).toMatchObject({ fastMode: true, permissionMode: "auto", planMode: true });
    expect(fixture.store.getMessagingConversation(bound.id)).toMatchObject({
      providerId: "resolved-provider",
      modelId: "resolved-model",
      effort: "off",
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    });

    const offline = fixture.store.setMessagingConnectionEnabled({
      connectionId: configured.id,
      expectedRevision: configured.revision,
      expectedGeneration: configured.generation,
      enabled: false,
      updatedAt: 17
    });
    expect(offline).toMatchObject({ generation: 3, enabled: false, runtimeStatus: "offline" });
    expect(fixture.store.getMessagingConversation(bound.id)).toMatchObject({
      status: "active",
      channelGeneration: 3,
      sessionId: "messaging-session-1"
    });
    expect(() => fixture.store.ensureMessagingConversation({
      connectionId: offline.id,
      expectedChannelGeneration: 2,
      providerConversationId: "-101",
      conversationKind: "group"
    })).toThrow(StaleGenerationError);

    const replaced = fixture.store.replaceMessagingCredential({
      connectionId: offline.id,
      expectedRevision: offline.revision,
      expectedGeneration: offline.generation,
      credentialReferenceId: "managed-credential-ref-2",
      credentialGeneration: "2".repeat(64),
      ownerProviderUserId: "84",
      enable: true,
      updatedAt: 18
    });
    expect(replaced).toMatchObject({ generation: 4, runtimeStatus: "connecting" });
    expect(replaced.cursor).toBeUndefined();
    expect(fixture.store.getMessagingConversation(bound.id).status).toBe("retired");

    const cleared = fixture.store.clearMessagingCredential({
      connectionId: replaced.id,
      expectedRevision: replaced.revision,
      expectedGeneration: replaced.generation,
      updatedAt: 19
    });
    expect(cleared).toMatchObject({
      generation: 5,
      enabled: false,
      runtimeStatus: "idle",
      ownerProviderUserId: "84"
    });
    expect(cleared.credentialReferenceId).toBeUndefined();
  });

  it.each([
    { providerId: "other-provider", modelId: "pinned-model", effort: "off" },
    { providerId: "pinned-provider", modelId: "other-model", effort: "off" },
    { providerId: "pinned-provider", modelId: "pinned-model", effort: "high" }
  ])("rejects a mismatch on an explicitly selected route axis: $providerId / $modelId / $effort", selection => {
    const { store } = createFixture();
    const created = store.createMessagingConnection({ id: "pinned-connection", channel: "telegram", ownerProviderUserId: "42", configuration: {} });
    const connection = store.replaceMessagingCredential({ connectionId: created.id, expectedRevision: created.revision,
      expectedGeneration: created.generation, credentialReferenceId: "private-credential-ref", credentialGeneration: "1".repeat(64), enable: true });
    const route = store.putMessagingRoute({ targetId: "target-1", providerId: "pinned-provider", modelId: "pinned-model",
      effort: "off", fastMode: false, permissionMode: "ask", planMode: false });
    const conversation = store.ensureMessagingConversation({ connectionId: connection.id, expectedChannelGeneration: connection.generation,
      providerConversationId: "42", conversationKind: "direct" });
    store.createSession({ id: "pinned-session", backendId: "backend-1", targetId: "target-1", title: "Pinned route", ...selection,
      binding: { opaqueRef: "service/messaging/pinned", generation: 0 }, pinned: false, archived: false,
      permissionMode: "ask", planMode: false, fastMode: false, createdAt: 14, updatedAt: 14 });
    expect(() => store.bindMessagingConversation({ conversationId: conversation.id, expectedRevision: conversation.revision,
      expectedChannelGeneration: connection.generation, sessionId: "pinned-session", expectedSessionGeneration: 0,
      routeScopeKey: route.scopeKey })).toThrow("Messaging Session does not match the selected creation-time route snapshot.");
    expect(store.getMessagingConversation(conversation.id).status).toBe("observed");
  });

  it("binds a Session with an explicitly validated channel-specific permission mode", () => {
    const fixture = createFixture();
    const initial = fixture.store.createMessagingConnection({
      id: "feishu-1",
      channel: "feishu",
      configuration: {},
      createdAt: 10
    });
    const route = fixture.store.putMessagingRoute({
      targetId: "target-1",
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      updatedAt: 11
    });
    const configured = fixture.store.replaceMessagingCredential({
      connectionId: initial.id,
      expectedRevision: initial.revision,
      expectedGeneration: initial.generation,
      credentialReferenceId: "managed-feishu-secret",
      credentialGeneration: "1".repeat(64),
      enable: true,
      updatedAt: 12
    });
    const observed = fixture.store.ensureMessagingConversation({
      id: "feishu-group",
      connectionId: configured.id,
      expectedChannelGeneration: configured.generation,
      providerConversationId: "oc_group",
      conversationKind: "group",
      observedAt: 13
    });
    fixture.store.createSession({
      id: "feishu-group-session",
      backendId: "backend-1",
      targetId: "target-1",
      title: "Feishu group",
      binding: { opaqueRef: "service/messaging/feishu-group", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "bypassPermissions",
      planMode: false,
      fastMode: false,
      createdAt: 14,
      updatedAt: 14
    });
    const binding = {
      conversationId: observed.id,
      expectedRevision: observed.revision,
      expectedChannelGeneration: configured.generation,
      sessionId: "feishu-group-session" as const,
      expectedSessionGeneration: 0,
      routeScopeKey: route.scopeKey,
      updatedAt: 15
    };

    expect(() => fixture.store.bindMessagingConversation(binding)).toThrow(
      "Messaging Session does not match the selected creation-time route snapshot."
    );
    const bound = fixture.store.bindMessagingConversation({
      ...binding,
      expectedPermissionMode: "bypassPermissions"
    });

    expect(bound).toMatchObject({
      status: "active",
      sessionId: "feishu-group-session",
      permissionMode: "bypassPermissions"
    });
  });

  it("claims an initially unknown owner without changing generation and can explicitly clear it", () => {
    const fixture = createFixture();
    const initial = fixture.store.createMessagingConnection({
      id: "dingtalk-1",
      channel: "dingtalk",
      configuration: { format: 1, appKey: "ding-app-key", groupActivation: {} },
      createdAt: 10
    });
    const claimed = fixture.store.claimMessagingConnectionOwner({
      connectionId: initial.id,
      expectedRevision: initial.revision,
      expectedGeneration: initial.generation,
      ownerProviderUserId: "owner-1",
      updatedAt: 11
    });

    expect(claimed).toMatchObject({ generation: 1, ownerProviderUserId: "owner-1", updatedAt: 11 });
    expect(fixture.store.claimMessagingConnectionOwner({
      connectionId: initial.id,
      expectedRevision: initial.revision,
      expectedGeneration: initial.generation,
      ownerProviderUserId: "owner-1",
      updatedAt: 12
    })).toEqual(claimed);
    expect(() => fixture.store.claimMessagingConnectionOwner({
      connectionId: initial.id,
      expectedRevision: claimed.revision,
      expectedGeneration: claimed.generation,
      ownerProviderUserId: "owner-2",
      updatedAt: 12
    })).toThrowError("Messaging connection ownership has already been claimed.");

    const replaced = fixture.store.replaceMessagingConfiguration({
      connectionId: claimed.id,
      expectedRevision: claimed.revision,
      expectedGeneration: claimed.generation,
      configuration: { format: 1, appKey: "replacement-key", groupActivation: {} },
      ownerProviderUserId: null,
      updatedAt: 13
    });
    expect(replaced).toMatchObject({ generation: 2 });
    expect(replaced.ownerProviderUserId).toBeUndefined();

    const credential = fixture.store.replaceMessagingCredential({
      connectionId: replaced.id,
      expectedRevision: replaced.revision,
      expectedGeneration: replaced.generation,
      credentialReferenceId: "managed-dingtalk-secret",
      credentialGeneration: "3".repeat(64),
      ownerProviderUserId: "owner-3",
      enable: true,
      updatedAt: 14
    });
    const cleared = fixture.store.clearMessagingCredential({
      connectionId: credential.id,
      expectedRevision: credential.revision,
      expectedGeneration: credential.generation,
      clearOwner: true,
      updatedAt: 15
    });
    expect(cleared.ownerProviderUserId).toBeUndefined();
  });

  it("retires old-generation inbound and external effects without replaying uncertain claims", () => {
    const fixture = createActiveFixture();
    const preparing = fixture.store.createMessagingInboundRequest({
      id: "generation-preparing",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestIds: ["telegram:update:201"],
      bodyHash: operationBodyHash({ text: "preparing" }),
      protectedContent: false,
      occurredAt: 20,
      receivedAt: 20
    }).request;
    const queuedCreation = fixture.store.createMessagingInboundRequest({
      id: "generation-queued",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestIds: ["telegram:update:202"],
      bodyHash: operationBodyHash({ text: "queued" }),
      protectedContent: false,
      occurredAt: 21,
      receivedAt: 21
    }).request;
    seedQueueLineage(fixture.store, fixture.sessionId, "generation-queued", "queued", 21);
    const queued = fixture.store.bindMessagingInboundAdmission({
      requestId: queuedCreation.id,
      expectedRevision: queuedCreation.revision,
      conversationId: fixture.conversationId,
      operationId: "operation-generation-queued",
      runId: "run-generation-queued",
      attemptId: "attempt-generation-queued",
      queueItemId: "queue-generation-queued",
      updatedAt: 22
    });

    const dispatchingDelivery = fixture.store.enqueueMessagingDelivery({
      id: "generation-dispatching",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      dedupeKey: "generation:dispatching",
      kind: "text",
      partIndex: 0,
      partCount: 1,
      payloadHash: operationBodyHash({ text: "uncertain" }),
      payload: { text: "uncertain" },
      createdAt: 23
    });
    expect(fixture.store.claimNextMessagingDelivery({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      claimToken: "generation-dispatch-claim",
      claimedAt: 24
    })?.id).toBe(dispatchingDelivery.id);
    const pendingDelivery = fixture.store.enqueueMessagingDelivery({
      id: "generation-pending",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      dedupeKey: "generation:pending",
      kind: "text",
      partIndex: 0,
      partCount: 1,
      payloadHash: operationBodyHash({ text: "not sent" }),
      payload: { text: "not sent" },
      createdAt: 25
    });

    const pendingInteraction = fixture.store.createMessagingInteraction({
      id: "generation-interaction-pending",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestId: "telegram:update:203",
      providerInteractionId: "callback-pending",
      providerMessageId: "203",
      actionHash: operationBodyHash({ decision: "pending" }),
      payload: { decision: "pending" },
      expiresAt: 100,
      createdAt: 26
    });
    const claimedInteraction = fixture.store.createMessagingInteraction({
      id: "generation-interaction-claimed",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestId: "telegram:update:204",
      providerInteractionId: "callback-claimed",
      providerMessageId: "204",
      actionHash: operationBodyHash({ decision: "claimed" }),
      payload: { decision: "claimed" },
      expiresAt: 100,
      createdAt: 27
    });
    expect(fixture.store.claimMessagingInteraction({
      interactionId: claimedInteraction.id,
      expectedRevision: claimedInteraction.revision,
      claimToken: "generation-interaction-claim",
      claimedAt: 28
    })?.status).toBe("claimed");

    const current = fixture.store.getMessagingConnection(fixture.connectionId);
    const disabled = fixture.store.setMessagingConnectionEnabled({
      connectionId: current.id,
      expectedRevision: current.revision,
      expectedGeneration: current.generation,
      enabled: false,
      updatedAt: 29
    });
    expect(disabled).toMatchObject({
      generation: fixture.generation + 1,
      enabled: false,
      runtimeStatus: "offline"
    });
    expect(fixture.store.getMessagingInboundRequest(preparing.id).status).toBe("cancelled");
    expect(fixture.store.getMessagingInboundRequest(queued.id).status).toBe("cancelled");
    expect(fixture.store.getMessagingDelivery(pendingDelivery.id).status).toBe("cancelled");
    expect(fixture.store.getMessagingDelivery(dispatchingDelivery.id)).toMatchObject({
      status: "unknown",
      errorCode: "generation_changed"
    });
    expect(fixture.store.getMessagingInteraction(pendingInteraction.id)).toMatchObject({
      status: "expired",
      outcomeCode: "generation_changed"
    });
    expect(fixture.store.getMessagingInteraction(claimedInteraction.id)).toMatchObject({
      status: "unknown",
      outcomeCode: "generation_changed"
    });
    expect(fixture.store.getMessagingConversation(fixture.conversationId)).toMatchObject({
      status: "active",
      channelGeneration: disabled.generation
    });
    expect(fixture.store.setMessagingConnectionEnabled({
      connectionId: disabled.id,
      expectedRevision: disabled.revision,
      expectedGeneration: disabled.generation,
      enabled: false,
      updatedAt: 30
    })).toEqual(disabled);
  });

  it("deduplicates inbound requests and atomically binds the exact Session Queue lineage", () => {
    const fixture = createActiveFixture();
    const bodyHash = operationBodyHash({ text: "hello" });
    const created = fixture.store.createMessagingInboundRequest({
      id: "request-1",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestIds: ["telegram:update:11", "telegram:update:10"],
      providerMessageId: "5",
      bodyHash,
      protectedContent: false,
      occurredAt: 30,
      receivedAt: 31
    });
    expect(created).toMatchObject({
      created: true,
      request: {
        providerRequestIds: ["telegram:update:10", "telegram:update:11"],
        status: "preparing"
      }
    });
    expect(fixture.store.createMessagingInboundRequest({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestIds: ["telegram:update:10", "telegram:update:11"],
      providerMessageId: "5",
      bodyHash,
      protectedContent: false,
      occurredAt: 30,
      receivedAt: 32
    })).toMatchObject({ created: false, request: { id: "request-1" } });
    expect(() => fixture.store.createMessagingInboundRequest({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      providerRequestIds: ["telegram:update:10"],
      bodyHash: operationBodyHash({ text: "changed" }),
      protectedContent: false,
      occurredAt: 30
    })).toThrow(/conflicts/u);

    seedQueueLineage(fixture.store, fixture.sessionId, "inbound-1", "hello", 33);
    const queue = fixture.store.getQueueItem("queue-inbound-1");
    const bound = fixture.store.bindMessagingInboundAdmission({
      requestId: "request-1",
      expectedRevision: created.request.revision,
      conversationId: fixture.conversationId,
      operationId: "operation-inbound-1",
      runId: "run-inbound-1",
      attemptId: "attempt-inbound-1",
      queueItemId: queue.id,
      updatedAt: 34
    });
    expect(bound).toMatchObject({
      status: "queued",
      operationId: "operation-inbound-1",
      runId: "run-inbound-1",
      attemptId: "attempt-inbound-1",
      queueItemId: "queue-inbound-1"
    });

    const completed = fixture.store.updateMessagingInboundRequestStatus({
      requestId: bound.id,
      expectedRevision: bound.revision,
      status: "completed",
      updatedAt: 35
    });
    expect(completed.status).toBe("completed");

    const protectedRequest = fixture.store.createMessagingInboundRequest({
      id: "protected-request",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestIds: ["telegram:update:12"],
      bodyHash: operationBodyHash({ protected: true }),
      protectedContent: true,
      occurredAt: 36,
      receivedAt: 36
    }).request;
    expect(() => fixture.store.attachMessagingRequestArtifact({
      requestId: protectedRequest.id,
      expectedRevision: protectedRequest.revision,
      ordinal: 0,
      artifactId: "must-not-be-looked-up"
    })).toThrow(/Protected/u);

    fixture.reopen();
    expect(fixture.store.getMessagingInboundRequest("request-1")).toMatchObject({
      status: "completed",
      queueItemId: "queue-inbound-1"
    });
    expect(fixture.store.recoverPreparingMessagingInboundRequests(40)).toBe(1);
    expect(fixture.store.getMessagingInboundRequest("protected-request")).toMatchObject({
      status: "dispatch_unknown",
      errorCode: "recovery_unknown"
    });
  });

  it("bounds group history, rejects protected retention, and never keeps credential-like text", () => {
    const fixture = createActiveFixture({ kind: "group" });
    for (let index = 1; index <= 3; index += 1) {
      fixture.store.appendMessagingGroupObservation({
        conversationId: fixture.conversationId,
        providerMessageId: String(index),
        providerUserId: "99",
        displayName: "Guest",
        isBot: false,
        text: index === 2 ? "password=hunter2" : `message ${index}`,
        attachmentNames: [],
        protectedContent: false,
        occurredAt: 40 + index,
        createdAt: 40 + index,
        maximumEntries: 2
      });
    }
    const history = fixture.store.listMessagingGroupObservations({
      conversationId: fixture.conversationId
    });
    expect(history.map((entry) => entry.providerMessageId)).toEqual(["3", "2"]);
    expect(history.map((entry) => entry.text).join("\n")).not.toContain("hunter2");
    expect(() => fixture.store.appendMessagingGroupObservation({
      conversationId: fixture.conversationId,
      providerMessageId: "4",
      providerUserId: "99",
      displayName: "Guest",
      isBot: false,
      text: "must not persist",
      attachmentNames: [],
      protectedContent: true,
      occurredAt: 44
    })).toThrow(/Protected/u);
  });

  it.each(["sent", "unknown"] as const)("holds a DingTalk final behind edits and orders its tail across restart with the final %s", status => {
    const fixture = createActiveFixture({ channel: "dingtalk" });
    const enqueue = (kind: "notice" | "text" | "file", payload: unknown, partIndex: number) =>
      fixture.store.enqueueMessagingDelivery({ connectionId: fixture.connectionId, expectedChannelGeneration: fixture.generation,
        conversationId: fixture.conversationId, dedupeKey: kind === "notice" ? "request:req:progress:frame:1" : "run:ordered:answer",
        kind, partIndex, partCount: kind === "notice" ? 1 : 2, payloadHash: operationBodyHash(payload),
        payload, createdAt: 50, availableAt: 50 + partIndex });
    const edit = enqueue("notice", { replyStream: { requestId: "req", phase: "edit" } }, 0);
    const progress = claimMessagingPart(fixture, 55)!;
    expect(progress.id).toBe(edit.id);
    const final = enqueue("text", { streamFinalRequestId: "req" }, 0);
    const tail = enqueue("file", { files: [] }, 1);
    expect(claimMessagingPart(fixture, 60)).toBeUndefined();
    settleMessagingPart(fixture, progress, 61);
    const part = claimMessagingPart(fixture, 62)!;
    expect(part.id).toBe(final.id);
    expect(claimMessagingPart(fixture, 63)).toBeUndefined();
    if (status === "unknown") {
      fixture.reopen();
      expect(fixture.store.recoverClaimedMessagingDeliveries(64)).toBe(1);
      expect(claimMessagingPart(fixture, 65)).toBeUndefined();
      expect(fixture.store.getMessagingDelivery(tail.id)).toMatchObject({ status: "cancelled", attempts: 0 });
    } else {
      const failed = fixture.store.settleMessagingDelivery({ deliveryId: part.id, expectedRevision: part.revision,
        claimToken: part.claimToken!, status: "failed", errorCode: "rate_limited", settledAt: 64 });
      fixture.store.retryMessagingDelivery({ deliveryId: failed.id, expectedRevision: failed.revision,
        expectedChannelGeneration: fixture.generation, availableAt: 90 });
      fixture.reopen();
      expect(claimMessagingPart(fixture, 80)).toBeUndefined();
      const retry = claimMessagingPart(fixture, 90)!;
      expect(retry.id).toBe(final.id);
      settleMessagingPart(fixture, retry, 91);
      expect(claimMessagingPart(fixture, 92)?.id).toBe(tail.id);
    }
  });

  it.each([0, 1, 2])("keeps Telegram answer order while part %i waits for a durable retry", (retryIndex) => {
    const fixture = createActiveFixture();
    const answer = enqueueTelegramAnswer(fixture, "run:ordered:answer");
    const claim = (at: number) => claimMessagingPart(fixture, at);
    for (let index = 0; index < retryIndex; index++) {
      const part = claim(100 + index * 2)!;
      expect(part.id).toBe(answer[index]!.id);
      settleMessagingPart(fixture, part, 101 + index * 2);
    }
    const rejected = claim(110)!;
    expect(rejected.id).toBe(answer[retryIndex]!.id);
    expect(claim(111)).toBeUndefined();
    const failed = fixture.store.settleMessagingDelivery({ deliveryId: rejected.id, expectedRevision: rejected.revision,
      claimToken: rejected.claimToken!, status: "failed", errorCode: "rate_limited", settledAt: 112 });
    fixture.store.retryMessagingDelivery({ deliveryId: failed.id, expectedRevision: failed.revision,
      expectedChannelGeneration: fixture.generation, availableAt: 1_000 });
    const [other] = enqueueTelegramAnswer(fixture, "run:independent:answer", 1);
    fixture.reopen();
    const independent = claim(900)!;
    expect(independent.id).toBe(other!.id);
    settleMessagingPart(fixture, independent, 901);
    expect(claim(999)).toBeUndefined();
    for (let index = retryIndex; index < answer.length; index++) {
      const part = claim(1_000 + index)!;
      expect(part).toMatchObject({ id: answer[index]!.id, partIndex: index, attempts: index === retryIndex ? 2 : 1 });
      settleMessagingPart(fixture, part, 1_000 + index);
    }
    expect(claim(1_010)).toBeUndefined();
    expect(answer.map(({ id }) => fixture.store.getMessagingDelivery(id).status)).toEqual(["sent", "sent", "sent"]);
  });

  it.each(["failed", "unknown"] as const)("retires unsent Telegram tails when the first effect is %s", (status) => {
    const fixture = createActiveFixture();
    const [first, ...tail] = enqueueTelegramAnswer(fixture, "run:incomplete:answer");
    const claimed = claimMessagingPart(fixture, 100)!;
    expect(claimed.id).toBe(first!.id);
    if (status === "failed") fixture.store.settleMessagingDelivery({ deliveryId: claimed.id, expectedRevision: claimed.revision,
      claimToken: claimed.claimToken!, status: "failed", errorCode: "provider_rejected", settledAt: 101 });
    fixture.reopen();
    if (status === "unknown") expect(fixture.store.recoverClaimedMessagingDeliveries(102)).toBe(1);
    const [other] = enqueueTelegramAnswer(fixture, "run:next:answer", 1);
    expect(claimMessagingPart(fixture, 103)?.id).toBe(other!.id);
    expect(fixture.store.getMessagingDelivery(first!.id)).toMatchObject({ status, attempts: 1 });
    for (const part of tail) expect(fixture.store.getMessagingDelivery(part.id)).toMatchObject({ status: "cancelled", attempts: 0 });
  });

  it("claims outbound and interaction effects once and recovers uncertain effects without replay", () => {
    const fixture = createActiveFixture();
    const payload = { text: "answer [REDACTED]" };
    const delivery = fixture.store.enqueueMessagingDelivery({
      id: "delivery-1",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      dedupeKey: "run-1:final",
      kind: "text",
      partIndex: 0,
      partCount: 1,
      payloadHash: operationBodyHash(payload),
      payload,
      createdAt: 50
    });
    const claimed = fixture.store.claimNextMessagingDelivery({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      claimToken: "delivery-claim-token-1",
      claimedAt: 51
    });
    expect(claimed).toMatchObject({ id: delivery.id, status: "dispatching", attempts: 1 });
    expect(fixture.store.claimNextMessagingDelivery({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      claimToken: "delivery-claim-token-2",
      claimedAt: 51
    })).toBeUndefined();
    expect(fixture.store.recoverClaimedMessagingDeliveries(52)).toBe(1);
    expect(fixture.store.getMessagingDelivery(delivery.id)).toMatchObject({
      status: "unknown",
      errorCode: "recovery_unknown",
      payload
    });
    expect(fixture.store.claimNextMessagingDelivery({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      claimToken: "delivery-claim-token-3",
      claimedAt: 53
    })).toBeUndefined();

    const retryPayload = { text: "retryable" };
    const retryable = fixture.store.enqueueMessagingDelivery({
      id: "delivery-2",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      dedupeKey: "run-2:final",
      kind: "text",
      partIndex: 0,
      partCount: 1,
      payloadHash: operationBodyHash(retryPayload),
      payload: retryPayload,
      createdAt: 54
    });
    const retryClaim = fixture.store.claimNextMessagingDelivery({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      claimToken: "delivery-claim-token-4",
      claimedAt: 55
    })!;
    const failed = fixture.store.settleMessagingDelivery({
      deliveryId: retryable.id,
      expectedRevision: retryClaim.revision,
      claimToken: retryClaim.claimToken!,
      status: "failed",
      errorCode: "rate_limited",
      settledAt: 56
    });
    const pending = fixture.store.retryMessagingDelivery({
      deliveryId: failed.id,
      expectedRevision: failed.revision,
      expectedChannelGeneration: fixture.generation,
      availableAt: 60
    });
    expect(pending.status).toBe("pending");
    const sentClaim = fixture.store.claimNextMessagingDelivery({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      claimToken: "delivery-claim-token-5",
      claimedAt: 60
    })!;
    expect(fixture.store.settleMessagingDelivery({
      deliveryId: sentClaim.id,
      expectedRevision: sentClaim.revision,
      claimToken: sentClaim.claimToken!,
      status: "sent",
      providerMessageId: "777",
      settledAt: 61
    })).toMatchObject({ status: "sent", providerMessageId: "777", attempts: 2 });
    expect(fixture.store.findMessagingDeliveryByDedupe({
      connectionId: fixture.connectionId,
      channelGeneration: fixture.generation,
      dedupeKey: "run-2:final"
    })).toMatchObject({ id: retryable.id, status: "sent" });

    const interactionPayload = { decision: "approve", text: "permission details [REDACTED]" };
    const interaction = fixture.store.createMessagingInteraction({
      id: "interaction-1",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestId: "telegram:update:90",
      providerInteractionId: "callback-90",
      providerMessageId: "80",
      actionHash: operationBodyHash(interactionPayload),
      payload: interactionPayload,
      expiresAt: 100,
      createdAt: 70
    });
    const interactionClaim = fixture.store.claimMessagingInteraction({
      interactionId: interaction.id,
      expectedRevision: interaction.revision,
      claimToken: "interaction-claim-token",
      claimedAt: 71
    });
    expect(interactionClaim?.status).toBe("claimed");
    expect(fixture.store.recoverClaimedMessagingInteractions(72)).toBe(1);
    expect(fixture.store.getMessagingInteraction(interaction.id)).toMatchObject({
      status: "unknown",
      outcomeCode: "recovery_unknown",
      payload: interactionPayload
    });
    expect(fixture.store.listMessagingInteractions({
      connectionId: fixture.connectionId,
      statuses: ["unknown"]
    })).toEqual([expect.objectContaining({ id: interaction.id })]);
  });

  it("persists only sealed latest conversation context with source idempotency, exact CAS, and material retirement", () => {
    const fixture = createActiveFixture({ channel: "wechat" });
    const materialGeneration = "1".repeat(64);
    const aad = messagingConversationContextAad({
      connectionId: fixture.connectionId,
      materialGeneration,
      conversationId: fixture.conversationId
    });
    const rawContextA = "private-wechat-context-a";
    const sealedA = sealMessagingContext(rawContextA, aad, 1);

    expect(() => fixture.store.transaction((store) => {
      const request = store.createMessagingInboundRequest({
        id: "context-request-a",
        connectionId: fixture.connectionId,
        expectedChannelGeneration: fixture.generation,
        conversationId: fixture.conversationId,
        providerRequestIds: ["wechat:update:a"],
        providerMessageId: "wechat-message-a",
        bodyHash: operationBodyHash({ text: "first" }),
        protectedContent: false,
        occurredAt: 20,
        receivedAt: 20
      }).request;
      store.putMessagingConversationContext({
        connectionId: fixture.connectionId,
        expectedChannelGeneration: fixture.generation,
        expectedMaterialGeneration: materialGeneration,
        conversationId: fixture.conversationId,
        sourceRequestId: request.id,
        expectedRevision: null,
        sealed: sealedA,
        updatedAt: 20
      });
      const connection = store.getMessagingConnection(fixture.connectionId);
      store.updateMessagingConnectionRuntime({
        connectionId: connection.id,
        expectedRevision: connection.revision,
        expectedGeneration: connection.generation,
        runtimeStatus: "connected",
        cursor: "cursor-rolled-back",
        updatedAt: 20
      });
      throw new Error("rollback context batch");
    })).toThrow("rollback context batch");
    expect(fixture.store.findMessagingInboundRequest("context-request-a")).toBeUndefined();
    expect(fixture.store.findMessagingConversationContext(fixture.conversationId)).toBeUndefined();
    expect(fixture.store.getMessagingConnection(fixture.connectionId).cursor).toBeUndefined();

    const first = fixture.store.transaction((store) => {
      const request = store.createMessagingInboundRequest({
        id: "context-request-a",
        connectionId: fixture.connectionId,
        expectedChannelGeneration: fixture.generation,
        conversationId: fixture.conversationId,
        providerRequestIds: ["wechat:update:a"],
        providerMessageId: "wechat-message-a",
        bodyHash: operationBodyHash({ text: "first" }),
        protectedContent: false,
        occurredAt: 20,
        receivedAt: 20
      }).request;
      const context = store.putMessagingConversationContext({
        connectionId: fixture.connectionId,
        expectedChannelGeneration: fixture.generation,
        expectedMaterialGeneration: materialGeneration,
        conversationId: fixture.conversationId,
        sourceRequestId: request.id,
        expectedRevision: null,
        sealed: sealedA,
        updatedAt: 20
      });
      const connection = store.getMessagingConnection(fixture.connectionId);
      store.updateMessagingConnectionRuntime({
        connectionId: connection.id,
        expectedRevision: connection.revision,
        expectedGeneration: connection.generation,
        runtimeStatus: "connected",
        cursor: "cursor-a",
        updatedAt: 20
      });
      return context;
    });
    expect(first).toMatchObject({
      connectionId: fixture.connectionId,
      materialGeneration,
      conversationId: fixture.conversationId,
      sourceRequestId: "context-request-a",
      sealed: sealedA
    });

    fixture.reopen();
    expect(fixture.store.getMessagingConnection(fixture.connectionId).cursor).toBe("cursor-a");
    expect(fixture.store.getMessagingConversationContext(fixture.conversationId)).toEqual(first);
    expect(readFileSync(fixture.filePath).includes(Buffer.from(rawContextA, "utf8"))).toBe(false);

    const replay = fixture.store.putMessagingConversationContext({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      expectedMaterialGeneration: materialGeneration,
      conversationId: fixture.conversationId,
      sourceRequestId: "context-request-a",
      expectedRevision: null,
      sealed: sealMessagingContext(rawContextA, aad, 2),
      updatedAt: 21
    });
    expect(replay).toEqual(first);

    const interaction = fixture.store.createMessagingInteraction({
      id: "context-interaction-b",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestId: "wechat:update:b",
      providerInteractionId: "wechat:text-reply:b",
      providerMessageId: "wechat-message-b",
      actionHash: operationBodyHash({ text: "approve" }),
      payload: { text: "approve" },
      expiresAt: 1_000,
      createdAt: 22
    });
    const sealedB = sealMessagingContext("private-wechat-context-b", aad, 3);
    const second = fixture.store.putMessagingConversationContext({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      expectedMaterialGeneration: materialGeneration,
      conversationId: fixture.conversationId,
      sourceInteractionId: interaction.id,
      expectedRevision: first.revision,
      sealed: sealedB,
      updatedAt: 22
    });
    expect(second).toMatchObject({ sourceInteractionId: interaction.id, sealed: sealedB });
    expect(second.revision).not.toBe(first.revision);

    const oldReplay = fixture.store.putMessagingConversationContext({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      expectedMaterialGeneration: materialGeneration,
      conversationId: fixture.conversationId,
      sourceRequestId: "context-request-a",
      expectedRevision: second.revision,
      sealed: sealMessagingContext(rawContextA, aad, 4),
      updatedAt: 23
    });
    expect(oldReplay).toEqual(second);

    const requestC = fixture.store.createMessagingInboundRequest({
      id: "context-request-c",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId,
      providerRequestIds: ["wechat:update:c"],
      providerMessageId: "wechat-message-c",
      bodyHash: operationBodyHash({ text: "third" }),
      protectedContent: false,
      occurredAt: 24,
      receivedAt: 24
    }).request;
    expect(() => fixture.store.putMessagingConversationContext({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      expectedMaterialGeneration: materialGeneration,
      conversationId: fixture.conversationId,
      sourceRequestId: requestC.id,
      expectedRevision: second.revision,
      sealed: { ...sealedB, ciphertext: rawContextA },
      updatedAt: 24
    })).toThrow(/envelope|ciphertext/u);
    expect(() => fixture.store.putMessagingConversationContext({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      expectedMaterialGeneration: materialGeneration,
      conversationId: fixture.conversationId,
      sourceRequestId: requestC.id,
      expectedRevision: first.revision,
      sealed: sealMessagingContext("private-wechat-context-c", aad, 5),
      updatedAt: 24
    })).toThrow(/revision/u);
    expect(fixture.store.getMessagingConversationContext(fixture.conversationId)).toEqual(second);
    expect(readFileSync(fixture.filePath).includes(Buffer.from("private-wechat-context-b", "utf8"))).toBe(false);

    const otherConversation = fixture.store.ensureMessagingConversation({
      id: "another-wechat-peer",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      providerConversationId: "other-wechat-peer",
      conversationKind: "direct",
      observedAt: 24
    });
    const wrongSource = fixture.store.createMessagingInboundRequest({
      id: "other-peer-request",
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      conversationId: otherConversation.id,
      providerRequestIds: ["wechat:update:other-peer"],
      providerMessageId: "wechat-message-other-peer",
      bodyHash: operationBodyHash({ text: "wrong peer" }),
      protectedContent: false,
      occurredAt: 24,
      receivedAt: 24
    }).request;
    expect(() => fixture.store.putMessagingConversationContext({
      connectionId: fixture.connectionId,
      expectedChannelGeneration: fixture.generation,
      expectedMaterialGeneration: materialGeneration,
      conversationId: fixture.conversationId,
      sourceRequestId: wrongSource.id,
      expectedRevision: second.revision,
      sealed: sealMessagingContext("wrong-peer-context", aad, 7),
      updatedAt: 24
    })).toThrow(/request authority/u);
    expect(fixture.store.getMessagingConversationContext(fixture.conversationId)).toEqual(second);

    const current = fixture.store.getMessagingConnection(fixture.connectionId);
    const rebound = fixture.store.replaceMessagingCredential({
      connectionId: current.id,
      expectedRevision: current.revision,
      expectedGeneration: current.generation,
      credentialReferenceId: "managed-credential-ref-2",
      credentialGeneration: "2".repeat(64),
      enable: true,
      updatedAt: 25
    });
    expect(fixture.store.findMessagingConversationContext(fixture.conversationId)).toBeUndefined();

    const nextConversation = fixture.store.ensureMessagingConversation({
      id: "active-conversation-after-rebind",
      connectionId: rebound.id,
      expectedChannelGeneration: rebound.generation,
      providerConversationId: "wechat-peer",
      conversationKind: "direct",
      observedAt: 26
    });
    const requestAfterRebind = fixture.store.createMessagingInboundRequest({
      id: "context-request-after-rebind",
      connectionId: rebound.id,
      expectedChannelGeneration: rebound.generation,
      conversationId: nextConversation.id,
      providerRequestIds: ["wechat:update:after-rebind"],
      providerMessageId: "wechat-message-after-rebind",
      bodyHash: operationBodyHash({ text: "after rebind" }),
      protectedContent: false,
      occurredAt: 26,
      receivedAt: 26
    }).request;
    const nextMaterialGeneration = "2".repeat(64);
    fixture.store.putMessagingConversationContext({
      connectionId: rebound.id,
      expectedChannelGeneration: rebound.generation,
      expectedMaterialGeneration: nextMaterialGeneration,
      conversationId: nextConversation.id,
      sourceRequestId: requestAfterRebind.id,
      expectedRevision: null,
      sealed: sealMessagingContext("private-wechat-context-after-rebind", messagingConversationContextAad({
        connectionId: rebound.id,
        materialGeneration: nextMaterialGeneration,
        conversationId: nextConversation.id
      }), 6),
      updatedAt: 26
    });
    const latest = fixture.store.getMessagingConnection(rebound.id);
    fixture.store.clearMessagingCredential({
      connectionId: latest.id,
      expectedRevision: latest.revision,
      expectedGeneration: latest.generation,
      clearOwner: true,
      updatedAt: 27
    });
    expect(fixture.store.findMessagingConversationContext(nextConversation.id)).toBeUndefined();
  });

  it("persists isolated Feishu notification origins and single-turn replies without touching messaging_conversations", () => {
    const fixture = createFixture();
    const feishu = fixture.store.createMessagingConnection({
      id: "feishu-notify",
      channel: "feishu",
      configuration: {
        format: 1,
        appId: "cli_notify",
        lifecycleAnnouncements: false,
        emojiReactions: "minimal",
        replyQuoteDm: "off",
        replyQuoteGroup: "all",
        groupActivation: {},
        groupPermissionMode: "ask",
        sessionNotifications: true,
        directTopics: false
      },
      createdAt: 10
    });
    const session = fixture.store.createSession({
      id: "local-task-1",
      targetId: "target-1",
      backendId: "backend-1",
      title: "Local Task",
      binding: { opaqueRef: "local-task-1-ref", generation: 0 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 11,
      updatedAt: 11
    });

    const origin = fixture.store.recordMessagingNotificationOrigin({
      connectionId: feishu.id,
      expectedChannelGeneration: feishu.generation,
      channel: "feishu",
      botContextId: "cli_notify",
      ownerUserId: "ou_owner",
      providerMessageId: "om_notify_1",
      providerChatId: "ou_owner",
      sessionId: session.descriptor.id,
      kind: "completed",
      runId: "run-local-1",
      createdAt: 20
    });
    // Idempotent duplicate record returns the same origin row.
    const duplicate = fixture.store.recordMessagingNotificationOrigin({
      connectionId: feishu.id,
      expectedChannelGeneration: feishu.generation,
      channel: "feishu",
      botContextId: "cli_notify",
      ownerUserId: "ou_owner",
      providerMessageId: "om_notify_1",
      providerChatId: "ou_owner",
      sessionId: session.descriptor.id,
      kind: "completed",
      createdAt: 21
    });
    expect(duplicate.id).toBe(origin.id);
    expect(fixture.store.listMessagingConversations({ sessionId: session.descriptor.id })).toHaveLength(0);
    expect(fixture.store.findMessagingNotificationOrigin({
      connectionId: feishu.id,
      channelGeneration: feishu.generation,
      ownerUserId: "ou_owner",
      providerMessageId: "om_notify_1",
      botContextId: "cli_notify"
    })?.sessionId).toBe(session.descriptor.id);

    seedQueueLineage(fixture.store, session.descriptor.id, "notify-reply", "follow up", 30);
    const reply = fixture.store.createMessagingNotificationReply({
      connectionId: feishu.id,
      expectedChannelGeneration: feishu.generation,
      originId: origin.id,
      providerRequestId: "feishu:cb-1",
      providerMessageId: "om_reply_1",
      providerConversationId: "ou_owner",
      providerThreadId: "omt_notify_thread",
      sessionId: session.descriptor.id,
      operationId: "operation-notify-reply",
      runId: "run-notify-reply",
      attemptId: "attempt-notify-reply",
      queueItemId: "queue-notify-reply",
      createdAt: 31
    });
    expect(reply.status).toBe("queued");

    fixture.reopen();
    expect(fixture.store.listMessagingConversations({ sessionId: session.descriptor.id })).toHaveLength(0);
    expect(fixture.store.listMessagingNotificationOriginsBySession(session.descriptor.id)).toHaveLength(1);
    expect(fixture.store.findMessagingNotificationOriginByThread({
      connectionId: feishu.id,
      channelGeneration: feishu.generation,
      ownerUserId: "ou_owner",
      providerThreadId: "omt_notify_thread",
      botContextId: "cli_notify"
    })?.id).toBe(origin.id);
    expect(fixture.store.findMessagingNotificationReplyByRunId("run-notify-reply")?.id).toBe(reply.id);
    expect(fixture.store.findMessagingNotificationReplyByProviderRequest({
      connectionId: feishu.id,
      channelGeneration: feishu.generation,
      providerRequestId: "feishu:cb-1"
    })?.id).toBe(reply.id);

    const settled = fixture.store.settleMessagingNotificationReply({
      replyId: reply.id,
      status: "completed",
      updatedAt: 40
    });
    expect(settled.status).toBe("completed");
    expect(() => fixture.store.recordMessagingNotificationOrigin({
      connectionId: feishu.id,
      expectedChannelGeneration: feishu.generation + 1,
      channel: "feishu",
      botContextId: "cli_notify",
      ownerUserId: "ou_owner",
      providerMessageId: "om_stale",
      sessionId: session.descriptor.id,
      kind: "completed",
      createdAt: 41
    })).toThrow(StoreError);
  });
});

function createFixture(): {
  readonly filePath: string;
  readonly store: OperationalStore;
  reopen(): void;
} {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-messaging-store-"));
  const filePath = path.join(directory, "operational.sqlite");
  let nextId = 0;
  let store = new OperationalStore(filePath, { idFactory: () => `generated-${++nextId}` });
  seedBackend(store);
  const fixture = {
    filePath,
    get store() { return store; },
    reopen() {
      store.close();
      store = new OperationalStore(filePath, { idFactory: () => `generated-${++nextId}` });
    }
  };
  cleanups.push(() => {
    try {
      store.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return fixture;
}

function createActiveFixture(options: {
  readonly kind?: "direct" | "group";
  readonly channel?: "telegram" | "wechat" | "dingtalk";
} = {}): {
  readonly filePath: string;
  readonly store: OperationalStore;
  readonly connectionId: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly generation: number;
  reopen(): void;
} {
  const fixture = createFixture();
  const initial = fixture.store.createMessagingConnection({
    id: "telegram-active",
    channel: options.channel ?? "telegram",
    ownerProviderUserId: "42",
    configuration: options.channel === "wechat" ? { format: 1 } : {},
    createdAt: 10
  });
  fixture.store.putMessagingRoute({
    targetId: "target-1",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    updatedAt: 11
  });
  const configured = fixture.store.replaceMessagingCredential({
    connectionId: initial.id,
    expectedRevision: initial.revision,
    expectedGeneration: initial.generation,
    credentialReferenceId: "managed-credential-ref",
    credentialGeneration: "1".repeat(64),
    enable: true,
    updatedAt: 12
  });
  const conversation = fixture.store.ensureMessagingConversation({
    id: "active-conversation",
    connectionId: configured.id,
    expectedChannelGeneration: configured.generation,
    providerConversationId: options.kind === "group" ? "-100" : "42",
    conversationKind: options.kind ?? "direct",
    observedAt: 13
  });
  fixture.store.createSession({
    id: "active-messaging-session",
    backendId: "backend-1",
    targetId: "target-1",
    title: "Messaging",
    binding: { opaqueRef: "service/messaging/active", generation: 0 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 14,
    updatedAt: 14
  });
  fixture.store.bindMessagingConversation({
    conversationId: conversation.id,
    expectedRevision: conversation.revision,
    expectedChannelGeneration: configured.generation,
    sessionId: "active-messaging-session",
    expectedSessionGeneration: 0,
    routeScopeKey: "global",
    updatedAt: 15
  });
  const connected = fixture.store.updateMessagingConnectionRuntime({
    connectionId: configured.id,
    expectedRevision: configured.revision,
    expectedGeneration: configured.generation,
    runtimeStatus: "connected",
    providerAccountId: "700",
    providerUsername: "jokobot",
    connectedAt: 16,
    updatedAt: 16
  });
  return {
    filePath: fixture.filePath,
    get store() { return fixture.store; },
    reopen: () => fixture.reopen(),
    connectionId: connected.id,
    conversationId: conversation.id,
    sessionId: "active-messaging-session",
    generation: connected.generation
  };
}

function enqueueTelegramAnswer(fixture: ReturnType<typeof createActiveFixture>, dedupeKey: string, partCount = 3) {
  return Array.from({ length: partCount }, (_, partIndex) => {
    const kind = partIndex === 2 ? "file" : "text";
    const payload = { part: partIndex, kind };
    return fixture.store.enqueueMessagingDelivery({ connectionId: fixture.connectionId, expectedChannelGeneration: fixture.generation,
      conversationId: fixture.conversationId, dedupeKey, kind, partIndex, partCount, payloadHash: operationBodyHash(payload),
      payload, createdAt: 50, availableAt: 50 + partIndex });
  });
}

function claimMessagingPart(fixture: ReturnType<typeof createActiveFixture>, claimedAt: number) {
  return fixture.store.claimNextMessagingDelivery({ connectionId: fixture.connectionId, expectedChannelGeneration: fixture.generation,
    claimToken: `telegram-part-claim-${claimedAt}`, claimedAt });
}

function settleMessagingPart(fixture: ReturnType<typeof createActiveFixture>, part: MessagingDeliveryRecord, settledAt: number): void {
  fixture.store.settleMessagingDelivery({ deliveryId: part.id, expectedRevision: part.revision, claimToken: part.claimToken!,
    status: "sent", providerMessageId: `telegram-sent-${part.id}`, settledAt });
}

function sealMessagingContext(value: string, aad: string, nonceByte: number) {
  const nonce = Buffer.alloc(12, nonceByte);
  const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 7), nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    algorithm: "aes-256-gcm" as const,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: cipher.getAuthTag().toString("base64")
  };
}

function seedBackend(store: OperationalStore): void {
  store.upsertBackend({
    id: "backend-1",
    adapterKind: "fixture",
    instanceGeneration: 0,
    displayName: "Fixture",
    version: "test",
    health: "healthy",
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "backend-1",
    displayName: "Workspace",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
}

function seedQueueLineage(
  store: OperationalStore,
  sessionId: string,
  suffix: string,
  text: string,
  at: number,
  member = false
): void {
  const operationId = `operation-${suffix}`;
  const runId = `run-${suffix}`;
  const attemptId = `attempt-${suffix}`;
  const queueItemId = `queue-${suffix}`;
  store.claimDeferredEffectOperation({ id: operationId, kind: "messaging_test", body: { text } });
  store.createRun({ id: runId, sessionId, source: "system", state: "queued", createdAt: at }, { operationId });
  store.createAttempt({ id: attemptId, runId, ordinal: 1, generation: 0, startedAt: at });
  const body = {
    text,
    images: [] as const,
    files: [] as const,
    mentions: [] as const,
    disposition: "prompt" as const
  };
  store.enqueueQueueItem({
    id: queueItemId,
    sessionId,
    runId,
    attemptId,
    operationId,
    disposition: "prompt",
    body,
    bodyHash: operationBodyHash(body),
    ...(member ? { executionOverrides: { permissionMode: "ask" as const } } : {}),
    createdAt: at
  });
}
