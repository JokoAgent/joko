import { randomBytes } from "node:crypto";
import {
  acknowledgeExtensionCardPending,
  advanceExtensionCardPending,
  beginExtensionCardPending,
  extensionCardPendingDeadline,
  extensionCardPendingView,
  extensionCardUpdateAnswersPending,
  isExtensionCardClickId,
  isExtensionCardPendingLocking,
  normalizeExtensionCardActionAckNote,
  type ExtensionCardPendingRecord,
  type ExtensionCardPendingView,
} from "@joko/contracts";

const FINISHED_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 512;

interface Entry {
  record: ExtensionCardPendingRecord;
  readonly extensionId: string;
  readonly sessionId: string | null;
  readonly spawnCallId: string;
  restoring?: boolean;
  finishedAt?: number;
  timer?: unknown;
}

export interface CardActionPendingChange {
  readonly callId: string;
  readonly sessionId: string | null;
  readonly pending: ExtensionCardPendingView | null;
}

export interface CardActionPendingTrackerDeps {
  now(): number;
  newClickId(): string;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  onChange?(change: CardActionPendingChange): void;
}

function defaultDeps(): CardActionPendingTrackerDeps {
  return {
    now: () => Date.now(),
    newClickId: () => randomBytes(12).toString("base64url"),
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    },
    clearTimer: handle => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
}

export class CardActionPendingTracker {
  readonly #byCall = new Map<string, Entry>();
  readonly #deps: CardActionPendingTrackerDeps;

  constructor(deps?: Partial<CardActionPendingTrackerDeps>) {
    this.#deps = { ...defaultDeps(), ...deps };
  }

  isLocked(callId: string): boolean {
    const entry = this.#byCall.get(callId);
    return Boolean(entry?.record.label) && isExtensionCardPendingLocking(entry?.record);
  }

  view(callId: string): ExtensionCardPendingView | null {
    const entry = this.#byCall.get(callId);
    return entry ? extensionCardPendingView(entry.record) : null;
  }

  snapshot(): Record<string, ExtensionCardPendingView> {
    const out: Record<string, ExtensionCardPendingView> = {};
    for (const [callId, entry] of this.#byCall) out[callId] = extensionCardPendingView(entry.record);
    return out;
  }

  begin(input: {
    readonly callId: string;
    readonly spawnCallId: string;
    readonly extensionId: string;
    readonly sessionId: string | null;
    readonly actionId: string;
    readonly label?: string;
    readonly restoreLabel?: string;
  }): string {
    this.#prune();
    const previous = this.#byCall.get(input.callId);
    if (previous) this.#drop(input.callId, previous, false);
    const clickId = this.#deps.newClickId();
    const entry: Entry = {
      record: beginExtensionCardPending({
        clickId,
        actionId: input.actionId,
        ...(input.restoreLabel || input.label ? { label: input.restoreLabel ?? input.label } : {}),
        now: this.#deps.now(),
      }),
      extensionId: input.extensionId,
      sessionId: input.sessionId,
      spawnCallId: input.spawnCallId,
    };
    if (input.restoreLabel) {
      entry.restoring = true;
      entry.record = acknowledgeExtensionCardPending(entry.record, { status: "accepted" }, this.#deps.now());
    }
    this.#byCall.set(input.callId, entry);
    this.#schedule(input.callId, entry);
    this.#emit(input.callId, entry);
    return clickId;
  }

  cancel(callId: string, clickId: string): void {
    const entry = this.#byCall.get(callId);
    if (entry?.record.clickId !== clickId) return;
    this.#drop(callId, entry, true);
  }

  finishRestore(callId: string, clickId: string, label?: string): void {
    const entry = this.#byCall.get(callId);
    if (!entry?.restoring || entry.record.clickId !== clickId) return;
    delete entry.restoring;
    if (!isExtensionCardPendingLocking(entry.record)) return;
    // Unlabelled actions retain their original short deadline, including
    // the time already spent restoring the workspace.
    entry.record = label ? { ...entry.record, label } : beginExtensionCardPending({
      clickId, actionId: entry.record.actionId, now: entry.record.startedAt,
    });
    this.#schedule(callId, entry);
    this.#emit(callId, entry);
  }

  acknowledge(senderExtensionId: string, payload: unknown): boolean {
    if (!payload || typeof payload !== "object") return false;
    const { clickId, status, note } = payload as { clickId?: unknown; status?: unknown; note?: unknown };
    if (!isExtensionCardClickId(clickId) || (status !== "accepted" && status !== "rejected" && status !== "done")) {
      return false;
    }
    for (const [callId, entry] of this.#byCall) {
      if (entry.record.clickId !== clickId) continue;
      if (entry.extensionId !== senderExtensionId) return false;
      if (status === "done") {
        if (entry.record.phase === "rejected") return true;
        this.#drop(callId, entry, true);
        return true;
      }
      const next = acknowledgeExtensionCardPending(
        entry.record,
        { status, ...(normalizeExtensionCardActionAckNote(note) ? { note: normalizeExtensionCardActionAckNote(note) } : {}) },
        this.#deps.now(),
      );
      if (next === entry.record) return true;
      entry.record = next;
      if (!isExtensionCardPendingLocking(next)) entry.finishedAt = this.#deps.now();
      this.#schedule(callId, entry);
      this.#emit(callId, entry);
      return true;
    }
    return false;
  }

  cardUpdated(callId: string, html: string): void {
    for (const [ownerCallId, entry] of [...this.#byCall]) {
      if (entry.restoring || ownerCallId !== callId && entry.spawnCallId !== callId) continue;
      if (isExtensionCardPendingLocking(entry.record) && ownerCallId === callId && !extensionCardUpdateAnswersPending(entry.record, html)) {
        continue;
      }
      this.#drop(ownerCallId, entry, true);
    }
  }

  revokeExtension(extensionId: string): void {
    for (const [callId, entry] of [...this.#byCall]) {
      if (entry.extensionId === extensionId) this.#drop(callId, entry, true);
    }
  }

  clear(): void {
    for (const [callId, entry] of [...this.#byCall]) this.#drop(callId, entry, true);
  }

  #schedule(callId: string, entry: Entry): void {
    if (entry.timer !== undefined) this.#deps.clearTimer(entry.timer);
    entry.timer = undefined;
    const deadline = extensionCardPendingDeadline(entry.record);
    if (deadline === null) return;
    entry.timer = this.#deps.setTimer(() => {
      entry.timer = undefined;
      if (this.#byCall.get(callId) !== entry) return;
      const next = advanceExtensionCardPending(entry.record, this.#deps.now());
      if (!next) {
        this.#drop(callId, entry, true);
        return;
      }
      if (next !== entry.record) {
        entry.record = next;
        if (!isExtensionCardPendingLocking(next)) entry.finishedAt = this.#deps.now();
        this.#emit(callId, entry);
      }
      this.#schedule(callId, entry);
    }, Math.max(0, deadline - this.#deps.now()));
  }

  #drop(callId: string, entry: Entry, notify: boolean): void {
    if (entry.timer !== undefined) this.#deps.clearTimer(entry.timer);
    entry.timer = undefined;
    if (this.#byCall.get(callId) !== entry) return;
    this.#byCall.delete(callId);
    if (notify) this.#deps.onChange?.({ callId, sessionId: entry.sessionId, pending: null });
  }

  #emit(callId: string, entry: Entry): void {
    this.#deps.onChange?.({ callId, sessionId: entry.sessionId, pending: extensionCardPendingView(entry.record) });
  }

  #prune(): void {
    const now = this.#deps.now();
    for (const [callId, entry] of [...this.#byCall]) {
      if (entry.finishedAt !== undefined && now - entry.finishedAt > FINISHED_TTL_MS) this.#drop(callId, entry, false);
    }
    while (this.#byCall.size >= MAX_ENTRIES) {
      const oldest = this.#byCall.entries().next().value as [string, Entry] | undefined;
      if (!oldest) break;
      this.#drop(oldest[0], oldest[1], true);
    }
  }
}
