import { DraftError, findExtensionDraft } from "./extension-draft.js";

/** Only the calling frame can supply a reply port. Keep the editor captured
 * across asynchronous permission checks, including append and subscriptions. */
export function bindExtensionDraftBridge(
  document: Document, owner: string, surfaceId: string,
  currentFrame: () => Window | null | undefined, authorize: (signal: AbortSignal) => Promise<boolean>
) {
  const lifetime = new AbortController();
  const open = new Set<() => void>();
  const receive = (event: MessageEvent) => {
    const source = currentFrame();
    if (!source || event.source !== source || event.origin !== "null" || event.data?.type !== "joko:task-draft"
      || event.data.surfaceId !== surfaceId || event.ports.length !== 1) return;
    const port = event.ports[0]!;
    const draft = findExtensionDraft(document, owner);
    const request: unknown = event.data.request;
    if (!draft || open.size >= 16 || !request || typeof request !== "object" || Array.isArray(request) || !("mode" in request)) {
      port.postMessage({ error: "draft_unavailable" });
      port.close();
      return;
    }
    const watch = request.mode === "watch";
    let unsubscribe: (() => void) | undefined;
    let validating = false;
    const close = () => {
      open.delete(close);
      unsubscribe?.();
      port.close();
    };
    open.add(close);
    port.onmessage = close;
    const deliver = async () => {
      if (validating || !open.has(close)) return;
      validating = true;
      try {
        const allowed = await authorize(lifetime.signal);
        if (!open.has(close)) return;
        if (!allowed || currentFrame() !== source || findExtensionDraft(document, owner) !== draft)
          throw new DraftError("draft_unavailable");
        // Read after authorization so changes during the lookup coalesce into
        // the latest metadata. Writes compare against this same live revision.
        const result = watch ? draft.snapshot() : draft.apply(request);
        port.postMessage({ result });
        if (!watch) close();
      } catch (error) {
        if (open.has(close)) port.postMessage({ error: error instanceof DraftError ? error.message : "draft_unavailable" });
        close();
      } finally { validating = false; }
    };
    if (watch) unsubscribe = draft.subscribe(() => void deliver());
    void deliver();
  };
  document.defaultView?.addEventListener("message", receive);
  return () => {
    lifetime.abort();
    document.defaultView?.removeEventListener("message", receive);
    for (const close of open) close();
  };
}
