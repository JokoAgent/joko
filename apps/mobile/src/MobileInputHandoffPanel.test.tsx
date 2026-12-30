// @vitest-environment jsdom
import { act, createElement, forwardRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputHandoffPicture, InputHandoffSnapshot, InputHandoffSubmission } from "@joko/contracts";
import type { MobileInputHandoffApi } from "./mobile-input-handoff";

const native = vi.hoisted(() => ({ state: "active", share: vi.fn(async (_picture: InputHandoffPicture, current: () => boolean, _paused: () => boolean) => current()), listeners: new Set<(value: string) => void>(), copy: vi.fn(async () => true), image: vi.fn(async () => {}), open: vi.fn(async () => {}) }));
vi.mock("react-native-svg", () => ({
  default: ({ children, accessibilityLabel }: { children?: ReactNode; accessibilityLabel: string }) =>
    createElement("svg", { "aria-label": accessibilityLabel }, children),
  Rect: "rect"
}));
vi.mock("./mobile-input-handoff-share", () => ({ shareMobileInputHandoffQr: native.share }));
vi.mock("expo-clipboard", () => ({ setStringAsync: native.copy, setImageAsync: native.image }));
vi.mock("react-native", () => {
  const box = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
  return { View: box, ScrollView: box, KeyboardAvoidingView: box,
    Text: ({ children, onPress, accessibilityRole, style }: { children?: ReactNode; onPress?: () => void; accessibilityRole?: string; style?: unknown }) =>
      createElement("span", { onClick: onPress, role: accessibilityRole, "data-style": JSON.stringify(style) }, children),
    Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => visible ? createElement("div", { role: "dialog" }, children) : null,
    Pressable: ({ children, onPress, onLayout, disabled, accessibilityLabel }: { children?: ReactNode; onPress?: (event: unknown) => void; onLayout?: (event: unknown) => void; disabled?: boolean; accessibilityLabel?: string }) =>
      createElement("button", { onClick: () => {
        onLayout?.({ nativeEvent: { layout: { width: 200, height: 100 } } });
        onPress?.({ nativeEvent: { locationX: 100, locationY: 25 } });
      }, disabled, "aria-label": accessibilityLabel }, children),
    Image: ({ source, accessibilityLabel }: { source: { uri: string }; accessibilityLabel: string }) => createElement("img", { src: source.uri, alt: accessibilityLabel }),
    TextInput: forwardRef<HTMLInputElement, { value?: string; onChangeText?: (value: string) => void; accessibilityLabel?: string; secureTextEntry?: boolean;
      autoComplete?: string; textContentType?: string; editable?: boolean; onSubmitEditing?: () => void }>((props, ref) => createElement("input", { ref, value: props.value,
        "aria-label": props.accessibilityLabel, type: props.secureTextEntry ? "password" : "text", autoComplete: props.autoComplete, "data-content-type": props.textContentType,
        disabled: props.editable === false, onChange: (event: React.ChangeEvent<HTMLInputElement>) => props.onChangeText?.(event.target.value), onKeyDown: (event: React.KeyboardEvent) => { if (event.key === "Enter") props.onSubmitEditing?.(); } })),
    Platform: { OS: "android" }, StyleSheet: { create: (value: unknown) => value }, Linking: { openURL: native.open },
    AppState: { get currentState() { return native.state; }, addEventListener: (_event: string, listener: (state: string) => void) => {
      native.listeners.add(listener); return { remove: () => native.listeners.delete(listener) };
    } }
  };
});
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children) }));
import { MobileInputHandoffPanel } from "./MobileInputHandoffPanel";

const colors = { background: "#fff", surface: "#fafafa", ink: "#111", muted: "#666", border: "#ccc", accent: "#d80", negative: "#c00", brandBackground: "#fff4df" };
const step: InputHandoffSnapshot = { kind: "input_handoff", requestId: "request", revision: 1, phase: "ready", remoteInput: true, purpose: "Sign in", source: { app: "Browser", origin: "https://login.example.test" }, stepNumber: 1,
  controls: [{ id: "username", kind: "text", label: "Account", contentType: "username" }, { id: "password", kind: "text", label: "Password", contentType: "password" },
    { id: "otp", kind: "text", label: "Code", contentType: "one-time-code" }] };
const picture: InputHandoffPicture = { mime: "image/jpeg", width: 200, height: 100, data: "/9j/" };
let root: Root, host: HTMLDivElement;
function api(snapshot = step, ownerKey = "owner-one"): MobileInputHandoffApi {
  return { ownerKey, sessionId: "session", deviceId: "phone", isCurrent: () => true, ownsSharedQrFile: () => true, list: vi.fn(async () => [snapshot]),
    openLiveView: vi.fn<MobileInputHandoffApi["openLiveView"]>(), decide: vi.fn(async () => true), submit: vi.fn(async () => true), picture: vi.fn(async () => picture) };
}
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); native.state = "active"; native.copy.mockClear(); native.image.mockClear(); native.open.mockClear(); native.share.mockClear();
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); native.listeners.clear(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
async function render(value: MobileInputHandoffApi) { await act(async () => root.render(createElement(MobileInputHandoffPanel, { api: value, colors, locale: "en" }))); }

it("keeps unavailable input requests readable over a wallpaper", async () => {
  const owner = api();
  vi.mocked(owner.list).mockRejectedValue(new Error("offline"));
  for (const canvas of ["transparent", undefined]) {
    await act(async () => root.render(createElement(MobileInputHandoffPanel, { api: owner, colors: { ...colors, canvas }, locale: "en" })));
    const text = host.querySelector("span");
    expect(text?.textContent).toBe("Input requests are temporarily unavailable.");
    expect(JSON.parse(text!.getAttribute("data-style")!).backgroundColor).toBe(canvas ? colors.surface : undefined);
  }
});
async function click(label: string) { const target = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`); expect(target, label).not.toBeNull(); await act(async () => target!.click()); }
async function type(label: string, value: string) { const target = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value); target.dispatchEvent(new Event("input", { bubbles: true })); }); }

describe("native mobile input handoff owner surface", () => {
  it("retries only the current QR read without refreshing the request or presenting a form", async () => {
    const original: InputHandoffSnapshot = { ...step, picture: true, qr: "scan" };
    const owner = api(original);
    const next = { ...picture, qr: { text: "current-code" } };
    vi.mocked(owner.picture).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(picture).mockResolvedValueOnce(next);
    await render(owner);
    await click("View sign-in QR code");
    for (const attempt of [1, 2]) {
      expect(owner.picture).toHaveBeenCalledTimes(attempt);
      expect(host.querySelector("input, img")).toBeNull();
      expect(host.textContent).not.toMatch(/Reading this window|Return to form|Enter only/);
      await click("Retry");
    }
    expect(owner.picture).toHaveBeenLastCalledWith(original, expect.any(AbortSignal));
    expect(host.textContent).not.toMatch(/Retry|could not be loaded/);
    await click("Copy QR content");
    expect(native.copy).toHaveBeenCalledExactlyOnceWith("current-code");
    expect(owner.decide).not.toHaveBeenCalled();
    expect(owner.submit).not.toHaveBeenCalled();
  });
  it("retires the previous code's copy result and cancels an outstanding private picture read on takeover", async () => {
    vi.useFakeTimers();
    try {
      const original: InputHandoffSnapshot = { ...step, picture: true, controls: [], qr: "scan" };
      const owner = api(original), copy = Promise.withResolvers<boolean>(), read = Promise.withResolvers<InputHandoffPicture>();
      native.copy.mockReturnValueOnce(copy.promise);
      vi.mocked(owner.picture).mockResolvedValueOnce({ ...picture, qr: { text: "old" } })
        .mockResolvedValueOnce({ ...picture, qr: { text: "current" } }).mockReturnValueOnce(read.promise);
      await render(owner);
      await click("View sign-in QR code");
      await click("Copy QR content");
      const refresh = async (value: InputHandoffSnapshot) => {
        vi.mocked(owner.list).mockResolvedValue([value]);
        await act(() => vi.advanceTimersByTimeAsync(1000));
      };
      await refresh({ ...original, revision: 2 });
      await act(async () => copy.resolve(false));
      expect(host.textContent).not.toContain("Copy did not finish.");
      await click("Copy QR content");
      expect(native.copy).toHaveBeenLastCalledWith("current");
      expect(host.textContent).toContain("Copied.");
      await refresh({ ...original, revision: 3 });
      expect(host.textContent).not.toContain("Copied.");
      const signal = vi.mocked(owner.picture).mock.calls[2]![1];
      await refresh({ ...original, revision: 4, holder: { deviceId: "other" } });
      expect(signal.aborted).toBe(true);
      await act(async () => read.resolve({ ...picture, qr: { text: "late" } }));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(owner.submit).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("opens only the requested private input window and discards a late owner reply", async () => {
    const stepWithWindow = { ...step, liveView: true as const };
    const first = api(stepWithWindow), opened = vi.fn();
    const target = { requestId: step.requestId, peer: { targetDeviceId: "desk" }, isCurrent: () => true } as Awaited<ReturnType<MobileInputHandoffApi["openLiveView"]>>;
    vi.mocked(first.openLiveView).mockResolvedValue(target);
    const display = (owner: MobileInputHandoffApi) => act(async () => root.render(createElement(MobileInputHandoffPanel,
      { api: owner, colors, locale: "en", onOpenWindow: opened })));
    await display(first);
    await click("View input window");
    expect(first.openLiveView).toHaveBeenCalledWith(stepWithWindow, expect.any(AbortSignal));
    expect(opened).toHaveBeenCalledExactlyOnceWith(target);
    let resolve!: (target: Awaited<ReturnType<MobileInputHandoffApi["openLiveView"]>>) => void;
    vi.mocked(first.openLiveView).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await click("View input window");
    await display(api(step, "other-owner"));
    await act(async () => resolve(target));
    expect(opened).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain("View input window");
  });
  it("opens only the authorized account QR, refreshes the original challenge and cancels the last revision", async () => {
    vi.useFakeTimers();
    try {
      const url = "https://accounts.google.com/v3/signin/continue?plt=synthetic&authuser=&continue=" +
        encodeURIComponent("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini");
      const original: InputHandoffSnapshot = { ...step, controls: [], picture: true, qr: "scan", accountVerification: true,
        source: { app: "Antigravity", origin: "https://accounts.google.com" } };
      const held = api({ ...original, holder: { deviceId: "another" } }, "other");
      await render(held);
      expect(held.picture).not.toHaveBeenCalled(); expect(host.querySelector('[role="dialog"]')).toBeNull();
      const account = api(original);
      vi.mocked(account.picture).mockResolvedValue({ accountVerification: true, qr: { url, text: url } });
      await render(account);
      const dialog = () => host.querySelector('[role="dialog"]')!;
      const press = async (label: string) => {
        const button = dialog().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        expect(button, label).not.toBeNull(); await act(async () => button.click());
      };
      expect(account.picture).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal));
      expect(dialog().querySelectorAll('svg[aria-label="Current sign-in QR code"] rect').length).toBeGreaterThan(100);
      expect(host.innerHTML).not.toContain("plt=synthetic");
      expect(host.querySelector("input")).toBeNull();
      expect(host.textContent).not.toMatch(/Copy QR|Share QR/);
      expect(native.open).not.toHaveBeenCalled();
      await press("Current sign-in QR code");
      expect(native.open).toHaveBeenCalledExactlyOnceWith(url);
      await press("Check account");
      expect(account.decide).toHaveBeenCalledExactlyOnceWith(original, "done", expect.any(AbortSignal));
      await press("Refresh step");
      expect(account.decide).toHaveBeenLastCalledWith(original, "refresh", expect.any(AbortSignal));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(account.picture).toHaveBeenCalledOnce();
      const updated = { ...original, revision: 2 }, next = url.replace("synthetic", "renewed");
      vi.mocked(account.list).mockResolvedValue([updated]);
      vi.mocked(account.picture).mockResolvedValue({ accountVerification: true, qr: { url: next, text: next } });
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(account.picture).toHaveBeenCalledTimes(2);
      await press("Open on this device · accounts.google.com");
      expect(native.open).toHaveBeenLastCalledWith(next);
      await press("Cancel input");
      expect(account.decide).toHaveBeenLastCalledWith(updated, "cancel", expect.any(AbortSignal));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(account.submit).not.toHaveBeenCalled(); expect(native.share).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("claims a private form once without sending its values, waits after acceptance and reopens only a fresh step", async () => {
    vi.useFakeTimers();
    const owner = api(), list = vi.mocked(owner.list);
    const refresh = async (value: InputHandoffSnapshot) => {
      list.mockResolvedValue([value]);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
    };
    try {
      await render(owner); await click("Fill on this device");
      expect(owner.decide).not.toHaveBeenCalled();
      await type("Account", "first-private"); await type("Password", "second-private");
      expect(owner.decide).toHaveBeenCalledExactlyOnceWith(step, "claim", expect.any(AbortSignal));
      expect(JSON.stringify(vi.mocked(owner.decide).mock.calls)).not.toContain("private");
      const held = { ...step, revision: 2, holder: { deviceId: owner.deviceId } };
      await refresh(held);
      expect(host.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("second-private");
      await click("Fill and continue");
      expect(owner.submit).toHaveBeenCalledOnce();
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      await refresh({ ...held, revision: 3 });
      expect(host.textContent).not.toContain("Fill on this device");
      await refresh({ ...held, revision: 4, phase: "working", controls: [] });
      expect(host.querySelector("input")).toBeNull();
      await refresh({ ...held, revision: 5, stepNumber: 2, controls: [step.controls[2]!] });
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Code"]')?.value).toBe("");
      expect(owner.submit).toHaveBeenCalledOnce();
      await refresh({ ...step, revision: 6, holder: { deviceId: "other" } });
      expect(host.querySelector("input")).toBeNull();
      await click("Take over on this device");
      await refresh({ ...held, revision: 7 });
      expect(host.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
    } finally { vi.useRealTimers(); }
  });

  it.each(["before", "after"])("reopens a clean private form when an origin change arrives %s the receipt", async order => {
    vi.useFakeTimers();
    const owner = api();
    let finish!: () => void;
    vi.mocked(owner.submit).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(true); }));
    const retry = async () => {
      vi.mocked(owner.list).mockResolvedValue([{ ...step, revision: 3, failure: "origin_changed",
        source: { app: "Browser", origin: "https://new.example.test" } }]);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
    };
    try {
      await render(owner); await click("Fill on this device"); await type("Password", "old-private");
      await click("Fill and continue");
      if (order === "before") await retry();
      await act(async () => finish());
      if (order === "after") await retry();
      expect(host.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
      expect(host.textContent).toContain("The page changed.");
      await type("Password", "new-private"); await click("Fill and continue");
      expect(owner.submit).toHaveBeenCalledTimes(2);
      expect(vi.mocked(owner.submit).mock.calls[1]?.[1].expectedRevision).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it("uses system password and SMS AutoFill fields and clears an uncertain submission without replay", async () => {
    const source = api(), submitted: InputHandoffSubmission[] = [];
    vi.mocked(source.submit).mockImplementation(async (_snapshot, value) => { submitted.push(structuredClone(value)); throw new Error("Synthetic uncertain result"); });
    await render(source); await click("Fill on this device");
    expect(host.querySelector('input[aria-label="Password"]')?.getAttribute("type")).toBe("password");
    expect(host.querySelector('input[aria-label="Password"]')?.getAttribute("autocomplete")).toBe("password");
    expect(host.querySelector('input[aria-label="Code"]')?.getAttribute("data-content-type")).toBe("oneTimeCode");
    await type("Password", "synthetic-private-password"); await click("Fill and continue");
    expect(submitted).toMatchObject([{ values: { password: "synthetic-private-password" }, action: { kind: "submit" } }]);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Password"]')!.value).toBe("");
    expect(source.submit).toHaveBeenCalledOnce(); expect(host.textContent).toContain("could not be confirmed");
    expect(host.textContent).not.toContain("synthetic-private-password"); expect(host.textContent).not.toContain("live view");
  });
  it("destroys drafts on background and owner changes, then ignores old private image replies", async () => {
    const first = api(); await render(first); await click("Fill on this device"); await type("Password", "old-secret");
    await act(async () => { native.state = "background"; for (const listener of [...native.listeners]) listener(native.state); });
    expect(host.querySelector("input")).toBeNull(); expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => { native.state = "active"; for (const listener of [...native.listeners]) listener(native.state); });
    await click("Fill on this device"); expect(host.querySelector<HTMLInputElement>('input[aria-label="Password"]')!.value).toBe("");
    let finish!: (value: InputHandoffPicture) => void;
    const old = api({ ...step, picture: true }, "old-owner"); vi.mocked(old.picture).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render(old); await click("Fill on this device"); const next = api(step, "new-owner"); await render(next);
    await act(async () => finish(picture)); expect(host.querySelector("img")).toBeNull(); expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(old.submit).not.toHaveBeenCalled(); await click("Fill on this device"); expect(host.querySelector<HTMLInputElement>('input[aria-label="Password"]')!.value).toBe("");
  });
  it("retires the panel on a chooser pause but retains only the original task's admitted share", async () => {
    const owner = api({ ...step, picture: true, qr: "scan" });
    let authorized = true;
    owner.ownsSharedQrFile = () => authorized;
    vi.mocked(owner.picture).mockResolvedValue({ ...picture, qr: { text: "example" } });
    let finish!: (ok: boolean) => void;
    native.share.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await render(owner);
    await click("View sign-in QR code");
    await click("Share QR image");
    const [, current, paused] = native.share.mock.calls[0]!;
    expect(current()).toBe(true);
    expect(paused()).toBe(false);
    await act(async () => { native.state = "background"; for (const listener of [...native.listeners]) listener(native.state); });
    expect(host.querySelector("img")).toBeNull();
    expect(current()).toBe(false);
    expect(paused()).toBe(true);
    await act(async () => { native.state = "active"; for (const listener of [...native.listeners]) listener(native.state); });
    expect(current()).toBe(false);
    expect(paused()).toBe(true);
    authorized = false;
    expect(paused()).toBe(false);
    await act(async () => finish(false));
    expect(owner.picture).toHaveBeenCalledOnce();
    expect(owner.submit).not.toHaveBeenCalled();
  });
  it("keeps held steps read-only until a value-less claim and offers QR and device-code actions only from checked links", async () => {
    const held = api({ ...step, holder: { deviceId: "another-phone" } }); await render(held);
    expect(host.querySelector('button[aria-label="Fill on this device"]')).toBeNull(); await click("Take over on this device");
    expect(held.decide).toHaveBeenCalledWith(expect.objectContaining({ requestId: "request" }), "claim", expect.any(AbortSignal));
    const qr = api({ ...step, picture: true, qr: "scan" }, "qr-owner"); vi.mocked(qr.picture).mockResolvedValue({ ...picture, qr: { text: "https://login.example.test/qr", url: "https://login.example.test/qr" } });
    await render(qr); expect(qr.picture).not.toHaveBeenCalled(); await click("View sign-in QR code"); expect(host.querySelector("input")).toBeNull(); expect(host.querySelector("img")?.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/");
    await click("Share QR image");
    expect(native.share).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: "/9j/" }), expect.any(Function), expect.any(Function));
    const stillCurrent = native.share.mock.calls[0]![1];
    expect(stillCurrent()).toBe(true);
    await click("Copy QR image"); expect(native.image).toHaveBeenCalledExactlyOnceWith("/9j/");
    await click("Open on this device · login.example.test"); expect(native.open).toHaveBeenCalledExactlyOnceWith("https://login.example.test/qr");
    await click("Current sign-in QR code");
    expect(qr.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "request" }),
      { expectedRevision: 1, action: { kind: "tap", x: 0.5, y: 0.25 }, values: {} }, expect.any(AbortSignal));
    const code = api({ ...step, controls: [], deviceCode: { code: "ABCD-EFGH", url: "https://login.example.test/device", origin: "https://login.example.test" } }, "device-owner");
    await render(code); expect(stillCurrent()).toBe(false); await click("Fill on this device"); expect(host.textContent).toContain("ABCD-EFGH"); expect(host.querySelector("input")).toBeNull();
    await click("Copy code"); expect(native.copy).toHaveBeenCalledExactlyOnceWith("ABCD-EFGH");
  });
});
