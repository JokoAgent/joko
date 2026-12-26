import { shouldRecordDraftCheckpoint, type DraftCheckpoint } from "@joko/connection-transport";
import type { MobilePlainStorageDriver } from "./connection-storage";
import {
  cloneMobileComposerDraft,
  mobileComposerDraftsEqual,
  normalizeMobileComposerDraft,
  type MobileComposerDraft
} from "./mobile-composer-document";

export interface MobileComposerDraftIdentity {
  readonly profileId: string;
  readonly sessionId: string;
}

export type MobileComposerDraftErrorListener = (
  identity: MobileComposerDraftIdentity,
  error: Error
) => void;

export interface MobileComposerDraftSnapshot {
  readonly revision: number;
  readonly draft?: MobileComposerDraft;
}

export interface MobilePairedTaskDraftEdit extends MobileComposerDraftSnapshot {
  readonly identity: MobileComposerDraftIdentity;
  readonly replayOwner: string;
}

const storagePrefix = "joko.mobile.composer-draft.v1";
const persistDebounceMilliseconds = 400;
const maximumStoredCharacters = 12_100_000;

export class MobileComposerDraftStore {
  readonly #memory = new Map<string, MobileComposerDraft>();
  readonly #cleared = new Set<string>();
  readonly #dirty = new Set<string>();
  readonly #identities = new Map<string, MobileComposerDraftIdentity>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #operations = new Map<string, Promise<void>>();
  readonly #listeners = new Set<MobileComposerDraftErrorListener>();
  readonly #archiveListeners = new Set<() => void>();
  readonly #revisions = new Map<string, number>();
  readonly #replayOwners = new Map<string, string>();
  readonly #retiredProfiles = new Set<string>();

  constructor(readonly driver: MobilePlainStorageDriver) {}

  observeArchiveDrafts(changed: () => void): () => void {
    this.#archiveListeners.add(changed);
    return () => this.#archiveListeners.delete(changed);
  }

  async protectedTaskIds(profileId: string): Promise<string[]> {
    assertLocalId(profileId, "connection profile");
    if (!this.driver.getAllKeys || this.#retiredProfiles.has(profileId)) throw new Error("Task draft coverage unavailable.");
    const prefix = storagePrefix + "." + profileId + ".";
    const ids = new Set<string>();
    for (const key of await this.driver.getAllKeys()) {
      if (!key.startsWith(prefix)) continue;
      const sessionId = key.slice(prefix.length);
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(sessionId)) continue; // excludes retained operation inputs
      const identity = { profileId, sessionId };
      if (this.#memory.has(identityKey(identity)) || this.#cleared.has(identityKey(identity))) continue;
      const raw = await this.driver.getItem(key);
      if (raw && hasDraftContent(readRecord(raw, identity).draft)) ids.add(sessionId);
    }
    for (const exact of this.#identities.values()) if (exact.profileId === profileId) {
      const key = identityKey(exact);
      if (!this.#memory.has(key) && !this.#cleared.has(key)) continue;
      if (this.readSync(exact)) ids.add(exact.sessionId);
      else ids.delete(exact.sessionId);
    }
    return [...ids];
  }

  subscribeErrors(listener: MobileComposerDraftErrorListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  readSync(identity: MobileComposerDraftIdentity): MobileComposerDraft | null {
    if (this.#retiredProfiles.has(identity.profileId)) return null;
    const key = identityKey(identity);
    if (this.#cleared.has(key)) return null;
    const draft = this.#memory.get(key);
    return draft === undefined || !hasDraftContent(draft) ? null : cloneMobileComposerDraft(draft);
  }

  async read(identity: MobileComposerDraftIdentity): Promise<MobileComposerDraft | null> {
    const exact = normalizeIdentity(identity);
    if (this.#retiredProfiles.has(exact.profileId)) return null;
    const key = identityKey(exact);
    const current = this.#memory.get(key);
    if (current !== undefined) return this.readSync(exact);
    if (this.#cleared.has(key)) return null;

    let stored: string | null;
    try {
      stored = await this.driver.getItem(storageKey(exact));
    } catch (cause) {
      const error = storageError("read", cause);
      this.#notify(exact, error);
      throw error;
    }

    if (this.#retiredProfiles.has(exact.profileId)) return null;
    const newer = this.#memory.get(key);
    if (newer !== undefined) return this.readSync(exact);
    if (this.#cleared.has(key) || stored === null) return null;
    try {
      const { draft, replayOwner } = readRecord(stored, exact);
      this.#memory.set(key, draft);
      if (replayOwner !== undefined) this.#replayOwners.set(key, replayOwner);
      this.#identities.set(key, exact);
      return this.readSync(exact);
    } catch (cause) {
      const error = storageError("read", cause);
      this.#notify(exact, error);
      throw error;
    }
  }

  async readDurable(identity: MobileComposerDraftIdentity): Promise<MobileComposerDraft | null> {
    const exact = normalizeIdentity(identity);
    if (this.#retiredProfiles.has(exact.profileId)) return null;
    try {
      const stored = await this.driver.getItem(storageKey(exact));
      if (stored === null || this.#retiredProfiles.has(exact.profileId)) return null;
      const { draft } = readRecord(stored, exact);
      return hasDraftContent(draft) ? cloneMobileComposerDraft(draft) : null;
    } catch (cause) {
      const error = storageError("read", cause);
      this.#notify(exact, error);
      throw error;
    }
  }

  /** Retain an operation's approved input even after its original Event leaves the active history. */
  async retainOperationInput(identity: MobileComposerDraftIdentity, operationId: string, draft: MobileComposerDraft): Promise<void> {
    const exact = normalizeIdentity(identity); assertLocalId(operationId, "operation");
    const value = normalizeMobileComposerDraft(draft);
    if (value.attachments.length !== 0 || value.slashCommands.length !== 0) throw new Error("Historical operation input must not retain attachment leases or commands.");
    await this.#enqueue(exact, () => this.driver.setItem(operationInputKey(exact, operationId), serializeRecord(exact, value)));
  }

  async readOperationInput(identity: MobileComposerDraftIdentity, operationId: string): Promise<MobileComposerDraft | null> {
    const exact = normalizeIdentity(identity); assertLocalId(operationId, "operation");
    if (this.#retiredProfiles.has(exact.profileId)) return null;
    const raw = await this.driver.getItem(operationInputKey(exact, operationId));
    if (raw === null || this.#retiredProfiles.has(exact.profileId)) return null;
    const { draft: value } = readRecord(raw, exact);
    if (value.attachments.length !== 0 || value.slashCommands.length !== 0) throw new Error("Saved operation input contains unavailable attachment leases or commands.");
    return cloneMobileComposerDraft(value);
  }

  async clearOperationInput(identity: MobileComposerDraftIdentity, operationId: string): Promise<void> {
    const exact = normalizeIdentity(identity); assertLocalId(operationId, "operation");
    await this.#enqueue(exact, () => this.driver.removeItem(operationInputKey(exact, operationId)));
  }

  save(identity: MobileComposerDraftIdentity, draft: MobileComposerDraft, replayOwner?: string): void {
    const exact = normalizeIdentity(identity);
    if (this.#retiredProfiles.has(exact.profileId)) return;
    const value = normalizeMobileComposerDraft(draft);
    const serialized = hasDraftContent(value) || replayOwner !== undefined ? serializeRecord(exact, value, replayOwner) : undefined;
    const key = identityKey(exact);
    const previous = this.#memory.get(key);
    if (!previous || hasDraftContent(previous) !== hasDraftContent(value)) {
      queueMicrotask(() => { for (const changed of this.#archiveListeners) changed(); });
    }
    this.#cancelTimer(key);
    this.#bumpRevision(key);
    this.#identities.set(key, exact);
    this.#dirty.add(key);
    if (replayOwner === undefined) this.#replayOwners.delete(key);
    else this.#replayOwners.set(key, replayOwner);
    if (serialized === undefined) {
      this.#memory.delete(key);
      this.#cleared.add(key);
      void this.#removeIfCurrent(exact).catch(() => undefined);
      return;
    }

    const revision = this.#revisions.get(key)!;
    this.#memory.set(key, value);
    this.#cleared.delete(key);
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      void this.#persistIfCurrent(exact, revision, serialized).catch(() => undefined);
    }, persistDebounceMilliseconds);
    this.#timers.set(key, timer);
  }

  async clear(identity: MobileComposerDraftIdentity): Promise<void> {
    const exact = normalizeIdentity(identity);
    if (this.#retiredProfiles.has(exact.profileId)) return;
    const key = identityKey(exact);
    this.#cancelTimer(key);
    this.#bumpRevision(key);
    this.#memory.delete(key);
    this.#replayOwners.delete(key);
    this.#cleared.add(key);
    this.#dirty.add(key);
    this.#identities.set(key, exact);
    for (const changed of this.#archiveListeners) changed();
    await this.#removeIfCurrent(exact);
  }

  async pairedDraftCheckpoint(identity: MobileComposerDraftIdentity, next?: DraftCheckpoint,
    replayOwner?: string, current?: () => boolean) {
    const exact = normalizeIdentity(identity), key = storageKey(exact) + ".paired";
    if (this.#retiredProfiles.has(exact.profileId)) throw new Error("The draft profile was retired.");
    this.#identities.set(identityKey(exact), exact);
    let prior: DraftCheckpoint | undefined;
    await this.#enqueue(exact, async () => {
      const raw = await this.driver.getItem(key);
      if (current && !current()) throw new Error("The paired task draft owner changed.");
      const record = raw === null ? undefined : JSON.parse(raw) as DraftCheckpoint | { replayOwner: string; receipt: DraftCheckpoint };
      prior = record && "receipt" in record ? record.replayOwner === replayOwner ? record.receipt : undefined
        : replayOwner === undefined ? record : undefined;
      if (next && shouldRecordDraftCheckpoint(prior, next)) {
        await this.driver.setItem(key, JSON.stringify(replayOwner === undefined ? next : { replayOwner, receipt: next }));
      }
    });
    return prior;
  }

  async pendingPairedTaskDrafts(profileId: string, signal: AbortSignal): Promise<readonly MobilePairedTaskDraftEdit[]> {
    assertLocalId(profileId, "connection profile");
    const prefix = `${storagePrefix}.${profileId}.`;
    const known = new Set([...this.#identities.values()].filter(identity => identity.profileId === profileId).map(identity => identity.sessionId));
    for (const key of await this.driver.getAllKeys?.() ?? []) {
      if (key.startsWith(prefix) && /^[a-zA-Z0-9_-]{1,128}$/u.test(key.slice(prefix.length))) known.add(key.slice(prefix.length));
    }
    const pending: MobilePairedTaskDraftEdit[] = [];
    for (const sessionId of known) {
      if (signal.aborted || this.#retiredProfiles.has(profileId)) return [];
      const identity = { profileId, sessionId }, key = identityKey(identity);
      try {
        if (!this.#memory.has(key) && !this.#cleared.has(key)) {
          const raw = await this.driver.getItem(storageKey(identity));
          if (signal.aborted || this.#retiredProfiles.has(profileId)) return [];
          if (raw !== null && !this.#memory.has(key) && !this.#cleared.has(key)) {
            const { draft, replayOwner } = readRecord(raw, identity);
            if (replayOwner !== undefined) {
              this.#identities.set(key, identity);
              this.#memory.set(key, draft);
              this.#replayOwners.set(key, replayOwner);
            }
          }
        }
        if (!this.#replayOwners.has(key)) continue;
        await this.flush(identity);
        const replayOwner = this.#replayOwners.get(key);
        if (replayOwner !== undefined && !this.#dirty.has(key)) {
          const draft = this.readSync(identity);
          pending.push({ identity, replayOwner, revision: this.#revisions.get(key) ?? 0, ...(draft ? { draft } : {}) });
        }
      } catch (error) {
        if (!signal.aborted) this.#notify(identity, storageError("read", error));
      }
    }
    return pending;
  }

  pendingPairedTaskDraftCurrent(edit: MobilePairedTaskDraftEdit): boolean {
    const key = identityKey(edit.identity);
    return !this.#retiredProfiles.has(edit.identity.profileId) && !this.#dirty.has(key)
      && this.#replayOwners.get(key) === edit.replayOwner && (this.#revisions.get(key) ?? 0) === edit.revision;
  }

  async settlePairedTaskDraft(edit: MobilePairedTaskDraftEdit): Promise<void> {
    if (!this.pendingPairedTaskDraftCurrent(edit)) return;
    if (edit.draft) {
      this.save(edit.identity, edit.draft);
      await this.flush(edit.identity);
    } else await this.clear(edit.identity);
  }

  async clearProfile(profileId: string): Promise<void> {
    assertLocalId(profileId, "connection profile");
    this.#retiredProfiles.add(profileId);
    const prefix = `${profileId}\u001f`;
    const known = [];
    for (const [key, identity] of this.#identities) {
      if (identity.profileId !== profileId) continue;
      known.push(storageKey(identity), storageKey(identity) + ".paired");
      this.#cancelTimer(key);
      this.#memory.delete(key); this.#dirty.delete(key); this.#cleared.delete(key);
      this.#identities.delete(key); this.#revisions.delete(key); this.#replayOwners.delete(key);
    }
    await Promise.allSettled([...this.#operations].filter(([key]) => key.startsWith(prefix)).map(([, operation]) => operation));
    const storageScope = `${storagePrefix}.${encodeURIComponent(profileId)}.`;
    const keys = await this.driver.getAllKeys?.();
    const targets = keys?.filter(key => key.startsWith(storageScope)) ?? known;
    const results = await Promise.allSettled(targets.map(key => this.driver.removeItem(key)));
    if (results.some(result => result.status === "rejected")) throw new Error("Some task drafts could not be removed.");
  }

  async clearIfEqual(identity: MobileComposerDraftIdentity, expected: MobileComposerDraft): Promise<boolean> {
    const exact = normalizeIdentity(identity);
    const key = identityKey(exact);
    const current = this.#memory.get(key);
    if (current === undefined || !mobileComposerDraftsEqual(current, expected)) return false;
    await this.clear(exact);
    return true;
  }

  async readSnapshot(identity: MobileComposerDraftIdentity): Promise<MobileComposerDraftSnapshot> {
    const exact = normalizeIdentity(identity);
    await this.read(exact);
    const revision = this.#revisions.get(identityKey(exact)) ?? 0;
    const draft = this.readSync(exact);
    return {
      revision,
      ...(draft === null ? {} : { draft })
    };
  }

  saveIfRevision(
    identity: MobileComposerDraftIdentity,
    draft: MobileComposerDraft,
    expectedRevision: number,
    replayOwner?: string
  ): boolean {
    const exact = normalizeIdentity(identity);
    const key = identityKey(exact);
    if (this.#retiredProfiles.has(exact.profileId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
      || (this.#revisions.get(key) ?? 0) !== expectedRevision) return false;
    this.save(exact, draft, replayOwner);
    return true;
  }

  async clearIfRevision(
    identity: MobileComposerDraftIdentity,
    expectedRevision: number
  ): Promise<boolean> {
    const exact = normalizeIdentity(identity);
    const key = identityKey(exact);
    if (this.#retiredProfiles.has(exact.profileId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
      || (this.#revisions.get(key) ?? 0) !== expectedRevision) return false;
    await this.clear(exact);
    return true;
  }

  async flush(identity?: MobileComposerDraftIdentity): Promise<void> {
    const selectedKey = identity === undefined ? undefined : identityKey(identity);
    const pending = [...this.#timers.entries()].filter(([key]) => selectedKey === undefined || key === selectedKey);
    for (const [key, timer] of pending) {
      clearTimeout(timer);
      this.#timers.delete(key);
    }
    const keys = new Set([
      ...pending.map(([key]) => key),
      ...[...this.#dirty].filter((key) => selectedKey === undefined || key === selectedKey)
    ]);
    await Promise.all([...keys].map(async (key) => {
      const exact = this.#identities.get(key);
      const draft = this.#memory.get(key);
      if (!exact) return;
      if (draft !== undefined) await this.#persistIfCurrent(exact, this.#revisions.get(key) ?? 0, serializeRecord(exact, draft, this.#replayOwners.get(key)));
      else if (this.#cleared.has(key)) await this.#removeIfCurrent(exact);
    }));
    await Promise.all([...this.#operations.entries()]
      .filter(([key]) => selectedKey === undefined || key === selectedKey)
      .map(([, operation]) => operation));
  }

  async #persistIfCurrent(
    identity: MobileComposerDraftIdentity,
    revision: number,
    serialized: string
  ): Promise<void> {
    const key = identityKey(identity);
    const current = () => !this.#cleared.has(key) && this.#memory.has(key) && (this.#revisions.get(key) ?? 0) === revision;
    if (!current()) return;
    await this.#enqueue(identity, async () => { if (current()) await this.driver.setItem(storageKey(identity), serialized); });
    if (current()) this.#dirty.delete(key);
  }

  async #removeIfCurrent(identity: MobileComposerDraftIdentity): Promise<void> {
    const key = identityKey(identity);
    if (!this.#cleared.has(key) || this.#memory.has(key)) return;
    await this.#enqueue(identity, () => this.driver.removeItem(storageKey(identity)));
    if (this.#cleared.has(key) && !this.#memory.has(key)) this.#dirty.delete(key);
  }

  #enqueue(identity: MobileComposerDraftIdentity, effect: () => Promise<void>): Promise<void> {
    if (this.#retiredProfiles.has(identity.profileId)) return Promise.resolve();
    const key = identityKey(identity);
    const previous = this.#operations.get(key) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(effect).catch((cause) => {
      const error = storageError("write", cause);
      this.#notify(identity, error);
      throw error;
    });
    this.#operations.set(key, operation);
    void operation.finally(() => {
      if (this.#operations.get(key) === operation) this.#operations.delete(key);
    }).catch(() => undefined);
    return operation;
  }

  #cancelTimer(key: string): void {
    const timer = this.#timers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#timers.delete(key);
  }

  #notify(identity: MobileComposerDraftIdentity, error: Error): void {
    for (const listener of this.#listeners) listener(identity, error);
  }

  #bumpRevision(key: string): void {
    const current = this.#revisions.get(key) ?? 0;
    if (current >= Number.MAX_SAFE_INTEGER) throw new Error("The local Joko task draft revision is exhausted.");
    this.#revisions.set(key, current + 1);
  }
}

export function mobileComposerDraftIdentityKey(identity: MobileComposerDraftIdentity): string {
  return identityKey(identity);
}

function normalizeIdentity(identity: MobileComposerDraftIdentity): MobileComposerDraftIdentity {
  assertLocalId(identity.profileId, "connection profile");
  assertLocalId(identity.sessionId, "task");
  return { profileId: identity.profileId, sessionId: identity.sessionId };
}

function identityKey(identity: MobileComposerDraftIdentity): string {
  const exact = normalizeIdentity(identity);
  return `${exact.profileId}\u001f${exact.sessionId}`;
}

function storageKey(identity: MobileComposerDraftIdentity): string {
  const exact = normalizeIdentity(identity);
  return `${storagePrefix}.${encodeURIComponent(exact.profileId)}.${encodeURIComponent(exact.sessionId)}`;
}

function operationInputKey(identity: MobileComposerDraftIdentity, operationId: string): string {
  return `${storageKey(identity)}.operation-input.${encodeURIComponent(operationId)}`;
}

function serializeRecord(identity: MobileComposerDraftIdentity, draft: MobileComposerDraft, replayOwner?: string): string {
  const serialized = JSON.stringify({ version: 1, identity: normalizeIdentity(identity), draft: normalizeMobileComposerDraft(draft), replayOwner });
  if (serialized.length > maximumStoredCharacters) throw new Error("The local Joko structured task draft is too large.");
  return serialized;
}

function readRecord(serialized: string, identity: MobileComposerDraftIdentity): { draft: MobileComposerDraft; replayOwner?: string } {
  if (serialized.length > maximumStoredCharacters) throw new Error("saved task draft is too large");
  const value: unknown = JSON.parse(serialized);
  if (!isRecord(value) || value["version"] !== 1 || !isRecord(value["identity"])
    || value["identity"]["profileId"] !== identity.profileId || value["identity"]["sessionId"] !== identity.sessionId
    || !isRecord(value["draft"]) || typeof value["draft"]["text"] !== "string"
    || !Array.isArray(value["draft"]["mentions"]) || !Array.isArray(value["draft"]["atoms"])
    || !Array.isArray(value["draft"]["slashCommands"])
    || !Array.isArray(value["draft"]["attachments"])) {
    throw new Error("structured task draft identity or envelope mismatch");
  }
  const replayOwner = value["replayOwner"];
  return { draft: normalizeMobileComposerDraft(value["draft"] as unknown as MobileComposerDraft),
    ...(typeof replayOwner === "string" && replayOwner.length > 0 && replayOwner.length <= 4096 ? { replayOwner } : {}) };
}

function hasDraftContent(draft: MobileComposerDraft): boolean {
  return !!(draft.text.length || draft.mentions.length || draft.atoms.length || draft.slashCommands.length
    || draft.attachments.length || draft.replyQuote || draft.todoQuote);
}

function assertLocalId(value: string, label: string): void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) throw new Error(`The local Joko ${label} identity is invalid.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storageError(action: "read" | "write", cause: unknown): Error {
  const error = new Error(`The saved structured task draft could not be ${action === "read" ? "read" : "written"}. Your current message was kept in memory.`);
  error.name = "MobileComposerDraftStorageError";
  if (cause instanceof Error) (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

export const mobileComposerDraftTesting = {
  persistDebounceMilliseconds,
  storageKey
};
