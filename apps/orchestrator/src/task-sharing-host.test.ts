import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import { TaskSharingHost, type TaskSharingRuntimePort } from "./task-sharing-host.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { ConnectionManager } from "./connection-manager.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { TaskSharingReads } from "./task-sharing-reads.js";
import type { ConnectServiceDependencies } from "./connect-services.js";
import { createTaskSharingRuntime } from "./task-sharing-runtime.js";
import { eventWithServiceCursor, mapSession } from "./connect-services.js";
import { createTaskSharingGuestConnectService } from "./task-sharing-connect-service.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
async function fixture(origin: string | (() => string) = "http://127.0.0.1:4327") {
  const directory = mkdtempSync(join(tmpdir(), "joko-task-sharing-host-")), store = new OperationalStore(join(directory, "store.sqlite"));
  store.upsertBackend({ id: "backend", displayName: "Backend", version: "test", health: "healthy", adapterKind: "fixture", instanceGeneration: 0,
    installationState: "installed", authenticationState: "not_required", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "backend", displayName: "Target", workspaceRoot: directory, managed: false, trusted: true });
  for (const id of ["session", "other-session"]) store.createSession({ id, backendId: "backend", targetId: "target", title: id, binding: { opaqueRef: id, generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), ingestRoots: [directory], repository: new OperationalArtifactRepository(store) });
  await artifacts.initialize();
  const prepare = vi.fn<TaskSharingRuntimePort["prepareOperation"]>((_lease, request) => ({ kind: "transactional", commit: () => reply(request.operationId) }));
  const canShare = vi.fn<(sessionId: string) => boolean>(() => true);
  const runtime: TaskSharingRuntimePort = { canShare, snapshot: async lease => create(contract.SnapshotSchema, {
    scope: { kind: { case: "session", value: { sessionId: lease.scope.sessionId } } } }), read: async () => new Uint8Array(), prepareOperation: prepare,
    projectEvent: () => undefined };
  const host = new TaskSharingHost({ store, artifacts, serverId: "host", origin, endpointPublicKey: `ed25519:${"a".repeat(64)}`, generation: () => 3n, runtime });
  const share = host.create({ operationId: "create", sessionId: "session" }), invitation = host.invite({ operationId: "invite", shareId: share.shareId }).invitation;
  const member = (suffix: string, guestInvitation = invitation) => {
    const secret = suffix.repeat(43), digest = createHash("sha256").update(secret).digest("hex");
    const joined = host.acceptJoin({ intentId: `join-${suffix}`, invitation: guestInvitation, credentialSha256Hex: digest, displayName: `Member ${suffix}`, homeServerId: "home", homeDeviceId: `device-${suffix}` });
    return { ...joined, secret, lease: host.authenticate(`TaskShareGuest ${secret}`) };
  };
  cleanups.push(() => { host.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, artifacts, host, prepare, member, share, invitation, canShare };
}
const signal = () => new AbortController().signal;

it("issues only the caller's invitation and reconciles replays, replacement and restart without reissuing", async () => {
  const { host, store, invitation, share, canShare } = await fixture();
  let current = host;
  const provider = new SessionHelperToolBridgeProvider({ store, host: () => undefined, sharingHost: () => current });
  const control = (action: "invite" | "state", effectIdentity = "first", args = {}, sessionId = "other-session") =>
    provider.callTool("call_tool", { name: action === "invite" ? "create_shared_task_invitation" : "get_shared_task_state", args },
      undefined, { sessionId, targetId: "target", generation: 1, localProductScope: true, assertCurrent: () => {},
        taskSharingAction: action, inputQueueItem: { id: "input", runId: "run", attemptId: "attempt" }, effectIdentity });
  const invite = async (id: string) => {
    const reply = await control("invite", id);
    expect(reply.isError).toBe(false);
    return reply.structuredContent?.["data"] as { sharedTaskId: string; invitationLink: string };
  };
  expect((await control("state")).structuredContent).toMatchObject({ ok: true, data: {
    available: true, sessionId: "other-session", sharedTaskId: null, device: "local" } });
  expect((await control("invite", "redirect", { session_id: "session" })).isError).toBe(true);
  store.updateSession("other-session", { planMode: true });
  expect((await control("invite")).structuredContent).toMatchObject({ errorCode: "PLAN_MODE" });
  expect((await control("state")).isError).toBe(false);
  store.updateSession("other-session", { planMode: false });
  canShare.mockReturnValueOnce(false);
  expect((await control("state")).structuredContent).toMatchObject({ data: { available: false, sharedTaskId: null } });
  expect(host.list()).toHaveLength(1);
  const first = await invite("first");
  expect(host.previewInvitation(first.invitationLink).sessionId).toBe("other-session");
  expect((await invite("first")).invitationLink === first.invitationLink).toBe(true);
  expect((await control("state")).structuredContent).toMatchObject({ data: { sharedTaskId: first.sharedTaskId } });
  expect(host.previewInvitation(invitation).shareId).toBe(share.shareId);
  const second = await invite("second");
  expect(second.sharedTaskId).toBe(first.sharedTaskId);
  expect(() => host.previewInvitation(first.invitationLink)).toThrow();
  expect((await control("invite")).structuredContent).toMatchObject({ errorCode: "SHARED_TASK_RESULT_UNKNOWN" });
  expect(host.previewInvitation(second.invitationLink).shareId).toBe(first.sharedTaskId);
  host.close();
  current = new TaskSharingHost(host.options);
  try {
    expect((await control("invite", "second")).structuredContent).toMatchObject({ errorCode: "SHARED_TASK_RESULT_UNKNOWN" });
    expect(current.previewInvitation(second.invitationLink).sessionId).toBe("other-session");
    current.end({ operationId: "end-original", shareId: first.sharedTaskId });
    const newShare = await invite("third");
    expect(newShare.sharedTaskId).not.toBe(first.sharedTaskId);
    expect((await control("invite", "second")).structuredContent).toMatchObject({ errorCode: "SHARED_TASK_RESULT_UNKNOWN" });
    expect(current.previewInvitation(newShare.invitationLink).shareId).toBe(newShare.sharedTaskId);
  } finally { current.close(); }
});

it("rolls back a lost owner before committing an invitation and withholds private links from durable tool output", async () => {
  const { store, host, invitation } = await fixture();
  const issue = vi.spyOn(host, "invite");
  expect(() => host.inviteOwnerTask("other-session", "interrupted", () => {
    if (issue.mock.calls.length) throw new Error("owner retired");
  })).toThrow("owner retired");
  expect(host.ownerTaskState("other-session").sharedTaskId).toBeNull();
  const output = JSON.stringify({ invitationLink: invitation });
  const input = { id: "invitation-result", sessionId: "session", backendId: "backend", targetId: "target",
    generation: 1, traceId: "private", emittedAt: 20,
    payload: { type: "tool_result" as const, name: "call_tool", callId: "tool", isError: false, output,
      parts: [{ kind: "text" as const, text: output }] } };
  const saved = store.appendEventIfAbsent(input);
  expect(store.appendEventIfAbsent(input).id).toBe(saved.id);
  for (const event of [saved, store.findEvent(saved.id)]) {
    expect(JSON.stringify(event?.payload)).toContain("[private task invitation]");
    expect(JSON.stringify(event?.payload).includes(invitation)).toBe(false);
  }
  expect(host.previewInvitation(invitation).sessionId).toBe("session");
});

function reply(operationId: string): Uint8Array {
  return toBinary(contract.SubmitOperationResponseSchema, create(contract.SubmitOperationResponseSchema, { operation: { operationId } }));
}

it("invalidates an existing invitation and guest lease when its task is no longer shareable", async () => {
  const f = await fixture(), guest = f.member("a");
  f.canShare.mockReturnValue(false);
  f.host.reconcile();
  expect(guest.lease.signal.aborted).toBe(true);
  expect(() => f.host.authenticate(`TaskShareGuest ${guest.secret}`)).toThrow("cannot be shared");
  expect(() => f.host.previewInvitation(f.invitation)).toThrow("cannot be shared");
  expect(() => f.host.create({ operationId: "new-share", sessionId: "other-session" })).toThrow("cannot be shared");
});

it("omits private Partner messages from both guest events and the shared search index", async () => {
  const f = await fixture(), { lease } = f.member("a");
  const nativeOutput = vi.fn();
  const reads = new TaskSharingReads({ store: f.store, sessionHost: { getTree: async () => ({ roots: [] }),
    getBackgroundTaskOutput: nativeOutput } } as unknown as ConnectServiceDependencies, () => 3n);
  const partnerPrivateOrigin = { messageId: "private-message", threadId: "private-thread", senderPartnerId: "sender",
    recipientPartnerId: "recipient", senderDisplayName: "Sender" };
  const append = (id: string, role: "user" | "assistant", text: string, privateMessage: boolean, runId?: string) => f.store.appendEvent({
    id, sessionId: "session", targetId: "target", backendId: "backend", generation: 1, traceId: "message", runId,
    payload: { type: "message_complete", role, blocks: [{ kind: "text", text }], ...(privateMessage ? { partnerPrivateOrigin } : {}) }
  });
  expect(reads.projectEvent(lease, append("private-user", "user", "fixturetoken private input", true))).toBeUndefined();
  expect(reads.projectEvent(lease, append("private-assistant", "assistant", "fixturetoken private reply", true))).toBeUndefined();
  f.store.runOperation({ id: "partner-input", kind: "service_send_input", body: { partnerPrivateOrigin } }, () => {
    f.store.createRun({ id: "partner-turn", sessionId: "session", source: "user", state: "queued", createdAt: 1 });
    f.store.createAttempt({ id: "partner-attempt", runId: "partner-turn", ordinal: 1, generation: 1, startedAt: 1 });
    f.store.enqueueQueueItem({ id: "partner-queue", sessionId: "session", runId: "partner-turn", attemptId: "partner-attempt",
      operationId: "partner-input", disposition: "prompt", body: { text: "Hello", images: [], files: [], mentions: [], disposition: "prompt" } });
  });
  expect(reads.projectEvent(lease, append("untagged-reply", "assistant", "fixturetoken result", false, "partner-turn"))).toBeUndefined();
  const visible = append("public-assistant", "assistant", "fixturetoken public reply", false);
  expect(reads.projectEvent(lease, visible)).toBeDefined();
  const query = create(contract.SearchSessionMessagesRequestSchema, { scope: { case: "sessionId", value: "session" }, query: "fixturetoken" });
  const raw = await reads.read(lease, contract.TaskShareMethod.SEARCH_SESSION_MESSAGES,
    toBinary(contract.SearchSessionMessagesRequestSchema, query), signal());
  const response = fromBinary(contract.SearchSessionMessagesResponseSchema, raw);
  expect(response.page?.totalSize).toBe(1n);
  expect(response.querySyntaxVersion).toBe(contract.CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION);
  expect(response.matches.map(match => match.eventId)).toEqual([visible.id]);
  // A shared reader must not be able to infer the owner's local plugin installations.
  await expect(reads.read(lease, contract.TaskShareMethod.SEARCH_SESSION_MESSAGES,
    toBinary(contract.SearchSessionMessagesRequestSchema, create(contract.SearchSessionMessagesRequestSchema, {
      scope: query.scope, query: query.query, filters: { taskSource: { case: "plugin", value: false } }
    })), signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
  const around = (aroundEventId: string) => reads.read(lease, contract.TaskShareMethod.LIST_SESSION_TIMELINE,
    toBinary(contract.ListSessionTimelineRequestSchema, create(contract.ListSessionTimelineRequestSchema, { sessionId: "session", aroundEventId, limit: 1 })), signal());
  for (const id of ["untagged-reply", "absent"]) await expect(around(id)).rejects.toMatchObject({ code: Code.PermissionDenied });
  expect(fromBinary(contract.ListSessionTimelineResponseSchema, await around(visible.id)).events.some(event => event.eventId === visible.id)).toBe(true);
  const stats = await reads.read(lease, contract.TaskShareMethod.GET_SESSION_STATISTICS, toBinary(contract.GetSessionStatisticsRequestSchema,
    create(contract.GetSessionStatisticsRequestSchema, { sessionId: "session" })), signal());
  expect(fromBinary(contract.GetSessionStatisticsResponseSchema, stats).statistics?.messageCount).toBe(1n);
  expect(f.store.countQueueItems({ sessionId: "session", states: ["accepted"] })).toBe(1);
  const queue = await reads.read(lease, contract.TaskShareMethod.GET_QUEUE_CONTROL, toBinary(contract.GetQueueControlRequestSchema,
    create(contract.GetQueueControlRequestSchema, { sessionId: "session" })), signal());
  expect(fromBinary(contract.GetQueueControlResponseSchema, queue).queueControl?.queuedItemCount).toBe(0n);
  f.store.appendEvent({ id: "partner-background", sessionId: "session", targetId: "target", backendId: "backend", generation: 1,
    runId: "partner-turn", traceId: "background", payload: { type: "background_task", taskId: "known", title: "Work", state: "running" } });
  for (const id of ["known", "absent"]) {
    const raw = await reads.read(lease, contract.TaskShareMethod.GET_BACKGROUND_TASK_OUTPUT, toBinary(contract.GetBackgroundTaskOutputRequestSchema,
      create(contract.GetBackgroundTaskOutputRequestSchema, { sessionId: "session", backgroundTaskId: id })), signal());
    expect(fromBinary(contract.GetBackgroundTaskOutputResponseSchema, raw).output?.state).toBe(contract.BackgroundTaskOutputState.UNAVAILABLE);
  }
  expect(nativeOutput).not.toHaveBeenCalled();
});
it("preserves Fast and Ultrafast on each permitted guest runtime profile", async () => {
  const f = await fixture(), { lease } = f.member("a");
  const model = { backendId: "backend", providerId: "source", modelId: "model" };
  const reads = new TaskSharingReads({ store: f.store, sessionHost: {
    sharedTaskModelOptions: () => [model], getSessionRuntimeControl: () => ({ generation: 3, baseline: { ...model, fastMode: true },
      effective: { ...model, fastMode: "ultrafast" }, pending: { generation: 3, profile: { ...model, fastMode: false } } })
  } } as unknown as ConnectServiceDependencies, () => 3n);
  const raw = await reads.read(lease, contract.TaskShareMethod.GET_RUNTIME_CONTROL, toBinary(contract.GetRuntimeControlRequestSchema,
    create(contract.GetRuntimeControlRequestSchema, { sessionId: "session" })), signal());
  const control = fromBinary(contract.GetRuntimeControlResponseSchema, raw).control!;
  expect([control.baseline, control.effective, control.pending].map(profile => contract.decodeModelSpeed(profile!))).toEqual([true, "ultrafast", false]);
});
it("uses the current entrance for new invitations and preserves the exact original private operation reply", async () => {
  let origin = "http://127.0.0.1:4327";
  const f = await fixture(() => origin);
  origin = "https://current.trycloudflare.com";
  const issued = f.host.invite({ operationId: "public-entry", shareId: f.share.shareId });
  const published = contract.parseTaskShareInvitation(issued.invitation);
  expect(published.hostOrigin).toBe(origin); expect(issued.share.hostOrigin).toBe(origin);
  origin = "http://127.0.0.1:4327";
  expect(f.host.invite({ operationId: "public-entry", shareId: f.share.shareId }).invitation).toBe(issued.invitation);
  expect(f.host.previewInvitation(issued.invitation).shareId).toBe(f.share.shareId);
  const fresh = contract.parseTaskShareInvitation(f.host.invite({ operationId: "fallback-entry", shareId: f.share.shareId }).invitation);
  expect(fresh.hostOrigin).toBe(origin); expect(fresh.endpointPublicKey).toBe(published.endpointPublicKey);
});
function operation(operationId: string, sessionId = "session") {
  return toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, { operationId,
    mutation: { payload: { case: "resumeSession", value: { sessionId } } } }));
}
it("keeps guest credentials outside ordinary authentication and validates receipt proof", async () => {
  const f = await fixture(), member = f.member("a"), other = f.member("b");
  const ordinary = new ConnectionManager(f.store);
  expect(() => ordinary.authenticate(`TaskShareGuest ${member.secret}`)).toThrow();
  expect(() => ordinary.authenticate(`Bearer ${member.secret}`)).toThrow();
  expect(() => f.host.getJoinReceipt({ intentId: "join-a", credentialSha256Hex: member.lease.proof.credentialSha256Hex }, other.lease)).toThrow(/another participant/);
  expect(f.store.listConnections()).toHaveLength(0);
});
it("binds a private invitation to this endpoint key before accepting its secret", async () => {
  const f = await fixture(), issued = f.host.invite({ operationId: "pin-invitation", shareId: f.share.shareId });
  const parsed = contract.parseTaskShareInvitation(issued.invitation);
  expect(parsed.endpointPublicKey).toBe(f.host.options.endpointPublicKey);
  const replaced = contract.buildTaskShareInvitation({ ...parsed, endpointPublicKey: `ed25519:${"b".repeat(64)}` });
  expect(() => f.host.previewInvitation(replaced)).toThrow();
  expect(() => f.host.acceptJoin({ intentId: "substituted-pin", invitation: replaced,
    credentialSha256Hex: createHash("sha256").update("credential").digest("hex"), displayName: "Guest", homeServerId: "home", homeDeviceId: "device" })).toThrow();
  expect(f.host.get(f.share.shareId).members).toHaveLength(0);
});
it("returns the same public denial for absent, retired and mismatched invitations", async () => {
  const f = await fixture();
  const guest = createClient(contract.TaskSharingGuestService, createRouterTransport(router =>
    router.service(contract.TaskSharingGuestService, createTaskSharingGuestConnectService(f.host))));
  const link = contract.parseTaskShareInvitation(f.invitation);
  const verify = async (invitation: string) => {
    const refused = { code: Code.PermissionDenied, rawMessage: "The task invitation is no longer available." };
    await expect(guest.inspectTaskShareInvitation({ invitation })).rejects.toMatchObject(refused);
    await expect(guest.acceptTaskShareJoin({ invitation, intentId: "join", displayName: "Visitor", homeServerId: "home",
      homeDeviceId: "device", credentialSha256Hex: "1".repeat(64) })).rejects.toMatchObject(refused);
  };
  await verify(contract.buildTaskShareInvitation({ ...link, shareId: "absent" }));
  await verify(contract.buildTaskShareInvitation({ ...link, inviteSecret: "z".repeat(43) }));
  f.host.end({ operationId: "end", shareId: f.share.shareId });
  await verify(f.invitation);
});
it("rejects dialogue rewind from a task guest before claiming an Operation", async () => {
  const f = await fixture(), { lease } = f.member("a");
  const runtime = createTaskSharingRuntime({ store: f.store, sessionHost: {} } as unknown as ConnectServiceDependencies, {
    snapshot: f.host.readSnapshot.bind(f.host), read: async () => new Uint8Array(), projectEvent: () => undefined
  } as unknown as Pick<TaskSharingRuntimePort, "snapshot" | "read" | "projectEvent">);
  const request = create(contract.SubmitOperationRequestSchema, { operationId: "guest-history-rewind", mutation: {
    preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: "session" }, expectedGeneration: 1n }],
    payload: { case: "navigateSessionBranch", value: { sessionId: "session", sourceMessageId: "user", sourceEventId: "event", rebuildFromHistory: true } }
  } });
  expect(() => runtime.prepareOperation(lease, request)).toThrow(/not available/);
  expect(f.store.findOperation(request.operationId)).toBeUndefined();
});

it("does not let a task guest dispatch, resume, approve or switch through an owner remote Agent source", async () => {
  const f = await fixture(), guest = f.member("a");
  const local = f.store.getBackend("backend").descriptor;
  f.store.upsertBackend({ ...local, id: "remote-source", capabilities: new Map([["model.remote_execution", { key: "model.remote_execution", supported: true }]]) });
  const runtime = createTaskSharingRuntime({ store: f.store, sessionHost: {} } as unknown as ConnectServiceDependencies, {
    snapshot: f.host.readSnapshot.bind(f.host), read: async () => new Uint8Array(), projectEvent: () => undefined
  } as unknown as Pick<TaskSharingRuntimePort, "snapshot" | "read" | "projectEvent">);
  const switchSource = create(contract.SubmitOperationRequestSchema, { operationId: "guest-select-remote", mutation: { payload: {
    case: "setSessionRuntime", value: { sessionId: "session", backendId: "remote-source", expectedRuntimeGeneration: 1n, providerId: "provider", modelId: "model" }
  } } });
  expect(() => runtime.prepareOperation(guest.lease, switchSource)).toThrow(/not available/);
  f.store.upsertBackend({ ...local, id: "another-local" });
  if (switchSource.mutation?.payload.case !== "setSessionRuntime") throw new Error("Missing runtime selection");
  switchSource.mutation.payload.value.backendId = "another-local";
  expect(() => runtime.prepareOperation(guest.lease, switchSource)).toThrow(/not available/);
  switchSource.mutation.payload.value.backendId = local.id;
  switchSource.mutation.payload.value.withdrawFailedModelSwitchToken = "owner-failure";
  expect(() => runtime.prepareOperation(guest.lease, switchSource)).toThrow(/not available/);
  switchSource.mutation.payload.value.withdrawFailedModelSwitchToken = undefined;
  switchSource.mutation.payload.value.workerTarget = create(contract.CollaborationWorkerRuntimeTargetSchema, {
    goalId: "team", leadSessionId: "lead", workerId: "worker", expectedGoalRevision: { value: 1n },
    expectedWorkerRevision: { value: 1n }, expectedSessionGeneration: 1n
  });
  expect(() => runtime.prepareOperation(guest.lease, switchSource)).toThrow(/not available/);
  f.store.upsertBackend({ ...local, capabilities: new Map([["model.remote_execution", { key: "model.remote_execution", supported: true }]]) });
  const requests = [
    create(contract.SubmitOperationRequestSchema, { operationId: "guest-resume", mutation: { payload: { case: "resumeSession", value: { sessionId: "session" } } } }),
    create(contract.SubmitOperationRequestSchema, { operationId: "guest-prompt", mutation: { payload: { case: "sendInput", value: { sessionId: "session" } } } }),
    create(contract.SubmitOperationRequestSchema, { operationId: "guest-queue", mutation: { payload: { case: "resumeQueue", value: { sessionId: "session" } } } }),
    create(contract.SubmitOperationRequestSchema, { operationId: "guest-approve", mutation: { payload: { case: "resolveInteraction", value: { interactionId: "owner-permission", interactionGeneration: 1n } } } })
  ];
  for (const request of requests) {
    expect(() => runtime.prepareOperation(guest.lease, request)).toThrow(/not available/);
    expect(f.store.findOperation(request.operationId)).toBeUndefined();
  }
  expect(f.store.listQueueItems()).toHaveLength(0);
});
it("admits plain shared input and rejects owner-only input references before preparation", async () => {
  const f = await fixture(), { lease } = f.member("a");
  const input = (id: string, value: contract.InputContent) => f.host.invoke(lease, contract.TaskShareMethod.SUBMIT_OPERATION,
    toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, {
      operationId: id, mutation: { payload: { case: "sendInput", value: { sessionId: "session", input: value } } }
    })), signal());
  const text = create(contract.InputContentSchema, { parts: [{ content: { case: "text", value: "Hello" } }] });
  await input("plain", text);
  for (const [index, extra] of [
    { todoQuote: { partnerId: "partner", todoId: "todo", revision: 1n } },
    { replyQuote: { generation: 1n, eventId: "event", messageId: "message", role: "user" } },
    { quotesEncoded: true }
  ].entries()) {
    await expect(input(`reference-${index}`, create(contract.InputContentSchema, { parts: text.parts, ...extra })))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
  }
  expect(f.prepare).toHaveBeenCalledTimes(1);
});
it("shares only public application history for the exact task", async () => {
  const f = await fixture(), guest = f.member("a");
  const event = f.store.appendEvent({ id: "app-history", sessionId: "session", targetId: "target", backendId: "backend", generation: 1,
    traceId: "app", payload: { type: "mcp_app_changed", card: { id: "card", sessionId: "session", title: "Example", text: "Public result", pending: false,
      cancelled: false, isError: false, updatedAt: 1 } } });
  const reads = new TaskSharingReads({ store: f.store } as ConnectServiceDependencies, () => 3n);
  const projected = reads.projectEvent(guest.lease, event);
  expect(projected?.payload?.kind).toMatchObject({ case: "mcpAppChanged", value: { card: { title: "Example", text: "Public result" } } });
  if (event.payload.type !== "mcp_app_changed") throw new Error("Missing application history");
  expect(reads.projectEvent(guest.lease, { ...event, sessionId: "other-session", payload: event.payload })).toBeUndefined();
});
it("omits the execution computer's private Lead origin and owner dialogue rewind from guest Sessions, snapshots and changes", async () => {
  const f = await fixture(), { lease } = f.member("a");
  f.store.setSetting("service", "session", "paired-worker-execution-v1", "worker");
  f.store.setSetting("service", "paired-worker-executions-v1", "worker", { sessionId: "session", state: "ready",
    open: { workerId: "worker" }, source: { deviceName: "Original computer", leadTitle: "Private Lead task" } });
  const deps = { store: f.store, connections: { pairingEnabled: false },
    resolveListOrigin: () => ({ createdByTask: true, partnerId: "private-creator", groupAssistant: false,
      partnerRoutine: false, partnerChannel: false }),
    sessionHost: { sideChatSourceAllowed: () => false,
    historyRewindAllowed: () => true, sharedTaskModelOptions: () => [], getSessionRuntimeControl: () => ({}) } } as unknown as ConnectServiceDependencies;
  expect(mapSession(deps, f.store.getSession("session")).historyRewindAllowed).toBe(true);
  expect(mapSession(deps, f.store.getSession("session")).listOrigin?.partnerId).toBe("private-creator");
  expect(mapSession(deps, f.store.getSession("session")).pairedWorkerOrigin?.source?.leadTitle).toBe("Private Lead task");
  const reads = new TaskSharingReads(deps, () => 3n);
  const event = f.store.appendEvent({ id: "worker-origin", sessionId: "session", targetId: "target", backendId: "backend",
    generation: 1, traceId: "closed", payload: { type: "session_changed" } });
  const projected = reads.projectEvent(lease, event)?.payload?.kind;
  expect(projected?.case).toBe("sessionChanged");
  if (projected?.case === "sessionChanged") {
    expect(projected.value.session?.sessionId).toBe("session");
    expect(projected.value.session?.pairedWorkerOrigin).toBeUndefined();
    expect(projected.value.session?.historyRewindAllowed).toBeUndefined();
    expect(projected.value.session?.listOrigin).toBeUndefined();
  }
  const raw = await reads.read(lease, contract.TaskShareMethod.GET_SESSION, toBinary(contract.GetSessionRequestSchema,
    create(contract.GetSessionRequestSchema, { sessionId: "session" })), signal());
  const shared = fromBinary(contract.GetSessionResponseSchema, raw).session;
  expect(shared?.sessionId).toBe("session");
  expect(shared?.pairedWorkerOrigin).toBeUndefined();
  expect(shared?.historyRewindAllowed).toBeUndefined();
  expect(shared?.listOrigin).toBeUndefined();
  const snapshot = await reads.snapshot(lease, signal());
  expect(snapshot.sessions[0]?.historyRewindAllowed).toBeUndefined();
  expect(snapshot.sessions[0]?.listOrigin).toBeUndefined();
  for (const event of snapshot.timeline) {
    const kind = event.payload?.kind;
    if (kind?.case === "sessionChanged") {
      expect(kind.value.session?.historyRewindAllowed).toBeUndefined();
      expect(kind.value.session?.listOrigin).toBeUndefined();
    }
  }
});
it("replays only an exact durable member receipt and denies it immediately after removal", async () => {
  const f = await fixture(), member = f.member("a"), request = operation("request");
  expect(await f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, request, signal())).toEqual(reply("request"));
  expect(await f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, request, signal())).toEqual(reply("request"));
  expect(f.prepare).toHaveBeenCalledTimes(1);
  expect(f.host.shares.getAuthorForOperation("request")).toEqual(member.lease.author);
  f.host.remove({ operationId: "remove", shareId: f.share.shareId, memberId: member.member.memberId, memberGeneration: member.member.memberGeneration });
  expect(member.lease.signal.aborted).toBe(true);
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, request, signal())).rejects.toThrow();
  expect(f.prepare).toHaveBeenCalledTimes(1);
});
it("projects historical v1 Session receipts on lookup and exact replay", async () => {
  const f = await fixture(), { lease } = f.member("a"), operationId = "old-session-receipt", bytes = operation(operationId);
  const original = toBinary(contract.SubmitOperationResponseSchema, create(contract.SubmitOperationResponseSchema, { operation: {
    operationId, result: { payload: { case: "session", value: { sessionId: "session", displayName: "Original title", pinned: true,
      localWorkspace: { path: "/owner/work" }, provisionalDraftId: "draft", taskTags: [{ name: "tag" }],
      derivationOrigin: { sourceSessionId: "parent" }, automationOrigin: { scheduleId: "schedule" },
      snooze: {}, location: { kind: { case: "sshHost", value: { hostId: "ssh", workspaceRootDisplay: "/remote/work" } } }
    } } }
  } }));
  f.store.transaction(() => {
    f.store.runOperation({ id: operationId, kind: "resumeSession", body: {} }, () => ({ accepted: true }));
    f.host.shares.recordAuthor(operationId, lease.author);
    f.host.shares.admit(lease.proof, operationId, bytes);
    f.host.shares.settle(lease.proof, operationId, bytes, { status: "completed", responseHex: Buffer.from(original).toString("hex") });
  });
  const replay = fromBinary(contract.SubmitOperationResponseSchema,
    await f.host.invoke(lease, contract.TaskShareMethod.SUBMIT_OPERATION, bytes, signal()));
  const reads = new TaskSharingReads({ store: f.store } as ConnectServiceDependencies, () => 3n);
  const lookup = fromBinary(contract.GetOperationResponseSchema, await reads.read(lease, contract.TaskShareMethod.GET_OPERATION,
    toBinary(contract.GetOperationRequestSchema, create(contract.GetOperationRequestSchema, { operationId })), signal()));
  expect(lookup.operation).toEqual(replay.operation);
  const result = replay.operation?.result?.payload;
  expect(result?.case).toBe("session");
  if (result?.case !== "session") throw new Error("Missing session receipt");
  expect(result.value).toMatchObject({ displayName: "Original title", pinned: false, taskTags: [], provisionalDraftId: "",
    location: { kind: { case: "serviceNode" } } });
  for (const field of ["localWorkspace", "derivationOrigin", "automationOrigin", "snooze"] as const) expect(result.value[field]).toBeUndefined();
  expect(f.prepare).not.toHaveBeenCalled();
});
it("replays an answered question only for its original member, request and operation", async () => {
  const f = await fixture(), member = f.member("a"), other = f.member("b");
  f.store.runOperation({ id: "original-input", kind: "sendInput", body: {} }, () => {
    f.store.createRun({ id: "turn", sessionId: "session", source: "user", state: "queued", createdAt: 1 });
    f.store.createAttempt({ id: "attempt", runId: "turn", ordinal: 1, generation: 1, startedAt: 1 });
    f.store.enqueueQueueItem({ id: "queued", sessionId: "session", runId: "turn", attemptId: "attempt", operationId: "original-input",
      disposition: "prompt", body: { text: "Hello", images: [], files: [], mentions: [], disposition: "prompt" } });
    f.host.shares.recordAuthor("original-input", member.lease.author);
  });
  const question = f.store.openInteraction({ sessionId: "session", runId: "turn", generation: 1, traceId: "ask", payload: {
    id: "question", kind: "question", title: "Confirmation", prompt: "Continue?",
    fields: [{ id: "answer", kind: "boolean", label: "Continue", required: true, defaultValue: false }]
  } });
  const reads = new TaskSharingReads({ store: f.store } as ConnectServiceDependencies, () => 3n);
  const lookup = (lease: typeof member.lease, interactionId: string) => reads.read(lease, contract.TaskShareMethod.GET_INTERACTION,
    toBinary(contract.GetInteractionRequestSchema, create(contract.GetInteractionRequestSchema, { interactionId })), signal());
  expect(fromBinary(contract.GetInteractionResponseSchema, await lookup(member.lease, question.id)).interaction?.interactionId).toBe(question.id);
  await expect(lookup(other.lease, question.id)).rejects.toMatchObject({ code: Code.PermissionDenied });
  await expect(lookup(other.lease, "absent")).rejects.toMatchObject({ code: Code.PermissionDenied });
  const answer = (operationId: string, value: boolean) => toBinary(contract.SubmitOperationRequestSchema,
    create(contract.SubmitOperationRequestSchema, { operationId, mutation: { payload: { case: "resolveInteraction", value: {
      interactionId: question.id, interactionGeneration: 1n, resolution: { decision: { case: "question", value: {
        answers: [{ fieldId: "answer", value: { case: "boolean", value } }]
      } } }
    } } } }));
  f.prepare.mockReturnValueOnce({ kind: "transactional", commit: store => {
    store.resolveInteraction(question.id, 1, { kind: "question", answers: { answer: { kind: "boolean", value: true } } }, "answer");
    return reply("answer");
  } });
  const method = contract.TaskShareMethod.SUBMIT_OPERATION;
  expect(await f.host.invoke(member.lease, method, answer("answer", true), signal())).toEqual(reply("answer"));
  expect(f.store.getInteraction(question.id).status).toBe("resolved");
  expect(await f.host.invoke(member.lease, method, answer("answer", true), signal())).toEqual(reply("answer"));
  await expect(f.host.invoke(other.lease, method, answer("answer", true), signal())).rejects.toThrow();
  await expect(f.host.invoke(member.lease, method, answer("answer", false), signal())).rejects.toThrow();
  await expect(f.host.invoke(member.lease, method, answer("new-answer", true), signal())).rejects.toThrow();
  expect(f.prepare).toHaveBeenCalledTimes(1);
});
it.each(["removed", "left"] as const)("requires a fresh invitation after a participant is %s", async status => {
  const f = await fixture(), original = f.member("a"), retained = f.member("b");
  const guest = createClient(contract.TaskSharingGuestService, createRouterTransport(router =>
    router.service(contract.TaskSharingGuestService, createTaskSharingGuestConnectService(f.host))));
  await expect(guest.inspectTaskShareInvitation({ invitation: f.invitation })).resolves.toMatchObject({ share: { shareId: f.share.shareId } });
  if (status === "removed") f.host.remove({ operationId: "remove-original", shareId: f.share.shareId,
    memberId: original.member.memberId, memberGeneration: original.member.memberGeneration });
  else f.host.leave(original.lease, "leave-original-invitation");
  expect(original.lease.signal.aborted).toBe(true);
  expect(() => f.host.invite({ operationId: "invite", shareId: f.share.shareId })).toThrow(/new invitation/u);
  const freshSecret = "c".repeat(43);
  const rejoin = { intentId: "fresh-join-same-device", displayName: "Member A", homeServerId: "home", homeDeviceId: "device-a",
    credentialSha256Hex: createHash("sha256").update(freshSecret).digest("hex") };
  await expect(guest.inspectTaskShareInvitation({ invitation: f.invitation })).rejects.toMatchObject({ code: Code.PermissionDenied });
  await expect(guest.acceptTaskShareJoin({ ...rejoin, invitation: f.invitation })).rejects.toMatchObject({ code: Code.PermissionDenied });
  expect(f.host.get(f.share.shareId).members).toHaveLength(2);
  expect(() => f.host.authenticate(`TaskShareGuest ${freshSecret}`)).toThrow(/unavailable/u);
  await expect(f.host.readSnapshot(retained.lease, signal())).resolves.toMatchObject({
    member: { memberId: retained.member.memberId, status: "active" },
    snapshot: { scope: { kind: { case: "session", value: { sessionId: f.share.sessionId } } } }
  });
  const fresh = f.host.invite({ operationId: "fresh-invite", shareId: f.share.shareId });
  expect(fresh.share.shareGeneration).toBe(f.share.shareGeneration);
  await expect(guest.acceptTaskShareJoin({ ...rejoin, invitation: fresh.invitation })).resolves.toMatchObject({ member: { status: "active" } });
  const lease = f.host.authenticate(`TaskShareGuest ${freshSecret}`);
  expect(lease.scope.memberId).not.toBe(original.lease.scope.memberId);
  await expect(f.host.readSnapshot(lease, signal())).resolves.toMatchObject({
    member: { memberId: lease.scope.memberId, status: "active" },
    snapshot: { scope: { kind: { case: "session", value: { sessionId: f.share.sessionId } } } }
  });
});
it("rolls failed synchronous admission back and never repeats an admitted unknown effect", async () => {
  const f = await fixture(), member = f.member("a");
  f.prepare.mockReturnValueOnce({ kind: "transactional", commit: () => { throw new Error("controlled failure"); } });
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, operation("rollback"), signal())).rejects.toThrow("controlled failure");
  expect(f.host.shares.getAuthorForOperation("rollback")).toBeUndefined();
  f.prepare.mockReturnValueOnce({ kind: "effect", execute: async () => { throw new Error("lost native reply"); } });
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, operation("unknown"), signal())).rejects.toThrow("lost native reply");
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, operation("unknown"), signal())).rejects.toThrow(/will not be replayed/);
  expect(f.prepare).toHaveBeenCalledTimes(2);
});
it("replays the completed native effect after the guest disconnects before receiving the reply", async () => {
  const f = await fixture(), member = f.member("a");
  const request = operation("disconnect-after-effect"), controller = new AbortController();
  const result = reply("disconnect-after-effect");
  const execute = vi.fn(async () => {
    controller.abort(new Error("Guest disconnected"));
    return result;
  });
  f.prepare.mockReturnValueOnce({ kind: "effect", execute });
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, request, controller.signal))
    .rejects.toThrow("Guest disconnected");
  f.host.release(member.lease);
  const reconnected = f.host.authenticate(`TaskShareGuest ${member.secret}`);
  const replayed = await f.host.invoke(reconnected, contract.TaskShareMethod.SUBMIT_OPERATION, request, signal());
  expect(Array.from(replayed)).toEqual(Array.from(result));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(f.prepare).toHaveBeenCalledTimes(1);
});
it("rejects a forged task, host-only mutation and late snapshot after membership retirement", async () => {
  const f = await fixture(), member = f.member("a");
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, operation("foreign", "other-session"), signal())).rejects.toThrow(/another task/);
  const forbidden = toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, { operationId: "delete",
    mutation: { payload: { case: "deleteSession", value: { sessionId: "session" } } } }));
  await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION, forbidden, signal())).rejects.toThrow(/task owner/);
  for (const entity of [{ kind: contract.EntityKind.SESSION, id: "other-session" }, { kind: contract.EntityKind.TARGET, id: "target" }]) {
    const foreignPrecondition = create(contract.SubmitOperationRequestSchema, { operationId: `precondition-${entity.kind}`,
      mutation: { preconditions: [{ entity, expectedRevision: { value: 1n } }], payload: { case: "resumeSession", value: { sessionId: "session" } } } });
    await expect(f.host.invoke(member.lease, contract.TaskShareMethod.SUBMIT_OPERATION,
      toBinary(contract.SubmitOperationRequestSchema, foreignPrecondition), signal())).rejects.toThrow(/precondition is outside/);
    expect(f.host.shares.getAuthorForOperation(foreignPrecondition.operationId)).toBeUndefined();
  }
  expect(f.prepare).not.toHaveBeenCalled();
  const pending = f.host.readSnapshot(member.lease, signal());
  f.host.end({ operationId: "end", shareId: f.share.shareId });
  await expect(pending).rejects.toThrow();
});
it("keeps the original lease and partial upload usable when a batch share retirement rolls back", async () => {
  const f = await fixture(), guest = f.member("a");
  const other = f.host.create({ operationId: "create-other", sessionId: "other-session" });
  const bytes = Buffer.from("shared fixture file");
  const upload = (operationId: string) => f.host.transfer(guest.lease, create(contract.TaskShareAttachmentTransferSchema, {
    action: { case: "begin", value: { operationId, name: "file.txt", mediaType: "text/plain",
      sizeBytes: BigInt(bytes.length), sha256Hex: createHash("sha256").update(bytes).digest("hex") } }
  }), signal());
  const first = await upload("rollback-upload");
  const write = (ticketId: string, offset: bigint, data: Uint8Array, finish: boolean) =>
    create(contract.TaskShareAttachmentTransferSchema, { action: { case: "write", value: { ticketId, offset, data, finish } } });
  await f.host.transfer(guest.lease, write(first.ticketId, 0n, bytes.subarray(0, 3), false), signal());
  const request = { operationId: "end-batch", shareIds: [f.share.shareId, other.shareId] };
  expect(() => f.host.endAll(request, () => {
    if (f.host.shares.get(f.share.shareId).status === "ended") throw new Error("Original authority retired");
  })).toThrow("Original authority retired");
  expect(f.host.shares.get(f.share.shareId).status).toBe("active");
  expect(f.store.findOperation(request.operationId)).toBeUndefined();
  expect(guest.lease.signal.aborted).toBe(false);
  expect(await f.host.transfer(guest.lease, write(first.ticketId, 3n, bytes.subarray(3), true), signal())).toMatchObject({ complete: true });
  const second = await upload("committed-retirement-upload");

  expect(f.host.endAll(request, () => undefined)).toEqual({ endedShareIds: request.shareIds, failedShareIds: [] });
  expect(guest.lease.signal.aborted).toBe(true);
  await expect(f.host.transfer(guest.lease, write(second.ticketId, 0n, bytes, true), signal())).rejects.toThrow();
});

it("streams finite attachment chunks with exact bytes and rejects other members, foreign blobs and revocation", async () => {
  const f = await fixture(), member = f.member("a"), other = f.member("b"), bytes = Buffer.from("shared attachment bytes");
  const begin = create(contract.TaskShareAttachmentTransferSchema, { action: { case: "begin", value: {
    operationId: "upload", name: "note.txt", mediaType: "text/plain", sizeBytes: BigInt(bytes.length), sha256Hex: createHash("sha256").update(bytes).digest("hex") } } });
  const ticket = await f.host.transfer(member.lease, begin, signal());
  const write = create(contract.TaskShareAttachmentTransferSchema, { action: { case: "write", value: { ticketId: ticket.ticketId, offset: 0n, data: bytes, finish: true } } });
  await expect(f.host.transfer(other.lease, write, signal())).rejects.toThrow(/this participant/);
  const ingest = vi.spyOn(f.artifacts, "ingestBytes").mockRejectedValueOnce(new Error("Temporary ingest failure"));
  await expect(f.host.transfer(member.lease, write, signal())).rejects.toThrow("Temporary ingest failure");
  const completed = await f.host.transfer(member.lease, write, signal());
  expect(ingest).toHaveBeenCalledTimes(2);
  ingest.mockRestore();
  expect(completed.complete).toBe(true); expect(completed.blob?.sha256Hex).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect((await f.host.transfer(member.lease, write, signal())).blob).toEqual(completed.blob);
  expect(f.store.getArtifact(completed.blob!.blobId).metadata).not.toHaveProperty("expiresAt");
  expect(await f.artifacts.garbageCollect()).toBe(0);
  const changed = create(contract.TaskShareAttachmentTransferSchema, { action: { case: "write", value: {
    ticketId: ticket.ticketId, offset: 0n, data: Buffer.alloc(bytes.length), finish: true
  } } });
  await expect(f.host.transfer(member.lease, changed, signal())).rejects.toMatchObject({ code: Code.Aborted });
  const read = create(contract.TaskShareAttachmentTransferSchema, { action: { case: "read", value: { blobId: completed.blob!.blobId, offset: 0n, maximumBytes: 5 } } });
  expect(Buffer.from((await f.host.transfer(member.lease, read, signal())).data).toString()).toBe("share");
  await expect(f.host.transfer(other.lease, read, signal())).rejects.toThrow(/does not belong/);
  const foreign = await f.artifacts.ingestBytes(Buffer.from("unrelated"), { fileName: "other.txt" });
  for (const id of ["absent-attachment", foreign.id]) {
    expect(() => f.host.media!.assertVisibleBlob(member.lease, id)).toThrow(expect.objectContaining({ code: Code.PermissionDenied }));
  }
  await expect(f.host.transfer(member.lease, create(contract.TaskShareAttachmentTransferSchema, { action: { case: "read", value: { blobId: foreign.id, maximumBytes: 5 } } }), signal())).rejects.toThrow(/does not belong/);
  f.host.remove({ operationId: "remove", shareId: f.share.shareId, memberId: member.member.memberId, memberGeneration: member.member.memberGeneration });
  await expect(f.host.transfer(member.lease, read, signal())).rejects.toThrow();
});
it("preserves each share's attachment grant for identical files and replays the original chunk boundaries", async () => {
  const f = await fixture(), first = f.member("a");
  const otherShare = f.host.create({ operationId: "create-other-share", sessionId: "other-session" });
  const second = f.member("b", f.host.invite({ operationId: "invite-other", shareId: otherShare.shareId }).invitation);
  const bytes = Buffer.from("one file"), sha256Hex = createHash("sha256").update(bytes).digest("hex");
  const upload = async (guest: typeof first) => {
    const transfer = (action: contract.TaskShareAttachmentTransfer["action"]) => f.host.transfer(guest.lease,
      create(contract.TaskShareAttachmentTransferSchema, { action }), signal());
    const begin = await transfer({ case: "begin", value: create(contract.TaskShareAttachmentBeginSchema, {
      operationId: `file-${guest.member.memberId}`, mediaType: "text/plain", sizeBytes: BigInt(bytes.length), name: "same.txt", sha256Hex
    }) });
    const chunk = (offset: number, data: Buffer, finish: boolean) => transfer({ case: "write", value: create(contract.TaskShareAttachmentWriteSchema, {
      ticketId: begin.ticketId, offset: BigInt(offset), data, finish
    }) });
    await chunk(0, bytes.subarray(0, 3), false);
    const uploaded = await chunk(3, bytes.subarray(3), true);
    expect((await chunk(0, bytes.subarray(0, 3), false)).blob).toEqual(uploaded.blob);
    expect((await chunk(3, bytes.subarray(3), true)).blob).toEqual(uploaded.blob);
    await expect(chunk(0, bytes.subarray(0, 2), false)).rejects.toMatchObject({ code: Code.Aborted });
    return uploaded.blob!;
  };
  const left = await upload(first), right = await upload(second);
  expect(left.sha256Hex).toBe(right.sha256Hex);
  expect(left.blobId).not.toBe(right.blobId);
  const send = (guest: typeof first, blob: contract.BlobRef) => f.host.invoke(guest.lease, contract.TaskShareMethod.SUBMIT_OPERATION,
    toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, {
      operationId: `send-${guest.member.memberId}-${blob.blobId}`, mutation: { payload: { case: "sendInput", value: {
        sessionId: guest.lease.scope.sessionId, input: { parts: [{ content: { case: "file", value: blob } }] }
      } } }
    })), signal());
  await send(first, left);
  await send(second, right);
  await expect(send(first, right)).rejects.toMatchObject({ code: Code.PermissionDenied });
  await expect(send(second, left)).rejects.toMatchObject({ code: Code.PermissionDenied });
  expect(f.prepare).toHaveBeenCalledTimes(2);
});
it("reclaims partial and staged attachments when the shared task loses upload authority", async () => {
  const f = await fixture(), guest = f.member("a"), bytes = Buffer.from("ok");
  const begin = (operationId: string, mediaType = "text/plain", size = bytes.length) => create(contract.TaskShareAttachmentTransferSchema, {
    action: { case: "begin", value: { operationId, mediaType, sizeBytes: BigInt(size), name: "note.txt", sha256Hex: createHash("sha256").update(bytes).digest("hex") } }
  });
  const write = (ticketId: string, offset: number, data: Buffer, finish: boolean) => create(contract.TaskShareAttachmentTransferSchema, {
    action: { case: "write", value: { ticketId, offset: BigInt(offset), data, finish } }
  });
  vi.spyOn(f.artifacts, "maximumBlobBytes", "get").mockReturnValue(bytes.length);
  for (const invalid of [begin("too-large", "text/plain", 3), begin("control", "text/plain\n")]) {
    await expect(f.host.transfer(guest.lease, invalid, signal())).rejects.toMatchObject({ code: Code.InvalidArgument });
  }
  const partial = await f.host.transfer(guest.lease, begin("partial"), signal());
  await expect(f.host.transfer(guest.lease, write(partial.ticketId, 0, Buffer.alloc(0), false), signal())).rejects.toMatchObject({ code: Code.InvalidArgument });
  await f.host.transfer(guest.lease, write(partial.ticketId, 0, bytes.subarray(0, 1), false), signal());
  const staged = await f.host.transfer(guest.lease, begin("staged"), signal());
  const ingest = f.artifacts.ingestBytes.bind(f.artifacts);
  let stagedId = "";
  vi.spyOn(f.artifacts, "ingestBytes").mockImplementationOnce(async (...args) => {
    const artifact = await ingest(...args);
    stagedId = artifact.id;
    expect(artifact.expiresAt).toBeGreaterThan(Date.now());
    f.canShare.mockReturnValue(false);
    f.host.reconcile();
    return artifact;
  });
  await expect(f.host.transfer(guest.lease, write(staged.ticketId, 0, bytes, true), signal())).rejects.toThrow();
  expect(f.store.findSetting("service", "task-sharing.uploads.v1", stagedId)).toBeUndefined();
  expect(f.store.getArtifact(stagedId).metadata).toMatchObject({ expiresAt: 0 });
  expect(await f.artifacts.garbageCollect()).toBe(1);
  expect(f.store.findArtifact(stagedId)).toBeUndefined();
  f.canShare.mockReturnValue(true);
  const renewed = f.host.authenticate(`TaskShareGuest ${guest.secret}`);
  await expect(f.host.transfer(renewed, write(partial.ticketId, 1, bytes.subarray(1), true), signal())).rejects.toMatchObject({ code: Code.PermissionDenied });
});
it("lets only the original retired member verify its exact Leave receipt without regaining task access", async () => {
  const f = await fixture(), member = f.member("a"), other = f.member("b"), input = { scope: member.lease.scope, operationId: "leave-original" };
  expect(() => f.host.lookupLeave(`TaskShareGuest ${member.secret}`, input)).toThrow(/No task leave was admitted/);
  f.host.leave(member.lease, input.operationId);
  expect(() => f.host.authenticate(`TaskShareGuest ${member.secret}`)).toThrow(/revoked/);
  expect(f.host.lookupLeave(`TaskShareGuest ${member.secret}`, input)).toBe(true);
  expect(() => f.host.lookupLeave(`TaskShareGuest ${other.secret}`, input)).toThrow(/another participant/);
  expect(() => f.host.lookupLeave(`TaskShareGuest ${member.secret}`, { ...input, scope: create(contract.TaskShareScopeSchema, {
    ...input.scope, memberGeneration: input.scope.memberGeneration + 1n }) })).toThrow(/another participant/);
  expect(() => f.host.lookupLeave(`TaskShareGuest ${member.secret}`, { ...input, operationId: "create" })).toThrow(/No task leave was admitted/);
  f.host.end({ shareId: f.share.shareId, operationId: "end-after-leave" });
  expect(f.host.lookupLeave(`TaskShareGuest ${member.secret}`, input)).toBe(true);
});

it("keeps private learning receipts and owner-only starter actions out of guest timelines", async () => {
  const f = await fixture(), { lease } = f.member("a");
  const receipt = { kind: "memory", action: "updated", entryId: "owner-entry", title: "Owner preference" } as const;
  const lookup = vi.spyOn(f.store, "getPartnerLearningFeedback").mockImplementation(id =>
    id === "public-answer" ? { revision: "1", receipts: [receipt] } : undefined);
  const starterActive = vi.fn(() => true);
  const deps = { store: f.store, server: { pairingEnabled: false }, isPartnerStarterTaskActive: starterActive,
    sessionHost: { sideChatSourceAllowed: () => false, getSessionRuntimeControl: () => ({}), sharedTaskModelOptions: () => [] }
  } as unknown as ConnectServiceDependencies;
  const reads = new TaskSharingReads(deps, () => 3n);
  const routing = { backendId: "backend", targetId: "target", sessionId: "session", generation: 1 };
  const digest = "a".repeat(64), opening = { greeting: "Welcome", starterOptions: ["Review code"] };
  const welcome = f.store.appendEvent({ ...routing, id: `import-message-${digest}`, traceId: `import-message:${digest}`,
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Welcome\n\n- Review code" }], partnerPackageOpening: opening } });
  const answer = f.store.appendEvent({ ...routing, id: "public-answer", traceId: "answer",
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Public reply" }] } });
  expect(eventWithServiceCursor(answer, deps, 3n).payload?.kind).toMatchObject({ case: "messageCompleted",
    value: { learning: { receipts: [{ entryId: receipt.entryId, title: receipt.title }] } } });
  expect(eventWithServiceCursor(welcome, deps, 3n).payload?.kind).toMatchObject({ case: "messageCompleted",
    value: { partnerPackageOpening: { ...opening, starterAvailable: true } } });
  lookup.mockClear();
  starterActive.mockClear();
  const snapshot = await reads.snapshot(lease, signal());
  const timeline = await reads.read(lease, contract.TaskShareMethod.LIST_SESSION_TIMELINE, toBinary(contract.ListSessionTimelineRequestSchema,
    create(contract.ListSessionTimelineRequestSchema, { sessionId: "session", limit: 20 })), signal());
  for (const events of [snapshot.timeline, fromBinary(contract.ListSessionTimelineResponseSchema, timeline).events]) {
    const reply = events.find(event => event.eventId === answer.id)?.payload?.kind;
    expect(reply).toMatchObject({ case: "messageCompleted", value: { blocks: [{ content: { case: "text", value: "Public reply" } }] } });
    expect(reply?.case === "messageCompleted" && reply.value.learning).toBeUndefined();
    expect(events.find(event => event.eventId === welcome.id)?.payload?.kind).toMatchObject({ case: "messageCompleted",
      value: { partnerPackageOpening: { ...opening, starterAvailable: false } } });
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(starterActive).not.toHaveBeenCalled();
});
