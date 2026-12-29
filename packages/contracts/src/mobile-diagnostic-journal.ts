export const MOBILE_DIAGNOSTIC_EVENT_LIMIT = 500;
export const MOBILE_DIAGNOSTIC_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const MOBILE_DIAGNOSTIC_STORAGE_BYTES = 256 * 1_024;

const connectionStates = ["starting", "unpaired", "connecting", "connected", "offline", "revoked"] as const;
const appStates = ["active", "inactive", "background", "unknown"] as const;

const holdSources = ["touchCancelled", "gestureCancelled", "gestureFailed", "windowDetached", "windowChanged",
  "releaseWhileDetached", "appBackground", "audioInterruption"] as const;
const holdTouchFields = ["touchX", "touchY", "touchTravel", "touchRadius", "touchCount", "windowWidth", "windowHeight"] as const;

export type MobileDiagnosticEventName = "app.started" | "app.lifecycle" | "connection.state" | "js.stall" | "hold.interrupted";
export type MobileDiagnosticField = boolean | number | string;

export interface MobileDiagnosticEvent {
  readonly at: number;
  readonly name: MobileDiagnosticEventName;
  readonly fields: Readonly<Record<string, MobileDiagnosticField>>;
}

export interface MobileDiagnosticsExportMetadata {
  readonly appVersion: string;
  readonly platform: "android" | "ios" | "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function projectMobileDiagnosticEvent(value: unknown, now = Date.now()): MobileDiagnosticEvent | undefined {
  if (!isRecord(value) || !exactKeys(value, ["at", "fields", "name"]) || typeof value.at !== "number"
    || !Number.isSafeInteger(value.at) || value.at < 0 || value.at > now || !isRecord(value.fields)) return undefined;
  const { at, name, fields } = value;
  switch (name) {
    case "app.started":
    case "app.lifecycle":
      if (!exactKeys(fields, ["state"]) || !includes(appStates, fields.state)) return undefined;
      return { at, name, fields: { state: fields.state } };
    case "connection.state":
      if (!exactKeys(fields, ["foreground", "state"]) || !includes(connectionStates, fields.state)
        || typeof fields.foreground !== "boolean") return undefined;
      return { at, name, fields: { foreground: fields.foreground, state: fields.state } };
    case "hold.interrupted": {
      const { source, tapMode, targetInWindow, nativeElapsedMs, touchElapsedMs, audioReason, resumed } = fields;
      const duration = (ms: unknown): ms is number => typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0 && ms <= 86_400_000;
      if (!includes(holdSources, source) || typeof tapMode !== "boolean" || typeof targetInWindow !== "boolean"
        || !duration(nativeElapsedMs) || (touchElapsedMs !== undefined && (tapMode || !duration(touchElapsedMs)))
        || (resumed !== undefined && (resumed !== true || source !== "touchCancelled" || tapMode || !targetInWindow || touchElapsedMs === undefined))
        || (audioReason !== undefined && (source !== "audioInterruption" || !duration(audioReason) || audioReason > 255))) return undefined;
      const projected: Record<string, MobileDiagnosticField> = { source, tapMode, targetInWindow, nativeElapsedMs,
        ...(touchElapsedMs !== undefined && { touchElapsedMs }), ...(audioReason !== undefined && { audioReason }),
        ...(resumed !== undefined && { resumed }) };
      if (touchElapsedMs !== undefined && holdTouchFields.some(key => fields[key] !== undefined)) {
        for (const key of holdTouchFields) {
          const value = fields[key];
          if (!duration(value) || (key === "touchCount" ? value < 1 || value > 64 : value > 65_535)) return undefined;
          projected[key] = value;
        }
      }
      if (!exactKeys(fields, Object.keys(projected).sort())) return undefined;
      return { at, name, fields: projected };
    }
    case "js.stall":
      if (!exactKeys(fields, ["elapsedMs"]) || typeof fields.elapsedMs !== "number" || !Number.isFinite(fields.elapsedMs)
        || fields.elapsedMs < 0 || fields.elapsedMs > 86_400_000) return undefined;
      return { at, name, fields: { elapsedMs: fields.elapsedMs } };
    default:
      return undefined;
  }
}

export function restoreMobileDiagnosticEvents(value: unknown, now = Date.now()): MobileDiagnosticEvent[] {
  if (!Array.isArray(value) || value.length > MOBILE_DIAGNOSTIC_EVENT_LIMIT) return [];
  const events: MobileDiagnosticEvent[] = [];
  for (const row of value) {
    const event = projectMobileDiagnosticEvent(row, now);
    if (!event) return [];
    if (event.at >= now - MOBILE_DIAGNOSTIC_RETENTION_MS) events.push(event);
  }
  return events;
}

export function encodeMobileDiagnosticJournal(metadata: MobileDiagnosticsExportMetadata, events: readonly MobileDiagnosticEvent[],
  generatedAt: number, since = 0): Uint8Array {
  const version = typeof metadata?.appVersion === "string" ? metadata.appVersion.trim() : "";
  const app = {
    appVersion: version.length > 0 && version.length <= 64 && /^[A-Za-z0-9._+-]+$/u.test(version) ? version : "unknown",
    platform: metadata?.platform === "android" || metadata?.platform === "ios" ? metadata.platform : "unknown"
  };
  const bytes = new TextEncoder().encode(JSON.stringify({
    format: "joko.mobile.diagnostics", version: 1, generatedAt, app, retentionDays: 7,
    events: restoreMobileDiagnosticEvents(events, generatedAt).filter(event => event.at >= since)
  }));
  if (bytes.byteLength > MOBILE_DIAGNOSTIC_STORAGE_BYTES) throw new RangeError("The bounded local diagnostics export is unexpectedly large.");
  return bytes;
}

/** Reproject the supplied journal before it becomes a user attachment. */
export function verifyMobileDiagnosticJournal(bytes: Uint8Array, platform: "android" | "ios"): Uint8Array {
  if (bytes.byteLength === 0 || bytes.byteLength > MOBILE_DIAGNOSTIC_STORAGE_BYTES) throw new TypeError("Invalid diagnostics size.");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!isRecord(value) || !exactKeys(value, ["app", "events", "format", "generatedAt", "retentionDays", "version"])
    || value.format !== "joko.mobile.diagnostics" || value.version !== 1 || value.retentionDays !== 7
    || typeof value.generatedAt !== "number" || !Number.isSafeInteger(value.generatedAt) || value.generatedAt < 0
    || !isRecord(value.app) || !exactKeys(value.app, ["appVersion", "platform"])
    || typeof value.app.appVersion !== "string" || value.app.platform !== platform || !Array.isArray(value.events)) {
    throw new TypeError("Invalid mobile diagnostics journal.");
  }
  const events = restoreMobileDiagnosticEvents(value.events, value.generatedAt);
  if (!events.length || events.length !== value.events.length || (platform !== "ios" && events.some(event => event.name === "hold.interrupted"))) {
    throw new TypeError("Invalid mobile diagnostic events.");
  }
  return encodeMobileDiagnosticJournal({ appVersion: value.app.appVersion, platform }, events, value.generatedAt);
}
