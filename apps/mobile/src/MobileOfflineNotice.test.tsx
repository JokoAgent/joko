// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileOfflineNotice } from "./MobileOfflineNotice";

vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    StyleSheet: { create: <T,>(value: T) => value },
    Text: (props: Record<string, unknown> & { children?: React.ReactNode }) => React.createElement("span", props, props.children),
    View: ({ accessibilityRole, accessibilityLiveRegion, children, style, pointerEvents }: {
      children?: React.ReactNode;
      accessibilityRole?: string;
      accessibilityLiveRegion?: string;
      style?: object | object[];
      pointerEvents?: string;
    }) => React.createElement("div", {
      "data-native-style": JSON.stringify(Array.isArray(style) ? Object.assign({}, ...style) : style),
      "data-pointer-events": pointerEvents,
      ...(accessibilityRole ? { role: accessibilityRole } : {}),
      ...(accessibilityLiveRegion ? { "aria-live": accessibilityLiveRegion } : {})
    }, children)
  };
});

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

describe("MobileOfflineNotice", () => {
  it.each(["#925800", "#f4b84f"])("announces the saved age and uses the offline warning tone %s", warning => {
    const container = document.createElement("div");
    root = createRoot(container);
    act(() => root!.render(createElement(MobileOfflineNotice, {
      cachedAt: 10_000,
      now: 130_000,
      locale: "en",
      colors: { surface: "#fff", border: "#ddd", muted: "#555", negative: "#a00", warning }
    })));

    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.querySelector('[aria-live="polite"]')).not.toBeNull();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(JSON.parse(alert.dataset.nativeStyle!)).toMatchObject({ borderWidth: 1, borderRadius: 4, minHeight: 44 });
    const stripe = alert.querySelector<HTMLElement>('[data-pointer-events="none"]')!;
    expect(JSON.parse(stripe.dataset.nativeStyle!)).toMatchObject({ height: 4, experimental_backgroundRepeat: "repeat-x",
      experimental_backgroundImage: expect.stringContaining(warning) });
    expect(container.textContent).toContain("Saved offline 2 min ago");
    expect(container.textContent).toContain("read-only until Joko reconnects");
  });
});
