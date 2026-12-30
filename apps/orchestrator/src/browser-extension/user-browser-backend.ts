import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isWithin } from "@joko/core/policy";
import { browserReadFunction, browserScrollReceipt, DEFAULT_BROWSER_SCROLL_PIXELS, resolveBrowserScroll, readBrowserDocumentText, extractBrowserDocument,
  validateExtractSpec, validatePageGuard, type BrowserPageGuard, type BrowserPageTextSpec, type BrowserExtractResult, type BrowserExtractSpec } from "@joko/tool-browser";
import { isSecretPage } from "../input-handoff/secretTaint.js";

import type {
  BrowserExtensionBridge,
  BrowserExtensionClientInfo,
  BrowserExtensionJobResult
} from "./bridge.js";

import { checkBrowserExtensionTarget } from "./policy.js";
import type { UserBrowserLauncher, UserBrowserState } from "./user-browser-launcher.js";

export interface UserBrowserPageControl {
  readonly bridge: BrowserExtensionBridge;
  readonly pluginId: string;
  readonly pluginName: string;
}

export interface UserBrowserBackendOptions extends UserBrowserLauncher {
  readonly getLauncher?: (control: UserBrowserPageControl) => UserBrowserLauncher;
  readonly getPageControl: () => UserBrowserPageControl | null;
  readonly getUnavailableReason?: () => "plugin-missing" | "plugin-updating" | "plugin-selection-required";
  readonly resolveUploadFile?: (artifactOrPath: string) => Promise<{
    readonly fileName: string;
    readonly mimeType: string;
    readonly bytes: Uint8Array;
  }>;
  readonly uploadRoots?: readonly string[];
  readonly now?: () => number;
  readonly reconnectWaitMs?: number;
  readonly getDeviceName?: () => string;
  readonly startupWaitMs?: number;
  readonly launchCooldownMs?: number;
}

export interface UserBrowserCallRequest {
  readonly action: string;
  readonly profile?: string;
  readonly url?: string;
  readonly targetId?: string;
  readonly label?: string;
  readonly limit?: number;
  readonly maxChars?: number;
  readonly selector?: string;
  readonly frame?: string;
  readonly interactive?: boolean;
  readonly fullPage?: boolean;
  readonly ref?: string;
  readonly type?: "png" | "jpeg";
  readonly filter?: string;
  readonly clear?: boolean;
  readonly accept?: boolean;
  readonly promptText?: string;
  readonly paths?: readonly string[];
  readonly inputRef?: string;
  readonly proxyServer?: string;
  readonly proxyAllowedHostnames?: readonly string[];
  readonly taskId?: string;
  readonly request?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly pageText?: BrowserPageTextSpec;
  readonly extract?: BrowserExtractSpec;
  readonly recipeGuard?: BrowserPageGuard;
  readonly loginProbe?: boolean;
  readonly passive?: boolean;
  readonly temporary?: symbol;
}

export interface UserBrowserRecipeTarget {
  readonly supportsPageScripts: boolean;
  readonly profile: string;
  readonly clientId: string;
  readonly targetId?: string;
  readonly assertCurrent: () => void;
  readonly checkGuard: (guard: BrowserPageGuard, timeoutMs?: number, taskId?: string) => Promise<boolean>;
}

function documentExtractionSource(input: object): string {
  const data = JSON.stringify(JSON.stringify(input));
  return `(${extractBrowserDocument.toString()})(document.documentElement, JSON.parse(${data}))`;
}

export interface UserBrowserCallResult {
  readonly ok: boolean;
  readonly action: string;
  readonly errorCode?: string;
  readonly message?: string;
  readonly data?: Record<string, unknown>;
}

interface TargetRecord {
  readonly targetId: string;
  readonly alias: string;
  temporary?: symbol;
  label?: string;
  readonly clientId: string;
  readonly tabId: number;
  url: string;
  title?: string;
}

export const USER_BROWSER_PARITY_VERSION = "0.4.43";
const USER_BROWSER_SCROLL_VERSION = "0.4.76";
export const USER_BROWSER_CHUNKED_UPLOAD_VERSION = "0.4.61";
const USER_BROWSER_FRAMES_VERSION = "0.4.61";

export const USER_BROWSER_BASE_CAPABILITIES = Object.freeze({
  evaluate: false,
  screenshot: false,
  network: false,
  upload: false,
  dialog: false,
  console: false,
  pdf: false,
  focus: false,
  close: false,
  trustedInput: false,
  pointer: false,
  rawProtocol: false
});

export const USER_BROWSER_PARITY_CAPABILITIES = Object.freeze({
  evaluate: true,
  screenshot: true,
  network: true,
  upload: true,
  dialog: true,
  console: true,
  pdf: false,
  focus: true,
  close: true,
  trustedInput: false,
  pointer: true,
  rawProtocol: false
});

const CHROME_FAILURE_CAUSES = new Set([
  "FRAME_NOT_READY", "PERMISSION_DENIED", "TAB_OR_WINDOW_GONE", "PAGE_UNAVAILABLE",
  "CAPTURE_RATE_LIMITED", "BROWSER_BUSY", "SCRIPT_CONNECTION_LOST", "UNKNOWN"
]);
const UPLOAD_BATCH_BYTES_MAX = 30_000_000;
const UPLOAD_CHUNK_BYTES = 4_000_000;
const UPLOAD_CHUNKED_BYTES_MAX = 1024 * 1024 * 1024;
const DEFAULT_RECONNECT_WAIT_MS = 8_000;
const DEFAULT_LAUNCH_COOLDOWN_MS = 60_000;

const NOT_CONFIGURED_MESSAGE =
  "No enabled browser extension connection is configured. Enable the Joko browser extension before selecting My browser.";
const DISCONNECTED_MESSAGE =
  "The browser extension is not connected yet. Check that the Joko browser extension is installed, enabled, and paired.";
const BROWSER_RUNNING_DISCONNECTED_MESSAGE =
  "The user browser is already running, but the Joko browser extension is disconnected. Wake or enable the extension in the browser rather than relaunching.";
const LAUNCH_COOLDOWN_DISCONNECTED_MESSAGE =
  "A browser launch was attempted recently while the extension remained disconnected. Check the browser extension status before retrying.";
const UNPAIRED_MESSAGE =
  "The browser extension reached Joko, but pairing or native binding is not complete yet.";

const AUTHENTICATING_MESSAGE = "The browser extension reached Joko but authentication timed out. Check the extension status and try again.";
const STATUS_AUTHENTICATION_WAIT_MS = 5_000;

function connectionState(clients: readonly BrowserExtensionClientInfo[]) {
  if (clients.some(client => client.connected)) return "connected";
  if (clients.some(client => client.authenticationPending)) return "authenticating";
  if (clients.some(client => !client.trusted)) return "pairing-required";
  return "disconnected";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function extensionAtLeast(version: string | null | undefined, wanted: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version ?? "");
  if (!match) return false;
  const want = wanted.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const diff = Number(match[index + 1]) - want[index]!;
    if (diff !== 0) return diff > 0;
  }
  return true;
}

export function extensionSupportsParity(version: string | null | undefined): boolean {
  return extensionAtLeast(version, USER_BROWSER_PARITY_VERSION);
}

export function userBrowserCapabilities(
  control: UserBrowserPageControl | null,
  profile?: string
): Readonly<Record<keyof typeof USER_BROWSER_BASE_CAPABILITIES, boolean>> {
  const all = control?.bridge.connectedClients() ?? [];
  const clients = profile ? matchProfile(all, profile) : all;
  return clients.length === 0 || clients.some((client) => extensionSupportsParity(client.version))
    ? USER_BROWSER_PARITY_CAPABILITIES
    : USER_BROWSER_BASE_CAPABILITIES;
}

function matchProfile<T extends { readonly id: string }>(clients: readonly T[], profile: string): T[] {
  const exact = clients.filter((client) => client.id === profile);
  return exact.length > 0 ? exact : clients.filter((client) => client.id.startsWith(profile));
}

function actionOk(action: string, data: Record<string, unknown>): UserBrowserCallResult {
  return { ok: true, action, data };
}

function actionFailed(
  action: string,
  message: string,
  errorCode = "BROWSER_RUNTIME_ACTION_FAILED",
  data?: Record<string, unknown>
): UserBrowserCallResult {
  return { ok: false, action, errorCode, message, ...(data === undefined ? {} : { data }) };
}

export class UserBrowserBackend {
  readonly kind = "user-browser" as const;
  readonly #options: UserBrowserBackendOptions;
  readonly #targets = new Map<string, TargetRecord>();
  readonly #sessionTabs = new Map<string, Map<string, TargetRecord>>();
  readonly #clientIdentities = new Map<string, BrowserExtensionClientInfo>();
  readonly #everReady = new Set<string>();
  #nextAlias = 1;
  #activeBridge?: BrowserExtensionBridge;
  #disposed = false;
  #lastFailedLaunchAt: number | null = null;
  #preparing: {
    waiters: Set<{ current: () => boolean; launch: boolean }>;
    promise: Promise<string | undefined>;
  } | null = null;

  constructor(options: UserBrowserBackendOptions) {
    this.#options = options;
  }

  /** Inspect the selected installation without launching a browser or sending a page job. */
  assertBatchSupported(request: UserBrowserCallRequest): void {
    const { action, request: act } = request;
    const target = typeof act?.targetId === "string" ? act.targetId : request.targetId;
    const profile = request.profile ?? this.#resolveTarget(target)?.clientId;
    const caps = userBrowserCapabilities(this.#options.getPageControl(), profile);
    const unsupported = () => {
      const name = action === "act" ? `act:${String(act?.kind)}` : action;
      throw new Error(`The selected browser extension does not support ${name}. No batch actions ran.`);
    };
    switch (action) {
      case "cdp": if (!caps.rawProtocol) unsupported(); break;
      case "requests": case "responseBody": if (!caps.network) unsupported(); break;
      case "screenshot": case "console": case "dialog": case "focus": case "close":
        if (!caps[action]) unsupported();
        break;
      case "act":
        if (act?.kind === "saveResource") unsupported();
        if (act?.kind === "close" && !caps.close) unsupported();
        if (act?.kind === "evaluate" && !caps.evaluate) unsupported();
        if ((act?.kind === "clickCoords" || act?.kind === "drag" || act?.kind === "resize") && !caps.pointer) unsupported();
        break;
    }
  }

  /** A saved recipe follows an installation. A trial follows one connection and tab. */
  bindRecipeTarget(id?: string, profile?: string): UserBrowserRecipeTarget {
    const control = this.#options.getPageControl();
    const unavailable = () => new Error("The original extension profile or target is no longer available.");
    if (!control || this.#disposed) throw unavailable();
    if (this.#activeBridge !== control.bridge) {
      this.#resetTargets();
      this.#activeBridge = control.bridge;
    }
    const record = this.#resolveTarget(id);
    if (id && (!record || record.temporary)) throw unavailable();
    const picked = this.#pickClient("recipe", control, profile ?? record?.clientId);
    if (!picked.ok) throw new Error(picked.result.message ?? unavailable().message);
    const clientId = picked.clientId;
    const client = this.#clientIdentities.get(clientId);
    if (!client || record && record.clientId !== clientId) throw unavailable();
    const identity = crypto.createHash("sha256").update(JSON.stringify([
      control.pluginId, clientId, client.origin, client.publicKey
    ])).digest("hex");
    const assertCurrent = () => {
      const current = this.#options.getPageControl();
      if (this.#disposed || current?.bridge !== control.bridge || current.pluginId !== control.pluginId
        || this.#activeBridge !== control.bridge) throw unavailable();
      const clients = this.#connectedClients(control);
      const matches = matchProfile(clients, profile ?? clientId);
      const active = matches.length === 1 ? matches[0] : undefined;
      if (!active || active.id !== clientId || active.boot !== client.boot || active.origin !== client.origin
        || active.publicKey !== client.publicKey || active.version !== client.version
        || record && this.#targets.get(record.targetId) !== record) throw unavailable();
    };
    return {
      clientId, profile: "user-browser:" + identity, assertCurrent, supportsPageScripts: extensionSupportsParity(client.version),
      ...(record ? { targetId: record.targetId } : {}),
      checkGuard: async (guard, timeoutMs = 10_000, taskId) => {
        assertCurrent();
        if (!record || !this.#parity(control, clientId)) return false;
        // The same exact URL, unique visible selector and text check as guarded
        // extraction, with no fields and no records returned to the caller.
        const probe = documentExtractionSource({ guard: validatePageGuard(guard), fields: {}, limit: 0 });
        const job = await this.#pageJob(control, record, "evaluate", { fn: `() => ${probe}.ok` }, taskId, timeoutMs);
        assertCurrent();
        return job.ok && job.result === true && record.url === guard.url;
      }
    };
  }

  /** Revalidate a cached read without launching a browser or evaluating the page again. */
  capturePageReader(id: string, profile?: string): (() => Promise<void>) | undefined {
    const control = this.#options.getPageControl();
    const record = this.#resolveTarget(id);
    if (!control || !record || record.temporary || this.#disposed) return;
    const url = record.url;
    const current = () => {
      if (this.#disposed || this.#activeBridge !== control.bridge || this.#options.getPageControl()?.bridge !== control.bridge) return false;
      const clients = this.#connectedClients(control).filter(client => client.connected);
      const candidates = profile ? matchProfile(clients, profile) : clients.filter(client => client.id === record.clientId);
      return candidates.length === 1 && candidates[0]!.id === record.clientId && this.#resolveTarget(id) === record
        && record.url === url && !isSecretPage(url);
    };
    if (!current()) return;
    return async () => {
      const unavailable = () => new Error("The original extension tab changed or is no longer readable.");
      if (!current()) throw unavailable();
      const listed = await control.bridge.act("tabs", { browser: record.clientId, limit: 100 },
        { originalClient: this.#clientIdentities.get(record.clientId) });
      if (!listed.ok || !current() || !Array.isArray(listed.tabs)) throw unavailable();
      const matches = (listed.tabs as Array<Record<string, unknown>>).filter(tab => tab?.["id"] === record.tabId);
      if (matches.length !== 1 || matches[0]!["redacted"] || matches[0]!["url"] !== url) throw unavailable();
    };
  }

  async call(request: UserBrowserCallRequest, assertCurrent?: () => void): Promise<UserBrowserCallResult> {
    if (this.#disposed) {
      return actionFailed(request.action, "User browser backend is disposed.", "BROWSER_RUNTIME_UNAVAILABLE");
    }
    try {
      const bridge = this.#options.getPageControl()?.bridge;
      if (this.#activeBridge !== bridge) {
        this.#resetTargets();
        this.#activeBridge = bridge;
      }
      const current = () => {
        if (this.#disposed || this.#options.getPageControl()?.bridge !== bridge) return false;
        try { assertCurrent?.(); return true; } catch { return false; }
      };
      if (!current()) return actionFailed(request.action, "Browser authority changed.", "BROWSER_RUNTIME_UNAVAILABLE");
      const disconnectedMessage = this.#needsConnection(request) ? await this.#ensureConnected(request, current) : undefined;
      if (!current()) return actionFailed(request.action, "Browser plugin changed or the request was cancelled.", "BROWSER_RUNTIME_UNAVAILABLE");
      const result = await this.#dispatch(request, current, disconnectedMessage);
      if (!current()) return actionFailed(request.action, "Browser plugin changed. Check the page before retrying.", "BROWSER_RUNTIME_UNAVAILABLE");
      this.#noteSessionTab(request, result);
      return result;
    } catch (error) {
      return actionFailed(request.action, error instanceof Error ? error.message : String(error));
    }
  }

  async clearSessionMarks(sessionId: string): Promise<void> {
    this.#activeBridge?.retireTask(sessionId);
    const tabs = this.#sessionTabs.get(sessionId);
    this.#sessionTabs.delete(sessionId);
    const control = this.#options.getPageControl();
    if (!tabs || !control || control.bridge !== this.#activeBridge) return;
    for (const record of tabs.values()) {
      if (this.#disposed || this.#options.getPageControl()?.bridge !== control.bridge) return;
      const { clientId, tabId, targetId } = record;
      const client = this.#connectedClients(control).find(candidate => candidate.id === clientId);
      if (!client || !extensionSupportsParity(client.version) || this.#targets.get(targetId) !== record) continue;
      await control.bridge.act("unmark", { browser: clientId, tabId }, { taskId: sessionId, originalClient: client }).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#activeBridge = undefined;
    this.#resetTargets();
  }

  #resetTargets(): void {
    this.#targets.clear();
    this.#sessionTabs.clear();
    this.#clientIdentities.clear();
    this.#everReady.clear();
    this.#lastFailedLaunchAt = null;
    this.#preparing = null;
  }

  #deviceName(): string | undefined {
    try {
      return this.#options.getDeviceName?.().replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 128) || undefined;
    } catch { return undefined; }
  }

  #hostMessage(message: string, device = this.#deviceName()): string {
    return device ? `On ${device}, ${message[0]!.toLowerCase()}${message.slice(1)}` : message;
  }

  async #connection(control: UserBrowserPageControl, current: () => boolean, waitMs: number, forStatus = false) {
    const now = this.#options.now ?? Date.now;
    const started = now();
    const deadline = started + waitMs;
    const authDeadline = forStatus
      ? started + Math.min(this.#options.reconnectWaitMs ?? STATUS_AUTHENTICATION_WAIT_MS, STATUS_AUTHENTICATION_WAIT_MS)
      : deadline;
    for (;;) {
      if (!current()) return;
      const status = await control.bridge.status();
      if (!current()) return;
      if (!status.ok) return { status, state: "unavailable" } as const;
      const state = connectionState(status.clients);
      if (state === "connected") this.#observeClients(status.clients.filter(client => client.connected));
      const remaining = (state === "authenticating" ? authDeadline : deadline) - now();
      const waiting = state === "authenticating" || (forStatus && state === "disconnected" && this.#preparing);
      if (!waiting || remaining <= 0) return { status, state };
      await sleep(Math.min(250, remaining));
    }
  }

  #needsConnection(req: UserBrowserCallRequest): boolean {
    if (req.proxyServer !== undefined || req.proxyAllowedHostnames !== undefined || req.loginProbe
      || req.passive || (req.temporary && req.action === "close")) return false;
    switch (req.action) {
      case "tabs": case "start": return true;
      case "open": case "navigate":
        return Boolean(req.url && req.url.length <= 8_192 && checkBrowserExtensionTarget(req.action, req.url).ok)
          && (req.action === "open" || !req.targetId || Boolean(this.#resolveTarget(req.targetId)));
      case "snapshot": case "read": case "extract": case "act": case "focus": case "close":
      case "screenshot": case "console": case "requests": case "responseBody": case "dialog": case "upload":
        return Boolean(this.#resolveTarget(req.targetId));
      default: return false;
    }
  }

  async #ensureConnected(req: UserBrowserCallRequest, current: () => boolean): Promise<string | undefined> {
    const control = this.#options.getPageControl();
    if (!control || this.#connectedClients(control).length) return;
    const waiter = { current, launch: !req.profile };
    if (this.#preparing) {
      this.#preparing.waiters.add(waiter);
      return this.#preparing.promise;
    }
    const waiters = new Set([waiter]);
    const anyCurrent = (launch: boolean) => {
      for (const candidate of waiters) {
        if ((!launch || candidate.launch) && candidate.current()) return true;
      }
      return false;
    };
    const promise = this.#prepareBrowser(control, () => anyCurrent(false), () => anyCurrent(true))
      .finally(() => { if (this.#preparing?.waiters === waiters) this.#preparing = null; });
    this.#preparing = { waiters, promise };
    return promise;
  }

  async #prepareBrowser(control: UserBrowserPageControl, current: () => boolean, mayLaunch: () => boolean) {
    const now = this.#options.now ?? Date.now;
    const wait = this.#options.startupWaitMs ?? 35_000;
    const read = (ms = wait) => this.#connection(control, current, ms);
    const reason = (connection: Awaited<ReturnType<typeof read>>) => {
      if (connection?.state === "pairing-required") return this.#hostMessage(UNPAIRED_MESSAGE);
      if (connection?.state === "authenticating") return this.#hostMessage(AUTHENTICATING_MESSAGE);
      return undefined;
    };
    let connection = await read();
    if (connection?.state !== "disconnected" || !connection.status.ok || !current()) return reason(connection);
    const hadConnected = connection.status.hadConnectedClient === true || this.#everReady.size > 0;
    const launcher = this.#options.getLauncher?.(control) ?? this.#options;
    const inspect = async () => await launcher.inspectBrowserState?.() ?? { running: false };
    const shouldLeaveRunning = (state: UserBrowserState) =>
      state.running && state.hasWindow !== false && state.hasVisibleWindow !== false;
    let state = await inspect();
    if (!(state.running && state.hasWindow === false) && (hadConnected || state.running)) {
      const reconnectDeadline = now() + (this.#options.reconnectWaitMs ?? DEFAULT_RECONNECT_WAIT_MS);
      while (current() && now() < reconnectDeadline) {
        await sleep(Math.min(200, reconnectDeadline - now()));
        connection = await read();
        if (connection?.state !== "disconnected") return reason(connection);
      }
      if (!current()) return;
      state = await inspect();
    }
    connection = await read();
    if (connection?.state !== "disconnected") return reason(connection);
    if (shouldLeaveRunning(state)) return this.#hostMessage(BROWSER_RUNNING_DISCONNECTED_MESSAGE);
    if (!launcher.startBrowser) return;

    // A named profile can wait alongside a later unqualified call but cannot authorize a launch.
    const deadline = now() + wait;
    while (current() && !mayLaunch() && now() < deadline) {
      await sleep(Math.min(200, deadline - now()));
      connection = await read();
      if (connection?.state !== "disconnected") return reason(connection);
    }
    if (!mayLaunch()) return;
    const cooldown = this.#options.launchCooldownMs ?? DEFAULT_LAUNCH_COOLDOWN_MS;
    if (this.#lastFailedLaunchAt !== null && now() - this.#lastFailedLaunchAt < cooldown) {
      return this.#hostMessage(LAUNCH_COOLDOWN_DISCONNECTED_MESSAGE);
    }

    // The lookup can race a user opening their own window or the extension completing its handshake.
    state = await inspect();
    connection = await read();
    if (connection?.state !== "disconnected" || !mayLaunch()) return reason(connection);
    if (shouldLeaveRunning(state)) return this.#hostMessage(BROWSER_RUNNING_DISCONNECTED_MESSAGE);
    await launcher.startBrowser();
    const startupDeadline = now() + wait;
    while (current()) {
      connection = await read(Math.max(0, startupDeadline - now()));
      if (connection?.state !== "disconnected") return reason(connection);
      if (now() >= startupDeadline) {
        if (current()) this.#lastFailedLaunchAt = now();
        break;
      }
      await sleep(Math.min(200, startupDeadline - now()));
    }
    return this.#hostMessage(DISCONNECTED_MESSAGE);
  }

  #noteSessionTab(request: UserBrowserCallRequest, result: UserBrowserCallResult): void {
    const targetId = result.data?.targetId;
    if (!result.ok || !request.taskId || typeof targetId !== "string") return;
    const record = this.#targets.get(targetId);
    if (!record) return;
    let tabs = this.#sessionTabs.get(request.taskId);
    if (!tabs) {
      tabs = new Map();
      this.#sessionTabs.set(request.taskId, tabs);
    }
    tabs.set(record.targetId, record);
  }

  #unavailable() {
    const reason = this.#options.getUnavailableReason?.() ?? "plugin-missing";
    return {
      reason,
      message: reason === "plugin-updating"
        ? "The browser extension connection is updating and will resume automatically."
        : reason === "plugin-selection-required"
          ? "Select the browser extension connection in Settings before using My browser."
          : NOT_CONFIGURED_MESSAGE
    };
  }

  #control(action: string): { readonly ok: true; readonly control: UserBrowserPageControl } | { readonly ok: false; readonly result: UserBrowserCallResult } {
    const control = this.#options.getPageControl();
    if (!control) {
      return {
        ok: false,
        result: actionFailed(action, this.#unavailable().message, "BROWSER_RUNTIME_NOT_CONFIGURED")
      };
    }
    return { ok: true, control };
  }

  #connectedClients(control: UserBrowserPageControl): BrowserExtensionClientInfo[] {
    const clients = control.bridge.connectedClients();
    this.#observeClients(clients);
    return clients;
  }

  #observeClients(clients: readonly BrowserExtensionClientInfo[]): void {
    this.#forgetRestartedBrowsers(clients);
    for (const client of clients) {
      if (client.connected) {
        this.#everReady.add(client.id);
        this.#lastFailedLaunchAt = null;
      }
    }
  }

  #forgetTarget(record: TargetRecord): void {
    if (this.#targets.get(record.targetId) !== record) return;
    this.#targets.delete(record.targetId);
    for (const [taskId, tabs] of this.#sessionTabs) {
      tabs.delete(record.targetId);
      if (!tabs.size) this.#sessionTabs.delete(taskId);
    }
  }

  #forgetRestartedBrowsers(clients: readonly BrowserExtensionClientInfo[]): void {
    for (const client of clients) {
      const known = this.#clientIdentities.get(client.id);
      this.#clientIdentities.set(client.id, client);
      if (!known || (known.boot === client.boot && known.publicKey === client.publicKey && known.origin === client.origin)) continue;
      for (const record of this.#targets.values()) {
        if (record.clientId === client.id) this.#forgetTarget(record);
      }
    }
  }

  #parity(control: UserBrowserPageControl, clientId: string): boolean {
    return extensionSupportsParity(this.#connectedClients(control).find((client) => client.id === clientId)?.version);
  }

  #targetKey(clientId: string, tabId: number): string {
    const boot = this.#clientIdentities.get(clientId)?.boot;
    const suffix = `${boot ? `.${boot.slice(0, 8)}` : ""}:${tabId}`;
    for (let length = 8; length < clientId.length; length += 1) {
      const key = clientId.slice(0, length) + suffix;
      const holder = this.#targets.get(key);
      if (!holder || holder.clientId === clientId) return key;
    }
    return clientId + suffix;
  }

  #register(
    clientId: string,
    tab: { readonly id: number; readonly url: string; readonly title?: string },
    label?: string
  ): TargetRecord {
    const targetId = this.#targetKey(clientId, tab.id);
    let record = this.#targets.get(targetId);
    if (!record) {
      record = {
        targetId,
        alias: `t${this.#nextAlias++}`,
        clientId,
        tabId: tab.id,
        url: tab.url,
        ...(tab.title === undefined ? {} : { title: tab.title })
      };
      this.#targets.set(targetId, record);
    } else {
      record.url = tab.url;
      if (tab.title !== undefined) record.title = tab.title;
    }
    if (label) {
      for (const other of this.#targets.values()) {
        if (other !== record && other.label === label) delete other.label;
      }
      record.label = label;
    }
    return record;
  }

  #resolveTarget(id: string | undefined): TargetRecord | null {
    if (!id) return null;
    const control = this.#options.getPageControl();
    if (control) this.#forgetRestartedBrowsers(control.bridge.connectedClients());
    const direct = this.#targets.get(id);
    if (direct) return direct;
    for (const record of this.#targets.values()) {
      if (record.alias === id || record.label === id) return record;
    }
    const prefixed = [...this.#targets.values()].filter((record) => record.targetId.startsWith(id));
    return prefixed.length === 1 ? prefixed[0]! : null;
  }

  #describe(record: TargetRecord): Record<string, unknown> {
    return {
      targetId: record.targetId,
      suggestedTargetId: record.label ?? record.alias,
      tabId: record.alias,
      ...(record.label ? { label: record.label } : {}),
      url: record.url,
      ...(record.title !== undefined ? { title: record.title } : {}),
      browser: record.clientId
    };
  }

  #pickClient(
    action: string,
    control: UserBrowserPageControl,
    profile: string | undefined,
    disconnectedMessage = DISCONNECTED_MESSAGE
  ): { readonly ok: true; readonly clientId: string } | { readonly ok: false; readonly result: UserBrowserCallResult } {
    const clients = this.#connectedClients(control);
    if (clients.length === 0) {
      return { ok: false, result: actionFailed(action, disconnectedMessage, "BROWSER_RUNTIME_UNAVAILABLE") };
    }
    if (profile) {
      const matches = matchProfile(clients, profile);
      if (matches.length > 1) {
        return {
          ok: false,
          result: actionFailed(action, `Browser profile "${profile}" matches multiple connected profiles; specify the full id.`, "BROWSER_RUNTIME_INVALID_REQUEST")
        };
      }
      if (!matches[0]) {
        return {
          ok: false,
          result: actionFailed(action, `Browser profile "${profile}" was not found; call profiles to list connected browsers.`, "BROWSER_RUNTIME_INVALID_REQUEST")
        };
      }
      return { ok: true, clientId: matches[0].id };
    }
    if (clients.length === 1) return { ok: true, clientId: clients[0]!.id };
    return {
      ok: false,
      result: actionFailed(action, `${clients.length} browser profiles are connected; pass profile to select one.`, "BROWSER_RUNTIME_INVALID_REQUEST")
    };
  }

  #failureResult(action: string, job: BrowserExtensionJobResult): UserBrowserCallResult {
    const error = typeof job.error === "string" ? job.error : "BROWSER_EXTENSION_FAILED";
    const message = error === "DEBUGGER_NOT_ALLOWED" || error === "DEBUGGER_UNAVAILABLE"
      ? "The extension cannot request Chrome debugger access. Do not retry or ask the user to enable it. Ask whether to use the external browser before switching."
      : typeof job.message === "string" ? job.message : "Browser extension action failed.";
    const clients = Array.isArray(job.clients) ? job.clients.slice(0, 16).flatMap(client =>
      client && typeof client.id === "string" ? [{ id: client.id, browser: client.browser, version: client.version }] : []) : undefined;
    return {
      ok: false,
      action,
      errorCode: error === "EXTENSION_DISCONNECTED" || error === "BRIDGE_PORTS_BUSY"
        ? "BROWSER_RUNTIME_UNAVAILABLE"
        : "BROWSER_RUNTIME_ACTION_FAILED",
      message: `${error}:${message}`,
      data: {
        error,
        ...(typeof job.execution === "string" ? { execution: job.execution } : {}),
        ...(clients ? { clients } : {}),
        ...(typeof job.cause === "string" && CHROME_FAILURE_CAUSES.has(job.cause) ? { cause: job.cause } : {}),
        ...(job.reason ? { reason: job.reason } : {})
      }
    };
  }

  async #pageJob(
    control: UserBrowserPageControl,
    record: TargetRecord,
    kind: string,
    extra: Record<string, unknown> = {},
    taskId?: string,
    readTimeoutMs?: number
  ): Promise<BrowserExtensionJobResult> {
    const readsPage = ["extract", "evaluate", "text", "content", "requests", "responseBody", "console", "scroll", "wait"].includes(kind);
    const restricted = (url: string) => readsPage && (isSecretPage(url) || isSecretPage(record.url));
    const blocked = { ok: false, error: "PRIVATE_INPUT", message: "Page reads are paused during private input." };
    if (restricted(record.url)) return blocked;
    const current = () => this.#options.getPageControl()?.bridge === control.bridge && this.#resolveTarget(record.targetId) === record;
    if (!current()) return { ok: false, error: "TAB_CLOSED", execution: "not_executed" };
    const originalClient = this.#clientIdentities.get(record.clientId);
    const job = await control.bridge.act(
      kind,
      {
        url: record.url,
        browser: record.clientId,
        ...(this.#parity(control, record.clientId) ? { tabId: record.tabId } : {}),
        ...extra
      },
      { taskId, readTimeoutMs, originalClient }
    );
    if (!current()) return job.ok ? { ok: false, error: "TAB_CLOSED", execution: "unknown" } : job;
    if (restricted(typeof job.url === "string" ? job.url : record.url)) return blocked;
    if (job.ok) {
      if (typeof job.url === "string") record.url = job.url;
      if (typeof job.title === "string") record.title = job.title;
    } else if (job.error === "TAB_CLOSED" || job.cause === "TAB_OR_WINDOW_GONE") {
      this.#forgetTarget(record);
    }
    return job;
  }

  async #locate(
    action: string,
    control: UserBrowserPageControl,
    id: string | undefined,
    profile?: string
  ): Promise<{ readonly ok: true; readonly record: TargetRecord } | { readonly ok: false; readonly result: UserBrowserCallResult }> {
    const record = this.#resolveTarget(id);
    if (!record) {
      return {
        ok: false,
        result: actionFailed(
          action,
          id ? `Unknown targetId ${id}; call tabs or open first.` : "targetId is required; call tabs or open first.",
          "BROWSER_RUNTIME_INVALID_REQUEST"
        )
      };
    }
    if (profile) {
      const named = matchProfile(this.#connectedClients(control), profile);
      if (named.length !== 1 || named[0]!.id !== record.clientId) {
        return {
          ok: false,
          result: actionFailed(action, `Tab ${record.targetId} belongs to another connected browser profile.`, "BROWSER_RUNTIME_INVALID_REQUEST")
        };
      }
    }
    return { ok: true, record };
  }

  async #dispatch(req: UserBrowserCallRequest, current: () => boolean, disconnectedMessage?: string): Promise<UserBrowserCallResult> {
    switch (req.action) {
      case "status": return this.#handleStatus(req, false);
      case "doctor": return this.#handleStatus(req, true);
      case "start": return this.#handleStart(req, disconnectedMessage);
      case "stop": return actionOk(req.action, { ready: true, backend: this.kind, note: "Joko does not close the user's browser on stop." });
      case "profiles": return this.#handleProfiles(req);
      case "tabs": return this.#handleTabs(req, disconnectedMessage);
      case "open":
      case "navigate": return this.#handleOpen(req, disconnectedMessage);
      case "snapshot": return this.#handleSnapshot(req);
      case "read":
      case "extract": return this.#handleDocumentRead(req);
      case "act": return this.#handleAct(req, current);
      case "focus":
      case "close":
      case "screenshot":
      case "console":
      case "requests":
      case "responseBody":
      case "dialog":
      case "pdf": return this.#handleTabAction(req);
      case "upload": return this.#handleUpload(req);
      default:
        return actionFailed(req.action, `Action "${req.action}" is not supported by the user-browser backend.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
  }

  async #handleStatus(req: UserBrowserCallRequest, doctor: boolean): Promise<UserBrowserCallResult> {
    const control = this.#options.getPageControl();
    if (!control) {
      return actionOk(req.action, {
        ready: false,
        backend: this.kind,
        running: false,
        configured: false,
        ...this.#unavailable(),
        capabilities: userBrowserCapabilities(null)
      });
    }
    const current = () => !this.#disposed && this.#options.getPageControl()?.bridge === control.bridge;
    const connection = await this.#connection(control, current, Math.min(this.#options.reconnectWaitMs ?? 2_000, 2_000), true);
    if (!connection) return actionFailed(req.action, "Browser plugin changed.", "BROWSER_RUNTIME_UNAVAILABLE");
    const { status, state } = connection;
    if (!status.ok) {
      return actionOk(req.action, {
        ready: false,
        backend: this.kind,
        running: false,
        configured: true,
        plugin: control.pluginId,
        error: status.error,
        message: status.message,
        capabilities: userBrowserCapabilities(null)
      });
    }
    const clients = status.clients
      .filter((client) => client.connected)
      .map((client) => ({
        id: client.id,
        browser: client.browser,
        version: client.version,
        protocolVersion: client.protocolVersion,
        fullFeatures: extensionSupportsParity(client.version)
      }));
    const outdated = clients.filter(client => !client.fullFeatures).length;
    const deviceName = this.#deviceName();
    const message = state === "pairing-required" ? UNPAIRED_MESSAGE
      : state === "authenticating" ? AUTHENTICATING_MESSAGE : DISCONNECTED_MESSAGE;
    return actionOk(req.action, {
      ready: clients.length > 0,
      running: clients.length > 0,
      backend: this.kind,
      configured: true,
      plugin: control.pluginId,
      pluginName: control.pluginName,
      connected: clients.length > 0,
      clients,
      ...(deviceName ? { deviceName } : {}),
      ...(clients.length === 0 ? { message: this.#hostMessage(message, deviceName) } : {}),
      ...(state === "pairing-required" || state === "authenticating" ? { reason: state } : {}),
      ...(outdated ? { updateNote: `Update ${outdated} older browser extension(s) to ${USER_BROWSER_PARITY_VERSION} or newer for screenshots, uploads and page scripts.` } : {}),
      capabilities: userBrowserCapabilities(control),
      ...(doctor ? { port: status.port, extensionIds: status.extension_ids, pending: status.pending, targets: this.#targets.size } : {})
    });
  }

  async #handleStart(req: UserBrowserCallRequest, disconnectedMessage = DISCONNECTED_MESSAGE): Promise<UserBrowserCallResult> {
    if (req.proxyServer !== undefined || req.proxyAllowedHostnames !== undefined) {
      return actionFailed(req.action, "The user-browser backend does not support custom proxy startup; use external mode instead.", "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    if (this.#connectedClients(gate.control).length === 0) {
      return actionFailed(req.action, disconnectedMessage, "BROWSER_RUNTIME_UNAVAILABLE");
    }
    return actionOk(req.action, { ready: true, backend: this.kind, connected: true });
  }

  #handleProfiles(req: UserBrowserCallRequest): UserBrowserCallResult {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    const profiles = this.#connectedClients(gate.control).map((client) => ({
      id: client.id,
      name: client.id,
      browser: client.browser,
      version: client.version,
      connected: client.connected
    }));
    return actionOk(req.action, { backend: this.kind, profiles });
  }

  async #handleTabs(req: UserBrowserCallRequest, disconnectedMessage = DISCONNECTED_MESSAGE): Promise<UserBrowserCallResult> {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    const connected = this.#connectedClients(gate.control);
    const clients = req.profile ? matchProfile(connected, req.profile) : connected;
    if (req.profile && clients.length > 1) {
      return actionFailed(req.action, `Browser profile "${req.profile}" matches multiple connections.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    if (clients.length === 0 && req.profile && connected.length > 0) {
      return actionFailed(req.action, `Browser profile "${req.profile}" was not found.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    if (clients.length === 0) {
      return actionFailed(req.action, disconnectedMessage, "BROWSER_RUNTIME_UNAVAILABLE");
    }
    const tabs: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const complete = new Set<string>();
    for (const client of clients) {
      const listed = await gate.control.bridge.act("tabs", {
        browser: client.id,
        limit: Math.min(100, Math.max(1, req.limit ?? 50))
      }, { originalClient: client });
      if (this.#options.getPageControl()?.bridge !== gate.control.bridge) return actionFailed(req.action, "Browser plugin changed.");
      if (!listed.ok) return this.#failureResult(req.action, listed);
      if (listed.truncated !== true) complete.add(client.id);
      for (const tab of (Array.isArray(listed.tabs) ? listed.tabs : []) as Array<Record<string, unknown>>) {
        if (typeof tab.id !== "number") continue;
        if (tab.redacted || typeof tab.url !== "string") {
          const targetId = this.#targetKey(client.id, tab.id);
          const prior = this.#targets.get(targetId);
          if (prior) this.#forgetTarget(prior);
          tabs.push({
            targetId,
            redacted: true,
            browser: client.id,
            ...(tab.status ? { status: tab.status } : {}),
            ...(tab.error ? { error: tab.error } : {})
          });
          continue;
        }
        const record = this.#register(client.id, {
          id: tab.id,
          url: tab.url,
          ...(typeof tab.title === "string" ? { title: tab.title } : {})
        });
        seen.add(record.targetId);
        tabs.push({
          ...this.#describe(record),
          active: tab.active === true,
          ...(tab.status ? { status: tab.status } : {})
        });
      }
    }
    for (const [targetId, record] of this.#targets) {
      if (complete.has(record.clientId) && !seen.has(targetId)) this.#forgetTarget(record);
    }
    return actionOk(req.action, { backend: this.kind, tabs });
  }

  async #handleOpen(req: UserBrowserCallRequest, disconnectedMessage = DISCONNECTED_MESSAGE): Promise<UserBrowserCallResult> {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    if (!req.url) return actionFailed(req.action, "url is required.", "BROWSER_RUNTIME_INVALID_REQUEST");
    const existing = req.action === "navigate" ? this.#resolveTarget(req.targetId) : null;
    if (req.action === "navigate" && req.targetId && !existing) {
      return actionFailed(req.action, `Tab ${req.targetId} no longer exists; call tabs first.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const picked = this.#pickClient(req.action, gate.control, req.profile ?? existing?.clientId, disconnectedMessage);
    if (!picked.ok) return picked.result;
    if (req.temporary && !this.#parity(gate.control, picked.clientId)) {
      return actionFailed(req.action, "Temporary reads require an extension that can close the tab. Update the extension or use keep=true.", "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    if (existing && existing.clientId !== picked.clientId) {
      return actionFailed(req.action, `Tab ${req.targetId} belongs to another browser profile.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const job = existing && existing.clientId === picked.clientId
      ? await this.#pageJob(gate.control, existing, "navigate", { url: req.url }, req.taskId)
      : await gate.control.bridge.act("open", { url: req.url, browser: picked.clientId },
        { taskId: req.taskId, originalClient: this.#clientIdentities.get(picked.clientId) });
    if (this.#options.getPageControl()?.bridge !== gate.control.bridge) return actionFailed(req.action, "Browser plugin changed.");
    if (!job.ok) return this.#failureResult(req.action, job);
    if (typeof job.tabId !== "number") {
      return actionFailed(req.action, "Browser extension did not return a tab id.");
    }
    if (req.temporary && this.#targets.has(this.#targetKey(picked.clientId, job.tabId))) {
      return actionFailed(req.action, "The extension did not create a new temporary tab.");
    }
    const record = this.#register(
      picked.clientId,
      {
        id: job.tabId,
        url: typeof job.url === "string" ? job.url : req.url,
        ...(typeof job.title === "string" ? { title: job.title } : {})
      },
      req.label
    );
    if (req.temporary) record.temporary = req.temporary;
    return actionOk(req.action, { backend: this.kind, ...this.#describe(record) });
  }

  async #handleSnapshot(req: UserBrowserCallRequest): Promise<UserBrowserCallResult> {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.#locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const framesIncluded = extensionAtLeast(
      this.#connectedClients(gate.control).find((client) => client.id === located.record.clientId)?.version,
      USER_BROWSER_FRAMES_VERSION
    );
    if (req.frame && !framesIncluded) {
      return actionFailed(req.action, "Frame-scoped snapshots require a newer Joko browser extension.", "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const maxChars = Math.min(30_000, Math.max(256, req.maxChars ?? 6_000));
    const job = await this.#pageJob(
      gate.control,
      located.record,
      "snapshot",
      {
        maxChars,
        ...(framesIncluded && typeof req.limit === "number" ? { limit: Math.min(req.limit, 500) } : {}),
        ...(typeof req.selector === "string" ? { selector: req.selector } : {})
      },
      req.taskId
    );
    if (!job.ok) return this.#failureResult(req.action, job);
    const elementLines: string[] = [];
    for (const line of String(job.elements ?? "").split("\n")) {
      const match = /^\[([a-f0-9]{32})\] (\S+) ?(.*)$/u.exec(line);
      if (!match) continue;
      const [, ref, role, name] = match;
      elementLines.push(`- ${role}${name ? ` "${name}"` : ""} [ref=${ref}]`);
    }
    const head = located.record.title ? `# ${located.record.title}` : "";
    let elementsBlock = elementLines.length ? ["", "## interactive", ...elementLines].join("\n") : "";
    let cut = job.truncated === true;
    if (elementsBlock.length > maxChars) {
      elementsBlock = elementsBlock.slice(0, elementsBlock.lastIndexOf("\n", maxChars));
      cut = true;
    }
    let text = req.interactive === true ? "" : typeof job.text === "string" ? job.text : "";
    const textBudget = Math.max(0, maxChars - head.length - elementsBlock.length - 2);
    if (text.length > textBudget) {
      text = text.slice(0, textBudget);
      cut = true;
    }
    const snapshot = [head, text, elementsBlock].filter(Boolean).join("\n");
    const refCount = (elementsBlock.match(/\[ref=/gu) ?? []).length;
    return actionOk(req.action, {
      format: "ai",
      backend: this.kind,
      targetId: located.record.targetId,
      url: located.record.url,
      ...(located.record.title ? { title: located.record.title } : {}),
      snapshot,
      stats: { lines: snapshot.split("\n").length, chars: snapshot.length, refs: refCount, interactive: refCount },
      truncated: cut,
      untrusted_content: true
    });
  }

  async #handleDocumentRead(req: UserBrowserCallRequest): Promise<UserBrowserCallResult> {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    if (req.frame !== undefined) return actionFailed(req.action, "The browser extension only reads the main document.", "BROWSER_RUNTIME_INVALID_REQUEST");
    const located = await this.#locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    const parity = this.#parity(gate.control, record.clientId);
    const deadline = req.timeoutMs === undefined ? undefined : Date.now() + req.timeoutMs;
    const run = (kind: "extract" | "evaluate", payload: Record<string, unknown>) => {
      const remaining = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
      return this.#pageJob(gate.control, record, kind, payload, req.taskId, remaining);
    };
    const done = (result: Record<string, unknown>) => actionOk(req.action, {
      backend: this.kind, targetId: record.targetId, url: record.url, ...result, untrusted_content: true
    });
    if (req.action === "read") {
      const { selector, offset = 0, maxChars = 8000 } = req.pageText ?? {};
      if (parity) {
        const input = JSON.stringify({ selector: selector ?? null, offset, maxChars });
        const job = await run("evaluate", { fn: `() => (${readBrowserDocumentText.toString()})(${input})` });
        if (job.ok) return done({ result: job.result });
        if (job.error !== "EVAL_BLOCKED_BY_PAGE") return this.#failureResult(req.action, job);
      }
      const job = await run("extract", { fields: { text: { selector: ":self" } }, ...(selector ? { selector } : {}), maxChars: 30_000 });
      if (!job.ok) return this.#failureResult(req.action, job);
      const raw = (job.record as { text?: unknown } | undefined)?.text;
      const text = typeof raw === "string" ? raw.replace(/[ \t\u00a0]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim() : "";
      return done({ result: { ok: true, url: record.url, title: record.title ?? "", readyState: "complete", found: typeof raw === "string",
        length: text.length, ...(job.truncated === true ? { capped: true } : {}), text: text.slice(offset, offset + maxChars) } });
    }
    if (!req.extract) return actionFailed(req.action, "Provide extract fields.", "BROWSER_RUNTIME_INVALID_REQUEST");
    const spec = validateExtractSpec(req.extract);
    if (req.recipeGuard || Object.values(spec.fields).some(field => field.type === "html")) {
      if (!parity) return actionFailed(req.action, "Guarded or HTML extraction requires a newer extension.", "BROWSER_RUNTIME_INVALID_REQUEST");
      const guard = req.recipeGuard === undefined ? undefined : validatePageGuard(req.recipeGuard);
      const job = await run("evaluate", { fn: `() => ${documentExtractionSource({ ...spec, guard })}` });
      if (!job.ok) return this.#failureResult(req.action, job);
      const result = job.result as Partial<BrowserExtractResult> | undefined;
      if (guard && (result?.ok !== true || record.url !== guard.url)) {
        return actionFailed(req.action, "The original page no longer matches.", "BROWSER_PAGE_GUARD_MISMATCH");
      }
      if (!result?.ok || !Array.isArray(result.records)) return actionFailed(req.action, "Invalid document extraction response.");
      return done({ count: result.records.length, records: result.records });
    }
    const fields = Object.fromEntries(Object.entries(spec.fields).map(([name, field]) => {
      const query = field.selector?.trim();
      const selector = !query || query === ":scope" || (!spec.from && /^(html|body)$/iu.test(query)) ? ":self" : query;
      const attr = field.type === "href" ? "href" : field.type === "attr" ? field.attr : undefined;
      return [name, { selector, ...(attr ? { attr } : {}) }];
    }));
    const scope = spec.multiple ? { multiple: true, ...(spec.from ? { from: spec.from } : {}) }
      : spec.from ? { selector: spec.from } : {};
    const job = await run("extract", { fields, ...scope, limit: Math.min(100, spec.limit), maxChars: Math.min(30_000, Math.max(256, req.maxChars ?? 6000)) });
    if (!job.ok) return this.#failureResult(req.action, job);
    const records = spec.multiple ? job.records : [job.record ?? {}];
    if (!Array.isArray(records)) return actionFailed(req.action, "Invalid browser extraction response.");
    return done({ count: records.length, records, ...(job.truncated === true ? { truncated: true } : {}),
      ...(typeof job.cursorFound === "boolean" ? { cursorFound: job.cursorFound } : {}) });
  }

  async #handleAct(req: UserBrowserCallRequest, current: () => boolean): Promise<UserBrowserCallResult> {
    const request = req.request;
    if (!request || typeof request.kind !== "string") {
      return actionFailed(req.action, "act requires request.kind.", "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    const targetId = typeof request.targetId === "string" ? request.targetId : req.targetId;
    if (
      request.kind === "wait"
      && typeof request.timeMs === "number"
      && !request.selector
      && !request.loadState
      && !request.url
      && !request.text
      && !request.textGone
      && !request.fn
    ) {
      const waitedMs = Math.min(30_000, Math.max(0, request.timeMs));
      await sleep(waitedMs);
      return actionOk(req.action, { backend: this.kind, kind: "wait", waitedMs });
    }
    const located = await this.#locate(req.action, gate.control, targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    const parity = this.#parity(gate.control, record.clientId);
    const done = (job: BrowserExtensionJobResult, extra: Record<string, unknown> = {}) =>
      job.ok
        ? actionOk(req.action, {
            backend: this.kind,
            targetId: record.targetId,
            kind: request.kind,
            execution: job.execution ?? "executed",
            url: record.url,
            ...extra
          })
        : this.#failureResult(req.action, job);

    switch (request.kind) {
      case "scroll": {
        const scroll = resolveBrowserScroll(request, req.frame);
        const client = this.#connectedClients(gate.control).find(value => value.id === record.clientId);
        const basic = !scroll.ref && !scroll.selector && scroll.deltaX === 0 && scroll.deltaY === DEFAULT_BROWSER_SCROLL_PIXELS;
        if (!basic && !extensionAtLeast(client?.version, USER_BROWSER_SCROLL_VERSION)) {
          return actionFailed(req.action, `Directional or region scrolling requires extension version ${USER_BROWSER_SCROLL_VERSION}+. Update or reload it before retrying. This version only supports a default page scroll down.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        }
        const job = await this.#pageJob(gate.control, record, "scroll", { ...scroll }, req.taskId);
        return done(job, browserScrollReceipt(scroll, { scroll: job["scroll"], target: job["target"] }));
      }
      case "click":
      case "hover":
      case "press":
      case "select":
      case "type":
      case "fill": {
        const isPointerClick = request.kind === "click" && (
          Boolean(request.doubleClick)
          || (typeof request.button === "string" && request.button !== "left")
          || (Array.isArray(request.modifiers) && request.modifiers.length > 0)
          || request.x !== undefined
        );
        if (isPointerClick) {
          if (!parity) {
            return actionFailed(req.action, `Pointer click options require extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
          }
          return done(await this.#pageJob(gate.control, record, "clickCoords", {
            ...(request.ref ? { ref: request.ref } : {}),
            ...(request.selector ? { selector: request.selector } : {}),
            ...(request.x !== undefined ? { x: request.x, y: request.y } : {}),
            ...(request.button ? { button: request.button } : {}),
            ...(request.doubleClick ? { doubleClick: true } : {}),
            ...(Array.isArray(request.modifiers) ? { modifiers: request.modifiers } : {})
          }, req.taskId));
        }
        const kind = request.kind === "fill" ? "type" : request.kind;
        return done(await this.#pageJob(gate.control, record, kind, {
          ...(request.ref ? { ref: request.ref } : {}),
          ...(request.selector ? { selector: request.selector } : {}),
          ...(typeof request.text === "string" ? { text: request.text } : {}),
          ...(request.submit ? { submit: true } : {}),
          ...(request.key ? { key: request.key } : {}),
          ...(Array.isArray(request.values) ? { values: request.values } : {})
        }, req.taskId));
      }
      case "clickCoords": {
        if (!parity) return actionFailed(req.action, `clickCoords requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        return done(await this.#pageJob(gate.control, record, "clickCoords", {
          ...(request.ref ? { ref: request.ref } : {}),
          ...(request.selector ? { selector: request.selector } : {}),
          ...(request.x !== undefined ? { x: request.x, y: request.y } : {})
        }, req.taskId));
      }
      case "drag": {
        if (!parity) return actionFailed(req.action, `drag requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        return done(await this.#pageJob(gate.control, record, "drag", {
          startRef: request.startRef,
          endRef: request.endRef
        }, req.taskId));
      }
      case "resize": {
        if (!parity) return actionFailed(req.action, `resize requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        const job = await this.#pageJob(gate.control, record, "resize", { width: request.width, height: request.height }, req.taskId);
        return done(job, { width: job.width, height: job.height });
      }
      case "evaluate": {
        if (!parity) return actionFailed(req.action, `evaluate requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        const job = await this.#pageJob(gate.control, record, "evaluate", { fn: request.fn }, req.taskId, req.timeoutMs);
        if (!req.loginProbe || job.ok || job.error !== "EVAL_BLOCKED_BY_PAGE") return done(job, { result: job.result, untrusted_content: true });
        const version = this.#connectedClients(gate.control).find(client => client.id === record.clientId)?.version;
        if (!extensionAtLeast(version, "0.4.57")) return done(job);
        const probe = await this.#pageJob(gate.control, record, "extract", { fields: {
          password: { selector: "input[type=password]", attr: "type" },
          code: { selector: 'input[autocomplete="one-time-code"]', attr: "autocomplete" }
        } }, req.taskId, req.timeoutMs);
        const fields = probe.record as { password?: unknown; code?: unknown } | undefined;
        return done(probe, { result: { password: fields?.password != null, code: fields?.code != null } });
      }
      case "wait": {
        if (!parity) return actionFailed(req.action, `wait requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        const timeout = request.timeoutMs ?? req.timeoutMs ?? 30_000;
        if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30_000) {
          return actionFailed(req.action, "Provide a wait timeout from 1 to 30000 ms.", "BROWSER_RUNTIME_INVALID_REQUEST");
        }
        const predicate = request.fn === undefined ? undefined : browserReadFunction(typeof request.fn === "string" ? request.fn : "");
        const conditions = {
          ...(request.selector ? { selector: request.selector } : {}),
          ...(request.text ? { text: request.text } : {}),
          ...(request.textGone ? { textGone: request.textGone } : {}),
          ...(request.url ? { urlIncludes: request.url } : {}),
          ...(request.loadState ? { loadState: request.loadState } : {}),
          ...(typeof request.timeMs === "number" ? { timeMs: request.timeMs } : {})
        };
        const now = this.#options.now ?? Date.now;
        const started = now();
        if (Object.keys(conditions).length > 0) {
          const job = await this.#pageJob(gate.control, record, "wait", { ...conditions, timeoutMs: timeout }, req.taskId);
          if (!job.ok || !predicate) return done(job, { waitedMs: now() - started });
        } else if (!predicate) {
          return actionFailed(req.action, "Browser wait requires at least one condition.", "BROWSER_RUNTIME_INVALID_REQUEST");
        }
        const deadline = now() + timeout;
        while (now() < deadline) {
          if (!current()) return actionFailed(req.action, "Browser authority changed.", "BROWSER_RUNTIME_UNAVAILABLE");
          const job = await this.#pageJob(gate.control, record, "evaluate", { fn: predicate }, req.taskId, Math.max(1, deadline - now()));
          if (!job.ok) return this.#failureResult(req.action, job);
          if (job.result) return done(job, { waitedMs: now() - started, result: job.result, untrusted_content: true });
          if (now() >= deadline || !current()) break;
          await sleep(Math.min(250, deadline - now()));
        }
        return actionFailed(req.action, "Browser wait predicate timed out.");
      }
      case "close": {
        if (!parity) return actionFailed(req.action, `close requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
        const job = await this.#pageJob(gate.control, record, "close", {}, req.taskId);
        if (job.ok) this.#forgetTarget(record);
        return done(job);
      }
      default:
        return actionFailed(req.action, `Unsupported act kind "${request.kind}" in user-browser backend.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
  }

  async #handleTabAction(req: UserBrowserCallRequest): Promise<UserBrowserCallResult> {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.#locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    if (req.temporary && (record.targetId !== req.targetId || record.temporary !== req.temporary)) {
      return actionFailed(req.action, "The temporary tab changed before cleanup.");
    }
    if (!this.#parity(gate.control, record.clientId)) {
      return actionFailed(req.action, `${req.action} requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const extra: Record<string, unknown> = req.action === "screenshot"
      ? { type: req.type === "jpeg" ? "jpeg" : "png", ...(req.fullPage ? { fullPage: true } : {}), ...(req.ref ? { ref: req.ref } : {}) }
      : req.action === "requests"
        ? { ...(typeof req.filter === "string" ? { filter: req.filter } : {}), ...(req.clear ? { clear: true } : {}) }
        : req.action === "responseBody"
          ? { requestUrl: req.url, ...(req.maxChars ? { maxChars: Math.min(30_000, Math.max(256, req.maxChars)) } : {}) }
          : req.action === "dialog"
            ? { ...(typeof req.accept === "boolean" ? { accept: req.accept } : {}), ...(typeof req.promptText === "string" ? { promptText: req.promptText } : {}) }
            : {};
    const job = await this.#pageJob(gate.control, record, req.action, extra, req.taskId);
    if (!job.ok) return this.#failureResult(req.action, job);
    const base = { backend: this.kind, targetId: record.targetId };
    if (req.action === "close") {
      this.#forgetTarget(record);
      return actionOk(req.action, base);
    }
    if (req.action === "screenshot" || req.action === "pdf") {
      return actionOk(req.action, { ...base, mimeType: job.mimeType, data: job.data, bytes: job.bytes });
    }
    if (req.action === "console") {
      return actionOk(req.action, { ...base, messages: Array.isArray(job.messages) ? job.messages : [], untrusted_content: true });
    }
    if (req.action === "requests") {
      return actionOk(req.action, { ...base, requests: Array.isArray(job.requests) ? job.requests : [], ...(job.truncated ? { truncated: true } : {}), untrusted_content: true });
    }
    if (req.action === "responseBody") {
      return actionOk(req.action, { ...base, response: job.response, untrusted_content: true });
    }
    return actionOk(req.action, { ...base, ...(job.armed !== undefined ? { armed: job.armed } : {}) });
  }

  async #handleUpload(req: UserBrowserCallRequest): Promise<UserBrowserCallResult> {
    const gate = this.#control(req.action);
    if (!gate.ok) return gate.result;
    const located = await this.#locate(req.action, gate.control, req.targetId, req.profile);
    if (!located.ok) return located.result;
    const record = located.record;
    if (!this.#parity(gate.control, record.clientId)) {
      return actionFailed(req.action, `upload requires extension version ${USER_BROWSER_PARITY_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    if (!req.paths || req.paths.length === 0) {
      return actionFailed(req.action, "upload requires at least one path or artifact.", "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const targetRef = req.inputRef ?? req.ref;
    if (!targetRef && !req.selector) {
      return actionFailed(req.action, "upload requires inputRef, ref, or selector.", "BROWSER_RUNTIME_INVALID_REQUEST");
    }
    const resolvedFiles: Array<{ readonly name: string; readonly mimeType: string; readonly bytes: Uint8Array }> = [];
    let totalBytes = 0;
    for (const candidate of req.paths) {
      if (this.#options.resolveUploadFile) {
        const item = await this.#options.resolveUploadFile(candidate);
        totalBytes += item.bytes.byteLength;
        if (totalBytes > UPLOAD_CHUNKED_BYTES_MAX) {
          return actionFailed(req.action, "Upload exceeds the 1 GiB extension transfer limit.", "BROWSER_RUNTIME_INVALID_REQUEST");
        }
        resolvedFiles.push({ name: item.fileName, mimeType: item.mimeType, bytes: item.bytes });
      } else {
        const roots = this.#options.uploadRoots ?? [];
        const resolvedPath = path.resolve(candidate);
        if (!roots.some((root) => isWithin(resolvedPath, path.resolve(root)))) {
          return actionFailed(req.action, "Upload path is outside the authorized workspace roots.", "BROWSER_RUNTIME_INVALID_REQUEST");
        }
        const bytes = fs.readFileSync(resolvedPath);
        totalBytes += bytes.byteLength;
        if (totalBytes > UPLOAD_CHUNKED_BYTES_MAX) {
          return actionFailed(req.action, "Upload exceeds the 1 GiB extension transfer limit.", "BROWSER_RUNTIME_INVALID_REQUEST");
        }
        resolvedFiles.push({ name: path.basename(resolvedPath), mimeType: "application/octet-stream", bytes });
      }
    }

    const clientVersion = this.#connectedClients(gate.control).find((client) => client.id === record.clientId)?.version;
    const needsChunked = totalBytes > UPLOAD_BATCH_BYTES_MAX;
    if (needsChunked) {
      if (!extensionAtLeast(clientVersion, USER_BROWSER_CHUNKED_UPLOAD_VERSION)) {
        return actionFailed(req.action, `Uploads larger than 30 MB require extension version ${USER_BROWSER_CHUNKED_UPLOAD_VERSION}+.`, "BROWSER_RUNTIME_INVALID_REQUEST");
      }
      const transfer = crypto.randomUUID();
      const targetFields = { ...(targetRef ? { ref: targetRef } : {}), ...(req.selector ? { selector: req.selector } : {}) };
      const begin = await this.#pageJob(gate.control, record, "upload", {
        op: "begin",
        transfer,
        ...targetFields,
        chunkFiles: resolvedFiles.map((file) => ({ name: file.name, mimeType: file.mimeType }))
      }, req.taskId);
      if (!begin.ok) return this.#failureResult(req.action, begin);
      for (let fileIndex = 0; fileIndex < resolvedFiles.length; fileIndex += 1) {
        const bytes = resolvedFiles[fileIndex]!.bytes;
        for (let offset = 0; offset < bytes.byteLength; offset += UPLOAD_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES);
          const sent = await this.#pageJob(gate.control, record, "upload", {
            op: "chunk",
            transfer,
            ...targetFields,
            file: fileIndex,
            data: Buffer.from(chunk).toString("base64")
          }, req.taskId);
          if (!sent.ok) {
            await this.#pageJob(gate.control, record, "upload", { op: "abort", transfer, ...targetFields }, req.taskId).catch(() => undefined);
            return this.#failureResult(req.action, sent);
          }
        }
      }
      const finish = await this.#pageJob(gate.control, record, "upload", { op: "finish", transfer, ...targetFields }, req.taskId);
      return finish.ok
        ? actionOk(req.action, { backend: this.kind, targetId: record.targetId, uploaded: resolvedFiles.length })
        : this.#failureResult(req.action, finish);
    }

    const job = await this.#pageJob(gate.control, record, "upload", {
      ...(targetRef ? { ref: targetRef } : {}),
      ...(req.selector ? { selector: req.selector } : {}),
      files: resolvedFiles.map((file) => ({
        name: file.name,
        mimeType: file.mimeType,
        data: Buffer.from(file.bytes).toString("base64")
      }))
    }, req.taskId);
    return job.ok
      ? actionOk(req.action, { backend: this.kind, targetId: record.targetId, uploaded: resolvedFiles.length })
      : this.#failureResult(req.action, job);
  }
}
