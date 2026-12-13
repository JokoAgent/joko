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

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "::1"
    || normalized === "[::1]";
}

function validateProbeUrl(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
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

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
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

function classifyHttpFailure(status: number, bodyText: string): ProviderConnectionTestCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "model_not_found";
  if (status === 429) return BILLING_BODY_RE.test(bodyText) ? "quota_exceeded" : "rate_limited";
  if (status === 402) return "quota_exceeded";
  if (status === 400 || status === 422) return BILLING_BODY_RE.test(bodyText) ? "quota_exceeded" : "invalid_request";
  if (status >= 500 && status <= 599) return "overloaded";
  return "unknown";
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
    targetUrl = joinEndpoint(base, "/chat/completions", spec.requestPath);
    headers["content-type"] = "application/json";
    if (spec.apiKey && !hasHeader("authorization")) headers["authorization"] = `Bearer ${spec.apiKey}`;
    body = JSON.stringify({
      model: modelId,
      max_tokens: 1,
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
      await response.body?.cancel().catch(() => undefined);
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
    const code = classifyHttpFailure(response.status, rawBody);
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
