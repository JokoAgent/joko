// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { remoteDesktopKeyCodes } from "@joko/contracts";
import { desktopViewerInput } from "./remote-desktop-viewer-controller.js";
import { mountRemoteDesktopViewer } from "./remote-desktop-viewer-runtime.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function keyboard() {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  document.body.innerHTML = '<div id="stage"><img id="image"><video id="video"></video><div id="cursor"><img id="cursor-image"></div></div><textarea id="keyboard-input"></textarea><div id="mouse-buttons"><button id="mouse-left"></button><button id="mouse-right"></button><button id="mouse-wheel"><span id="mouse-wheel-grip"></span></button></div>';
  const messages: Record<string, unknown>[] = [];
  const runtime = mountRemoteDesktopViewer(document.body, message => messages.push(message),
    { desktop: true, iceServers: [], keyCodes: remoteDesktopKeyCodes(true), net: {} });
  const focus = document.querySelector("textarea")!;
  const init = (epoch: string, extra: object = {}) => {
    runtime.receive({ type: "init", epoch, width: 1200, height: 800, webrtcVideo: false, ...extra });
    runtime.receive({ type: "control", enabled: true, controlGeneration: 1 });
    focus.focus();
    messages.length = 0;
  };
  const key = (code: string, down: boolean, extra?: KeyboardEventInit) =>
    focus.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { code, bubbles: true, cancelable: true, ...extra }));
  const events = () => messages.filter(message => message.type === "input")
    .flatMap(message => message.events as { kind: string; code: string; down: boolean }[])
    .filter(event => event.kind === "key").map(event => (event.down ? "+" : "-") + event.code);
  return { runtime, messages, init, key, events };
}

it("negotiates extended keys per desktop lease and keeps Mac hardware Caps Lock tap edges distinct", () => {
  const viewer = keyboard();
  try {
    viewer.init("extended", { extendedKeys: true, macKeyboard: true });
    for (const code of ["ShiftRight", "ControlRight", "AltRight", "MetaRight", "CapsLock"]) {
      viewer.key(code, true);
      if (code === "CapsLock") viewer.key(code, true, { repeat: true });
      viewer.key(code, false);
      const event = { kind: "key", code, down: true };
      expect(() => desktopViewerInput(event)).toThrow("Invalid key");
      expect(desktopViewerInput(event, true).event.value).toMatchObject({ code, down: true });
    }
    vi.advanceTimersByTime(35);
    expect(viewer.events()).toEqual(["+ShiftRight", "-ShiftRight", "+ControlRight", "-ControlRight",
      "+AltRight", "-AltRight", "+MetaRight", "-MetaRight", "+CapsLock", "-CapsLock", "+CapsLock", "-CapsLock"]);
    viewer.init("legacy");
    for (const code of ["ShiftRight", "CapsLock"]) { viewer.key(code, true); viewer.key(code, false); }
    vi.advanceTimersByTime(35);
    expect(viewer.events()).toEqual(["+ShiftLeft", "-ShiftLeft"]);
    expect(() => desktopViewerInput({ kind: "key", code: "Unknown", down: true }, true)).toThrow("Invalid key");
  } finally { viewer.runtime.dispose(); }
});

it.each(["ControlRight", "MetaRight"])("defers %s for clipboard actions but preserves an intentional tap", code => {
  const viewer = keyboard();
  const meta = code === "MetaRight";
  const options = { extendedKeys: true, clipboardShortcuts: true, clipboardModifier: meta ? "meta" : "control" };
  try {
    viewer.init("copy", options);
    viewer.key(code, true);
    viewer.key("KeyC", true, { ctrlKey: !meta, metaKey: meta });
    viewer.key(code, false);
    vi.advanceTimersByTime(35);
    expect(viewer.messages).toContainEqual(expect.objectContaining({ type: "clipboard", action: "copy" }));
    expect(viewer.events()).toEqual([]);
    viewer.init("tap", options);
    viewer.key(code, true);
    viewer.key(code, false);
    vi.advanceTimersByTime(35);
    expect(viewer.events()).toEqual(["+" + code, "-" + code]);
  } finally { viewer.runtime.dispose(); }
});
