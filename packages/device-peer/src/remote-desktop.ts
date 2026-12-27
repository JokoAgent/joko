import {
  isRemoteDesktopAttemptId,
  isRemoteDesktopIceCursor,
  parseRemoteDesktopIceCandidates,
  type RemoteDesktopIceRequest
} from "./remote-desktop-ice.js";
import type { RemoteDesktopClipboardContent, RemoteDesktopSystemAction } from "@joko/contracts";
import { parseRemoteDesktopHostIceServers, type RemoteDesktopHostIceServer } from "./remote-desktop-ice-config.js";

export const REMOTE_DESKTOP_PROTOCOL_VERSION = 1 as const;
export const REMOTE_DESKTOP_LEASE_MS = 12_000;
export const REMOTE_DESKTOP_HEARTBEAT_MS = 3_000;
export const REMOTE_DESKTOP_MAX_FRAME_BYTES = 180_000;
export const REMOTE_DESKTOP_MAX_FRAME_DIMENSION = 1_280;
export const REMOTE_DESKTOP_MAX_CURSOR_DIMENSION = 256;
export const REMOTE_DESKTOP_MAX_CURSOR_RASTER_DIMENSION = 512;
export const REMOTE_DESKTOP_MAX_CURSOR_PNG_BYTES = 48 * 1_024;
export const REMOTE_DESKTOP_MAX_DISPLAY_DIMENSION = 32_768;
export const REMOTE_DESKTOP_MAX_DISPLAYS = 32;
export const REMOTE_DESKTOP_MAX_DISPLAY_MODES = 256;
export const REMOTE_DESKTOP_FRAME_INTERVAL_MS = 250;
export const REMOTE_DESKTOP_MAX_CLIPBOARD_TEXT_CHARACTERS = 16_384;
export const REMOTE_DESKTOP_CLIPBOARD_CHUNK_CHARACTERS = 64 * 1_024;
export const REMOTE_DESKTOP_CLIPBOARD_MAX_CHARACTERS = 32 * 1_024 * 1_024;
export const REMOTE_DESKTOP_CLIPBOARD_TRANSFER_IDLE_MS = 60_000;

export type RemoteDesktopInput =
  | { readonly kind: "move"; readonly x: number; readonly y: number }
  | {
      readonly kind: "button";
      readonly button: 0 | 1 | 2;
      readonly down: boolean;
      readonly x: number;
      readonly y: number;
    }
  | { readonly kind: "scroll"; readonly dx: number; readonly dy: number }
  | { readonly kind: "key"; readonly code: RemoteDesktopKeyCode; readonly down: boolean }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "release" };

export const REMOTE_DESKTOP_KEY_CODES = Object.freeze([
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((key) => `Key${key}`),
  ..."0123456789".split("").map((key) => `Digit${key}`),
  ...Array.from({ length: 12 }, (_value, index) => `F${index + 1}`),
  "Enter", "Escape", "Tab", "Space", "Backspace", "Delete", "Insert", "Home", "End",
  "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft",
  "ControlLeft", "AltLeft", "MetaLeft", "Minus", "Equal", "BracketLeft", "BracketRight",
  "Backslash", "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash"
] as const);

export type RemoteDesktopKeyCode = (typeof REMOTE_DESKTOP_KEY_CODES)[number];
const REMOTE_DESKTOP_KEY_CODE_SET = new Set<string>(REMOTE_DESKTOP_KEY_CODES);

export type RemoteDesktopPlatform = "darwin" | "win32" | "linux";

/** Native viewer Fit may report adjusted Mac logical geometry. */
export function isRemoteDesktopViewerDisplayGeometry(
  platform: string,
  requestedWidth: number,
  requestedHeight: number,
  actualWidth: number,
  actualHeight: number
): boolean {
  if (![requestedWidth, requestedHeight].every(size => Number.isSafeInteger(size) && size >= 320 && size <= 2560)) return false;
  if (platform === "linux") return actualWidth === requestedWidth && actualHeight === requestedHeight;
  return platform === "darwin"
    && [actualWidth, actualHeight].every(size => Number.isSafeInteger(size) && size >= 1 && size <= 4096)
    && Math.abs(actualWidth * requestedHeight - actualHeight * requestedWidth) <= Math.max(requestedWidth, requestedHeight);
}
export type { RemoteDesktopSystemAction } from "@joko/contracts";
export type RemoteDesktopPermission = "screenRecording" | "accessibility";
export type RemoteDesktopPermissionStatus = "granted" | "missing" | "unknown" | "notRequired";

export interface RemoteDesktopPermissions {
  readonly screenRecording: RemoteDesktopPermissionStatus;
  readonly accessibility: RemoteDesktopPermissionStatus;
}

export interface RemoteDesktopDisplay {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

export interface RemoteDesktopDisplayMode {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly current: boolean;
  readonly native: boolean;
}

export interface RemoteDesktopCursor {
  readonly visible: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly hotX: number;
  readonly hotY: number;
  readonly png: string;
}

export interface RemoteDesktopCapabilities {
  readonly version: typeof REMOTE_DESKTOP_PROTOCOL_VERSION;
  readonly enabled: boolean;
  readonly canControl: boolean;
  readonly platform: RemoteDesktopPlatform;
  readonly displays: readonly RemoteDesktopDisplay[];
  readonly permissions: RemoteDesktopPermissions;
  readonly automaticReconnect: boolean;
  readonly connectionTakeover: boolean;
  readonly webrtcVideo: boolean;
  readonly trickleIce: boolean;
  readonly jpegFallback: boolean;
  readonly clipboardText: boolean;
  readonly clipboardContent: boolean;
  readonly videoSettings: boolean;
  readonly systemAudio: boolean;
  readonly backgroundViewing: boolean;
  readonly displayModes: boolean;
  readonly cursorOverlay: boolean;
  readonly hostMute: boolean;
  readonly lockOnExit: boolean;
  readonly hostIdle?: boolean;
  readonly privacyOnExit?: boolean;
  readonly clipboardSync: boolean;
  readonly clipboardInline: boolean;
  readonly privacyScreen: boolean;
  readonly nativeCredentials: boolean;
  readonly resolutionRestore: boolean;
  readonly viewerDisplay: boolean;
  readonly viewerDisplayRestore: boolean;
  readonly workspaceNavigation: boolean;
  readonly systemMenu: boolean;
  readonly channelRequests?: boolean;
  readonly autoControl?: boolean;
  readonly handoffWindow?: boolean;
}

export interface RemoteDesktopVideoSettings {
  readonly fps: 30 | 60;
  readonly quality: "auto" | "saver" | "hd";
  readonly audio: boolean;
}

export type RemoteDesktopHostCapabilities = Omit<
  RemoteDesktopCapabilities,
  | "automaticReconnect"
  | "connectionTakeover"
  | "webrtcVideo"
  | "trickleIce"
  | "jpegFallback"
>;

export interface RemoteDesktopLease {
  readonly lease: string;
  readonly display: RemoteDesktopDisplay;
  readonly controlling: boolean;
  readonly controlGeneration: number;
  readonly inputHandoffRequestId?: string;
  readonly window?: { readonly app: string; readonly title?: string };
}

/** Chosen by the trusted Source handoff, never by a viewer. */
export interface RemoteDesktopHandoffWindow {
  readonly requestId: string; readonly windowId: number; readonly pid: number;
  readonly displayId: string; readonly app: string; readonly title?: string;
  readonly width: number; readonly height: number;
}

/** Capture-adapter result. Dimensions are checked before pixels may leave the host. */
export interface RemoteDesktopJpegFrame {
  readonly jpeg: string;
  readonly width: number;
  readonly height: number;
  readonly cursor?: RemoteDesktopCursor | null;
}

export type RemoteDesktopRequest =
  | RemoteDesktopIceRequest
  | { readonly op: "capabilities" }
  | { readonly op: "permissions"; readonly action: "check" | "guide" }
  | { readonly op: "start"; readonly displayId: string; readonly resume?: boolean; readonly takeover?: boolean; readonly control?: boolean; readonly inputHandoffRequestId?: string }
  | { readonly op: "heartbeat"; readonly lease: string }
  | { readonly op: "stop"; readonly lease: string; readonly lockScreen?: false }
  | { readonly op: "stop"; readonly lease: string; readonly lockScreen: true; readonly controlGeneration: number;
      readonly allowPrivacyScreen?: true }
  | { readonly op: "frame"; readonly lease: string; readonly cursorOverlay: boolean }
  | { readonly op: "control"; readonly lease: string; readonly enabled: boolean }
  | { readonly op: "presentation"; readonly lease: string; readonly enabled: boolean }
  | { readonly op: "clipboardSync"; readonly lease: string; readonly controlGeneration: number; readonly enabled: boolean }
  | { readonly op: "clipboardVersion"; readonly lease: string; readonly controlGeneration: number; readonly syncGeneration: number }
  | { readonly op: "privacyScreen"; readonly lease: string; readonly controlGeneration: number; readonly enabled: boolean; readonly lockOnExit: boolean }
  | { readonly op: "systemAction"; readonly lease: string; readonly controlGeneration: number; readonly action: RemoteDesktopSystemAction }
  | {
      readonly op: "hostMute";
      readonly lease: string;
      readonly controlGeneration: number;
      readonly enabled: boolean;
    }
  | {
      readonly op: "input";
      readonly lease: string;
      readonly controlGeneration: number;
      readonly sequence: number;
      readonly events: readonly RemoteDesktopInput[];
    }
  | {
      readonly op: "offer";
      readonly lease: string;
      readonly sdp: string;
      readonly attemptId: string;
      readonly settings?: RemoteDesktopVideoSettings;
      readonly iceServers?: readonly RemoteDesktopHostIceServer[];
      readonly cursorOverlay: boolean;
    }
  | { readonly op: "displayModes"; readonly lease: string }
  | { readonly op: "viewerDisplay"; readonly lease: string; readonly controlGeneration: number; readonly width: number; readonly height: number; readonly control?: boolean }
  | { readonly op: "restoreViewerDisplay"; readonly lease: string; readonly controlGeneration: number; readonly control?: boolean }
  | {
      readonly op: "resolution";
      readonly lease: string;
      readonly controlGeneration: number;
      readonly modeId: string;
      readonly temporary: boolean;
      readonly control?: boolean;
    };

export function isRemoteDesktopPermission(value: unknown): value is RemoteDesktopPermission {
  return value === "screenRecording" || value === "accessibility";
}

export function remoteDesktopPermissionReady(status: RemoteDesktopPermissionStatus): boolean {
  return status === "granted" || status === "notRequired";
}

/** Sanitizes the trusted native permission adapter before it reaches a route. */
export function parseRemoteDesktopPermissions(value: unknown): RemoteDesktopPermissions {
  if (!isRecord(value)
    || !permissionStatus(value.screenRecording)
    || !permissionStatus(value.accessibility)) {
    throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  }
  return Object.freeze({
    screenRecording: value.screenRecording,
    accessibility: value.accessibility
  });
}

/** Keeps excluded or future host flags from becoming portable v1 capabilities. */
export function parseRemoteDesktopHostCapabilities(value: unknown): RemoteDesktopHostCapabilities {
  if (!isRecord(value)
    || value.version !== REMOTE_DESKTOP_PROTOCOL_VERSION
    || typeof value.enabled !== "boolean"
    || typeof value.canControl !== "boolean"
    || typeof value.clipboardText !== "boolean"
    || typeof value.clipboardContent !== "boolean"
    || typeof value.videoSettings !== "boolean"
    || typeof value.systemAudio !== "boolean"
    || typeof value.backgroundViewing !== "boolean"
    || typeof value.displayModes !== "boolean"
    || typeof value.cursorOverlay !== "boolean"
    || typeof value.hostMute !== "boolean"
    || typeof value.lockOnExit !== "boolean"
    || (value.hostIdle !== undefined && typeof value.hostIdle !== "boolean")
    || (value.privacyOnExit !== undefined && typeof value.privacyOnExit !== "boolean")
    || (value.hostIdle && !value.lockOnExit) || (value.privacyOnExit && !value.hostIdle)
    || typeof value.clipboardSync !== "boolean"
    || typeof value.clipboardInline !== "boolean"
    || typeof value.privacyScreen !== "boolean"
    || typeof value.nativeCredentials !== "boolean"
    || typeof value.resolutionRestore !== "boolean"
    || typeof value.viewerDisplay !== "boolean"
    || typeof value.viewerDisplayRestore !== "boolean"
    || typeof value.workspaceNavigation !== "boolean"
    || typeof value.systemMenu !== "boolean"
    || (value.channelRequests !== undefined && typeof value.channelRequests !== "boolean")
    || (value.autoControl !== undefined && typeof value.autoControl !== "boolean")
    || (value.handoffWindow !== undefined && typeof value.handoffWindow !== "boolean")
    || (value.platform !== "darwin" && value.platform !== "win32" && value.platform !== "linux")
    || !Array.isArray(value.displays)
    || value.displays.length > REMOTE_DESKTOP_MAX_DISPLAYS
    || (value.enabled && value.displays.length === 0)
    || value.permissions === undefined) {
    throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  }
  if (value.platform === "win32" && value.displayModes) {
    throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  }
  if (value.platform === "win32" && value.lockOnExit) throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  if (value.handoffWindow === true && value.platform !== "darwin") throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  if (value.clipboardInline && !value.clipboardSync) throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  if (value.platform !== "darwin" && value.platform !== "linux" && value.nativeCredentials) throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  if (value.resolutionRestore && (value.platform === "win32" || !value.displayModes)) {
    throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  }
  if ((value.platform === "win32" && (value.viewerDisplay || value.viewerDisplayRestore))
    || (value.viewerDisplayRestore && !value.viewerDisplay)) throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  if ((value.platform !== "linux" && (value.workspaceNavigation || value.systemMenu))
    || ((value.workspaceNavigation || value.systemMenu) && !value.canControl)
    || (value.systemMenu && !value.workspaceNavigation)) throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  const displays = value.displays.map(parseRemoteDesktopDisplay);
  if (new Set(displays.map((display) => display.id)).size !== displays.length) {
    throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  }
  return Object.freeze({
    version: REMOTE_DESKTOP_PROTOCOL_VERSION,
    enabled: value.enabled,
    canControl: value.canControl,
    clipboardText: value.clipboardText,
    clipboardContent: value.clipboardContent,
    videoSettings: value.videoSettings,
    systemAudio: value.systemAudio,
    backgroundViewing: value.backgroundViewing,
    displayModes: value.displayModes,
    cursorOverlay: value.cursorOverlay,
    hostMute: value.hostMute,
    lockOnExit: value.lockOnExit,
    ...(value.hostIdle && { hostIdle: true }),
    ...(value.privacyOnExit && { privacyOnExit: true }),
    clipboardSync: value.clipboardSync,
    clipboardInline: value.clipboardInline,
    privacyScreen: value.privacyScreen,
    nativeCredentials: value.nativeCredentials,
    resolutionRestore: value.resolutionRestore,
    viewerDisplay: value.viewerDisplay,
    viewerDisplayRestore: value.viewerDisplayRestore,
    workspaceNavigation: value.workspaceNavigation,
    systemMenu: value.systemMenu,
    ...(value.channelRequests === undefined ? {} : { channelRequests: value.channelRequests === true }),
    ...(value.autoControl === undefined ? {} : { autoControl: value.autoControl === true }),
    ...(value.handoffWindow === undefined ? {} : { handoffWindow: value.handoffWindow === true }),
    platform: value.platform,
    displays: Object.freeze(displays),
    permissions: parseRemoteDesktopPermissions(value.permissions)
  });
}

export function isRemoteDesktopInput(value: unknown): value is RemoteDesktopInput {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "release":
      return hasExactKeys(value, ["kind"]);
    case "move":
      return hasExactKeys(value, ["kind", "x", "y"]) && unit(value.x) && unit(value.y);
    case "button":
      return hasExactKeys(value, ["kind", "button", "down", "x", "y"])
        && unit(value.x)
        && unit(value.y)
        && (value.button === 0 || value.button === 1 || value.button === 2)
        && typeof value.down === "boolean";
    case "scroll":
      return hasExactKeys(value, ["kind", "dx", "dy"]) && delta(value.dx) && delta(value.dy);
    case "key":
      return hasExactKeys(value, ["kind", "code", "down"])
        && typeof value.code === "string"
        && REMOTE_DESKTOP_KEY_CODE_SET.has(value.code)
        && typeof value.down === "boolean";
    case "text":
      return hasExactKeys(value, ["kind", "text"])
        && typeof value.text === "string"
        && value.text.length <= 4_096;
    default:
      return false;
  }
}

export function parseRemoteDesktopRequest(value: unknown): RemoteDesktopRequest {
  if (!isRecord(value) || typeof value.op !== "string") throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
  switch (value.op) {
    case "capabilities":
      requireExactKeys(value, ["op"]);
      return Object.freeze({ op: "capabilities" });
    case "permissions":
      requireExactKeys(value, ["op", "action"]);
      if (value.action !== "check" && value.action !== "guide") throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      return Object.freeze({ op: "permissions", action: value.action });
    case "start": {
      requireExactKeys(value, ["op", "displayId"], ["resume", "takeover", "control", "inputHandoffRequestId"]);
      if (!boundedIdentifier(value.displayId)
        || (value.resume !== undefined && typeof value.resume !== "boolean")
        || (value.takeover !== undefined && typeof value.takeover !== "boolean")
        || (value.control !== undefined && typeof value.control !== "boolean")
        || (value.inputHandoffRequestId !== undefined && (typeof value.inputHandoffRequestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value.inputHandoffRequestId)))
        || (value.resume === true && value.takeover === true)) {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({
        op: "start",
        displayId: value.displayId,
        ...(value.resume === true ? { resume: true } : {}),
        ...(value.takeover === true ? { takeover: true } : {}),
        ...(value.control === true ? { control: true } : {}),
        ...(typeof value.inputHandoffRequestId === "string" ? { inputHandoffRequestId: value.inputHandoffRequestId } : {})
      });
    }
    default:
      break;
  }
  if (!boundedIdentifier(value.lease)) throw new Error("INVALID_REMOTE_DESKTOP_LEASE");
  const lease = value.lease;
  switch (value.op) {
    case "systemAction": {
      requireExactKeys(value, ["op", "lease", "controlGeneration", "action"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || !isRemoteDesktopSystemAction(value.action)) throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      return Object.freeze({ op: value.op, lease, controlGeneration: value.controlGeneration as number,
        action: value.action });
    }
    case "privacyScreen": {
      requireExactKeys(value, ["op", "lease", "controlGeneration", "enabled", "lockOnExit"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || typeof value.enabled !== "boolean" || typeof value.lockOnExit !== "boolean") throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      return Object.freeze({ op: value.op, lease, controlGeneration: value.controlGeneration as number,
        enabled: value.enabled, lockOnExit: value.lockOnExit });
    }
    case "clipboardSync":
    case "clipboardVersion": {
      requireExactKeys(value, ["op", "lease", "controlGeneration", value.op === "clipboardSync" ? "enabled" : "syncGeneration"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || (value.op === "clipboardSync" ? typeof value.enabled !== "boolean"
          : !Number.isSafeInteger(value.syncGeneration) || (value.syncGeneration as number) < 1)) {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return value.op === "clipboardSync"
        ? Object.freeze({ op: value.op, lease, controlGeneration: value.controlGeneration as number, enabled: value.enabled as boolean })
        : Object.freeze({ op: value.op, lease, controlGeneration: value.controlGeneration as number, syncGeneration: value.syncGeneration as number });
    }
    case "heartbeat":
      requireExactKeys(value, ["op", "lease"]);
      return Object.freeze({ op: value.op, lease });
    case "stop":
      if (value.lockScreen === true) {
        requireExactKeys(value, ["op", "lease", "lockScreen", "controlGeneration"], ["allowPrivacyScreen"]);
        if (value.allowPrivacyScreen !== undefined && value.allowPrivacyScreen !== true) throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
        if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1) {
          throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
        }
        return Object.freeze({ op: "stop", lease, lockScreen: true, controlGeneration: value.controlGeneration as number,
          ...(value.allowPrivacyScreen && { allowPrivacyScreen: true as const }) });
      }
      requireExactKeys(value, ["op", "lease"], ["lockScreen"]);
      if (value.lockScreen !== undefined && value.lockScreen !== false) throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      return Object.freeze({ op: "stop", lease });
    case "frame":
      requireExactKeys(value, ["op", "lease", "cursorOverlay"]);
      if (typeof value.cursorOverlay !== "boolean") {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({
        op: "frame",
        lease,
        cursorOverlay: value.cursorOverlay
      });
    case "displayModes":
      requireExactKeys(value, ["op", "lease"]);
      return Object.freeze({ op: "displayModes", lease });
    case "viewerDisplay":
      requireExactKeys(value, ["op", "lease", "controlGeneration", "width", "height"], ["control"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || !Number.isSafeInteger(value.width) || (value.width as number) < 320 || (value.width as number) > 2560
        || !Number.isSafeInteger(value.height) || (value.height as number) < 320 || (value.height as number) > 2560
        || value.control !== undefined && typeof value.control !== "boolean") {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({ op: "viewerDisplay", lease, controlGeneration: value.controlGeneration as number,
        width: value.width as number, height: value.height as number, ...(value.control === true ? { control: true } : {}) });
    case "restoreViewerDisplay":
      requireExactKeys(value, ["op", "lease", "controlGeneration"], ["control"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || value.control !== undefined && typeof value.control !== "boolean") {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({ op: "restoreViewerDisplay", lease, controlGeneration: value.controlGeneration as number,
        ...(value.control === true ? { control: true } : {}) });
    case "resolution":
      requireExactKeys(value, ["op", "lease", "controlGeneration", "modeId", "temporary"], ["control"]);
      if (!Number.isSafeInteger(value.controlGeneration)
        || (value.controlGeneration as number) < 1
        || typeof value.modeId !== "string"
        || !/^[0-9]{1,10}$/u.test(value.modeId) || typeof value.temporary !== "boolean"
        || value.control !== undefined && typeof value.control !== "boolean") {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({
        op: "resolution",
        lease,
        controlGeneration: value.controlGeneration as number,
        modeId: value.modeId,
        temporary: value.temporary,
        ...(value.control === true ? { control: true } : {})
      });
    case "control":
    case "presentation":
      requireExactKeys(value, ["op", "lease", "enabled"]);
      if (typeof value.enabled !== "boolean") throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      return Object.freeze({ op: value.op, lease, enabled: value.enabled });
    case "hostMute":
      requireExactKeys(value, ["op", "lease", "controlGeneration", "enabled"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || typeof value.enabled !== "boolean") throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      return Object.freeze({ op: "hostMute", lease, controlGeneration: value.controlGeneration as number,
        enabled: value.enabled });
    case "input": {
      requireExactKeys(value, ["op", "lease", "controlGeneration", "sequence", "events"]);
      if (!Number.isSafeInteger(value.controlGeneration) || (value.controlGeneration as number) < 1
        || !Number.isSafeInteger(value.sequence)
        || (value.sequence as number) < 1
        || !Array.isArray(value.events)
        || value.events.length < 1
        || value.events.length > 64
        || !value.events.every(isRemoteDesktopInput)
        || JSON.stringify(value.events).length > 16_384) {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({
        op: "input",
        lease,
        controlGeneration: value.controlGeneration as number,
        sequence: value.sequence as number,
        events: Object.freeze(value.events.map((event) => Object.freeze({ ...event })))
      });
    }
    case "offer":
      requireExactKeys(value, ["op", "lease", "sdp", "attemptId", "cursorOverlay"], ["settings", "iceServers"]);
      if (typeof value.sdp !== "string"
        || value.sdp.length < 1
        || value.sdp.length > 64_000
        || !isRemoteDesktopAttemptId(value.attemptId)
        || typeof value.cursorOverlay !== "boolean") {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({
        op: "offer",
        lease,
        sdp: value.sdp,
        attemptId: value.attemptId,
        cursorOverlay: value.cursorOverlay,
        ...(value.iceServers === undefined ? {} : { iceServers: parseRemoteDesktopHostIceServers(value.iceServers) }),
        ...(value.settings === undefined
          ? {}
          : { settings: parseRemoteDesktopVideoSettings(value.settings) })
      });
    case "ice":
      requireExactKeys(value, ["op", "lease", "attemptId", "candidates", "after"]);
      if (!isRemoteDesktopAttemptId(value.attemptId) || !isRemoteDesktopIceCursor(value.after)) {
        throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
      }
      return Object.freeze({
        op: "ice",
        lease,
        attemptId: value.attemptId,
        candidates: parseRemoteDesktopIceCandidates(value.candidates),
        after: value.after
      });
    default:
      throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
  }
}

export function isRemoteDesktopSystemAction(value: unknown): value is RemoteDesktopSystemAction {
  return value === "workspaceLeft" || value === "workspaceRight" || value === "systemMenu";
}

export function parseRemoteDesktopVideoSettings(value: unknown): RemoteDesktopVideoSettings {
  if (!isRecord(value)
    || !hasExactKeys(value, ["fps", "quality", "audio"])
    || (value.fps !== 30 && value.fps !== 60)
    || (value.quality !== "auto" && value.quality !== "saver" && value.quality !== "hd")
    || typeof value.audio !== "boolean") {
    throw new Error("INVALID_REMOTE_DESKTOP_VIDEO_SETTINGS");
  }
  return Object.freeze({
    fps: value.fps,
    quality: value.quality,
    audio: value.audio
  });
}

export function isBoundedRemoteDesktopJpegFrame(value: unknown): value is RemoteDesktopJpegFrame {
  if (!isRecord(value)
    || !hasExactKeys(value, ["jpeg", "width", "height"], ["cursor"])
    || typeof value.jpeg !== "string"
    || !Number.isSafeInteger(value.width)
    || !Number.isSafeInteger(value.height)
    || (value.width as number) < 1
    || (value.height as number) < 1
    || (value.width as number) > REMOTE_DESKTOP_MAX_FRAME_DIMENSION
    || (value.height as number) > REMOTE_DESKTOP_MAX_FRAME_DIMENSION
    || (value.cursor !== undefined && value.cursor !== null && !isRemoteDesktopCursor(value.cursor))) {
    return false;
  }
  return remoteDesktopBase64Bytes(value.jpeg) <= REMOTE_DESKTOP_MAX_FRAME_BYTES;
}

export function isRemoteDesktopCursor(value: unknown): value is RemoteDesktopCursor {
  if (!isRecord(value)
    || !hasExactKeys(value, ["visible", "x", "y", "width", "height", "hotX", "hotY", "png"])
    || typeof value.visible !== "boolean"
    || !unit(value.x)
    || !unit(value.y)
    || typeof value.width !== "number"
    || !Number.isFinite(value.width)
    || value.width <= 0
    || value.width > REMOTE_DESKTOP_MAX_CURSOR_DIMENSION
    || typeof value.height !== "number"
    || !Number.isFinite(value.height)
    || value.height <= 0
    || value.height > REMOTE_DESKTOP_MAX_CURSOR_DIMENSION
    || typeof value.hotX !== "number"
    || !Number.isFinite(value.hotX)
    || value.hotX < 0
    || value.hotX > value.width
    || typeof value.hotY !== "number"
    || !Number.isFinite(value.hotY)
    || value.hotY < 0
    || value.hotY > value.height
    || typeof value.png !== "string") {
    return false;
  }
  return remoteDesktopPngBase64Bytes(value.png) <= REMOTE_DESKTOP_MAX_CURSOR_PNG_BYTES;
}

/** Bounds the native raster carried by a portable cursor before decode/render. */
export function isBoundedRemoteDesktopCursorPng(value: Uint8Array): boolean {
  if (value.byteLength < 33 || value.byteLength > REMOTE_DESKTOP_MAX_CURSOR_PNG_BYTES
    || value[0] !== 0x89 || value[1] !== 0x50 || value[2] !== 0x4e || value[3] !== 0x47
    || value[4] !== 0x0d || value[5] !== 0x0a || value[6] !== 0x1a || value[7] !== 0x0a
    || value[8] !== 0 || value[9] !== 0 || value[10] !== 0 || value[11] !== 13
    || value[12] !== 0x49 || value[13] !== 0x48 || value[14] !== 0x44 || value[15] !== 0x52) {
    return false;
  }
  const width = readUint32Be(value, 16);
  const height = readUint32Be(value, 20);
  return width >= 1 && width <= REMOTE_DESKTOP_MAX_CURSOR_RASTER_DIMENSION
    && height >= 1 && height <= REMOTE_DESKTOP_MAX_CURSOR_RASTER_DIMENSION;
}

export function parseRemoteDesktopDisplayModes(value: unknown): readonly RemoteDesktopDisplayMode[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > REMOTE_DESKTOP_MAX_DISPLAY_MODES) {
    throw new Error("INVALID_REMOTE_DESKTOP_DISPLAY_MODES");
  }
  const modes = value.map(parseRemoteDesktopDisplayMode);
  if (new Set(modes.map((mode) => mode.id)).size !== modes.length
    || modes.filter((mode) => mode.current).length !== 1) {
    throw new Error("INVALID_REMOTE_DESKTOP_DISPLAY_MODES");
  }
  return Object.freeze(modes);
}

/**
 * Parses the single portable rich-clipboard item used by the explicit Remote
 * Desktop transfer. Paths and application-private formats are deliberately
 * not representable; an HTTP(S) URL is content and is never fetched here.
 */
export function parseRemoteDesktopClipboardContentJson(json: string): RemoteDesktopClipboardContent {
  if (json.length < 1 || json.length > REMOTE_DESKTOP_CLIPBOARD_MAX_CHARACTERS) {
    throw new Error("REMOTE_DESKTOP_CLIPBOARD_TOO_LARGE");
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("REMOTE_DESKTOP_CLIPBOARD_UNSUPPORTED");
  }
  if (!isRecord(value) || Object.keys(value).length < 1) {
    throw new Error("REMOTE_DESKTOP_CLIPBOARD_UNSUPPORTED");
  }
  const allowed = new Set(["text", "html", "rtf", "url", "png"]);
  for (const [key, entry] of Object.entries(value)) {
    if (!allowed.has(key) || typeof entry !== "string" || entry.length < 1) {
      throw new Error("REMOTE_DESKTOP_CLIPBOARD_UNSUPPORTED");
    }
  }
  if (value.url !== undefined && !/^https?:\/\//iu.test(value.url as string)) {
    throw new Error("REMOTE_DESKTOP_CLIPBOARD_UNSUPPORTED");
  }
  if (value.png !== undefined && (!/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u.test(value.png as string)
    || (value.png as string).length % 4 !== 0)) {
    throw new Error("REMOTE_DESKTOP_CLIPBOARD_UNSUPPORTED");
  }
  return Object.freeze({
    $typeName: "joko.v1.RemoteDesktopClipboardContent",
    ...(value.text === undefined ? {} : { text: value.text as string }),
    ...(value.html === undefined ? {} : { html: value.html as string }),
    ...(value.rtf === undefined ? {} : { rtf: value.rtf as string }),
    ...(value.url === undefined ? {} : { url: value.url as string }),
    ...(value.png === undefined ? {} : { png: value.png as string })
  });
}

/** Serializes only the five portable fields, never protobuf runtime metadata. */
export function stringifyRemoteDesktopClipboardContent(value: RemoteDesktopClipboardContent): string {
  const json = JSON.stringify({
    ...(value.text === undefined ? {} : { text: value.text }),
    ...(value.html === undefined ? {} : { html: value.html }),
    ...(value.rtf === undefined ? {} : { rtf: value.rtf }),
    ...(value.url === undefined ? {} : { url: value.url }),
    ...(value.png === undefined ? {} : { png: value.png })
  });
  parseRemoteDesktopClipboardContentJson(json);
  return json;
}

export function parseRemoteDesktopDisplay(value: unknown): RemoteDesktopDisplay {
  if (!isRecord(value)
    || !boundedIdentifier(value.id)
    || typeof value.name !== "string"
    || value.name.length < 1
    || value.name.length > 256
    || !Number.isSafeInteger(value.width)
    || !Number.isSafeInteger(value.height)
    || (value.width as number) < 1
    || (value.height as number) < 1
    || (value.width as number) > REMOTE_DESKTOP_MAX_DISPLAY_DIMENSION
    || (value.height as number) > REMOTE_DESKTOP_MAX_DISPLAY_DIMENSION) {
    throw new Error("INVALID_REMOTE_DESKTOP_CAPABILITIES");
  }
  return Object.freeze({
    id: value.id,
    name: value.name,
    width: value.width as number,
    height: value.height as number
  });
}

function parseRemoteDesktopDisplayMode(value: unknown): RemoteDesktopDisplayMode {
  if (!isRecord(value)
    || !hasExactKeys(value, ["id", "width", "height", "current", "native"])
    || typeof value.id !== "string"
    || !/^[0-9]{1,10}$/u.test(value.id)
    || !Number.isSafeInteger(value.width)
    || !Number.isSafeInteger(value.height)
    || (value.width as number) < 1
    || (value.height as number) < 1
    || (value.width as number) > REMOTE_DESKTOP_MAX_DISPLAY_DIMENSION
    || (value.height as number) > REMOTE_DESKTOP_MAX_DISPLAY_DIMENSION
    || typeof value.current !== "boolean"
    || typeof value.native !== "boolean") {
    throw new Error("INVALID_REMOTE_DESKTOP_DISPLAY_MODES");
  }
  return Object.freeze({
    id: value.id,
    width: value.width as number,
    height: value.height as number,
    current: value.current,
    native: value.native
  });
}

function permissionStatus(value: unknown): value is RemoteDesktopPermissionStatus {
  return value === "granted"
    || value === "missing"
    || value === "unknown"
    || value === "notRequired";
}

function remoteDesktopBase64Bytes(value: string): number {
  if (value.length === 0
    || value.length > Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4
    || value.length % 4 === 1
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
    return Number.POSITIVE_INFINITY;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

function remoteDesktopPngBase64Bytes(value: string): number {
  const length = base64Bytes(value, REMOTE_DESKTOP_MAX_CURSOR_PNG_BYTES);
  if (!Number.isFinite(length)) return Number.POSITIVE_INFINITY;
  const decoded = Buffer.from(value, "base64");
  return decoded.byteLength === length && isBoundedRemoteDesktopCursorPng(decoded)
    ? length
    : Number.POSITIVE_INFINITY;
}

function base64Bytes(value: string, maximum: number): number {
  if (value.length === 0
    || value.length > Math.ceil(maximum / 3) * 4
    || value.length % 4 === 1
    || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
    return Number.POSITIVE_INFINITY;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

function readUint32Be(value: Uint8Array, offset: number): number {
  return ((value[offset]! * 0x1000000)
    + (value[offset + 1]! << 16)
    + (value[offset + 2]! << 8)
    + value[offset + 3]!) >>> 0;
}

function unit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function delta(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 2_000;
}

function boundedIdentifier(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 128
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  optional: readonly string[] = []
): boolean {
  const actual = Object.keys(value).sort();
  const allowed = new Set([...keys, ...optional]);
  return keys.every((key) => actual.includes(key)) && actual.every((key) => allowed.has(key));
}

function requireExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): void {
  const actual = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !(key in value)) || actual.some((key) => !allowed.has(key))) {
    throw new Error("INVALID_REMOTE_DESKTOP_REQUEST");
  }
}
