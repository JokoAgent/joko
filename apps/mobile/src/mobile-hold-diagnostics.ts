import type { MobileDiagnosticsStore } from "./mobile-diagnostics";

interface HoldDiagnosticsModule {
  readonly supportsInterruptionDiagnostics?: boolean;
  addListener(name: "onHoldInterruption", listener: (event: unknown) => void): { remove(): void };
}

function nativeHoldModule(): HoldDiagnosticsModule | null {
  const { requireOptionalNativeModule } = require("expo") as typeof import("expo");
  return requireOptionalNativeModule<HoldDiagnosticsModule>("JokoHoldToTalk");
}

export function observeHoldInterruptions(diagnostics: MobileDiagnosticsStore, load = nativeHoldModule): (() => void) | undefined {
  if (!diagnostics.recordingActive()) return;
  let active = true;
  try {
    const module = load();
    if (module?.supportsInterruptionDiagnostics !== true) return;
    const subscription = module.addListener("onHoldInterruption", event => {
      // The store rechecks recording consent and the strict journal projection for every callback.
      if (!active || !event || typeof event !== "object" || Array.isArray(event)) return;
      diagnostics.record("hold.interrupted", event as Record<string, unknown>);
    });
    return () => {
      active = false;
      try { subscription.remove(); } catch { /* The native view may already be gone. */ }
    };
  } catch {
    // A missing diagnostics listener must never prevent speaking or restoring the draft.
    active = false;
    return;
  }
}
