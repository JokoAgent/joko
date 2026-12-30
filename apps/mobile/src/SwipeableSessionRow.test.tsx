// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { SessionSchema } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createSwipeRowRegistry } from "./home-navigation";
import { SwipeableSessionRow } from "./SwipeableSessionRow";

interface Gesture {
  onPanResponderMove(event: unknown, gesture: { dx: number }): void;
  onPanResponderRelease(event: unknown, gesture: { dx: number }): void;
  onPanResponderGrant(): void;
}
type Layout = (event: { nativeEvent: { layout: { width: number } } }) => void;
const controls = vi.hoisted(() => ({ gesture: undefined as Gesture | undefined, layout: undefined as Layout | undefined, platform: "android" }));
function measure(width: number) { controls.layout?.({ nativeEvent: { layout: { width } } }); }
vi.mock("./MobileDrawer", () => ({ useReducedMotion: () => true }));
vi.mock("react-native", () => ({
  Platform: { get OS() { return controls.platform; } },
  View: ({ children, onLayout }: { children?: ReactNode; onLayout?: Layout }) => {
    if (onLayout) controls.layout = onLayout;
    return createElement("div", {}, children);
  }, Text: "span", StyleSheet: { create: Object },
  Animated: { View: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
    Value: class { stopAnimation() {} setValue() {} } },
  PanResponder: { create: (gesture: Gesture) => {
    controls.gesture = gesture;
    return { panHandlers: {} };
  } },
  Pressable: ({ disabled, onPress, children, style }: {
    disabled: boolean; onPress(): void; children: ReactNode; style(input: { pressed: boolean }): unknown[];
  }) => createElement("button", { disabled, onClick: onPress,
    "data-down": JSON.stringify(style({ pressed: true })), "data-up": JSON.stringify(style({ pressed: false })) }, children)
}));

describe("swipe actions", () => {
  it("retires the original gesture when another copy of the same task opens", () => {
    const root = createRoot(document.createElement("div")), session = create(SessionSchema, { sessionId: "shared" });
    const archive = vi.fn(), registry = createSwipeRowRegistry();
    const row = (key: string) => <SwipeableSessionRow key={key} session={session} registry={registry} locale="en"
      colors={{ surface: "white", ink: "black", negative: "red", accent: "orange" }}
      onArchive={archive} onShowOptions={vi.fn()} onTogglePin={vi.fn()}>Task</SwipeableSessionRow>;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      act(() => root.render([row("inbox")]));
      measure(320);
      const original = controls.gesture!;
      original.onPanResponderGrant();
      act(() => root.render([row("inbox"), row("project")]));
      measure(320);
      const second = controls.gesture!;
      second.onPanResponderGrant();
      original.onPanResponderRelease({}, { dx: -265 });
      expect(archive).not.toHaveBeenCalled();
      expect(registry.closeOpenRow()).toBe(true);
      second.onPanResponderRelease({}, { dx: -265 });
      expect(archive).not.toHaveBeenCalled();
    } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
  });

  it.each(["ios", "android"])("uses the measured row and keeps full right swipes separate from pinning on %s", platform => {
    const rootElement = document.createElement("div"), root = createRoot(rootElement);
    const session = create(SessionSchema, { sessionId: "narrow" });
    const archive = vi.fn(), pin = vi.fn(), registry = createSwipeRowRegistry();
    controls.platform = platform;
    controls.layout = undefined;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      act(() => root.render(<SwipeableSessionRow session={session} registry={registry} locale="en"
        colors={{ surface: "white", ink: "black", negative: "red", accent: "orange" }}
        onArchive={archive} onShowOptions={vi.fn()} onTogglePin={pin}>Task</SwipeableSessionRow>));
      const drag = controls.gesture!;
      const release = (dx: number, ...moves: number[]) => {
        drag.onPanResponderGrant();
        for (const x of moves) drag.onPanResponderMove({}, { dx: x });
        drag.onPanResponderRelease({}, { dx });
      };
      release(-300);
      expect(archive).not.toHaveBeenCalled();
      measure(280);
      release(-159);
      expect(archive).not.toHaveBeenCalled();
      release(-160);
      expect(archive).toHaveBeenCalledExactlyOnceWith(session);
      release(-148, -161);
      release(-148, -161, -147);
      release(-148, 161);
      expect(archive).toHaveBeenCalledTimes(platform === "ios" ? 2 : 1);
      archive.mockClear();
      drag.onPanResponderGrant();
      drag.onPanResponderMove({}, { dx: -200 });
      measure(800);
      drag.onPanResponderRelease({}, { dx: -275 });
      release(-247);
      expect(archive).not.toHaveBeenCalled();
      release(-248);
      expect(archive).toHaveBeenCalledExactlyOnceWith(session);
      release(290);
      expect(pin).not.toHaveBeenCalled();
      release(95);
      rootElement.querySelector("button")!.click();
      expect(pin).toHaveBeenCalledExactlyOnceWith(session);
    } finally { act(() => root.unmount()); controls.platform = "android"; vi.unstubAllGlobals(); }
  });

  it.each(["ios", "android"])("only offers offline inbox read on the original device on %s", platform => {
    const host = document.createElement("div"), root = createRoot(host);
    const session = create(SessionSchema, { sessionId: "offline" });
    const archive = vi.fn(), pin = vi.fn(), read = vi.fn(), registry = createSwipeRowRegistry();
    controls.platform = platform;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const render = (scope: string) => act(() => root.render(<SwipeableSessionRow session={session} registry={registry} locale="en"
      colors={{ surface: "white", ink: "black", negative: "red", accent: "orange" }} inbox={{ scope, offline: true }}
      onArchive={archive} onShowOptions={vi.fn()} onTogglePin={pin} onMarkRead={read}>Task</SwipeableSessionRow>));
    try {
      render("original");
      measure(320);
      const buttons = Array.from(host.querySelectorAll("button"));
      expect(buttons.map(b => b.textContent)).toEqual(["Mark as read", "More"]);
      const drag = controls.gesture!;
      drag.onPanResponderGrant();
      drag.onPanResponderRelease({}, { dx: 96 });
      expect(read).not.toHaveBeenCalled();
      buttons[0]!.click();
      expect(read).toHaveBeenCalledExactlyOnceWith(session);
      drag.onPanResponderGrant();
      drag.onPanResponderRelease({}, { dx: 200 });
      expect(read).toHaveBeenCalledTimes(2);
      drag.onPanResponderGrant();
      drag.onPanResponderMove({}, { dx: 200 });
      render("another device");
      drag.onPanResponderRelease({}, { dx: 200 });
      expect(read).toHaveBeenCalledTimes(2);
      expect(pin).not.toHaveBeenCalled();
      expect(archive).not.toHaveBeenCalled();
    } finally { act(() => root.unmount()); controls.platform = "android"; vi.unstubAllGlobals(); }
  });

  it.each([false, true])("uses inbox completion or reopen instead of archiving, on press and full swipe (%s)", reopened => {
    const host = document.createElement("div"), root = createRoot(host);
    const primary = vi.fn(), snooze = vi.fn(), archive = vi.fn(), options = vi.fn();
    const registry = createSwipeRowRegistry();
    const session = create(SessionSchema, { sessionId: "retained" });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const render = (scope: string, disabled: boolean) => act(() => root.render(
      <SwipeableSessionRow session={session} registry={registry} locale="en"
        colors={{ surface: "white", ink: "black", negative: "red", accent: "orange" }}
        inbox={{ scope, offline: true,
          primary: { label: reopened ? "taskInbox.reopen" : "taskInbox.done", disabled, press: primary },
          snooze: { label: "taskInbox.snooze", press: snooze } }}
        onArchive={archive} onShowOptions={options} onTogglePin={vi.fn()}>Task</SwipeableSessionRow>));
    try {
      render("original", false);
      measure(390);
      const buttons = Array.from(host.querySelectorAll("button"));
      expect(buttons.map(b => b.textContent)).toEqual(reopened ? ["Reopen"] : ["Snooze", "Done"]);
      buttons.at(-1)!.click();
      if (!reopened) buttons[0]!.click();
      expect(snooze).toHaveBeenCalledTimes(reopened ? 0 : 1);
      const drag = controls.gesture!;
      drag.onPanResponderGrant();
      drag.onPanResponderRelease({}, { dx: -265 });
      expect(primary).toHaveBeenCalledTimes(2);
      drag.onPanResponderGrant();
      render("different device", false);
      drag.onPanResponderRelease({}, { dx: -265 });
      render("original", true);
      expect(Array.from(host.querySelectorAll("button")).at(-1)?.disabled).toBe(true);
      controls.gesture!.onPanResponderGrant();
      controls.gesture!.onPanResponderRelease({}, { dx: -265 });
      expect(primary).toHaveBeenCalledTimes(2);
      expect(archive).not.toHaveBeenCalled();
      expect(options).not.toHaveBeenCalled();
    } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
  });

  it("offers a snoozed Partner only Wake and never turns a long swipe into archive", () => {
    const host = document.createElement("div"), root = createRoot(host);
    const archive = vi.fn(), wake = vi.fn();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      act(() => root.render(<SwipeableSessionRow session={create(SessionSchema, { sessionId: "partner" })}
        registry={createSwipeRowRegistry()} locale="zh-CN" colors={{ surface: "white", ink: "black", negative: "red", accent: "orange" }}
        inbox={{ scope: "partner", offline: false, snooze: { label: "taskInbox.wake", press: wake } }}
        onArchive={archive} onShowOptions={vi.fn()} onTogglePin={vi.fn()}>Task</SwipeableSessionRow>));
      const buttons = Array.from(host.querySelectorAll("button"));
      expect(buttons.at(-1)!.textContent).toBe("唤醒");
      buttons.at(-1)!.click();
      expect(wake).toHaveBeenCalledOnce();
      measure(390);
      controls.gesture!.onPanResponderGrant();
      controls.gesture!.onPanResponderRelease({}, { dx: -265 });
      expect(archive).not.toHaveBeenCalled();
    } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
  });

  it.each([false, true])("gives pressed feedback and respects archived worker restrictions on full swipe (%s)", worker => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const archive = vi.fn(), pin = vi.fn(), read = vi.fn();
    const session = create(SessionSchema, { sessionId: "task", archived: true, collaborationWorker: worker });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      act(() => root.render(<SwipeableSessionRow session={session} registry={createSwipeRowRegistry()} locale="en"
        colors={{ surface: "white", ink: "black", negative: "red", accent: "orange" }}
        onArchive={archive} onShowOptions={vi.fn()} onTogglePin={pin} onMarkRead={read}>Task</SwipeableSessionRow>));
      const buttons = Array.from(host.querySelectorAll("button"));
      expect(buttons).toHaveLength(4);
      for (const button of buttons) {
        expect(button.dataset.down).toContain('"translateY":1');
        expect(button.dataset.up).not.toContain("translateY");
      }
      const restore = buttons[3]!;
      expect(restore.disabled).toBe(worker);
      restore.click();
      measure(390);
      const drag = controls.gesture!;
      drag.onPanResponderGrant();
      drag.onPanResponderRelease({}, { dx: -265 });
      expect(archive).toHaveBeenCalledTimes(worker ? 0 : 2);
      drag.onPanResponderGrant();
      drag.onPanResponderRelease({}, { dx: 265 });
      expect(read).toHaveBeenCalledExactlyOnceWith(session);
      expect(pin).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
