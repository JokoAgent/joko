import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { powerMonitor, screen, type BrowserWindow, type OpenDialogReturnValue } from "electron";
import sharp from "sharp";
import { AWAY_GUARD_PREVIEW_DELAY_MS } from "./away-guard.js";
import type { DesktopAwayGuardOverlayOptions } from "./away-guard-overlay.js";
import { createDesktopAwayGuardService, type DesktopAwayGuardService } from "./away-guard-service.js";
import { reserveMacLockShortcut } from "./mac-lock-shortcut.js";

const state = vi.hoisted(() => ({
  overlay: undefined as DesktopAwayGuardOverlayOptions | undefined,
  read: vi.fn<() => Promise<unknown>>(),
  pick: vi.fn<() => Promise<OpenDialogReturnValue>>(),
  source: vi.fn<() => Promise<Uint8Array>>(),
  replace: vi.fn<(html: string) => Promise<void>>(),
  write: vi.fn<(path: string, value: unknown, beforePublish?: () => void) => Promise<void>>(),
  readLock: vi.fn<(done: (error: Error | null, result?: { stdout: string }) => void) => void>(),
  register: vi.fn<(accelerator: string, handler: () => void) => boolean>(),
  unregister: vi.fn<(accelerator: string) => void>(),
  permission: vi.fn<() => Promise<"granted" | "missing">>(),
  notify: vi.fn(async () => ({})),
  lock: vi.fn<() => Promise<void>>(),
  verify: vi.fn<(reason: string, signal: AbortSignal) => Promise<string>>(),
  lower: vi.fn(), stop: vi.fn(), rearm: vi.fn<() => Promise<void>>(), extend: vi.fn<() => Promise<void>>()
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return { powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleTime: () => 0 }), screen: new EventEmitter(), BrowserWindow: { getFocusedWindow: () => null },
    app: {}, dialog: { showMessageBox: state.notify, showOpenDialog: state.pick },
    globalShortcut: { register: state.register, unregister: state.unregister },
    powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn() } };
});
vi.mock("node:child_process", () => ({
  execFile: (path: string, _args: string[], _options: object, done: (error: Error | null, result?: { stdout: string }) => void) => {
    if (path === "/usr/sbin/ioreg" && state.readLock.getMockImplementation()) state.readLock(done);
    else done(new Error("No initial lock snapshot"));
  }
}));
vi.mock("./away-guard.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./away-guard.js")>();
  return { ...actual, isAwayGuardSupportedPlatform: () => true,
    consoleSessionLocked: (output: string) => actual.consoleSessionLocked(output, 501) };
});
vi.mock("./desktop-setup-files.js", () => ({ readDesktopSettingsJson: state.read, writeDesktopSettingsJson: state.write }));
vi.mock("@joko/device-peer/private-files", () => ({ readRegularFileSnapshot: state.source }));
vi.mock("./remote-desktop-privacy-input.js", () => ({ watchDesktopAwayGuardInput: vi.fn() }));
vi.mock("./remote-desktop-input.js", () => ({
  readDesktopRemoteDesktopInputPermission: state.permission.mockResolvedValue("granted"),
  requestDesktopRemoteDesktopInputPermission: vi.fn(async () => undefined),
  resolveDesktopRemoteDesktopInputBinary: vi.fn(), lockDesktopRemoteDesktopScreen: state.lock,
  verifyDesktopRemoteDesktopOwner: state.verify
}));
vi.mock("./away-guard-overlay.js", async importOriginal => ({
  buildAwayGuardPrivacyHtml: (await importOriginal<typeof import("./away-guard-overlay.js")>()).buildAwayGuardPrivacyHtml,
  DesktopAwayGuardOverlay: class {
    constructor(options: DesktopAwayGuardOverlayOptions) { state.overlay = options; }
    async show() {}
    replacePage = state.replace;
    holdInput() {}
    async releaseInput() {}
    rearmInput = state.rearm;
    lowerForSystemPrompt = state.lower;
    extend = state.extend;
    stop = state.stop;
  }
}));

let service: DesktopAwayGuardService | undefined;
beforeEach(() => {
  state.read.mockResolvedValue(undefined);
  state.replace.mockResolvedValue(undefined);
  state.write.mockResolvedValue(undefined);
});
afterEach(() => {
  service?.dispose();
  service = undefined;
  vi.resetAllMocks();
  state.permission.mockResolvedValue("granted");
  vi.useRealTimers();
});

it("uses local work and the three minute timer boundary, retiring stale host and lock reads", async () => {
  vi.useFakeTimers();
  const { powerSaveBlocker } = await import("electron");
  vi.mocked(powerSaveBlocker.start).mockReturnValue(13);
  const read = vi.fn<(signal: AbortSignal) => Promise<{ runningTasks: number; nextScheduledRunAt?: number }>>();
  let owner = {};
  const later = vi.fn<() => void>();
  const defer = () => new Promise<{ runningTasks: number }>(resolve => later.mockImplementation(() => resolve({ runningTasks: 5 })));
  state.read.mockResolvedValueOnce({ enabled: true, delaySeconds: 30 });
  const start = Date.now();
  read.mockResolvedValue({ runningTasks: 0, nextScheduledRunAt: start + 184_000 });
  service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en", onMenuChanged: vi.fn(),
    onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn(), currentWork: () => ({ owner, read }) });
  await vi.advanceTimersByTimeAsync(3_999);
  expect(powerSaveBlocker.start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(powerSaveBlocker.start).toHaveBeenCalledExactlyOnceWith("prevent-display-sleep");
  read.mockResolvedValue({ runningTasks: 1 });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(powerSaveBlocker.stop).not.toHaveBeenCalled();
  read.mockRejectedValue(new Error("host unavailable"));
  await vi.advanceTimersByTimeAsync(4_000);
  expect(powerSaveBlocker.stop).toHaveBeenCalledExactlyOnceWith(13);
  read.mockImplementationOnce(defer);
  await vi.advanceTimersByTimeAsync(2_000);
  const old = read.mock.calls.at(-1)![0];
  owner = {};
  await vi.advanceTimersByTimeAsync(2_000);
  expect(old.aborted).toBe(true);
  later();
  read.mockImplementationOnce(defer);
  await vi.advanceTimersByTimeAsync(2_000);
  const locked = read.mock.calls.at(-1)![0];
  powerMonitor.emit("lock-screen");
  expect(locked.aborted).toBe(true);
  powerMonitor.emit("unlock-screen");
  later();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(powerSaveBlocker.start).toHaveBeenCalledOnce();
  await service.setEnabled(false);
  read.mockClear();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(read).not.toHaveBeenCalled();
});

it("answers the system lock immediately with a cover, then locks on a second press or missing permission", async () => {
  vi.useFakeTimers();
  const register = vi.fn<(key: string, handler: () => void) => boolean>(() => true);
  const unregister = vi.fn();
  const guard = service = await createDesktopAwayGuardService({
    settingsPath: "unused", locale: () => "en", onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn(),
    lockKeyRuntime: { register, unregister, now: Date.now, resolveBinary: async () => { throw new Error("not ready"); }, spawn: vi.fn() }
  });
  expect(register).not.toHaveBeenCalled();
  await guard.setEnabled(true);
  const press = register.mock.calls[0]![1];
  press();
  await vi.advanceTimersByTimeAsync(0);
  expect(guard.isCoverUp()).toBe(true);
  expect(state.lock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(801);
  press();
  await vi.advanceTimersByTimeAsync(0);
  expect(state.lock).toHaveBeenCalledOnce();
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  expect(guard.isCoverUp()).toBe(false);
  state.permission.mockResolvedValueOnce("missing");
  press();
  await vi.advanceTimersByTimeAsync(0);
  expect(state.lock).toHaveBeenCalledTimes(2);
  expect(guard.isCoverUp()).toBe(false);
  await vi.advanceTimersByTimeAsync(801);
  let grant!: () => void;
  state.permission.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve("granted"); }));
  press();
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  grant();
  await vi.advanceTimersByTimeAsync(0);
  expect(guard.isCoverUp()).toBe(false);
  expect(state.lock).toHaveBeenCalledTimes(2);
  await guard.setEnabled(false);
  expect(unregister).toHaveBeenCalledExactlyOnceWith("Ctrl+Command+Q");
});

it("restores a black privacy screen after restart, but keeps lock failure instructions visible", async () => {
  const options = { settingsPath: "unused", locale: () => "en", onMenuChanged: vi.fn(),
    onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() };
  state.read.mockResolvedValueOnce({ enabled: true, delaySeconds: 30, appearance: "foreign" });
  service = await createDesktopAwayGuardService(options);
  expect(await service.getState()).toMatchObject({ appearance: "default" });
  expect(state.overlay!.html()).toContain("JOKO");
  await expect(service.setAppearance("custom")).rejects.toThrow("Invalid privacy screen");
  expect(state.write).not.toHaveBeenCalled();
  state.write.mockRejectedValueOnce(new Error("unavailable"));
  await expect(service.setAppearance("black")).rejects.toThrow("SAVE_FAILED");
  expect(state.overlay!.html()).toContain("JOKO");
  expect(options.onStateChanged).not.toHaveBeenCalled();
  await service.setAppearance("black");
  expect(options.onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ appearance: "black" }));
  await service.setDelay(60);
  const last = state.write.mock.calls.at(-1)![1];
  expect(last).toEqual({ enabled: true, delaySeconds: 60, appearance: "black" });
  service.dispose();
  state.read.mockResolvedValueOnce(last);
  service = await createDesktopAwayGuardService(options);
  expect((await service.getState()).appearance).toBe("black");
  const html = state.overlay!.html();
  expect(html).toContain("background:#000");
  expect(html).toContain("cursor:none");
  expect(html).toContain("<body></body>");
  expect(html).not.toMatch(/<script|JOKO|unsafe-eval/);
  state.verify.mockResolvedValueOnce("denied");
  state.rearm.mockResolvedValueOnce(undefined);
  await service.coverLockFailure(() => true);
  expect(state.replace).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("JOKO"));
  await vi.waitFor(() => expect(state.rearm).toHaveBeenCalledOnce());
  expect(service.isCoverUp()).toBe(true);
  await service.setAppearance("default");
  expect(state.overlay!.html()).toContain("JOKO");
});

it("keeps a single validated cover through restart and mode changes, then removes all saved image data", async () => {
  const options = { settingsPath: "unused", locale: () => "en", onMenuChanged: vi.fn(),
    onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() };
  const owner = {} as BrowserWindow, current = vi.fn();
  state.read.mockResolvedValueOnce({ enabled: true, delaySeconds: 30 });
  service = await createDesktopAwayGuardService(options);
  state.pick.mockResolvedValueOnce({ canceled: true, filePaths: [] });
  expect(await service.chooseImage(owner, current)).toMatchObject({ appearance: "default" });
  expect(state.source).not.toHaveBeenCalled();
  state.pick.mockResolvedValue({ canceled: false, filePaths: ["/private/image.png"] });
  state.source.mockResolvedValueOnce(Buffer.from("malformed"));
  expect(await service.chooseImage(owner, current)).toBe("invalidImage");
  expect(state.write).not.toHaveBeenCalled();
  state.source.mockResolvedValue(await sharp({ create: { width: 20, height: 10, channels: 3, background: "#125473" } })
    .png().withMetadata({ orientation: 6 }).toBuffer());
  const chosen = await service.chooseImage(owner, current);
  expect(chosen).toMatchObject({ appearance: "custom", customImageDataUrl: expect.stringMatching(/^data:image\/webp;base64,/) });
  expect(state.pick).toHaveBeenLastCalledWith(owner, expect.objectContaining({ properties: ["openFile"] }));
  expect(state.source).toHaveBeenCalledWith("/private/image.png", 20 * 1024 * 1024);
  const saved = state.write.mock.calls.at(-1)![1] as { customImageDataUrl: string };
  expect(JSON.stringify(saved)).not.toContain("/private/");
  const restored = await sharp(Buffer.from(saved.customImageDataUrl.split(",")[1]!, "base64")).metadata();
  expect(restored).toMatchObject({ format: "webp", width: 10, height: 20 });
  expect(restored.exif).toBeUndefined();
  service.dispose();
  state.read.mockResolvedValueOnce(saved);
  service = await createDesktopAwayGuardService(options);
  expect(await service.getState()).toEqual(chosen);
  const page = state.overlay!.html();
  expect(page).toContain("img-src data:");
  expect(page).toContain(saved.customImageDataUrl);
  expect(page).not.toMatch(/<script|JOKO|unsafe-eval/);
  await service.setAppearance("black");
  expect(state.overlay!.html()).not.toContain(saved.customImageDataUrl);
  await service.setAppearance("custom");
  state.write.mockRejectedValueOnce(new Error("disk full"));
  await expect(service.clearImage(current)).rejects.toThrow("SAVE_FAILED");
  expect(state.overlay!.html()).toContain(saved.customImageDataUrl);
  await service.clearImage(current);
  expect(state.write.mock.calls.at(-1)![1]).toEqual({ enabled: true, delaySeconds: 30, appearance: "default" });
  expect(state.overlay!.html()).toContain("JOKO");
  expect(await service.getState()).not.toHaveProperty("customImageDataUrl");
  await expect(service.setAppearance("custom")).rejects.toThrow("Invalid privacy screen");
});

it("discards damaged images and refuses stale native picker replies or publication after the document retires", async () => {
  state.read.mockResolvedValueOnce({ enabled: true, delaySeconds: 30, appearance: "custom",
    customImageDataUrl: 'data:image/webp;base64,AAAA" onload="alert(1)' });
  service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en", onMenuChanged: vi.fn(),
    onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  expect((await service.getState()).appearance).toBe("default");
  expect(state.overlay!.html()).not.toContain("onload");
  let resolve!: (value: OpenDialogReturnValue) => void;
  state.pick.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const owner = {} as BrowserWindow;
  const pending = service.chooseImage(owner, vi.fn());
  await service.setAppearance("black");
  const image = { canceled: false, filePaths: ["/late.jpg"] };
  resolve(image);
  await expect(pending).rejects.toThrow();
  expect(state.source).not.toHaveBeenCalled();
  state.pick.mockResolvedValue(image);
  state.source.mockResolvedValue(await sharp({ create: { width: 3, height: 4, channels: 3, background: "#fff" } }).png().toBuffer());
  let retired = false;
  state.write.mockImplementationOnce(async (_path, _value, check) => { retired = true; check!(); });
  await expect(service.chooseImage(owner, () => { if (retired) throw new Error("gone"); })).rejects.toThrow("SAVE_FAILED");
  expect((await service.getState()).appearance).toBe("black");
  expect(await service.getState()).not.toHaveProperty("customImageDataUrl");
});

it("publishes only durable settings and merges queued changes against the last successful write", async () => {
  const onStateChanged = vi.fn(), setPrivacyKeepAwake = vi.fn();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged, setPrivacyKeepAwake });
  let reject!: () => void;
  state.write.mockImplementationOnce(() => new Promise((_, fail) => { reject = () => fail(new Error("private path")); }));
  const enabling = guard.setEnabled(true);
  await vi.waitFor(() => expect(state.write).toHaveBeenCalledOnce());
  const delay = guard.setDelay(60);
  expect(guard.isEnabled()).toBe(false);
  expect((await guard.getState()).delaySeconds).toBeNull();
  reject();
  await expect(enabling).rejects.toThrow("DESKTOP_AWAY_GUARD_SAVE_FAILED");
  expect(await delay).toMatchObject({ enabled: false, delaySeconds: 60 });
  expect(state.write.mock.calls[1]![1]).toEqual({ enabled: false, delaySeconds: 60 });
  expect(setPrivacyKeepAwake).toHaveBeenCalledExactlyOnceWith(false);
  expect(onStateChanged).toHaveBeenCalledOnce();
  await guard.setEnabled(true);
  expect(setPrivacyKeepAwake).toHaveBeenLastCalledWith(true);
  state.write.mockRejectedValueOnce(new Error("private path"));
  await expect(guard.setDelay(120)).rejects.toThrow("DESKTOP_AWAY_GUARD_SAVE_FAILED");
  expect(await guard.getState()).toMatchObject({ enabled: true, delaySeconds: 60 });
  expect(onStateChanged).toHaveBeenCalledTimes(2);
});

it.each(["disable", "dispose"])("retires a permission request on %s before it can enable keep-awake", async action => {
  const setPrivacyKeepAwake = vi.fn();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake });
  let grant!: () => void;
  state.permission.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve("granted"); }));
  const pending = guard.setEnabled(true);
  if (action === "disable") await guard.setEnabled(false);
  else guard.dispose();
  grant();
  expect((await pending).enabled).toBe(false);
  expect(state.write.mock.calls.map(call => call[1])).toEqual(action === "disable" ? [{ enabled: false, delaySeconds: null }] : []);
  expect(setPrivacyKeepAwake).not.toHaveBeenCalledWith(true);
});

it("rejects unpublished changes on shutdown and restores the menu after a failed save", async () => {
  const onMenuChanged = vi.fn(), onStateChanged = vi.fn();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "zh-CN",
    onMenuChanged, onStateChanged, setPrivacyKeepAwake: vi.fn() });
  state.write.mockRejectedValueOnce(new Error("private path"));
  const menu = guard.menuItem().submenu;
  if (!Array.isArray(menu)) throw new Error("Missing Away Guard commands.");
  (menu[3]!.click as () => void)();
  await vi.waitFor(() => expect(state.notify).toHaveBeenCalledWith(expect.objectContaining({ message: "无法保存离座保护设置，请重试。" })));
  expect(onMenuChanged).toHaveBeenCalledOnce();
  expect(guard.isEnabled()).toBe(false);
  state.write.mockImplementationOnce(async (_path, _value, beforePublish) => {
    guard.dispose();
    beforePublish!();
  });
  await expect(guard.setDelay(30)).rejects.toThrow("DESKTOP_AWAY_GUARD_SAVE_FAILED");
  expect((await guard.getState()).delaySeconds).toBeNull();
  expect(onStateChanged).not.toHaveBeenCalled();
});

it.each([
  { locked: true, event: undefined, covered: false },
  { locked: false, event: "lock-screen", covered: false },
  { locked: true, event: "unlock-screen", covered: true }
])("seeds the console only before a live lock event (locked=$locked event=$event)", async ({ locked, event, covered }) => {
  state.readLock.mockImplementation(() => {});
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  if (event === "lock-screen") powerMonitor.emit("lock-screen");
  if (event === "unlock-screen") powerMonitor.emit("unlock-screen");
  state.readLock.mock.calls[0]![0](null, {
    stdout: '{"kCGSSessionUserIDKey"=501,"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=' + (locked ? "Yes" : "No") + '}'
  });
  await Promise.resolve();
  await guard.activateNow();
  expect(guard.isCoverUp()).toBe(covered);
});

it("detects a missed console lock under a cover and ignores a late probe across an unlock", async () => {
  vi.useFakeTimers();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  const snapshot = (locked: boolean) => ({
    stdout: '{"kCGSSessionUserIDKey"=501,"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=' + (locked ? "Yes" : "No") + '}'
  });
  state.readLock.mockImplementation(() => {});
  await guard.activateNow();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(state.readLock).toHaveBeenCalledOnce();
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  await guard.activateNow();
  state.readLock.mock.calls[0]![0](null, snapshot(true));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(guard.isCoverUp()).toBe(true);
  expect(state.readLock).toHaveBeenCalledTimes(2);
  state.readLock.mock.calls[1]![0](null, snapshot(true));
  await vi.advanceTimersByTimeAsync(1_499);
  expect(guard.isCoverUp()).toBe(false);
  expect(state.stop).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(501);
  expect(state.stop).toHaveBeenCalledTimes(2);
  await guard.activateNow();
  expect(guard.isCoverUp()).toBe(false);
  state.readLock.mock.calls[2]![0](null, snapshot(false));
  await vi.advanceTimersByTimeAsync(0);
  await guard.activateNow();
  expect(guard.isCoverUp()).toBe(true);
  expect(state.lock).not.toHaveBeenCalled();
});

it.each(["preview", "activateNow"] as const)("retires a delayed %s across a full lock and unlock", async action => {
  vi.useFakeTimers();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  let grant!: () => void;
  if (action === "activateNow") state.permission.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve("granted"); }));
  const result = guard[action]();
  await vi.advanceTimersByTimeAsync(1);
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  if (action === "activateNow") grant();
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(await result).toEqual(action === "preview" ? { ok: false, reason: "unavailable" } : undefined);
  expect(guard.isCoverUp()).toBe(false);
  await guard.activateNow();
  expect(guard.isCoverUp()).toBe(true);
});

it("keeps a disabled selection dormant, applies only durable changes and retires a delayed activation", async () => {
  vi.useFakeTimers();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  state.register.mockReturnValue(true);
  expect(guard.configureShortcut("Ctrl+Shift+L")).toBe(true);
  expect(state.register).not.toHaveBeenCalled();
  state.write.mockRejectedValueOnce(new Error("save failed"));
  await expect(guard.setEnabled(true)).rejects.toThrow("SAVE_FAILED");
  expect(state.register).not.toHaveBeenCalled();
  await guard.setEnabled(true);
  const trigger = state.register.mock.calls[0]![1];
  state.write.mockRejectedValueOnce(new Error("save failed"));
  await expect(guard.setEnabled(false)).rejects.toThrow("SAVE_FAILED");
  expect(state.unregister).not.toHaveBeenCalled();
  trigger();
  await vi.advanceTimersByTimeAsync(1);
  await guard.setEnabled(false);
  expect(state.unregister).toHaveBeenCalledExactlyOnceWith("Ctrl+Shift+L");
  trigger();
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(guard.isCoverUp()).toBe(false);
  expect(guard.configureShortcut("Ctrl+Shift+J")).toBe(true);
  expect(state.register).toHaveBeenCalledOnce();
  await guard.setEnabled(true);
  expect(state.register).toHaveBeenLastCalledWith("Ctrl+Shift+J", expect.any(Function));
});

it("yields only the system lock binding across overlapping helpers and never resurrects a retired shortcut", async () => {
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  await guard.setEnabled(true);
  state.register.mockReturnValue(true);
  expect(guard.configureShortcut("Ctrl+Command+Q")).toBe(true);
  const first = reserveMacLockShortcut(), second = reserveMacLockShortcut();
  try {
    expect(state.unregister).toHaveBeenCalledExactlyOnceWith("Ctrl+Command+Q");
    first(); first();
    expect(state.register).toHaveBeenCalledOnce();
    expect(guard.configureShortcut("Ctrl+Shift+L")).toBe(true);
    expect(state.register).toHaveBeenCalledTimes(2);
    expect(guard.configureShortcut("Command+Control+Q")).toBe(true);
    expect(state.register).toHaveBeenCalledTimes(2);
    second();
    expect(state.register).toHaveBeenLastCalledWith("Command+Control+Q", expect.any(Function));
    const final = reserveMacLockShortcut();
    guard.dispose();
    final();
    expect(state.register).toHaveBeenCalledTimes(3);
  } finally { first(); second(); }
});

it("retires shortcuts on conflict, rebind, disable and lock without cancelling a separate menu request", async () => {
  vi.useFakeTimers();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  const original = "Ctrl+Shift+L", other = "Ctrl+Shift+J";
  await guard.setEnabled(true);
  state.register.mockReturnValue(true);
  expect(guard.configureShortcut(original)).toBe(true);
  expect(guard.configureShortcut(original)).toBe(true);
  expect(state.register).toHaveBeenCalledOnce();
  const old = state.register.mock.calls[0]![1];
  let grant!: () => void;
  state.permission.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve("granted"); }));
  old();
  state.register.mockReturnValueOnce(false);
  expect(guard.configureShortcut(other)).toBe(false);
  expect(state.unregister).toHaveBeenCalledExactlyOnceWith(original);
  expect(guard.configureShortcut(original)).toBe(true);
  grant();
  old();
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(guard.isCoverUp()).toBe(false);
  const current = state.register.mock.calls[2]![1];
  current();
  await vi.advanceTimersByTimeAsync(1);
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(guard.isCoverUp()).toBe(false);
  current();
  await vi.advanceTimersByTimeAsync(1);
  expect(guard.configureShortcut(null)).toBe(true);
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(guard.isCoverUp()).toBe(false);
  const menu = guard.menuItem().submenu;
  if (!Array.isArray(menu)) throw new Error("Missing Away Guard commands.");
  (menu[0]!.click as () => void)();
  expect(guard.configureShortcut(other)).toBe(true);
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(guard.isCoverUp()).toBe(true);
  guard.dispose();
  expect(state.unregister).toHaveBeenLastCalledWith(other);
  expect(guard.configureShortcut(original)).toBe(false);
});

it("suspends the physical binding while recording and restores only the latest selection", async () => {
  vi.useFakeTimers();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  await guard.setEnabled(true);
  state.register.mockReturnValue(true);
  expect(guard.configureShortcut("Ctrl+Shift+L")).toBe(true);
  const old = state.register.mock.calls[0]![1];
  old();
  await vi.advanceTimersByTimeAsync(1);
  guard.setShortcutRecording(true);
  guard.setShortcutRecording(true);
  expect(state.unregister).toHaveBeenCalledExactlyOnceWith("Ctrl+Shift+L");
  expect(guard.configureShortcut("Ctrl+Shift+J")).toBe(true);
  expect(state.register).toHaveBeenCalledOnce();
  guard.setShortcutRecording(false);
  expect(state.register).toHaveBeenCalledTimes(2);
  expect(state.register).toHaveBeenLastCalledWith("Ctrl+Shift+J", expect.any(Function));
  old();
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(guard.isCoverUp()).toBe(false);
  guard.setShortcutRecording(true);
  expect(guard.configureShortcut(null)).toBe(true);
  guard.setShortcutRecording(false);
  expect(state.register).toHaveBeenCalledTimes(2);
});

it("requires permission and activates the current global shortcut only after its delay", async () => {
  vi.useFakeTimers();
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  await guard.setEnabled(true);
  state.register.mockReturnValue(true);
  expect(guard.configureShortcut("Ctrl+Shift+L")).toBe(true);
  const trigger = state.register.mock.calls[0]![1];
  state.permission.mockResolvedValue("missing");
  trigger();
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS);
  expect(state.notify).toHaveBeenCalledOnce();
  expect(guard.isCoverUp()).toBe(false);
  state.permission.mockResolvedValue("granted");
  trigger();
  trigger();
  await vi.advanceTimersByTimeAsync(AWAY_GUARD_PREVIEW_DELAY_MS - 1);
  expect(guard.isCoverUp()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(guard.isCoverUp()).toBe(true);
});

async function cover() {
  state.lock.mockRejectedValue(new Error("Lock not confirmed"));
  state.rearm.mockResolvedValue(undefined);
  state.extend.mockResolvedValue(undefined);
  service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  await service.activateNow();
  expect(service.isCoverUp()).toBe(true);
  return { guard: service, overlay: state.overlay! };
}

it("locks an active cover only on durable disable and keeps failed locks covered through owner denial", async () => {
  const { guard } = await cover();
  await guard.setEnabled(true);
  state.write.mockRejectedValueOnce(new Error("read only"));
  await expect(guard.setEnabled(false)).rejects.toThrow("SAVE_FAILED");
  expect(state.lock).not.toHaveBeenCalled();
  expect(guard.isCoverUp()).toBe(true);
  state.lock.mockRejectedValueOnce(new Error("unavailable"));
  state.verify.mockResolvedValueOnce("denied");
  await expect(guard.setEnabled(false)).resolves.toMatchObject({ enabled: false });
  await vi.waitFor(() => expect(state.rearm).toHaveBeenCalledOnce());
  expect(state.lock).toHaveBeenCalledOnce();
  expect(state.verify).toHaveBeenCalledOnce();
  expect(state.stop).not.toHaveBeenCalled();
  expect(guard.isCoverUp()).toBe(true);
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  expect(guard.isCoverUp()).toBe(false);
});

it("keeps local protection after a failed remote privacy lock until verified or locked", async () => {
  state.verify.mockResolvedValueOnce("denied");
  state.rearm.mockResolvedValue(undefined);
  state.extend.mockResolvedValue(undefined);
  const guard = service = await createDesktopAwayGuardService({ settingsPath: "unused", locale: () => "en",
    onMenuChanged: vi.fn(), onStateChanged: vi.fn(), setPrivacyKeepAwake: vi.fn() });
  let current = true;
  await guard.coverLockFailure(() => current);
  current = false;
  await vi.waitFor(() => expect(state.rearm).toHaveBeenCalledOnce());
  expect(state.verify).toHaveBeenCalledOnce();
  expect(state.lock).not.toHaveBeenCalled();
  expect(guard.isEnabled()).toBe(false);
  expect(guard.isCoverUp()).toBe(true);
  screen.emit("display-added");
  expect(state.extend).toHaveBeenCalledOnce();
  expect(state.stop).not.toHaveBeenCalled();
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  expect(state.stop).toHaveBeenCalledOnce();
  expect(guard.isCoverUp()).toBe(false);
  await expect(guard.coverLockFailure(() => false)).rejects.toThrow("DESKTOP_LEASE_EXPIRED");
  expect(state.verify).toHaveBeenCalledOnce();
  expect(guard.isCoverUp()).toBe(false);
});

it("accepts a confirmed system lock from the current input helper without starting another lock or owner prompt", async () => {
  const { guard, overlay } = await cover();
  await overlay.onEnded(true);
  expect(state.lock).not.toHaveBeenCalled();
  expect(state.verify).not.toHaveBeenCalled();
  expect(guard.isCoverUp()).toBe(false);
});

it("keeps the retiring lock cover separate from the next activation", async () => {
  vi.useFakeTimers();
  const { guard, overlay } = await cover();
  await overlay.onEnded(true);
  await guard.activateNow();
  expect(guard.isCoverUp()).toBe(false);
  expect(state.stop).not.toHaveBeenCalled();
  powerMonitor.emit("unlock-screen");
  await guard.activateNow();
  expect(guard.isCoverUp()).toBe(true);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.stop).toHaveBeenCalledOnce();
  expect(guard.isCoverUp()).toBe(true);
});

it("keeps all screens covered after lock failure and denial until a new owner verification succeeds", async () => {
  state.verify.mockResolvedValueOnce("denied").mockResolvedValueOnce("verified");
  const { guard, overlay } = await cover();
  await guard.setEnabled(true);
  state.register.mockReturnValue(true);
  expect(guard.configureShortcut("Ctrl+Command+Q")).toBe(true);
  await overlay.onEnded(false);
  await vi.waitFor(() => expect(state.rearm).toHaveBeenCalledOnce());
  expect(state.unregister).toHaveBeenCalledExactlyOnceWith("Ctrl+Command+Q");
  expect(state.register).toHaveBeenCalledOnce();
  expect(guard.isCoverUp()).toBe(true);
  expect(state.lower.mock.calls).toEqual([[true], [false]]);
  screen.emit("display-added");
  expect(state.extend).toHaveBeenCalledOnce();
  expect(state.stop).not.toHaveBeenCalled();
  overlay.onHeldInput();
  await vi.waitFor(() => expect(state.stop).toHaveBeenCalledOnce());
  expect(state.lock).toHaveBeenCalledTimes(2);
  expect(state.verify).toHaveBeenCalledTimes(2);
  expect(state.register).toHaveBeenCalledTimes(2);
  expect(guard.isCoverUp()).toBe(false);
});

it("retires an old owner prompt on lock and never applies its late success to a replacement privacy screen", async () => {
  let finish!: (result: string) => void;
  let latest!: (result: string) => void;
  state.verify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { latest = resolve; }));
  const { guard, overlay } = await cover();
  await overlay.onEnded(false);
  await vi.waitFor(() => expect(state.verify).toHaveBeenCalledOnce());
  const old = state.verify.mock.calls[0]![1];
  powerMonitor.emit("lock-screen");
  powerMonitor.emit("unlock-screen");
  expect(old.aborted).toBe(true);
  await guard.activateNow();
  await overlay.onEnded(false);
  await vi.waitFor(() => expect(state.verify).toHaveBeenCalledTimes(2));
  const pending = state.verify.mock.calls[1]![1];
  const stops = state.stop.mock.calls.length;
  finish("verified");
  await Promise.resolve();
  expect(state.stop).toHaveBeenCalledTimes(stops);
  expect(state.lower.mock.calls).toEqual([[true], [true]]);
  expect(guard.isCoverUp()).toBe(true);
  expect(pending.aborted).toBe(false);
  guard.dispose();
  expect(pending.aborted).toBe(true);
  latest("verified");
  await Promise.resolve();
  expect(state.stop).toHaveBeenCalledTimes(stops + 1);
});
