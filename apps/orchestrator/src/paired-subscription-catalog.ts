import type { GetHostedAgentCatalogResponse, HostedAgentProviderCatalog, ModelDescriptor } from "@joko/contracts";

export interface CapturedSubscriptionFingerprint {
  readonly fingerprint: string;
  assertCurrent(): void;
}

export type CaptureSubscriptionFingerprint = (backendId: string, providerId: string, audience: string, signal?: AbortSignal) =>
  Promise<CapturedSubscriptionFingerprint | undefined>;

export function validSubscriptionFingerprint(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

export function offersSubscription(provider: HostedAgentProviderCatalog): boolean {
  return provider.accessKind === "subscription" && provider.connected && provider.remoteInvocationEnabled && !provider.group && provider.models.length > 0;
}

/** An advertised model can be folded only if the other route actually offers all its controls. */
export function subscriptionModelCoveredBy(model: ModelDescriptor, other: ModelDescriptor): boolean {
  const covers = <T>(offered: readonly T[], required: readonly T[]) => required.every(value => offered.includes(value));
  return !!model.key && other.key?.modelId === model.key.modelId && model.api === other.api
    && (model.logicalId || model.key.modelId) === (other.logicalId || other.key.modelId)
    && (!model.referenceApi || model.referenceApi === other.referenceApi)
    && (model.protocolMode ?? "unknown") === (other.protocolMode ?? "unknown")
    && other.contextWindowTokens >= model.contextWindowTokens && other.maximumOutputTokens >= model.maximumOutputTokens
    && (other.contextWindowMaxTokens ?? other.contextWindowTokens) >= (model.contextWindowMaxTokens ?? model.contextWindowTokens)
    && (!model.supportsFastMode || other.supportsFastMode) && (!model.supportsUltrafastMode || other.supportsUltrafastMode)
    && (model.supportsTools === undefined ? other.supportsTools !== false : !model.supportsTools || other.supportsTools === true)
    && (!model.declaredSupportsFastMode || other.declaredSupportsFastMode === true)
    && (!model.declaredSupportsUltrafastMode || other.declaredSupportsUltrafastMode === true)
    && (!model.declaredSupportsImages || other.declaredSupportsImages === true)
    && covers(other.inputModalities, model.inputModalities) && covers(other.outputModalities, model.outputModalities)
    && covers(other.effortLevels.map(level => level.effortId), model.effortLevels.map(level => level.effortId))
    && covers(other.displayThinkingLevels, model.displayThinkingLevels)
    && covers(other.declaredModalities?.input?.values ?? [], model.declaredModalities?.input?.values ?? [])
    && covers(other.declaredModalities?.output?.values ?? [], model.declaredModalities?.output?.values ?? []);
}

/** Issue identifiers only for still-advertised subscription providers on the original peer transport. */
export async function pairedSubscriptionCatalog(read: () => GetHostedAgentCatalogResponse, audience: string,
  capture: CaptureSubscriptionFingerprint, signal: AbortSignal, assertCurrent: () => void): Promise<GetHostedAgentCatalogResponse> {
  const before = read();
  if (!before.remoteControlEnabled) return before;
  const captured = new Map<string, CapturedSubscriptionFingerprint>();
  const key = (backendId: string, generation: bigint, providerId: string) => JSON.stringify([backendId, generation.toString(), providerId]);
  await Promise.all(before.backends.flatMap(backend => backend.providers.map(async provider => {
    if (!offersSubscription(provider)) return;
    try {
      const proof = await capture(backend.backendId, provider.providerId, audience, signal);
      if (proof && validSubscriptionFingerprint(proof.fingerprint)) captured.set(key(backend.backendId, backend.instanceGeneration, provider.providerId), proof);
    } catch { signal.throwIfAborted(); }
  })));
  signal.throwIfAborted();
  assertCurrent();
  const current = read();
  if (!current.remoteControlEnabled) return current;
  return { ...current, backends: current.backends.map(backend => ({ ...backend, providers: backend.providers.map(provider => {
    const proof = captured.get(key(backend.backendId, backend.instanceGeneration, provider.providerId));
    let subscriptionFingerprint = "";
    if (proof && offersSubscription(provider)) {
      try { proof.assertCurrent(); subscriptionFingerprint = proof.fingerprint; } catch { /* The original account retired. */ }
    }
    return { ...provider, subscriptionFingerprint };
  }) })) };
}
