import { EventEmitter } from "node:events";
import type { BrowserWindow, Rectangle } from "electron";
import { describe, expect, it, vi } from "vitest";
import { MainInspectorGeometry } from "../src/main-inspector-geometry.js";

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
