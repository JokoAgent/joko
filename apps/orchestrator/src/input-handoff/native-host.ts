import { createHash, randomUUID } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { fastifyConnectPlugin } from "@connectrpc/connect-fastify";
import type { FastifyInstance } from "fastify";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { ConnectionRecord } from "@joko/store";
import type { ComputerSecureInputTarget } from "@joko/tool-computer";
import type { ConnectionManager } from "../connection-manager.js";
import type { InputHandoffNativePort, InputHandoffOwner } from "./coordinator.js";
import type { HostWakeRecovery, SleepState } from "../sleep-aware.js";
import type { LiveHandoffWindow } from "./session.js";
import { NativeHandoffInputOwnership } from "./native-input-ownership.js";

export interface NativeInputHandoffLivePort {
  bringToFront(requestId: string, revision: number, digest: string, owner: InputHandoffOwner): Promise<boolean>;
  liveWindow(requestId: string, controllerDeviceId: string): Promise<LiveHandoffWindow | null>;
  isLiveViewCurrent(requestId: string, controllerDeviceId: string, windowId: number, processId: number): boolean;
  liveViewEnded(requestId: string, controllerDeviceId: string): void;
}

export interface NativeSystemContactsPort {
  readonly deviceId: string;
  readonly connectionId: string;
  assertCurrent(): void;
  read(request: contract.NativeSystemContactsReadRequest, assertCurrent: () => void, signal?: AbortSignal): Promise<contract.NativeSystemContactsReadResponse>;
  write(request: contract.NativeSystemContactsWriteRequest, assertCurrent: () => void, onAdmit: () => void, signal?: AbortSignal): Promise<contract.NativeSystemContactsWriteResponse>;
}

export class SystemContactsPermissionError extends Error {
  constructor() {
    super("Allow Joko to control Contacts in macOS System Settings under Privacy & Security, then Automation.");
  }
}

const Method = contract.NativeInputHandoffMethod;
const MAX_REQUEST = 65_536, MAX_RESPONSE = 8_000_000;
interface Authority { readonly connection: ConnectionRecord; readonly proof: string }
interface Command {
  readonly id: string; readonly method: contract.NativeInputHandoffMethod; readonly payload: Uint8Array; readonly assertCurrent: () => void;
  readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void; readonly cleanup: () => void; dispatched: boolean;
  readonly onAdmit?: () => void;
  admitted: boolean;
}
interface Host {
  readonly id: string; readonly generation: bigint; readonly pid: number; readonly authority: Authority; readonly pending: Map<string, Command>;
  readonly unlisten: () => void; readonly receipts: Map<string, { digest: string; expires: number }>;
  readonly supportsSystemContacts: boolean;
  readonly idleOnly: boolean;
  sleep?: { readonly sequence: bigint; readonly state: SleepState; readonly recovery?: HostWakeRecovery;
    readonly lastPowerEventAt?: number; readonly screenLocked: boolean };
  poll?: () => void; seenAt: number;
}

/** Exact committed Main mailbox. A dispatched effect is never re-enqueued
 * after an uncertain poll/completion; old host cleanup cannot name a new one. */
export class NativeInputHandoffHost implements InputHandoffNativePort {
  #host: Host | undefined; #generation = 0n; #closed = false;
  #power: { at: number; count: number; suspended: boolean } | undefined;
  #suspendedMs = 0;
  #workHeldAt: number | undefined;
  #workHeldMs = 0;
  #live: NativeInputHandoffLivePort | undefined;
  readonly #input = new NativeHandoffInputOwnership();
  readonly #sweep: ReturnType<typeof setInterval>;
  constructor(readonly connections: ConnectionManager) {
    this.#sweep = setInterval(() => {
      const host = this.#host;
      if (!host) return;
      try { this.#current(host); } catch { this.#retire(host); return; }
      this.#input.retireStale(host);
    }, 5_000);
    this.#sweep.unref();
  }
  setLiveHandoffPort(port: NativeInputHandoffLivePort): void { this.#live = port; }
  retireLiveView(requestId: string, controllerDeviceId?: string): void { this.#input.retireRequest(requestId, controllerDeviceId); }
  async clearTransientPaste(requestId?: string): Promise<void> {
    if (requestId !== undefined) this.#input.retireRequest(requestId);
    const host = this.#host;
    if (!host || host.idleOnly) return;
    try {
      await this.#call(host, Method.FOCUSED_FIELD, {
        clearTransientPaste: true,
        ...(requestId === undefined ? {} : { requestId })
      }, () => undefined, AbortSignal.timeout(1_500));
    } catch {
      // Best-effort Main clipboard clear when the native Desktop host is connected.
    }
  }
  currentDeviceId(): string | null { const host = this.#host; if (!host || host.idleOnly) return null; try { this.#current(host); return host.authority.connection.deviceId; } catch { return null; } }
  ownsConnection(connection: ConnectionRecord): boolean {
    const host = this.#host;
    return !!host && host.authority.connection.id === connection.id && this.currentDeviceId() === connection.deviceId;
  }
  currentDesktopProcessId(): number | undefined {
    const host = this.#host;
    if (!host || host.idleOnly) return undefined;
    try { this.#current(host); return host.pid; } catch { return undefined; }
  }
  systemContacts(): NativeSystemContactsPort | undefined {
    const host = this.#host;
    if (!host?.supportsSystemContacts) return undefined;
    const assertCurrent = () => {
      this.#current(host);
      if (this.connections.getDevice(host.authority.connection.deviceId).platform !== "darwin") throw unavailable();
    };
    try { assertCurrent(); } catch { return undefined; }
    return {
      deviceId: host.authority.connection.deviceId,
      connectionId: host.authority.connection.id,
      assertCurrent,
      read: async (request, check, signal) => {
        const value = await this.#call(host, Method.READ_SYSTEM_CONTACTS, toBinary(contract.NativeSystemContactsReadRequestSchema, request), check, signal);
        if (!(value instanceof Uint8Array)) throw unavailable();
        return fromBinary(contract.NativeSystemContactsReadResponseSchema, value);
      },
      write: async (request, check, onAdmit, signal) => {
        const value = await this.#call(host, Method.WRITE_SYSTEM_CONTACTS, toBinary(contract.NativeSystemContactsWriteRequestSchema, request), check, signal, onAdmit);
        if (!(value instanceof Uint8Array)) throw unavailable();
        return fromBinary(contract.NativeSystemContactsWriteResponseSchema, value);
      }
    };
  }
  async checkSecureInputTarget(target: ComputerSecureInputTarget, signal: AbortSignal, assertCurrent: () => void): Promise<boolean> {
    const host = this.#host;
    if (host === undefined || host.idleOnly) throw unavailable();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    // The secure-only field query uses the same Main mailbox and sends no input value.
    const raw = await this.#call(host, Method.FOCUSED_FIELD, {
      pid: target.pid, secureOnly: true, ...(target.point === undefined ? {} : { point: [target.point.x, target.point.y] })
    }, assertCurrent, deadline);
    if (typeof raw !== "boolean") {
      throw new Error("Secure field inspection failed.");
    }
    return raw;
  }

  /** A service-local counter, independent of the lifetime of an input grant.
   * Never import a new Desktop process's past sleeps into a live grace window. */
  desktopSuspendedMs(): number {
    return this.#suspendedMs + (this.#power?.suspended ? Math.max(0, performance.now() - this.#power.at) : 0);
  }

  /** Local work stays paused through wake confirmation. The physical power
   * counter above has a separate use for grace periods measured from resume. */
  desktopWorkNow(): number {
    if (this.#workHeldAt !== undefined && !this.desktopSleepState()) this.#observeWorkState(undefined);
    return (this.#workHeldAt ?? performance.now()) - this.#workHeldMs;
  }

  #observeWorkState(state: SleepState | undefined): void {
    if (state === "asleep" || state === "waking") {
      this.#workHeldAt ??= performance.now();
    } else if (this.#workHeldAt !== undefined) {
      this.#workHeldMs += Math.max(0, performance.now() - this.#workHeldAt);
      this.#workHeldAt = undefined;
    }
  }

  #observePower(power: contract.NativeDesktopPowerSleep | undefined): void {
    if (!power) {
      this.#suspendedMs = this.desktopSuspendedMs();
      this.#power = undefined;
      return;
    }
    const at = performance.now(), count = Number(power.suspendedMs);
    if (this.#power) {
      const elapsed = Math.max(0, at - this.#power.at);
      this.#suspendedMs += Math.max(0, Math.min(elapsed, count - this.#power.count));
    }
    this.#power = { at, count, suspended: power.suspended };
  }

  desktopSleepState(): SleepState | undefined {
    const host = this.#host;
    if (!host?.sleep) return undefined;
    try { this.#current(host); return host.sleep.state; } catch { return undefined; }
  }

  desktopPresence(): "active" | "locked" | "asleep" | undefined {
    const state = this.desktopSleepState();
    if (state === undefined) return undefined;
    return state === "awake" ? this.#host?.sleep?.screenLocked ? "locked" : "active" : "asleep";
  }

  didSystemSuspendSince(since: number): boolean | undefined {
    const state = this.desktopSleepState();
    if (state === undefined) return undefined;
    const observed = this.#host?.sleep?.lastPowerEventAt;
    return state === "asleep" || observed !== undefined && observed >= since;
  }

  desktopWakeRecovery(): HostWakeRecovery | undefined {
    const host = this.#host;
    if (!host?.sleep?.recovery) return undefined;
    try { this.#current(host); return host.sleep.recovery; } catch { return undefined; }
  }

  async getSystemIdleTimeMs(signal?: AbortSignal): Promise<number | undefined> {
    const host = this.#host;
    if (host === undefined) return undefined;
    const deadline = signal === undefined ? AbortSignal.timeout(3_000) : AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
    const raw = await this.#call(host, Method.GET_SYSTEM_IDLE_TIME, {}, () => undefined, deadline);
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
      throw new Error("System idle time probe returned invalid output.");
    }
    return raw;
  }

  createDriver(assertCurrent: () => void): { readonly driver: contract.HandoffDriver; readonly hostPid: number } | null {
    const host = this.#host; if (!host || host.idleOnly) return null;
    try { this.#current(host); assertCurrent(); } catch { return null; }
    const call = <T>(method: contract.NativeInputHandoffMethod, body: unknown = {}): Promise<T> => this.#call(host, method, body, assertCurrent) as Promise<T>;
    const target = (pid: number, window?: contract.NativeWindowRef) => ({ pid, ...(window ? { window } : {}) });
    return { hostPid: host.pid, driver: {
      permission: () => call(Method.PERMISSION), requestPermission: () => call(Method.REQUEST_PERMISSION), windows: query => call(Method.WINDOWS, query),
      snapshot: (pid, window, exposePage) => call(Method.SNAPSHOT, { ...target(pid, window), exposePage }), act: request => call(Method.ACT, request),
      commandLine: pid => call(Method.COMMAND_LINE, { pid }), capture: value => call(Method.CAPTURE, target(value.pid, value.window)),
      focusedField: pid => call(Method.FOCUSED_FIELD, { pid }), pointer: request => call(Method.POINTER, request),
      qr: (value, frame) => call(Method.QR, { ...target(value.pid, value.window), frame }), raise: value => call(Method.RAISE, target(value.pid, value.window))
    } };
  }
  service(): ServiceImpl<typeof contract.DesktopInputHandoffHostService> {
    const auth = (context: HandlerContext): Authority => {
      context.signal.throwIfAborted();
      try { const connection = this.connections.authenticate(context.requestHeader.get("authorization") ?? undefined), proof = context.requestHeader.get(DESKTOP_HOST_AUTHORIZATION_HEADER) ?? "";
        this.connections.authenticateDesktopHost(connection, proof); return { connection, proof };
      } catch { throw new ConnectError("Committed Desktop host authentication is required.", Code.Unauthenticated); }
    };
    return {
      bringInputHandoffToFront: async (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration);
        if (!this.#live || host.idleOnly) throw unavailable();
        const revision = Number(request.expectedRevision);
        if (!request.requestId || request.requestId.length > 512 || !Number.isSafeInteger(revision) || revision < 1
          || !/^[a-f0-9]{64}$/u.test(request.presentationSha256)) throw unavailable();
        const assertCurrent = () => { context.signal.throwIfAborted(); this.#current(host); };
        const { id: connectionId, deviceId } = host.authority.connection;
        const activated = await this.#live.bringToFront(request.requestId, revision, request.presentationSha256,
          { connectionId, deviceId, assertCurrent });
        assertCurrent();
        return create(contract.BringInputHandoffToFrontResponseSchema, { activated });
      },
      registerNativeInputHandoffHost: (request, context) => {
        const authority = auth(context);
        const idleOnly = request.platform !== "darwin";
        if (this.#closed || !["darwin", "win32", "linux"].includes(request.platform)
          || request.platform !== this.connections.getDevice(authority.connection.deviceId).platform
          || (idleOnly && request.supportsSystemContacts)
          || !/^[a-f0-9-]{36}$/u.test(request.hostInstanceId) || !Number.isSafeInteger(request.processId) || request.processId <= 0) throw unavailable();
        let host = this.#host;
        if (host && (host.id !== request.hostInstanceId || host.pid !== request.processId || host.authority.connection.id !== authority.connection.id
          || host.authority.proof !== authority.proof || host.idleOnly !== idleOnly || host.supportsSystemContacts !== request.supportsSystemContacts)) this.#retire(host);
        host = this.#host;
        if (!host) {
          let captured!: Host;
          const unlisten = this.connections.onRevoked(authority.connection.id, () => this.#retire(captured));
          host = captured = { id: request.hostInstanceId, generation: ++this.#generation, pid: request.processId, authority,
            idleOnly, supportsSystemContacts: request.supportsSystemContacts, pending: new Map(), receipts: new Map(), unlisten, seenAt: Date.now() }; this.#host = host;
        }
        this.#current(host); host.seenAt = Date.now();
        return create(contract.RegisterNativeInputHandoffHostResponseSchema, { hostGeneration: host.generation });
      },
      reportNativeDesktopSleepState: (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration);
        if (host.idleOnly) throw unavailable();
        const state = request.state === contract.NativeDesktopSleepState.ASLEEP ? "asleep"
          : request.state === contract.NativeDesktopSleepState.WAKING ? "waking"
          : request.state === contract.NativeDesktopSleepState.AWAKE ? "awake" : undefined;
        if (!state || request.sequence <= 0n) throw new ConnectError("Invalid Desktop sleep observation.", Code.InvalidArgument);
        const accepted = request.sequence > (host.sleep?.sequence ?? 0n);
        if (accepted) {
          let recovery: HostWakeRecovery | undefined;
          if (request.recovery) {
            const { suspendedAtMs, confirmedAtMs, remoteHeld, networkReady } = request.recovery;
            const suspendedAt = Number(suspendedAtMs), confirmedAt = confirmedAtMs === undefined ? undefined : Number(confirmedAtMs);
            const validTime = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= Date.now() + 5_000;
            if (!validTime(suspendedAt) || (confirmedAt === undefined ? networkReady : !validTime(confirmedAt) || remoteHeld)) {
              throw new ConnectError("Invalid Desktop wake recovery.", Code.InvalidArgument);
            }
            recovery = { hostGeneration: host.generation, suspendedAt, confirmedAt, remoteHeld, networkReady };
          }
          const power = request.powerSleep;
          const lastPowerEventAt = power?.lastPowerEventAtMs === undefined ? undefined : Number(power.lastPowerEventAtMs);
          if (lastPowerEventAt !== undefined && (!Number.isSafeInteger(lastPowerEventAt) || lastPowerEventAt <= 0 ||
            lastPowerEventAt > Date.now() + 5_000)) throw new ConnectError("Invalid Desktop power event.", Code.InvalidArgument);
          if (power && (!Number.isSafeInteger(Number(power.suspendedMs)) || power.suspended && (state !== "asleep" || !recovery?.remoteHeld))) {
            throw new ConnectError("Invalid Desktop suspension.", Code.InvalidArgument);
          }
          this.#observePower(power);
          this.#observeWorkState(state);
          host.sleep = { sequence: request.sequence, state, recovery, lastPowerEventAt, screenLocked: power?.screenLocked === true };
        }
        return create(contract.ReportNativeDesktopSleepStateResponseSchema, { accepted });
      },
      pollNativeInputHandoffCommand: async (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration);
        host.seenAt = Date.now();
        let command = this.#next(host);
        if (!command) {
          if (host.poll) throw unavailable();
          await new Promise<void>(resolve => {
            const finish = () => { clearTimeout(timer); context.signal.removeEventListener("abort", finish); if (host.poll === finish) host.poll = undefined; resolve(); };
            const timer = setTimeout(finish, 20_000); timer.unref(); host.poll = finish; context.signal.addEventListener("abort", finish, { once: true });
          });
          this.#current(host); context.signal.throwIfAborted(); command = this.#next(host);
        }
        return create(contract.PollNativeInputHandoffCommandResponseSchema, command ? { command: { commandId: command.id, method: command.method, payload: command.payload } } : {});
      },
      admitNativeInputHandoffCommand: (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration), command = host.pending.get(request.commandId);
        host.seenAt = Date.now();
        let current = !!command?.dispatched; try { command?.assertCurrent(); } catch (error) { current = false; if (command) this.#fail(host, command, error); }
        if (current && command !== undefined && !command.admitted) {
          try { command.onAdmit?.(); command.admitted = true; }
          catch (error) { current = false; this.#fail(host, command, error); }
        }
        return create(contract.AdmitNativeInputHandoffCommandResponseSchema, { current });
      },
      resolveNativeInputHandoffWindow: async (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration); host.seenAt = Date.now();
        if (host.idleOnly) throw unavailable();
        assertWindowRequest(request); const window = await this.#live?.liveWindow(request.requestId, request.controllerDeviceId);
        this.#current(host); context.signal.throwIfAborted();
        return create(contract.ResolveNativeInputHandoffWindowResponseSchema, window ? { window: {
          requestId: request.requestId, windowId: window.windowId, processId: window.pid, app: window.app, title: window.title, frame: window.frame
        } } : {});
      },
      checkNativeInputHandoffWindow: (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration); if (host.idleOnly) throw unavailable();
        host.seenAt = Date.now(); assertWindowRequest(request);
        return create(contract.CheckNativeInputHandoffWindowResponseSchema, { current: this.#live?.isLiveViewCurrent(request.requestId, request.controllerDeviceId, request.windowId, request.processId) === true });
      },
      endNativeInputHandoffWindow: (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration); if (host.idleOnly) throw unavailable();
        host.seenAt = Date.now(); assertWindowRequest(request);
        this.#input.retireWindow(host, request);
        if (this.#live?.isLiveViewCurrent(request.requestId, request.controllerDeviceId, request.windowId, request.processId)) this.#live.liveViewEnded(request.requestId, request.controllerDeviceId);
        return create(contract.EndNativeInputHandoffWindowResponseSchema);
      },
      beginNativeInputHandoffInput: async (request, context) => {
        const window = request.window; if (!window) throw unavailable();
        const host = this.#entry(auth(context), window.hostInstanceId, window.hostGeneration); if (host.idleOnly) throw unavailable();
        host.seenAt = Date.now(); assertWindowRequest(window);
        const assertCurrent = () => { this.#current(host); if (!this.#live?.isLiveViewCurrent(window.requestId, window.controllerDeviceId, window.windowId, window.processId)) throw unavailable(); };
        const batch = await this.#input.begin({ instanceId: host.id, deviceId: host.authority.connection.deviceId, token: host }, request.inputOwnerId,
          window, request.gestureState, assertCurrent, context.signal);
        return create(contract.BeginNativeInputHandoffInputResponseSchema, { inputBatchId: batch });
      },
      finishNativeInputHandoffInput: (request, context) => {
        const window = request.window; if (!window) throw unavailable();
        const host = this.#entry(auth(context), window.hostInstanceId, window.hostGeneration); if (host.idleOnly) throw unavailable();
        host.seenAt = Date.now(); assertWindowRequest(window);
        this.#input.finish({ instanceId: host.id, deviceId: host.authority.connection.deviceId }, request.inputOwnerId,
          window, request.inputBatchId, request.closed);
        return create(contract.FinishNativeInputHandoffInputResponseSchema);
      },
      completeNativeInputHandoffCommand: (request, context) => {
        const host = this.#entry(auth(context), request.hostInstanceId, request.hostGeneration); host.seenAt = Date.now();
        if (request.payload.byteLength > MAX_RESPONSE) throw unavailable();
        const digest = createHash("sha256").update(request.success ? "1" : "0").update(request.payload).digest("hex"), receipt = host.receipts.get(request.commandId);
        if (receipt) return create(contract.CompleteNativeInputHandoffCommandResponseSchema, { accepted: receipt.digest === digest });
        const command = host.pending.get(request.commandId); if (!command?.dispatched) return create(contract.CompleteNativeInputHandoffCommandResponseSchema, { accepted: false });
        try {
          command.assertCurrent();
          if (isSystemContactsMethod(command.method)) {
            if (!command.admitted) throw unavailable();
            this.#finish(host, command);
            if (request.success) command.resolve(request.payload);
            else if (Buffer.from(request.payload).toString("utf8") === "permission") command.reject(new SystemContactsPermissionError());
            else command.reject(new Error("The macOS Contacts command failed."));
          } else {
            if (!request.success) throw new Error("Native input handoff failed.");
            const value: unknown = JSON.parse(Buffer.from(request.payload).toString("utf8"), (key, value: unknown) => key === "jpeg" && typeof value === "string" ? decodeJpeg(value) : value);
            this.#finish(host, command); command.resolve(value);
          }
          host.receipts.set(command.id, { digest, expires: Date.now() + 60_000 });
          for (const [id, item] of host.receipts) if (item.expires <= Date.now()) host.receipts.delete(id);
          return create(contract.CompleteNativeInputHandoffCommandResponseSchema, { accepted: true });
        } catch (error) { this.#fail(host, command, error); return create(contract.CompleteNativeInputHandoffCommandResponseSchema, { accepted: false }); }
      }
    };
  }
  close(): void { this.#closed = true; clearInterval(this.#sweep); if (this.#host) this.#retire(this.#host); this.#input.close(); }
  #call(host: Host, method: contract.NativeInputHandoffMethod, value: unknown, assertCurrent: () => void, signal?: AbortSignal, onAdmit?: () => void): Promise<unknown> {
    if (host.idleOnly && method !== Method.GET_SYSTEM_IDLE_TIME) throw unavailable();
    const assertCommandCurrent = () => { this.#current(host); signal?.throwIfAborted(); assertCurrent(); };
    assertCommandCurrent();
    const contacts = isSystemContactsMethod(method);
    if (contacts && [...host.pending.values()].some(command => isSystemContactsMethod(command.method))) {
      throw new ConnectError("A macOS Contacts request is already running.", Code.ResourceExhausted);
    }
    const payload = value instanceof Uint8Array ? value : Buffer.from(JSON.stringify(value));
    if (payload.length > MAX_REQUEST || host.pending.size >= 32) throw unavailable();
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const retire = () => { const entry = host.pending.get(id); if (entry) this.#fail(host, entry); };
      const timeout = setTimeout(retire, contacts ? 190_000 : 30_000); timeout.unref();
      const cleanup = () => { clearTimeout(timeout); signal?.removeEventListener("abort", retire); };
      const command: Command = { id, method, payload, assertCurrent: assertCommandCurrent, resolve, reject, cleanup,
        ...(onAdmit === undefined ? {} : { onAdmit }), dispatched: false, admitted: false };
      host.pending.set(id, command); signal?.addEventListener("abort", retire, { once: true }); host.poll?.();
    });
  }
  #next(host: Host): Command | undefined {
    for (const command of host.pending.values()) if (!command.dispatched) { try { command.assertCurrent(); } catch (error) { this.#fail(host, command, error); continue; } command.dispatched = true; return command; } return undefined;
  }
  #entry(authority: Authority, id: string, generation: bigint): Host {
    const host = this.#host;
    if (!host || host.id !== id || host.generation !== generation || host.authority.connection.id !== authority.connection.id || host.authority.proof !== authority.proof) throw unavailable();
    this.#current(host); return host;
  }
  #current(host: Host): void {
    if (this.#closed || this.#host !== host || Date.now() - host.seenAt > 45_000) throw unavailable();
    this.connections.authenticateDesktopHost(host.authority.connection, host.authority.proof);
  }
  #finish(host: Host, command: Command): void { command.cleanup(); host.pending.delete(command.id); command.payload.fill(0); }
  #fail(host: Host, command: Command, cause?: unknown): void {
    this.#finish(host, command);
    const contacts = isSystemContactsMethod(command.method);
    command.reject(contacts && cause instanceof Error ? cause : new Error(contacts
      ? "The originating macOS Contacts host is unavailable." : "Native input handoff is unavailable."));
  }
  #retire(host: Host): void {
    this.#input.retireHost(host);
    if (this.#host === host) {
      this.#observePower(undefined);
      this.#observeWorkState(undefined);
      this.#host = undefined;
    }
    host.unlisten(); host.poll?.();
    for (const command of host.pending.values()) this.#fail(host, command); host.receipts.clear();
  }
}
export async function registerInputHandoffNativeHost(server: FastifyInstance, host: NativeInputHandoffHost): Promise<void> {
  server.addHook("onClose", () => host.close());
  await server.register(async scope => {
    scope.addHook("onRequest", async (request, reply) => {
      if (!loopback(request.ip) || !loopback(request.raw.socket.localAddress ?? "")) return reply.code(403).send({ error: "Native input handoff is only available locally." });
    });
    await scope.register(fastifyConnectPlugin, { routes: router => router.service(contract.DesktopInputHandoffHostService, host.service()), readMaxBytes: MAX_RESPONSE + 4096, writeMaxBytes: MAX_RESPONSE + 4096 });
  });
}
function isSystemContactsMethod(method: contract.NativeInputHandoffMethod): boolean {
  return method === Method.READ_SYSTEM_CONTACTS || method === Method.WRITE_SYSTEM_CONTACTS;
}
function unavailable(): ConnectError { return new ConnectError("Native input handoff is unavailable.", Code.FailedPrecondition); }
function loopback(value: string): boolean { return value === "127.0.0.1" || value === "::1" || value.startsWith("::ffff:127."); }
function decodeJpeg(value: string): Uint8Array { if (!value || value.length > 440_004 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) throw unavailable(); const bytes = Buffer.from(value, "base64"); if (bytes.length > 330_000) throw unavailable(); return bytes; }
function assertWindowRequest(request: Omit<contract.NativeInputHandoffWindowScope, "$typeName">): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(request.requestId) || !request.controllerDeviceId || request.controllerDeviceId.length > 256 || /[\u0000-\u001f\u007f]/u.test(request.controllerDeviceId)) throw unavailable();
}
