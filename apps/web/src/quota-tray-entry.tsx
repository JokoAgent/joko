import { createRoot } from "react-dom/client";
import type { QuotaTrayFrame, QuotaTrayAction } from "@joko/contracts";
import { QuotaPanel } from "./quota-tray.js";

declare global {
  interface Window {
    readonly jokoQuotaTray?: {
      subscribe(listener: (frame: QuotaTrayFrame | null) => void): () => void;
      send(revision: number, action: QuotaTrayAction): void;
    };
  }
}

const root = createRoot(document.getElementById("quota")!);
const bridge = window.jokoQuotaTray;
if (bridge) {
  const close = bridge.subscribe(frame => {
    if (!frame) { root.render(null); return; }
    document.documentElement.lang = frame.view.locale;
    root.render(<QuotaPanel frame={frame} send={action => bridge.send(frame.revision, action)} />);
  });
  window.addEventListener("pagehide", close, { once: true });
}
