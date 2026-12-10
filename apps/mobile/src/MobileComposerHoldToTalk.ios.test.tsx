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
