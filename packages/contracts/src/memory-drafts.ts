import type { SavedMemoryScope } from "./gen/joko/v1/settings_pb.js";
import { normalizedMemoryDraft, type MemoryDraft } from "./partner-memory.js";

type Unsent = { draft: MemoryDraft; revision: bigint; partnerRevision?: bigint };

export function savedMemoryDraftKey(scope: SavedMemoryScope, id: string): string {
  return JSON.stringify(["saved", scope.targetId, scope.targetRevision.toString(), id]);
}

/** One renderer connection. Only failed or incomplete edits survive a change of page. */
export class MemoryDrafts {
  readonly #unsent = new Map<string, Unsent>();
  readonly #pending = new Map<string, Promise<void>>();

  constructor(readonly signal: AbortSignal) {
    signal.addEventListener("abort", () => {
      this.#unsent.clear();
      this.#pending.clear();
    }, { once: true });
  }

  take(key: string, entry: MemoryDraft): Unsent | undefined {
    const saved = this.#unsent.get(key);
    if (!saved) return;
    this.#unsent.delete(key);
    const normalized = normalizedMemoryDraft(saved.draft);
    if (normalized.title !== entry.title || normalized.body !== entry.body) return saved;
  }

  async beforeOpen(key: string, signal: AbortSignal): Promise<void> {
    while (this.#pending.has(key)) await this.#pending.get(key);
    this.signal.throwIfAborted();
    signal.throwIfAborted();
  }

  forget(key: string): void { this.#unsent.delete(key); }

  finish(key: string, save: () => Promise<boolean>, remaining: () => Unsent | undefined, retire: () => void): void {
    if (this.signal.aborted) { retire(); return; }
    this.signal.addEventListener("abort", retire, { once: true });
    const pending = save().catch(() => false).then(() => {
      this.signal.removeEventListener("abort", retire);
      if (this.#pending.get(key) === pending) {
        this.#pending.delete(key);
        const draft = remaining();
        if (draft) {
          this.#unsent.delete(key);
          this.#unsent.set(key, draft);
          if (this.#unsent.size > 32) this.#unsent.delete(this.#unsent.keys().next().value!);
        }
      }
      retire();
    });
    this.#pending.set(key, pending);
  }
}
