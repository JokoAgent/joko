import { randomUUID } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import { MAXIMUM_AUDIO_BYTES, normalizeRecognitionContext, validateAudioChunk, type AsrEvent, type AsrProvider, type AsrRecognitionContext,
  type AsrStartRequest, type AudioChunk } from "@joko/voice-input";
import { audioFrame, configurationFrame, MAXIMUM_MESSAGE_BYTES, serverMessage, type ServerMessage } from "./protocol.js";

const PCM_BYTES_PER_MS = 32;
const PACKET_MS = 200;
const PACKET_BYTES = PACKET_MS * PCM_BYTES_PER_MS;
const INITIAL_CAPTURE_BYTES = 32 * 1024;
const MAXIMUM_SOCKET_BYTES = 4 * 1024 * 1024;
const RESOURCES = new Set(["volc.bigasr.sauc.duration", "volc.bigasr.sauc.concurrent", "volc.seedasr.sauc.duration", "volc.seedasr.sauc.concurrent"]);
const MODE_PATHS = { asyncTwoPass: "/api/v3/sauc/bigmodel_async", bidirectional: "/api/v3/sauc/bigmodel",
  streamInput: "/api/v3/sauc/bigmodel_nostream" } as const;

export type SaucTranscriptionMode = keyof typeof MODE_PATHS;
export type SaucAuthentication = { readonly type: "apiKey"; readonly apiKey: string }
  | { readonly type: "accessToken"; readonly appId: string; readonly accessToken: string };
export interface SaucCorpusConfiguration {
  readonly boostingTableName?: string;
  readonly boostingTableId?: string;
  readonly correctTableName?: string;
  readonly correctTableId?: string;
}
export const SAUC_SUPPORTED_LOCALES = ["zh-CN", "en-US", "ja-JP", "id-ID", "es-MX", "pt-BR", "de-DE", "fr-FR", "ko-KR",
  "fil-PH", "ms-MY", "th-TH", "ar-SA", "it-IT", "bn-BD", "el-GR", "nl-NL", "ru-RU", "tr-TR", "vi-VN", "pl-PL",
  "ro-RO", "ne-NP", "uk-UA", "yue-CN"] as const;
export type SaucSupportedLocale = typeof SAUC_SUPPORTED_LOCALES[number];

export interface SaucTranscriptionConfiguration {
  readonly endpoint: string;
  readonly resourceId: string;
  readonly mode: SaucTranscriptionMode;
  readonly corpus?: SaucCorpusConfiguration;
}
export interface SaucTranscriptionRoute extends SaucTranscriptionConfiguration {
  readonly authentication: SaucAuthentication;
  readonly recognitionContext?: AsrRecognitionContext;
  readonly isCurrent?: () => boolean;
  readonly connectTimeoutMs?: number;
  readonly flushTimeoutMs?: number;
}
type FailureCode = "authentication" | "quota" | "network" | "timeout" | "route" | "protocol" | "stopped";
export class SaucTranscriptionError extends Error {
  constructor(readonly code: FailureCode) {
    super(`Realtime transcription failed (${code}).`);
    this.name = "SaucTranscriptionError";
  }
}
export type SaucTranscriptionProbeResult = { readonly ok: true } | {
  readonly ok: false;
  readonly reason: "authenticationFailed" | "timeout" | "network" | "routeUnavailable" | "serviceError";
};
type Waiter = { check: () => boolean; finish: (error?: SaucTranscriptionError) => void };

/** Owns one ephemeral capture and the native SAUC v1 binary WebSocket protocol. */
export class SaucTranscriptionProvider implements AsrProvider {
  readonly #route: SaucTranscriptionConfiguration & { readonly connectTimeoutMs: number; readonly flushTimeoutMs: number };
  readonly #isRouteCurrent: () => boolean;
  #authentication: SaucAuthentication | undefined;
  #recognitionContext: AsrRecognitionContext | undefined;
  #locale: SaucSupportedLocale | undefined;
  readonly #listeners = new Set<(event: AsrEvent) => void>();
  readonly #waiters = new Set<Waiter>();
  #capture: Buffer | undefined;
  #captureBytes = 0;
  #totals = { bytes: 0, durationMs: 0 };
  #state: "idle" | "starting" | "ready" | "disconnected" | "finished" | "failed" | "stopped" = "idle";
  #socket: WebSocket | undefined;
  #generation = 0;
  #sequence = 1;
  #sentBytes = 0;
  #recoveryTarget = 0;
  #stable = "";
  #text = "";
  #publishedText = "";
  #connectReject: ((error: SaucTranscriptionError) => void) | undefined;
  #pumpTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #pongTimer: ReturnType<typeof setTimeout> | undefined;
  #flushing = false;
  #lastSent = false;
  #flushTask: Promise<void> | undefined;
  #recoveryTask: Promise<void> | undefined;
  #recoveries = 0;

  constructor(route: SaucTranscriptionRoute) {
    const { authentication, recognitionContext, isCurrent, ...configuration } = validateSaucTranscriptionRoute(route);
    this.#authentication = authentication;
    this.#recognitionContext = recognitionContext;
    this.#isRouteCurrent = isCurrent ?? (() => true);
    this.#route = configuration;
  }

  start(request: AsrStartRequest): Promise<void> {
    if (this.#state !== "idle" || request.mimeType !== "audio/pcm") return Promise.reject(new SaucTranscriptionError("protocol"));
    if (!this.#ensureCurrent()) return Promise.reject(new SaucTranscriptionError("stopped"));
    if (this.#route.mode === "streamInput") {
      try { this.#locale = validateSaucLocale(request.locale); }
      catch { return Promise.reject(new SaucTranscriptionError("protocol")); }
    }
    return this.#connect();
  }

  appendAudio(chunk: AudioChunk): void {
    if (!this.#ensureCurrent()) return;
    if (this.#flushing || !["starting", "ready", "disconnected"].includes(this.#state)) return;
    try {
      const totals = validateAudioChunk(chunk, this.#totals);
      if (chunk.data.byteLength % 2 !== 0 || Math.abs(chunk.data.byteLength / PCM_BYTES_PER_MS - chunk.durationMs) > 1) {
        throw new SaucTranscriptionError("protocol");
      }
      // A single private owner serves capture, pending send, and full recovery.
      // The view aliases the caller only during this synchronous copy.
      const previous = this.#capture;
      if (previous === undefined || previous.byteLength < totals.bytes) {
        const capacity = Math.min(MAXIMUM_AUDIO_BYTES, Math.max(totals.bytes, INITIAL_CAPTURE_BYTES, (previous?.byteLength ?? 0) * 2));
        const next = Buffer.alloc(capacity);
        previous?.copy(next, 0, 0, this.#captureBytes);
        previous?.fill(0, 0, this.#captureBytes);
        this.#capture = next;
      }
      this.#capture!.set(new Uint8Array(chunk.data), this.#captureBytes);
      this.#captureBytes = totals.bytes;
      this.#totals = totals;
      this.#pump();
    } catch { this.#fail("protocol"); }
  }

  flushAudio(): Promise<void> {
    if (this.#flushTask !== undefined) return this.#flushTask;
    this.#flushing = true;
    this.#flushTask = this.#flush();
    return this.#flushTask;
  }

  async #flush(): Promise<void> {
    await this.#recoveryTask;
    if (!this.#ensureCurrent()) throw new SaucTranscriptionError("stopped");
    if (this.#state !== "ready") throw new SaucTranscriptionError("network");
    // No audio was captured, so there is no remote recognition to finalize.
    if (this.#totals.bytes === 0) return;
    const completion = this.#wait(() => this.#state === "finished",
      (this.#captureBytes - this.#sentBytes) / PCM_BYTES_PER_MS + PACKET_MS + this.#route.flushTimeoutMs);
    this.#pump();
    await completion;
  }

  recover(): Promise<void> {
    if (!this.#ensureCurrent()) return Promise.reject(new SaucTranscriptionError("stopped"));
    if (this.#recoveryTask !== undefined) return this.#recoveryTask;
    if (this.#state !== "disconnected" || this.#recoveries >= 3 || this.#flushing) {
      return Promise.reject(new SaucTranscriptionError("network"));
    }
    this.#recoveries += 1;
    // Register the operation before its withdrawal event can reenter Stop.
    const task = Promise.resolve().then(() => this.#recover());
    this.#recoveryTask = task;
    const clear = (): void => { if (this.#recoveryTask === task) this.#recoveryTask = undefined; };
    void task.then(clear, clear);
    return task;
  }

  async #recover(): Promise<void> {
    if (!this.#ensureCurrent() || this.#state === "stopped") throw new SaucTranscriptionError("stopped");
    if (this.#state !== "disconnected") throw new SaucTranscriptionError("network");
    const withdraw = this.#publishedText !== "" || this.#stable !== "" || this.#text !== "";
    this.#stable = "";
    this.#text = "";
    this.#publishedText = "";
    this.#sentBytes = 0;
    this.#recoveryTarget = this.#captureBytes;
    if (withdraw) this.#emit({ type: "stable", text: "" });
    await this.#connect();
    await this.#wait(() => this.#sentBytes >= this.#recoveryTarget,
      this.#recoveryTarget / PCM_BYTES_PER_MS + PACKET_MS + this.#route.connectTimeoutMs);
  }

  async stop(): Promise<void> {
    if (this.#state === "stopped") return;
    this.#state = "stopped";
    this.#retire(new SaucTranscriptionError("stopped"));
    this.#authentication = undefined;
    this.#recognitionContext = undefined;
    this.#locale = undefined;
    this.#clearCapture();
    this.#stable = "";
    this.#text = "";
    this.#publishedText = "";
    this.#listeners.clear();
  }

  onEvent(listener: (event: AsrEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #connect(): Promise<void> {
    if (!this.#ensureCurrent() || this.#authentication === undefined) return Promise.reject(new SaucTranscriptionError("stopped"));
    this.#state = "starting";
    this.#sequence = 1;
    this.#lastSent = false;
    const generation = ++this.#generation;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: SaucTranscriptionError): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#connectReject = undefined;
        if (error === undefined) resolve(); else reject(error);
      };
      const timer = setTimeout(() => { if (this.#ensureCurrent()) this.#fail("timeout"); }, this.#route.connectTimeoutMs);
      this.#connectReject = (error) => finish(error);
      let socket: WebSocket;
      try {
        socket = new WebSocket(this.#route.endpoint, {
          headers: { ...authenticationHeaders(this.#authentication!), "X-Api-Resource-Id": this.#route.resourceId,
            "X-Api-Request-Id": randomUUID(), "X-Api-Connect-Id": randomUUID(), "X-Api-Sequence": "-1" },
          followRedirects: false, maxPayload: MAXIMUM_MESSAGE_BYTES, perMessageDeflate: false,
          handshakeTimeout: this.#route.connectTimeoutMs
        });
      } catch { this.#fail("protocol"); return; }
      this.#socket = socket;
      const current = (): boolean => this.#generation === generation && this.#socket === socket && this.#ensureCurrent();
      socket.on("error", (error) => {
        if (!current()) return;
        const code = "code" in error ? error.code : undefined;
        this.#fail(typeof code === "string" && code.startsWith("WS_ERR_") ? "protocol" : "network");
      });
      socket.on("unexpected-response", (_request, response) => {
        response.destroy();
        if (current()) this.#fail(httpFailure(response.statusCode ?? 500));
      });
      socket.on("close", () => { if (current()) this.#fail("network", true); });
      socket.on("open", () => { if (current()) this.#send(configurationFrame(this.#route, this.#recognitionContext, this.#locale)); });
      socket.on("pong", () => {
        if (!current()) return;
        clearTimeout(this.#pongTimer);
        this.#pongTimer = undefined;
      });
      socket.on("message", (raw, binary) => {
        if (!current()) return;
        try {
          if (!binary) throw new SaucTranscriptionError("protocol");
          const message = serverMessage(bytes(raw));
          if (message.type === "error") { this.#fail(serviceFailure(message.code)); return; }
          if (this.#state === "starting") {
            if (message.last || (message.sequence !== undefined && message.sequence !== 1)
              || (message.text !== undefined && message.text !== "")) throw new SaucTranscriptionError("protocol");
            this.#state = "ready";
            this.#heartbeat = setInterval(() => {
              if (!current() || this.#pongTimer !== undefined) return;
              this.#pongTimer = setTimeout(() => { if (current()) this.#fail("network"); }, 8_000);
              socket.ping(undefined, undefined, (error) => { if (error && current()) this.#fail("network"); });
            }, 25_000);
            finish();
            this.#emit({ type: "connected" });
            this.#pump();
          } else this.#result(message);
        } catch { if (current()) this.#fail("protocol"); }
      });
    });
  }

  #result(message: Extract<ServerMessage, { type: "result" }>): void {
    if (this.#state !== "ready" || (message.last && !this.#lastSent)) { this.#fail("protocol"); return; }
    const generation = this.#generation;
    if (message.text === undefined) {
      if (message.last && this.#text !== "") { this.#fail("protocol"); return; }
    } else {
      const text = message.text;
      const stable = message.stable!;
      const previousText = this.#publishedText;
      this.#text = text;
      if (!stable.startsWith(this.#stable) || !text.startsWith(this.#stable)) { this.#fail("protocol"); return; }
      if (stable !== this.#stable || (text === stable && text !== previousText)) {
        this.#stable = stable;
        this.#publishedText = stable;
        this.#emit({ type: "stable", text: stable });
        if (this.#generation !== generation || this.#state !== "ready" || !this.#ensureCurrent()) return;
      }
      if (text !== stable) {
        this.#publishedText = text;
        this.#emit({ type: "partial", text });
        if (this.#generation !== generation || this.#state !== "ready" || !this.#ensureCurrent()) return;
      }
    }
    if (message.last) {
      this.#state = "finished";
      this.#settleWaiters();
      this.#retire(new SaucTranscriptionError("stopped"));
      this.#clearCapture();
    } else this.#settleWaiters();
  }

  #pump(): void {
    if (!this.#ensureCurrent()) return;
    if (this.#state !== "ready" || this.#pumpTimer !== undefined || this.#lastSent) return;
    // Normal capture packets are 200 ms. Flush and recovery also send their short tail.
    const drainTail = this.#flushing || this.#sentBytes < this.#recoveryTarget;
    const pendingBytes = this.#captureBytes - this.#sentBytes;
    if (pendingBytes < PACKET_BYTES && !drainTail) return;
    if (pendingBytes === 0 && (!this.#flushing || this.#recoveryTask !== undefined)) { this.#settleWaiters(); return; }
    const size = Math.min(PACKET_BYTES, pendingBytes);
    const data = this.#capture?.subarray(this.#sentBytes, this.#sentBytes + size) ?? Buffer.alloc(0);
    this.#sentBytes += size;
    const last = this.#flushing && this.#sentBytes === this.#captureBytes && this.#recoveryTask === undefined;
    this.#sequence += 1;
    this.#lastSent = last;
    const sent = this.#send(audioFrame(data, last ? -this.#sequence : this.#sequence));
    if (!sent) return;
    this.#settleWaiters();
    if (!last) this.#pumpTimer = setTimeout(() => {
      this.#pumpTimer = undefined;
      this.#pump();
    }, PACKET_MS);
  }

  #send(data: Buffer): boolean {
    if (!this.#ensureCurrent()) return false;
    const socket = this.#socket;
    const generation = this.#generation;
    if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount + data.length > MAXIMUM_SOCKET_BYTES) {
      this.#fail("network"); return false;
    }
    try {
      socket.send(data, (error) => {
        if (error && this.#generation === generation && this.#socket === socket && this.#ensureCurrent()) this.#fail("network");
      });
      return true;
    } catch { this.#fail("network"); return false; }
  }

  #wait(check: () => boolean, timeoutMs: number): Promise<void> {
    if (check()) return Promise.resolve();
    if (this.#state !== "ready") return Promise.reject(new SaucTranscriptionError(this.#state === "stopped" ? "stopped" : "network"));
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { check, finish: (error) => {
        clearTimeout(timer);
        this.#waiters.delete(waiter);
        if (error === undefined) resolve(); else reject(error);
      } };
      const timer = setTimeout(() => {
        if (!this.#ensureCurrent()) return;
        waiter.finish(new SaucTranscriptionError("timeout"));
        this.#fail("timeout");
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }
  #settleWaiters(): void {
    for (const waiter of [...this.#waiters]) if (waiter.check()) waiter.finish();
  }
  #fail(code: FailureCode, disconnected = false): void {
    if (["failed", "finished", "stopped"].includes(this.#state)) return;
    const wasReady = this.#state === "ready";
    const recoverable = wasReady && !this.#flushing && this.#recoveries < 3
      && (code === "network" || code === "timeout" || code === "route");
    this.#state = recoverable ? "disconnected" : "failed";
    this.#retire(new SaucTranscriptionError(code));
    if (!recoverable) this.#clearCapture();
    this.#emit(disconnected && wasReady ? { type: "disconnected", recoverable }
      : { type: "error", category: code === "authentication" ? "authentication" : code === "quota" ? "quota"
        : code === "protocol" ? "protocol" : "transport", recoverable });
  }
  #retire(error: SaucTranscriptionError): void {
    this.#generation += 1;
    this.#connectReject?.(error);
    for (const waiter of [...this.#waiters]) waiter.finish(error);
    clearTimeout(this.#pumpTimer);
    this.#pumpTimer = undefined;
    clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    clearTimeout(this.#pongTimer);
    this.#pongTimer = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    // The fenced error listener remains while ws retires asynchronously.
    socket?.terminate();
  }
  #clearCapture(): void {
    this.#capture?.fill(0, 0, this.#captureBytes);
    this.#capture = undefined;
    this.#captureBytes = 0;
  }
  #emit(event: AsrEvent): void {
    if (this.#state !== "stopped" && this.#ensureCurrent()) {
      const generation = this.#generation;
      for (const listener of [...this.#listeners]) {
        if (this.#generation !== generation || !this.#ensureCurrent()) break;
        listener(event);
      }
    }
  }
  #ensureCurrent(): boolean {
    let current = false;
    try { current = this.#isRouteCurrent(); } catch { /* A missing route authority is unavailable. */ }
    if (current) return true;
    void this.stop();
    return false;
  }
}

export function validateSaucTranscriptionRoute(input: SaucTranscriptionRoute): SaucTranscriptionRoute & {
  readonly connectTimeoutMs: number; readonly flushTimeoutMs: number;
} {
  exactRecord(input, ["endpoint", "resourceId", "mode", "corpus", "authentication", "recognitionContext", "isCurrent", "connectTimeoutMs", "flushTimeoutMs"]);
  const configuration = validateSaucTranscriptionConfiguration({ endpoint: input.endpoint, resourceId: input.resourceId,
    mode: input.mode, ...(input.corpus === undefined ? {} : { corpus: input.corpus }) });
  exactRecord(input.authentication, input.authentication?.type === "apiKey" ? ["type", "apiKey"] : ["type", "appId", "accessToken"]);
  let authentication: SaucAuthentication;
  if (input.authentication.type === "apiKey") {
    authentication = Object.freeze({ type: "apiKey", apiKey: headerValue(input.authentication.apiKey, 8_192) });
  } else if (input.authentication.type === "accessToken") {
    authentication = Object.freeze({ type: "accessToken", appId: headerValue(input.authentication.appId, 256),
      accessToken: headerValue(input.authentication.accessToken, 8_192) });
  } else throw new SaucTranscriptionError("protocol");
  if (input.isCurrent !== undefined && typeof input.isCurrent !== "function") throw new SaucTranscriptionError("protocol");
  let recognitionContext: AsrRecognitionContext | undefined;
  try { recognitionContext = normalizeRecognitionContext(input.recognitionContext); }
  catch { throw new SaucTranscriptionError("protocol"); }
  return Object.freeze({ ...configuration, authentication,
    ...(recognitionContext === undefined ? {} : { recognitionContext }),
    ...(input.isCurrent === undefined ? {} : { isCurrent: input.isCurrent }),
    connectTimeoutMs: timeout(input.connectTimeoutMs ?? 8_000), flushTimeoutMs: timeout(input.flushTimeoutMs ?? 4_000) });
}

export function validateSaucTranscriptionConfiguration(input: SaucTranscriptionConfiguration): SaucTranscriptionConfiguration {
  exactRecord(input, ["endpoint", "resourceId", "mode", "corpus"]);
  if (typeof input.endpoint !== "string" || typeof input.resourceId !== "string" || typeof input.mode !== "string") throw new SaucTranscriptionError("protocol");
  let endpoint: URL;
  try { endpoint = new URL(input.endpoint); } catch { throw new SaucTranscriptionError("protocol"); }
  const loopback = endpoint.hostname === "localhost" || endpoint.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(endpoint.hostname);
  if (endpoint.href.length > 2_048 || (endpoint.protocol !== "wss:" && !(endpoint.protocol === "ws:" && loopback))
    || endpoint.username !== "" || endpoint.password !== "" || endpoint.search !== "" || endpoint.hash !== ""
    || !Object.hasOwn(MODE_PATHS, input.mode) || endpoint.pathname !== MODE_PATHS[input.mode] || !RESOURCES.has(input.resourceId)) {
    throw new SaucTranscriptionError("protocol");
  }
  let corpus: SaucCorpusConfiguration | undefined;
  if (input.corpus !== undefined) {
    const keys = ["boostingTableName", "boostingTableId", "correctTableName", "correctTableId"] as const;
    exactRecord(input.corpus, keys);
    const copy: Record<string, string> = {};
    for (const key of keys) {
      const value = input.corpus[key];
      if (value !== undefined) {
        if (typeof value !== "string" || value.length === 0 || value.length > 256 || value.trim() !== value
          || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new SaucTranscriptionError("protocol");
        copy[key] = value;
      }
    }
    corpus = Object.freeze(copy);
  }
  return Object.freeze({ endpoint: endpoint.href, resourceId: input.resourceId, mode: input.mode,
    ...(corpus === undefined ? {} : { corpus }) });
}

export function validateSaucLocale(locale: unknown): SaucSupportedLocale | undefined {
  if (locale === undefined) return undefined;
  if (typeof locale !== "string" || !SAUC_SUPPORTED_LOCALES.includes(locale as SaucSupportedLocale)) throw new SaucTranscriptionError("protocol");
  return locale as SaucSupportedLocale;
}

export async function probeSaucTranscriptionRoute(route: SaucTranscriptionRoute, options: {
  readonly signal?: AbortSignal;
} = {}): Promise<SaucTranscriptionProbeResult> {
  let provider: SaucTranscriptionProvider | undefined;
  const abort = (): void => { void provider?.stop(); };
  try {
    if (options.signal?.aborted) throw new SaucTranscriptionError("stopped");
    provider = new SaucTranscriptionProvider(route);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) throw new SaucTranscriptionError("stopped");
    await provider.start({ runId: `probe-${randomUUID()}`, mimeType: "audio/pcm" });
    if (options.signal?.aborted) throw new SaucTranscriptionError("stopped");
    return { ok: true };
  } catch (error) {
    const code = error instanceof SaucTranscriptionError ? error.code : "protocol";
    return { ok: false, reason: code === "authentication" ? "authenticationFailed" : code === "timeout" ? "timeout"
      : code === "network" ? "network" : code === "route" ? "routeUnavailable" : "serviceError" };
  } finally { options.signal?.removeEventListener("abort", abort); await provider?.stop(); }
}
function authenticationHeaders(authentication: SaucAuthentication): Record<string, string> {
  return authentication.type === "apiKey" ? { "X-Api-Key": authentication.apiKey }
    : { "X-Api-App-Key": authentication.appId, "X-Api-Access-Key": authentication.accessToken };
}
function headerValue(value: unknown, maximumCharacters: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximumCharacters || /[^\x21-\x7e]/u.test(value)) {
    throw new SaucTranscriptionError("protocol");
  }
  return value;
}
function exactRecord(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || Reflect.ownKeys(value).some((key) => typeof key !== "string" || !keys.includes(key))) {
    throw new SaucTranscriptionError("protocol");
  }
}
function timeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 250 || value > 120_000) throw new SaucTranscriptionError("protocol");
  return value;
}
function httpFailure(status: number): FailureCode {
  return status === 401 || status === 403 ? "authentication" : status === 429 ? "quota"
    : status === 408 || status === 504 ? "timeout" : status === 404 || status >= 500 ? "route" : "protocol";
}
function serviceFailure(code: number): FailureCode {
  return code === 45000081 ? "timeout" : code >= 55000000 && code <= 55099999 ? "route" : "protocol";
}
function bytes(value: RawData): Buffer {
  return Array.isArray(value) ? Buffer.concat(value) : value instanceof ArrayBuffer ? Buffer.from(value)
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}
