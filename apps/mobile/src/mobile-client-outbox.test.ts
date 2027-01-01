import { clone, create, toBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import { connectionEntryCandidates, initialConnectionEntries, resolvePreparedConnection } from "@joko/connection-transport/entries";
import { EndpointTrustError } from "@joko/connection-transport/trust";
import {
  BlobDisposition, BlobRefSchema, CapabilitySupport, ConnectionSchema, ConnectionState, DeviceKind, DeviceSchema,
  CapabilitySchema, ComposerDraftStateSchema, pairedDraftBytes, SessionInboxCompletionSchema, SessionAttentionAcknowledgementIntent,
  EntityKind, EntityVersionSchema, EventCursorSchema, EventSchema, InputContentSchema, JOKO_API_VERSION, MessageRole, OperationMutationSchema, OperationSchema, OperationState, PermissionMode,
  RunSchema, RunState, ScheduleRunOutcome, ScheduleSchema, ScheduleState, SharedTaskAuthorSchema, SessionWorktreeState, WorkspaceLocationSchema,
  QueueDeliveryMode, QueueItemSchema, QueueItemState, QueueSourceKind, SessionAttentionKind, SessionAttentionSchema, SessionState, SnapshotSchema, SnapshotScopeSchema, TargetState, WorkspaceKind, capabilityNames,
  extensionCardFormDeliveryScope, releaseExtensionCardFormDelivery, trackExtensionCardFormDelivery,
  type InputContent, type Operation
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileClient } from "./mobile-client";
import { mobileInboxRead } from "./mobile-session-attention";
import { MobileComposerDraftStore } from "./composer-draft-store";
import { createMobileStorage, profileFromCredential, type MobilePlainStorageDriver } from "./connection-storage";
import { MobileAttachmentFiles, type MobileAttachmentFileDriver } from "./mobile-attachment-files";
import { emptyMobileComposerDraft, insertMobilePastedText, plainTextMobileComposerDraft } from "./mobile-composer-document";
import { mobileIncomingShareStorageId, parseMobileIncomingSharePartIdentity } from "./mobile-incoming-share-order";
import { MobileOfflineCache } from "./mobile-offline-cache";
import { MobileNewTaskDraftStore } from "./new-task-draft-store";
import { MobileTaskOutboxStore, type MobileTaskOutboxRecord } from "./mobile-task-outbox";
import { projectMobilePendingOutboxRows } from "./mobile-pending-send";
import { mobileWorkItems } from "./mobile-work-projection";
import { timelineRows } from "./timeline";
import { rebalanceSuggestionFixture } from "./test/provider-group-rebalance";
import type { MobileNetwork, NodeIdentity, PairedCredential } from "./network";

const credential: PairedCredential = { profileId: "phone", origin: "http://192.168.1.20:4318", serverId: "node",
  connectionId: "connection", deviceId: "device", displayName: "Phone", authKey: "protected-credential" };
const node: NodeIdentity = { serverId: credential.serverId, displayName: "Node", version: "1.0.0",
  apiVersion: JOKO_API_VERSION, health: 1, pairingEnabled: true };
const serviceEpoch = 123n, nativeGeneration = 8n;
const clients: MobileClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); });
vi.mock("@joko/connection-transport/entries", async original => {
  const entries = await original<typeof import("@joko/connection-transport/entries")>();
  return { ...entries, resolvePreparedConnection: vi.fn(entries.resolvePreparedConnection) };
});

function admittedQueue(operationId: string, input?: InputContent) {
  return create(QueueItemSchema, { queueItemId: `queue-${operationId}`, runId: `run-${operationId}`,
    sourceId: operationId, sourceKind: QueueSourceKind.UI, sessionId: "session", backendId: "backend", targetId: "target",
    state: QueueItemState.DISPATCHING, version: { generation: nativeGeneration }, input });
}

function receipt(operationId: string, mutation: Parameters<MobileNetwork["submit"]>[2], state = OperationState.SUCCEEDED): Operation {
  const input = mutation.payload.case === "sendInput" ? mutation.payload.value.input : undefined;
  return create(OperationSchema, { operationId, connectionId: credential.connectionId, state, mutation: clone(OperationMutationSchema, mutation),
    ...(state === OperationState.SUCCEEDED ? { result: { payload: { case: "queueItem", value: admittedQueue(operationId, input) } } }
      : { error: { message: "Rejected by current task policy" } }) });
}

function acceptedHistory(operationId: string, input: InputContent, sequence: number) {
  return create(EventSchema, { eventId: `history-${operationId}`, identity: { operationId, queueItemId: `queue-${operationId}`,
    runId: `run-${operationId}`, sessionId: "session", backendId: "backend", targetId: "target", generation: nativeGeneration,
    sequence: BigInt(sequence) }, cursor: { opaqueToken: `event-${sequence}`, generation: serviceEpoch, sequence: BigInt(sequence) },
    payload: { kind: { case: "messageStarted", value: { role: MessageRole.USER, messageId: `message-${operationId}`,
      userInputAccepted: true, userInput: input } } } });
}

async function fixture(savedCredential = credential) {
  const values = new Map<string, string>(), protectedValues = new Map<string, string>();
  let rejectOutboxWrite = false;
  let beforeOutboxWrite: ((value: string) => Promise<void>) | undefined;
  let failedCacheWrite: "detail" | "manifest" | undefined;
  const plain: MobilePlainStorageDriver = {
    async getItem(key) { return values.get(key) ?? null; },
    async getAllKeys() { return [...values.keys()]; },
    async setItem(key, value) {
      if (rejectOutboxWrite && key === "joko.mobile.task-outbox.v1") throw new Error("Local storage is full");
      values.set(key, value);
      if (key === "joko.mobile.task-outbox.v1") await beforeOutboxWrite?.(value);
    },
    async removeItem(key) { values.delete(key); }
  };
  const storage = createMobileStorage(plain, { async isAvailable() { return true; },
    async getItem(key) { return protectedValues.get(key) ?? null; },
    async setItem(key, value) { protectedValues.set(key, value); }, async removeItem(key) { protectedValues.delete(key); } });
  await storage.saveConnection(savedCredential);
  await storage.saveSelection(credential.profileId, "session");
  await storage.saveAutomaticProfile(credential.profileId);
  const connection = create(ConnectionSchema, { connectionId: credential.connectionId, connectionProfileId: credential.profileId,
    deviceId: credential.deviceId, state: ConnectionState.CONNECTED, version: { revision: { value: 4n } } });
  const device = create(DeviceSchema, { deviceId: credential.deviceId, kind: DeviceKind.MOBILE, displayName: "Phone",
    connectionIds: [credential.connectionId], version: { revision: { value: 5n } } });
  const owner = create(SnapshotSchema, { snapshotId: "owner-snapshot", generation: serviceEpoch,
    scope: { kind: { case: "owner", value: {} } }, resumeCursor: { opaqueToken: "cursor", sequence: 10n, generation: serviceEpoch },
    server: node, connections: [connection], devices: [device], backends: [{ backendId: "backend", capabilities: {
      capabilities: [{ name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED },
        { name: capabilityNames.inputFile, support: CapabilitySupport.SUPPORTED,
          options: { kind: { case: "input", value: { mediaTypes: ["text/plain"], maximumBytes: 1_024n, maximumItems: 4 } } } }]
    } }], targets: [{ targetId: "target", backendId: "backend", state: TargetState.ACTIVE,
      version: { revision: { value: 3n } } }], workspaces: [{ workspaceId: "workspace", targetId: "target",
      kind: WorkspaceKind.USER_PROJECT }], sessions: [{ sessionId: "session", backendId: "backend", targetId: "target",
      state: SessionState.IDLE, permissionMode: PermissionMode.ASK, nativeBinding: { runtimeGeneration: nativeGeneration },
      ordinaryInputRecovery: true, inboxSnoozeAllowed: true, lastActivityAt: { seconds: 1n, nanos: 0 },
      version: { revision: { value: 9n } } }] });
  const detail = clone(SnapshotSchema, owner);
  detail.snapshotId = "session-snapshot";
  detail.scope = create(SnapshotScopeSchema, {
    kind: { case: "session", value: { sessionId: "session", recentTimelineItems: 120 } }
  });
  let sequence = 0, online = false, clock = 2_000;
  const cache = new MobileOfflineCache({ ...plain, async getAllKeys() { return [...values.keys()]; },
    async multiRemove(keys) { for (const key of keys) values.delete(key); },
    async setItem(key, value) {
      if (failedCacheWrite && key.startsWith("joko.mobile.offline-cache.v1.") && key.includes(`.${failedCacheWrite}`)) {
        throw new Error(`Offline ${failedCacheWrite} write failed`);
      }
      await plain.setItem(key, value);
    }
  }, () => 1_500, () => `cache-${++sequence}`);
  await cache.save(profileFromCredential(savedCredential), node, owner, detail);
  const blobs = new Map<string, Uint8Array>();
  const fileKey = (profile: string, id: string) => `${profile}/${id}`;
  const fileSnapshot = (key: string) => {
    const bytes = blobs.get(key); if (!bytes) throw new Error("Missing retained attachment");
    return { uri: `file:///${key}`, bytes: Uint8Array.from(bytes), byteSize: bytes.byteLength };
  };
  const fileDriver: MobileAttachmentFileDriver = {
    async pick() { return { canceled: true, files: [] }; }, async stage() { throw new Error("Unexpected picker"); },
    async stageBytes(profile, id, bytes) { const key = fileKey(profile, id); blobs.set(key, Uint8Array.from(bytes)); return fileSnapshot(key); },
    async read(profile, id) { return fileSnapshot(fileKey(profile, id)); },
    async remove(profile, id) { blobs.delete(fileKey(profile, id)); },
    async clearProfile(profile) { for (const key of blobs.keys()) if (key.startsWith(`${profile}/`)) blobs.delete(key); }
  };
  const files = new MobileAttachmentFiles(fileDriver, async bytes => createHash("sha256").update(bytes).digest("hex"), () => 2_000);
  let acceptIntoHistory = true;
  const publishAccepted = (operationId: string, input: InputContent) => {
    const item = admittedQueue(operationId, input);
    detail.queueItems.push(item);
    if (acceptIntoHistory) {
      const next = detail.timeline.length + 10;
      detail.timeline.push(acceptedHistory(operationId, input, next));
      detail.resumeCursor = create(EventCursorSchema, { opaqueToken: `event-${next}`, generation: serviceEpoch, sequence: BigInt(next) });
    }
  };
  const network = {
    inspect: vi.fn(async () => { if (!online) throw new Error("Network is offline"); return node; }),
    readOwner: vi.fn(async (_credential: PairedCredential) => ({ connection, device, snapshot: owner })),
    readSession: vi.fn(async (_credential: PairedCredential, _sessionId: string) => clone(SnapshotSchema, detail)),
    prepareTarget: vi.fn<MobileNetwork["prepareTarget"]>(async () => {}),
    probeTargetWorktree: vi.fn<MobileNetwork["probeTargetWorktree"]>(),
    listTargetWorktreeSources: vi.fn<MobileNetwork["listTargetWorktreeSources"]>(),
    pairedDraft: vi.fn<NonNullable<MobileNetwork["pairedDraft"]>>(),
    newComposerDraft: vi.fn<NonNullable<MobileNetwork["newComposerDraft"]>>(),
    streamOwner: vi.fn(async function* (_credential: PairedCredential, _cursor: unknown, signal: AbortSignal) {
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }),
    submit: vi.fn(async (_credential: PairedCredential, operationId: string, mutation: Parameters<MobileNetwork["submit"]>[2]) => {
      toBinary(OperationMutationSchema, mutation);
      const input = mutation.payload.case === "sendInput" ? mutation.payload.value.input : undefined;
      if (input) publishAccepted(operationId, input);
      return receipt(operationId, mutation);
    }),
    getOperation: vi.fn(async (_credential: PairedCredential, _operationId: string): Promise<Operation | undefined> => undefined),
    waitOperation: vi.fn<MobileNetwork["waitOperation"]>(),
    readHistory: vi.fn<MobileNetwork["readHistory"]>(async () => ({ events: [] })),
    readAround: vi.fn<MobileNetwork["readAround"]>(async () => []),
    uploadBlob: vi.fn(async (_credential: PairedCredential, source: Parameters<MobileNetwork["uploadBlob"]>[1]) => create(BlobRefSchema, {
      blobId: `blob-${++sequence}`, fileName: source.fileName, mediaType: source.mediaType,
      byteSize: BigInt(source.byteSize), sha256Hex: source.sha256Hex, disposition: BlobDisposition.ATTACHMENT
    }))
  };
  const makeClient = () => {
    const drafts = new MobileComposerDraftStore({ ...plain, async getAllKeys() { return [...values.keys()]; } });
    const newTaskDrafts = new MobileNewTaskDraftStore(plain);
    const client = new MobileClient(network as unknown as MobileNetwork, storage, { async scan() { return []; } },
      () => `00000000-0000-4000-8000-${(++sequence).toString(16).padStart(12, "0")}`, "android", () => clock, undefined, newTaskDrafts, drafts, files,
      undefined, undefined, undefined, undefined, cache);
    clients.push(client); return { client, drafts, newTaskDrafts };
  };
  return { makeClient, storage, plain, values, owner, detail, cache, network, files, blobs, fileKey, publishAccepted,
    online(value = true) { online = value; }, setClock(value: number) { clock = value; }, failWrite(value: boolean) { rejectOutboxWrite = value; },
    failCacheWrite(kind?: "detail" | "manifest") { failedCacheWrite = kind; },
    publishHistory(value: boolean) { acceptIntoHistory = value; },
    interceptWrite(value?: (body: string) => Promise<void>) { beforeOutboxWrite = value; } };
}

function confirmFirstOnlineSend(f: Awaited<ReturnType<typeof fixture>>, change?: (operation: Operation) => void) {
  const submit = f.network.submit.getMockImplementation()!;
  f.network.submit.mockImplementationOnce(async (owner, operationId, mutation) => {
    const operation = await submit(owner, operationId, mutation);
    const queue = operation.result!.payload;
    if (queue.case !== "queueItem") throw new Error("Missing test queue receipt");
    queue.value.deliveryMode = QueueDeliveryMode.PROMPT;
    change?.(operation);
    return operation;
  });
}

async function preparedFixture() {
  const pinned = { ...credential, origin: "https://preferred.example", endpointPublicKey: `ed25519:${"b".repeat(64)}` };
  const f = await fixture(pinned);
  const saved = initialConnectionEntries(pinned, pinned);
  const backup = { ...saved.entries[0]!, id: "backup", origin: "https://backup.example" };
  await f.storage.writeConnectionEntries!(pinned, { ...saved, entries: [...saved.entries, backup], backupIds: [backup.id] });
  return { ...f, pinned, backup };
}

describe("durable ordinary mobile task inputs", () => {
  it("replays a saved paired draft after cold reconnect, reconciles a lost receipt and fences the original task binding", async () => {
    const f = await fixture();
    const identity = { profileId: credential.profileId, sessionId: "session" };
    f.owner.sessions[0]!.composerDraftSync = f.detail.sessions[0]!.composerDraftSync = true;
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    const offline = f.makeClient();
    await offline.client.start();
    await offline.client.select(identity.sessionId);
    expect(offline.client.state.status).toBe("offline");
    const owner = offline.client.pairedTaskDraftReplayOwner(identity);
    expect(owner).toEqual(expect.any(String));
    offline.drafts.save(identity, plainTextMobileComposerDraft("Draft saved before reconnect"), owner);
    await offline.drafts.flush(identity);
    offline.client.dispose();

    let remote = create(ComposerDraftStateSchema, { revision: 0n });
    let loseReceipt = true;
    const write = vi.fn<ReturnType<NonNullable<MobileNetwork["pairedDraft"]>>["write"]>(async (expectedRevision, draft) => {
      expect(expectedRevision).toBe(remote.revision);
      const digest = draft ? createHash("sha256").update(pairedDraftBytes(identity.sessionId, draft)).digest("hex") : "";
      remote = create(ComposerDraftStateSchema, { revision: expectedRevision + 1n, digest, draft });
      if (loseReceipt) { loseReceipt = false; throw new ConnectError("response lost", Code.Unavailable); }
      return remote;
    });
    f.network.pairedDraft.mockImplementation(() => ({ read: async () => remote, write, writePatch: vi.fn() }));
    f.online();
    const { client, drafts } = f.makeClient();
    await client.start();
    const signal = new AbortController().signal;
    await expect(client.replayPairedTaskDrafts(identity.sessionId, signal)).resolves.toBe(false);
    expect(write).not.toHaveBeenCalled();
    f.network.pairedDraft.mockImplementationOnce(() => ({
      read: async () => { throw new ConnectError("offline", Code.Unavailable); }, write, writePatch: vi.fn()
    }));
    await expect(client.replayPairedTaskDrafts(undefined, signal)).resolves.toBe(true);
    expect(write).not.toHaveBeenCalled();
    await expect(client.replayPairedTaskDrafts(undefined, signal)).resolves.toBe(true);
    expect(f.network.pairedDraft.mock.calls[0]?.[3]).toBeInstanceOf(AbortSignal);
    expect(f.network.pairedDraft.mock.calls[1]?.[3]).toBeInstanceOf(AbortSignal);
    expect(f.network.pairedDraft.mock.calls[0]?.slice(0, 3)).toEqual([expect.objectContaining(credential), identity.sessionId, nativeGeneration]);
    expect(remote.draft?.spans).toMatchObject([{ value: { case: "text", value: "Draft saved before reconnect" } }]);
    await expect(client.replayPairedTaskDrafts(undefined, signal)).resolves.toBe(false);
    expect(write).toHaveBeenCalledOnce();
    await expect(drafts.pendingPairedTaskDrafts(identity.profileId, signal)).resolves.toEqual([]);

    drafts.save(identity, emptyMobileComposerDraft(), owner);
    await expect(client.replayPairedTaskDrafts(undefined, signal)).resolves.toBe(false);
    expect(remote).toMatchObject({ revision: 2n, digest: "" });
    expect(remote.draft).toBeUndefined();

    drafts.save(identity, plainTextMobileComposerDraft("Old task generation"), owner);
    f.owner.sessions[0]!.nativeBinding!.runtimeGeneration++;
    f.detail.sessions[0]!.nativeBinding!.runtimeGeneration++;
    await client.refresh();
    await expect(client.replayPairedTaskDrafts(undefined, signal)).resolves.toBe(false);
    expect(write).toHaveBeenCalledTimes(2);
    expect(f.network.submit).not.toHaveBeenCalled();
    await expect(drafts.read(identity)).resolves.toMatchObject({ text: "Old task generation" });
  });

  it("replays the closed new-task draft on its original project and reconciles a committed write after a lost response", async () => {
    const f = await fixture();
    const identity = { profileId: credential.profileId };
    f.owner.targets[0]!.workspaceId = "workspace";
    f.owner.workspaces[0]!.trusted = true;
    f.owner.backends[0]!.entityVersion = create(EntityVersionSchema, { generation: 7n });
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    const offline = f.makeClient();
    await offline.client.start();
    expect(offline.client.state.status).toBe("offline");
    const owner = offline.client.pairedNewTaskDraftReplayOwner(identity, "target");
    expect(owner).toEqual(expect.any(String));
    const form = { targetId: "target", name: "Local title", input: plainTextMobileComposerDraft("New task first message") };
    offline.newTaskDrafts.save(identity, form, owner);
    offline.newTaskDrafts.save(identity, { ...form, name: "Renamed locally before leaving" });
    await offline.newTaskDrafts.flush(identity);
    offline.client.dispose();

    let remote = create(ComposerDraftStateSchema);
    let loseReceipt = true;
    const read = vi.fn(async () => remote);
    const write = vi.fn<ReturnType<NonNullable<MobileNetwork["newComposerDraft"]>>["write"]>(async (expectedRevision, draft) => {
      expect(expectedRevision).toBe(remote.revision);
      const digest = draft ? createHash("sha256").update(pairedDraftBytes(undefined, draft)).digest("hex") : "";
      remote = create(ComposerDraftStateSchema, { revision: expectedRevision + 1n, digest, draft });
      if (loseReceipt) { loseReceipt = false; throw new ConnectError("response lost", Code.Unavailable); }
      return remote;
    });
    f.network.newComposerDraft.mockImplementation(() => ({ read, write, writePatch: vi.fn() }));
    f.online();
    const { client, newTaskDrafts } = f.makeClient();
    await client.start();
    const signal = new AbortController().signal;
    await expect(client.replayPairedNewTaskDraft(signal)).resolves.toBe(true);
    expect(f.network.newComposerDraft.mock.calls[0]?.[0]).toMatchObject(credential);
    expect(remote.draft?.spans).toMatchObject([{ value: { case: "text", value: form.input.text } }]);
    await expect(client.replayPairedNewTaskDraft(signal)).resolves.toBe(false);
    expect(write).toHaveBeenCalledOnce();
    await expect(newTaskDrafts.pendingPairedNewTaskDraft(identity, signal)).resolves.toBeUndefined();
    await expect(newTaskDrafts.readDurable(identity)).resolves.toMatchObject({ name: "Renamed locally before leaving", input: form.input });

    newTaskDrafts.save(identity, { ...form, input: emptyMobileComposerDraft() }, owner);
    await expect(client.replayPairedNewTaskDraft(signal)).resolves.toBe(false);
    expect(remote).toMatchObject({ revision: 2n, digest: "" });
    expect(remote.draft).toBeUndefined();

    newTaskDrafts.save(identity, form, owner);
    remote = create(ComposerDraftStateSchema, { revision: 3n, digest: "a".repeat(64) });
    await expect(client.replayPairedNewTaskDraft(signal)).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(4);
    expect(write).toHaveBeenCalledTimes(2);
    await expect(newTaskDrafts.readDurable(identity)).resolves.toMatchObject(form);
    f.owner.backends[0]!.entityVersion!.generation++;
    await client.refresh();
    await expect(client.replayPairedNewTaskDraft(signal)).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(4);
    expect(f.network.submit).not.toHaveBeenCalled();
  });

  it.each(["saved", "current", "explicit", "deleted"] as const)(
    "pins the original project branch before a queued Worktree creation is first sent (%s)", async mode => {
      const f = await fixture();
      const location = create(WorkspaceLocationSchema, { kind: { case: "serviceNode", value: {} } });
      for (const snapshot of [f.owner, f.detail]) {
        Object.assign(snapshot.targets[0]!, { workspaceId: "workspace", location });
        Object.assign(snapshot.workspaces[0]!, { trusted: true, location });
      }
      await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
      const main = "refs/heads/main", saved = "refs/heads/topic", next = "refs/heads/next";
      const chosen = mode === "saved" ? saved : main;
      const worktree = { refreshRemote: false, ...(mode === "explicit" && { sourceRef: main }) };
      const input = plainTextMobileComposerDraft("Choose the original source exactly once");
      const offline = f.makeClient();
      await offline.client.start();
      await offline.client.create("target", "Offline", input, undefined, undefined, undefined, worktree);
      const id = offline.client.state.newTaskOutbox![0]!.operationId;
      offline.client.dispose();
      const proof = (sourceRef?: string) => ({ targetId: "target", eligibility: "eligible" as const, canRefreshRemote: false,
        sourcePreference: { revision: "a".repeat(64), projectBinding: "e".repeat(64), sequence: 1n, sourceRef } });
      f.network.probeTargetWorktree.mockResolvedValue(proof(mode === "current" ? undefined : saved));
      f.network.listTargetWorktreeSources.mockResolvedValue([main, next, ...(mode === "deleted" ? [] : [saved])].map(ref =>
        ({ ref, commit: "a".repeat(40), displayName: ref.slice(11), current: ref === main, remote: false })));
      f.network.getOperation.mockResolvedValue(undefined);
      f.network.submit.mockRejectedValue(new ConnectError("Lost creation response", Code.Unavailable));
      f.online();
      const first = f.makeClient();
      await first.client.start();
      await first.client.reconcile();
      if (mode === "deleted") {
        expect(f.network.submit).not.toHaveBeenCalled();
        await expect(first.client.restoreQueuedNewTask(id)).resolves.toMatchObject({ input, worktree });
        return;
      }
      const requests = f.network.submit.mock.calls;
      expect(requests.length).toBeGreaterThan(0);
      const pending = { profileId: credential.profileId, queuedOperationId: id };
      const pinned = { ...worktree, sourceRef: chosen };
      await expect(first.newTaskDrafts.readDurable(pending)).resolves.toMatchObject({
        worktree: pinned, submission: { createOperationId: id, worktree: pinned, offlineQueue: { dispatchStarted: true } }
      });
      const count = requests.length;
      first.client.dispose();
      f.network.probeTargetWorktree.mockResolvedValue(proof(next));
      const recovered = f.makeClient();
      await recovered.client.start();
      await recovered.client.reconcile();
      expect(requests.length).toBeGreaterThan(count);
      for (const [, operationId, mutation] of requests) {
        expect(operationId).toBe(id);
        expect(mutation.payload).toMatchObject({ case: "createSession", value: { useWorktree: true, worktreeSourceRef: chosen } });
      }
    });

  it.each(["removed", "replaced", "original"])("checks an offline on-demand reservation after a cold reconnect (%s)", async stage => {
    const f = await fixture();
    const location = create(WorkspaceLocationSchema, { kind: { case: "serviceNode", value: {} } });
    for (const snapshot of [f.owner, f.detail]) {
      Object.assign(snapshot.targets[0]!, { workspaceId: "workspace", location });
      Object.assign(snapshot.workspaces[0]!, { trusted: true, location });
    }
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    const offline = f.makeClient();
    await offline.client.start();
    const input = plainTextMobileComposerDraft("Read from the pinned commit");
    const worktree = { onDemand: true as const, refreshRemote: false, sourceRef: "refs/heads/main" };
    await expect(offline.client.create("target", "Read offline", input, undefined, undefined, undefined, worktree)).resolves.toMatchObject({ queued: true });
    const id = offline.client.state.newTaskOutbox![0]!.operationId;
    expect(f.network.probeTargetWorktree).not.toHaveBeenCalled();
    offline.client.dispose();
    f.network.probeTargetWorktree.mockResolvedValue({ targetId: "target", eligibility: "eligible", canRefreshRemote: false, onDemandAvailable: stage !== "removed" });
    f.network.listTargetWorktreeSources.mockResolvedValue([{ ref: worktree.sourceRef, commit: "a".repeat(40), displayName: "main", current: true, remote: false }]);
    f.network.readSession.mockImplementation(async (_owner, sessionId) => {
      const detail = clone(SnapshotSchema, f.owner);
      detail.scope = create(SnapshotScopeSchema, { kind: { case: "session", value: { sessionId } } });
      detail.sessions = detail.sessions.filter(task => task.sessionId === sessionId);
      if (stage === "replaced" && detail.sessions[0]?.worktree) detail.sessions[0].worktree.leaseId = "other";
      return detail;
    });
    f.network.submit.mockImplementation(async (owner, operationId, mutation) => {
      toBinary(OperationMutationSchema, mutation);
      if (mutation.payload.case === "createSession") {
        expect(operationId).toBe(id);
        expect(mutation.payload.value).toMatchObject({ useWorktree: true, worktreeOnDemand: true, worktreeSourceRef: worktree.sourceRef });
        const session = create(SnapshotSchema, { sessions: [{ sessionId: "reserved", backendId: "backend", targetId: "target",
          state: SessionState.IDLE, permissionMode: PermissionMode.ASK, ordinaryInputRecovery: true, nativeBinding: { runtimeGeneration: nativeGeneration },
          worktree: { leaseId: "original", workspaceId: "checkout", sourceCommit: "a".repeat(40), state: SessionWorktreeState.ACTIVE, checkoutPending: true } }] }).sessions[0]!;
        f.owner.sessions.push(session);
        return create(OperationSchema, { operationId, connectionId: owner.connectionId, mutation, state: OperationState.SUCCEEDED,
          result: { createdTaskRuntimeGeneration: nativeGeneration, payload: { case: "session", value: session } } });
      }
      if (mutation.payload.case !== "sendInput") throw new Error("Unexpected queued operation");
      const item = admittedQueue(operationId, mutation.payload.value.input);
      item.sessionId = "reserved"; item.deliveryMode = QueueDeliveryMode.PROMPT;
      return create(OperationSchema, { operationId, connectionId: owner.connectionId, mutation, state: OperationState.SUCCEEDED,
        result: { payload: { case: "queueItem", value: item } } });
    });
    f.online();
    const { client } = f.makeClient();
    await client.start();
    await client.reconcile();
    await client.reconcile();
    expect(f.network.submit.mock.calls.map(([, , request]) => request.payload.case))
      .toEqual(stage === "removed" ? [] : stage === "replaced" ? ["createSession"] : ["createSession", "sendInput"]);
    if (stage === "removed") expect(await client.restoreQueuedNewTask(id)).toMatchObject({ input, worktree });
    if (stage === "replaced") {
      const disk = new MobileTaskOutboxStore(f.plain);
      await disk.load();
      expect(disk.records).toContainEqual(expect.objectContaining({
        sessionId: "reserved", input, reservation: expect.objectContaining({ leaseId: "original" }), attempted: false
      }));
    }
  });

  it.each(["committed", "running"])("recovers a %s offline creation during a live refresh before its old response arrives", async stage => {
    const f = await fixture(), offline = f.makeClient();
    await offline.client.start();
    const input = plainTextMobileComposerDraft("Queued once for the new task");
    await expect(offline.client.create("target", "Start offline", input)).resolves.toMatchObject({ queued: true });
    const creationId = offline.client.state.newTaskOutbox![0]!.operationId;
    offline.client.dispose();
    const sessionId = "created-during-refresh";
    let complete: (() => void) | undefined;
    f.network.readSession.mockImplementation(async (_owner, id) => create(SnapshotSchema, {
      ...f.owner, scope: create(SnapshotScopeSchema, { kind: { case: "session", value: { sessionId: id } } }),
      sessions: f.owner.sessions.filter(candidate => candidate.sessionId === id)
    }));
    let release: (() => void) | undefined;
    f.network.submit.mockImplementation(async (owner, operationId, mutation) => {
      if (mutation.payload.case === "createSession") {
        const session = create(SnapshotSchema, { sessions: [{ sessionId, backendId: "backend", targetId: "target",
          state: SessionState.IDLE, permissionMode: PermissionMode.ASK, ordinaryInputRecovery: true,
          nativeBinding: { runtimeGeneration: nativeGeneration } }] }).sessions[0]!;
        f.owner.sessions.push(session);
        const accepted = create(OperationSchema, { operationId, connectionId: owner.connectionId, mutation, state: OperationState.SUCCEEDED,
          result: { createdTaskRuntimeGeneration: nativeGeneration, payload: { case: "session", value: session } } });
        let visible = stage === "committed" ? accepted : create(OperationSchema, {
          operationId, connectionId: owner.connectionId, mutation, state: OperationState.RUNNING
        });
        f.network.getOperation.mockImplementation(async (_pairing, id) => id === creationId ? visible : undefined);
        f.network.waitOperation.mockImplementation(async () => {
          await new Promise<void>(resolve => { complete = resolve; });
          visible = accepted;
          return accepted;
        });
        await new Promise<void>(resolve => { release = resolve; });
        return accepted;
      }
      if (mutation.payload.case !== "sendInput") throw new Error("Unexpected queued operation");
      const item = admittedQueue(operationId, mutation.payload.value.input);
      item.sessionId = sessionId;
      item.deliveryMode = QueueDeliveryMode.PROMPT;
      return create(OperationSchema, { operationId, connectionId: owner.connectionId, mutation, state: OperationState.SUCCEEDED,
        result: { payload: { case: "queueItem", value: item } } });
    });
    f.online();
    const { client, newTaskDrafts } = f.makeClient();
    const opening = client.start();
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(client.state).toMatchObject({ status: "connected", busy: true });
      await client.refresh();
      expect(f.network.getOperation.mock.calls.map(([, id]) => id)).toContain(creationId);
      if (stage === "running") {
        expect(client.state.busy).toBe(false);
        expect(f.network.submit).toHaveBeenCalledOnce();
        expect(f.network.waitOperation).toHaveBeenCalledWith(expect.objectContaining({ connectionId: credential.connectionId }),
          creationId, expect.any(AbortSignal));
        await client.reconcile();
        expect(f.network.waitOperation).toHaveBeenCalledOnce();
        complete!();
        await vi.waitFor(() => expect(f.network.submit).toHaveBeenCalledTimes(2));
      } else expect(f.network.waitOperation).not.toHaveBeenCalled();
      expect(f.network.submit.mock.calls.map(([, id]) => id)).toEqual([creationId, creationId + "-first-input"]);
      expect(client.state).toMatchObject({ status: "connected", busy: false });
      await expect(newTaskDrafts.queuedCreations(credential.profileId)).resolves.toHaveLength(0);
    } finally { release?.(); await opening; }
    await client.reconcile();
    expect(f.network.submit.mock.calls.map(([, id, mutation]) => [id, mutation.payload.case]))
      .toEqual([[creationId, "createSession"], [creationId + "-first-input", "sendInput"]]);
    expect(f.network.submit.mock.calls[1]![2].payload.value).toMatchObject({ sessionId, input: {
      parts: [{ content: { case: "text", value: input.text } }]
    } });
  });

  it("keeps multiple offline creations separate and delivers each accepted first input after a cold reconnect", async () => {
    const f = await fixture(), offline = f.makeClient();
    await offline.client.start();
    expect(offline.client.state.status).toBe("offline");
    const projects = [
      { title: "First offline task", text: "First retained input" },
      { title: "Rejected offline task", text: "Keep rejected input editable" },
      { title: "Second offline task", text: "Second retained input" },
      { title: "Cancelled offline task", text: "Keep cancelled input editable" },
      { title: "Rebound offline task", text: "Keep input for the original binding" }
    ];
    const bytes = new TextEncoder().encode("Retained document");
    const sha256Hex = createHash("sha256").update(bytes).digest("hex");
    const attachment = { state: "local", kind: "file", attachmentId: "offline-new-task-file", fileName: "note.txt",
      mediaType: "text/plain", byteSize: bytes.byteLength, sha256Hex, capturedAtUnixMs: 1_000 } as const;
    await f.files.stageOwnedBytes(credential.profileId, attachment.attachmentId, bytes, sha256Hex);
    for (const [index, project] of projects.entries()) {
      const input = { ...plainTextMobileComposerDraft(project.text), attachments: index === 0 ? [attachment] : [] };
      await expect(offline.client.create("target", project.title, input)).resolves.toMatchObject({ queued: true });
    }
    const queued = offline.client.state.newTaskOutbox!;
    expect(queued.map(item => item.name)).toEqual(projects.map(project => project.title));
    const [first, rejected, second, cancelled, rebound] = queued;
    await offline.client.cancelQueuedNewTask(cancelled!.operationId);
    expect(f.network.submit).not.toHaveBeenCalled();
    expect(offline.newTaskDrafts.readSync({ profileId: credential.profileId })).toBeNull();
    offline.client.dispose();

    const receipts = new Map<string, Operation>();
    let lostFirstResponse = false;
    f.network.getOperation.mockImplementation(async (_owner, id) => receipts.get(id));
    f.network.readSession.mockImplementation(async (_owner, sessionId) => create(SnapshotSchema, {
      ...f.owner, scope: create(SnapshotScopeSchema, { kind: { case: "session", value: { sessionId } } }),
      sessions: f.owner.sessions.filter(candidate => candidate.sessionId === sessionId)
    }));
    f.network.submit.mockImplementation(async (owner, operationId, mutation) => {
      toBinary(OperationMutationSchema, mutation);
      const { payload } = mutation;
      if (payload.case === "createSession") {
        expect(owner).toMatchObject(credential);
        expect(payload.value.targetId).toBe("target");
        if (operationId === rejected!.operationId) {
          const denied = create(OperationSchema, { operationId, connectionId: owner.connectionId, state: OperationState.CONFLICT,
            mutation, error: { message: "Project rejected the original creation" } });
          receipts.set(operationId, denied);
          return denied;
        }
        expect([first!.operationId, second!.operationId, rebound!.operationId]).toContain(operationId);
        const session = create(SnapshotSchema, { sessions: [{ sessionId: `task-${operationId}`, backendId: "backend", targetId: "target",
          state: SessionState.IDLE, permissionMode: PermissionMode.ASK, ordinaryInputRecovery: true, nativeBinding: {
            runtimeGeneration: operationId === rebound!.operationId ? nativeGeneration + 1n : nativeGeneration
          } }] }).sessions[0]!;
        f.owner.sessions.push(session);
        const accepted = create(OperationSchema, { operationId, connectionId: owner.connectionId, mutation, state: OperationState.SUCCEEDED,
          result: { createdTaskRuntimeGeneration: nativeGeneration, payload: { case: "session", value: session } } });
        receipts.set(operationId, accepted);
        if (!lostFirstResponse && operationId === first!.operationId) {
          lostFirstResponse = true;
          throw new ConnectError("creation committed but response was lost", Code.Unavailable);
        }
        return accepted;
      }
      if (payload.case !== "sendInput") throw new Error("Unexpected queued task mutation");
      const item = admittedQueue(operationId, payload.value.input);
      item.sessionId = payload.value.sessionId;
      item.deliveryMode = QueueDeliveryMode.PROMPT;
      const accepted = create(OperationSchema, { operationId, connectionId: owner.connectionId, mutation, state: OperationState.SUCCEEDED,
        result: { payload: { case: "queueItem", value: item } } });
      receipts.set(operationId, accepted);
      return accepted;
    });
    f.online();
    const { client, newTaskDrafts } = f.makeClient();
    await client.start();
    await client.reconcile();
    await client.reconcile();
    expect(lostFirstResponse).toBe(true);
    const createCalls = f.network.submit.mock.calls.filter(([, , mutation]) => mutation.payload.case === "createSession");
    expect(createCalls.map(([, id]) => id)).toEqual([first!.operationId, rejected!.operationId, second!.operationId, rebound!.operationId]);
    const messages = f.network.submit.mock.calls.flatMap(([, operationId, mutation]) =>
      mutation.payload.case === "sendInput" ? [{ operationId, sessionId: mutation.payload.value.sessionId,
        text: mutation.payload.value.input?.parts.flatMap(({ content }) => content.case === "text" ? [content.value] : []).join(""),
        files: mutation.payload.value.input?.parts.flatMap(({ content }) => content.case === "file" ? [content.value.sha256Hex] : [])
      }] : []);
    expect(messages).toEqual(expect.arrayContaining([
      { operationId: `${first!.operationId}-first-input`, sessionId: `task-${first!.operationId}`, text: projects[0]!.text, files: [sha256Hex] },
      { operationId: `${second!.operationId}-first-input`, sessionId: `task-${second!.operationId}`, text: projects[2]!.text, files: [] }
    ]));
    expect(messages).toHaveLength(2);
    expect(f.network.uploadBlob).toHaveBeenCalledOnce();
    expect(client.state.selectedId).toBe("session");
    const retained = await newTaskDrafts.queuedCreations(credential.profileId);
    expect(retained.map(({ draft }) => draft.input.text)).toEqual([projects[1]!.text, projects[3]!.text, projects[4]!.text]);
    await expect(client.restoreQueuedNewTask(cancelled!.operationId)).resolves.toMatchObject({ input: { text: projects[3]!.text } });
    await expect(newTaskDrafts.queuedCreations(credential.profileId)).resolves.toHaveLength(2);
  });

  it.each(["lost", "foreign", "unknown", "different operation", "different target", "cancelled"] as const)(
    "never resubmits an offline creation from a stale queue read after cancellation (%s)", async fault => {
      const f = await fixture(), offline = f.makeClient();
      await offline.client.start();
      const input = plainTextMobileComposerDraft("Keep my unsent first input");
      await expect(offline.client.create("target", "Queued once", input)).resolves.toMatchObject({ queued: true });
      const { operationId } = offline.client.state.newTaskOutbox![0]!;
      offline.client.dispose();

      const cancel = vi.fn<NonNullable<MobileNetwork["cancelSessionCreation"]>>(async (owner, id, mutation) =>
        create(OperationSchema, { operationId: id, connectionId: owner.connectionId, mutation, state: OperationState.CANCELLED }));
      cancel.mockImplementationOnce(async (owner, id, mutation) => {
        if (fault === "lost") throw new Error("Missing cancellation");
        const result = create(OperationSchema, { operationId: fault === "different operation" ? "other" : id,
          connectionId: fault === "foreign" ? "another" : owner.connectionId,
          mutation: clone(OperationMutationSchema, mutation), state: fault === "unknown" ? OperationState.FAILED : OperationState.CANCELLED,
          ...(fault === "unknown" && { error: { code: "EFFECT_OUTCOME_UNKNOWN" } }) });
        if (fault === "different target" && result.mutation?.payload.case === "createSession") {
          result.mutation.payload.value.targetId = "other";
        }
        return result;
      });
      Object.assign(f.network, { cancelSessionCreation: cancel });
      f.network.submit.mockRejectedValue(new Error("Missing creation receipt"));
      f.online();
      const { client, newTaskDrafts } = f.makeClient();
      await client.start();
      expect(client.state.newTaskOutbox).toMatchObject([{ operationId, state: "confirming", cancellable: true }]);
      expect(f.network.submit).toHaveBeenCalledOnce();
      const mutation = f.network.submit.mock.calls[0]![2];
      const list = newTaskDrafts.queuedCreations.bind(newTaskDrafts);
      let release!: () => void;
      vi.spyOn(newTaskDrafts, "queuedCreations").mockImplementationOnce(async profileId => {
        const snapshot = await list(profileId);
        await new Promise<void>(resolve => { release = resolve; });
        return snapshot;
      });
      const stale = client.reconcile();
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      let publish!: () => void;
      vi.mocked(newTaskDrafts.queuedCreations).mockImplementationOnce(async profileId => {
        const snapshot = await list(profileId);
        await new Promise<void>(resolve => { publish = resolve; });
        return snapshot;
      });
      const staleProjection = client.refreshQueuedNewTasks();
      await vi.waitFor(() => expect(publish).toBeTypeOf("function"));
      const expected = [{ operationId, state: fault === "cancelled" ? "needs-review" : "confirming", cancellable: false }];
      try {
        const cancellation = client.cancelQueuedNewTask(operationId);
        if (fault === "cancelled") await cancellation;
        else await expect(cancellation).rejects.toThrow();
        expect(cancel).toHaveBeenCalledWith(credential, operationId, mutation, expect.any(AbortSignal));
        if (fault !== "cancelled") {
          expect((await list(credential.profileId))[0]!.draft.submission).toMatchObject({ createOperationId: operationId, cancelRequested: true });
        }
        expect.soft(client.state.newTaskOutbox).toMatchObject(expected);
      } finally { release(); await stale; publish(); await staleProjection; }
      expect(f.network.submit).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(client.state.newTaskOutbox).toMatchObject(expected);
      client.dispose();

      const restarted = f.makeClient().client;
      await restarted.start();
      expect(cancel).toHaveBeenCalledTimes(fault === "cancelled" ? 1 : 2);
      expect(cancel).toHaveBeenLastCalledWith(credential, operationId, mutation, expect.any(AbortSignal));
      expect(f.network.submit).toHaveBeenCalledOnce();
      await restarted.refreshQueuedNewTasks();
      expect(restarted.state.newTaskOutbox).toMatchObject([{ operationId, state: "needs-review", cancellable: false }]);
      await expect(restarted.restoreQueuedNewTask(operationId)).resolves.toMatchObject({ input, name: "Queued once" });
    });

  it("retires an offline cancellation if the phone leaves the foreground while reading its original draft", async () => {
    const f = await fixture(), { client, newTaskDrafts } = f.makeClient();
    await client.start();
    await client.create("target", "Still queued", plainTextMobileComposerDraft("Keep on original device"));
    const { operationId } = client.state.newTaskOutbox![0]!;
    const read = newTaskDrafts.read.bind(newTaskDrafts);
    let release!: () => void;
    vi.spyOn(newTaskDrafts, "read").mockImplementationOnce(async identity => {
      const current = await read(identity);
      await new Promise<void>(resolve => { release = resolve; });
      return current;
    });
    const cancellation = client.cancelQueuedNewTask(operationId);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    client.setForeground(false);
    release();
    await cancellation;
    expect(f.network.submit).not.toHaveBeenCalled();
    expect((await new MobileNewTaskDraftStore(f.plain).queuedCreations(credential.profileId))[0]!.draft)
      .toMatchObject({ submission: { createOperationId: operationId, phase: "creating" }, input: { text: "Keep on original device" } });
  });

  it("uses the same offline inbox operation online for a schedule-only read and verifies the returned task", async () => {
    const f = await fixture(), { client } = f.makeClient();
    const task = f.owner.sessions[0]!;
    task.inboxCompletion = create(SessionInboxCompletionSchema, { retentionKey: "binding" });
    const schedule = create(ScheduleSchema, { scheduleId: "bound", sessionId: task.sessionId, recentRuns: [
      { sessionId: task.sessionId, triggerId: "11", outcome: ScheduleRunOutcome.FAILED, finishedAt: { seconds: 1n } },
      { sessionId: task.sessionId, triggerId: "12", outcome: ScheduleRunOutcome.SKIPPED, finishedAt: { seconds: 1n } },
      { sessionId: task.sessionId, triggerId: "13", outcome: ScheduleRunOutcome.RUNNING }
    ] });
    f.owner.schedules.push(schedule);
    f.online();
    await client.start();
    const seen = mobileInboxRead(f.owner, task)!;
    expect(seen.choice.runs).toEqual([{ scheduleId: "bound", triggerId: "11" }]);
    const source = client.inboxReadSourceKey()!;
    expect(source).toBeTruthy();
    f.network.submit.mockImplementationOnce(async (cred, operationId) => create(OperationSchema, {
      operationId, connectionId: cred.connectionId, state: OperationState.SUCCEEDED, result: { payload: { case: "acknowledgement", value: {} } } }));
    await expect(client.markInboxRead(source, seen)).rejects.toThrow("receipt");
    f.network.submit.mockImplementationOnce(async (cred, operationId, mutation) => create(OperationSchema, {
      operationId, connectionId: cred.connectionId, mutation, state: OperationState.SUCCEEDED, result: { payload: { case: "acknowledgement", value: {} } } }));
    expect(await client.markInboxRead(source, seen)).toBe(true);
    expect(f.network.submit.mock.calls[1]![2]).toMatchObject({ payload: { case: "applyOfflineInboxIntent", value: { choice: {
      case: "read", value: { intent: SessionAttentionAcknowledgementIntent.UNSPECIFIED, runs: [{ triggerId: "11" }] } } } } });
    expect(client.offlineInboxEntries()).toEqual([]);
    task.inboxCompletion.retentionKey = "rebound";
    expect(await client.markInboxRead(source, seen)).toBe(false);
    expect(f.network.submit).toHaveBeenCalledTimes(2);
  });

  it.each([SessionAttentionKind.ERROR, SessionAttentionKind.DONE])("preserves an offline inbox read through cold launch with its exact cursor and schedule occurrence (%s)", async kind => {
    const f = await fixture(), first = f.makeClient();
    const task = f.owner.sessions[0]!;
    task.inboxCompletion = create(SessionInboxCompletionSchema, { retentionKey: "original-binding" });
    f.owner.backends[0]!.capabilities!.capabilities.push(create(CapabilitySchema, { name: "session.attention", support: CapabilitySupport.SUPPORTED }));
    const cursor = { generation: serviceEpoch, sequence: 10n, opaqueToken: "original-cursor" };
    task.attention = create(SessionAttentionSchema, { kind, unread: true, attentionCursor: cursor, updatedAt: { seconds: 1n, nanos: 250_000_000 } });
    f.owner.schedules.push(create(ScheduleSchema, { scheduleId: "bound", sessionId: "session", state: ScheduleState.ENABLED, recentRuns: [
      { sessionId: "session", triggerId: "101", outcome: ScheduleRunOutcome.INTERRUPTED, finishedAt: { seconds: 1n, nanos: 500_000_000 } },
      { sessionId: "other", triggerId: "102", outcome: ScheduleRunOutcome.FAILED, finishedAt: { seconds: 2n } }] }));
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    await first.client.start();
    const observed = mobileInboxRead(f.owner, task)!;
    const source = first.client.inboxReadSourceKey()!;
    expect(source).toBeTruthy();
    expect(await first.client.markInboxRead("another connection", observed)).toBe(false);
    expect(await first.client.markInboxRead(source, { ...observed, generation: "100" })).toBe(false);
    expect(await first.client.markInboxRead(source, observed)).toBe(true);
    expect(f.network.submit).not.toHaveBeenCalled();
    const projected = first.client.offlineInboxProjection()!;
    expect(projected.sessions[0]).toMatchObject({ archived: false, attention: { unread: false } });
    expect(projected.sessions[0]!.snooze).toBeUndefined();
    expect(projected.schedules[0]!.recentRuns.map(run => !!run.readAt)).toEqual([true, false]);
    expect(first.client.state.owner!.sessions[0]!.attention!.unread).toBe(true);
    expect(await first.client.markInboxRead(source, observed)).toBe(false);
    const active = first.client.state.owner!.sessions[0]!.attention!.attentionCursor!;
    active.sequence++;
    expect(first.client.offlineInboxProjection()!.sessions[0]!.attention!.unread).toBe(true);
    active.sequence--;
    const [queued] = first.client.offlineInboxEntries();
    expect(await first.client.cancelOfflineInbox(queued!.operationId)).toBe(true);
    expect(first.client.offlineInboxProjection()!.sessions[0]!.attention!.unread).toBe(true);
    expect(await first.client.markInboxRead(source, observed)).toBe(true);
    const operationId = first.client.offlineInboxEntries()[0]!.operationId;
    first.client.dispose();
    f.network.submit.mockImplementationOnce(async (cred, operationId, mutation) => create(OperationSchema, {
      operationId, connectionId: cred.connectionId, mutation, state: OperationState.SUCCEEDED, result: { payload: { case: "acknowledgement", value: {} } } }));
    f.online();
    const second = f.makeClient(); await second.client.start();
    await vi.waitFor(() => expect(f.network.submit).toHaveBeenCalledTimes(1));
    expect(f.network.submit.mock.calls[0]?.slice(0, 3)).toMatchObject([credential, operationId, {
      payload: { case: "applyOfflineInboxIntent", value: { sessionId: "session", runtimeGeneration: nativeGeneration,
        retentionKey: "original-binding", choice: { case: "read", value: { throughCursor: cursor, runs: [
          { scheduleId: "bound", triggerId: "101", dismissFailure: true }],
          intent: kind === SessionAttentionKind.ERROR ? SessionAttentionAcknowledgementIntent.EXPLICIT : SessionAttentionAcknowledgementIntent.VIEWED } } } }
    }]);
    await vi.waitFor(() => expect(second.client.offlineInboxEntries()).toEqual([]));
    expect(await second.client.markInboxRead(source, observed)).toBe(false);
  });

  it("restores a pending offline inbox reopen from cold storage and sends its exact handled time on the original connection", async () => {
    const f = await fixture(), first = f.makeClient();
    const view = { keepOpen: true, showCompleted: true, handledAt: 3400, retentionKey: "route" };
    f.owner.sessions[0]!.inboxCompletion = create(SessionInboxCompletionSchema, {
      ...view, handledAt: { seconds: 3n, nanos: 400_000_000 }
    });
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    await first.client.start();
    expect(await first.client.queueOfflineInbox("session", nativeGeneration, "reopen", { ...view, handledAt: 3399 })).toBe(false);
    expect(await first.client.queueOfflineInbox("session", nativeGeneration, "complete", view)).toBe(false);
    expect(await first.client.queueOfflineInbox("session", nativeGeneration, "reopen", view)).toBe(true);
    expect(first.client.offlineInboxProjection()?.sessions[0]?.archived).toBe(false);
    const [queued] = first.client.offlineInboxEntries();
    expect(queued).toMatchObject({ choice: "reopen", handledAt: 3400, retentionKey: "route" });
    first.client.dispose();
    f.network.submit.mockImplementationOnce(async (cred, operationId, mutation) => create(OperationSchema, {
      operationId, connectionId: cred.connectionId, mutation, state: OperationState.SUCCEEDED }));
    f.online();
    const second = f.makeClient(); await second.client.start();
    await vi.waitFor(() => expect(f.network.submit).toHaveBeenCalledTimes(1));
    expect(f.network.submit.mock.calls[0]?.slice(0, 3)).toMatchObject([credential, queued!.operationId, {
      payload: { case: "applyOfflineInboxIntent", value: { sessionId: "session", runtimeGeneration: nativeGeneration,
        retentionKey: "route", choice: { case: "reopen", value: { seconds: 3n, nanos: 400_000_000 } } } }
    }]);
    await vi.waitFor(() => expect(second.client.offlineInboxEntries()).toEqual([]));
  });

  it("uses the guarded offline inbox mutation for an online subscribed task and refuses when its schedule is disabled", async () => {
    const f = await fixture();
    const schedule = create(ScheduleSchema, { scheduleId: "bound", sessionId: "session", state: ScheduleState.ENABLED, version: { revision: { value: 5n } } });
    f.owner.schedules.push(schedule);
    f.network.submit.mockImplementationOnce(async (cred, operationId, mutation) => create(OperationSchema, { operationId, connectionId: cred.connectionId,
      mutation, state: OperationState.SUCCEEDED, result: { payload: { case: "session", value: f.owner.sessions[0]! } } }));
    f.online();
    const { client } = f.makeClient();
    await client.start();
    expect(await client.completeRetainedInboxTask("session", nativeGeneration, 1250)).toBe(true);
    expect(f.network.submit.mock.calls[0]?.[2]).toMatchObject({ preconditions: [
      { entity: { kind: EntityKind.SESSION, id: "session" }, expectedRevision: { value: 9n }, expectedGeneration: nativeGeneration },
      { entity: { kind: EntityKind.SCHEDULE, id: "bound" }, expectedRevision: { value: 5n } }],
      payload: { case: "applyOfflineInboxIntent", value: { sessionId: "session", choice: { case: "complete" }, basedOnActivityAt: { seconds: 1n, nanos: 250_000_000 } } } });
    schedule.state = ScheduleState.DISABLED;
    await client.refresh();
    await expect(client.completeRetainedInboxTask("session", nativeGeneration, 1250)).rejects.toThrow("changed");
    expect(f.network.submit).toHaveBeenCalledOnce();
    expect(client.state.pending).toEqual([]);
  });
  it.each([SessionState.RUNNING, SessionState.RECOVERING])("keeps an active task out of the offline inbox completion queue (state %i)", async state => {
    const f = await fixture();
    f.owner.sessions[0]!.state = state;
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    const { client } = f.makeClient();
    await client.start();
    expect(client.canQueueOfflineInbox()).toBe(true);
    expect(await client.queueOfflineInbox("session", nativeGeneration, "complete")).toBe(false);
    expect(client.offlineInboxEntries()).toEqual([]);
    expect(client.offlineInboxProjection()?.sessions[0]?.archived).toBe(false);
    expect(await client.queueOfflineInbox("session", nativeGeneration, "indefinitely")).toBe(true);
  });
  it.each(["indefinitely", "complete"] as const)("recovers an offline inbox choice from the authenticated cached task on the original phone (%s)", async choice => {
    const f = await fixture(), first = f.makeClient();
    f.owner.sessions[0]!.attention = create(SessionAttentionSchema, { kind: SessionAttentionKind.DONE, unread: true, updatedAt: { seconds: 1n, nanos: 250_000_000 } });
    f.owner.schedules.push(create(ScheduleSchema, { scheduleId: "bound", sessionId: "session", state: ScheduleState.ENABLED, recentRuns: [
      { sessionId: "session", outcome: ScheduleRunOutcome.INTERRUPTED, finishedAt: { seconds: 1n, nanos: 500_000_000 } },
      { sessionId: "other", outcome: ScheduleRunOutcome.FAILED, finishedAt: { seconds: 2n } }] }));
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    await first.client.start();
    expect(first.client.canQueueOfflineInbox()).toBe(true);
    expect(await first.client.queueOfflineInbox("session", nativeGeneration + 1n, "complete")).toBe(false);
    expect(await first.client.queueOfflineInbox("session", nativeGeneration, choice)).toBe(true);
    if (choice === "complete") expect(first.client.offlineInboxProjection()?.sessions[0]?.archived).toBe(true);
    else expect(first.client.offlineInboxProjection()?.sessions[0]?.snooze?.setAt).toBeDefined();
    const [queued] = first.client.offlineInboxEntries();
    expect(queued).toMatchObject({ sent: false, activityAt: choice === "complete" ? 1500 : 1000, generation: nativeGeneration.toString() });
    expect(f.network.submit).not.toHaveBeenCalled();
    first.client.dispose();
    f.network.submit.mockImplementationOnce(async (cred, operationId, mutation) => create(OperationSchema, {
      operationId, connectionId: cred.connectionId, mutation, state: OperationState.SUCCEEDED }));
    f.online();
    const second = f.makeClient(); await second.client.start();
    await vi.waitFor(() => expect(f.network.submit).toHaveBeenCalledTimes(1));
    expect(f.network.submit.mock.calls[0]?.slice(0, 3)).toMatchObject([credential, queued!.operationId, {
      payload: { case: "applyOfflineInboxIntent", value: { sessionId: "session", runtimeGeneration: nativeGeneration, choice: { case: choice } } }
    }]);
    await vi.waitFor(() => expect(second.client.offlineInboxEntries()).toEqual([]));
  });

  it.each([false, true])("queues on cold prepared-route outage and recovers the original input on the verified backup (already saved=%s)", async alreadySaved => {
    const f = await preparedFixture(), first = f.makeClient();
    vi.mocked(resolvePreparedConnection).mockRejectedValueOnce(new ConnectError("Both prepared routes are offline", Code.Unavailable));
    const loadCredential = vi.spyOn(f.storage, "loadCredential");
    await first.client.start();
    expect(first.client.state).toMatchObject({ status: "offline", selectedId: "session", origin: f.pinned.origin });
    expect(loadCredential).not.toHaveBeenCalled();
    expect(f.network.inspect).not.toHaveBeenCalled();
    expect(first.client.canQueueTaskInput()).toBe(true);
    await first.client.send(plainTextMobileComposerDraft("From the original task"), { operationId: "offline-backup" });
    const [queued] = first.client.taskOutboxItems();
    expect(queued).toMatchObject({ state: "queued", owner: { origin: f.pinned.origin } });
    expect(f.network.submit).not.toHaveBeenCalled();
    first.client.dispose();

    const store = new MobileTaskOutboxStore(f.plain);
    for (const owner of [{ ...queued!.owner, origin: "https://unauthorized.example" }, { ...queued!.owner, deviceId: "another-device" }]) {
      const id = `foreign-${owner.deviceId}`;
      await store.add({ ...queued!, owner, id, operationId: id });
    }
    if (alreadySaved) await f.storage.saveConnection({ ...f.pinned, origin: f.backup.origin, entryId: f.backup.id, transportKind: f.backup.kind });
    vi.mocked(resolvePreparedConnection).mockImplementationOnce(async (owner, saved, readKey, supported) => {
      expect(owner).toMatchObject({ profileId: credential.profileId, serverId: node.serverId, deviceId: credential.deviceId, endpointPublicKey: f.pinned.endpointPublicKey });
      const entry = connectionEntryCandidates(saved, supported).find(entry => entry.id === f.backup.id)!;
      const authKey = await readKey();
      expect(authKey).toBe(credential.authKey);
      return { entry, authKey: authKey!, failures: [], saved };
    });
    f.online(); f.publishHistory(false);
    const reopened = f.makeClient();
    vi.spyOn(reopened.client, "refreshConnectionEntries").mockResolvedValue(undefined);
    await reopened.client.start();
    expect(reopened.client.state).toMatchObject({ status: "connected", origin: f.backup.origin, selectedId: "session" });
    expect(reopened.client.taskOutboxItems().map(record => [record.operationId, record.state])).toEqual([["offline-backup", "accepted"]]);
    expect(f.network.submit.mock.calls.map(([cred, id, mutation]) => [cred.origin, id, mutation.preconditions[0]?.expectedGeneration]))
      .toEqual([[f.backup.origin, "offline-backup", nativeGeneration]]);
    const durable = new MobileTaskOutboxStore(f.plain); await durable.load();
    expect(durable.records.filter(record => record.state === "queued").map(record => record.owner))
      .toEqual([{ ...queued!.owner, origin: "https://unauthorized.example" }, { ...queued!.owner, deviceId: "another-device" }]);
  });

  it.each(["identity", "revoked"] as const)("retires the cached task when prepared-route verification reports %s", async failure => {
    const f = await preparedFixture(), { client } = f.makeClient();
    vi.mocked(resolvePreparedConnection).mockRejectedValueOnce(failure === "identity" ? new EndpointTrustError()
      : new ConnectError("Device revoked", Code.Unauthenticated));
    await client.start();
    expect(client.state.status).toBe(failure === "identity" ? "unpaired" : "revoked");
    expect(client.canQueueTaskInput()).toBe(false);
    expect(await f.cache.load(f.pinned, "session")).toBeUndefined();
    expect(f.network.submit).not.toHaveBeenCalled();
  });

  it.each(["inspect", "owner", "detail"])("reconnects a saved pairing when a retired %s read ignores cancellation", async phase => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    expect(client.state.status).toBe("offline");
    const operationId = "resume-after-" + phase;
    await client.send(plainTextMobileComposerDraft("Queued once"), { operationId });
    let release: (() => void) | undefined;
    const block = async () => { await new Promise<void>(resolve => { release = resolve; }); };
    const { inspect, readOwner, readSession } = f.network;
    if (phase === "inspect") inspect.mockImplementationOnce(async () => { await block(); return node; });
    if (phase === "owner") readOwner.mockImplementationOnce(async owner => { await block(); return readOwner(owner); });
    if (phase === "detail") readSession.mockImplementationOnce(async (owner, id) => { await block(); return readSession(owner, id); });
    f.online();
    const retired = client.refresh();
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(client.state.status).toBe("connecting");
      expect(f.network.submit).not.toHaveBeenCalled();
      client.setForeground(false);
      client.setForeground(true);
      await vi.waitFor(() => expect(client.taskOutboxItems()).toMatchObject([{ operationId, state: "accepted" }]));
    } finally { release?.(); await retired; }
    expect(client.state).toMatchObject({ status: "connected", selectedId: "session", activeProfileId: credential.profileId });
    expect(f.network.submit.mock.calls.map(([, id]) => id)).toEqual([operationId]);
  });

  it.each([
    ["preparation", "foreground"], ["confirmation", "foreground"],
    ["preparation", "refresh"], ["confirmation", "refresh"]
  ])("resumes the original queue while a retired %s is still blocked on %s", async (phase, transition) => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    const operationId = "retired-flight-" + phase;
    await client.send(plainTextMobileComposerDraft("Queued once"), { operationId });
    const readOwner = f.network.readOwner.getMockImplementation()!;
    let release: (() => void) | undefined;
    const block = async () => { await new Promise<void>(resolve => { release = resolve; }); };
    if (phase === "preparation") {
      f.network.readOwner.mockImplementation(async pairing => {
        if (client.state.status === "connected" && client.state.busy && !release) await block();
        return readOwner(pairing);
      });
    } else {
      f.network.submit.mockImplementationOnce(async (_owner, id, mutation) => {
        const accepted = receipt(id, mutation);
        f.network.getOperation.mockResolvedValue(accepted);
        await block();
        return accepted;
      });
    }
    f.online();
    const retired = client.refresh();
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(client.taskOutboxItems()).toMatchObject([{ operationId, state: phase === "confirmation" ? "confirming" : "queued" }]);
      if (transition === "refresh") await client.refresh();
      else {
        client.setForeground(false);
        client.setForeground(true);
      }
      await vi.waitFor(() => expect(client.taskOutboxItems()).toMatchObject([{ operationId, state: "accepted" }]));
      expect(client.state).toMatchObject({ status: "connected", busy: false });
      if (phase === "confirmation") expect(f.network.getOperation.mock.calls.some(([, id]) => id === operationId)).toBe(true);
    } finally { release?.(); await retired; }
    expect(f.network.submit.mock.calls.map(([, id]) => id)).toEqual([operationId]);
    expect(client.taskOutboxItems()).toMatchObject([{ operationId, state: "accepted" }]);
  });

  it.each(["accepted", "immediate", "foreign", "changed", "retired"])("follows an in-progress send without reissuing it or adopting a different receipt (%s)", async stage => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    const id = "accepted-before-delivery";
    await client.send(plainTextMobileComposerDraft("Queued once"), { operationId: id });
    let finish!: () => void;
    f.network.submit.mockImplementationOnce(async (owner, operationId, mutation) => {
      const completed = receipt(operationId, mutation);
      const running = create(OperationSchema, { operationId, mutation, connectionId: owner.connectionId, state: OperationState.ACCEPTED });
      f.network.getOperation.mockResolvedValue(running);
      f.network.waitOperation.mockImplementationOnce(async () => {
        if (stage !== "immediate") await new Promise<void>(resolve => { finish = resolve; });
        f.network.getOperation.mockResolvedValue(completed);
        if (stage === "foreign") return create(OperationSchema, { ...completed, connectionId: "other" });
        if (stage === "changed") {
          const different = clone(OperationSchema, completed);
          different.mutation!.preconditions[0]!.expectedGeneration++;
          return different;
        }
        return completed;
      });
      return running;
    });
    f.online();
    await client.refresh();
    if (stage === "immediate") {
      await vi.waitFor(() => expect(client.taskOutboxItems()).toMatchObject([{ operationId: id, state: "accepted" }]));
      expect(client.state.busy).toBe(false);
      expect(f.network.waitOperation).toHaveBeenCalledOnce();
      expect(f.network.submit).toHaveBeenCalledOnce();
      return;
    }
    expect(client.state.busy).toBe(false);
    expect(client.taskOutboxItems()).toMatchObject([{ operationId: id, state: "confirming" }]);
    expect(f.network.waitOperation).toHaveBeenCalledOnce();
    await client.reconcile();
    expect(f.network.waitOperation).toHaveBeenCalledOnce();
    const reads = f.network.getOperation.mock.calls.length;
    if (stage === "retired") {
      client.setForeground(false);
      expect(f.network.waitOperation.mock.calls[0]![2]!.aborted).toBe(true);
    }
    finish();
    await f.network.waitOperation.mock.results[0]!.value;
    if (stage === "accepted") {
      await vi.waitFor(() => expect(client.taskOutboxItems()).toMatchObject([{ operationId: id, state: "accepted" }]));
    } else {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.network.getOperation).toHaveBeenCalledTimes(reads);
      expect(client.taskOutboxItems()).toMatchObject([{ operationId: id, state: "confirming" }]);
    }
    expect(f.network.submit).toHaveBeenCalledOnce();
  });

  it("retains multiple offline sends before clearing the composer, then restarts and dispatches their original operations in order", async () => {
    const f = await fixture(), first = f.makeClient(); await first.client.start();
    expect(first.client.state.status).toBe("offline"); expect(first.client.canQueueTaskInput()).toBe(true);
    await first.client.send(plainTextMobileComposerDraft("First"), { operationId: "offline-first" });
    await first.client.send(plainTextMobileComposerDraft("Second"), { operationId: "offline-second", deliveryMode: QueueDeliveryMode.FOLLOW_UP });
    expect(first.client.taskOutboxItems().map(item => item.input.text)).toEqual(["First", "Second"]);
    expect(await first.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" })).toBeNull();
    expect(f.network.submit).not.toHaveBeenCalled();
    expect(f.values.get("joko.mobile.task-outbox.v1")).not.toContain(credential.authKey);
    first.client.dispose(); f.online(); const recovered = f.makeClient(); await recovered.client.start();
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["offline-first", "offline-second"]);
    expect(f.network.submit.mock.calls.map(call => call[2].preconditions[0]?.expectedGeneration)).toEqual([nativeGeneration, nativeGeneration]);
    expect(f.network.submit.mock.calls[1]?.[2].payload.value).toMatchObject({ deliveryMode: QueueDeliveryMode.FOLLOW_UP,
      overrides: { permissionMode: PermissionMode.ASK, planMode: false } });
    expect(recovered.client.taskOutboxItems().map(item => item.state)).toEqual(["accepted", "accepted"]);
    await recovered.client.refresh();
    expect(recovered.client.taskOutboxItems()).toEqual([]);
  });

  it.each(["history delayed", "detail write failed"] as const)(
    "retains only the accepted first online text until its exact history is cached (%s)", async mode => {
      const f = await fixture(), first = f.makeClient();
      f.online();
      await first.client.start();
      const operationId = "first-online-text", ordinarySourceKey = first.client.taskHeaderSourceKey();
      expect(ordinarySourceKey).toBeTruthy();
      const identity = { profileId: credential.profileId, sessionId: "session" };
      const input = plainTextMobileComposerDraft("The accepted message");
      const newer = plainTextMobileComposerDraft("My next draft");
      f.publishHistory(mode !== "history delayed");
      if (mode === "detail write failed") f.failCacheWrite("detail");
      confirmFirstOnlineSend(f);
      const duringWrite: string[] = [];
      f.interceptWrite(async body => {
        if (!body.includes(operationId)) return;
        duringWrite.push(...first.client.state.pending.map(item => item.operationId));
        if (mode === "history delayed") {
          first.drafts.save(identity, newer);
          await first.drafts.flush(identity);
        }
      });
      expect(await first.client.send(input, { operationId, ordinarySourceKey })).toBe(true);
      f.interceptWrite();
      expect(duringWrite).toEqual([operationId]);
      expect(first.client.state.pending).toEqual([]);
      const expectedDraft = mode === "history delayed" ? newer : null;
      expect(await first.drafts.readDurable(identity)).toEqual(expectedDraft);
      const [copy] = first.client.taskOutboxItems();
      expect(copy).toMatchObject({ operationId, state: "accepted", attempted: true, input, storageIds: [],
        queueReceipt: { queueItemId: `queue-${operationId}`, runId: `run-${operationId}` } });
      expect(copy?.queueReceipt?.historyEventId).toBe(mode === "history delayed" ? undefined : `history-${operationId}`);
      expect(f.values.get("joko.mobile.task-outbox.v1")).not.toContain(credential.authKey);
      expect((await f.cache.load(profileFromCredential(credential), "session"))?.detail?.timeline).toEqual([]);
      first.client.dispose();

      f.online(false);
      const cold = f.makeClient();
      await cold.client.start();
      expect(cold.client.state.status).toBe("offline");
      expect(cold.client.taskOutboxItems()).toEqual([copy]);
      expect(await cold.drafts.readDurable(identity)).toEqual(expectedDraft);
      await expect(cold.client.retryTaskOutbox(operationId)).rejects.toThrow("Only a failed");
      f.failCacheWrite();
      f.online();
      const accepted = f.detail.queueItems[0]!.input!;
      f.detail.timeline = [acceptedHistory(operationId, accepted, 11)];
      await cold.client.refresh();
      expect(cold.client.taskOutboxItems()).toEqual([]);
      expect((await f.cache.load(profileFromCredential(credential), "session"))?.detail?.timeline.map(event => event.eventId))
        .toEqual([`history-${operationId}`]);
      expect(f.network.submit.mock.calls.map(call => call[1])).toEqual([operationId]);
      expect(f.network.getOperation).not.toHaveBeenCalled();
    });

  it.each([true, false])("retains an online Queue acceptance only for the host's ordinary task role (%s)", async ordinary => {
    const f = await fixture(), first = f.makeClient();
    f.owner.sessions[0]!.ordinaryInputRecovery = ordinary;
    f.detail.sessions[0]!.ordinaryInputRecovery = ordinary;
    const earlierInput = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Earlier task input" } }] });
    const prior = acceptedHistory("prior", earlierInput, 8);
    f.detail.timeline = [prior];
    f.online();
    f.publishHistory(false);
    await first.client.start();
    const operationId = "ordinary-host-accepted", input = plainTextMobileComposerDraft("An original accepted prompt");
    confirmFirstOnlineSend(f, operation => {
      const result = operation.result!.payload;
      if (result.case !== "queueItem") throw new Error("Missing the original Queue admission");
      result.value.state = f.detail.queueItems[0]!.state = QueueItemState.ACCEPTED;
      if (ordinary) f.owner.sessions[0]!.version!.revision!.value += 1n;
    });
    await expect(first.client.send(input, { operationId, ...(ordinary ? {} : { ordinarySourceKey: first.client.taskHeaderSourceKey() }) }))
      .resolves.toBe(true);
    first.client.dispose();
    f.owner.sessions[0]!.version = f.detail.sessions[0]!.version;

    const cold = f.makeClient();
    await cold.client.start();
    const records = cold.client.taskOutboxItems(), visible = cold.client.state.detail!.timeline;
    expect(cold.client.state.detail?.queueItems[0]?.state).toBe(QueueItemState.ACCEPTED);
    if (ordinary) {
      expect(records).toMatchObject([{ operationId, input, state: "accepted", timelineAnchor: { precedingEventIds: [prior.eventId] } }]);
      expect(projectMobilePendingOutboxRows(timelineRows(visible), records, true, visible).map(row => row.id))
        .toEqual(["message-prior", `optimistic-user:${operationId}`]);
    } else {
      expect(records).toEqual([]);
    }
    expect(f.network.submit).toHaveBeenCalledOnce();
  });

  it.each(["lookup", "snapshot operation", "terminal run"] as const)(
    "keeps the accepted online text through an empty task snapshot despite a successful %s", async evidence => {
      const f = await fixture(), first = f.makeClient();
      f.online();
      await first.client.start();
      const operationId = "empty-after-acceptance", input = plainTextMobileComposerDraft("Keep my accepted input");
      f.publishHistory(false);
      confirmFirstOnlineSend(f, operation => {
        f.detail.queueItems = [];
        f.network.getOperation.mockResolvedValue(operation);
        if (evidence === "snapshot operation") f.detail.operations = [operation];
        if (evidence === "terminal run") f.detail.runs = [create(RunSchema, {
          runId: `run-${operationId}`, sessionId: "session", backendId: "backend", targetId: "target",
          sourceQueueItemId: `queue-${operationId}`, state: RunState.SUCCEEDED, version: { generation: nativeGeneration }
        })];
      });
      expect(await first.client.send(input, { operationId, ordinarySourceKey: first.client.taskHeaderSourceKey() })).toBe(true);
      expect(first.client.state.detail).toMatchObject({ queueItems: [], timeline: [] });
      expect(first.client.state.pending).toEqual([]);
      expect(first.client.taskOutboxItems()).toMatchObject([{ operationId, input, state: "accepted" }]);
      first.client.dispose();

      f.online(false);
      const cold = f.makeClient();
      await cold.client.start();
      expect(cold.client.state.status).toBe("offline");
      expect(cold.client.state.detail).toMatchObject({ queueItems: [], timeline: [] });
      expect(projectMobilePendingOutboxRows([], cold.client.taskOutboxItems(), false, [])).toMatchObject([
        { operationId, text: input.text, pendingSend: { phase: "accepted" } }
      ]);
      await expect(cold.client.retryTaskOutbox(operationId)).rejects.toThrow("Only a failed");

      const mutation = f.network.submit.mock.calls[0]![2].payload;
      if (mutation.case !== "sendInput") throw new Error("Missing original input");
      const history = acceptedHistory(operationId, mutation.value.input!, 12);
      const other = acceptedHistory(operationId, mutation.value.input!, 11);
      other.eventId = "different-run-history";
      other.identity!.runId = "another-run";
      f.detail.timeline = [other];
      f.detail.resumeCursor = other.cursor;
      f.online();
      await cold.client.refresh();
      expect(cold.client.taskOutboxItems()).toMatchObject([{ operationId, input, state: "accepted" }]);
      f.detail.timeline = [other, history];
      f.detail.resumeCursor = history.cursor;
      await cold.client.refresh();
      const disk = new MobileTaskOutboxStore(f.plain);
      await disk.load();
      expect(disk.records).toEqual([]);
      const cached = await f.cache.load(profileFromCredential(credential), "session");
      expect(cached?.detail?.timeline.find(event => event.eventId === history.eventId)?.identity?.runId).toBe(`run-${operationId}`);
      expect(f.network.submit.mock.calls.map(call => call[1])).toEqual([operationId]);
      expect(f.network.getOperation).not.toHaveBeenCalled();
    });

  it("keeps the original pending ID and draft when the accepted online copy cannot be written", async () => {
    const f = await fixture(), { client, drafts } = f.makeClient();
    f.online();
    await client.start();
    const operationId = "accepted-before-local-failure", ordinarySourceKey = client.taskHeaderSourceKey();
    const input = plainTextMobileComposerDraft("Do not send twice");
    confirmFirstOnlineSend(f);
    f.failWrite(true);
    expect(await client.send(input, { operationId, ordinarySourceKey })).toBe(true);
    expect(client.state.error).toContain(`Check operation ${operationId}; do not send it again`);
    expect(client.taskOutboxItems()).toEqual([]);
    expect(client.state.pending).toMatchObject([{ kind: "send", operationId, state: "unknown" }]);
    expect(await f.storage.loadPending()).toMatchObject([{ kind: "send", operationId }]);
    expect(await drafts.readDurable({ profileId: credential.profileId, sessionId: "session" })).toEqual(input);
    await expect(client.send(input, { operationId: "duplicate", ordinarySourceKey })).rejects.toThrow("previous input has an unknown result");
    f.failWrite(false);
    f.network.getOperation.mockResolvedValue(receipt(operationId, f.network.submit.mock.calls[0]![2]));
    await client.reconcile();
    expect(f.network.getOperation).toHaveBeenCalledWith(credential, operationId, expect.any(AbortSignal));
    expect(client.state.pending).toEqual([]);
    expect(f.network.submit).toHaveBeenCalledOnce();
  });

  it("retains the original structured input and committed attachment after an online admission and cold reopen", async () => {
    const f = await fixture(), first = f.makeClient();
    f.online();
    f.publishHistory(false);
    await first.client.start();
    const operationId = "online-structured-input";
    const body = insertMobilePastedText(emptyMobileComposerDraft(), { start: 0, end: 0 }, "Original pasted block", "paste-atom").draft;
    const bytes = new TextEncoder().encode("Original attachment content");
    const sha256Hex = createHash("sha256").update(bytes).digest("hex");
    const attachment = { state: "local", attachmentId: "online-attachment", kind: "file", fileName: "original.txt", mediaType: "text/plain",
      byteSize: bytes.byteLength, sha256Hex, capturedAtUnixMs: 1_000 } as const;
    await f.files.stageOwnedBytes(credential.profileId, attachment.attachmentId, bytes, sha256Hex);
    confirmFirstOnlineSend(f);
    expect(await first.client.send({ ...body, attachments: [attachment] }, { operationId, ordinarySourceKey: first.client.taskHeaderSourceKey() })).toBe(true);
    const [original] = first.client.taskOutboxItems();
    expect(original).toMatchObject({ operationId, state: "accepted", attempted: true,
      input: { text: body.text, atoms: body.atoms, attachments: [{ ...attachment, state: "uploaded", blobId: expect.any(String) }] } });
    first.client.dispose();

    f.online(false);
    const cold = f.makeClient();
    await cold.client.start();
    expect(cold.client.taskOutboxItems()).toEqual([original]);
    expect(projectMobilePendingOutboxRows([], cold.client.taskOutboxItems(), false, [])[0]?.pendingSend?.input).toEqual(original?.input);
    await expect(cold.client.retryTaskOutbox(operationId)).rejects.toThrow("Only a failed");
    f.detail.timeline = [acceptedHistory(operationId, f.detail.queueItems[0]!.input!, 11)];
    f.online();
    await cold.client.refresh();
    expect(cold.client.taskOutboxItems()).toEqual([]);
    expect(f.network.submit.mock.calls.map(([, id]) => id)).toEqual([operationId]);
  });

  it.each(["unverified source", "separate action", "changed mutation", "changed input", "changed generation"] as const)(
    "does not create an online accepted copy for %s", async mismatch => {
      const f = await fixture(), { client } = f.makeClient();
      f.online();
      f.publishHistory(false);
      await client.start();
      const ordinarySourceKey = mismatch === "unverified source" ? "another-task" : client.taskHeaderSourceKey();
      confirmFirstOnlineSend(f, operation => {
        const queue = operation.result!.payload;
        if (queue.case !== "queueItem") throw new Error("Missing test queue receipt");
        if (mismatch === "changed mutation") operation.mutation!.preconditions[0]!.expectedGeneration++;
        if (mismatch === "changed input") queue.value.input = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Other" } }] });
        if (mismatch === "changed generation") queue.value.version!.generation++;
      });
      const draft = plainTextMobileComposerDraft("Original input");
      await client.send(draft, { operationId: "no-accepted-copy", ordinarySourceKey, keepComposerDraft: mismatch === "separate action" });
      expect(f.network.submit).toHaveBeenCalledOnce();
      const store = new MobileTaskOutboxStore(f.plain);
      await store.load();
      expect(store.records).toEqual([]);
    });

  it("restores the original accepted input before its own early reply on a cold offline open without resending", async () => {
    const f = await fixture(), first = f.makeClient();
    const operationId = "reply-before-history";
    f.detail.sessions[0]!.state = SessionState.RUNNING;
    await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
    await first.client.start();
    await first.client.send(plainTextMobileComposerDraft("Sent from this phone"), { operationId });
    expect(first.client.taskOutboxItems()[0]?.timelineAnchor).toBeUndefined();
    f.detail.sessions[0]!.state = SessionState.IDLE;
    f.publishHistory(false);
    f.online();
    await first.client.refresh();

    const input = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Sent from this phone" } }] });
    const history = acceptedHistory(operationId, input, 12);
    const unrelated = acceptedHistory("other", input, 11);
    unrelated.identity!.operationId = operationId;
    unrelated.identity!.queueItemId = history.identity!.queueItemId; // Same operation and Queue, wrong Run.
    const reply = create(EventSchema, { eventId: "reply", identity: { ...history.identity!, sequence: 13n },
      cursor: { opaqueToken: "event-13", generation: serviceEpoch, sequence: 13n },
      payload: { kind: { case: "messageCompleted", value: { role: MessageRole.ASSISTANT, messageId: "answer",
        blocks: [{ content: { case: "text", value: "An answer" } }] } } } });
    f.detail.timeline = [unrelated, reply];
    f.detail.resumeCursor = reply.cursor;
    await first.client.refresh();
    first.client.dispose();
    f.online(false);
    const reopened = f.makeClient();
    await reopened.client.start();
    expect(reopened.client.state.status).toBe("offline");
    const records = reopened.client.taskOutboxItems(), events = reopened.client.state.detail!.timeline;
    expect(records).toMatchObject([{ operationId, state: "accepted", queueReceipt: {
      queueItemId: `queue-${operationId}`, runId: `run-${operationId}`, acceptedSequence: "10" } }]);
    const projected = projectMobilePendingOutboxRows(timelineRows(events), records, false, events);
    expect(mobileWorkItems(projected, false).map(row => row.id)).toEqual(["message-other", `optimistic-user:${operationId}`, "answer"]);
    expect(projected[1]).toMatchObject({ optimistic: true, operationId, completed: false, pendingSend: { phase: "accepted" } });

    for (const state of ["confirming", "failed"] as const) {
      const unsettled = records.map(record => ({ ...record, state }));
      expect(projectMobilePendingOutboxRows(timelineRows([reply]), unsettled, true, [reply]).map(row => row.id))
        .toEqual(["answer", `optimistic-user:${operationId}`]);
    }

    for (const mismatch of [{ operationId: "other" }, { queueItemId: "other" }, { runId: "other" },
      { sessionId: "other" }, { backendId: "other" }, { targetId: "other" }, { generation: nativeGeneration + 1n }]) {
      const foreign = clone(EventSchema, reply);
      Object.assign(foreign.identity!, mismatch);
      expect(projectMobilePendingOutboxRows(timelineRows([foreign]), records, false, [foreign]).map(row => row.id))
        .toEqual(["answer", `optimistic-user:${operationId}`]);
    }

    f.detail.timeline = [history, reply];
    f.failCacheWrite("detail");
    f.online();
    await reopened.client.refresh();
    const live = reopened.client.state.detail!.timeline;
    expect(reopened.client.taskOutboxItems()[0]?.queueReceipt?.historyEventId).toBe(history.eventId);
    expect(projectMobilePendingOutboxRows(timelineRows(live), reopened.client.taskOutboxItems(), true, live))
      .toEqual(timelineRows(live));
    f.failCacheWrite();
    await reopened.client.refresh();
    expect(reopened.client.taskOutboxItems()).toEqual([]);
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual([operationId]);
    expect(f.network.getOperation).not.toHaveBeenCalled();
  });

  it.each(["observed predecessor", "known empty task", "busy task"] as const)(
    "restores outbox timeline placement after cold reconnect (%s)", async initial => {
      const f = await fixture(), first = f.makeClient(), operationId = "anchored-original-input";
      const input = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Earlier task input" } }] });
      const prior = acceptedHistory("prior", input, 8), later = acceptedHistory("later", input, 11);
      const initialHistory = initial === "known empty task" ? [] : [prior];
      f.detail.timeline = initialHistory;
      if (initial === "busy task") f.detail.sessions[0]!.state = SessionState.RUNNING;
      await f.cache.save(profileFromCredential(credential), node, f.owner, f.detail);
      await first.client.start();
      await first.client.send(plainTextMobileComposerDraft("Keep my original placement"), { operationId });
      const [waiting] = first.client.taskOutboxItems();
      expect(waiting?.state).toBe("queued");
      const anchor = initial === "observed predecessor" ? { precedingEventIds: [prior.eventId],
        after: { generation: serviceEpoch.toString(), sequence: "8" } }
        : initial === "known empty task" ? { firstInSession: true } : undefined;
      expect(waiting?.timelineAnchor).toEqual(anchor);
      const events = [...initialHistory, later], localRow = `optimistic-user:${operationId}`;
      expect(projectMobilePendingOutboxRows(timelineRows(events), [waiting!], false, events).at(-1)?.id).toBe(localRow);
      first.client.dispose();

      f.publishHistory(false);
      f.detail.sessions[0]!.state = SessionState.IDLE;
      f.detail.timeline = events;
      f.detail.resumeCursor = later.cursor;
      f.online();
      const reconnected = f.makeClient();
      await reconnected.client.start();
      await reconnected.client.reconcile();
      expect(reconnected.client.taskOutboxItems()).toMatchObject([{ operationId, state: "accepted" }]);
      if (initial === "observed predecessor") {
        f.detail.queueItems[0]!.state = QueueItemState.ACCEPTED;
        await reconnected.client.refresh();
        expect(reconnected.client.state.detail?.queueItems[0]?.state).toBe(QueueItemState.ACCEPTED);
      }
      reconnected.client.dispose();
      f.online(false);
      const cold = f.makeClient();
      await cold.client.start();
      const records = cold.client.taskOutboxItems(), visible = cold.client.state.detail!.timeline;
      expect(records[0]?.timelineAnchor).toEqual(anchor);
      if (initial === "observed predecessor") {
        expect(records[0]?.queueReceipt?.queueItemId).toBe(cold.client.state.detail?.queueItems[0]?.queueItemId);
      }
      expect(projectMobilePendingOutboxRows(timelineRows(visible), records, false, visible).map(row => row.id)).toEqual(
        initial === "observed predecessor" ? ["message-prior", localRow, "message-later"]
          : initial === "known empty task" ? [localRow, "message-later"] : ["message-prior", "message-later", localRow]);
      if (initial === "observed predecessor") {
        expect(projectMobilePendingOutboxRows(timelineRows([later]), records, false, [later]).map(row => row.id))
          .toEqual([localRow, "message-later"]);
        const foreign = clone(EventSchema, prior), restarted = clone(EventSchema, later);
        foreign.identity!.targetId = "other-target";
        restarted.cursor!.generation++;
        expect(projectMobilePendingOutboxRows(timelineRows([foreign, restarted]), records, false, [foreign, restarted]).map(row => row.id))
          .toEqual(["message-prior", "message-later", localRow]);
      }
      expect(f.network.submit.mock.calls.map(([, id]) => id)).toEqual([operationId]);
      const history = acceptedHistory(operationId, f.detail.queueItems[0]!.input!, 12);
      f.detail.timeline = [...events, history];
      f.detail.resumeCursor = history.cursor;
      f.online();
      await cold.client.refresh();
      expect(cold.client.taskOutboxItems()).toEqual([]);
      expect(f.network.submit).toHaveBeenCalledOnce();
    });

  it.each(["detail", "manifest"] as const)("keeps an accepted input across a failed offline %s write and hands it to disk once", async (failure) => {
    const f = await fixture(), first = f.makeClient();
    await first.client.start();
    const operationId = "accepted-before-cache";
    await first.client.send(plainTextMobileComposerDraft("Keep this accepted message"), { operationId });
    f.publishHistory(false);
    f.online();
    await first.client.refresh();
    expect(first.client.taskOutboxItems()[0]).toMatchObject({ state: "accepted", operationId,
      queueReceipt: { queueItemId: `queue-${operationId}`, runId: `run-${operationId}` } });
    expect(first.client.state.detail?.timeline).toEqual([]);
    expect(await first.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" })).toBeNull();
    await expect(first.client.retryTaskOutbox(operationId)).rejects.toThrow("Only a failed");
    await expect(first.client.cancelTaskOutbox(first.client.taskOutboxItems().find(item => item.operationId === operationId)!)).rejects.toThrow("original operation");

    const input = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Keep this accepted message" } }] });
    const history = acceptedHistory(operationId, input, 11);
    const unrelated = clone(EventSchema, history);
    unrelated.eventId = "different-queue-history";
    unrelated.identity!.queueItemId = "different-queue";
    f.detail.timeline.push(unrelated);
    await first.client.refresh();
    expect(first.client.taskOutboxItems()[0]?.state).toBe("accepted");
    expect(projectMobilePendingOutboxRows(timelineRows([unrelated]), first.client.taskOutboxItems(), true, [unrelated])).toHaveLength(2);
    f.detail.timeline = [history];
    f.failCacheWrite(failure);
    await first.client.refresh();
    expect(first.client.state.error).toContain(`Offline ${failure} write failed`);
    const liveRows = timelineRows(first.client.state.detail!.timeline);
    expect(projectMobilePendingOutboxRows(liveRows, first.client.taskOutboxItems(), true, first.client.state.detail!.timeline)).toEqual(liveRows);
    expect(first.client.taskOutboxItems()[0]?.queueReceipt?.historyEventId).toBe(history.eventId);
    const previous = await f.cache.load(profileFromCredential(credential), "session");
    expect(previous?.detail?.timeline.map(event => event.eventId)).toEqual([unrelated.eventId]);

    first.client.dispose();
    f.online(false);
    const reopened = f.makeClient();
    await reopened.client.start();
    expect(reopened.client.state.status).toBe("offline");
    expect(projectMobilePendingOutboxRows([], reopened.client.taskOutboxItems(), false, [])).toEqual([
      expect.objectContaining({ text: "Keep this accepted message", pendingSend: expect.objectContaining({ phase: "accepted" }) })
    ]);
    f.failCacheWrite();
    f.online();
    await reopened.client.refresh();
    expect(reopened.client.taskOutboxItems()).toEqual([]);
    const cached = await f.cache.load(profileFromCredential(credential), "session");
    expect(cached?.detail?.timeline.map(event => event.eventId)).toEqual([history.eventId]);
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual([operationId]);
    expect(f.network.getOperation).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "edited", "generation", "deleted"] as const)("retires an accepted local copy when its host input is %s", async outcome => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    await client.send(plainTextMobileComposerDraft("Original queued content"), { operationId: "accepted-queue" });
    f.publishHistory(false);
    f.online();
    await client.refresh();
    expect(client.taskOutboxItems()[0]?.state).toBe("accepted");
    if (outcome === "cancelled") f.detail.queueItems[0]!.state = QueueItemState.CANCELLED;
    if (outcome === "edited") f.detail.queueItems[0]!.input = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Edited" } }] });
    if (outcome === "generation") {
      f.owner.sessions[0]!.nativeBinding!.runtimeGeneration += 1n;
      f.detail.sessions[0]!.nativeBinding!.runtimeGeneration += 1n;
    }
    if (outcome === "deleted") f.owner.sessions = [];
    await client.refresh();
    const store = new MobileTaskOutboxStore(f.plain); await store.load();
    expect(store.records).toEqual([]);
    expect(f.network.submit).toHaveBeenCalledTimes(1);
  });

  it.each(["owner", "state", "input"] as const)("recovers the saved connection and valid sends when another outbox %s is damaged", async (field) => {
    const f = await fixture(), first = f.makeClient();
    await first.client.start();
    await first.client.send(plainTextMobileComposerDraft("First valid input"), { operationId: "good-first" });
    await first.client.send(plainTextMobileComposerDraft("Second valid input"), { operationId: "good-second" });
    const [before, after] = first.client.taskOutboxItems();
    const foreign = { ...before!, id: "bad-record", operationId: "bad-operation",
      owner: { ...before!.owner, profileId: "another-profile", serverId: "another-node" } };
    const damaged = JSON.stringify({ ...foreign, [field]: null });
    const key = "joko.mobile.task-outbox.v1";
    f.values.set(key, `{"format":1,"records":[${JSON.stringify(before)},${damaged},${JSON.stringify(after)}]}`);
    first.client.dispose();
    f.online();
    const recovered = f.makeClient();
    await recovered.client.start();
    expect(recovered.client.state).toMatchObject({ status: "connected", selectedId: "session",
      activeProfileId: credential.profileId, automaticProfileId: credential.profileId });
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["good-first", "good-second"]);
    await recovered.client.refresh();
    expect(recovered.client.taskOutboxItems()).toEqual([]);
    expect(f.values.get(key)).toBe(`{"format":1,"records":[${damaged}]}`);
    await recovered.client.refreshSaved();
    expect(recovered.client.state.saved).toHaveLength(1);
  });

  it("leaves a durable editable composer and no queue item when the handoff write fails", async () => {
    const f = await fixture(), { client, drafts } = f.makeClient(); await client.start(); f.failWrite(true);
    await expect(client.send(plainTextMobileComposerDraft("Keep this input"))).rejects.toThrow("storage is full");
    expect(client.taskOutboxItems()).toEqual([]); expect(f.network.submit).not.toHaveBeenCalled();
    const key = { profileId: credential.profileId, sessionId: "session" };
    expect((await drafts.readDurable(key))?.text).toBe("Keep this input");
    client.dispose(); f.failWrite(false); f.online();
    const restarted = f.makeClient();
    await restarted.client.start();
    expect((await restarted.drafts.readDurable(key))?.text).toBe("Keep this input");
    expect(restarted.client.taskOutboxItems()).toEqual([]);
    expect(f.network.submit).not.toHaveBeenCalled();
  });

  it("only queries the original operation after a lost response and blocks following messages until that result is confirmed", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("First"), { operationId: "lost-result" });
    await client.send(plainTextMobileComposerDraft("Second"), { operationId: "after-result" });
    f.network.submit.mockRejectedValueOnce(new Error("Response lost after dispatch"));
    f.network.getOperation.mockRejectedValue(new Error("Operation query is unavailable"));
    f.online(); await client.refresh();
    expect(client.taskOutboxItems().map(item => item.state)).toEqual(["confirming", "queued"]);
    await client.reconcile(); await client.reconcile();
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["lost-result"]);
    expect(f.network.getOperation.mock.calls.map(call => call[1])).toEqual(["lost-result", "lost-result"]);
    await expect(client.retryTaskOutbox("lost-result")).rejects.toThrow("Only a failed");
    await expect(client.cancelTaskOutbox(client.taskOutboxItems().find(item => item.operationId === "lost-result")!)).rejects.toThrow("original operation");
    client.dispose(); const restarted = f.makeClient(); await restarted.client.start();
    expect(f.network.submit).toHaveBeenCalledTimes(1);
    const input = create(InputContentSchema, { parts: [{ content: { case: "text", value: "First" } }] });
    f.publishAccepted("lost-result", input);
    const original = receipt("lost-result", f.network.submit.mock.calls[0]![2]);
    f.network.getOperation.mockResolvedValue({ ...original, mutation: undefined });
    await restarted.client.reconcile();
    expect(f.network.submit).toHaveBeenCalledOnce();
    expect(restarted.client.taskOutboxItems().map(item => item.state)).toEqual(["confirming", "queued"]);
    f.network.getOperation.mockResolvedValue(original); await restarted.client.reconcile();
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["lost-result", "after-result"]);
    await restarted.client.refresh();
    expect(restarted.client.taskOutboxItems()).toEqual([]);
  });

  it("keeps terminal rejection failed until an explicit retry allocates a new operation identity", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Review this"), { operationId: "rejected-input" });
    f.network.submit.mockImplementationOnce(async (_owner, id, mutation) => receipt(id, mutation, OperationState.FAILED));
    f.online(); await client.refresh(); await client.reconcile();
    expect(client.taskOutboxItems()[0]).toMatchObject({ state: "failed", attempted: true, operationId: "rejected-input" });
    expect(f.network.submit).toHaveBeenCalledTimes(1);
    await client.retryTaskOutbox("rejected-input");
    expect(f.network.submit).toHaveBeenCalledTimes(2);
    await client.refresh();
    expect(f.network.submit.mock.calls[1]?.[1]).not.toBe("rejected-input"); expect(client.taskOutboxItems()).toEqual([]);
  });

  it.each(["identity", "old task"] as const)("opens the cached task during the pending %s read and adopts its exact connected detail", async held => {
    const f = await fixture(), { client } = f.makeClient();
    const secondId = "other-session";
    const secondSession = { ...f.owner.sessions[0]!, sessionId: secondId, displayName: "Other cached task" };
    f.owner.sessions.push(secondSession);
    const secondDetail = create(SnapshotSchema, { ...f.detail, snapshotId: "other-detail", sessions: [secondSession],
      scope: create(SnapshotScopeSchema, { kind: { case: "session", value: { sessionId: secondId, recentTimelineItems: 120 } } }) });
    await f.cache.save(profileFromCredential(credential), node, f.owner, secondDetail);
    f.network.readSession.mockImplementation(async (_credential, id) => clone(SnapshotSchema, id === secondId ? secondDetail : f.detail));
    f.online();
    let finishRead: (() => void) | undefined;
    if (held === "identity") f.network.inspect.mockImplementationOnce(() => new Promise(resolve => { finishRead = () => resolve(node); }));
    else f.network.readSession.mockImplementationOnce(() => new Promise(resolve => { finishRead = () => resolve(f.detail); }));
    const connecting = client.start();
    try {
      await vi.waitFor(() => { expect(finishRead).toBeDefined(); expect(client.canOpenCachedTaskWhileConnecting(secondId)).toBe(true); });
      expect(client.state.busy).toBe(true);
      expect(client.canOpenCachedTaskWhileConnecting("another-node-task")).toBe(false);
      await client.select(secondId);
      expect(client.state).toMatchObject({ selectedId: secondId, status: "connecting", detail: { sessions: [{ sessionId: secondId }] } });
      expect(f.network.readOwner).toHaveBeenCalledTimes(held === "identity" ? 0 : 1);
      expect(f.network.readSession.mock.calls.map(([, id]) => id)).toEqual(held === "identity" ? [] : ["session"]);
      expect(f.network.submit).not.toHaveBeenCalled();
    } finally { finishRead?.(); await connecting; }
    expect(client.state).toMatchObject({ selectedId: secondId, status: "connected", detail: { sessions: [{ sessionId: secondId }] } });
    expect(f.network.readSession.mock.calls.map(([, id]) => id)).toEqual(held === "identity" ? [secondId] : ["session", secondId]);
    expect(await f.storage.loadSelection(credential.profileId)).toBe(secondId);
  });

  it("authorizes only local draft edits for the exact cached task during reconnect", async () => {
    const f = await fixture(), { client } = f.makeClient();
    f.online(); await client.start();
    f.online(false); await client.refresh();
    expect(client.state.status).toBe("offline");
    expect(client.canQueueTaskInput()).toBe(true);
    expect(client.canEditRetainedTaskDraft()).toBe(false);
    let finish!: (value: NodeIdentity) => void;
    f.online();
    f.network.inspect.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const refreshing = client.refresh();
    try {
      await vi.waitFor(() => expect(client.state.status).toBe("connecting"));
      expect(client.canEditRetainedTaskDraft()).toBe(true);
      expect(client.canQueueTaskInput()).toBe(false);
      expect(f.network.submit).not.toHaveBeenCalled();
    } finally { finish?.(node); await refreshing; }
    expect(client.state.status).toBe("connected");
    expect(client.canEditRetainedTaskDraft()).toBe(false);
  });

  it("recovers a persisted confirming record with no durable server operation for explicit retry using the original identity", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Original operation"), { operationId: "not-admitted" }); client.dispose();
    const store = new MobileTaskOutboxStore(f.plain); await store.load();
    await store.update(store.records[0]!, { state: "confirming", attempted: true });
    f.online(); const restarted = f.makeClient(); await restarted.client.start();
    expect(f.network.getOperation).toHaveBeenCalledWith(credential, "not-admitted", expect.any(AbortSignal));
    expect(f.network.submit).not.toHaveBeenCalled();
    expect(restarted.client.taskOutboxItems()[0]).toMatchObject({ state: "failed", failureKind: "not-admitted", attempted: true });
    await expect(restarted.client.editTaskOutbox("not-admitted")).rejects.toThrow("Only an unsent or rejected");
    await expect(restarted.client.cancelTaskOutbox(restarted.client.taskOutboxItems().find(item => item.operationId === "not-admitted")!)).rejects.toThrow("may have been accepted");
    await restarted.client.reconcile(); expect(f.network.submit).not.toHaveBeenCalled();
    await restarted.client.retryTaskOutbox("not-admitted");
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["not-admitted"]);
    await restarted.client.refresh();
    expect(restarted.client.taskOutboxItems()).toEqual([]);
  });

  it("retains a failed unsubmitted record when backgrounding interrupts the durable dispatch marker", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Dispatch interrupted"), { operationId: "before-submit" });
    let release!: () => void, writing!: () => void;
    const written = new Promise<void>(resolve => { writing = resolve; });
    f.interceptWrite(async body => {
      if (!body.includes('"state":"confirming"')) return;
      writing(); await new Promise<void>(resolve => { release = resolve; });
    });
    f.online(); const connecting = client.refresh(); await written; client.setForeground(false);
    f.interceptWrite(); release(); await connecting;
    expect(f.network.submit).not.toHaveBeenCalled();
    const retained = new MobileTaskOutboxStore(f.plain); await retained.load();
    expect(retained.records[0]).toMatchObject({ state: "failed", attempted: false, failureKind: "preparation" });
    client.dispose(); const restarted = f.makeClient(); await restarted.client.start();
    expect(f.network.submit).not.toHaveBeenCalled();
    await restarted.client.retryTaskOutbox("before-submit");
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["before-submit"]);
  });

  it("rejects a changed native task generation without substituting the service epoch or silently retrying", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Original context"), { operationId: "old-native-context" });
    f.owner.sessions[0]!.nativeBinding!.runtimeGeneration = 9n; f.detail.sessions[0]!.nativeBinding!.runtimeGeneration = 9n;
    f.online(); await client.refresh(); await client.reconcile();
    expect(f.network.submit).not.toHaveBeenCalled();
    expect(client.taskOutboxItems()[0]).toMatchObject({ runtimeGeneration: "8", attempted: false, state: "failed" });
    expect(client.taskOutboxItems()[0]?.error).toContain("generation");
    await client.cancelTaskOutbox(client.taskOutboxItems().find(item => item.operationId === "old-native-context")!); expect(client.taskOutboxItems()).toEqual([]);
  });

  it("retries an uncertain original operation with identical wire bytes even after the task's native runtime changes", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Original context"), { operationId: "uncertain-original" });
    f.network.submit.mockRejectedValueOnce(new Error("Response lost")); f.online(); await client.refresh();
    const original = toBinary(OperationMutationSchema, f.network.submit.mock.calls[0]![2]);
    expect(f.network.submit.mock.calls[0]![2].payload).toMatchObject({ case: "sendInput", value: { requireOrdinaryTask: true } });
    await client.reconcile(); expect(client.taskOutboxItems()[0]?.failureKind).toBe("not-admitted");
    f.owner.sessions[0]!.nativeBinding!.runtimeGeneration = 9n; f.detail.sessions[0]!.nativeBinding!.runtimeGeneration = 9n;
    await client.retryTaskOutbox("uncertain-original");
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["uncertain-original", "uncertain-original"]);
    expect(toBinary(OperationMutationSchema, f.network.submit.mock.calls[1]![2])).toEqual(original);
  });

  it.each(["owner", "detail", "missing"] as const)("isolates old pending inputs when the ordinary role changes on %s", async source => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    const input = plainTextMobileComposerDraft("Private unsent message"), operationId = "retained-role";
    await client.send(input, { operationId });
    if (source === "owner") f.owner.sessions[0]!.ordinaryInputRecovery = false;
    else f.detail.sessions[0]!.ordinaryInputRecovery = source === "missing" ? undefined : false;
    f.online();
    await client.refresh();
    expect(f.network.submit).not.toHaveBeenCalled();
    expect(client.taskOutboxItems()).toMatchObject([{ operationId, input, state: "failed", attempted: false }]);
    expect(client.taskOutboxOwnerCurrent()).toBe(false);
    await expect(client.retryTaskOutbox(operationId)).rejects.toThrow("input owner");
    await expect(client.editTaskOutbox(operationId)).rejects.toThrow("Only an unsent");
    await client.cancelTaskOutbox(client.taskOutboxItems().find(item => item.operationId === operationId)!);
    expect(client.taskOutboxItems()).toEqual([]);
    expect(f.network.submit).not.toHaveBeenCalled();
  });

  it("rechecks the remote role before retrying an uncertain operation and still accepts a late original receipt", async () => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    const operationId = "uncertain-owner";
    await client.send(plainTextMobileComposerDraft("Do not transfer this input"), { operationId });
    f.network.submit.mockRejectedValueOnce(new Error("Response lost"));
    f.online();
    await client.refresh();
    await client.reconcile();
    expect(client.taskOutboxItems()[0]?.failureKind).toBe("not-admitted");
    const original = f.network.submit.mock.calls[0]![2];
    if (original.payload.case !== "sendInput") throw new Error("Missing original input.");
    const read = f.network.readSession.getMockImplementation()!;
    f.network.readSession.mockImplementation(async (...args) => {
      const observed = await read(...args);
      observed.sessions[0]!.ordinaryInputRecovery = false;
      return observed;
    });
    await client.retryTaskOutbox(operationId);
    expect(f.network.submit).toHaveBeenCalledOnce();
    expect(client.taskOutboxItems()[0]).toMatchObject({ operationId, attempted: true, failureKind: "not-admitted" });
    const accepted = receipt(operationId, original);
    f.network.getOperation.mockResolvedValue(accepted);
    await client.checkTaskOutbox(operationId);
    expect(f.network.submit).toHaveBeenCalledOnce();
    expect(client.state.taskOutbox?.some(record => record.state === "failed" || record.state === "confirming")).toBe(false);
  });

  it("requires the exact retained origin, server, connection, device and profile before resuming", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Bound to this node"), { operationId: "bound-input" });
    client.dispose(); const store = new MobileTaskOutboxStore(f.plain); await store.load();
    const original = store.records[0]!; await store.remove(original);
    for (const field of ["profileId", "origin", "serverId", "connectionId", "deviceId"] as const) {
      await store.add({ ...original, id: `foreign-${field}`, operationId: `foreign-${field}`,
        owner: { ...original.owner, [field]: field === "origin" ? "http://192.168.1.21:4318" : `other-${field}` } });
    }
    f.online(); const restarted = f.makeClient(); await restarted.client.start(); await restarted.client.reconcile();
    expect(f.network.submit).not.toHaveBeenCalled();
    const durable = new MobileTaskOutboxStore(f.plain); await durable.load(); expect(durable.records).toHaveLength(5);
  });

  it("copies attachment bytes per enqueue, verifies the copy and removes only that input's private files", async () => {
    const f = await fixture(), { client, drafts } = f.makeClient(); await client.start();
    const bytes = new TextEncoder().encode("Owned document"), hash = createHash("sha256").update(bytes).digest("hex");
    await f.files.stageOwnedBytes(credential.profileId, "composer-file", bytes, hash);
    const input = { ...plainTextMobileComposerDraft("Attached"), attachments: [{ state: "local" as const, attachmentId: "composer-file",
      kind: "file" as const, fileName: "note.txt", mediaType: "text/plain", byteSize: bytes.byteLength, sha256Hex: hash, capturedAtUnixMs: 1_000 }] };
    await client.send(input, { operationId: "attached-input" });
    const retained = client.taskOutboxItems()[0]!;
    expect(retained.storageIds).toHaveLength(1); expect(retained.storageIds[0]).not.toBe("composer-file");
    expect(f.blobs.has(f.fileKey(credential.profileId, "composer-file"))).toBe(false);
    const replacement = new TextEncoder().encode("New composer document"), replacementHash = createHash("sha256").update(replacement).digest("hex");
    await f.files.stageOwnedBytes(credential.profileId, "composer-file", replacement, replacementHash);
    drafts.save({ profileId: credential.profileId, sessionId: "session" }, plainTextMobileComposerDraft("New composer"));
    await drafts.flush({ profileId: credential.profileId, sessionId: "session" });
    await client.cancelTaskOutbox(retained);
    expect(f.blobs.has(f.fileKey(credential.profileId, retained.storageIds[0]!))).toBe(false);
    expect(f.blobs.get(f.fileKey(credential.profileId, "composer-file"))).toEqual(replacement);
    expect(drafts.readSync({ profileId: credential.profileId, sessionId: "session" })?.text).toBe("New composer");
  });

  it("revalidates the exact copied attachment digest before upload and retains a failed input for review", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    const bytes = new TextEncoder().encode("Owned bytes"), hash = createHash("sha256").update(bytes).digest("hex");
    await f.files.stageOwnedBytes(credential.profileId, "source", bytes, hash);
    await client.send({ ...plainTextMobileComposerDraft("Attached"), attachments: [{ state: "local", attachmentId: "source",
      kind: "file", fileName: "owned.txt", mediaType: "text/plain", byteSize: bytes.byteLength, sha256Hex: hash, capturedAtUnixMs: 1_000 }] },
    { operationId: "tampered-input" });
    const id = client.taskOutboxItems()[0]!.storageIds[0]!;
    f.blobs.set(f.fileKey(credential.profileId, id), Uint8Array.from(bytes, () => 0));
    f.online(); await client.refresh();
    expect(f.network.uploadBlob).not.toHaveBeenCalled(); expect(f.network.submit).not.toHaveBeenCalled();
    expect(client.taskOutboxItems()[0]).toMatchObject({ state: "failed", attempted: false });
    expect(client.taskOutboxItems()[0]?.error).toContain("SHA-256");
  });

  it("uploads the retained attachment after restart and cleans its owned bytes only after the original queue receipt", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    const bytes = new TextEncoder().encode("Owned document"), hash = createHash("sha256").update(bytes).digest("hex");
    await f.files.stageOwnedBytes(credential.profileId, "source", bytes, hash);
    await client.send({ ...plainTextMobileComposerDraft("Attached"), attachments: [{ state: "local", attachmentId: "source",
      kind: "file", fileName: "owned.txt", mediaType: "text/plain", byteSize: bytes.byteLength, sha256Hex: hash, capturedAtUnixMs: 1_000 }] },
    { operationId: "upload-after-restart" });
    const copiedId = client.taskOutboxItems()[0]!.storageIds[0]!; client.dispose();
    f.online(); const restarted = f.makeClient(); await restarted.client.start();
    expect(f.network.uploadBlob).toHaveBeenCalledWith(credential, expect.objectContaining({ uri: `file:///${credential.profileId}/${copiedId}`,
      sha256Hex: hash, fileName: "owned.txt", byteSize: bytes.byteLength }), expect.any(AbortSignal));
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["upload-after-restart"]);
    expect(restarted.client.taskOutboxItems()[0]?.state).toBe("accepted");
    expect(f.blobs.has(f.fileKey(credential.profileId, copiedId))).toBe(true);
    await restarted.client.refresh();
    expect(restarted.client.taskOutboxItems()).toEqual([]);
    expect(f.blobs.has(f.fileKey(credential.profileId, copiedId))).toBe(false);
  });

  it("reconciles an uploaded file after a lost response and cold restart only for its exact submitted mutation", async () => {
    const f = await fixture(), { client } = f.makeClient();
    await client.start();
    const bytes = new TextEncoder().encode("Exact offline file"), sha256Hex = createHash("sha256").update(bytes).digest("hex");
    await f.files.stageOwnedBytes(credential.profileId, "source", bytes, sha256Hex);
    const operationId = "file-then-lost-ack";
    await client.send({ ...plainTextMobileComposerDraft("Read the copy"), attachments: [
      { state: "local", kind: "file", fileName: "original.txt", attachmentId: "source", byteSize: bytes.byteLength,
        mediaType: "text/plain", sha256Hex, capturedAtUnixMs: 1_000 }
    ] }, { operationId });
    const copyId = client.taskOutboxItems()[0]!.storageIds[0]!;
    const retained = () => f.blobs.has(f.fileKey(credential.profileId, copyId));
    f.network.submit.mockRejectedValueOnce(new Error("Lost response after queue admission"));
    f.network.getOperation.mockRejectedValue(new Error("Not connected"));
    f.online();
    await client.refresh();
    const mutation = f.network.submit.mock.calls[0]![2], send = mutation.payload;
    if (send.case !== "sendInput" || !send.value.input) throw new Error("Missing file input.");
    const input = send.value.input;
    const upload = input.parts.find(part => part.content.case === "file")?.content;
    if (upload?.case !== "file") throw new Error("Missing upload.");
    expect(upload.value).toMatchObject({ fileName: "original.txt", sha256Hex, byteSize: BigInt(bytes.length) });
    expect(client.taskOutboxItems()[0]).toMatchObject({ state: "confirming", attempted: true,
      input: { attachments: [{ state: "uploaded", blobId: upload.value.blobId, sha256Hex }] } });
    client.dispose();
    const resumed = f.makeClient().client;
    await resumed.start();
    expect(retained()).toBe(true);
    expect(resumed.taskOutboxItems()[0]).toMatchObject({ operationId, storageIds: [copyId], state: "confirming" });
    const valid = receipt(operationId, mutation);
    const author = create(SharedTaskAuthorSchema, { shareId: "share", shareGeneration: 1n, memberId: "other-member",
      memberGeneration: 3n, sessionId: "session", displayName: "Participant" });
    for (const mismatch of ["operation author", "queue author", "missing mutation", "uploaded blob"] as const) {
      const wrong = clone(OperationSchema, valid), item = wrong.result!.payload;
      if (item.case !== "queueItem") throw new Error("Missing queue receipt.");
      if (mismatch === "operation author") wrong.sharedTaskAuthor = author;
      else if (mismatch === "queue author") item.value.sharedTaskAuthor = author;
      else if (mismatch === "missing mutation") wrong.mutation = undefined;
      else {
        const original = wrong.mutation!.payload;
        if (original.case !== "sendInput") throw new Error("Missing file mutation.");
        const file = original.value.input!.parts.find(part => part.content.case === "file")!.content;
        if (file.case !== "file") throw new Error("Missing file receipt.");
        file.value.blobId += "-other";
      }
      f.network.getOperation.mockResolvedValue(wrong);
      await resumed.reconcile();
      expect(resumed.taskOutboxItems()[0]?.state).toBe("confirming");
      expect(retained()).toBe(true);
    }
    f.network.getOperation.mockResolvedValue(valid);
    await resumed.reconcile();
    expect(resumed.taskOutboxItems()[0]).toMatchObject({ state: "accepted", queueReceipt: {
      queueItemId: `queue-${operationId}`, runId: `run-${operationId}` } });
    expect(retained()).toBe(true);
    const foreign = acceptedHistory(operationId, input, 9);
    const start = foreign.payload!.kind;
    if (start.case !== "messageStarted") throw new Error("Missing history.");
    start.value.sharedTaskAuthor = author;
    f.detail.timeline.push(foreign);
    await resumed.refresh();
    expect(retained()).toBe(true);
    f.detail.timeline.pop();
    f.publishAccepted(operationId, input);
    await resumed.refresh();
    expect(retained()).toBe(false);
    expect(resumed.taskOutboxItems()).toEqual([]);
    expect(f.network.uploadBlob).toHaveBeenCalledOnce();
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual([operationId]);
    expect(new Set(f.network.getOperation.mock.calls.map(call => call[1]))).toEqual(new Set([operationId]));
  });

  it("keeps file-before-text incoming-share ordering after making the outbox's private attachment copy", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    const batch = "10000000-0000-4000-8000-000000000001";
    const sourceId = mobileIncomingShareStorageId(batch, "20000000-0000-4000-8000-000000000002", 0);
    const textId = mobileIncomingShareStorageId(batch, "30000000-0000-4000-8000-000000000003", 1);
    const bytes = new TextEncoder().encode("Shared document"), hash = createHash("sha256").update(bytes).digest("hex");
    await f.files.stageOwnedBytes(credential.profileId, sourceId, bytes, hash);
    const draft = insertMobilePastedText(emptyMobileComposerDraft(), { start: 0, end: 0 }, "Following text", textId).draft;
    await client.send({ ...draft, attachments: [{ state: "local", attachmentId: sourceId, kind: "file", fileName: "shared.txt",
      mediaType: "text/plain", byteSize: bytes.byteLength, sha256Hex: hash, capturedAtUnixMs: 1_000 }] }, { operationId: "ordered-share" });
    const copyId = client.taskOutboxItems()[0]!.input.attachments[0]!.attachmentId;
    expect(copyId).not.toBe(sourceId);
    expect(parseMobileIncomingSharePartIdentity(copyId)).toEqual(parseMobileIncomingSharePartIdentity(sourceId));
    f.online(); await client.refresh();
    const mutation = f.network.submit.mock.calls[0]![2];
    expect(mutation.payload.case).toBe("sendInput");
    if (mutation.payload.case !== "sendInput") throw new Error("Expected sendInput");
    expect(mutation.payload.value.input?.parts.map(part => part.content.case)).toEqual(["file", "text"]);
  });

  it("waits for the same connection's pending extension-card edits before dispatch and retains failed form saves for review", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("After form edit"), { operationId: "after-card-form" });
    let scope = "", settle!: (ok: boolean) => void;
    const delivery = new Promise<boolean>(resolve => { settle = resolve; });
    const ownerResult = { connection: f.owner.connections[0]!, device: f.owner.devices[0]!, snapshot: f.owner };
    f.network.readOwner.mockImplementationOnce(async current => {
      scope = extensionCardFormDeliveryScope(current, "session"); trackExtensionCardFormDelivery(scope, "form-edit", delivery);
      return ownerResult;
    });
    f.online(); const connecting = client.refresh();
    try {
      await vi.waitFor(() => expect(f.network.readOwner).toHaveBeenCalledTimes(3));
      expect(f.network.submit).not.toHaveBeenCalled(); settle(false); await connecting;
      expect(f.network.submit).not.toHaveBeenCalled();
      expect(client.taskOutboxItems()[0]).toMatchObject({ state: "failed", attempted: false, failureKind: "preparation" });
    } finally { settle(false); if (scope) releaseExtensionCardFormDelivery(scope, "form-edit"); }
  });

  it("recovers an interrupted durable composer handoff once, without clearing a newer composer or duplicating a restored draft", async () => {
    const f = await fixture(), { client, drafts } = f.makeClient(); await client.start();
    const queued = plainTextMobileComposerDraft("Retained input"), newer = plainTextMobileComposerDraft("Newer input");
    drafts.save({ profileId: credential.profileId, sessionId: "session" }, newer);
    await drafts.flush({ profileId: credential.profileId, sessionId: "session" }); client.dispose();
    const store = new MobileTaskOutboxStore(f.plain);
    const record: MobileTaskOutboxRecord = { id: "staged-input", operationId: "staged-input", owner: profileFromCredential(credential),
      sessionId: "session", backendId: "backend", targetId: "target", runtimeGeneration: "8", createdAt: 1_000,
      deliveryMode: QueueDeliveryMode.PROMPT, permissionMode: PermissionMode.ASK, planMode: false,
      input: queued, storageIds: [], sourceDraft: queued, state: "staging", attempted: false };
    await store.add(record);
    const recovered = f.makeClient(); await recovered.client.start();
    expect(recovered.client.taskOutboxItems()[0]?.state).toBe("queued");
    expect((await recovered.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" }))?.text).toBe(newer.text);
    await recovered.client.editTaskOutbox(record.id);
    const restored = await recovered.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" });
    expect(restored?.text).toContain(queued.text); expect(restored?.text).toContain(newer.text);
    recovered.client.dispose(); const final = f.makeClient(); await final.client.start();
    expect(final.client.taskOutboxItems()).toEqual([]);
    expect((await final.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" }))?.text).toBe(restored?.text);
  });

  it("does not resume a staged old-owner handoff into a reused profile's composer", async () => {
    const f = await fixture(), { client, drafts } = f.makeClient(); await client.start();
    const input = plainTextMobileComposerDraft("Current owner's composer");
    drafts.save({ profileId: credential.profileId, sessionId: "session" }, input);
    await drafts.flush({ profileId: credential.profileId, sessionId: "session" }); client.dispose();
    const store = new MobileTaskOutboxStore(f.plain);
    await store.add({ id: "foreign-handoff", operationId: "foreign-handoff", owner: { ...profileFromCredential(credential), connectionId: "old-connection" },
      sessionId: "session", backendId: "backend", targetId: "target", runtimeGeneration: "8", createdAt: 1_000,
      deliveryMode: QueueDeliveryMode.PROMPT, permissionMode: PermissionMode.ASK, planMode: false,
      input: { ...input, text: "Previous owner's input" }, sourceDraft: input, storageIds: [], state: "staging", attempted: false });
    const recovered = f.makeClient(); await recovered.client.start();
    expect(recovered.client.taskOutboxItems()).toEqual([]);
    const retained = new MobileTaskOutboxStore(f.plain); await retained.load();
    expect(retained.records[0]).toMatchObject({ state: "staging", owner: { connectionId: "old-connection" } });
    expect((await recovered.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" }))?.text).toBe(input.text);
  });

  it("finishes an interrupted return to the composer after restart without duplicating its restored input", async () => {
    const f = await fixture(), { client, drafts } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("Return once"), { operationId: "return-to-composer" });
    drafts.save({ profileId: credential.profileId, sessionId: "session" }, plainTextMobileComposerDraft("Newer draft"));
    await drafts.flush({ profileId: credential.profileId, sessionId: "session" });
    f.interceptWrite(async body => { if (body.includes('"state":"restoring"')) f.failWrite(true); });
    await expect(client.editTaskOutbox("return-to-composer")).rejects.toThrow("storage is full");
    const restored = (await drafts.readDurable({ profileId: credential.profileId, sessionId: "session" }))!;
    expect(restored.text).toContain("Return once"); expect(restored.text).toContain("Newer draft");
    client.dispose(); f.interceptWrite(); f.failWrite(false); const restarted = f.makeClient(); await restarted.client.start();
    expect(restarted.client.taskOutboxItems()).toEqual([]);
    expect((await restarted.drafts.readDurable({ profileId: credential.profileId, sessionId: "session" }))?.text).toBe(restored.text);
    expect(f.network.submit).not.toHaveBeenCalled();
  });

  it("keeps the actual first-send time across slow staging and identifies only the failed upload slot after restart", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    const inputs = await Promise.all(["first", "second"].map(async (id, index) => {
      const bytes = new TextEncoder().encode(`Content ${index}`), hash = createHash("sha256").update(bytes).digest("hex");
      await f.files.stageOwnedBytes(credential.profileId, id, bytes, hash);
      return { state: "local" as const, attachmentId: id, kind: "file" as const, fileName: `${id}.txt`, mediaType: "text/plain",
        byteSize: bytes.byteLength, sha256Hex: hash, capturedAtUnixMs: 1_000 };
    }));
    const read = f.files.readOwnedBytes.bind(f.files);
    vi.spyOn(f.files, "readOwnedBytes").mockImplementation(async (...args) => { const result = await read(...args); f.setClock(9_000); return result; });
    const progress = vi.fn();
    await client.send({ ...plainTextMobileComposerDraft("Original input"), attachments: inputs }, { operationId: "partial-upload", onProgress: progress });
    const original = client.taskOutboxItems()[0]!;
    expect(original.createdAt).toBe(2_000); expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: "waiting", sentAt: 2_000 }));
    expect(projectMobilePendingOutboxRows([], [original], false, [])[0]?.pendingSend?.phase).toBe("waiting");
    expect(projectMobilePendingOutboxRows([], [original], true, [])[0]?.pendingSend?.phase).toBe("preparing");
    const upload = f.network.uploadBlob.getMockImplementation()!;
    f.network.uploadBlob.mockImplementationOnce(upload).mockRejectedValueOnce(new Error("Second file upload failed"));
    f.online(); await client.refresh();
    const failed = client.taskOutboxItems()[0]!;
    expect(failed).toMatchObject({ state: "failed", failureKind: "preparation", attempted: false, createdAt: 2_000,
      uploadAttachmentId: failed.input.attachments[1]!.attachmentId });
    expect(failed.input.attachments.map(item => item.state)).toEqual(["uploaded", "local"]);
    expect(projectMobilePendingOutboxRows([], [failed], true, [])[0]).toMatchObject({ startedAtMs: 2_000, pendingSend: {
      phase: "failed", attachmentId: failed.input.attachments[1]!.attachmentId } });
    expect(f.network.submit).not.toHaveBeenCalled(); client.dispose();
    const restored = f.makeClient(); await restored.client.start();
    expect(restored.client.taskOutboxItems()[0]).toMatchObject({ state: "failed", uploadAttachmentId: failed.input.attachments[1]!.attachmentId, createdAt: 2_000 });
    expect(f.network.uploadBlob).toHaveBeenCalledTimes(2);
    await restored.client.retryTaskOutbox("partial-upload");
    expect(f.network.uploadBlob.mock.calls.map(call => call[1].fileName)).toEqual(["first.txt", "second.txt", "second.txt"]);
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["partial-upload"]);
    await restored.client.refresh();
    expect(restored.client.taskOutboxItems()).toEqual([]);
  });

  it("persists the confirmed account choice with its queued input and never asks again while recovering original operations", async () => {
    const f = await fixture(), { client } = f.makeClient(); await client.start();
    await client.send(plainTextMobileComposerDraft("First input"), { operationId: "first-unknown" });
    f.network.submit.mockRejectedValueOnce(new Error("Original result lost")); f.network.getOperation.mockRejectedValue(new Error("Query temporarily unavailable"));
    f.online(); await client.refresh();
    const suggestionKey = `rebalance_${"c".repeat(64)}`;
    const read = vi.fn(async () => rebalanceSuggestionFixture(nativeGeneration, { suggestionKey }));
    (f.network as unknown as MobileNetwork).getTaskProviderGroupRebalance = read;
    const confirm = vi.fn(async () => ({ remember: true }));
    await client.send(plainTextMobileComposerDraft("Confirmed input"), { operationId: "second-confirmed", confirmRebalance: confirm });
    expect(client.taskOutboxItems()[1]?.providerGroupRebalance).toEqual({ suggestionKey, remember: true }); client.dispose();
    const restarted = f.makeClient(); await restarted.client.start();
    expect(restarted.client.taskOutboxItems()[1]?.providerGroupRebalance).toEqual({ suggestionKey, remember: true });
    f.network.getOperation.mockResolvedValue(receipt("first-unknown", f.network.submit.mock.calls[0]![2])); await restarted.client.reconcile();
    const sent = f.network.submit.mock.calls.find(call => call[1] === "second-confirmed")?.[2];
    expect(sent).toMatchObject({ payload: { case: "sendInput", value: { providerGroupRebalance: { suggestionKey, remember: true } } } });
    expect(read).toHaveBeenCalledOnce(); expect(confirm).toHaveBeenCalledOnce();
    expect(f.network.submit.mock.calls.map(call => call[1])).toEqual(["first-unknown", "second-confirmed"]);
  });

  it("settles an aged-out accepted outbox entry once it leaves queueItems behind a truncated tail timeline window", async () => {
    const f = await fixture(), first = f.makeClient();
    await first.client.start();
    const operationId = "aged-out-accepted";
    await first.client.send(plainTextMobileComposerDraft("Sent before long stream"), { operationId });
    f.publishHistory(false);
    f.online();
    await first.client.refresh();
    expect(first.client.taskOutboxItems()[0]).toMatchObject({
      state: "accepted",
      operationId,
      queueReceipt: { queueItemId: `queue-${operationId}`, runId: `run-${operationId}`, acceptedSequence: "10" }
    });
    first.client.dispose();

    const tailInput = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Later turn" } }] });
    f.detail.queueItems = [];
    f.detail.scope = create(SnapshotScopeSchema, {
      kind: { case: "session", value: { sessionId: "session", recentTimelineItems: 3 } }
    });
    f.detail.timeline = [
      acceptedHistory("later-1", tailInput, 200),
      acceptedHistory("later-2", tailInput, 201),
      acceptedHistory("later-3", tailInput, 202)
    ];
    f.detail.resumeCursor = create(EventCursorSchema, { opaqueToken: "event-202", generation: serviceEpoch, sequence: 202n });

    const reopened = f.makeClient();
    await reopened.client.start();
    expect(reopened.client.taskOutboxItems()).toEqual([]);
    expect(projectMobilePendingOutboxRows(timelineRows(reopened.client.state.detail!.timeline), reopened.client.taskOutboxItems(), true, reopened.client.state.detail!.timeline))
      .toHaveLength(3);
    const store = new MobileTaskOutboxStore(f.plain);
    await store.load();
    expect(store.records).toEqual([]);
    expect(f.network.getOperation).not.toHaveBeenCalled();
  });

  it("checks the original online admission on cold restart when a long reply fills the window before user history arrives", async () => {
    const f = await fixture(), first = f.makeClient();
    const operationId = "online-before-history";
    f.online();
    f.publishHistory(false);
    await first.client.start();
    confirmFirstOnlineSend(f);
    expect(await first.client.send(plainTextMobileComposerDraft("Sent online"), {
      operationId, ordinarySourceKey: first.client.taskHeaderSourceKey()
    })).toBe(true);
    const [record] = first.client.taskOutboxItems();
    expect(record?.state).toBe("accepted");
    expect(record?.queueReceipt?.historySequence).toBeUndefined();
    expect(record?.queueReceipt?.acceptedSequence).toBeUndefined();
    first.client.dispose();
    const original = receipt(operationId, f.network.submit.mock.calls[0]![2]);
    const tailInput = create(InputContentSchema, { parts: [{ content: { case: "text", value: "Newer turn" } }] });
    f.detail.queueItems = [];
    f.detail.scope = create(SnapshotScopeSchema, {
      kind: { case: "session", value: { sessionId: "session", recentTimelineItems: 2 } }
    });
    f.detail.timeline = [
      acceptedHistory("later-a", tailInput, 150),
      acceptedHistory("later-b", tailInput, 151)
    ];
    f.detail.resumeCursor = create(EventCursorSchema, { opaqueToken: "event-151", generation: serviceEpoch, sequence: 151n });
    const foreign = clone(OperationSchema, original);
    foreign.connectionId = "other-connection";
    f.detail.operations = [foreign];
    f.network.getOperation.mockResolvedValue(foreign);

    const { client } = f.makeClient();
    await client.start();
    expect(f.network.getOperation).toHaveBeenCalledWith(credential, operationId, expect.any(AbortSignal));
    expect(client.taskOutboxItems()[0]?.state).toBe("accepted");
    f.detail.operations = [];
    f.network.getOperation.mockResolvedValue(original);
    await client.refresh();
    expect(client.taskOutboxItems()).toEqual([]);
    expect(f.network.submit).toHaveBeenCalledOnce();
    const reloaded = new MobileTaskOutboxStore(f.plain);
    await reloaded.load();
    expect(reloaded.records).toEqual([]);
  });
});
