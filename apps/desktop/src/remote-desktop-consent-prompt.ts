import { randomUUID } from "node:crypto";
import { RemoteDesktopConsentStatus as Status, type DesktopRemoteDesktopConsentPrompt } from "@joko/contracts";

export class RemoteDesktopConsentPromptOwner {
  #pending: { readonly document: string; readonly prompt: DesktopRemoteDesktopConsentPrompt; finish(status: Status): void } | undefined;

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
      const timeout = setTimeout(() => finish(Status.EXPIRED), 38_000);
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
