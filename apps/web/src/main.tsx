import { StrictMode } from "react";
import { captureProviderSharingInvitation, readProviderSharingInvitation } from "./provider-sharing-invitation.js";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/jetbrains-mono";
import { isDesktopRemoteDesktopViewerWindow } from "./remote-desktop-viewer-window.js";
import "./styles.css";
import { installDesktopLinkspanBindings } from './desktop-linkspan-binding.js';
import {
  connectDesktopActivationClickPreference,
  installCurrentWindowActivationClickGuard
} from "./window-activation-click.js";

const APP_STARTUP_RETRY = "joko.web-app-startup-retried";

captureProviderSharingInvitation(window.location, window.history);
const disposeDesktopLinkspanBindings = installDesktopLinkspanBindings();
const disposeActivationClickGuard = installCurrentWindowActivationClickGuard(window);
const disconnectActivationClickPreference = connectDesktopActivationClickPreference(window.jokoDesktop, window);
window.addEventListener("pagehide", () => {
  disposeDesktopLinkspanBindings();
  disposeActivationClickGuard();
  disconnectActivationClickPreference();
}, { once: true });

const root = document.getElementById("root");
if (root === null) throw new Error("Missing application root.");

if (isDesktopRemoteDesktopViewerWindow(window.location)) {
  void import("./components/DesktopRemoteDesktopViewerWindow.js").then(({ DesktopRemoteDesktopViewerWindow }) => {
    createRoot(root).render(<StrictMode><DesktopRemoteDesktopViewerWindow /></StrictMode>);
  });
} else if (new URLSearchParams(window.location.search).get("globalVoiceOverlay") === "1") {
  void import("./components/GlobalVoiceOverlay.js").then(({ GlobalVoiceOverlay }) => {
    const fixture = import.meta.env.DEV ? globalVoiceOverlayFixture(new URLSearchParams(window.location.search).get("fixture")) : undefined;
    createRoot(root).render(<StrictMode><GlobalVoiceOverlay initialStatus={fixture} /></StrictMode>);
  });
} else if (import.meta.env.DEV && window.location.pathname === "/__visual-harness__") {
  void import("./dev/VisualHarness.js").then(({ VisualHarness }) => {
    createRoot(root).render(<StrictMode><VisualHarness /></StrictMode>);
  });
} else {
  void import("./App.js").then(({ App }) => {
    try { window.sessionStorage.removeItem(APP_STARTUP_RETRY); } catch { /* Storage can be unavailable. */ }
    createRoot(root).render(<StrictMode><App /></StrictMode>);
  }, (error: unknown) => recoverAppStartup(root, error));
}

function recoverAppStartup(root: HTMLElement, error: unknown): void {
  const reload = (): void => {
    const invitation = readProviderSharingInvitation();
    if (invitation === undefined) window.location.reload();
    else window.location.replace(invitation);
  };
  if (error instanceof TypeError && /^(Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b)/iu.test(error.message)) {
    try {
      // Reload the document so the browser fetches the failed module graph again.
      if (window.sessionStorage.getItem(APP_STARTUP_RETRY) === null) {
        window.sessionStorage.setItem(APP_STARTUP_RETRY, "1");
        const timer = window.setTimeout(reload, 500);
        window.addEventListener("pagehide", () => window.clearTimeout(timer), { once: true });
        return;
      }
    } catch { /* The reload control remains usable without storage. */ }
  }
  const chinese = root.ownerDocument.documentElement.lang === "zh-CN" || /^zh(?:-|$)/iu.test(window.navigator.language);
  createRoot(root).render(<section className="error-boundary error-boundary--app" role="alert">
    <div className="error-boundary__copy"><h1>{chinese ? "Joko 无法加载" : "Joko could not load"}</h1></div>
    <div className="error-boundary__actions"><button type="button" className="button button--primary" onClick={reload}>
      {chinese ? "重新加载 Joko" : "Reload Joko"}
    </button></div>
  </section>);
}

function globalVoiceOverlayFixture(value: string | null): JokoDesktopGlobalVoiceStatus | undefined {
  if (value === "listening") return { state: "listening", generation: "1", transcript: "This transcription stays on one line while the active application keeps focus." };
  if (value === "submitting") return { state: "submitting", generation: "1", transcript: "Finishing the current transcription…" };
  if (value === "error") return { state: "error", generation: "1", errorKind: "insertion" };
  return undefined;
}
