import { containsRecognizedCredential, isProviderModelAccessDenied, isProviderRefusalError, JokoError, type PublicError } from "@joko/core";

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

const MAXIMUM_ERROR_CLASSIFY_CHARS = 32_768;

const STREAM_INTERRUPTED_MESSAGE_RE =
  /^\s*(?:(?:stream disconnected before completion:\s*)?stream closed before response\.completed|The request failed during streaming\.?)\s*$/iu;

const CONTEXT_OVERFLOW_MESSAGE_RE =
  /prompt is too long|input is too long for requested model|exceeds the context window|input token count.*exceeds the maximum|maximum prompt length is \d+|reduce the length of the messages|maximum context length is \d+ tokens|exceeds the limit of \d+|exceeds the available context size|greater than the context length|context window exceeds limit|exceeded model token limit|context[_ ]length[_ ]exceeded|\bexceed_context_size_error\b|[{,]\s*"(?:code|type)"\s*:\s*"context_length"/iu;
const CONTEXT_OVERFLOW_CODES = new Set(["context_length_exceeded", "context_length", "exceed_context_size_error", "prompt_too_long"]);

const LEGACY_CAPACITY_MESSAGE_RE =
  /^(?:Selected model is at capacity(?:\. Please try a different model)?\.?|(?:rate limit exceeded:\s*)?The engine is currently overloaded\.?|(?:(?:rate limit exceeded|upstream error|api error|error)\s*:\s*)?(?:server_overloaded(?:\s*[:.-]\s*[^\r\n]+)?|(?:the\s+)?server(?:\s+is)?\s+overloaded(?:[.,!:-]\s*[^\r\n]*)?)\.?)$/iu;

const STRUCTURED_SERVER_OVERLOADED_RE =
  /[{,]\s*"(?:code|type)"\s*:\s*"server_overloaded"/iu;

const STREAM_SERVER_OVERLOADED_RE =
  /[{,]\s*"(?:code|type)"\s*:\s*"server_overloaded"|\bserver_overloaded\b|\bserver overloaded\b/iu;

const NATIVE_HTTP_STATUS = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+status)?|(?:unexpected|last)\s+status(?:\s+code)?)\s*:?\s*(\d{3})\b/iu;
const AUTH_DIAGNOSTIC = /\b(?:401|missing bearer|authentication_(?:error|failed)|invalid[\s_-]*api[\s_-]*key|api key not valid)\b/iu;

/** Project only declared model errors. Neither model IDs nor upstream bodies leave the private boundary. */
export function codexModelRejection(status: number | undefined, ...diagnostics: unknown[]): "user_model_access_denied" | "model_not_found" | undefined {
  const texts = diagnostics.flatMap(value => typeof value === "string" ? [value.slice(0, 8192)] : []);
  const textStatus = texts.map(text => NATIVE_HTTP_STATUS.exec(text)?.[1]).find(Boolean);
  const effective = status ?? (textStatus === undefined ? undefined : Number(textStatus));
  if (effective !== undefined && ![400, 403, 404].includes(effective)
    || texts.some(text => AUTH_DIAGNOSTIC.test(text) || isProviderRefusalError(text))) return;
  if (texts.some(text => isProviderModelAccessDenied(effective, text))) return "user_model_access_denied";
  for (const text of texts) {
    if (effective !== 403 && /\bThe '[^'\r\n]{1,128}' model is not supported when using Codex with a ChatGPT account\b/iu.test(text)) {
      return "model_not_found";
    }
    const start = text.indexOf("{"), end = text.lastIndexOf("}");
    if (start < 0 || end < start) continue;
    try {
      const body = objectRecord(JSON.parse(text.slice(start, end + 1)));
      const error = objectRecord(body?.["error"] ?? body);
      if (effective !== 403 && error?.["code"] === "model_not_found") return "model_not_found";
    } catch { /* An incomplete diagnostic supplies no structured error. */ }
  }
  return;
}

/** Only the active normalized request can convert a native limit into a budget error. */
export function isCodexRequestBudgetRejection(error: unknown, budgetId: string | undefined): boolean {
  if (!budgetId) return false;
  const tag = nativeTurnErrorTag(error);
  if (tag === "usageLimitExceeded") return true;
  if (tag !== "responseTooManyFailedAttempts") return false;
  const record = objectRecord(error), info = objectRecord(record?.["codexErrorInfo"]);
  return objectRecord(info?.[tag])?.["httpStatusCode"] === 429
    && typeof record?.["message"] === "string" && record["message"].endsWith(", request id: " + budgetId);
}

/** Only the category crosses the public boundary. */
export function publicNativeTurnError(error: unknown, observed?: "server_error" | "eof" | "quota" | "budget"): PublicError {
  const record = objectRecord(error), info = record?.["codexErrorInfo"], variant = objectRecord(info);
  const tag = nativeTurnErrorTag(error);
  const details = variant !== undefined && tag !== undefined ? objectRecord(variant[tag]) : undefined;
  const networkTag = tag === "httpConnectionFailed" || tag === "responseStreamConnectionFailed" || tag === "responseStreamDisconnected";
  const rawStatus = networkTag || tag === "responseTooManyFailedAttempts" ? details?.["httpStatusCode"] : undefined;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const modelFailure = (info == null || networkTag || tag === "responseTooManyFailedAttempts" || tag === "other" || tag === "badRequest")
    && (rawStatus == null || status !== undefined)
    ? codexModelRejection(status, record?.["message"], record?.["additionalDetails"]) : undefined;
  const noDetails = record?.["additionalDetails"] == null || record["additionalDetails"] === "";
  const serverError = observed === "server_error" && (info == null || tag === "other") && noDetails
    && record?.["message"] === "stream disconnected before completion: The response stream failed before completion.";
  // The pinned app-server reports a clean Responses EOF as "other". Its
  // message alone is not evidence: an explicit provider error can copy it.
  const cleanEof = observed === "eof" && info === "other" && noDetails
    && record?.["message"] === "stream disconnected before completion: stream closed before response.completed";
  const providerQuota = observed === "quota" && (status === 429 || tag === "usageLimitExceeded" || tag === "rateLimitExceeded");
  const code = isCodexPolicyRejection(error) ? "CONTENT_POLICY"
    : observed === "budget" ? "REQUEST_BUDGET_EXCEEDED"
    : providerQuota || tag === "usageLimitExceeded" ? "QUOTA_EXCEEDED"
    : tag === "sessionBudgetExceeded" ? "SESSION_BUDGET_EXCEEDED"
    : tag === "contextWindowExceeded" || isCodexContextOverflow(tag, status, record) ? "CONTEXT_OVERFLOW"
    : modelFailure === "user_model_access_denied" ? "CODEX_MODEL_ACCESS_DENIED"
    : modelFailure === "model_not_found" ? "CODEX_MODEL_UNAVAILABLE"
    : tag === "badRequest" || status === 400 || status === 413 || status === 422 ? "INVALID_REQUEST"
    : tag === "sandboxError" ? "SANDBOX_ERROR"
    : tag === "unauthorized" || status === 401 || status === 403 ? "AUTH_REQUIRED"
    : isCodexCapacityRejection(error) || isCodexStreamOverloaded(tag, networkTag, status, record) || status === 529 ? "UPSTREAM_OVERLOADED"
    : status === 402 ? "BILLING_ERROR"
    : status === 429 ? "RATE_LIMITED"
    : serverError ? "UPSTREAM_SERVER_ERROR"
    : cleanEof || isCodexStreamInterrupted(tag, status, record) ? "UPSTREAM_STREAM_INTERRUPTED"
    : networkTag ? "NETWORK_ERROR"
    : "CODEX_TURN_FAILED";
  const messages: Record<typeof code, string> = {
    CONTEXT_OVERFLOW: "The request exceeded the model context limit.",
    INVALID_REQUEST: "The model service rejected the request as invalid.",
    CONTENT_POLICY: "The model service declined the request under its content policy.",
    SANDBOX_ERROR: "The native runtime could not execute within its sandbox.",
    AUTH_REQUIRED: "Codex authentication is required.",
    CODEX_MODEL_ACCESS_DENIED: "This connection cannot access the selected model.",
    CODEX_MODEL_UNAVAILABLE: "The selected model is unavailable on this connection.",
    QUOTA_EXCEEDED: providerQuota ? "The model provider quota is exhausted." : "The active Codex account reached its usage limit.",
    SESSION_BUDGET_EXCEEDED: "The Codex task reached its session budget.",
    REQUEST_BUDGET_EXCEEDED: "This request exceeds the available budget.",
    BILLING_ERROR: "The Codex account requires billing attention.",
    RATE_LIMITED: "The Codex provider temporarily limited requests.",
    UPSTREAM_OVERLOADED: "The Codex model service is temporarily busy.",
    UPSTREAM_SERVER_ERROR: "The upstream model service returned a server error.",
    UPSTREAM_STREAM_INTERRUPTED: "The model stream ended before the response completed.",
    NETWORK_ERROR: "Codex could not maintain its provider connection.",
    CODEX_TURN_FAILED: "The Codex turn failed."
  };
  const changeModel = code === "CODEX_MODEL_ACCESS_DENIED" || code === "CODEX_MODEL_UNAVAILABLE";
  return {
    code,
    message: messages[code],
    phase: "stream",
    retryable: !providerQuota && !changeModel && !["AUTH_REQUIRED", "CONTEXT_OVERFLOW", "INVALID_REQUEST", "CONTENT_POLICY", "SANDBOX_ERROR", "SESSION_BUDGET_EXCEEDED", "REQUEST_BUDGET_EXCEEDED", "BILLING_ERROR"].includes(code),
    stateMayHaveChanged: true,
    recovery: code === "QUOTA_EXCEEDED" && providerQuota ? "Check the provider quota or choose another available model."
      : code === "REQUEST_BUDGET_EXCEEDED" ? "Reduce the request, adjust the budget, or choose another available model."
      : changeModel ? "Choose an available model and retry the original input."
      : code === "AUTH_REQUIRED"
      ? "Sign in to the Codex account and explicitly retry the queued input."
      : "Inspect the durable timeline and explicitly retry only if another native turn is safe."
  };
}

export function nativeTurnErrorTag(error: unknown): string | undefined {
  const info = objectRecord(error)?.["codexErrorInfo"], variant = objectRecord(info);
  const keys = variant === undefined ? [] : Object.keys(variant);
  return typeof info === "string" ? info : keys.length === 1 ? keys[0] : undefined;
}

function isCodexPolicyRejection(error: unknown): boolean {
  const record = objectRecord(error);
  return nativeTurnErrorTag(error) === "cyberPolicy" || record?.["codexErrorInfo"] === "misalignmentPolicyViolation"
    || isProviderRefusalError(record?.["message"]) || isProviderRefusalError(record?.["additionalDetails"]);
}

export function isCodexCapacityRejection(error: unknown): boolean {
  if (isCodexPolicyRejection(error)) return false;
  const record = objectRecord(error), tag = nativeTurnErrorTag(error);
  if (tag === "serverOverloaded" || tag === "server_overloaded") return true;
  if (!record || record["codexErrorInfo"] != null && tag !== "other" || typeof record["message"] !== "string") return false;
  const message = record["message"].trim();
  if (message.length > MAXIMUM_ERROR_CLASSIFY_CHARS) return false;
  if (LEGACY_CAPACITY_MESSAGE_RE.test(message) || STRUCTURED_SERVER_OVERLOADED_RE.test(message)) return true;
  const details = record["additionalDetails"];
  return typeof details === "string" && details.length <= MAXIMUM_ERROR_CLASSIFY_CHARS
    && STRUCTURED_SERVER_OVERLOADED_RE.test(details);
}

function isCodexStreamInterrupted(
  tag: string | undefined,
  status: number | undefined,
  record: Record<string, unknown> | undefined
): boolean {
  if (tag !== "responseStreamDisconnected" || status !== undefined) return false;
  const message = record?.["message"];
  return typeof message === "string"
    && message.length <= MAXIMUM_ERROR_CLASSIFY_CHARS
    && STREAM_INTERRUPTED_MESSAGE_RE.test(message);
}

function isCodexContextOverflow(
  tag: string | undefined,
  status: number | undefined,
  record: Record<string, unknown> | undefined
): boolean {
  const messages = [record?.["message"], record?.["additionalDetails"]]
    .filter((value): value is string => typeof value === "string" && value.length <= MAXIMUM_ERROR_CLASSIFY_CHARS);
  if (tag === "badRequest" || status === 400) return messages.some(value => CONTEXT_OVERFLOW_MESSAGE_RE.test(value));
  // The native API may report an HTTP invalid request as "other" and retain
  // only its JSON body. Require the exact provider error field in that case.
  if ((status !== undefined && status !== 413 && status !== 422)
    || (status === undefined && tag !== "other" && record?.["codexErrorInfo"] != null)) return false;
  return messages.some(value => {
    try {
      const error = objectRecord(objectRecord(JSON.parse(value))?.["error"]);
      return [error?.["code"], error?.["type"]].some(code => typeof code === "string" && CONTEXT_OVERFLOW_CODES.has(code));
    } catch { return false; }
  });
}

function isCodexStreamOverloaded(
  tag: string | undefined,
  networkTag: boolean,
  status: number | undefined,
  record: Record<string, unknown> | undefined
): boolean {
  if (!(networkTag || tag === "responseTooManyFailedAttempts") || (status !== undefined && status < 500)) {
    return false;
  }
  const message = record?.["message"];
  if (typeof message === "string" && /^\s*Reconnecting(?:\.{3}|…)\s*\d+\s*\/\s*\d+/iu.test(message)) {
    return false;
  }
  return [message, record?.["additionalDetails"]].some(
    (value) => typeof value === "string"
      && value.length <= MAXIMUM_ERROR_CLASSIFY_CHARS
      && STREAM_SERVER_OVERLOADED_RE.test(value)
  );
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

export type AcpTransientFaultKind = "entity_not_found" | "invalid_argument" | "model_catalog" | "executor_step";

export class RpcRemoteFault extends Error {
  readonly rpcCode: number;
  readonly requestMethod?: string;
  readonly archivedResumeThreadId: string | undefined;
  readonly accountTokenExpired: boolean;
  readonly acpAccountFailure?: AcpAccountFailure;
  readonly acpTransientFault?: AcpTransientFaultKind;
  readonly #acpLimitedModel?: string;
  /** Private routing scope. A resumed native session may still use the old model. */
  get acpLimitedModel(): string | undefined { return this.#acpLimitedModel; }

  constructor(rpcCode: number, archivedResumeThreadId?: string, accountTokenExpired = false, requestMethod?: string,
    acpAccountFailure?: AcpAccountFailure, readonly acpPromptRefused = false, acpTransientFault?: AcpTransientFaultKind,
    readonly acpMediaFailure?: "inline_limit" | "unreadable",
    readonly acpInputOverflow?: { readonly contextTokens: number; readonly contextWindow: number }, acpLimitedModel?: string) {
    super("The Codex app-server rejected the request.");
    this.name = "RpcRemoteFault";
    this.rpcCode = rpcCode;
    this.archivedResumeThreadId = archivedResumeThreadId;
    this.accountTokenExpired = accountTokenExpired;
    if (requestMethod !== undefined) this.requestMethod = requestMethod;
    if (acpAccountFailure !== undefined) this.acpAccountFailure = acpAccountFailure;
    if (acpLimitedModel !== undefined) this.#acpLimitedModel = acpLimitedModel;
    if (acpTransientFault !== undefined) this.acpTransientFault = acpTransientFault;
  }
}

export interface AcpAccountFailure {
  readonly kind: "usage-limit" | "auth-required" | "overloaded";
  readonly resetsAt?: number;
  readonly errorStatus?: 429;
}

/** Only explicit provider quota prefixes on prompt errors count as HTTP 429.
 * The native message and any other data stay at the transport boundary. */
function acpAccountFailure(method: string | undefined, code: number, message: unknown, data: unknown):
  { failure: AcpAccountFailure; model?: string } | undefined {
  if (!method || !["session/new", "session/load", "session/resume", "session/prompt"].includes(method)) return;
  const detail = objectRecord(objectRecord(objectRecord(data)?.["_meta"])?.["joko"]);
  const kind = detail?.["kind"];
  if (kind === "overloaded" || kind === "auth-required") return { failure: { kind } };
  if (code === -32000 && kind !== "usage-limit") return { failure: { kind: "auth-required" } };
  const quota = method === "session/prompt" && typeof message === "string"
    && /^(?:Internal error:\s*)?(?:Quota exceeded:\s*429\b|provider\.quota\s+HTTP 429\b)/iu.test(message);
  if (kind !== "usage-limit" && !quota) return;
  const resetsAt = kind === "usage-limit" ? detail?.["resetsAt"] : undefined;
  const model = kind === "usage-limit" ? detail?.["model"] : undefined;
  return {
    failure: { kind: "usage-limit", ...(quota && { errorStatus: 429 }),
      ...(typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 253402300799999 ? { resetsAt } : {}) },
    ...(typeof model === "string" && model.length > 0 && model.length <= 256 && model.trim() === model
      && !/[\u0000-\u001f\u007f]/u.test(model) && !containsRecognizedCredential(model) ? { model } : {})
  };
  return;
}

const ACP_TRANSIENT_NOT_FOUND_RE = /\bNOT_FOUND\s*\(code\s+404\):\s*Requested entity was not found\b/iu;
const ACP_TRANSIENT_INVALID_ARGUMENT_RE = /\bINVALID_ARGUMENT\s*\(code\s+400\):\s*Request contains an invalid argument\.?\s*$/iu;

function acpTransientPromptFault(requestMethod: string | undefined, message: unknown, data: unknown): AcpTransientFaultKind | undefined {
  if (requestMethod !== "session/prompt") return undefined;
  const candidates: string[] = [];
  let conflicting = false;
  const collect = (value: unknown, depth: number) => {
    if (depth > 4 || value == null) return;
    if (typeof value === "string") {
      if (value.length <= 16_384) candidates.push(value);
      return;
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (["status", "statusCode", "httpStatus", "errorStatus", "sdkError"].some(key => record[key] != null)
        || (record["reason"] != null && record["reason"] !== "acp-request-failed")
        || (typeof record["code"] === "number" && record["code"] >= 400 && record["code"] <= 599)) conflicting = true;
      for (const key of ["message", "detail", "details", "error", "data"]) collect(record[key], depth + 1);
    }
  };
  collect(message, 0);
  collect(data, 0);
  if (!conflicting && !candidates.some(text => /\b(?:invalid_request(?:_error)?|model_not_found|permission denied|unauthorized|forbidden|HTTP [45]\d\d)\b/iu.test(text))) {
    for (const text of candidates) {
      if (/\bunknown model key MODEL_PLACEHOLDER_M\d+:\s*model not found\b/u.test(text)) return "model_catalog";
      if (/\bagent executor error:\s*expected tool step at index \d+,\s*got CORTEX_STEP_TYPE_UNSPECIFIED\b/u.test(text)) return "executor_step";
    }
  }
  for (const text of candidates) {
    if (ACP_TRANSIENT_NOT_FOUND_RE.test(text) && !/\bmodel_not_found\b/iu.test(text)) return "entity_not_found";
    if (ACP_TRANSIENT_INVALID_ARGUMENT_RE.test(text) && !/\binvalid_request(?:_error)?\b/iu.test(text)) return "invalid_argument";
  }
  return undefined;
}

/** Retain only an exact protocol refusal; remote error text/data can contain secrets. */
export function remoteRpcFault(code: number, message: unknown, data: unknown, resumeThreadId?: string, requestMethod?: string): RpcRemoteFault {
  const archived = code === -32600 && data === undefined && resumeThreadId !== undefined
    && message === `session ${resumeThreadId} is archived. Run \`codex unarchive ${resumeThreadId}\` to unarchive it first.`;
  const expired = requestMethod === "account/rateLimits/read" && typeof message === "string" && message.length <= 16_384
    && /\b401\b/u.test(message) && /\btoken_expired\b/u.test(message) && !/token_revoked|token_invalidated|refresh_token_reused/u.test(message);
  const refused = requestMethod === "session/prompt" && (isProviderRefusalError(message) || isProviderRefusalError(data));
  const accountFailure = refused ? undefined : acpAccountFailure(requestMethod, code, message, data);
  const transientFault = refused || accountFailure || code === -32602 ? undefined : acpTransientPromptFault(requestMethod, message, data);
  // Match the native method, code and diagnostic at the transport boundary.
  // A quoted payload in error.data alone must never retire a healthy task.
  const detail = objectRecord(data);
  const promptFailure = requestMethod === "session/prompt" && code === -32603 && !refused && !accountFailure && !transientFault
    && typeof message === "string" && message.length <= 16_384
    && !/\b(?:quota|usage limit|rate limit|unauthorized|forbidden|permission denied|HTTP [45]\d\d)\b/iu.test(message)
    && (detail?.["reason"] == null || detail["reason"] === "acp-request-failed")
    && !detail?.["diagnosticOnly"] && !["status", "statusCode", "httpStatus", "errorStatus", "sdkError"].some(key => detail?.[key] != null);
  const mediaFailure = !promptFailure ? undefined
    : /\brequest inline media budget exceeded\b/iu.test(message) ? "inline_limit"
    : /^(?:agent executor error: )?(?:generating and executing: )?INVALID_ARGUMENT \(code 400\): Unable to process input: the file or media data is empty, corrupted, or malformed\.?$/iu.test(message)
      ? "unreadable" : undefined;
  return new RpcRemoteFault(code, archived ? resumeThreadId : undefined, expired, requestMethod,
    accountFailure?.failure, refused, transientFault, mediaFailure, promptFailure && !mediaFailure ? acpInputOverflow(message) : undefined,
    accountFailure?.model);
}

function acpInputOverflow(message: string): RpcRemoteFault["acpInputOverflow"] {
  const match = /^(?:agent executor error: )?(?:generating and executing: )?(?:upstream: )?(?:INVALID_ARGUMENT \(code 400\): )?(?:The )?input token count exceeds the maximum number of tokens allowed \(([1-9]\d*)\)(?:;\s*input token count:\s*([1-9]\d*))?\.?$/iu.exec(message.trim());
  if (!match) return;
  const contextWindow = Number(match[1]);
  const contextTokens = match[2] === undefined ? contextWindow : Number(match[2]);
  if (!Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(contextTokens)
    || match[2] !== undefined && contextTokens <= contextWindow) return;
  return { contextWindow, contextTokens };
}

export function isAmbiguousDispatchFailure(error: unknown): boolean {
  return error instanceof TransportFault && error.stateMayHaveChanged;
}
