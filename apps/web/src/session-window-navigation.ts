import { sessionRouteHash } from "./controller.js";

const MAXIMUM_SESSION_ID_CHARACTERS = 256;

export interface SessionWindowMessageAnchor {
  readonly messageEventId?: string;
  readonly messageId?: string;
}

export interface SidebarClickModifiers {
  readonly shiftKey?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly button?: number;
}

export type SidebarModifierPlatform = "darwin" | "other";

export function validSessionWindowId(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= MAXIMUM_SESSION_ID_CHARACTERS
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validateSessionWindowAnchor(anchor?: SessionWindowMessageAnchor): void {
  if (anchor?.messageEventId !== undefined && !validSessionWindowId(anchor.messageEventId)) {
    throw new TypeError("Message event identity is invalid.");
  }
  if (anchor?.messageId !== undefined && !validSessionWindowId(anchor.messageId)) {
    throw new TypeError("Message identity is invalid.");
  }
}

/** Preserve only the current trusted app entry and a bounded task hash. */
export function sessionTaskLink(
  locationValue: Pick<Location, "href">,
  sessionId: string,
  profileId?: string,
  anchor?: SessionWindowMessageAnchor
): string {
  if (!validSessionWindowId(sessionId)) throw new TypeError("Task identity is invalid.");
  if (profileId !== undefined && !validSessionWindowId(profileId)) throw new TypeError("Machine identity is invalid.");
  validateSessionWindowAnchor(anchor);
  const url = new URL(locationValue.href);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = sessionRouteHash({
    kind: "session",
    sessionId,
    ...(profileId === undefined ? {} : { profileId }),
    ...(anchor?.messageEventId === undefined ? {} : { messageEventId: anchor.messageEventId }),
    ...(anchor?.messageId === undefined ? {} : { messageId: anchor.messageId })
  });
  return url.href;
}

/** Build the public Desktop handoff form without exposing the privileged app-resource origin. */
export function desktopSessionTaskLink(
  sessionId: string,
  profileId?: string,
  anchor?: SessionWindowMessageAnchor
): string {
  if (!validSessionWindowId(sessionId)) throw new TypeError("Task identity is invalid.");
  if (profileId !== undefined && !validSessionWindowId(profileId)) throw new TypeError("Machine identity is invalid.");
  validateSessionWindowAnchor(anchor);
  const query = new URLSearchParams();
  if (anchor?.messageEventId !== undefined) query.set("event", anchor.messageEventId);
  if (anchor?.messageId !== undefined) query.set("message", anchor.messageId);
  if (profileId !== undefined) query.set("profile", profileId);
  return `joko://task/${encodeURIComponent(sessionId)}${query.size === 0 ? "" : `?${query.toString()}`}`;
}

export function isSessionApplicationWindow(locationValue: Pick<Location, "search">): boolean {
  const query = new URLSearchParams(locationValue.search);
  return [...query.keys()].sort().join(",") === "bootSession,sessionWindow" &&
    query.get("sessionWindow") === "1" && validSessionWindowId(query.get("bootSession"));
}

export function openSessionWindowFallback(
  locationValue: Pick<Location, "href">,
  sessionId: string,
  profileId?: string,
  anchor?: SessionWindowMessageAnchor
): Window | null {
  return window.open(sessionTaskLink(locationValue, sessionId, profileId, anchor), "_blank", "noopener,noreferrer");
}

export function resolveSidebarPlatform(platform?: string): SidebarModifierPlatform {
  const value = platform
    ?? (typeof window !== "undefined" ? window.jokoDesktop?.platform : undefined)
    ?? (typeof navigator !== "undefined" && /Mac|iPhone|iPad/iu.test(navigator.platform) ? "darwin" : "other");
  return value === "darwin" || /^mac/iu.test(value) ? "darwin" : "other";
}

export function isSidebarPrimaryModifier(
  event: Pick<SidebarClickModifiers, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  platform?: string
): boolean {
  if (event.shiftKey || event.altKey) return false;
  return resolveSidebarPlatform(platform) === "darwin"
    ? Boolean(event.metaKey) && !event.ctrlKey
    : Boolean(event.ctrlKey) && !event.metaKey;
}

export function isSidebarNewWindowActivation(
  event: SidebarClickModifiers,
  platform?: string
): boolean {
  if (event.button === 1) return true;
  if (event.button !== undefined && event.button !== 0) return false;
  return isSidebarPrimaryModifier(event, platform);
}

export function preventMiddleClickAutoscroll(
  event: { readonly button: number; preventDefault(): void }
): void {
  if (event.button === 1) event.preventDefault();
}

export function sidebarNewWindowShortcutLabel(
  platform?: string,
  t?: (key: "session.openNewWindowShortcutMac" | "session.openNewWindowShortcutOther") => string
): string {
  const isMac = resolveSidebarPlatform(platform) === "darwin";
  if (t !== undefined) {
    const key = isMac ? "session.openNewWindowShortcutMac" : "session.openNewWindowShortcutOther";
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return isMac ? "⌘+click" : "Ctrl+click";
}
