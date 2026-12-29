// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { emptyMobileComposerDraft, plainTextMobileComposerDraft } from "./mobile-composer-document";
import { emptyHoldToTalkDraft, type MobileHoldToTalkProps } from "./mobile-hold-to-talk";

const probe = vi.hoisted(() => ({
  target: undefined as { enabled: boolean; onHoldStart(): void; onOutcome(event: { nativeEvent: unknown }): void } | undefined,
  state: { currentState: "active" },
  availability: vi.fn(async () => "ready")
}));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => ({ availability: probe.availability }) }));
vi.mock("expo-modules-core", () => ({ requireNativeViewManager: () => (target: typeof probe.target) => {
  probe.target = target;
  return null;
} }));
vi.mock("react-native", () => ({ AppState: probe.state, StyleSheet: { absoluteFill: {} }, processColor: (value: string) => value }));

describe("iOS composer dictation", () => {
  it("observes only opted-in interruptions, ignores late callbacks and rejects transcripts, IDs and out-of-range fields", async () => {
    const { observeHoldInterruptions } = await import("./mobile-hold-diagnostics");
    const { MobileDiagnosticsStore } = await import("./mobile-diagnostics");
    let saved: string | null = null;
    const diagnostics = new MobileDiagnosticsStore({ getItem: async () => saved, setItem: async (_, value) => { saved = value; } });
    const remove = vi.fn(), addListener = vi.fn((_name: string, _listener: (event: unknown) => void) => ({ remove }));
    const load = vi.fn(() => ({ supportsInterruptionDiagnostics: true, addListener }));
    await diagnostics.hydrate();
    expect(observeHoldInterruptions(diagnostics, load)).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    await diagnostics.setEnabled(true);
    expect(observeHoldInterruptions(diagnostics, () => ({ addListener }))).toBeUndefined();
    expect(observeHoldInterruptions(diagnostics, () => { throw new Error("unavailable"); })).toBeUndefined();
    const stop = observeHoldInterruptions(diagnostics, load);
    expect(addListener).toHaveBeenCalledExactlyOnceWith("onHoldInterruption", expect.any(Function));
    const emit = addListener.mock.calls[0]![1];
    const fields = { source: "windowDetached", tapMode: false, targetInWindow: false, nativeElapsedMs: 200, touchElapsedMs: 504 };
    emit(fields);
    const resumed = { ...fields, source: "touchCancelled", targetInWindow: true, resumed: true, touchX: 47, touchY: 820,
      touchTravel: 13, touchRadius: 12, touchCount: 2, windowWidth: 430, windowHeight: 932 };
    emit(resumed);
    for (const extra of [{ source: "gestureCancelled" }, { targetInWindow: false }, { resumed: "true" }, { tapMode: true },
      { touchElapsedMs: undefined }, { touchX: 0.1 }, { touchY: Number.NaN }, { touchRadius: -1 }, { touchTravel: Infinity },
      { touchCount: 0 }, { touchCount: 65 }, { windowWidth: 65_536 }, { windowHeight: undefined }, { finger: "private" }]) {
      emit({ ...resumed, ...extra });
    }
    for (const extra of [{ source: "private" }, { holdId: "ABCDEF12" }, { text: "private" }, { audioReason: 1 },
      { resumed: true }, { touchRadius: 15 },
      { tapMode: true }, { nativeElapsedMs: 1.1 }, { touchElapsedMs: -1 }, { targetInWindow: "true" },
      { source: "audioInterruption", audioReason: 256 }, { nativeElapsedMs: 86_400_001 }]) emit({ ...fields, ...extra });
    stop!();
    expect(remove).toHaveBeenCalledOnce();
    emit(fields);
    await diagnostics.flush();
    expect(JSON.parse(saved!).events).toEqual([fields, resumed].map(fields => ({ name: "hold.interrupted", at: expect.any(Number), fields })));
    expect(diagnostics.hasTaskEvents("recent")).toBe(false);
    expect(diagnostics.hasTaskEvents("recent", true)).toBe(true);
    const metadata = { platform: "ios" as const, appVersion: "1" };
    expect(await diagnostics.taskAttachment(metadata)).toBeUndefined();
    const bytes = await diagnostics.taskAttachment(metadata, "recent", true);
    expect(bytes?.byteLength).toBeGreaterThan(0);
    expect(diagnostics.estimateTaskAttachment(metadata, "recent", true)).toBe(bytes?.byteLength);
  });

  it("only starts on a completely empty composer", () => {
    const empty = emptyMobileComposerDraft();
    expect(emptyHoldToTalkDraft(empty)).toBe(true);
    expect(emptyHoldToTalkDraft(plainTextMobileComposerDraft(" "))).toBe(false);
    for (const key of ["atoms", "attachments", "mentions", "slashCommands"]) {
      expect(emptyHoldToTalkDraft({ ...empty, [key]: [{}] })).toBe(false);
    }
  });

  it("consumes each release once, restores interrupted speech and discards results from a former owner", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { MobileComposerHoldToTalk } = await import("./MobileComposerHoldToTalk.ios");
    const root = createRoot(document.createElement("div"));
    const onText = vi.fn(), onError = vi.fn(), onAvailabilityChange = vi.fn();
    const props: MobileHoldToTalkProps = { ownerKey: "first", enabled: true, locale: "en", onText, onError, onAvailabilityChange,
      theme: { background: "#fff", border: "#aaa", chip: "#fff", focus: "#ff9800", placeholder: "#888", text: "#111", textSecondary: "#666" } };
    const render = (next: MobileHoldToTalkProps) => act(async () => root.render(createElement(MobileComposerHoldToTalk, next)));
    const finish = (kind: string, text = "  Send tomorrow  ") => act(() => probe.target!.onOutcome({ nativeEvent: { kind, text } }));
    try {
      await render(props);
      expect(onAvailabilityChange).toHaveBeenLastCalledWith(true);
      probe.target!.onHoldStart();
      finish("send"); finish("send");
      expect(onText.mock.calls).toEqual([["send", "Send tomorrow"]]);
      probe.target!.onHoldStart(); finish("edit");
      expect(onText).toHaveBeenLastCalledWith("edit", "Send tomorrow");
      probe.target!.onHoldStart(); finish("cancelled");
      probe.target!.onHoldStart();
      probe.state.currentState = "background"; finish("send");
      expect(onText).toHaveBeenLastCalledWith("restore", "Send tomorrow");
      probe.state.currentState = "active";
      probe.target!.onHoldStart(); finish("interrupted");
      probe.target!.onHoldStart();
      await render({ ...props, ownerKey: "second" });
      finish("send");
      expect(onText).toHaveBeenCalledTimes(4);
      probe.target!.onHoldStart();
      act(() => probe.target!.onOutcome({ nativeEvent: { kind: "failed", reason: "micDenied" } }));
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("Settings"));
    } finally {
      act(() => root.unmount());
      probe.state.currentState = "active";
      vi.unstubAllGlobals();
    }
  });
});
