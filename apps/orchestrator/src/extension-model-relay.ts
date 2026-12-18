import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { ManagedProviderRouteOwner, NativeUsageRequest, UsageSnapshot } from "@joko/core";
import type { ProviderCatalogManager, ProviderInferenceRoute } from "./credential-manager.js";
import type { EngineModelRoute } from "./extension-engine-model.js";
import { forwardEngineModelResponse } from "./extension-model-response.js";

const MAX_BODY = 32 * 1024 * 1024;
const RETRY_AFTER_MS = [250, 750];
const TRANSIENT = new Set([502, 503, 504, 529]);
const unavailable = () => new Error("The original plugin model permission is unavailable.");

export interface EngineModelProcess {
  readonly environment: Readonly<Record<string, string>>;
  readonly begin: (signal: AbortSignal, assertDispatched: () => void) => () => UsageSnapshot | undefined;
  readonly close: () => void;
}

export interface EngineModelGrant {
  readonly owner: ManagedProviderRouteOwner;
  readonly model: EngineModelRoute;
  readonly assertCurrent: () => void;
}

interface Turn {
  readonly route: ProviderInferenceRoute;
  readonly limit?: number;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly release: () => void;
  readonly requests: NativeUsageRequest[];
}

function authenticate(request: IncomingMessage, token: string): boolean {
  const values = request.headersDistinct;
  const bearer = values["authorization"] ?? [], keys = values["x-api-key"] ?? [];
  const exact = (value: string, expected: string) => {
    const bytes = Buffer.from(value), compare = Buffer.from(expected);
    return bytes.length === compare.length && timingSafeEqual(bytes, compare);
  };
  return bearer.length <= 1 && keys.length <= 1 && bearer.length + keys.length > 0
    && bearer.every(value => exact(value, "Bearer " + token)) && keys.every(value => exact(value, token));
}

function fail(response: ServerResponse, status: number) {
  if (response.destroyed) return;
  if (response.headersSent) { response.destroy(); return; }
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error"
    : status === 429 ? "rate_limit_error" : status === 529 || status === 503 ? "overloaded_error"
      : status === 413 ? "request_too_large" : status < 500 ? "invalid_request_error" : "api_error";
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ type: "error", error: { type, message: "The local model request could not be completed." } }));
}

function beforeConnect(error: unknown): boolean {
  const failure = (error instanceof Error && error.cause || error) as { code?: string; syscall?: string } | undefined;
  return failure?.code === "UND_ERR_CONNECT_TIMEOUT" || failure?.code === "ECONNREFUSED" && failure.syscall === "connect";
}

function usage(requests: NativeUsageRequest[]): UsageSnapshot | undefined {
  if (!requests.length) return undefined;
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: 0 };
  for (const request of requests) {
    totals.inputTokens += request.inputTokens;
    totals.outputTokens += request.outputTokens;
    totals.cacheReadTokens += request.cacheReadTokens;
    totals.cacheWriteTokens += request.cacheWriteTokens;
    totals.totalTokens += request.totalTokens;
  }
  if (!Number.isSafeInteger(totals.totalTokens)) return undefined;
  const modelId = requests[0]!.modelId;
  return { ...totals, nativeAccounting: { sourceId: "acp-model:" + requests[0]!.requestId, tokensComplete: true,
    costComplete: false, costEstimated: false, requests,
    models: [{ ...totals, modelId, tokensComplete: true, costComplete: false }] } };
}

/** The process owns the short-lived loopback token. Only a dispatched local
 * prompt can open the selected provider under the original task's identity. */
export function createEngineModelRelay(options: EngineModelGrant & {
  readonly url: URL;
  readonly providers: ProviderCatalogManager;
  readonly assertOwner: (owner: ManagedProviderRouteOwner) => void;
  readonly fetch: typeof fetch;
  readonly remove: () => void;
}): EngineModelProcess & { handle(request: IncomingMessage, response: ServerResponse): Promise<void> } {
  const { url, providers } = options;
  const owner = { ...options.owner };
  const { backendId, providerId, modelId, generationId } = options.model;
  const sessionId = owner.sessionId;
  const token = randomBytes(32).toString("base64url");
  let active: Turn | undefined;
  let closed = false, pending = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    active?.release();
    options.remove();
  };
  const deadline = setTimeout(close, 24 * 60 * 60_000).unref();
  const check = () => {
    if (closed) throw unavailable();
    options.assertCurrent();
    options.assertOwner(owner);
    if (providers.describeInferenceRoute(backendId, providerId, modelId, { sessionId })?.generationId !== generationId) throw unavailable();
  };
  return {
    environment: Object.freeze({ JOKO_ACP_MODEL_URL: url.href, JOKO_ACP_MODEL_ID: modelId, JOKO_ACP_MODEL_TOKEN: token }),
    close,
    begin(signal, assertDispatched) {
      signal.throwIfAborted();
      if (active) throw unavailable();
      check();
      const model = providers.resolveSessionModel(backendId, providerId, modelId, { sessionId });
      const route = providers.resolveInferenceRoute(backendId, providerId, modelId, { sessionId, pinSessionInterface: true });
      if (!model || route?.generationId !== generationId || route.api !== "anthropic-messages"
        || route.modelId !== modelId || route.providerId !== providerId || route.backendId !== backendId) throw unavailable();
      const limit = model.maxTokens || undefined;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw unavailable();
      const credentials = providers.captureInferenceCredentialAuthority(route);
      const controller = new AbortController();
      const release = () => {
        if (active !== turn) return;
        active = undefined;
        clearInterval(watch);
        signal.removeEventListener("abort", release);
        controller.abort();
      };
      const turn: Turn = { route, limit, signal: controller.signal, requests: [], release, assertCurrent() {
        if (active !== turn || signal.aborted) throw unavailable();
        check();
        credentials();
        assertDispatched();
      } };
      active = turn;
      signal.addEventListener("abort", release, { once: true });
      const watch = setInterval(() => {
        try { turn.assertCurrent(); }
        catch { release(); }
      }, 250).unref();
      return () => { release(); return usage(turn.requests); };
    },
    async handle(request, response) {
      if (!authenticate(request, token)) return fail(response, 401);
      const turn = active;
      if (!turn || request.method !== "POST" || request.headers.host !== url.host || request.headersDistinct["host"]?.length !== 1
        || request.headers.origin !== undefined || request.headers.upgrade !== undefined) return fail(response, 403);
      if (request.headers["content-encoding"] !== undefined || request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        return fail(response, 400);
      }
      if (pending >= 8) return fail(response, 529);
      pending++;
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timer = setTimeout(abort, 10 * 60_000).unref();
      const signal = AbortSignal.any([controller.signal, turn.signal]);
      const assertCurrent = () => { signal.throwIfAborted(); turn.assertCurrent(); };
      request.once("aborted", abort);
      response.once("close", abort);
      try {
        assertCurrent();
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          signal.throwIfAborted();
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > MAX_BODY) return fail(response, 413);
          chunks.push(bytes);
        }
        let payload: Record<string, unknown>;
        try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { return fail(response, 400); }
        const requested = payload?.["max_tokens"];
        if (!Array.isArray(payload?.["messages"]) || typeof requested !== "number" || !Number.isSafeInteger(requested) || requested < 1) {
          return fail(response, 400);
        }
        const body = JSON.stringify({ ...payload, model: modelId, max_tokens: Math.min(requested, turn.limit ?? requested) });
        if (Buffer.byteLength(body) > MAX_BODY) return fail(response, 413);
        const { route } = turn;
        const base = new URL(route.baseUrl.endsWith("/") ? route.baseUrl : route.baseUrl + "/");
        const endpoint = route.requestPath === undefined ? new URL(base.pathname.endsWith("/v1/") ? "messages" : "v1/messages", base)
          : new URL(route.requestPath, base.origin);
        if (endpoint.origin !== base.origin || endpoint.username || endpoint.password) throw unavailable();
        if (request.url?.endsWith("?beta=true")) endpoint.searchParams.set("beta", "true");
        const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", "anthropic-version": "2023-06-01" });
        for (const name of ["anthropic-version", "anthropic-beta"]) {
          const value = request.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        for (const [name, value] of Object.entries(route.headers)) headers.set(name, value);
        if (route.authorization) headers.set("authorization", route.authorization);
        const requestedAt = Date.now();
        for (let attempt = 0; ; attempt++) {
          assertCurrent();
          const wait = RETRY_AFTER_MS[attempt];
          let upstream: Response;
          try { upstream = await options.fetch(endpoint, { method: "POST", headers, body, signal, redirect: "manual" }); }
          catch (error) {
            if (wait === undefined || !beforeConnect(error)) throw error;
            await delay(wait, undefined, { signal });
            continue;
          }
          assertCurrent();
          if (!upstream.ok) {
            void upstream.body?.cancel().catch(() => undefined);
            const retry = upstream.headers.get("retry-after");
            if (retry && (/^\d{1,8}$/u.test(retry) || /^[\w, :\-]{20,40}GMT$/u.test(retry) && Number.isFinite(Date.parse(retry)))) {
              response.setHeader("retry-after", retry);
            } else if (wait !== undefined && TRANSIENT.has(upstream.status)) {
              await delay(wait, undefined, { signal });
              continue;
            }
            return fail(response, upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502);
          }
          await forwardEngineModelResponse({ upstream, route, response, signal, assertCurrent, account: tokens => {
            turn.requests.push({ ...tokens, requestId: randomUUID(), modelId, requestedAt, fastMode: false });
          } });
          return;
        }
      } catch {
        fail(response, turn.signal.aborted ? 403 : 502);
      } finally {
        pending--;
        clearTimeout(timer);
        request.off("aborted", abort);
        response.off("close", abort);
        abort();
      }
    }
  };
}
