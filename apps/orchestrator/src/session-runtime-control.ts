import type { PendingRuntimeHandoff, RuntimeRouteActor, RuntimeWorkerBinding } from "@joko/store";
import type { ProviderModel } from "@joko/core";
import { MODEL_EFFORT_ORDER, supportsConversationOutput } from "@joko/contracts";

export type SessionRuntimeMutationSource = "agent" | "fallback";

export interface SessionRuntimeProfile {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
}

type SessionRuntimeSelection = Pick<SessionRuntimeProfile, "backendId" | "fastMode">
  & Partial<Pick<SessionRuntimeProfile, "providerId" | "modelId" | "effort">>;

export interface SessionRuntimePatch {
  readonly backendId?: string;
  readonly providerId?: string | null;
  readonly modelId?: string;
  readonly effort?: string;
  readonly fastMode?: boolean | "ultrafast";
}

export interface SessionRuntimeAxisPatch {
  /** Null is an internal owner selection for a fixed-effort model. */
  readonly effort?: string | null;
  readonly fastMode?: boolean | "ultrafast";
}

export interface PendingSessionRuntimeMutation {
  readonly worker?: RuntimeWorkerBinding;
  readonly modelSource?: PendingRuntimeHandoff["modelSource"];
  readonly routeActor?: RuntimeRouteActor;
  readonly generation: number;
  readonly source: SessionRuntimeMutationSource;
  readonly profile: SessionRuntimeProfile;
  readonly assertSharedRoute?: (profile: SessionRuntimeProfile) => void;
}

export interface SessionRuntimeControlSnapshot {
  readonly failedModelSwitchToken?: string;
  readonly handoffState?: "pending" | "closed" | "effect" | "ready" | "unknown";
  readonly generation: number;
  readonly baseline?: SessionRuntimeProfile;
  readonly effective?: SessionRuntimeProfile;
  readonly pending?: PendingSessionRuntimeMutation;
  readonly fallbackHop: number;
  readonly visitedRoutes: readonly string[];
}

interface SessionRuntimeControlState {
  generation: number;
  effectiveOverride?: SessionRuntimeProfile;
  pending?: PendingSessionRuntimeMutation;
  fallbackHop: number;
  readonly visitedRoutes: Set<string>;
}

export class SessionRuntimeControlRegistry {
  readonly #states = new Map<string, SessionRuntimeControlState>();

  restoreDurableMutation(sessionId: string, generation: number, pending?: PendingSessionRuntimeMutation): void {
    if (this.#states.has(sessionId) && this.#states.get(sessionId)!.generation >= generation) return;
    const state = this.#stateFor(sessionId);
    if (state.generation > generation) return;
    state.generation = generation; state.pending = pending;
    if (state.effectiveOverride?.backendId !== pending?.profile.backendId) state.effectiveOverride = undefined;
  }

  snapshot(sessionId: string, baseline: SessionRuntimeProfile | undefined): SessionRuntimeControlSnapshot {
    const state = this.#states.get(sessionId);
    return {
      generation: state?.generation ?? 0,
      ...(baseline === undefined ? {} : { baseline }),
      ...((state?.effectiveOverride ?? baseline) === undefined
        ? {}
        : { effective: state?.effectiveOverride ?? baseline }),
      ...(state?.pending === undefined ? {} : { pending: state.pending }),
      fallbackHop: state?.fallbackHop ?? 0,
      visitedRoutes: state === undefined ? [] : [...state.visitedRoutes]
    };
  }

  generationMatches(sessionId: string, expectedGeneration: number): boolean {
    return (this.#states.get(sessionId)?.generation ?? 0) === expectedGeneration;
  }
  cancelPending(sessionId: string, advanceGeneration = false): void {
    const state = this.#states.get(sessionId);
    if (state?.pending) {
      state.pending = undefined;
      if (advanceGeneration) state.generation += 1;
    }
  }

  acceptApplied(
    sessionId: string,
    source: SessionRuntimeMutationSource,
    profile: SessionRuntimeProfile,
    previous?: SessionRuntimeProfile
  ): SessionRuntimeControlSnapshot {
    const state = this.#stateFor(sessionId);
    state.generation += 1;
    state.effectiveOverride = profile;
    state.pending = undefined;
    this.#recordRouteMutation(state, source, profile, previous);
    return this.snapshot(sessionId, undefined);
  }

  acceptDeferred(
    sessionId: string,
    source: SessionRuntimeMutationSource,
    profile: SessionRuntimeProfile,
    previous?: SessionRuntimeProfile,
    assertSharedRoute?: PendingSessionRuntimeMutation["assertSharedRoute"],
    routeActor?: RuntimeRouteActor,
    worker?: RuntimeWorkerBinding,
    modelSource?: PendingRuntimeHandoff["modelSource"]
  ): SessionRuntimeControlSnapshot {
    const state = this.#stateFor(sessionId);
    state.generation += 1;
    state.pending = { generation: state.generation, source, profile, ...(worker && { worker }), ...(modelSource && { modelSource }), assertSharedRoute, ...(routeActor ? { routeActor } : {}) };
    this.#recordRouteMutation(state, source, profile, previous);
    return this.snapshot(sessionId, undefined);
  }

  acceptAppliedAxis(
    sessionId: string,
    source: SessionRuntimeMutationSource,
    profile: SessionRuntimeProfile,
    pendingProfile?: SessionRuntimeProfile
  ): SessionRuntimeControlSnapshot {
    const state = this.#stateFor(sessionId);
    state.generation += 1;
    state.effectiveOverride = profile;
    if (state.pending !== undefined && pendingProfile !== undefined) {
      state.pending = {
        ...state.pending,
        generation: state.generation,
        profile: pendingProfile
      };
    }
    this.#recordAxisMutation(state, source);
    return this.snapshot(sessionId, undefined);
  }

  acceptDeferredAxis(
    sessionId: string,
    source: SessionRuntimeMutationSource,
    effectiveProfile: SessionRuntimeProfile,
    pendingProfile: SessionRuntimeProfile,
    assertSharedRoute?: PendingSessionRuntimeMutation["assertSharedRoute"],
    routeActor?: RuntimeRouteActor,
    worker?: RuntimeWorkerBinding,
    modelSource?: PendingRuntimeHandoff["modelSource"]
  ): SessionRuntimeControlSnapshot {
    const state = this.#stateFor(sessionId);
    state.generation += 1;
    state.pending = state.pending === undefined
      ? { generation: state.generation, source, profile: pendingProfile, ...(worker && { worker }), ...(modelSource && { modelSource }), assertSharedRoute, ...(routeActor ? { routeActor } : {}) }
      : { ...state.pending, generation: state.generation, profile: pendingProfile, assertSharedRoute: assertSharedRoute ?? state.pending.assertSharedRoute };
    this.#recordAxisMutation(state, source);
    return this.snapshot(sessionId, undefined);
  }

  settlePending(sessionId: string, generation: number): boolean {
    const state = this.#states.get(sessionId);
    if (state?.pending?.generation !== generation || state.generation !== generation) return false;
    state.effectiveOverride = state.pending.profile;
    state.pending = undefined;
    return true;
  }

  recordUserSelection(sessionId: string): number {
    const state = this.#stateFor(sessionId);
    state.generation += 1;
    state.effectiveOverride = undefined;
    state.pending = undefined;
    state.fallbackHop = 0;
    state.visitedRoutes.clear();
    return state.generation;
  }

  recordUserAxisSelection(
    sessionId: string,
    patch: SessionRuntimeAxisPatch,
    pendingPatch: SessionRuntimeAxisPatch = patch
  ): number {
    const state = this.#stateFor(sessionId);
    state.generation += 1;
    if (state.effectiveOverride !== undefined) {
      state.effectiveOverride = applySessionRuntimeAxisPatch(state.effectiveOverride, patch);
    }
    if (state.pending !== undefined) {
      state.pending = {
        ...state.pending,
        generation: state.generation,
        profile: applySessionRuntimeAxisPatch(state.pending.profile, pendingPatch)
      };
    }
    state.fallbackHop = 0;
    state.visitedRoutes.clear();
    return state.generation;
  }

  recordFailedFallbackCandidate(
    sessionId: string,
    expectedGeneration: number,
    profile: SessionRuntimeProfile
  ): boolean {
    const state = this.#stateFor(sessionId);
    if (state.generation !== expectedGeneration) return false;
    state.visitedRoutes.add(sessionRuntimeRouteKey(profile));
    return true;
  }

  clear(sessionId: string): void {
    this.#states.delete(sessionId);
  }

  clearAll(): void {
    this.#states.clear();
  }

  #stateFor(sessionId: string): SessionRuntimeControlState {
    const current = this.#states.get(sessionId);
    if (current !== undefined) return current;
    const created: SessionRuntimeControlState = {
      generation: 0,
      fallbackHop: 0,
      visitedRoutes: new Set()
    };
    this.#states.set(sessionId, created);
    return created;
  }

  #recordRouteMutation(
    state: SessionRuntimeControlState,
    source: SessionRuntimeMutationSource,
    profile: SessionRuntimeProfile,
    previous: SessionRuntimeProfile | undefined
  ): void {
    if (source === "agent") {
      state.fallbackHop = 0;
      state.visitedRoutes.clear();
      return;
    }
    state.fallbackHop += 1;
    if (previous !== undefined) state.visitedRoutes.add(sessionRuntimeRouteKey(previous));
    state.visitedRoutes.add(sessionRuntimeRouteKey(profile));
  }

  #recordAxisMutation(state: SessionRuntimeControlState, source: SessionRuntimeMutationSource): void {
    if (source !== "agent") return;
    state.fallbackHop = 0;
    state.visitedRoutes.clear();
  }
}

export function sessionRuntimeBaseline(input: SessionRuntimeSelection): SessionRuntimeProfile | undefined {
  return input.providerId === undefined || input.modelId === undefined
    ? undefined
    : {
        backendId: input.backendId,
        providerId: input.providerId,
        modelId: input.modelId,
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        fastMode: input.fastMode
      };
}

export function resolveSessionRuntimeProfile(input: {
  readonly baseline: SessionRuntimeSelection;
  readonly current: SessionRuntimeSelection;
  readonly patch: SessionRuntimePatch;
  readonly models: readonly ProviderModel[];
  readonly adapterKind?: string;
  readonly fastModeSupported: boolean;
}): SessionRuntimeProfile | undefined {
  const modelId = input.patch.modelId ?? input.current.modelId;
  if (modelId === undefined) return undefined;
  const requestedProvider = input.patch.providerId;
  let providerId = requestedProvider === null
    ? input.baseline.modelId === modelId ? input.baseline.providerId : undefined
    : requestedProvider ?? input.current.providerId;
  const eligible = (model: ProviderModel) => model.modelId === modelId && (
    model.providerId === input.current.providerId && model.modelId === input.current.modelId || supportsConversationOutput(model)
  );
  let model = providerId === undefined
    ? undefined
    : input.models.find((candidate) => candidate.providerId === providerId && eligible(candidate));
  if (model === undefined && requestedProvider === undefined) {
    model = input.models.find(eligible);
    providerId = model?.providerId;
  }
  if (model === undefined || providerId === undefined) return undefined;

  const requestedEffort = input.patch.effort || undefined;
  if (requestedEffort !== undefined && !model.thinkingLevels.includes(requestedEffort)) return undefined;
  const piRouteChanged = input.adapterKind === "pi" && (providerId !== input.current.providerId || modelId !== input.current.modelId);
  const targetDefault = (piRouteChanged || model.api === "acp") && model.defaultEffort !== undefined && model.thinkingLevels.includes(model.defaultEffort)
    ? model.defaultEffort : undefined;
  const effort = requestedEffort
    ?? (input.current.effort !== undefined && model.thinkingLevels.includes(input.current.effort)
      ? input.current.effort
      : model.defaultEffortUnknown ? undefined : targetDefault ?? compatibleSessionRuntimeEffort(model.thinkingLevels, input.current.effort));
  const fastMode = input.patch.fastMode ?? input.current.fastMode;
  if (input.patch.fastMode && (!input.fastModeSupported || !supportsSpeed(model, input.patch.fastMode))) return undefined;
  return {
    backendId: input.current.backendId,
    providerId,
    modelId,
    ...(effort === undefined ? {} : { effort }),
    fastMode: input.fastModeSupported && supportsSpeed(model, fastMode) ? fastMode : false
  };
}

/** Reconcile an axis-only owner or Agent change against a possibly different pending route. */
export function resolveCompatibleSessionRuntimeAxisPatch(input: {
  readonly profile: SessionRuntimeProfile;
  readonly patch: SessionRuntimeAxisPatch;
  readonly models: readonly ProviderModel[];
  readonly fastModeSupported: boolean;
}): SessionRuntimeAxisPatch {
  const model = input.models.find((candidate) =>
    candidate.providerId === input.profile.providerId && candidate.modelId === input.profile.modelId);
  if (model === undefined) return {};
  const effort = input.patch.effort === undefined
    ? undefined
    : model.thinkingLevels.length === 0
      ? null
      : input.patch.effort !== null && model.thinkingLevels.includes(input.patch.effort)
        ? input.patch.effort
        : compatibleSessionRuntimeEffort(model.thinkingLevels, input.patch.effort ?? input.profile.effort);
  const fastMode = input.patch.fastMode === undefined
    ? undefined
    : input.fastModeSupported && supportsSpeed(model, input.patch.fastMode) ? input.patch.fastMode : false;
  return {
    ...(effort === undefined ? {} : { effort }),
    ...(fastMode === undefined ? {} : { fastMode })
  };
}

export function applySessionRuntimeAxisPatch(
  profile: SessionRuntimeProfile,
  patch: SessionRuntimeAxisPatch
): SessionRuntimeProfile {
  const { effort: _effort, ...withoutEffort } = profile;
  return {
    ...(patch.effort === null ? withoutEffort : profile),
    ...(typeof patch.effort === "string" ? { effort: patch.effort } : {}),
    ...(patch.fastMode === undefined ? {} : { fastMode: patch.fastMode })
  };
}

export function sessionRuntimeRouteKey(profile: Pick<SessionRuntimeProfile, "backendId" | "providerId" | "modelId">): string {
  return `${profile.backendId}\0${profile.providerId}\0${profile.modelId}`;
}

export function pickSessionRuntimeFallback(input: {
  readonly current: SessionRuntimeProfile;
  readonly currentApi?: string;
  readonly models: readonly ProviderModel[];
  readonly availableProviderIds: ReadonlySet<string>;
  readonly requireMatchingApi?: boolean;
  readonly visitedRoutes: readonly string[];
  readonly currentHop: number;
  readonly maxHops: number;
  readonly fastModeSupported: boolean;
}): SessionRuntimeProfile | undefined {
  if (input.currentHop >= input.maxHops) return undefined;
  const visited = new Set(input.visitedRoutes);
  visited.add(sessionRuntimeRouteKey(input.current));
  const currentApi = input.currentApi
    ?? input.models.find(model => model.providerId === input.current.providerId && model.modelId === input.current.modelId)?.api;
  const candidates = input.models.filter((model) =>
      model.modelId === input.current.modelId
      && model.providerId !== input.current.providerId
      && supportsConversationOutput(model)
      && input.availableProviderIds.has(model.providerId)
      && (!input.requireMatchingApi || currentApi !== undefined && currentApi !== "unknown" && currentApi !== "" && model.api === currentApi));
  for (const candidate of candidates) {
    const route = { backendId: input.current.backendId, providerId: candidate.providerId, modelId: candidate.modelId };
    if (visited.has(sessionRuntimeRouteKey(route))) continue;
    const effort = compatibleSessionRuntimeEffort(candidate.thinkingLevels, input.current.effort);
    return {
      backendId: input.current.backendId,
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      ...(effort === undefined ? {} : { effort }),
      fastMode: input.fastModeSupported && supportsSpeed(candidate, input.current.fastMode) ? input.current.fastMode : false
    };
  }
  return undefined;
}

function supportsSpeed(model: ProviderModel, value: boolean | "ultrafast"): boolean {
  return value === false || (value === "ultrafast" ? model.supportsUltrafastMode === true : value === true && model.supportsFastMode === true);
}

function compatibleSessionRuntimeEffort(
  levels: readonly string[],
  requested: string | undefined
): string | undefined {
  if (levels.length === 0) return undefined;
  if (requested !== undefined && levels.includes(requested)) return requested;
  // Never promote an ordinary inherited level to persistent by numerical proximity.
  const candidates = levels.filter(level => level !== "persistent");
  const requestedRank = requested === undefined ? -1 : MODEL_EFFORT_ORDER.indexOf(requested);
  if (requestedRank < 0) return candidates[0];
  return candidates.sort((left, right) => {
    const leftRank = MODEL_EFFORT_ORDER.indexOf(left);
    const rightRank = MODEL_EFFORT_ORDER.indexOf(right);
    const leftDistance = leftRank < 0 ? Number.MAX_SAFE_INTEGER : Math.abs(leftRank - requestedRank);
    const rightDistance = rightRank < 0 ? Number.MAX_SAFE_INTEGER : Math.abs(rightRank - requestedRank);
    return leftDistance - rightDistance;
  })[0];
}
