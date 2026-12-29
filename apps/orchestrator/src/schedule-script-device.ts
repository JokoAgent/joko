import { create, fromBinary, isMessage, toBinary, toJson } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import type { HostedAgentSources } from "./hosted-agent-sources.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { safeMemberId, type ScheduleScriptSettings } from "./schedule-script-settings.js";
import { safeUsageId, type ProviderReadContext, type ScheduleScriptUsage } from "./schedule-script-usage.js";
import { providerShareChangeView } from "./provider-share-management.js";
import type { SettingsEndpoint } from "./provider-settings-management.js";

const required = ["native_agents", "provider_script_read"] as const;
const maxRequest = 32 * 1024;
const maxResponse = 256 * 1024;
type ReadQuery = contract.ProviderScriptReadRequest["query"];
type ReadResult = contract.ProviderScriptReadResponse["result"];
type LocalSource = Pick<ProviderGroupDirectorySource, "kind" | "backendId" | "providerId" | "nodeId" | "available" |
  "nativeBackendInstanceGeneration" | "subscriptionSourceKey" | "assertCurrent">;

function unavailable(): never { throw new Error("The paired Provider read is unavailable."); }

interface OwnerPorts {
  readonly usage: ScheduleScriptUsage;
  readonly settings?: ScheduleScriptSettings;
  sources(): readonly LocalSource[];
  assertRemoteAllowed(key: { backendId: string; providerId: string }): void;
}

/** All reads terminate at this node. A controller cannot select a received
 * share, forward to a third node, or request a raw Provider settings record. */
export async function serveProviderScriptRead(ports: OwnerPorts, bytes: Uint8Array, signal: AbortSignal, check: () => void) {
  check();
  signal.throwIfAborted();
  if (bytes.length > maxRequest) unavailable();
  const request = fromBinary(contract.ProviderScriptReadRequestSchema, bytes);
  const { nodeId, backendId, instanceGeneration, providerIds, query } = request;
  const providers = new Set(providerIds);
  if (!nodeId || nodeId !== ports.usage.nodeId || !backendId || !providers.size || providers.size > 256 ||
    providers.size !== providerIds.length || !providerIds.every(safeUsageId)) unavailable();
  const local = () => ports.sources().filter(source => source.kind === "local" && source.nodeId === nodeId &&
    source.backendId === backendId && source.available && providers.has(source.providerId) &&
    source.nativeBackendInstanceGeneration !== undefined && BigInt(source.nativeBackendInstanceGeneration) === instanceGeneration);
  const initial = new Map(local().map(source => [source.providerId, source]));
  const assertCurrent = () => {
    signal.throwIfAborted();
    check();
    const sources = new Map(local().map(source => [source.providerId, source]));
    for (const providerId of providers) {
      const original = initial.get(providerId);
      const current = sources.get(providerId);
      if (!original || !current || original.subscriptionSourceKey !== current.subscriptionSourceKey) unavailable();
      original.assertCurrent();
      ports.assertRemoteAllowed({ backendId, providerId });
    }
  };
  if (request.cachedQuotaOnly && query.case !== "subscriptions") unavailable();
  const context: ProviderReadContext = { schedule: { backendId }, providers, signal, assertCurrent, cachedQuotaOnly: request.cachedQuotaOnly };
  assertCurrent();
  const result = await readProjection(ports, query, context);
  assertCurrent();
  const response = toBinary(contract.ProviderScriptReadResponseSchema,
    create(contract.ProviderScriptReadResponseSchema, { nodeId, backendId, instanceGeneration, result }));
  if (response.length > maxResponse) unavailable();
  return response;
}

async function readProjection({ usage, settings }: OwnerPorts, query: ReadQuery, context: ProviderReadContext): Promise<ReadResult> {
  switch (query.case) {
    case "subscriptions": {
      if (!query.value) unavailable();
      const { accounts } = await usage.read("usage.get_subscription_usage", undefined, context);
      if (!accounts) unavailable();
      return { case: query.case, value: create(contract.ProviderScriptAccountsSchema, { accounts }) };
    }
    case "history": {
      const { providerId, includePartyIds } = query.value;
      const history = await usage.read("usage.get_provider_usage_history", providerId, { ...context, includePartyIds });
      if (!("self" in history)) unavailable();
      const { self, members, relays, todayKey, coverageStart } = history;
      return { case: query.case, value: create(contract.ProviderScriptHistorySchema, {
        providerId, self, members, relays, todayKey, coverageStart: coverageStart ?? undefined
      }) };
    }
    case "group": {
      const { members, config } = await usage.read("usage.get_provider_group", query.value, context);
      if (config === undefined || !members) unavailable();
      return { case: query.case, value: create(contract.ProviderScriptGroupSchema, { providerId: query.value, members, config: config ?? undefined }) };
    }
    case "members": {
      if (!settings || !query.value) unavailable();
      const members = settings.ownerMembers(context);
      return { case: query.case, value: create(contract.ProviderScriptMembersSchema, { members }) };
    }
    case "access": {
      if (!settings) unavailable();
      const { providerId, memberId } = query.value;
      const access = settings.read("settings.get_provider_share_model_access", { providerId, memberId }, context);
      if (!access.shareId) unavailable();
      return { case: query.case, value: create(contract.ProviderScriptModelAccessSchema, {
        shareId: access.shareId, providerId, memberId, models: contract.toRemoteModelAccess(access.models ?? undefined),
        providerModels: contract.toRemoteModelAccess(access.providerModels ?? undefined), availableModels: access.availableModels
      }) };
    }
    default: return unavailable();
  }
}

export function pairedProviderReader(peers: Pick<DevicePeerOwner, "dispatch">, authority: DevicePeerAuthority, check: () => void) {
  return async (request: contract.ProviderScriptReadRequest, signal: AbortSignal) => {
    const active = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const guard = () => { active.throwIfAborted(); authority.assertCurrent(required); check(); };
    guard();
    const requestBytes = toBinary(contract.ProviderScriptReadRequestSchema, request);
    if (requestBytes.length > maxRequest) unavailable();
    const response = await peers.dispatch(authority, {
      capability: "provider_script_read", effectKind: "read_only", action: "invokeHostedAgent", signal: active,
      payload: create(contract.DevicePeerCommandSchema, {
        capability: contract.DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ, effect: contract.DevicePeerEffectKind.READ_ONLY,
        action: { case: "invokeHostedAgent", value: { method: contract.HostedAgentPeerMethod.PROVIDER_SCRIPT_READ, requestBytes } }
      })
    });
    guard();
    if (response.outcome !== "completed") unavailable();
    const payload = response.value as { case?: unknown; value?: unknown } | undefined;
    if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)
      || payload.value.responseBytes.length > maxResponse) unavailable();
    return fromBinary(contract.ProviderScriptReadResponseSchema, payload.value.responseBytes);
  };
}

function resultView(request: contract.ProviderScriptReadRequest, response: contract.ProviderScriptReadResponse) {
  const { result } = response;
  if (response.nodeId !== request.nodeId || response.backendId !== request.backendId ||
    response.instanceGeneration !== request.instanceGeneration || result.case !== request.query.case) unavailable();
  const valid = (row: { providerId: string }) => request.providerIds.includes(row.providerId);
  const output = { alwaysEmitImplicit: true };
  switch (result.case) {
    case "subscriptions":
      if (!result.value.accounts.every(valid)) unavailable();
      return toJson(contract.ProviderScriptAccountsSchema, result.value, output);
    case "history": {
      const { providerId, self, relays, members } = result.value;
      if (request.query.case !== "history" || providerId !== request.query.value.providerId || !self) unavailable();
      const ids = request.query.value.includePartyIds;
      const safe = (id: string | undefined) => id === undefined || ids && safeUsageId(id);
      if (self.memberId !== undefined || self.shareId !== undefined || self.deviceId !== undefined ||
        members.some(row => row.deviceId !== undefined || !safe(row.shareId) || !safe(row.memberId)) ||
        relays.some(row => row.memberId !== undefined || row.shareId !== undefined || !safe(row.deviceId))) unavailable();
      return { coverageStart: null, ...toJson(contract.ProviderScriptHistorySchema, result.value, output) as object };
    }
    case "group":
      if (result.value.providerId !== request.query.value || result.value.members.some(member => member.kind !== "local" ||
        !member.providerId || !request.providerIds.includes(member.providerId) ||
        member.quota && member.quota.providerId !== member.providerId)) unavailable();
      return { config: null, ...toJson(contract.ProviderScriptGroupSchema, result.value, output) as object };
    case "members":
      if (!result.value.members.every(valid)) unavailable();
      return { members: result.value.members.map(({ providerId, memberId, shareId, name, status }) =>
        ({ providerId, memberId: safeMemberId(memberId), shareId, name: redactSecrets(name), status })) };
    case "access": {
      const access = result.value;
      if (request.query.case !== "access" || access.providerId !== request.query.value.providerId ||
        access.memberId !== request.query.value.memberId || !access.models || !access.providerModels) unavailable();
      return { providerId: access.providerId, memberId: access.memberId, shareId: access.shareId,
        models: contract.readRemoteModelAccess(access.models) ?? null,
        providerModels: contract.readRemoteModelAccess(access.providerModels) ?? null,
        availableModels: access.availableModels.filter(safeUsageId) };
    }
    default: return unavailable();
  }
}

type Sources = Pick<HostedAgentSources, "groupCatalog" | "captureProviderScriptReader"> &
  Partial<Pick<HostedAgentSources, "captureProviderShareManager" | "captureProviderSettings">>;

export class ScheduleScriptDevices {
  constructor(private readonly sources: Sources) {}

  #routes(backendId: string) {
    return this.sources.groupCatalog().filter(entry => !entry.received && entry.available && entry.catalog.nodeId &&
      entry.catalog.backendId === entry.source.backendId &&
      (entry.backendId === backendId || entry.source.backendId === backendId));
  }

  list(backendId: string): string[] {
    const routes = this.#routes(backendId);
    return routes.flatMap(entry => {
      const id = entry.source.targetDeviceId;
      if (!id || routes.filter(item => item.source.targetDeviceId === id).length !== 1 ||
        !entry.catalog.providers.some(provider => provider.connected && provider.remoteInvocationEnabled)) return [];
      try { this.sources.captureProviderScriptReader(entry.backendId); return [id]; }
      catch { return []; }
    });
  }

  captureSettings(deviceId: string, providerId: string, context: ProviderReadContext): SettingsEndpoint {
    if (!context.controllerDeviceId || !this.sources.captureProviderSettings) unavailable();
    const { entry } = this.#select(deviceId, providerId, context);
    const send = this.sources.captureProviderSettings(entry.backendId);
    const { nodeId, backendId, instanceGeneration } = entry.catalog;
    return async (action, operationId, reviewId = "") => {
      context.signal.throwIfAborted(); context.assertCurrent();
      const request = create(contract.ProviderSettingsRequestSchema, { nodeId, backendId, instanceGeneration, providerId,
        action, operationId, reviewId });
      const response = await send(request, context.signal);
      context.signal.throwIfAborted(); context.assertCurrent();
      return response;
    };
  }

  #select(deviceId: string, providerId: string | undefined, context: ProviderReadContext) {
    context.assertCurrent();
    const routes = this.#routes(context.schedule.backendId).filter(item => item.source.targetDeviceId === deviceId &&
      (context.controllerDeviceId === undefined || item.source.controllerDeviceId === context.controllerDeviceId));
    if (routes.length !== 1) unavailable();
    const entry = routes[0]!;
    const providers = entry.catalog.providers.filter(provider => provider.connected && provider.remoteInvocationEnabled &&
      safeUsageId(provider.providerId)).map(provider => provider.providerId);
    if (!providers.length || providerId && !providers.includes(providerId)) unavailable();
    return { entry, providers };
  }

  /** Owner helpers have no script broker entry for this method. Capture both
   * operations on the same route before reading the current membership. */
  async change(deviceId: string, operationId: string, providerId: string | undefined, memberId: string,
    change: contract.ProviderShareManageRequest["change"], context: ProviderReadContext,
    confirm: (request: contract.ProviderShareManageRequest) => Promise<void>) {
    if (!context.controllerDeviceId || !this.sources.captureProviderShareManager) unavailable();
    const { entry, providers } = this.#select(deviceId, providerId, context);
    const manager = this.sources.captureProviderShareManager(entry.backendId);
    const { nodeId, backendId, instanceGeneration } = entry.catalog;
    const scope = { nodeId, backendId, instanceGeneration };
    const read = create(contract.ProviderScriptReadRequestSchema, { ...scope, providerIds: providerId ? [providerId] : providers,
      query: { case: "members", value: true } });
    const preview = await manager.read(read, context.signal);
    context.assertCurrent();
    resultView(read, preview);
    if (preview.result.case !== "members") unavailable();
    const matches = preview.result.value.members.filter(member => member.memberId === memberId);
    if (matches.length !== 1) unavailable();
    const selected = matches[0]!;
    const request = create(contract.ProviderShareManageRequestSchema, { ...scope, operationId, memberId, change,
      providerId: selected.providerId, shareId: selected.shareId, memberGeneration: selected.memberGeneration, shareRevision: selected.shareRevision });
    await confirm(request);
    context.signal.throwIfAborted(); context.assertCurrent();
    const receipt = await manager.change(request, context.signal);
    context.signal.throwIfAborted(); context.assertCurrent();
    return { scope: "device", deviceId, ...providerShareChangeView(request, receipt) };
  }

  /** Resolve the physical device from the same authorized directory used by
   * scheduled reads. Never substitute a different Backend on that computer. */
  usageDevice(device: string | undefined, backend: string | undefined, providerId: string, context: ProviderReadContext) {
    const matches = this.#routes(context.schedule.backendId).filter(entry => (!device || entry.source.targetDeviceId === device)
      && (!backend || entry.backendId === backend)
      && (context.controllerDeviceId === undefined || entry.source.controllerDeviceId === context.controllerDeviceId));
    if (!device && !backend || matches.length !== 1) unavailable();
    const deviceId = matches[0]!.source.targetDeviceId;
    const { entry } = this.#select(deviceId, providerId, context);
    if (entry.backendId !== matches[0]!.backendId) unavailable();
    this.sources.captureProviderScriptReader(entry.backendId);
    return { backendId: entry.backendId, deviceId };
  }

  async usageAccount(deviceId: string, providerId: string, context: ProviderReadContext) {
    const { result } = await this.#read(deviceId, "usage.get_subscription_usage", providerId, undefined, { ...context, cachedQuotaOnly: true });
    if (result.case !== "subscriptions" || result.value.accounts.length > 1) unavailable();
    return result.value.accounts[0];
  }

  async read(deviceId: string, method: string, providerId: string | undefined, memberId: string | undefined, context: ProviderReadContext) {
    const { view } = await this.#read(deviceId, method, providerId, memberId, context);
    return { scope: "device", deviceId, ...view };
  }

  async #read(deviceId: string, method: string, providerId: string | undefined, memberId: string | undefined, context: ProviderReadContext) {
    const { entry, providers } = this.#select(deviceId, providerId, context);
    let query: ReadQuery;
    switch (method) {
      case "usage.get_subscription_usage": query = { case: "subscriptions", value: true }; break;
      case "usage.get_provider_usage_history": query = { case: "history", value: create(contract.ProviderScriptHistoryQuerySchema,
        { providerId: providerId ?? unavailable(), includePartyIds: context.includePartyIds === true }) }; break;
      case "usage.get_provider_group": query = { case: "group", value: providerId ?? unavailable() }; break;
      case "settings.list_provider_share_members": query = { case: "members", value: true }; break;
      case "settings.get_provider_share_model_access": query = { case: "access",
        value: create(contract.ProviderScriptMemberKeySchema, { providerId: providerId ?? unavailable(), memberId: safeMemberId(memberId) }) }; break;
      default: return unavailable();
    }
    const { nodeId, backendId, instanceGeneration } = entry.catalog;
    const providerIds = !providerId || query.case === "group" || query.case === "history" ? providers : [providerId];
    const request = create(contract.ProviderScriptReadRequestSchema, { nodeId, backendId, instanceGeneration, providerIds, query,
      cachedQuotaOnly: context.cachedQuotaOnly === true });
    const read = this.sources.captureProviderScriptReader(entry.backendId);
    const response = await read(request, context.signal);
    context.assertCurrent();
    context.signal.throwIfAborted();
    return { view: resultView(request, response) as object, result: response.result };
  }
}
