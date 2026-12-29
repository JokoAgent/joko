import { BrowserWindow, clipboard, desktopCapturer, dialog, nativeImage, powerMonitor, screen, session, systemPreferences,
  type DesktopCapturerSource, type Display, type IpcMain, type IpcMainInvokeEvent, type NativeImage, type Rectangle, type Session } from "electron";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { REGION_IMAGE_MAX_PIXELS as MAX_IMAGE_PIXELS, REGION_SCROLL_MAX_EDGE, REGION_RECORDING_MAX_BYTES,
  REGION_RECORDING_MAX_MS, isScreenshotLanguage, nativeFileActionRequestId, screenshotTranslationMenu, type ScreenshotTranslation } from "@joko/contracts";
import type { NativeFileClipboard, NativeFileActionScope } from "./native-file-clipboard.js";
import type { ScreenshotTranslationStore } from "./screenshot-translation-store.js";
import { initialPinBounds, ScreenshotPin } from "./region-capture-pin.js";
import { captureWindowSnapshot, displayCaptureFrame, recordingPanelBounds, scrollingPanelBounds, type CaptureWindowSnapshot,
  type CaptureBounds } from "./region-capture-layout.js";
import { validCaptureMp4 } from "./region-capture-mp4.js";
import { createLocalRecordingAudio, type DesktopRemoteDesktopLinuxAudio } from "./remote-desktop-linux-audio.js";
import { waylandSession } from "./wayland-voice-shortcut.js";

export function supportsRegionCapture(platform: string, env: NodeJS.ProcessEnv) {
  return platform === "win32" || platform === "darwin" || (platform === "linux" && !waylandSession(platform, env)
    && /^:\d{1,5}(?:\.\d{1,2})?$/u.test(env.DISPLAY ?? ""));
}

const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_PINS = 32;
const FREEZE_TIMEOUT = 5_000;
const SELECTION_TIMEOUT = 5 * 60_000;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type RegionCaptureNode = {
  readonly documentOccurrence: string;
  readonly owner: string;
};

type CaptureTaskAction = "attach" | "ask" | "translate" | "explain" | "extract";

interface CaptureOptions {
  readonly entryUrl: () => string;
  readonly preload: string;
  readonly translations: ScreenshotTranslationStore;
  readonly locale: () => "en" | "zh-CN";
  readonly dark: () => boolean;
  readonly node: () => RegionCaptureNode | undefined;
  readonly installResources: (partition: Session) => void;
  readonly canStopByShortcut: () => boolean;
  readonly windowLayout?: () => Promise<unknown>;
  readonly fileClipboard: () => Pick<NativeFileClipboard, "copy" | "retireScope">;
  readonly deliver: (owner: RegionCaptureNode, file: { id: string; draftKey?: string; bytes: Uint8Array; name: string; action: CaptureTaskAction; language: string }) => boolean;
}

interface CaptureImage {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}

interface CaptureSurface {
  readonly window: BrowserWindow;
  readonly image: NativeImage;
  readonly mode: "screen" | "pin" | "editor";
  readonly editor?: { readonly owner: RegionCaptureNode | undefined; readonly draftKey: string | undefined; pending: boolean };
  readonly display?: Display;
  readonly snapshot?: CaptureWindowSnapshot;
  pin?: ScreenshotPin;
  selected?: NativeImage;
  selection?: UnitRect;
  output?: { readonly mode: LiveMode; readonly width: number; readonly height: number };
}

interface RecordingPreview {
  readonly window: BrowserWindow;
  readonly bytes: Uint8Array;
  readonly format: "gif" | "webm" | "mp4";
  readonly scope: NativeFileActionScope;
  sequence: number;
  pending: boolean;
}

export const REGION_CAPTURE_IPC = {
  scroll: "joko:region-capture:live:scroll",
  moveLive: "joko:region-capture:live:move",
  pauseLive: "joko:region-capture:live:pause",
  systemAudio: "joko:region-capture:live:audio",
  minimizeEditor: "joko:region-capture:editor:minimize",
  elements: "joko:region-capture:elements",
  color: "joko:region-capture:color", pin: "joko:region-capture:pin", pinChanged: "joko:region-capture:pin:changed",
  setTranslation: "joko:region-capture:translation:set", translationChanged: "joko:region-capture:translation:changed",
  read: "joko:region-capture:read", clear: "joko:region-capture:clear", select: "joko:region-capture:select", listWindows: "joko:region-capture:list-windows",
  selectWindow: "joko:region-capture:select-window", action: "joko:region-capture:action", cancel: "joko:region-capture:cancel",
  startLive: "joko:region-capture:live:start", showLive: "joko:region-capture:live:show", endLive: "joko:region-capture:live:end",
  saveRecording: "joko:region-capture:recording:action", minimizeRecording: "joko:region-capture:recording:minimize",
  stopLive: "joko:region-capture:live:stop"
} as const;

type UnitRect = CaptureBounds;
type LiveMode = "scroll" | "gif" | "video" | "mp4";

export function regionOutputSize(mode: LiveMode, size: { width: number; height: number }) {
  const edge = mode === "gif" ? 960 : mode === "scroll" ? REGION_SCROLL_MAX_EDGE : 1920;
  const scale = Math.min(1, edge / Math.max(size.width, size.height));
  const dimension = (n: number) => mode === "mp4" ? 2 * Math.max(1, Math.floor(n * scale / 2)) : Math.max(1, Math.round(n * scale));
  return { width: dimension(size.width), height: dimension(size.height) };
}

type RecordingAudioPort = Pick<DesktopRemoteDesktopLinuxAudio, "supports" | "start" | "read" | "stop">;

function audioInterval() {
  return { token: randomUUID(), abort: new AbortController(), frame: undefined as Electron.WebFrameMain | undefined,
    started: false, reading: false };
}

interface RegionLiveCapture {
  readonly surface: CaptureSurface;
  readonly mode: LiveMode;
  readonly display: Display;
  readonly microphone: boolean;
  readonly systemAudio: boolean;
  audio?: ReturnType<typeof audioInterval>;
  readonly originalBounds: Rectangle;
  readonly region: Rectangle;
  controls?: Rectangle;
  grantAvailable: boolean;
  paused: boolean;
  grantGeneration: number;
  advance?: () => boolean;
  shown: boolean;
  automatic: boolean;
  lastStep: number;
}

export function regionCaptureCrop(value: unknown, image: { width: number; height: number }): Rectangle | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const rect = value as UnitRect;
  if (Object.keys(rect).sort().join(",") !== "bottom,left,right,top"
    || ![rect.left, rect.top, rect.right, rect.bottom].every(coordinate => Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1)
    || rect.left >= rect.right || rect.top >= rect.bottom
    || !Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height) || image.width <= 0 || image.height <= 0) return undefined;
  // A coordinate from an exact pixel nudge may round just below its
  // integer edge when the normalized fraction crosses the IPC boundary.
  const edge = (value: number) => Math.abs(value - Math.round(value)) < 1e-8 ? Math.round(value) : value;
  const x = Math.floor(edge(rect.left * image.width)), y = Math.floor(edge(rect.top * image.height));
  const width = Math.ceil(edge(rect.right * image.width)) - x, height = Math.ceil(edge(rect.bottom * image.height)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

export function validRegionPngHeader(bytes: Uint8Array, expected: { width: number; height: number }): boolean {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return data.byteLength >= 33 && data.byteLength <= MAX_IMAGE_BYTES && data.subarray(0, 8).equals(PNG_HEADER)
    && data.readUInt32BE(8) === 13 && data.toString("ascii", 12, 16) === "IHDR"
    && data.readUInt32BE(16) === expected.width && data.readUInt32BE(20) === expected.height
    && expected.width > 0 && expected.height > 0 && expected.width * expected.height <= MAX_IMAGE_PIXELS;
}

export class DesktopRegionCapture {
  readonly #options: CaptureOptions;
  readonly #surfaces = new Map<number, CaptureSurface>();
  #partition: Session | undefined;
  #node: RegionCaptureNode | undefined;
  #draftKey: string | undefined;
  #selected: CaptureSurface | undefined;
  readonly #lastRegions = new Map<number, UnitRect>();
  #windowChoices = new Map<string, DesktopCapturerSource>();
  #starting = false;
  #generation = 0;
  #deadline: NodeJS.Timeout | undefined;
  #disposed = false;
  #actionPending = false;
  #live: RegionLiveCapture | undefined;
  readonly #monitor: RecordingAudioPort | undefined;
  #preview: RecordingPreview | undefined;

  readonly #stopTranslation: () => void;
  #translationRevision = 0;
  constructor(options: CaptureOptions, monitor: RecordingAudioPort | undefined = process.platform === "linux"
    ? createLocalRecordingAudio(() => powerMonitor.getSystemIdleState(1)) : undefined) {
    this.#options = options;
    this.#monitor = monitor;
    this.#stopTranslation = options.translations.subscribe(value => this.#sendTranslation(value));
  }

  get translations() { return this.#options.translations; }
  #menu(value: ScreenshotTranslation) {
    return { ...screenshotTranslationMenu(value, this.#options.locale()), revision: ++this.#translationRevision };
  }
  #sendTranslation(value: ScreenshotTranslation) {
    if (this.#disposed) return;
    const menu = this.#menu(value);
    for (const surface of this.#surfaces.values()) {
      if (surface.mode === "pin" || surface.window.isDestroyed() || !this.#ownedNode(surface)) continue;
      const contents = surface.window.webContents;
      if (!contents.isDestroyed() && contents.getURL() === this.#options.entryUrl()) {
        try { contents.send(REGION_CAPTURE_IPC.translationChanged, menu); } catch { /* Closing screen. */ }
      }
    }
  }
  refreshTranslationLocale(): void {
    if ([...this.#surfaces.values()].some(surface => surface.mode !== "pin" && this.#ownedNode(surface))) {
      void this.translations.read().then(value => this.#sendTranslation(value)).catch(() => undefined);
    }
  }

  register(ipc: IpcMain): void {
    ipc.handle(REGION_CAPTURE_IPC.read, async event => {
      const surface = this.#requireSurface(event);
      if (surface.editor) throw new Error("The screen snapshot has been released.");
      const value = surface.mode === "screen" && this.#ownedNode() ? await this.translations.read().catch(() => undefined) : undefined;
      if (this.#requireSurface(event) !== surface) throw new Error("The capture window changed.");
      const attachAvailable = surface.mode === "screen" && this.#ownedNode() !== undefined;
      return { ...captureImage(surface.image), mode: surface.mode, locale: this.#options.locale(), dark: this.#options.dark(),
        ...(surface.pin && { pin: surface.pin.state, platform: process.platform }),
        ...(surface.display && { lastRegion: this.#lastRegions.get(surface.display.id),
          windows: surface.snapshot?.windows, inspectElements: !!surface.snapshot?.query }),
        attachAvailable, copyToDraft: attachAvailable && !!this.#draftKey, translation: attachAvailable && value ? this.#menu(value) : undefined };
    });
    ipc.handle(REGION_CAPTURE_IPC.elements, async (event, x: unknown, y: unknown) => {
      const surface = this.#requireScreen(event);
      if (this.#selected || typeof x !== "number" || typeof y !== "number" || !surface.snapshot?.query) return;
      const result = await surface.snapshot.query(x, y);
      if (!this.#selected && this.#requireScreen(event) === surface) return result;
    });
    ipc.handle(REGION_CAPTURE_IPC.pin, (event, action: unknown, value: unknown, x: unknown, y: unknown) => {
      const pin = this.#requireSurface(event).pin;
      if (!pin) throw new Error("Open a pinned screenshot first.");
      return pin.command(action, value, x, y);
    });
    ipc.handle(REGION_CAPTURE_IPC.setTranslation, async (event, value: unknown) => {
      const surface = this.#requireEditable(event), generation = this.#generation;
      const current = () => {
        if (!this.#ownsEdit(surface, generation) || !this.#ownedNode(surface)
          || (surface.editor ? surface.editor.pending : this.#live || this.#actionPending)
          || this.#requireEditable(event) !== surface) throw new Error("The screenshot selection changed.");
      };
      current();
      const saved = await this.translations.set(value, current);
      current();
      return this.#menu(saved);
    });
    ipc.handle(REGION_CAPTURE_IPC.color, (event, x: unknown, y: unknown, format: unknown) => {
      const surface = this.#requireEditable(event), source = surface.selected ?? surface.image;
      const { width, height } = source.getSize(1);
      if ((surface.editor ? surface.editor.pending : this.#live || surface.output || this.#actionPending) || !Number.isInteger(x) || !Number.isInteger(y)
        || typeof x !== "number" || x < 0 || x >= width || typeof y !== "number" || y < 0 || y >= height
        || format !== "hex" && format !== "rgb") throw new Error("Choose a pixel in the current screenshot.");
      // Native bitmap channels are BGRA. Do not copy arbitrary renderer text.
      const bytes = source.crop({ x, y, width: 1, height: 1 }).toBitmap({ scaleFactor: 1 });
      if (bytes.length !== 4) throw new Error("The pixel is unavailable.");
      const color = [bytes[2]!, bytes[1]!, bytes[0]!];
      clipboard.writeText(format === "rgb" ? color.join(", ")
        : "#" + color.map(channel => channel.toString(16).padStart(2, "0")).join("").toUpperCase());
    });
    ipc.handle(REGION_CAPTURE_IPC.select, (event, rectangle: unknown) => {
      const surface = this.#requireScreen(event);
      if (this.#live || surface.output || this.#actionPending) throw new Error("The capture region is locked.");
      const crop = regionCaptureCrop(rectangle, surface.image.getSize(1));
      if (!crop) throw new TypeError("The capture region is invalid.");
      const result = this.#select(surface, surface.image.crop(crop));
      surface.selection = rectangle as UnitRect;
      return result;
    });
    ipc.handle(REGION_CAPTURE_IPC.clear, event => {
      const surface = this.#requireScreen(event);
      if (this.#selected !== surface || this.#live || surface.output || this.#actionPending) return false;
      this.#selected = undefined;
      surface.selected = undefined;
      surface.selection = undefined;
      for (const other of this.#surfaces.values()) if (other !== surface && other.mode === "screen") other.window.showInactive();
      return true;
    });
    ipc.handle(REGION_CAPTURE_IPC.listWindows, event => this.#listWindows(this.#requireScreen(event)));
    ipc.handle(REGION_CAPTURE_IPC.selectWindow, (event, choice: unknown) => {
      const surface = this.#requireScreen(event);
      const source = typeof choice === "string" ? this.#windowChoices.get(choice) : undefined;
      if (!source || source.thumbnail.isEmpty()) throw new Error("The selected window is unavailable.");
      return this.#select(surface, source.thumbnail);
    });
    ipc.handle(REGION_CAPTURE_IPC.action, (event, action: unknown, bytes: unknown, language: unknown) => this.#perform(this.#requireEditable(event), action, bytes, language));
    ipc.handle(REGION_CAPTURE_IPC.startLive, (event, mode: unknown, microphone: unknown, audio: unknown) =>
      this.#startLive(this.#requireScreen(event), mode, microphone, audio));
    ipc.handle(REGION_CAPTURE_IPC.showLive, event => {
      const live = this.#requireLive(event);
      const window = live.surface.window;
      window.setContentProtection(true);
      if (live.controls === undefined) window.hide();
      else {
        window.setBounds(live.controls, false);
        window.showInactive();
      }
      live.shown = true;
    });
    ipc.handle(REGION_CAPTURE_IPC.moveLive, (event, expanded: unknown, x: unknown, y: unknown, ...extra: unknown[]) => {
      const live = this.#requireLive(event);
      if (!live.shown || !live.controls || live.mode === "scroll" || !live.surface.window.isFocused() || extra.length
        || typeof expanded !== "boolean" || typeof x !== "number" || typeof y !== "number"
        || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || Math.max(Math.abs(x), Math.abs(y)) > 1_048_576) {
        throw new Error("Recording control is unavailable.");
      }
      const bounds = recordingPanelBounds(live.region, screen.getAllDisplays().map(display => display.workArea), expanded, { x, y });
      if (!bounds) return false;
      live.surface.window.setBounds(bounds, false);
      live.controls = bounds;
      return true;
    });
    ipc.handle(REGION_CAPTURE_IPC.systemAudio, (event, token: unknown, ...extra: unknown[]) => {
      if (extra.length) throw new Error("Recording audio is unavailable.");
      return this.#readSystemAudio(this.#requireLive(event), event.senderFrame, token);
    });
    ipc.handle(REGION_CAPTURE_IPC.pauseLive, (event, paused: unknown, ...extra: unknown[]) => {
      const live = this.#requireLive(event);
      if (extra.length || typeof paused !== "boolean" || !live.shown || live.mode === "scroll"
        || paused === live.paused || (!paused && !live.surface.window.isFocused())) {
        throw new Error("Recording control is unavailable.");
      }
      // Only a new user gesture may consume the grant. It retains the original
      // display and audio choices, and never authorizes a different frame.
      live.grantGeneration++;
      live.paused = paused;
      live.grantAvailable = !paused;
      if (paused) return this.#releaseAudio(live);
      if (live.systemAudio && this.#monitor) {
        live.audio = audioInterval();
        return live.audio.token;
      }
    });
    ipc.handle(REGION_CAPTURE_IPC.scroll, (event, command: unknown, ...extra: unknown[]) => {
      const live = this.#requireLive(event);
      if (extra.length || live.mode !== "scroll" || !live.shown || live.grantAvailable || !live.advance || !live.controls
        || (command !== "start" && command !== "step" && command !== "stop")) {
        throw new Error("Automatic scrolling is unavailable.");
      }
      if (command === "stop") { live.automatic = false; return true; }
      if (command === "start") {
        if (process.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) {
          systemPreferences.isTrustedAccessibilityClient(true);
          return false;
        }
        live.automatic = true;
        return true;
      }
      if (!live.automatic) return false;
      const now = performance.now();
      if (now - live.lastStep < 160) return true;
      live.lastStep = now;
      try { live.automatic = live.advance(); }
      catch { live.automatic = false; }
      return live.automatic;
    });
    ipc.handle(REGION_CAPTURE_IPC.endLive, (event, keepOutput: unknown, bytes: unknown) => {
      const live = this.#requireLive(event);
      if (typeof keepOutput !== "boolean") throw new TypeError("Screen recording outcome is invalid.");
      live.automatic = false;
      void this.#releaseAudio(live);
      const output = live.surface.output;
      if (keepOutput && live.mode === "scroll") {
        if (!output || !(bytes instanceof Uint8Array) || bytes.length < 33) throw new Error("Missing scrolling screenshot.");
        const height = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).readUInt32BE(20);
        if (height < output.height || height > REGION_SCROLL_MAX_EDGE || !validRegionPngHeader(bytes, { width: output.width, height })) {
          throw new Error("Invalid scrolling screenshot size.");
        }
        const image = nativeImage.createFromBuffer(Buffer.from(bytes)), size = image.getSize(1);
        if (image.isEmpty() || size.width !== output.width || size.height !== height) throw new Error("Could not decode the scrolling screenshot.");
        this.#showEditor(live, image);
        return;
      }
      if (keepOutput && live.mode !== "scroll") {
        if (!output || !(bytes instanceof Uint8Array) || !validRegionRecording(bytes, live.mode, output)) {
          throw new Error("The recording result is unavailable.");
        }
        this.#showPreview(live, live.mode === "video" ? "webm" : live.mode, bytes);
        return;
      }
      this.#live = undefined;
      const window = live.surface.window;
      if (!keepOutput) live.surface.output = undefined;
      window.setBounds(live.originalBounds, false);
      window.setContentProtection(false);
      window.show();
    });
    ipc.handle(REGION_CAPTURE_IPC.saveRecording, (event, action: unknown, ...extra: unknown[]) => {
      if (extra.length) throw new TypeError("The preview owns its recording.");
      return this.#recordingAction(this.#requirePreview(event), action);
    });
    ipc.handle(REGION_CAPTURE_IPC.minimizeRecording, event => {
      this.#requirePreview(event).window.minimize();
    });
    ipc.handle(REGION_CAPTURE_IPC.minimizeEditor, event => {
      const surface = this.#requireEditable(event);
      if (!surface.editor || surface.editor.pending) throw new Error("The editor is unavailable.");
      surface.window.minimize();
    });
    ipc.handle(REGION_CAPTURE_IPC.cancel, event => {
      if (this.#preview?.window.webContents === event.sender) {
        this.#requirePreview(event).window.destroy();
        return;
      }
      const surface = this.#requireSurface(event);
      if (surface.mode !== "screen") surface.window.destroy();
      else this.retireSelection();
    });
    powerMonitor.on("lock-screen", this.#retireAll);
    powerMonitor.on("suspend", this.#retireAll);
    screen.on("display-added", this.#retireAll);
    screen.on("display-removed", this.#retireAll);
    screen.on("display-metrics-changed", this.#displayChanged);
  }

  async begin(draft?: { readonly owner: string; readonly draftKey: string }): Promise<boolean> {
    if (this.#disposed || this.#starting) return false;
    const node = this.#options.node();
    if (draft && (draft.owner !== node?.owner || !draft.draftKey || draft.draftKey.length > 256
      || [...this.#surfaces.values()].some(surface => surface.mode === "screen" && !surface.window.isDestroyed()))) return false;
    const live = this.#live;
    if (live !== undefined && !live.surface.window.isDestroyed()) {
      live.automatic = false;
      live.surface.window.webContents.send(REGION_CAPTURE_IPC.stopLive);
      return false;
    }
    if (this.#selected !== undefined && !this.#selected.window.isDestroyed()) {
      this.#selected.window.focus();
      return false;
    }
    this.retireSelection();
    const generation = this.#generation;
    this.#starting = true;
    this.#node = node;
    this.#draftKey = draft?.draftKey;
    try {
      const displays = screen.getAllDisplays();
      if (!displays.length) throw new Error("Screen capture is unavailable.");
      const [capture, layout] = await Promise.all([
        readSources({ types: ["screen"], thumbnailSize: thumbnailSize(displays) }),
        this.#sampleWindows()
      ]);
      if (generation !== this.#generation || this.#disposed) return false;
      if (draft && !this.#ownedNode()) { this.retireSelection(); return false; }
      const matched = displays.flatMap(display => {
        const source = capture.find(item => item.display_id === String(display.id))
          ?? (capture.length === 1 && displays.length === 1 ? capture[0] : undefined);
        return source === undefined || source.thumbnail.isEmpty() ? [] : [{ display, image: source.thumbnail }];
      });
      if (!matched.length) throw new Error("Screen capture is unavailable.");
      const first = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
      const scales = displays.map(entry => entry.scaleFactor);
      for (const { display, image } of matched) {
        let snapshot: CaptureWindowSnapshot = { windows: [] };
        if (layout) {
          try {
            snapshot = captureWindowSnapshot(layout, displayCaptureFrame(display, process.platform, scales,
              rect => screen.dipToScreenRect(null, rect)));
          } catch { /* The display changed. Manual selection is still available. */ }
        }
        this.#open("screen", image, display.bounds, display, display.id === first, snapshot);
      }
      this.#deadline = setTimeout(() => this.retireSelection(), SELECTION_TIMEOUT);
      return true;
    } catch {
      if (generation !== this.#generation || this.#disposed) return false;
      this.retireSelection();
      const language = this.#options.locale();
      const denied = process.platform === "darwin" && ["denied", "restricted"].includes(systemPreferences.getMediaAccessStatus("screen"));
      await dialog.showMessageBox({
        type: "info", message: language === "zh-CN" ? "无法截取屏幕" : "Screen capture unavailable",
        detail: denied ? language === "zh-CN" ? "请在系统设置中允许 Joko 录制屏幕，然后重试。" : "Allow Joko to record your screen in System Settings, then retry." : undefined
      });
      return false;
    } finally {
      this.#starting = false;
    }
  }

  retireSelection(): void {
    this.#generation++;
    if (this.#deadline) clearTimeout(this.#deadline);
    this.#deadline = undefined;
    this.#node = undefined;
    this.#draftKey = undefined;
    this.#selected = undefined;
    if (this.#live) void this.#releaseAudio(this.#live);
    this.#live = undefined;
    this.#windowChoices.clear();
    for (const [id, surface] of this.#surfaces) if (surface.mode === "screen") {
      this.#surfaces.delete(id);
      if (!surface.window.isDestroyed()) surface.window.destroy();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#stopTranslation();
    this.#retireAll();
    powerMonitor.off("lock-screen", this.#retireAll);
    powerMonitor.off("suspend", this.#retireAll);
    screen.off("display-added", this.#retireAll);
    screen.off("display-removed", this.#retireAll);
    screen.off("display-metrics-changed", this.#displayChanged);
  }

  closePins(): void {
    for (const [id, surface] of this.#surfaces) if (surface.pin) {
      this.#surfaces.delete(id);
      surface.pin.dispose();
      if (!surface.window.isDestroyed()) surface.window.destroy();
    }
  }

  closeDetached(): void {
    this.closePins();
    this.#closePreview();
    this.#closeEditor();
  }

  #retireAll = (): void => {
    this.#lastRegions.clear();
    this.retireSelection();
    this.closeDetached();
  };

  #displayChanged = (_event: unknown, _display: Display, metrics: string[]): void => {
    if (metrics.some(metric => ["bounds", "scaleFactor", "rotation"].includes(metric))) this.#retireAll();
  };

  #ownedNode(surface?: CaptureSurface): RegionCaptureNode | undefined {
    const expected = surface?.editor ? surface.editor.owner : this.#node, current = this.#options.node();
    return expected && current?.owner === expected.owner && current.documentOccurrence === expected.documentOccurrence ? expected : undefined;
  }

  #requireSurface(event: IpcMainInvokeEvent): CaptureSurface {
    const surface = this.#surfaces.get(event.sender.id);
    if (!surface || surface.window.isDestroyed() || surface.window.webContents !== event.sender
      || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== this.#options.entryUrl()
      || event.sender.getURL() !== this.#options.entryUrl()) throw new Error("Screen capture requires its own trusted window.");
    return surface;
  }

  #requireScreen(event: IpcMainInvokeEvent): CaptureSurface {
    const surface = this.#requireSurface(event);
    if (surface.mode !== "screen" || !surface.window.isFocused() || (this.#selected && this.#selected !== surface)) {
      throw new Error("Screen capture requires the focused selection.");
    }
    return surface;
  }

  #requireEditable(event: IpcMainInvokeEvent): CaptureSurface {
    const surface = this.#requireSurface(event);
    if (surface.editor && surface.window.isFocused()) return surface;
    return this.#requireScreen(event);
  }

  #ownsEdit(surface: CaptureSurface, generation: number): boolean {
    return !surface.window.isDestroyed() && (surface.editor
      ? this.#surfaces.get(surface.window.webContents.id) === surface
      : generation === this.#generation && this.#selected === surface);
  }

  #requireLive(event: IpcMainInvokeEvent): RegionLiveCapture {
    const surface = this.#requireSurface(event);
    const live = this.#live;
    if (live === undefined || live.surface !== surface) throw new Error("The selected screen recording is no longer active.");
    return live;
  }

  #releaseAudio(live: RegionLiveCapture) {
    const interval = live.audio;
    if (!interval) return;
    live.audio = undefined;
    interval.abort.abort();
    return this.#monitor?.stop(interval);
  }

  async #readSystemAudio(live: RegionLiveCapture, frame: Electron.WebFrameMain | null, token: unknown) {
    const monitor = this.#monitor, interval = live.audio;
    const window = live.surface.window;
    const current = () => this.#live === live && live.audio === interval && !live.paused && !window.isDestroyed()
      && frame === window.webContents.mainFrame && frame?.url === this.#options.entryUrl()
      && window.webContents.getURL() === this.#options.entryUrl();
    if (!monitor || !interval || !frame || interval.frame !== frame || interval.token !== token
      || interval.reading || !current()) throw new Error("Recording audio is unavailable.");
    interval.reading = true;
    try {
      if (!interval.started) {
        await monitor.start(interval, current, interval.abort.signal);
        if (!current()) throw new Error("Recording audio is unavailable.");
        interval.started = true;
      }
      const bytes = await monitor.read(interval, current, interval.abort.signal);
      if (!current()) throw new Error("Recording audio is unavailable.");
      return bytes;
    } catch {
      if (live.audio === interval) await this.#releaseAudio(live);
      throw new Error("Recording audio is unavailable.");
    } finally { interval.reading = false; }
  }

  #startLive(surface: CaptureSurface, mode: unknown, microphone: unknown, systemAudio: unknown) {
    const { display, selection, selected } = surface;
    const video = mode === "video" || mode === "mp4";
    if ((mode !== "scroll" && mode !== "gif" && !video) || typeof microphone !== "boolean" || typeof systemAudio !== "boolean"
      || (!video && (microphone || systemAudio)) || !display || !selection || !selected || surface.output || this.#live !== undefined || this.#actionPending) {
      throw new Error("Select one display region before recording.");
    }
    if (systemAudio && this.#monitor && !this.#monitor.supports()) throw new Error("Recording audio is unavailable.");
    const crop = regionCaptureCrop(selection, display.bounds);
    if (!crop) throw new Error("The display region changed.");
    const region = { x: display.bounds.x + crop.x, y: display.bounds.y + crop.y, width: crop.width, height: crop.height };
    const areas = [display.workArea, ...screen.getAllDisplays().filter(candidate => candidate.id !== display.id).map(candidate => candidate.workArea)];
    const panel = mode === "scroll" ? scrollingPanelBounds(region, areas) : undefined;
    const controls = panel ?? regionCaptureControlBounds(region, areas)
      ?? recordingPanelBounds(region, areas, false, { x: region.x + region.width - 460, y: region.y + region.height + 8 });
    if (controls === undefined && !this.#options.canStopByShortcut()) throw new Error("The capture shortcut or room for recording controls is required.");
    const { width, height } = regionOutputSize(mode, selected.getSize(1));
    surface.output = { mode, width, height };
    const advance = mode === "scroll" && controls && (panel || controls.width >= 400) && width >= 32 && height >= 32
      ? surface.snapshot?.scrollTarget?.(selection) : undefined;
    if (mode !== "scroll") {
      // The selection timer may already be nearly elapsed when recording starts.
      clearTimeout(this.#deadline);
      this.#deadline = setTimeout(() => this.retireSelection(), REGION_RECORDING_MAX_MS + SELECTION_TIMEOUT);
    }
    const audio = systemAudio && this.#monitor ? audioInterval() : undefined;
    this.#live = { surface, mode, display, region, microphone, systemAudio, audio, originalBounds: surface.window.getBounds(), controls,
      grantAvailable: true, paused: false, grantGeneration: 0,
      ...(advance && { advance }), shown: false, automatic: false, lastStep: -Infinity };
    return { selection, width, height, ...(audio && { systemAudioToken: audio.token }), shortcutStops: controls === undefined, ...(panel && { scrollPreview: true }), ...(advance && { autoScroll: true }) };
  }

  #select(surface: CaptureSurface, image: NativeImage): CaptureImage {
    const payload = captureImage(image);
    surface.selected = image;
    surface.selection = undefined;
    this.#selected = surface;
    for (const sibling of this.#surfaces.values()) if (sibling.mode === "screen" && sibling !== surface) sibling.window.hide();
    this.#windowChoices.clear();
    return payload;
  }

  async #listWindows(surface: CaptureSurface): Promise<readonly { id: string; label: string }[]> {
    if (this.#selected) throw new Error("Finish the current selection first.");
    const generation = this.#generation;
    for (const entry of this.#surfaces.values()) if (entry.mode === "screen") entry.window.hide();
    try {
      const sources = await readSources({ types: ["window"], thumbnailSize: { width: 1920, height: 1080 } });
      if (generation !== this.#generation || surface.window.isDestroyed()) return [];
      this.#windowChoices = new Map(sources.filter(source => !source.thumbnail.isEmpty() && source.name.trim()).slice(0, 48)
        .map(source => [randomUUID(), source]));
      return [...this.#windowChoices].map(([id, source]) => ({ id, label: source.name.trim().slice(0, 160) }));
    } finally {
      if (generation === this.#generation && !surface.window.isDestroyed()) {
        for (const entry of this.#surfaces.values()) if (entry.mode === "screen") entry.window.showInactive();
        surface.window.focus();
      }
    }
  }

  async #perform(surface: CaptureSurface, action: unknown, bytes: unknown, language: unknown): Promise<boolean> {
    if (!surface.selected || (surface.editor ? surface.editor.pending : this.#actionPending || this.#live)
      || !(bytes instanceof Uint8Array)) throw new Error("The edited capture is unavailable.");
    if (!validRegionPngHeader(bytes, surface.selected.getSize(1))) {
      throw new Error("The edited capture size changed.");
    }
    const edited = nativeImage.createFromBuffer(Buffer.from(bytes));
    if (edited.isEmpty()) throw new Error("The edited capture could not be decoded.");
    const generation = this.#generation;
    const draftKey = surface.editor ? surface.editor.draftKey : this.#draftKey;
    if (surface.editor) surface.editor.pending = true;
    else this.#actionPending = true;
    try {
      const image = captureImage(edited);
      const name = screenshotName();
      if (action === "copy") {
        clipboard.writeImage(edited);
        if (draftKey) {
          const owner = this.#ownedNode(surface);
          if (!owner || !this.#options.deliver(owner, { id: randomUUID(), bytes: image.png, name,
            action: "attach", draftKey, language: "" })) return false;
        }
      } else if (action === "save") {
        const target = await dialog.showSaveDialog(surface.window, { defaultPath: name, filters: [{ name: "PNG", extensions: ["png"] }] });
        if (!this.#ownsEdit(surface, generation) || target.canceled || !target.filePath) return false;
        await writeFile(target.filePath, image.png);
      } else if (action === "attach" || action === "ask" || action === "translate" || action === "explain" || action === "extract") {
        let target = "";
        if (action === "translate") {
          if (!isScreenshotLanguage(language)) throw new TypeError("The screenshot translation language is invalid.");
          const preference = await this.translations.read();
          if (!this.#ownsEdit(surface, generation)
            || !surface.window.isFocused() || surface.window.webContents.getURL() !== this.#options.entryUrl()) return false;
          target = preference === "ui" ? this.#options.locale() : preference;
          if (language !== target) { this.#sendTranslation(preference); return false; }
        }
        const owner = this.#ownedNode(surface);
        if (owner === undefined || !this.#options.deliver(owner, { id: randomUUID(), bytes: image.png, name, action,
          ...(action === "attach" && draftKey ? { draftKey } : {}), language: target })) return false;
      } else if (action === "pin") {
        const pins = [...this.#surfaces.values()].filter(item => item.pin && !item.window.isDestroyed());
        if (pins.length >= MAX_PINS) pins[0]!.window.destroy();
        const display = surface.display ?? screen.getPrimaryDisplay(), area = display.workArea;
        const region = regionCaptureCrop(surface.selection, display.bounds);
        const desired = region ? { ...region, x: display.bounds.x + region.x, y: display.bounds.y + region.y }
          : { ...area, width: Math.max(1, Math.round(image.width / display.scaleFactor)) };
        this.#open("pin", edited, initialPinBounds(image, area, desired), undefined, false, undefined, this.#ownedNode(surface));
      } else throw new TypeError("Unknown screen capture action.");
      if (surface.editor) {
        if (this.#ownsEdit(surface, generation)) this.#closeEditor();
      } else if (generation === this.#generation) {
        if (surface.display && surface.selection) this.#lastRegions.set(surface.display.id, surface.selection);
        this.retireSelection();
      }
      return true;
    } finally {
      if (surface.editor) surface.editor.pending = false;
      else this.#actionPending = false;
    }
  }

  #closeEditor() {
    for (const [id, surface] of this.#surfaces) if (surface.editor) {
      this.#surfaces.delete(id);
      if (!surface.window.isDestroyed()) surface.window.destroy();
    }
  }

  #showEditor(live: RegionLiveCapture, image: NativeImage) {
    const { window, selection } = live.surface;
    const editor = { owner: this.#node, draftKey: this.#draftKey, pending: false };
    this.#detach(live, 1000, 800);
    this.#closeEditor();
    this.#surfaces.set(window.webContents.id, { mode: "editor", image, selected: image, selection, editor, window, display: live.display });
    window.show();
  }

  #closePreview() {
    const preview = this.#preview;
    if (!preview) return;
    this.#preview = undefined;
    if (preview.sequence) this.#options.fileClipboard().retireScope(preview.scope.id);
    if (!preview.window.isDestroyed()) preview.window.destroy();
  }

  #showPreview(live: RegionLiveCapture, format: RecordingPreview["format"], bytes: Uint8Array) {
    const { window } = live.surface;
    const preview: RecordingPreview = { window, format, bytes: Uint8Array.from(bytes), sequence: 0, pending: false,
      scope: { id: randomUUID(), isCurrent: () => this.#preview === preview && !window.isDestroyed() && window.isFocused() } };
    this.#detach(live, 1080, 760);
    this.#closePreview();
    this.#preview = preview;
    window.show();
  }

  #detach(live: RegionLiveCapture, maxWidth: number, maxHeight: number) {
    const { window, selection } = live.surface;
    const area = live.display.workArea;
    const width = Math.min(maxWidth, area.width), height = Math.min(maxHeight, area.height);
    window.setAlwaysOnTop(false);
    if (process.platform === "darwin") window.setVisibleOnAllWorkspaces(false);
    window.setSkipTaskbar(false);
    window.setMovable(true);
    window.setResizable(true);
    window.setMinimumSize(Math.min(width, 760), Math.min(height, 420));
    window.setBounds({ x: area.x + Math.floor((area.width - width) / 2), y: area.y + Math.floor((area.height - height) / 2), width, height });
    window.setContentProtection(false);
    // Drop the frozen screens and all live media grants before revealing the result.
    this.#surfaces.delete(window.webContents.id);
    this.retireSelection();
    if (selection) this.#lastRegions.set(live.display.id, selection);
  }

  #requirePreview(event: IpcMainInvokeEvent) {
    const preview = this.#preview;
    if (!preview || preview.pending || !preview.scope.isCurrent() || preview.window.webContents !== event.sender
      || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== this.#options.entryUrl()
      || event.sender.getURL() !== this.#options.entryUrl()) throw new Error("Open the current recording first.");
    return preview;
  }

  async #recordingAction(preview: RecordingPreview, action: unknown): Promise<boolean> {
    if (action !== "copy" && action !== "save") throw new TypeError("Unknown recording action.");
    const { bytes, format, scope } = preview;
    const name = `Screen recording ${Date.now()}.${format}`;
    preview.pending = true;
    try {
      if (action === "copy") {
        const mediaType = format === "gif" ? "image/gif" : `video/${format}`;
        const result = await this.#options.fileClipboard().copy({
          requestId: nativeFileActionRequestId(++preview.sequence, randomUUID()), file: { name, mediaType, bytes }
        }, scope, uri => clipboard.writeBuffer("text/uri-list", Buffer.from(uri + "\r\n")));
        return this.#preview === preview && result.status === "copied";
      }
      const target = await dialog.showSaveDialog(preview.window, { defaultPath: name,
        filters: [{ name: format === "webm" ? "WebM" : format.toUpperCase(), extensions: [format] }] });
      if (this.#preview !== preview || target.canceled || !target.filePath) return false;
      await writeFile(target.filePath, bytes);
      return this.#preview === preview;
    } finally { preview.pending = false; }
  }

  #capturePartition(): Session {
    if (this.#partition) return this.#partition;
    const partition = session.fromPartition("joko-region-capture-local", { cache: false });
    this.#options.installResources(partition);
    const claimsOwner = (contents: Electron.WebContents | null, isMainFrame: boolean, frameUrl: string | undefined): boolean => {
      const window = this.#live?.surface.window;
      return window !== undefined && !this.#live?.paused && !window.isDestroyed() && contents === window.webContents && isMainFrame
        && frameUrl === this.#options.entryUrl() && contents?.getURL() === frameUrl;
    };
    partition.setPermissionCheckHandler((contents, permission: string, _origin, details) => {
      return claimsOwner(contents, details.isMainFrame, details.requestingUrl)
        && (permission === "display-capture" || permission === "media" && (details.mediaType === "unknown"
          || details.mediaType === "audio" && this.#live?.microphone === true));
    });
    partition.setPermissionRequestHandler((contents, permission, callback, details) => {
      const requestedMedia = "mediaTypes" in details ? details.mediaTypes : undefined;
      callback(claimsOwner(contents, details.isMainFrame, details.requestingUrl)
        && (permission === "display-capture" || permission === "media" && Array.isArray(requestedMedia) && (requestedMedia.length === 0
          || (requestedMedia.length === 1 && requestedMedia[0] === "audio" && this.#live?.microphone === true))));
    });
    partition.setDisplayMediaRequestHandler((request, callback) => {
      const live = this.#live, window = live?.surface.window;
      if (!live || !window || window.isDestroyed() || !live.grantAvailable || request.frame !== window.webContents.mainFrame
        || request.frame?.url !== this.#options.entryUrl() || !request.userGesture
        || !request.videoRequested || request.audioRequested !== (live.systemAudio && !this.#monitor)) {
        callback({});
        return;
      }
      live.grantAvailable = false;
      const generation = live.grantGeneration;
      void readSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }).then(sources => {
        const source = sources.find(item => item.display_id === String(live.display.id))
          ?? (sources.length === 1 && screen.getAllDisplays().length === 1 ? sources[0] : undefined);
        if (this.#live !== live || live.paused || live.grantGeneration !== generation || window.isDestroyed()
          || request.frame !== window.webContents.mainFrame || request.frame?.url !== this.#options.entryUrl() || !source) callback({});
        else {
          if (live.audio) live.audio.frame = request.frame;
          callback({ video: source, ...(live.systemAudio && !this.#monitor ? { audio: "loopback" as const } : {}) });
        }
      }, () => callback({}));
    });
    partition.on("will-download", event => event.preventDefault());
    this.#partition = partition;
    return partition;
  }

  #mountPin(surface: CaptureSurface, bounds: Rectangle, owner: RegionCaptureNode | undefined) {
    const { window, image } = surface, contents = window.webContents, id = contents.id;
    const current = () => !this.#disposed && this.#surfaces.get(id) === surface && !window.isDestroyed()
      && !contents.isDestroyed() && contents.getURL() === this.#options.entryUrl();
    const canAsk = () => {
      const active = this.#options.node();
      return current() && !!owner && owner.owner === active?.owner && owner.documentOccurrence === active.documentOccurrence;
    };
    return new ScreenshotPin({
      window, bounds, current, canAsk, locale: this.#options.locale, closeAll: () => this.closePins(),
      publish: state => contents.send(REGION_CAPTURE_IPC.pinChanged, state),
      export: async command => {
        if (!current()) return false;
        if (command === "copy") { clipboard.writeImage(image); return true; }
        const file = captureImage(image), name = screenshotName();
        if (command === "ask") return !!owner && canAsk() && this.#options.deliver(owner, {
          id: randomUUID(), bytes: file.png, name, action: "ask", language: ""
        });
        const target = await dialog.showSaveDialog(window, { defaultPath: name, filters: [{ name: "PNG", extensions: ["png"] }] });
        if (!current() || target.canceled || !target.filePath) return false;
        await writeFile(target.filePath, file.png);
        return true;
      }
    });
  }

  async #sampleWindows() {
    if (!this.#options.windowLayout) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.#options.windowLayout(), new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 350);
      })]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }

  #open(mode: "screen" | "pin", image: NativeImage, bounds: Rectangle, display: Display | undefined, focus: boolean,
    snapshot: CaptureWindowSnapshot = { windows: [] }, pinOwner?: RegionCaptureNode): void {
    const url = this.#options.entryUrl();
    const window = new BrowserWindow({ ...bounds, title: "Joko", frame: false, show: false, skipTaskbar: true,
      hasShadow: mode === "pin", resizable: false, fullscreenable: false, movable: mode === "pin",
      transparent: mode === "pin" && process.platform === "linux",
      webPreferences: { preload: this.#options.preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, navigateOnDragDrop: false, spellcheck: false, backgroundThrottling: false, session: this.#capturePartition() }
    });
    const contents = window.webContents, contentsId = contents.id;
    const surface: CaptureSurface = { window, image, mode, ...(display === undefined ? {} : { display, snapshot }) };
    this.#surfaces.set(contentsId, surface);
    if (mode === "pin") {
      surface.pin = this.#mountPin(surface, bounds, pinOwner);
      window.once("unresponsive", () => { if (!window.isDestroyed()) window.destroy(); });
    }
    window.setAlwaysOnTop(true, mode === "screen" ? "screen-saver" : "floating");
    if (process.platform === "darwin" && mode === "screen") window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", event => event.preventDefault());
    contents.on("will-redirect", event => event.preventDefault());
    contents.on("will-attach-webview", event => event.preventDefault());
    contents.once("render-process-gone", () => { if (!window.isDestroyed()) window.destroy(); });
    window.once("closed", () => {
      if (this.#preview?.window === window) this.#closePreview();
      const removed = this.#surfaces.get(contentsId);
      this.#surfaces.delete(contentsId);
      removed?.pin?.dispose();
      if (removed?.mode === "screen") this.retireSelection();
    });
    window.once("ready-to-show", () => {
      if (window.isDestroyed() || mode === "screen" && this.#selected && this.#selected !== surface) return;
      if (focus) window.show();
      else window.showInactive();
    });
    void window.loadURL(url).catch(() => { if (!window.isDestroyed()) window.destroy(); });
  }
}

function screenshotName() {
  return `Screenshot ${new Date().toISOString().slice(0, 19).replaceAll(":", "-").replace("T", " ")}.png`;
}

export function regionCaptureControlBounds(selection: Rectangle, displays: readonly Rectangle[]): Rectangle | undefined {
  for (const area of displays) {
    const width = Math.min(460, area.width - 20), height = 71;
    if (width < 270 || area.height < height + 20) continue;
    const x = area.x + Math.round((area.width - width) / 2);
    for (const y of [area.y + 10, area.y + area.height - height - 10]) {
      if (x + width <= selection.x || x >= selection.x + selection.width || y + height <= selection.y || y >= selection.y + selection.height) {
        return { x, y, width, height };
      }
    }
  }
  return undefined;
}

export function validRegionRecording(bytes: Uint8Array, mode: "gif" | "video" | "mp4", size: { width: number; height: number }): boolean {
  if (bytes.byteLength < 16 || bytes.byteLength > REGION_RECORDING_MAX_BYTES) return false;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mode === "gif") {
    return ["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6)) && data.readUInt16LE(6) === size.width
      && data.readUInt16LE(8) === size.height && data.at(-1) === 0x3b;
  }
  if (mode === "mp4") return validCaptureMp4(data, size);
  return data.readUInt32BE(0) === 0x1a45dfa3 && data.subarray(4, 128).includes(Buffer.from("webm", "ascii"));
}

function thumbnailSize(displays: readonly Display[]) {
  const width = Math.max(...displays.map(display => Math.round(display.bounds.width * display.scaleFactor)));
  const height = Math.max(...displays.map(display => Math.round(display.bounds.height * display.scaleFactor)));
  const ratio = Math.min(1, 7680 / width, 7680 / height, Math.sqrt(MAX_IMAGE_PIXELS / (width * height)));
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

async function readSources(options: Parameters<typeof desktopCapturer.getSources>[0]): Promise<DesktopCapturerSource[]> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([desktopCapturer.getSources(options), new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Timed out waiting for desktop pixels.")), FREEZE_TIMEOUT);
    })]);
  } finally { if (timeout) clearTimeout(timeout); }
}

function captureImage(image: NativeImage): CaptureImage {
  const { width, height } = image.getSize(1);
  if (!(width > 0 && height > 0) || width * height > MAX_IMAGE_PIXELS) throw new Error("The capture image size is unsupported.");
  const png = new Uint8Array(image.toPNG({ scaleFactor: 1 }));
  if (!validRegionPngHeader(png, { width, height })) throw new Error("The capture image exceeds the supported PNG size.");
  return { png, width, height };
}
