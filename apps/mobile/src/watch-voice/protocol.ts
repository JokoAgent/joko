export type WatchAudioMode = "watch_audio" | "phone_audio";

export type WatchIncomingCommand =
  | { readonly type: "start_call"; readonly startRequestId?: string; readonly partnerId?: string; readonly audioMode: WatchAudioMode }
  | { readonly type: "cancel_start"; readonly startRequestId?: string }
  | { readonly type: "select_partner"; readonly partnerId: string }
  | { readonly type: "toggle_mute" }
  | { readonly type: "interrupt" }
  | { readonly type: "end_call" }
  | { readonly type: "request_sync" }
  | { readonly type: "ping" };

const MAX_ID = 160;

function boundedId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_ID ? trimmed.slice(0, MAX_ID) : trimmed;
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
    case "toggle_mute":
      return Object.freeze({ type: "toggle_mute" });
    case "interrupt":
      return Object.freeze({ type: "interrupt" });
    case "end_call":
      return Object.freeze({ type: "end_call" });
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
