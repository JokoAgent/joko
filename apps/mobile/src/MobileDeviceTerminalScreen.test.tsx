// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Code, ConnectError, type Client } from "@connectrpc/connect";
import { EndpointTrustError } from "@joko/connection-transport/trust";
import { create } from "@bufbuild/protobuf";
import {
  CapabilitySupport, DeviceTerminalService, TerminalSchema, TerminalStatus, TerminalUpdateKind, WatchTerminalResponseSchema,
  type WatchTerminalResponse
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileDeviceTerminalScreen } from "./MobileDeviceTerminalScreen";
import type { MobileClient, MobileState } from "./mobile-client";
import type { MobileSettingsColors } from "./MobileSettingsScreen";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const native = vi.hoisted(() => ({
  commands: vi.fn(), clipboard: vi.fn(async () => "pasted"), clear: vi.fn(),
  lifecycle: new Set<(value: string) => void>(),
  web: undefined as { testID?: string; source: { html: string }; dataDetectorTypes?: unknown; onMessage: (event: { nativeEvent: { data: string } }) => void } | undefined,
  input: undefined as { onChangeText: (value: string) => void; secureTextEntry: boolean; value?: string;
    onSubmitEditing: (event: { nativeEvent: { text: string } }) => void } | undefined
}));
vi.mock("expo-crypto", async () => ({ randomUUID: (await import("node:crypto")).randomUUID }));
vi.mock("expo-clipboard", () => ({ getStringAsync: native.clipboard }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
vi.mock("./MobileKeyboardAvoidingView", async () => {
  const { createElement } = await import("react");
  return {
    useMobileKeyboardState: () => ({ visible: true, height: 324 }),
    MobileKeyboardAvoidingView: ({ keyboard, consumedBottomInset, children }: {
      keyboard: { height: number }; consumedBottomInset: number; children: ReactNode
    }) => createElement("div", { "data-avoidance": keyboard.height - consumedBottomInset }, children)
  };
});
vi.mock("react-native", async () => {
  const { createElement, forwardRef, useImperativeHandle } = await import("react");
  return {
    AppState: { currentState: "active", addEventListener: (_kind: string, handler: (value: string) => void) => {
      native.lifecycle.add(handler); return { remove() { native.lifecycle.delete(handler); } };
    } },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: <T,>(style: T) => style },
    View: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
    ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
    Text: ({ children }: { children?: ReactNode }) => createElement("span", {}, children),
    Pressable: ({ onPress, children, accessibilityLabel, disabled }: { onPress: () => void; children?: ReactNode; accessibilityLabel: string; disabled?: boolean }) =>
      createElement("button", { onClick: onPress, "aria-label": accessibilityLabel, disabled }, children),
    TextInput: forwardRef((_props: NonNullable<typeof native.input> & { editable: boolean }, ref) => {
      native.input = _props;
      useImperativeHandle(ref, () => ({ focus() {}, clear: native.clear }));
      return createElement("input", { readOnly: !_props.editable, "aria-label": "Terminal input" });
    })
  };
});
vi.mock("react-native-webview", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { WebView: forwardRef((props: NonNullable<typeof native.web>, ref) => {
    native.web = props;
    useImperativeHandle(ref, () => ({ injectJavaScript(source: string) {
      const message = JSON.parse(source.slice("window.jokoDeviceTerminal?.(".length, -"); true;".length));
      native.commands(message);
      if (message.kind === "frame") queueMicrotask(() => deliver(message.token, { kind: "rendered", id: message.id }));
    } }));
    return null;
  }) };
});

const target = { targetDeviceId: "desktop-0586" };
const terminal = create(TerminalSchema, {
  id: "original-native-pty", targetId: target.targetDeviceId, sessionId: "", generation: 18n,
  columns: 80, rows: 24, shellLabel: "Original shell", status: TerminalStatus.RUNNING
});
const reference = { ...target, terminalId: terminal.id, generation: terminal.generation };
const colors = { background: "#ffffff", ink: "#17120a", muted: "#59595d", border: "#a9a9ae", accent: "#ff9800" } as MobileSettingsColors;
let mount: Root | undefined;
let container: HTMLDivElement;
afterEach(async () => {
  await act(async () => mount?.unmount());
  vi.useRealTimers();
  mount = undefined;
  container?.remove();
  native.commands.mockClear();
});

describe("mobile device terminal", () => {
  it("recovers transient capability and list reads on the same computer before opening exactly one terminal", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.api.getDeviceTerminalCapabilities.mockRejectedValueOnce(new ConnectError("link interrupted", Code.Unavailable));
    f.api.listDeviceTerminals.mockRejectedValueOnce(new ConnectError("read deadline", Code.DeadlineExceeded));
    const stream = new TerminalFrames();
    stream.frame(1n, terminal, "ready");
    f.streams.push(stream);
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    expect(button("Send").disabled).toBe(true);
    expect(f.api.getDeviceTerminalCapabilities).toHaveBeenCalledOnce();
    expect(f.api.createDeviceTerminal).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(f.api.getDeviceTerminalCapabilities).toHaveBeenCalledTimes(2);
    expect(f.api.listDeviceTerminals).toHaveBeenCalledTimes(2);
    for (const method of [f.api.getDeviceTerminalCapabilities, f.api.listDeviceTerminals]) {
      for (const call of [1, 2]) expect(method).toHaveBeenNthCalledWith(call, target, expect.objectContaining({ signal: expect.anything() }));
    }
    expect(f.api.createDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.watchDeviceTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ terminal: reference }), expect.anything());
    expect(button("Send").disabled).toBe(false);
    expect(f.api.writeDeviceTerminal).not.toHaveBeenCalled();
    await press("Up");
    expect(f.api.writeDeviceTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ terminal: reference, data: "\x1b[A" }), expect.anything());
  });

  it("recovers a transient first keepalive only for the confirmed terminal before claiming a view", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.api.keepDeviceTerminalAlive.mockRejectedValueOnce(new ConnectError("link interrupted", Code.Unavailable));
    const stream = new TerminalFrames();
    stream.frame(1n, terminal, "ready");
    f.streams.push(stream);
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    expect(button("Send").disabled).toBe(true);
    expect(f.api.watchDeviceTerminal).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(f.api.keepDeviceTerminalAlive).toHaveBeenCalledTimes(2);
    for (const i of [1, 2]) expect(f.api.keepDeviceTerminalAlive).toHaveBeenNthCalledWith(i, { terminal: reference }, expect.anything());
    expect(f.api.createDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.watchDeviceTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ terminal: reference }), expect.anything());
    expect(f.api.claimDeviceTerminalView).toHaveBeenCalledOnce();
    expect(f.api.writeDeviceTerminal).not.toHaveBeenCalled();
    expect(button("Send").disabled).toBe(false);
  });

  it.each(["retired", "unmounted", "denied", "unavailable"])("fences the initial terminal keepalive when %s", async reason => {
    vi.useFakeTimers();
    const f = fixture();
    f.api.keepDeviceTerminalAlive.mockRejectedValue(new ConnectError("private reason",
      reason === "denied" ? Code.PermissionDenied : Code.Unavailable));
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    if (reason === "retired") f.active = false;
    if (reason === "unmounted") await act(async () => { mount!.unmount(); mount = undefined; });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(f.api.keepDeviceTerminalAlive).toHaveBeenCalledTimes(reason === "unavailable" ? 3 : 1);
    expect(f.api.createDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.watchDeviceTerminal).not.toHaveBeenCalled();
    expect(f.api.claimDeviceTerminalView).not.toHaveBeenCalled();
    expect(f.api.writeDeviceTerminal).not.toHaveBeenCalled();
    if (reason === "unavailable") {
      expect(container.textContent).toContain("Could not confirm the original terminal.");
      expect(container.textContent).not.toContain("private reason");
    }
  });

  it.each(["background", "retired", "unmounted"])("cancels a pending terminal discovery read on %s", async reason => {
    vi.useFakeTimers();
    const f = fixture();
    f.api.listDeviceTerminals.mockRejectedValueOnce(new ConnectError("retryable", Code.Unavailable));
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    expect(f.api.listDeviceTerminals).toHaveBeenCalledOnce();
    await act(async () => {
      if (reason === "background") { for (const listener of native.lifecycle) listener("background"); }
      if (reason === "retired") f.active = false;
      if (reason === "unmounted") { mount!.unmount(); mount = undefined; }
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(f.api.listDeviceTerminals).toHaveBeenCalledOnce();
    expect(f.api.createDeviceTerminal).not.toHaveBeenCalled();
    expect(f.api.writeDeviceTerminal).not.toHaveBeenCalled();
  });

  it.each([new ConnectError("denied", Code.PermissionDenied), new ConnectError("revoked", Code.Unauthenticated),
    new ConnectError("trust", Code.Unavailable, undefined, undefined, new EndpointTrustError())])(
    "does not retry the first read after a terminal authorization or identity failure ($rawMessage)", async error => {
      vi.useFakeTimers();
      const f = fixture();
      f.api.getDeviceTerminalCapabilities.mockRejectedValueOnce(error);
      await render(f);
      await act(async () => deliver(browserToken(), { kind: "ready" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
      expect(button("Send").disabled).toBe(true);
      expect(f.api.getDeviceTerminalCapabilities).toHaveBeenCalledOnce();
      expect(f.api.listDeviceTerminals).not.toHaveBeenCalled();
      expect(f.api.createDeviceTerminal).not.toHaveBeenCalled();
    });

  it("bounds consecutive setup failures and reports the failed read without exposing its details", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.api.listDeviceTerminals.mockRejectedValue(new ConnectError("private connection", Code.Unavailable));
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(f.api.getDeviceTerminalCapabilities).toHaveBeenCalledOnce();
    expect(f.api.listDeviceTerminals).toHaveBeenCalledTimes(3);
    expect(f.api.createDeviceTerminal).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Could not load the terminals on this computer.");
    expect(container.textContent).not.toContain("private connection");
    expect(button("Reconnect").disabled).toBe(false);
  });

  it("leaves fast typing to the native editor and writes the exact command once across resize, Send and Return", async () => {
    const f = fixture();
    const stream = new TerminalFrames();
    f.streams.push(stream);
    stream.frame(1n, terminal, "bash", 3n);
    await render(f);
    const token = browserToken();
    await act(async () => deliver(token, { kind: "ready" }));
    await vi.waitFor(() => expect(button("Send").disabled).toBe(false));
    const command = "cat /Users/runner/work/original.txt";
    native.clear.mockClear();
    await act(async () => {
      for (let i = 1; i <= 16; i++) native.input!.onChangeText(command.slice(0, i));
      deliver(token, { kind: "size", columns: 45, rows: 18 });
    });
    expect(native.input!.value).toBeUndefined();
    expect(f.api.writeDeviceTerminal).not.toHaveBeenCalled();
    await act(async () => { native.input!.onChangeText(command); button("Send").click(); });
    expect(native.clear).toHaveBeenCalledOnce();
    await act(async () => native.input!.onChangeText("echo xyz"));
    await press("Backspace");
    expect(native.input!.value).toBe("echo xy");
    await act(async () => native.input!.onSubmitEditing({ nativeEvent: { text: "echo xyz!" } }));
    await press("Ctrl");
    await act(async () => native.input!.onChangeText("c"));
    expect(native.clear).toHaveBeenCalledTimes(3);
    await press("Up");
    expect(f.api.writeDeviceTerminal.mock.calls.map(([request]) => request.data)).toEqual([command + "\r", "echo xyz!\r", "\x03", "\x1b[A"]);
  });

  it("uses the bundled isolated display, sends native input in order and reconnects using the last applied original cursor", async () => {
    const f = fixture();
    const first = new TerminalFrames();
    f.streams.push(first);
    f.api.claimDeviceTerminalView.mockResolvedValueOnce({ accepted: false, appearanceRevision: 4n });
    first.frame(10n, terminal, "initial", 3n);
    first.frame(11n, terminal, "view settled", 4n);
    await render(f);
    expect(native.web!.source.html).toContain("connect-src 'none'");
    expect(native.web!.testID).toBe("deviceTerminal.output");
    expect(native.web!.dataDetectorTypes).toEqual(["none"]);
    expect(native.web!.source.html).toContain("jokoDeviceTerminalRuntime");
    expect(native.web!.source.html).toContain(".xterm");
    const token = browserToken();
    await act(async () => deliver("another-page", { kind: "ready" }));
    expect(f.api.watchDeviceTerminal).not.toHaveBeenCalled();
    await act(async () => deliver(token, { kind: "ready" }));
    await vi.waitFor(() => expect(button("Send").disabled).toBe(false));
    const composer = button("Send").closest('[data-avoidance="290"]');
    expect(composer?.querySelector("input")).toBe(document.querySelector("input"));
    const viewId = f.api.watchDeviceTerminal.mock.calls[0]![0].appearance.viewId;
    expect(f.api.keepDeviceTerminalAlive).toHaveBeenCalledWith({ terminal: reference }, expect.anything());
    expect(f.api.claimDeviceTerminalView.mock.calls.map(([request]) => request.expectedAppearanceRevision)).toEqual([3n, 4n]);

    await act(async () => deliver(token, { kind: "size", columns: 117, rows: 29 }));
    expect(f.api.resizeDeviceTerminal).toHaveBeenCalledWith({ terminal: reference, viewId, columns: 117, rows: 29 }, expect.anything());
    await press("Secure input");
    expect(native.input!.secureTextEntry).toBe(true);
    await act(async () => native.input!.onChangeText("native-only"));
    await press("Send");
    await press("Up");
    expect(f.api.writeDeviceTerminal.mock.calls.map(([request]) => [request.terminal, request.writerId, request.inputSequence, request.data]))
      .toEqual([[reference, viewId, 1n, "native-only\r"], [reference, viewId, 2n, "\x1b[A"]]);
    expect(native.input!.secureTextEntry).toBe(false);
    expect(native.commands.mock.calls.some(([message]) => JSON.stringify(message).includes("native-only"))).toBe(false);
    await act(async () => first.frame(12n, undefined, "original output"));
    expect(native.commands).toHaveBeenCalledWith(expect.objectContaining({ kind: "frame", data: "original output" }));

    f.active = false;
    await render(f, "offline");
    expect(button("Send").disabled).toBe(true);
    const next = new TerminalFrames();
    next.frame(13n, terminal, "retained original output", 5n);
    f.streams.push(next);
    f.api.listDeviceTerminals.mockResolvedValue({ terminals: [terminal] });
    f.active = true;
    await render(f);
    await vi.waitFor(() => expect(button("Send").disabled).toBe(false));
    expect(f.api.watchDeviceTerminal.mock.calls[1]![0]).toMatchObject({ terminal: reference, afterSequence: 12n });
    expect(f.api.createDeviceTerminal).toHaveBeenCalledOnce();
    await act(async () => next.end(new ConnectError("grant retired", Code.PermissionDenied)));
    await vi.waitFor(() => expect(button("Send").disabled).toBe(true));
    expect(native.commands).toHaveBeenCalledWith(expect.objectContaining({ kind: "discard" }));
  });

  it("keeps the original terminal ended when a keyboard resize fails during close", async () => {
    const f = fixture();
    const original = new TerminalFrames();
    original.frame(1n, terminal, "ready");
    f.streams.push(original);
    await render(f);
    const token = browserToken();
    await act(async () => deliver(token, { kind: "ready" }));
    await vi.waitFor(() => expect(button("Send").disabled).toBe(false));
    let failSize!: () => void, finish!: () => void;
    f.api.resizeDeviceTerminal.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      failSize = () => reject(new ConnectError("View retired", Code.NotFound));
    }));
    f.api.closeDeviceTerminal.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({}); }));
    await act(async () => deliver(token, { kind: "size", columns: 60, rows: 14 }));
    await press("Close terminal");
    await act(async () => { failSize(); deliver(token, { kind: "size", columns: 60, rows: 30 }); });
    await act(async () => finish());
    expect(container.textContent).toContain("Terminal ended.");
    expect(container.textContent).not.toContain("interrupted");
    expect(button("New terminal").disabled).toBe(false);
    expect(f.api.resizeDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.closeDeviceTerminal).toHaveBeenCalledExactlyOnceWith({ terminal: reference }, expect.anything());
    expect(native.commands).toHaveBeenCalledWith(expect.objectContaining({ kind: "discard" }));
  });

  it("closes only once when leaving while the original explicit close is pending", async () => {
    const f = fixture();
    const original = new TerminalFrames();
    original.frame(1n, terminal, "ready");
    f.streams.push(original);
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    let finish!: () => void;
    f.api.closeDeviceTerminal.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({}); }));
    await press("Close terminal");
    await act(async () => { mount!.unmount(); mount = undefined; });
    finish();
    expect(f.api.closeDeviceTerminal).toHaveBeenCalledOnce();
  });

  it("rechecks the same generation after a lost close response without starting another shell", async () => {
    const f = fixture();
    const original = new TerminalFrames();
    original.frame(1n, terminal, "ready");
    f.streams.push(original);
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    f.api.closeDeviceTerminal.mockRejectedValueOnce(new ConnectError("receipt lost", Code.Unavailable));
    await press("Close terminal");
    expect(container.textContent).toContain("Could not confirm terminal closure.");
    expect(button("Send").disabled).toBe(true);
    expect(button("New terminal")).toBeNull();
    f.api.listDeviceTerminals.mockResolvedValue({ terminals: [{ ...terminal, generation: terminal.generation + 1n }] });
    await press("Reconnect");
    expect(container.textContent).toContain("Terminal ended.");
    expect(container.textContent).not.toContain("Original shell");
    expect(button("Close terminal")).toBeNull();
    expect(native.commands).toHaveBeenCalledWith(expect.objectContaining({ kind: "discard" }));
    expect(f.api.listDeviceTerminals).toHaveBeenCalledTimes(2);
    expect(f.api.watchDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.createDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.closeDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.writeDeviceTerminal).not.toHaveBeenCalled();
  });

  it.each([false, true])("retries a lost creation receipt with its original size and request ID (listed shells: %s)", async listed => {
    const f = fixture();
    f.api.createDeviceTerminal.mockRejectedValueOnce(new ConnectError("interrupted", Code.Unavailable));
    const original = new TerminalFrames();
    original.frame(1n, terminal, "", 3n);
    f.streams.push(original);
    await render(f);
    const token = browserToken();
    await act(async () => deliver(token, { kind: "ready" }));
    await vi.waitFor(() => expect(button("Reconnect")).toBeTruthy());
    if (listed) f.api.listDeviceTerminals.mockResolvedValue({ terminals: [{ ...terminal, id: "another-shell" }, terminal] });
    await act(async () => deliver(token, { kind: "size", columns: 91, rows: 30 }));
    await press("Reconnect");
    await vi.waitFor(() => expect(button("Send").disabled).toBe(false));
    expect(f.api.createDeviceTerminal.mock.calls[1]![0]).toEqual(f.api.createDeviceTerminal.mock.calls[0]![0]);
    expect(f.api.createDeviceTerminal).toHaveBeenCalledTimes(2);
    expect(f.api.watchDeviceTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ terminal: reference }), expect.anything());
    expect(f.api.resizeDeviceTerminal.mock.calls[0]![0]).toMatchObject({ terminal: reference, columns: 91, rows: 30 });
    await press("Up");
    expect(f.api.writeDeviceTerminal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ terminal: reference, data: "\x1b[A" }), expect.anything());
    await act(async () => mount!.unmount());
    mount = undefined;
    expect(f.api.closeDeviceTerminal).toHaveBeenCalledOnce();
    expect(f.api.closeDeviceTerminal).toHaveBeenCalledWith({ terminal: reference }, expect.anything());
  });

  it("keeps the original restart receipt and retires late input, clipboard and write failures on shell exit", async () => {
    const f = fixture();
    const original = new TerminalFrames(), restarted = new TerminalFrames();
    const next = { ...terminal, generation: terminal.generation + 1n };
    original.frame(1n, terminal, "ready");
    restarted.frame(1n, next, "restarted");
    f.streams.push(original, restarted);
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    let paste!: (value: string) => void, fail!: () => void;
    native.clipboard.mockImplementationOnce(() => new Promise(resolve => { paste = resolve; }));
    f.api.writeDeviceTerminal.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      fail = () => reject(new ConnectError("exited", Code.FailedPrecondition));
    }));
    const oldInput = native.input!;
    await press("Paste");
    await press("Up");
    await act(async () => original.frame(2n, { ...terminal, status: TerminalStatus.EXITED, exitConfirmed: true }, "done"));
    await act(async () => fail());
    expect(button("Restart terminal").disabled).toBe(false);
    f.api.restartDeviceTerminal.mockRejectedValueOnce(new ConnectError("receipt lost", Code.Unavailable));
    await press("Restart terminal");
    f.api.listDeviceTerminals.mockResolvedValue({ terminals: [{ ...terminal, id: "another-shell" }, next] });
    await press("Reconnect");
    expect(f.api.restartDeviceTerminal).toHaveBeenCalledTimes(2);
    expect(f.api.restartDeviceTerminal.mock.calls[0]![0]).toMatchObject({ terminal: reference, requestId: expect.any(String) });
    expect(f.api.restartDeviceTerminal.mock.calls[1]![0]).toEqual(f.api.restartDeviceTerminal.mock.calls[0]![0]);
    expect(button("Send").disabled).toBe(false);
    await act(async () => {
      native.input!.onChangeText("new command");
      paste("late clipboard");
      oldInput.onChangeText("outdated draft");
      oldInput.onSubmitEditing({ nativeEvent: { text: "outdated return" } });
    });
    await press("Send");
    expect(f.api.writeDeviceTerminal.mock.calls.map(([request]) => [request.terminal, request.data, request.inputSequence]))
      .toEqual([[reference, "\x1b[A", 1n], [{ ...reference, generation: next.generation }, "new command\r", 1n]]);
    await press("Close terminal");
    expect(f.api.closeDeviceTerminal).toHaveBeenCalledExactlyOnceWith({ terminal: { ...reference, generation: next.generation } }, expect.anything());
    expect(f.api.createDeviceTerminal).toHaveBeenCalledOnce();
  });

  it("opens a new shell explicitly after close even if a different terminal is still running", async () => {
    const f = fixture();
    const original = new TerminalFrames(), created = new TerminalFrames();
    const fresh = { ...terminal, id: "new-shell" };
    original.frame(1n, terminal, "ready");
    created.frame(1n, fresh, "new");
    f.streams.push(original, created);
    await render(f);
    await act(async () => deliver(browserToken(), { kind: "ready" }));
    await press("Close terminal");
    f.api.listDeviceTerminals.mockResolvedValue({ terminals: [{ ...terminal, id: "different-shell" }] });
    f.api.createDeviceTerminal.mockResolvedValueOnce({ terminal: fresh });
    await press("New terminal");
    expect(f.api.createDeviceTerminal).toHaveBeenCalledTimes(2);
    expect(f.api.createDeviceTerminal.mock.calls[1]![0].requestId).not.toBe(f.api.createDeviceTerminal.mock.calls[0]![0].requestId);
    expect(f.api.watchDeviceTerminal.mock.calls[1]![0]).toMatchObject({ terminal: { ...reference, terminalId: fresh.id } });
    expect(button("Send").disabled).toBe(false);
  });
});

class TerminalFrames {
  readonly #pending: (WatchTerminalResponse | ConnectError)[] = [];
  #wake?: () => void;

  frame(sequence: bigint, descriptor: typeof terminal | undefined, data: string, appearanceRevision = 4n): void {
    this.#pending.push(create(WatchTerminalResponseSchema, { sequence, terminal: descriptor, appearanceRevision, data,
      kind: descriptor ? TerminalUpdateKind.STATE : TerminalUpdateKind.OUTPUT }));
    this.#wake?.();
  }

  end(error: ConnectError): void { this.#pending.push(error); this.#wake?.(); }

  async *read(signal: AbortSignal): AsyncGenerator<{ update: WatchTerminalResponse }> {
    while (!signal.aborted) {
      if (!this.#pending.length) await new Promise<void>(resolve => {
        const wake = () => { signal.removeEventListener("abort", wake); this.#wake = undefined; resolve(); };
        this.#wake = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
      const next = this.#pending.shift();
      if (next instanceof ConnectError) throw next;
      if (next) yield { update: next };
    }
  }
}

function fixture() {
  const streams: TerminalFrames[] = [];
  type Api = Client<typeof DeviceTerminalService>;
  const api = {
    getDeviceTerminalCapabilities: vi.fn(async () => ({ support: CapabilitySupport.SUPPORTED, maximumColumns: 400, maximumRows: 200, maximumInputBytes: 16_384 })),
    listDeviceTerminals: vi.fn(async () => ({ terminals: [] as (typeof terminal)[] })),
    createDeviceTerminal: vi.fn(async (_request: Parameters<Api["createDeviceTerminal"]>[0]) => ({ terminal })),
    restartDeviceTerminal: vi.fn(async (_request: Parameters<Api["restartDeviceTerminal"]>[0]) => ({ terminal: { ...terminal, generation: terminal.generation + 1n } })),
    watchDeviceTerminal: vi.fn((request: { appearance: { viewId: string } }, options: { signal: AbortSignal }) => {
      const next = streams.shift();
      if (!next || !request.appearance.viewId) throw new Error("Missing mounted terminal view.");
      return next.read(options.signal);
    }),
    claimDeviceTerminalView: vi.fn(async (_request: { expectedAppearanceRevision: bigint }) => ({ accepted: true, appearanceRevision: 4n })),
    keepDeviceTerminalAlive: vi.fn(async () => ({})),
    resizeDeviceTerminal: vi.fn(async (_request: Parameters<Api["resizeDeviceTerminal"]>[0]) => ({ terminal })),
    writeDeviceTerminal: vi.fn(async (request: { terminal: unknown; writerId: string; inputSequence: bigint; data: string }) => ({ nextInputSequence: request.inputSequence + 1n })),
    closeDeviceTerminal: vi.fn(async () => ({}))
  };
  const f = { api, streams, active: true, client: {} as MobileClient };
  f.client = { deviceTerminalTransport: () => f.active ? { current: () => f.active,
    request: (signal: AbortSignal, action: (rpc: typeof api, signal: AbortSignal) => Promise<unknown>) => action(api, signal) } : undefined } as MobileClient;
  return f;
}

async function render(f: ReturnType<typeof fixture>, status: MobileState["status"] = "connected") {
  if (!mount) {
    container = document.createElement("div");
    document.body.append(container);
    mount = createRoot(container);
  }
  await act(async () => mount!.render(<MobileDeviceTerminalScreen client={f.client} state={{ status } as MobileState}
    targetDeviceId={target.targetDeviceId} title="Paired Desktop" colors={colors} chinese={false} onBack={() => undefined} />));
}

function browserToken(): string {
  return /script-src 'nonce-([^']+)'/u.exec(native.web!.source.html)![1]!;
}

function deliver(token: string, message: Record<string, unknown>): void {
  native.web?.onMessage({ nativeEvent: { data: JSON.stringify({ token, ...message }) } });
}

function button(name: string): HTMLButtonElement {
  return container.querySelector(`button[aria-label="${name}"]`)!;
}

async function press(name: string): Promise<void> {
  await act(async () => button(name).click());
}
