import { createHash, randomUUID } from "node:crypto";
import { PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM, PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM } from "@joko/adapter-pi";
import type { ProviderModel } from "@joko/core";
import type { OperationalStore } from "@joko/store";

const SETTING_KEY = "settings.model_working_context";
const MAXIMUM_ENTRIES = 4096;
export interface ModelRouteTarget { readonly backendId: string; readonly providerId: string; readonly modelId: string }
export interface ModelWorkingContextRoute {
  readonly model: ProviderModel;
  readonly catalogRevision: bigint;
  readonly instanceGeneration: number;
  readonly executionCeiling?: number;
  readonly providerRevision?: bigint;
  readonly supported: boolean;
  readonly available: boolean;
  readonly defaultAutoCompactionThresholdPercent?: number;
}
export interface ModelNativeContextInfo {
  readonly contextWindowTokens?: number;
  readonly autoCompactLimitTokens?: number;
  readonly source: "native_usage" | "native_configuration";
  readonly pendingApply: boolean;
}
export interface ModelWorkingContextQuery {
  readonly target: ModelRouteTarget;
  readonly relatedTargets?: readonly ModelRouteTarget[];
  readonly sessionId?: string;
}
export interface ModelWorkingContextEdit extends ModelWorkingContextQuery {
  readonly limit?: number;
  /** Null restores the Backend threshold. Omit this field when editing the window. */
  readonly autoCompactionThresholdPercent?: number | null;
  readonly expectedRevision: bigint;
  readonly expectedSourceRevision: string;
  readonly operationId: string;
}
export interface ModelWorkingContextView {
  readonly target: ModelRouteTarget;
  readonly limitTokens?: number;
  readonly defaultContextWindowTokens?: number;
  readonly effectiveContextWindowTokens?: number;
  readonly customized: boolean;
  readonly mixed: boolean;
  readonly revision: bigint;
  readonly sourceRevision: string;
  readonly canConfigure: boolean;
  readonly blockedReason?: "model_unavailable" | "unsupported";
  readonly nativeContext?: ModelNativeContextInfo;
  readonly autoCompactionThresholdPercent?: number;
  readonly defaultAutoCompactionThresholdPercent?: number;
}
export interface ModelWorkingContextOptions {
  readonly store: OperationalStore;
  readonly currentOwner: () => { readonly ownerId: string; readonly generation: number } | undefined;
  readonly resolveRoute: (target: ModelRouteTarget) => ModelWorkingContextRoute | undefined;
  readonly compactionRoutes?: (target: ModelRouteTarget, logicalModelId: string) => readonly ModelRouteTarget[];
  readonly refresh: (targets: readonly ModelRouteTarget[], assertCurrent: () => void, signal?: AbortSignal) => Promise<void>;
  readonly readNativeContext?: (target: ModelRouteTarget, sessionId: string | undefined, signal?: AbortSignal) => Promise<ModelNativeContextInfo | undefined>;
}
interface Entry {
  readonly target: ModelRouteTarget;
  readonly overrideTokens?: number;
  readonly autoCompactionThresholdPercent?: number;
  readonly lastEditId: string;
}
interface CompactionPolicy { readonly providerId: string; readonly modelId: string; readonly pct?: number; readonly editId: string }
interface State { readonly format: 1; readonly entries: readonly Entry[]; readonly compaction?: readonly CompactionPolicy[] }
export class ModelWorkingContextError extends Error {
  constructor(readonly reason: "invalid" | "conflict" | "owner_changed" | "unsupported" | "refresh_failed" | "cancelled") {
    super(reason === "refresh_failed" ? "The model working context could not be applied. Read the current setting before retrying."
      : reason === "conflict" ? "The model working context changed. Read the current setting before retrying."
        : reason === "owner_changed" ? "The model settings owner changed."
          : reason === "cancelled" ? "The model settings request was cancelled."
            : reason === "unsupported" ? "This model route does not support working context settings."
              : "The model working context request is invalid.");
  }
}

/** Explicit working budgets, independent of catalog capacities and managed-runtime configuration. */
export class ModelWorkingContextCoordinator {
  constructor(readonly options: ModelWorkingContextOptions) {}
  configuredLimit(target: ModelRouteTarget): number | undefined {
    const owner = this.options.currentOwner();
    return owner ? this.state(owner.ownerId).entries.find(entry => key(entry.target) === key(target))?.overrideTokens : undefined;
  }
  configuredAutoCompactionThreshold(target: ModelRouteTarget): number | undefined {
    const owner = this.options.currentOwner();
    if (!owner) return undefined;
    const state = this.state(owner.ownerId);
    if (!state.compaction?.some(policy => policy.providerId === target.providerId)
      && !state.entries.some(entry => entry.target.providerId === target.providerId && entry.autoCompactionThresholdPercent !== undefined)) return undefined;
    const route = this.options.resolveRoute(target);
    if (!route || route.defaultAutoCompactionThresholdPercent === undefined) return undefined;
    return this.compactionThreshold(state, target, route.model);
  }
  clearProviderCompaction(providerId: string): void {
    const owner = this.owner(), state = this.state(owner.ownerId);
    const compaction = (state.compaction ?? []).filter(policy => policy.providerId !== providerId);
    if (compaction.length === (state.compaction?.length ?? 0)
      && !state.entries.some(entry => entry.target.providerId === providerId && entry.autoCompactionThresholdPercent !== undefined)) return;
    this.write(owner.ownerId, state.entries.flatMap(entry => entry.target.providerId === providerId ? withoutLegacyCompaction(entry) : [entry]), compaction);
  }
  resolve(target: ModelRouteTarget): number | undefined {
    const owner = this.options.currentOwner();
    if (!owner) return undefined;
    const route = this.options.resolveRoute(target);
    if (!route?.supported) return undefined;
    const configured = this.state(owner.ownerId).entries.find(entry => key(entry.target) === key(target))?.overrideTokens;
    return executionWindow(route, configured ?? (route.model.contextWindowDisplayOnly ? undefined : defaultWorkingContext(route.model)));
  }
  /** Capture the node's route settings once for the owning model catalog. */
  catalogWindowProjection(): (target: ModelRouteTarget, model: ProviderModel) => number | undefined {
    const owner = this.options.currentOwner();
    if (!owner) return () => undefined;
    let entries: readonly Entry[];
    try { entries = this.state(owner.ownerId).entries; }
    catch (error) {
      if (error instanceof ModelWorkingContextError && error.reason === "invalid") return () => undefined;
      throw error;
    }
    const overrides = new Map(entries.flatMap(entry =>
      entry.overrideTokens === undefined ? [] : [[key(entry.target), entry.overrideTokens] as const]));
    return (target, model) => {
      const configured = overrides.get(key(target));
      if (configured === undefined && model.defaultWorkingContextTokens === undefined) return undefined;
      const route = this.options.resolveRoute(target);
      if (!route?.supported) return undefined;
      return executionWindow(route, configured ?? (route.model.contextWindowDisplayOnly ? undefined : defaultWorkingContext(route.model)));
    };
  }
  async read(query: ModelWorkingContextQuery, signal?: AbortSignal): Promise<ModelWorkingContextView> {
    const targets = validateTargets(query); const owner = this.owner(signal);
    const source = this.source(targets);
    const nativeContext = await this.options.readNativeContext?.(targets[0]!, query.sessionId, signal);
    this.assertOwner(owner, signal);
    if (source.revision !== this.source(targets).revision) throw new ModelWorkingContextError("conflict");
    const result = this.view(owner.ownerId, targets, source);
    return nativeContext === undefined ? result : { ...result, nativeContext };
  }
  async set(edit: ModelWorkingContextEdit, signal?: AbortSignal): Promise<ModelWorkingContextView> {
    const targets = validateTargets(edit); const owner = this.owner(signal);
    if (!text(edit.operationId) || typeof edit.expectedSourceRevision !== "string" || typeof edit.expectedRevision !== "bigint") throw new ModelWorkingContextError("invalid");
    if (edit.limit !== undefined && !validLimit(edit.limit)) throw new ModelWorkingContextError("invalid");
    const thresholdEdit = edit.autoCompactionThresholdPercent !== undefined;
    const threshold = edit.autoCompactionThresholdPercent ?? undefined;
    if (thresholdEdit && (targets.length !== 1 || edit.limit !== undefined || threshold !== undefined && !validThreshold(threshold))) {
      throw new ModelWorkingContextError("invalid");
    }
    const source = this.source(targets);
    const setting = this.options.store.findSetting<unknown>("service", owner.ownerId, SETTING_KEY);
    if ((setting?.revision ?? 0n) !== edit.expectedRevision || source.revision !== edit.expectedSourceRevision) throw new ModelWorkingContextError("conflict");
    if (thresholdEdit) {
      const route = source.routes[0];
      if (!route || !route.available || !route.supported || route.defaultAutoCompactionThresholdPercent === undefined) throw new ModelWorkingContextError("unsupported");
      return this.setCompaction(owner, targets[0]!, route.model, threshold, signal);
    }
    const restoring = edit.limit === undefined;
    if (!restoring && source.routes.some(route => route === undefined || !route.supported || !route.available)) throw new ModelWorkingContextError("unsupported");
    const before = this.state(owner.ownerId).entries;
    const writtenId = randomUUID();
    const changed = new Set(targets.map(key));
    const entries = before.filter(entry => !changed.has(key(entry.target)));
    const receiptTargets = restoring ? targets.filter(target => before.some(entry => key(entry.target) === key(target))) : targets;
    const receipts = new Set(receiptTargets.map(key));
    for (const target of receiptTargets) {
      const previous = before.find(entry => key(entry.target) === key(target));
      const overrideTokens = edit.limit;
      const autoCompactionThresholdPercent = previous?.autoCompactionThresholdPercent;
      entries.push({ target, lastEditId: writtenId,
        ...(overrideTokens === undefined ? {} : { overrideTokens }),
        ...(autoCompactionThresholdPercent === undefined ? {} : { autoCompactionThresholdPercent }) });
    }
    if (entries.length > MAXIMUM_ENTRIES) throw new ModelWorkingContextError("invalid");
    this.assertOwner(owner, signal);
    this.write(owner.ownerId, entries);
    const assertCurrent = (): void => {
      this.assertOwner(owner, signal);
      if (this.source(targets).revision !== source.revision) throw new ModelWorkingContextError("conflict");
      const current = this.state(owner.ownerId).entries;
      if (targets.some(target => current.find(entry => key(entry.target) === key(target))?.lastEditId !== (receipts.has(key(target)) ? writtenId : undefined))) throw new ModelWorkingContextError("conflict");
    };
    try {
      assertCurrent(); await this.options.refresh(targets, assertCurrent, signal); assertCurrent();
      // A successful reset removes records that no longer contain an override.
      if (restoring) this.write(owner.ownerId, this.state(owner.ownerId).entries.filter(entry =>
        entry.lastEditId !== writtenId || entry.overrideTokens !== undefined || entry.autoCompactionThresholdPercent !== undefined));
      return this.view(owner.ownerId, targets, this.source(targets));
    } catch (error) {
      // This exact edit owns only its target keys; unrelated and newer writes survive, including ABA.
      {
        const current = this.state(owner.ownerId).entries;
        const rollbackKeys = new Set(current.filter(entry => changed.has(key(entry.target)) && entry.lastEditId === writtenId).map(entry => key(entry.target)));
        if (rollbackKeys.size > 0) {
          const restored = current.filter(entry => !rollbackKeys.has(key(entry.target)));
          for (const previous of before.filter(entry => rollbackKeys.has(key(entry.target)))) {
            const written = current.find(entry => key(entry.target) === key(previous.target))!;
            if (previous.autoCompactionThresholdPercent !== undefined && written.autoCompactionThresholdPercent === undefined) {
              restored.push(...withoutLegacyCompaction(previous));
            } else restored.push(previous);
          }
          this.write(owner.ownerId, restored);
          const currentOwner = this.options.currentOwner();
          if (currentOwner?.ownerId === owner.ownerId && currentOwner.generation === owner.generation) {
            try { await this.options.refresh(targets.filter(target => rollbackKeys.has(key(target))), () => this.assertOwner(owner), undefined); } catch { /* Original failed apply remains the finite public result. */ }
          }
        }
      }
      if (error instanceof ModelWorkingContextError) throw error;
      throw new ModelWorkingContextError(signal?.aborted ? "cancelled" : "refresh_failed");
    }
  }
  private legacyCompaction(entry: Entry, providerId: string, modelId: string): boolean {
    if (entry.autoCompactionThresholdPercent === undefined || entry.target.providerId !== providerId) return false;
    const model = this.options.resolveRoute(entry.target)?.model;
    return (model?.logicalId ?? entry.target.modelId) === modelId;
  }
  private compactionThreshold(state: State, target: ModelRouteTarget, model: ProviderModel): number | undefined {
    const modelId = model.logicalId ?? model.modelId;
    const shared = state.compaction?.find(item => item.providerId === target.providerId && item.modelId === modelId);
    if (shared) return shared.pct;
    // Older v1 nodes stored Pi overrides on the exact Backend route. Preserve a
    // conflicting old choice on its own route until the next supplier-wide edit.
    const exact = state.entries.find(entry => key(entry.target) === key(target))?.autoCompactionThresholdPercent;
    if (exact !== undefined) return exact;
    const values = new Set(state.entries.filter(entry => this.legacyCompaction(entry, target.providerId, modelId)).map(entry => entry.autoCompactionThresholdPercent));
    return values.size === 1 ? [...values][0] : undefined;
  }
  private async setCompaction(owner: { ownerId: string; generation: number }, target: ModelRouteTarget, model: ProviderModel,
    pct: number | undefined, signal?: AbortSignal): Promise<ModelWorkingContextView> {
    const providerId = target.providerId, modelId = model.logicalId ?? model.modelId, editId = randomUUID();
    const same = (item: CompactionPolicy) => item.providerId === providerId && item.modelId === modelId;
    const related = () => this.options.compactionRoutes?.(target, modelId) ?? [target];
    const targets = related(), observed = this.source(targets);
    const previous = this.state(owner.ownerId);
    const before = previous.compaction?.find(same);
    // A native Pi installation can supply its own Backend default. Clearing an
    // explicit selection restores each original Backend's default.
    if (pct === 90 && observed.routes.every(route => route?.defaultAutoCompactionThresholdPercent === 90)) pct = undefined;
    const policies = [...(previous.compaction ?? []).filter(item => !same(item)), { providerId, modelId, editId, ...(pct === undefined ? {} : { pct }) }];
    if (!text(modelId) || policies.length > MAXIMUM_ENTRIES) throw new ModelWorkingContextError("invalid");
    this.assertOwner(owner, signal);
    this.write(owner.ownerId, previous.entries, policies);
    const check = () => {
      this.assertOwner(owner, signal);
      if (this.source(related()).revision !== observed.revision || this.state(owner.ownerId).compaction?.find(same)?.editId !== editId) {
        throw new ModelWorkingContextError("conflict");
      }
    };
    try {
      check(); await this.options.refresh(targets, check, signal); check();
      const current = this.state(owner.ownerId);
      // Remove only the superseded percentage. Simultaneous working-window
      // changes keep their values and edit identities.
      let migrated = false;
      const entries = current.entries.flatMap(entry => {
        if (!this.legacyCompaction(entry, providerId, modelId)) return [entry];
        migrated = true;
        return withoutLegacyCompaction(entry);
      });
      if (pct === undefined || migrated) {
        this.write(owner.ownerId, entries, (current.compaction ?? []).filter(item => !same(item) || pct !== undefined));
      }
      return this.view(owner.ownerId, [target], this.source([target]));
    } catch (error) {
      const current = this.state(owner.ownerId);
      if (current.compaction?.find(same)?.editId === editId) {
        const restored = current.compaction.filter(item => !same(item));
        if (before) restored.push(before);
        this.write(owner.ownerId, current.entries, restored);
        const active = this.options.currentOwner();
        if (active?.ownerId === owner.ownerId && active.generation === owner.generation) {
          try { await this.options.refresh(targets, () => this.assertOwner(owner)); } catch { /* The original refresh failed. */ }
        }
      }
      if (error instanceof ModelWorkingContextError) throw error;
      throw new ModelWorkingContextError(signal?.aborted ? "cancelled" : "refresh_failed");
    }
  }
  private owner(signal?: AbortSignal) {
    if (signal?.aborted) throw new ModelWorkingContextError("cancelled");
    const owner = this.options.currentOwner(); if (!owner || !text(owner.ownerId) || !Number.isSafeInteger(owner.generation)) throw new ModelWorkingContextError("owner_changed"); return owner;
  }
  private assertOwner(owner: { readonly ownerId: string; readonly generation: number }, signal?: AbortSignal): void {
    const current = this.owner(signal); if (current.ownerId !== owner.ownerId || current.generation !== owner.generation) throw new ModelWorkingContextError("owner_changed");
  }
  private source(targets: readonly ModelRouteTarget[]) {
    const routes = targets.map(target => this.options.resolveRoute(target));
    const revision = createHash("sha256").update(JSON.stringify(targets.map((target, index) => {
      const route = routes[index]; return [target, route === undefined ? null : [route.catalogRevision.toString(), route.instanceGeneration,
        route.providerRevision?.toString() ?? null, route.supported, route.available, route.model.contextWindow,
        route.defaultAutoCompactionThresholdPercent ?? null, route.model.logicalId ?? null,
        ...(route.executionCeiling === undefined ? [] : [{ executionCeiling: route.executionCeiling }]),
        ...(route.model.defaultWorkingContextTokens === undefined ? [] : [route.model.defaultWorkingContextTokens])]];
    }))).digest("hex");
    return { routes, revision };
  }
  private view(ownerId: string, targets: readonly ModelRouteTarget[], source: ReturnType<ModelWorkingContextCoordinator["source"]>): ModelWorkingContextView {
    const record = this.options.store.findSetting<unknown>("service", ownerId, SETTING_KEY);
    const state = this.state(ownerId), entries = state.entries;
    const values = targets.map(target => entries.find(entry => key(entry.target) === key(target))?.overrideTokens);
    const limitTokens = values.find(value => value !== undefined); const primary = source.routes[0];
    const defaultAutoCompactionThresholdPercent = primary?.defaultAutoCompactionThresholdPercent;
    const autoCompactionThresholdPercent = defaultAutoCompactionThresholdPercent === undefined || !primary ? undefined
      : this.compactionThreshold(state, targets[0]!, primary.model);
    const defaultContextWindowTokens = primary === undefined ? undefined : defaultWorkingContext(primary.model);
    const effectiveContextWindowTokens = executionWindow(primary, values[0] ?? defaultContextWindowTokens);
    const canConfigure = source.routes.every(route => route !== undefined && route.supported && route.available);
    return { target: targets[0]!, ...(limitTokens === undefined ? {} : { limitTokens }),
      ...(defaultContextWindowTokens === undefined ? {} : { defaultContextWindowTokens }),
      ...(effectiveContextWindowTokens === undefined ? {} : { effectiveContextWindowTokens }),
      ...(defaultAutoCompactionThresholdPercent === undefined ? {} : { defaultAutoCompactionThresholdPercent }),
      ...(autoCompactionThresholdPercent === undefined ? {} : { autoCompactionThresholdPercent }),
      customized: values.some(value => value !== undefined), mixed: values.some(value => value !== values[0]),
      revision: record?.revision ?? 0n, sourceRevision: source.revision, canConfigure,
      ...(canConfigure ? {} : { blockedReason: source.routes.some(route => route === undefined) ? "model_unavailable" as const : "unsupported" as const }) };
  }
  private state(ownerId: string): State {
    const value = this.options.store.findSetting<unknown>("service", ownerId, SETTING_KEY)?.value;
    if (value === undefined) return { format: 1, entries: [] };
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(field => !["format", "entries", "compaction"].includes(field))) throw new ModelWorkingContextError("invalid");
    const state = value as State;
    if (state.format !== 1 || !Array.isArray(state.entries) || state.entries.length > MAXIMUM_ENTRIES) throw new ModelWorkingContextError("invalid");
    const seen = new Set<string>();
    for (const entry of state.entries) {
      if (!entry || typeof entry !== "object" || Object.keys(entry).some(field => !["target", "overrideTokens", "autoCompactionThresholdPercent", "lastEditId"].includes(field)) || !text(entry.lastEditId)
        || (entry.overrideTokens !== undefined && !validLimit(entry.overrideTokens))
        || (entry.autoCompactionThresholdPercent !== undefined && !validThreshold(entry.autoCompactionThresholdPercent))) throw new ModelWorkingContextError("invalid");
      validateTarget(entry.target); if (seen.has(key(entry.target))) throw new ModelWorkingContextError("invalid"); seen.add(key(entry.target));
    }
    if (state.compaction !== undefined) {
      if (!Array.isArray(state.compaction) || state.compaction.length > MAXIMUM_ENTRIES) throw new ModelWorkingContextError("invalid");
      const seenPolicies = new Set<string>();
      for (const policy of state.compaction) {
        if (!policy || typeof policy !== "object" || Object.keys(policy).some(field => !["providerId", "modelId", "editId", "pct"].includes(field))
          || !text(policy.providerId) || !text(policy.modelId) || !text(policy.editId) || policy.pct !== undefined && !validThreshold(policy.pct)) throw new ModelWorkingContextError("invalid");
        const id = JSON.stringify([policy.providerId, policy.modelId]);
        if (seenPolicies.has(id)) throw new ModelWorkingContextError("invalid");
        seenPolicies.add(id);
      }
    }
    return state;
  }
  private write(ownerId: string, entries: readonly Entry[], compaction = this.state(ownerId).compaction): void {
    this.options.store.setSetting("service", ownerId, SETTING_KEY, { format: 1, entries, ...(compaction?.length ? { compaction } : {}) } satisfies State);
  }
}
function withoutLegacyCompaction(entry: Entry): readonly Entry[] {
  if (entry.autoCompactionThresholdPercent === undefined) return [entry];
  const { autoCompactionThresholdPercent: _removed, ...remaining } = entry;
  return remaining.overrideTokens === undefined ? [] : [remaining];
}
function key(target: ModelRouteTarget): string { return JSON.stringify([target.backendId, target.providerId, target.modelId]); }
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value && !value.includes("\0"); }
function validLimit(value: number): boolean { return Number.isSafeInteger(value) && value >= 1000 && value <= 100_000_000; }
function validThreshold(value: number): boolean {
  return Number.isSafeInteger(value) && value >= PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MINIMUM && value <= PI_AUTO_COMPACTION_THRESHOLD_PERCENT_MAXIMUM;
}
function executionWindow(route: ModelWorkingContextRoute | undefined, requested: number | undefined): number | undefined {
  return requested === undefined || !route?.executionCeiling ? requested : Math.min(route.executionCeiling, requested);
}
function defaultWorkingContext(model: ProviderModel): number | undefined {
  const value = model.defaultWorkingContextTokens ?? model.contextWindow;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function validateTarget(target: ModelRouteTarget): void {
  if (!target || typeof target !== "object" || Object.keys(target).some(field => !["backendId", "providerId", "modelId", "$typeName"].includes(field))
    || !text(target.backendId) || !text(target.providerId) || !text(target.modelId)) throw new ModelWorkingContextError("invalid");
}
function validateTargets(query: ModelWorkingContextQuery): readonly ModelRouteTarget[] {
  const targets = [query.target, ...(query.relatedTargets ?? [])];
  if (targets.length > 3) throw new ModelWorkingContextError("invalid");
  const backends = new Set<string>();
  for (const target of targets) {
    validateTarget(target); if (target.providerId !== targets[0]!.providerId || backends.has(target.backendId)) throw new ModelWorkingContextError("invalid"); backends.add(target.backendId);
  }
  return targets.map(target => ({ backendId: target.backendId, providerId: target.providerId, modelId: target.modelId }));
}
