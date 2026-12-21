import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { parseProviderSharingLink, type GetHostedAgentCatalogResponse, type ProviderSharingApi,
  type ProviderSharingOwned } from "@joko/contracts";

export type MobileProviderSharingApi = Pick<ProviderSharingApi, "list" | "createLink" | "revokeLink" | "decide" | "member" | "reshare"> & {
  catalog(signal: AbortSignal): Promise<GetHostedAgentCatalogResponse>;
};
export interface MobileShareProvider {
  readonly backendId: string;
  readonly providerId: string;
  readonly name: string;
  readonly nodeId: string;
  readonly generation: bigint;
}
export interface MobileShareDirectory {
  readonly providers: readonly MobileShareProvider[];
  readonly shares: readonly ProviderSharingOwned[];
}
export type MobileShareAction =
  | { kind: "issue"; provider: MobileShareProvider; name: string }
  | { kind: "revoke"; shareId: string; linkId: string }
  | { kind: "request"; shareId: string; requestId: string; pairingCode: string; approve: boolean }
  | { kind: "member"; shareId: string; memberId: string; generation: bigint; action: "pause" | "resume" | "remove" }
  | { kind: "reshare"; shareId: string; id: string; memberId: string; state: string; approve: boolean };

export interface MobilePrivateInvitation {
  readonly provider: MobileShareProvider;
  readonly linkId: string;
  readonly shareId: string;
  readonly expiresAt: number;
  readonly link: string;
}
export interface MobileShareReceipt extends MobileShareDirectory {
  readonly ownerKey: string;
  readonly isCurrent: () => boolean;
  readonly execute: (operationId: string, action: MobileShareAction, signal: AbortSignal) =>
    Promise<{ updated: MobileShareReceipt; invitation?: MobilePrivateInvitation }>;
  readonly verifyInvitation: (invitation: MobilePrivateInvitation, signal: AbortSignal) => Promise<void>;
}

export function sameProvider(a: Pick<MobileShareProvider, "backendId" | "providerId">, b: Pick<MobileShareProvider, "backendId" | "providerId">) {
  return a.backendId === b.backendId && a.providerId === b.providerId;
}
export function sameProviderInstance(a: MobileShareProvider, b: MobileShareProvider) {
  return sameProvider(a, b) && a.nodeId === b.nodeId && a.generation === b.generation && a.name === b.name;
}
export function grantsAccess(action: MobileShareAction) {
  return action.kind === "issue" || (action.kind === "member" && action.action === "resume")
    || ((action.kind === "request" || action.kind === "reshare") && action.approve);
}
function changed(): never { throw new Error("Refresh the original shared account."); }
function unique<T>(items: readonly T[], match: (item: T) => boolean): T {
  const values = items.filter(match);
  return values.length === 1 ? values[0]! : changed();
}

export async function readShareDirectory(api: MobileProviderSharingApi, signal: AbortSignal): Promise<MobileShareDirectory> {
  const [{ owned }, catalog] = await Promise.all([api.list(signal), api.catalog(signal)]);
  signal.throwIfAborted();
  const providers = (catalog.format === 1 && catalog.remoteControlEnabled ? catalog.backends : []).flatMap(backend =>
    backend.providers.filter(row => row.connected && row.remoteInvocationEnabled && row.models.length && row.providerId && backend.backendId)
      .map(row => ({ backendId: backend.backendId, providerId: row.providerId, name: [backend.displayName, row.displayName].filter(Boolean).join(" · ") || row.providerId,
        nodeId: backend.nodeId, generation: backend.instanceGeneration })));
  return { providers: providers.filter(provider => providers.filter(row => sameProvider(row, provider)).length === 1), shares: owned };
}

export function checkInvitation(directory: MobileShareDirectory, invitation: MobilePrivateInvitation, now: number, endpointPublicKey: string | undefined) {
  const parsed = parseProviderSharingLink(invitation.link);
  // The host identifies the unused invitation by the SHA-256 digest of its private secret.
  if (bytesToHex(sha256(new TextEncoder().encode(parsed.secret))) !== invitation.linkId
    || endpointPublicKey && parsed.endpointPublicKey !== endpointPublicKey) changed();
  const share = unique(directory.shares, row => row.shareId === invitation.shareId);
  const provider = unique(directory.providers, row => sameProvider(row, share));
  if (!sameProviderInstance(provider, invitation.provider)) changed();
  unique(share.invitations, row => row.linkId === invitation.linkId && Number(row.expiresAtMs) === invitation.expiresAt && invitation.expiresAt > now);
}

// Check both the row that was rendered and the one read immediately before dispatch.
export function checkShareAction(directory: MobileShareDirectory, action: MobileShareAction, now: number) {
  if (action.kind === "issue") {
    if (!action.name.trim() || action.name.trim().length > 200) changed();
    return unique(directory.providers, row => sameProviderInstance(row, action.provider));
  }
  const share = unique(directory.shares, row => row.shareId === action.shareId);
  if (action.kind === "revoke") {
    unique(share.invitations, row => row.linkId === action.linkId && Number(row.expiresAtMs) > now);
  } else if (action.kind === "member") {
    if (action.action === "resume") unique(directory.providers, row => sameProvider(row, share));
    unique(share.members, row => row.memberId === action.memberId && row.generation === action.generation
      && (row.status === "active" ? action.action !== "resume" : row.status === "paused" && action.action !== "pause"));
  } else {
    if (action.approve) unique(directory.providers, row => sameProvider(row, share));
    if (action.kind === "request") {
      unique(share.requests, row => row.requestId === action.requestId && row.shareId === action.shareId && row.status === "pending"
        && Number(row.expiresAtMs) > now && row.pairingCode === action.pairingCode && /^\d{4}$/u.test(row.pairingCode));
    } else {
      unique(share.reshares, row => row.id === action.id && row.shareId === action.shareId && row.memberId === action.memberId && row.state === action.state);
    }
  }
  return share;
}

export async function applyShareAction(api: MobileProviderSharingApi, displayed: MobileShareDirectory, latest: MobileShareDirectory,
  action: MobileShareAction, operationId: string,
  signal: AbortSignal, endpointPublicKey: string | undefined, now: () => number): Promise<{ share: ProviderSharingOwned; invitation?: MobilePrivateInvitation }> {
  const original = checkShareAction(displayed, action, now());
  if (!sameProvider(original, checkShareAction(latest, action, now()))) changed();
  // The same provider ID can now route to a replacement execution service.
  // Revocations and denials still belong to the original sharing record.
  if (grantsAccess(action)) {
    const source = unique(displayed.providers, row => sameProvider(row, original));
    if (!sameProviderInstance(source, unique(latest.providers, row => sameProvider(row, original)))) changed();
  }
  if (action.kind === "issue") {
    const { backendId, providerId, name: providerName } = action.provider;
    const result = await api.createLink({ operationId, backendId, providerId, providerName, owner: { name: action.name.trim() } }, signal);
    if (!result.share || !sameProvider(result.share, action.provider) || !result.linkId || !result.share.shareId) changed();
    const invitation = { provider: action.provider, linkId: result.linkId, link: result.link,
      expiresAt: Number(result.expiresAtMs), shareId: result.share.shareId };
    checkInvitation({ providers: [action.provider], shares: [result.share] }, invitation, now(), endpointPublicKey);
    return { share: result.share, invitation };
  }
  const { shareId } = action;
  const result = action.kind === "revoke" ? await api.revokeLink({ operationId, shareId, linkId: action.linkId }, signal)
    : action.kind === "member" ? await api.member({ operationId, shareId, memberId: action.memberId, generation: action.generation, action: action.action }, signal)
    : action.kind === "request" ? await api.decide(operationId, action.requestId, action.approve, signal)
    : await api.reshare(operationId, action.id, action.approve, signal);
  const { share } = result;
  if (!share || share.shareId !== shareId || !sameProvider(original, share)) changed();
  // The host returns the current account even on an operation replay. Only
  // confirm an effect that is still reflected in that account's owner view.
  switch (action.kind) {
    case "revoke":
      if (share.invitations.some(row => row.linkId === action.linkId)) changed();
      break;
    case "request":
      if (share.requests.some(row => row.requestId === action.requestId)) changed();
      break;
    case "member":
      if (action.action === "remove") {
        if (share.members.some(row => row.memberId === action.memberId)) changed();
      } else {
        const member = unique(share.members, row => row.memberId === action.memberId);
        if (member.generation <= action.generation || member.status !== (action.action === "pause" ? "paused" : "active")) changed();
      }
      break;
    case "reshare": {
      const row = unique(share.reshares, item => item.id === action.id);
      if (row.shareId !== shareId || row.memberId !== action.memberId || row.state !== (action.approve ? "approved" : "rejected")) changed();
      break;
    }
  }
  return { share };
}
