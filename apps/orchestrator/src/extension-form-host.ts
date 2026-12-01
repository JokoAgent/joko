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
  assertCurrent: () => void; finish: (result?: RequestExtensionFormResponse) => void;
};
export const extensionFormError = (errorCode: string): RequestExtensionFormResponse => create(RequestExtensionFormResponseSchema, { errorCode });

/** A form and its answers live only as long as the original installation and foreground Desktop document. */
export class ExtensionFormHost {
  #owner?: WindowOwner;
  #pending?: Pending;
  readonly #last = new Map<string, number>();
  constructor(private readonly timeoutMs = 600_000, private readonly now = Date.now) {}

  watch(owner: WindowOwner): () => void {
    owner.assertCurrent();
    this.#owner = owner;
    return () => {
      if (this.#pending?.owner === owner) this.#pending.finish();
      if (this.#owner === owner) this.#owner = undefined;
    };
  }

  request(extensionId: string, name: string, spec: ExtensionFormSpec, signal: AbortSignal, assertCurrent: () => void): Promise<RequestExtensionFormResponse> {
    assertCurrent(); signal.throwIfAborted();
    const now = this.now();
    for (const [id, at] of this.#last) if (now - at >= 1000) this.#last.delete(id);
    const limited = this.#last.has(extensionId);
    this.#last.set(extensionId, now);
    if (limited) return Promise.resolve(extensionFormError("RATE_LIMITED"));
    if (this.#pending) return Promise.resolve(extensionFormError("BUSY"));
    const owner = this.#owner;
    if (!owner) return Promise.resolve(extensionFormError("UNAVAILABLE"));
    try { owner.assertCurrent(); } catch { return Promise.resolve(extensionFormError("UNAVAILABLE")); }
    return new Promise(resolve => {
      const id = randomUUID();
      const cancel = () => finish();
      const finish = (result = create(RequestExtensionFormResponseSchema, { outcome: "cancel" })) => {
        if (this.#pending?.id !== id) return;
        this.#pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.#last.set(extensionId, this.now());
        try { owner.send(create(WatchDesktopExtensionFormsResponseSchema, { requestId: id })); } catch { /* The document already closed. */ }
        resolve(result);
      };
      const timer = setTimeout(cancel, this.timeoutMs);
      timer.unref();
      this.#pending = { id, owner, spec, assertCurrent, finish };
      signal.addEventListener("abort", cancel, { once: true });
      try { owner.send(create(WatchDesktopExtensionFormsResponseSchema, { requestId: id, spec, extensionName: name })); }
      catch { finish(extensionFormError("UNAVAILABLE")); }
    });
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
        current.finish(create(RequestExtensionFormResponseSchema, { outcome: "submit", values: encodeExtensionFormValues(values) }));
        return true;
      }
    } else if (answer.outcome === "action" && current.spec.action) {
      current.finish(create(RequestExtensionFormResponseSchema, { outcome: "action", actionId: current.spec.action.id }));
      return true;
    }
    current.finish();
    return true;
  }
}
