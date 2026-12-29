import { create, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import type { ProviderSharingHost } from "./provider-sharing-host.js";
import { safeMemberId } from "./schedule-script-settings.js";
import { safeUsageId } from "./provider-usage-history.js";

type Host = Pick<ProviderSharingHost, "member" | "setModelAccess" | "list">;
type Source = Pick<ProviderGroupDirectorySource, "nodeId" | "kind" | "backendId" | "providerId" | "available" |
  "nativeBackendInstanceGeneration" | "subscriptionSourceKey" | "assertCurrent">;
type Change = contract.ProviderShareManageRequest;
const limit = 256 * 1024;
const required = ["native_agents", "provider_script_read", "provider_share_manage"] as const;
function invalid(): never { throw new Error("The original Provider share change was not confirmed."); }

/** Re-enter the exact owner settings operations. No read, link or guest
 * credential can act as a grant to write, remove a member or change a budget. */
export function applyProviderShareChange(host: Host, request: Change, check: () => void) {
  check();
  const { operationId, nodeId, backendId, instanceGeneration, providerId, memberId, shareId, memberGeneration, shareRevision, change } = request;
  if (!/^helper-share-[a-f0-9]{64}$/u.test(operationId) || !nodeId || !backendId || !safeUsageId(providerId) ||
    !shareId || !safeMemberId(memberId) || memberGeneration < 1n || shareRevision < 1n) invalid();
  const original = host.list().find(row => row.backendId === backendId && row.providerId === providerId && row.shareId === shareId);
  const member = original?.members.find(row => row.memberId === memberId);
  if (!original || original.revision !== shareRevision || !member || member.generation !== memberGeneration ||
    !["active", "paused"].includes(member.status)) invalid();
  const scope = { operationId, nodeId, backendId, instanceGeneration, providerId, memberId, shareId };
  if (change.case === "status") {
    const action = change.value;
    if (action !== "pause" && action !== "resume") invalid();
    check();
    const result = host.member(create(contract.SetProviderShareMemberRequestSchema, { operationId, shareId, memberId, generation: memberGeneration, action }));
    check();
    const status = result.members.find(row => row.memberId === memberId)?.status;
    if (result.shareId !== shareId || status !== (action === "pause" ? "paused" : "active")) invalid();
    return create(contract.ProviderShareManageResponseSchema, { ...scope, result: { case: "status", value: status } });
  }
  if (change.case !== "models") invalid();
  const selected = contract.readRemoteModelAccess(change.value);
  const available = original.availableModels.flatMap(row => row.key?.modelId && safeUsageId(row.key.modelId) ? [row.key.modelId] : []);
  const allowed = contract.readRemoteModelAccess(original.providerModelAccess);
  if (selected?.some(id => !available.includes(id) || allowed && !allowed.includes(id))) invalid();
  check();
  const result = host.setModelAccess(create(contract.SetProviderShareModelAccessRequestSchema, {
    operationId, shareId, memberId, memberGeneration, expectedRevision: shareRevision, access: contract.toRemoteModelAccess(selected)
  }));
  check();
  const updated = result.members.find(row => row.memberId === memberId);
  if (!updated || result.shareId !== shareId || result.providerId !== providerId || result.backendId !== backendId) invalid();
  return create(contract.ProviderShareManageResponseSchema, { ...scope, result: { case: "access", value: {
    providerId, memberId, shareId, models: contract.toRemoteModelAccess(contract.readRemoteModelAccess(updated.modelAccess)),
    providerModels: contract.toRemoteModelAccess(contract.readRemoteModelAccess(result.providerModelAccess)),
    availableModels: result.availableModels.flatMap(row => row.key?.modelId && safeUsageId(row.key.modelId) ? [row.key.modelId] : [])
  } } });
}

export function serveProviderShareChange(ports: {
  readonly host: Host; readonly nodeId: string; sources(): readonly Source[];
  assertRemoteAllowed(key: { backendId: string; providerId: string }): void;
}, bytes: Uint8Array, signal: AbortSignal, check: () => void) {
  signal.throwIfAborted(); check();
  if (bytes.length > limit) invalid();
  const request = fromBinary(contract.ProviderShareManageRequestSchema, bytes);
  const { nodeId, backendId, providerId, instanceGeneration } = request;
  if (ports.nodeId !== nodeId || instanceGeneration < 1n) invalid();
  const current = () => ports.sources().find(row => row.kind === "local" && row.nodeId === nodeId &&
    row.backendId === backendId && row.providerId === providerId && row.available &&
    row.nativeBackendInstanceGeneration !== undefined && BigInt(row.nativeBackendInstanceGeneration) === instanceGeneration);
  const source = current() ?? invalid();
  const response = applyProviderShareChange(ports.host, request, () => {
    signal.throwIfAborted(); check(); source.assertCurrent();
    const live = current();
    if (!live || source.subscriptionSourceKey !== live.subscriptionSourceKey) invalid();
    ports.assertRemoteAllowed({ backendId, providerId });
  });
  const result = toBinary(contract.ProviderShareManageResponseSchema, response);
  if (result.length > limit) invalid();
  return result;
}

export function pairedProviderShareManager(peers: Pick<DevicePeerOwner, "dispatch">, authority: DevicePeerAuthority, check: () => void) {
  return async (request: Change, signal: AbortSignal) => {
    const active = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const guard = () => { active.throwIfAborted(); authority.assertCurrent(required); check(); };
    guard();
    const requestBytes = toBinary(contract.ProviderShareManageRequestSchema, request);
    if (requestBytes.length > limit) invalid();
    const response = await peers.dispatch(authority, {
      capability: "provider_share_manage", effectKind: "side_effect", action: "invokeHostedAgent", signal: active,
      payload: create(contract.DevicePeerCommandSchema, {
        capability: contract.DevicePeerCapabilityKind.PROVIDER_SHARE_MANAGE, effect: contract.DevicePeerEffectKind.SIDE_EFFECT,
        action: { case: "invokeHostedAgent", value: { method: contract.HostedAgentPeerMethod.PROVIDER_SHARE_MANAGE, requestBytes } }
      })
    });
    guard();
    if (response.outcome !== "completed") invalid();
    const payload = response.value as { case?: unknown; value?: unknown } | undefined;
    if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema) ||
      payload.value.responseBytes.length > limit) invalid();
    return fromBinary(contract.ProviderShareManageResponseSchema, payload.value.responseBytes);
  };
}

export function providerShareChangeView(request: Change, response: contract.ProviderShareManageResponse) {
  const { operationId, nodeId, backendId, instanceGeneration, providerId, shareId, memberId, change } = request;
  if (response.operationId !== operationId || response.nodeId !== nodeId || response.backendId !== backendId ||
    response.instanceGeneration !== instanceGeneration || response.providerId !== providerId ||
    response.shareId !== shareId || response.memberId !== memberId) invalid();
  const { result } = response;
  if (change.case === "status" && result.case === "status" && result.value === (change.value === "pause" ? "paused" : "active")) {
    return { memberId, status: result.value, ...(result.value === "paused" ? { shutdown: "requested" } : {}) };
  }
  if (change.case !== "models" || result.case !== "access") invalid();
  const access = result.value;
  if (access.providerId !== providerId || access.memberId !== memberId || access.shareId !== shareId ||
    !access.models || !access.providerModels) invalid();
  const models = contract.readRemoteModelAccess(access.models);
  if (JSON.stringify(models) !== JSON.stringify(contract.readRemoteModelAccess(change.value))) invalid();
  return { providerId, memberId, models: models ?? null,
    providerModels: contract.readRemoteModelAccess(access.providerModels) ?? null,
    availableModels: access.availableModels.filter(safeUsageId) };
}
