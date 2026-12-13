import { redactSecrets } from "@joko/core";
import { isFeishuTaskControls, type FeishuTaskCardChange, type FeishuTaskControls } from "@joko/messaging";
import { operationBodyHash } from "@joko/store";

export class ScheduleCardError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface ScheduleCardRecord {
  readonly id: string;
  readonly revision: number;
  readonly streaming: boolean;
  readonly entityId?: string;
  readonly messageId?: string;
  readonly chatId?: string;
  readonly expiresAt: number;
  readonly terminal: boolean;
  /** Only request digests and receipts, never the card text or caller's keys. */
  readonly operations: readonly { readonly key: string; readonly digest: string; readonly revision: number;
    readonly state: "sent" | "unknown" | "failed" | "blocked" }[];
}

export interface ScheduleCardInput {
  readonly controls?: FeishuTaskControls;
  readonly op: FeishuTaskCardChange["op"];
  readonly operationId: string;
  readonly cardId?: string;
  readonly revision?: number;
  readonly title?: string;
  readonly text: string;
  readonly streaming: boolean;
  readonly expiresAt?: number;
}

function invalid(): never {
  throw new ScheduleCardError("INVALID_ARGS", "Check card fields, button and form names, HTTPS links and streaming state. Close a stream before adding controls.");
}

function safeText(value: unknown, limit: number): string {
  if (typeof value !== "string" || value.length > limit || value.includes("\0") || redactSecrets(value) !== value) invalid();
  return value;
}

export function parseScheduleCard(args: Readonly<Record<string, unknown>>): ScheduleCardInput {
  const { op, operationId, cardId, revision, expiresAt, streaming, card, text } = args;
  if (Object.keys(args).some(key => !["op", "operationId", "cardId", "revision", "expiresAt", "streaming", "card", "text"].includes(key))
    || op !== "create" && op !== "update" && op !== "stream" && op !== "close"
    || typeof operationId !== "string" || !operationId.trim() || operationId.length > 128 || operationId.includes("\0")) invalid();
  if (op === "create") {
    if (cardId !== undefined || revision !== undefined || streaming !== undefined && typeof streaming !== "boolean"
      || expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt))) invalid();
  } else if (typeof cardId !== "string" || !/^[a-f0-9]{48}$/.test(cardId) || typeof revision !== "number"
    || !Number.isSafeInteger(revision) || revision <= 1 || streaming !== undefined || expiresAt !== undefined) invalid();
  const base = { operationId, ...(typeof cardId === "string" ? { cardId } : {}), ...(typeof revision === "number" ? { revision } : {}) };
  if (op === "stream" || op === "close") {
    if (card !== undefined) invalid();
    return { ...base, op, text: safeText(text, 16_000), streaming: op === "stream" };
  }
  if (text !== undefined || card === null || typeof card !== "object" || Array.isArray(card)
    || Object.keys(card).some(key => !["title", "markdown", "actions", "forms", "links"].includes(key))) invalid();
  const body = card as Record<string, unknown>;
  const { actions = [], forms = [], links = [] } = body;
  const controls = { actions, forms, links };
  if (!isFeishuTaskControls(controls)) invalid();
  const interactive = !!(controls.actions.length || controls.forms.length || controls.links.length);
  if (interactive && (streaming || !safeText(JSON.stringify(controls), 32_768))) invalid();
  const title = body["title"] === undefined ? undefined : safeText(body["title"], 256);
  const markdown = safeText(body["markdown"] ?? "", 16_000);
  if (!markdown.trim() && !title?.trim() && !streaming && !interactive) invalid();
  return { ...base, op, text: markdown, streaming: streaming === true, ...(title ? { title } : {}), ...(interactive ? { controls } : {}),
    ...(typeof expiresAt === "number" ? { expiresAt } : {}) };
}

export function prepareScheduleCard(runId: string, cards: readonly ScheduleCardRecord[], input: ScheduleCardInput,
  now: number, terminal: boolean, used: readonly string[] = []) {
  // Caller operation IDs are unique across the run, including across cards.
  // The host closes each card independently after the turn ends.
  const key = operationBodyHash(terminal ? [runId, true, input.cardId, input.operationId] : [runId, false, input.operationId]);
  const digest = operationBodyHash(input);
  const saved = cards.find(card => card.operations.some(operation => operation.key === key))
    ?? cards.find(card => card.id === input.cardId);
  const prior = saved?.operations.find(operation => operation.key === key);
  if (prior) {
    if (prior.digest !== digest) throw new ScheduleCardError("CONFLICT", "The card operation changed.");
    if (prior.state === "sent") return { replay: { cardId: saved!.id, revision: prior.revision } } as const;
    throw new ScheduleCardError(prior.state === "unknown" ? "CARD_DELIVERY_UNKNOWN" : "CARD_UPDATE_REFUSED",
      "The original card operation has no confirmed result. Do not retry it.");
  }
  if ((input.op === "create" ? cards : saved ? [saved] : []).some(card => card.operations.some(operation => operation.state === "unknown"))) {
    throw new ScheduleCardError("CARD_DELIVERY_UNKNOWN", "The card may have changed. Do not retry or replace it.");
  }
  if (saved?.terminal || !terminal && cards.reduce((sum, card) => sum + card.operations.length, 0) >= 128) {
    throw new ScheduleCardError("CARD_UNAVAILABLE", "This run cannot issue more card updates.");
  }
  if (input.op === "create" ? saved !== undefined : !saved || !saved.entityId || saved.id !== input.cardId
    || input.revision !== saved.revision + 1 || saved.streaming !== (input.op !== "update")) {
    throw new ScheduleCardError("STALE_CARD_REVISION", "Use this run's original task card and its next revision.");
  }
  const expiresAt = saved?.expiresAt ?? input.expiresAt ?? now + 86_400_000;
  if (expiresAt <= now || expiresAt > now + 14 * 86_400_000) throw new ScheduleCardError("INVALID_CARD_EXPIRY", "The task card expiry is unavailable.");
  const revision = input.revision ?? 1;
  const before = saved ?? { id: operationBodyHash([runId, key]).slice(7, 55), revision: 0, streaming: false,
    expiresAt, terminal: false, operations: [] };
  const change: FeishuTaskCardChange = { op: input.op, text: input.text, revision, streaming: input.streaming,
    ...(input.controls ? { controls: { cardId: before.id, value: input.controls, used } } : {}),
    ...(input.title ? { title: input.title } : {}), ...(saved?.entityId ? { entityId: saved.entityId } : {}), operationId: key.slice(7, 39) };
  const record = (state: ScheduleCardRecord["operations"][number]["state"], result?: { readonly entityId: string; readonly messageId?: string; readonly chatId?: string }): ScheduleCardRecord => ({
    ...before, terminal, ...(result ? { ...result, revision, streaming: input.streaming } : {}),
    operations: [...before.operations, { key, digest, revision, state }]
  });
  return { change, record } as const;
}
