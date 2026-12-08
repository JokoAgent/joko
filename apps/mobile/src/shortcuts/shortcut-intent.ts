import type {
  ShortcutBackgroundRequest,
  ShortcutDestination,
  ShortcutForegroundAction,
  ShortcutStagedAttachment,
} from "./native";

export const SHORTCUT_ALLOWED_DESTINATIONS: ReadonlySet<ShortcutDestination> = new Set([
  "pending-tasks",
  "new-task",
  "remote-desktop",
  "usage",
  "automations",
  "home",
]);

const MAX_URL_LENGTH = 6_144;
const MAX_ID_LENGTH = 160;
const MAX_LABEL_LENGTH = 160;
const MAX_TEXT_LENGTH = 4_000;
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

export function normalizeShortcutDestination(value: unknown): ShortcutDestination {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return SHORTCUT_ALLOWED_DESTINATIONS.has(normalized as ShortcutDestination)
    ? (normalized as ShortcutDestination)
    : "pending-tasks";
}

export function isJokoShortcutUrl(value: unknown): value is string {
  return typeof value === "string" && /^joko:\/\/shortcut(?:\/|\?|$)/iu.test(value.trim());
}

/**
 * Parse a `joko://shortcut/<route>?...` deep link emitted by Android Launcher Shortcuts,
 * pinned shortcuts, or Quick Settings Tiles into a validated foreground shortcut action.
 * Never accepts `joko://app` or unvalidated schemes.
 */
export function parseShortcutDeepLink(value: unknown): ShortcutForegroundAction | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_URL_LENGTH
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  let url: URL;
  try { url = new URL(value); }
  catch { return undefined; }
  if (url.protocol !== "joko:" || url.hostname.toLowerCase() !== "shortcut"
    || url.username !== "" || url.password !== "" || url.port !== "" || url.hash !== "") {
    return undefined;
  }

  const route = url.pathname.replace(/^\/+|\/+$/gu, "").toLowerCase();
  const nonce = boundedString(url.searchParams.get("nonce"), MAX_ID_LENGTH) ?? `${route}:${Date.now()}`;
  const profileId = boundedString(url.searchParams.get("profileId"), MAX_ID_LENGTH);
  const nodeName = boundedString(url.searchParams.get("nodeName"), MAX_LABEL_LENGTH);
  const partnerId = boundedString(url.searchParams.get("partnerId"), MAX_ID_LENGTH);
  const initialText = boundedString(url.searchParams.get("initialText"), MAX_TEXT_LENGTH);

  switch (route) {
    case "voice-new-task":
      return Object.freeze({
        id: nonce,
        kind: "voice_new_task",
        ...(profileId && profileId !== "auto" ? { profileId } : {}),
        ...(nodeName ? { nodeName } : {}),
        ...(initialText ? { initialText } : {}),
      });
    case "voice-call":
      return Object.freeze({
        id: nonce,
        kind: "voice_call",
        ...(partnerId && partnerId !== "default" ? { partnerId } : {}),
      });
    case "new-task":
      return Object.freeze({
        id: nonce,
        kind: "new_task",
        ...(profileId && profileId !== "auto" ? { profileId } : {}),
        ...(nodeName ? { nodeName } : {}),
        ...(initialText ? { initialText } : {}),
      });
    case "open":
      return Object.freeze({
        id: nonce,
        kind: "open_destination",
        destination: normalizeShortcutDestination(url.searchParams.get("destination")),
        ...(profileId && profileId !== "auto" ? { profileId } : {}),
        ...(nodeName ? { nodeName } : {}),
      });
    default:
      return undefined;
  }
}

export function normalizeForegroundActionPayload(raw: Record<string, unknown>): ShortcutForegroundAction | undefined {
  const kind = raw.kind;
  if (kind !== "voice_new_task" && kind !== "voice_call" && kind !== "new_task"
    && kind !== "open_destination" && kind !== "open_session") {
    return undefined;
  }
  const id = boundedString(raw.id, MAX_ID_LENGTH) ?? `${kind}:${Date.now()}`;
  const createdAtMs = typeof raw.createdAtMs === "number" && Number.isFinite(raw.createdAtMs)
    ? raw.createdAtMs : undefined;
  const profileId = boundedString(raw.profileId, MAX_ID_LENGTH);
  const nodeName = boundedString(raw.nodeName, MAX_LABEL_LENGTH);
  const partnerId = boundedString(raw.partnerId, MAX_ID_LENGTH);
  const partnerName = boundedString(raw.partnerName, MAX_LABEL_LENGTH);
  const initialText = boundedString(raw.initialText, MAX_TEXT_LENGTH);
  const sessionId = boundedString(raw.sessionId, MAX_ID_LENGTH);

  return Object.freeze({
    id,
    kind,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(profileId && profileId !== "auto" ? { profileId } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(partnerId && partnerId !== "default" ? { partnerId } : {}),
    ...(partnerName ? { partnerName } : {}),
    ...(kind === "open_destination" ? { destination: normalizeShortcutDestination(raw.destination) } : {}),
    ...(initialText ? { initialText } : {}),
    ...(sessionId ? { sessionId } : {}),
  });
}

function normalizeAttachments(raw: unknown): readonly ShortcutStagedAttachment[] {
  if (!Array.isArray(raw)) return [];
  const items: ShortcutStagedAttachment[] = [];
  for (const entry of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const uri = boundedString(record.uri, 2_048);
    const name = boundedString(record.name, 160);
    const mimeType = boundedString(record.mimeType, 160) ?? "application/octet-stream";
    const size = typeof record.size === "number" && Number.isFinite(record.size) ? Math.floor(record.size) : 0;
    const kind = record.kind === "image" ? "image" : "file";
    if (!uri || !name || size < 1 || size > MAX_ATTACHMENT_BYTES) continue;
    items.push(Object.freeze({ uri, name, mimeType, size, kind }));
  }
  return Object.freeze(items);
}

export function normalizeBackgroundRequestPayload(raw: Record<string, unknown>): ShortcutBackgroundRequest | undefined {
  const kind = raw.kind;
  if (kind !== "send_task" && kind !== "message_partner"
    && kind !== "get_task_status" && kind !== "get_quota_summary") {
    return undefined;
  }
  const id = boundedString(raw.id, MAX_ID_LENGTH);
  if (!id) return undefined;
  const createdAtMs = typeof raw.createdAtMs === "number" && Number.isFinite(raw.createdAtMs)
    ? raw.createdAtMs : undefined;
  const prompt = boundedString(raw.prompt, MAX_TEXT_LENGTH);
  const message = boundedString(raw.message, MAX_TEXT_LENGTH);
  const profileId = boundedString(raw.profileId, MAX_ID_LENGTH);
  const partnerId = boundedString(raw.partnerId, MAX_ID_LENGTH);
  const attachments = normalizeAttachments(raw.attachments);

  return Object.freeze({
    id,
    kind,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(profileId && profileId !== "auto" ? { profileId } : {}),
    ...(partnerId && partnerId !== "default" ? { partnerId } : {}),
    ...(typeof raw.refreshLive === "boolean" ? { refreshLive: raw.refreshLive } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  });
}

export class ShortcutDeduplicator {
  readonly #seen = new Map<string, number>();
  readonly #windowMs: number;

  constructor(windowMs = 60_000) {
    this.#windowMs = windowMs;
  }

  claim(id: string, now = Date.now()): boolean {
    for (const [key, at] of this.#seen) {
      if (now - at > this.#windowMs) this.#seen.delete(key);
    }
    if (this.#seen.has(id)) return false;
    this.#seen.set(id, now);
    if (this.#seen.size > 128) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    return true;
  }
}
