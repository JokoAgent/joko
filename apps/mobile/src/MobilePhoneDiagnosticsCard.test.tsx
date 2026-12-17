// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { PhoneDiagnosticRequestSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";

import { MobilePhoneDiagnosticsCard, type MobilePhoneDiagnosticsTransport } from "./MobilePhoneDiagnosticsCard";
import { MobileDiagnosticsStore } from "./mobile-diagnostics";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native", async () => {
  const { createElement: element } = await import("react");
  return {
    ActivityIndicator: () => element("span", { "aria-label": "Busy" }),
    Pressable: (props: { accessibilityLabel: string; disabled?: boolean; onPress(): void; children: ReactNode }) =>
      element("button", { "aria-label": props.accessibilityLabel, disabled: props.disabled, onClick: props.onPress }, props.children),
    StyleSheet: { create: <T,>(style: T) => style, hairlineWidth: 1 },
    Text: ({ children }: { children: ReactNode }) => element("span", {}, children),
    View: ({ children }: { children: ReactNode }) => element("div", {}, children)
  };
});

it("keeps enabling recording local until the original phone explicitly shares on its current task", async () => {
  const initial = 2_000_000_000_000;
  let now = initial, stored: string | null = null;
  const diagnostics = new MobileDiagnosticsStore({
    getItem: async () => stored,
    setItem: async (_key, value) => { stored = value; }
  }, undefined, () => now);
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "native-request", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the connection stall.", computerName: "Office", expiresAtMs: BigInt(now + 600_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>(async () => undefined);
  const transport: MobilePhoneDiagnosticsTransport = { ownerKey: "original", read: async () => request, finish };
  const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#555", border: "#aaa",
    accent: "#ff9800", negative: "#b00", brandBackground: "#fff0d0" };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = async (label: string) => {
    const button = host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  try {
    await act(async () => {
      await diagnostics.hydrate();
      root.render(createElement(MobilePhoneDiagnosticsCard, { transport, diagnostics, colors, locale: "en",
        metadata: { appVersion: "0.1.0", platform: "android" } }));
    });
    expect(host.textContent).toContain("Office requests phone diagnostics");
    expect(host.textContent).toContain(request.purpose);
    await press("Enable recording");
    expect(diagnostics.snapshot.enabled).toBe(true);
    expect(finish).not.toHaveBeenCalled();
    await press("Share diagnostics");
    expect(finish).not.toHaveBeenCalled();
    await act(async () => {
      now += 1;
      diagnostics.record("js.stall", { elapsedMs: 1_234 });
    });
    await press("Share diagnostics");
    expect(finish).toHaveBeenCalledOnce();
    const [selected, bytes, signal] = finish.mock.calls[0]!;
    expect(selected).toEqual(request);
    expect(ArrayBuffer.isView(bytes)).toBe(true);
    expect(signal.aborted).toBe(false);
    expect(bytes && JSON.parse(new TextDecoder().decode(bytes)).events).toEqual([
      { at: initial + 1, name: "js.stall", fields: { elapsedMs: 1_234 } }
    ]);
    expect(host.textContent).toBe("");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
