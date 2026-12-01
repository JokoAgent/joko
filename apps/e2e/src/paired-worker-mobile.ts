import { vi } from "vitest";
import type { CollaborationDraftLead, CollaborationGoal, DevicePeerDescriptor, DevicePeerRouteIdentity, GetPairedWorkerOperationRequest,
  GetPairedWorkerOperationResponse, ListCollaborationExecutionTargetsResponse, ManagePairedWorkerRequest, ManagePairedWorkerResponse } from "@joko/contracts";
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
