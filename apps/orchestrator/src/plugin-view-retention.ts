interface RetainedPluginView {
  readonly since: number;
  readonly lastInteraction: number;
  close(): void | Promise<void>;
}

/** One pool per Home. Only inactive plugin views can compete for these two slots. */
export class PluginViewRetention {
  readonly #held = new Set<RetainedPluginView>();

  retain(view: RetainedPluginView): RetainedPluginView | undefined {
    this.#held.add(view);
    if (this.#held.size <= 2) return;
    const oldest = [...this.#held].sort((a, b) => a.lastInteraction - b.lastInteraction || a.since - b.since)[0]!;
    this.#held.delete(oldest);
    return oldest;
  }

  release(view: RetainedPluginView): void { this.#held.delete(view); }
}
