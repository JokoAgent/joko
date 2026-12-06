import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_DESKTOP_CAPTURE_CHANNELS, type DesktopRemoteDesktopCaptureCommand } from "../src/remote-desktop-capture-protocol.js";

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  commands: [] as DesktopRemoteDesktopCaptureCommand[],
  owner: undefined as undefined | { readonly mainFrame: { readonly url: string; readonly parent: null }; isDestroyed(): boolean },
  getSources: vi.fn(async () => [{ display_id: "1", id: "screen:1:0" }])
}));
vi.mock("electron", () => {
  class Window {
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: "https://remote-desktop.joko.invalid/capture", parent: null },
      isDestroyed: () => this.destroyed, setWindowOpenHandler: vi.fn(),
      send: (_channel: string, command: DesktopRemoteDesktopCaptureCommand) => {
        h.commands.push(command);
        if (command.op === "offer") queueMicrotask(() => h.handlers.get("joko:remote-desktop-capture:reply")!(
          { sender: this.webContents, senderFrame: this.webContents.mainFrame }, command.id, { kind: "offer", answerSdp: "answer" }));
      }
    });
    constructor() { h.owner = this.webContents; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    async loadURL() { h.handlers.get("joko:remote-desktop-capture:ready")!({ sender: this.webContents, senderFrame: this.webContents.mainFrame }); }
  }
  return { app: {}, BrowserWindow: Window,
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => h.handlers.set(channel, handler), removeHandler: (channel: string) => h.handlers.delete(channel) },
    desktopCapturer: { getSources: h.getSources }, screen: { getAllDisplays: () => [{ id: 1 }] },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }), toJPEG: () => Buffer.from([1]) }) },
    session: { fromPartition: () => Object.assign(new EventEmitter(), { protocol: { handle: vi.fn(), unhandle: vi.fn() },
      setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn() }) }
  };
});
import { DesktopRemoteDesktopMedia } from "../src/remote-desktop-media.js";
import { DesktopRemoteDesktopNativeCapture } from "../src/remote-desktop-native-capture.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const cleanup: DesktopRemoteDesktopMedia[] = [];
beforeEach(() => { Object.defineProperty(process, "platform", { ...platform, value: "darwin" }); h.handlers.clear(); h.commands.length = 0; h.getSources.mockClear(); });
afterEach(async () => { for (const media of cleanup.splice(0)) await media.retire(); Object.defineProperty(process, "platform", platform); });

describe("Remote Desktop privacy capture receipt", () => {
  it("quiesces pixels/input but retains the capture socket owner until the exact UDP publication is retired", async () => {
    let confirm!: () => void;
    const retired = vi.fn(() => new Promise<void>(resolve => { confirm = resolve; }));
    const f = fixture(retired); await f.offer(); const original = h.owner!;
    f.media.stop(); expect(h.commands.at(-1)?.op).toBe("quiesce"); expect(original.isDestroyed()).toBe(false);
    await vi.waitFor(() => expect(retired).toHaveBeenCalledWith("lease", "attempt"));
    const releasing = f.media.release(); expect(original.isDestroyed()).toBe(false); confirm(); await releasing;
    expect(original.isDestroyed()).toBe(true); expect(retired).toHaveBeenCalledTimes(1);
  });

  it("retains the UDP socket owner after unknown cleanup and retries only the original capture retirement", async () => {
    let fail = true;
    const retired = vi.fn(async () => { if (fail) throw new Error("cleanup_unknown"); });
    const f = fixture(retired); await f.offer(); const original = h.owner!;
    f.media.stop();
    await expect(f.media.release()).rejects.toThrow("cleanup_unknown"); expect(original.isDestroyed()).toBe(false);
    fail = false; await f.media.release(); expect(original.isDestroyed()).toBe(true);
    expect(retired.mock.calls).toEqual([["lease", "attempt"], ["lease", "attempt"]]);
  });
  it("releases a cancelled capture command before accepting the next ICE exchange", async () => {
    const f = fixture(); await f.offer();
    const original = new AbortController(), next = new AbortController();
    const exchange = (signal: AbortSignal) => f.media.exchangeIce({ leaseId: "lease", attemptId: "attempt", candidates: [], after: 0, signal });
    const cancelled = exchange(original.signal);
    const first = h.commands.at(-1);
    if (first?.op !== "ice") throw new Error("The first fixture command did not reach the capture window.");
    expect(getEventListeners(original.signal, "abort")).toHaveLength(1);
    original.abort();
    await expect(cancelled).rejects.toBe(original.signal.reason);
    expect(getEventListeners(original.signal, "abort")).toHaveLength(0);

    const continuing = exchange(next.signal);
    const second = h.commands.at(-1);
    if (second?.op !== "ice") throw new Error("The second fixture command did not reach the capture window.");
    expect(second.id).not.toBe(first.id);
    const reply = h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply)!;
    const sender = { sender: h.owner, senderFrame: h.owner!.mainFrame };
    const result = { attemptId: "attempt", candidates: [], next: 0, complete: true };
    expect(() => reply(sender, first.id, { kind: "ice", ...result })).toThrow("stale");
    reply(sender, second.id, { kind: "ice", ...result });
    await expect(continuing).resolves.toEqual(result);
    expect(getEventListeners(next.signal, "abort")).toHaveLength(0);
  });
  it("captures only the Source's current native window and discards pixels if the request retires during capture", async () => {
    const f = fixture(); let current = true;
    const validateWindow = vi.fn(async () => current);
    const request = { ...frameRequest(), window: { requestId: "private-request", windowId: 91, pid: 80, displayId: "1", app: "Login", width: 400, height: 300 }, validateWindow };
    const pending = f.media.frame(request); await vi.waitFor(() => expect(f.children).toHaveLength(1));
    expect(f.args[0]![0]).toBe("1"); expect(f.args[0]!.at(-1)).toBe("window:91"); expect(f.args[0]).toContain("cursor-overlay");
    current = false; f.respond(0); await expect(pending).resolves.toBeNull();
    await expect(f.media.frame(request)).rejects.toThrow("HANDOFF_UNAVAILABLE");
    expect(f.children).toHaveLength(1); expect(h.getSources).not.toHaveBeenCalled(); expect(validateWindow).toHaveBeenCalledTimes(3);
  });
  it("unions overlay and privacy windows and restores each remaining owner independently", async () => {
    const f = fixture(), owner = {};
    await f.media.setOverlayExclusions([20]); f.media.setPrivacyExclusions(owner, [10]);
    const combined = f.media.frame(frameRequest()); await vi.waitFor(() => expect(f.children).toHaveLength(1));
    expect(f.args[0]).toEqual(["1", "10,20"]); f.respond(0); await combined;
    f.media.clearPrivacyExclusions(owner);
    const overlay = f.media.frame(frameRequest()); await vi.waitFor(() => expect(f.children).toHaveLength(2));
    expect(f.args[1]).toEqual(["1", "20"]); f.respond(1); await overlay;
    f.media.setPrivacyExclusions(owner, [10]); await f.media.setOverlayExclusions([]);
    const privacy = f.media.frame(frameRequest()); await vi.waitFor(() => expect(f.children).toHaveLength(3));
    expect(f.args[2]).toEqual(["1", "10"]); f.respond(2); await privacy;
    expect(h.getSources).not.toHaveBeenCalled();
  });
  it("requires a current filtered native frame for JPEG and ignores an old owner's clear", async () => {
    const f = fixture(); const owner = {};
    f.media.setPrivacyExclusions(owner, [9]);
    let settled = false;
    const preparing = f.media.preparePrivacy(owner, "1", () => true, new AbortController().signal).then(() => { settled = true; });
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    expect(settled).toBe(false);
    expect(f.args[0]).toEqual(["1", "9"]);
    f.respond(0); await preparing;
    f.children[0]!.stdin.on("data", () => f.respond(0));
    await expect(f.media.frame(frameRequest())).resolves.toMatchObject({ width: 1, height: 1 });
    expect(h.getSources).not.toHaveBeenCalled();
    f.media.setPrivacyExclusions({}, [10]);
    f.media.clearPrivacyExclusions(owner);
    const next = f.media.frame(frameRequest());
    await vi.waitFor(() => expect(f.children).toHaveLength(2));
    expect(f.args[1]).toEqual(["1", "10"]);
    f.respond(1); await next;
    expect(h.getSources).not.toHaveBeenCalled();
  });

  it("requires the exact trusted source receipt and filtered frame after an active RTC offer", async () => {
    const f = fixture(); await f.offer(); const owner = {};
    f.media.setPrivacyExclusions(owner, [9]);
    const pending = f.media.preparePrivacy(owner, "1", () => true, new AbortController().signal);
    await vi.waitFor(() => expect(h.commands.at(-1)?.op).toBe("nativeSource"));
    const source = h.commands.at(-1)! as Extract<DesktopRemoteDesktopCaptureCommand, { op: "nativeSource" }>;
    const event = { sender: h.owner, senderFrame: h.owner!.mainFrame };
    await expect(h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.nativeFrame)!(event, "lease", "attempt", 0)).resolves.toBeNull();
    expect(() => h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply)!({ ...event, sender: {} }, source.id,
      { kind: "nativeSource", sourceRevision: source.sourceRevision })).toThrow("sender");
    const native = h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.nativeFrame)!(event, "lease", "attempt", source.sourceRevision);
    await vi.waitFor(() => expect(f.children).toHaveLength(1)); f.respond(0); await native;
    h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply)!(event, source.id, { kind: "nativeSource", sourceRevision: source.sourceRevision });
    await pending;
    expect(f.args[0]!.at(-1)).toBe("9");
  });

  it("rejects a renderer ACK without filtered pixels and never replaces it with Chromium JPEG", async () => {
    const f = fixture(); await f.offer(); const owner = {};
    f.media.setPrivacyExclusions(owner, [9]);
    const pending = f.media.preparePrivacy(owner, "1", () => true, new AbortController().signal);
    const rejection = expect(pending).rejects.toThrow("PRIVACY_UNAVAILABLE");
    await vi.waitFor(() => expect(h.commands.at(-1)?.op).toBe("nativeSource"));
    const source = h.commands.at(-1)! as Extract<DesktopRemoteDesktopCaptureCommand, { op: "nativeSource" }>;
    h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply)!({ sender: h.owner, senderFrame: h.owner!.mainFrame },
      source.id, { kind: "nativeSource", sourceRevision: source.sourceRevision });
    await rejection;
    const jpeg = f.media.frame(frameRequest());
    const failed = expect(jpeg).rejects.toThrow("VIDEO_UNAVAILABLE");
    await vi.waitFor(() => expect(f.children).toHaveLength(1)); f.children[0]!.process.emit("exit", 5); await failed;
    expect(h.getSources).toHaveBeenCalledOnce();
    expect(f.args[0]).toEqual(["1", "9"]);
  });

  it("does not adopt an old source ACK or let an old clear remove replacement exclusions", async () => {
    const f = fixture(); await f.offer(); const previous = {}, replacement = {};
    f.media.setPrivacyExclusions(previous, [9]);
    const pending = f.media.preparePrivacy(previous, "1", () => true, new AbortController().signal);
    const rejected = expect(pending).rejects.toThrow("PRIVACY_EXPIRED");
    await vi.waitFor(() => expect(h.commands.at(-1)?.op).toBe("nativeSource"));
    const source = h.commands.at(-1)! as Extract<DesktopRemoteDesktopCaptureCommand, { op: "nativeSource" }>;
    f.media.setPrivacyExclusions(replacement, [10]); f.media.clearPrivacyExclusions(previous);
    h.handlers.get(REMOTE_DESKTOP_CAPTURE_CHANNELS.reply)!({ sender: h.owner, senderFrame: h.owner!.mainFrame },
      source.id, { kind: "nativeSource", sourceRevision: source.sourceRevision });
    await rejected;
    const next = f.media.frame(frameRequest());
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    expect(f.args[0]).toEqual(["1", "10"]); f.respond(0); await next;
  });
});

function frameRequest() {
  return { displayId: "1", leaseId: "lease", cursorOverlay: false, current: () => true, signal: new AbortController().signal };
}

function fixture(beforeCaptureClose?: (leaseId: string, attemptId: string) => Promise<void>) {
  const children: { readonly process: ChildProcessWithoutNullStreams; readonly stdin: PassThrough; readonly stdout: PassThrough }[] = [], args: string[][] = [];
  const native = new DesktopRemoteDesktopNativeCapture({ platform: "darwin", resolveBinary: async () => "/capture",
    spawn: (_binary, values) => {
      args.push([...values]);
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      const stdio: [PassThrough, PassThrough, PassThrough] = [stdin, stdout, stderr];
      const process = new ChildProcess();
      const kill = vi.fn(() => { queueMicrotask(() => process.emit("close", 0, null)); return true; });
      const helper = Object.assign(process, { stdin, stdout, stderr, stdio, kill });
      children.push({ process: helper, stdin, stdout }); return helper;
    } });
  const media = new DesktopRemoteDesktopMedia("/preload", native, undefined, undefined, undefined, beforeCaptureClose); cleanup.push(media);
  const respond = (index: number) => children[index]!.stdout.write(`${JSON.stringify({ jpeg: "AQ==", width: 1, height: 1, cursor: null })}\n`);
  const offer = () => media.offer({ displayId: "1", leaseId: "lease", attemptId: "attempt", offerSdp: "offer", cursorOverlay: false,
    current: () => true, signal: new AbortController().signal });
  return { media, children, args, respond, offer };
}
