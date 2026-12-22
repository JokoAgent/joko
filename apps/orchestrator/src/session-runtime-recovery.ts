import type { PublicError } from "@joko/core";

export const SESSION_RUNTIME_RECOVERY_MAX_CONSECUTIVE_ATTEMPTS = 5;
export const SESSION_RUNTIME_RECOVERY_MAX_EPISODE_ATTEMPTS = 10;
export const ACP_TRANSIENT_RECOVERY_MAX_CONSECUTIVE_ATTEMPTS = 2;

const NETWORK_FAILURE = /(?:\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|socket hang up|fetch failed|request timed out|connection (?:closed|reset)|\b(?:502|503|504)\b)/iu;
const DETERMINISTIC_FAILURE = /auth(?:entication|orization)?|permission|forbidden|unauthorized|invalid (?:argument|parameter|request)|protocol|user (?:abort|cancel)/iu;
const ACP_TRANSIENT_ENTITY_NOT_FOUND_RE = /\bNOT_FOUND\s*\(code\s+404\):\s*Requested entity was not found\b/iu;
const ACP_TRANSIENT_INVALID_ARGUMENT_RE = /\bINVALID_ARGUMENT\s*\(code\s+400\):\s*Request contains an invalid argument\.?\s*$/iu;

export function isAntigravityProviderId(providerId: string | undefined): boolean {
  if (typeof providerId !== "string") return false;
  const normalized = providerId.trim().toLowerCase();
  return normalized === "antigravity"
    || /(?:^|:)acp-plugin:(?:_root__|_ns__[a-z0-9-]+__)?(?:agy(?:-acp|-plugin)?|antigravity|cindy-antigravity-(?:acp|plugin)):(?:agy|antigravity)(?:~[^:]+)?(?::account:[^:]+)?$/u.test(normalized);
}

export interface AcpTransientErrorSignals {
  readonly code?: string;
  readonly reason?: string;
  readonly message?: string;
  readonly errorStatus?: number;
  readonly providerId?: string;
  readonly sdkError?: string;
}

export function isAcpTransientEntityNotFoundError(signals: AcpTransientErrorSignals | null | undefined): boolean {
  if (!signals) return false;
  if (signals.code === "ACP_TRANSIENT_ENTITY_NOT_FOUND") return true;
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) return false;
  const status = signals.errorStatus;
  return (signals.reason === undefined || signals.reason === "acp-request-failed")
    && (status == null || status === 404)
    && typeof signals.message === "string"
    && ACP_TRANSIENT_ENTITY_NOT_FOUND_RE.test(signals.message)
    && !/\bmodel_not_found\b/iu.test(signals.message);
}

export function isAcpTransientInvalidArgumentError(signals: AcpTransientErrorSignals | null | undefined): boolean {
  if (!signals) return false;
  if (signals.sdkError === "invalid_request" || signals.sdkError === "invalid_request_error") return false;
  if (signals.code === "ACP_TRANSIENT_INVALID_ARGUMENT") return true;
  if (signals.providerId !== undefined && !isAntigravityProviderId(signals.providerId)) return false;
  const status = signals.errorStatus;
  return (signals.reason === undefined || signals.reason === "acp-request-failed")
    && (status == null || status === 400)
    && typeof signals.message === "string"
    && ACP_TRANSIENT_INVALID_ARGUMENT_RE.test(signals.message)
    && !/\binvalid_request(?:_error)?\b/iu.test(signals.message);
}

export function isAcpTransientRecoveryError(error: PublicError | undefined): boolean {
  return error?.retryable === true && !error.stateMayHaveChanged && (error.code === "ACP_TRANSIENT_ENTITY_NOT_FOUND"
    || error.code === "ACP_TRANSIENT_INVALID_ARGUMENT" || error.code === "ACP_TRANSIENT_MODEL_CATALOG" || error.code === "ACP_TRANSIENT_EXECUTOR_STEP");
}

// Some adapters derive the overload code from free text. Require the whole
// diagnostic to describe capacity before sending the request to another model.
const CAPACITY_DIAGNOSTIC = /^(?:(?:(?:the )?(?:selected )?(?:model|route|provider(?: member)?|server|engine|upstream(?: service)?|codex model service)(?: is)? )?(?:at capacity|(?:currently |temporarily )?overloaded|temporarily busy)|overloaded_error|server_overloaded)(?:\. please (?:try a different model|try again later))?\.?$/iu;

export function isConfirmedTaskModelGroupOverload(error: PublicError | undefined): boolean {
  return error?.retryable === true && error.stateMayHaveChanged === false
    && ["UPSTREAM_OVERLOAD", "UPSTREAM_OVERLOADED", "SERVER_OVERLOADED"].includes(error.code)
    && ["turn", "dispatch", "stream", "retry"].includes(error.phase)
    && CAPACITY_DIAGNOSTIC.test(error.message.trim())
    && !DETERMINISTIC_FAILURE.test(error.recovery)
    && !/policy|security|safety|moderation|content.filter|refus|denied|blocked|sandbox|certificate|revoked/iu.test(error.recovery);
}

/** Closed allowlist for host-owned continuation after the Backend has exhausted native retries. */
export function isSafeSessionRuntimeRecoveryError(error: PublicError): boolean {
  if (isAcpTransientRecoveryError(error)) return true;
  if (error.code === "UPSTREAM_STREAM_INTERRUPTED" || error.code === "UPSTREAM_OVERLOAD") return true;
  if (error.code === "BACKEND_RUN_SILENCE_TIMEOUT") return true;
  if (DETERMINISTIC_FAILURE.test(`${error.code} ${error.message}`)) return false;
  return NETWORK_FAILURE.test(error.message);
}

export function sessionRuntimeRecoveryDelayMs(
  attempt: number,
  random: () => number = Math.random
): number {
  const base = Math.min(3_000 * (2 ** Math.max(0, attempt - 1)), 20_000);
  const factor = 1 + (random() * 2 - 1) * 0.25;
  return Math.min(Math.round(base * factor), 20_000);
}
