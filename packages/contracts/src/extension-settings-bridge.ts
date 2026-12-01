import type { ExtensionOAuthAuthorization } from "./gen/joko/v1/extension_oauth_pb.js";
import type { ExtensionDirectoryPickerPage } from "./gen/joko/v1/extension_pb.js";

export const EXTENSION_SECRET_CHECK_FAILED = "SECRET_CHECK_FAILED";

export function isExtensionHostLocale(value: unknown): value is "en" | "zh-CN" | "en-XA" {
  return value === "en" || value === "zh-CN" || value === "en-XA";
}

export interface ExtensionSettingsDirectoryChoice {
  readonly name: string; readonly title?: string; readonly initialPage: ExtensionDirectoryPickerPage;
  browse(input: { readonly entryId?: string; readonly pageToken?: string; readonly directoryPath?: string }): Promise<ExtensionDirectoryPickerPage>;
}

export interface ExtensionSettingsHost {
  readonly locale?: string;
  confirm(title: string, body: string, signal: AbortSignal): Promise<boolean>;
  authorize(authorization: ExtensionOAuthAuthorization, expiresAt: number, signal: AbortSignal): Promise<{
    readonly state: string; readonly code?: string; readonly error?: string;
  }>;
  openLibrary(signal: AbortSignal): Promise<void>;
  chooseDirectory?(choice: ExtensionSettingsDirectoryChoice, signal: AbortSignal): Promise<string | undefined>;
}

export type ExtensionSettingsCall =
  | { readonly kind: "context.get" | "agent-models.get" | "image-models.get" | "routing.get" | "setup.get" | "setup.begin" | "setup.complete" | "oauth.get" | "connections.get" | "library.open" }
  | { readonly kind: "routing.set"; readonly revision: string; readonly dataJson: string }
  | { readonly kind: "directory.pick"; readonly title?: string }
  | { readonly kind: "setup.field"; readonly fieldId: string; readonly value: string | boolean }
  | { readonly kind: "secret.set"; readonly fieldId: string; readonly value: string }
  | { readonly kind: "secret.clear"; readonly fieldId: string }
  | { readonly kind: "secret.check"; readonly key: string; readonly value: string }
  | { readonly kind: "oauth.connect"; readonly key: string; readonly scopes?: readonly string[] }
  | { readonly kind: "oauth.change"; readonly key: string; readonly action: "remove" | "default" | "clearClient"; readonly accountId?: string }
  | { readonly kind: "connections.set"; readonly key: string; readonly host: string; readonly label?: string; readonly value: string }
  | { readonly kind: "connections.change"; readonly key: string; readonly action: "remove" | "default"; readonly connectionId: string };

export interface ExtensionSettingsBridgeRequest {
  readonly type: "joko:extension-settings-request";
  readonly version: 1;
  readonly id: string;
  readonly command: ExtensionSettingsCall;
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const field = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9._:-]{0,127}$/u.test(value);
const secret = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 65_536 && !value.includes("\0");
const keys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every(key => allowed.includes(key));

export function parseExtensionSettingsBridgeRequest(value: unknown): ExtensionSettingsBridgeRequest | undefined {
  if (!object(value) || !keys(value, ["type", "version", "id", "command"]) || value.type !== "joko:extension-settings-request"
    || value.version !== 1 || typeof value.id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(value.id) || !object(value.command)) return undefined;
  const call = value.command;
  let valid = false;
  switch (call.kind) {
    case "directory.pick": valid = keys(call, ["kind", "title"]) && (call.title === undefined || typeof call.title === "string" && call.title.length <= 160 && !/[\u0000-\u001f]/u.test(call.title)); break;
    case "context.get": case "agent-models.get": case "image-models.get": case "routing.get": case "setup.get": case "setup.begin": case "setup.complete": case "oauth.get": case "connections.get": case "library.open":
      valid = keys(call, ["kind"]); break;
    case "routing.set": valid = keys(call, ["kind", "revision", "dataJson"]) && typeof call.revision === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(call.revision)
      && typeof call.dataJson === "string" && call.dataJson.length <= 65_536; break;
    case "setup.field": valid = keys(call, ["kind", "fieldId", "value"]) && field(call.fieldId)
      && (typeof call.value === "boolean" || typeof call.value === "string" && call.value.length <= 8_192); break;
    case "secret.set": valid = keys(call, ["kind", "fieldId", "value"]) && field(call.fieldId) && secret(call.value); break;
    case "secret.clear": valid = keys(call, ["kind", "fieldId"]) && field(call.fieldId); break;
    case "secret.check": valid = keys(call, ["kind", "key", "value"]) && field(call.key) && secret(call.value); break;
    case "oauth.connect": valid = keys(call, ["kind", "key", "scopes"]) && field(call.key) && (call.scopes === undefined
      || Array.isArray(call.scopes) && call.scopes.length <= 32 && call.scopes.every(scope => typeof scope === "string" && scope.length > 0 && scope.length <= 256)); break;
    case "oauth.change": valid = keys(call, ["kind", "key", "action", "accountId"]) && field(call.key)
      && ["remove", "default", "clearClient"].includes(String(call.action))
      && (call.action === "clearClient" ? call.accountId === undefined : typeof call.accountId === "string" && call.accountId.length > 0 && call.accountId.length <= 64); break;
    case "connections.set": valid = keys(call, ["kind", "key", "host", "label", "value"]) && field(call.key) && secret(call.value)
      && typeof call.host === "string" && call.host.length > 0 && call.host.length <= 253 && (call.label === undefined || typeof call.label === "string" && call.label.length <= 80); break;
    case "connections.change": valid = keys(call, ["kind", "key", "action", "connectionId"]) && field(call.key)
      && ["remove", "default"].includes(String(call.action)) && typeof call.connectionId === "string" && call.connectionId.length > 0 && call.connectionId.length <= 64; break;
  }
  return valid ? value as unknown as ExtensionSettingsBridgeRequest : undefined;
}

const EXTENSION_SETTINGS_SDK_FACTORY = String.raw`(checkableSecrets => {
  "use strict";
  for (const key of ["localStorage", "sessionStorage", "indexedDB", "caches", "Worker", "SharedWorker", "BroadcastChannel", "WebSocket", "EventSource", "RTCPeerConnection", "webkitRTCPeerConnection"]) {
    try { Object.defineProperty(window, key, { get() { throw new Error("Ambient settings capability is unavailable."); }, configurable: false }); } catch (_) {}
  }
  for (const key of ["serviceWorker", "credentials", "clipboard"]) try { Object.defineProperty(navigator, key, { get() { throw new Error("Ambient settings capability is unavailable."); } }); } catch (_) {}
  try { navigator.sendBeacon = () => false; } catch (_) {}
  try { Object.defineProperty(window, "console", { value: Object.freeze({ log() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {} }) }); } catch (_) {}
  const pending = new Map(), sensitive = new Set(), draftSecrets = new Map(); let sequence = 0, revision, closed = false;
  const marker = Symbol.for("joko.extension-settings-mobile.transport"), ready = "joko:extension-settings-ready";
  const protect = value => {
    if (typeof value !== "string" || !value) return;
    // The routing guard already rejects any value containing a tracked string.
    for (const secret of sensitive) if (value.includes(secret)) return;
    if (sensitive.size >= 64) throw new Error("Reopen settings before entering more secrets.");
    sensitive.add(value);
  };
  const protectDraft = (target, value) => {
    if (typeof value !== "string") return;
    const previous = draftSecrets.get(target);
    if (!value) {
      if (previous !== undefined && previous.length < 4) draftSecrets.delete(target);
      return;
    }
    if (previous !== undefined) {
      // Replace incremental typing prefixes on the same input so 1-char prefixes never poison /kv saves,
      // while preserving a longer secret if script clears or truncates the field.
      if (value.startsWith(previous) || previous.length < 4) draftSecrets.set(target, value);
      return;
    }
    if (draftSecrets.size >= 64) return;
    draftSecrets.set(target, value);
  };
  const hasTrackedSecrets = () => sensitive.size > 0 || draftSecrets.size > 0;
  const routingContainsSecret = raw => {
    if (typeof raw !== "string" || raw.length > 65536) throw new Error("Plugin parameters are invalid.");
    const includesSecret = text => {
      for (const secret of sensitive) if (text.includes(secret)) return true;
      for (const secret of draftSecrets.values()) if (secret && text.includes(secret)) return true;
      return false;
    };
    if (includesSecret(raw)) return true;
    try {
      JSON.parse(raw);
      for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
        if (token.includes("\\") && includesSecret(JSON.parse(token))) return true;
      }
    } catch (_) { throw new Error("Plugin parameters are invalid."); }
    return false;
  };
  addEventListener("input", event => { if (event.target && event.target.type === "password") protectDraft(event.target, event.target.value); }, true);
  const call = command => new Promise((resolve, reject) => {
    if (closed || pending.size >= 16) { reject(new Error("Settings are unavailable or busy.")); return; }
    if (command.kind === "secret.set" || command.kind === "secret.check" || command.kind === "connections.set") protect(command.value);
    if (command.kind === "routing.set" && hasTrackedSecrets() && routingContainsSecret(command.dataJson)) { reject(new Error("Secrets cannot be saved as plugin parameters.")); return; }
    const random = new Uint8Array(16); crypto.getRandomValues(random);
    const id = "settings_" + (++sequence) + "_" + Array.from(random, byte => byte.toString(16).padStart(2, "0")).join("");
    const send = () => parent.postMessage({ type: "joko:extension-settings-request", version: 1, id, command }, "*");
    const timer = setTimeout(() => { const item = pending.get(id); if (!item) return; pending.delete(id); removeEventListener(ready, send); reject(new Error("Settings result is unknown. Inspect the original operation before retrying.")); }, command.kind === "oauth.connect" ? 310000 : command.kind === "directory.pick" ? 150000 : 60000);
    pending.set(id, { resolve, reject, timer, send });
    if (window.ReactNativeWebView && !window[marker]) addEventListener(ready, send, { once: true }); else send();
  });
  addEventListener("message", event => {
    if (event.source !== parent) return;
    const data = event.data;
    if (!data || data.type !== "joko:extension-settings-response" || data.version !== 1 || typeof data.id !== "string") return;
    const item = pending.get(data.id); if (!item) return; pending.delete(data.id); clearTimeout(item.timer); removeEventListener(ready, item.send);
    if (data.ok === true) item.resolve(data.result); else item.reject(new Error(typeof data.message === "string" ? data.message : "Settings request failed."));
  });
  addEventListener("pagehide", () => { closed = true; for (const item of pending.values()) { clearTimeout(item.timer); removeEventListener(ready, item.send); item.reject(new Error("Settings closed.")); } pending.clear(); sensitive.clear(); draftSecrets.clear(); }, { once: true });
  Object.defineProperty(window, "joko", { value: Object.freeze({ settings: call }), writable: false, configurable: false });
  const originalFetch = window.fetch.bind(window);
  const jsonResponse = (result, status = 200) => new Response(JSON.stringify(result, (_key, value) => typeof value === "bigint" ? value.toString(10) : value),
    { status, headers: { "content-type": "application/json" } });
  const settingsUrl = target => {
    if (typeof target !== "string" || target.startsWith("//")) return;
    const base = globalThis[Symbol.for("joko.extension.surface.base")] || "https://settings.joko.invalid/";
    const url = new URL(target, base);
    if (url.origin === new URL(base).origin || url.origin === location.origin) return url;
  };
  const settingsFetch = window.fetch = async (input, init) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    const url = settingsUrl(target);
    if (!url || !/^\/(kv|app-context|agent-models|media-models|secrets|permissions|oauth|connections|pick)(\/|$)/.test(url.pathname)) return originalFetch(input, init);
    if (url.username || url.password) throw new Error("Settings URL credentials are not allowed.");
    const signal = init && init.signal !== undefined ? init.signal : input && input.signal;
    const assertNotAborted = () => {
      if (signal && signal.aborted) throw signal.reason === undefined ? new DOMException("The operation was aborted.", "AbortError") : signal.reason;
    };
    const dispatch = command => { assertNotAborted(); return call(command); };
    assertNotAborted();
    const method = String(init && init.method || input && input.method || "GET").toUpperCase();
    const imageModels = url.pathname === "/media-models";
    if (url.pathname === "/agent-models" || imageModels) {
      const headers = { "cache-control": "no-store", "content-type": "application/json" };
      if (method !== "GET") return new Response(null, { status: 405, headers });
      if (url.hash || (imageModels ? url.searchParams.toString() !== "type=image" : url.search)) return new Response(null, { status: 400, headers });
      try {
        const result = await dispatch({ kind: imageModels ? "image-models.get" : "agent-models.get" });
        assertNotAborted();
        const status = result.ok ? 200 : result.errorCode === "PERMISSION_DENIED" ? 403 : 503;
        return new Response(JSON.stringify(result), { status, headers });
      } catch {
        assertNotAborted();
        return new Response(JSON.stringify({ ok: false, errorCode: "NOT_AVAILABLE", message: "Model catalog unavailable." }), { status: 503, headers });
      }
    }
    let body = init && init.body, command, authorConnectionHost, deleteConnection = false;
    if (body === undefined && input && typeof input.clone === "function" && method !== "GET" && method !== "HEAD") body = await input.clone().text();
    if (typeof body === "string" && body.length > 65536) throw new Error("Settings request is too large.");
    const json = () => typeof body === "string" ? JSON.parse(body || "{}") : {};
    if (url.search || url.hash) throw new Error("Settings query is not supported.");
    if (url.pathname === "/app-context" && method === "GET") command = { kind: "context.get" };
    else if (url.pathname === "/pick" && method === "POST") {
      const request = json();
      if (request.mode !== "directory" || request.deposit !== true || Object.keys(request).some(key => !["mode", "deposit", "title"].includes(key))) throw new Error("Only an explicitly chosen directory read deposit is supported.");
      command = { kind: "directory.pick", ...(request.title === undefined ? {} : { title: request.title }) };
    }
    else if (url.pathname === "/kv") {
      if (method === "GET") {
        const result = await dispatch({ kind: "routing.get" });
        assertNotAborted();
        revision = result.revision;
        return new Response(result.dataJson, { headers: { "content-type": "application/json" } });
      }
      if (method === "PUT") { if (revision === undefined) revision = (await dispatch({ kind: "routing.get" })).revision; command = { kind: "routing.set", revision, dataJson: JSON.stringify(json()) }; }
    } else if (url.pathname === "/secrets" && method === "GET") {
      const result = await dispatch({ kind: "setup.get" });
      const secrets = { ...result.secrets };
      for (const key of checkableSecrets) {
        if (Object.hasOwn(secrets, key)) secrets[key] = { ...secrets[key], checkSupported: true };
      }
      return jsonResponse({ ...result, secrets });
    }
    else if (url.pathname === "/permissions" && method === "GET") command = { kind: "setup.get" };
    else if (url.pathname === "/permissions" && method === "POST") command = { kind: "setup.complete" };
    else if (url.pathname === "/oauth" && method === "GET") command = { kind: "oauth.get" };
    else if (url.pathname === "/connections" && method === "GET") command = { kind: "connections.get" };
    else {
      const secret = /^\/secrets\/([a-z][a-z0-9_]{0,31})(\/check)?$/.exec(url.pathname);
      const oauth = /^\/oauth\/([a-z][a-z0-9_]{0,31})\/(connect|remove|default|clearClient)$/.exec(url.pathname);
      const connection = /^\/connections\/([a-z][a-z0-9_]{0,31})(?:\/(remove|default))?$/.exec(url.pathname);
      const connectionPath = /^\/connections\/([a-z][a-z0-9_]{0,31})\/([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(url.pathname);
      if (secret) command = secret[2] && method === "POST" ? { kind: "secret.check", key: secret[1], value: json().value }
        : method === "PUT" ? { kind: "secret.set", fieldId: "network-secret:" + secret[1], value: json().value }
        : method === "DELETE" ? { kind: "secret.clear", fieldId: "network-secret:" + secret[1] } : undefined;
      else if (oauth && method === "POST") command = oauth[2] === "connect" ? { kind: "oauth.connect", key: oauth[1], ...(json().scopes ? { scopes: json().scopes } : {}) }
        : { kind: "oauth.change", key: oauth[1], action: oauth[2], ...(json().accountId ? { accountId: json().accountId } : {}) };
      else if (connection && method === "POST") {
        const request = json();
        if (connection[2]) command = { kind: "connections.change", key: connection[1], action: connection[2], connectionId: request.connectionId };
        else {
          const authorToken = request.value === undefined && typeof request.token === "string";
          if (authorToken && typeof request.host === "string") authorConnectionHost = request.host.trim().toLowerCase();
          command = { kind: "connections.set", key: connection[1], host: request.host,
            value: authorToken ? request.token : request.value, ...(request.label ? { label: request.label } : {}) };
        }
      } else if (connectionPath && method === "DELETE") {
        command = { kind: "connections.change", key: connectionPath[1], action: "remove", connectionId: connectionPath[2] };
        deleteConnection = true;
      }
    }
    if (!command) throw new Error("Settings endpoint is not supported.");
    try {
      const result = await dispatch(command);
      if (command.kind === "routing.set") revision = result.revision;
      if (command.kind === "secret.set") {
        assertNotAborted();
        return new Response(null, { status: 204 });
      }
      if (deleteConnection) return new Response(null, { status: 204 });
      if (authorConnectionHost !== undefined) {
        const slot = result?.slots?.find(slot => slot.key === command.key);
        const saved = slot?.connections?.find(connection => connection.host === authorConnectionHost && connection.configured);
        if (!saved || typeof saved.connectionId !== "string" || !saved.connectionId) throw new Error("Plugin connection receipt is unavailable.");
        const connection = { id: saved.connectionId, host: saved.host, isDefault: saved.isDefault,
          ...(saved.label ? { label: saved.label } : {}) };
        return jsonResponse({ ...result, ok: true, connection });
      }
      return jsonResponse(result);
    } catch (error) {
      if (command.kind === "secret.check" && !(signal && signal.aborted) && error?.message === "${EXTENSION_SECRET_CHECK_FAILED}") {
        return jsonResponse({ error: "${EXTENSION_SECRET_CHECK_FAILED}" }, 502);
      }
      throw error;
    }
  };
  if (window.ReactNativeWebView && typeof window.XMLHttpRequest === "function") {
    // Only the asynchronous parameter read shares the guarded Fetch path. All
    // other requests keep the native XHR behavior under the document CSP.
    window.XMLHttpRequest = class extends window.XMLHttpRequest {
      #read;
      open(method, input, ...options) {
        const previous = this.#read;
        clearTimeout(previous?.timer);
        previous?.controller?.abort();
        let url;
        try { url = settingsUrl(String(input)); } catch (_) {}
        const allowed = String(method).toUpperCase() === "GET" && (options[0] === undefined || Boolean(options[0]))
          && options[1] == null && options[2] == null && url?.pathname === "/kv" && !url.search && !url.hash && !url.username && !url.password;
        const read = allowed ? { url: url.href, state: 1, text: "", json: null } : undefined;
        this.#read = read;
        const wasOpened = super.readyState === 1;
        try { super.open(method, read?.url ?? input, ...options); }
        catch (error) { this.#read = undefined; throw error; }
        if (read && this.#read === read && wasOpened && previous?.state !== 1) this.dispatchEvent(new Event("readystatechange"));
      }
      get readyState() { return this.#read?.state ?? super.readyState; }
      get status() { return this.#read ? this.#read.response?.status ?? 0 : super.status; }
      get statusText() { return this.#read ? this.#read.response?.statusText ?? "" : super.statusText; }
      get responseURL() { return this.#read ? this.#read.response ? this.#read.url : "" : super.responseURL; }
      get responseText() {
        if (!this.#read) return super.responseText;
        if (this.responseType !== "" && this.responseType !== "text") throw new DOMException("Response is not text.", "InvalidStateError");
        return this.#read.text;
      }
      get response() {
        const read = this.#read;
        if (!read) return super.response;
        if (this.responseType === "json") return read.state === 4 ? read.json : null;
        return read.text;
      }
      getResponseHeader(name) { return this.#read ? this.#read.response?.headers.get(name) ?? null : super.getResponseHeader(name); }
      getAllResponseHeaders() {
        if (!this.#read) return super.getAllResponseHeaders();
        return Array.from(this.#read.response?.headers ?? [], ([name, value]) => name + ": " + value + "\r\n").join("");
      }
      send(body) {
        const read = this.#read;
        if (!read) return super.send(body);
        if (read.state !== 1 || read.controller) throw new DOMException("Request is not open.", "InvalidStateError");
        if (!["", "text", "json"].includes(this.responseType)) {
          this.#read = undefined;
          return super.send(body);
        }
        read.controller = new AbortController();
        if (this.timeout > 0) read.timer = setTimeout(() => this.#finish(read, "timeout"), this.timeout);
        this.dispatchEvent(new ProgressEvent("loadstart"));
        if (!this.#active(read)) return;
        void settingsFetch(read.url, { signal: read.controller.signal }).then(async response => {
          if (!this.#active(read)) return;
          read.response = response;
          read.state = 2; this.dispatchEvent(new Event("readystatechange"));
          if (!this.#active(read)) return;
          const text = await response.text();
          if (!this.#active(read)) return;
          read.text = text;
          if (this.responseType === "json") try { read.json = JSON.parse(text); } catch (_) {}
          read.state = 3; this.dispatchEvent(new Event("readystatechange"));
          if (!this.#active(read)) return;
          read.loaded = new TextEncoder().encode(text).byteLength;
          this.dispatchEvent(new ProgressEvent("progress", { loaded: read.loaded }));
          this.#finish(read, "load");
        }).catch(() => this.#finish(read, "error"));
      }
      abort() {
        const read = this.#read;
        if (!read) return super.abort();
        if (read.controller) this.#finish(read, "abort");
        if (this.#read === read && read.state === 4) {
          Object.assign(read, { state: 0, response: undefined, text: "", json: null });
        }
      }
      #active(read) { return this.#read === read && read.state > 0 && read.state < 4; }
      #finish(read, type) {
        if (!this.#active(read)) return;
        clearTimeout(read.timer);
        if (type !== "load") {
          read.controller.abort();
          Object.assign(read, { response: undefined, text: "", json: null });
        }
        read.state = 4; this.dispatchEvent(new Event("readystatechange"));
        if (this.#read !== read || read.state !== 4) return;
        const progress = { loaded: type === "load" ? read.loaded : 0 };
        this.dispatchEvent(new ProgressEvent(type, progress));
        if (this.#read === read && read.state === 4) this.dispatchEvent(new ProgressEvent("loadend", progress));
      }
    };
  }
})`;

/** It runs before the author's first script, with keys from the installed settings surface. */
export function extensionSettingsSdkSource(checkableSecrets: readonly string[]): string {
  return `${EXTENSION_SETTINGS_SDK_FACTORY}(${JSON.stringify(checkableSecrets)});`;
}

export const EXTENSION_SETTINGS_SDK_SOURCE = extensionSettingsSdkSource([]);
