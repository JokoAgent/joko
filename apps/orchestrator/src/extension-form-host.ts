import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  coerceExtensionFormValues, decodeExtensionFormValues, WatchDesktopExtensionFormsResponseSchema,
  encodeExtensionFormValues, extensionFormMissing, RequestExtensionFormResponseSchema,
  type AnswerDesktopExtensionFormRequest, type WatchDesktopExtensionFormsResponse, type RequestExtensionFormResponse, type ExtensionFormSpec
} from "@joko/contracts";

type WindowOwner = {
  connectionId: string; documentId: string; send: (event: WatchDesktopExtensionFormsResponse) => void; assertCurrent: () => void;
};
type Pending = {
  owner: WindowOwner; id: string; spec: ExtensionFormSpec;
  assertCurrent: () => void; finish: (result?: RequestExtensionFormResponse, answered?: boolean) => void;
};
export const extensionFormError = (errorCode: string): RequestExtensionFormResponse => create(RequestExtensionFormResponseSchema, { errorCode });

/** A form and its answers live only as long as the original installation and foreground Desktop document. */
export class ExtensionFormHost {
  readonly #owners = new Set<WindowOwner>();
  #pending?: Pending;
  readonly #last = new Map<string, number>();
  constructor(private readonly timeoutMs = 600_000, private readonly now = Date.now) {}

  watch(owner: WindowOwner): () => void {
    owner.assertCurrent();
    this.#owners.add(owner);
    return () => {
      this.#owners.delete(owner);
      if (this.#pending?.owner === owner) this.#pending.finish();
    };
  }

  request(extensionId: string, name: string, spec: ExtensionFormSpec, signal: AbortSignal, assertCurrent: () => void): Promise<RequestExtensionFormResponse> {
    assertCurrent(); signal.throwIfAborted();
    if (this.#pending) return Promise.resolve(extensionFormError("BUSY"));
    const now = this.now();
    for (const [id, at] of this.#last) if (now - at >= 1000) this.#last.delete(id);
    if (this.#last.has(extensionId)) return Promise.resolve(extensionFormError("RATE_LIMITED"));
    const owner = this.#currentOwner();
    if (!owner) return Promise.resolve(extensionFormError("UNAVAILABLE"));
    return new Promise(resolve => {
      const id = randomUUID();
      const cancel = () => finish();
      const finish = (result = create(RequestExtensionFormResponseSchema, { outcome: "cancel" }), answered = false) => {
        if (this.#pending?.id !== id) return;
        this.#pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (answered) this.#last.delete(extensionId);
        try { owner.send(create(WatchDesktopExtensionFormsResponseSchema, { requestId: id })); } catch { /* The document already closed. */ }
        resolve(result);
      };
      const timer = setTimeout(cancel, this.timeoutMs);
      timer.unref();
      this.#pending = { id, owner, spec, assertCurrent, finish };
      signal.addEventListener("abort", cancel, { once: true });
      this.#last.set(extensionId, now);
      try { owner.send(create(WatchDesktopExtensionFormsResponseSchema, { requestId: id, spec, extensionName: name })); }
      catch {
        this.#owners.delete(owner);
        this.#last.delete(extensionId);
        finish(extensionFormError("UNAVAILABLE"));
      }
    });
  }

  #currentOwner(): WindowOwner | undefined {
    for (const owner of [...this.#owners].reverse()) {
      try { owner.assertCurrent(); return owner; }
      catch { this.#owners.delete(owner); }
    }
    return undefined;
  }

  answer(connectionId: string, answer: AnswerDesktopExtensionFormRequest): boolean {
    const current = this.#pending;
    if (!current || connectionId !== current.owner.connectionId
      || answer.documentId !== current.owner.documentId || answer.requestId !== current.id) return false;
    try { current.owner.assertCurrent(); current.assertCurrent(); }
    catch { current.finish(); return false; }
    if (answer.outcome === "submit" && answer.values) {
      const values = coerceExtensionFormValues(current.spec.fields, decodeExtensionFormValues(answer.values));
      if (!extensionFormMissing(current.spec.fields, values)) {
        current.finish(create(RequestExtensionFormResponseSchema, { outcome: "submit", values: encodeExtensionFormValues(values) }), true);
        return true;
      }
    } else if (answer.outcome === "action" && current.spec.action) {
      current.finish(create(RequestExtensionFormResponseSchema, { outcome: "action", actionId: current.spec.action.id }), true);
      return true;
    }
    current.finish(undefined, answer.outcome === "cancel");
    return true;
  }
}
