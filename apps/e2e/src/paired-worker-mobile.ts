import { createHash, randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { CollaborationDraftLead, CollaborationGoal, DevicePeerDescriptor, DevicePeerRouteIdentity, GetPairedWorkerOperationRequest,
  GetPairedWorkerOperationResponse, ListCollaborationExecutionTargetsResponse, ManagePairedWorkerRequest, ManagePairedWorkerResponse,
  Snapshot, WorkerDispatchApi, WorkspaceEntry, WorktreeBranchStatus } from "@joko/contracts";
import type { PairedClient } from "./connect-clients.js";
import type { RealPiSystemFixture } from "./real-pi-fixture.js";

interface PhoneCredential {
  origin: string; profileId: string; serverId: string; connectionId: string; deviceId: string; authKey: string; displayName: string;
}
interface PhoneNetwork {
  requestPairing(origin: string, name: string, platform: string, source: { defaultDisplayName: string }): Promise<{ challengeId: string }>;
  completePairing(origin: string, challenge: string, code: string, name: string, platform: string, source: { defaultDisplayName: string }): Promise<{ credential: PhoneCredential }>;
  previewWorkerExecution(credential: PhoneCredential, lead: CollaborationDraftLead, device: DevicePeerRouteIdentity | undefined, signal: AbortSignal): Promise<ListCollaborationExecutionTargetsResponse>;
  getPairedWorkerOperation(credential: PhoneCredential, receipt: Omit<GetPairedWorkerOperationRequest, "$typeName">, signal: AbortSignal): Promise<GetPairedWorkerOperationResponse | undefined>;
  collaborationRpc(credential: PhoneCredential, sessionId: string, generation: bigint, current: (signal: AbortSignal) => void): {
    devices(goal: CollaborationGoal, signal: AbortSignal): Promise<readonly DevicePeerDescriptor[]>;
    projects(goal: CollaborationGoal, device: DevicePeerRouteIdentity, signal: AbortSignal): Promise<readonly { id: string; models: readonly { providerId: string; modelId: string }[] }[]>;
    managePaired(request: ManagePairedWorkerRequest, signal: AbortSignal): Promise<ManagePairedWorkerResponse>;
  };
}
export async function pairWorkerPhone(fixture: RealPiSystemFixture) {
  const { mobileNetwork } = await vi.importActual<{ mobileNetwork: PhoneNetwork }>("../../mobile/src/network.js");
  const { mobilePairedOperation } = await vi.importActual<{
    mobilePairedOperation(request: ManagePairedWorkerRequest, owner: PhoneCredential): { workerId: string; requestDigest: string }
  }>("../../mobile/src/mobile-paired-workers.js");
  const name = "Lead phone", source = { defaultDisplayName: "Android" };
  const challenge = await mobileNetwork.requestPairing(fixture.baseUrl, name, "android", source);
  const { credential } = await mobileNetwork.completePairing(fixture.baseUrl, challenge.challengeId, fixture.pairingCode(challenge.challengeId), name, "android", source);
  const owner: PairedClient = { connectionId: credential.connectionId, deviceId: credential.deviceId, authKey: credential.authKey, clients: fixture.clients(credential.authKey) };
  return { owner, network: mobileNetwork, credential, originalOperation: (request: ManagePairedWorkerRequest) => mobilePairedOperation(request, credential) };
}

vi.mock("../../mobile/node_modules/expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (_algorithm: string, bytes: Uint8Array) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer
}));

interface DispatchPhone {
  readonly state: { readonly status: string; readonly activeProfileId?: string; readonly selectedId?: string; readonly node?: { readonly serverId: string };
    readonly owner?: Snapshot; readonly detail?: Snapshot; readonly files: { readonly entries: readonly WorkspaceEntry[]; readonly preview?: unknown } };
  start(): Promise<void>;
  requestPairing(origin: string, name: string): Promise<string>;
  pair(origin: string, code: string, name: string): Promise<void>;
  connectSaved(profileId: string): Promise<void>;
  select(sessionId: string): Promise<void>;
  selectNewTaskModel(targetId: string, model: { backendId: string; providerId: string; modelId: string; fastMode: boolean }): Promise<string>;
  watchTargetWorktreeSourcePreference(targetId: string, initial: import("@joko/connection-transport").WorktreeSourcePreference,
    signal: AbortSignal): AsyncIterable<import("@joko/connection-transport").WorktreeSourcePreference>;
  setTargetWorktreeSourcePreference(targetId: string, expectedRevision: string, sourceRef: string | undefined,
    signal: AbortSignal): Promise<import("@joko/connection-transport").WorktreeSourcePreference>;
  loadNewTaskWorktree(targetId: string): Promise<{ onDemandAvailable?: boolean; repositoryRoot?: string;
    checkoutDefault?: import("@joko/connection-transport").CheckoutDefault;
    sourcePreference?: import("@joko/connection-transport").WorktreeSourcePreference; sources: { ref: string; commit: string }[] }>;
  newTaskProjectCheckout(targetId: string): import("@joko/connection-transport").ProjectCheckout | undefined;
  newTaskBranchSync(targetId: string, sourceRef: string): {
    read(signal: AbortSignal): Promise<{ status?: WorktreeBranchStatus; pending?: boolean; updated?: number }>;
    sync(status: WorktreeBranchStatus, signal: AbortSignal): Promise<{ pending?: boolean; updated?: number }>;
  } | undefined;
  create(targetId: string, name: string, input: unknown, objective: undefined, collaboration: undefined, uploads: undefined,
    worktree: { onDemand: true; sourceRef: string; refreshRemote: boolean }): Promise<{ sessionId?: string; created: boolean; sent: boolean }>;
  refresh(): Promise<void>;
  canOpenFiles(): boolean;
  openFiles(): Promise<void>;
  previewWorkspaceEntry(entry: WorkspaceEntry): Promise<void>;
  taskWorkspaceMentionControls(): { workspaceId: string } | undefined;
  taskWorkspacePathPasteControls(): { workspaceId: string; serverPathDisplay: string } | undefined;
  send(input: unknown, options: { operationId: string }): Promise<boolean>;
  taskModelGroupTransport(targetId: string, withFavorites: true): {
    readonly ownerKey: string;
    list(signal: AbortSignal): Promise<{ revision: string; groups: readonly { id: string; name: string }[] } | undefined>;
    favorites?: { ids: readonly string[]; revision: bigint; save(choice: { groupId: string; revision: string }, saved: boolean): Promise<boolean> };
  } | undefined;
  taskCollaborationApi(): { readonly workerDispatch?: WorkerDispatchApi } | undefined;
  dispose(): void;
}

export async function createDispatchPhone() {
  const memoryDriver = () => {
    const values = new Map<string, string>();
    return { getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); }, getAllKeys: async () => [...values.keys()] };
  };
  type Driver = ReturnType<typeof memoryDriver>;
  const [{ mobileNetwork }, { MobileClient }, { createMobileStorage }, { plainTextMobileComposerDraft }, { MobileComposerDraftStore }, { MobileNewTaskDraftStore }] = await Promise.all([
    vi.importActual<{ mobileNetwork: unknown }>("../../mobile/src/network.js"),
    vi.importActual<{ MobileClient: new (...args: unknown[]) => DispatchPhone }>("../../mobile/src/mobile-client.js"),
    vi.importActual<{ createMobileStorage(plain: Driver, secure: Driver & { isAvailable(): Promise<boolean> }): unknown }>("../../mobile/src/connection-storage.js"),
    vi.importActual<{ plainTextMobileComposerDraft(text: string): unknown }>("../../mobile/src/mobile-composer-document.js"),
    vi.importActual<{ MobileComposerDraftStore: new (driver: Driver) => unknown }>("../../mobile/src/composer-draft-store.js"),
    vi.importActual<{ MobileNewTaskDraftStore: new (driver: Driver) => unknown }>("../../mobile/src/new-task-draft-store.js")
  ]);
  const plain = memoryDriver();
  const phone = new MobileClient(mobileNetwork, createMobileStorage(plain, { ...memoryDriver(), isAvailable: async () => true }),
    { scan: async () => [] }, randomUUID, "android", Date.now, undefined, new MobileNewTaskDraftStore(plain), new MobileComposerDraftStore(plain));
  return { phone, plainTextMobileComposerDraft, send: (text: string) => phone.send(plainTextMobileComposerDraft(text), { operationId: randomUUID() }) };
}
