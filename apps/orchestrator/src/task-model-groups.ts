import { quotaSubscription, taskQuotaAccount, type TaskQuotaObservation } from "./task-model-group-quota.js";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { modelPricesWithOverride, modelTokenPricesAt, type ProviderModel, type SessionDescriptor } from "@joko/core";
import { RevisionConflictError, StoreError, type OperationalStore } from "@joko/store";
import { providerGroupDefaultMember, type ProviderGroupDirectory, type ProviderGroupDirectorySource, type ProviderGroupMemberStatus } from "./provider-group-directory.js";
import { selectProviderGroupMember } from "./provider-group-scheduler.js";
import { belowQuotaReserve, type ProviderGroupQuota } from "./provider-group-quota.js";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";
import { autoProviderPrefix, physicalReference, taskProviderModelKey, taskProviderRoutes, type TaskProviderMember, type TaskProviderRoute } from "./task-model-group-provider-routes.js";
import { retireDeletedGroupFavorites } from "./model-favorite-settings.js";
import { isPublicProviderFamily } from "./public-provider-family.js";
import { validSubscriptionFingerprint } from "./paired-subscription-catalog.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { currentProviderCredentialHold, providerCredentialHoldSettingKey } from "./provider-rate-limit.js";

const CONFIG_KEY = "task-model-groups";
const ROTATION_KEY = "task-model-group-rotation";
const WEIGHTS_KEY = "task-model-group-weights";
const BINDING_KEY = "task-model-group-binding";
const DETACHED_KEY = "task-model-group-detached";
const MAX_GROUPS = 32;
const MAX_CANDIDATES = 16;
const MAX_SCHEDULES = 8;
const USD_TO_CNY = 6.7;
const ordinaryAgents: ReadonlySet<string> = new Set(["codex", "claude-agent-sdk-stdio", "pi", ACP_ENGINE_KIND]);

export interface TaskModelGroupSource {
  readonly providerRouteId?: string;
  readonly sourceKey: string;
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
}

interface Candidate {
  readonly source: TaskModelGroupSource;
  readonly disabled: boolean;
  readonly weight?: number;
  readonly reservePercent?: number;
}

interface Schedule {
  readonly startHour: number;
  readonly endHour: number;
  readonly useGroupId: string;
}

interface Group {
  readonly groupId: string;
  readonly name: string;
  readonly strategy: contract.TaskModelGroupStrategy;
  readonly candidates: readonly Candidate[];
  readonly effortId: string;
  readonly preferVisionWithImages: boolean;
  readonly schedules: readonly Schedule[];
  readonly reservePercent?: number;
}

interface Configuration {
  readonly revision: bigint;
  readonly groups: readonly Group[];
  readonly autoReservePercent: Readonly<Record<string, number>>;
}

function reserveValue(percent: number | undefined): number {
  if (percent === undefined) return 0;
  if (!Number.isInteger(percent) || percent < 1 || percent > 99) throw new StoreError("Invalid model group reserve.");
  return percent;
}

function slotReserve(config: Configuration, group: Group | undefined, candidate: Candidate): number {
  const family = candidate.source.providerRouteId?.slice("provider-family/".length);
  return Math.max(reserveValue(group?.reservePercent), reserveValue(candidate.reservePercent),
    family ? reserveValue(config.autoReservePercent[family]) : 0);
}

interface Choice {
  readonly reservePercent?: number;
  readonly slot: TaskModelGroupSource;
  readonly source: ProviderGroupDirectorySource;
  readonly reference: TaskModelGroupSource;
  readonly status: ProviderGroupMemberStatus;
  readonly model: ProviderModel;
  readonly cost: number;
  readonly weight: number;
  readonly weightDelta?: Readonly<Record<string, number>>;
}

export interface TaskModelGroupAssignment {
  readonly reservePercent?: number;
  readonly groupName: string;
  readonly effectiveGroupName: string;
  readonly model: ProviderModel;
  readonly source: ProviderGroupDirectorySource;
  readonly status: ProviderGroupMemberStatus;
  readonly profile: SessionRuntimeProfile;
  assertCurrent(): void;
  bind(sessionId: string, keepRotation?: boolean): void;
  /** Isolated chat inference has no task to bind. Account for an accepted
   * selection once without inventing a Session or a group membership. */
  commitIsolated(): void;
}

interface TaskModelGroupBinding {
  readonly groupId: string;
  readonly effectiveGroupId: string;
  readonly revision: string;
  readonly source: TaskModelGroupSource;
  readonly selectedSlot?: TaskModelGroupSource;
  readonly rotationCommitted: boolean;
  readonly weightDelta?: Readonly<Record<string, number>>;
}

function readTaskModelGroupBinding(store: OperationalStore, sessionId: string, throughRevision?: bigint): TaskModelGroupBinding | undefined {
  const saved = store.findSetting<TaskModelGroupBinding>("session", sessionId, BINDING_KEY);
  return saved !== undefined && (throughRevision === undefined || saved.revision <= throughRevision) ? saved.value : undefined;
}

export function clearTaskModelGroupBinding(store: OperationalStore, sessionId: string): void {
  if (readTaskModelGroupBinding(store, sessionId)) store.deleteSetting("session", sessionId, BINDING_KEY);
}

export function taskModelGroupDetached(store: OperationalStore, sessionId: string): boolean {
  return store.findSetting<boolean>("session", sessionId, DETACHED_KEY)?.value === true;
}

export function detachTaskModelGroup(store: OperationalStore, sessionId: string): boolean {
  const detached = readTaskModelGroupBinding(store, sessionId) !== undefined;
  clearTaskModelGroupBinding(store, sessionId);
  if (!taskModelGroupDetached(store, sessionId)) store.setSetting("session", sessionId, DETACHED_KEY, true);
  return detached;
}

export function boundTaskModelGroupId(
  store: OperationalStore,
  sessionId: string,
  profile: Pick<SessionDescriptor, "backendId" | "providerId" | "modelId"> | undefined
): string | undefined {
  const binding = readTaskModelGroupBinding(store, sessionId);
  if (binding && profile && profile.backendId === binding.source.backendId
    && profile.providerId === binding.source.providerId && profile.modelId === binding.source.modelId) return binding.groupId;
  return undefined;
}

interface ResolveOptions {
  readonly signal: AbortSignal;
  readonly accepts?: (source: ProviderGroupDirectorySource, model: ProviderModel) => boolean;
  readonly lastPicked?: TaskModelGroupSource;
  readonly lastSlot?: TaskModelGroupSource;
  readonly requireReady?: boolean;
}

// A fingerprint is private to the paired catalog. Only the relationship between
// currently usable routes can leave it, and only on the owner's explicit read.
function subscriptionPools(live: ReadonlySet<ProviderGroupDirectorySource>) {
  const pools = new Map<string, contract.SubscriptionQuotaRoute[]>();
  for (const source of live) {
    const proof = source.subscriptionSourceKey, generation = source.nativeBackendInstanceGeneration;
    if (!proof || !validSubscriptionFingerprint(proof) || source.kind === "share" || source.received || source.remoteGroup
      || source.agentKind === ACP_ENGINE_KIND || source.accessKind !== "subscription"
      || !generation || !Number.isSafeInteger(generation) || generation < 1) continue;
    try { source.assertCurrent(); } catch { continue; }
    const routes = pools.get(proof) ?? [];
    routes.push(create(contract.SubscriptionQuotaRouteSchema, { nodeId: source.nodeId, backendId: source.backendId,
      nativeBackendId: source.nativeBackendId, providerId: source.providerId, instanceGeneration: BigInt(generation) }));
    pools.set(proof, routes);
  }
  return [...pools.values()].filter(routes => routes.length > 1).map(routes => ({ routes }));
}

export class TaskModelGroups {
  constructor(readonly options: {
    readonly store: OperationalStore;
    readonly directory: ProviderGroupDirectory;
    readonly ownerId: string;
    readonly ownerGeneration: () => string;
    readonly readCapacity?: (source: ProviderGroupDirectorySource, signal: AbortSignal) => Promise<TaskQuotaObservation | undefined>;
    readonly modelEnabled: (backendId: string, providerId: string, modelId: string) => boolean;
    readonly now: () => number;
  }) {}

  get config(): Configuration {
    const saved = this.options.store.findSetting<Omit<Configuration, "revision">>("service", this.options.ownerId, CONFIG_KEY);
    if (!saved) return { revision: 0n, groups: [], autoReservePercent: {} };
    if (!Array.isArray(saved.value.groups) || !saved.value.autoReservePercent) throw new StoreError("Invalid model group configuration.");
    return { ...saved.value, revision: saved.revision };
  }

  list(includeSubscriptionPools = false): contract.ListTaskModelGroupsResponse {
    const config = this.config, saved = new Set(config.groups.flatMap(group => group.candidates.map(candidate => candidateKey(candidate.source))));
    const sources = this.options.directory.sources().filter(source => ordinaryAgents.has(source.agentKind));
    const routes = [...this.providerRoutes(sources).values()];
    const routeRows = routes.filter(route => route.listed || saved.has(candidateKey(route.reference))).map(route =>
      create(contract.TaskModelGroupSourceSchema, { source: route.reference, modelName: route.modelName, providerName: route.name,
        available: true, supportsImages: route.members.some(member => member.model.supportsImages),
        routeMembers: route.members.map(member => ({ source: member.reference, sameModelsOnly: member.sameModelsOnly === true })) }));
    const shown = new Set(routeRows.map(row => candidateKey(row.source!)));
    for (const group of config.groups) for (const { source } of group.candidates) {
      if (!source.providerRouteId || shown.has(candidateKey(source))) continue;
      shown.add(candidateKey(source));
      routeRows.push(create(contract.TaskModelGroupSourceSchema, { source, modelName: source.modelId, providerName: source.providerRouteId.slice("provider-family/".length) }));
    }
    const live = new Set<ProviderGroupDirectorySource>();
    const physical = sources.flatMap(source => {
      const available = source.available && (source.kind === "local" || source.remotelyEnabled);
      return source.models.flatMap(model => {
        const openAiKey = source.kind === "local" ? source.openAiAccount?.(model.modelId) : undefined;
        const hold = openAiKey?.kind === "key"
          ? currentProviderCredentialHold(
              this.options.store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey(source.backendId, source.providerId))?.value,
              openAiKey.holdGeneration ?? openAiKey.generation
            )
          : undefined;
        const paused = hold !== undefined || openAiKey?.retryAt !== undefined;
        const usable = available && !paused && this.modelEnabled(source, model);
        if (usable && includeSubscriptionPools) live.add(source);
        const reference = physicalReference(source, model);
        return usable || paused || saved.has(candidateKey(reference))
          ? [wireSource(source, model, usable, paused, hold?.kind ?? (paused ? "RATE_LIMITED" : ""))]
          : [];
      });
    });
    return create(contract.ListTaskModelGroupsResponseSchema, { config: wireConfig(config),
      automaticGroups: routes.filter(route => route.listed && !config.groups.some(group => group.groupId === route.groupId)).map(route => {
        const group = routeGroup(route), reservePercent = slotReserve(config, group, group.candidates[0]!);
        return wireGroup(reservePercent ? { ...group, reservePercent } : group);
      }),
      sources: [...routeRows, ...physical], subscriptionPools: subscriptionPools(live) });
  }

  async listWithQuotas(includeSubscriptionPools: boolean, signal: AbortSignal): Promise<contract.ListTaskModelGroupsResponse> {
    signal.throwIfAborted();
    const generation = this.options.ownerGeneration(), config = this.config, now = this.options.now();
    const catalog = this.list(includeSubscriptionPools), read = this.options.readCapacity;
    if (!read) return catalog;
    const sources = this.options.directory.sources().filter(source => ordinaryAgents.has(source.agentKind));
    const routes = this.providerRoutes(sources);
    const groups = [...config.groups, ...catalog.automaticGroups.flatMap(row => {
      const route = routes.get(row.groupId);
      return route ? [routeGroup(route)] : [];
    })];
    const visible = (list: contract.ListTaskModelGroupsResponse) => new Set(list.sources.flatMap(row =>
      row.available && !row.paused && row.source && !row.source.providerRouteId ? [candidateKey(row.source)] : []));
    const eligible = visible(catalog), live = new Map<string, ProviderGroupDirectorySource>();
    const pools = new Map<string, TaskProviderMember[]>();
    const hour = new Date(now).getHours();
    for (const group of groups) {
      const active = scheduledGroup(group, config.groups, hour);
      const members = candidateMembers(active, sources, routes).flat().filter(member =>
        eligible.has(candidateKey(member.reference)) && quotaSubscription(member.source));
      if (members.length < 2) continue;
      pools.set(group.groupId, members);
      for (const member of members) live.set(member.source.key, member.source);
    }
    if (!live.size) return catalog;
    const readings = new Map<string, TaskQuotaObservation>();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
    const done = new Promise<void>(resolve => deadline.addEventListener("abort", () => resolve(), { once: true }));
    await Promise.race([done, Promise.all([...live.values()].map(async source => {
      source.assertCurrent();
      try {
        const observation = await read(source, deadline);
        if (observation && !deadline.aborted) readings.set(source.key, observation);
      } catch {
        // An unavailable usage endpoint cannot remove a selectable model.
      }
    }))]);
    signal.throwIfAborted();
    if (generation !== this.options.ownerGeneration()) throw new StoreError("The model group owner changed.");
    assertRevision(config.revision, this.config.revision);
    const current = new Map(this.options.directory.sources().map(source => [source.key, source]));
    for (const source of live.values()) {
      source.assertCurrent();
      const next = current.get(source.key);
      if (!next || !quotaSubscription(next) || source.kind !== next.kind || source.providerId !== next.providerId
        || source.backendId !== next.backendId || source.nativeBackendId !== next.nativeBackendId
        || source.nativeBackendInstanceGeneration !== next.nativeBackendInstanceGeneration || source.subscriptionSourceKey !== next.subscriptionSourceKey)
        throw new StoreError("The subscription source changed.");
      next.assertCurrent();
    }
    const result = this.list(includeSubscriptionPools), stillVisible = visible(result), sampled = this.options.now();
    if (new Date(sampled).getHours() !== hour) return result;
    for (const [groupId, members] of pools) {
      const accounts = members.flatMap(member => {
        const observation = readings.get(member.source.key);
        if (!observation || !stillVisible.has(candidateKey(member.reference))) return [];
        const account = taskQuotaAccount(member.source, member.model.modelId, observation, sampled);
        return account ? [account] : [];
      });
      if (accounts.length !== members.length) continue;
      const quota = contract.subscriptionQuotaPool(groupId, accounts, sampled);
      if (quota && quota.accountCount > 1) result.quotas.push(quota);
    }
    return result;
  }

  private providerRoutes(sources = this.options.directory.sources(), accepts?: ResolveOptions["accepts"]) {
    return taskProviderRoutes(sources, (source, model) => this.modelEnabled(source, model) && accepts?.(source, model) !== false);
  }

  savedSelection(groupId: string): contract.TaskModelGroupSelection | undefined {
    const config = this.config;
    return (config.groups.some(group => group.groupId === groupId) || groupId.startsWith(autoProviderPrefix) && this.providerRoutes().has(groupId))
      ? create(contract.TaskModelGroupSelectionSchema, { groupId, expectedRevision: config.revision }) : undefined;
  }

  captureSelection(groupId: string, expectedRevision: bigint): () => void {
    const generation = this.options.ownerGeneration();
    const current = () => {
      if (this.options.ownerGeneration() !== generation || this.savedSelection(groupId)?.expectedRevision !== expectedRevision) throw new StoreError("The selected model group changed.");
    };
    current(); return current;
  }

  captureCardSelection(selection: contract.TaskModelGroupSelection, route: contract.AppDefaultModelRouteValue): () => void {
    const assertGroup = this.captureSelection(selection.groupId, selection.expectedRevision);
    const eligibleMember = () => {
      assertGroup();
      const { groups } = this.config;
      const sources = this.options.directory.sources(), routes = this.providerRoutes(sources);
      const automatic = routes.get(selection.groupId);
      const original = groups.find(group => group.groupId === selection.groupId) ?? (automatic && routeGroup(automatic));
      if (!original || route.fastMode !== false) return undefined;
      const effective = scheduledGroup(original, groups, new Date(this.options.now()).getHours());
      return candidateMembers(effective, sources, routes).flat().find(({ source, model }) =>
        source.backendId === route.backendId && source.providerId === route.providerId && model.modelId === route.modelId
        && source.available && (source.kind === "local" || source.remotelyEnabled) && this.modelEnabled(source, model)
        && route.effort === (model.thinkingLevels.includes(effective.effortId) ? effective.effortId : ""));
    };
    const member = eligibleMember();
    if (!member) throw new StoreError("The card model is unavailable in the selected model group.");
    const current = () => {
      if (eligibleMember()?.source.key !== member.source.key) throw new StoreError("The selected card model group route changed.");
      member.source.assertCurrent();
    };
    current(); return current;
  }

  localFallbacks(groupId: string): SessionRuntimeProfile[] | undefined {
    return this.localFallbackReader()(groupId);
  }

  /** Reuse one read-only directory while projecting a whole catalog. The
   * scheduler still checks live revisions and availability at admission. */
  localFallbackReader(): (groupId: string) => SessionRuntimeProfile[] | undefined {
    return this.fallbackReader(source => source.kind === "local");
  }

  /** One-shot utility inference reads only the current local schedule. Do not
   * refresh accounts, claim a task or advance any group's rotation. */
  localTextGroups(
    accepts: (route: contract.AuxiliaryTextReference) => boolean,
    cachedQuota?: (route: contract.AuxiliaryTextReference, now: number) => ProviderGroupQuota
  ) {
    const config = this.config;
    if (!config.groups.length) return { revision: config.revision, groups: [] };
    const now = this.options.now();
    const rotation = this.options.store.findSetting<Record<string, string>>("service", this.options.ownerId, ROTATION_KEY)?.value;
    const weights = this.weights();
    const sources = this.options.directory.sources().filter(source => {
      if (!source.available || source.kind !== "local" || source.remoteGroup || source.received || source.agentKind === ACP_ENGINE_KIND) return false;
      try { source.assertCurrent(); return true; } catch { return false; }
    });
    const route = ({ source, model }: Pick<TaskProviderMember, "source" | "model">): contract.AuxiliaryTextReference => ({
      backendId: source.backendId, providerId: source.providerId, modelId: model.modelId,
      ...(source.accessKind === "subscription" || source.openAiAccount?.(model.modelId)?.kind === "subscription" ? { nativeAccount: true } : {})
    });
    const routes = this.providerRoutes(sources, (source, model) => accepts(route({ source, model })));
    const groups = config.groups.map(original => {
      const group = scheduledGroup(original, config.groups, new Date(now).getHours());
      const models: contract.AuxiliaryTextReference[] = [];
      const slots = candidateMembers(group, sources, routes).map((members, index) => {
        const candidate = group.candidates[index]!;
        const choices = members.flatMap((member): Choice[] => {
          const { source, model, reference } = member;
          const ref = route(member);
          if (!this.modelEnabled(source, model) || !accepts(ref)) return [];
          const status: ProviderGroupMemberStatus = {
            member: providerGroupDefaultMember(source), reachable: true, available: true, model, running: 0,
            quota: cachedQuota?.(ref, now) ?? { limited: false }, assertCurrent: source.assertCurrent
          };
          if (belowQuotaReserve(status.quota, slotReserve(config, group, candidate))) return [];
          models.push(ref);
          return [{ source, reference, model, status, slot: candidate.source, weight: candidate.weight ?? 1,
            cost: group.strategy === contract.TaskModelGroupStrategy.LOWEST_COST ? this.cost(source, model, status, now) : Infinity }];
        });
        return pickChoice({ ...group, strategy: contract.TaskModelGroupStrategy.EXPIRING_QUOTA }, choices, now, undefined, false);
      });
      const first = pickChoice(group, slots, now, rotation?.[group.groupId], false, weights?.[group.groupId]);
      const preferred = first && contract.auxiliaryTextRouteKey(route(first));
      const index = preferred ? models.findIndex(model => contract.auxiliaryTextRouteKey(model) === preferred) : -1;
      if (index > 0) models.unshift(...models.splice(index, 1));
      return { groupId: original.groupId, name: original.name, effectiveGroupId: group.groupId, models };
    });
    return { revision: config.revision, groups };
  }

  /** Group displays with a separately granted remote computer must supply
   * their own source filter. Never broaden the Home-only fallback default. */
  fallbackReader(accepts: NonNullable<ResolveOptions["accepts"]>): (groupId: string) => SessionRuntimeProfile[] | undefined {
    const { groups } = this.config;
    const sources = this.options.directory.sources(), routes = this.providerRoutes(sources);
    const hour = new Date(this.options.now()).getHours();
    return groupId => {
      const route = routes.get(groupId);
      const original = groups.find(group => group.groupId === groupId) ?? (route && routeGroup(route));
      if (!original) return undefined;
      const effective = scheduledGroup(original, groups, hour);
      const reachable = new Set([original]);
      for (const group of reachable) for (const window of group.schedules) {
        const next = groups.find(item => item.groupId === window.useGroupId);
        if (next) reachable.add(next);
      }
      return [effective, ...[...reachable].filter(group => group !== effective)].flatMap(group =>
        candidateMembers(group, sources, routes).flatMap(members =>
          members.flatMap(({ source, model }) => source.available && (source.kind === "local" || source.remotelyEnabled)
            && accepts(source, model) && this.modelEnabled(source, model)
            ? [{ backendId: source.backendId, providerId: source.providerId, modelId: model.modelId, fastMode: false,
              ...(model.thinkingLevels.includes(group.effortId) ? { effort: group.effortId } : {}) }] : [])));
    };
  }

  save(expectedRevision: bigint, input: readonly contract.TaskModelGroup[], percentages: Readonly<Record<string, number>> = {}): contract.TaskModelGroupConfig {
    const groups = parseGroups(input);
    const autoReservePercent = Object.fromEntries(Object.keys(percentages).sort().map(family => {
      if (!isPublicProviderFamily(family) || percentages[family] === undefined) throw new StoreError("Invalid automatic provider family.");
      return [family, reserveValue(percentages[family])];
    }));
    return this.options.store.transaction(store => {
      const current = this.config;
      assertRevision(expectedRevision, current.revision);
      if (groups.some(group => group.groupId.startsWith(autoProviderPrefix) && !current.groups.some(prior => prior.groupId === group.groupId))) {
        throw new StoreError("Automatic provider routes cannot be saved as user groups.");
      }
      if (JSON.stringify(current.groups) === JSON.stringify(groups)
        && JSON.stringify(current.autoReservePercent) === JSON.stringify(autoReservePercent)) return wireConfig(current);
      const saved = store.setSetting("service", this.options.ownerId, CONFIG_KEY, { groups, autoReservePercent });
      const retained = new Set(groups.map(group => group.groupId));
      retireDeletedGroupFavorites(store, new Set(current.groups.map(group => group.groupId).filter(id => !retained.has(id))));
      const weights = this.weights();
      if (weights) store.setSetting("service", this.options.ownerId, WEIGHTS_KEY, Object.fromEntries(groups.flatMap(group => {
        const prior = current.groups.find(item => item.groupId === group.groupId);
        return prior?.strategy === group.strategy && JSON.stringify(prior.candidates) === JSON.stringify(group.candidates) && weights[group.groupId]
          ? [[group.groupId, weights[group.groupId]]] : [];
      })));
      const rotation = store.findSetting<Record<string, string>>("service", this.options.ownerId, ROTATION_KEY)?.value;
      if (rotation) store.setSetting("service", this.options.ownerId, ROTATION_KEY, Object.fromEntries(
        groups.flatMap(group => {
          const last = rotation[group.groupId];
          return last !== undefined && group.candidates.some(candidate => candidateKey(candidate.source) === last)
            ? [[group.groupId, last]] : [];
        })));
      return wireConfig({ revision: saved.revision, groups, autoReservePercent });
    });
  }

  async preview(selection: contract.TaskModelGroupSelection, signal: AbortSignal): Promise<contract.PreviewTaskModelGroupResponse> {
    const resolved = await this.resolve(selection, { signal });
    return create(contract.PreviewTaskModelGroupResponseSchema, resolved === undefined ? {} : {
      groupName: resolved.groupName, effectiveGroupName: resolved.effectiveGroupName,
      selected: wireSource(resolved.source, resolved.model, true), effortId: resolved.profile.effort ?? "",
      quotaLimited: resolved.status.quota.limited,
      ...(resolved.status.quota.resetAt === undefined ? {} : { availableAtMs: BigInt(Math.ceil(resolved.status.quota.resetAt)) })
    });
  }

  binding(sessionId: string, throughRevision?: bigint): TaskModelGroupBinding | undefined {
    return readTaskModelGroupBinding(this.options.store, sessionId, throughRevision);
  }

  ownsRoute(sessionId: string, profile: Pick<SessionRuntimeProfile, "backendId" | "providerId" | "modelId"> | undefined): boolean {
    return boundTaskModelGroupId(this.options.store, sessionId, profile) !== undefined;
  }

  boundReserve(sessionId: string, profile: Pick<SessionRuntimeProfile, "backendId" | "providerId" | "modelId">): number | undefined {
    const binding = this.binding(sessionId);
    if (!binding || profile.backendId !== binding.source.backendId || profile.providerId !== binding.source.providerId
      || profile.modelId !== binding.source.modelId) return undefined;
    const config = this.config, slot = binding.selectedSlot ?? binding.source;
    const original = config.groups.find(item => item.groupId === binding.groupId);
    if (!original) return binding.groupId.startsWith(autoProviderPrefix) && slot.providerRouteId
      ? slotReserve(config, undefined, { source: slot, disabled: false }) || undefined : undefined;
    const group = scheduledGroup(original, config.groups, new Date(this.options.now()).getHours());
    const candidate = group.candidates.find(item => candidateKey(item.source) === candidateKey(slot));
    return candidate && !candidate.disabled ? slotReserve(config, group, candidate) || undefined : undefined;
  }

  async boundQuota(sessionId: string, signal: AbortSignal): Promise<ProviderGroupQuota | undefined> {
    const reference = this.binding(sessionId)?.source;
    const source = reference && this.options.directory.sources().find(source => source.key === reference.sourceKey
      && source.backendId === reference.backendId && source.providerId === reference.providerId);
    if (!reference || !source) return undefined;
    let quota: ProviderGroupQuota;
    try {
      const status = await this.options.directory.read(providerGroupDefaultMember(source), {
        agentKind: source.agentKind, modelId: reference.modelId, ownTask: true
      }, signal);
      if (!status.reachable || !status.model) return undefined;
      quota = status.quota;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
    const percent = this.boundReserve(sessionId, reference);
    if (!percent || !belowQuotaReserve(quota, percent)) return quota;
    const resetAt = Math.max(0, ...(quota.reserveWindows ?? []).filter(window => window.left <= percent).map(window => window.resetAt ?? 0));
    if (!resetAt) throw new StoreError("The selected model has reached its quota reserve.");
    return { ...quota, limited: true, resetAt };
  }

  commitBoundRotation(sessionId: string): void {
    const binding = this.binding(sessionId);
    if (binding === undefined || binding.rotationCommitted) return;
    this.options.store.transaction(store => {
      this.advance(store, binding);
      store.setSetting("session", sessionId, BINDING_KEY, { ...binding, rotationCommitted: true });
    });
  }

  private advance(store: OperationalStore, binding: TaskModelGroupBinding): void {
    if (this.config.revision.toString() !== binding.revision) return;
    const current = store.findSetting<Record<string, string>>("service", this.options.ownerId, ROTATION_KEY)?.value ?? {};
    store.setSetting("service", this.options.ownerId, ROTATION_KEY, { ...current, [binding.effectiveGroupId]: candidateKey(binding.selectedSlot ?? binding.source) });
    if (binding.weightDelta) {
      const groups = this.weights() ?? {}, counters = { ...groups[binding.effectiveGroupId] };
      for (const [key, delta] of Object.entries(binding.weightDelta)) counters[key] = (counters[key] ?? 0) + delta;
      store.setSetting("service", this.options.ownerId, WEIGHTS_KEY, { ...groups, [binding.effectiveGroupId]: counters });
    }
  }

  private weights() {
    return this.options.store.findSetting<Record<string, Record<string, number>>>("service", this.options.ownerId, WEIGHTS_KEY)?.value;
  }

  async resolve(selection: contract.TaskModelGroupSelection, options: ResolveOptions): Promise<TaskModelGroupAssignment | undefined> {
    const generation = this.options.ownerGeneration(), config = this.config, now = this.options.now();
    const assertCurrent = () => {
      options.signal.throwIfAborted();
      if (generation !== this.options.ownerGeneration()) throw new StoreError("The model group owner changed.");
      assertRevision(config.revision, this.config.revision);
    };
    assertCurrent();
    assertRevision(selection.expectedRevision, config.revision);
    const sources = this.options.directory.sources();
    const stored = config.groups.find(group => group.groupId === selection.groupId);
    const route = !stored && selection.groupId.startsWith(autoProviderPrefix) ? this.providerRoutes(sources).get(selection.groupId) : undefined;
    const original = stored ?? (route && routeGroup(route));
    if (!original) throw new StoreError("The selected model group is no longer available.");
    const group = scheduledGroup(original, config.groups, new Date(now).getHours());
    const requestedRoutes = group.candidates.filter(candidate => !candidate.disabled).map(candidate => candidate.source).filter(ref => ref.providerRouteId);
    const routesForScope = (directory: readonly ProviderGroupDirectorySource[], filter = true) => requestedRoutes.length === 0 ? new Map<string, TaskProviderRoute>()
      : this.providerRoutes(directory, (source, model) => requestedRoutes.some(ref =>
        (source.agentKind === ACP_ENGINE_KIND || ref.providerRouteId === "provider-family/" + source.brand)
        && ref.modelId === taskProviderModelKey(model)) && (!filter || options.accepts?.(source, model) !== false));
    const members = candidateMembers(group, sources, routesForScope(sources));
    const read = async ({ source, model, reference }: TaskProviderMember, candidate: Candidate): Promise<Choice | undefined> => {
      if (candidate.disabled) return undefined;
      if (!this.modelEnabled(source, model) || options.accepts?.(source, model) === false) return undefined;
      const reserve = slotReserve(config, group, candidate);
      try {
        const status = await this.options.directory.read(providerGroupDefaultMember(source), {
          agentKind: source.agentKind, modelId: reference.modelId, ownTask: true, newAssignment: true
        }, options.signal);
        if (!status.reachable || !status.model || (!status.available && !status.quota.limited)) return undefined;
        if (belowQuotaReserve(status.quota, reserve)) return undefined;
        if (reserve && source.agentKind === ACP_ENGINE_KIND) {
          const state = await this.options.directory.pluginModel(status.member, model.modelId, options.signal);
          if (state && (state.exhausted || belowQuotaReserve({ minWindowLeft: state.minWindowLeft }, reserve))) return undefined;
        }
        return { source, reference, slot: candidate.source, status, model, weight: candidate.weight ?? 1, reservePercent: reserve || undefined, cost: group.strategy === contract.TaskModelGroupStrategy.LOWEST_COST
          ? this.cost(source, model, status, now) : Infinity } satisfies Choice;
      } catch {
        options.signal.throwIfAborted();
        return undefined;
      }
    };
    const choices = await Promise.all(group.candidates.map(async (candidate, index) => {
      const optionsForSlot = await Promise.all(members[index]!.map(member => read(member, candidate)));
      if (!candidate.source.providerRouteId) return optionsForSlot[0];
      const withEffort = group.effortId && optionsForSlot.filter(option => option?.model.thinkingLevels.includes(group.effortId) && !option.status.quota.limited);
      return pickChoice({ ...group, strategy: contract.TaskModelGroupStrategy.EXPIRING_QUOTA },
        withEffort && withEffort.length > 0 ? withEffort : optionsForSlot, now, undefined, selection.hasImages);
    }));
    assertCurrent();
    const rotation = this.options.store.findSetting<Record<string, string>>("service", this.options.ownerId, ROTATION_KEY)?.value;
    let last = rotation?.[group.groupId];
    if (options.lastSlot !== undefined) {
      const previous = candidateKey(options.lastSlot);
      if (group.candidates.some(candidate => candidateKey(candidate.source) === previous)) last = previous;
    } else if (options.lastPicked !== undefined) {
      const previous = candidateKey(options.lastPicked);
      const originalMembers = candidateMembers(group, sources, routesForScope(sources, false));
      const previousSlot = group.candidates.findIndex((candidate, index) => candidateKey(candidate.source) === previous
        || originalMembers[index]!.some(member => candidateKey(member.reference) === previous));
      if (previousSlot >= 0) last = candidateKey(group.candidates[previousSlot]!.source);
    }
    const counters = group.strategy === contract.TaskModelGroupStrategy.WEIGHTED ? this.weights()?.[group.groupId] : undefined;
    const picked = pickChoice(group, choices, now, last, selection.hasImages, counters);
    if (!picked || options.requireReady === true && picked.status.quota.limited) return undefined;
    const effort = picked.model.thinkingLevels.includes(group.effortId) ? group.effortId : undefined;
    const assertChoice = () => {
      assertCurrent();
      picked.status.assertCurrent();
      const currentSources = this.options.directory.sources();
      const live = currentSources.find(source => source.key === picked.source.key && source.backendId === picked.source.backendId && source.providerId === picked.source.providerId);
      const currentModel = live?.models.find(model => model.modelId === picked.reference.modelId);
      if (picked.slot.providerRouteId) {
        const index = group.candidates.findIndex(candidate => candidateKey(candidate.source) === candidateKey(picked.slot));
        if (!candidateMembers(group, currentSources, routesForScope(currentSources))[index]?.some(member => candidateKey(member.reference) === candidateKey(picked.reference))
          || live?.subscriptionSourceKey !== picked.source.subscriptionSourceKey) throw new StoreError("The selected provider route member changed.");
      }
      if (!live || !live.available || !currentModel || !this.modelEnabled(live, currentModel) || options.accepts?.(live, currentModel) === false
        || (effort !== undefined && !currentModel.thinkingLevels.includes(effort))) throw new StoreError("The selected model group source changed.");
    };
    const binding: TaskModelGroupBinding = {
      groupId: original.groupId, effectiveGroupId: group.groupId, revision: config.revision.toString(),
      source: picked.reference, ...(picked.slot.providerRouteId ? { selectedSlot: picked.slot } : {}),
      rotationCommitted: false, ...(picked.weightDelta ? { weightDelta: picked.weightDelta } : {})
    };
    let isolated = false;
    return {
      ...(picked.reservePercent ? { reservePercent: picked.reservePercent } : {}),
      source: picked.source, model: picked.model, status: picked.status, profile: {
        backendId: picked.reference.backendId, providerId: picked.reference.providerId, modelId: picked.reference.modelId,
        ...(effort === undefined ? {} : { effort }), fastMode: false
      }, groupName: original.name, effectiveGroupName: group.name,
      assertCurrent: assertChoice,
      commitIsolated: () => {
        if (isolated) return;
        this.options.store.transaction(store => { assertChoice(); this.advance(store, binding); });
        isolated = true;
      },
      bind: (sessionId, keepRotation = false) => {
        assertChoice();
        if (taskModelGroupDetached(this.options.store, sessionId)) this.options.store.deleteSetting("session", sessionId, DETACHED_KEY);
        this.options.store.setSetting("session", sessionId, BINDING_KEY, { ...binding, rotationCommitted: keepRotation });
      }
    };
  }

  private modelEnabled(source: ProviderGroupDirectorySource, model: ProviderModel): boolean {
    return ordinaryAgents.has(source.agentKind) && contract.supportsConversationOutput(model)
      && this.options.modelEnabled(source.backendId, source.providerId, model.modelId)
      && (source.kind !== "local" || source.openAiAccount?.(model.modelId)?.retryAt === undefined);
  }

  private cost(source: ProviderGroupDirectorySource, model: ProviderModel, status: ProviderGroupMemberStatus, at: number): number {
    const quota = status.quota;
    if (quota.headroom !== undefined || quota.pacingWindow || quota.weeklyResetAt !== undefined || quota.fiveHourResetAt !== undefined) return 0;
    if (source.accessKind === "subscription" || source.openAiAccount?.(model.modelId)?.kind === "subscription") return Infinity;
    const quote = source.kind === "local"
      ? modelPricesWithOverride(model, this.options.store.findModelPriceOverride(this.options.ownerId, source.backendId, source.providerId, model.modelId), { at })
      : modelTokenPricesAt(model, { at });
    if (quote === undefined || quote.cost.output === undefined) return Infinity;
    const output = quote.cost.output;
    if (quote.currencyCode === "CNY") return output / USD_TO_CNY;
    return quote.currencyCode === "USD" ? output : Infinity;
  }
}

function pickChoice(group: Group, choices: readonly (Choice | undefined)[], now: number, last: string | undefined, hasImages: boolean,
  counters?: Readonly<Record<string, number>>): Choice | undefined {
  const useVision = hasImages && group.preferVisionWithImages && choices.some(choice => choice?.model.supportsImages);
  const eligible = choices.filter((choice): choice is Choice => choice !== undefined && (!useVision || choice.model.supportsImages));
  const ready = eligible.filter(choice => !choice.status.quota.limited);
  if (ready.length === 0) return eligible.reduce<Choice | undefined>((best, choice) =>
    best === undefined || (choice.status.quota.resetAt ?? Infinity) < (best.status.quota.resetAt ?? Infinity) ? choice : best, undefined);
  switch (group.strategy) {
    case contract.TaskModelGroupStrategy.LOWEST_COST:
      return ready.reduce((best, choice) => choice.cost < best.cost ? choice : best);
    case contract.TaskModelGroupStrategy.HEADROOM:
      return ready.reduce((best, choice) => (choice.status.quota.headroom ?? -1) > (best.status.quota.headroom ?? -1) ? choice : best);
    case contract.TaskModelGroupStrategy.WEIGHTED: {
      const score = (choice: Choice) => (counters?.[candidateKey(choice.slot)] ?? 0) + choice.weight;
      const picked = ready.reduce((best, choice) => score(choice) > score(best) ? choice : best);
      const total = ready.reduce((sum, choice) => sum + choice.weight, 0);
      return { ...picked, weightDelta: Object.fromEntries(ready.map(choice =>
        [candidateKey(choice.slot), choice === picked ? choice.weight - total : choice.weight])) };
    }
    case contract.TaskModelGroupStrategy.DRAIN:
    case contract.TaskModelGroupStrategy.ROUND_ROBIN: {
      const lastIndex = group.candidates.findIndex(candidate => candidateKey(candidate.source) === last);
      if (group.strategy === contract.TaskModelGroupStrategy.DRAIN && lastIndex >= 0 && ready.some(choice => choice === choices[lastIndex])) return choices[lastIndex];
      return ready.find(choice => choices.indexOf(choice) > lastIndex) ?? ready[0];
    }
    case contract.TaskModelGroupStrategy.EXPIRING_QUOTA: {
      const picks = ready.map(({ reference, status }) => ({
        id: candidateKey(reference), available: true, paused: false, running: 0, capacity: 1, weight: 1,
        ...(status.quota.urgency === undefined ? {} : { urgency: status.quota.urgency }),
        ...(status.quota.fiveHourTight === undefined ? {} : { fiveHourTight: status.quota.fiveHourTight })
      }));
      const winner = selectProviderGroupMember(picks, "least_busy", { now });
      return ready.find(({ reference }) => candidateKey(reference) === winner);
    }
    default: return ready[0];
  }
}

function scheduledGroup(base: Group, groups: readonly Group[], hour: number): Group {
  const visited = new Set([base.groupId]);
  let effective = base;
  for (;;) {
    const schedule = effective.schedules.find(({ startHour, endHour }) => startHour < endHour
      ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour);
    if (schedule === undefined) return effective;
    const next = groups.find(group => group.groupId === schedule.useGroupId);
    if (next === undefined || visited.has(next.groupId)) return base;
    visited.add(next.groupId);
    effective = next;
  }
}

function routeGroup(route: TaskProviderRoute): Group {
  return { groupId: route.groupId, name: route.name + " · " + route.modelName, strategy: contract.TaskModelGroupStrategy.EXPIRING_QUOTA,
    candidates: [{ source: route.reference, disabled: false }], effortId: "", preferVisionWithImages: true, schedules: [] };
}

function candidateMembers(group: Group, sources: readonly ProviderGroupDirectorySource[], routes: ReadonlyMap<string, TaskProviderRoute>): TaskProviderMember[][] {
  const bySource = new Map(sources.map(source => [source.key, source]));
  const byRoute = new Map([...routes.values()].map(route => [candidateKey(route.reference), route.members]));
  const seen = new Set<string>();
  return group.candidates.map(({ source: ref, disabled }) => {
    if (disabled) return [];
    let members = ref.providerRouteId ? byRoute.get(candidateKey(ref)) ?? [] : [];
    if (!ref.providerRouteId) {
      const source = bySource.get(ref.sourceKey);
      const model = source?.models.find(model => model.modelId === ref.modelId);
      if (source && model && source.backendId === ref.backendId && source.providerId === ref.providerId) members = [{ source, model, reference: ref }];
    }
    return members.filter(member => {
      const key = candidateKey(member.reference);
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  });
}

function candidateKey(source: TaskModelGroupSource): string {
  return JSON.stringify([source.sourceKey, source.backendId, source.providerId, source.modelId]);
}

function assertRevision(expected: bigint, actual: bigint): void {
  if (expected !== actual) throw new RevisionConflictError("Model groups", CONFIG_KEY, expected, actual);
}

function key(value: string, maximum = 512): string {
  if (!value || value !== value.trim() || value.length > maximum || /[\p{Cc}\u2028\u2029]/u.test(value)) {
    throw new StoreError("Invalid model group identity.");
  }
  return value;
}

function parseGroups(input: readonly contract.TaskModelGroup[]): Group[] {
  if (input.length > MAX_GROUPS) throw new StoreError("Too many model groups.");
  const ids = new Set(input.map(group => key(group.groupId, 96)));
  if (ids.size !== input.length || ["__proto__", "constructor", "prototype"].some(id => ids.has(id))) {
    throw new StoreError("Model group identities must be unique and valid.");
  }
  return input.map(group => {
    reserveValue(group.reservePercent);
    if (group.candidates.length > MAX_CANDIDATES || group.schedules.length > MAX_SCHEDULES
      || group.strategy < contract.TaskModelGroupStrategy.EXPIRING_QUOTA || group.strategy > contract.TaskModelGroupStrategy.WEIGHTED) {
      throw new StoreError("Invalid model group configuration.");
    }
    const candidates = group.candidates.map(candidate => {
      reserveValue(candidate.reservePercent);
      const source = candidate.source;
      if (!source) throw new StoreError("A model group candidate requires an exact source.");
      if (candidate.weight !== undefined && (!Number.isInteger(candidate.weight) || candidate.weight < 1 || candidate.weight > 1000)) throw new StoreError("Invalid model group weight.");
      if (source.providerRouteId !== undefined && (!source.providerRouteId.startsWith("provider-family/") || !isPublicProviderFamily(source.providerRouteId.slice("provider-family/".length))
        || source.sourceKey !== source.providerRouteId || source.backendId !== "" || source.providerId !== "")) throw new StoreError("Invalid automatic provider route.");
      const ref = source.providerRouteId ? { sourceKey: source.sourceKey, providerRouteId: source.providerRouteId, modelId: key(source.modelId), backendId: "", providerId: "" }
        : { sourceKey: key(source.sourceKey), backendId: key(source.backendId), providerId: key(source.providerId), modelId: key(source.modelId) };
      return { source: ref, disabled: candidate.disabled,
        ...(candidate.reservePercent !== undefined ? { reservePercent: candidate.reservePercent } : {}),
        ...(candidate.weight !== undefined && candidate.weight !== 1 ? { weight: candidate.weight } : {}) };
    });
    if (new Set(candidates.map(candidate => candidateKey(candidate.source))).size !== candidates.length) {
      throw new StoreError("Model group candidates must be unique.");
    }
    const schedules = group.schedules.map(schedule => {
      if (schedule.startHour > 23 || schedule.endHour > 23 || schedule.startHour === schedule.endHour
        || schedule.useGroupId === group.groupId || !ids.has(schedule.useGroupId)) throw new StoreError("Invalid model group hours.");
      return { startHour: schedule.startHour, endHour: schedule.endHour, useGroupId: schedule.useGroupId };
    });
    return { groupId: group.groupId, name: key(group.name.trim(), 80), strategy: group.strategy, candidates,
      ...(group.reservePercent !== undefined ? { reservePercent: group.reservePercent } : {}),
      effortId: group.effortId ? key(group.effortId, 64) : "", preferVisionWithImages: group.preferVisionWithImages, schedules };
  });
}

function wireConfig(config: Configuration): contract.TaskModelGroupConfig {
  return create(contract.TaskModelGroupConfigSchema, {
    revision: config.revision,
    autoReservePercent: { ...config.autoReservePercent },
    groups: config.groups.map(wireGroup)
  });
}

function wireGroup(group: Group): contract.TaskModelGroup {
  return create(contract.TaskModelGroupSchema, { ...group, candidates: [...group.candidates], schedules: [...group.schedules] });
}

function wireSource(
  source: ProviderGroupDirectorySource,
  model: ProviderModel,
  available: boolean,
  paused = false,
  pauseReason = ""
): contract.TaskModelGroupSource {
  return create(contract.TaskModelGroupSourceSchema, {
    source: { sourceKey: source.key, backendId: source.backendId, providerId: source.providerId, modelId: model.modelId },
    modelName: model.displayName, providerName: source.providerName, computerName: source.displayName, available, supportsImages: model.supportsImages,
    paused, pauseReason
  });
}
