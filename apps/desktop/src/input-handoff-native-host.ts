import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport, EndpointTrustError, isEndpointTrustError, normalizeEndpointPublicKey, requireEndpointTrust } from "@joko/connection-transport/node";
import { powerMonitor, screen } from "electron";
import { PlasmaIdleReader, usesPlasmaWayland } from "./plasma-idle.js";
import type { RemoteDesktopHandoffWindow } from "@joko/device-peer";
import type { RemoteDesktopInput } from "@joko/device-peer";
import type { DesktopRemoteDesktopInputOwnership } from "./remote-desktop-host.js";
import { getDesktopPowerSleep, getDesktopWakeRecovery, getSleepAwareState, type SleepState } from "./sleep-aware.js";
import { ConnectionService, DesktopInputHandoffHostService, NativeDesktopSleepState, NativeInputHandoffMethod as Method, type HandoffDriver,
  type NativeActRequest, type NativeInputHandoffCommand, type NativeWindowRef, type PointerRequest } from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { DesktopManagedOrchestratorConnection } from "./channels.js";
import { createMacHandoffDriver, isSecureInputTarget } from "./input-handoff-macos-driver.js";
import { clearTransientHandoffPaste } from "./remote-desktop-clipboard.js";
import { executeMacSystemContactsCommand, MacSystemContactsPermissionError } from "./system-contacts-macos.js";

type HostClient = Client<typeof DesktopInputHandoffHostService>;
interface RegisteredHost { readonly client: HostClient; readonly scope: { hostInstanceId: string; hostGeneration: bigint }; readonly connection: DesktopManagedOrchestratorConnection; readonly signal: AbortSignal }
export interface DesktopInputHandoffHostOptions {
  readonly readAuthKey: (profileId: string) => Promise<string | undefined>;
  readonly readHostKey: (profileId: string) => Promise<string | undefined>;
  readonly isAuthorityCurrent: (connection: DesktopManagedOrchestratorConnection) => boolean | Promise<boolean>;
  readonly platform?: NodeJS.Platform;
  readonly createDriver?: (signal: AbortSignal) => HandoffDriver;
  readonly onClearTransientPaste?: (requestId?: string) => void;
}
/** Main-only native execution. Server identity is verified before reading any
 * key; each command is admitted and monitored under its exact host generation. */
export class DesktopInputHandoffHost {
  readonly #instance = randomUUID(); #connection: DesktopManagedOrchestratorConnection | undefined; #lifetime: AbortController | undefined;
  #registered: RegisteredHost | undefined;
  #systemContactsTask: Promise<void> | undefined;
  #sleepSequence = 0n;
  #sleepRetry = false;
  readonly #plasma: PlasmaIdleReader;
  #screenLocked = false;
  #watchingLocks = false;
  readonly #onLock = () => { this.#screenLocked = true; this.#plasma.close(); };
  readonly #onUnlock = () => { this.#screenLocked = false; if (this.#registered) this.#plasma.start(); };

  constructor(readonly options: DesktopInputHandoffHostOptions) {
    this.#plasma = new PlasmaIdleReader({
      platform: options.platform, locked: () => this.#screenLocked || powerMonitor.getSystemIdleState(1) === "locked"
    });
  }

  #startIdle(): void {
    if (!this.#plasma.enabled) return;
    if (!this.#watchingLocks) {
      powerMonitor.on("lock-screen", this.#onLock);
      powerMonitor.on("unlock-screen", this.#onUnlock);
      this.#watchingLocks = true;
    }
    this.#plasma.start();
  }

  #stopIdle(): void {
    this.#plasma.close();
    if (this.#watchingLocks) {
      powerMonitor.removeListener("lock-screen", this.#onLock);
      powerMonitor.removeListener("unlock-screen", this.#onUnlock);
      this.#watchingLocks = false;
      this.#screenLocked = false;
    }
  }
  setConnection(connection: DesktopManagedOrchestratorConnection | undefined): void {
    if (!["darwin", "win32", "linux"].includes(this.options.platform ?? process.platform)) connection = undefined;
    if (JSON.stringify(connection) === JSON.stringify(this.#connection)) return;
    this.#lifetime?.abort(); this.#registered = undefined; this.#connection = connection;
    this.#stopIdle();
    if (!connection) { this.#lifetime = undefined; return; }
    const lifetime = new AbortController(); this.#lifetime = lifetime; void this.#run(connection, lifetime.signal).catch(() => undefined);
  }
  close(): void { this.setConnection(undefined); }
  reportSleepState(state: SleepState): void {
    const owner = this.#registered;
    if (!owner || (this.options.platform ?? process.platform) !== "darwin") return;
    const sequence = ++this.#sleepSequence;
    this.#sleepRetry = false;
    const value = state === "asleep" ? NativeDesktopSleepState.ASLEEP
      : state === "waking" ? NativeDesktopSleepState.WAKING : NativeDesktopSleepState.AWAKE;
    const recovery = getDesktopWakeRecovery();
    void owner.client.reportNativeDesktopSleepState({ ...owner.scope, sequence, state: value, powerSleep: getDesktopPowerSleep(),
      ...(recovery && { recovery: { suspendedAtMs: BigInt(recovery.suspendedAt), remoteHeld: recovery.remoteHeld, networkReady: recovery.networkReady,
        ...(recovery.confirmedAt === undefined ? {} : { confirmedAtMs: BigInt(recovery.confirmedAt) }) } })
    }, {
      signal: AbortSignal.any([owner.signal, AbortSignal.timeout(3_000)])
    }).catch(() => {
      if (this.#registered === owner && this.#sleepSequence === sequence) this.#sleepRetry = true;
    });
  }
  async bringToFront(requestId: string, expectedRevision: number, presentationSha256: string): Promise<boolean> {
    const owner = this.#registered;
    if (!owner || (this.options.platform ?? process.platform) !== "darwin" || !requestId || requestId.length > 512
      || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !/^[a-f0-9]{64}$/u.test(presentationSha256)) return false;
    try {
      if (!await this.options.isAuthorityCurrent(owner.connection) || owner !== this.#registered) return false;
      const result = await owner.client.bringInputHandoffToFront({
        ...owner.scope, requestId, expectedRevision: BigInt(expectedRevision), presentationSha256
      }, { signal: owner.signal });
      return result.activated && await this.options.isAuthorityCurrent(owner.connection) && owner === this.#registered;
    } catch { return false; }
  }
  async resolveLiveWindow(requestId: string, controllerDeviceId: string, signal: AbortSignal): Promise<RemoteDesktopHandoffWindow | null> {
    const owner = this.#registered; if (!owner || (this.options.platform ?? process.platform) !== "darwin") return null;
    const response = await owner.client.resolveNativeInputHandoffWindow({ ...owner.scope, requestId, controllerDeviceId }, { signal: AbortSignal.any([signal, owner.signal]) });
    const window = response.window;
    if (!window || window.requestId !== requestId || this.#registered !== owner || !await this.options.isAuthorityCurrent(owner.connection)) return null;
    if (!Number.isSafeInteger(window.windowId) || window.windowId < 1 || !Number.isSafeInteger(window.processId) || window.processId < 1
      || !window.app || window.app.length > 300 || window.frame.length !== 4 || !window.frame.every(Number.isFinite)) return null;
    const [x, y, width, height] = window.frame as [number, number, number, number];
    if (width < 1 || height < 1 || width > 32_768 || height > 32_768) return null;
    const display = screen.getDisplayMatching({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
    return { requestId, windowId: window.windowId, pid: window.processId, displayId: String(display.id), app: window.app,
      ...(window.title ? { title: window.title } : {}), width: Math.round(width), height: Math.round(height) };
  }
  async isLiveWindowCurrent(window: RemoteDesktopHandoffWindow, controllerDeviceId: string, signal: AbortSignal): Promise<boolean> {
    const owner = this.#registered; if (!owner) return false;
    try {
      const result = await owner.client.checkNativeInputHandoffWindow({ ...owner.scope, requestId: window.requestId, controllerDeviceId, windowId: window.windowId, processId: window.pid }, { signal: AbortSignal.any([signal, owner.signal]) });
      return result.current && this.#registered === owner && await this.options.isAuthorityCurrent(owner.connection);
    } catch { return false; }
  }
  liveViewEnded(window: RemoteDesktopHandoffWindow, controllerDeviceId: string): void {
    clearTransientHandoffPaste();
    const owner = this.#registered; if (!owner) return;
    void owner.client.endNativeInputHandoffWindow({ ...owner.scope, requestId: window.requestId, controllerDeviceId, windowId: window.windowId, processId: window.pid }, { signal: owner.signal }).catch(() => undefined);
  }
  liveInputOwnership(window: RemoteDesktopHandoffWindow, controllerDeviceId: string): DesktopRemoteDesktopInputOwnership {
    const inputOwnerId = randomUUID();
    const request = (owner: RegisteredHost) => ({ ...owner.scope, requestId: window.requestId,
      controllerDeviceId, windowId: window.windowId, processId: window.pid });
    let captured = this.#registered;
    return {
      begin: async (events: readonly RemoteDesktopInput[], signal: AbortSignal) => {
        const owner = this.#registered; if (!owner || owner !== captured) throw invalid();
        const gestures = events.map(event => event.kind === "key" || event.kind === "release" ? event
          : event.kind === "button" ? { ...event, x: 0, y: 0 } : { kind: "text", text: "" });
        const gestureState = Buffer.from(JSON.stringify(gestures));
        try {
          const result = await owner.client.beginNativeInputHandoffInput({ window: request(owner), inputOwnerId, gestureState }, { signal: AbortSignal.any([signal, owner.signal]) });
          signal.throwIfAborted(); if (this.#registered !== owner || !result.inputBatchId) throw invalid();
          return async () => { const current = this.#registered; if (!current || current.connection.serverId !== owner.connection.serverId) return;
            await current.client.finishNativeInputHandoffInput({ window: request(current), inputOwnerId, inputBatchId: result.inputBatchId }, { signal: current.signal }); };
        } finally { gestureState.fill(0); }
      },
      close: async () => { const owner = this.#registered; if (!owner || !captured || owner.connection.serverId !== captured.connection.serverId) return;
        await owner.client.finishNativeInputHandoffInput({ window: request(owner), inputOwnerId, closed: true }, { signal: owner.signal }).catch(() => undefined); captured = undefined; }
    };
  }
  async #client(connection: DesktopManagedOrchestratorConnection, signal: AbortSignal): Promise<HostClient> {
    const current = async () => { signal.throwIfAborted(); if (!await this.options.isAuthorityCurrent(connection)) throw new Error("Native input host retired."); };
    const endpointPublicKey = connection.endpointPublicKey === undefined ? requireEndpointTrust({ origin: connection.origin }) : normalizeEndpointPublicKey(connection.endpointPublicKey);
    const identity = await createClient(ConnectionService, createConnectTransport({ baseUrl: connection.origin, endpointPublicKey, httpVersion: "1.1", defaultTimeoutMs: 5_000 })).getServerInfo({}, { signal });
    await current(); if (identity.server?.serverId !== connection.serverId) throw new EndpointTrustError("Native input service changed. Verify the local node before reconnecting.");
    const auth = await this.options.readAuthKey(connection.profileId), host = await this.options.readHostKey(connection.profileId); await current();
    if (!auth || !host) throw new Error("Native input host authorization is unavailable.");
    const authorize: Interceptor = next => async request => { await current(); request.header.set("authorization", `Bearer ${auth}`); request.header.set(DESKTOP_HOST_AUTHORIZATION_HEADER, `Bearer ${host}`); return next(request); };
    return createClient(DesktopInputHandoffHostService, createConnectTransport({ baseUrl: connection.origin, endpointPublicKey, httpVersion: "1.1", interceptors: [authorize], defaultTimeoutMs: 25_000 }));
  }
  async #run(connection: DesktopManagedOrchestratorConnection, signal: AbortSignal): Promise<void> {
    let retry = 500;
    while (!signal.aborted) {
      try {
        const platform = this.options.platform ?? process.platform;
        const client = await this.#client(connection, signal), registered = await client.registerNativeInputHandoffHost({
          hostInstanceId: this.#instance, platform, processId: process.pid, supportsSystemContacts: platform === "darwin" && process.platform === "darwin"
        }, { signal });
        signal.throwIfAborted();
        const scope = { hostInstanceId: this.#instance, hostGeneration: registered.hostGeneration };
        this.#registered = { client, scope, connection, signal };
        this.#startIdle();
        this.reportSleepState(getSleepAwareState());
        while (!signal.aborted) {
          const response = await client.pollNativeInputHandoffCommand(scope, { signal }); signal.throwIfAborted();
          if (!await this.options.isAuthorityCurrent(connection)) {
            if (this.#registered?.signal === signal) { this.#registered = undefined; this.#stopIdle(); }
            return;
          }
          if (this.#sleepRetry) this.reportSleepState(getSleepAwareState());
          const command = response.command; if (!command) continue;
          if (command.method === Method.READ_SYSTEM_CONTACTS || command.method === Method.WRITE_SYSTEM_CONTACTS) {
            // macOS may wait for a TCC prompt. Keep polling input commands while
            // serializing Contacts commands, including an old canceled script's exit.
            const task = (this.#systemContactsTask ?? Promise.resolve()).then(() =>
              this.#execute(client, scope, command, signal, true)).catch(() => undefined);
            this.#systemContactsTask = task;
            void task.then(() => { if (this.#systemContactsTask === task) this.#systemContactsTask = undefined; });
          } else await this.#execute(client, scope, command, signal, false);
          retry = 500;
        }
      } catch (error) {
        if (this.#registered?.signal === signal) { this.#registered = undefined; this.#stopIdle(); }
        if (isEndpointTrustError(error)) return;
        if (!signal.aborted) await delay(retry, signal);
        retry = Math.min(30_000, retry * 2);
      }
    }
  }

  async #execute(client: HostClient, scope: RegisteredHost["scope"], command: NativeInputHandoffCommand, signal: AbortSignal, contacts: boolean): Promise<void> {
    const request = { ...scope, commandId: command.commandId }, active = new AbortController();
    const abort = () => active.abort(), valid = async () => {
      const admitted = await client.admitNativeInputHandoffCommand(request, { signal });
      if (!admitted.current) abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    let monitoring = false;
    const monitor = setInterval(() => {
      if (monitoring || active.signal.aborted) return;
      monitoring = true;
      void valid().catch(abort).finally(() => { monitoring = false; });
    }, 500);
    monitor.unref();
    let payload: Uint8Array = new Uint8Array(), success = false;
    try {
      signal.throwIfAborted();
      await valid();
      active.signal.throwIfAborted();
      if (command.method === Method.GET_SYSTEM_IDLE_TIME) {
        payload = encodeNativeResult(await readIdleCommand(command, this.#plasma, active.signal));
      } else if ((this.options.platform ?? process.platform) !== "darwin") throw invalid();
      else if (contacts) payload = await executeMacSystemContactsCommand(command, active.signal);
      else {
        const driver = (this.options.createDriver ?? createMacHandoffDriver)(active.signal);
        const value = await executeNativeInputHandoffCommand(
          command,
          driver,
          target => isSecureInputTarget(target, active.signal),
          requestId => {
            clearTransientHandoffPaste();
            this.options.onClearTransientPaste?.(requestId);
          }
        );
        payload = encodeNativeResult(value);
        wipePictures(value);
      }
      active.signal.throwIfAborted();
      if (payload.byteLength > 8_000_000) throw invalid();
      success = true;
    } catch (error) {
      payload.fill(0);
      payload = Buffer.from(error instanceof MacSystemContactsPermissionError ? "permission" : "null");
    } finally {
      clearInterval(monitor);
      signal.removeEventListener("abort", abort);
      active.abort();
      command.payload.fill(0);
    }
    // Completion retries only the receipt. A native effect never runs twice.
    try {
      for (let attempt = 0; ; attempt++) {
        try { await client.completeNativeInputHandoffCommand({ ...request, success, payload }, { signal }); break; }
        catch (error) {
          if (attempt >= 2 || signal.aborted || isEndpointTrustError(error)) throw error;
          await delay(500 * (attempt + 1), signal);
        }
      }
    } finally { payload.fill(0); }
  }
}

export async function executeNativeInputHandoffCommand(
  command: Pick<NativeInputHandoffCommand, "method" | "payload">,
  driver: HandoffDriver,
  checkSecureInputTarget: (target: Parameters<typeof isSecureInputTarget>[0]) => Promise<boolean> = isSecureInputTarget,
  onClearTransientPaste: (requestId?: string) => void = () => clearTransientHandoffPaste()
): Promise<unknown> {
  if (command.payload.byteLength > 65_536) throw invalid();
  const raw: unknown = JSON.parse(Buffer.from(command.payload).toString("utf8")), body = record(raw);
  const target = (): { pid: number; window: NativeWindowRef } => ({ pid: pid(body.pid), window: windowRef(body.window) });
  switch (command.method) {
    case Method.PERMISSION: exact(body, []); return driver.permission();
    case Method.REQUEST_PERMISSION: exact(body, []); await driver.requestPermission(); return null;
    case Method.WINDOWS: {
      exact(body, [], ["pid", "app", "background"]);
      if (body.background !== undefined && body.background !== true) throw invalid();
      if (body.app !== undefined && !text(body.app, 300)) throw invalid();
      const processId = body.pid === undefined ? undefined : pid(body.pid);
      if (body.background === true) return driver.windows({ pid: processId, app: body.app, background: true });
      return processId === undefined && body.app === undefined ? driver.windows() : driver.windows({ pid: processId, app: body.app });
    }
    case Method.SNAPSHOT: {
      exact(body, ["pid"], ["window", "exposePage"]);
      if (body.exposePage !== undefined && (body.exposePage !== true || body.window === undefined)) throw invalid();
      const window = body.window === undefined ? undefined : windowRef(body.window);
      return body.exposePage === true ? driver.snapshot(pid(body.pid), window, true) : driver.snapshot(pid(body.pid), window);
    }
    case Method.COMMAND_LINE: exact(body, ["pid"]); return driver.commandLine(pid(body.pid));
    case Method.CAPTURE: exact(body, ["pid", "window"]); if (!driver.capture) throw invalid(); return driver.capture(target());
    case Method.RAISE: exact(body, ["pid", "window"]); if (!driver.raise) throw invalid(); return driver.raise(target());
    case Method.GET_SYSTEM_IDLE_TIME: return readIdleCommand(command);
    case Method.FOCUSED_FIELD: {
      if (body.clearTransientPaste === true) {
        exact(body, ["clearTransientPaste"], ["requestId"]);
        if (body.requestId !== undefined && (!text(body.requestId, 128) || !/^[A-Za-z0-9_-]{1,128}$/u.test(body.requestId))) {
          throw invalid();
        }
        onClearTransientPaste(typeof body.requestId === "string" ? body.requestId : undefined);
        return true;
      }
      if (body.secureOnly === true) {
        exact(body, ["pid", "secureOnly"], ["point"]);
        const processId = pid(body.pid);
        const point = body.point === undefined ? undefined : numbers(body.point, 2);
        return checkSecureInputTarget({ pid: processId, ...(point === undefined ? {} : { point: { x: point[0]!, y: point[1]! } }) });
      }
      exact(body, ["pid"]); if (!driver.focusedField) throw invalid(); return driver.focusedField(pid(body.pid));
    }
    case Method.QR: exact(body, ["pid", "window", "frame"]); if (!driver.qr) throw invalid(); return driver.qr(target(), body.frame === null ? null : numbers(body.frame, 4));
    case Method.ACT: {
      exact(body, ["pid", "window", "ref", "fp", "kind"], ["value", "exposePage"]); target();
      if (body.exposePage !== undefined && body.exposePage !== true) throw invalid();
      if (!text(body.ref, 1024) || !text(body.fp, 4096) || typeof body.kind !== "string"
        || !["press", "text", "key"].includes(body.kind) || body.value !== undefined && !text(body.value, 4096, true)) throw invalid();
      return driver.act(body as unknown as NativeActRequest);
    }
    case Method.POINTER: {
      target(); numbers(body.windowFrame, 4);
      if (body.kind === "tap") {
        exact(body, ["kind", "pid", "window", "windowFrame", "area", "point"]);
        const [x, y, width, height] = numbers(body.area, 4) as [number, number, number, number], [px, py] = numbers(body.point, 2) as [number, number];
        if (width <= 0 || height <= 0 || px < x || px > x + width || py < y || py > y + height) throw invalid();
      }
      else if (body.kind === "type") { exact(body, ["kind", "pid", "window", "windowFrame", "value", "submit", "secure"]); if (!text(body.value, 4096, true) || typeof body.submit !== "boolean" || typeof body.secure !== "boolean") throw invalid(); }
      else throw invalid();
      if (!driver.pointer) throw invalid(); return driver.pointer(body as unknown as PointerRequest);
    }
    default: throw invalid();
  }
}
function record(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(); return value as Record<string, unknown>; }
function exact(value: Record<string, unknown>, required: string[], optional: string[] = []): void { if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw invalid(); }
function pid(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 0x7fff_ffff) throw invalid();
  return value;
}
function windowRef(value: unknown): NativeWindowRef {
  const item = record(value);
  exact(item, ["index", "title"], ["windowId"]);
  if (!Number.isSafeInteger(item.index) || (item.index as number) < 0 || !text(item.title, 300, true)) throw invalid();
  if (item.windowId !== undefined && (typeof item.windowId !== "number" || !Number.isSafeInteger(item.windowId) || item.windowId < 1 || item.windowId > 0xffff_ffff)) throw invalid();
  return item as unknown as NativeWindowRef;
}
function text(value: unknown, maximum: number, empty = false): value is string { return typeof value === "string" && (empty || !!value) && value.length <= maximum && !value.includes("\0"); }
function numbers(value: unknown, length: number): number[] { if (!Array.isArray(value) || value.length !== length || value.some(item => typeof item !== "number" || !Number.isFinite(item))) throw invalid(); return value as number[]; }
function invalid(): Error { return new Error("Native input handoff command is invalid."); }
function encodeNativeResult(value: unknown): Uint8Array { const bytes = Buffer.from(JSON.stringify(value, (key, item: unknown) => key === "jpeg" ? Buffer.from(item as Uint8Array).toString("base64") : item)); if (bytes.length > 8_000_000) throw invalid(); return bytes; }
function wipePictures(value: unknown): void { if (!value || typeof value !== "object") return; for (const [key, item] of Object.entries(value)) { if (key === "jpeg" && item instanceof Uint8Array) item.fill(0); else wipePictures(item); } }
function delay(ms: number, signal: AbortSignal): Promise<void> { return new Promise(resolve => { const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }; const timer = setTimeout(done, ms); timer.unref(); signal.addEventListener("abort", done, { once: true }); if (signal.aborted) done(); }); }

const execFileAsync = promisify(execFile);

async function readIdleCommand(
  command: Pick<NativeInputHandoffCommand, "payload">,
  plasma?: PlasmaIdleReader,
  signal?: AbortSignal
): Promise<number> {
  if (command.payload.byteLength > 65_536) throw invalid();
  exact(record(JSON.parse(Buffer.from(command.payload).toString("utf8"))), []);
  if (plasma?.enabled || usesPlasmaWayland(process.platform, process.env)) {
    const elapsed = await plasma?.read(signal);
    if (elapsed === undefined) throw new Error("Cannot verify current Plasma idle time and lock state.");
    return elapsed;
  }
  plasma?.close();
  return readDesktopIdleTimeMs();
}

async function readDesktopIdleTimeMs(): Promise<number> {
  const seconds = powerMonitor.getSystemIdleTime();
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1_000);
  }
  if (process.platform === "linux" && process.env["XDG_SESSION_TYPE"]?.toLowerCase() === "wayland") {
    try {
      const { stdout } = await execFileAsync(
        "gdbus",
        [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.ScreenSaver",
          "--object-path",
          "/org/freedesktop/ScreenSaver",
          "--method",
          "org.freedesktop.ScreenSaver.GetSessionIdleTime"
        ],
        { timeout: 1_500 }
      );
      const match = /\((?:uint32\s+)?(\d+),?\)/u.exec(stdout);
      if (match?.[1] !== undefined) {
        const raw = Number(match[1]);
        if (Number.isFinite(raw) && raw >= 0) {
          return raw;
        }
      }
    } catch {
      throw new Error("Wayland idle time query unavailable.");
    }
  }
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("System idle time is unavailable.");
  }
  return Math.round(seconds * 1_000);
}
