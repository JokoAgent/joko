import type { AdapterContext, PublicError } from "@joko/core";
import type { OperationalStore } from "@joko/store";

export interface StoredProviderRateLimit {
  readonly limited: boolean;
  readonly resetsAt?: number;
  readonly observedAt: number;
}

const EXCLUDED_FAILURE = /\b(?:insufficient_quota|billing[_ -]?error|session budget|credit(?:s| balance)?\s+(?:depleted|exhausted|too low)|at capacity|overloaded(?:_error)?|server overloaded)\b/iu;
const LIMIT_FAILURE = /\b(?:usage[_ -]?limit(?:[_ -]?(?:reached|exceeded))?|rate[_ -]?limit(?:[_ -]?(?:reached|exceeded))?|too many requests|quota\s+(?:exceeded|exhausted)|you(?:'|’)ve hit your (?:(?:session|weekly) )?limit|you have hit your .*?usage limit)\b/iu;

export function providerRateLimitSettingKey(backendId: string, providerId: string): string {
  return `runtime.provider.rate_limit.${backendId.length}:${backendId}:${providerId.length}:${providerId}`;
}

export type ProviderCredentialHoldKind = "QUOTA_EXCEEDED" | "AUTH_INVALID";

export interface StoredProviderCredentialHold {
  readonly kind: ProviderCredentialHoldKind;
  readonly credentialGeneration: string;
  readonly observedAt: number;
}

const BILLING_HOLD_FAILURE = /\b(?:insufficient_quota|billing[_ -]?error|credit(?:s| balance)?\s+(?:depleted|exhausted|too low)|insufficient[_ ](?:credit|balance))\b/iu;
const AUTH_HOLD_FAILURE = /\b(?:invalid[_ -]?(?:x-)?api[_ -]?key|incorrect api key|authentication[_ ](?:failed|error)|api key (?:is )?(?:invalid|revoked|expired))\b/iu;

export function providerCredentialHoldSettingKey(backendId: string, providerId: string): string {
  return `runtime.provider.credential_hold.${backendId.length}:${backendId}:${providerId.length}:${providerId}`;
}

export function providerCredentialHoldFromError(error: PublicError): ProviderCredentialHoldKind | undefined {
  const text = `${error.code}\n${error.message}\n${error.recovery}`;
  if (error.code === "AUTH_INVALID" || error.code === "AUTH_REQUIRED" || AUTH_HOLD_FAILURE.test(text)) {
    return "AUTH_INVALID";
  }
  if (error.code === "BILLING_ERROR" || BILLING_HOLD_FAILURE.test(text)
    || (error.code === "QUOTA_EXCEEDED" && !LIMIT_FAILURE.test(error.message))) {
    return "QUOTA_EXCEEDED";
  }
  return undefined;
}

export function recordProviderCredentialHold(
  store: OperationalStore,
  backendId: string | undefined,
  providerId: string | undefined,
  credentialGeneration: string | undefined,
  error: PublicError,
  observedAt = Date.now()
): StoredProviderCredentialHold | undefined {
  if (!backendId?.trim() || !providerId?.trim() || !credentialGeneration?.trim()) return undefined;
  const kind = providerCredentialHoldFromError(error);
  if (kind === undefined) return undefined;
  return saveProviderCredentialHold(store, backendId, providerId, credentialGeneration, kind, observedAt);
}

export function saveProviderCredentialHold(
  store: OperationalStore, backendId: string, providerId: string, credentialGeneration: string, kind: ProviderCredentialHoldKind, observedAt: number
): StoredProviderCredentialHold {
  const hold: StoredProviderCredentialHold = { kind, credentialGeneration, observedAt };
  store.setSetting(
    "service",
    "orchestrator",
    providerCredentialHoldSettingKey(backendId, providerId),
    hold,
    observedAt
  );
  return hold;
}

/** Capture the actual dispatch, before a credential or a newer hold can replace it.
 * A usage event alone may be replayed, partial, delegated or followed by failure. */
export function captureProviderCredentialTurn(
  store: OperationalStore,
  input: {
    readonly backendId: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly requireProxyProof: boolean;
    readonly account: () => { kind: "key" | "subscription"; generation: string; holdGeneration?: string } | undefined;
    readonly direct: () => boolean;
  }
) {
  const { backendId, providerId, modelId } = input;
  const account = input.account();
  if (account?.kind !== "key") return undefined;
  const credential = account.holdGeneration ?? account.generation;
  const read = () => store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey(backendId, providerId));
  const previous = read();
  const canRecover = currentProviderCredentialHold(previous?.value, credential) !== undefined && input.direct();
  const current = () => {
    const next = input.account();
    return next?.kind === "key" && next.generation === account.generation && (next.holdGeneration ?? next.generation) === credential;
  };
  let confirmed = false, settled = false;
  const confirm: NonNullable<AdapterContext["confirmProviderResponse"]> = response => {
    confirmed = !settled && canRecover && response.providerId === providerId && response.modelId === modelId
      && (response.generationId === undefined ? !input.requireProxyProof : response.generationId === account.generation);
  };
  return {
    confirm,
    reject(error: PublicError, observedAt: number) {
      if (settled) return;
      settled = true;
      if (current()) recordProviderCredentialHold(store, backendId, providerId, credential, error, observedAt);
    },
    finish(completed: boolean) {
      if (settled) return;
      settled = true;
      if (!completed || !confirmed || !previous || !current() || !input.direct()) return;
      const latest = read();
      if (latest?.revision === previous.revision && latest.updatedAt === previous.updatedAt
        && currentProviderCredentialHold(latest.value, credential)) clearProviderCredentialHold(store, backendId, providerId);
    }
  };
}

export function clearProviderCredentialHold(
  store: OperationalStore,
  backendId: string | undefined,
  providerId: string | undefined
): void {
  if (!backendId?.trim() || !providerId?.trim()) return;
  store.deleteSetting("service", "orchestrator", providerCredentialHoldSettingKey(backendId, providerId));
}

export function currentProviderCredentialHold(
  value: unknown,
  expectedCredentialGeneration: string | undefined
): StoredProviderCredentialHold | undefined {
  if (!expectedCredentialGeneration?.trim() || value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const kind = record["kind"];
  const credentialGeneration = record["credentialGeneration"];
  const observedAt = record["observedAt"];
  if ((kind !== "QUOTA_EXCEEDED" && kind !== "AUTH_INVALID")
    || typeof credentialGeneration !== "string"
    || credentialGeneration !== expectedCredentialGeneration
    || !safeMillis(observedAt)) {
    return undefined;
  }
  return { kind, credentialGeneration, observedAt };
}

/**
 * Converts a public, already-redacted Provider failure into bounded numeric
 * state. The original message is deliberately never returned or persisted.
 */
export function providerRateLimitFromError(
  error: PublicError,
  observedAt = Date.now()
): StoredProviderRateLimit | undefined {
  if (error.code === "ACP_OTHER_MODEL_LIMITED") return undefined;
  const text = `${error.code}\n${error.message}\n${error.recovery}`;
  const limitCode = error.code === "QUOTA_EXCEEDED" || error.code === "RATE_LIMITED"
    || error.code === "ACP_MODEL_LIMITED" || error.code === "ACP_ACCOUNT_LIMITED";
  if (EXCLUDED_FAILURE.test(text) || !limitCode && !LIMIT_FAILURE.test(text)) return undefined;
  const resetsAt = error.usageResetAt !== undefined && error.usageResetAt > observedAt
    ? error.usageResetAt : resetAtFromText(text, observedAt);
  return {
    limited: true,
    ...(resetsAt === undefined ? {} : { resetsAt }),
    observedAt
  };
}

export function recordProviderRateLimit(
  store: OperationalStore,
  backendId: string | undefined,
  providerId: string | undefined,
  error: PublicError,
  observedAt = Date.now()
): StoredProviderRateLimit | undefined {
  // The engine pool owns per-model limits. Only this turn's objective
  // observes the model reset, never the provider-wide admission gate.
  if (error.code === "ACP_MODEL_LIMITED") return undefined;
  if (backendId === undefined || backendId.trim() === ""
      || providerId === undefined || providerId.trim() === "") return undefined;
  const observation = providerRateLimitFromError(error, observedAt);
  if (observation === undefined) return undefined;
  store.setSetting(
    "service",
    "orchestrator",
    providerRateLimitSettingKey(backendId, providerId),
    observation,
    observedAt
  );
  return observation;
}

export function clearProviderRateLimit(
  store: OperationalStore,
  backendId: string | undefined,
  providerId: string | undefined
): void {
  if (backendId === undefined || backendId.trim() === ""
      || providerId === undefined || providerId.trim() === "") return;
  store.deleteSetting("service", "orchestrator", providerRateLimitSettingKey(backendId, providerId));
}

export function currentProviderRateLimit(value: unknown, now = Date.now()): StoredProviderRateLimit | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const limited = record["limited"];
  const observedAt = record["observedAt"];
  const resetCandidate = record["resetsAt"];
  if (typeof limited !== "boolean" || !safeMillis(observedAt)) return undefined;
  const resetsAt = safeMillis(resetCandidate) ? resetCandidate : undefined;
  if (limited && resetsAt !== undefined && resetsAt <= now) return undefined;
  return { limited, ...(resetsAt === undefined ? {} : { resetsAt }), observedAt };
}

function resetAtFromText(text: string, now: number): number | undefined {
  const labeledEpoch = text.match(
    /(?:reset(?:s|[_ -]?at)?|retry[_ -]?after)\D{0,24}(\d{10,13})\b/iu
  )?.[1];
  if (labeledEpoch !== undefined) {
    const numeric = Number(labeledEpoch);
    const timestamp = numeric >= 100_000_000_000 ? numeric : numeric * 1_000;
    if (safeMillis(timestamp) && timestamp > now) return timestamp;
  }

  const isoValues = text.match(
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/gu
  );
  for (const value of isoValues ?? []) {
    const parsed = Date.parse(value);
    if (safeMillis(parsed) && parsed > now) return parsed;
  }

  const relative = text.match(
    /(?:resets?|retry(?:\s+after)?|try\s+again)\s+(?:at\s+)?(?:in\s+)?~?((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/iu
  )?.[1];
  if (relative === undefined) return undefined;
  let delay = 0;
  for (const match of relative.matchAll(/(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/giu)) {
    const amount = Number(match[1]);
    const unit = match[2]?.toLowerCase() ?? "";
    if (unit.startsWith("d")) delay += amount * 86_400_000;
    else if (unit.startsWith("h")) delay += amount * 3_600_000;
    else if (unit.startsWith("m")) delay += amount * 60_000;
    else delay += amount * 1_000;
  }
  const timestamp = now + delay;
  return delay > 0 && safeMillis(timestamp) ? timestamp : undefined;
}

function safeMillis(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
