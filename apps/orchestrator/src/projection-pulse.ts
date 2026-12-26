/** Full projections coalesce to one pending read; no content or event backlog is retained. */
export class ProjectionPulse {
  #pending = false;
  #closed = false;
  #waiting?: (changed: boolean) => void;
  readonly #aborted = (): void => this.close();
  constructor(private readonly signal: AbortSignal) {
    if (signal.aborted) this.close();
    else signal.addEventListener("abort", this.#aborted, { once: true });
  }
  notify(): void {
    if (this.#closed) return;
    if (this.#waiting) {
      const resolve = this.#waiting; this.#waiting = undefined; resolve(true);
    } else this.#pending = true;
  }
  next(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.#pending) { this.#pending = false; return Promise.resolve(true); }
    return new Promise((resolve) => { this.#waiting = resolve; });
  }
  close(): void {
    this.#closed = true; this.#pending = false;
    this.signal.removeEventListener("abort", this.#aborted);
    this.#waiting?.(false); this.#waiting = undefined;
  }
}
