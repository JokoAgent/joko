import { EventEmitter } from "node:events";
import type { BrowserWindow, Rectangle } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MainInspectorGeometry } from "./main-inspector-geometry.js";
import { installMacMainWindowWidthRecovery, installWindowsMainWindowMaximizeRecovery, planMainWindowStartup } from "./window-maximize-recovery.js";

class NativeWindowFixture extends EventEmitter {
  readonly webContents = new EventEmitter();
  readonly hooks = new Map<number, (parameter: Buffer) => void>();
  visible = true;
  minimized = false;
  fullscreen = false;
  destroyed = false;
  maximized = true;

  isVisible = () => this.visible;
  isMinimized = () => this.minimized;
  isFullScreen = () => this.fullscreen;
  isSimpleFullScreen = () => false;
  isDestroyed = () => this.destroyed;
  isMaximized = () => this.maximized;
  maximize = vi.fn(() => {
    this.maximized = true;
    this.emit("maximize");
  });

  unmaximize(): void {
    this.maximized = false;
    this.emit("unmaximize");
  }

  hookWindowMessage(message: number, listener: (parameter: Buffer) => void): void {
    this.hooks.set(message, listener);
  }

  sendWindowMessage(message: number, value: number): void {
    const parameter = Buffer.alloc(8);
    parameter.writeUInt32LE(value);
    this.hooks.get(message)?.(parameter);
  }
}

function fixture() {
  const window = new NativeWindowFixture();
  const screen = new EventEmitter();
  type Inputs = Parameters<typeof installWindowsMainWindowMaximizeRecovery>;
  const requestRestore = installWindowsMainWindowMaximizeRecovery(window as unknown as Inputs[0], screen as unknown as Inputs[1]);
  return { window, screen, requestRestore };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => vi.useRealTimers());

it("recovers a late OS restore once the display reconfiguration settles", () => {
  const { window, screen } = fixture();
  screen.emit("display-metrics-changed");
  vi.advanceTimersByTime(650);
  expect(window.maximize).not.toHaveBeenCalled();
  window.unmaximize();
  vi.advanceTimersByTime(250);
  screen.emit("display-removed");
  vi.advanceTimersByTime(299);
  expect(window.maximize).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(window.maximize).toHaveBeenCalledExactlyOnceWith();
  expect(window.isMaximized()).toBe(true);
});

it("recovers the same OS occurrence if the display notification arrives just after the restore", () => {
  const { window, screen } = fixture();
  window.unmaximize();
  vi.advanceTimersByTime(650);
  expect(window.maximize).not.toHaveBeenCalled();
  screen.emit("display-metrics-changed");
  vi.advanceTimersByTime(300);
  expect(window.maximize).toHaveBeenCalledTimes(1);
});

it.each(["window control", "system restore", "title bar", "Win+Down", "manual drag"])("honors the %s during a display change", (gesture) => {
  const { window, screen, requestRestore } = fixture();
  screen.emit("display-metrics-changed");
  if (gesture === "window control") requestRestore();
  if (gesture === "system restore") window.sendWindowMessage(0x0112, 0xf123);
  if (gesture === "title bar") window.sendWindowMessage(0x00a3, 2);
  if (gesture === "Win+Down") window.webContents.emit("before-input-event", {},
    { type: "keyDown", key: "ArrowDown", meta: true, isAutoRepeat: false, modifiers: [] });
  window.unmaximize();
  if (gesture === "manual drag") window.emit("will-move");
  screen.emit("display-added");
  vi.advanceTimersByTime(2_400);
  expect(window.maximize).not.toHaveBeenCalled();
  expect(window.isMaximized()).toBe(false);
});

it("keeps ordinary restored windows, non-visible windows and retired windows out of recovery", () => {
  const { window, screen } = fixture();
  window.unmaximize();
  vi.advanceTimersByTime(2_001);
  screen.emit("display-metrics-changed");
  vi.advanceTimersByTime(300);
  expect(window.maximize).not.toHaveBeenCalled();
  for (const [event, property, value] of [["hide", "visible", false], ["minimize", "minimized", true],
    ["enter-full-screen", "fullscreen", true], ["closed", "destroyed", true]] as const) {
    window.maximized = true;
    window.emit("maximize");
    screen.emit("display-metrics-changed");
    window.unmaximize();
    window[property] = value;
    window.emit(event);
    window[property] = !value;
    vi.advanceTimersByTime(300);
    expect(window.maximize).not.toHaveBeenCalled();
  }
  expect(screen.eventNames()).toEqual([]);
});

const workArea = { x: -1536, y: 19, width: 1536, height: 845 };
const defaults = { width: 1280, height: 800 };

function startupFixture(options: {
  area?: Rectangle;
  saved?: Partial<Rectangle & { isMaximized: boolean; isFullScreen: boolean }>;
  platform?: NodeJS.Platform;
  savedMaximized?: boolean;
} = {}) {
  const area = options.area ?? workArea;
  const match = vi.fn((_bounds: Rectangle) => area);
  const saved = { ...area, isMaximized: false, isFullScreen: false, ...options.saved };
  const native = new NativeWindowFixture();
  native.maximized = false;
  const manage = vi.fn((window: BrowserWindow) => {
    if (saved.isMaximized) window.maximize();
    if (saved.isFullScreen) native.fullscreen = true;
  });
  const saveState = vi.fn((window: BrowserWindow) => {
    if (!window.isMaximized() && !window.isFullScreen() && !window.isMinimized()) Object.assign(saved, window.getBounds());
  });
  const startup = planMainWindowStartup(Object.assign(saved, { manage, saveState }), {
    platform: options.platform ?? "win32", savedMaximized: options.savedMaximized ?? false, defaults, workArea: match
  });
  const { x, y, width, height } = startup.bounds;
  const live = { x, y, width, height };
  const window = Object.assign(native, { getBounds: () => ({ ...live }), getNormalBounds: () => ({ ...live }) });
  const geometry = new MainInspectorGeometry(window as unknown as BrowserWindow, match);
  return { live, native, match, manage, saveState, saved, startup, view: geometry.persistenceView };
}

it.each([["darwin", 360], ["linux", 800], ["win32", 800]] as const)("sets the %s main window minimum width to %i", (platform, minWidth) => {
  expect(startupFixture({ platform, saved: { width: 900 } }).startup.bounds).toMatchObject({ minWidth, minHeight: 600 });
});

it("keeps the macOS compact width through the original Dock restore and honors a changed work area", () => {
  const native = new NativeWindowFixture();
  native.maximized = false;
  const original = { x: 120, y: 120, width: 360, height: 660 };
  const restored = { x: 130, y: 135, width: 666, height: 662 };
  let bounds = original;
  let area = { x: 0, y: 24, width: 1_280, height: 900 };
  const setBounds = vi.fn((next: Rectangle) => { bounds = next; });
  const window = Object.assign(native, { getBounds: () => bounds, getNormalBounds: () => bounds,
    getMinimumSize: () => [360, 600], setBounds });
  installMacMainWindowWidthRecovery(window as unknown as BrowserWindow, () => area);
  const minimize = () => { native.minimized = true; native.emit("minimize"); };
  const restore = () => { bounds = restored; native.minimized = false; native.emit("restore"); };

  minimize();
  restore();
  expect(setBounds).toHaveBeenCalledExactlyOnceWith({ ...restored, width: original.width });
  native.emit("restore");
  minimize();
  area = { ...area, width: 1_200 };
  restore();
  native.maximized = true;
  minimize();
  native.maximized = false;
  restore();
  expect(setBounds).toHaveBeenCalledTimes(1);
});

it("recovers the macOS compact width when AppKit widens normal bounds before minimize finishes, while honoring user resizes", () => {
  const native = new NativeWindowFixture();
  native.maximized = false;
  let bounds: Rectangle = { x: 0, y: 25, width: 1_024, height: 740 };
  const area = { x: 0, y: 25, width: 1_024, height: 743 };
  const setBounds = vi.fn((next: Rectangle) => { bounds = next; });
  const window = Object.assign(native, { getBounds: () => bounds, getNormalBounds: () => bounds,
    getMinimumSize: () => [360, 600], setBounds });
  installMacMainWindowWidthRecovery(window as unknown as BrowserWindow, () => area);

  // Shrink to 360, then AppKit silently widens frame to 666 before emitting minimize (no resize event).
  bounds = { x: 0, y: 25, width: 360, height: 660 };
  native.emit("resize");
  bounds = { x: 0, y: 25, width: 666, height: 660 };
  native.minimized = true;
  native.emit("minimize");
  native.minimized = false;
  native.emit("restore");
  expect(setBounds).toHaveBeenLastCalledWith({ x: 0, y: 25, width: 360, height: 660 });

  // AppKit emits a non-user resize + move to 666 immediately before minimize.
  vi.advanceTimersByTime(2_000);
  bounds = { x: 0, y: 25, width: 666, height: 660 };
  native.emit("resize");
  native.emit("move");
  vi.advanceTimersByTime(200);
  native.minimized = true;
  native.emit("minimize");
  native.minimized = false;
  native.emit("restore");
  expect(setBounds).toHaveBeenCalledTimes(2);
  expect(setBounds).toHaveBeenLastCalledWith({ x: 0, y: 25, width: 360, height: 660 });

  // A user drag via will-resize to 666 before minimize must preserve 666.
  vi.advanceTimersByTime(2_000);
  native.emit("will-resize");
  bounds = { x: 0, y: 25, width: 666, height: 660 };
  native.emit("resize");
  native.minimized = true;
  native.emit("minimize");
  native.minimized = false;
  native.emit("restore");
  expect(setBounds).toHaveBeenCalledTimes(2);
  expect(bounds.width).toBe(666);

  // A settled programmatic widening beyond the minimize animation window must also be preserved.
  bounds = { x: 0, y: 25, width: 360, height: 660 };
  native.emit("resize");
  bounds = { x: 0, y: 25, width: 700, height: 660 };
  native.emit("resize");
  vi.advanceTimersByTime(2_000);
  native.minimized = true;
  native.emit("minimize");
  native.minimized = false;
  native.emit("restore");
  expect(setBounds).toHaveBeenCalledTimes(2);
  expect(bounds.width).toBe(700);
});

it("repairs a Windows main window startup on the matched display through the real Inspector persistence view", () => {
  const old = { x: -1534, y: 17, width: 1537, height: 846 };
  const app = startupFixture({ saved: old });
  expect(app.match).toHaveBeenCalledExactlyOnceWith(old);
  expect(app.startup.bounds).toEqual({ x: -1534, y: 19, ...defaults, minWidth: 800, minHeight: 600 });
  app.startup.manage(app.view);
  expect(app.manage).toHaveBeenCalledExactlyOnceWith(app.view);
  expect(app.saveState).toHaveBeenCalledExactlyOnceWith(app.view);
  expect(app.manage).toHaveBeenCalledBefore(app.saveState);
  expect(app.saveState).toHaveBeenCalledBefore(app.native.maximize);
  expect(app.native.maximize).toHaveBeenCalledOnce();
  expect(app.saved).toMatchObject(app.live);
});

it("fits the Windows main window startup on a short display without repeating after a manual restore", () => {
  const area = { x: 120, y: 40, width: 1280, height: 680 };
  const first = startupFixture({ area });
  first.startup.manage(first.view);
  expect(first.live).toEqual({ x: 120, y: 40, width: 1277, height: 677 });
  expect(first.native.maximize).toHaveBeenCalledOnce();
  const next = startupFixture({ area, saved: first.live });
  next.startup.manage(next.view);
  expect(next.live).toEqual(first.live);
  expect(next.saveState).not.toHaveBeenCalled();
  expect(next.native.maximize).not.toHaveBeenCalled();
});

it("leaves a half snap, other platforms, disconnected defaults and each out-of-tolerance startup component alone", () => {
  for (const app of [
    startupFixture({ saved: { width: 768 } }),
    startupFixture({ platform: "darwin" }), startupFixture({ platform: "linux" }),
    startupFixture({ saved: { isMaximized: undefined, isFullScreen: undefined } }),
    startupFixture({ saved: { x: NaN } }),
    startupFixture({ area: { ...workArea, height: 590 } }),
    startupFixture({ area: { ...workArea, width: 800, height: 600 } }),
    ...(["x", "y", "width", "height"] as const).map(key => startupFixture({ saved: { [key]: workArea[key] - 3 } }))
  ]) {
    app.startup.manage(app.view);
    expect(app.saved).toMatchObject(app.live);
    expect(app.saveState).not.toHaveBeenCalled();
    expect(app.native.maximize).not.toHaveBeenCalled();
  }
});

it("leaves explicit maximize and fullscreen to the keeper and preserves the Windows fallback", () => {
  for (const savedMaximized of [true, false]) {
    const app = startupFixture({ savedMaximized, saved: { isMaximized: !savedMaximized } });
    app.startup.manage(app.view);
    expect(app.match).not.toHaveBeenCalled();
    expect(app.saveState).not.toHaveBeenCalled();
    expect(app.native.maximize).toHaveBeenCalledOnce();
  }
  const fullscreen = startupFixture({ saved: { isFullScreen: true } });
  fullscreen.startup.manage(fullscreen.view);
  expect(fullscreen.native.fullscreen).toBe(true);
  expect(fullscreen.native.maximize).not.toHaveBeenCalled();
  expect(fullscreen.saveState).not.toHaveBeenCalled();
});

it("does not maximize a rejected placement, unchanged keeper state or retired startup window", () => {
  const moved = startupFixture();
  moved.live.x = 0;
  const ignored = startupFixture();
  ignored.saveState.mockImplementation(() => undefined);
  const failed = startupFixture();
  failed.saveState.mockImplementation(() => { throw new Error("Cannot save"); });
  const retired = startupFixture();
  retired.native.destroyed = true;
  for (const app of [moved, ignored, failed, retired]) {
    app.startup.manage(app.view);
    expect(app.native.maximize).not.toHaveBeenCalled();
  }
  expect(moved.saveState).not.toHaveBeenCalled();
  expect(retired.saveState).not.toHaveBeenCalled();
});
