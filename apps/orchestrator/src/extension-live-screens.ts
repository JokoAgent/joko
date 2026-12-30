import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import sharp from "sharp";
import {
  EXTENSION_LIVE_SCREEN_ICONS, EXTENSION_LIVE_SCREEN_PLATFORMS, ExtensionLiveScreenGeometryChangedSchema, ExtensionLiveScreenLeaseSchema,
  ExtensionLiveScreenSchema, type ExtensionLiveScreen, type ExtensionLiveScreenButton,
  type ExtensionLiveScreenInput, type ExtensionLiveScreenLease
} from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { localExtensionTaskViewSession } from "./extension-task-view-dispatcher.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";

type ScreenMethod = "list" | "open" | "frame" | "input" | "close";
const LEASE_IDLE_MS = 30_000;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_PIXELS = 16_777_216;
const FRAME_INTERVAL_MS = 100;
const SCOPE_REFRESH_MS = 1_000;
const SCREEN_ID = /^[a-zA-Z0-9._:-]{1,128}$/u;
const LEASE_ID = /^extension_screen_[0-9a-f]{32}$/u;
const MAX_TOUCHES = 10;
const LIST_TIMEOUT_MS = 5_000;
const LIST_BACKOFF_MS = 30_000;
const MAX_LIST_BACKOFF_MS = 300_000;
const LIST_TIMEOUT_LIMIT = 3;

export interface ExtensionLiveScreenProvider {
  readonly extensionId: string;
  readonly extensionName: string;
  readonly revision: bigint;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  invoke(method: ScreenMethod, input: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>;
}

export interface LiveScreenCaller {
  readonly connectionId: string;
  readonly assertCurrent: () => void;
  readonly onRevoked: (listener: () => void) => () => void;
}

interface Lease {
  readonly screenKey: string;
  readonly receipt: ExtensionLiveScreenLease;
  readonly provider: ExtensionLiveScreenProvider;
  readonly connectionId: string;
  readonly assertAuthorized: () => void;
  readonly revoked: AbortSignal;
  readonly assertCurrent: () => void;
  readonly signal: AbortController;
  readonly unregister: () => void;
  contacts: Set<number>;
  sequence: bigint;
  geometry: string;
  geometryRevision: number;
  input: Promise<void> | undefined;
  watch: boolean;
  nextScopeCheck: number;
  checking: Promise<void> | undefined;
  expiresAt: number;
  timer?: NodeJS.Timeout;
}

interface DiscoveryFailure {
  readonly count: number;
  readonly consecutiveTimeouts: number;
  readonly failedAt: number;
  readonly retryAt: number;
}

interface Discovery {
  readonly requests: Map<string, { readonly result: Promise<unknown>; readonly cancel: AbortController; readers: number }>;
  failures: Map<string, DiscoveryFailure>;
}

async function waitForScreenRead(result: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([cancelled, result]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** Owns virtual-screen leases separately from native desktop capture and input. */
export class ExtensionLiveScreens {
  readonly #leases = new Map<string, Lease>();
  readonly #busy = new Set<string>();
  readonly #shutdown = new AbortController();
  readonly #opening = new Set<Promise<void>>();
  readonly #closing = new Map<string, { connectionId: string; screenKey: string; done: Promise<void> }>();
  readonly #discovery = new WeakMap<AbortSignal, Discovery>();

  constructor(private readonly store: OperationalStore, private readonly providers: (sessionId: string) => readonly ExtensionLiveScreenProvider[]) {}

  async list(sessionId: string, caller: LiveScreenCaller, signal: AbortSignal): Promise<ExtensionLiveScreen[]> {
    const { fence, taskKey } = this.#taskFence(sessionId, caller);
    const revoked = new AbortController();
    const unregister = caller.onRevoked(() => revoked.abort());
    const scope = AbortSignal.any([signal, revoked.signal, this.#shutdown.signal]);
    try {
      scope.throwIfAborted();
      const found = await Promise.allSettled(this.providers(sessionId).slice(0, 64).map(async provider => ({
        provider, result: await this.#discover(provider, taskKey, sessionId, scope)
      })));
      scope.throwIfAborted();
      fence();
      return found.flatMap(outcome => {
        if (outcome.status !== "fulfilled") return [];
        const { provider, result } = outcome.value;
        // A faster provider may have lost its grant while another was running.
        try { provider.signal.throwIfAborted(); provider.assertCurrent(); } catch { return []; }
        return screensForTask(result, sessionId, provider);
      }).slice(0, 64);
    } finally { unregister(); }
  }

  // Only passive discovery shares a read. Opening, watching and input always
  // recheck task ownership directly with the original plugin.
  async #discover(provider: ExtensionLiveScreenProvider, taskKey: string, sessionId: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    provider.signal.throwIfAborted();
    provider.assertCurrent();
    const state: Discovery = this.#discovery.get(provider.signal) ?? { requests: new Map(), failures: new Map() };
    this.#discovery.set(provider.signal, state);
    const key = JSON.stringify([provider.extensionId, provider.revision.toString(), taskKey]);
    const failure = state.failures.get(key), now = Date.now();
    if (failure && (failure.consecutiveTimeouts >= LIST_TIMEOUT_LIMIT
      || (now >= failure.failedAt && now < failure.retryAt))) return undefined;
    let request = state.requests.get(key);
    if (!request) {
      const cancel = new AbortController();
      const result = this.#readScreens(provider, sessionId, key, state.failures, cancel.signal)
        .finally(() => { if (state.requests.get(key)?.cancel === cancel) state.requests.delete(key); });
      request = { cancel, result, readers: 0 };
      state.requests.set(key, request);
    }
    request.readers++;
    try { return await waitForScreenRead(request.result, signal); }
    finally {
      if (--request.readers === 0 && state.requests.get(key) === request) {
        state.requests.delete(key);
        request.cancel.abort();
      }
    }
  }

  async #readScreens(provider: ExtensionLiveScreenProvider, sessionId: string, key: string,
    failures: Map<string, DiscoveryFailure>, cancelled: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(LIST_TIMEOUT_MS);
    const scope = AbortSignal.any([cancelled, provider.signal, this.#shutdown.signal, timeout]);
    try {
      const result = await waitForScreenRead(provider.invoke("list", { sessionId }, scope), scope);
      scope.throwIfAborted();
      provider.assertCurrent();
      failures.delete(key);
      return result;
    } catch (error) {
      if (cancelled.aborted || provider.signal.aborted || this.#shutdown.signal.aborted) throw error;
      provider.assertCurrent();
      const previous = failures.get(key);
      const count = (previous?.count ?? 0) + 1, failedAt = Date.now();
      const timedOut = timeout.aborted || error instanceof Error && error.name === "TimeoutError"
        || error instanceof ConnectError && error.code === Code.DeadlineExceeded;
      const consecutiveTimeouts = timedOut ? (previous?.consecutiveTimeouts ?? 0) + 1 : 0;
      const delay = Math.min(MAX_LIST_BACKOFF_MS, LIST_BACKOFF_MS * 2 ** (count - 1));
      failures.delete(key);
      if (failures.size >= 128) failures.delete(failures.keys().next().value!);
      failures.set(key, { count, failedAt, consecutiveTimeouts, retryAt: failedAt + delay });
      throw error;
    }
  }

  #interacted(provider: ExtensionLiveScreenProvider): void {
    // Replace the map so an older pending read cannot reinstate the failure.
    const state = this.#discovery.get(provider.signal);
    if (state) state.failures = new Map();
  }

  async open(request: { readonly sessionId: string; readonly extensionId: string; readonly revision: bigint;
    readonly screenId: string; readonly control: boolean; readonly expectedSessionGeneration: bigint;
    readonly video?: { readonly fps: number; readonly quality: string } },
    caller: LiveScreenCaller, signal: AbortSignal): Promise<ExtensionLiveScreenLease> {
    const { fence } = this.#taskFence(request.sessionId, caller, request.expectedSessionGeneration);
    const video = request.video;
    if (video && (![30, 60].includes(video.fps) || !["auto", "saver", "hd"].includes(video.quality))) {
      throw new ConnectError("Unsupported plugin screen video settings.", Code.InvalidArgument);
    }
    const provider = this.providers(request.sessionId).find(item => item.extensionId === request.extensionId && item.revision === request.revision);
    if (!provider || !SCREEN_ID.test(request.screenId)) throw unavailable();
    const key = this.#screenKey(provider, request.screenId);
    // A disconnected watcher may finish transport shutdown before its plugin
    // close handler settles. Let the next authorized viewer wait for that close.
    const closing = [...this.#closing.values()].find(item => item.screenKey === key);
    if (closing) {
      await closing.done;
      signal.throwIfAborted();
      fence();
      provider.assertCurrent();
    }
    if (this.#busy.has(key) || [...this.#leases.values()].some(lease => lease.screenKey === key)
      || this.#leases.size + this.#busy.size >= 16) {
      throw new ConnectError("The plugin screen is already in use.", Code.ResourceExhausted);
    }
    this.#busy.add(key);
    let settleOpening!: () => void;
    const opening = new Promise<void>(resolve => { settleOpening = resolve; });
    this.#opening.add(opening);
    const sessionId = request.sessionId;
    const selector = { sessionId, screenId: request.screenId };
    const lifetime = new AbortController(), revoked = new AbortController();
    const assertAuthorized = () => { revoked.signal.throwIfAborted(); fence(); provider.assertCurrent(); };
    const current = () => { assertAuthorized(); lifetime.signal.throwIfAborted(); };
    const leaseId = "extension_screen_" + randomUUID().replaceAll("-", "");
    let unregister: (() => void) | undefined;
    let opened = false;
    try {
      const retire = () => { revoked.abort(); lifetime.abort(); void this.#retire(leaseId); };
      provider.signal.addEventListener("abort", retire, { once: true });
      const revoke = caller.onRevoked(retire);
      unregister = () => { revoke(); provider.signal.removeEventListener("abort", retire); };
      const scope = AbortSignal.any([signal, provider.signal, lifetime.signal, this.#shutdown.signal, AbortSignal.timeout(15_000)]);
      scope.throwIfAborted();
      const list = await provider.invoke("list", { sessionId }, scope);
      current();
      scope.throwIfAborted();
      const screen = screensForTask(list, sessionId, provider).find(item => item.screenId === request.screenId);
      if (!screen) throw unavailable();
      // The original plugin receives a stable lease even if its response is lost.
      opened = true;
      const settings = video && { fps: video.fps, quality: video.quality };
      const result = await provider.invoke("open", { ...selector, leaseId, control: request.control, ...settings }, scope);
      current();
      scope.throwIfAborted();
      const receipt = create(ExtensionLiveScreenLeaseSchema, {
        leaseId, sessionId, screen, control: request.control, ...parseGeometry(result), ...(settings ? { video: settings } : {})
      });
      current();
      const lease: Lease = {
        assertAuthorized, revoked: revoked.signal, contacts: new Set(),
        receipt, provider, screenKey: key, connectionId: caller.connectionId, assertCurrent: current, signal: lifetime, sequence: 0n,
        geometry: "", geometryRevision: 0, input: undefined, watch: false, nextScopeCheck: Date.now() + SCOPE_REFRESH_MS, checking: undefined,
        expiresAt: Date.now() + LEASE_IDLE_MS, unregister
      };
      this.#leases.set(leaseId, lease);
      this.#scheduleExpiration(lease);
      this.#interacted(provider);
      return receipt;
    } catch (error) {
      unregister?.();
      if (opened) await this.#closeProvider(provider, selector, leaseId);
      if (error instanceof ConnectError) throw error;
      throw unavailable();
    } finally {
      this.#busy.delete(key);
      this.#opening.delete(opening);
      settleOpening();
    }
  }

  async *watch(leaseId: string, caller: LiveScreenCaller, signal: AbortSignal): AsyncGenerator<ScreenFrame> {
    const lease = this.#owned(leaseId, caller);
    if (lease.watch) throw new ConnectError("This plugin screen is already being watched.", Code.AlreadyExists);
    lease.watch = true;
    const scope = AbortSignal.any([signal, lease.signal.signal, lease.provider.signal]);
    const video = lease.receipt.video;
    const interval = video ? Math.ceil(1_000 / video.fps) : FRAME_INTERVAL_MS;
    try {
      while (!scope.aborted) {
        lease.assertCurrent();
        const startedAt = Date.now();
        await this.#checkScreenScope(lease, false);
        scope.throwIfAborted();
        const value = await lease.provider.invoke("frame", this.#selector(lease), AbortSignal.any([scope, AbortSignal.timeout(5_000)]));
        const frame = value === null ? undefined : await parseFrame(value, video?.quality);
        scope.throwIfAborted();
        lease.assertCurrent();
        lease.expiresAt = Date.now() + LEASE_IDLE_MS;
        if (frame) {
          const { rotation, ...output } = frame;
          const geometry = [frame.width, frame.height, rotation].join("/");
          if (video && geometry !== lease.geometry) {
            lease.geometry = geometry;
            lease.geometryRevision++;
            // An up event for the previous orientation may already be in flight.
            // Release the provider's contacts before exposing new coordinates.
            if (lease.contacts.size) {
              await this.#releaseRotatedContacts(lease, scope);
              scope.throwIfAborted();
              lease.assertCurrent();
            }
          }
          yield { ...output, geometryRevision: lease.geometryRevision };
        }
        await delay(Math.max(0, interval - (Date.now() - startedAt)), undefined, { signal: scope });
      }
    } catch {
      if (!scope.aborted) throw unavailable();
    } finally {
      lease.watch = false;
      await this.#retire(leaseId);
    }
  }

  async input(leaseId: string, sequence: bigint, events: readonly ExtensionLiveScreenInput[], caller: LiveScreenCaller, signal: AbortSignal,
    geometryRevision = 0): Promise<bigint> {
    const lease = this.#owned(leaseId, caller);
    if (!lease.receipt.control || !lease.watch) throw new ConnectError("This plugin screen is view-only.", Code.PermissionDenied);
    if (sequence !== lease.sequence + 1n) throw new ConnectError("The live-screen input sequence changed.", Code.FailedPrecondition);
    const changed = () => new ConnectError("The plugin screen geometry has changed.", Code.FailedPrecondition, undefined,
      lease.receipt.video && geometryRevision > 0 && geometryRevision < lease.geometryRevision
        ? [{ desc: ExtensionLiveScreenGeometryChangedSchema, value: { leaseId, sequence, geometryRevision: lease.geometryRevision } }]
        : undefined);
    if (geometryRevision !== lease.geometryRevision || lease.receipt.video && !geometryRevision) throw changed();
    if (lease.input) throw new ConnectError("The live-screen input sequence changed.", Code.FailedPrecondition);
    const input = parseInput(events, lease.receipt);
    const contacts = new Set(lease.contacts), attempted = new Set<number>();
    for (const { event } of events) {
      if (event.case === "release") contacts.clear();
      if (event.case !== "touch") continue;
      for (const touch of event.value.touches) {
        if (touch.phase === "up" || touch.phase === "cancel") contacts.delete(touch.pointerId);
        else { contacts.add(touch.pointerId); attempted.add(touch.pointerId); }
      }
      if (contacts.size > lease.receipt.maxTouches) throw new ConnectError("Too many held screen contacts.", Code.InvalidArgument);
    }
    signal.throwIfAborted();
    let dispatched = false;
    const scope = AbortSignal.any([signal, lease.signal.signal, lease.provider.signal, AbortSignal.timeout(5_000)]);
    const delivery = (async () => {
      await this.#checkScreenScope(lease, true);
      scope.throwIfAborted();
      lease.assertCurrent();
      if (geometryRevision !== lease.geometryRevision) return;
      lease.sequence = sequence;
      dispatched = true;
      // Keep potentially held contacts until the plugin has acknowledged the batch.
      for (const pointer of attempted) lease.contacts.add(pointer);
      await lease.provider.invoke("input", { ...this.#selector(lease), events: input }, scope);
      lease.contacts = contacts;
      scope.throwIfAborted();
      lease.assertCurrent();
    })();
    lease.input = delivery;
    try {
      await delivery;
    } catch {
      // Close after uncertain delivery. Reconnecting never replays input.
      void this.#retire(leaseId);
      throw unavailable();
    } finally { if (lease.input === delivery) lease.input = undefined; }
    if (!dispatched) throw changed();
    if (input.some(event => event.kind !== "release")) this.#interacted(lease.provider);
    lease.expiresAt = Date.now() + LEASE_IDLE_MS;
    return sequence;
  }

  async #releaseRotatedContacts(lease: Lease, signal: AbortSignal): Promise<void> {
    const previous = lease.input;
    const release = (async () => {
      await previous;
      if (!lease.contacts.size) return;
      signal.throwIfAborted();
      await this.#checkScreenScope(lease, true);
      signal.throwIfAborted();
      lease.assertCurrent();
      await lease.provider.invoke("input", { ...this.#selector(lease), events: [{ kind: "release" }] },
        AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
      lease.contacts.clear();
    })();
    lease.input = release;
    try { await release; } finally { if (lease.input === release) lease.input = undefined; }
  }

  async close(leaseId: string, caller: LiveScreenCaller): Promise<boolean> {
    caller.assertCurrent();
    const owner = this.#leases.get(leaseId)?.connectionId ?? this.#closing.get(leaseId)?.connectionId;
    if (owner !== caller.connectionId) return false;
    await this.#retire(leaseId);
    return true;
  }

  async drain(): Promise<void> {
    this.#shutdown.abort();
    await Promise.allSettled([...this.#opening, ...[...this.#closing.values()].map(item => item.done),
      ...[...this.#leases.keys()].map(id => this.#retire(id))]);
  }

  #localTask(sessionId: string) {
    const task = localExtensionTaskViewSession(this.store, sessionId);
    return task && !task.derivationOrigin?.sideChat && !this.store.findCollaborationWorkerBySession(sessionId) ? task : undefined;
  }

  #taskFence(sessionId: string, caller: LiveScreenCaller, generation?: bigint) {
    caller.assertCurrent();
    if (this.#shutdown.signal.aborted || !/^[a-zA-Z0-9._:-]{1,256}$/u.test(sessionId)) throw unavailable();
    const original = this.#localTask(sessionId);
    if (!original || generation !== undefined && BigInt(original.binding.generation) !== generation) throw unavailable();
    const { createdAt, targetId, binding: { generation: runtimeGeneration } } = original;
    const fence = () => {
      caller.assertCurrent();
      const task = this.#localTask(sessionId);
      if (this.#shutdown.signal.aborted || !task || task.createdAt !== createdAt || task.targetId !== targetId
        || task.binding.generation !== runtimeGeneration) throw unavailable();
    };
    return { fence, taskKey: JSON.stringify([sessionId, createdAt.toString(), targetId, runtimeGeneration.toString()]) };
  }

  #owned(id: string, caller: LiveScreenCaller): Lease {
    caller.assertCurrent();
    const lease = LEASE_ID.test(id) ? this.#leases.get(id) : undefined;
    if (!lease || lease.connectionId !== caller.connectionId || lease.expiresAt <= Date.now()) throw unavailable();
    try { lease.assertCurrent(); } catch (error) { void this.#retire(id); throw error; }
    return lease;
  }

  #selector(lease: Lease) {
    return { sessionId: lease.receipt.sessionId, screenId: lease.receipt.screen!.screenId, leaseId: lease.receipt.leaseId };
  }

  #screenKey(provider: ExtensionLiveScreenProvider, screenId: string): string {
    return JSON.stringify([provider.extensionId, provider.revision.toString(10), screenId]);
  }

  async #checkScreenScope(lease: Lease, forInput: boolean): Promise<void> {
    if (lease.checking) return lease.checking;
    if (!forInput && lease.nextScopeCheck > Date.now()) return;
    const { sessionId, screenId } = this.#selector(lease);
    const scope = AbortSignal.any([lease.signal.signal, lease.provider.signal, AbortSignal.timeout(4_000)]);
    const check = (async () => {
      const result = await lease.provider.invoke("list", { sessionId }, scope);
      scope.throwIfAborted();
      lease.assertCurrent();
      if (!screensForTask(result, sessionId, lease.provider).some(screen => screen.screenId === screenId)) throw unavailable();
      lease.nextScopeCheck = Date.now() + SCOPE_REFRESH_MS;
    })();
    lease.checking = check;
    try { await check; } finally { lease.checking = undefined; }
  }

  #scheduleExpiration(lease: Lease): void {
    lease.timer = setTimeout(() => {
      if (lease.expiresAt <= Date.now()) void this.#retire(lease.receipt.leaseId);
      else this.#scheduleExpiration(lease);
    }, Math.max(1, lease.expiresAt - Date.now()));
    lease.timer.unref();
  }

  async #releaseContacts(lease: Lease): Promise<void> {
    if (!lease.contacts.size || !lease.receipt.control) return;
    const selector = this.#selector(lease), { provider } = lease;
    const scope = AbortSignal.any([provider.signal, lease.revoked, this.#shutdown.signal, AbortSignal.timeout(750)]);
    try {
      scope.throwIfAborted();
      lease.assertAuthorized();
      const result = await waitForScreenRead(provider.invoke("list", { sessionId: selector.sessionId }, scope), scope);
      scope.throwIfAborted();
      lease.assertAuthorized();
      if (!screensForTask(result, selector.sessionId, provider).some(screen => screen.screenId === selector.screenId)) return;
      await provider.invoke("input", { ...selector, events: [{ kind: "release" }] }, scope);
    } catch { /* Close the original lease even if its device or grant disappeared. */ }
  }

  async #retire(leaseId: string): Promise<void> {
    const lease = this.#leases.get(leaseId);
    if (!lease) return this.#closing.get(leaseId)?.done;
    this.#leases.delete(leaseId);
    lease.signal.abort();
    clearTimeout(lease.timer);
    const selector = this.#selector(lease);
    this.#busy.add(lease.screenKey);
    const done = (async () => {
      await lease.input?.catch(() => undefined);
      await this.#releaseContacts(lease);
      await this.#closeProvider(lease.provider, selector, leaseId);
    })().finally(() => {
      lease.unregister();
      this.#busy.delete(lease.screenKey);
      this.#closing.delete(leaseId);
    });
    this.#closing.set(leaseId, { connectionId: lease.connectionId, screenKey: lease.screenKey, done });
    await done;
  }

  async #closeProvider(provider: ExtensionLiveScreenProvider, selector: { readonly sessionId: string; readonly screenId: string }, leaseId: string): Promise<void> {
    if (provider.signal.aborted) return;
    const scope = AbortSignal.any([provider.signal, AbortSignal.timeout(3_000)]);
    await provider.invoke("close", { ...selector, leaseId }, scope).catch(() => undefined);
  }
}

function unavailable(): ConnectError {
  return new ConnectError("The original plugin screen is unavailable.", Code.FailedPrecondition);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, length: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= length && !/[\r\n]/u.test(value);
}

function screensForTask(value: unknown, sessionId: string, provider: ExtensionLiveScreenProvider): ExtensionLiveScreen[] {
  const raw = object(value)?.screens;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.slice(0, 64).flatMap(value => {
    const item = object(value);
    if (!item || typeof item.id !== "string" || !SCREEN_ID.test(item.id) || seen.has(item.id)
      || !text(item.name, 128) || item.state !== "running" || !EXTENSION_LIVE_SCREEN_PLATFORMS.some(platform => platform === item.platform)
      || !Array.isArray(item.taskIds) || item.taskIds.length > 32 || !item.taskIds.includes(sessionId)) return [];
    seen.add(item.id);
    return [create(ExtensionLiveScreenSchema, {
      extensionId: provider.extensionId, extensionName: provider.extensionName, extensionRevision: { value: provider.revision },
      screenId: item.id, name: item.name, platform: item.platform as string
    })];
  });
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function parseGeometry(value: unknown): Pick<ExtensionLiveScreenLease, "width" | "height" | "cornerRadius" | "maxTouches" | "keyboard"> & {
  buttons: Omit<ExtensionLiveScreenButton, "$typeName">[];
} {
  const screen = object(value);
  if (!screen || !integer(screen.width, 16, 16_384) || !integer(screen.height, 16, 16_384)) throw unavailable();
  const buttons = new Map<string, { buttonId: string; icon: string; label: string }>();
  for (const raw of Array.isArray(screen.buttons) ? screen.buttons.slice(0, 16) : []) {
    const item = object(raw);
    if (item && typeof item.id === "string" && /^[a-z][a-z0-9-]{0,31}$/u.test(item.id) && text(item.label, 64)
      && typeof item.icon === "string" && EXTENSION_LIVE_SCREEN_ICONS.some(icon => icon === item.icon) && !buttons.has(item.id)) {
      buttons.set(item.id, { buttonId: item.id, icon: item.icon, label: item.label });
    }
  }
  return { width: screen.width, height: screen.height, keyboard: screen.keyboard === true,
    cornerRadius: typeof screen.cornerRadius === "number" && Number.isFinite(screen.cornerRadius) ? Math.min(0.5, Math.max(0, screen.cornerRadius)) : 0,
    maxTouches: integer(screen.maxTouches, 0, MAX_TOUCHES) ? screen.maxTouches : 0, buttons: [...buttons.values()] };
}

interface ScreenFrame {
  readonly frame: Uint8Array<ArrayBuffer>;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly geometryRevision: number;
}

async function parseFrame(value: unknown, quality?: string): Promise<Omit<ScreenFrame, "geometryRevision"> & { rotation: number }> {
  const item = object(value), raw = item?.base64, mediaType = item?.mediaType;
  const rotation = item?.rotation ?? 0;
  if (!integer(rotation, 0, 3)) throw unavailable();
  if (typeof raw !== "string" || !raw.length || raw.length > 4 * Math.ceil(MAX_FRAME_BYTES / 3)
    || !/^[a-zA-Z0-9+/]+={0,2}$/u.test(raw) || (mediaType !== "image/png" && mediaType !== "image/jpeg")) throw unavailable();
  const frame = Buffer.from(raw, "base64");
  if (frame.length > MAX_FRAME_BYTES || frame.toString("base64") !== raw || sniffMediaMime(frame, mediaType) !== mediaType) throw unavailable();
  const source = sharp(frame, { limitInputPixels: MAX_FRAME_PIXELS, pages: 1, failOn: "warning" });
  const image = await source.metadata();
  if (!image.width || !image.height || image.width * image.height > MAX_FRAME_PIXELS || (image.pages ?? 1) > 1) throw unavailable();
  if (!item?.upright && (rotation || quality === "saver")) {
    if (rotation) source.rotate(rotation * 90);
    if (quality === "saver") source.resize({ width: 960, height: 960, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 60 });
    const output = await source.toBuffer({ resolveWithObject: true });
    if (output.data.byteLength > MAX_FRAME_BYTES) throw unavailable();
    return { frame: Uint8Array.from(output.data), mediaType: quality === "saver" ? "image/jpeg" : mediaType,
      width: output.info.width, height: output.info.height, rotation };
  }
  return { frame: Uint8Array.from(frame), mediaType, width: image.width, height: image.height, rotation };
}

function parseInput(events: readonly ExtensionLiveScreenInput[], lease: ExtensionLiveScreenLease): readonly Readonly<Record<string, unknown>>[] {
  const invalid = () => new ConnectError("Invalid input for the original plugin screen.", Code.InvalidArgument);
  if (events.length === 0 || events.length > 32) throw invalid();
  return events.map(({ event }) => {
    switch (event.case) {
      case "release":
        if (event.value) return { kind: "release" };
        break;
      case "buttonId":
        if (lease.buttons.some(button => button.buttonId === event.value)) return { kind: "press", button: event.value };
        break;
      case "text":
        if (lease.keyboard && event.value.length > 0 && event.value.length <= 2048) return { kind: "text", text: event.value };
        break;
      case "key":
        if (lease.keyboard && /^[a-zA-Z0-9]{1,32}$/u.test(event.value.code) && event.value.modifiers.length <= 4
          && event.value.modifiers.every(modifier => ["shift", "control", "option", "command"].includes(modifier))) {
          return { kind: "key", code: event.value.code, modifiers: event.value.modifiers };
        }
        break;
      case "touch": {
        const touches = event.value.touches;
        if (touches.length > 0 && touches.length <= lease.maxTouches && new Set(touches.map(touch => touch.pointerId)).size === touches.length
          && touches.every(touch => touch.x >= 0 && touch.x <= 1 && touch.y >= 0 && touch.y <= 1 && ["down", "move", "up", "cancel"].includes(touch.phase))) {
          return { kind: "touch", touches: touches.map(touch => ({ id: touch.pointerId, x: touch.x, y: touch.y, phase: touch.phase })) };
        }
        break;
      }
    }
    throw invalid();
  });
}
