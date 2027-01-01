// @vitest-environment jsdom
import { Code, ConnectError } from "@connectrpc/connect";
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MobileNavigationFrame } from "./MobileNavigationFrame.ios";
import { MobileTaskHeader } from "./MobileTaskHeader";
import { MobileTaskHeaderButtons as MobileTaskHeaderButtonsIos } from "./MobileTaskHeaderChrome.ios";
import { useMobileTaskHeaderRole } from "./use-mobile-task-header-role";
import type { MobileTaskHeaderRole } from "./mobile-task-header-role";

const { environment } = vi.hoisted(() => ({ environment: {
  state: "active", edge: "none" as "none" | "left" | "right", listeners: new Set<(state: string) => void>()
} }));
let scene: ComponentProps<typeof import("react-native-screens").Screen>;
let chrome: ComponentProps<typeof import("react-native-screens").ScreenStackHeaderConfig>;
let nativeTarget = 0, nextNativeTarget = 0;
const nativeTargets = new Map<number, typeof chrome>();
/** The SDK addresses each button by position and dispatches to its current target's props. */
function dispatchNativeButton(target: number, buttonId: string): void {
  const props = nativeTargets.get(target);
  const [position, side] = buttonId.split("-");
  const item = (side === "right" ? props?.headerRightBarButtonItems : props?.headerLeftBarButtonItems)?.[Number(position)];
  if (item?.type === "button") item.onPress();
}
vi.mock("../assets/navigation/monitor.png", () => ({ default: 101 }));
vi.mock("../assets/navigation/folder.png", () => ({ default: 102 }));
vi.mock("react-native", async () => {
  const { createElement: element } = await import("react");
  const primitive = ({ children, testID, accessibilityRole, accessibilityLabel, style }: {
    children?: ReactNode; testID?: string; accessibilityRole?: string; accessibilityLabel?: string; style?: unknown;
  }) => element("div", { "data-testid": testID, role: accessibilityRole, "aria-label": accessibilityLabel, "data-style": JSON.stringify(style) }, children);
  return { Platform: { OS: "ios" }, View: primitive, Text: primitive, ActivityIndicator: primitive,
    AppState: { get currentState() { return environment.state; }, addEventListener: (_event: string, listener: (state: string) => void) => {
      environment.listeners.add(listener); return { remove: () => environment.listeners.delete(listener) };
    } },
    Pressable: ({ children, accessibilityRole, accessibilityLabel, disabled, onPress }: {
      children?: ReactNode; accessibilityRole?: string; accessibilityLabel?: string; disabled?: boolean; onPress?: () => void;
    }) => element("button", { role: accessibilityRole, "aria-label": accessibilityLabel, disabled, onClick: onPress }, children),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 390, height: 844 }) };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24, right: 0, bottom: 20, left: 0 }) }));
vi.mock("react-native-screens", async () => {
  const { createElement: element, useLayoutEffect, useRef } = await import("react");
  const Surface = ({ children }: { children?: ReactNode }) => element("div", {}, children);
  return { ScreenStack: Surface, ScreenContentWrapper: Surface,
    ScreenStackHeaderLeftView: Surface, ScreenStackHeaderCenterView: Surface, ScreenStackHeaderRightView: Surface,
    Screen: (props: typeof scene) => { scene = props; return element("div", { "data-testid": "native-scene" }, props.children); },
    ScreenStackHeaderConfig: (props: typeof chrome) => {
      const target = useRef(++nextNativeTarget).current; nativeTarget = target; chrome = props; nativeTargets.set(target, props);
      useLayoutEffect(() => () => { nativeTargets.delete(target); }, [target]);
      return element("nav", { "data-native-target": target }, !props.hidden ? props.children : null);
    } };
});
vi.mock("./MobileAdaptiveWindow", () => ({ useMobileAdaptiveWindow: () => ({ width: 390, height: 844,
  insets: { top: 24, right: 0, bottom: 20, left: 0 }, barEdge: environment.edge }) }));
vi.mock("./MobileTaskHeaderIcon", () => ({ MobileTaskHeaderIcon: () => null }));
vi.mock("./MobileTaskHeaderChrome", () => import("./MobileTaskHeaderChrome.ios"));
vi.mock("./MobileActionSheet", () => ({ MobileActionSheet: () => null }));
vi.mock("@expo/ui", async () => {
  const { createElement: element } = await import("react");
  return { Host: ({ children }: { children?: ReactNode }) => element("div", { "data-testid": "expo-host" }, children) };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  ...Object.fromEntries([
    "accessibilityAddTraits", "accessibilityElement", "accessibilityIdentifier", "accessibilityLabel",
    "background", "buttonStyle", "contentShape", "disabled", "frame", "labelStyle"
  ].map(name => [name, (...args: unknown[]) => ({ name, args })])),
  shapes: { rectangle: () => "rectangle", roundedRectangle: (value: unknown) => ({ roundedRectangle: value }) }
}));
vi.mock("@expo/ui/swift-ui", async () => {
  const { createElement: element } = await import("react");
  type NativeProps = { children?: ReactNode; modifiers?: { name: string; args: unknown[] }[]; testID?: string; onPress?: () => void };
  const box = (props: NativeProps) => element("div", { "data-native-modifiers": JSON.stringify(props.modifiers) }, props.children);
  return {
    HStack: box, VStack: box, RNHostView: box,
    Image: ({ systemName }: { systemName: string }) => element("span", { "data-symbol": systemName }),
    Button: (props: NativeProps) => element("button", {
      "data-inner-id": props.testID,
      "data-testid": props.modifiers?.find(item => item.name === "accessibilityIdentifier")?.args[0],
      "data-native-modifiers": JSON.stringify(props.modifiers),
      onClick: props.onPress
    }, props.children)
  };
});

it("keeps the native task title and notice readable over a wallpaper without covering the rest of the scene", () => {
  const host = document.createElement("div"), root = createRoot(host);
  environment.edge = "none";
  try {
    for (const canvas of ["transparent", undefined]) {
      const colors = { canvas, background: "#15191d", surface: "#24292dF4", ink: "#f4f4f2", muted: "#adb6b7", border: "#394246", negative: "#cc634e" };
      act(() => root.render(createElement(MobileNavigationFrame, { dark: true, children: createElement(MobileTaskHeader, {
        title: "Current task", subtitle: "Idle", navigationLabel: "Back", onNavigate: vi.fn(), actions: [],
        disabled: false, colors, locale: "en", onMenuVisibilityChange: vi.fn(), notice: "Queue paused"
      }) })));
      const title = host.querySelector('[data-testid="task.header.title"]');
      const notice = host.querySelector('[data-testid="task.header.notice"]');
      const heading = title?.parentElement?.parentElement;
      expect(heading?.contains(notice)).toBe(true);
      expect(heading?.getAttribute("data-style")?.includes(colors.surface)).toBe(!!canvas);
    }
  } finally { act(() => root.unmount()); }
});

it("uses one UIKit scene across native, inline, rail and share headers while retiring stale native actions", () => {
  const host = document.createElement("div"), root = createRoot(host), files = vi.fn(), back = vi.fn(), toggle = vi.fn();
  environment.edge = "none";
  const props: ComponentProps<typeof MobileTaskHeader> = { title: "Current task", subtitle: "Idle", navigationLabel: "Back", onNavigate: back,
    quickSwitch: { label: "Open task list", onOpen: vi.fn() }, actions: [{ id: "files", label: "Files", disabled: false, onPress: files }],
    disabled: false, colors: { background: "#fff", surface: "#fff", ink: "#111", muted: "#777", border: "#ddd", negative: "#b00" },
    locale: "en", onMenuVisibilityChange: vi.fn(), pinned: true, notice: "Queue paused" };
  const render = (patch: Partial<typeof props> = {}, owner = "first", show = true, dark = false) => act(() => root.render(createElement(MobileNavigationFrame, { dark, children: [
    show ? createElement(MobileTaskHeader, { ...props, ...patch, key: owner }) : null,
    createElement("textarea", { key: "composer", defaultValue: "retained draft", "data-testid": "composer" })] })));
  try {
    render(); const composer = host.querySelector('[data-testid="composer"]'), nativeScene = host.querySelector('[data-testid="native-scene"]');
    expect(chrome).toMatchObject({ hidden: false, translucent: true, hideBackButton: true, disableTopInsetApplication: true,
      disableBottomInsetApplication: true, disableLeftInsetApplication: true, disableRightInsetApplication: true });
    expect(scene).toMatchObject({ activityState: 2, stackPresentation: "push", gestureEnabled: false, preventNativeDismiss: true });
    expect(host.querySelectorAll('[role="header"]')).toHaveLength(1); expect(host.querySelector('[data-testid="task.header.inline"]')).toBeNull();
    act(() => scene.onHeaderHeightChange!({ nativeEvent: { headerHeight: 68 } } as never));
    expect(JSON.parse(host.querySelector('[data-testid="task.header.system-spacer"]')!.getAttribute("data-style")!)).toEqual({ height: 44 });
    const backControl = host.querySelector<HTMLButtonElement>('[data-testid="task.header.back"]')!;
    expect(backControl).not.toBeNull();
    const horizontalTarget = nativeTarget, updatedBack = vi.fn();
    render({ detailsOnly: true, onNavigate: updatedBack, title: "Current task updated" });
    expect(nativeTarget).toBe(horizontalTarget);
    expect(host.querySelector('[data-testid="task.header.back"]')).toBe(backControl);
    const retiredMore = host.querySelector('[data-testid="task.header.more"]');
    render({ disabled: true, commandOwner: "refreshing", onNavigate: updatedBack, title: "Loading…" });
    expect(host.querySelector('[data-testid="task.header.back"]')).toBe(backControl);
    render({ onNavigate: updatedBack, title: "Restored task" });
    expect(nativeTarget).toBe(horizontalTarget);
    expect(host.querySelector('[data-testid="task.header.back"]')).toBe(backControl);
    expect(host.querySelector('[data-testid="task.header.more"]')).not.toBe(retiredMore);
    render({ onNavigate: updatedBack, navigationBusy: true });
    expect(nativeTarget).toBe(horizontalTarget);
    expect(host.querySelector('[data-testid="task.header.back"]')).toBe(backControl);
    expect(JSON.parse(backControl.dataset.nativeModifiers!)).toContainEqual({ name: "disabled", args: [true] });
    act(() => backControl.click());
    expect(updatedBack).not.toHaveBeenCalled();
    render({ onNavigate: updatedBack });
    expect(JSON.parse(backControl.dataset.nativeModifiers!)).toContainEqual({ name: "disabled", args: [false] });
    act(() => backControl.click());
    expect(updatedBack).toHaveBeenCalledOnce();
    expect(back).not.toHaveBeenCalled();
    render({ persistentNavigation: true }); expect(chrome.hidden).toBe(true);
    expect(host.querySelector('[data-testid="task.header.inline"]')).not.toBeNull();
    environment.edge = "right"; render(); expect(chrome.hidden).toBe(false);
    const items = chrome.headerRightBarButtonItems!;
    expect(items.map(item => "identifier" in item && item.identifier)).toEqual(["remote-desktop", "files", "more"]);
    const fileItem = items[1]!; expect(fileItem.type).toBe("button");
    const backItem = chrome.headerLeftBarButtonItems!.find(item => "identifier" in item && item.identifier === "back");
    if (fileItem.type !== "button") throw new Error("Expected a native task action");
    const retiredPosition = nativeTarget;
    render({ navigationBusy: true });
    expect(nativeTarget).toBe(retiredPosition);
    expect(chrome.headerLeftBarButtonItems).toMatchObject([{ identifier: "list", disabled: true }, { identifier: "back", disabled: true }]);
    if (backItem?.type !== "button") throw new Error("Expected the native Back button");
    act(() => backItem.onPress());
    expect(back).not.toHaveBeenCalled();
    render({ commandOwner: "refreshing" });
    render();
    expect(nativeTarget).not.toBe(retiredPosition);
    act(() => dispatchNativeButton(retiredPosition, "1-right"));
    act(() => fileItem.onPress());
    expect(files).not.toHaveBeenCalled();
    const currentItem = chrome.headerRightBarButtonItems![1]!;
    if (currentItem.type !== "button") throw new Error("Expected the restored action");
    const oldTarget = nativeTarget;
    act(() => dispatchNativeButton(oldTarget, "1-right")); expect(files).toHaveBeenCalledOnce();
    render({ detailsOnly: true }); expect(chrome.headerRightBarButtonItems).toHaveLength(1);
    expect(nativeTarget).not.toBe(oldTarget);
    act(() => dispatchNativeButton(oldTarget, "0-right")); expect(props.onMenuVisibilityChange).not.toHaveBeenCalledWith(true);
    act(() => currentItem.onPress()); expect(files).toHaveBeenCalledOnce();
    render({ selection: { allSelected: false, busy: false, onToggleAll: toggle } });
    expect(chrome.hidden).toBe(true); expect(host.querySelectorAll("button")).toHaveLength(1);
    act(() => host.querySelector<HTMLButtonElement>("button")!.click()); expect(toggle).toHaveBeenCalledOnce();
    render({}, "second"); act(() => dispatchNativeButton(oldTarget, "1-right")); act(() => fileItem.onPress()); expect(files).toHaveBeenCalledOnce();
    if (backItem?.type === "button") act(() => backItem.onPress());
    expect(back).not.toHaveBeenCalled();
    const beforeBackground = nativeTarget, beforeBackgroundItem = chrome.headerRightBarButtonItems![1]!;
    act(() => { environment.state = "background"; for (const listener of environment.listeners) listener("background"); });
    expect(chrome.hidden).toBe(true);
    act(() => { environment.state = "active"; for (const listener of environment.listeners) listener("active"); });
    expect(nativeTarget).not.toBe(beforeBackground);
    act(() => dispatchNativeButton(beforeBackground, "1-right"));
    if (beforeBackgroundItem.type === "button") act(() => beforeBackgroundItem.onPress());
    expect(files).toHaveBeenCalledOnce();
    render({}, "second", false); expect(chrome.hidden).toBe(true);
    expect(host.querySelector('[data-testid="native-scene"]')).toBe(nativeScene);
    expect(host.querySelector('[data-testid="composer"]')).toBe(composer); expect((composer as HTMLTextAreaElement).value).toBe("retained draft");
    render({}, "second", true, true); expect(scene.statusBarStyle).toBe("light");
    expect(chrome.experimental_userInterfaceStyle).toBe("dark");
    expect(host.querySelector('[data-testid="composer"]')).toBe(composer);
  } finally { act(() => root.unmount()); environment.edge = "none"; }
  expect(environment.listeners.size).toBe(0);
});

it("recovers transient task header access for the current foreground source and stops on denial or retirement", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div"), root = createRoot(host);
  const unavailable = new ConnectError("Unreachable", Code.Unavailable);
  const readTaskHeaderRole = vi.fn<(key: string, signal: AbortSignal) => Promise<MobileTaskHeaderRole>>()
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(new ConnectError("Timed out", Code.DeadlineExceeded))
    .mockResolvedValueOnce("worker")
    .mockRejectedValueOnce(new ConnectError("Access denied", Code.PermissionDenied))
    .mockRejectedValue(unavailable);
  const client = { readTaskHeaderRole };
  function Read({ source }: { source: string }) {
    const { role, failed } = useMobileTaskHeaderRole(client, source);
    return createElement("output", {}, role ?? (failed ? "failed" : "loading"));
  }
  try {
    await act(async () => root.render(createElement(Read, { source: "original" })));
    expect(host.textContent).toBe("failed");
    const originalSignal = readTaskHeaderRole.mock.calls[0]![1];
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(host.textContent).toBe("failed");
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(host.textContent).toBe("worker");
    expect(readTaskHeaderRole.mock.calls).toEqual(Array.from({ length: 3 }, () => ["original", originalSignal]));

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(host.textContent).toBe("failed");
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(readTaskHeaderRole).toHaveBeenCalledTimes(4);

    await act(async () => root.render(createElement(Read, { source: "unavailable" })));
    expect(originalSignal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(readTaskHeaderRole).toHaveBeenCalledTimes(7);
    expect(host.textContent).toBe("failed");

    await act(async () => root.render(createElement(Read, { source: "next" })));
    const nextSignal = readTaskHeaderRole.mock.calls[7]![1];
    await act(async () => {
      environment.state = "background";
      for (const listener of environment.listeners) listener("background");
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(nextSignal.aborted).toBe(true);
    expect(readTaskHeaderRole).toHaveBeenCalledTimes(8);
    expect(host.textContent).toBe("loading");
  } finally {
    act(() => root.unmount());
    environment.state = "active";
    vi.useRealTimers();
  }
});

it("clears old header membership on source and foreground retirement and supports explicit retry", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div"), root = createRoot(host);
  let finish!: (role: MobileTaskHeaderRole) => void, signal!: AbortSignal;
  const client = { readTaskHeaderRole: vi.fn((_key: string, active: AbortSignal) => { signal = active;
    return new Promise<MobileTaskHeaderRole>(resolve => { finish = resolve; }); }) };
  function Read({ source }: { source: string }) {
    const role = useMobileTaskHeaderRole(client, source);
    return createElement("div", {}, createElement("output", {}, role.failed ? "failed" : role.role ?? "loading"),
      createElement("button", { onClick: role.retry }, "Retry"));
  }
  try {
    await act(async () => root.render(createElement(Read, { source: "first" })));
    const stale = finish, oldSignal = signal;
    await act(async () => root.render(createElement(Read, { source: "second" }))); expect(oldSignal.aborted).toBe(true);
    await act(async () => stale("worker")); expect(host.querySelector("output")!.textContent).toBe("loading");
    await act(async () => { environment.state = "background"; for (const listener of environment.listeners) listener("background"); });
    expect(signal.aborted).toBe(true); await act(async () => finish("worker")); expect(host.querySelector("output")!.textContent).toBe("loading");
    client.readTaskHeaderRole.mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => { environment.state = "active"; for (const listener of environment.listeners) listener("active"); });
    expect(host.querySelector("output")!.textContent).toBe("failed");
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => finish("worker")); expect(host.querySelector("output")!.textContent).toBe("worker");
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(host.querySelector("output")!.textContent).toBe("worker");
    await act(async () => finish("lead")); expect(host.querySelector("output")!.textContent).toBe("lead");
  } finally { act(() => root.unmount()); environment.state = "active"; expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); }
  expect(environment.listeners.size).toBe(0);
});

it("preserves iOS SwiftUI button traits, identifier, and disabled state after accessibilityElement(ignore)", () => {
  const host = document.createElement("div"), root = createRoot(host);
  const onFiles = vi.fn(), onBack = vi.fn();
  try {
    act(() => root.render(createElement(MobileTaskHeaderButtonsIos, {
      colors: { surface: "#fff", ink: "#111", dark: false },
      buttons: [
        { id: "back", label: "Back to Tasks", symbol: "chevron.backward", disabled: false, onPress: onBack },
        { id: "files", label: "Files", symbol: "folder", disabled: true, onPress: onFiles },
        { id: "more", label: "Task actions", symbol: "ellipsis", disabled: false, expanded: true, onPress: vi.fn() }
      ]
    })));
    expect(host.querySelectorAll("button[data-inner-id]")).toHaveLength(0);
    expect(host.querySelectorAll('[data-testid="task.header.back"]')).toHaveLength(1);
    const back = host.querySelector<HTMLButtonElement>('[data-testid="task.header.back"]')!;
    const label = back.querySelector('[data-symbol="chevron.backward"]')!.parentElement!;
    expect(JSON.parse(label.getAttribute("data-native-modifiers")!)).toEqual([
      { name: "frame", args: [{ width: 44, height: 44 }] },
      { name: "contentShape", args: ["rectangle"] }
    ]);
    act(() => label.click());
    expect(onBack).toHaveBeenCalledOnce();
    expect(onFiles).not.toHaveBeenCalled();
    const filesButton = host.querySelector('[data-testid="task.header.files"]')!;
    const filesModifiers = JSON.parse(filesButton.getAttribute("data-native-modifiers")!) as { name: string; args: unknown[] }[];
    const ignoreIndex = filesModifiers.findIndex(item => item.name === "accessibilityElement");
    const labelIndex = filesModifiers.findIndex(item => item.name === "accessibilityLabel");
    const idIndex = filesModifiers.findIndex(item => item.name === "accessibilityIdentifier");
    const traitsIndex = filesModifiers.findIndex(item => item.name === "accessibilityAddTraits");
    const disabledIndex = filesModifiers.findIndex(item => item.name === "disabled");
    expect(ignoreIndex).toBeGreaterThanOrEqual(0);
    expect(labelIndex).toBeGreaterThan(ignoreIndex);
    expect(idIndex).toBeGreaterThan(ignoreIndex);
    expect(traitsIndex).toBeGreaterThan(ignoreIndex);
    expect(disabledIndex).toBeGreaterThan(ignoreIndex);
    expect(filesModifiers[labelIndex]!.args).toEqual(["Files"]);
    expect(filesModifiers[idIndex]!.args).toEqual(["task.header.files"]);
    expect(filesModifiers[traitsIndex]!.args).toEqual([["isButton"]]);
    expect(filesModifiers[disabledIndex]!.args).toEqual([true]);

    const moreModifiers = JSON.parse(host.querySelector('[data-testid="task.header.more"]')!.getAttribute("data-native-modifiers")!) as { name: string; args: unknown[] }[];
    expect(moreModifiers.find(item => item.name === "accessibilityAddTraits")?.args).toEqual([["isButton", "isSelected"]]);
    expect(moreModifiers.find(item => item.name === "disabled")?.args).toEqual([false]);
  } finally {
    act(() => root.unmount());
  }
});
