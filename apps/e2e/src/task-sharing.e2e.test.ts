import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import type { AdapterContext, PromptInput } from "@joko/core";
import { createPublicServer } from "@joko/orchestrator";
import { expect, it } from "vitest";
import { InstrumentedFakeAdapter, OrchestratorE2eFixture, waitFor, type PairedClient } from "./fixture.js";
import { abortRunMutation, cancelQueuedInputMutation, createSessionMutation, editQueuedInputMutation, pauseQueueMutation, pinMutation, queueItemFrom, sendInputMutation,
  sessionIdFrom, setQueueItemEditLockMutation, submit } from "./operations.js";

type SharingClient = Client<typeof contract.TaskSharingService>;
function sharing(fixture: Pick<OrchestratorE2eFixture, "baseUrl">, paired: PairedClient): SharingClient {
  return createClient(contract.TaskSharingService, createConnectTransport({ baseUrl: fixture.baseUrl, httpVersion: "1.1", useBinaryFormat: true,
    defaultTimeoutMs: 10_000, interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] }));
}
async function invoke<T>(api: SharingClient, joinId: string, method: contract.TaskShareMethod, request: object, traceparent?: string): Promise<T> {
  const descriptor = contract.taskShareMethodDescriptor(method);
  const response = await api.invokeJoinedTask({ joinId, method, requestBytes: toBinary(descriptor.input, create(descriptor.input, request as never)) },
    traceparent === undefined ? undefined : { headers: { traceparent } });
  return fromBinary(descriptor.output, response.responseBytes) as T;
}
async function guestSubmit(api: SharingClient, joinId: string, mutation: contract.OperationMutation, operationId = randomUUID(), traceparent?: string): Promise<contract.Operation> {
  const response = await invoke<contract.SubmitOperationResponse>(api, joinId, contract.TaskShareMethod.SUBMIT_OPERATION, { operationId, mutation }, traceparent);
  if (!response.operation) throw new Error("The shared Task returned no operation receipt.");
  return response.operation;
}
class SharingAdapter extends InstrumentedFakeAdapter {
  constructor(profile: ConstructorParameters<typeof InstrumentedFakeAdapter>[0]) {
    super({ ...profile, capabilities: [...profile.capabilities, { key: "input.file", supported: true }] });
  }
  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }] });
    if (input.text === "[question]") await context.requestInteraction({ id: `question-${randomUUID()}`, kind: "question", title: "Choose", prompt: "Continue?",
      fields: [{ id: "continue", kind: "boolean", label: "Continue", required: true, defaultValue: false }] });
    if (input.text === "[plan]") await context.requestInteraction({ id: `plan-${randomUUID()}`, kind: "plan_review", title: "Review plan", markdown: "Read the fixture.", choices: ["execute", "stay", "refine"] });
    await super.send(input, context);
  }
}

class SharedStopAdapter extends InstrumentedFakeAdapter {
  #activeInput: AdapterContext | undefined;

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    if (input.text === "Hold the original turn") {
      this.sendCalls.push(input);
      this.#activeInput = context;
      return;
    }
    await super.send(input, context);
  }

  override async abort(context: AdapterContext): Promise<void> {
    const active = this.#activeInput;
    if (active?.sessionId !== context.sessionId) throw new Error("No original shared turn is active.");
    context.assertRunControlCurrent?.();
    this.#activeInput = undefined;
    this.abortCalls += 1;
    await active.emit({ type: "done", outcome: "aborted" });
  }
}

it("keeps an active isolated checkout visible only to the project owner in a shared task", { timeout: 60_000 }, async () => {
  const host = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "checkout-host" });
  let home: OrchestratorE2eFixture | undefined;
  try {
    home = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "checkout-guest" });
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: host.workspaceDirectory, windowsHide: true });
    await git("init", "-b", "main");
    await git("-c", "user.name=Owner", "-c", "user.email=owner@example.test", "commit", "--allow-empty", "-m", "root");
    const owner = await host.pair("Owner"), visitor = await home.pair("Visitor");
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: host.adapter().id, targetId: host.targetId(), displayName: "Isolated task", useWorktree: true })));
    const checkout = host.application.store.getSession(sessionId).descriptor.worktree!;
    const ownerApi = sharing(host, owner), visitorApi = sharing(home, visitor);
    const share = (await ownerApi.createTaskShare({ operationId: randomUUID(), sessionId })).share!;
    const { invitation } = await ownerApi.createTaskShareInvitation({ operationId: randomUUID(), shareId: share.shareId });
    const joined = (await visitorApi.joinTaskShare({ operationId: randomUUID(), invitation, displayName: "Visitor" })).intent!.joined!;
    const guest = (await visitorApi.getJoinedTaskSnapshot({ joinId: joined.joinId })).state!.snapshot!;
    expect(guest.sessions[0]?.sessionId).toBe(sessionId);
    expect(guest.sessions[0]?.worktree).toBeUndefined();
    expect(guest.sessions[0]?.localWorkspace).toBeUndefined();
    expect(guest.workspaces).toEqual([]);
    expect(Buffer.from(toBinary(contract.SnapshotSchema, guest)).includes(Buffer.from(checkout.path))).toBe(false);
    const authorized = (await owner.clients.event.getSnapshot({})).snapshot!;
    expect(authorized.workspaces.filter(row => row.workspaceId === checkout.workspaceId)).toMatchObject([{ serverPathDisplay: checkout.path }]);
  } finally {
    await home?.close({ removeRoot: true });
    await host.close({ removeRoot: true });
  }
});

it("keeps two-node shared Task, authors, receipts, attachments and joined directory across both restarts then revokes access", async () => {
  let host: OrchestratorE2eFixture | undefined, home: OrchestratorE2eFixture | undefined;
  try {
    host = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "sharing-host", createAdapter: profile => new SharingAdapter(profile) });
    home = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "sharing-home" });
    const owner = await host.pair("Host owner"), visitor = await home.pair("Visitor"), sibling = await home.pair("Second Home client");
    let ownerApi = sharing(host, owner), visitorApi = sharing(home, visitor);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({ backendId: host.adapter().id, targetId: host.targetId(), providerId: "test", modelId: "text", displayName: "Original shared Task" })));
    const share = (await ownerApi.createTaskShare({ operationId: randomUUID(), sessionId })).share!;
    const invitation = (await ownerApi.createTaskShareInvitation({ operationId: randomUUID(), shareId: share.shareId })).invitation;
    expect((await visitorApi.previewTaskShareInvitation({ invitation })).share?.sessionId).toBe(sessionId);
    const joined = (await visitorApi.joinTaskShare({ operationId: randomUUID(), invitation, displayName: "Visitor" })).intent!.joined!;
    expect(joined.share?.sessionId).toBe(sessionId);
    const taskLink = contract.joinedTaskLink(sessionId, share.hostServerId);
    const reader = { signal: new AbortController().signal, assertCurrent: () => undefined };
    expect((await sharing(home, sibling).listTaskShares({})).joined[0]?.joinId).toBe(joined.joinId);
    const backendId = host.adapter().id, unrelatedBackend = "unrelated-fixture";
    host.application.store.upsertBackend({ ...host.application.store.getBackend(backendId).descriptor, id: unrelatedBackend });
    const initial = (await visitorApi.getJoinedTaskSnapshot({ joinId: joined.joinId })).state!.snapshot!;
    expect(initial.server?.pairingEnabled).toBe(false);
    expect(initial.backends.map(backend => backend.backendId)).toEqual([backendId]);
    expect(initial.models.some(model => model.key?.modelId === "text")).toBe(true);
    expect(initial.models.every(model => model.backendId === backendId)).toBe(true);
    const catalog = await invoke<contract.ListBackendsResponse>(visitorApi, joined.joinId, contract.TaskShareMethod.LIST_BACKENDS, {});
    expect(catalog.backends.map(backend => backend.backendId)).toEqual([backendId]);
    const models = await invoke<contract.ListModelsResponse>(visitorApi, joined.joinId, contract.TaskShareMethod.LIST_MODELS, { backendId });
    expect(models.models.map(model => model.key)).toEqual(initial.models.map(model => model.key));
    for (const method of [contract.TaskShareMethod.GET_BACKEND, contract.TaskShareMethod.LIST_PROVIDERS, contract.TaskShareMethod.LIST_MODELS]) {
      for (const id of [unrelatedBackend, "no-such-backend"]) {
        await expect(invoke(visitorApi, joined.joinId, method, { backendId: id })).rejects.toMatchObject({ code: Code.PermissionDenied });
      }
    }
    host.application.store.appendEvent({ id: "private-command-result", backendId: host.adapter().id, targetId: host.targetId(), sessionId,
      generation: host.application.store.getSession(sessionId).descriptor.binding.generation, traceId: "private-command-result", emittedAt: Date.now(),
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "private-command-result-text" }], backgroundCommandContinuation: true } });
    const guestEvents = (await visitorApi.readJoinedTaskEvents({ joinId: joined.joinId, after: initial.resumeCursor })).batch!;
    expect(Buffer.from(toBinary(contract.TaskShareEventBatchSchema, guestEvents)).includes(Buffer.from("private-command-result"))).toBe(false);
    const refreshed = (await visitorApi.getJoinedTaskSnapshot({ joinId: joined.joinId })).state!.snapshot!;
    expect(Buffer.from(toBinary(contract.SnapshotSchema, refreshed)).includes(Buffer.from("private-command-result"))).toBe(false);
    const progress = await home.application.taskSharingHome!.progress(taskLink, undefined, reader);
    expect(progress).toMatchObject({ inTurn: false, title: share.title });
    expect(JSON.stringify(progress)).not.toContain("private-command-result");
    expect(initial.sessions.map(session => session.sessionId)).toEqual([sessionId]);
    expect(initial.connections).toEqual([]); expect(initial.devices).toEqual([]); expect(initial.workspaces).toEqual([]);
    const unrelatedId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: host.adapter().id, targetId: host.targetId(), providerId: "test", modelId: "text", displayName: "Unrelated Host task" })));
    expect((await submit(owner.clients.operation, owner.connectionId, pinMutation(unrelatedId, true))).state).toBe(contract.OperationState.SUCCEEDED);
    expect((await submit(owner.clients.operation, owner.connectionId, pinMutation(sessionId, true))).state).toBe(contract.OperationState.SUCCEEDED);
    const pinned = (await visitorApi.getJoinedTaskSnapshot({ joinId: joined.joinId })).state!.snapshot!;
    expect((await owner.clients.session.getSession({ sessionId })).session?.pinned).toBe(true);
    expect(pinned.sessions[0]?.pinned).toBe(false);
    expect((await submit(owner.clients.operation, owner.connectionId, pinMutation(unrelatedId, false))).state).toBe(contract.OperationState.SUCCEEDED);
    expect((await submit(owner.clients.operation, owner.connectionId, pinMutation(sessionId, false))).state).toBe(contract.OperationState.SUCCEEDED);
    const sparse = (await visitorApi.readJoinedTaskEvents({ joinId: joined.joinId, after: pinned.resumeCursor })).batch!;
    expect(sparse.resyncRequired).toBe(false);
    const unpinned = sparse.events.find(event => event.payload?.kind.case === "sessionChanged" && event.payload.kind.value.session?.pinned === false);
    expect(unpinned?.identity?.sessionId).toBe(sessionId);
    expect(unpinned!.cursor!.sequence).toBeGreaterThan(pinned.resumeCursor!.sequence + 1n);
    expect(sparse.events.every(event => event.identity?.sessionId === sessionId)).toBe(true);
    expect((await submit(owner.clients.operation, owner.connectionId, pinMutation(unrelatedId, true))).state).toBe(contract.OperationState.SUCCEEDED);
    const empty = (await visitorApi.readJoinedTaskEvents({ joinId: joined.joinId, after: sparse.resumeCursor })).batch!;
    expect(empty.resyncRequired).toBe(false);
    expect(empty.events).toEqual([]);
    expect(empty.resumeCursor!.sequence).toBeGreaterThan(sparse.resumeCursor!.sequence);
    await expect(invoke(visitorApi, joined.joinId, contract.TaskShareMethod.GET_OPERATION, { operationId: randomUUID() }))
      .rejects.toMatchObject({ code: Code.NotFound });
    const noOutput = await invoke<contract.GetBackgroundTaskOutputResponse>(visitorApi, joined.joinId,
      contract.TaskShareMethod.GET_BACKGROUND_TASK_OUTPUT, { sessionId, backgroundTaskId: "not-registered" });
    expect(noOutput.output?.state).toBe(contract.BackgroundTaskOutputState.UNAVAILABLE);
    const generation = initial.sessions[0]!.nativeBinding!.runtimeGeneration;
    const control = (await owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
    await submit(owner.clients.operation, owner.connectionId, pauseQueueMutation(control));
    expect((await owner.clients.queue.getQueueControl({ sessionId })).queueControl?.pausedBy?.id).toBe(owner.connectionId);
    const sharedPause = await invoke<contract.GetQueueControlResponse>(visitorApi, joined.joinId, contract.TaskShareMethod.GET_QUEUE_CONTROL, { sessionId });
    expect(sharedPause.queueControl?.dispatchState).toBe(contract.QueueDispatchState.PAUSED);
    expect(sharedPause.queueControl?.pausedBy).toBeUndefined();
    const pauseEvents = (await visitorApi.readJoinedTaskEvents({ joinId: joined.joinId, after: empty.resumeCursor })).batch!.events;
    const pause = pauseEvents.map(event => event.payload?.kind).find(kind => kind?.case === "queueControlChanged");
    expect(pause?.case === "queueControlChanged" && pause.value.queueControl).toMatchObject({ dispatchState: contract.QueueDispatchState.PAUSED });
    if (pause?.case === "queueControlChanged") expect(pause.value.queueControl?.pausedBy).toBeUndefined();
    const requestId = randomUUID(), mutation = sendInputMutation(sessionId, generation, "Guest draft");
    const parentTrace = "00-6c515db677934f10a3fcac9cc44cd816-c705d1261f7a4487-00";
    const retryTrace = "00-42e49c33f0bb4c1b914b478651273309-c4c4f6eb5e454ad8-00";
    let item = queueItemFrom(await guestSubmit(visitorApi, joined.joinId, mutation, requestId, parentTrace));
    expect(item.sharedTaskAuthor?.memberId).toBe(joined.member?.memberId);
    expect(queueItemFrom(await guestSubmit(visitorApi, joined.joinId, mutation, requestId, retryTrace)).queueItemId).toBe(item.queueItemId);
    const lockToken = randomUUID();
    const discard = cancelQueuedInputMutation(item), recoveryLock = setQueueItemEditLockMutation(item, lockToken, true);
    const recoveryEdit = editQueuedInputMutation(item, "Failed input replacement", contract.QueueDeliveryMode.PROMPT, lockToken);
    if (discard.payload.case !== "cancelQueueItem" || recoveryLock.payload.case !== "setQueueItemEditLock"
      || recoveryEdit.payload.case !== "editQueueItem") throw new Error("Missing guest recovery mutations.");
    discard.payload.value.discardFailedInput = true;
    recoveryLock.payload.value.recoverFailedInput = true;
    recoveryEdit.payload.value.recoverFailedInput = true;
    const ownedBefore = host.application.store.getQueueItem(item.queueItemId);
    for (const recovery of [discard, recoveryLock, recoveryEdit]) {
      await expect(guestSubmit(visitorApi, joined.joinId, recovery)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(host.application.store.getQueueItem(item.queueItemId)).toEqual(ownedBefore);
    }
    item = queueItemFrom(await guestSubmit(visitorApi, joined.joinId, setQueueItemEditLockMutation(item, lockToken, true)));
    const edit = editQueuedInputMutation(item, "Edited guest draft", contract.QueueDeliveryMode.PROMPT, lockToken);
    const privateEdit = editQueuedInputMutation(item, "Edited guest draft", contract.QueueDeliveryMode.PROMPT, lockToken);
    if (privateEdit.payload.case !== "editQueueItem" || !privateEdit.payload.value.input) throw new Error("Missing edit input");
    privateEdit.payload.value.input.quotesEncoded = true;
    await expect(guestSubmit(visitorApi, joined.joinId, privateEdit)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const editId = randomUUID(), editReceipt = await guestSubmit(visitorApi, joined.joinId, edit, editId);
    item = queueItemFrom(editReceipt);
    await guestSubmit(visitorApi, joined.joinId, setQueueItemEditLockMutation(item, lockToken, false));
    const ordinaryOperationId = randomUUID(), ordinaryItem = queueItemFrom(await submit(owner.clients.operation, owner.connectionId, sendInputMutation(sessionId, generation, "Owner pending"), ordinaryOperationId));
    await expect(invoke(visitorApi, joined.joinId, contract.TaskShareMethod.GET_OPERATION, { operationId: ordinaryOperationId }))
      .rejects.toMatchObject({ code: Code.NotFound });
    await expect(guestSubmit(visitorApi, joined.joinId, setQueueItemEditLockMutation(ordinaryItem, randomUUID(), true))).rejects.toMatchObject({ code: Code.PermissionDenied });

    const bytes = Buffer.from("Shared text attachment\n"), begin = (await visitorApi.transferJoinedTaskAttachment({ joinId: joined.joinId,
      transfer: { action: { case: "begin", value: { operationId: randomUUID(), name: "shared.txt", mediaType: "text/plain", sizeBytes: BigInt(bytes.length), sha256Hex: createHash("sha256").update(bytes).digest("hex") } } } })).result!;
    const uploaded = (await visitorApi.transferJoinedTaskAttachment({ joinId: joined.joinId,
      transfer: { action: { case: "write", value: { ticketId: begin.ticketId, offset: 0n, data: bytes, finish: true } } } })).result!;
    const attachmentMutation = sendInputMutation(sessionId, generation, "Attachment");
    if (attachmentMutation.payload.case !== "sendInput") throw new Error("Unexpected input mutation.");
    attachmentMutation.payload.value.input!.parts.push(create(contract.InputPartSchema, { content: { case: "file", value: uploaded.blob! } }));
    await guestSubmit(visitorApi, joined.joinId, attachmentMutation);
    const directSecret = "controlled-task-guest-key".padEnd(43, "x"), direct = createClient(contract.TaskSharingGuestService,
      createConnectTransport({ baseUrl: host.baseUrl, httpVersion: "1.1", interceptors: [next => request => { request.header.set("authorization", `TaskShareGuest ${directSecret}`); return next(request); }] }));
    const accepted = await direct.acceptTaskShareJoin({ intentId: randomUUID(), invitation, credentialSha256Hex: createHash("sha256").update(directSecret).digest("hex"), displayName: "Independent member", homeServerId: "independent-home", homeDeviceId: "device" });
    const scope = create(contract.TaskShareScopeSchema, { hostServerId: share.hostServerId, shareId: share.shareId, shareGeneration: share.shareGeneration,
      sessionId, memberId: accepted.member!.memberId, memberGeneration: accepted.member!.memberGeneration });
    const wrongPurpose = createClient(contract.SessionService, createConnectTransport({ baseUrl: host.baseUrl, httpVersion: "1.1",
      interceptors: [next => request => { request.header.set("authorization", `TaskShareGuest ${directSecret}`); return next(request); }] }));
    await expect(wrongPurpose.getSession({ sessionId })).rejects.toMatchObject({ code: Code.Unauthenticated });
    const foreign = await host.application.artifacts.ingestBytes(Buffer.from("Private unrelated bytes"), { fileName: "private.txt" });
    await expect(direct.transferSharedTaskAttachment({ scope, transfer: { action: { case: "read", value: { blobId: foreign.id, maximumBytes: 256 } } } })).rejects.toMatchObject({ code: Code.PermissionDenied });

    const hostRoot = host.rootDirectory, homeRoot = home.rootDirectory, hostPort = new URL(host.baseUrl).port, homePort = new URL(home.baseUrl).port;
    await Promise.all([host.close({ removeRoot: false }), home.close({ removeRoot: false })]); host = undefined; home = undefined;
    host = await OrchestratorE2eFixture.start({ rootDirectory: hostRoot, publicPort: Number(hostPort), taskSharing: true, serverId: "sharing-host", createAdapter: profile => new SharingAdapter(profile) });
    home = await OrchestratorE2eFixture.start({ rootDirectory: homeRoot, publicPort: Number(homePort), taskSharing: true, serverId: "sharing-home" });
    ownerApi = sharing(host, owner); visitorApi = sharing(home, visitor);
    expect((await visitorApi.listTaskShares({})).joined[0]?.joinId).toBe(joined.joinId);
    const restored = (await visitorApi.getJoinedTaskSnapshot({ joinId: joined.joinId })).state!.snapshot!;
    expect(restored.queueItems.find(row => row.queueItemId === item.queueItemId)?.sharedTaskAuthor?.memberId).toBe(joined.member?.memberId);
    await expect(home.application.taskSharingHome!.progress(taskLink, undefined, reader)).resolves.toMatchObject({ title: share.title });
    const replayed = await invoke<contract.GetOperationResponse>(visitorApi, joined.joinId, contract.TaskShareMethod.GET_OPERATION, { operationId: requestId });
    expect(replayed.operation?.operationId).toBe(requestId);
    const downloaded = (await visitorApi.transferJoinedTaskAttachment({ joinId: joined.joinId,
      transfer: { action: { case: "read", value: { blobId: uploaded.blob!.blobId, offset: 0n, maximumBytes: 256 } } } })).result!;
    expect(Buffer.from(downloaded.data)).toEqual(bytes);
    const leaveId = randomUUID();
    await direct.leaveSharedTask({ scope, operationId: leaveId });
    expect((await direct.getSharedTaskLeaveReceipt({ scope, operationId: leaveId })).applied).toBe(true);
    await expect(direct.getSharedTaskSnapshot({ scope })).rejects.toMatchObject({ code: Code.PermissionDenied });
    const currentControl = (await host.clients(owner.authKey).queue.getQueueControl({ sessionId })).queueControl!;
    await guestSubmit(visitorApi, joined.joinId, create(contract.OperationMutationSchema, { preconditions: [{ entity: { kind: contract.EntityKind.QUEUE_CONTROL, id: sessionId }, expectedRevision: currentControl.version!.revision }], payload: { case: "resumeQueue", value: { sessionId } } }));
    await waitFor(() => host!.clients(owner.authKey).run.getRun({ runId: item.runId }), response => response.run?.state === contract.RunState.SUCCEEDED, "original shared input to settle");
    expect(await guestSubmit(visitorApi, joined.joinId, edit, editId)).toEqual(editReceipt);
    await expect(guestSubmit(visitorApi, joined.joinId, edit)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const batch = (await visitorApi.readJoinedTaskEvents({ joinId: joined.joinId, after: restored.resumeCursor, limit: 500 })).batch!;
    expect(batch.events.every(event => event.identity?.sessionId === sessionId)).toBe(true);
    expect(batch.resyncRequired).toBe(false);
    const input = batch.events.find(event => event.identity?.operationId === requestId && event.payload?.kind.case === "messageStarted"
      && event.payload.kind.value.role === contract.MessageRole.USER);
    expect(input?.payload?.kind.value).toMatchObject({ userInputAccepted: true, sharedTaskAuthor: { memberId: joined.member!.memberId } });
    expect(input?.identity?.trace).toMatchObject({ traceId: parentTrace.slice(3, 35), parentSpanId: parentTrace.slice(36, 52) });
    const secondListener = await createPublicServer(host.application);
    try {
      secondListener.log.level = "silent";
      const baseUrl = await secondListener.listen({ host: "127.0.0.1", port: 0 });
      const otherOwnerApi = sharing({ baseUrl }, owner);
      const invitationRequest = { operationId: randomUUID(), shareId: share.shareId };
      const invitationReply = await ownerApi.createTaskShareInvitation(invitationRequest);
      expect(await otherOwnerApi.createTaskShareInvitation(invitationRequest)).toEqual(invitationReply);
      await otherOwnerApi.removeTaskShareMember({ operationId: randomUUID(), shareId: share.shareId,
        memberId: joined.member!.memberId, memberGeneration: joined.member!.memberGeneration });
    } finally { await secondListener.close(); }
    await expect(visitorApi.getJoinedTaskSnapshot({ joinId: joined.joinId })).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(guestSubmit(visitorApi, joined.joinId, edit, editId)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(home.application.taskSharingHome!.progress(taskLink, undefined, reader)).rejects.toMatchObject({ code: Code.NotFound });
    await ownerApi.endTaskShare({ operationId: randomUUID(), shareId: share.shareId });
    expect((await host.clients(owner.authKey).session.getSession({ sessionId })).session?.sessionId).toBe(sessionId);
    expect(host.application.store.listSessions({ includeArchived: true }).filter(row => row.descriptor.id === sessionId)).toHaveLength(1);
  } finally { await home?.close(); await host?.close(); }
}, 60_000);

it.each(["guest", "owner"] as const)("stops the original shared turn with the %s's accepted input at the head", async (queueOwner) => {
  let host: OrchestratorE2eFixture | undefined, home: OrchestratorE2eFixture | undefined;
  try {
    host = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "stop-host", createAdapter: profile => new SharedStopAdapter(profile) });
    home = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "stop-home" });
    const owner = await host.pair(), visitor = await home.pair(), ownerApi = sharing(host, owner), visitorApi = sharing(home, visitor);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: host.adapter().id, targetId: host.targetId(), providerId: "test", modelId: "text"
    })));
    const share = (await ownerApi.createTaskShare({ operationId: randomUUID(), sessionId })).share!;
    const invitation = (await ownerApi.createTaskShareInvitation({ operationId: randomUUID(), shareId: share.shareId })).invitation;
    const joined = (await visitorApi.joinTaskShare({ operationId: randomUUID(), invitation, displayName: "Participant" })).intent!.joined!;
    const store = host.application.store;
    const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const running = queueItemFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(sessionId, generation, "Hold the original turn")));
    await waitFor(() => owner.clients.run.getRun({ runId: running.runId }),
      response => response.run?.state === contract.RunState.RUNNING, "original shared run to be active");
    const activeGeneration = BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const followUp = sendInputMutation(sessionId, activeGeneration, "Queued follow-up");
    const queued = queueItemFrom(queueOwner === "guest"
      ? await guestSubmit(visitorApi, joined.joinId, followUp)
      : await submit(owner.clients.operation, owner.connectionId, followUp));
    expect(store.getQueueItem(queued.queueItemId).state).toBe("accepted");

    const stopId = randomUUID(), stop = abortRunMutation(running.runId);
    expect((await guestSubmit(visitorApi, joined.joinId, stop, stopId)).state).toBe(contract.OperationState.SUCCEEDED);
    expect(store.getRun(running.runId).descriptor.state).toBe("aborted");
    expect(store.getQueueControl(sessionId)).toMatchObject({ paused: queueOwner === "guest", resumeOnUserInput: false });
    expect((await guestSubmit(visitorApi, joined.joinId, stop, stopId)).state).toBe(contract.OperationState.SUCCEEDED);
    expect(host.adapter().abortCalls).toBe(1);

    if (queueOwner === "guest") {
      expect(store.getQueueItem(queued.queueItemId).state).toBe("accepted");
      expect(host.adapter().sendCalls.map(input => input.text)).toEqual(["Hold the original turn"]);
      const control = (await owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
      await guestSubmit(visitorApi, joined.joinId, create(contract.OperationMutationSchema, {
        preconditions: [{ entity: { kind: contract.EntityKind.QUEUE_CONTROL, id: sessionId }, expectedRevision: control.version!.revision }],
        payload: { case: "resumeQueue", value: { sessionId } }
      }));
    }
    await waitFor(() => owner.clients.run.getRun({ runId: queued.runId }),
      response => response.run?.state === contract.RunState.SUCCEEDED, "the original queued input to finish");
    expect(host.adapter().sendCalls.map(input => input.text)).toEqual(["Hold the original turn", "Queued follow-up"]);
  } finally { await home?.close(); await host?.close(); }
}, 60_000);

it("uses the Host model runtime and all three current Interaction kinds through the shared Task HTTP boundary", async () => {
  let host: OrchestratorE2eFixture | undefined, home: OrchestratorE2eFixture | undefined;
  try {
    host = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "interaction-host", createAdapter: profile => new SharingAdapter(profile) });
    home = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "interaction-home" });
    const owner = await host.pair(), visitor = await home.pair(), ownerApi = sharing(host, owner), visitorApi = sharing(home, visitor);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({ backendId: host.adapter().id, targetId: host.targetId(), providerId: "test", modelId: "text" })));
    const share = (await ownerApi.createTaskShare({ operationId: randomUUID(), sessionId })).share!;
    const invitation = (await ownerApi.createTaskShareInvitation({ operationId: randomUUID(), shareId: share.shareId })).invitation;
    const joined = (await visitorApi.joinTaskShare({ operationId: randomUUID(), invitation, displayName: "Participant" })).intent!.joined!;
    const runtime = await invoke<contract.GetRuntimeControlResponse>(visitorApi, joined.joinId, contract.TaskShareMethod.GET_RUNTIME_CONTROL, { sessionId });
    await guestSubmit(visitorApi, joined.joinId, create(contract.OperationMutationSchema, { payload: { case: "setSessionRuntime", value: {
      sessionId, expectedRuntimeGeneration: runtime.control!.generation, effort: "medium" } } }));
    expect(host.application.sessionHost.getSessionRuntimeControl(sessionId).effective?.effort).toBe("medium");
    for (const text of ["[permission]", "[question]", "[plan]"]) {
      const generation = BigInt(host.application.store.getSession(sessionId).descriptor.binding.generation);
      const input = await guestSubmit(visitorApi, joined.joinId, sendInputMutation(sessionId, generation, text));
      const runId = queueItemFrom(input).runId;
      const waiting = await waitFor(() => invoke<contract.ListInteractionsResponse>(visitorApi, joined.joinId, contract.TaskShareMethod.LIST_INTERACTIONS, { sessionId }),
        response => response.interactions.some(interaction => interaction.runId === runId && interaction.state === contract.InteractionState.PENDING), `${text} interaction`);
      const interaction = waiting.interactions.find(row => row.runId === runId && row.state === contract.InteractionState.PENDING)!;
      const resolution = create(contract.InteractionResolutionSchema, { decision: text === "[permission]" ? { case: "permission", value: { decision: contract.PermissionDecisionKind.ALLOW_ONCE } }
        : text === "[question]" ? { case: "question", value: { answers: [{ fieldId: "continue", value: { case: "boolean", value: true } }] } }
        : { case: "planReview", value: { decision: contract.PlanReviewDecisionKind.EXECUTE } } });
      const operationId = randomUUID();
      const answer = create(contract.OperationMutationSchema, { payload: { case: "resolveInteraction", value: {
        interactionId: interaction.interactionId, interactionGeneration: interaction.version!.generation, resolution } } });
      const receipt = await guestSubmit(visitorApi, joined.joinId, answer, operationId);
      await waitFor(() => owner.clients.run.getRun({ runId }), response => response.run?.state === contract.RunState.SUCCEEDED, `${text} original run`);
      expect(await guestSubmit(visitorApi, joined.joinId, answer, operationId)).toEqual(receipt);
    }
    expect(host.adapter().sendCalls).toHaveLength(3);
  } finally { await home?.close(); await host?.close(); }
}, 60_000);
