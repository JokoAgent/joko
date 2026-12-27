import { randomUUID } from "node:crypto";
import { RemoteDesktopConsentStatus as Status, type DesktopRemoteDesktopConsentPrompt } from "@joko/contracts";

const consentLifetime = 45_000;

function displayText(value: string): string {
  const characters = Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim());
  return characters.length > 200 ? characters.slice(0, 200).join("") + "…" : characters.join("");
}

interface ConsentRequest {
  readonly document: string;
  readonly peer: string;
  readonly signal: AbortSignal;
  readonly purpose: string;
  readonly current: () => boolean;
  readonly focused: () => boolean;
  readonly lookup: () => Promise<string | undefined>;
  readonly publish: (prompt: DesktopRemoteDesktopConsentPrompt | undefined) => void;
  readonly enable: (assertCurrent: () => void) => Promise<boolean>;
}

export class RemoteDesktopConsentPromptOwner {
  #pending: { readonly document: string; readonly prompt: DesktopRemoteDesktopConsentPrompt; finish(status: Status): void } | undefined;
  #active?: AbortController;
  readonly #prompted = new Map<string, number>();

  cancel(): void { this.#active?.abort(); }

  /** Reserve through publication, including both asynchronous identity reads. */
  async request(input: ConsentRequest): Promise<Status> {
    const now = Date.now();
    const purpose = displayText(input.purpose);
    if (!purpose || input.purpose.length > 500 || !input.peer || input.signal.aborted || !input.current()) return Status.UNAVAILABLE;
    for (const [peer, until] of this.#prompted) if (until <= now) this.#prompted.delete(peer);
    if (this.#active || this.#prompted.has(input.peer) || this.#prompted.size >= 64) return Status.BUSY;
    const active = this.#active = new AbortController();
    const expires = now + consentLifetime;
    const expire = setTimeout(() => active.abort(), consentLifetime);
    const signal = AbortSignal.any([active.signal, input.signal]);
    const current = () => !signal.aborted && Date.now() < expires && input.current();
    const unavailable = () => Date.now() >= expires ? Status.EXPIRED : Status.UNAVAILABLE;
    let publicationStarted = false;
    try {
      const name = await input.lookup();
      if (!name || !displayText(name) || !current()) return unavailable();
      this.#prompted.set(input.peer, Date.now() + 60_000);
      const result = await this.ask(input.document, displayText(name), purpose, signal, input.publish);
      if (!current()) return unavailable();
      if (result !== Status.ENABLED) return result;
      if (!input.focused() || await input.lookup() !== name || !current() || !input.focused()) return unavailable();
      const enabled = await input.enable(() => {
        if (!current() || !input.focused()) throw new Error("Remote Desktop confirmation retired.");
        publicationStarted = true;
      });
      return publicationStarted && enabled && current() ? Status.ENABLED : Status.OUTCOME_UNKNOWN;
    } catch {
      return publicationStarted ? Status.OUTCOME_UNKNOWN : unavailable();
    } finally {
      clearTimeout(expire);
      this.#active = undefined;
    }
  }

  read(document: string): DesktopRemoteDesktopConsentPrompt | undefined {
    return this.#pending?.document === document ? this.#pending.prompt : undefined;
  }

  ask(document: string, controllerName: string, purpose: string, signal: AbortSignal,
    publish: (prompt: DesktopRemoteDesktopConsentPrompt | undefined) => void): Promise<Status> {
    if (signal.aborted) return Promise.resolve(Status.UNAVAILABLE);
    if (this.#pending) return Promise.resolve(Status.BUSY);
    return new Promise(resolve => {
      const prompt = Object.freeze({ requestId: randomUUID(), controllerName, purpose });
      const abort = () => finish(Status.UNAVAILABLE);
      const finish = (status: Status) => {
        if (this.#pending?.prompt !== prompt) return;
        this.#pending = undefined;
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        try { publish(undefined); } catch { /* The owning document retired. */ }
        resolve(status);
      };
      const timeout = setTimeout(() => finish(Status.EXPIRED), consentLifetime);
      this.#pending = { document, prompt, finish };
      signal.addEventListener("abort", abort, { once: true });
      try { publish(prompt); } catch { finish(Status.UNAVAILABLE); }
    });
  }

  answer(document: string, requestId: string, approve: boolean): boolean {
    const pending = this.#pending;
    if (pending?.document !== document || pending.prompt.requestId !== requestId) return false;
    pending.finish(approve ? Status.ENABLED : Status.DECLINED);
    return true;
  }
}
