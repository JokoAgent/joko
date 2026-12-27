import { createHash, randomUUID } from "node:crypto";

import type { CodexBackendAdapter } from "@joko/adapter-codex";
import { allowsModelRoute, assertAuxiliaryTextReference, auxiliaryTextRouteKey as routeKey, type AuxiliaryTextReference as ModelRouteRef } from "@joko/contracts";
import { RevisionConflictError, type OperationalStore } from "@joko/store";

import { backendModelAccessSettingKey, modelRoutingEnabled, readBackendModelAccess } from "./backend-model-access.js";
import type { ProviderCatalogManager } from "./credential-manager.js";
import type { TaskModelGroups } from "./task-model-groups.js";
import {
  managedTextOutcomeUnknown,
  requestManagedTextInference,
  type ModelRouteCatalog
} from "./personalization-inference.js";

export const AUXILIARY_TEXT_SETTING_KEY = "settings.auxiliary_text";
const MAXIMUM_MODELS = 3;
const MAXIMUM_ATTEMPT_TIME_MS = 20_000;
const MAXIMUM_CHAIN_TIME_MS = 60_000;

export interface AuxiliaryTextRouteOption {
  readonly route: ModelRouteRef;
  readonly sourceName?: string;
  readonly available: boolean;
  readonly unavailableReason: string;
}

export interface AuxiliaryTextSnapshot {
  readonly models: readonly ModelRouteRef[];
  readonly automaticModels: readonly ModelRouteRef[];
  readonly options: readonly AuxiliaryTextRouteOption[];
  readonly available: boolean;
  readonly unavailableReason: string;
  readonly revision: bigint;
  readonly runtimeRevision: string;
}

export interface AuxiliaryTextPlan {
  readonly models: readonly ModelRouteRef[];
  readonly revision: bigint;
  readonly runtimeRevision: string;
}

export interface AuxiliaryTextRunOptions {
  readonly system: string;
  readonly user: string;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly totalTimeoutMs?: number;
  readonly firstAttemptTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly stillCurrent?: () => boolean;
  readonly stopOnUnknownOutcome?: boolean;
  readonly validate: (raw: string) => string | undefined;
}

export type AuxiliaryTextRunResult =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "unavailable" | "exhausted" | "cancelled" | "stale" | "outcome_unknown" };

export interface AuxiliaryTextRoutingOptions {
  readonly store: OperationalStore;
  readonly routes: ModelRouteCatalog;
  readonly providers: Pick<ProviderCatalogManager, "describeInferenceRoute" | "generation">;
  readonly infer?: typeof requestManagedTextInference;
  readonly native?: (route: ModelRouteRef) => Pick<CodexBackendAdapter, "localOpenAiSubscriptionGeneration"
    | "captureNativeSubscriptionAuthority" | "inferNativeText"> | undefined;
  readonly groups?: Pick<TaskModelGroups, "localTextGroups">;
  readonly cachedQuota?: Parameters<TaskModelGroups["localTextGroups"]>[1];
}

interface RoutingState extends Omit<AuxiliaryTextSnapshot, "runtimeRevision"> {
  readonly identity: string;
  readonly expansions: ReadonlyMap<string, readonly ModelRouteRef[]>;
}

/** One service-owned, ordered auxiliary text chain; no Session credential borrowing. */
export class AuxiliaryTextRouting {
  readonly #store: OperationalStore;
  readonly #routes: ModelRouteCatalog;
  readonly #providers: AuxiliaryTextRoutingOptions["providers"];
  readonly #sources: AuxiliaryTextRoutingOptions;
  readonly #infer: typeof requestManagedTextInference;
  readonly #incarnation = randomUUID();
  readonly #plans = new WeakSet<AuxiliaryTextPlan>();
  readonly #flights = new Set<AbortController>();
  #identity: string | undefined;
  #expansions: RoutingState["expansions"] = new Map();
  #epoch = 0;
  #disposed = false;

  constructor(options: AuxiliaryTextRoutingOptions) {
    this.#store = options.store;
    this.#routes = options.routes;
    this.#providers = options.providers;
    this.#sources = options;
    this.#infer = options.infer ?? requestManagedTextInference;
  }

  snapshot(): AuxiliaryTextSnapshot {
    const { identity, expansions, ...state } = this.#readState();
    if (identity !== this.#identity) {
      this.#identity = identity;
      this.#expansions = expansions;
      this.#epoch += 1;
      this.#abortFlights();
    }
    return { ...state, runtimeRevision: `${this.#incarnation}:${this.#epoch}` };
  }

  /** Safe inside a settings transaction. An uncommitted write must not
   * invalidate the active chain or abort a flight before commit. */
  review() {
    const { identity, expansions, ...state } = this.#readState();
    const reviewRevision = createHash("sha256").update(this.#incarnation).update(identity).digest("hex");
    return { ...state, reviewRevision, expansions };
  }

  configuredModels(): { models: readonly ModelRouteRef[] | undefined; revision: bigint } {
    const stored = this.#store.findSetting<unknown>("service", "orchestrator", AUXILIARY_TEXT_SETTING_KEY);
    return { models: stored === undefined ? [] : readModels(stored.value)?.models, revision: stored?.revision ?? 0n };
  }

  /** Called synchronously inside the authenticated operation's Store transaction. */
  replace(models: readonly ModelRouteRef[], expectedRevision: bigint): void {
    if (this.#disposed) throw new Error("Auxiliary text routing is disposed.");
    const current = this.#store.findSetting<unknown>("service", "orchestrator", AUXILIARY_TEXT_SETTING_KEY);
    const revision = current?.revision ?? 0n;
    if (revision !== expectedRevision) {
      throw new RevisionConflictError("Auxiliary text settings", AUXILIARY_TEXT_SETTING_KEY, expectedRevision, revision);
    }
    const next = normalizeModels(models);
    const previous = readModels(current?.value)?.models ?? [];
    const catalog = this.#routes.list();
    const options = next.some(route => route.nativeAccount || route.taskModelGroupId) ? this.#readState().options : [];
    for (const reference of next) {
      if (previous.some((value) => routeKey(value) === routeKey(reference))) continue;
      if (reference.nativeAccount || reference.taskModelGroupId) {
        if (!options.some(option => option.available && routeKey(reference) === routeKey(option.route))) {
          throw new RangeError("The auxiliary text source is no longer available.");
        }
        continue;
      }
      const candidate = catalog.find((value) => routeKey(value) === routeKey(reference));
      if (candidate?.credentialRoute !== true || !this.#routeEnabled(reference)) {
        throw new RangeError("Auxiliary text model is not an enabled managed inference route.");
      }
    }
    // Reset keeps a durable empty chain and its revision, preventing revision-zero ABA.
    this.#store.setSetting("service", "orchestrator", AUXILIARY_TEXT_SETTING_KEY, { models: next });
  }

  /** Invoke only after the settings operation has durably committed. */
  invalidate(): void {
    this.snapshot();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.invalidate();
  }

  capture(): AuxiliaryTextPlan {
    const state = this.snapshot();
    const expanded = (!state.available ? [] : state.models.length === 0 ? state.automaticModels : state.models)
      .flatMap(reference => this.#expand(reference));
    const plan = Object.freeze({
      models: Object.freeze([...new Map(expanded.map(reference => [routeKey(reference), Object.freeze({ ...reference })])).values()]),
      revision: state.revision,
      runtimeRevision: state.runtimeRevision
    });
    this.#plans.add(plan);
    return plan;
  }

  #expand(reference: ModelRouteRef): readonly ModelRouteRef[] {
    return reference.taskModelGroupId === undefined ? [reference] : this.#expansions.get(reference.taskModelGroupId) ?? [];
  }

  isCurrent(plan: AuxiliaryTextPlan): boolean {
    if (this.#disposed || !this.#plans.has(plan)) return false;
    const state = this.snapshot();
    return plan.revision === state.revision && plan.runtimeRevision === state.runtimeRevision;
  }

  /** Exercise only the approved option. No task text, caller prompt, fallback or returned model content. */
  async testConnection(plan: AuxiliaryTextPlan, model: ModelRouteRef, stillCurrent: () => boolean, signal?: AbortSignal) {
    const result = await this.#run(plan, {
      system: "Write a short plain-text title on a single line. Return just the title.",
      user: "A successful connection test for an auxiliary model.",
      maxTokens: 32, timeoutMs: 12_000, totalTimeoutMs: 12_000, stopOnUnknownOutcome: true, stillCurrent, signal,
      validate: raw => {
        const title = raw.trim();
        return title.length && title.length <= 256 && !/[\r\n\u0000-\u001f]/u.test(title) ? "ok" : undefined;
      }
    }, copyRoute(model));
    return result.status;
  }

  run(plan: AuxiliaryTextPlan, input: AuxiliaryTextRunOptions): Promise<AuxiliaryTextRunResult> {
    return this.#run(plan, input);
  }

  async #run(plan: AuxiliaryTextPlan, input: AuxiliaryTextRunOptions, test?: ModelRouteRef): Promise<AuxiliaryTextRunResult> {
    const stopped = (): AuxiliaryTextRunResult | undefined => {
      if (input.signal?.aborted || this.#disposed) return { status: "cancelled" };
      if (!this.isCurrent(plan) || input.stillCurrent?.() === false) return { status: "stale" };
      return undefined;
    };
    const initial = stopped();
    if (initial !== undefined) return initial;
    if (!test && (!this.snapshot().available || plan.models.length === 0)) return { status: "unavailable" };
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1_000 || input.timeoutMs > 5 * 60_000) {
      throw new RangeError("Auxiliary text inference timeout is invalid.");
    }
    const owner = new AbortController();
    this.#flights.add(owner);
    const totalTimeout = input.totalTimeoutMs ?? MAXIMUM_CHAIN_TIME_MS;
    if (!Number.isSafeInteger(totalTimeout) || totalTimeout < 1 || totalTimeout > MAXIMUM_CHAIN_TIME_MS
      || input.firstAttemptTimeoutMs !== undefined && (!Number.isSafeInteger(input.firstAttemptTimeoutMs) || input.firstAttemptTimeoutMs < 1)) throw new RangeError("Auxiliary text inference budget is invalid.");
    const deadline = AbortSignal.timeout(totalTimeout), startedAt = Date.now();
    const signal = AbortSignal.any([owner.signal, deadline, ...(input.signal === undefined ? [] : [input.signal])]);
    let attempted = false;
    try {
      for (const reference of test ? this.#expand(test).slice(0, 1) : plan.models) {
        const before = stopped();
        if (before !== undefined) return before;
        if (deadline.aborted) break;
        if (!this.snapshot().options.some((option) => option.available && routeKey(option.route) === routeKey(reference))) continue;
        const native = reference.nativeAccount && this.#sources.native?.(reference);
        const route = reference.nativeAccount ? undefined : this.#routes.resolve(reference);
        const ready = stopped();
        if (ready !== undefined) return ready;
        if (!route && !native) continue;
        const attemptBudget = Math.min(input.timeoutMs, MAXIMUM_ATTEMPT_TIME_MS, totalTimeout - (Date.now() - startedAt), !attempted ? input.firstAttemptTimeoutMs ?? MAXIMUM_ATTEMPT_TIME_MS : MAXIMUM_ATTEMPT_TIME_MS);
        if (attemptBudget < 1) break;
        attempted = true;
        const attemptTimeout = AbortSignal.timeout(attemptBudget);
        const attemptSignal = AbortSignal.any([signal, attemptTimeout]);
        try {
          const request = {
            system: input.system,
            user: input.user,
            maxTokens: input.maxTokens,
            timeoutMs: attemptBudget,
            signal: attemptSignal,
            assertCurrent: () => {
              if (stopped() !== undefined) throw new Error("Auxiliary text inference owner changed.");
            }
          };
          const raw = await waitForInference(native ? (async () => {
            const { backendId, providerId, modelId } = reference;
            const backendInstanceGeneration = this.#store.getBackend(backendId).descriptor.instanceGeneration;
            const owner = await native.captureNativeSubscriptionAuthority(providerId, attemptSignal);
            if (!owner) throw new Error("The native auxiliary account is unavailable.");
            const assertCurrent = () => {
              attemptSignal.throwIfAborted(); request.assertCurrent(); owner.assertCurrent();
              if (native !== this.#sources.native?.(reference)) throw new Error("Native auxiliary account changed.");
            };
            assertCurrent();
            const text = await native.inferNativeText({ ...request, providerId, modelId, backendInstanceGeneration, assertCurrent,
              assertModelAllowed: (provider, model) => {
                assertCurrent();
                if (provider !== providerId || model !== modelId) throw new Error("Native auxiliary model changed.");
              }
            });
            assertCurrent();
            return text;
          })() : this.#infer({ ...request, route: route!,
            ...(input.stopOnUnknownOutcome === true ? { stopOnUnknownOutcome: true } : {}) }), attemptSignal);
          const after = stopped();
          if (after !== undefined) return after;
          const text = input.validate(raw);
          const validated = stopped();
          if (validated !== undefined) return validated;
          if (text !== undefined && text.length > 0) return { status: "ok", text };
        } catch (error) {
          const failed = stopped();
          if (failed !== undefined) return failed;
          if (input.stopOnUnknownOutcome && (native || attemptTimeout.aborted || deadline.aborted || managedTextOutcomeUnknown(error))) {
            return { status: "outcome_unknown" };
          }
          if (deadline.aborted) break;
        }
      }
      return { status: attempted ? "exhausted" : "unavailable" };
    } finally {
      this.#flights.delete(owner);
      owner.abort();
    }
  }

  #abortFlights(): void {
    for (const flight of this.#flights) flight.abort();
  }

  #routeEnabled(reference: ModelRouteRef): boolean {
    const setting = this.#store.findSetting<{ readonly enabled?: boolean }>(
      "service", "orchestrator", `settings.backend.${reference.backendId}`
    );
    return setting?.value.enabled !== false && modelRoutingEnabled(
      this.#store, reference.backendId, reference.providerId, reference.modelId
    );
  }

  #readState(): RoutingState {
    const { models: configured, revision } = this.configuredModels();
    const models = configured ?? [];
    const catalog = this.#routes.list().filter(route => {
      try { assertAuxiliaryTextReference(route); return true; } catch { return false; }
    });
    const backends = this.#store.listBackends();
    const descriptors = new Map(catalog.map((descriptor) => [routeKey(descriptor), descriptor]));
    const backendStates = new Map(backends.map((backend) => {
      const id = backend.descriptor.id;
      const setting = this.#store.findSetting<{ readonly enabled?: boolean; readonly defaultModel?: {
        readonly model?: { readonly providerId?: string; readonly modelId?: string }
      } }>("service", "orchestrator", `settings.backend.${id}`);
      const access = this.#store.findSetting("service", "orchestrator", backendModelAccessSettingKey(id));
      return [id, { backend, setting, access, modelAccess: readBackendModelAccess(this.#store, id) }] as const;
    }));
    const references = new Map<string, ModelRouteRef>();
    const nativeGenerations = new Map<string, string>();
    for (const reference of catalog) references.set(routeKey(reference), copyRoute(reference));
    for (const reference of models) if (!reference.taskModelGroupId) references.set(routeKey(reference), copyRoute(reference));
    if (!this.#disposed && this.#sources.native) for (const reference of catalog) {
      const account = { ...copyRoute(reference), nativeAccount: true } as const;
      const generation = this.#sources.native(account)?.localOpenAiSubscriptionGeneration(reference.providerId, reference.modelId);
      if (!generation) continue;
      nativeGenerations.set(routeKey(account), generation);
      references.set(routeKey(account), account);
    }
    const privateRoutes: unknown[] = [];
    const options: AuxiliaryTextRouteOption[] = [...references.values()].sort(compareRoutes).map((reference) => {
      const { backendId, providerId, modelId } = reference;
      const descriptor = descriptors.get(routeKey({ backendId, providerId, modelId }));
      const state = backendStates.get(reference.backendId);
      const enabled = state !== undefined && state.setting?.value.enabled !== false
        && allowsModelRoute(state.modelAccess, reference.backendId, reference.providerId, reference.modelId);
      const generation = reference.nativeAccount ? nativeGenerations.get(routeKey(reference))
        : descriptor?.credentialRoute === true && enabled
          ? this.#providers.describeInferenceRoute(reference.backendId, reference.providerId, reference.modelId)?.generationId
          : undefined;
      privateRoutes.push([
        routeKey(reference), state?.backend.descriptor.instanceGeneration,
        state?.setting?.revision.toString(), state?.access?.revision.toString(), generation, descriptor?.credentialRoute, enabled
      ]);
      const unavailableReason = descriptor === undefined || state === undefined ? "Model route is no longer in the catalog."
        : !enabled ? "Model route is disabled."
        : reference.nativeAccount ? generation ? "" : "The local Codex subscription is unavailable."
        : descriptor.credentialRoute !== true ? "Model route does not support managed text inference."
        : generation === undefined ? "Model route has no available managed credential."
        : "";
      return { route: reference, available: unavailableReason === "", unavailableReason };
    });
    const active = new Set(options.filter(option => option.available).map(option => routeKey(option.route)));
    const expansions = new Map<string, readonly ModelRouteRef[]>();
    const groups = this.#disposed ? undefined : this.#sources.groups?.localTextGroups(
      reference => active.has(routeKey(reference)), this.#sources.cachedQuota);
    if (groups) privateRoutes.push(groups.revision.toString(), groups.groups);
    for (const group of groups?.groups ?? []) {
      expansions.set(group.groupId, group.models);
      if (!group.models.length && !models.some(model => model.taskModelGroupId === group.groupId)) continue;
      options.push({
        route: { backendId: "", providerId: "", modelId: "", taskModelGroupId: group.groupId },
        sourceName: group.name, available: group.models.length > 0,
        unavailableReason: group.models.length > 0 ? "" : "The group has no available local auxiliary text models."
      });
    }
    for (const model of models) {
      if (model.taskModelGroupId && !expansions.has(model.taskModelGroupId)) {
        options.push({ route: model, available: false, unavailableReason: "The selected model group is no longer available." });
      }
    }
    // Neither personal account billing nor a group may enter the automatic chain implicitly.
    const available = options.filter(option => option.available && !option.route.nativeAccount && !option.route.taskModelGroupId)
      .map(option => option.route);
    const automatic = new Map<string, ModelRouteRef>();
    for (const backend of backends.sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id, "en"))) {
      const preferred = backendStates.get(backend.descriptor.id)?.setting?.value.defaultModel?.model;
      const reference = available.find((candidate) => candidate.backendId === backend.descriptor.id
        && candidate.providerId === preferred?.providerId && candidate.modelId === preferred?.modelId);
      if (reference !== undefined) automatic.set(routeKey(reference), reference);
    }
    for (const reference of available) automatic.set(routeKey(reference), reference);
    const automaticModels = [...automatic.values()].slice(0, MAXIMUM_MODELS);
    const effective = models.length === 0 ? automaticModels : models;
    const ready = configured !== undefined && !this.#disposed && effective.some((reference) =>
      options.some((option) => option.available && routeKey(option.route) === routeKey(reference)));
    return {
      models, automaticModels, options, expansions, available: ready, revision,
      unavailableReason: configured === undefined ? "Auxiliary text settings are invalid."
        : this.#disposed ? "Auxiliary text routing is unavailable."
        : ready ? "" : "No configured auxiliary text model route is available.",
      identity: JSON.stringify([revision.toString(), configured !== undefined, this.#disposed, this.#providers.generation, privateRoutes, automaticModels])
    };
  }
}

function copyRoute(reference: ModelRouteRef): ModelRouteRef {
  return { backendId: reference.backendId, providerId: reference.providerId, modelId: reference.modelId,
    ...(reference.nativeAccount && { nativeAccount: true }),
    ...(reference.taskModelGroupId && { taskModelGroupId: reference.taskModelGroupId }) };
}

function compareRoutes(left: ModelRouteRef, right: ModelRouteRef): number {
  return left.backendId.localeCompare(right.backendId, "en")
    || left.providerId.localeCompare(right.providerId, "en") || left.modelId.localeCompare(right.modelId, "en");
}

function normalizeModels(value: readonly ModelRouteRef[]): ModelRouteRef[] {
  if (!Array.isArray(value) || value.length > MAXIMUM_MODELS) throw new RangeError("Auxiliary text accepts at most three model routes.");
  const result: ModelRouteRef[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (item === null || typeof item !== "object") throw new RangeError("Auxiliary text model route is invalid.");
    assertAuxiliaryTextReference(item);
    const key = routeKey(item);
    if (seen.has(key)) throw new RangeError("Auxiliary text model routes must be unique.");
    seen.add(key);
    result.push(copyRoute(item));
  }
  return result;
}

function readModels(value: unknown): { readonly models: readonly ModelRouteRef[] } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== 1 || !("models" in value) || !Array.isArray(value.models)) return undefined;
  try {
    if (value.models.some((item: unknown) => item === null || typeof item !== "object"
      || Object.keys(item).some((key) => !["backendId", "providerId", "modelId", "nativeAccount", "taskModelGroupId"].includes(key)))) return undefined;
    return { models: normalizeModels(value.models) };
  } catch {
    return undefined;
  }
}

function waitForInference(inference: Promise<string>, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error("Auxiliary inference cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void inference.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
