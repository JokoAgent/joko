import { JokoError, type PublicError } from "@joko/core";

export type CodexFailurePhase = "probe" | "provision" | "dispatch" | "stream" | "interaction" | "shutdown";

export function adapterError(input: {
  readonly code: string;
  readonly message: string;
  readonly phase: CodexFailurePhase;
  readonly retryable?: boolean;
  readonly stateMayHaveChanged?: boolean;
  readonly recovery: string;
}): JokoError {
  return new JokoError({
    code: input.code,
    message: input.message,
    phase: input.phase,
    retryable: input.retryable ?? false,
    stateMayHaveChanged: input.stateMayHaveChanged ?? false,
    recovery: input.recovery
  });
}

/** Only the category crosses the public boundary, including the untagged rejection from older servers. */
export function publicNativeTurnError(error: unknown): PublicError {
  const record = objectRecord(error), info = record?.["codexErrorInfo"], variant = objectRecord(info);
  const tag = nativeTurnErrorTag(error);
  const details = variant !== undefined && tag !== undefined ? objectRecord(variant[tag]) : undefined;
  const networkTag = tag === "httpConnectionFailed" || tag === "responseStreamConnectionFailed" || tag === "responseStreamDisconnected";
  const rawStatus = networkTag || tag === "responseTooManyFailedAttempts" ? details?.["httpStatusCode"] : undefined;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const code = tag === "usageLimitExceeded" ? "QUOTA_EXCEEDED"
    : tag === "sessionBudgetExceeded" ? "SESSION_BUDGET_EXCEEDED"
    : tag === "contextWindowExceeded" ? "CONTEXT_OVERFLOW"
    : tag === "badRequest" || status === 400 || status === 413 || status === 422 ? "INVALID_REQUEST"
    : tag === "cyberPolicy" ? "CONTENT_POLICY"
    : tag === "sandboxError" ? "SANDBOX_ERROR"
    : tag === "unauthorized" || status === 401 || status === 403 ? "AUTH_REQUIRED"
    : isCodexCapacityRejection(error) || status === 529 ? "UPSTREAM_OVERLOADED"
    : status === 402 ? "BILLING_ERROR"
    : status === 429 ? "RATE_LIMITED"
    : networkTag ? "NETWORK_ERROR"
    : "CODEX_TURN_FAILED";
  const messages: Record<typeof code, string> = {
    CONTEXT_OVERFLOW: "The request exceeded the model context limit.",
    INVALID_REQUEST: "The model service rejected the request as invalid.",
    CONTENT_POLICY: "The model service declined the request under its content policy.",
    SANDBOX_ERROR: "The native runtime could not execute within its sandbox.",
    AUTH_REQUIRED: "Codex authentication is required.",
    QUOTA_EXCEEDED: "The active Codex account reached its usage limit.",
    SESSION_BUDGET_EXCEEDED: "The Codex task reached its session budget.",
    BILLING_ERROR: "The Codex account requires billing attention.",
    RATE_LIMITED: "The Codex provider temporarily limited requests.",
    UPSTREAM_OVERLOADED: "The Codex model service is temporarily busy.",
    NETWORK_ERROR: "Codex could not maintain its provider connection.",
    CODEX_TURN_FAILED: "The Codex turn failed."
  };
  return {
    code,
    message: messages[code],
    phase: "stream",
    retryable: !["AUTH_REQUIRED", "CONTEXT_OVERFLOW", "INVALID_REQUEST", "CONTENT_POLICY", "SANDBOX_ERROR", "SESSION_BUDGET_EXCEEDED", "BILLING_ERROR"].includes(code),
    stateMayHaveChanged: true,
    recovery: code === "AUTH_REQUIRED"
      ? "Sign in to the Codex account and explicitly retry the queued input."
      : "Inspect the durable timeline and explicitly retry only if another native turn is safe."
  };
}

export function nativeTurnErrorTag(error: unknown): string | undefined {
  const info = objectRecord(error)?.["codexErrorInfo"], variant = objectRecord(info);
  const keys = variant === undefined ? [] : Object.keys(variant);
  return typeof info === "string" ? info : keys.length === 1 ? keys[0] : undefined;
}

export function isCodexCapacityRejection(error: unknown): boolean {
  const record = objectRecord(error), tag = nativeTurnErrorTag(error);
  if (tag === "serverOverloaded") return true;
  if (!record || record["codexErrorInfo"] != null && tag !== "other" || typeof record["message"] !== "string") return false;
  return /^(?:Selected model is at capacity(?:\. Please try a different model)?\.?|(?:rate limit exceeded:\s*)?The engine is currently overloaded\.?)$/iu.test(record["message"].trim());
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export class TransportFault extends Error {
  readonly code: "not_started" | "spawn_failed" | "request_timeout" | "protocol_violation" | "buffer_overflow" | "process_exited" | "write_failed" | "closed" | "shutdown_unconfirmed";
  readonly stateMayHaveChanged: boolean;

  constructor(
    code: TransportFault["code"],
    message: string,
    options: { readonly stateMayHaveChanged?: boolean } = {}
  ) {
    super(message);
    this.name = "TransportFault";
    this.code = code;
    this.stateMayHaveChanged = options.stateMayHaveChanged ?? false;
  }
}

export class RpcRemoteFault extends Error {
  readonly rpcCode: number;
  readonly requestMethod?: string;
  readonly archivedResumeThreadId: string | undefined;
  readonly accountTokenExpired: boolean;
  readonly acpAccountFailure?: AcpAccountFailure;

  constructor(rpcCode: number, archivedResumeThreadId?: string, accountTokenExpired = false, requestMethod?: string, acpAccountFailure?: AcpAccountFailure) {
    super("The Codex app-server rejected the request.");
    this.name = "RpcRemoteFault";
    this.rpcCode = rpcCode;
    this.archivedResumeThreadId = archivedResumeThreadId;
    this.accountTokenExpired = accountTokenExpired;
    if (requestMethod !== undefined) this.requestMethod = requestMethod;
    if (acpAccountFailure !== undefined) this.acpAccountFailure = acpAccountFailure;
  }
}

export interface AcpAccountFailure {
  readonly kind: "usage-limit" | "auth-required" | "overloaded";
  readonly resetsAt?: number;
}

/** Approved ACP engines use this transport too. Keep only the declared account
 * signal and its timestamp; the native message and other error data are private. */
function acpAccountFailure(method: string | undefined, code: number, data: unknown): AcpAccountFailure | undefined {
  if (!method || !["session/new", "session/load", "session/resume", "session/prompt"].includes(method)) return;
  const field = (item: unknown, key: string): unknown => item && typeof item === "object" && !Array.isArray(item) ? Reflect.get(item, key) : undefined;
  const detail = field(field(data, "_meta"), "joko"), kind = field(detail, "kind"), resetsAt = field(detail, "resetsAt");
  if (kind === "usage-limit") return { kind, ...(typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0 ? { resetsAt } : {}) };
  if (kind === "overloaded" || kind === "auth-required") return { kind };
  if (code === -32000) return { kind: "auth-required" };
  return;
}

/** Retain only an exact protocol refusal; remote error text/data can contain secrets. */
export function remoteRpcFault(code: number, message: unknown, data: unknown, resumeThreadId?: string, requestMethod?: string): RpcRemoteFault {
  const archived = code === -32600 && data === undefined && resumeThreadId !== undefined
    && message === `session ${resumeThreadId} is archived. Run \`codex unarchive ${resumeThreadId}\` to unarchive it first.`;
  const expired = requestMethod === "account/rateLimits/read" && typeof message === "string" && message.length <= 16_384
    && /\b401\b/u.test(message) && /\btoken_expired\b/u.test(message) && !/token_revoked|token_invalidated|refresh_token_reused/u.test(message);
  return new RpcRemoteFault(code, archived ? resumeThreadId : undefined, expired, requestMethod, acpAccountFailure(requestMethod, code, data));
}

export function isAmbiguousDispatchFailure(error: unknown): boolean {
  return error instanceof TransportFault && error.stateMayHaveChanged;
}
