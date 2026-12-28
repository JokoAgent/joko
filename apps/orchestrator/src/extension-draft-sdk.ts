/** Embedded only in a surface explicitly granted draft access. The parent
 * identifies the calling frame and revalidates the surface for every result. */
export function extensionDraftSdk(surfaceId: string): string {
  return `...(() => {
    const connect = (request, port) => parent.postMessage({
      type: "joko:task-draft", surfaceId: ${JSON.stringify(surfaceId)}, request
    }, "*", [port]);
    const draft = request => new Promise((resolve, reject) => {
      const {port1, port2} = new MessageChannel();
      const close = () => { clearTimeout(timer); port1.close(); };
      const timer = setTimeout(() => { close(); reject(new Error("draft_unavailable")); }, 15000);
      port1.onmessage = ({data}) => {
        close();
        if (data.error) reject(new Error(data.error));
        else resolve(data.result);
      };
      try { connect(request, port2); }
      catch (error) { close(); reject(error); }
    });
    const watchDraft = (listener, onError) => {
      if (typeof listener !== "function") throw new TypeError("Invalid draft listener");
      const {port1, port2} = new MessageChannel();
      let active = true;
      const stop = () => {
        if (active) { active = false; port1.postMessage("stop"); port1.close(); }
      };
      port1.onmessage = ({data}) => {
        if (!active) return;
        if (data.error) { stop(); onError?.(new Error(data.error)); }
        else listener(data.result);
      };
      connect({mode: "watch"}, port2);
      return stop;
    };
    return {draft, watchDraft};
  })(),`;
}
