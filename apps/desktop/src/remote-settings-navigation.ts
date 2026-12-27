import { randomUUID } from "node:crypto";
import { parseTaskSettingsLink } from "@joko/contracts";

interface Navigation {
  readonly document: string;
  readonly link: string;
  readonly signal: AbortSignal;
  current(): boolean;
  publish(id: string, link?: string): void;
}

/** One transient request in the current Main Document. A replacement page
 * cannot reclaim it, and a view acknowledgement is not reusable. */
export class RemoteSettingsNavigation {
  #pending?: {
    id: string;
    document: string;
    claimed: boolean;
    current(): boolean;
    finish(mounted: boolean): void;
  };

  open(input: Navigation): Promise<boolean> {
    if (this.#pending || input.signal.aborted || !input.current() || !parseTaskSettingsLink(input.link)) return Promise.resolve(false);
    const id = randomUUID();
    const until = Date.now() + 8_000;
    const current = () => {
      try { return !input.signal.aborted && Date.now() < until && input.current(); }
      catch { return false; }
    };
    return new Promise(resolve => {
      const cancel = () => finish(false);
      const finish = (mounted: boolean) => {
        if (this.#pending?.id !== id) return;
        this.#pending = undefined;
        clearInterval(guard);
        input.signal.removeEventListener("abort", cancel);
        if (!mounted) {
          try { input.publish(id); } catch { /* The original window retired. */ }
        }
        resolve(mounted);
      };
      const guard = setInterval(() => { if (!current()) cancel(); }, 100);
      this.#pending = { id, document: input.document, claimed: false, current, finish };
      input.signal.addEventListener("abort", cancel, { once: true });
      try { input.publish(id, input.link); }
      catch { cancel(); }
    });
  }

  claim(document: string, id: string): boolean {
    const offer = this.#pending;
    if (!offer || offer.id !== id || offer.document !== document || offer.claimed || !offer.current()) return false;
    offer.claimed = true;
    return true;
  }

  finish(document: string, id: string, mounted: boolean): boolean {
    const offer = this.#pending;
    if (!offer || offer.id !== id || offer.document !== document || !offer.claimed) return false;
    const accepted = mounted && offer.current();
    offer.finish(accepted);
    return accepted;
  }
}
