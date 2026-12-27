import { EventEmitter } from "node:events";
import type { BrowserWindow, Rectangle } from "electron";
import { describe, expect, it, vi } from "vitest";
import { MainInspectorGeometry } from "../src/main-inspector-geometry.js";
import { sessionWindowDropBounds } from "../src/session-window-drop.js";
import { conversationWindowInitialBounds } from "../src/session-window-geometry.js";

function fixture() {
  const normal = { x: 80, y: 50, width: 1_100, height: 700 };
  const window = Object.assign(new EventEmitter(), {
    bounds: { ...normal },
    mode: "normal",
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    isMinimized() { return this.mode === "minimized"; },
    isMaximized() { return this.mode === "maximized"; },
    isFullScreen() { return this.mode === "fullscreen"; },
    isSimpleFullScreen() { return this.mode === "simple"; },
    webContents: { getZoomFactor: () => 1.25 },
    getMinimumSize: () => [800, 600],
    getBounds(): Rectangle { return { ...this.bounds }; },
    getNormalBounds(): Rectangle { return { ...this.bounds }; },
    setBounds: vi.fn((bounds: Rectangle) => { window.bounds = { ...bounds }; })
  });
  const geometry = new MainInspectorGeometry(window as unknown as BrowserWindow, bounds => bounds.x < 0
    ? { x: -1_280, y: 30, width: 1_280, height: 800 }
    : { x: 0, y: 0, width: 1_920, height: 1_080 });
  return { window, geometry, normal };
}

describe("main window right Inspector width", () => {
  it("opens and drops a task window with standalone width even during a synchronous Inspector resize", () => {
    const { window, geometry, normal } = fixture();
    const source = window as unknown as BrowserWindow;
    const owners = new WeakMap([[source, geometry]]);
    const open = () => conversationWindowInitialBounds(source, "session", owners, normal);
    const onResize = vi.fn(() => {
      expect(geometry.persistenceView.getBounds()).toEqual(normal);
      expect(open()).toEqual({ x: 110, y: 80, width: 1100, height: 700 });
    });
    window.once("resize", onResize);
    window.setBounds.mockImplementationOnce(next => {
      window.bounds = { ...next };
      window.emit("resize");
    });
    geometry.setWidth(400);
    expect(onResize).toHaveBeenCalledOnce();
    expect(window.bounds.width).toBe(1600);
    window.bounds = { x: 120, y: 70, width: 1660, height: 810 };
    expect(open()).toEqual({ x: 150, y: 100, width: 1100, height: 810 });
    expect(sessionWindowDropBounds({
      point: { x: -5, y: 890 }, workArea: { x: -1440, y: 0, width: 1440, height: 900 }, windowSize: open()
    })).toEqual({ x: -1100, y: 90, width: 1100, height: 810 });
    expect(conversationWindowInitialBounds(source, "partner", owners, normal))
      .toEqual({ x: 150, y: 100, width: 1660, height: 810 });
    expect(window.setBounds).toHaveBeenCalledOnce();
    expect(window.bounds.width).toBe(1660);
  });

  it.each(["maximized", "minimized", "fullscreen", "simple"])("uses only the %s initiating window's restore bounds", mode => {
    const { window, geometry } = fixture();
    const source = window as unknown as BrowserWindow;
    const owners = new WeakMap([[source, geometry]]);
    const defaults = { width: 1100, height: 760 };
    geometry.setWidth(400);
    window.mode = mode;
    window.bounds = { x: 0, y: 0, width: 1920, height: 1080 };
    window.getNormalBounds = () => ({ x: 90, y: 65, width: 1600, height: 760 });
    expect(conversationWindowInitialBounds(source, "session", owners, defaults))
      .toEqual({ x: 120, y: 95, width: 1100, height: 760 });

    const peer = fixture().window;
    peer.mode = mode;
    peer.bounds = { ...window.bounds };
    const openPeer = () => conversationWindowInitialBounds(peer as unknown as BrowserWindow, "session", owners, defaults);
    peer.getNormalBounds = () => ({ x: -1300, y: 50, width: 1040, height: 680 });
    expect(openPeer()).toEqual({ x: -1270, y: 80, width: 1040, height: 680 });
    peer.getNormalBounds = () => ({ ...peer.bounds, width: 0 });
    expect(openPeer()).toEqual(defaults);
    peer.destroyed = true;
    peer.getNormalBounds = () => { throw new Error("Retired source"); };
    expect(openPeer()).toEqual(defaults);
  });

  it("honors a collapse requested during synchronous expansion without leaking temporary width", () => {
    const { window, geometry, normal } = fixture();
    window.setBounds.mockImplementationOnce(next => {
      window.bounds = { ...next };
      geometry.setWidth(0);
    });
    geometry.setWidth(400);
    expect(window.bounds).toEqual(normal);
    expect(geometry.standaloneBounds()).toEqual(normal);
    expect(window.setBounds).toHaveBeenCalledTimes(2);
  });

  it("uses zoom once, preserves normal width for the window-state keeper and remembers a manual expanded resize", () => {
    const { window, geometry, normal } = fixture();
    const moved = vi.fn();
    geometry.persistenceView.on("move", moved);
    geometry.setWidth(400);
    geometry.setWidth(400);
    expect(window.setBounds).toHaveBeenCalledExactlyOnceWith({ ...normal, width: 1_600 });
    window.bounds = { x: 120, y: 70, width: 1_660, height: 810 };
    window.emit("move");
    expect(moved).toHaveBeenCalledOnce();
    const collapsed = { ...window.bounds, width: normal.width };
    expect(geometry.persistenceView.getBounds()).toEqual(collapsed);
    expect(window.getBounds().width).toBe(1_660);
    geometry.setWidth(0);
    expect(window.bounds).toEqual(collapsed);
    geometry.setWidth(160);
    expect(window.bounds).toEqual({ ...collapsed, width: 1_660 });
    geometry.reset();
    window.bounds = { ...normal };
    geometry.setWidth(160);
    expect(window.bounds.width).toBe(1_300);
  });

  it("attributes manual widths to the outgoing task, partner and group without jumping on a live switch", () => {
    const { window, geometry, normal } = fixture();
    geometry.setWidth(400);
    window.bounds.width = 1_644;
    geometry.setWidth(300, "partner");
    expect(window.bounds.width).toBe(1_644);
    window.bounds.width = 1_508;
    window.emit("resize");
    geometry.setWidth(280, "group");
    expect(window.bounds.width).toBe(1_508);
    window.bounds.width = 1_434;
    geometry.setWidth(0);
    expect(window.bounds).toEqual(normal);
    for (const [scope, expected] of [["group", 1_434], ["default", 1_644], ["partner", 1_508]] as const) {
      geometry.setWidth(150, scope);
      expect(window.bounds.width).toBe(expected);
      expect(geometry.persistenceView.getBounds()).toEqual(normal);
      geometry.setWidth(0);
    }
    expect(() => geometry.setWidth(100, "other")).toThrow();
    geometry.reset();
    geometry.setWidth(160, "partner");
    expect(window.bounds.width).toBe(1_300);
  });

  it("keeps the first expanded width with its original scope and ignores non-normal resize events", () => {
    const { window, geometry } = fixture();
    geometry.setWidth(400, "partner");
    geometry.setWidth(300, "group");
    window.mode = "maximized";
    window.bounds.width = 1_920;
    window.emit("resize");
    geometry.setWidth(0);
    window.bounds.width = 1_600;
    window.mode = "normal";
    window.emit("unmaximize");
    geometry.setWidth(240, "group");
    expect(window.bounds.width).toBe(1_400);
    geometry.setWidth(0);
    geometry.setWidth(160, "partner");
    expect(window.bounds.width).toBe(1_600);
  });

  it("uses only right-hand room and restores onto the new display after a move", () => {
    const { window, geometry } = fixture();
    window.bounds.x = 700;
    geometry.setWidth(400);
    expect(window.bounds).toEqual({ x: 700, y: 50, width: 1_220, height: 700 });
    window.bounds = { x: -960, y: 120, width: 1_220, height: 760 };
    const restored = { x: -1_100, y: 70, width: 1_100, height: 760 };
    expect(geometry.persistenceView.getBounds()).toEqual(restored);
    geometry.setWidth(0);
    expect(window.bounds).toEqual(restored);
    geometry.setWidth(400);
    expect(window.bounds).toEqual(restored);
  });

  it.each([["maximized", "unmaximize"], ["minimized", "restore"], ["fullscreen", "leave-full-screen"],
    ["simple", "leave-full-screen"]] as const)("never resizes a %s window and honors the latest request on restore", (mode, event) => {
    const { window, geometry, normal } = fixture();
    window.mode = mode;
    geometry.setWidth(400);
    expect(window.setBounds).not.toHaveBeenCalled();
    window.mode = "normal";
    window.emit(event);
    expect(window.bounds.width).toBe(1_600);
    window.mode = mode;
    geometry.setWidth(0);
    expect(window.setBounds).toHaveBeenCalledOnce();
    window.mode = "normal";
    window.emit(event);
    expect(window.bounds).toEqual(normal);
    window.destroyed = true;
    geometry.setWidth(400);
    expect(window.setBounds).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed, fractional and out-of-range widths before touching geometry", () => {
    const { geometry, window } = fixture();
    for (const width of [-1, 0.1, 2_049, NaN, Infinity, "420", null, []]) expect(() => geometry.setWidth(width)).toThrow(TypeError);
    expect(window.setBounds).not.toHaveBeenCalled();
  });
});
