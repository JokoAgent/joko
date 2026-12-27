interface Anchor {
  id: string;
  expires: number;
  corrections: number;
  animated: boolean;
  correct(offset: number): void;
}

/** Coordinates are relative to the list, which already excludes the header, composer and keyboard. */
export class MobileMessageFocus {
  readonly cells = new Map<string, number>();
  #viewport = 0;
  #content = 0;
  #offset?: number;
  #anchor?: Anchor;
  #frame?: number;
  #interrupted?: string;
  reducedMotion = true;

  get lead() { return Math.min(48, Math.max(16, Math.round(this.#viewport * 0.08))); }

  resize(height: number, content = this.#content) {
    if (Number.isFinite(height) && height > 0) this.#viewport = height;
    if (Number.isFinite(content) && content > 0) this.#content = content;
    this.#reconcile();
  }
  scroll(offset: number, height: number, content: number) {
    if (Number.isFinite(offset)) this.#offset = offset;
    if (height !== this.#viewport || content !== this.#content) this.resize(height, content);
    if (this.#anchor?.animated) {
      const target = this.#target(this.#anchor.id);
      if (target !== undefined && Math.abs(offset - target) <= 2) this.settled();
    }
  }
  content(height: number) { this.resize(this.#viewport, height); }

  measure(id: string, top: number, height: number) {
    if (Number.isFinite(top) && Number.isFinite(height) && height > 0) this.cells.set(id, top);
    else this.cells.delete(id);
    if (id === this.#anchor?.id) this.#reconcile();
  }

  #target(id: string) {
    const top = this.cells.get(id);
    if (top === undefined || !this.#viewport || !this.#content) return;
    return Math.max(0, Math.min(top - this.lead, this.#content - this.#viewport));
  }

  start(key: string, id: string, correct: Anchor["correct"]) {
    this.cancel();
    if (this.interrupted(key)) return;
    this.#interrupted = undefined;
    const target = this.#target(id);
    // Initial, far and unmeasured jumps must not animate across a virtualized history.
    const animated = !this.reducedMotion && this.#offset !== undefined && target !== undefined
      && Math.abs(target - this.#offset) <= 1.5 * this.#viewport;
    this.#anchor = { id, correct, animated, expires: Date.now() + 1800, corrections: 0 };
    return { animated, viewPosition: 0, viewOffset: this.lead };
  }

  settled() {
    if (!this.#anchor?.animated) return;
    this.#anchor.animated = false;
    this.#reconcile();
  }
  interrupted(key: string) { return this.#interrupted === key; }
  cancel(interrupted?: string) {
    if (interrupted) this.#interrupted = interrupted;
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    this.#anchor = undefined;
  }

  #reconcile() {
    if (!this.#anchor || this.#anchor.animated || this.#frame !== undefined) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = undefined;
      const anchor = this.#anchor;
      if (!anchor) return;
      if (Date.now() > anchor.expires || anchor.corrections >= 20) { this.cancel(); return; }
      const target = this.#target(anchor.id);
      if (target === undefined || this.#offset !== undefined && Math.abs(target - this.#offset) <= 2) return;
      anchor.corrections++;
      anchor.correct(target);
    });
  }
}
