import { createHash } from "node:crypto";
import { create, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { OperationalStore, ProviderGroupSnapshot } from "@joko/store";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import { isLocalOpenAiPool } from "./local-openai-pool.js";
import { portableProviderFastPolicies, providerFastPolicyRevision, writeProviderFastPolicies } from "./provider-fast-policy.js";
import { applyGroupChange, groupCandidateAllowed } from "./provider-group-change.js";
import { providerGroupDefaultMember, type ProviderGroupDirectorySource } from "./provider-group-directory.js";
import type { ProviderGroupService } from "./provider-group-service.js";
import { toGroupMember, toGroupSnapshot } from "./provider-group-wire.js";
import type { ProviderSharingHost } from "./provider-sharing-host.js";
import { safeUsageId } from "./provider-usage-history.js";

type Request = contract.ProviderSettingsRequest;
type Response = contract.ProviderSettingsResponse;
export type SettingsEndpoint = (action: Request["action"], operationId: string, reviewId?: string) => Promise<Response>;
const maxBytes = 256 * 1024;
const required = ["native_agents", "provider_settings_manage"] as const;
const digest = /^[a-f0-9]{64}$/u;
function invalid(): never { throw new Error("Review the current settings on the original Provider computer."); }

interface SettingsPorts {
  readonly nodeId: string;
  readonly store: OperationalStore;
  readonly service: Pick<ProviderGroupService, "candidates" | "snapshot" | "update" | "supportsFastPolicy">;
  readonly sharing?: Pick<ProviderSharingHost, "list" | "setVisibility">;
  sources(): readonly ProviderGroupDirectorySource[];
  ownerGeneration(): string;
  assertRemoteAllowed(key: { backendId: string; providerId: string }): void;
}

function sourceVersion(source: ProviderGroupDirectorySource) {
  return [source.key, source.nodeId, source.kind, source.backendId, source.nativeBackendId, source.nativeBackendInstanceGeneration,
    source.providerId, source.subscriptionSourceKey, source.received, source.controllerDeviceId];
}

function snapshotView(snapshot: ProviderGroupSnapshot, supported: boolean): Response["view"] {
  const group = toGroupSnapshot(snapshot, supported);
  // These are settings views. Received credentials, account names and join
  // identities never participate in a tool reply.
  for (const member of group.config?.members ?? []) {
    delete member.received;
    member.displayName = "";
  }
  return { case: "group", value: group };
}

export class ProviderSettingsManager {
  constructor(private readonly ports: SettingsPorts) {}

  capture(backendId: string, providerId: string, signal: AbortSignal, check: () => void): SettingsEndpoint {
    check();
    const source = this.ports.sources().find(row => row.kind === "local" && row.backendId === backendId && row.providerId === providerId);
    if (!source?.nativeBackendInstanceGeneration) invalid();
    const scope = { nodeId: this.ports.nodeId, backendId, providerId, instanceGeneration: BigInt(source.nativeBackendInstanceGeneration) };
    return (action, operationId, reviewId = "") => this.run(create(contract.ProviderSettingsRequestSchema,
      { ...scope, operationId, reviewId, action }), false, !!reviewId, signal, check);
  }

  async serve(bytes: Uint8Array, apply: boolean, signal: AbortSignal, check: () => void) {
    signal.throwIfAborted(); check();
    if (bytes.length > maxBytes) invalid();
    const request = fromBinary(contract.ProviderSettingsRequestSchema, bytes);
    const response = await this.run(request, true, apply, signal, check);
    check(); signal.throwIfAborted();
    const encoded = toBinary(contract.ProviderSettingsResponseSchema, response);
    if (encoded.length > maxBytes) invalid();
    return encoded;
  }

  private async run(request: Request, remote: boolean, apply: boolean, signal: AbortSignal, check: () => void): Promise<Response> {
    const { nodeId, backendId, providerId, instanceGeneration, operationId, reviewId, action } = request;
    const { store, service, sharing } = this.ports;
    const owner = this.ports.ownerGeneration(), key = { backendId, providerId };
    const scope = { nodeId, backendId, providerId, instanceGeneration, operationId };
    const read = action.case === "getGroup" || action.case === "getPolicy" || action.case === "candidates";
    if (!action.case || nodeId !== this.ports.nodeId || !backendId || !safeUsageId(providerId) || isLocalOpenAiPool(key)
      || instanceGeneration < 1n || (read ? operationId || apply || !action.value : !/^helper-settings-[a-f0-9]{64}$/u.test(operationId))
      || (apply ? !digest.test(reviewId) : reviewId !== "")) invalid();
    const current = () => this.ports.sources().find(row => row.kind === "local" && row.available
      && row.backendId === backendId && row.nodeId === nodeId && row.providerId === providerId
      && row.nativeBackendInstanceGeneration !== undefined && BigInt(row.nativeBackendInstanceGeneration) === instanceGeneration);
    const source = current() ?? invalid();
    const guard = () => {
      signal.throwIfAborted(); check(); source.assertCurrent();
      const live = current();
      if (owner !== this.ports.ownerGeneration() || !live || source.subscriptionSourceKey !== live.subscriptionSourceKey) invalid();
      if (remote) this.ports.assertRemoteAllowed(key);
    };
    guard();
    const reply = (view: Response["view"], version = "") => {
      guard();
      const response = create(contract.ProviderSettingsResponseSchema, { ...scope, reviewId: version, view });
      if (toBinary(contract.ProviderSettingsResponseSchema, response).length > maxBytes) invalid();
      return response;
    };
    const review = (state: unknown) => {
      const expected = createHash("sha256").update(toBinary(contract.ProviderSettingsRequestSchema, { ...request, reviewId: "" }))
        .update(JSON.stringify([owner, sourceVersion(source), state], (_, value: unknown) => typeof value === "bigint" ? value.toString() : value))
        .digest("hex");
      if (apply && expected !== reviewId) invalid();
      return expected;
    };
    if (action.case === "candidates") {
      const candidates = await service.candidates(key, signal);
      guard();
      return reply({ case: "candidates", value: create(contract.ListProviderGroupCandidatesResponseSchema, {
        candidates: candidates.map(row => {
          const member = toGroupMember(providerGroupDefaultMember(row));
          delete member.received;
          member.displayName = "";
          return { member, available: row.available, remotelyEnabled: row.remotelyEnabled };
        })
      }) });
    }
    if (action.case === "getGroup" || action.case === "saveGroup" || action.case === "deleteGroup") {
      const saved = service.snapshot(key), supported = service.supportsFastPolicy(key);
      if (action.case === "getGroup") return reply(snapshotView(saved, supported));
      if (action.case === "deleteGroup" && (!action.value || !saved.config)
        || action.case === "saveGroup" && action.value.allowFast !== undefined && !supported) invalid();
      const candidates = action.case === "saveGroup" ? await service.candidates(key, signal) : [];
      guard();
      const config = action.case === "saveGroup" ? applyGroupChange(source, saved.config, candidates, action.value) : undefined;
      const routes = config?.members.map(member => candidates.find(row => row.key === member.key) ?? invalid()) ?? [];
      const versions = routes.map(sourceVersion);
      const version = review([saved.revision, config, versions]);
      const verify = () => {
        guard();
        if (service.snapshot(key).revision !== saved.revision) invalid();
        const live = this.ports.sources();
        for (const [i, route] of routes.entries()) {
          route.assertCurrent();
          const candidate = live.find(row => row.key === route.key) ?? invalid();
          if (JSON.stringify(sourceVersion(candidate)) !== JSON.stringify(versions[i])
            || action.case === "saveGroup" && action.value.add.includes(route.key) && !groupCandidateAllowed(candidate)) invalid();
        }
      };
      verify();
      const preview = { ...key, revision: saved.revision, cleanup: [], ...(config && { config }) };
      const proposed = reply(snapshotView(preview, supported), version);
      if (!apply) return proposed;
      const updated = await service.update(key, config, saved.revision, signal, verify);
      return reply(snapshotView(updated, supported), version);
    }
    const policy = create(contract.ProviderSettingsPolicySchema);
    let share: contract.ProviderSharingOwned | undefined;
    if (action.case !== "visibility") {
      try {
        const fast = portableProviderFastPolicies(store, [store.getBackend(backendId).descriptor]).entries.find(row => row.providerId === providerId);
        if (fast) policy.allowFast = fast.allowFast ?? true;
      } catch {
        guard();
        if (action.case !== "getPolicy") invalid();
        policy.fastUnavailable = true;
      }
    }
    if (action.case !== "allowFast") {
      try {
        if (!sharing) invalid();
        const shares = sharing.list().filter(row => row.backendId === backendId && row.providerId === providerId);
        if (shares.length > 1) invalid();
        share = shares[0];
        if (share) policy.visibility = create(contract.ProviderVisibilityChangeSchema, {
          quota: share.visibility?.quota ?? false, usage: share.visibility?.usage ?? false
        });
      } catch {
        guard();
        if (action.case !== "getPolicy") invalid();
        policy.visibilityUnavailable = true;
      }
    }
    if (action.case === "getPolicy") return reply({ case: "policy", value: policy });
    if (action.case === "allowFast") {
      if (policy.allowFast === undefined) invalid();
      const version = review([providerFastPolicyRevision(store), policy.allowFast]);
      policy.allowFast = action.value;
      if (apply) {
        guard();
        store.runOperation({ id: operationId, kind: "provider_settings_fast", body: { ...key, reviewId } }, target =>
          writeProviderFastPolicies(target, [{ ...key, allowFast: action.value }], false));
      }
      return reply({ case: "policy", value: policy }, version);
    }
    if (action.case !== "visibility" || !sharing || !share || !policy.visibility
      || action.value.quota === undefined && action.value.usage === undefined) invalid();
    const version = review([share.shareId, share.revision, policy.visibility]);
    const visibility = { quota: action.value.quota ?? policy.visibility.quota!, usage: action.value.usage ?? policy.visibility.usage! };
    Object.assign(policy.visibility, visibility);
    if (apply) {
      guard();
      const updated = sharing.setVisibility(create(contract.SetProviderShareVisibilityRequestSchema, {
        operationId, shareId: share.shareId, expectedRevision: share.revision, visibility
      }));
      if (updated.shareId !== share.shareId || updated.visibility?.quota !== visibility.quota || updated.visibility?.usage !== visibility.usage) invalid();
    }
    return reply({ case: "policy", value: policy }, version);
  }
}

export function pairedProviderSettings(peers: Pick<DevicePeerOwner, "dispatch">, authority: DevicePeerAuthority, check: () => void) {
  return async (request: Request, signal: AbortSignal) => {
    const active = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const guard = () => { active.throwIfAborted(); authority.assertCurrent(required); check(); };
    guard();
    const requestBytes = toBinary(contract.ProviderSettingsRequestSchema, request);
    if (requestBytes.length > maxBytes) invalid();
    const apply = !!request.reviewId;
    const result = await peers.dispatch(authority, {
      capability: "provider_settings_manage", effectKind: apply ? "side_effect" : "read_only", action: "invokeHostedAgent", signal: active,
      payload: create(contract.DevicePeerCommandSchema, {
        capability: contract.DevicePeerCapabilityKind.PROVIDER_SETTINGS_MANAGE,
        effect: apply ? contract.DevicePeerEffectKind.SIDE_EFFECT : contract.DevicePeerEffectKind.READ_ONLY,
        action: { case: "invokeHostedAgent", value: {
          method: apply ? contract.HostedAgentPeerMethod.PROVIDER_SETTINGS_APPLY : contract.HostedAgentPeerMethod.PROVIDER_SETTINGS_REVIEW, requestBytes
        } }
      })
    });
    guard();
    if (result.outcome !== "completed") invalid();
    const payload = result.value as { case?: unknown; value?: unknown } | undefined;
    if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)
      || payload.value.responseBytes.length > maxBytes) invalid();
    const response = fromBinary(contract.ProviderSettingsResponseSchema, payload.value.responseBytes);
    if (response.nodeId !== request.nodeId || response.backendId !== request.backendId || response.providerId !== request.providerId
      || response.instanceGeneration !== request.instanceGeneration || response.operationId !== request.operationId
      || (apply ? response.reviewId !== request.reviewId : request.operationId ? !digest.test(response.reviewId) : !!response.reviewId)) invalid();
    return response;
  };
}
