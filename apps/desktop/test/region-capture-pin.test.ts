import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScreenshotTranslationStore } from "../src/screenshot-translation-store.js";
import { DesktopRegionCapture, REGION_CAPTURE_IPC } from "../src/region-capture.js";
import { initialPinBounds, zoomedPinBounds } from "../src/region-capture-pin.js";

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const url = "joko://app/region-capture.html";
  const png = Buffer.alloc(33);
  png.set([137,80,78,71,13,10,26,10]); png.writeUInt32BE(13, 8); png.write("IHDR", 12);
  png.writeUInt32BE(400, 16); png.writeUInt32BE(200, 20);
  const pixel = { toBitmap: () => Buffer.from([255, 10, 0, 255]) };
  const image = { isEmpty: () => false, getSize: () => ({ width: 400, height: 200 }), toPNG: () => png,
    crop(rect: Electron.Rectangle) { return rect.width === 1 && rect.height === 1 ? pixel : this; } };
  const display = { id: 2, bounds: { x: -800, y: -100, width: 800, height: 400 }, scaleFactor: 2,
    workArea: { x: -800, y: -100, width: 800, height: 380 } };
  const cursor = vi.fn(() => ({ x: -540, y: 90 }));
  const windows: Host[] = [];
  class Host extends EventEmitter {
    dead = false;
    focused = true;
    webContents = Object.assign(new EventEmitter(), { id: windows.length + 1, getURL: () => url, mainFrame: { url },
      send: vi.fn(), isDestroyed: () => this.dead, setWindowOpenHandler() {} });
    get event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
    constructor(public bounds: Electron.Rectangle) { super(); windows.push(this); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents = vi.fn();
    setOpacity = vi.fn();
    getBounds() { return this.bounds; }
    setBounds(bounds: Electron.Rectangle) { this.bounds = bounds; }
    setPosition = vi.fn();
    hide = vi.fn();
    show = vi.fn();
    showInactive = vi.fn();
    isDestroyed() { return this.dead; }
    isFocused() { return this.focused; }
    async loadURL() { this.emit("ready-to-show"); }
    destroy() { if (!this.dead) { this.dead = true; this.emit("closed"); } }
  }
  const menu = vi.fn((_items: { label?: string; enabled?: boolean; click?: () => void }[]) => ({ popup: vi.fn() }));
  const save = vi.fn(async () => ({ canceled: true, filePath: "" })), copy = vi.fn();
  const power = new EventEmitter();
  return { cursor, display, windows, power, menu, url, image, copy, save, png, api: {
    BrowserWindow: Host, nativeImage: { createFromBuffer: () => image }, clipboard: { writeImage: copy, writeText: vi.fn() },
    dialog: { showSaveDialog: save }, Menu: { buildFromTemplate: menu }, powerMonitor: power,
    screen: Object.assign(new EventEmitter(), { getAllDisplays: () => [display], getCursorScreenPoint: cursor, getDisplayNearestPoint: () => display }),
    session: { fromPartition: () => ({ on() {}, setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, setDisplayMediaRequestHandler() {} }) },
    desktopCapturer: { getSources: async () => [{ display_id: "2", thumbnail: image }] }
  } };
});
vi.mock("electron", () => native.api);

type Host = typeof native.windows[number];
let directory: string, host: DesktopRegionCapture;
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const deliver = vi.fn((_owner: unknown, _value: unknown) => true);
let owner: { owner: string; documentOccurrence: string };
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "joko-pins-"));
  native.windows.length = 0;
  handlers.clear();
  owner = { owner: "node", documentOccurrence: "page" };
  host = new DesktopRegionCapture({ entryUrl: () => native.url, preload: "capture.cjs", locale: () => "en",
    fileClipboard: () => { throw new Error("Unexpected recording"); },
    dark: () => false, node: () => owner, installResources: () => {}, canStopByShortcut: () => false,
    translations: new ScreenshotTranslationStore(join(directory, "preferences.json")), deliver });
  host.register({ handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) } as never);
});
afterEach(async () => {
  host.dispose();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const call = async (window: Host, name: keyof typeof REGION_CAPTURE_IPC, ...args: unknown[]) =>
  handlers.get(REGION_CAPTURE_IPC[name])!(window.event, ...args);
const pin = (window: Host, ...args: unknown[]) => call(window, "pin", ...args);
const pinSelection = async () => {
  expect(await host.begin()).toBe(true);
  const capture = native.windows.at(-1)!;
  await call(capture, "select", { top: 0.25, left: 0.25, right: 0.5, bottom: 0.5 });
  expect(await call(capture, "action", "pin", native.png)).toBe(true);
  expect(capture.dead).toBe(true);
  return native.windows.at(-1)!;
};

it("fits tall captures on a negative-coordinate screen and keeps zoom centered at the selected point", () => {
  expect(initialPinBounds({ width: 200, height: 1000 }, native.display.workArea,
    { x: -24, y: 140, width: 200, height: 100 })).toEqual({ x: -76, y: -100, width: 76, height: 380 });
  expect(zoomedPinBounds({ width: 200, height: 100 }, { x: -600, y: 0, width: 200, height: 100 }, 2, { x: 50, y: 40 }))
    .toEqual({ x: -650, y: -40, width: 400, height: 200 });
});

it("anchors at the original selection, uses native drag coordinates and restricts interaction to its own window", async () => {
  const window = await pinSelection();
  expect(window.bounds).toMatchObject({ x: -600, y: 0, width: 200, height: 100, resizable: false });
  expect(window.showInactive).toHaveBeenCalledOnce();
  expect(window.show).not.toHaveBeenCalled();
  await expect(call(window, "action", "attach", native.png)).rejects.toThrow();
  await expect(call(window, "select", {})).rejects.toThrow();
  expect(() => handlers.get(REGION_CAPTURE_IPC.pin)!({ ...window.event, senderFrame: { url: native.url } }, "copy")).toThrow();
  expect(await pin(window, "zoom", Infinity, 4, 8)).toBe(false);
  expect(await pin(window, "zoom", 1, 50, 20)).toBe(true);
  expect(window.bounds).toMatchObject({ x: -605, y: -2, width: 220, height: 110 });
  await pin(window, "reset");
  expect(window.bounds).toMatchObject({ x: -595, y: 3, width: 200, height: 100 });
  await pin(window, "dragStart");
  native.cursor.mockReturnValueOnce({ x: -526, y: 81 });
  await pin(window, "dragMove", 7000, 8237);
  expect(window.setPosition).toHaveBeenCalledWith(-581, -6, false);
  await pin(window, "dragEnd");
  expect(await pin(window, "dragMove")).toBe(false);
  await pin(window, "opacity", -45);
  await pin(window, "opacity", -5);
  expect(await call(window, "read")).toMatchObject({ mode: "pin", attachAvailable: false, pin: { zoom: 1, opacity: 0.2 } });
  for (let index = 0; index < 6; index++) await pin(window, "zoom", 10_000, 1, 5);
  expect(await call(window, "read")).toMatchObject({ pin: { zoom: 5 } });
  for (let index = 0; index < 10; index++) await pin(window, "zoom", -99, 1, 5);
  expect(await call(window, "read")).toMatchObject({ pin: { zoom: 0.1 } });
});

it("lets pointer events through except for unlocking, and disables late menus and saves on screen lock", async () => {
  const window = await pinSelection();
  await pin(window, "menu");
  const item = (name: string) => native.menu.mock.calls.at(-1)![0].find(entry => entry.label === name)!;
  item("Click through").click!();
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  expect(await pin(window, "copy")).toBe(false);
  await pin(window, "unlockHover", true);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
  await pin(window, "unlockHover", false);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  await pin(window, "unlock");
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
  type Save = { canceled: boolean; filePath: string };
  let reply!: (result: Save) => void;
  native.save.mockReturnValueOnce(new Promise<Save>(resolve => { reply = resolve; }));
  const saving = pin(window, "save");
  const path = join(directory, "late.png");
  native.power.emit("lock-screen");
  expect(window.dead).toBe(true);
  reply({ canceled: false, filePath: path });
  expect(await saving).toBe(false);
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  item("Copy").click!();
  expect(native.copy).not.toHaveBeenCalled();
});

it("copies and saves only the frozen PNG and never asks a replacement document or another owner", async () => {
  const window = await pinSelection();
  window.focused = false;
  expect(await pin(window, "copy")).toBe(false);
  expect(await pin(window, "ask")).toBe(false);
  window.focused = true;
  expect(await pin(window, "copy", "forged")).toBe(true);
  expect(native.copy).toHaveBeenCalledExactlyOnceWith(native.image);
  const path = join(directory, "snapshot.png");
  native.save.mockResolvedValueOnce({ canceled: false, filePath: path });
  expect(await pin(window, "save")).toBe(true);
  expect(await readFile(path)).toEqual(native.png);
  await pin(window, "menu");
  const ask = native.menu.mock.calls.at(-1)![0].find(entry => entry.label === "Ask in a new task")!;
  ask.click!();
  expect(deliver).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ action: "ask", bytes: new Uint8Array(native.png) }));
  owner = { ...owner, documentOccurrence: "replacement" };
  await Promise.resolve();
  ask.click!();
  expect(await pin(window, "ask")).toBe(false);
  owner = { owner: "different", documentOccurrence: "page" };
  expect(await pin(window, "ask")).toBe(false);
  expect(deliver).toHaveBeenCalledOnce();
});

it("copies only an in-frame native pixel and remembers only the most recent exported region of the active display", async () => {
  const write = native.api.clipboard.writeText;
  await host.begin();
  const first = native.windows.at(-1)!;
  expect(await call(first, "read")).toMatchObject({ lastRegion: undefined });
  for (const invalid of [[-1, 0, "hex"], [400, 1, "hex"], [1, 200, "rgb"], [NaN, 0, "hex"], [0, 0.1, "rgb"], [0, 0, "abc"]]) {
    await expect(call(first, "color", ...invalid)).rejects.toThrow();
  }
  first.focused = false;
  await expect(call(first, "color", 0, 0, "rgb")).rejects.toThrow();
  first.focused = true;
  expect(write).not.toHaveBeenCalled();
  await call(first, "color", 0, 0, "hex");
  expect(write).toHaveBeenLastCalledWith("#000AFF");
  await call(first, "select", { top: 0.1, left: 0.1, right: 0.9, bottom: 0.9 });
  await call(first, "color", 399, 199, "rgb");
  expect(write).toHaveBeenLastCalledWith("0, 10, 255");
  await call(first, "cancel");
  await host.begin();
  expect(await call(native.windows.at(-1)!, "read")).toMatchObject({ lastRegion: undefined });
  const window = await pinSelection();
  await expect(call(window, "color", 0, 0, "rgb")).rejects.toThrow();
  await host.begin();
  expect(await call(native.windows.at(-1)!, "read")).toMatchObject({ lastRegion: { top: 0.25, left: 0.25, right: 0.5, bottom: 0.5 } });
  native.power.emit("lock-screen");
  await host.begin();
  expect(await call(native.windows.at(-1)!, "read")).toMatchObject({ lastRegion: undefined });
});

it("restores every frozen display on reselect and invalidates the previously selected bytes", async () => {
  vi.spyOn(native.api.screen, "getAllDisplays").mockReturnValue([native.display, {
    ...native.display, id: 3, bounds: { ...native.display.bounds, x: 0 }
  }]);
  vi.spyOn(native.api.desktopCapturer, "getSources").mockResolvedValue([{ display_id: "2", thumbnail: native.image },
    { display_id: "3", thumbnail: native.image }]);
  await host.begin();
  const first = native.windows.at(-2)!, second = native.windows.at(-1)!;
  const region = { top: 0.1, left: 0.25, right: 0.75, bottom: 0.9 };
  expect(await call(first, "clear")).toBe(false);
  await call(first, "select", region);
  expect(second.hide).toHaveBeenCalledOnce();
  expect(second.dead).toBe(false);
  await expect(call(second, "select", region)).rejects.toThrow();
  expect(await call(first, "clear")).toBe(true);
  await expect(call(first, "action", "copy", native.png)).rejects.toThrow();
  expect(second.showInactive).toHaveBeenCalledTimes(2);
  await call(second, "select", region);
  expect(first.hide).toHaveBeenCalledOnce();
  await call(second, "action", "copy", native.png);
  await host.begin();
  expect(await call(native.windows.at(-2)!, "read")).toMatchObject({ lastRegion: undefined });
  expect(await call(native.windows.at(-1)!, "read")).toMatchObject({ lastRegion: region });
});

it("retires the oldest of 32 pins and leaves the active selection open when closing all pins", async () => {
  const windows: Host[] = [];
  for (let i = 0; i < 33; i++) windows.push(await pinSelection());
  expect(windows.map(window => window.dead)).toEqual([true, ...Array(32).fill(false)]);
  expect(await host.begin()).toBe(true);
  const current = native.windows.at(-1)!;
  await expect(pin(current, "copy")).rejects.toThrow();
  await pin(windows.at(-1)!, "menu");
  native.menu.mock.calls.at(-1)![0].find(entry => entry.label === "Close all pins")!.click!();
  expect(windows.every(window => window.dead)).toBe(true);
  expect(current.dead).toBe(false);
});
