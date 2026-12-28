import type { SavedMemoryEntry, SavedMemoryScope } from "./gen/joko/v1/settings_pb.js";
import { normalizedMemoryDraft, validMemoryDraft, type MemoryDraft } from "./partner-memory.js";
import { savedMemoryDraftKey, type MemoryDrafts } from "./memory-drafts.js";

interface EntryApi {
  readonly drafts?: MemoryDrafts;
  browse(scope: SavedMemoryScope, selection: { case: "entryId"; value: string }, signal: AbortSignal): Promise<readonly SavedMemoryEntry[]>;
  change(scope: SavedMemoryScope, entry: SavedMemoryEntry, draft: MemoryDraft, signal: AbortSignal): Promise<SavedMemoryEntry | undefined>;
}

interface EditState {
  entry: SavedMemoryEntry;
  draft: MemoryDraft;
  latest?: SavedMemoryEntry;
  composing: boolean;
  saving: boolean;
  saved?: boolean;
  restored?: boolean;
  failure?: unknown;
}

function content(entry: SavedMemoryEntry): MemoryDraft {
  return { title: entry.title, body: entry.body ?? "" };
}
function matches(entry: SavedMemoryEntry, draft: MemoryDraft): boolean {
  const normalized = normalizedMemoryDraft(draft);
  return normalized.title === entry.title && normalized.body === entry.body;
}

/** One settings entry and its original scope. A successful write advances the base for any edits typed during that write. */
export class SavedMemoryEditor {
  #state: EditState;
  #listeners = new Set<() => void>();
  #lifetime = new AbortController();
  #flight?: Promise<boolean>;
  #timer?: ReturnType<typeof setTimeout>;
  #detached = false;
  #staleRevision?: bigint;
  readonly #key: string;

  constructor(private readonly api: EntryApi, private readonly scope: SavedMemoryScope, entry: SavedMemoryEntry,
    private readonly autosave = true) {
    this.#key = savedMemoryDraftKey(scope, entry.entryId);
    const restored = api.drafts?.take(this.#key, content(entry));
    if (restored && restored.revision !== entry.revision) this.#staleRevision = restored.revision;
    this.#state = { entry, draft: restored?.draft ?? content(entry), composing: false, saving: false,
      restored: !!restored, latest: this.#staleRevision === undefined ? undefined : entry };
  }
  snapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  get active() { return !this.#detached && !this.#lifetime.signal.aborted; }
  get dirty() { return !matches(this.#state.entry, this.#state.draft); }
  activate() {
    if (!this.active) this.#lifetime = new AbortController();
    this.#detached = false;
    return () => {
      clearTimeout(this.#timer);
      const lifetime = this.#lifetime;
      const retire = () => {
        lifetime.abort();
        if (lifetime === this.#lifetime) this.#flight = undefined;
      };
      if (this.api.drafts && (this.dirty || this.#flight)) {
        this.api.drafts.finish(this.#key,
          () => this.#state.failure ? Promise.resolve(false) : this.save(),
          () => this.dirty ? { draft: this.#state.draft, revision: this.#staleRevision ?? this.#state.entry.revision } : undefined,
          retire);
      } else retire();
      this.#detached = true;
    };
  }
  discard() {
    this.#staleRevision = undefined;
    const entry = this.#state.latest ?? this.#state.entry;
    this.#set({ entry, draft: content(entry), latest: undefined, failure: undefined, saved: false, restored: false });
  }
  #set(patch: Partial<EditState>) {
    this.#state = { ...this.#state, ...patch };
    if (!this.#detached) for (const listener of this.#listeners) listener();
  }
  compose(composing: boolean) {
    if (!this.active) return;
    this.#set({ composing });
    this.#schedule();
  }
  change(patch: Partial<MemoryDraft>) {
    if (!this.active) return;
    this.#set({ draft: { ...this.#state.draft, ...patch }, saved: false, failure: undefined });
    this.#schedule();
  }
  #schedule() {
    clearTimeout(this.#timer);
    const state = this.#state;
    if (this.autosave && this.dirty && !state.composing && !state.latest && !state.failure && validMemoryDraft(state.draft)) {
      this.#timer = setTimeout(() => { void this.save(); }, 800);
    }
  }
  useLatest() {
    const { latest, saving, composing } = this.#state;
    if (!this.active || !latest || saving || composing) return;
    this.discard();
  }
  async keepMine(): Promise<boolean> {
    const { latest, saving, composing } = this.#state;
    if (!this.active || !latest || saving || composing) return false;
    this.#staleRevision = undefined;
    this.#set({ entry: latest, latest: undefined, failure: undefined, restored: false });
    return this.save();
  }
  save(): Promise<boolean> {
    clearTimeout(this.#timer);
    if (this.#flight) return this.#flight;
    if (!this.active || this.#state.composing || this.#state.latest) return Promise.resolve(false);
    if (!this.dirty) return Promise.resolve(true);
    const { signal } = this.#lifetime;
    this.#set({ saving: true, failure: undefined });
    this.#flight = this.#flush(signal).finally(() => {
      if (signal.aborted) return;
      this.#flight = undefined;
      this.#set({ saving: false });
    });
    return this.#flight;
  }
  async #flush(signal: AbortSignal): Promise<boolean> {
    while (this.dirty) {
      const { entry, draft, composing } = this.#state;
      if (signal.aborted || composing || !validMemoryDraft(draft)) return false;
      const submitted = normalizedMemoryDraft(draft);
      let updated: SavedMemoryEntry | undefined;
      try {
        updated = await this.api.change(this.scope, entry, submitted, signal);
        if (signal.aborted) return false;
        if (!updated || updated.entryId !== entry.entryId || updated.kind !== entry.kind
          || updated.revision <= entry.revision || !matches(updated, submitted)) throw new Error("Unconfirmed memory update.");
      } catch (failure) {
        if (signal.aborted) return false;
        // A dropped reply and a concurrent edit both require an authoritative read. Never retry a write on a guessed revision.
        const [latest] = await this.api.browse(this.scope, { case: "entryId", value: entry.entryId }, signal).catch(() => []);
        if (signal.aborted) return false;
        if (!latest || latest.entryId !== entry.entryId || latest.kind !== entry.kind || latest.body === undefined || latest.revision <= entry.revision) {
          clearTimeout(this.#timer);
          this.#set({ failure });
          return false;
        }
        if (!matches(latest, submitted)) {
          clearTimeout(this.#timer);
          this.#set({ latest });
          return false;
        }
        updated = latest;
      }
      this.#set({ entry: updated, restored: false, saved: !this.#state.composing && matches(updated, this.#state.draft) });
    }
    return !signal.aborted && !this.#state.composing;
  }
}
