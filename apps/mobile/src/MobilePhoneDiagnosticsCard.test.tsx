// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { PhoneDiagnosticRequestSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";

import { MobilePhoneDiagnosticsCard, type MobilePhoneDiagnosticsTransport } from "./MobilePhoneDiagnosticsCard";
import { MobileDiagnosticsStore } from "./mobile-diagnostics";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const nativePresses = new WeakMap<HTMLButtonElement, () => void>();
function capturePress(host: HTMLDivElement, label: string) {
  const press = nativePresses.get(host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!);
  expect(press).toBeTypeOf("function");
  return press!;
}

vi.mock("react-native", async () => {
  const { createElement: element } = await import("react");
  return {
    ActivityIndicator: () => element("span", { "aria-label": "Busy" }),
    Switch: (props: { accessibilityLabel: string; value: boolean; disabled?: boolean; onValueChange(value: boolean): void }) =>
      element("input", { type: "checkbox", "aria-label": props.accessibilityLabel, checked: props.value,
        disabled: props.disabled, onChange: () => props.onValueChange(!props.value) }),
    Pressable: (props: { accessibilityLabel: string; accessibilityState?: { checked?: boolean };
      disabled?: boolean; onPress(): void; children: ReactNode }) =>
      element("button", { "aria-label": props.accessibilityLabel, "aria-checked": props.accessibilityState?.checked,
        ref: (button: HTMLButtonElement | null) => { if (button && !props.disabled) nativePresses.set(button, props.onPress); },
        disabled: props.disabled, onClick: props.onPress }, props.children),
    StyleSheet: { create: <T,>(style: T) => style, hairlineWidth: 1 },
    Text: ({ children }: { children: ReactNode }) => element("span", {}, children),
    View: ({ children }: { children: ReactNode }) => element("div", {}, children)
  };
});

const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#555", border: "#aaa",
    accent: "#ff9800", negative: "#b00", brandBackground: "#fff0d0" };

it("keeps enabling recording local until the original phone explicitly shares on its current task", async () => {
  const initial = Date.now();
  let now = initial, stored: string | null = null;
  const diagnostics = new MobileDiagnosticsStore({
    getItem: async () => stored,
    setItem: async (_key, value) => { stored = value; }
  }, undefined, () => now);
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "native-request", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the connection stall.", computerName: "Office", expiresAtMs: BigInt(now + 600_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>(async () => undefined);
  const transport: MobilePhoneDiagnosticsTransport = { ownerKey: "original", read: async () => request, finish };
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
    expect(host.querySelector<HTMLInputElement>('[aria-label="Stop recording automatically after 24 hours"]')?.checked).toBe(true);
    await press("Enable recording");
    expect(diagnostics.snapshot.enabled).toBe(true);
    expect(JSON.parse(stored!).task.autoStop).toBe(true);
    expect(host.textContent).toContain("Since recording started");
    expect(host.textContent).not.toContain("All retained logs");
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

it.each([true, false])("respects the phone's automatic stop choice during a diagnostic retry (%s)", async automatic => {
  vi.useFakeTimers();
  const now = Date.now();
  const diagnostics = new MobileDiagnosticsStore({ getItem: async () => null, setItem: async () => undefined });
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "retry", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(now + 60_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>().mockRejectedValue(new Error("Disconnected"));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = async (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  try {
    await diagnostics.hydrate();
    const render = () => act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read: async () => request, finish }, diagnostics, locale: "en",
      metadata: { appVersion: "0.1.0", platform: "ios" }, colors
    })));
    await render();
    if (!automatic) await press("Stop recording automatically after 24 hours");
    await press("Enable recording");
    await act(async () => root.render(null));
    vi.setSystemTime(now + 86_399_000);
    request.requestId = "next-request";
    request.expiresAtMs = BigInt(Date.now() + 60_000);
    await render();
    act(() => diagnostics.record("js.stall", { elapsedMs: 1_234 }));
    await press("Share diagnostics");
    expect(finish).toHaveBeenCalledOnce();
    vi.setSystemTime(now + 86_400_000);
    await press("Share diagnostics");
    expect(diagnostics.snapshot.enabled).toBe(!automatic);
    expect(finish).toHaveBeenCalledTimes(automatic ? 1 : 2);
    if (automatic) expect(host.textContent).toContain("Enable recording");
    else expect(finish.mock.calls[1]![1]).toBe(finish.mock.calls[0]![1]);
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it.each(["recording", "recent"] as const)("shows the first eligible %s event even when older logs fill the journal", async range => {
  let now = Date.now();
  const enabled = range === "recent";
  const old = { at: now - 31 * 60_000, name: "js.stall", fields: { elapsedMs: 1_234 } };
  const diagnostics = new MobileDiagnosticsStore({
    getItem: async () => JSON.stringify({ version: 1, enabled, events: Array(500).fill(old) }),
    setItem: async () => undefined
  }, undefined, () => now);
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "fresh", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the connection.", computerName: "Office", expiresAtMs: BigInt(now + 60_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>(async () => undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = async (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  try {
    await diagnostics.hydrate();
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read: async () => request, finish }, diagnostics, locale: "en",
      metadata: { appVersion: "0.1.0", platform: "ios" }, colors
    })));
    if (!enabled) await press("Enable recording");
    expect(host.textContent).toContain(enabled ? "Last 30 minutes" : "Since recording started");
    expect(host.textContent).toContain("About 0 KB");
    await press("Share diagnostics");
    expect(host.textContent).toContain("There are no new diagnostic events to share yet.");
    const fresh = { at: ++now, name: "connection.state" as const, fields: { state: "connected", foreground: true } };
    await act(async () => diagnostics.record(fresh.name, fresh.fields));
    expect(diagnostics.snapshot.eventCount).toBe(500);
    expect(host.textContent).toContain("About 1 KB");
    expect(host.textContent).not.toContain("There are no new diagnostic events to share yet.");
    expect(finish).not.toHaveBeenCalled();
    await press("Share diagnostics");
    expect(finish).toHaveBeenCalledOnce();
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[0]![1])).events).toEqual([fresh]);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("retires queued recording decisions when the automatic stop choice or the original task changes", async () => {
  const diagnostics = new MobileDiagnosticsStore({ getItem: async () => null, setItem: async () => undefined });
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "task-recording", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(Date.now() + 60_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>(async () => undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await diagnostics.hydrate();
    const render = (ownerKey: string) => act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey, read: async () => request, finish }, diagnostics, locale: "en", colors,
      metadata: { appVersion: "0.1.0", platform: "ios" }
    })));
    await render("original");
    const toggle = host.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    await act(async () => toggle.click());
    const withoutStop = capturePress(host, "Enable recording");
    await act(async () => toggle.click());
    expect(toggle.checked).toBe(true);
    await act(async () => withoutStop());
    expect(diagnostics.snapshot.enabled).toBe(false);
    const original = capturePress(host, "Enable recording");
    await render("second");
    await act(async () => original());
    expect(diagnostics.snapshot.enabled).toBe(false);
    await act(async () => capturePress(host, "Enable recording")());
    expect(diagnostics.snapshot.enabled).toBe(true);
    expect(finish).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("estimates only the selected journal and drops the previous attachment when narrowing a retry", async () => {
  const now = Date.now();
  const recent = now - 30 * 60_000;
  const events = [recent - 1, recent, now].map(at => ({ at, name: "js.stall", fields: { elapsedMs: 1_234 } }));
  const diagnostics = new MobileDiagnosticsStore({
    getItem: async () => JSON.stringify({ version: 1, enabled: true, events }), setItem: async () => undefined
  }, undefined, () => now);
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "ranges", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(now + 60_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>()
    .mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = async (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  try {
    await diagnostics.hydrate();
    const prepare = vi.spyOn(diagnostics, "taskAttachment");
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read: async () => request, finish }, diagnostics, locale: "en",
      metadata: { appVersion: "0.1.0", platform: "android" }, colors
    })));
    expect(host.textContent).toContain("Last 30 minutes");
    expect(host.textContent).toContain("About 1 KB");
    expect(host.querySelector('[aria-label="Last 30 minutes"]')?.getAttribute("aria-checked")).toBe("true");
    await press("All retained logs");
    expect(prepare).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    await press("Share diagnostics");
    expect(finish).toHaveBeenCalledOnce();
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[0]![1])).events).toEqual(events);
    const retryAll = capturePress(host, "Share diagnostics");
    await press("Last 30 minutes");
    await act(async () => retryAll());
    expect(finish).toHaveBeenCalledOnce();
    await press("All retained logs");
    await act(async () => retryAll());
    expect(finish).toHaveBeenCalledOnce();
    await press("Last 30 minutes");
    await press("Share diagnostics");
    expect(finish).toHaveBeenCalledTimes(2);
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[1]![1])).events).toEqual(events.slice(1));
    expect(host.textContent).toBe("");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("requires a fresh decision and drops hold interruptions when the receiving iOS journal capability disappears", async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const events = [{ at: now, name: "js.stall", fields: { elapsedMs: 100 } },
    { at: now, name: "hold.interrupted", fields: { source: "appBackground", tapMode: true, targetInWindow: true, nativeElapsedMs: 900 } }];
  const diagnostics = new MobileDiagnosticsStore({
    getItem: async () => JSON.stringify({ version: 1, enabled: true, events }), setItem: async () => undefined
  });
  const original = create(PhoneDiagnosticRequestSchema, { requestId: "voice", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check dictation.", computerName: "Office", expiresAtMs: BigInt(now + 60_000),
    supportsHoldInterruption: true });
  const read = vi.fn<MobilePhoneDiagnosticsTransport["read"]>().mockResolvedValueOnce(original)
    .mockResolvedValue({ ...original, supportsHoldInterruption: false });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>()
    .mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await diagnostics.hydrate();
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read, finish }, diagnostics, locale: "en", colors,
      metadata: { appVersion: "0.1.0", platform: "ios" }
    })));
    expect(host.textContent).toContain("Audio and transcripts are excluded");
    await act(async () => capturePress(host, "Share diagnostics")());
    const late = capturePress(host, "Share diagnostics");
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[0]![1])).events).toEqual(events);
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(host.textContent).not.toContain("Audio and transcripts are excluded");
    await act(async () => late());
    expect(finish).toHaveBeenCalledOnce();
    await act(async () => capturePress(host, "Share diagnostics")());
    expect(finish).toHaveBeenCalledTimes(2);
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[1]![1])).events).toEqual(events.slice(0, 1));
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it("drops a prepared attachment and its queued retry when a poll changes the stated purpose", async () => {
  vi.useFakeTimers();
  const now = Date.now();
  const events = [now - 3_600_000, now].map(at => ({ at, name: "js.stall", fields: { elapsedMs: 1_234 } }));
  const diagnostics = new MobileDiagnosticsStore({
    getItem: async () => JSON.stringify({ version: 1, enabled: true, events }), setItem: async () => undefined
  });
  const original = create(PhoneDiagnosticRequestSchema, { requestId: "retry", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(now + 60_000) });
  const replacement = { ...original, purpose: "Inspect the connection." };
  const read = vi.fn<MobilePhoneDiagnosticsTransport["read"]>().mockResolvedValueOnce(original).mockResolvedValue(replacement);
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>()
    .mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await diagnostics.hydrate();
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read, finish }, diagnostics, locale: "en", colors,
      metadata: { appVersion: "0.1.0", platform: "android" }
    })));
    await act(async () => capturePress(host, "All retained logs")());
    await act(async () => capturePress(host, "Share diagnostics")());
    const retry = capturePress(host, "Share diagnostics");
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[0]![1])).events).toEqual(events);
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(host.textContent).toContain(replacement.purpose);
    expect(host.querySelector('[aria-label="Last 30 minutes"]')?.getAttribute("aria-checked")).toBe("true");
    await act(async () => retry());
    expect(finish).toHaveBeenCalledOnce();
    await act(async () => capturePress(host, "Share diagnostics")());
    expect(finish).toHaveBeenCalledTimes(2);
    expect(finish.mock.calls[1]![0]).toEqual(replacement);
    expect(JSON.parse(new TextDecoder().decode(finish.mock.calls[1]![1])).events).toEqual(events.slice(1));
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it("retries a failed local estimate separately from consent and refreshes it at most once in 30 seconds", async () => {
  vi.useFakeTimers();
  const diagnostics = new MobileDiagnosticsStore({ getItem: async () => null, setItem: async () => undefined });
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "size", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(Date.now() + 60_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>().mockResolvedValue(undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await diagnostics.setEnabled(true);
    diagnostics.record("js.stall", { elapsedMs: 1_234 });
    const estimate = vi.spyOn(diagnostics, "estimateTaskAttachment").mockImplementationOnce(() => { throw new Error("Unavailable"); });
    const prepare = vi.spyOn(diagnostics, "taskAttachment");
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read: async () => request, finish }, diagnostics, locale: "zh-CN",
      metadata: { appVersion: "0.1.0", platform: "ios" }, colors
    })));
    expect(host.querySelector('[aria-label="发送诊断日志"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="重新估算大小"]')!.click());
    expect(host.textContent).toContain("约 1 KB");
    expect(host.querySelector('[aria-label="发送诊断日志"]')).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(29_999));
    expect(estimate).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(estimate).toHaveBeenCalledTimes(3);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="拒绝"]')!.click());
    expect(prepare).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledExactlyOnceWith(request, undefined, expect.any(AbortSignal));
    expect(host.textContent).toBe("");
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it.each(["idle", "pressed", "preparing"] as const)("retires an expired phone diagnostic request while %s", async phase => {
  vi.useFakeTimers();
  const now = Date.now();
  const diagnostics = new MobileDiagnosticsStore({ getItem: async () => null, setItem: async () => undefined });
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "expiring", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(now + 4_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>(async () => undefined);
  const read = vi.fn<MobilePhoneDiagnosticsTransport["read"]>().mockResolvedValueOnce(request)
    .mockImplementation(() => new Promise(() => {}));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await diagnostics.hydrate();
    await diagnostics.setEnabled(true);
    const prepare = vi.spyOn(diagnostics, "taskAttachment").mockImplementation(async () => {
      if (phase === "preparing") vi.setSystemTime(now + 4_000);
      return new Uint8Array([1]);
    });
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read, finish }, diagnostics, locale: "en", metadata: { appVersion: "0.1.0", platform: "ios" },
      colors
    })));
    const share = host.querySelector<HTMLButtonElement>('[aria-label="Share diagnostics"]')!;
    expect(share).toBeTruthy();
    if (phase === "idle") {
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(read).toHaveBeenCalledTimes(2);
    } else {
      if (phase === "pressed") vi.setSystemTime(now + 4_000);
      await act(async () => share.click());
    }
    expect(prepare).toHaveBeenCalledTimes(phase === "preparing" ? 1 : 0);
    expect(finish).not.toHaveBeenCalled();
    expect(host.textContent).toBe("");
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it("discards a prepared phone diagnostic journal if the user clears it before retry", async () => {
  const diagnostics = new MobileDiagnosticsStore({ getItem: async () => null, setItem: async () => undefined });
  const request = create(PhoneDiagnosticRequestSchema, { requestId: "retry", revision: 1n, sessionId: "native-task",
    sessionGeneration: 3n, purpose: "Check the stall.", computerName: "Office", expiresAtMs: BigInt(Date.now() + 60_000) });
  const finish = vi.fn<MobilePhoneDiagnosticsTransport["finish"]>().mockRejectedValue(new Error("Disconnected"));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await diagnostics.hydrate();
    await diagnostics.setEnabled(true);
    diagnostics.record("js.stall", { elapsedMs: 1_234 });
    await act(async () => root.render(createElement(MobilePhoneDiagnosticsCard, {
      transport: { ownerKey: "original", read: async () => request, finish }, diagnostics, locale: "en",
      metadata: { appVersion: "0.1.0", platform: "ios" },
      colors
    })));
    const share = host.querySelector<HTMLButtonElement>('[aria-label="Share diagnostics"]')!;
    await act(async () => share.click());
    expect(finish).toHaveBeenCalledOnce();
    await act(async () => diagnostics.clear());
    await act(async () => share.click());
    expect(finish).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
