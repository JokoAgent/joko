import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import {
  AddResourceMutationSchema,
  ApproveResourceMutationSchema,
  ArtifactStorageCleanupStatus,
  AttemptState,
  BackendHealth,
  BlobDisposition,
  BlobRefSchema,
  CompactSessionOutcome,
  CompactionState,
  CredentialKind,
  DeviceKind,
  EntityKind,
  InstallationState,
  InputPartSchema,
  InstallResourceMutationSchema,
  MessageRole,
  ModelSelectionSchema,
  NativeNavigationTargetSchema,
  OperationMutationSchema,
  OperationState,
  OwnerSnapshotScopeSchema,
  PermissionMode,
  PiMessageRole,
  PortableReplacementNativeState,
  PortableReplacementWorktreeState,
  PortableSessionFidelity,
  PortableSessionImportStatus,
  PromptRecommendationSettingsPatchSchema,
  ProviderApiCompatibility,
  ProviderConfigurationSchema,
  ProviderKind,
  QueueDeliveryMode,
  QueueDispatchState,
  QueueItemState,
  ResourceAcquisitionSourceSchema,
  ResourceKind,
  ResourceScope,
  ResourceUsageAction,
  ResourceUsageActivity,
  ResourceUsageSource,
  RunState,
  RuntimeCommandSource,
  SetResourceEnabledMutationSchema,
  SetSkillEnabledMutationSchema,
  SetWorkspaceTrustMutationSchema,
  SessionSnapshotScopeSchema,
  SessionState,
  SnapshotScopeSchema,
  StateImpact,
  UpdatePromptRecommendationSettingsMutationSchema,
  UsageReportGroup,
  queuePauseForStopReason,
  type Event as ProtoEvent
} from "@joko/contracts";
import { NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD, type BlobRef } from "@joko/core";
import { buildPortableSessionExport, preparePortableSessionImport } from "@joko/orchestrator";
import { afterEach, describe, expect, it } from "vitest";

import { createE2eClients } from "./connect-clients.js";
import {
  abortRunMutation,
  archiveMutation,
  cancelQueuedInputMutation,
  compactMutation,
  createManualScheduleMutation,
  createSessionMutation,
  deleteSessionMessageMutation,
  editQueuedInputMutation,
  navigateMutation,
  pauseQueueMutation,
  queueItemFrom,
  queueRunIdFrom,
  renameMutation,
  resolvePermissionMutation,
  restartBackendMutation,
  resumeQueueMutation,
  scheduleIdFrom,
  sendInputMutation,
  sessionIdFrom,
  setQueueItemEditLockMutation,
  submit,
  triggerScheduleMutation
} from "./operations.js";
import {
  REAL_PI_MODEL_ID,
  REAL_PI_PROVIDER_ID,
  REAL_PI_RESPONSE_TEXT,
  RealPiSystemFixture,
  type RealPiProviderReply,
  type RealPiProviderResponder
} from "./real-pi-fixture.js";
import { installLocalSkill } from "./skill-system-fixture.js";

describe("latest npm Pi through production Orchestrator and binary Connect", () => {
  let fixture: RealPiSystemFixture | undefined;
  let releaseCompactionGate: (() => void) | undefined;

  afterEach(async () => {
    releaseCompactionGate?.();
    releaseCompactionGate = undefined;
    await fixture?.close();
    fixture = undefined;
  });

  it("rewinds a retained user anchor through real Pi and binary Connect without resending the retired input", { timeout: 120_000 }, async () => {
    const node = fixture = await RealPiSystemFixture.start({ workspaceTrusted: true });
    const owner = await node.pair("Dialogue rewind owner");
    expect((await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
      payload: { case: "updatePromptRecommendationSettings", value: create(UpdatePromptRecommendationSettingsMutationSchema, {
        patch: create(PromptRecommendationSettingsPatchSchema, { enabled: false })
      }) }
    }))).state).toBe(OperationState.SUCCEEDED);
    const { store, sessionHost } = node.application;
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Retained real Pi anchor",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const binding = () => store.getSession(sessionId).descriptor.binding;
    const send = async (text: string) => {
      const sent = await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(sessionId, BigInt(binding().generation), text));
      const runId = queueRunIdFrom(sent);
      await waitForRealSystem(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED,
        "the original Pi input to settle: " + text, 30_000);
      await sessionHost.currentQueueDrain(sessionId);
      const source = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false });
      if (!source) throw new Error("The accepted input has no visible original history anchor.");
      return source;
    };
    const keep = "retained-prefix-olive";
    const cut = "retired-boundary-azure";
    const deleted = "temporary-native-branch-lime";
    const tail = "retired-later-turn-sienna";
    const followUp = "fresh-user-input-vermilion";
    const original = binding();
    await send(keep);
    const anchor = await send(cut);
    const temporary = await send(deleted);
    const removed = await submit(owner.clients.operation, owner.connectionId,
      deleteSessionMessageMutation(sessionId, temporary.eventId, BigInt(binding().generation)));
    expect(removed.state).toBe(OperationState.SUCCEEDED);
    await send(tail); // The existing deletion entry rebuilds the native context before the new turn.
    const before = binding();
    expect(before.generation).toBeGreaterThan(original.generation);
    expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: anchor.eventId, role: "user" })).toEqual(anchor);
    expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: anchor.eventId, role: "user", includeRetainedContext: false })).toBeUndefined();
    const marker = join(node.workspaceDirectory, "keep-after-rewind.txt");
    await writeFile(marker, "File effects remain untouched.\n");
    const operationId = randomUUID();
    const mutation = create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.SESSION, id: sessionId }, expectedGeneration: BigInt(before.generation) }],
      payload: { case: "navigateSessionBranch", value: { sessionId, sourceMessageId: anchor.messageId, sourceEventId: anchor.eventId,
        rebuildFromHistory: true } }
    });
    const requestCount = node.providerRequests.length;
    const rewind = () => submit(owner.clients.operation, owner.connectionId, mutation, operationId);
    const receipt = await rewind();
    expect(receipt.state).toBe(OperationState.SUCCEEDED);
    expect(receipt.result?.payload).toMatchObject({ case: "acknowledgement", value: { accepted: true } });
    const resumed = binding();
    expect(resumed.generation).toBeGreaterThan(before.generation);
    expect(resumed.nativeSessionId).not.toBe(before.nativeSessionId);
    expect(await rewind()).toEqual(receipt);
    expect(binding()).toEqual(resumed);
    expect(node.providerRequests).toHaveLength(requestCount);
    expect(await readFile(marker, "utf8")).toBe("File effects remain untouched.\n");

    await send(followUp);
    expect(node.providerRequests).toHaveLength(requestCount + 1);
    const messages = JSON.stringify(node.providerRequests.at(-1)?.body["messages"]);
    expect(messages).toContain(keep);
    expect(messages).toContain(followUp);
    expect(messages).not.toContain(cut);
    expect(messages).not.toContain(deleted);
    expect(messages).not.toContain(tail);
  });

  it("dispatches the saved Pi follow-up once after its original turn settles while paused", { timeout: 90_000 }, async () => {
    const originalText = "Keep the original Pi turn open for this test.";
    const queuedText = "Follow up after the original Pi turn.";
    const savedText = "Send this edited text after the original Pi turn.";
    let releaseOriginal!: () => void;
    const originalGate = new Promise<void>((resolve) => { releaseOriginal = resolve; });
    let savedRequests = 0;
    try {
      fixture = await RealPiSystemFixture.start({ providerResponder: async ({ request }) => {
        const messages = JSON.stringify(request.body["messages"]);
        if (messages.includes(savedText)) {
          savedRequests += 1;
          expect(messages).not.toContain(queuedText);
          return { kind: "text", text: "Completed the saved follow-up." };
        }
        expect(messages).toContain(originalText);
        await originalGate;
        return { kind: "text", text: "Completed the original turn." };
      } });
      const { clients, connectionId } = await fixture.pair("Pi paused follow-up owner");
      const mutate = async (mutation: Parameters<typeof submit>[2]) => {
        const operation = await submit(clients.operation, connectionId, mutation);
        expect(operation.state, operation.error?.message).toBe(OperationState.SUCCEEDED);
        return operation;
      };
      const sessionId = sessionIdFrom(await mutate(createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
      })));
      const generation = (await clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
      const original = queueItemFrom(await mutate(sendInputMutation(sessionId, generation, originalText)));
      const store = fixture.application.store;
      await waitForRealSystem(async () => store.getQueueItem(original.queueItemId),
        (item) => item.state === "backend_accepted", "original published Pi acceptance", 30_000);
      const control = async () => (await clients.queue.getQueueControl({ sessionId })).queueControl!;
      await mutate(pauseQueueMutation(await control()));
      const queued = queueItemFrom(await mutate(sendInputMutation(sessionId, generation, queuedText, QueueDeliveryMode.FOLLOW_UP)));
      const identity = store.getQueueItem(queued.queueItemId);
      const lockToken = randomUUID();
      await mutate(setQueueItemEditLockMutation(queued, lockToken, true));
      await mutate(editQueuedInputMutation(queued, savedText, QueueDeliveryMode.FOLLOW_UP, lockToken));
      await mutate(setQueueItemEditLockMutation(queued, lockToken, false));
      releaseOriginal();
      const waitForSuccess = (runId: string) => waitForRealSystem(() => clients.run.getRun({ runId }),
        (reply) => reply.run?.state === RunState.SUCCEEDED, "published Pi Run success", 30_000);
      await waitForSuccess(original.runId);
      expect(savedRequests).toBe(0);
      expect((await clients.queue.listQueueItems({ sessionId })).queueItems.find((item) => item.queueItemId === queued.queueItemId))
        .toMatchObject({ state: QueueItemState.ACCEPTED, deliveryMode: QueueDeliveryMode.FOLLOW_UP, editLocked: false });
      await mutate(resumeQueueMutation(await control()));
      await waitForSuccess(queued.runId);
      expect(savedRequests).toBe(1);
      expect(store.getQueueItem(queued.queueItemId)).toMatchObject({
        operationId: identity.operationId, runId: identity.runId, attemptId: identity.attemptId,
        state: "completed", disposition: "prompt", body: { text: savedText }
      });
    } finally {
      releaseOriginal();
    }
  });

  it("releases the Owner Stop hold when the last pending Pi input is withdrawn", { timeout: 90_000 }, async () => {
    const firstText = "Hold the first Pi reply.";
    const withdrawnText = "Withdraw this pending reply.";
    const otherText = "Keep this pending until it too is withdrawn.";
    const nextText = "Start the next ordinary Pi turn.";
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    try {
      fixture = await RealPiSystemFixture.start({ providerResponder: async ({ request }) => {
        const messages = JSON.stringify(request.body["messages"]);
        if (messages.includes(nextText)) return { kind: "text", text: "The queue is active again." };
        expect(messages).toContain(firstText);
        await firstGate;
        return { kind: "text", text: "The original turn has stopped." };
      } });
      const owner = await fixture.pair("Original Pi task Owner");
      const phone = await fixture.pair("Mobile pending input");
      const ownerMutation = (mutation: Parameters<typeof submit>[2]) => submit(owner.clients.operation, owner.connectionId, mutation);
      const sessionId = sessionIdFrom(await ownerMutation(createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
      })));
      const { store } = fixture.application;
      const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
      const control = async () => (await owner.clients.queue.getQueueControl({ sessionId })).queueControl!;
      const first = queueItemFrom(await ownerMutation(sendInputMutation(sessionId, generation, firstText)));
      await waitForRealSystem(async () => store.getQueueItem(first.queueItemId), item => item.state === "backend_accepted",
        "the original Pi turn is running", 15_000);
      const enqueue = async (text: string) => queueItemFrom(await submit(phone.clients.operation, phone.connectionId,
        sendInputMutation(sessionId, generation, text, QueueDeliveryMode.PROMPT)));
      const withdraw = async (id: string) => {
        const current = (await owner.clients.queue.listQueueItems({ sessionId })).queueItems.find(item => item.queueItemId === id);
        if (!current) throw new Error("The original pending Pi input is missing.");
        expect((await ownerMutation(cancelQueuedInputMutation(current))).state).toBe(OperationState.SUCCEEDED);
        expect(store.getQueueItem(id).state).toBe("cancelled");
      };
      const pending = await enqueue(withdrawnText);
      const other = await enqueue(otherText);
      expect((await ownerMutation(pauseQueueMutation(await control(), queuePauseForStopReason))).state).toBe(OperationState.SUCCEEDED);
      expect((await ownerMutation(abortRunMutation(first.runId))).state).toBe(OperationState.SUCCEEDED);
      await waitForRealSystem(() => owner.clients.run.getRun({ runId: first.runId }), result => result.run?.state === RunState.ABORTED,
        "the original Pi Stop", 15_000);
      releaseFirst();
      await withdraw(other.queueItemId);
      expect(await control()).toMatchObject({ dispatchState: QueueDispatchState.PAUSED, queuedItemCount: 1n });
      await withdraw(pending.queueItemId);
      expect(await control()).toMatchObject({ dispatchState: QueueDispatchState.ACTIVE, queuedItemCount: 0n });
      const next = queueItemFrom(await ownerMutation(sendInputMutation(sessionId, generation, nextText)));
      await waitForRealSystem(() => owner.clients.run.getRun({ runId: next.runId }), result => result.run?.state === RunState.SUCCEEDED,
        "the ordinary Pi turn after withdrawing the last input", 25_000);
      const requests = fixture.providerRequests.map(request => JSON.stringify(request.body["messages"]));
      expect(requests.filter(messages => messages.includes(nextText))).toHaveLength(1);
      expect(requests.some(messages => messages.includes(withdrawnText) || messages.includes(otherText))).toBe(false);

      expect((await ownerMutation(pauseQueueMutation(await control(), "Paused by user"))).state).toBe(OperationState.SUCCEEDED);
      const manual = await enqueue("Withdraw this manually paused input.");
      await withdraw(manual.queueItemId);
      expect(await control()).toMatchObject({ dispatchState: QueueDispatchState.PAUSED, pauseReason: "Paused by user", queuedItemCount: 0n });
    } finally {
      releaseFirst();
    }
  });

  it("binds a native Pi image turn and its usage to the original Run after a fresh timeline read", { timeout: 60_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ providerSupportsImages: true });
    const paired = await fixture.pair("Pi image turn owner");
    const created = await submit(paired.clients.operation, paired.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    }));
    const sessionId = sessionIdFrom(created);
    const generation = (await paired.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const pixels = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"
    );
    const pixel = await fixture.application.artifacts.ingestBytes(pixels, { fileName: "pixel.png", mimeType: "image/png" });
    const prompt = "Reply to the image fixture.";
    const send = sendInputMutation(sessionId, generation, prompt);
    if (send.payload.case !== "sendInput") throw new Error("The image fixture has no Send mutation.");
    send.payload.value.input!.parts.push(create(InputPartSchema, { content: { case: "image", value: { blob: {
      blobId: pixel.id, fileName: "pixel.png", mediaType: pixel.mimeType, byteSize: BigInt(pixel.byteLength),
      sha256Hex: pixel.sha256, disposition: BlobDisposition.ATTACHMENT
    } } } }));
    const operation = await submit(paired.clients.operation, paired.connectionId, send);
    const runId = queueRunIdFrom(operation);
    const reconnected = fixture.clients(paired.authKey);
    await waitForRealSystem(() => reconnected.run.getRun({ runId }), response => response.run?.state === RunState.SUCCEEDED,
      "the installed Pi image turn to settle", 30_000);
    expect(fixture.providerRequests).toHaveLength(1);
    const request = JSON.stringify(fixture.providerRequests[0]?.body);
    expect(request).toContain(prompt);
    expect(request).toContain(`data:image/png;base64,${pixels.toString("base64")}`);
    const { events } = await reconnected.session.listSessionTimeline({ sessionId });
    const assistant = events.filter(event => event.payload?.kind.case === "messageCompleted"
      && event.payload.kind.value.role === MessageRole.ASSISTANT);
    expect(assistant).toHaveLength(1);
    const [completion] = assistant;
    expect(completion?.identity).toMatchObject({ runId, operationId: operation.operationId });
    const message = completion?.payload?.kind;
    if (message?.case !== "messageCompleted") throw new Error("No durable assistant completion was returned.");
    expect(message.value.turnUsage).toMatchObject({ completionEventId: completion?.eventId,
      messageId: message.value.messageId, usage: { totalTokens: 10n } });
    const usage = (await reconnected.run.getRun({ runId })).run?.usage;
    expect(usage?.completionEventId).toBe(completion?.eventId);
    expect(usage?.usage?.totalTokens).toBe(10n);
  });

  it("continues an empty published Pi reply on the same task and preserves the original Run receipts", { timeout: 90_000 }, async () => {
    const prompt = "Read the current state and finish this request.";
    fixture = await RealPiSystemFixture.start({ providerResponder: ({ requestNumber }) =>
      ({ kind: "text", text: requestNumber === 1 ? "" : "Finished on the same native task." }) });
    const { clients, connectionId, authKey } = await fixture.pair("Pi silent-stop owner");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const before = (await clients.session.getSession({ sessionId })).session!.nativeBinding!;
    const nativeSessionId = fixture.application.store.getSession(sessionId).descriptor.binding.nativeSessionId;
    expect(nativeSessionId).toBeTruthy();
    const source = queueItemFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, before.runtimeGeneration, prompt)));
    const host = fixture.application.sessionHost;
    const successor = await waitForRealSystem(async () => host.readAutomaticRunContinuation(sessionId, source.runId).child,
      item => item !== undefined, "a service-owned continuation of the empty native reply", 30_000);
    expect(successor!.body).toMatchObject({ text: "继续", disposition: "prompt", files: [], images: [], mentions: [],
      automaticContinuation: { sourceRunId: source.runId, attempt: 1, maximumAttempts: 2, sessionTotal: 1 } });
    const joined = fixture.clients(authKey);
    const receipt = () => ({ run: fixture!.application.store.getRun(successor!.runId).descriptor.state,
      queue: fixture!.application.store.getQueueItem(successor!.id).state, requests: fixture!.providerRequests.length,
      error: fixture!.application.store.getRun(successor!.runId).descriptor.error?.code,
      paused: fixture!.application.store.getQueueControl(sessionId).paused });
    const { run } = await waitForRealSystem(() => joined.run.getRun({ runId: successor!.runId }),
      result => result.run?.endedAt !== undefined || result.run?.state === RunState.DISPATCH_UNKNOWN,
      "the native reply to the continuation", 30_000).catch((cause: unknown) => { throw new Error(JSON.stringify(receipt()), { cause }); });
    expect(run?.state, JSON.stringify(receipt())).toBe(RunState.SUCCEEDED);
    expect(run?.usage?.usage?.totalTokens).toBe(10n);
    expect((await joined.run.getRun({ runId: source.runId })).run).toMatchObject({ state: RunState.SUCCEEDED, usage: { usage: { totalTokens: 10n } } });
    expect((await joined.session.getSession({ sessionId })).session?.nativeBinding?.opaqueReference).toBe(before.opaqueReference);
    expect(fixture.application.store.getSession(sessionId).descriptor.binding.nativeSessionId).toBe(nativeSessionId);
    expect(fixture.providerRequests).toHaveLength(2);
    const messages = fixture.providerRequests[1]!.body["messages"] as Array<{ role: string; content: unknown }>;
    expect(messages.filter(message => message.role === "user" && JSON.stringify(message.content).includes(prompt))).toHaveLength(1);
    expect(JSON.stringify(messages.at(-1)?.content)).toContain("继续");
    const { events } = await joined.session.listSessionTimeline({ sessionId });
    expect(events.some(event => event.identity?.runId === successor!.runId && event.payload?.kind.case === "messageCompleted"
      && event.payload.kind.value.blocks.some(block => block.content.case === "text" && block.content.value === "Finished on the same native task."))).toBe(true);
    expect(fixture.application.store.listQueueItems({ sessionId })).toHaveLength(2);
  });

  it.each(["owner stop", "new user input", "disabled"] as const)("yields an empty published Pi reply to %s", { timeout: 90_000 }, async action => {
    fixture = await RealPiSystemFixture.start({ providerResponder: ({ requestNumber }) =>
      ({ kind: "text", text: requestNumber === 1 ? "" : "Handled the new input." }) });
    const { clients, connectionId } = await fixture.pair("Pi silent-stop owner");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    if (action === "disabled") await writeFile(join(fixture.application.config.dataDirectory, "silent-stop-auto-resume-settings.json"), '{"enabled":false}');
    const generation = (await clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const send = async (text: string) => queueItemFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, text)));
    const source = await send("Finish the original task.");
    const store = fixture.application.store;
    await waitForRealSystem(async () => store.listEvents({ sessionId }).some(event => event.runId === source.runId
      && event.payload.type === "done" && event.metadata?.fields["nativeReply"] === "empty"), Boolean, "the native empty reply", 30_000);
    if (action === "owner stop") expect((await submit(clients.operation, connectionId, abortRunMutation(source.runId))).state).toBe(OperationState.SUCCEEDED);
    const next = action === "new user input" ? await send("Take this new instruction instead.") : undefined;
    const settled = await waitForRealSystem(() => clients.run.getRun({ runId: source.runId }), result => result.run?.endedAt !== undefined,
      "the source to settle after its owner decision", 25_000);
    expect(settled.run?.state).toBe(action === "owner stop" ? RunState.ABORTED : RunState.SUCCEEDED);
    if (next) await waitForRealSystem(() => clients.run.getRun({ runId: next.runId }), result => result.run?.state === RunState.SUCCEEDED,
      "the new user input on its own Run", 25_000);
    expect(fixture.application.sessionHost.readAutomaticRunContinuation(sessionId, source.runId)).toEqual({ pending: false });
    expect(store.listQueueItems({ sessionId }).map(item => item.runId)).toEqual(next ? [source.runId, next.runId] : [source.runId]);
    expect(fixture.providerRequests).toHaveLength(next ? 2 : 1);
    expect(fixture.providerRequests.some(request => JSON.stringify(request.body["messages"]).includes('"继续"'))).toBe(false);
  });

  it("retains a truncated native Pi reply and its usage on the failed original Run", { timeout: 90_000 }, async () => {
    const partial = "This is the unfinished native reply";
    fixture = await RealPiSystemFixture.start({ providerResponder: () => ({ kind: "text", text: partial, outputLimited: true }) });
    const { clients, connectionId, authKey } = await fixture.pair("Pi output limit owner");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const generation = (await clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const sent = await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, "Return the whole answer."));
    const runId = queueRunIdFrom(sent);
    const reconnected = fixture.clients(authKey);
    const { run } = await waitForRealSystem(() => reconnected.run.getRun({ runId }),
      result => result.run?.state === RunState.FAILED || result.run?.state === RunState.SUCCEEDED, "the native output limit", 30_000);
    expect(run).toMatchObject({ runId, sourceQueueItemId: queueItemFrom(sent).queueItemId, state: RunState.FAILED,
      error: { code: "OUTPUT_LIMIT", retryable: false, nativeSessionImpact: StateImpact.MAY_HAVE_CHANGED },
      attempts: [{ runId, state: AttemptState.FAILED }], usage: { usage: { totalTokens: 10n } } });
    const { events } = await reconnected.session.listSessionTimeline({ sessionId });
    const completion = events.find(event => event.identity?.runId === runId && event.payload?.kind.case === "messageCompleted"
      && event.payload.kind.value.role === MessageRole.ASSISTANT);
    expect(completion?.identity).toMatchObject({ operationId: sent.operationId, attemptId: run?.attempts[0]?.attemptId });
    expect(completion?.eventId).toBe(run?.usage?.completionEventId);
    expect(completion?.payload?.kind.value).toMatchObject({ blocks: [{ content: { case: "text", value: partial } }],
      turnUsage: { completionEventId: completion?.eventId, usage: { totalTokens: 10n } } });
    expect(fixture.providerRequests).toHaveLength(1);
    expect(fixture.application.store.listQueueItems({ sessionId }).map(item => item.runId)).toEqual([runId]);
  });

  it("labels the next native Pi charge as an estimate when the custom API only returns token counts", { timeout: 120_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ providerUsage: { promptTokens: 1_000, completionTokens: 1_000 } });
    const { clients, connectionId, authKey } = await fixture.pair("Pi local model cost owner");
    const providers = fixture.application.providers!, credentials = fixture.application.credentials!;
    const endpoint = providers.get("pi", REAL_PI_PROVIDER_ID).provider.baseUrl!;
    const providerId = "user-priced-pi", modelId = "user-price-reference", credentialReferenceId = "cred_pi_price_fixture";
    const ticket = credentials.createUploadTicket({ kind: "api_key", connectionId });
    credentials.upload(ticket.credentialUploadTicketId, "test-only-pi-price-key", connectionId);
    const storedKey = await submit(clients.operation, connectionId, create(OperationMutationSchema, { payload: { case: "commitCredential", value: {
      credentialUploadTicketId: ticket.credentialUploadTicketId, credentialReferenceId, displayName: "Local fixture key", kind: CredentialKind.API_KEY
    } } }));
    expect(storedKey.state).toBe(OperationState.SUCCEEDED);
    const provider = create(ProviderConfigurationSchema, { providerId, kind: ProviderKind.API_KEY, enabled: true, displayName: "Custom fixture Provider",
      version: { revision: { value: 0n } }, runtimes: [{ backendId: "pi", endpoint, credentialOrigin: new URL(endpoint).origin,
        apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, credentialReferenceId, apiKeyEnvironment: "JOKO_PI_PRICE_FIXTURE_KEY",
        authHeader: true, models: [{ modelId, displayName: "Locally priced model", contextWindowTokens: 32_000n, maximumOutputTokens: 4_096n,
          inputCostMicrosPerMillion: 10_000_000n, outputCostMicrosPerMillion: 20_000_000n }] }] });
    const configured = await submit(clients.operation, connectionId, create(OperationMutationSchema, { payload: { case: "upsertProvider", value: { provider } } }));
    expect(configured.state).toBe(OperationState.SUCCEEDED);
    expect(providers.get("pi", providerId).provider.models.find(model => model.id === modelId)?.cost)
      .toMatchObject({ input: 10, output: 20 });
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId, modelId
    })));
    const generation = (await clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
    const send = async (prompt: string) => {
      const operation = await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, prompt));
      const runId = queueRunIdFrom(operation);
      const settled = await waitForRealSystem(() => clients.run.getRun({ runId }), reply => reply.run?.state === RunState.SUCCEEDED && reply.run.usage?.usage !== undefined,
        `the ${prompt} Pi usage to settle`, 30_000);
      return { runId, usage: settled.run!.usage! };
    };
    expect((await send("original pricing baseline")).usage).toMatchObject({ usage: { costMicros: 30_000n, totalTokens: 2_000n }, estimated: true });
    const second = await send("next priced turn");
    expect(second.usage).toMatchObject({ usage: { inputTokens: 1_000n, outputTokens: 1_000n, totalTokens: 2_000n,
      costMicros: 30_000n, currencyCode: "USD" }, estimated: true, costComplete: true });
    expect(fixture.providerRequests.filter(request => request.body["model"] === modelId)).toHaveLength(2);

    const reconnected = fixture.clients(authKey);
    const { events } = await reconnected.session.listSessionTimeline({ sessionId });
    const completion = events.find(event => event.eventId === second.usage.completionEventId);
    expect(completion?.identity?.runId).toBe(second.runId);
    expect(completion?.payload?.kind).toMatchObject({ case: "messageCompleted", value: {
      messageId: second.usage.messageId,
      turnUsage: { messageId: second.usage.messageId, completionEventId: second.usage.completionEventId,
        estimated: true, usage: { costMicros: 30_000n } }
    } });
    const ledger = await reconnected.backend.getUsageReport({ group: UsageReportGroup.MODEL, backendId: "pi", providerId, modelId, sessionId });
    expect(ledger.summary).toMatchObject({ estimated: true, usage: { costMicros: 60_000n, totalTokens: 4_000n } });
  });

  it.each([false, true])("summarizes a native background result within the original Run unless new input is queued (%s)",
    { timeout: 120_000 }, async (newerInput) => {
      const original = "Delegate the background-delivery fixture and summarize the result.", followUp = "Handle the newer user input.", childInput = "Use the isolated child marker.";
      const childResult = "Isolated child observation 5419", summary = "Summary includes the child's observation.", launched = "Background work has started.";
      const callId = "deliver-original-background-child";
      let releaseChild!: () => void;
      const childGate = new Promise<void>(resolve => { releaseChild = resolve; });
      let childRequested = false, parentRequests = 0, summaryRequests = 0;
      try {
        fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: async ({ request }) => {
          const messages = JSON.stringify(request.body["messages"] ?? []);
          if (messages.includes(followUp)) return { kind: "text", text: "Processed the newer user input." };
          if (messages.includes(original)) {
            parentRequests += 1;
            if (messages.includes(childResult)) {
              summaryRequests += 1;
              return { kind: "text", text: summary };
            }
            if (parentRequests === 1) return { kind: "tool", name: "subagent", callId, arguments: {
              agent: "scout", task: childInput, context: "fresh", background: true, timeoutSeconds: 45
            } };
            return { kind: "text", text: launched };
          }
          if (messages.includes(childInput)) {
            childRequested = true;
            await childGate;
            return { kind: "text", text: childResult };
          }
          return { kind: "text", text: "Ready." };
        } });
        const { clients, connectionId } = await fixture.pair("Pi background delivery owner");
        const trust = await submit(clients.operation, connectionId, create(OperationMutationSchema, {
          payload: { case: "setWorkspaceTrust", value: create(SetWorkspaceTrustMutationSchema, {
            workspaceId: "workspace-real-pi", trusted: true
          }) }
        }));
        expect(trust.state).toBe(OperationState.SUCCEEDED);
        const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
          backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
        })));
        const generation = (await clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
        const send = async (text: string) => queueRunIdFrom(await submit(clients.operation, connectionId,
          sendInputMutation(sessionId, generation, text)));
        const originalRunId = await send(original);
        const store = fixture.application.store;
        const waitForRun = (runId: string) => waitForRealSystem(() => clients.run.getRun({ runId }),
          reply => reply.run?.state === RunState.SUCCEEDED, "the real Pi Run to complete", 30_000);
        const assistantTexts = (runId: string) => store.listEvents({ sessionId })
          .flatMap(event => event.runId === runId && event.payload.type === "message_complete" && event.payload.role === "assistant"
            ? event.payload.blocks.flatMap(block => block.kind === "text" ? [block.text] : []) : []);
        await waitForRealSystem(async () => {
          const permission = store.listInteractions({ sessionId, runId: originalRunId, status: "open" })[0];
          if (permission !== undefined) {
            expect(permission.payload).toMatchObject({ kind: "permission", toolName: "subagent" });
            const approved = await submit(clients.operation, connectionId, resolvePermissionMutation({
              connectionId, interactionId: permission.id, generation: BigInt(permission.generation)
            }), `pi-delivery-approve-${permission.id}`);
            expect(approved.state, approved.error?.message).toBe(OperationState.SUCCEEDED);
          }
          const events = store.listEvents({ sessionId }).filter(event => event.runId === originalRunId);
          const tool = events.find(event => event.payload.type === "tool_result" && event.payload.callId === callId)?.payload;
          if (tool?.type === "tool_result") expect(tool.isError, tool.output.slice(0, 400)).toBe(false);
          return childRequested && assistantTexts(originalRunId).includes(launched);
        }, ready => ready, "the native child request and the parent's initial reply", 30_000).catch((error: unknown) => {
          const run = store.getRun(originalRunId).descriptor;
          throw new Error(`Pi delivery Run ${run.state}, parent requests ${parentRequests}, child requested ${childRequested}.`, { cause: error });
        });
        expect((await clients.run.getRun({ runId: originalRunId })).run?.state).toBe(RunState.RUNNING);

        if (newerInput) {
          const nextRunId = await send(followUp);
          await waitForRun(originalRunId);
          await waitForRun(nextRunId);
          expect(assistantTexts(nextRunId)).toContain("Processed the newer user input.");
          releaseChild();
          await waitForRealSystem(async () => fixture!.application.store.listEvents({ sessionId }).some(event =>
            event.payload.type === "subagent_run" && event.payload.run.state === "completed"), value => value,
          "the retained native child to finish", 30_000);
          expect(assistantTexts(originalRunId)).not.toContain(summary);
          expect(summaryRequests).toBe(0);
        } else {
          releaseChild();
          await waitForRun(originalRunId);
          expect(assistantTexts(originalRunId)).toContain(summary);
          expect(summaryRequests).toBe(1);
          expect(store.listRuns({ sessionId }).map(run => run.descriptor.id)).toEqual([originalRunId]);
          expect(store.listQueueItems({ sessionId }).map(item => item.runId)).toEqual([originalRunId]);
          const acceptedUsers = (events: readonly ProtoEvent[]) => events.flatMap(({ payload }) => {
            const kind = payload?.kind;
            return kind?.case === "messageStarted" && kind.value.role === MessageRole.USER ? [kind.value] : [];
          });
          const userMessages = await waitForRealSystem(async () => {
            const { events, nextBeforeCursor } = await clients.session.listSessionTimeline({ sessionId, limit: 500 });
            expect(nextBeforeCursor, "the entire short fixture timeline fits on one page").toBeUndefined();
            return acceptedUsers(events);
          }, messages => messages.length > 0, "the original Pi input to appear in the settled timeline", 10_000).catch(error => {
            const visible = new Set(store.listEvents({ sessionId, activeNativeTimeline: true }).map(event => event.id));
            const storedUsers = store.listEvents({ sessionId, messageCompleteOnly: true, includeTombstoned: true }).flatMap(event => {
              const payload = event.payload;
              return payload.type === "message_complete" && payload.role === "user" ? [{
                hasAcceptedInput: payload.acceptedInput !== undefined, nativeIdentity: payload.nativeHistory?.identity,
                originalRun: event.runId === originalRunId, namespace: event.metadata?.namespace, visible: visible.has(event.id)
              }] : [];
            });
            throw new Error(`The original Pi input is missing from the settled timeline. Stored user events: ${JSON.stringify(storedUsers)}.`, { cause: error });
          });
          expect(userMessages).toEqual([expect.objectContaining({ turnId: originalRunId, userInputAccepted: true,
            userInput: expect.objectContaining({ parts: [expect.objectContaining({ content: { case: "text", value: original } })] }) })]);
          const { snapshot } = await clients.event.getSnapshot({ scope: create(SnapshotScopeSchema, {
            kind: { case: "session", value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 200 }) }
          }) });
          expect(acceptedUsers(snapshot?.timeline ?? [])).toEqual(userMessages);
        }
      } finally { releaseChild(); }
    });

  it("forks a durable Pi user node off the active branch without moving the source leaf", { timeout: 120_000 }, async () => {
    fixture = await RealPiSystemFixture.start();
    const owner = await fixture.pair("Pi native tree owner");
    const { clients, connectionId } = owner;
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const store = fixture.application.store, original = store.getSession(sessionId).descriptor.binding;
    const generation = BigInt(original.generation);
    const send = async (text: string) => {
      const input = await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, text));
      const runId = queueRunIdFrom(input);
      await waitForRealSystem(() => clients.run.getRun({ runId }), response => response.run?.state === RunState.SUCCEEDED,
        `the Pi turn ${text} to settle`, 30_000);
    };
    await send("Parent round kept by the branch.");
    const parent = store.findCompletedSessionAssistantOrigin(sessionId)!;
    expect(parent.nativeEntryId).toBeTruthy();
    await send("Selected question on the inactive branch.");
    const selected = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })!;
    const event = store.findEvent(selected.eventId);
    if (event?.payload.type !== "message_complete" || event.payload.role !== "user" || !event.payload.nativeHistory?.identity?.entryId) {
      throw new Error("The selected Pi question has no exact durable native identity.");
    }
    const entryId = event.payload.nativeHistory.identity.entryId;
    const navigation = await submit(clients.operation, connectionId, navigateMutation(sessionId,
      create(NativeNavigationTargetSchema, { kind: { case: "nativeEntryId", value: parent.nativeEntryId } }), generation));
    expect(navigation.state, navigation.error?.message).toBe(OperationState.SUCCEEDED);
    await send("New question on the active branch.");
    const before = (await clients.session.getNativeSessionTree({ sessionId })).tree!;
    expect(before.flatNodes.map(node => node.entryId)).toContain(entryId);
    expect(before.activeEntryId).not.toBe(entryId);
    await expect(clients.session.listSessionTimeline({ sessionId, aroundEventId: selected.eventId })).rejects.toMatchObject({ code: Code.NotFound });
    expect(store.findPiTreeForkMessageOrigin(sessionId, entryId, selected.eventId)).toEqual(selected);

    const operationId = randomUUID();
    const mutation = create(OperationMutationSchema, { payload: { case: "forkSession", value: {
      sourceSessionId: sessionId, nativeEntryId: entryId, newDisplayName: "Selected inactive Pi branch"
    } } });
    const operation = await submit(clients.operation, connectionId, mutation, operationId);
    expect(operation.state, operation.error?.message).toBe(OperationState.SUCCEEDED);
    const childId = sessionIdFrom(operation);
    const child = store.getSession(childId).descriptor;
    expect(child.binding.opaqueRef).not.toBe(original.opaqueRef);
    expect(child.derivationOrigin).toEqual({ kind: "fork", sourceSessionId: sessionId,
      sourceMessageId: selected.messageId, sourceEventId: selected.eventId });
    const inherited = (await clients.session.getNativeSessionTree({ sessionId: childId })).tree!.flatNodes.map(node => node.entryId);
    expect(inherited).toContain(parent.nativeEntryId);
    expect(inherited).not.toContain(entryId);
    expect(inherited).not.toContain(before.activeEntryId);
    expect(store.getSession(sessionId).descriptor.binding).toEqual(original);
    expect((await clients.session.getNativeSessionTree({ sessionId })).tree?.activeEntryId).toBe(before.activeEntryId);
    await expect(clients.session.listSessionTimeline({ sessionId, aroundEventId: selected.eventId })).rejects.toMatchObject({ code: Code.NotFound });
    expect(sessionIdFrom(await submit(clients.operation, connectionId, mutation, operationId))).toBe(childId);
    expect((await clients.session.listSessions({ targetId: "workspace-real-pi" })).sessions.map(item => item.sessionId).sort())
      .toEqual([sessionId, childId].sort());
  });

  it.skipIf(process.platform !== "linux")("creates a valid same-byte Bash Artifact after explicit deletion and retains its native history across cold restart", { timeout: 120_000 }, async () => {
    let callId = "bash-output-A";
    const providerResponder: RealPiProviderResponder = ({ request }) => {
      const messages = request.body["messages"] as readonly { readonly role: string }[];
      return messages.at(-1)?.role === "tool" ? { kind: "text", text: "Bash output received." }
        : { kind: "tool", name: "bash", callId, arguments: { command: "printf '%070000d' 0" } };
    };
    const options = { enableInternalServer: true, providerResponder };
    fixture = await RealPiSystemFixture.start(options);
    const target = fixture.application.store.getTarget("workspace-real-pi");
    fixture.application.store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const paired = await fixture.pair("Pi complete Bash output owner");
    let clients = paired.clients;
    const sessionId = sessionIdFrom(await submit(clients.operation, paired.connectionId, createSessionMutation({
      backendId: "pi", targetId: target.descriptor.id, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      effortId: "off", permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const expectedBytes = Buffer.from("0".repeat(70_000));
    const expectedSha256 = createHash("sha256").update(expectedBytes).digest("hex");
    const turn = async (nextCall: string) => {
      callId = nextCall;
      const generation = BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation);
      const accepted = await submit(clients.operation, paired.connectionId, sendInputMutation(sessionId, generation, `Run ${nextCall}.`));
      expect(accepted.state).toBe(OperationState.SUCCEEDED);
      const runId = queueRunIdFrom(accepted);
      const result = await waitForRealSystem(() => clients.run.getRun({ runId }),
        response => response.run?.state === RunState.SUCCEEDED || response.run?.state === RunState.FAILED,
        "the published Pi Bash turn to settle", 30_000);
      expect(result.run, JSON.stringify(result.run?.error)).toMatchObject({ state: RunState.SUCCEEDED });
      const event = fixture!.application.store.listEvents({ sessionId, activeNativeTimeline: true }).find(event =>
        event.payload.type === "tool_result" && event.payload.callId === nextCall && event.payload.nativeHistory !== undefined);
      if (event?.payload.type !== "tool_result" || event.payload.artifact === undefined) {
        throw new Error("The settled native Bash occurrence has no complete output Artifact.");
      }
      expect(event.payload).toMatchObject({ name: "bash", isError: false });
      expect(event.payload.artifact).toMatchObject({ sha256: expectedSha256, byteLength: expectedBytes.byteLength, mimeType: "text/plain" });
      return { event, artifact: event.payload.artifact };
    };
    const download = async (blob: BlobRef) => {
      const { ticket } = await clients.artifact.getBlobDownloadTicket({ blobId: blob.id });
      if (ticket === undefined) throw new Error("The new Bash output has no download ticket.");
      const response = await fetch(`${fixture!.baseUrl}${ticket.relativeEndpoint}`, { headers: { authorization: `Bearer ${paired.authKey}` } });
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(expectedBytes);
    };
    const first = await turn("bash-output-A");
    await download(first.artifact);
    const other = sessionIdFrom(await submit(clients.operation, paired.connectionId,
      createSessionMutation({ backendId: "pi", targetId: target.descriptor.id, displayName: "Separate task",
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off" })));
    const phone = await fixture.pair("Mobile Generated catalog reader");
    const { mobileNetwork } = await import(new URL("../../mobile/src/network.ts", import.meta.url).href);
    const node = (await fixture.anonymous.connection.getServerInfo({})).server;
    if (!node) throw new Error("The Generated catalog has no node identity.");
    const credential = { profileId: "generated-catalog-mobile", displayName: "Mobile Generated catalog reader",
      origin: fixture.baseUrl, serverId: node.serverId,
      authKey: phone.authKey, connectionId: phone.connectionId, deviceId: phone.deviceId };
    const readGenerated = () => mobileNetwork.listSessionArtifacts(credential, sessionId);
    const originalCatalog = await readGenerated();
    expect(originalCatalog.artifacts.map((artifact: { artifactId: string }) => artifact.artifactId)).toEqual([first.artifact.id]);
    const beforeRename = (await clients.artifact.listArtifacts({ sessionId })).revision!.value;
    expect((await submit(clients.operation, paired.connectionId, renameMutation(other, "Renamed from the other client"))).state).toBe(OperationState.SUCCEEDED);
    expect((await clients.artifact.listArtifacts({ sessionId })).revision!.value).toBeGreaterThan(beforeRename);
    expect(await readGenerated()).toEqual(originalCatalog);
    await expect(submit(clients.operation, paired.connectionId, create(OperationMutationSchema, {
      payload: { case: "deleteArtifact", value: { artifactId: "no-such-output" } }
    }))).rejects.toMatchObject({ code: Code.NotFound });
    await download(first.artifact);
    const deleteId = randomUUID(), deletion = create(OperationMutationSchema, {
      payload: { case: "deleteArtifact", value: { artifactId: first.artifact.id } }
    });
    const deleted = await submit(clients.operation, paired.connectionId, deletion, deleteId);
    expect(deleted.state).toBe(OperationState.SUCCEEDED);
    expect(await submit(clients.operation, paired.connectionId, deletion, deleteId)).toEqual(deleted);
    expect(fixture.application.store.findArtifact(first.artifact.id)).toBeUndefined();
    expect(fixture.application.store.findArtifact(first.artifact.id, true)?.blob).toEqual(first.artifact);
    await expect(clients.artifact.getBlobDownloadTicket({ blobId: first.artifact.id })).rejects.toMatchObject({ code: Code.NotFound });
    const emptyCatalog = await readGenerated();
    expect(emptyCatalog.artifacts).toEqual([]);
    expect(emptyCatalog.revision).not.toBe(originalCatalog.revision);
    const second = await turn("bash-output-B");
    expect(second.artifact.id).not.toBe(first.artifact.id);
    await download(second.artifact);
    expect(fixture.application.store.findEvent(first.event.id)?.payload).toEqual(first.event.payload);
    expect(fixture.application.store.findArtifact(first.artifact.id)).toBeUndefined();
    expect(fixture.application.store.getArtifact(second.artifact.id)).toMatchObject({ sessionId, metadata: {} });
    const assertVisibleOutputs = async () => {
      const { artifacts } = await clients.artifact.listArtifacts({ sessionId });
      const diagnostics = {
        outputs: artifacts.map(artifact => {
          const stored = fixture!.application.store.getArtifact(artifact.artifactId);
          return { blob: stored.blob, runId: stored.runId, metadata: stored.metadata };
        }),
        nativeResults: fixture!.application.store.listEvents({ sessionId, activeNativeTimeline: true })
          .filter(event => event.payload.type === "tool_result")
          .map(event => event.payload.type === "tool_result" ? {
            eventId: event.id, callId: event.payload.callId, artifact: event.payload.artifact,
            nativeHistory: event.payload.nativeHistory
          } : undefined)
      };
      expect(artifacts.map(artifact => artifact.artifactId), JSON.stringify(diagnostics)).toEqual([second.artifact.id]);
    };
    await assertVisibleOutputs();
    const binding = fixture.application.store.getSession(sessionId).descriptor.binding.opaqueRef;
    const rootDirectory = fixture.rootDirectory;
    await fixture.close({ removeRoot: false });
    try {
      fixture = await RealPiSystemFixture.start({ ...options, rootDirectory });
      clients = fixture.clients(paired.authKey);
      const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
      const resumed = await submit(clients.operation, paired.connectionId, create(OperationMutationSchema, {
        preconditions: [{ entity: { kind: EntityKind.SESSION, id: sessionId }, expectedGeneration: generation }],
        payload: { case: "resumeSession", value: { sessionId } }
      }));
      expect(resumed, JSON.stringify(resumed.error)).toMatchObject({ state: OperationState.SUCCEEDED });
      expect(fixture.application.store.getSession(sessionId).descriptor.binding.opaqueRef).toBe(binding);
      expect(fixture.application.store.findEvent(first.event.id)?.payload).toEqual(first.event.payload);
      expect(fixture.application.store.findEvent(second.event.id)?.payload).toEqual(second.event.payload);
      await assertVisibleOutputs();
      await expect(clients.artifact.getBlobDownloadTicket({ blobId: first.artifact.id })).rejects.toMatchObject({ code: Code.NotFound });
      await download(second.artifact);
      const third = await turn("bash-output-C");
      expect(third.artifact.id).not.toBe(first.artifact.id);
      await download(third.artifact);
      expect(fixture.application.store.findArtifact(first.artifact.id)).toBeUndefined();
      expect(fixture.application.store.findArtifact(first.artifact.id, true)?.blob).toEqual(first.artifact);
      expect(fixture.application.store.findEvent(first.event.id)?.payload).toEqual(first.event.payload);
    } finally {
      await fixture.close({ removeRoot: true });
      await rm(rootDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it("preserves omitted, explicit and null Schedule patches through the published Pi tool bridge", { timeout: 60_000 }, async () => {
    let reply: RealPiProviderReply = { kind: "text", text: "No pending Schedule tool call." };
    let inspect = true;
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: ({ request }) => {
      const messages = request.body["messages"] as readonly { readonly role: string }[];
      if (inspect) {
        const tools = (request.body["tools"] as { function: { name: string; description: string; parameters: object } }[]).map(row => row.function);
        const lookup = tools.find(tool => tool.name === "joko_load_tool");
        expect(lookup?.description).toContain("schedule_create");
        expect(tools.some(tool => tool.name === "schedule_update")).toBe(false);
        const create = tools.find(tool => tool.name === "schedule_create");
        if (messages.at(-1)?.role !== "tool") {
          expect(create).toBeUndefined();
          return { kind: "tool", name: "joko_load_tool", arguments: { name: "schedule_create" } };
        }
        expect(JSON.stringify(create?.parameters)).toContain("useWorktree");
        inspect = false;
        return reply;
      }
      return messages.at(-1)?.role === "tool" ? { kind: "text", text: "Schedule tool result received." } : reply;
    } });
    const { store } = fixture.application;
    const targetId = "workspace-real-pi";
    const target = store.getTarget(targetId);
    store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const { clients, connectionId } = await fixture.pair("Schedule tool owner");
    const newTask = async () => sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const sessionId = await newTask();
    const otherSessionId = await newTask();
    const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const callTool = async (name: string, args: Readonly<Record<string, unknown>>) => {
      reply = { kind: "tool", name, arguments: args };
      const accepted = await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, `Apply the next ${name} patch.`));
      expect(accepted.state).toBe(OperationState.SUCCEEDED);
      const runId = queueRunIdFrom(accepted);
      const { run } = await waitForRealSystem(() => clients.run.getRun({ runId }),
        value => value.run?.state === RunState.SUCCEEDED || value.run?.state === RunState.FAILED,
        `${name} to settle`, 15_000);
      expect(run?.state).toBe(RunState.SUCCEEDED);
      expect(store.listEvents({ sessionId }).filter(event => event.runId === runId).map(event => event.payload))
        .toContainEqual(expect.objectContaining({ type: "tool_result", name, isError: false }));
    };

    await callTool("schedule_create", { name: "Bound interval", prompt: "Scheduled work", intervalMs: 3_600_000,
      targetSessionId: sessionId, enabled: false });
    expect(inspect).toBe(false);
    expect(fixture.providerRequests).toHaveLength(3);
    const { catalog } = await clients.tool.getRuntimeToolCatalog({ sessionId });
    const createScheduleTool = catalog?.tools.find(tool => tool.name === "schedule_create");
    expect(createScheduleTool?.inputSchema?.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldPath: "dedicatedSession.useWorktree" })
    ]));
    const [schedule] = store.listSchedules();
    expect(schedule).toMatchObject({ targetId, kind: "interval", expression: "3600000", sessionMode: "bound", sessionId });
    const id = schedule!.id;

    await callTool("schedule_update", { id, name: "Renamed interval" });
    expect(store.getSchedule(id)).toMatchObject({ name: "Renamed interval", kind: "interval", expression: "3600000",
      sessionMode: "bound", sessionId });

    await callTool("schedule_update", { id, intervalMs: 7_200_000, targetSessionId: otherSessionId });
    expect(store.getSchedule(id)).toMatchObject({ kind: "interval", expression: "7200000", sessionMode: "bound", sessionId: otherSessionId });

    await callTool("schedule_update", { id, intervalMs: null, cronExpr: "0 9 * * *", targetSessionId: null });
    const updated = store.getSchedule(id);
    expect(updated).toMatchObject({ kind: "cron", expression: "0 9 * * *", sessionMode: "fresh" });
    expect(updated.sessionId).toBeUndefined();

    const git = (...args: string[]) => execFileSync("git", ["-C", fixture!.workspaceDirectory, ...args], { encoding: "utf8" }).trim();
    git("init", "--initial-branch=main");
    git("add", "README.md");
    git("-c", "user.name=Schedule fixture", "-c", "user.email=schedule@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Original workspace");
    const before = fixture.providerRequests.length;
    await callTool("schedule_create", { name: "Separate workspace", manual: true, prompt: "Run the dedicated task",
      dedicatedSession: { workingDir: fixture.workspaceDirectory, useWorktree: true, baseRef: "main" } });
    const dedicated = store.listSchedules().find(row => row.name === "Separate workspace");
    expect(dedicated?.sessionMode).toBe("bound");
    const task = store.getSession(dedicated!.sessionId!).descriptor;
    expect(task).toMatchObject({ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      worktree: { state: "active", sourceRef: "main" } });
    expect(task.id).not.toBe(sessionId);
    expect(execFileSync("git", ["-C", task.worktree!.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(git("rev-parse", "main"));
    expect(store.listRuns({ sessionId: task.id })).toHaveLength(0);
    expect(fixture.providerRequests.length - before).toBe(2); // Only the calling task's tool request and answer.
    reply = { kind: "text", text: "Dedicated task completed" };
    expect((await submit(clients.operation, connectionId, triggerScheduleMutation(dedicated!.id))).state).toBe(OperationState.SUCCEEDED);
    const [occurrence] = store.listScheduleRuns(dedicated!.id);
    const completed = await waitForRealSystem(async () => store.getRun(occurrence!.runId).descriptor,
      run => run.endedAt !== undefined, "the first dedicated schedule run", 15_000);
    expect(completed).toMatchObject({ sessionId: task.id, state: "completed" });
  });

  it("lets a published Pi Schedule finish after pausing or deleting itself", { timeout: 90_000 }, async () => {
    let releasePause!: () => void;
    const pauseGate = new Promise<void>(resolve => { releasePause = resolve; });
    let toolName = "schedule_pause";
    let scheduleId = "";
    const acknowledgement = "The original Schedule run finished its report.";
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, providerResponder: async ({ request }) => {
      const messages = request.body["messages"] as readonly { readonly role: string }[];
      if (messages.at(-1)?.role === "tool") return { kind: "text", text: acknowledgement };
      if (toolName === "schedule_pause") await pauseGate;
      return { kind: "tool", name: toolName, arguments: { id: scheduleId } };
    } });
    try {
      const { store } = fixture.application;
      const backendId = "pi", targetId = "workspace-real-pi";
      const target = store.getTarget(targetId);
      store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
      const { clients, connectionId } = await fixture.pair("Self-stopping Schedule owner");
      const mutate = (mutation: Parameters<typeof submit>[2]) => submit(clients.operation, connectionId, mutation);
      const sessionId = sessionIdFrom(await mutate(createSessionMutation({ backendId, targetId,
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS })));
      const createSchedule = async (text: string) => scheduleIdFrom(await mutate(createManualScheduleMutation({ backendId, targetId, sessionId, text,
        execution: { permissionMode: PermissionMode.BYPASS_PERMISSIONS } })));
      const trigger = async () => expect((await mutate(triggerScheduleMutation(scheduleId))).state).toBe(OperationState.SUCCEEDED);
      const finish = async (runId: string) => {
        const run = await waitForRealSystem(async () => store.getRun(runId).descriptor,
          value => value.endedAt !== undefined, "the invoking Schedule to finish", 20_000);
        expect(run.state).toBe("completed");
        const events = store.listEvents({ sessionId }).filter(event => event.runId === runId);
        expect(events.map(event => event.payload)).toContainEqual(expect.objectContaining({ type: "tool_result", name: toolName, isError: false }));
        expect(events.map(event => event.payload)).toContainEqual(expect.objectContaining({
          type: "message_complete", role: "assistant", blocks: expect.arrayContaining([expect.objectContaining({ text: acknowledgement })])
        }));
      };

      scheduleId = await createSchedule("Pause this Schedule and finish the report.");
      await trigger();
      const [first] = store.listScheduleRuns(scheduleId);
      await waitForRealSystem(async () => store.getRun(first!.runId).descriptor.state,
        value => value === "running", "the original scheduled turn", 15_000);
      await trigger();
      const queued = store.listScheduleRuns(scheduleId).find(run => run.runId !== first!.runId);
      expect(store.findQueueItemByRunId(sessionId, queued!.runId)?.state).toBe("accepted");
      releasePause();
      await finish(first!.runId);
      expect(store.getSchedule(scheduleId).enabled).toBe(false);
      expect(store.findQueueItemByRunId(sessionId, queued!.runId)?.state).toBe("cancelled");

      toolName = "schedule_delete";
      scheduleId = await createSchedule("Delete this Schedule and finish the report.");
      await trigger();
      const deleting = store.listRuns({ sessionId, source: "schedule" }).find(run =>
        run.descriptor.id !== first!.runId && run.descriptor.id !== queued!.runId);
      await finish(deleting!.descriptor.id);
      expect(store.findSchedule(scheduleId)).toBeUndefined();
    } finally { releasePause(); }
  });

  it("pairs, creates, sends, settles, and projects public plus Pi-native context", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({ holdProviderResponses: true });
    const endpointPublicKey = fixture.application.linkspanIdentity!.publicKey;
    // The production fixture exposes the same identity over its original HTTP
    // API and its attached encrypted ingress. Other fixture clients stay raw.
    expect((await fixture.anonymous.connection.getServerInfo({})).server?.endpointPublicKey).toBe(endpointPublicKey);
    const pinned = createE2eClients(fixture.baseUrl, undefined, 10_000, endpointPublicKey);
    expect((await pinned.connection.getServerInfo({})).server?.endpointPublicKey).toBe(endpointPublicKey);
    const paired = await fixture.pair();

    const backends = await paired.clients.backend.listBackends({});
    const pi = backends.backends.find((backend) => backend.backendId === "pi");
    expect(pi).toMatchObject({
      backendId: "pi",
      health: BackendHealth.HEALTHY,
      installationState: InstallationState.INSTALLED
    });
    expect(pi?.version).toMatch(/^\d+\.\d+\.\d+(?:[-+].*)?$/u);
    const gemini = (await paired.clients.backend.getProvider({ backendId: "pi", providerId: "gemini" })).provider;
    expect(gemini).toMatchObject({
      providerId: "gemini", displayName: "Google Gemini", supportsLogin: false,
      credentialSurfaces: [{ surfaceId: "image-generation", configured: false }]
    });
    expect(gemini?.credentialSurfaces[0]?.models.map(model => model.modelId)).toEqual([
      "gemini/gemini-3-pro-image", "gemini/gemini-3.1-flash-image"
    ]);
    expect(fixture.application.store.getBackend("pi").descriptor.models.some(model => model.providerId === "gemini")).toBe(false);

    const ownerScope = create(SnapshotScopeSchema, {
      kind: { case: "owner", value: create(OwnerSnapshotScopeSchema, {}) }
    });
    const owner = await paired.clients.event.getSnapshot({ scope: ownerScope });
    expect(owner.snapshot?.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: "workspace-real-pi", backendId: "pi" })
    ]));
    expect(owner.snapshot?.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: expect.objectContaining({ providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }),
        available: true
      })
    ]));

    const created = await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Real Pi system turn",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    );
    expect(created.state).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(created);
    const sessionAfterCreate = await paired.clients.session.getSession({ sessionId });
    expect(sessionAfterCreate.session).toMatchObject({
      sessionId,
      backendId: "pi",
      targetId: "workspace-real-pi",
      state: SessionState.IDLE,
      model: {
        model: { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID },
        effortId: "off",
        fastMode: false
      }
    });

    const sessionScope = create(SnapshotScopeSchema, {
      kind: {
        case: "session",
        value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 })
      }
    });
    const beforeDisconnect = await paired.clients.event.getSnapshot({ scope: sessionScope });
    const disconnect = new AbortController();
    const disconnectedIterator = paired.clients.event.streamEvents(
      { scope: sessionScope, afterCursor: beforeDisconnect.snapshot!.resumeCursor },
      { signal: disconnect.signal }
    )[Symbol.asyncIterator]();
    const firstInFlightEvent = disconnectedIterator.next();
    const prompt = "Reply through the real Pi runtime and do not call tools.";
    const enqueued = await submit(
      paired.clients.operation,
      paired.connectionId,
      sendInputMutation(sessionId, BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation), prompt)
    );
    expect(enqueued.state).toBe(OperationState.SUCCEEDED);
    const runId = queueRunIdFrom(enqueued);
    await firstInFlightEvent;
    await waitForRealSystem(
      async () => fixture!.providerRequests.length,
      (count) => count === 1,
      "local Provider request before UI disconnect",
      30_000
    );
    disconnect.abort();
    await disconnectedIterator.return?.();

    // This is a distinct Connect transport using the same durable Device
    // authorization. Replacing the UI stream must not transfer or abort the
    // Run that Orchestrator already owns.
    const reconnected = fixture.clients(paired.authKey);
    expect([
      RunState.ACCEPTED,
      RunState.QUEUED,
      RunState.DISPATCHING,
      RunState.RUNNING,
      RunState.WAITING,
      RunState.RETRYING
    ]).toContain((await reconnected.run.getRun({ runId })).run?.state);
    fixture.releaseProviderResponses();
    const settled = await waitForRealSystem(
      () => reconnected.run.getRun({ runId }),
      (response) => response.run?.state === RunState.SUCCEEDED,
      "real Pi Run to settle after UI reconnect",
      30_000
    );
    expect(settled.run?.endedAt).toBeDefined();
    expect(fixture.providerRequests).toHaveLength(1);
    expect(fixture.providerRequests[0]).toMatchObject({
      method: "POST",
      url: "/v1/chat/completions",
      body: { model: REAL_PI_MODEL_ID }
    });
    expect(JSON.stringify(fixture.providerRequests[0]?.body)).toContain(prompt);

    // The Web reducer is not a public workspace package API. This exercises
    // its authoritative input instead: binary protobuf Snapshot/Event shapes
    // from the production Connect endpoint, including the durable timeline.
    const projected = await reconnected.event.getSnapshot({ scope: sessionScope });
    const snapshot = projected.snapshot;
    expect(snapshot?.sessions[0]).toMatchObject({ sessionId, state: SessionState.IDLE });
    expect(snapshot?.sessions[0]?.context).toMatchObject({
      usedTokens: 10n,
      contextWindowTokens: 16_384n,
      cumulativeUsage: {
        inputTokens: 7n,
        outputTokens: 3n,
        totalTokens: 10n
      }
    });
    expect(snapshot?.runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId, state: RunState.SUCCEEDED })
    ]));
    const timelineCases = snapshot?.timeline.map((event) => event.payload?.kind.case) ?? [];
    expect(timelineCases).toEqual(expect.arrayContaining([
      "messageCompleted",
      "contextUsageChanged",
      "runDone"
    ]));
    const durablePiSession = snapshot?.pi?.sessions.find((session) => session.productSessionId === sessionId);
    expect(durablePiSession).toMatchObject({
      productSessionId: sessionId,
      messagesComplete: true,
      entriesComplete: true
    });
    expect(durablePiSession?.messages.map((message) => message.role)).toEqual(expect.arrayContaining([
      PiMessageRole.USER,
      PiMessageRole.ASSISTANT
    ]));
    const durablePiText = durablePiSession?.messages.flatMap((message) => message.parts)
      .map((part) => part.content.case === "text" ? part.content.value : "")
      .join("\n") ?? "";
    expect(durablePiText).toContain(prompt);
    expect(durablePiText).toContain(REAL_PI_RESPONSE_TEXT);

    const [nativeState, nativeMessages, nativeEntries, statistics] = await Promise.all([
      reconnected.pi.getPiSessionState({ sessionId }),
      reconnected.pi.listPiMessages({ sessionId }),
      reconnected.pi.listPiEntries({ sessionId }),
      reconnected.session.getSessionStatistics({ sessionId })
    ]);
    expect(nativeState.state).toMatchObject({
      streaming: false,
      messageCount: 3n,
      pendingMessageCount: 0n,
      model: { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }
    });
    expect(nativeMessages.messages.map(message => [message.role, message.parts.length])).toEqual([
      [PiMessageRole.CUSTOM, 0], [PiMessageRole.USER, 1], [PiMessageRole.ASSISTANT, 1]
    ]);
    expect(nativeEntries.entries.filter(entry => entry.payload.case === "message" && entry.payload.value.role === PiMessageRole.CUSTOM))
      .toMatchObject([{ payload: { value: { parts: [] } } }]);
    const typedMessageText = nativeMessages.messages.flatMap((message) => message.parts)
      .map((part) => part.content.case === "text" ? part.content.value : "")
      .join("\n");
    expect(nativeEntries.entries.length).toBeGreaterThanOrEqual(2);
    expect(nativeEntries.activeLeafId).not.toBe("");
    // The direct latest-Pi get_entries authority must retain any native shape
    // that is not yet recognized instead of dropping it.
    const retainedEntryText = nativeEntries.entries
      .map((entry) => entry.payload.case === "custom" ? entry.payload.value.textPreview : "")
      .join("\n");
    expect(`${typedMessageText}\n${retainedEntryText}`).toContain(prompt);
    expect(`${typedMessageText}\n${retainedEntryText}`).toContain(REAL_PI_RESPONSE_TEXT);
    expect(statistics.statistics).toMatchObject({ sessionId });
    expect(statistics.statistics?.messageCount).toBeGreaterThanOrEqual(2n);
    expect(statistics.statistics?.turnCount).toBeGreaterThanOrEqual(1n);
    expect(statistics.statistics?.usage).toMatchObject({
      inputTokens: 7n,
      outputTokens: 3n,
      cacheReadTokens: 0n,
      cacheWriteTokens: 0n,
      totalTokens: 10n
    });
    expect(statistics.statistics?.context).toMatchObject({
      usedTokens: 10n,
      contextWindowTokens: 16_384n,
      reservedTokens: 16_374n,
      cumulativeUsage: {
        inputTokens: 7n,
        outputTokens: 3n,
        totalTokens: 10n
      }
    });

    const source = fixture.application.store.listEvents({ sessionId, activeNativeTimeline: true }).map((event) => event.payload)
      .find((payload) => payload.type === "message_complete" && payload.role === "assistant");
    if (source?.type !== "message_complete") throw new Error("The settled Pi turn has no assistant message.");
    expect(source.usage?.pricingContext).toMatchObject({ inputTokens: 7 });
    const exportPackage = async (expectedFidelity: PortableSessionFidelity) => {
      const { artifact, fidelity } = await reconnected.portableSession.exportPortableSession({ sessionId });
      if (artifact === undefined) throw new Error("The exported Pi task has no package.");
      expect(fidelity).toBe(expectedFidelity);
      const { ticket } = await reconnected.artifact.getBlobDownloadTicket({ blobId: artifact.blobId });
      if (ticket === undefined) throw new Error("The exported Pi task has no download ticket.");
      const downloaded = await fetch(`${fixture!.baseUrl}${ticket.relativeEndpoint}`, { headers: { authorization: `Bearer ${paired.authKey}` } });
      expect(downloaded.status).toBe(200);
      return preparePortableSessionImport(new Uint8Array(await downloaded.arrayBuffer()));
    };
    const restored = await exportPackage(PortableSessionFidelity.FULL);
    expect(restored.projection.messages.find(message => message.role === "assistant")?.usage).toEqual(source.usage);
    expect(restored.nativeSession?.bytes.byteLength).toBeGreaterThan(0);

    const store = fixture.application.store;
    expect(store.getTarget("workspace-real-pi").descriptor.trusted).toBe(false);
    const originalBinding = store.getSession(sessionId).descriptor.binding;
    await expect(fixture.anonymous.portableSession.exportPortableSession({ sessionId })).rejects.toMatchObject({ code: Code.Unauthenticated });
    const archive = await submit(reconnected.operation, paired.connectionId, archiveMutation(sessionId, true));
    expect(archive.state).toBe(OperationState.SUCCEEDED);
    const archived = store.getSession(sessionId).descriptor;
    expect(archived.archived).toBe(true);
    expect(archived.binding).toEqual(originalBinding);
    const archivedExport = await exportPackage(PortableSessionFidelity.FULL);
    if (archivedExport.nativeSession === undefined) throw new Error("The archived Pi package lacks its native transcript.");
    expect(Buffer.from(archivedExport.nativeSession.bytes).equals(await readFile(archived.binding.opaqueRef))).toBe(true);
    expect(archivedExport.projection.messages).toEqual(restored.projection.messages);
    expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: true, binding: archived.binding });

    const restore = await submit(reconnected.operation, paired.connectionId, archiveMutation(sessionId, false));
    expect(restore.state).toBe(OperationState.SUCCEEDED);
    const active = store.getSession(sessionId).descriptor;
    expect(active.archived).toBe(false);
    const nativePath = active.binding.opaqueRef;
    const retainedNative = `${nativePath}.retained-for-export-test`;
    await rename(nativePath, retainedNative);
    try {
      const degraded = await exportPackage(PortableSessionFidelity.PRODUCT_ONLY);
      expect(degraded.nativeSession).toBeUndefined();
      expect(degraded.projection.messages).toEqual(restored.projection.messages);
      expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, binding: active.binding });
      await expect(readFile(nativePath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(fixture.providerRequests).toHaveLength(1);
    } finally {
      await rename(retainedNative, nativePath);
    }
    const emptyId = sessionIdFrom(await submit(reconnected.operation, paired.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const empty = store.getSession(emptyId).descriptor;
    const emptyPath = empty.binding.opaqueRef;
    const emptyRetainedPath = `${emptyPath}.retained-for-export-test`;
    const movedEmpty = await rename(emptyPath, emptyRetainedPath).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    try {
      await expect(reconnected.portableSession.exportPortableSession({ sessionId: emptyId })).rejects.toMatchObject({
        code: Code.FailedPrecondition, rawMessage: "This task has no native transcript or conversation messages to export."
      });
      expect(store.getSession(emptyId).descriptor.binding).toEqual(empty.binding);
    } finally {
      if (movedEmpty) await rename(emptyRetainedPath, emptyPath);
    }
  });

  it("continues an isolated external Pi transcript and hands off a readable transcript the native loader rejects", { timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-real-pi-import-"));
    fixture = await RealPiSystemFixture.start({ rootDirectory: root, workspaceTrusted: true,
      agentImportSources: { home: root, environment: {} } });
    const upstream = join(root, ".pi", "agent", "sessions");
    await mkdir(upstream, { recursive: true });
    const timestamp = new Date().toISOString();
    const matrix = [
      { id: "original-native", text: "The original native transcript discusses basalt.", mode: "native", dialogue: false, invalidRow: "" },
      { id: "original-dialogue", text: "The original dialogue discusses granite.", mode: "native", dialogue: true, invalidRow: "" },
      { id: "original-relocated", text: "The original relocated transcript discusses pumice.", mode: "native", dialogue: false, invalidRow: "" },
      { id: "original-fallback", text: "The original fallback transcript discusses quartz.", mode: "handoff", dialogue: false, invalidRow: "invalid JSON\n" }
    ] as const;
    const upstreamBytes = new Map<string, string>();
    const markdown = "# AGENTS.md instructions\n\nCompare the release notes.";
    for (const example of matrix) {
      const cwd = example.dialogue ? join(root, "Documents", "Codex", "2026-03-01", "chat")
        : example.id === "original-relocated" ? join(root, "missing-project") : fixture.workspaceDirectory;
      const bytes = [JSON.stringify({ type: "session", version: 3, id: example.id, timestamp, cwd }),
        JSON.stringify({ type: "message", id: "original-user", parentId: null, timestamp,
          message: { role: "user", content: example.text, timestamp: Date.parse(timestamp) } }),
        JSON.stringify({ type: "message", id: "markdown-user", parentId: "original-user", timestamp,
          message: { role: "user", content: markdown, timestamp: Date.parse(timestamp) } })].join("\n") + "\n" + example.invalidRow;
      upstreamBytes.set(example.id, bytes);
      await writeFile(join(upstream, `${example.id}.jsonl`), bytes);
    }
    const { clients, connectionId } = await fixture.pair("External history owner", DeviceKind.WEB);
    const keys = matrix.map(example => `pi:${example.id}`);
    const scan = await clients.externalSessionImport.scanExternalSessions({ source: "pi", includeHidden: true, force: true });
    expect(scan.candidates.map(item => item.key).sort()).toEqual([...keys].sort());
    const started = (await clients.externalSessionImport.startExternalSessionImport({ requestId: randomUUID(), keys })).job!;
    const { job } = await waitForRealSystem(() => clients.externalSessionImport.getExternalSessionImportJob({ requestId: started.requestId }),
      result => result.job?.status === "done", "the original external import batch", 25_000);
    const store = fixture.application.store;
    const bindings = () => store.listSessions({ includeArchived: true }).map(row => row.descriptor.binding);
    expect(bindings()).toHaveLength(matrix.length);
    expect(fixture.providerRequests).toHaveLength(0);
    for (const example of matrix) {
      let item = job!.items.find(row => row.key === `pi:${example.id}`)!;
      const sessionId = item.sessionId;
      if (!sessionId) throw new Error("The imported Pi history returned no task ID.");
      if (example.id === "original-relocated") {
        expect(item).toMatchObject({ status: "action", mode: "handoff", issue: "missing-dir" });
        const relocation = { sessionId, requestId: randomUUID(), workingDir: fixture.workspaceDirectory };
        const receipt = await clients.externalSessionImport.relocateExternalImportedSession(relocation);
        expect(await clients.externalSessionImport.relocateExternalImportedSession(relocation)).toEqual(receipt);
        const updated = await clients.externalSessionImport.getExternalSessionImportJob({ requestId: started.requestId });
        item = updated.job!.items.find(row => row.sessionId === sessionId)!;
        expect(store.getSession(sessionId).descriptor.binding.generation).toBe(2);
      }
      expect(item).toMatchObject({ status: "ready", mode: example.mode, messagesWritten: 2 });
      const { binding, targetId } = store.getSession(sessionId).descriptor;
      const target = store.getTarget(targetId).descriptor;
      if (example.dialogue) {
        expect(target).toMatchObject({ managed: true, trusted: true });
        expect(target.workspaceRoot).toBe(await realpath(join(fixture.application.config.dataDirectory, "managed-workspaces", targetId)));
      } else {
        expect(await realpath(target.workspaceRoot)).toBe(await realpath(fixture.workspaceDirectory));
      }
      if (example.mode === "native") {
        expect(binding.nativeSessionId).toBeTruthy();
        expect(binding.nativeSessionId).not.toBe(example.id);
        expect(binding.opaqueRef).not.toBe(join(upstream, `${example.id}.jsonl`));
        const copy = await readFile(binding.opaqueRef, "utf8");
        expect(copy).toContain(example.text);
        expect(JSON.parse(copy.split("\n")[0]!)).toMatchObject({ id: binding.nativeSessionId, cwd: await realpath(target.workspaceRoot) });
        expect(copy.split("\n").slice(1)).toEqual(upstreamBytes.get(example.id)!.split("\n").slice(1));
      } else {
        expect(item.issue).toBe("native-unloadable");
        expect(binding.opaqueRef).toBe(`import:${sessionId}`);
      }
      const runId = queueRunIdFrom(await submit(clients.operation, connectionId,
        sendInputMutation(sessionId, BigInt(binding.generation), `Continue the ${example.mode} history.`)));
      await waitForRealSystem(() => clients.run.getRun({ runId }), reply => reply.run?.state === RunState.SUCCEEDED,
        `the first real Pi turn from ${example.mode} history`, 30_000);
      const body = JSON.stringify(fixture.providerRequests.at(-1)?.body);
      expect(body).toContain(example.text);
      for (const other of matrix) if (other !== example) expect(body).not.toContain(other.text);
      expect(body).toContain("Compare the release notes.");
      expect(body.includes("Session handoff · internal context")).toBe(example.mode === "handoff");
      const timeline = await clients.session.listSessionTimeline({ sessionId });
      const markers = timeline.events.flatMap(event => event.payload?.kind.case === "externalHistoryImportBoundary"
        ? [event.payload.kind.value] : []);
      expect(markers).toMatchObject([{ finished: false }, { finished: true, nativeSession: example.mode === "native" }]);
      const originalRows = timeline.events.filter(event => event.payload?.kind.case === "messageStarted"
        && event.payload.kind.value.userInput?.parts.some(part => part.content.case === "text" && part.content.value === example.text));
      expect(originalRows).toHaveLength(1);
      expect(timeline.events.filter(event => event.payload?.kind.case === "messageStarted"
        && event.payload.kind.value.userInput?.parts.some(part => part.content.case === "text" && part.content.value === markdown))).toHaveLength(1);
      expect(await readFile(join(upstream, `${example.id}.jsonl`), "utf8")).toBe(upstreamBytes.get(example.id));
    }
    expect(fixture.providerRequests).toHaveLength(matrix.length);
    expect(bindings()).toHaveLength(matrix.length);
  });

  it("asks before replacing the same Pi transcript in a separately encrypted package", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start();
    const { artifacts, store, sessionHost } = fixture.application;
    const workspaceDirectory = fixture.workspaceDirectory;
    const paired = await fixture.pair();
    const client = paired.clients.portableSession;
    const targetId = "workspace-real-pi";
    const anotherTargetId = "workspace-second-pi";
    await sessionHost.registerTarget({ ...store.getTarget(targetId).descriptor, id: anotherTargetId });
    const password = "portable e2e package password";
    const timestamp = new Date().toISOString();
    const messageTimestamp = Date.parse(timestamp);
    const upload = async (nativeSessionId: string) => {
      const bytes = Buffer.from([
        JSON.stringify({ type: "session", version: 3, id: nativeSessionId, timestamp, cwd: workspaceDirectory }),
        JSON.stringify({ type: "message", id: "user-one", parentId: null, timestamp,
          message: { role: "user", content: "Frozen Pi history", timestamp: messageTimestamp } }),
        JSON.stringify({ type: "message", id: "user-abandoned", parentId: null, timestamp,
          message: { role: "user", content: "Rewound Pi history", timestamp: messageTimestamp } })
      ].join("\n") + "\n");
      const nativeBindingFingerprint = createHash("sha256").update(nativeSessionId).digest("hex");
      const encoded = await buildPortableSessionExport({
        applicationVersion: "0.1.0", exportedAt: timestamp, title: "Encrypted Pi history", workspaceKind: "project",
        backendCapability: "native-portable-session-v1", password,
        nativeSession: { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), nativeSessionId },
        nativeBindingFingerprint, nativeActiveEntryId: "user-one",
        events: [{ emittedAt: messageTimestamp, payload: { type: "message_complete", role: "user",
          blocks: [{ kind: "text", text: "Product copy of the selected Pi history" }],
          nativeHistory: { identity: { entryId: "user-one" } } },
          metadata: { namespace: "pi.native_history", fields: { [NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]: nativeBindingFingerprint } } }],
        readBlob: blob => artifacts.readBlob(blob)
      });
      const file = await artifacts.ingestBytes(encoded.bytes, { mimeType: "application/vnd.joko.session", fileName: "encrypted.jshare" });
      return create(BlobRefSchema, {
        blobId: file.id, sha256Hex: file.sha256, byteSize: BigInt(file.byteLength),
        mediaType: file.mimeType, fileName: file.fileName ?? ""
      });
    };
    const prepare = async (file: Awaited<ReturnType<typeof upload>>) => {
      const { draft } = await client.inspectPortableSessionImport({ package: file });
      expect(draft).toMatchObject({ encrypted: true, passwordRequired: true });
      const unlocked = await client.unlockPortableSessionImport({ draftId: draft!.draftId, password });
      expect(unlocked.draft?.preview).toMatchObject({ fidelity: PortableSessionFidelity.FULL, nativeHistory: true });
      return draft!.draftId;
    };
    const commit = (draftId: string, overwrite: boolean, destination = targetId, operationId: string = randomUUID()) =>
      client.commitPortableSessionImport({ operationId, draftId, targetId: destination, permissionMode: PermissionMode.ASK, overwrite });

    const firstPackage = await upload("frozen-history");
    const secondPackage = await upload("frozen-history");
    expect(secondPackage.sha256Hex).not.toBe(firstPackage.sha256Hex);
    const first = await commit(await prepare(firstPackage), false);
    if (first.result === undefined) throw new Error("First Pi package returned no import result.");
    const firstId = first.result.sessionId;
    expect(first.result, first.result.activationError?.message).toMatchObject({
      replacedSessionIds: [], fidelity: PortableSessionFidelity.FULL, status: PortableSessionImportStatus.READY
    });
    expect(store.getSession(firstId).descriptor.binding.nativeSessionId).not.toBe("frozen-history");
    const timeline = await paired.clients.session.listSessionTimeline({ sessionId: firstId });
    const visibleMessages = timeline.events.flatMap(event => event.payload?.kind.case === "messageStarted" ? [event.payload.kind.value] : []);
    expect(visibleMessages).toMatchObject([{
      role: MessageRole.USER, nativeIdentity: { entryId: "user-one" },
      userInput: { parts: [{ content: { case: "text", value: "Product copy of the selected Pi history" } }] }
    }]);

    const secondDraftId = await prepare(secondPackage);
    const refusedOperation = randomUUID();
    await expect(commit(secondDraftId, false, targetId, refusedOperation)).rejects.toMatchObject({ code: Code.AlreadyExists });
    expect(store.getOperation(refusedOperation)).toMatchObject({
      status: "failed", error: { code: "PORTABLE_SESSION_IMPORT_CONFLICT", stateMayHaveChanged: false }
    });
    expect(store.findPortableReplacementCleanup(refusedOperation)).toBeUndefined();
    expect(store.listSessions({ targetId, includeArchived: true }).map(session => session.descriptor.id)).toEqual([firstId]);

    const otherTarget = await commit(await prepare(secondPackage), false, anotherTargetId);
    expect(otherTarget.result).toMatchObject({ replacedSessionIds: [] });
    expect(store.getSession(otherTarget.result!.sessionId).descriptor.targetId).toBe(anotherTargetId);
    const distinct = await commit(await prepare(await upload("different-native-history")), false);
    expect(distinct.result).toMatchObject({ replacedSessionIds: [] });

    const replaceOperation = randomUUID();
    const replaced = await commit(secondDraftId, true, targetId, replaceOperation);
    expect(replaced.result?.replacedSessionIds).toEqual([firstId]);
    expect(store.getSession(firstId).descriptor.deletedAt).toEqual(expect.any(Number));
    expect(store.getSession(distinct.result!.sessionId).descriptor.deletedAt).toBeUndefined();
    expect((await commit(secondDraftId, true, targetId, replaceOperation)).result?.sessionId).toBe(replaced.result!.sessionId);
  });

  it("reclaims an overwritten imported Pi task's aged native images while preserving live references", { timeout: 90_000 }, async () => {
    let elapsedStorageTime = 0;
    const retentionMs = 72 * 60 * 60 * 1_000;
    const pixels = [
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGAAAAAHAALpEtlMAAAAAElFTkSuQmCC", "base64"),
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYmAAAAAKAANQonMOAAAAAElFTkSuQmCC", "base64")
    ];
    const seedText = "Prepare the original portable task.";
    let requestedImage = "";
    let imageToolSent = false;
    fixture = await RealPiSystemFixture.start({
      artifactClock: () => Date.now() + elapsedStorageTime,
      enableInternalServer: true,
      providerSupportsImages: true,
      providerResponder: () => {
        if (requestedImage === "") return { kind: "text", text: "The original portable task is ready." };
        if (imageToolSent) return { kind: "text", text: "Pi read the test image." };
        imageToolSent = true;
        return { kind: "tool", name: "read", arguments: { path: requestedImage } };
      }
    });
    const { artifacts, store } = fixture.application;
    const { clients, connectionId, authKey } = await fixture.pair("Pi replacement storage owner");
    const targetId = "workspace-real-pi";
    const target = store.getTarget(targetId);
    store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const mutate = (mutation: Parameters<typeof submit>[2]) => submit(clients.operation, connectionId, mutation);
    const seedSessionId = sessionIdFrom(await mutate(createSessionMutation({
      backendId: "pi", targetId, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const seedGeneration = BigInt(store.getSession(seedSessionId).descriptor.binding.generation);
    const seedRunId = queueRunIdFrom(await mutate(sendInputMutation(seedSessionId, seedGeneration, seedText)));
    await waitForRealSystem(() => clients.run.getRun({ runId: seedRunId }),
      ({ run }) => run?.state === RunState.SUCCEEDED, "the published Pi export seed", 15_000);
    const exported = await clients.portableSession.exportPortableSession({ sessionId: seedSessionId });
    expect(exported).toMatchObject({ fidelity: PortableSessionFidelity.FULL, mediaCount: 0n });
    const bundle = exported.artifact;
    if (bundle === undefined) throw new Error("The exported Pi seed has no package.");
    const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const toWireBlob = (blob: BlobRef) =>
      create(BlobRefSchema, {
        blobId: blob.id, sha256Hex: blob.sha256, byteSize: BigInt(blob.byteLength),
        mediaType: blob.mimeType, fileName: blob.fileName ?? ""
      });
    const importTask = async (overwrite: boolean) => {
      const { draft } = await clients.portableSession.inspectPortableSessionImport({ package: bundle });
      if (draft === undefined) throw new Error("The media-free Pi package has no draft.");
      const { result } = await clients.portableSession.commitPortableSessionImport({
        operationId: randomUUID(), draftId: draft.draftId, targetId, overwrite, permissionMode: PermissionMode.ASK,
        model: create(ModelSelectionSchema, { model: { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID } })
      });
      if (result === undefined) throw new Error("The media-free Pi package has no import receipt.");
      expect(result, `Pi import activation: ${result.activationError?.code ?? "ready"}`)
        .toMatchObject({ mediaCount: 0n, status: PortableSessionImportStatus.READY });
      return result;
    };
    const original = await importTask(false);
    const generation = BigInt(store.getSession(original.sessionId).descriptor.binding.generation);
    const oldImages = [];
    for (const [index, bytes] of pixels.entries()) {
      requestedImage = `pixel-${index}.png`;
      imageToolSent = false;
      await writeFile(join(fixture.workspaceDirectory, requestedImage), bytes);
      const operation = await mutate(sendInputMutation(original.sessionId, generation, `Read ${requestedImage}.`));
      expect(operation.state).toBe(OperationState.SUCCEEDED);
      const runId = queueRunIdFrom(operation);
      const readRun = async () => {
        const permission = store.listInteractions({ sessionId: original.sessionId, runId, status: "open" })[0];
        if (permission !== undefined) {
          expect(permission.payload).toMatchObject({ kind: "permission", toolName: "read" });
          const approved = await submit(clients.operation, connectionId, resolvePermissionMutation({
            connectionId, interactionId: permission.id, generation: BigInt(permission.generation)
          }), `pi-image-read-${permission.id}`);
          expect(approved.state).toBe(OperationState.SUCCEEDED);
        }
        return clients.run.getRun({ runId });
      };
      const { run } = await waitForRealSystem(readRun,
        ({ run }) => run?.state === RunState.SUCCEEDED || run?.state === RunState.FAILED || run?.state === RunState.ABORTED,
        "original Pi image tool Run", 15_000).catch((error: unknown) => {
          const state = store.getRun(runId).descriptor.state;
          const queue = store.findQueueItemByRunId(original.sessionId, runId)?.state;
          const events = store.listEvents({ sessionId: original.sessionId })
            .filter(event => event.runId === runId).slice(-24).map(event => event.payload.type);
          throw new Error(`Pi image Run ${state}, Queue ${queue}, events ${events.join(", ")}`, { cause: error });
        });
      expect(run?.state).toBe(RunState.SUCCEEDED);
      const events = store.listEvents({ sessionId: original.sessionId })
        .filter(event => event.runId === runId).map(event => event.payload);
      const output = events.find(payload => payload.type === "tool_result" && payload.name === "read");
      expect(output).toMatchObject({ isError: false, parts: expect.arrayContaining([expect.objectContaining({ kind: "image" })]) });
      const produced = events.find(payload => payload.type === "artifact" && payload.purpose === "backend_artifact");
      if (produced?.type !== "artifact") throw new Error("The original Pi Run has no adopted image.");
      expect(produced.artifact.sha256).toBe(hash(bytes));
      const image = store.getArtifact(produced.artifact.id);
      expect(image).toMatchObject({ sessionId: original.sessionId, metadata: {} });
      oldImages.push(image);
    }
    const [unreferenced, retained] = oldImages;
    if (unreferenced === undefined || retained === undefined) throw new Error("The Pi runs did not produce both images.");
    const replacement = await importTask(true);
    expect(replacement.replacedSessionIds).toEqual([original.sessionId]);
    expect(store.getSession(original.sessionId).descriptor.deletedAt).toEqual(expect.any(Number));
    expect((await clients.portableSession.getPortableReplacementCleanup({ importedSessionId: replacement.sessionId })).cleanup)
      .toMatchObject({ nativeState: PortableReplacementNativeState.COMPLETED, worktreeState: PortableReplacementWorktreeState.COMPLETED });
    expect((await clients.artifact.listArtifacts({ sessionId: replacement.sessionId })).artifacts).toHaveLength(0);
    const scan = async (protectedSha256: string[] = []) => {
      const response = await clients.artifact.scanArtifactStorage({ protectedSha256 });
      if (response.scan === undefined) throw new Error("Artifact storage returned no scan receipt.");
      return response.scan;
    };
    const freshStats = (await clients.artifact.getArtifactStorageStats({})).stats;
    if (freshStats === undefined) throw new Error("Artifact storage returned no statistics.");
    expect((await scan()).orphanBlobCount).toBe(0n);

    elapsedStorageTime = retentionMs + 60_000;
    const { ticket } = await clients.artifact.getBlobDownloadTicket({ blobId: unreferenced.blob.id });
    if (ticket === undefined) throw new Error("The original image has no download ticket.");
    const downloaded = await fetch(`${fixture.baseUrl}${ticket.relativeEndpoint}`, { headers: { authorization: `Bearer ${authKey}` } });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(pixels[0]!)).toBe(true);
    expect(await scan([retained.blob.sha256])).toMatchObject({ protectedReferenceCount: 1n, orphanBlobCount: 0n });

    elapsedStorageTime += retentionMs + 60_000;
    const prior = await scan();
    expect(prior.orphanBlobCount).toBe(2n);
    const nextId = replacement.sessionId;
    const hold = (await clients.queue.getQueueControl({ sessionId: nextId })).queueControl;
    if (hold === undefined) throw new Error("The replacement task has no Queue control.");
    expect((await mutate(pauseQueueMutation(hold))).state).toBe(OperationState.SUCCEEDED);
    const send = sendInputMutation(nextId, BigInt(store.getSession(nextId).descriptor.binding.generation), "Keep the original image bytes.");
    if (send.payload.case !== "sendInput" || send.payload.value.input === undefined) throw new Error("No image input to queue.");
    send.payload.value.input.parts.push(create(InputPartSchema, {
      content: { case: "image", value: { blob: toWireBlob(retained.blob) } }
    }));
    const queued = await mutate(send);
    expect(queued.state).toBe(OperationState.SUCCEEDED);
    const refused = (await clients.artifact.beginArtifactStorageCleanup({ scanToken: prior.token })).progress;
    expect(refused?.status).toBe(ArtifactStorageCleanupStatus.STORAGE_CHANGED);
    let maintenanceId: string | undefined;
    const cleaned = await waitForRealSystem(
      async () => {
        if (maintenanceId !== undefined) {
          return (await clients.artifact.getArtifactStorageCleanup({ maintenanceId })).progress;
        }
        const current = await scan();
        expect(current).toMatchObject({ orphanBlobCount: 1n, orphanBlobBytes: BigInt(unreferenced.blob.byteLength) });
        const { progress } = await clients.artifact.beginArtifactStorageCleanup({ scanToken: current.token });
        if (progress === undefined) throw new Error("Artifact cleanup returned no admission receipt.");
        // A concurrent store write can invalidate the scan before a job exists.
        if (progress.status === ArtifactStorageCleanupStatus.STORAGE_CHANGED) return undefined;
        maintenanceId = progress.maintenanceId;
        return progress;
      },
      (progress) => progress !== undefined && progress.status !== ArtifactStorageCleanupStatus.RUNNING,
      "original Pi storage cleanup receipt", 15_000
    );
    expect(cleaned).toMatchObject({
      status: ArtifactStorageCleanupStatus.COMPLETED,
      result: { expiredReferencesDeleted: 1n, blobsRemoved: 1n, freedBytes: BigInt(unreferenced.blob.byteLength) }
    });
    await expect(stat(unreferenced.storageKey)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(fixture.workspaceDirectory, "pixel-0.png"))).resolves.toMatchObject({ size: pixels[0]!.byteLength });
    await expect(clients.artifact.getArtifact({ artifactId: unreferenced.blob.id })).rejects.toMatchObject({ code: Code.NotFound });
    expect((await clients.run.getRun({ runId: queueRunIdFrom(queued) })).run?.state).toBe(RunState.QUEUED);
    expect(Buffer.from((await artifacts.readBlob(retained.blob)).data).equals(pixels[1]!)).toBe(true);
    expect((await clients.artifact.getArtifactStorageStats({})).stats).toMatchObject({
      referenceCount: freshStats.referenceCount - 1n,
      totalBytes: freshStats.totalBytes - BigInt(unreferenced.blob.byteLength)
    });
  });

  it("dispatches the short name of an installed Pi Skill and records exact durable usage", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start();
    const paired = await fixture.pair("Real Pi native Skill command E2E");
    const skillName = `runtime-proof-${randomUUID().slice(0, 8)}`;
    const instructionMarker = `NATIVE_SKILL_INSTRUCTION_${randomUUID()}`;
    const privateArgument = `private-argument-${randomUUID()}`;
    const installed = await installLocalSkill(
      fixture,
      paired,
      skillName,
      `# Native runtime proof\n\nInclude the marker ${instructionMarker} while following this Skill.`
    );
    await fixture.application.refreshPiGeneration?.();

    const created = await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Real Pi native Skill command",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    );
    expect(created.state).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(created);
    const runtimeGeneration = BigInt(
      fixture.application.store.getSession(sessionId).descriptor.binding.generation
    );
    const commands = await paired.clients.session.listRuntimeCommands({ sessionId });
    const command = commands.commands.find((candidate) => candidate.resourceId === installed.skill.skillId);
    expect(command).toMatchObject({
      name: `skill:${skillName}`,
      source: RuntimeCommandSource.SKILL,
      resourceId: installed.skill.skillId,
      loaded: true,
      sessionId
    });
    const queued = await submit(
      paired.clients.operation,
      paired.connectionId,
      sendInputMutation(sessionId, runtimeGeneration, `/${skillName} ${privateArgument}`)
    );
    expect(queued.state).toBe(OperationState.SUCCEEDED);
    const runId = queueRunIdFrom(queued);
    await waitForRealSystem(
      () => paired.clients.run.getRun({ runId }),
      (response) => response.run?.state === RunState.SUCCEEDED,
      "real Pi native Skill command Run",
      30_000
    );

    expect(fixture.providerRequests).toHaveLength(1);
    const providerBody = JSON.stringify(fixture.providerRequests[0]?.body);
    expect(providerBody).toContain(instructionMarker);
    expect(providerBody).toContain(privateArgument);

    const sessionScope = create(SnapshotScopeSchema, {
      kind: {
        case: "session",
        value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 })
      }
    });
    const projected = await waitForRealSystem(
      () => paired.clients.event.getSnapshot({ scope: sessionScope }),
      (response) => response.snapshot?.timeline.some((event) =>
        event.payload?.kind.case === "resourceUsageRecorded"
          && event.payload.kind.value.resourceId === installed.skill.skillId
          && event.payload.kind.value.source === ResourceUsageSource.NATIVE_SKILL_COMMAND
          && event.payload.kind.value.action === ResourceUsageAction.COMMAND_SUCCEEDED
      ) === true,
      "durable native Skill usage event",
      30_000
    );
    const resourceUsage = projected.snapshot?.timeline.flatMap((event) =>
      event.payload?.kind.case === "resourceUsageRecorded"
        ? [event.payload.kind.value]
        : []
    ).filter((event) => event.resourceId === installed.skill.skillId) ?? [];
    const usage = resourceUsage.filter((event) =>
      event.source === ResourceUsageSource.NATIVE_SKILL_COMMAND
    );
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      resourceId: installed.skill.skillId,
      resourceRevision: installed.skill.entityVersion?.revision,
      contentRevision: installed.skill.approvedRevision,
      runtimeGeneration,
      source: ResourceUsageSource.NATIVE_SKILL_COMMAND,
      activity: ResourceUsageActivity.STRONG_ACTIVE,
      action: ResourceUsageAction.COMMAND_SUCCEEDED
    });
    expect(usage[0]?.occurrenceId).not.toBe("");
    const serializedUsage = JSON.stringify(resourceUsage, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value
    );
    expect(serializedUsage).not.toContain(privateArgument);
    expect(serializedUsage).not.toContain("SKILL.md");
    expect(serializedUsage).not.toContain(installed.sourceDirectory);
    expect(serializedUsage).not.toContain(fixture.rootDirectory);
  });

  it("resumes the same idle Pi task with the new resource catalog after disabling a Skill", { timeout: 90_000 }, async () => {
    const running = await RealPiSystemFixture.start();
    fixture = running;
    const paired = await running.pair("Idle Pi Skill refresh");
    const { clients, connectionId } = paired;
    const { skill } = await installLocalSkill(running, paired, "idle-runtime-skill");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Keep the original native task",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const { store } = running.application;
    const before = store.getSession(sessionId).descriptor.binding;
    const backendInstance = store.getBackend("pi").descriptor.instanceGeneration;
    expect((await clients.session.listRuntimeCommands({ sessionId })).commands)
      .toContainEqual(expect.objectContaining({ resourceId: skill.skillId, loaded: true }));

    const send = async (text: string) => {
      const original = store.getSession(sessionId).descriptor.binding;
      const selection = await submit(clients.operation, connectionId, sendInputMutation(sessionId, BigInt(original.generation), text));
      const runId = queueRunIdFrom(selection);
      const { run } = await waitForRealSystem(() => clients.run.getRun({ runId }),
        result => result.run?.state === RunState.SUCCEEDED || result.run?.state === RunState.FAILED,
        "a terminal native Pi prompt after the resource change", 30_000);
      expect(run, run?.error?.message).toMatchObject({ sessionId, state: RunState.SUCCEEDED });
    };
    await send("Remember this first plain prompt in the original task.");
    const current = (await clients.skill.listSkills({ query: skill.name, page: { pageSize: 20 } }))
      .skills.find(item => item.skillId === skill.skillId);
    expect(current?.enabled).toBe(true);
    const disabled = await submit(clients.operation, connectionId, create(OperationMutationSchema, { payload: {
      case: "setSkillEnabled", value: create(SetSkillEnabledMutationSchema, { skillId: skill.skillId,
        expectedResourceRevision: current?.entityVersion?.revision, enabled: false })
    } }));
    expect(disabled).toMatchObject({ state: OperationState.SUCCEEDED, result: { payload: { case: "skill", value: { skill: { enabled: false } } } } });
    expect(store.getSession(sessionId).descriptor.binding).toEqual(before);

    await send("Send this next plain prompt through the updated runtime.");
    const after = store.getSession(sessionId).descriptor.binding;
    expect(after).toMatchObject({ opaqueRef: before.opaqueRef, nativeSessionId: before.nativeSessionId });
    expect(after.generation).toBeGreaterThan(before.generation);
    expect(store.getBackend("pi").descriptor.instanceGeneration).toBe(backendInstance);
    expect((await clients.session.listRuntimeCommands({ sessionId })).commands.some(item => item.resourceId === skill.skillId)).toBe(false);
    expect(running.providerRequests).toHaveLength(2);
    const secondRequest = JSON.stringify(running.providerRequests[1]?.body);
    expect(secondRequest).toContain("Remember this first plain prompt in the original task.");
    expect(secondRequest).toContain("Send this next plain prompt through the updated runtime.");
  });

  it("restarts the installed Pi runtime and resumes the same native Session context", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start();
    const paired = await fixture.pair("Real Pi runtime restart E2E");
    const sessionId = sessionIdFrom(await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Real Pi runtime restart",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    ));
    const firstPrompt = "Retain this exact first turn across the managed runtime restart.";
    const firstRun = await submit(
      paired.clients.operation,
      paired.connectionId,
      sendInputMutation(sessionId, BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation), firstPrompt)
    );
    await waitForRealSystem(
      () => paired.clients.run.getRun({ runId: queueRunIdFrom(firstRun) }),
      (response) => response.run?.state === RunState.SUCCEEDED,
      "first real Pi restart turn",
      30_000
    );

    expect(fixture.providerRequests).toHaveLength(1);
    const beforeRestart = await paired.clients.session.getSession({ sessionId });
    const beforeGeneration = beforeRestart.session?.version?.generation;
    if (beforeGeneration === undefined) throw new Error("Real Pi Session had no generation before runtime restart.");

    const restarted = await submit(
      paired.clients.operation,
      paired.connectionId,
      restartBackendMutation("pi")
    );
    if (restarted.state !== OperationState.SUCCEEDED) {
      throw new Error(`Real Pi runtime restart failed at generation ${beforeGeneration}: ${JSON.stringify(restarted.error)}`);
    }
    const resumed = await waitForRealSystem(
      () => paired.clients.session.getSession({ sessionId }),
      (response) => (response.session?.version?.generation ?? 0n) > beforeGeneration
        && response.session?.state === SessionState.IDLE,
      "real Pi Session generation after runtime restart",
      30_000
    );
    expect(resumed.session?.sessionId).toBe(sessionId);
    expect(fixture.providerRequests).toHaveLength(1);

    const secondPrompt = "Confirm that the retained first turn is still native context.";
    const secondRun = await submit(
      paired.clients.operation,
      paired.connectionId,
      sendInputMutation(sessionId, BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation), secondPrompt)
    );
    await waitForRealSystem(
      () => paired.clients.run.getRun({ runId: queueRunIdFrom(secondRun) }),
      (response) => response.run?.state === RunState.SUCCEEDED,
      "second real Pi restart turn",
      30_000
    );

    expect(fixture.providerRequests).toHaveLength(2);
    const resumedProviderBody = JSON.stringify(fixture.providerRequests[1]?.body);
    expect(resumedProviderBody).toContain(firstPrompt);
    expect(resumedProviderBody).toContain(REAL_PI_RESPONSE_TEXT);
    expect(resumedProviderBody).toContain(secondPrompt);
  });

  it("returns typed manual compaction outcomes once across operation replay", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({
      piSettings: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } }
    });
    const paired = await fixture.pair("Real Pi compaction E2E");
    const created = await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Real Pi compaction",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    );
    const sessionId = sessionIdFrom(created);
    const sessionScope = create(SnapshotScopeSchema, {
      kind: {
        case: "session",
        value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 })
      }
    });

    const noopOperationId = randomUUID();
    const noop = await submit(
      paired.clients.operation,
      paired.connectionId,
      compactMutation(sessionId),
      noopOperationId
    );
    expect(noop.state).toBe(OperationState.SUCCEEDED);
    expect(noop.result?.payload.case).toBe("compactSession");
    if (noop.result?.payload.case !== "compactSession") throw new Error("Orchestrator returned no typed compaction result.");
    expect(noop.result.payload.value.outcome).toBe(CompactSessionOutcome.NOOP);
    const noopTimeline = await paired.clients.event.getSnapshot({ scope: sessionScope });
    const noopEvents = compactionEvents(noopTimeline.snapshot?.timeline ?? []);
    expect(noopEvents.map((event) => event.state)).toEqual([CompactionState.STARTED, CompactionState.NO_OP]);
    expect(new Set(noopEvents.map((event) => event.compactionId))).toHaveLength(1);

    const replayedNoop = await submit(
      paired.clients.operation,
      paired.connectionId,
      compactMutation(sessionId),
      noopOperationId
    );
    expect(replayedNoop.result?.payload.case).toBe("compactSession");
    if (replayedNoop.result?.payload.case === "compactSession") {
      expect(replayedNoop.result.payload.value.outcome).toBe(CompactSessionOutcome.NOOP);
    }
    expect(compactionEvents((await paired.clients.event.getSnapshot({ scope: sessionScope })).snapshot?.timeline ?? []))
      .toHaveLength(noopEvents.length);

    for (const prompt of ["Remember the first compaction decision.", "Remember the second compaction decision."]) {
      const queued = await submit(
        paired.clients.operation,
        paired.connectionId,
        sendInputMutation(sessionId, BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation), prompt)
      );
      const runId = queueRunIdFrom(queued);
      await waitForRealSystem(
        () => paired.clients.run.getRun({ runId }),
        (response) => response.run?.state === RunState.SUCCEEDED,
        "real Pi compaction preparation turn",
        30_000
      );
    }

    const compactOperationId = randomUUID();
    const beforeCompact = await paired.clients.event.getSnapshot({ scope: sessionScope });
    if (beforeCompact.snapshot === undefined) throw new Error("Orchestrator returned no compaction baseline Snapshot.");
    const compactStreamAbort = new AbortController();
    const compactIterator = paired.clients.event.streamEvents(
      { scope: sessionScope, afterCursor: beforeCompact.snapshot.resumeCursor },
      { signal: compactStreamAbort.signal }
    )[Symbol.asyncIterator]();
    const firstCompactEvent = compactIterator.next();
    const compacted = await submit(
      paired.clients.operation,
      paired.connectionId,
      compactMutation(sessionId),
      compactOperationId
    );
    expect(compacted.state).toBe(OperationState.SUCCEEDED);
    expect(compacted.result?.payload.case).toBe("compactSession");
    if (compacted.result?.payload.case !== "compactSession") throw new Error("Orchestrator returned no typed compaction result.");
    expect(compacted.result.payload.value.outcome).toBe(CompactSessionOutcome.COMPACTED);

    const liveCompactionEvents: { readonly compactionId: string; readonly state: CompactionState }[] = [];
    const compactStreamTimer = setTimeout(() => compactStreamAbort.abort(), 30_000);
    try {
      let next = await firstCompactEvent;
      while (!next.done) {
        const event = next.value.event;
        if (event?.payload?.kind.case === "compactionChanged") {
          liveCompactionEvents.push(event.payload.kind.value);
          if ([CompactionState.COMPLETED, CompactionState.NO_OP, CompactionState.ABORTED, CompactionState.FAILED]
            .includes(event.payload.kind.value.state)) break;
        }
        next = await compactIterator.next();
      }
    } finally {
      clearTimeout(compactStreamTimer);
      compactStreamAbort.abort();
      await compactIterator.return?.();
    }
    expect(liveCompactionEvents.map((event) => event.state)).toEqual([
      CompactionState.STARTED,
      CompactionState.COMPLETED
    ]);
    expect(new Set(liveCompactionEvents.map((event) => event.compactionId))).toHaveLength(1);

    const afterCompact = compactionEvents((await paired.clients.event.getSnapshot({ scope: sessionScope })).snapshot?.timeline ?? []);
    const terminalAfterCompact = afterCompact.filter((event) => [CompactionState.NO_OP, CompactionState.COMPLETED, CompactionState.ABORTED, CompactionState.FAILED].includes(event.state));
    expect(terminalAfterCompact).toEqual([
      expect.objectContaining({ state: CompactionState.COMPLETED })
    ]);
    const nativeEntries = await paired.clients.pi.listPiEntries({ sessionId });
    expect(nativeEntries.entries.some((entry) => entry.payload.case === "compaction")).toBe(true);

    const replayedCompact = await submit(
      paired.clients.operation,
      paired.connectionId,
      compactMutation(sessionId),
      compactOperationId
    );
    expect(replayedCompact.result?.payload.case).toBe("compactSession");
    if (replayedCompact.result?.payload.case === "compactSession") {
      expect(replayedCompact.result.payload.value.outcome).toBe(CompactSessionOutcome.COMPACTED);
    }
    const eventsAfterReplay = compactionEvents((await paired.clients.event.getSnapshot({ scope: sessionScope })).snapshot?.timeline ?? []);
    expect(eventsAfterReplay).toEqual(afterCompact);
    expect(eventsAfterReplay.filter((event) =>
      [CompactionState.COMPLETED, CompactionState.NO_OP, CompactionState.ABORTED, CompactionState.FAILED].includes(event.state)
    )).toHaveLength(1);
  });

  it("projects installed-Pi threshold compaction through the production chain", { timeout: 90_000 }, async () => {
    fixture = await RealPiSystemFixture.start({
      piSettings: { compaction: { enabled: true, thresholdPercent: 50, keepRecentTokens: 1 } },
      providerUsage: { promptTokens: 10_000, completionTokens: 3 }
    });
    const paired = await fixture.pair("Real Pi threshold compaction E2E");
    const created = await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Real Pi threshold compaction",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    );
    const sessionId = sessionIdFrom(created);
    const sessionScope = create(SnapshotScopeSchema, {
      kind: {
        case: "session",
        value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 })
      }
    });

    for (const prompt of [
      "Keep this first turn available for automatic compaction.",
      "Trigger the installed Pi threshold compaction path."
    ]) {
      const queued = await submit(
        paired.clients.operation,
        paired.connectionId,
        sendInputMutation(sessionId, BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation), prompt)
      );
      const runId = queueRunIdFrom(queued);
      await waitForRealSystem(
        () => paired.clients.run.getRun({ runId }),
        (response) => response.run?.state === RunState.SUCCEEDED,
        "real Pi threshold compaction turn",
        30_000
      );
    }
    const snapshot = await waitForRealSystem(
      () => paired.clients.event.getSnapshot({ scope: sessionScope }),
      (response) => compactionEvents(response.snapshot?.timeline ?? [])
        .some((event) => event.state === CompactionState.COMPLETED && event.reason === "threshold"),
      "real Pi threshold compaction projection",
      30_000
    ).catch(async (error: unknown) => {
      const [snapshot, state, entries] = await Promise.all([
        paired.clients.event.getSnapshot({ scope: sessionScope }),
        paired.clients.pi.getPiSessionState({ sessionId }),
        paired.clients.pi.listPiEntries({ sessionId })
      ]);
      throw new Error(`Installed Pi threshold compaction was not projected: ${JSON.stringify({
        events: compactionEvents(snapshot.snapshot?.timeline ?? []).map((event) => ({
          state: event.state, reason: event.reason, automatic: event.automatic,
        })),
        state: {
          streaming: state.state?.streaming, compacting: state.state?.compacting,
          autoCompaction: state.state?.autoCompaction, messageCount: state.state?.messageCount
        },
        nativeCompactions: entries.entries.filter((entry) => entry.payload.case === "compaction").length,
        providerRequests: fixture!.providerRequests.length,
        summarizationRequests: fixture!.providerRequests.filter((request) =>
          JSON.stringify(request.body).includes("You are a context summarization assistant")).length
      }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)}`, { cause: error });
    });
    const events = compactionEvents(snapshot.snapshot?.timeline ?? [])
      .filter((event) => event.reason === "threshold");
    const eventsByCompaction = new Map<string, typeof events>();
    for (const event of events) {
      eventsByCompaction.set(event.compactionId, [...(eventsByCompaction.get(event.compactionId) ?? []), event]);
    }
    expect(eventsByCompaction.size).toBeGreaterThanOrEqual(1);
    for (const compaction of eventsByCompaction.values()) {
      expect(compaction.map((event) => event.state)).toEqual([
        CompactionState.STARTED,
        CompactionState.COMPLETED
      ]);
    }
    expect(events.every((event) => event.automatic)).toBe(true);
    expect(compactionEvents(snapshot.snapshot?.timeline ?? []).filter((event) =>
      event.state === CompactionState.COMPLETED && event.reason === "native_history")).toHaveLength(0);
    expect(fixture.providerRequests.length).toBeGreaterThanOrEqual(2);
    const nativeEntries = await paired.clients.pi.listPiEntries({ sessionId });
    expect(nativeEntries.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ payload: expect.objectContaining({ case: "compaction" }) })
    ]));
    const beforeGeneration = (await paired.clients.session.getSession({ sessionId })).session?.version?.generation;
    if (beforeGeneration === undefined) throw new Error("The threshold compaction Session has no runtime generation.");
    expect((await submit(paired.clients.operation, paired.connectionId, restartBackendMutation("pi"))).state)
      .toBe(OperationState.SUCCEEDED);
    await waitForRealSystem(() => paired.clients.session.getSession({ sessionId }),
      response => (response.session?.version?.generation ?? 0n) > beforeGeneration && response.session?.state === SessionState.IDLE,
      "threshold compaction runtime recovery", 30_000);
    const recovered = compactionEvents((await paired.clients.event.getSnapshot({ scope: sessionScope })).snapshot?.timeline ?? []);
    expect(recovered).toEqual(compactionEvents(snapshot.snapshot?.timeline ?? []));
  });

  it("stops the original installed-Pi Run while its threshold summary is still held", { timeout: 90_000 }, async () => {
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    releaseCompactionGate = releaseSummary;
    const isSummary = (body: Readonly<Record<string, unknown>>) =>
      JSON.stringify(body).includes("You are a context summarization assistant");
    fixture = await RealPiSystemFixture.start({
      piSettings: { compaction: { enabled: true, thresholdPercent: 50, keepRecentTokens: 1 } },
      providerUsage: { promptTokens: 10_000, completionTokens: 3 },
      providerResponder: async ({ request, requestNumber }) => {
        if (isSummary(request.body)) await summaryGate;
        return { kind: "text", text: `Installed Pi Stop reply ${requestNumber}` };
      }
    });
    const { clients, connectionId } = await fixture.pair("Real Pi threshold Stop owner");
    const mutate = (mutation: Parameters<typeof submit>[2]) => submit(clients.operation, connectionId, mutation);
    const expectInactiveRunStop = async (runId: string) => {
      const operation = await mutate(abortRunMutation(runId));
      expect(operation).toMatchObject({
        state: OperationState.FAILED,
        error: {
          code: "RUN_CONTROL_TARGET_CHANGED",
          queueImpact: StateImpact.UNCHANGED,
          nativeSessionImpact: StateImpact.UNCHANGED
        }
      });
      expect((await clients.operation.getOperation({ operationId: operation.operationId })).operation).toEqual(operation);
    };
    const sessionId = sessionIdFrom(await mutate(createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Stop a held summary",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const generation = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
    const scope = create(SnapshotScopeSchema, {
      kind: { case: "session", value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 }) }
    });
    const readCompactions = async () => compactionEvents((await clients.event.getSnapshot({ scope })).snapshot?.timeline ?? []);
    const firstRunId = queueRunIdFrom(await mutate(sendInputMutation(sessionId, generation, "Cross the Pi threshold.")));
    await waitForRealSystem(async () => fixture!.providerRequests.some((request) => isSummary(request.body)),
      (requested) => requested, "held installed Pi summary request", 30_000);
    const started = await readCompactions();
    expect(started).toEqual([expect.objectContaining({ state: CompactionState.STARTED, reason: "threshold", automatic: true })]);

    const control = (await clients.queue.getQueueControl({ sessionId })).queueControl;
    if (control === undefined) throw new Error("The Pi task lost its queue control.");
    expect((await mutate(pauseQueueMutation(control))).state).toBe(OperationState.SUCCEEDED);
    const nextRunId = queueRunIdFrom(await mutate(sendInputMutation(sessionId, generation, "Run after the stopped summary.")));
    await expectInactiveRunStop(nextRunId);
    expect((await clients.pi.getPiSessionState({ sessionId })).state?.compacting).toBe(true);

    const revision = (await clients.run.getRun({ runId: firstRunId })).run?.version?.revision;
    if (revision === undefined) throw new Error("The active Pi Run lost its revision.");
    expect((await mutate(create(OperationMutationSchema, {
      payload: abortRunMutation(firstRunId).payload,
      preconditions: [{ entity: { kind: EntityKind.RUN, id: firstRunId }, expectedRevision: revision }]
    }))).state).toBe(OperationState.SUCCEEDED);
    await waitForRealSystem(() => clients.run.getRun({ runId: firstRunId }),
      (result) => result.run?.state === RunState.ABORTED, "aborted Run before releasing the summary", 15_000);
    expect(await readCompactions()).toEqual([
      started[0],
      expect.objectContaining({
        compactionId: started[0]!.compactionId, state: CompactionState.ABORTED,
        reason: "threshold", automatic: true, willRetry: false, boundaryId: ""
      })
    ]);
    expect((await clients.pi.listPiEntries({ sessionId })).entries.some((entry) => entry.payload.case === "compaction"))
      .toBe(false);
    expect((await clients.run.getRun({ runId: nextRunId })).run?.state).toBe(RunState.QUEUED);
    await expectInactiveRunStop(firstRunId);

    releaseSummary();
    releaseCompactionGate = undefined;
    const paused = (await clients.queue.getQueueControl({ sessionId })).queueControl;
    if (paused === undefined) throw new Error("The paused Pi task lost its queue control.");
    expect((await mutate(resumeQueueMutation(paused))).state).toBe(OperationState.SUCCEEDED);
    await waitForRealSystem(() => clients.run.getRun({ runId: nextRunId }),
      (result) => result.run?.state === RunState.SUCCEEDED, "subsequent Run on the same Pi generation", 30_000);
    expect((await clients.session.getSession({ sessionId })).session?.nativeBinding?.runtimeGeneration).toBe(generation);
  });

  it("runs a catalogued installed-Pi extension during automatic compaction while ordinary input stays queued", { timeout: 90_000 }, async () => {
    let releaseSummary: (() => void) | undefined;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    releaseCompactionGate = releaseSummary;
    fixture = await RealPiSystemFixture.start({
      piSettings: { compaction: { enabled: true, thresholdPercent: 50, keepRecentTokens: 1 } },
      providerUsage: { promptTokens: 10_000, completionTokens: 3 },
      providerResponder: async ({ request, requestNumber }) => {
        if (JSON.stringify(request.body).includes("You are a context summarization assistant")) await summaryGate;
        return { kind: "text", text: `Real Pi compaction bypass reply ${requestNumber}` };
      }
    });
    const paired = await fixture.pair("Real Pi compaction extension E2E");
    const marker = join(fixture.rootDirectory, "compaction-extension-executed.txt");
    const extensionPath = join(fixture.rootDirectory, "compaction-extension.js");
    await writeFile(extensionPath, [
      "import { writeFile } from 'node:fs/promises';",
      "export default function register(pi) {",
      "  pi.registerCommand('during-compact', {",
      "    description: 'Runs during automatic compaction',",
      `    handler: async () => { await writeFile(${JSON.stringify(marker)}, 'executed'); }`,
      "  });",
      "}",
      ""
    ].join("\n"));
    const resourceMutation = (payload: NonNullable<Parameters<typeof create<typeof OperationMutationSchema>>[1]>["payload"]) =>
      create(OperationMutationSchema, { payload });
    const added = await submit(paired.clients.operation, paired.connectionId, resourceMutation({
      case: "addResource",
      value: create(AddResourceMutationSchema, {
        backendId: "pi", kind: ResourceKind.EXTENSION, scope: ResourceScope.MANAGED,
        acquisition: create(ResourceAcquisitionSourceSchema, {
          source: { case: "local", value: { serverPath: extensionPath } }
        }),
        name: "during-compact"
      })
    }));
    expect(added.state).toBe(OperationState.SUCCEEDED);
    const resource = (await paired.clients.pi.listPiResources({
      backendId: "pi", kind: ResourceKind.EXTENSION, page: { pageSize: 500 }
    })).resources.find((candidate) => candidate.name === "during-compact");
    if (resource === undefined) throw new Error("The installed Pi Extension Resource was not discovered.");
    for (const payload of [
      { case: "approveResource" as const, value: create(ApproveResourceMutationSchema, {
        resourceId: resource.resourceId, discoveredRevision: resource.discoveredRevision
      }) },
      { case: "installResource" as const, value: create(InstallResourceMutationSchema, {
        resourceId: resource.resourceId
      }) },
      { case: "setResourceEnabled" as const, value: create(SetResourceEnabledMutationSchema, {
        resourceId: resource.resourceId, enabled: true
      }) }
    ]) {
      const result = await submit(paired.clients.operation, paired.connectionId, resourceMutation(payload));
      expect(result.state, `${payload.case}: ${result.error?.message ?? "no error"}`).toBe(OperationState.SUCCEEDED);
    }
    await fixture.application.refreshPiGeneration?.();

    const sessionId = sessionIdFrom(await submit(paired.clients.operation, paired.connectionId,
      createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", displayName: "Compaction extension bypass",
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
      })));
    const commands = await paired.clients.session.listRuntimeCommands({ sessionId });
    expect(commands.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "during-compact", source: RuntimeCommandSource.EXTENSION, loaded: true })
    ]));
    const originalGeneration = BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation);
    const directory = await paired.clients.extension.listExtensions({ sessionId, expectedSessionGeneration: originalGeneration,
      installed: true, page: { pageSize: 500 } });
    const owners = directory.extensions.filter(entry => entry.owner?.kind.case === "resource"
      && entry.owner.kind.value.resourceId === resource.resourceId);
    expect(owners).toHaveLength(1);
    const owner = owners[0]!.owner!.kind;
    if (owner.case !== "resource") throw new Error("Missing installed extension owner.");
    expect(commands.commands.find(command => command.name === "during-compact")).toMatchObject({
      sessionId, resourceId: resource.resourceId, extensionResource: {
        sessionGeneration: originalGeneration, resourceVersion: owner.value.resourceVersion!.value,
        discoveredRevision: owner.value.discoveredRevision
      }
    });
    const send = async (text: string, mode = QueueDeliveryMode.PROMPT) => {
      const generation = BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation);
      const accepted = await submit(paired.clients.operation, paired.connectionId,
        sendInputMutation(sessionId, generation, text, mode));
      expect(accepted.state).toBe(OperationState.SUCCEEDED);
      return queueRunIdFrom(accepted);
    };
    const firstRunId = await send("Start context and cross the automatic compaction threshold.");
    await waitForRealSystem(() => Promise.resolve(fixture!.providerRequests.length),
      (count) => count >= 2, "automatic Pi summarization request", 30_000);
    expect(fixture.providerRequests.some((request) =>
      JSON.stringify(request.body).includes("You are a context summarization assistant"))).toBe(true);
    const ordinaryRunId = await send("Ordinary input must wait for compaction.", QueueDeliveryMode.FOLLOW_UP);
    const extensionRunId = await send("/during-compact now", QueueDeliveryMode.FOLLOW_UP);
    await waitForRealSystem(() => readFile(marker, "utf8").catch(() => ""),
      (content) => content === "executed", "installed Pi extension bypass effect", 15_000)
      .catch(async (error: unknown) => {
        const runs = await Promise.all([firstRunId, ordinaryRunId, extensionRunId]
          .map((runId) => paired.clients.run.getRun({ runId })));
        const state = await paired.clients.pi.getPiSessionState({ sessionId });
        throw new Error(`Installed Pi extension did not bypass: ${JSON.stringify({
          runs: runs.map((run) => ({ state: run.run?.state, error: run.run?.error?.code })),
          compacting: state.state?.compacting,
          queue: fixture!.application.store.listQueueItems({ sessionId, limit: 20 })
            .map((item) => ({ state: item.state, disposition: item.disposition, position: item.position,
              runId: item.runId })),
          requests: fixture!.providerRequests.length
        }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)}`, { cause: error });
      });
    await waitForRealSystem(() => paired.clients.run.getRun({ runId: extensionRunId }),
      (response) => response.run?.state === RunState.SUCCEEDED, "extension bypass Run", 30_000);
    expect((await paired.clients.run.getRun({ runId: firstRunId })).run?.state).not.toBe(RunState.SUCCEEDED);
    expect((await paired.clients.run.getRun({ runId: ordinaryRunId })).run?.state).not.toBe(RunState.SUCCEEDED);
    releaseSummary?.();
    releaseCompactionGate = undefined;
    for (const runId of [firstRunId, ordinaryRunId]) {
      await waitForRealSystem(() => paired.clients.run.getRun({ runId }),
        (response) => response.run?.state === RunState.SUCCEEDED, "post-compaction ordinary Run", 30_000);
    }
    expect(await readFile(marker, "utf8")).toBe("executed");
  });

  it.each(["requestBodyLimit", "inputItemLimit"] as const)("rebuilds the installed Pi request limit on a fresh input only (%s)", { timeout: 100_000 }, async kind => {
    // Exercise the final rejection without asking native auto-compaction to
    // consume it first. Normal token overflow has a separate, enabled test.
    fixture = await RealPiSystemFixture.start({ piSettings: { compaction: { enabled: false } },
      providerResponder: ({ requestNumber }) => requestNumber === 2 ? { kind } : { kind: "text", text: "Recorded page " + requestNumber } });
    const { clients, connectionId } = await fixture.pair("Pi size owner");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID
    })));
    const binding = async () => (await clients.session.getSession({ sessionId })).session!.nativeBinding!;
    const send = async (text: string) => {
      const sent = await submit(clients.operation, connectionId, sendInputMutation(sessionId, (await binding()).runtimeGeneration, text));
      const runId = queueRunIdFrom(sent);
      return (await waitForRealSystem(() => clients.run.getRun({ runId }),
        result => result.run?.state === RunState.FAILED || result.run?.state === RunState.SUCCEEDED, "installed Pi size turn", 30_000)).run!;
    };
    expect((await send("Inspect the title page.")).state).toBe(RunState.SUCCEEDED);
    const original = await binding();
    const failed = await send("Read the appendices.");
    expect(failed).toMatchObject({ state: RunState.FAILED, error: {
      code: kind === "requestBodyLimit" ? "PI_REQUEST_BODY_LIMIT" : "PI_INPUT_ITEM_LIMIT", retryable: false } });
    expect((await binding()).runtimeGeneration).toBe(original.runtimeGeneration);
    expect(fixture.providerRequests).toHaveLength(2);
    const originalTarget = fixture.application.store.getTarget("workspace-real-pi");
    expect(originalTarget.descriptor.trusted).toBe(false);
    if (kind === "inputItemLimit") await fixture.application.sessionHost.closeIfActive(sessionId);
    const fresh = await send("Summarize the progress.");
    expect(fresh).toMatchObject({ state: RunState.SUCCEEDED });
    expect((await binding()).runtimeGeneration).toBeGreaterThan(original.runtimeGeneration);
    expect(fixture.application.store.getTarget("workspace-real-pi")).toEqual(originalTarget);
    expect(fixture.application.store.getSession(sessionId).descriptor.permissionMode).toBe("ask");
    expect(fixture.providerRequests).toHaveLength(3);
    const wire = JSON.stringify(fixture.providerRequests[2]!.body["messages"]);
    for (const text of ["Inspect the title page.", "Recorded page 1", "Read the appendices.", "Summarize the progress."]) {
      expect(wire.split(text), text).toHaveLength(2);
    }
    const rebuilt = fixture.application.store.listEvents({ sessionId }).filter(event => event.payload.type === "context_rebuild");
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0]!.payload).toMatchObject({ sourceRunId: failed.runId, replayScheduled: false });
    expect(JSON.stringify(rebuilt[0]!.payload)).not.toContain("Summarize the progress.");
    expect((await clients.run.getRun({ runId: failed.runId })).run?.state).toBe(RunState.FAILED);
  });

  it("keeps an installed Pi request limit behind completed tools without replaying them or crossing a branch change", { timeout: 120_000 }, async () => {
    let path = "";
    fixture = await RealPiSystemFixture.start({ enableInternalServer: true, piSettings: { compaction: { enabled: false } },
      providerResponder: ({ requestNumber }) => requestNumber === 1
        ? { kind: "tool", name: "read", arguments: { path } }
        : requestNumber === 2 || requestNumber === 4 ? { kind: "requestBodyLimit" } : { kind: "text", text: "Covered part " + requestNumber } });
    path = join(fixture.workspaceDirectory, "chapter.txt");
    await writeFile(path, "The lighthouse was green.");
    const { store } = fixture.application;
    const target = store.getTarget("workspace-real-pi");
    store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const { clients, connectionId } = await fixture.pair("Pi tool owner");
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId, createSessionMutation({
      backendId: "pi", targetId: target.descriptor.id, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const generation = () => BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const send = async (text: string) => {
      const input = await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation(), text));
      const runId = queueRunIdFrom(input);
      return (await waitForRealSystem(() => clients.run.getRun({ runId }),
        result => result.run?.state === RunState.FAILED || result.run?.state === RunState.SUCCEEDED, "installed Pi after tools", 30_000)).run!;
    };
    const first = await send("Read chapter.txt once.");
    expect(first).toMatchObject({ state: RunState.FAILED, error: { code: "PI_REQUEST_BODY_LIMIT" } });
    expect(fixture.providerRequests).toHaveLength(2);
    expect(JSON.stringify(fixture.providerRequests[1]!.body["messages"])).toContain("The lighthouse was green.");
    const rebuilt = () => store.listEvents({ sessionId }).filter(event => event.payload.type === "context_rebuild");
    expect(rebuilt()).toHaveLength(0);
    expect((await send("What colour was the lighthouse?")).state).toBe(RunState.SUCCEEDED);
    expect(rebuilt().map(event => event.payload)).toEqual([expect.objectContaining({ sourceRunId: first.runId, replayScheduled: false })]);
    const wire = JSON.stringify(fixture.providerRequests[2]!.body["messages"]);
    for (const part of ["Read chapter.txt once.", "The lighthouse was green.", "What colour was the lighthouse?"]) {
      expect(wire.split(part), part).toHaveLength(2);
    }
    const parent = store.findCompletedSessionAssistantOrigin(sessionId)!;
    expect(parent.nativeEntryId).toBeTruthy();
    expect(await send("Skip this page.")).toMatchObject({ state: RunState.FAILED, error: { code: "PI_REQUEST_BODY_LIMIT" } });
    const navigation = await submit(clients.operation, connectionId, navigateMutation(sessionId,
      create(NativeNavigationTargetSchema, { kind: { case: "nativeEntryId", value: parent.nativeEntryId } }), generation()));
    expect(navigation.state, navigation.error?.message).toBe(OperationState.SUCCEEDED);
    expect((await send("Continue from the previous page.")).state).toBe(RunState.SUCCEEDED);
    expect(rebuilt()).toHaveLength(1);
    expect(fixture.providerRequests).toHaveLength(5);
    expect(JSON.stringify(fixture.providerRequests[4]!.body["messages"])).not.toContain("Skip this page.");
  });

  it("recovers an installed-Pi context overflow through compaction and one retry", { timeout: 90_000 }, async () => {
    const historySummary = "Fixture checkpoint of the previous turn.";
    const pendingInputSummary = "Fixture checkpoint of the input that overflowed.";
    fixture = await RealPiSystemFixture.start({
      piSettings: { compaction: { enabled: true, thresholdPercent: 95, keepRecentTokens: 1 } },
      overflowRequestNumbers: [2],
      providerResponder: ({ request }) => {
        const messages = JSON.stringify(request.body["messages"]);
        const text = messages.includes("conversation to summarize") ? historySummary
          : messages.includes("earlier context from an ongoing conversation") ? pendingInputSummary : REAL_PI_RESPONSE_TEXT;
        return { kind: "text", text };
      }
    });
    const paired = await fixture.pair("Real Pi overflow compaction E2E");
    const created = await submit(
      paired.clients.operation,
      paired.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: "Real Pi overflow compaction",
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    );
    const sessionId = sessionIdFrom(created);
    const sessionScope = create(SnapshotScopeSchema, {
      kind: {
        case: "session",
        value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 })
      }
    });

    const prepared = await submit(
      paired.clients.operation,
      paired.connectionId,
      sendInputMutation(sessionId, BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation),
        "Establish history before the context overflow.")
    );
    const preparedRunId = queueRunIdFrom(prepared);
    await waitForRealSystem(
      () => paired.clients.run.getRun({ runId: preparedRunId }),
      (response) => response.run?.state === RunState.SUCCEEDED,
      "real Pi pre-overflow turn",
      30_000
    );

    const beforeOverflow = await paired.clients.event.getSnapshot({ scope: sessionScope });
    if (beforeOverflow.snapshot === undefined) throw new Error("Orchestrator returned no overflow baseline Snapshot.");
    const overflowAbort = new AbortController();
    const overflowIterator = paired.clients.event.streamEvents(
      { scope: sessionScope, afterCursor: beforeOverflow.snapshot.resumeCursor },
      { signal: overflowAbort.signal }
    )[Symbol.asyncIterator]();
    const firstOverflowEvent = overflowIterator.next();
    const queued = await submit(
      paired.clients.operation,
      paired.connectionId,
      sendInputMutation(sessionId, BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation),
        "Recover this turn after one simulated context overflow.")
    );
    const runId = queueRunIdFrom(queued);
    await waitForRealSystem(
      () => paired.clients.run.getRun({ runId }),
      (response) => response.run?.state === RunState.SUCCEEDED,
      "real Pi overflow recovery turn",
      30_000
    );
    const liveOverflowEvents: ReturnType<typeof compactionEvents> = [];
    const overflowTimer = setTimeout(() => overflowAbort.abort(), 30_000);
    try {
      let next = await firstOverflowEvent;
      while (!next.done) {
        const event = next.value.event;
        if (event?.payload?.kind.case === "compactionChanged" && event.payload.kind.value.reason === "overflow") {
          liveOverflowEvents.push(event.payload.kind.value);
          if (event.payload.kind.value.state === CompactionState.COMPLETED) break;
        }
        next = await overflowIterator.next();
      }
    } finally {
      clearTimeout(overflowTimer);
      overflowAbort.abort();
      await overflowIterator.return?.();
    }
    expect(liveOverflowEvents.map((event) => event.state)).toEqual([
      CompactionState.STARTED,
      CompactionState.COMPLETED
    ]);
    expect(new Set(liveOverflowEvents.map((event) => event.compactionId))).toHaveLength(1);

    const snapshot = await paired.clients.event.getSnapshot({ scope: sessionScope });
    const events = compactionEvents(snapshot.snapshot?.timeline ?? []);
    // The observed lifecycle retains its actual reason after native history
    // sync. Its exact persisted receipt prevents a second unknown-trigger card.
    expect(events).toEqual(liveOverflowEvents);
    const requests = fixture.providerRequests.map(request => JSON.stringify(request.body["messages"]));
    expect(requests).toHaveLength(5);
    expect(requests[0]).toContain("Establish history before the context overflow.");
    expect(requests[1]).toContain("Recover this turn after one simulated context overflow.");
    expect(requests[2]).toContain("conversation to summarize");
    expect(requests[3]).toContain("earlier context from an ongoing conversation");
    expect(requests[4]).toContain(historySummary);
    expect(requests[4]).toContain(pendingInputSummary);
    const nativeEntries = await paired.clients.pi.listPiEntries({ sessionId });
    expect(nativeEntries.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ payload: expect.objectContaining({ case: "compaction" }) })
    ]));
  });
});

function compactionEvents(timeline: readonly {
  readonly payload?: {
    readonly kind: {
      readonly case: string | undefined;
      readonly value?: unknown;
    };
  };
}[]): {
  readonly compactionId: string;
  readonly state: CompactionState;
  readonly automatic: boolean;
  readonly reason: string;
  readonly willRetry?: boolean;
}[] {
  return timeline.flatMap((item) => item.payload?.kind.case === "compactionChanged"
    ? [item.payload.kind.value as {
      readonly compactionId: string;
      readonly state: CompactionState;
      readonly automatic: boolean;
      readonly reason: string;
      readonly willRetry?: boolean;
    }]
    : []);
}

async function waitForRealSystem<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs: number
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}.`);
}
