import type { SavedMemoryEntry, SavedMemoryScope } from "./gen/joko/v1/settings_pb.js";
import { normalizedMemoryDraft, validMemoryDraft, type MemoryDraft } from "./partner-memory.js";

interface EntryApi {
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

  constructor(private readonly api: EntryApi, private readonly scope: SavedMemoryScope, entry: SavedMemoryEntry,
    private readonly autosave = true) {
    this.#state = { entry, draft: content(entry), composing: false, saving: false };
  }
  snapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  get active() { return !this.#lifetime.signal.aborted; }
  get dirty() { return !matches(this.#state.entry, this.#state.draft); }
  activate() {
    if (!this.active) this.#lifetime = new AbortController();
    return () => {
      clearTimeout(this.#timer);
      this.#lifetime.abort();
      this.#flight = undefined;
    };
  }
  #set(patch: Partial<EditState>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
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
    this.#set({ entry: latest, draft: content(latest), latest: undefined, failure: undefined, saved: false });
  }
  async keepMine(): Promise<boolean> {
    const { latest, saving, composing } = this.#state;
    if (!this.active || !latest || saving || composing) return false;
    this.#set({ entry: latest, latest: undefined, failure: undefined });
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
      this.#set({ entry: updated, saved: !this.#state.composing && matches(updated, this.#state.draft) });
    }
    return !signal.aborted && !this.#state.composing;
  }
}
