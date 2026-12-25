import { create } from "@bufbuild/protobuf";
import {
  ExtensionCardPendingPhase,
  ExtensionCardPendingStateSchema,
  type ExtensionCardPendingState,
} from "./gen/joko/v1/extension_card_pb.js";

export const EXTENSION_CARD_PENDING_LABEL_ATTR = "data-joko-pending-label";
export const EXTENSION_CARD_PENDING_LABEL_MAX_LEN = 32;
export const EXTENSION_CARD_ACTION_ACK_TYPE = "card-action-ack";
export const EXTENSION_CARD_ACTION_ACK_NOTE_MAX_LEN = 200;

export const EXTENSION_CARD_PENDING_SLOW_MS = 4_000;
export const EXTENSION_CARD_PENDING_UNCONFIRMED_MS = 45_000;
export const EXTENSION_CARD_PENDING_ACCEPTED_MAX_MS = 5 * 60_000;
export const EXTENSION_CARD_PENDING_LEGACY_MS = 8_000;

const CLICK_ID_RE = /^[A-Za-z0-9_-]{8,64}$/u;
const ACTION_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/u;

export type ExtensionCardPendingPhaseName = "pending" | "slow" | "unconfirmed" | "rejected";

export interface ExtensionCardPendingView {
  readonly clickId: string;
  readonly actionId: string;
  readonly label?: string;
  readonly phase: ExtensionCardPendingPhaseName;
  readonly note?: string;
}

export interface ExtensionCardPendingRecord extends ExtensionCardPendingView {
  readonly startedAt: number;
  readonly acceptedAt?: number;
}

export function isExtensionCardClickId(value: unknown): value is string {
  return typeof value === "string" && CLICK_ID_RE.test(value);
}

function plainText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    cleaned += code < 32 || code === 127 ? " " : raw[i]!;
  }
  const text = cleaned.replace(/\s+/gu, " ").trim();
  if (!text) return undefined;
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join("") : text;
}

export type ExtensionCardShortcutIcon = "gamepad" | "globe" | "panel";

export function extensionCardShortcutIcon(value: unknown): ExtensionCardShortcutIcon | undefined {
  return value === "gamepad" || value === "globe" || value === "panel" ? value : undefined;
}

export function extensionCardShortcutText(value: unknown): string | undefined {
  return plainText(value, 80);
}

export function normalizeExtensionCardPendingLabel(raw: unknown): string | undefined {
  return plainText(raw, EXTENSION_CARD_PENDING_LABEL_MAX_LEN);
}

export function normalizeExtensionCardActionAckNote(raw: unknown): string | undefined {
  return plainText(raw, EXTENSION_CARD_ACTION_ACK_NOTE_MAX_LEN);
}

export function isExtensionCardPendingLocking(view: ExtensionCardPendingView | null | undefined): boolean {
  return view?.phase === "pending" || view?.phase === "slow";
}

export function beginExtensionCardPending(input: {
  readonly clickId: string;
  readonly actionId: string;
  readonly label?: string;
  readonly now: number;
}): ExtensionCardPendingRecord {
  return {
    clickId: input.clickId,
    actionId: input.actionId,
    ...(input.label ? { label: input.label } : {}),
    phase: "pending",
    startedAt: input.now,
  };
}

export function extensionCardPendingDeadline(record: ExtensionCardPendingRecord): number | null {
  if (!record.label) {
    return record.phase === "pending" ? record.startedAt + EXTENSION_CARD_PENDING_LEGACY_MS : null;
  }
  if (record.phase === "pending") return record.startedAt + EXTENSION_CARD_PENDING_SLOW_MS;
  if (record.phase === "slow") {
    return record.acceptedAt !== undefined
      ? Math.max(
        record.startedAt + EXTENSION_CARD_PENDING_UNCONFIRMED_MS,
        record.acceptedAt + EXTENSION_CARD_PENDING_ACCEPTED_MAX_MS,
      )
      : record.startedAt + EXTENSION_CARD_PENDING_UNCONFIRMED_MS;
  }
  return null;
}

export function advanceExtensionCardPending(record: ExtensionCardPendingRecord, now: number): ExtensionCardPendingRecord | null {
  let next = record;
  for (
    let deadline = extensionCardPendingDeadline(next);
    deadline !== null && now >= deadline;
    deadline = extensionCardPendingDeadline(next)
  ) {
    if (!next.label) return null;
    next = { ...next, phase: next.phase === "pending" ? "slow" : "unconfirmed" };
  }
  return next;
}

export function acknowledgeExtensionCardPending(
  record: ExtensionCardPendingRecord,
  ack: { readonly status: "accepted" | "rejected"; readonly note?: string },
  now: number,
): ExtensionCardPendingRecord {
  if (!isExtensionCardPendingLocking(record)) return record;
  if (ack.status === "rejected") {
    return { ...record, phase: "rejected", ...(ack.note ? { note: ack.note } : {}) };
  }
  return record.acceptedAt === undefined ? { ...record, acceptedAt: now } : record;
}

export function extensionCardPendingView(record: ExtensionCardPendingRecord): ExtensionCardPendingView {
  return {
    clickId: record.clickId,
    actionId: record.actionId,
    ...(record.label ? { label: record.label } : {}),
    phase: record.phase,
    ...(record.note ? { note: record.note } : {}),
  };
}

export function extensionCardPendingToProto(view: ExtensionCardPendingView): ExtensionCardPendingState {
  const phase = view.phase === "pending"
    ? ExtensionCardPendingPhase.PENDING
    : view.phase === "slow"
      ? ExtensionCardPendingPhase.SLOW
      : view.phase === "unconfirmed"
        ? ExtensionCardPendingPhase.UNCONFIRMED
        : ExtensionCardPendingPhase.REJECTED;
  return create(ExtensionCardPendingStateSchema, {
    clickId: view.clickId,
    actionId: view.actionId,
    label: view.label ?? "",
    phase,
    note: view.note ?? "",
  });
}

export function extensionCardPendingFromProto(
  wire: ExtensionCardPendingState | undefined,
): ExtensionCardPendingView | null {
  if (!wire) return null;
  if (!isExtensionCardClickId(wire.clickId) || !ACTION_ID_RE.test(wire.actionId)) return null;
  const phase: ExtensionCardPendingPhaseName | undefined =
    wire.phase === ExtensionCardPendingPhase.PENDING
      ? "pending"
      : wire.phase === ExtensionCardPendingPhase.SLOW
        ? "slow"
        : wire.phase === ExtensionCardPendingPhase.UNCONFIRMED
          ? "unconfirmed"
          : wire.phase === ExtensionCardPendingPhase.REJECTED
            ? "rejected"
            : undefined;
  if (!phase) return null;
  const label = normalizeExtensionCardPendingLabel(wire.label);
  const note = normalizeExtensionCardActionAckNote(wire.note);
  return {
    clickId: wire.clickId,
    actionId: wire.actionId,
    ...(label ? { label } : {}),
    phase,
    ...(note ? { note } : {}),
  };
}

export interface ExtensionCardLocalClick {
  readonly actionId: string;
  readonly label?: string;
  readonly startedAt: number;
  readonly revision: string;
  readonly seenClickId?: string;
}

export function shouldReleaseExtensionCardLocalClick(
  local: ExtensionCardLocalClick,
  input: { readonly revision: string; readonly host: ExtensionCardPendingView | null | undefined; readonly now: number },
): boolean {
  if (input.host && input.host.clickId !== local.seenClickId && input.host.actionId === local.actionId) return true;
  if (input.revision !== local.revision) return true;
  return input.now - local.startedAt >= EXTENSION_CARD_PENDING_LEGACY_MS;
}

export interface ExtensionCardBusyState {
  readonly actionId: string;
  readonly label?: string;
  readonly slow: boolean;
}

export function resolveExtensionCardBusy(
  local: ExtensionCardLocalClick | null | undefined,
  host: ExtensionCardPendingView | null | undefined,
): ExtensionCardBusyState | null {
  if (host && isExtensionCardPendingLocking(host)) {
    return { actionId: host.actionId, ...(host.label ? { label: host.label } : {}), slow: host.phase === "slow" };
  }
  if (local) return { actionId: local.actionId, ...(local.label ? { label: local.label } : {}), slow: false };
  return null;
}

export function extensionCardPendingNotice(
  host: ExtensionCardPendingView | null | undefined,
): { readonly kind: "unconfirmed" | "rejected"; readonly note?: string } | null {
  if (host?.phase === "unconfirmed") return { kind: "unconfirmed" };
  if (host?.phase === "rejected") return { kind: "rejected", ...(host.note ? { note: host.note } : {}) };
  return null;
}

export function extensionCardOffersAction(html: string, actionId: string): boolean {
  for (const match of html.matchAll(/<[a-z][a-z0-9]*\b([^>]*)>/giu)) {
    const attrs = match[1] ?? "";
    if (/(?:^|\s)data-joko-action="([^"]*)"/u.exec(attrs)?.[1] !== actionId) continue;
    if (/(?:^|\s)disabled(?:\s|$|=)/u.test(attrs) || /(?:^|\s)aria-disabled="true"/u.test(attrs)) continue;
    return true;
  }
  return false;
}

export function extensionCardUpdateAnswersPending(record: ExtensionCardPendingRecord, html: string): boolean {
  if (!record.label || record.acceptedAt !== undefined) return true;
  return !extensionCardOffersAction(html, record.actionId);
}

export function readExtensionCardPendingLabel(html: string, actionId: string): string | undefined {
  if (!ACTION_ID_RE.test(actionId)) return undefined;
  for (const match of html.matchAll(/<[a-z][a-z0-9]*\b([^>]*)>/giu)) {
    const attrs = match[1] ?? "";
    const action = /(?:^|\s)data-joko-action="([^"]*)"/u.exec(attrs)?.[1];
    if (action !== actionId) continue;
    const raw = /(?:^|\s)data-joko-pending-label="([^"]*)"/u.exec(attrs)?.[1];
    if (raw === undefined) continue;
    return normalizeExtensionCardPendingLabel(decodeAttr(raw));
  }
  return undefined;
}

function decodeAttr(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/giu, (entity, body: string) => {
    const key = body.toLowerCase();
    if (key === "amp") return "&";
    if (key === "lt") return "<";
    if (key === "gt") return ">";
    if (key === "quot") return '"';
    if (key === "apos" || key === "#39") return "'";
    const code = key.startsWith("#x") ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}
