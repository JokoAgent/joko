import crypto from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

import {
  checkBrowserExtensionTarget,
  defaultBrowserExtensionPolicy,
  isBrowserExtensionInteractAction,
  isBrowserExtensionReadAction,
  validateBrowserExtensionJob,
  type BrowserExtensionAction,
  type BrowserExtensionJobPayload,
  type BrowserExtensionPolicy
} from "./policy.js";

export const BROWSER_EXTENSION_PROTOCOL_NUMBER = 3;
export const BROWSER_EXTENSION_WIRE_VERSION = "0.4.13";
export const BROWSER_EXTENSION_DEFAULT_PORTS: readonly number[] = Array.from(
  { length: 10 },
  (_, index) => 18_810 + index
);

const LEGACY_WIRE_VERSIONS = [
  "0.4.0", "0.4.1", "0.4.2", "0.4.3", "0.4.4", "0.4.5", "0.4.6",
  "0.4.7", "0.4.8", "0.4.9", "0.4.10", "0.4.11", "0.4.12"
];

export type BrowserExtensionExecution = "not_executed" | "executed" | "unknown";

export interface BrowserExtensionFailure {
  readonly ok: false;
  readonly error: string;
  readonly message: string;
  readonly execution: BrowserExtensionExecution;
  readonly [key: string]: unknown;
}

export type BrowserExtensionJobResult = { readonly ok: boolean; readonly [key: string]: unknown };

export interface BrowserExtensionActOptions {
  readonly taskId?: string;
  readonly readTimeoutMs?: number;
  /** Fence queued work to the original connection. Never included in the extension payload. */
  readonly originalClient?: BrowserExtensionClientInfo;
}

export interface BrowserExtensionTrustedClient {
  readonly id: string;
  readonly origin: string;
  readonly extensionId: string;
  readonly publicKey?: string;
}

/** A routing preference only. Restoring it cannot pair a client or create a session. */
export interface BrowserLaunchHint extends BrowserExtensionTrustedClient {
  readonly browser: "chrome" | "edge";
  readonly publicKey: string;
  readonly nativeBound: boolean;
}

export interface BrowserExtensionClientInfo {
  readonly id: string;
  readonly browser: "chrome" | "edge" | "safari";
  readonly version: string | null;
  readonly protocolVersion: string;
  readonly connected: boolean;
  readonly trusted: boolean;
  readonly identitySupported: boolean;
  readonly authenticationPending?: boolean;
  readonly nativeBindingRequired: boolean;
  readonly origin: string;
  readonly extensionId: string;
  readonly publicKey?: string;
  readonly boot?: string;
}

export interface BrowserExtensionBridgeStatus {
  readonly ok: true;
  readonly version: string;
  readonly protocol: number;
  readonly port: number;
  readonly extension_connected: boolean;
  readonly hadConnectedClient?: boolean;
  readonly extension_ids: readonly string[];
  readonly policy: BrowserExtensionPolicy;
  readonly pending: number;
  readonly clients: readonly BrowserExtensionClientInfo[];
}

export interface BrowserExtensionBridgeOptions {
  readonly hostId: string;
  readonly installedVersion: string;
  readonly extensionIds: readonly string[];
  readonly nativeToken?: string;
  readonly onConnectionChanged?: () => void;
  readonly onLaunchHintChanged?: (hint: BrowserLaunchHint | null) => void;
  readonly onOpenTask?: (taskId: string, current: () => boolean) => boolean | Promise<boolean>;
  readonly ports?: readonly number[];
  readonly pollTimeout?: number;
  readonly connectWait?: number;
  readonly jobTimeout?: number;
  readonly wsPingIntervalMs?: number;
  readonly wsPongTimeoutMs?: number;
  readonly wsAuthTimeoutMs?: number;
  readonly scheduleJobDeadline?: (expire: () => void, delayMs: number) => () => void;
  readonly now?: () => number;
  readonly log?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

const HANDSHAKE_GRACE_MS = 5_000;
const HEARTBEAT_TTL_MS = 35_000;

interface Client {
  readonly id: string;
  readonly origin: string;
  readonly extensionId: string;
  browser: "chrome" | "edge" | "safari";
  version: string;
  installedVersion: string | null;
  seen: number;
  handshakeStartedAt: number;
  provenFamily?: Client["browser"];
  observation?: ReturnType<typeof setTimeout>;
  publicKey: string | null;
  authenticated: boolean;
  challenge: { readonly value: string; readonly expires: number; readonly publicKey: string } | null;
  session: string | null;
  trusted: boolean;
  boot?: string;
}

type JobState = "queued" | "delivered" | "acknowledged";

interface Job {
  readonly id: string;
  readonly action: BrowserExtensionAction;
  readonly payload: BrowserExtensionJobPayload;
  readonly taskId?: string;
  readonly clientId: string;
  state: JobState;
  readonly resolve: (result: BrowserExtensionJobResult) => void;
  readonly created: number;
  cancelDeadline?: () => void;
}

interface WsTicket {
  readonly ticket: string;
  readonly clientId: string;
  readonly origin: string;
  readonly session: string;
  readonly expiresAt: number;
}

interface ClientSocket {
  readonly ws: WebSocket;
  readonly clientId: string;
  readonly session: string;
  lastPongAt: number;
  replaced: boolean;
}

const realJobDeadline = (expire: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(expire, delayMs);
  return () => clearTimeout(timer);
};

const failure = (
  error: string,
  message: string,
  execution: BrowserExtensionExecution = "not_executed"
): BrowserExtensionFailure => ({ ok: false, error, message, execution });

const FIELD_VALUE_MAX = 4_000;
const LIST_ENTRY_CAPS: ReadonlyArray<readonly [string, number]> = [
  ["requests", 1_000],
  ["messages", 1_000],
  ["links", 1_000],
  ["events", 5_000]
];
const ENTRY_STRING_MAX = 8_192;
const TEXT_RESULT_MAX = 400_000;
const WS_TICKET_TTL_MS = 15_000;
const WS_TICKET_MAX = 64;
const WS_CLIENT_MAX = 32;
const WS_PING_INTERVAL_DEFAULT_MS = 15_000;
const WS_PONG_TIMEOUT_DEFAULT_MS = 35_000;
const WS_AUTH_TIMEOUT_DEFAULT_MS = 5_000;
const TASK_ID_MAX = 256;
const OPEN_TASK_TTL_MS = 10 * 60_000;
const CLIENT_TASK_ID_MAX = 64;

function normalizeTaskId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > TASK_ID_MAX || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

export class BrowserExtensionBridge {
  readonly #options: BrowserExtensionBridgeOptions;
  readonly #policy: BrowserExtensionPolicy = defaultBrowserExtensionPolicy();
  readonly #nativeBindings = new Map<string, string>();
  readonly #jobs = new Map<string, Job>();
  readonly #clients = new Map<string, Client>();
  readonly #connectionStates = new Map<string, string>();
  readonly #waiting = new Map<string, () => void>();
  readonly #sockets = new Map<string, ClientSocket>();
  readonly #wsTickets = new Map<string, WsTicket>();
  readonly #clientTaskIds = new Map<string, Map<string, number>>();
  readonly #knownIds: Set<string>;
  readonly #now: () => number;
  readonly #activeActions = new Set<Promise<BrowserExtensionJobResult>>();

  #pins: BrowserExtensionTrustedClient[] = [];
  #launchHint: BrowserLaunchHint | null = null;
  #server: http.Server | null = null;
  #wss: WebSocketServer | null = null;
  #starting: Promise<void> | null = null;
  #port = 0;
  #hadConnectedClient = false;
  #wsPingTimer: ReturnType<typeof setInterval> | null = null;
  #closed = false;
  #updatePaused = false;

  constructor(options: BrowserExtensionBridgeOptions) {
    this.#options = options;
    this.#knownIds = new Set(options.extensionIds);
    this.#now = options.now ?? Date.now;
  }

  get listeningPort(): number {
    return this.#port;
  }

  restoreLaunchHint(value: unknown): void {
    if (!value || typeof value !== "object" || this.#launchHint || this.#closed) return;
    const { browser, id, extensionId, origin, publicKey, nativeBound } = value as Partial<BrowserLaunchHint>;
    if ((browser !== "chrome" && browser !== "edge") || typeof id !== "string" || !/^[a-f0-9-]{36}$/u.test(id)
      || typeof extensionId !== "string" || !this.#knownIds.has(extensionId) || origin !== `chrome-extension://${extensionId}`
      || typeof nativeBound !== "boolean" || typeof publicKey !== "string" || publicKey.length > 1_536
      || this.#normalizePublicKey(Buffer.from(publicKey).toString("base64url")) !== publicKey) return;
    try {
      crypto.createPublicKey({ format: "jwk", key: JSON.parse(publicKey) });
    } catch { return; }
    this.#launchHint = { browser, id, extensionId, origin, publicKey, nativeBound };
  }

  preferredLaunchBrowser(): BrowserLaunchHint["browser"] | undefined {
    const hint = this.#launchHint;
    if (!hint || this.#closed) return;
    if (hint.nativeBound && this.#options.nativeToken) return hint.browser;
    return this.#pins.some(pin => pin.id === hint.id && pin.origin === hint.origin
      && pin.extensionId === hint.extensionId && pin.publicKey === hint.publicKey) ? hint.browser : undefined;
  }

  #rememberLaunchHint(client: Client): void {
    if (this.#closed || client.version !== BROWSER_EXTENSION_WIRE_VERSION || !this.#official(client)
      || !client.publicKey || !this.#authenticatedCredential(client)) return;
    const previous = this.#launchHint;
    if (previous && client.id !== previous.id && this.#connected().some(active =>
      active.id === previous.id && active.publicKey === previous.publicKey && active.origin === previous.origin)) return;
    const browser = client.provenFamily;
    const hint: BrowserLaunchHint | null = browser === "chrome" || browser === "edge" ? {
      browser, id: client.id, origin: client.origin, extensionId: client.extensionId,
      publicKey: client.publicKey, nativeBound: this.#nativeBindings.get(client.id) === client.publicKey
    } : null;
    if (previous?.id === hint?.id && previous?.browser === hint?.browser && previous?.origin === hint?.origin
      && previous?.publicKey === hint?.publicKey && previous?.nativeBound === hint?.nativeBound) return;
    this.#launchHint = hint;
    this.#options.onLaunchHintChanged?.(hint);
  }

  #gate(action: unknown, url: unknown): ReturnType<typeof checkBrowserExtensionTarget> {
    return checkBrowserExtensionTarget(action, url);
  }

  #compatible(version: string): boolean {
    return (
      version === BROWSER_EXTENSION_WIRE_VERSION
      || LEGACY_WIRE_VERSIONS.includes(version)
      || /^0\.3\.\d+$/u.test(version)
    );
  }

  #live(client: Client): boolean {
    return this.#now() - client.seen < HEARTBEAT_TTL_MS;
  }

  #authenticating(client: Client): boolean {
    if (client.version !== BROWSER_EXTENSION_WIRE_VERSION) return false;
    const native = this.#official(client) && Boolean(this.#options.nativeToken);
    const initial = this.#now() - client.handshakeStartedAt < HANDSHAKE_GRACE_MS;
    if (!client.publicKey) return initial && (native || this.#pins.some(pin => this.#sameIdentity(pin, client)));
    return this.#boundCredential(client) ? !client.authenticated : initial && native;
  }

  #observeConnection(client: Client): void {
    const state = !this.#live(client)
      ? "heartbeat-expired"
      : !this.#compatible(client.version)
        ? "protocol-incompatible"
        : !this.#sessionReady(client)
          ? this.#authenticating(client) ? "authentication-pending" : "pairing-required"
          : "connected";
    if (this.#options.onConnectionChanged && !this.#closed) {
      // Reconsider quiet clients at the next actual transition, even without a poll.
      clearTimeout(client.observation);
      const expiry = client.seen + HEARTBEAT_TTL_MS;
      const grace = client.handshakeStartedAt + HANDSHAKE_GRACE_MS;
      const next = state === "authentication-pending" && grace > this.#now() ? Math.min(grace, expiry) : expiry;
      if (state !== "heartbeat-expired") {
        client.observation = setTimeout(() => {
          if (!this.#closed && this.#clients.get(client.id) === client) this.#observeConnection(client);
        }, Math.max(1, next - this.#now()));
        client.observation.unref();
      }
    }
    if (state === "connected") this.#hadConnectedClient = true;
    if (this.#connectionStates.get(client.id) === state) return;
    const previous = this.#connectionStates.get(client.id) ?? "unseen";
    this.#connectionStates.set(client.id, state);
    if (!this.#closed) this.#options.onConnectionChanged?.();
    this.#options.log?.info("browser extension connection changed", {
      clientId: client.id.slice(0, 8),
      browser: client.browser,
      version: client.installedVersion,
      previous,
      state,
      lastSeenAgeMs: Math.max(0, this.#now() - client.seen),
      port: this.#port
    });
  }

  #sameIdentity(pin: BrowserExtensionTrustedClient | undefined, client: Client): boolean {
    return Boolean(pin && pin.id === client.id && pin.origin === client.origin && pin.extensionId === client.extensionId);
  }

  #pairedCredential(client: Client): boolean {
    return this.#pins.some((pin) => this.#sameIdentity(pin, client) && Boolean(client.publicKey) && pin.publicKey === client.publicKey);
  }

  #official(client: Client): boolean {
    return client.origin === `chrome-extension://${client.extensionId}` && this.#knownIds.has(client.extensionId);
  }

  #approved(client: Client): boolean {
    return this.#official(client) || this.#pins.some((pin) => this.#sameIdentity(pin, client));
  }

  #boundCredential(client: Client): boolean {
    return (
      this.#pairedCredential(client)
      || (this.#official(client) && this.#nativeBindings.get(client.id) === client.publicKey)
    );
  }

  #authenticatedCredential(client: Client): boolean {
    return Boolean(client.publicKey) && client.authenticated && this.#boundCredential(client);
  }

  #sessionReady(client: Client): boolean {
    return (
      client.trusted
      && (client.version !== BROWSER_EXTENSION_WIRE_VERSION
        ? this.#pins.some((pin) => this.#sameIdentity(pin, client))
        : this.#authenticatedCredential(client))
    );
  }

  #connected(): Client[] {
    return [...this.#clients.values()].filter(
      (client) => this.#sessionReady(client) && this.#live(client) && this.#compatible(client.version)
    );
  }

  #publicClient(client: Client): BrowserExtensionClientInfo {
    return {
      id: client.id,
      browser: client.browser,
      version: client.installedVersion,
      protocolVersion: client.version,
      connected: this.#sessionReady(client) && this.#live(client) && this.#compatible(client.version),
      trusted: this.#sessionReady(client),
      identitySupported: this.#approved(client),
      authenticationPending: this.#authenticating(client),
      nativeBindingRequired: this.#official(client) && !this.#boundCredential(client),
      origin: client.origin,
      extensionId: client.extensionId,
      ...(client.publicKey ? { publicKey: client.publicKey } : {}),
      ...(client.boot ? { boot: client.boot } : {})
    };
  }

  #normalizePublicKey(value: unknown): string | null {
    if (typeof value !== "string" || value.length > 2_048) return null;
    try {
      const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown> | null;
      if (
        decoded?.kty !== "EC"
        || decoded?.crv !== "P-256"
        || typeof decoded.x !== "string"
        || typeof decoded.y !== "string"
        || Object.keys(decoded).some((key) => !["kty", "crv", "x", "y", "ext"].includes(key))
      ) {
        return null;
      }
      return JSON.stringify({
        kty: "EC",
        crv: "P-256",
        x: decoded.x,
        y: decoded.y,
        ext: decoded.ext !== false
      });
    } catch {
      return null;
    }
  }

  #verifyProof(publicKey: string | null, challenge: unknown, proof: unknown): boolean {
    if (!publicKey || typeof challenge !== "string" || typeof proof !== "string" || proof.length > 256) {
      return false;
    }
    try {
      const key = crypto.createPublicKey({ key: JSON.parse(publicKey), format: "jwk" });
      return crypto.verify(
        "sha256",
        Buffer.from(challenge),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(proof, "base64url")
      );
    } catch {
      return false;
    }
  }

  #boundResult(result: Record<string, unknown>, maxChars = 6_000): Record<string, unknown> {
    const out: Record<string, unknown> = { ...result };
    let remaining = maxChars;
    const boundRecord = (entry: unknown): unknown => {
      if (!entry || typeof entry !== "object") return entry;
      let truncated = false;
      const bounded: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
        let finalValue: unknown = value;
        if (typeof value === "string") {
          const limit = Math.min(remaining, FIELD_VALUE_MAX);
          if (value.length > limit) {
            finalValue = /^https?:\/\//iu.test(value) ? null : value.slice(0, limit);
            truncated = true;
          }
          remaining -= (finalValue as string | null)?.length || 0;
        }
        Object.defineProperty(bounded, key, {
          value: finalValue,
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      if (truncated) out.truncated = true;
      return bounded;
    };
    if (Array.isArray(out.records)) out.records = out.records.map(boundRecord);
    if (out.record) out.record = boundRecord(out.record);
    for (const [key, max] of LIST_ENTRY_CAPS) {
      const list = out[key];
      if (!Array.isArray(list)) continue;
      const capped = list.length > max ? list.slice(0, max) : list;
      if (capped !== list) out.truncated = true;
      out[key] = capped.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const row: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
        for (const [field, value] of Object.entries(row)) {
          if (typeof value === "string" && value.length > ENTRY_STRING_MAX) {
            row[field] = /^https?:\/\//iu.test(value) ? null : value.slice(0, ENTRY_STRING_MAX);
            out.truncated = true;
          }
        }
        return row;
      });
    }
    for (const key of ["text", "html", "markdown"] as const) {
      const value = out[key];
      if (typeof value === "string" && value.length > TEXT_RESULT_MAX) {
        out[key] = value.slice(0, TEXT_RESULT_MAX);
        out.truncated = true;
      }
    }
    return out;
  }

  #finish(job: Job, result: Record<string, unknown>): void {
    if (!this.#jobs.has(job.id)) return;
    job.cancelDeadline?.();
    this.#jobs.delete(job.id);
    const safe = this.#boundResult(result, job.payload.maxChars || 6_000);
    const timing = (safe.timing && typeof safe.timing === "object" ? safe.timing : {}) as Record<string, unknown>;
    job.resolve({
      ...safe,
      ok: safe.ok === true,
      browser: job.clientId,
      timing: { ...timing, totalMs: this.#now() - job.created },
      ...(isBrowserExtensionReadAction(job.action) && job.action !== "tabs"
        ? { untrusted_content: true }
        : {})
    });
  }

  #jobFailure(job: Job, error: string, message: string): BrowserExtensionFailure {
    return failure(
      error,
      message,
      job.state === "acknowledged" && job.action !== "tabs" ? "unknown" : "not_executed"
    );
  }

  #endJobsOf(clientId: string): void {
    for (const job of [...this.#jobs.values()]) {
      if (job.clientId === clientId) {
        this.#finish(
          job,
          this.#jobFailure(job, "BROWSER_RESTARTED", "The browser restarted before this finished. Check its tabs again before retrying.")
        );
      }
    }
    this.#waiting.get(clientId)?.();
  }

  #recordClientTaskId(clientId: string, taskId: string): void {
    const now = this.#now();
    let map = this.#clientTaskIds.get(clientId);
    if (!map) {
      map = new Map();
      this.#clientTaskIds.set(clientId, map);
    }
    for (const [id, expiresAt] of map) {
      if (expiresAt <= now) map.delete(id);
    }
    map.delete(taskId);
    map.set(taskId, now + OPEN_TASK_TTL_MS);
    while (map.size > CLIENT_TASK_ID_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  retireTask(taskId: string): void {
    for (const [clientId, tasks] of this.#clientTaskIds) {
      tasks.delete(taskId);
      if (tasks.size === 0) this.#clientTaskIds.delete(clientId);
    }
    for (const job of this.#jobs.values()) {
      if (job.taskId === taskId && job.action !== "unmark") {
        this.#finish(job, this.#jobFailure(job, "TASK_CLOSED", "The original browser task was closed."));
      }
    }
  }

  #hasClientTaskId(clientId: string, taskId: string): boolean {
    const map = this.#clientTaskIds.get(clientId);
    if (!map) return false;
    const now = this.#now();
    const expiresAt = map.get(taskId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      map.delete(taskId);
      if (map.size === 0) this.#clientTaskIds.delete(clientId);
      return false;
    }
    return true;
  }

  #take(clientId: string): { id: string; action: string; payload: BrowserExtensionJobPayload; taskId?: string } | null {
    for (const job of this.#jobs.values()) {
      if (job.state !== "queued" || job.clientId !== clientId) continue;
      const gate = this.#gate(job.action, job.payload.url);
      if (!gate.ok) {
        this.#finish(job, gate as unknown as Record<string, unknown>);
        continue;
      }
      job.state = "delivered";
      if (job.taskId && job.action !== "unmark") {
        this.#recordClientTaskId(clientId, job.taskId);
      }
      return {
        id: job.id,
        action: job.action,
        payload: job.payload,
        ...(job.taskId ? { taskId: job.taskId } : {})
      };
    }
    return null;
  }

  #send(res: http.ServerResponse, value: unknown, status = 200): void {
    if (res.destroyed || res.writableEnded) return;
    const data = JSON.stringify(value);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": Buffer.byteLength(data)
    });
    res.end(data);
  }

  async #readBody(
    req: http.IncomingMessage,
    maxBytes = 512_000
  ): Promise<{ readonly raw: string; readonly value: Record<string, unknown> }> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      bytes += buffer.length;
      if (bytes > maxBytes) throw new Error("Too large");
      chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const value = JSON.parse(raw || "{}") as unknown;
    return {
      raw,
      value: value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {}
    };
  }

  #header(req: http.IncomingMessage, name: string, fallbackName?: string): string | undefined {
    const primary = req.headers[name];
    if (typeof primary === "string") return primary;
    if (fallbackName !== undefined) {
      const secondary = req.headers[fallbackName];
      if (typeof secondary === "string") return secondary;
    }
    return undefined;
  }

  async #route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const hostHeader = req.headers.host;
    if (req.url === "/native/bind") {
      const expected = this.#options.nativeToken;
      const supplied = this.#header(req, "authorization");
      if (
        req.method !== "POST"
        || hostHeader !== `127.0.0.1:${this.#port}`
        || req.headers.origin
        || typeof expected !== "string"
        || expected.length !== 64
        || typeof supplied !== "string"
        || Buffer.byteLength(supplied) !== 71
        || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(`Bearer ${expected}`))
      ) {
        return this.#send(res, failure("FORBIDDEN", "Native binding required."), 403);
      }
      const body = (await this.#readBody(req)).value;
      const client = this.#clients.get(String(body.clientId));
      if (
        !client
        || !this.#official(client)
        || !client.authenticated
        || client.origin !== body.origin
        || this.#normalizePublicKey(body.publicKey) !== client.publicKey
      ) {
        return this.#send(res, failure("FORBIDDEN", "Binding does not match the authenticated profile."), 403);
      }
      this.#nativeBindings.set(client.id, client.publicKey as string);
      this.#rememberLaunchHint(client);
      return this.#send(res, { ok: true });
    }

    const extensionId = this.#header(req, "x-joko-browser-extension", "x-my-browser-extension");
    const origin = this.#header(req, "x-joko-browser-origin", "x-my-browser-origin") || `chrome-extension://${extensionId}`;
    const id = this.#header(req, "x-joko-browser-client", "x-my-browser-client");
    if (
      hostHeader !== `127.0.0.1:${this.#port}`
      || req.method === "OPTIONS"
      || !/^[a-zA-Z0-9._-]{1,200}$/u.test(extensionId || "")
      || !/^[a-f0-9-]{36}$/u.test(id || "")
      || !(origin === `chrome-extension://${extensionId}` || /^safari-web-extension:\/\/[a-zA-Z0-9.-]+$/u.test(origin))
      || (req.headers.origin && req.headers.origin !== origin)
    ) {
      return this.#send(res, failure("FORBIDDEN", "Only an extension origin can connect."), 403);
    }

    const clientId = id as string;
    let client = this.#clients.get(clientId);
    if (client && (client.origin !== origin || client.extensionId !== extensionId)) {
      return this.#send(res, failure("IDENTITY_CHANGED", "Reconnect with the correct browser profile."), 403);
    }

    if (req.method === "GET" && req.url === "/health") {
      for (const [key, candidate] of this.#clients) {
        if (this.#now() - candidate.seen > 180_000 && ![...this.#jobs.values()].some((job) => job.clientId === key)) {
          this.#closeClientSocket(key, 4409, "SESSION_EXPIRED");
          this.#observeConnection(candidate);
          this.#clients.delete(key);
          this.#connectionStates.delete(key);
          this.#nativeBindings.delete(key);
          this.#clientTaskIds.delete(key);
        }
      }
      if (!client && this.#clients.size >= 16) {
        return this.#send(res, failure("TOO_MANY_BROWSERS", "Close unused browser connections."), 429);
      }
      const keyHeader = this.#header(req, "x-joko-browser-key", "x-my-browser-key");
      const publicKey = keyHeader === undefined ? client?.publicKey || null : this.#normalizePublicKey(keyHeader);
      const proof = this.#header(req, "x-joko-browser-proof", "x-my-browser-proof") ?? null;
      const familyHeader = this.#header(req, "x-joko-browser-family", "x-my-browser-family");
      const family = (["chrome", "edge", "safari"] as const).find((item) => item === familyHeader);
      const installedHeader = this.#header(req, "x-joko-browser-installed-version", "x-my-browser-installed-version") || "";
      const installedVersion = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(installedHeader) ? installedHeader : null;
      if (!client) {
        client = {
          id: clientId,
          origin,
          extensionId: extensionId as string,
          browser: family ?? "chrome",
          version: "",
          installedVersion,
          seen: this.#now(),
          handshakeStartedAt: this.#now(),
          publicKey: null,
          authenticated: false,
          challenge: null,
          session: null,
          trusted: false
        };
      }
      if (this.#clients.has(clientId)) this.#observeConnection(client);
      if (!this.#live(client)) client.handshakeStartedAt = this.#now();
      client.browser = family ?? client.browser;
      client.version = String(this.#header(req, "x-joko-browser-version", "x-my-browser-version") || "").slice(0, 30);
      const boot = this.#header(req, "x-joko-browser-boot", "x-my-browser-boot");
      if (typeof boot === "string" && /^[0-9a-f-]{36}$/iu.test(boot)) {
        if (client.boot && client.boot !== boot) {
          this.#closeClientSocket(client.id, 4409, "BROWSER_RESTARTED");
          this.#clientTaskIds.delete(client.id);
          this.#endJobsOf(client.id);
        }
        client.boot = boot;
      }
      client.installedVersion = installedVersion;
      client.seen = this.#now();
      if (keyHeader !== undefined && publicKey !== client.publicKey) {
        this.#closeClientSocket(client.id, 4409, "SESSION_CHANGED");
        this.#clientTaskIds.delete(client.id);
        this.#endJobsOf(client.id);
        client.handshakeStartedAt = client.seen;
        client.provenFamily = undefined;
        client.publicKey = publicKey;
        client.authenticated = false;
        client.challenge = null;
        client.session = null;
      }
      if (
        publicKey
        && client.challenge
        && client.challenge.expires > this.#now()
        && client.challenge.publicKey === publicKey
        && this.#verifyProof(publicKey, client.challenge.value, proof)
      ) {
        client.authenticated = true;
        client.provenFamily = family;
        this.#rememberLaunchHint(client);
      }
      client.challenge = publicKey
        ? {
            value: crypto.randomBytes(32).toString("base64url"),
            expires: this.#now() + 10_000,
            publicKey
          }
        : null;
      client.trusted = this.#approved(client);
      this.#clients.set(clientId, client);
      const authRequired = client.version === BROWSER_EXTENSION_WIRE_VERSION;
      const sessionAllowed = this.#sessionReady(client);
      const nativeRequired = this.#official(client) && authRequired && !this.#boundCredential(client);
      if (sessionAllowed && !client.session) client.session = crypto.randomUUID();
      this.#observeConnection(client);
      return this.#send(res, {
        ok: true,
        host: this.#options.hostId,
        protocol: BROWSER_EXTENSION_PROTOCOL_NUMBER,
        version: this.#compatible(client.version) ? client.version : BROWSER_EXTENSION_WIRE_VERSION,
        installedVersion: this.#options.installedVersion,
        extensionId,
        clientId,
        pairing_required: !sessionAllowed,
        native_binding_required: nativeRequired,
        auth_required: authRequired,
        capabilities: sessionAllowed && authRequired
          ? ["ws-v1", ...(this.#options.onOpenTask ? ["open-task-v1"] : [])]
          : [],
        ...(client.challenge ? { challenge: client.challenge.value } : {}),
        ...(sessionAllowed ? { session: client.session } : {})
      });
    }

    if (client) this.#observeConnection(client);
    if (
      !client
      || !this.#sessionReady(client)
      || !client.session
      || !this.#live(client)
      || !this.#compatible(client.version)
      || this.#header(req, "x-joko-browser-session", "x-my-browser-session") !== client.session
    ) {
      return this.#send(res, failure("SESSION_CHANGED", "Reconnect the Joko browser extension."), 409);
    }

    client.seen = this.#now();
    this.#observeConnection(client);

    if (req.url === "/ws/ticket" && req.method === "POST") {
      const now = this.#now();
      for (const [key, item] of this.#wsTickets) {
        if (item.expiresAt <= now) this.#wsTickets.delete(key);
      }
      if (this.#wsTickets.size >= WS_TICKET_MAX) {
        const oldest = this.#wsTickets.keys().next().value;
        if (oldest !== undefined) this.#wsTickets.delete(oldest);
      }
      const ticket = crypto.randomBytes(32).toString("base64url");
      this.#wsTickets.set(ticket, {
        ticket,
        clientId,
        origin: client.origin,
        session: client.session,
        expiresAt: now + WS_TICKET_TTL_MS
      });
      return this.#send(res, { ok: true, ticket });
    }

    if (req.url === "/open-task" && req.method === "POST") {
      if (!this.#options.onOpenTask) {
        return this.#send(res, failure("UNSUPPORTED", "This Joko host cannot focus a task window."), 501);
      }
      const original = client, session = original.session, boot = original.boot;
      const body = (await this.#readBody(req, 16_384)).value;
      const taskId = normalizeTaskId(body.taskId);
      if (!taskId) return this.#send(res, failure("INVALID_TASK", "Invalid task id."), 400);
      const current = () => !this.#closed && !res.destroyed && this.#clients.get(clientId) === original
        && session === original.session && boot === original.boot && this.#sessionReady(original) && this.#live(original)
        && this.#compatible(original.version) && this.#hasClientTaskId(clientId, taskId);
      if (!current()) {
        return this.#send(res, failure("FORBIDDEN", "This browser has no recent activity for that task."), 403);
      }
      let opened = false;
      try {
        opened = (await this.#options.onOpenTask(taskId, current)) === true && current();
      } catch {
        return this.#send(res, failure("WINDOW_UNAVAILABLE", "Joko window is unavailable."), 503);
      }
      if (!opened) return this.#send(res, failure("WINDOW_UNAVAILABLE", "Joko window is unavailable."), 503);
      return this.#send(res, { ok: true });
    }

    if (req.method === "GET" && (req.url === "/poll" || req.url === "/poll?nowait=1")) {
      const job = this.#take(clientId);
      if (job || req.url === "/poll?nowait=1") return this.#send(res, { job });
      if (this.#waiting.has(clientId)) {
        return this.#send(res, failure("BUSY", "This profile is already polling."), 429);
      }
      const cleanup = () => {
        clearTimeout(timer);
        if (this.#waiting.get(clientId) === waiter) this.#waiting.delete(clientId);
      };
      const waiter = () => {
        cleanup();
        this.#send(res, { job: this.#take(clientId) });
      };
      const timer = setTimeout(waiter, this.#options.pollTimeout ?? 20_000);
      this.#waiting.set(clientId, waiter);
      res.on("close", cleanup);
      return;
    }

    if (req.method !== "POST" || !["/ack", "/authorize", "/result"].includes(req.url ?? "")) {
      return this.#send(res, failure("NOT_FOUND", "Unknown endpoint."), 404);
    }

    const body = (await this.#readBody(req, req.url === "/result" ? 32_000_000 : 512_000)).value;
    const jobId = String(body.id);
    const job = this.#jobs.get(jobId);
    if (!job || job.clientId !== clientId || job.state !== (req.url === "/ack" ? "delivered" : "acknowledged")) {
      return this.#send(res, failure("JOB_EXPIRED", "Do not execute this job."), 409);
    }

    if (req.url === "/ack" || req.url === "/authorize") {
      const gate = this.#gate(job.action, req.url === "/authorize" ? body.url : job.payload.url);
      if (!gate.ok) {
        const result = this.#jobFailure(job, gate.error, gate.message);
        this.#finish(job, result);
        return this.#send(res, result, 403);
      }
      if (req.url === "/ack") job.state = "acknowledged";
      return this.#send(res, { ok: true, policy: this.#policy });
    }

    let result = body.result as Record<string, unknown>;
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      result = this.#jobFailure(job, "INVALID_RESULT", "Invalid browser result. Verify before retrying.");
    }
    if (job.action === "tabs" && !result.error) {
      const listed = Array.isArray(result.tabs) ? result.tabs : [];
      const tabs = listed.slice(0, 100) as Array<Record<string, unknown>>;
      result = {
        ...result,
        ok: true,
        ...(listed.length > tabs.length ? { truncated: true } : {}),
        tabs: tabs.map((tab) => {
          if (this.#gate("text", tab.url).ok) return tab;
          const row: Record<string, unknown> = { id: tab.id, redacted: true };
          if (["loading", "complete", "unloaded"].includes(tab.status as string)) row.status = tab.status;
          if (["ADDRESS_UNVERIFIED", "TAB_ACCESS_FAILED"].includes(tab.error as string)) row.error = tab.error;
          return row;
        })
      };
    } else if (!result.error && result.url && !this.#gate(job.action, result.url).ok) {
      result = this.#jobFailure(job, "REDIRECT_BLOCKED", "No content returned from a blocked destination.");
    }
    if (result.error && !["not_executed", "executed", "unknown"].includes(result.execution as string)) {
      result = { ...result, execution: this.#jobFailure(job, "", "").execution };
    }
    this.#finish(job, result);
    return this.#send(res, { ok: true });
  }

  #sendWsJson(ws: WebSocket, value: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(value));
    } catch {
      // Socket closed concurrently.
    }
  }

  #hasQueuedJob(clientId: string): boolean {
    for (const job of this.#jobs.values()) {
      if (job.state === "queued" && job.clientId === clientId) return true;
    }
    return false;
  }

  #notifyJobAvailable(clientId: string): void {
    const entry = this.#sockets.get(clientId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) return;
    this.#sendWsJson(entry.ws, { type: "job_available" });
  }

  #closeClientSocket(clientId: string, code: number, reason: string): void {
    const entry = this.#sockets.get(clientId);
    if (!entry) return;
    entry.replaced = true;
    this.#sockets.delete(clientId);
    if (this.#sockets.size === 0) this.#stopWsPingTimer();
    try {
      entry.ws.close(code, reason);
    } catch {
      try {
        entry.ws.terminate();
      } catch {
        // Ignore termination failure.
      }
    }
  }

  #stopWsPingTimer(): void {
    if (!this.#wsPingTimer) return;
    clearInterval(this.#wsPingTimer);
    this.#wsPingTimer = null;
  }

  #ensureWsPingTimer(): void {
    if (this.#wsPingTimer || this.#closed) return;
    const intervalMs = this.#options.wsPingIntervalMs ?? WS_PING_INTERVAL_DEFAULT_MS;
    const pongTimeoutMs = this.#options.wsPongTimeoutMs ?? WS_PONG_TIMEOUT_DEFAULT_MS;
    if (intervalMs <= 0) return;
    this.#wsPingTimer = setInterval(() => {
      if (this.#sockets.size === 0 || this.#closed) {
        this.#stopWsPingTimer();
        return;
      }
      const now = this.#now();
      for (const [clientId, entry] of [...this.#sockets]) {
        const client = this.#clients.get(clientId);
        if (!client || !this.#sessionReady(client) || client.session !== entry.session || !this.#compatible(client.version)) {
          this.#closeClientSocket(clientId, 4409, "SESSION_CHANGED");
          continue;
        }
        if (entry.ws.readyState !== WebSocket.OPEN || now - entry.lastPongAt > pongTimeoutMs) {
          try {
            entry.ws.terminate();
          } catch {
            // Ignore termination failure.
          }
          continue;
        }
        this.#sendWsJson(entry.ws, { type: "ping", ts: now });
      }
    }, intervalMs);
    this.#wsPingTimer.unref?.();
  }

  #consumeWsTicket(suppliedTicket: string, clientId: string, session: string, origin: string): boolean {
    const now = this.#now();
    const suppliedBuf = Buffer.from(suppliedTicket);
    let matchedKey: string | null = null;
    for (const [key, item] of this.#wsTickets) {
      if (item.expiresAt <= now) {
        this.#wsTickets.delete(key);
        continue;
      }
      const expectedBuf = Buffer.from(item.ticket);
      if (expectedBuf.length === suppliedBuf.length && crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
        matchedKey = key;
      }
    }
    if (!matchedKey) return false;
    const item = this.#wsTickets.get(matchedKey);
    this.#wsTickets.delete(matchedKey);
    return Boolean(item && item.expiresAt > now && item.clientId === clientId && item.session === session && item.origin === origin);
  }

  #hasActiveWsTicketForOrigin(origin: string): boolean {
    const now = this.#now();
    for (const [key, item] of this.#wsTickets) {
      if (item.expiresAt <= now) {
        this.#wsTickets.delete(key);
        continue;
      }
      if (item.origin === origin) return true;
    }
    return false;
  }

  #rejectUpgrade(socket: Duplex, status = "403 Forbidden"): void {
    try {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    } catch {
      // Ignore write error on closing socket.
    }
    socket.destroy();
  }

  #handleWsUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const wss = this.#wss;
    if (this.#closed || !wss) return this.#rejectUpgrade(socket, "503 Service Unavailable");
    if (req.url !== "/ws" || req.headers.host !== `127.0.0.1:${this.#port}`) {
      return this.#rejectUpgrade(socket);
    }
    const upgradeOrigin = this.#header(req, "origin");
    const isExtensionOrigin = typeof upgradeOrigin === "string" && (
      /^chrome-extension:\/\/[a-zA-Z0-9._-]{1,200}$/u.test(upgradeOrigin)
      || /^safari-web-extension:\/\/[a-zA-Z0-9.-]+$/u.test(upgradeOrigin)
    );
    if (!isExtensionOrigin || !this.#hasActiveWsTicketForOrigin(upgradeOrigin)) {
      return this.#rejectUpgrade(socket);
    }
    if (wss.clients.size >= WS_CLIENT_MAX) {
      return this.#rejectUpgrade(socket, "429 Too Many Requests");
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let authedEntry: ClientSocket | null = null;
      const authTimeoutMs = this.#options.wsAuthTimeoutMs ?? WS_AUTH_TIMEOUT_DEFAULT_MS;
      const authTimer = setTimeout(() => {
        if (!authedEntry) {
          try {
            ws.close(4403, "AUTH_TIMEOUT");
          } catch {
            ws.terminate();
          }
        }
      }, authTimeoutMs);
      authTimer.unref?.();

      const cleanupSocket = () => {
        clearTimeout(authTimer);
        if (!authedEntry) return;
        const entry = authedEntry;
        authedEntry = null;
        if (this.#sockets.get(entry.clientId) !== entry) return;
        this.#sockets.delete(entry.clientId);
        if (this.#sockets.size === 0) this.#stopWsPingTimer();
        if (entry.replaced || this.#closed) return;
        const client = this.#clients.get(entry.clientId);
        if (!client) return;
        const hasInFlightJob = [...this.#jobs.values()].some((job) => job.clientId === entry.clientId);
        if (!hasInFlightJob && !this.#waiting.has(entry.clientId)) {
          client.seen = Math.min(client.seen, this.#now() - 35_001);
          this.#observeConnection(client);
        }
      };

      ws.on("close", cleanupSocket);
      ws.on("error", () => cleanupSocket());
      ws.on("message", (raw) => {
        let msg: Record<string, unknown>;
        try {
          const text = typeof raw === "string" ? raw : raw.toString("utf8");
          const parsed = JSON.parse(text) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          msg = parsed as Record<string, unknown>;
        } catch {
          if (!authedEntry) ws.close(4400, "INVALID_FRAME");
          return;
        }

        if (!authedEntry) {
          clearTimeout(authTimer);
          const cid = typeof msg.clientId === "string" ? msg.clientId : "";
          const sess = typeof msg.session === "string" ? msg.session : "";
          const ticket = typeof msg.ticket === "string" ? msg.ticket : "";
          const client = this.#clients.get(cid);
          const valid = msg.type === "auth"
            && Boolean(client)
            && client!.origin === upgradeOrigin
            && this.#sessionReady(client!)
            && client!.session === sess
            && this.#compatible(client!.version)
            && this.#consumeWsTicket(ticket, cid, sess, upgradeOrigin);
          if (!valid || !client) {
            ws.close(4403, "FORBIDDEN");
            return;
          }
          const existing = this.#sockets.get(cid);
          if (existing) {
            existing.replaced = true;
            this.#sockets.delete(cid);
            try {
              existing.ws.close(4000, "REPLACED");
            } catch {
              existing.ws.terminate();
            }
          }
          const now = this.#now();
          authedEntry = { ws, clientId: cid, session: sess, lastPongAt: now, replaced: false };
          this.#sockets.set(cid, authedEntry);
          client.seen = now;
          this.#observeConnection(client);
          this.#ensureWsPingTimer();
          this.#sendWsJson(ws, { type: "auth_ok" });
          if (this.#hasQueuedJob(cid)) this.#sendWsJson(ws, { type: "job_available" });
          return;
        }

        const client = this.#clients.get(authedEntry.clientId);
        if (!client || !this.#sessionReady(client) || client.session !== authedEntry.session || !this.#compatible(client.version)) {
          ws.close(4409, "SESSION_CHANGED");
          return;
        }
        if (msg.type === "pong" || msg.type === "ping") {
          const now = this.#now();
          authedEntry.lastPongAt = now;
          client.seen = now;
          this.#observeConnection(client);
          if (msg.type === "ping") {
            this.#sendWsJson(ws, { type: "pong", ts: typeof msg.ts === "number" ? msg.ts : now });
          }
        }
      });
    });
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("BRIDGE_STOPPED");
    if (this.#server) return;
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      for (const candidate of this.#options.ports ?? BROWSER_EXTENSION_DEFAULT_PORTS) {
        const srv = http.createServer((req, res) => {
          this.#route(req, res).catch(() =>
            this.#send(res, failure("INVALID_REQUEST", "Invalid bridge request."), 400)
          );
        });
        srv.requestTimeout = 30_000;
        srv.headersTimeout = 10_000;
        srv.on("upgrade", (req, socket, head) => this.#handleWsUpgrade(req, socket, head));
        try {
          await new Promise<void>((resolve, reject) => {
            srv.once("error", reject);
            srv.listen(candidate, "127.0.0.1", resolve);
          });
          if (this.#closed) {
            srv.closeAllConnections();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
            throw new Error("BRIDGE_STOPPED");
          }
          this.#server = srv;
          this.#wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
          const address = srv.address();
          this.#port = typeof address === "object" && address ? address.port : candidate;
          this.#options.log?.info("browser extension bridge listening", {
            port: this.#port,
            hostId: this.#options.hostId
          });
          return;
        } catch (error) {
          srv.close();
          if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        }
      }
      throw Object.assign(new Error("All browser extension loopback ports are occupied."), {
        code: "BRIDGE_PORTS_BUSY"
      });
    })();
    try {
      await this.#starting;
    } finally {
      this.#starting = null;
    }
  }

  #startFailure(error: unknown): BrowserExtensionFailure {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (this.#closed) {
      return failure("BRIDGE_STOPPED", "This browser connection was closed. Check the Joko browser extension is enabled.");
    }
    return failure(
      code === "BRIDGE_PORTS_BUSY"
        ? "BRIDGE_PORTS_BUSY"
        : code === "EACCES" || code === "EPERM"
          ? "BRIDGE_LISTEN_DENIED"
          : "BRIDGE_START_FAILED",
      error instanceof Error ? error.message : String(error)
    );
  }

  getPolicy(): BrowserExtensionPolicy {
    return this.#policy;
  }

  setTrustedClients(clients: unknown): { readonly ok: true } {
    if (!Array.isArray(clients) || clients.length > 16) throw new Error("Invalid paired browsers.");
    this.#pins = clients.filter(
      (item): item is BrowserExtensionTrustedClient =>
        Boolean(item)
        && typeof item === "object"
        && typeof (item as BrowserExtensionTrustedClient).id === "string"
        && typeof (item as BrowserExtensionTrustedClient).origin === "string"
        && typeof (item as BrowserExtensionTrustedClient).extensionId === "string"
        && (!(item as BrowserExtensionTrustedClient).origin.startsWith("chrome-extension://")
          || this.#knownIds.has((item as BrowserExtensionTrustedClient).extensionId))
    );
    for (const client of this.#clients.values()) {
      client.trusted = this.#approved(client);
      this.#observeConnection(client);
      if (!this.#sessionReady(client)) {
        this.#closeClientSocket(client.id, 4403, "UNTRUSTED");
        this.#clientTaskIds.delete(client.id);
        this.#endJobsOf(client.id);
      }
    }
    return { ok: true };
  }

  async status(): Promise<BrowserExtensionBridgeStatus | BrowserExtensionFailure> {
    try {
      await this.start();
    } catch (error) {
      return this.#startFailure(error);
    }
    for (const client of this.#clients.values()) this.#observeConnection(client);
    return {
      ok: true,
      hadConnectedClient: this.#hadConnectedClient,
      version: this.#options.installedVersion,
      protocol: BROWSER_EXTENSION_PROTOCOL_NUMBER,
      port: this.#port,
      extension_connected: this.#connected().length > 0,
      extension_ids: [...this.#knownIds],
      policy: this.#policy,
      pending: this.#jobs.size,
      clients: [...this.#clients.values()].filter((client) => this.#live(client)).map((client) => this.#publicClient(client))
    };
  }

  connectedClients(): BrowserExtensionClientInfo[] {
    return this.#connected().map((client) => this.#publicClient(client));
  }

  pauseForUpdate(): { readonly settled: Promise<unknown>; readonly release: () => void } {
    this.#updatePaused = true;
    return {
      settled: Promise.allSettled([...this.#activeActions]),
      release: () => {
        this.#updatePaused = false;
      }
    };
  }

  async act(
    action: unknown,
    payloadInput: unknown = {},
    options?: BrowserExtensionActOptions
  ): Promise<BrowserExtensionJobResult> {
    if (this.#updatePaused) {
      return {
        ...failure("BRIDGE_UPDATING", "The browser connection is updating. This operation was not sent."),
        execution: "not_executed"
      };
    }
    const pending = this.#actAccepted(action, payloadInput, options);
    this.#activeActions.add(pending);
    try {
      return await pending;
    } finally {
      this.#activeActions.delete(pending);
    }
  }

  async #actAccepted(
    action: unknown,
    payloadInput: unknown,
    options?: BrowserExtensionActOptions
  ): Promise<BrowserExtensionJobResult> {
    try {
      await this.start();
    } catch (error) {
      return this.#startFailure(error);
    }
    let payload: BrowserExtensionJobPayload;
    try {
      payload = validateBrowserExtensionJob(action, payloadInput);
    } catch (error) {
      return failure("INVALID_ARGS", error instanceof Error ? error.message : "Invalid browser action.");
    }
    const kind = action as BrowserExtensionAction;
    const gate = this.#gate(kind, payload.url);
    if (!gate.ok) return { ...gate };
    const until = this.#now() + (this.#options.connectWait ?? 6_000);
    while (!this.#connected().length && this.#now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const candidates = this.#connected();
    const client = payload.browser
      ? candidates.find((candidate) => candidate.id === payload.browser)
      : candidates.length === 1
        ? candidates[0]
        : null;
    if (!client) {
      return {
        ...failure(
          candidates.length > 1 && !payload.browser ? "BROWSER_REQUIRED" : "EXTENSION_DISCONNECTED",
          candidates.length > 1
            ? "Choose a browser connection id; never guess the account/profile."
            : "Open Joko browser settings to install, enable, or reconnect the browser extension."
        ),
        clients: candidates.map((candidate) => this.#publicClient(candidate))
      };
    }
    const original = options?.originalClient;
    if (original && (client.id !== original.id || client.boot !== original.boot || client.origin !== original.origin
      || client.extensionId !== original.extensionId || (client.publicKey ?? undefined) !== original.publicKey)) {
      return failure("BROWSER_RESTARTED", "The browser connection changed. Check its tabs before retrying.");
    }
    if (this.#jobs.size >= 16) return failure("BRIDGE_BUSY", "Wait for browser tasks to finish.");
    const taskId = normalizeTaskId(options?.taskId);
    return new Promise((resolve) => {
      const job: Job = {
        id: crypto.randomUUID(),
        action: kind,
        payload,
        ...(taskId ? { taskId } : {}),
        clientId: client.id,
        state: "queued",
        resolve,
        created: this.#now()
      };
      job.cancelDeadline = (this.#options.scheduleJobDeadline ?? realJobDeadline)(
        () => this.#finish(
          job,
          this.#jobFailure(job, "BROWSER_TIMEOUT", "Verify an unknown operation; it will not be replayed.")
        ),
        options?.readTimeoutMs !== undefined && (kind === "evaluate" || kind === "extract")
          ? Math.max(1, Math.min(this.#options.jobTimeout ?? 45_000, options.readTimeoutMs))
          : Math.max(
            this.#options.jobTimeout ?? 45_000,
            kind === "wait"
              ? (Number(payload.timeMs) || 0) + (typeof payload.timeoutMs === "number" ? payload.timeoutMs : 30_000) + 15_000
              : 0
          )
      );
      this.#jobs.set(job.id, job);
      this.#waiting.get(client.id)?.();
      this.#notifyJobAvailable(client.id);
    });
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      this.#options.log?.info("browser extension bridge closing", {
        port: this.#port,
        clients: this.#clients.size
      });
    }
    this.#closed = true;
    for (const client of this.#clients.values()) clearTimeout(client.observation);
    this.#stopWsPingTimer();
    this.#wsTickets.clear();
    for (const clientId of [...this.#sockets.keys()]) {
      this.#closeClientSocket(clientId, 1001, "BRIDGE_STOPPED");
    }
    this.#clientTaskIds.clear();
    for (const job of [...this.#jobs.values()]) {
      this.#finish(
        job,
        this.#jobFailure(job, "BRIDGE_STOPPED", "Check the page before repeating an interrupted action.")
      );
    }
    for (const waiter of [...this.#waiting.values()]) waiter();
    if (this.#wss) {
      const wss = this.#wss;
      this.#wss = null;
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // Ignore termination error.
        }
      }
      wss.close();
    }
    if (this.#server) {
      const server = this.#server;
      this.#server = null;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      this.#port = 0;
    }
  }
}

export const isBrowserExtensionInteraction = isBrowserExtensionInteractAction;
