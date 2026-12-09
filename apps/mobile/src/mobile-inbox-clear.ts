type Attempt = { at: number; accepted: boolean };

/** Observe authoritative pending rows and correlate departures with this screen's confirmed actions. */
export class MobileInboxClear {
  #pending = new Set<string>();
  #actions = new Map<string, Attempt>();
  #departures = new Map<string, Attempt | undefined>();
  constructor(private readonly cleared: (tracker: MobileInboxClear) => void, private readonly now = Date.now) {}
  observe(ids: readonly string[]): void {
    const next = new Set(ids);
    for (const id of next) if (!this.#pending.has(id)) { this.#actions.delete(id); this.#departures.delete(id); }
    for (const id of this.#pending) if (!next.has(id)) this.#departures.set(id, this.#actions.get(id));
    this.#pending = next; this.#evaluate();
  }
  async act(id: string, operation: () => Promise<boolean>): Promise<boolean> {
    if (!this.#pending.has(id)) return operation();
    const attempt: Attempt = { at: this.now(), accepted: false };
    this.#actions.set(id, attempt);
    try { return attempt.accepted = await operation(); }
    finally {
      if (!attempt.accepted && this.#actions.get(id) === attempt) this.#actions.delete(id);
      this.#evaluate();
    }
  }
  reset(): void { this.#pending.clear(); this.#actions.clear(); this.#departures.clear(); }
  #evaluate(): void {
    let waiting = false, invalid = false;
    for (const [id, attempt] of this.#departures) {
      if (!attempt || this.#actions.get(id) !== attempt || this.now() - attempt.at > 30_000) {
        if (this.#pending.size > 0) {
          this.#departures.delete(id);
          if (attempt && this.#actions.get(id) === attempt) this.#actions.delete(id);
        } else {
          invalid = true;
        }
      } else if (!attempt.accepted) {
        waiting = true;
      } else if (this.#pending.size) {
        this.#departures.delete(id);
        this.#actions.delete(id);
      }
    }
    if (this.#pending.size || !this.#departures.size || waiting && !invalid) return;
    this.reset();
    if (!invalid) this.cleared(this);
  }
}
