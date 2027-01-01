import type { MobileLinkspanRuntime, MobileLinkspanSurface } from "./mobile-linkspan-runtime";

export interface NotificationRenderer {
  prepareRenderer(occurrence: number, html: string): Promise<void>;
  writeRenderer(occurrence: number, frame: string): Promise<void>;
  closeRenderer(occurrence: number): Promise<void>;
  addListener(event: "onTransportFrame", callback: (value: { occurrence: number; frame: string }) => void): { remove(): void };
}

export function receiveRuntimeFrame(runtime: MobileLinkspanRuntime, surface: MobileLinkspanSurface, raw: string,
  ready: () => void): void {
  if (raw.length > 1_048_576) { runtime.fail(surface); return; }
  let data: unknown;
  try { data = JSON.parse(raw); } catch { runtime.fail(surface); return; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const value = data as Record<string, unknown>;
  if (value["type"] === "ready") ready();
  else if (value["type"] === "failure") runtime.fail(surface);
  else if (value["type"] === "result" && Number.isSafeInteger(value["id"]) && typeof value["success"] === "boolean") {
    runtime.settle(surface, value["id"] as number, value["success"], value["result"], value["code"]);
  }
}

// Subscribe directly to the listener lifetime. React commits and Fabric view
// commands stop while the Activity is paused, including on a background stop.
export function observeNotificationRenderer(runtime: MobileLinkspanRuntime, module: () => NotificationRenderer,
  load: (surface: MobileLinkspanSurface) => Promise<string>): () => void {
  let active: { surface: MobileLinkspanSurface; dispose(): void } | undefined;
  const update = () => {
    const [surface] = runtime.snapshot();
    if (surface === active?.surface) return;
    active?.dispose();
    active = undefined;
    if (!surface) return;
    const { occurrence } = surface;
    let native: NotificationRenderer | undefined, events: { remove(): void } | undefined;
    const current = () => active?.surface === surface;
    const fail = () => { if (current()) runtime.fail(surface); };
    active = { surface, dispose() {
      events?.remove();
      if (native) void native.closeRenderer(occurrence).catch(() => undefined);
    } };
    void load(surface).then(async html => {
      if (!current()) return;
      const host = native = module();
      events = host.addListener("onTransportFrame", frame => {
        if (!current() || frame.occurrence !== occurrence) return;
        receiveRuntimeFrame(runtime, surface, frame.frame, () => {
          runtime.ready(surface, (id, request) => {
            if (current()) void host.writeRenderer(occurrence, JSON.stringify({ id, request })).catch(fail);
          });
        });
      });
      await host.prepareRenderer(occurrence, html);
    }).catch(fail);
  };
  const unsubscribe = runtime.subscribe(update);
  update();
  return () => { unsubscribe(); active?.dispose(); active = undefined; };
}
