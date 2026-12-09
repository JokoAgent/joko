import { randomUUID } from "node:crypto";
import { parseRemoteDesktopChannelRequest, REMOTE_DESKTOP_CHANNEL_MAX_BYTES, type RemoteDesktopChannelReply } from "@joko/contracts";

import {
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  nativeImage,
  screen,
  session,
  systemPreferences,
  type DesktopCapturerSource,
  type IpcMainInvokeEvent,
  type NativeImage,
  type Session,
  type WebContents
} from "electron";
import {
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  REMOTE_DESKTOP_MAX_FRAME_DIMENSION,
  REMOTE_DESKTOP_NETWORK,
  REMOTE_DESKTOP_OFFER_BUDGET,
  REMOTE_DESKTOP_STUN_SERVERS,
  parseRemoteDesktopIceCandidates,
  parseRemoteDesktopHostIceServers,
  parseRemoteDesktopIceReply,
  parseRemoteDesktopRequest,
  isBoundedRemoteDesktopJpegFrame,
  type RemoteDesktopIceCandidate,
  type RemoteDesktopHostIceServer,
  type RemoteDesktopInput,
  type RemoteDesktopJpegFrame
} from "@joko/device-peer";

import {
  REMOTE_DESKTOP_AUDIO_RETRY_MS,
  REMOTE_DESKTOP_CAPTURE_CHANNELS,
  type DesktopRemoteDesktopCaptureCommand,
  type DesktopRemoteDesktopCaptureReply
} from "./remote-desktop-capture-protocol.js";
import {
  parseDesktopRemoteDesktopVideoSettings,
  readDesktopSystemAudioSupport,
  type DesktopRemoteDesktopVideoSettings
} from "./remote-desktop-media-settings.js";
import {
  desktopRemoteDesktopVideoProfile,
  withDesktopRemoteDesktopBitrateHints
} from "./remote-desktop-quality.js";
import type { DesktopRemoteDesktopMediaPort } from "./remote-desktop-host.js";
import {
  DesktopRemoteDesktopNativeCapture,
  type DesktopRemoteDesktopNativeFrame
} from "./remote-desktop-native-capture.js";
import { WAYLAND_REMOTE_DESKTOP_DISPLAY_ID, supportsDesktopRemoteDesktopLinuxCapture,
  readDesktopRemoteDesktopLinuxSessionState } from "./remote-desktop-linux.js";
import { DesktopRemoteDesktopLinuxAudio } from "./remote-desktop-linux-audio.js";
import type { DesktopRemoteDesktopSessionState } from "./remote-desktop-input.js";
import { desktopRemoteDesktopWindowsHost } from "./remote-desktop-windows-host.js";
import { getLiveWebContents } from "./live-web-contents.js";

const CAPTURE_URL = "https://remote-desktop.joko.invalid/capture";
const CAPTURE_HTML = "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>";

interface PendingCaptureRequest {
  readonly id: string;
  readonly op: "offer" | "ice" | "nativeSource" | "frame";
  readonly resolve: (value: DesktopRemoteDesktopCaptureReply) => void;
  readonly reject: (error: unknown) => void;
}

interface PortalCaptureOwner {
  readonly leaseId: string;
  current: () => boolean;
  readonly generation: number;
  grant: boolean;
  selecting: boolean;
  ready: Promise<void>;
}
export interface DesktopRemoteDesktopNativeAudioPort {
  supports(): boolean;
  start(owner: object, current: () => boolean, signal: AbortSignal): Promise<void>;
  read(owner: object, current: () => boolean, signal: AbortSignal): Promise<Uint8Array>;
  stop(owner?: object): Promise<void>;
}
interface NativeAudioOwner {
  readonly token: object;
  readonly revision: number;
  readonly generation: number;
  readonly sessionRevision: number;
  readonly window: WebContents;
  readonly leaseId: string;
  readonly attemptId: string;
  readonly current: () => boolean;
  readonly abort: AbortController;
  started: boolean;
}

/** Hidden, isolated WebRTC owner. It never loads the product renderer or network resources. */
export class DesktopRemoteDesktopMedia implements DesktopRemoteDesktopMediaPort {
  readonly #preloadPath: string;
  readonly #partition = `joko-remote-desktop-capture-${randomUUID()}`;
  #captureSession: Session | undefined;
  #window: BrowserWindow | undefined;
  #ready: {
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  } | undefined;
  #grant: {
    readonly source: DesktopCapturerSource;
    readonly leaseId: string;
    readonly attemptId: string;
    readonly requestId: string;
    readonly audio: boolean;
    readonly current: () => boolean;
    readonly signal: AbortSignal;
    remaining: number;
    used: boolean;
  } | undefined;
  #pending: PendingCaptureRequest | undefined;
  #attempt: {
    readonly leaseId: string;
    readonly attemptId: string;
    readonly displayId: string;
    readonly nativeCapture: boolean;
    readonly cursorOverlay: boolean;
    readonly settings?: DesktopRemoteDesktopVideoSettings;
    readonly current: () => boolean;
  } | undefined;
  readonly #nativeCapture: DesktopRemoteDesktopNativeCapture;
  #windowCheck: (() => Promise<boolean>) | undefined;
  #privacy: { readonly owner: object; readonly revision: number } | undefined;
  #privacyExcluded: readonly number[] = [];
  #overlayExcluded: readonly number[] = [];
  #overlayRevision = 0;
  #sourceRevision = 0;
  #inputHandler: ((leaseId: string, controlGeneration: number, sequence: number, events: readonly RemoteDesktopInput[]) => void) | undefined;
  #controlHandler: ((leaseId: string, request: unknown) => Promise<unknown>) | undefined;
  #presentationPongHandler: ((leaseId: string) => void) | undefined;
  #presentationLease: string | undefined;
  #nativeOnly = false;
  #portal: PortalCaptureOwner | undefined;
  #generation = 0;
  #retired = false;
  readonly #nativeAudio: DesktopRemoteDesktopNativeAudioPort;
  #audio: NativeAudioOwner | undefined;
  #audioRevision = 0;
  #sessionRevision = 0;
  readonly #audioStops = new Set<Promise<void>>();
  #retirement: Promise<void> | undefined;
  readonly #heldCaptures = new Map<string, { readonly leaseId: string; readonly attemptId: string; readonly actions: Set<() => void>; pending?: Promise<void> }>();

  constructor(preloadPath: string, nativeCapture = new DesktopRemoteDesktopNativeCapture(),
    readonly captureStopped?: (leaseId: string) => void,
    nativeAudio: DesktopRemoteDesktopNativeAudioPort = new DesktopRemoteDesktopLinuxAudio(),
    readonly audioSession: (signal: AbortSignal) => Promise<DesktopRemoteDesktopSessionState> = readDesktopRemoteDesktopLinuxSessionState,
    readonly beforeCaptureClose?: (leaseId: string, attemptId: string) => Promise<void>) {
    this.#preloadPath = preloadPath;
    this.#nativeCapture = nativeCapture;
    this.#nativeAudio = nativeAudio;
    ipcMain.handle(REMOTE_DESKTOP_CAPTURE_CHANNELS.ready, (event) => this.#registered(event));
    ipcMain.handle(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply, (event, id, reply) => {
      this.#receiveReply(event, id, reply);
    });
    ipcMain.handle(REMOTE_DESKTOP_CAPTURE_CHANNELS.input, (event, leaseId, attemptId, controlGeneration, sequence, events) => {
      this.#receiveInput(event, leaseId, attemptId, controlGeneration, sequence, events);
    });
    ipcMain.handle(REMOTE_DESKTOP_CAPTURE_CHANNELS.request, (event, leaseId, attemptId, message) =>
      this.#receiveControlRequest(event, leaseId, attemptId, message));
    ipcMain.handle(
      REMOTE_DESKTOP_CAPTURE_CHANNELS.nativeAudio,
      (event, leaseId, attemptId, revision) => this.#readNativeAudio(event, leaseId, attemptId, revision)
    );
    ipcMain.handle(
      REMOTE_DESKTOP_CAPTURE_CHANNELS.nativeFrame,
      (event, leaseId, attemptId, sourceRevision) => this.#nativeFrame(event, leaseId, attemptId, sourceRevision)
    );
    ipcMain.handle(
      REMOTE_DESKTOP_CAPTURE_CHANNELS.presentationPong,
      (event, leaseId, attemptId) => {
        this.#receivePresentationPong(event, leaseId, attemptId);
      }
    );
    ipcMain.handle(REMOTE_DESKTOP_CAPTURE_CHANNELS.stopped, (event, leaseId: unknown, attemptId: unknown) => {
      this.#assertSender(event);
      if (attemptId !== undefined && (typeof attemptId !== "string" || attemptId !== this.#attempt?.attemptId || leaseId !== this.#attempt.leaseId)) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
      const portal = this.#portal;
      if (portal !== undefined && (leaseId === undefined || leaseId === portal.leaseId)) {
        this.captureStopped?.(portal.leaseId);
      }
      this.stop();
      return this.#drainHeldCaptures();
    });
  }

  setControlHandler(handler: (leaseId: string, request: unknown) => Promise<unknown>): () => void {
    if (this.#controlHandler) throw new Error("Remote Desktop control handler is already installed.");
    this.#controlHandler = handler;
    return () => { if (this.#controlHandler === handler) this.#controlHandler = undefined; };
  }

  setInputHandler(handler: (
    leaseId: string,
    controlGeneration: number,
    sequence: number,
    events: readonly RemoteDesktopInput[]
  ) => void): () => void {
    if (this.#inputHandler !== undefined) throw new Error("Remote Desktop input handler is already installed.");
    this.#inputHandler = handler;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.#inputHandler === handler) this.#inputHandler = undefined;
    };
  }

  setPresentationPongHandler(handler: (leaseId: string) => void): () => void {
    if (this.#presentationPongHandler !== undefined) {
      throw new Error("Remote Desktop presentation pong handler is already installed.");
    }
    this.#presentationPongHandler = handler;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.#presentationPongHandler === handler) this.#presentationPongHandler = undefined;
    };
  }

  setSessionState(nativeOnly: boolean, state?: DesktopRemoteDesktopSessionState): void {
    ++this.#sessionRevision;
    const attempt = this.#attempt;
    if (process.platform === "linux" && attempt?.settings?.audio && attempt.nativeCapture
      && this.#pending === undefined && (state === "unknown" || state === "unlocked" || state === "locked-logged-in")) {
      this.#retireAudio();
      this.#nativeOnly = nativeOnly;
      this.#nativeCapture.stop();
      const revision = ++this.#sourceRevision;
      const owner = getLiveWebContents(this.#window);
      if (owner !== null) {
        try {
          owner.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command,
            { op: "captureReset", leaseId: attempt.leaseId, attemptId: attempt.attemptId,
              sourceRevision: revision, resume: state !== "unknown" } satisfies DesktopRemoteDesktopCaptureCommand);
        } catch {
          this.stop();
          return;
        }
      }
      if (state === "unlocked") this.#startAudio(attempt);
      return;
    }
    this.stop();
    this.#nativeOnly = nativeOnly;
  }

  setPrivacyExclusions(owner: object, ids: readonly number[]): void {
    this.#assertAvailable();
    if (process.platform !== "darwin" || ids.length === 0) throw new Error("REMOTE_DESKTOP_PRIVACY_UNAVAILABLE");
    this.#privacyExcluded = [...ids];
    this.#nativeCapture.setExcludedWindows([...new Set([...ids, ...this.#overlayExcluded])]);
    this.#privacy = { owner, revision: ++this.#sourceRevision };
  }

  clearPrivacyExclusions(owner: object): void {
    if (this.#privacy?.owner !== owner) return;
    this.#privacy = undefined;
    this.#privacyExcluded = [];
    this.#nativeCapture.setExcludedWindows(this.#overlayExcluded);
    ++this.#sourceRevision;
    if (this.#overlayExcluded.length) void this.setOverlayExclusions(this.#overlayExcluded).catch(() => undefined);
  }

  /** Local-only windows join the privacy filter; neither owner can clear the other. */
  async setOverlayExclusions(ids: readonly number[]): Promise<void> {
    if (process.platform !== "darwin") return;
    if (ids.length) this.#assertAvailable();
    const occurrence = ++this.#overlayRevision;
    this.#overlayExcluded = [...ids];
    this.#nativeCapture.setExcludedWindows([...new Set([...this.#privacyExcluded, ...ids])]);
    const revision = ++this.#sourceRevision;
    if (!ids.length) return;
    const attempt = this.#attempt;
    if (!attempt) return; // Every subsequent offer/relay frame now selects native filtering.
    const deadline = Date.now() + REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs;
    const current = (): void => {
      if (this.#overlayRevision !== occurrence || this.#sourceRevision !== revision
        || this.#attempt !== attempt || !attempt.current()) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    };
    current();
    while (this.#pending && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); current(); }
    if (this.#pending) throw new Error("REMOTE_DESKTOP_CAPTURE_PENDING");
    const reply = await this.#command({ op: "nativeSource", id: randomUUID(), leaseId: attempt.leaseId,
      attemptId: attempt.attemptId, sourceRevision: revision }, REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs,
      AbortSignal.timeout(REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs));
    current();
    if (reply.kind !== "nativeSource" || reply.sourceRevision !== revision || !this.#nativeCapture.privacyReady) {
      throw new Error("REMOTE_DESKTOP_VIDEO_UNAVAILABLE");
    }
  }

  async preparePrivacy(owner: object, displayId: string, current: () => boolean, signal: AbortSignal): Promise<void> {
    const privacy = this.#privacy;
    const generation = this.#generation;
    const attempt = this.#attempt;
    const check = (): void => {
      throwIfAborted(signal);
      if (privacy?.owner !== owner || this.#privacy !== privacy || generation !== this.#generation || !current()) {
        throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
      }
    };
    check();
    const deadline = Date.now() + 5_000;
    if (attempt !== undefined) {
      if (attempt.displayId !== displayId) throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
      // An in-flight offer/ICE owns the bounded command slot. It must settle
      // before a source ACK can be attributed to this exact media attempt.
      while (this.#pending !== undefined && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        check();
      }
      check();
      if (this.#attempt !== attempt || this.#pending !== undefined) throw new Error("REMOTE_DESKTOP_PRIVACY_EXPIRED");
      const receipt = await this.#command({ op: "nativeSource", id: randomUUID(), leaseId: attempt.leaseId,
        attemptId: attempt.attemptId, sourceRevision: privacy!.revision }, 5_000, signal);
      check();
      if (this.#attempt !== attempt || receipt.kind !== "nativeSource" || receipt.sourceRevision !== privacy!.revision
        || !this.#nativeCapture.privacyReady) throw new Error("REMOTE_DESKTOP_PRIVACY_UNAVAILABLE");
    } else {
      let frame: DesktopRemoteDesktopNativeFrame | null = null;
      do {
        check();
        frame = await this.#nativeCapture.frame(displayId, false, false);
        check();
        if (frame !== null && this.#nativeCapture.privacyReady) return;
        if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      throw new Error("REMOTE_DESKTOP_PRIVACY_UNAVAILABLE");
    }
  }

  async frame(request: Parameters<DesktopRemoteDesktopMediaPort["frame"]>[0]): Promise<RemoteDesktopJpegFrame | null> {
    const { displayId, cursorOverlay, signal } = request;
    this.#assertAvailable();
    if (!request.current()) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    if (request.window) {
      if (process.platform !== "darwin" || !request.validateWindow || !await request.validateWindow()) throw new Error("REMOTE_DESKTOP_HANDOFF_UNAVAILABLE");
      this.#nativeCapture.setWindow(request.window.windowId);
      const frame = await this.#nativeCapture.frame(displayId, true, true, undefined, signal);
      if (!request.current() || !await request.validateWindow()) return null;
      return encodeNativeRelayFrame(frame);
    }
    this.#nativeCapture.setWindow(null);
    if (process.platform === "linux" && displayId === WAYLAND_REMOTE_DESKTOP_DISPLAY_ID) {
      const portal = await this.#ensurePortal(request);
      const reply = await this.#command({ op: "frame", id: randomUUID(), leaseId: request.leaseId }, 2_000, signal);
      if (this.#portal !== portal || !request.current()) return null;
      if (reply.kind !== "frame") throw new Error("REMOTE_DESKTOP_VIDEO_UNAVAILABLE");
      return reply.frame;
    }
    assertCapturePermission();
    const privacy = this.#privacy;
    const sourceRevision = this.#sourceRevision;
    if ((process.platform === "darwin" && (privacy !== undefined || this.#overlayExcluded.length > 0 || this.#nativeOnly || cursorOverlay))
      || (process.platform === "linux" && supportsDesktopRemoteDesktopLinuxCapture())
      || (process.platform === "win32" && (this.#nativeOnly || await desktopRemoteDesktopWindowsHost.readSupport(signal) === "ready"))) {
      const frame = await this.#nativeCapture.frame(displayId, cursorOverlay, cursorOverlay, undefined, signal);
      throwIfAborted(signal);
      if (this.#privacy !== privacy || this.#sourceRevision !== sourceRevision || !request.current()) return null;
      return encodeNativeRelayFrame(frame);
    }
    try {
      const sources = await enumerateDesktopSources(true, signal);
      const source = exactDesktopSource(sources, displayId);
      throwIfAborted(signal);
      if (this.#privacy !== privacy || this.#sourceRevision !== sourceRevision || !request.current()) return null;
      return source === null ? null : encodeDesktopFrame(source.thumbnail);
    } catch (error) {
      if (process.platform !== "darwin" || !capturePermissionGranted()) throw error;
      const frame = await this.#nativeCapture.frame(displayId, cursorOverlay, cursorOverlay, undefined, signal);
      throwIfAborted(signal);
      if (this.#privacy !== privacy || this.#sourceRevision !== sourceRevision || !request.current()) return null;
      return encodeNativeRelayFrame(frame);
    }
  }

  async offer(request: Parameters<DesktopRemoteDesktopMediaPort["offer"]>[0]): Promise<string> {
    this.#assertAvailable();
    if (this.#pending !== undefined) throw new Error("REMOTE_DESKTOP_VIDEO_BUSY");
    const configuredIceServers = parseRemoteDesktopHostIceServers(request.iceServers ?? []);
    const settings = parseDesktopRemoteDesktopVideoSettings(request.settings);
    if (request.window && (process.platform !== "darwin" || settings?.audio || !request.validateWindow || !await request.validateWindow())) throw new Error("REMOTE_DESKTOP_HANDOFF_UNAVAILABLE");
    const profile = desktopRemoteDesktopVideoProfile(settings);
    assertCapturePermission();
    const portalCapture = process.platform === "linux" && request.displayId === WAYLAND_REMOTE_DESKTOP_DISPLAY_ID;
    if (portalCapture) {
      await this.#ensurePortal(request);
      const first = await this.frame(request);
      if (first === null) throw new Error("REMOTE_DESKTOP_CAPTURE_PENDING");
      await this.#resetPortalAttempt();
    } else { this.stop(); await this.#drainHeldCaptures(); }
    this.#nativeCapture.setWindow(request.window?.windowId ?? null);
    this.#windowCheck = request.window ? request.validateWindow : undefined;
    const generation = this.#generation;
    if (settings?.audio === true && !readDesktopSystemAudioSupport()) {
      throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE");
    }
    let source: DesktopCapturerSource | null = null;
    const nativeAvailable = process.platform === "darwin"
      || (process.platform === "linux" && supportsDesktopRemoteDesktopLinuxCapture())
      || (process.platform === "win32" && await desktopRemoteDesktopWindowsHost.readSupport(request.signal) === "ready");
    let nativeVideo = nativeAvailable && (request.window !== undefined || process.platform === "linux" || process.platform === "win32" || this.#privacy !== undefined || this.#overlayExcluded.length > 0 || this.#nativeOnly || request.cursorOverlay);
    const nativeAudio = process.platform === "linux" && !portalCapture && nativeAvailable && settings?.audio === true;
    if (!request.window && !portalCapture && (!nativeVideo || settings?.audio === true && !nativeAudio)
      && !(process.platform === "win32" && this.#nativeOnly)) {
      try {
        const sources = await enumerateDesktopSources(false, request.signal,
          nativeAvailable ? 2_000 : REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs);
        source = exactDesktopSource(sources, request.displayId);
      } catch (error) {
        if (!nativeAvailable || !capturePermissionGranted()) throw error;
      }
    }
    if (source === null && !nativeAvailable && !portalCapture) throw new Error("REMOTE_DESKTOP_VIDEO_UNAVAILABLE");
    throwIfAborted(request.signal);
    if (!request.current()) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    if (!portalCapture) await this.#startWindow(generation, request.signal);
    if (generation !== this.#generation || !request.current()) {
      throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    }
    const requestId = randomUUID();
    nativeVideo ||= nativeAvailable && (this.#privacy !== undefined || this.#overlayExcluded.length > 0);
    this.#grant = source === null || (nativeVideo && settings?.audio !== true) ? undefined : {
      source,
      leaseId: request.leaseId,
      attemptId: request.attemptId,
      requestId,
      audio: settings?.audio === true,
      current: request.current,
      signal: request.signal,
      remaining: settings?.audio === true ? 1 + REMOTE_DESKTOP_AUDIO_RETRY_MS.length : 1,
      used: false
    };
    this.#attempt = {
      leaseId: request.leaseId,
      attemptId: request.attemptId,
      displayId: request.displayId,
      nativeCapture: nativeAvailable,
      cursorOverlay: (request.window !== undefined || request.cursorOverlay) && nativeAvailable,
      ...(settings === undefined ? {} : { settings }),
      current: request.current
    };
    const audio = nativeAudio ? this.#startAudio(this.#attempt) : undefined;
    try {
      const freshIceServers = parseRemoteDesktopHostIceServers(configuredIceServers);
      const reply = await this.#command({
        op: "offer",
        id: requestId,
        leaseId: request.leaseId,
        attemptId: request.attemptId,
        offerSdp: settings === undefined
          ? request.offerSdp
          : withDesktopRemoteDesktopBitrateHints(request.offerSdp, profile),
        iceServers: freshIceServers.length === 0
          ? REMOTE_DESKTOP_STUN_SERVERS.map((server) => ({ urls: [server.urls] }))
          : freshIceServers.map(({ urls, username, credential }) => ({ urls,
              ...(username === undefined ? {} : { username }), ...(credential === undefined ? {} : { credential }) })),
        ...(freshIceServers.length === 0 ? {} : { iceExpiresAt: Math.min(...freshIceServers.map(server => server.expiresAt)) }),
        nativeCapture: nativeAvailable,
        nativeVideo,
        chromiumCapture: this.#grant !== undefined,
        portalCapture,
        sourceRevision: this.#sourceRevision,
        cursorOverlay: (request.window !== undefined || request.cursorOverlay) && nativeAvailable,
        profile,
        ...(nativeAudio ? { nativeAudio: true, audioRevision: audio!.revision } : {}),
        ...(settings === undefined ? {} : { settings })
      }, REMOTE_DESKTOP_OFFER_BUDGET.hostMs, request.signal);
      if (reply.kind !== "offer" || Buffer.byteLength(reply.answerSdp, "utf8") > 64 * 1_024) {
        throw new Error("REMOTE_DESKTOP_VIDEO_UNAVAILABLE");
      }
      return reply.answerSdp;
    } catch (error) {
      if (generation === this.#generation) {
        if (portalCapture) await this.#resetPortalAttempt(); else this.stop();
      }
      throw error;
    }
  }

  setPresentation(leaseId: string, enabled: boolean): void {
    const attempt = this.#attempt;
    const owner = getLiveWebContents(this.#window);
    if (attempt?.leaseId !== leaseId || owner === null) return;
    this.#presentationLease = enabled ? leaseId : undefined;
    try {
      owner.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, {
        op: "presentation",
        leaseId,
        enabled
      } satisfies DesktopRemoteDesktopCaptureCommand);
    } catch {
      this.stop();
    }
  }

  async exchangeIce(request: {
    readonly leaseId: string;
    readonly attemptId: string;
    readonly candidates: readonly RemoteDesktopIceCandidate[];
    readonly after: number;
    readonly signal: AbortSignal;
  }) {
    this.#assertAvailable();
    const attempt = this.#attempt;
    if (attempt?.leaseId !== request.leaseId || attempt.attemptId !== request.attemptId) {
      throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    }
    const reply = await this.#command({
      op: "ice",
      id: randomUUID(),
      leaseId: request.leaseId,
      attemptId: request.attemptId,
      candidates: request.candidates,
      after: request.after
    }, 4_000, request.signal);
    if (reply.kind !== "ice") throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    return parseRemoteDesktopIceReply({
      attemptId: reply.attemptId,
      candidates: reply.candidates,
      next: reply.next,
      complete: reply.complete
    });
  }

  stop(): void {
    this.#generation += 1;
    this.#portal = undefined;
    const previous = this.#resetAttempt();
    const ready = this.#ready;
    this.#ready = undefined;
    if (ready !== undefined) {
      clearTimeout(ready.timer);
      ready.reject(new Error("REMOTE_DESKTOP_VIDEO_STOPPED"));
    }
    const owner = this.#window;
    this.#window = undefined;
    if (owner !== undefined) {
      const destroyOwner = (): void => {
        try {
          if (!owner.isDestroyed()) owner.destroy();
        } catch {
          // Window may already be tearing down natively during forceQuit.
        }
      };
      if (previous.attempt && this.beforeCaptureClose) {
        try { getLiveWebContents(owner)?.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, { op: "quiesce" } satisfies DesktopRemoteDesktopCaptureCommand); } catch { /* Retirement still runs if the isolated renderer failed. */ }
        void this.#holdCapture(previous.attempt, destroyOwner).catch(() => {});
      } else {
        try { getLiveWebContents(owner)?.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, { op: "stop" } satisfies DesktopRemoteDesktopCaptureCommand); } catch {}
        destroyOwner();
      }
    }
  }

  #resetAttempt(): { readonly attempt: { readonly leaseId: string; readonly attemptId: string } | undefined; readonly owner: BrowserWindow | undefined } {
    const previous = { attempt: this.#attempt, owner: this.#window };
    this.#windowCheck = undefined;
    this.#retireAudio();
    this.#nativeCapture.stop();
    this.#grant = undefined;
    this.#attempt = undefined;
    this.#presentationLease = undefined;
    const pending = this.#pending;
    pending?.reject(new Error("REMOTE_DESKTOP_VIDEO_STOPPED"));
    return previous;
  }

  async #resetPortalAttempt(): Promise<void> {
    const previous = this.#resetAttempt(); if (!previous.owner) return;
    const stop = (): void => {
      try {
        getLiveWebContents(previous.owner)?.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, { op: "stop" } satisfies DesktopRemoteDesktopCaptureCommand);
      } catch { /* Best-effort stop during teardown. */ }
    };
    if (previous.attempt && this.beforeCaptureClose) {
      try { getLiveWebContents(previous.owner)?.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, { op: "quiesce" } satisfies DesktopRemoteDesktopCaptureCommand); } catch {}
      await this.#holdCapture(previous.attempt, stop);
    } else stop();
  }

  #holdCapture(attempt: { readonly leaseId: string; readonly attemptId: string }, action?: () => void): Promise<void> {
    const key = `${attempt.leaseId}:${attempt.attemptId}`;
    let held = this.#heldCaptures.get(key);
    if (!held) { held = { leaseId: attempt.leaseId, attemptId: attempt.attemptId, actions: new Set() }; this.#heldCaptures.set(key, held); }
    if (action) held.actions.add(action); const original = held;
    original.pending ??= Promise.resolve().then(() => this.beforeCaptureClose!(original.leaseId, original.attemptId)).then(() => {
      for (const close of original.actions) close(); this.#heldCaptures.delete(key);
    }).catch(error => { delete original.pending; throw error; });
    return original.pending;
  }
  async #drainHeldCaptures(): Promise<void> { await Promise.all([...this.#heldCaptures.values()].map(held => this.#holdCapture(held))); }

  async #ensurePortal(request: { readonly leaseId: string; readonly current: () => boolean;
    readonly signal: AbortSignal }): Promise<PortalCaptureOwner> {
    throwIfAborted(request.signal);
    if (!request.current()) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    if (this.#portal?.leaseId === request.leaseId) {
      const portal = this.#portal;
      portal.current = request.current;
      await portal.ready;
      if (this.#portal !== portal || !request.current()) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
      return portal;
    }
    this.stop();
    await this.#drainHeldCaptures();
    const generation = this.#generation;
    const portal = { leaseId: request.leaseId, current: request.current, generation,
      grant: true, selecting: false, ready: Promise.resolve() };
    this.#portal = portal;
    portal.ready = this.#startWindow(generation, request.signal).then(() => {
      const contents = getLiveWebContents(this.#window);
      if (this.#portal !== portal || !portal.current() || contents === null) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
      try {
        contents.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command,
          { op: "preparePortal", leaseId: request.leaseId } satisfies DesktopRemoteDesktopCaptureCommand);
      } catch {
        throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
      }
    });
    await portal.ready;
    return portal;
  }

  async retire(): Promise<void> {
    if (this.#retirement !== undefined) return this.#retirement;
    if (!this.#retired) { this.#retired = true; this.stop(); }
    await this.#drainHeldCaptures();
    this.#inputHandler = undefined;
    this.#controlHandler = undefined;
    this.#presentationPongHandler = undefined;
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.ready);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.input);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.request);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.nativeFrame);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.nativeAudio);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.presentationPong);
    ipcMain.removeHandler(REMOTE_DESKTOP_CAPTURE_CHANNELS.stopped);
    const captureSession = this.#captureSession;
    this.#captureSession = undefined;
    if (captureSession !== undefined) {
      try { captureSession.protocol.unhandle("https"); }
      catch { /* The isolated session already retired its protocol handler. */ }
    }
    this.#retirement = Promise.all([...this.#audioStops, this.#nativeAudio.stop(), this.#nativeCapture.release()]).then(() => undefined,
      error => { this.#retirement = undefined; throw error; });
    await this.#retirement;
  }

  async release(): Promise<void> {
    this.stop();
    await this.#drainHeldCaptures();
    await this.#nativeCapture.release();
  }

  #startAudio(attempt: { readonly leaseId: string; readonly attemptId: string; readonly current: () => boolean }): NativeAudioOwner {
    this.#retireAudio();
    const contents = getLiveWebContents(this.#window);
    if (contents === null) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    const audio: NativeAudioOwner = { token: Object.freeze({}), revision: ++this.#audioRevision,
      generation: this.#generation, sessionRevision: this.#sessionRevision,
      window: contents, leaseId: attempt.leaseId, attemptId: attempt.attemptId,
      current: attempt.current, abort: new AbortController(), started: false };
    this.#audio = audio;
    const valid = (): boolean => this.#audioCurrent(audio);
    void this.#nativeAudio.start(audio.token, valid, audio.abort.signal).then(() => {
      if (!valid()) return;
      audio.started = true;
      this.#sendAudio(audio, true);
    }).catch(() => { if (this.#audio === audio) this.#sendAudio(audio, false); });
    return audio;
  }

  #audioCurrent(audio: NativeAudioOwner): boolean {
    return !this.#retired && !audio.abort.signal.aborted && this.#audio === audio
      && audio.generation === this.#generation && audio.sessionRevision === this.#sessionRevision
      && getLiveWebContents(this.#window) === audio.window
      && this.#attempt?.leaseId === audio.leaseId && this.#attempt.attemptId === audio.attemptId
      && this.#attempt.settings?.audio === true && audio.current();
  }

  #sendAudio(audio: NativeAudioOwner, enabled: boolean): void {
    if (this.#audio !== audio || getLiveWebContents(this.#window) !== audio.window) return;
    try {
      audio.window.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, { op: "nativeAudio", leaseId: audio.leaseId,
        attemptId: audio.attemptId, audioRevision: audio.revision, enabled } satisfies DesktopRemoteDesktopCaptureCommand);
    } catch {
      // Capture window is tearing down.
    }
  }

  #retireAudio(): void {
    const audio = this.#audio;
    if (audio === undefined) return;
    this.#sendAudio(audio, false);
    this.#audio = undefined;
    audio.abort.abort();
    const stop = this.#nativeAudio.stop(audio.token);
    this.#audioStops.add(stop);
    void stop.then(() => this.#audioStops.delete(stop), () => undefined);
  }

  async #readNativeAudio(event: IpcMainInvokeEvent, leaseId: unknown, attemptId: unknown, revision: unknown): Promise<Uint8Array> {
    this.#assertSender(event);
    const audio = this.#audio;
    if (audio === undefined || !audio.started || leaseId !== audio.leaseId || attemptId !== audio.attemptId
      || revision !== audio.revision || !this.#audioCurrent(audio)) throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE");
    const valid = (): boolean => this.#audioCurrent(audio);
    try {
      const before = await this.audioSession(audio.abort.signal);
      if (!valid()) throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE");
      if (before !== "unlocked") { this.#retireAudio(); throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE"); }
      const pcm = await this.#nativeAudio.read(audio.token, valid, audio.abort.signal);
      const after = await this.audioSession(audio.abort.signal);
      if (!valid()) throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE");
      if (after !== "unlocked") { this.#retireAudio(); throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE"); }
      if (!(pcm instanceof Uint8Array) || pcm.byteLength > 38_400 || pcm.byteLength % 8 !== 0) throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE");
      return pcm;
    } catch {
      if (this.#audio === audio) this.#retireAudio();
      throw new Error("REMOTE_DESKTOP_AUDIO_UNAVAILABLE");
    }
  }

  async #startWindow(generation: number, signal: AbortSignal): Promise<void> {
    const captureSession = this.#session();
    const owner = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      width: 1,
      height: 1,
      webPreferences: {
        session: captureSession,
        preload: this.#preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        plugins: false,
        navigateOnDragDrop: false,
        webviewTag: false,
        backgroundThrottling: false,
        spellcheck: false
      }
    });
    this.#window = owner;
    const failed = (): void => {
      if (this.#window !== owner) return;
      const portal = this.#portal;
      if (portal !== undefined) this.captureStopped?.(portal.leaseId);
      this.stop();
    };
    const contents = getLiveWebContents(owner);
    if (contents === null) {
      failed();
      throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    }
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (event) => { event.preventDefault(); });
    contents.on("will-navigate", (event) => { event.preventDefault(); failed(); });
    contents.on("will-redirect", (event) => { event.preventDefault(); failed(); });
    contents.on("render-process-gone", failed);
    contents.on("destroyed", failed);
    if (typeof owner.once === "function") {
      owner.once("closed", failed);
    } else if (typeof (owner as { on?: unknown }).on === "function") {
      (owner as { on: (event: string, listener: () => void) => void }).on("closed", failed);
    }
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(failed, REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs);
      this.#ready = { resolve, reject, timer };
    });
    await owner.loadURL(CAPTURE_URL).catch(() => { failed(); });
    await Promise.race([ready, abortPromise(signal)]);
    if (generation !== this.#generation || this.#window !== owner || owner.isDestroyed()) {
      throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
    }
  }

  #session(): Session {
    if (this.#captureSession !== undefined) return this.#captureSession;
    const captureSession = session.fromPartition(this.#partition, { cache: false });
    this.#captureSession = captureSession;
    void captureSession.protocol.handle("https", (request) => {
      if (request.method !== "GET" || request.url !== CAPTURE_URL) {
        return new Response(null, { status: 403 });
      }
      return new Response(CAPTURE_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; media-src 'self' blob:; connect-src 'none'; script-src 'none'; style-src 'none'; frame-src 'none'"
        }
      });
    });
    captureSession.setPermissionCheckHandler((owner, permission, origin, details) =>
      this.#trusted(owner, details.isMainFrame, details.requestingUrl)
      && origin === "https://remote-desktop.joko.invalid"
      && permission === "media");
    captureSession.setPermissionRequestHandler((owner, permission, callback, details) => {
      const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
      callback(this.#trusted(owner, details.isMainFrame, details.requestingUrl)
        && permission === "media" && Array.isArray(mediaTypes) && mediaTypes.length === 0);
    });
    captureSession.setDisplayMediaRequestHandler((request, callback) => {
      const portal = this.#portal;
      if (portal !== undefined) {
        const owner = getLiveWebContents(this.#window);
        let ownerFrame: WebContents["mainFrame"] | null = null;
        try { ownerFrame = owner?.mainFrame ?? null; } catch { ownerFrame = null; }
        if (!portal.grant || portal.selecting || owner === null || ownerFrame === null
          || request.frame !== ownerFrame || !request.videoRequested || request.audioRequested
          || request.securityOrigin !== "https://remote-desktop.joko.invalid" || !portal.current()) {
          callback({}); return;
        }
        portal.grant = false;
        portal.selecting = true;
        void desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false }).then(sources => {
          const source = sources.length === 1 && sources[0]?.id.startsWith("screen:") ? sources[0] : undefined;
          if (source === undefined || this.#portal !== portal || getLiveWebContents(this.#window) !== owner
            || !portal.current()) callback({});
          else callback({ video: source });
        }).catch(() => callback({})).finally(() => { portal.selecting = false; });
        return;
      }
      const grant = this.#grant;
      const owner = getLiveWebContents(this.#window);
      let ownerFrame: WebContents["mainFrame"] | null = null;
      try { ownerFrame = owner?.mainFrame ?? null; } catch { ownerFrame = null; }
      const pending = this.#pending;
      let grantCurrent = false;
      try { grantCurrent = grant?.current() === true; }
      catch { /* Current lease lookup failed closed. */ }
      if (grant === undefined || owner === null || ownerFrame === null
        || request.frame !== ownerFrame || !request.videoRequested
        || request.securityOrigin !== "https://remote-desktop.joko.invalid"
        || request.audioRequested !== grant.audio
        || this.#attempt?.leaseId !== grant.leaseId
        || this.#attempt.attemptId !== grant.attemptId
        || !grantCurrent || grant.signal.aborted || !capturePermissionGranted()
        || ((grant.used || pending?.op !== "offer" || pending.id !== grant.requestId)
          && (!grant.audio || !request.audioRequested || !grant.used))) {
        callback({});
        return;
      }
      grant.used = true;
      if (--grant.remaining === 0) this.#grant = undefined;
      callback({
        video: grant.source,
        ...(grant.audio ? { audio: "loopback" as const } : {})
      });
    });
    captureSession.on("will-download", (event) => { event.preventDefault(); });
    return captureSession;
  }

  #trusted(owner: WebContents | null, isMainFrame: boolean, requestingUrl?: string): boolean {
    const expected = getLiveWebContents(this.#window);
    if (owner === null || expected === null || owner !== expected || !isMainFrame || requestingUrl !== CAPTURE_URL) return false;
    try {
      return owner.mainFrame?.url === CAPTURE_URL;
    } catch {
      return false;
    }
  }

  #registered(event: IpcMainInvokeEvent): void {
    this.#assertSender(event);
    const ready = this.#ready;
    this.#ready = undefined;
    if (ready !== undefined) {
      clearTimeout(ready.timer);
      ready.resolve();
    }
  }

  #receiveReply(event: IpcMainInvokeEvent, id: unknown, raw: unknown): void {
    this.#assertSender(event);
    const pending = this.#pending;
    if (pending === undefined || id !== pending.id) throw new Error("Remote Desktop capture reply is stale.");
    let reply: DesktopRemoteDesktopCaptureReply;
    try {
      reply = parseCaptureReply(raw, pending.op);
    } catch {
      reply = { kind: "error", code: "unavailable" };
    }
    pending.resolve(reply);
  }

  async #receiveControlRequest(event: IpcMainInvokeEvent, leaseId: unknown, attemptId: unknown, raw: unknown): Promise<RemoteDesktopChannelReply> {
    this.#assertSender(event);
    const message = parseRemoteDesktopChannelRequest(raw);
    if (!message) throw new Error("Remote Desktop channel request is invalid.");
    const attempt = this.#attempt;
    try {
      if (typeof leaseId !== "string" || message.request.lease !== leaseId || attempt?.leaseId !== leaseId
        || attempt.attemptId !== attemptId || !attempt.current() || !this.#controlHandler) throw new Error("REMOTE_DESKTOP_LEASE_EXPIRED");
      const request = parseRemoteDesktopRequest(message.request);
      const result = await this.#controlHandler(leaseId, request);
      if (this.#attempt !== attempt || !attempt.current()) throw new Error("REMOTE_DESKTOP_LEASE_EXPIRED");
      const reply: RemoteDesktopChannelReply = { type: "reply", id: message.id, ok: true, result };
      if (Buffer.byteLength(JSON.stringify(reply)) > REMOTE_DESKTOP_CHANNEL_MAX_BYTES) throw new Error("REMOTE_DESKTOP_REPLY_TOO_LARGE");
      return reply;
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.message) ? error.message : "REMOTE_DESKTOP_REQUEST_FAILED";
      return { type: "reply", id: message.id, ok: false, error: code };
    }
  }

  #receiveInput(
    event: IpcMainInvokeEvent,
    leaseId: unknown,
    attemptId: unknown,
    controlGeneration: unknown,
    sequence: unknown,
    events: unknown
  ): void {
    this.#assertSender(event);
    const attempt = this.#attempt;
    if (typeof leaseId !== "string" || attempt?.leaseId !== leaseId || attempt.attemptId !== attemptId || !attempt.current()) return;
    const request = parseRemoteDesktopRequest({ op: "input", lease: leaseId, controlGeneration, sequence, events });
    if (request.op !== "input") throw new Error("Remote Desktop capture input is invalid.");
    this.#inputHandler?.(leaseId, request.controlGeneration, request.sequence, request.events);
  }

  async #nativeFrame(
    event: IpcMainInvokeEvent,
    leaseId: unknown,
    attemptId: unknown,
    sourceRevision: unknown
  ): Promise<DesktopRemoteDesktopNativeFrame | null> {
    this.#assertSender(event);
    const attempt = this.#attempt;
    if (typeof leaseId !== "string" || typeof attemptId !== "string"
      || attempt?.leaseId !== leaseId || attempt.attemptId !== attemptId
      || !attempt.nativeCapture) {
      throw new Error("Remote Desktop native frame request is stale.");
    }
    if (!Number.isSafeInteger(sourceRevision) || (sourceRevision as number) < 0
      || (sourceRevision as number) > this.#sourceRevision
      || ((this.#privacy !== undefined || this.#overlayExcluded.length > 0) && sourceRevision !== this.#sourceRevision)) return null;
    const privacy = this.#privacy;
    let current = false;
    try { current = attempt.current(); } catch { /* Authority lookup failed closed. */ }
    if (!current) throw new Error("Remote Desktop native frame request is stale.");
    const windowCheck = this.#windowCheck;
    if (windowCheck && !await windowCheck()) { this.captureStopped?.(attempt.leaseId); this.stop(); return null; }
    const generation = this.#generation;
    const currentRevision = this.#sourceRevision;
    const frame = await this.#nativeCapture.frame(
      attempt.displayId,
      true,
      attempt.cursorOverlay,
      attempt.settings
    );
    let stillCurrent = false;
    try { stillCurrent = attempt.current(); } catch { /* Authority lookup failed closed. */ }
    if (windowCheck && !await windowCheck()) { this.captureStopped?.(attempt.leaseId); this.stop(); return null; }
    if (windowCheck !== this.#windowCheck || generation !== this.#generation || this.#attempt !== attempt || !stillCurrent || this.#privacy !== privacy
      || currentRevision !== this.#sourceRevision) return null;
    return frame;
  }

  #receivePresentationPong(
    event: IpcMainInvokeEvent,
    leaseId: unknown,
    attemptId: unknown
  ): void {
    this.#assertSender(event);
    const attempt = this.#attempt;
    if (typeof leaseId !== "string" || typeof attemptId !== "string"
      || this.#presentationLease !== leaseId
      || attempt?.leaseId !== leaseId || attempt.attemptId !== attemptId) {
      throw new Error("Remote Desktop presentation pong is stale.");
    }
    this.#presentationPongHandler?.(leaseId);
  }

  #assertSender(event: IpcMainInvokeEvent): void {
    const owner = getLiveWebContents(this.#window);
    let mainFrame: WebContents["mainFrame"] | null = null;
    try { mainFrame = owner?.mainFrame ?? null; } catch { mainFrame = null; }
    if (owner === null || mainFrame === null || event.sender !== owner
      || event.senderFrame !== mainFrame || event.senderFrame.parent !== null
      || event.senderFrame.url !== CAPTURE_URL) {
      throw new Error("Remote Desktop capture sender is invalid.");
    }
  }

  #command(
    command: Extract<DesktopRemoteDesktopCaptureCommand, { readonly op: "offer" | "ice" | "nativeSource" | "frame" }>,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<DesktopRemoteDesktopCaptureReply> {
    const owner = getLiveWebContents(this.#window);
    if (owner === null) {
      return Promise.reject(new Error("REMOTE_DESKTOP_VIDEO_UNAVAILABLE"));
    }
    if (this.#pending !== undefined) return Promise.reject(new Error("REMOTE_DESKTOP_VIDEO_BUSY"));
    return new Promise<DesktopRemoteDesktopCaptureReply>((resolve, reject) => {
      const cleanup = () => {
        if (this.#pending === pending) this.#pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
      };
      const pending: PendingCaptureRequest = { id: command.id, op: command.op,
        resolve: reply => { cleanup(); resolve(reply); }, reject: error => { cleanup(); reject(error); } };
      const aborted = () => pending.reject(signal.reason);
      const timer = setTimeout(() => pending.reject(new Error("REMOTE_DESKTOP_VIDEO_TIMEOUT")), timeoutMs);
      this.#pending = pending;
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) { aborted(); return; }
      try { owner.send(REMOTE_DESKTOP_CAPTURE_CHANNELS.command, command); }
      catch { pending.reject(new Error("REMOTE_DESKTOP_VIDEO_UNAVAILABLE")); }
    }).then((reply) => {
      if (reply.kind === "error") {
        throw new Error(
          reply.code === "audio-unavailable"
            ? "REMOTE_DESKTOP_AUDIO_UNAVAILABLE"
            : reply.code === "timeout"
              ? "REMOTE_DESKTOP_VIDEO_TIMEOUT"
              : reply.code === "stopped"
                ? "REMOTE_DESKTOP_VIDEO_STOPPED"
                : "REMOTE_DESKTOP_VIDEO_UNAVAILABLE"
        );
      }
      return reply;
    });
  }

  #assertAvailable(): void {
    if (this.#retired) throw new Error("REMOTE_DESKTOP_VIDEO_STOPPED");
  }
}

async function enumerateDesktopSources(
  thumbnail: boolean,
  signal: AbortSignal,
  timeoutMs: number = REMOTE_DESKTOP_OFFER_BUDGET.sourcesMs
): Promise<DesktopCapturerSource[]> {
  throwIfAborted(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: thumbnail
          ? { width: REMOTE_DESKTOP_MAX_FRAME_DIMENSION, height: REMOTE_DESKTOP_MAX_FRAME_DIMENSION }
          : { width: 0, height: 0 },
        fetchWindowIcons: false
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("REMOTE_DESKTOP_VIDEO_TIMEOUT")), timeoutMs);
      }),
      abortPromise(signal)
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function exactDesktopSource(
  sources: readonly DesktopCapturerSource[],
  displayId: string
): DesktopCapturerSource | null {
  if (!screen.getAllDisplays().some((display) => String(display.id) === displayId)) {
    throw new Error("REMOTE_DESKTOP_DISPLAY_MISSING");
  }
  return sources.find((source) => source.display_id === displayId) ?? null;
}

export function encodeDesktopFrame(thumbnail: NativeImage): RemoteDesktopJpegFrame | null {
  if (thumbnail.isEmpty()) return null;
  let image = thumbnail;
  const initial = image.getSize();
  if (Math.max(initial.width, initial.height) > REMOTE_DESKTOP_MAX_FRAME_DIMENSION) {
    image = initial.width >= initial.height
      ? image.resize({ width: REMOTE_DESKTOP_MAX_FRAME_DIMENSION })
      : image.resize({ height: REMOTE_DESKTOP_MAX_FRAME_DIMENSION });
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const jpeg = image.toJPEG(55);
    const size = image.getSize();
    if (jpeg.byteLength >= 1 && jpeg.byteLength <= REMOTE_DESKTOP_MAX_FRAME_BYTES
      && Math.max(size.width, size.height) <= REMOTE_DESKTOP_MAX_FRAME_DIMENSION) {
      return Object.freeze({ jpeg: jpeg.toString("base64"), width: size.width, height: size.height });
    }
    image = image.resize({ width: Math.max(1, Math.floor(size.width * 0.75)) });
  }
  return null;
}

/** Native WebRTC pixels may be 4096px/1MiB; relay frames stay 1280/180KiB. */
export function encodeNativeRelayFrame(
  frame: DesktopRemoteDesktopNativeFrame | null
): RemoteDesktopJpegFrame | null {
  if (frame === null) return null;
  let bytes: Buffer;
  try { bytes = Buffer.from(frame.jpeg, "base64"); }
  catch { return null; }
  const encoded = encodeDesktopFrame(nativeImage.createFromBuffer(bytes));
  bytes.fill(0);
  return encoded === null ? null : Object.freeze({
    ...encoded,
    cursor: frame.cursor
  });
}

function parseCaptureReply(
  value: unknown,
  expected: "offer" | "ice" | "nativeSource" | "frame"
): DesktopRemoteDesktopCaptureReply {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid");
  const record = value as Record<string, unknown>;
  if (expected === "frame" && record["kind"] === "frame" && exactKeys(record, ["kind", "frame"])
    && (record["frame"] === null || isBoundedRemoteDesktopJpegFrame(record["frame"]))) {
    return { kind: "frame", frame: record["frame"] };
  }
  if (record["kind"] === "error"
    && ((expected === "offer" && record["code"] === "audio-unavailable")
      || record["code"] === "unavailable" || record["code"] === "stopped"
      || record["code"] === "timeout")
    && exactKeys(record, ["kind", "code"])) {
    return { kind: "error", code: record["code"] };
  }
  if (expected === "offer" && record["kind"] === "offer"
    && exactKeys(record, ["kind", "answerSdp"]) && typeof record["answerSdp"] === "string"
    && record["answerSdp"].length >= 1 && Buffer.byteLength(record["answerSdp"], "utf8") <= 64 * 1_024) {
    return { kind: "offer", answerSdp: record["answerSdp"] };
  }
  if (expected === "nativeSource" && record["kind"] === "nativeSource"
    && exactKeys(record, ["kind", "sourceRevision"]) && Number.isSafeInteger(record["sourceRevision"])
    && (record["sourceRevision"] as number) >= 0) {
    return { kind: "nativeSource", sourceRevision: record["sourceRevision"] as number };
  }
  if (expected === "ice" && record["kind"] === "ice"
    && exactKeys(record, ["kind", "attemptId", "candidates", "next", "complete"])) {
    const candidates = parseRemoteDesktopIceCandidates(record["candidates"]);
    if (typeof record["attemptId"] === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(record["attemptId"])
      && Number.isSafeInteger(record["next"]) && (record["next"] as number) >= 0
      && (record["next"] as number) <= REMOTE_DESKTOP_NETWORK.maxLocalCandidates
      && typeof record["complete"] === "boolean") {
      return {
        kind: "ice",
        attemptId: record["attemptId"],
        candidates,
        next: record["next"] as number,
        complete: record["complete"]
      };
    }
  }
  throw new Error("invalid");
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function assertCapturePermission(): void {
  if (!capturePermissionGranted()) {
    throw new Error("REMOTE_DESKTOP_SCREEN_PERMISSION_REQUIRED");
  }
}

function capturePermissionGranted(): boolean {
  if (process.platform !== "darwin") return true;
  try { return systemPreferences.getMediaAccessStatus("screen") === "granted"; }
  catch { return false; }
}

function abortPromise(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error("Remote Desktop request was aborted.");
}
