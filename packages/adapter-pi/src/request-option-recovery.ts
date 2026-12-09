import { join } from "node:path";
import { atomicWriteFile } from "./config.js";
import { managedRuntimeFactorySource } from "./managed-runtime-factory-source.js";
import { isUnsupportedCacheOptionError } from "./request-option-compatibility.js";

export async function provisionManagedRequestOptionRecovery(agentHome: string): Promise<string> {
  const root = join(agentHome, "managed");
  await atomicWriteFile(join(root, "joko-managed-cache-option-error.mjs"),
    managedRuntimeFactorySource("isUnsupportedCacheOptionError", isUnsupportedCacheOptionError));
  const path = join(root, "joko-managed-request-option-recovery.ts");
  await atomicWriteFile(path, MANAGED_REQUEST_OPTION_RECOVERY_SOURCE);
  return path;
}

/** Private control requests carry digests and leases, never URLs, bodies or credentials. */
export const MANAGED_REQUEST_OPTION_RECOVERY_SOURCE = String.raw`import { createHash, randomUUID } from "node:crypto";
import { isUnsupportedCacheOptionError } from "./joko-managed-cache-option-error.mjs";

type Model = { api?: string; provider?: string; id?: string; baseUrl?: string };
type Context = { model?: Model; hasUI: boolean; ui: { input(title: string, placeholder: string): Promise<string | undefined> } };
type RequestState = { model: Model; context: Context; epoch: number };
type StrictTrial = { routeKey: string; fingerprint: string; epoch: number };
type InstalledState = {
  originalFetch: typeof globalThis.fetch;
  requests: Map<string, RequestState>;
  mixedStrictRoutes: Set<string>;
  turnRecovered: boolean;
  strictTrial?: StrictTrial;
  epoch: number;
};
const INSTALLED = Symbol.for("joko.request-option-recovery.fetch.v1");
const MARKER = "x-joko-cache-compatibility-request";
const PREFIX = "joko:cache-compatibility/v1/";
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_MIXED_STRICT_ROUTES = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function route(model: Model) {
  if (model.api !== "openai-completions" || !model.provider || !model.id || !model.baseUrl) return undefined;
  try {
    const url = new URL(model.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return undefined;
    url.hash = "";
    return { providerId: model.provider, wireModelId: model.id,
      routeKey: createHash("sha256").update(JSON.stringify(["pi-cache-v1", model.api, url.href])).digest("hex") };
  } catch { return undefined; }
}

function mixedStrictIdentity(receipt: NonNullable<ReturnType<typeof route>>, headers: Headers): string {
  const auth = createHash("sha256").update(JSON.stringify([
    headers.get("authorization") ?? "",
    headers.get("api-key") ?? "",
    headers.get("x-api-key") ?? ""
  ])).digest("hex");
  return JSON.stringify([receipt.providerId, receipt.wireModelId, receipt.routeKey, auth]);
}

function payloadFingerprint(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(payload, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]))
      : value)).digest("hex");
}

function hasMixedStrictTools(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.tools)
    && payload.tools.some(tool => isRecord(tool) && tool.type === "function" && isRecord(tool.function) && tool.function.strict === true)
    && payload.tools.some(tool => isRecord(tool) && tool.type === "function" && (!isRecord(tool.function) || tool.function.strict !== true));
}

function isMixedStrictToolError(message: string): boolean {
  if (typeof message !== "string" || message.length === 0 || message.length > MAX_ERROR_BYTES) return false;
  const status = /^\s*(\d{3})\s*:/.exec(message)
    ?? /^\s*[^\r\n{]*?\bAPI error\s*\(?(\d{3})\)?\s*:/i.exec(message);
  if (status && status[1] !== "400") return false;
  const jsonStart = message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const data: unknown = JSON.parse(message.slice(jsonStart));
      if (!isRecord(data)) return false;
      const error = isRecord(data.error) ? data.error : data;
      return (error.param == null || error.param === "" || error.param === "tools")
        && (error.type === undefined || error.type === "invalid_request_error")
        && error.message === "Cannot use strict tool with non-strict tool in the same request";
    } catch { return false; }
  }
  return /^\s*(?:\d{3}\s*:\s*)?Cannot use strict tool with non-strict tool in the same request\s*$/.test(message);
}

function exactRequest(request: Request, model: Model): boolean {
  if (request.method !== "POST" || !model.baseUrl
    || !(request.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return false;
  try {
    const base = model.baseUrl;
    const expected = new URL(base + (base.endsWith("/") ? "chat/completions" : "/chat/completions"));
    const actual = new URL(request.url);
    expected.hash = actual.hash = "";
    // Match the installed SDK's URL construction, including query routing.
    expected.searchParams.sort(); actual.searchParams.sort();
    return expected.href === actual.href;
  } catch { return false; }
}

async function privateRequest(context: Context, value: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!context.hasUI) return {};
  try {
    const encoded = Buffer.from(JSON.stringify({ version: 1, ...value }), "utf8").toString("base64url");
    if (encoded.length > 4 * 1024) return {};
    const response = await context.ui.input(PREFIX + encoded, "");
    const result: unknown = JSON.parse(response ?? "{}");
    return isRecord(result) ? result : {};
  } catch { return {}; }
}

function withAdjustedPayload(
  request: Request,
  payload: Record<string, unknown>,
  options: { readonly stripCache: boolean; readonly stripStrict: boolean }
): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const next: Record<string, unknown> = { ...payload };
  if (options.stripCache) {
    delete next.prompt_cache_key;
    delete next.prompt_cache_retention;
  }
  if (options.stripStrict && hasMixedStrictTools(next)) {
    next.tools = (next.tools as unknown[]).map(tool => {
      if (!isRecord(tool) || tool.type !== "function" || !isRecord(tool.function) || !Object.hasOwn(tool.function, "strict")) return tool;
      const { strict: _strict, ...definition } = tool.function;
      return { ...tool, function: definition };
    });
  }
  return new Request(request, { headers, body: JSON.stringify(next) });
}

function observeConfirmedResponse(
  response: Response,
  signal: AbortSignal,
  onConfirmed: () => void
): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const isEventStream = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
  const decoder = isEventStream ? new TextDecoder() : undefined;
  let sseTail = "";
  let sawBytes = false;
  let sawSseError = false;
  const inspectSse = (text: string) => {
    const frames = text.split(/\r?\n\r?\n/);
    sseTail = frames.pop() ?? "";
    for (const frame of frames) {
      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isRecord(parsed) && parsed.error != null) sawSseError = true;
        } catch {}
      }
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const part = await reader.read();
      if (part.done) {
        if (decoder) inspectSse(sseTail + decoder.decode() + "\n\n");
        if (sawBytes && !signal.aborted && !sawSseError) onConfirmed();
        controller.close();
        return;
      }
      if (part.value.byteLength > 0) sawBytes = true;
      if (decoder) inspectSse(sseTail + decoder.decode(part.value, { stream: true }));
      controller.enqueue(part.value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    }
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

async function errorText(response: Response, signal: AbortSignal): Promise<string | undefined> {
  if (Number(response.headers.get("content-length")) > MAX_ERROR_BYTES) return undefined;
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let size = 0, result = "";
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) return result + decoder.decode();
      size += part.value.byteLength;
      if (size > MAX_ERROR_BYTES) { void reader.cancel().catch(() => undefined); return undefined; }
      result += decoder.decode(part.value, { stream: true });
    }
  } finally { signal.removeEventListener("abort", abort); reader.releaseLock(); }
}

export default function install(pi: { on(event: string, handler: (...args: any[]) => unknown): void }): void {
  const global = globalThis as typeof globalThis & { [INSTALLED]?: InstalledState };
  if (typeof globalThis.fetch !== "function"
    || process.env.JOKO_PI_REQUEST_OPTION_RECOVERY !== "1") return;
  const existing = global[INSTALLED];
  const installed: InstalledState = existing ?? {
    originalFetch: globalThis.fetch.bind(globalThis),
    requests: new Map<string, RequestState>(),
    mixedStrictRoutes: new Set<string>(),
    turnRecovered: false,
    epoch: 0
  };
  global[INSTALLED] = installed;
  const { originalFetch, requests } = installed;
  const rememberMixedStrictRoute = (routeKey: string) => {
    if (installed.mixedStrictRoutes.size >= MAX_MIXED_STRICT_ROUTES && !installed.mixedStrictRoutes.has(routeKey)) {
      installed.mixedStrictRoutes.delete(installed.mixedStrictRoutes.values().next().value!);
    }
    installed.mixedStrictRoutes.add(routeKey);
  };
  // Native model/configuration reloads initialize a fresh extension runner.
  // Rebind its handlers while retaining the one installed transport wrapper.
  installed.epoch++;
  installed.turnRecovered = false;
  installed.strictTrial = undefined;
  requests.clear();
  for (const event of ["model_select", "session_switch", "before_agent_start"]) {
    pi.on(event, () => {
      installed.epoch++;
      installed.turnRecovered = false;
      installed.strictTrial = undefined;
      requests.clear();
    });
  }
  pi.on("agent_end", () => {
    installed.turnRecovered = false;
    installed.strictTrial = undefined;
  });
  pi.on("message_end", (event: { message?: unknown }) => {
    const trial = installed.strictTrial;
    if (!trial || trial.epoch !== installed.epoch || !isRecord(event?.message)) return;
    if (event.message.role === "assistant" && (event.message.stopReason === "stop" || event.message.stopReason === "toolUse")) {
      rememberMixedStrictRoute(trial.routeKey);
      installed.strictTrial = undefined;
    }
  });
  pi.on("before_provider_headers", (event: { headers: Record<string, string | null> }, context: Context) => {
    if (!context.model || !route(context.model)) return;
    const token = randomUUID();
    requests.set(token, { model: { ...context.model }, context, epoch: installed.epoch });
    if (requests.size > 64) requests.delete(requests.keys().next().value!);
    event.headers[MARKER] = token;
  });
  if (existing) return;

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const suppliedHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    const token = new Headers(suppliedHeaders).get(MARKER);
    if (!token) return originalFetch(input, init);
    let request: Request;
    try { request = new Request(input, init); } catch { return originalFetch(input, init); }
    const suppliedSignal = init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
    const signal = suppliedSignal ?? request.signal;
    // Undici's intermediate Request controllers can be collected during a
    // pending response. Keep the wire request tied directly to the caller.
    const fetchRequest = (next: Request) => originalFetch(next, { signal });
    const state = requests.get(token);
    const headers = new Headers(request.headers);
    headers.delete(MARKER);
    request = new Request(request, { headers });
    if (!state || state.epoch !== installed.epoch || !exactRequest(request, state.model)) return fetchRequest(request);
    signal.throwIfAborted();
    let payload: unknown;
    try { payload = await request.clone().json(); } catch { return fetchRequest(request); }
    if (!isRecord(payload) || payload.model !== state.model.id) return fetchRequest(request);
    const receipt = route(state.model);
    if (!receipt) return fetchRequest(request);
    const hasCacheOptions = Object.hasOwn(payload, "prompt_cache_key") || Object.hasOwn(payload, "prompt_cache_retention");
    const hasMixedStrict = hasMixedStrictTools(payload);
    const strictRouteKey = mixedStrictIdentity(receipt, request.headers);
    const fingerprint = hasMixedStrict ? payloadFingerprint(payload) : "";
    const activeStrictTrial = hasMixedStrict
      && installed.strictTrial?.epoch === state.epoch
      && installed.strictTrial.routeKey === strictRouteKey
      && installed.strictTrial.fingerprint === fingerprint;
    const strictApplied = hasMixedStrict && (installed.mixedStrictRoutes.has(strictRouteKey) || activeStrictTrial);
    const prepared = await privateRequest(state.context, { action: "prepare", route: receipt, hasCacheOptions });
    signal.throwIfAborted();
    if (state.epoch !== installed.epoch || prepared.current !== true) throw new DOMException("Provider request ownership changed", "AbortError");
    const stripCache = prepared.applied === true;
    const initialRequest = stripCache || strictApplied
      ? withAdjustedPayload(request, payload, { stripCache, stripStrict: strictApplied })
      : request;
    const first = await fetchRequest(initialRequest);
    if (activeStrictTrial && first.ok) {
      return observeConfirmedResponse(first, signal, () => {
        if (state.epoch === installed.epoch) {
          rememberMixedStrictRoute(strictRouteKey);
          if (installed.strictTrial?.routeKey === strictRouteKey) installed.strictTrial = undefined;
        }
      });
    }
    const canRecoverCache = !stripCache && hasCacheOptions && typeof prepared.lease === "string";
    const canRecoverStrict = !strictApplied && hasMixedStrict;
    // A rule already applied to this wire request never authorizes another replay.
    if (first.status !== 400 || installed.turnRecovered || (!canRecoverCache && !canRecoverStrict)) return first;
    signal.throwIfAborted();
    let text: string | undefined;
    try { text = await errorText(first, signal); } catch {
      signal.throwIfAborted(); return first;
    }
    if (text === undefined) return first;
    if (canRecoverStrict && isMixedStrictToolError(text)) {
      const stillCurrent = await privateRequest(state.context, { action: "prepare", route: receipt, hasCacheOptions: false });
      signal.throwIfAborted();
      if (state.epoch !== installed.epoch || stillCurrent.current !== true) return first;
      installed.turnRecovered = true;
      installed.strictTrial = { routeKey: strictRouteKey, fingerprint, epoch: state.epoch };
      void first.body?.cancel().catch(() => undefined);
      const retried = await fetchRequest(withAdjustedPayload(request, payload, {
        stripCache: stripCache || stillCurrent.applied === true,
        stripStrict: true
      }));
      if (!retried.ok) {
        if (installed.strictTrial?.routeKey === strictRouteKey) installed.strictTrial = undefined;
        return retried;
      }
      return observeConfirmedResponse(retried, signal, () => {
        if (state.epoch === installed.epoch) {
          rememberMixedStrictRoute(strictRouteKey);
          if (installed.strictTrial?.routeKey === strictRouteKey) installed.strictTrial = undefined;
        }
      });
    }
    if (!canRecoverCache || !isUnsupportedCacheOptionError(text)) return first;
    const learned = await privateRequest(state.context, { action: "learn", lease: prepared.lease });
    signal.throwIfAborted();
    if (state.epoch !== installed.epoch || learned.replay !== true || learned.applied !== true) return first;
    installed.turnRecovered = true;
    void first.body?.cancel().catch(() => undefined);
    // Reuse the exact accepted HTTP body and signal. No second native user turn.
    return fetchRequest(withAdjustedPayload(request, payload, { stripCache: true, stripStrict: strictApplied }));
  };
}
`;
