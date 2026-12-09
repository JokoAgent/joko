export type WatchAudioMode = "watch_audio" | "phone_audio";

export interface WatchPlaybackPosition {
  readonly itemId: string;
  readonly playedMs: number;
}

export type WatchIncomingCommand =
  | { readonly type: "start_call"; readonly startRequestId?: string; readonly partnerId?: string; readonly audioMode: WatchAudioMode }
  | { readonly type: "cancel_start"; readonly startRequestId?: string }
  | { readonly type: "select_partner"; readonly partnerId: string }
  | { readonly type: "toggle_mute"; readonly callId?: string }
  | {
      readonly type: "interrupt";
      readonly callId?: string;
      readonly playbackGeneration?: number;
      readonly position?: WatchPlaybackPosition;
    }
  | { readonly type: "end_call"; readonly callId?: string }
  | {
      readonly type: "playback_progress";
      readonly callId?: string;
      readonly itemId: string;
      readonly playbackGeneration: number;
      readonly playedMs: number;
      readonly finished: boolean;
    }
  | { readonly type: "request_sync" }
  | { readonly type: "ping" };

const MAX_ID = 160;
const MAX_PLAYED_MS = 3_600_000;

function boundedId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_ID ? trimmed.slice(0, MAX_ID) : trimmed;
}

function nonNegativeInt(raw: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.min(max, Math.floor(raw));
}

export function parseWatchCommand(raw: Record<string, unknown> | null | undefined): WatchIncomingCommand | null {
  if (!raw || typeof raw !== "object") return null;
  const type = raw.type;
  switch (type) {
    case "start_call": {
      const startRequestId = boundedId(raw.startRequestId);
      const partnerId = boundedId(raw.partnerId);
      const audioMode: WatchAudioMode = raw.audioMode === "phone_audio" ? "phone_audio" : "watch_audio";
      return Object.freeze({
        type: "start_call",
        ...(startRequestId ? { startRequestId } : {}),
        ...(partnerId ? { partnerId } : {}),
        audioMode,
      });
    }
    case "cancel_start": {
      const startRequestId = boundedId(raw.startRequestId);
      return Object.freeze({
        type: "cancel_start",
        ...(startRequestId ? { startRequestId } : {}),
      });
    }
    case "select_partner": {
      const partnerId = boundedId(raw.partnerId);
      if (!partnerId) return null;
      return Object.freeze({ type: "select_partner", partnerId });
    }
    case "toggle_mute": {
      const callId = boundedId(raw.callId);
      return Object.freeze({
        type: "toggle_mute",
        ...(callId ? { callId } : {}),
      });
    }
    case "interrupt": {
      const callId = boundedId(raw.callId);
      const playbackGeneration = nonNegativeInt(raw.playbackGeneration, 0xffffffff);
      let position: WatchPlaybackPosition | undefined;
      if (raw.position && typeof raw.position === "object") {
        const pos = raw.position as Record<string, unknown>;
        const itemId = boundedId(pos.itemId);
        const playedMs = nonNegativeInt(pos.playedMs, MAX_PLAYED_MS);
        if (itemId && playedMs !== undefined) {
          position = Object.freeze({ itemId, playedMs });
        }
      }
      return Object.freeze({
        type: "interrupt",
        ...(callId ? { callId } : {}),
        ...(playbackGeneration !== undefined ? { playbackGeneration } : {}),
        ...(position ? { position } : {}),
      });
    }
    case "end_call": {
      const callId = boundedId(raw.callId);
      return Object.freeze({
        type: "end_call",
        ...(callId ? { callId } : {}),
      });
    }
    case "playback_progress": {
      const callId = boundedId(raw.callId);
      const itemId = boundedId(raw.itemId);
      const playbackGeneration = nonNegativeInt(raw.playbackGeneration, 0xffffffff);
      const playedMs = nonNegativeInt(raw.playedMs, MAX_PLAYED_MS);
      if (!itemId || playbackGeneration === undefined || playedMs === undefined) return null;
      return Object.freeze({
        type: "playback_progress",
        ...(callId ? { callId } : {}),
        itemId,
        playbackGeneration,
        playedMs,
        finished: raw.finished === true,
      });
    }
    case "request_sync":
      return Object.freeze({ type: "request_sync" });
    case "ping":
      return Object.freeze({ type: "ping" });
    default:
      return null;
  }
}

export function sanitizeWatchPropertyList(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const clean = sanitizeValue(value);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

function sanitizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    return value.map(sanitizeValue).filter(item => item !== undefined);
  }
  if (typeof value === "object") {
    return sanitizeWatchPropertyList(value as Record<string, unknown>);
  }
  return undefined;
}
