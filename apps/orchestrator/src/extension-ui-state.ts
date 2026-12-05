import { redactSecrets, type EventPayload } from "@joko/core";

export const EXTENSION_WIDGETS_SETTING_KEY = "runtime.pi.extension_widgets";
export const EXTENSION_STATUSES_SETTING_KEY = "runtime.pi.extension_statuses";

export interface ExtensionWidgetState {
  readonly key: string;
  readonly lines: readonly string[];
  readonly placement: "above_editor" | "below_editor";
  readonly updatedAt: number;
}

export interface ExtensionStatusState {
  readonly key: string;
  readonly text: string;
  readonly updatedAt: number;
}

type WidgetPayload = Extract<EventPayload, { readonly type: "extension_widget" }>;
type StatusPayload = Extract<EventPayload, { readonly type: "extension_status" }>;
const MAX_WIDGETS = 192;
const MAX_STATUSES = 256;
const MAX_KEY_LENGTH = 256;
const MAX_LINES = 96;
const MAX_TEXT_LENGTH = 4_096;
const MAX_WIDGET_BYTES = 24 * 1024 * 1024;

/** Treat extension graphical state as untrusted Backend input and redact it
 * before it can enter SQLite or a reconnect snapshot. */
export function updateExtensionWidgets(
  current: unknown,
  payload: WidgetPayload,
  updatedAt: number
): readonly ExtensionWidgetState[] {
  const widgets = new Map(readExtensionWidgets(current).map((widget) => [widget.key, widget] as const));
  const key = boundedKey(payload.key);
  if (key === undefined) return [...widgets.values()];
  if (payload.removed) widgets.delete(key);
  else {
    retain(widgets, {
      key,
      lines: boundedLines(payload.lines),
      placement: payload.placement === "below_editor" ? "below_editor" : "above_editor",
      updatedAt: finiteTimestamp(updatedAt)
    }, MAX_WIDGETS);
  }
  return widgetSnapshot(widgets);
}

export function readExtensionWidgets(value: unknown): readonly ExtensionWidgetState[] {
  if (!Array.isArray(value)) return [];
  const widgets = new Map<string, ExtensionWidgetState>();
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate["key"] !== "string" || !Array.isArray(candidate["lines"])) continue;
    const key = boundedKey(candidate["key"]);
    if (key === undefined) continue;
    retain(widgets, {
      key,
      lines: boundedLines(candidate["lines"]),
      placement: candidate["placement"] === "below_editor" ? "below_editor" : "above_editor",
      updatedAt: finiteTimestamp(candidate["updatedAt"])
    }, MAX_WIDGETS);
  }
  return widgetSnapshot(widgets);
}

export function updateExtensionStatuses(
  current: unknown,
  payload: StatusPayload,
  updatedAt: number
): readonly ExtensionStatusState[] {
  const statuses = new Map(readExtensionStatuses(current).map((status) => [status.key, status] as const));
  const key = boundedKey(payload.key);
  if (key === undefined) return [...statuses.values()];
  if (payload.text === undefined) statuses.delete(key);
  else retain(statuses, { key, text: boundedText(payload.text), updatedAt: finiteTimestamp(updatedAt) }, MAX_STATUSES);
  return [...statuses.values()].sort((left, right) => left.key.localeCompare(right.key));
}

export function readExtensionStatuses(value: unknown): readonly ExtensionStatusState[] {
  if (!Array.isArray(value)) return [];
  const statuses = new Map<string, ExtensionStatusState>();
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate["key"] !== "string" || typeof candidate["text"] !== "string") continue;
    const key = boundedKey(candidate["key"]);
    if (key === undefined) continue;
    retain(statuses, { key, text: boundedText(candidate["text"]), updatedAt: finiteTimestamp(candidate["updatedAt"]) }, MAX_STATUSES);
  }
  return [...statuses.values()].sort((left, right) => left.key.localeCompare(right.key));
}

function finiteTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Date.now();
}

function boundedKey(value: string): string | undefined {
  if (value.length > MAX_KEY_LENGTH) return undefined;
  const redacted = redactSecrets(value);
  return redacted.length <= MAX_KEY_LENGTH ? redacted : undefined;
}

function boundedText(value: string): string {
  const redacted = redactSecrets(value);
  if (redacted.length <= MAX_TEXT_LENGTH) return redacted;
  return redacted.slice(0, MAX_TEXT_LENGTH).replace(/[\uD800-\uDBFF]$/u, "");
}

function boundedLines(value: readonly unknown[]): string[] {
  const lines: string[] = [];
  for (const line of value) {
    if (typeof line !== "string") continue;
    lines.push(boundedText(line));
    if (lines.length === MAX_LINES) break;
  }
  return lines;
}

type TimedEntry = { readonly key: string; readonly updatedAt: number };
function newestFirst(left: TimedEntry, right: TimedEntry): number {
  return right.updatedAt - left.updatedAt || left.key.localeCompare(right.key);
}

function retain<T extends TimedEntry>(entries: Map<string, T>, entry: T, maximum: number): void {
  entries.set(entry.key, entry);
  if (entries.size <= maximum) return;
  let oldest = entry;
  for (const value of entries.values()) if (newestFirst(value, oldest) > 0) oldest = value;
  entries.delete(oldest.key);
}

function widgetSnapshot(widgets: ReadonlyMap<string, ExtensionWidgetState>): ExtensionWidgetState[] {
  const retained: ExtensionWidgetState[] = [];
  let remaining = MAX_WIDGET_BYTES - 2;
  for (const widget of [...widgets.values()].sort(newestFirst)) {
    remaining -= Buffer.byteLength(JSON.stringify(widget)) + 1;
    if (remaining < 0) break;
    retained.push(widget);
  }
  return retained.sort((left, right) => left.key.localeCompare(right.key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
