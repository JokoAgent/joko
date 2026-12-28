import { isProviderLoopbackHost } from "@joko/contracts";
import { deriveProviderModelsUrl } from "./provider-model-discovery.js";

export type ProviderConnectionTestCode =
  | "ok"
  | "unauthorized"
  | "forbidden"
  | "quota_exceeded"
  | "rate_limited"
  | "model_not_found"
  | "invalid_request"
  | "overloaded"
  | "timeout"
  | "network_error"
  | "unsafe_endpoint"
  | "wire_incompatible"
  | "invalid_probe_response"
  | "probe_refused"
  | "probe_no_output"
  | "upstream_error"
  | "stale_probe"
  | "unknown";

export interface ProviderConnectionTestSpec {
  readonly baseUrl: string;
  readonly api?: string;
  readonly modelId?: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly requestPath?: string;
  readonly modelsEndpoint?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly requireGeneration?: boolean;
  readonly disableReasoning?: boolean;
}

export interface ProviderConnectionTestResult {
  readonly ok: boolean;
  readonly code: ProviderConnectionTestCode;
  readonly httpStatus: number;
  readonly latencyMs: number;
  readonly detail: string;
  readonly modelId: string;
  readonly retryAfterMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_DETAIL_CHARS = 512;
const BILLING_BODY_RE = /\b(?:insufficient_quota|billing[_ -]?error|credit(?:s| balance)?\s+(?:depleted|exhausted|too low)|insufficient[_ ](?:credit|balance)|account(?:\s+is)?\s+overdue)\b/iu;

function validateProbeUrl(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isProviderLoopbackHost(url.hostname)) return url;
  return undefined;
}

function joinEndpoint(base: URL, suffix: string, requestPath?: string): URL | undefined {
  if (requestPath !== undefined && requestPath.trim().length > 0) {
    try {
      const explicit = new URL(requestPath, base.origin);
      if (explicit.origin !== base.origin) return undefined;
      return explicit;
    } catch {
      return undefined;
    }
  }
  const normalizedPath = base.pathname.replace(/\/+$/u, "");
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  const fullPath = normalizedPath.endsWith(cleanSuffix)
    ? normalizedPath
    : `${normalizedPath}${cleanSuffix}`;
  const out = new URL(base.toString());
  out.hash = "";
  out.pathname = fullPath.startsWith("/") ? fullPath : `/${fullPath}`;
  return out;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/u.test(trimmed) ? Number(trimmed) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(24 * 60 * 60_000, Math.round(seconds * 1_000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - nowMs;
    if (delta > 0) return Math.min(24 * 60 * 60_000, delta);
  }
  return undefined;
}

function sanitizeDetail(raw: string, secrets: readonly string[]): string {
  let cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  for (const secret of secrets) {
    if (secret.length >= 4) {
      cleaned = cleaned.split(secret).join("[redacted]");
    }
  }
  cleaned = cleaned
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gu, "[redacted]");
  if (cleaned.length > MAX_DETAIL_CHARS) {
    cleaned = `${cleaned.slice(0, MAX_DETAIL_CHARS - 1)}…`;
  }
  return cleaned;
}

async function readBoundedErrorText(response: Response): Promise<string> {
  try {
    if (!response.body) return (await response.text()).slice(0, MAX_ERROR_BODY_BYTES);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < MAX_ERROR_BODY_BYTES) {
        const next = await reader.read();
        if (next.done) break;
        const remaining = MAX_ERROR_BODY_BYTES - total;
        const slice = next.value.byteLength > remaining ? next.value.subarray(0, remaining) : next.value;
        chunks.push(slice);
        total += slice.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  }
}

function extractErrorDetail(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const err = parsed["error"];
    if (typeof err === "string" && err.trim()) return err.trim();
    if (err && typeof err === "object" && !Array.isArray(err)) {
      const msg = (err as Record<string, unknown>)["message"];
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
    if (typeof parsed["message"] === "string" && parsed["message"].trim()) {
      return parsed["message"].trim();
    }
  } catch {
    // Plain-text error response
  }
  return trimmed;
}

const KEY_BILLING_CODES = new Set(["credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "organization_usage_limit_exceeded", "insufficient_quota"]);

/** This provider-specific code is meaningful only on the dispatch origin. */
export function isZhipuQuotaExceeded(status: number, endpoint: URL, body: unknown): boolean {
  return status === 429 && endpoint.origin === "https://open.bigmodel.cn"
    && object(body) && object(body.error) && (body.error.code === 1113 || body.error.code === "1113");
}

/** Only explicit fields on a 429 establish a billing hold for the original key. */
export function providerLimitKind(value: unknown): "rate" | "budget" | "billing" | undefined {
  if (!object(value)) return;
  const fields = value.error ?? value;
  if (!object(fields)) return;
  const { code, type } = fields;
  if (code === "rate_limit_exceeded" || type === "rate_limit_exceeded" || type === "rate_limit_error") return "rate";
  if (code === "budget_exceeded" || type === "budget_exceeded"
    || code === "insufficient_balance_error" || type === "insufficient_balance_error") return "budget";
  if ((typeof code === "string" && KEY_BILLING_CODES.has(code)) || type === "insufficient_quota") return "billing";
}

function classifyHttpFailure(status: number, bodyText: string, keyAccount = false): ProviderConnectionTestCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "model_not_found";
  if (status === 429) {
    try {
      const kind = providerLimitKind(JSON.parse(bodyText));
      if (kind) return kind === "rate" ? "rate_limited" : "quota_exceeded";
    } catch { /* No complete structured limit. */ }
    return !keyAccount && BILLING_BODY_RE.test(bodyText) ? "quota_exceeded" : "rate_limited";
  }
  if (status === 529) return "rate_limited";
  if (status === 402) return "quota_exceeded";
  if (status === 400 || status === 422) return BILLING_BODY_RE.test(bodyText) ? "quota_exceeded" : "invalid_request";
  if (status >= 500 && status <= 599) return "overloaded";
  return "unknown";
}

type ProbeFailure = Pick<ProviderConnectionTestResult, "code" | "detail">;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkGeneration(body: string): ProbeFailure | undefined {
  const invalid = { code: "invalid_probe_response", detail: "Invalid generation response." } as const;
  const refused = { code: "probe_refused", detail: "The provider refused the probe." } as const;
  let data: unknown;
  try { data = JSON.parse(body); } catch { return invalid; }
  if (!object(data) || !Array.isArray(data.output)) return invalid;
  if (data.status === "failed") return { code: "upstream_error", detail: "Generation failed." };
  if (data.error != null) return invalid;
  let text = false;
  for (const item of data.output) {
    if (!object(item)) return invalid;
    if (item.type !== "message" && item.content === undefined) continue;
    if (!Array.isArray(item.content)) return invalid;
    for (const part of item.content) {
      if (!object(part)) return invalid;
      if (part.type === "refusal") return refused;
      if (part.type === "output_text" && typeof part.text === "string" && part.text.trim()) text = true;
    }
  }
  if (data.status === "completed" && text) return;
  if (data.status === "incomplete" && object(data.incomplete_details)) {
    const reason = data.incomplete_details.reason;
    if (reason === "content_filter") return refused;
    const count = object(data.usage) && data.usage.output_tokens;
    if (reason === "max_output_tokens" && typeof count === "number" && Number.isSafeInteger(count) && count > 0) return;
  }
  if (!["completed", "incomplete", "queued", "in_progress", "cancelled"].includes(String(data.status))) return invalid;
  return { code: "probe_no_output", detail: "The probe produced no usable output." };
}

function checkChatPayload(payload: string, secrets: readonly string[]): ProbeFailure | undefined {
  if (payload === "[DONE]") return;
  let event: unknown;
  try { event = JSON.parse(payload); } catch {
    return { code: "wire_incompatible", detail: "Invalid Chat stream data." };
  }
  if (!object(event) || !object(event.error)) return;
  const error = event.error;
  const tag = [error.code, error.type, error.message].filter(value => typeof value === "string").join(" ");
  const code = BILLING_BODY_RE.test(tag) ? "quota_exceeded"
    : /invalid_api_key|authentication_error|unauthorized/iu.test(tag) ? "unauthorized"
    : /rate[_ -]?limit/iu.test(tag) ? "rate_limited"
    : /model_not_found/iu.test(tag) ? "model_not_found" : "upstream_error";
  return { code, detail: typeof error.message === "string" ? sanitizeDetail(error.message, secrets) : "Chat stream error." };
}

async function checkChatStream(response: Response, secrets: readonly string[]): Promise<ProbeFailure | undefined> {
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream" || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return { code: "wire_incompatible", detail: "Expected a Chat event stream." };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let remaining = MAX_ERROR_BODY_BYTES;
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.length;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload) return checkChatPayload(payload, secrets);
      }
    }
    return { code: "wire_incompatible", detail: "Missing Chat stream data." };
  } finally { await reader.cancel().catch(() => undefined); }
}

export async function testProviderEndpointConnection(
  spec: ProviderConnectionTestSpec,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
): Promise<ProviderConnectionTestResult> {
  const startedAt = now();
  const modelId = spec.modelId?.trim() ?? "";
  const base = validateProbeUrl(spec.baseUrl);
  if (base === undefined) {
    return {
      ok: false,
      code: "unsafe_endpoint",
      httpStatus: 0,
      latencyMs: Math.max(0, now() - startedAt),
      detail: "Provider endpoint must use HTTPS or loopback HTTP without embedded credentials.",
      modelId
    };
  }

  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  if (spec.apiKey) secrets.push(spec.apiKey);
  for (const [name, value] of Object.entries(spec.headers ?? {})) {
    headers[name] = value;
    if (/^(?:authorization|x-api-key|api-key|x-goog-api-key)$/iu.test(name)) {
      secrets.push(value);
    }
  }
  const hasHeader = (name: string): boolean =>
    Object.keys(headers).some(existing => existing.toLowerCase() === name.toLowerCase());

  const api = spec.api?.trim() || "openai-completions";
  let targetUrl: URL | undefined;
  let streamChat = false;
  let method: "GET" | "POST" = "POST";
  let body: string | undefined;

  if (modelId.length === 0) {
    method = "GET";
    const modelsRaw = spec.modelsEndpoint?.trim() || deriveProviderModelsUrl(base.toString(), api);
    targetUrl = validateProbeUrl(modelsRaw);
    if (targetUrl !== undefined && targetUrl.origin !== base.origin && spec.modelsEndpoint !== undefined) {
      targetUrl = undefined;
    }
    if (spec.apiKey && !hasHeader("authorization") && !hasHeader("x-api-key") && !hasHeader("x-goog-api-key")) {
      if (api === "anthropic-messages") headers["x-api-key"] = spec.apiKey;
      else if (api === "google-generative-ai") headers["x-goog-api-key"] = spec.apiKey;
      else headers["authorization"] = `Bearer ${spec.apiKey}`;
    }
    if (api === "anthropic-messages" && !hasHeader("anthropic-version")) {
      headers["anthropic-version"] = "2023-06-01";
    }
  } else if (api === "anthropic-messages") {
    targetUrl = joinEndpoint(base, "/messages", spec.requestPath);
    headers["content-type"] = "application/json";
    if (!hasHeader("anthropic-version")) headers["anthropic-version"] = "2023-06-01";
    if (spec.apiKey && !hasHeader("x-api-key") && !hasHeader("authorization")) {
      headers["x-api-key"] = spec.apiKey;
    }
    body = JSON.stringify({
      model: modelId,
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }]
    });
  } else if (api === "openai-responses") {
    targetUrl = joinEndpoint(base, "/responses", spec.requestPath);
    headers["content-type"] = "application/json";
    if (spec.apiKey && !hasHeader("authorization")) headers["authorization"] = `Bearer ${spec.apiKey}`;
    body = JSON.stringify({
      model: modelId,
      max_output_tokens: 16,
      stream: false,
      store: false,
      ...(spec.disableReasoning ? { reasoning: { effort: "none" } } : {}),
      input: "ping"
    });
  } else if (api === "google-generative-ai") {
    targetUrl = joinEndpoint(base, `/models/${encodeURIComponent(modelId)}:generateContent`, spec.requestPath);
    headers["content-type"] = "application/json";
    if (spec.apiKey && !hasHeader("x-goog-api-key") && !hasHeader("authorization")) {
      headers["x-goog-api-key"] = spec.apiKey;
    }
    body = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "ping" }] }],
      generationConfig: { maxOutputTokens: 1 }
    });
  } else {
    streamChat = true;
    targetUrl = joinEndpoint(base, "/chat/completions", spec.requestPath);
    headers["content-type"] = "application/json";
    if (spec.apiKey && !hasHeader("authorization")) headers["authorization"] = `Bearer ${spec.apiKey}`;
    body = JSON.stringify({
      model: modelId,
      max_tokens: 16,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "ping" }]
    });
  }

  if (targetUrl === undefined) {
    return {
      ok: false,
      code: "unsafe_endpoint",
      httpStatus: 0,
      latencyMs: Math.max(0, now() - startedAt),
      detail: "Resolved provider probe path is unsafe or crosses origins.",
      modelId
    };
  }

  const timeoutMs = spec.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  timer.unref?.();
  const signal = spec.signal
    ? AbortSignal.any([spec.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    const response = await fetchImpl(targetUrl.toString(), {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "error",
      signal
    });
    const latencyMs = Math.max(0, now() - startedAt);
    if (response.ok) {
      let failure: ProbeFailure | undefined;
      if (streamChat) failure = await checkChatStream(response, secrets);
      else if (spec.requireGeneration) failure = checkGeneration(await readBoundedErrorText(response));
      else await response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      if (failure) return { ok: false, ...failure, httpStatus: response.status, latencyMs, modelId };
      return {
        ok: true,
        code: "ok",
        httpStatus: response.status,
        latencyMs,
        detail: "",
        modelId
      };
    }
    const rawBody = await readBoundedErrorText(response);
    if (response.status === 429) {
      try {
        if (isZhipuQuotaExceeded(response.status, targetUrl, JSON.parse(rawBody))) {
          return { ok: false, code: "quota_exceeded", httpStatus: response.status, latencyMs, detail: "Zhipu 1113", modelId };
        }
      } catch { /* No complete structured quota code. */ }
    }
    const code = classifyHttpFailure(response.status, rawBody, spec.requireGeneration);
    const retryAfterMs = code === "rate_limited"
      ? parseRetryAfterMs(response.headers.get("retry-after"), now())
      : undefined;
    const detail = sanitizeDetail(extractErrorDetail(rawBody) || response.statusText || `HTTP ${response.status}`, secrets);
    return {
      ok: false,
      code,
      httpStatus: response.status,
      latencyMs,
      detail,
      modelId,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs })
    };
  } catch (error) {
    const latencyMs = Math.max(0, now() - startedAt);
    if (timeoutController.signal.aborted && !spec.signal?.aborted) {
      return {
        ok: false,
        code: "timeout",
        httpStatus: 0,
        latencyMs,
        detail: `Connection timed out after ${timeoutMs}ms.`,
        modelId
      };
    }
    return {
      ok: false,
      code: "network_error",
      httpStatus: 0,
      latencyMs,
      detail: sanitizeDetail(error instanceof Error ? error.message : "Network request failed.", secrets),
      modelId
    };
  } finally {
    clearTimeout(timer);
  }
}
