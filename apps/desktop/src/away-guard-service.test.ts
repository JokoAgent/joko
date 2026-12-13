import { afterEach, expect, it, vi } from "vitest";
import { powerMonitor, screen } from "electron";
import type { DesktopAwayGuardOverlayOptions } from "./away-guard-overlay.js";
import { createDesktopAwayGuardService, type DesktopAwayGuardService } from "./away-guard-service.js";

const state = vi.hoisted(() => ({
  overlay: undefined as DesktopAwayGuardOverlayOptions | undefined,
  lock: vi.fn<() => Promise<void>>(),
  verify: vi.fn<(reason: string, signal: AbortSignal) => Promise<string>>(),
  lower: vi.fn(), stop: vi.fn(), rearm: vi.fn<() => Promise<void>>(), extend: vi.fn<() => Promise<void>>()
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return { powerMonitor: new EventEmitter(), screen: new EventEmitter(), BrowserWindow: { getFocusedWindow: () => null },
    app: {}, dialog: {}, globalShortcut: {}, powerSaveBlocker: {} };
});
vi.mock("node:child_process", () => ({
  execFile: (_path: string, _args: string[], _options: object, done: (error: Error) => void) => done(new Error("No initial lock snapshot"))
}));
vi.mock("./away-guard.js", async importOriginal => ({
  ...await importOriginal<typeof import("./away-guard.js")>(), isAwayGuardSupportedPlatform: () => true
}));
vi.mock("./desktop-setup-files.js", () => ({ readDesktopSettingsJson: async () => undefined, writeDesktopSettingsJson: vi.fn() }));
vi.mock("./remote-desktop-privacy-input.js", () => ({ watchDesktopAwayGuardInput: vi.fn() }));
vi.mock("./remote-desktop-input.js", () => ({
  readDesktopRemoteDesktopInputPermission: async () => "granted", requestDesktopRemoteDesktopInputPermission: vi.fn(),
  resolveDesktopRemoteDesktopInputBinary: vi.fn(), lockDesktopRemoteDesktopScreen: state.lock,
  verifyDesktopRemoteDesktopOwner: state.verify
}));
vi.mock("./away-guard-overlay.js", () => ({
  buildAwayGuardPrivacyHtml: () => "locked",
  DesktopAwayGuardOverlay: class {
    constructor(options: DesktopAwayGuardOverlayOptions) { state.overlay = options; }
    async show() {}
    async replacePage() {}
    holdInput() {}
    async releaseInput() {}
    rearmInput = state.rearm;
    lowerForSystemPrompt = state.lower;
    extend = state.extend;
    stop = state.stop;
  }
}));

let service: DesktopAwayGuardService | undefined;
afterEach(() => {
  service?.dispose();
  service = undefined;
  vi.resetAllMocks();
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

it("keeps all screens covered after lock failure and denial until a new owner verification succeeds", async () => {
  state.verify.mockResolvedValueOnce("denied").mockResolvedValueOnce("verified");
  const { guard, overlay } = await cover();
  await overlay.onEnded(false);
  await vi.waitFor(() => expect(state.rearm).toHaveBeenCalledOnce());
  expect(guard.isCoverUp()).toBe(true);
  expect(state.lower.mock.calls).toEqual([[true], [false]]);
  screen.emit("display-added");
  expect(state.extend).toHaveBeenCalledOnce();
  expect(state.stop).not.toHaveBeenCalled();
  overlay.onHeldInput();
  await vi.waitFor(() => expect(state.stop).toHaveBeenCalledOnce());
  expect(state.lock).toHaveBeenCalledTimes(2);
  expect(state.verify).toHaveBeenCalledTimes(2);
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
