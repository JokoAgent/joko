import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ScreenshotTranslationStore } from "../src/screenshot-translation-store.js";

const capture = vi.hoisted(() => {
  const url = "joko://app/region-capture.html";
  const png = Buffer.alloc(33);
  png.set([137,80,78,71,13,10,26,10]); png.writeUInt32BE(13, 8); png.write("IHDR", 12);
  png.writeUInt32BE(8, 16); png.writeUInt32BE(8, 20);
  const image = { isEmpty: () => false, getSize: () => ({ width: 8, height: 8 }), toPNG: () => png, crop() { return this; } };
  const display = { id: 2, bounds: { x: 0, y: 0, width: 8, height: 8 }, workArea: { x: 0, y: 0, width: 8, height: 8 }, scaleFactor: 1 };
  const send = vi.fn(), noop = () => {}, setBounds = vi.fn();
  const frame = { url };
  const contents = { id: 8, getURL: () => url, mainFrame: frame, send, isDestroyed: () => false, on: noop, once: noop, setWindowOpenHandler: noop };
  const focused = vi.fn(() => true);
  const grant = vi.fn<(handler: (request: unknown, reply: (source: unknown) => void) => void) => void>();
  class Screen {
    webContents = contents;
    isDestroyed = () => false;
    isFocused = focused;
    setAlwaysOnTop = noop;
    getBounds = () => display.bounds;
    setBounds = setBounds;
    setSkipTaskbar = noop;
    setMovable = noop;
    setResizable = noop;
    setMinimumSize = noop;
    setContentProtection = noop;
    show = noop;
    hide = noop;
    showInactive = noop;
    minimize = noop;
    setVisibleOnAllWorkspaces = noop;
    once = noop;
    loadURL = async () => {};
    destroy = noop;
  }
  return { send, png, focused, setBounds, grant, url, event: { sender: contents, senderFrame: frame }, electron: {
    BrowserWindow: Screen, nativeImage: { createFromBuffer: () => image }, clipboard: { writeImage: vi.fn() },
    powerMonitor: { on: noop, off: noop },
    screen: { on: noop, off: noop, getAllDisplays: () => [display], getCursorScreenPoint: noop, getDisplayNearestPoint: () => display },
    session: { fromPartition: () => ({ on: noop, setPermissionCheckHandler: noop, setPermissionRequestHandler: noop, setDisplayMediaRequestHandler: grant }) },
    desktopCapturer: { getSources: async () => [{ display_id: "2", thumbnail: image }] }
  } };
});
vi.mock("electron", () => capture.electron);

import { DesktopRegionCapture, supportsRegionCapture, REGION_CAPTURE_IPC, regionCaptureControlBounds, regionCaptureCrop,
  regionOutputSize, validRegionPngHeader, validRegionRecording } from "../src/region-capture.js";
import { captureWindowRects, captureWindowSnapshot, displayCaptureFrame, recordingPanelBounds, scrollingPanelBounds } from "../src/region-capture-layout.js";

it("binds automatic scroll exclusively to the matching private row at the selected display center", () => {
  const scroll = vi.fn(() => true);
  const top = Object.assign([-800, 0, 800, 800], { regions: [[-1, -1, 1, -800, 0, 200, 800]] });
  const raw = Object.assign([[0, 0, 200, 200], top, [-800, 0, 800, 800]], { scroll });
  const capture = captureWindowSnapshot(raw, { x: -800, y: 0, width: 800, height: 800 });
  const behind = capture.scrollTarget?.({ left: 0.1, right: 0.9, top: 0, bottom: 1 });
  const front = capture.scrollTarget?.({ left: 0.05, right: 0.2, top: 0.25, bottom: 0.5 });
  expect(scroll).not.toHaveBeenCalled();
  expect(behind?.()).toBe(true);
  expect(scroll).toHaveBeenLastCalledWith(2, -400, 400, 120);
  scroll.mockReturnValueOnce(false);
  expect(front?.()).toBe(false);
  expect(scroll).toHaveBeenLastCalledWith(1, -700, 300, 40);
  expect(JSON.stringify(capture.windows)).not.toContain("scroll");
  expect(captureWindowSnapshot([[0, 0, 800, 800]], { x: 0, y: 0, width: 800, height: 800 }).scrollTarget).toBeUndefined();
});

it("clips X11 shapes without filling single-pixel strips and rebases visible ancestry across displays", () => {
  const frame = { x: -100, y: 0, width: 100, height: 100 };
  const layout = [-140, 0, 130, 100, -140, 10, 20, 10, -110, 0, 30, 50, -100, 25, 30, 50];
  const row = Object.assign(layout, { regions: [
    [-1, 2, 1, -140, 0, 41, 100, -70, 0, 60, 100, -150, 25, 155, 50],
    [0, -1, -1], [0, -1, -1], [2, -1, 1, -100, 25, 30, 10]
  ] });
  const [window] = captureWindowRects([row], frame);
  expect(window?.children).toEqual([{ left: 0, top: 0, right: 0.2, bottom: 0.5 }, { left: 0, top: 0.25, right: 0.2, bottom: 0.5 }]);
  expect(window?.regions).toEqual([
    { parent: -1, bounding: [{ left: 0, top: 0, right: 0.01, bottom: 1 }, { left: 0.3, top: 0, right: 0.9, bottom: 1 }],
      input: [{ left: 0, top: 0.25, right: 0.9, bottom: 0.75 }] },
    { parent: 0 }, { parent: 1, input: [{ left: 0, top: 0.25, right: 0.2, bottom: 0.35 }] }
  ]);
  for (const mask of [[0, 0, 0], [-1, -2, 0], [-1, 1, 0], [-1, 0, 1, 0, 0, Infinity, 4], [-1, -1, "input"]]) {
    expect(captureWindowRects([Object.assign([-100, 0, 50, 50], { regions: [mask] })], frame)).toEqual([]);
  }
});

it("queries the frozen front window in physical coordinates and drops replaced or unrelated accessibility rectangles", async () => {
  const elements = vi.fn(async (_index: number, _x: number, _y: number) =>
    [[-600, 0, 600, 900, -600, 0, 300, 225, -300, 450, 300, 450], [-600, 0, 300, 225]]);
  const raw = Object.assign([[0, 0, 200, 200], [-600, 0, 600, 900], [-1200, 0, 1200, 900]], { elements });
  const { windows, query } = captureWindowSnapshot(raw, { x: -1200, y: 0, width: 1200, height: 900 });
  expect(windows).toHaveLength(2);
  expect(await query!(0.6, NaN)).toBeUndefined();
  expect(await query!(1, 0.1)).toBeUndefined();
  expect(elements).not.toHaveBeenCalled();
  const first = query!(0.625, 0.125);
  expect(await query!(0.1, 0.1)).toBeUndefined();
  const child = { left: 0.5, top: 0, right: 0.75, bottom: 0.25 };
  expect(await first).toEqual({ index: 0, preferred: child, children: [child] });
  expect(elements).toHaveBeenCalledExactlyOnceWith(1, -450, 112.5);
  elements.mockResolvedValueOnce([[-1200, 0, 1200, 900]]);
  expect(await query!(0.625, 0.125)).toBeUndefined();
  elements.mockRejectedValueOnce(new Error("No accessibility permission"));
  expect(await query!(0.625, 0.125)).toBeUndefined();
});

it("clips ordered native windows and their children to the matching monitor, including negative origins", () => {
  const display = { bounds: { x: -800, y: 0, width: 800, height: 600 }, scaleFactor: 1.5 };
  const toPixels = vi.fn(() => ({ x: -1200, y: 0, width: 1200, height: 900 }));
  const frame = displayCaptureFrame(display, "win32", [1, 1.5], toPixels);
  expect(toPixels).toHaveBeenCalledWith(display.bounds);
  expect(displayCaptureFrame(display, "darwin", [1, 1.5], toPixels)).toEqual(display.bounds);
  expect(displayCaptureFrame(display, "linux", [1.5, 1.5], toPixels)).toEqual(frame);
  expect(displayCaptureFrame(display, "linux", [1, 1.5], toPixels)).toBeUndefined();
  const rectangles = [[-600, -10, 800, 460, -700, 225, 400, 400, 50, 0, 100, 100],
    [0, 100, 1200, 900], [-1200, 0, 1200, 900]];
  expect(captureWindowRects(rectangles, frame)).toEqual([
    { bounds: { left: 0.5, top: 0, right: 1, bottom: 0.5 },
      children: [{ left: 0.5, top: 0.25, right: 0.75, bottom: 0.5 }] },
    { bounds: { left: 0, top: 0, right: 1, bottom: 1 }, children: [] }
  ]);
  expect(captureWindowRects(rectangles, undefined)).toEqual([]);
  for (const invalid of [[[0, 0, 10, 10, "title"]], [[0, 0, 10, NaN]], Array(257).fill(rectangles[0]), [Array(520).fill(5)]]) {
    expect(captureWindowRects(invalid, frame)).toEqual([]);
  }
});

it("offers desktop capture on local X11 only and rejects Wayland, forwarded addresses and malformed screens", () => {
  for (const display of [":0", ":9.0", ":12345.99"]) {
    expect(supportsRegionCapture("linux", { DISPLAY: display, XDG_SESSION_TYPE: "x11" })).toBe(true);
    for (const mixed of [{ XDG_SESSION_TYPE: "Wayland " }, { WAYLAND_DISPLAY: "wayland-0" }, { WAYLAND_SOCKET: "0" }, { XWAYLAND_DISPLAY: ":2" }]) {
      expect(supportsRegionCapture("linux", { DISPLAY: display, ...mixed })).toBe(false);
    }
  }
  for (const display of [undefined, "", "localhost:10.0", "127.0.0.1:0", "unix:0", ":0\n", ":123456", ":7.100", " :10", ":0."]) {
    expect(supportsRegionCapture("linux", { DISPLAY: display })).toBe(false);
  }
  for (const platform of ["darwin", "win32"]) expect(supportsRegionCapture(platform, {})).toBe(true);
  expect(supportsRegionCapture("freebsd", { DISPLAY: ":0" })).toBe(false);
});

it("keeps translation in the focused capture and resolves its target from the Desktop owner at export", async () => {
  const home = await mkdtemp(join(tmpdir(), "joko-capture-"));
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const translations = new ScreenshotTranslationStore(join(home, "target.json")), deliver = vi.fn((_owner: unknown, _file: unknown) => true);
  let owner = { owner: "node", documentOccurrence: "window" };
  const host = new DesktopRegionCapture({ entryUrl: () => capture.url, preload: "capture.cjs", locale: () => "en",
    fileClipboard: () => { throw new Error("Unexpected recording"); },
    dark: () => false, node: () => owner, installResources: () => {}, canStopByShortcut: () => false, translations, deliver });
  onTestFinished(async () => { host.dispose(); await rm(home, { recursive: true, force: true }); });
  host.register({ handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) } as never);
  const call = async (name: keyof typeof REGION_CAPTURE_IPC, ...args: unknown[]) => handlers.get(REGION_CAPTURE_IPC[name])!(capture.event, ...args);
  for (const draftKey of ["", "a".repeat(257)]) expect(await host.begin({ owner: "node", draftKey })).toBe(false);
  expect(await host.begin({ owner: "other", draftKey: "target" })).toBe(false);
  expect(await host.begin({ owner: "node", draftKey: "target" })).toBe(true);
  expect(await host.begin({ owner: "node", draftKey: "second" })).toBe(false);
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  expect(await host.begin({ owner: "node", draftKey: "third" })).toBe(false);
  expect(await call("action", "attach", capture.png)).toBe(true);
  expect(deliver).toHaveBeenCalledExactlyOnceWith(owner, expect.objectContaining({ action: "attach", draftKey: "target", language: "" }));
  deliver.mockClear();
  expect(await host.begin({ owner: "node", draftKey: "only-attach" })).toBe(true);
  expect(await call("read")).toMatchObject({ attachAvailable: true, translation: { preference: "ui", language: "en" } });
  await expect(call("setTranslation", "zh-TW")).rejects.toThrow();
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  capture.focused.mockReturnValueOnce(false);
  await expect(call("setTranslation", "pt-BR")).rejects.toThrow();
  await expect(call("setTranslation", "xx")).rejects.toThrow();
  expect(await translations.read()).toBe("ui");
  await call("setTranslation", "pt-BR");
  expect(capture.send).toHaveBeenCalledWith(REGION_CAPTURE_IPC.translationChanged, expect.objectContaining({ language: "pt-BR" }));
  expect(await call("action", "translate", capture.png, "de")).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
  expect(await call("action", "translate", capture.png, "pt-BR")).toBe(true);
  expect(deliver).toHaveBeenCalledWith(owner, expect.objectContaining({ action: "translate", language: "pt-BR" }));
  expect(deliver.mock.calls[0]?.[1]).not.toHaveProperty("draftKey");
  await expect(call("setTranslation", "de")).rejects.toThrow();
  expect(await host.begin({ owner: "node", draftKey: "only-attach" })).toBe(true);
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  expect(await call("action", "ask", capture.png)).toBe(true);
  expect(deliver).toHaveBeenLastCalledWith(owner, expect.objectContaining({ action: "ask", language: "", bytes: new Uint8Array(capture.png) }));
  expect(deliver.mock.calls[1]?.[1]).not.toHaveProperty("draftKey");
  await host.begin();
  expect(await call("read")).toMatchObject({ translation: { preference: "pt-BR" } });
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  owner = { ...owner, documentOccurrence: "replacement" };
  await expect(call("setTranslation", "de")).rejects.toThrow();
  expect(await call("action", "ask", capture.png)).toBe(false);
  expect(await call("action", "translate", capture.png, "pt-BR")).toBe(false);
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(await call("action", "copy", capture.png)).toBe(true);
  expect(capture.electron.clipboard.writeImage).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(await host.begin({ owner: "node", draftKey: "text-with-image" })).toBe(true);
  expect(await call("read")).toMatchObject({ copyToDraft: true });
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  expect(await call("action", "copy", capture.png)).toBe(true);
  expect(capture.electron.clipboard.writeImage).toHaveBeenCalledTimes(2);
  expect(deliver).toHaveBeenLastCalledWith(owner, expect.objectContaining({ action: "attach", draftKey: "text-with-image",
    bytes: new Uint8Array(capture.png) }));
  await expect(call("action", "copy", capture.png)).rejects.toThrow();
  expect(await host.begin({ owner: "node", draftKey: "retired" })).toBe(true);
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  owner = { ...owner, owner: "other" };
  expect(await call("action", "copy", capture.png)).toBe(false);
  expect(deliver).toHaveBeenCalledTimes(3);
});

it("keeps the original selection resolution for long screenshots while fitting recording formats", () => {
  const selection = { width: 3840, height: 2160 };
  expect(regionOutputSize("scroll", selection)).toEqual(selection);
  expect(regionOutputSize("gif", selection)).toEqual({ width: 960, height: 540 });
  expect(regionOutputSize("mp4", selection)).toEqual({ width: 1920, height: 1080 });
  expect(regionOutputSize("video", selection)).toEqual({ width: 1920, height: 1080 });
});

it("detaches only a validated long image and keeps the editor bound to its original draft and dimensions", async () => {
  const home = await mkdtemp(join(tmpdir(), "joko-scroll-"));
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const original = { owner: "node", documentOccurrence: "original" };
  let node = original;
  const deliver = vi.fn(() => true);
  const host = new DesktopRegionCapture({ entryUrl: () => capture.url, preload: "capture.cjs", locale: () => "en",
    dark: () => false, node: () => node, installResources: () => {}, canStopByShortcut: () => true,
    translations: new ScreenshotTranslationStore(join(home, "target.json")), deliver,
    fileClipboard: () => { throw new Error("No file transfer expected."); } });
  onTestFinished(async () => { host.dispose(); await rm(home, { recursive: true, force: true }); });
  host.register({ handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) } as never);
  const call = async (name: keyof typeof REGION_CAPTURE_IPC, ...args: unknown[]) => handlers.get(REGION_CAPTURE_IPC[name])!(capture.event, ...args);
  expect(await host.begin({ owner: original.owner, draftKey: "retained" })).toBe(true);
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  await expect(call("minimizeEditor")).rejects.toThrow();
  await call("startLive", "scroll", false, false);
  await expect(call("moveLive", true, 0, 0)).rejects.toThrow();
  await expect(call("scroll", "start")).rejects.toThrow();
  await expect(call("scroll", "step", 8, 8)).rejects.toThrow();
  await expect(call("endLive", true)).rejects.toThrow();
  const wrongHeight = Buffer.from(capture.png);
  wrongHeight.writeUInt32BE(9, 20);
  await expect(call("endLive", true, wrongHeight)).rejects.toThrow();
  const tooTall = Buffer.from(capture.png);
  tooTall.writeUInt32BE(32_769, 20);
  await expect(call("endLive", true, tooTall)).rejects.toThrow("Invalid scrolling screenshot size");
  await call("endLive", true, capture.png);
  host.retireSelection();
  await expect(call("read")).rejects.toThrow();
  await expect(call("listWindows")).rejects.toThrow();
  await expect(call("startLive", "scroll", false, false)).rejects.toThrow();
  await expect(call("action", "copy", wrongHeight)).rejects.toThrow();
  capture.focused.mockReturnValueOnce(false);
  await expect(call("minimizeEditor")).rejects.toThrow();
  await call("minimizeEditor");
  await call("setTranslation", "pt-PT");
  node = { ...original, documentOccurrence: "other" };
  expect(await call("action", "attach", capture.png)).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
  node = original;
  expect(await call("action", "attach", capture.png)).toBe(true);
  expect(deliver).toHaveBeenCalledWith(original, expect.objectContaining({ action: "attach", draftKey: "retained" }));
  await expect(call("action", "attach", capture.png)).rejects.toThrow();
});

it("admits a Linux monitor only after the original video grant and retires it before resume", async () => {
  const home = await mkdtemp(join(tmpdir(), "joko-recording-audio-"));
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const frames = Uint8Array.of(0, 0, 0, 63, 0, 0, 0, 191);
  const audio = { supports: vi.fn(() => true), start: vi.fn(async (_id: object, _active: () => boolean, _signal: AbortSignal) => {}),
    read: vi.fn(async () => frames), stop: vi.fn(async (_id?: object) => {}) };
  const host = new DesktopRegionCapture({ entryUrl: () => capture.url, preload: "capture.cjs", locale: () => "en",
    dark: () => false, node: () => undefined, installResources: () => {}, canStopByShortcut: () => true,
    translations: new ScreenshotTranslationStore(join(home, "target.json")), deliver: () => false,
    fileClipboard: () => ({ copy: vi.fn(), retireScope: vi.fn() }) }, audio);
  onTestFinished(async () => { host.dispose(); await rm(home, { recursive: true, force: true }); });
  host.register({ handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) } as never);
  const call = async (name: keyof typeof REGION_CAPTURE_IPC, ...args: unknown[]) => handlers.get(REGION_CAPTURE_IPC[name])!(capture.event, ...args);
  const display = (overrides = {}) => new Promise<unknown>(resolve => capture.grant.mock.calls.at(-1)![0]({
    frame: capture.event.senderFrame, userGesture: true, videoRequested: true, audioRequested: false, ...overrides
  }, resolve));
  expect(await host.begin()).toBe(true);
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  await call("startLive", "video", true, false);
  await expect(call("systemAudio", "fake")).rejects.toThrow();
  await call("endLive", false);
  audio.supports.mockReturnValueOnce(false);
  await expect(call("startLive", "video", false, true)).resolves.toEqual({ error: "systemAudioFailed" });
  expect(await display()).toEqual({});
  expect(audio.start).not.toHaveBeenCalled();
  const first = await call("startLive", "mp4", true, true) as { systemAudioToken: string };
  expect(first.systemAudioToken).toBeTruthy();
  await expect(call("systemAudio", first.systemAudioToken)).rejects.toThrow();
  expect(await display({ audioRequested: true })).toEqual({});
  expect(await display({ userGesture: false })).toEqual({});
  expect(await display({ frame: { url: capture.url } })).toEqual({});
  expect(await display()).toEqual({ video: expect.objectContaining({ display_id: "2" }) });
  await expect(call("systemAudio", first.systemAudioToken, true)).rejects.toThrow();
  await expect(call("systemAudio", "another")).rejects.toThrow();
  expect(audio.start).not.toHaveBeenCalled();
  await expect(call("systemAudio", first.systemAudioToken)).resolves.toEqual(frames);
  await call("showLive");
  const [id, active, signal] = audio.start.mock.calls[0]!;
  expect(active()).toBe(true);
  let release!: () => void;
  audio.read.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return frames; });
  const pending = call("systemAudio", first.systemAudioToken);
  await expect(call("systemAudio", first.systemAudioToken)).rejects.toThrow();
  await call("pauseLive", true);
  expect(active()).toBe(false);
  expect(signal.aborted).toBe(true);
  expect(audio.stop).toHaveBeenCalledWith(id);
  release();
  await expect(pending).rejects.toThrow();
  await expect(call("systemAudio", first.systemAudioToken)).rejects.toThrow();
  const next = await call("pauseLive", false);
  expect(next).toBeTruthy();
  expect(next).not.toBe(first.systemAudioToken);
  await expect(call("systemAudio", next)).rejects.toThrow();
  expect(await display()).toEqual({ video: expect.objectContaining({ display_id: "2" }) });
  await expect(call("systemAudio", first.systemAudioToken)).rejects.toThrow();
  await expect(call("systemAudio", next)).resolves.toEqual(frames);
  expect(audio.start).toHaveBeenCalledTimes(2);
  const [second] = audio.start.mock.calls[1]!;
  expect(second).not.toBe(id);
  await call("endLive", false);
  expect(audio.stop).toHaveBeenCalledWith(second);
  await expect(call("systemAudio", next)).rejects.toThrow();
  const final = await call("startLive", "video", false, true) as { systemAudioToken: string };
  await display();
  await call("systemAudio", final.systemAudioToken);
  host.retireSelection();
  expect(audio.start.mock.calls[2]![2].aborted).toBe(true);
  await expect(call("systemAudio", final.systemAudioToken)).rejects.toThrow();
});

it("detaches a validated recording from the screen and only copies the frozen preview until retirement", async () => {
  const home = await mkdtemp(join(tmpdir(), "joko-recording-"));
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const copy = vi.fn(async (_value: unknown, _scope: { id: string }) => ({ status: "copied" as const }));
  const retireScope = vi.fn();
  const host = new DesktopRegionCapture({ entryUrl: () => capture.url, preload: "capture.cjs", locale: () => "en",
    dark: () => false, node: () => undefined, installResources: () => {}, canStopByShortcut: () => true,
    translations: new ScreenshotTranslationStore(join(home, "target.json")), deliver: () => false,
    fileClipboard: () => ({ copy, retireScope }) });
  onTestFinished(async () => { host.dispose(); await rm(home, { recursive: true, force: true }); });
  host.register({ handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler) } as never);
  const call = async (name: keyof typeof REGION_CAPTURE_IPC, ...args: unknown[]) => handlers.get(REGION_CAPTURE_IPC[name])!(capture.event, ...args);
  expect(await host.begin()).toBe(true);
  await call("select", { top: 0, left: 0, right: 1, bottom: 1 });
  await expect(call("saveRecording", "copy")).rejects.toThrow();
  const primary = capture.electron.screen.getAllDisplays()[0]!;
  const neighbor = { x: -800, y: -440, width: 800, height: 440 };
  const displays = vi.spyOn(capture.electron.screen, "getAllDisplays").mockReturnValue([primary,
    { ...primary, id: 3, bounds: neighbor, workArea: neighbor }]);
  const moved = capture.setBounds;
  onTestFinished(() => { displays.mockRestore(); });
  await call("startLive", "mp4", false, false);
  await expect(call("moveLive", false, 12, 12)).rejects.toThrow();
  const display = (overrides = {}) => new Promise<unknown>(resolve => capture.grant.mock.calls.at(-1)![0]({
    frame: capture.event.senderFrame, userGesture: true, videoRequested: true, audioRequested: false, ...overrides
  }, resolve));
  await expect(call("pauseLive", false)).rejects.toThrow();
  expect(await display()).toMatchObject({ video: { display_id: "2" } });
  await call("showLive");
  capture.focused.mockReturnValueOnce(false);
  await expect(call("moveLive", true, -500, -400)).rejects.toThrow();
  await expect(call("moveLive", true, -500, NaN)).rejects.toThrow();
  await expect(call("moveLive", false, -500, -400, 900)).rejects.toThrow();
  expect(await call("moveLive", true, -500, -400)).toBe(true);
  expect(moved).toHaveBeenLastCalledWith({ x: -500, y: -400, width: 460, height: 336 }, false);
  expect(await call("moveLive", false, 200, 200)).toBe(true);
  expect(moved).toHaveBeenLastCalledWith({ x: -468, y: -79, width: 460, height: 71 }, false);
  displays.mockReturnValueOnce([primary]);
  expect(await call("moveLive", true, 0, 0)).toBe(false);
  expect(await display()).toEqual({});
  await call("pauseLive", true);
  expect(await display()).toEqual({});
  capture.focused.mockReturnValueOnce(false);
  await expect(call("pauseLive", false)).rejects.toThrow();
  await expect(call("pauseLive", false, "another display")).rejects.toThrow();
  await call("pauseLive", false);
  expect(await display({ userGesture: false })).toEqual({});
  expect(await display({ audioRequested: true })).toEqual({});
  expect(await display({ frame: { url: capture.url } })).toEqual({});
  expect(await display()).toMatchObject({ video: { display_id: "2" } });
  expect(await display()).toEqual({});
  await call("pauseLive", true);
  await call("pauseLive", false);
  const obsolete = display();
  await call("pauseLive", true);
  await call("pauseLive", false);
  expect(await obsolete).toEqual({});
  expect(await display()).toMatchObject({ video: { display_id: "2" } });
  await expect(call("endLive", true, capture.png)).rejects.toThrow();
  await call("endLive", false);
  await expect(call("moveLive", true, 0, 0)).rejects.toThrow();
  await call("startLive", "gif", false, false);
  const gif = Buffer.alloc(25);
  gif.write("GIF89a"); gif.writeUInt16LE(8, 6); gif.writeUInt16LE(8, 8); gif[24] = 0x3b;
  await call("endLive", true, gif);
  const frozen = Uint8Array.from(gif);
  gif.fill(0);
  await expect(call("read")).rejects.toThrow();
  await expect(call("action", "copy", capture.png)).rejects.toThrow();
  await expect(call("saveRecording", "copy", gif)).rejects.toThrow();
  capture.focused.mockReturnValueOnce(false);
  await expect(call("saveRecording", "copy")).rejects.toThrow();
  await call("minimizeRecording");
  expect(await call("saveRecording", "copy")).toBe(true);
  expect(await call("saveRecording", "copy")).toBe(true);
  expect(copy.mock.calls).toHaveLength(2);
  for (const [value] of copy.mock.calls) {
    expect(value).toMatchObject({ file: { name: expect.stringMatching(/\.gif$/u), bytes: frozen, mediaType: "image/gif" } });
  }
  host.closeDetached();
  expect(retireScope).toHaveBeenCalledWith(copy.mock.calls[0]![1].id);
  await expect(call("saveRecording", "copy")).rejects.toThrow();
});

it("maps an exact dragged region using the captured display pixels and rejects out-of-bounds values", () => {
  const image = { width: 5095, height: 2871 };
  expect(regionCaptureCrop({ left: .25, top: .5, right: .75, bottom: 1 }, image))
    .toEqual({ x: 1273, y: 1435, width: 2549, height: 1436 });
  expect(regionCaptureCrop({ left: 0, top: 0, right: 1, bottom: 1 }, { width: 1920, height: 1080 }))
    .toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  for (let x = 0; x < image.width; x += 7) {
    expect(regionCaptureCrop({ left: x / image.width, top: 0, right: (x + 1) / image.width, bottom: 1 }, image))
      .toEqual({ x, y: 0, width: 1, height: image.height });
  }
  expect(regionCaptureCrop({ left: -.01, top: 0, right: 1, bottom: 1 }, image)).toBeUndefined();
  expect(regionCaptureCrop({ left: .5, top: 0, right: .5, bottom: 1 }, image)).toBeUndefined();
  expect(regionCaptureCrop({ left: 0, top: 0, right: 1, bottom: 1, display: 5 }, image)).toBeUndefined();
});

it("keeps all live preview pixels outside the crop even on narrow, offset and secondary displays", () => {
  const area = { x: -800, y: -64, width: 800, height: 720 };
  const full = { ...area, width: 572 };
  expect(scrollingPanelBounds(full, [area])).toEqual({ x: -216, y: 8, width: 208, height: 640 });
  expect(scrollingPanelBounds({ ...full, x: -572 }, [area])).toEqual({ x: -792, y: 8, width: 208, height: 640 });
  expect(scrollingPanelBounds({ ...area, height: 530 }, [area])).toMatchObject({ y: 478, height: 170 });
  expect(scrollingPanelBounds({ ...area, y: 126, height: 530 }, [area])).toMatchObject({ y: -56, height: 170 });
  expect(scrollingPanelBounds(area, [area])).toBeUndefined();
  expect(scrollingPanelBounds(area, [area, { x: 0, y: 0, width: 1024, height: 768 }])?.x).toBe(12);
});

it("clamps expanded recording controls to a safe slot or keeps the previous layout", () => {
  const area = { x: 0, y: 0, width: 1600, height: 900 };
  const selection = { x: 488, y: 20, width: 600, height: 850 };
  expect(recordingPanelBounds(selection, [area], true, { x: 720, y: 900 }))
    .toEqual({ x: 1096, y: 556, width: 460, height: 336 });
  expect(recordingPanelBounds(selection, [area], false, { x: 40, y: -30 }))
    .toEqual({ x: 20, y: 8, width: 460, height: 71 });
  expect(recordingPanelBounds({ ...area, height: 720 }, [area], true, { x: 0, y: 0 })).toBeUndefined();
});

it("places recording controls outside the selected area or on another monitor", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const other = { x: -1220, y: -420, width: 1220, height: 720 };
  expect(regionCaptureControlBounds(primary, [primary])).toBeUndefined();
  expect(regionCaptureControlBounds(primary, [primary, other])).toEqual({ x: -840, y: -410, width: 460, height: 71 });
  expect(regionCaptureControlBounds({ ...primary, height: 860 }, [primary])).toMatchObject({ y: 999 });
});

it("checks the selected recording type and GIF dimensions before writing it to the system", () => {
  const gif = Buffer.alloc(25);
  gif.write("GIF89a"); gif.writeUInt16LE(320, 6); gif.writeUInt16LE(180, 8); gif[gif.length - 1] = 0x3b;
  expect(validRegionRecording(gif, "gif", { width: 320, height: 180 })).toBe(true);
  expect(validRegionRecording(gif, "gif", { width: 320, height: 160 })).toBe(false);
  expect(validRegionRecording(gif, "video", { width: 320, height: 180 })).toBe(false);
  const webm = Buffer.from("1a45dfa39f4286810142f781014282847765626d", "hex");
  expect(validRegionRecording(webm, "video", { width: 320, height: 180 })).toBe(true);
  expect(validRegionRecording(webm, "gif", { width: 320, height: 180 })).toBe(false);
  const large = new Uint8Array(100 * 1024 * 1024 + 1);
  large.set(webm);
  expect(validRegionRecording(large.subarray(0, -1), "video", { width: 320, height: 180 })).toBe(true);
  expect(validRegionRecording(large, "video", { width: 320, height: 180 })).toBe(false);
});

it("checks the PNG dimensions before decoding renderer bytes for clipboard, save or attachment", () => {
  const header = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(header);
  header.writeUInt32BE(640, 16);
  header.writeUInt32BE(320, 20);
  expect(validRegionPngHeader(header, { width: 640, height: 320 })).toBe(true);
  expect(validRegionPngHeader(header, { width: 1280, height: 640 })).toBe(false);
  expect(validRegionPngHeader(header.subarray(0, 26), { width: 640, height: 320 })).toBe(false);
  header.writeUInt32BE(9000, 16);
  header.writeUInt32BE(8000, 20);
  expect(validRegionPngHeader(header, { width: 9000, height: 8000 })).toBe(false);
});
