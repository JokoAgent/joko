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
