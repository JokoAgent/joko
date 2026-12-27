// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { SessionSchema } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createSwipeRowRegistry } from "./home-navigation";
import { SwipeableSessionRow } from "./SwipeableSessionRow";

interface Gesture {
  onPanResponderRelease(event: unknown, gesture: { dx: number }): void;
  onPanResponderGrant(): void;
}
const controls = vi.hoisted(() => ({ gesture: undefined as Gesture | undefined }));
vi.mock("./MobileDrawer", () => ({ useReducedMotion: () => true }));
vi.mock("react-native", () => ({
  View: "div", Text: "span", StyleSheet: { create: Object },
  Animated: { View: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
    Value: class { stopAnimation() {} setValue() {} } },
  useWindowDimensions: () => ({ width: 390 }),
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
