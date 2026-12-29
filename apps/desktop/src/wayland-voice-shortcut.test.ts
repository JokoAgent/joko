import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { atomicWritePrivateFile, readPrivateFile } from "@joko/device-peer/private-files";
import { portalEnvironment, waylandSession, waylandVoiceTrigger, WaylandVoiceShortcut } from "./wayland-voice-shortcut.js";

vi.mock("@joko/device-peer/private-files", () => ({ readPrivateFile: vi.fn(), atomicWritePrivateFile: vi.fn(async () => {}) }));
const key = { code: "Space", meta: false, alt: true, ctrl: false, shift: false, fn: false };

function processFixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(), exitCode: null, signalCode: null
  });
  const commands: unknown[] = [];
  child.stdin.setEncoding("utf8").on("data", (chunk: string) => commands.push(JSON.parse(chunk)));
  return { child, commands, reply: (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n") };
}

async function setup(hyprland = false) {
  vi.useFakeTimers();
  const children: ReturnType<typeof processFixture>[] = [];
  const phase = vi.fn(), changed = vi.fn(), canActivate = vi.fn(() => true);
  const open = vi.fn((_trigger: string, _restore: boolean) => {
    const next = processFixture();
    children.push(next);
    return next.child as unknown as ChildProcessWithoutNullStreams;
  });
  const owner = new WaylandVoiceShortcut({ hyprland, open, phase, changed, canActivate, stateFile: () => "state" });
  expect(owner.register(key)).toMatchObject({ accepted: false });
  await vi.advanceTimersByTimeAsync(0);
  return { owner, phase, changed, canActivate, open, children, ...children[0]! };
}

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(readPrivateFile).mockReset();
  vi.clearAllMocks();
});

it("limits the portal to Linux Wayland, suggests XKB keys and omits ambient credentials and loaders", () => {
  expect(waylandSession("linux", { XDG_SESSION_TYPE: "x11" })).toBeUndefined();
  expect(waylandSession("win32", { WAYLAND_DISPLAY: "wayland-0" })).toBeUndefined();
  expect(waylandSession("linux", { WAYLAND_SOCKET: "3", XDG_CURRENT_DESKTOP: "wm:Hyprland" })).toEqual({ hyprland: true });
  expect(waylandSession("linux", { XDG_SESSION_TYPE: " Wayland ", XDG_CURRENT_DESKTOP: "KDE", HYPRLAND_INSTANCE_SIGNATURE: "old" })).toEqual({ hyprland: false });
  expect(portalEnvironment({ PYTHONPATH: "other", DBUS_SESSION_BUS_ADDRESS: "user", API_KEY: "private", LD_PRELOAD: "other" }))
    .toEqual({ DBUS_SESSION_BUS_ADDRESS: "user" });
  expect(waylandVoiceTrigger(key)).toBe("CTRL+ALT+space");
  expect(waylandVoiceTrigger({ ...key, meta: true, shift: true, code: "KeyF" })).toBe("ALT+SHIFT+LOGO+f");
  expect(waylandVoiceTrigger({ ...key, code: "Fn", fn: true })).toBe("CTRL+ALT+space");
});

it("does not claim a preference as a binding, correlates setup, accepts empty descriptions and releases on interruption", async () => {
  const { owner, phase, canActivate, open, commands, reply, child, children } = await setup();
  expect(open).toHaveBeenCalledWith("CTRL+ALT+space", false);
  reply({ ready: true, trigger: null });
  reply({ pressed: true });
  expect(phase).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  const result = owner.configure();
  expect(commands).toEqual([{ configure: 1 }]);
  reply({ id: 2, result: "configured", trigger: "wrong" });
  expect(owner.status().state).toBe("available");
  reply({ id: 1, result: "configured", trigger: "" });
  await expect(result).resolves.toBe("configured");
  expect(owner.status()).toEqual({ state: "bound", hyprland: false });
  expect(atomicWritePrivateFile).toHaveBeenCalledWith("state", Buffer.from('{"version":1,"bound":true}\n'));
  canActivate.mockReturnValueOnce(false);
  reply({ pressed: true });
  reply({ pressed: false });
  reply({ pressed: true });
  reply({ pressed: true });
  reply({ pressed: false });
  reply({ pressed: true });
  await vi.advanceTimersByTimeAsync(500);
  reply({ pressed: false });
  reply({ pressed: true });
  child.emit("close");
  expect(phase.mock.calls.flat()).toEqual(["start", "tap", "start", "end", "start", "end"]);
  await vi.advanceTimersByTimeAsync(1500);
  expect(open).toHaveBeenLastCalledWith("CTRL+ALT+space", true);
  reply({ changed: true, trigger: "stale" });
  reply({ pressed: true });
  expect(phase).toHaveBeenCalledTimes(6);
  children[1]!.reply({ ready: true, trigger: "Super+V" });
  expect(owner.status().trigger).toBe("Super+V");
  children[1]!.reply({ changed: true, trigger: null });
  expect(owner.status().state).toBe("available");
  owner.stop();
});

it("restores only a recorded opt-in, suspends for every recorder and retires a replaced configuration", async () => {
  vi.mocked(readPrivateFile).mockResolvedValue(Buffer.from('{"version":1,"bound":true}'));
  const { owner, reply, phase, open, children, commands } = await setup();
  expect(open).toHaveBeenCalledWith("CTRL+ALT+space", true);
  reply({ ready: true, trigger: "Ctrl+Alt+Space" });
  owner.suspend("a"); owner.suspend("b"); owner.resume("a");
  reply({ pressed: true });
  expect(phase).not.toHaveBeenCalled();
  owner.resume("b");
  reply({ pressed: true });
  const first = owner.configure();
  const next = owner.configure();
  expect(phase.mock.calls.flat()).toEqual(["start", "end"]);
  await expect(first).resolves.toBe("cancelled");
  expect(commands.at(-1)).toEqual({ stop: true });
  reply({ id: 1, result: "configured", trigger: "retired" });
  children[1]!.reply({ ready: true, trigger: "Ctrl+Alt+Space" });
  children[1]!.reply({ id: 2, result: "cancelled", trigger: "Ctrl+Alt+Space" });
  await expect(next).resolves.toBe("cancelled");
  expect(owner.status().trigger).toBe("Ctrl+Alt+Space");
  owner.register("disabled");
  expect(owner.status().state).toBe("disabled");
});

it("never retries a hung first start and escalates only a helper that ignores the graceful close", async () => {
  const { owner, open, child, commands } = await setup(true);
  expect(open).toHaveBeenCalledWith("CTRL+ALT+space", true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(commands).toEqual([{ stop: true }]);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2500);
  expect(child.kill.mock.calls.flat()).toEqual(["SIGTERM", "SIGKILL"]);
  expect(open).toHaveBeenCalledTimes(1);
  expect(owner.status().state).toBe("unavailable");
});

it("keeps restoring a known session with capped backoff and cancels recovery on disable", async () => {
  const { owner, open, reply, children } = await setup();
  reply({ ready: true, trigger: "Ctrl+Alt+Space" });
  const delays = [1500, 1500, 1500, 3000, 6000, 12000, 24000, 48000, 60000, 60000];
  for (const [attempt, delay] of delays.entries()) {
    children[attempt]!.child.emit("close");
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(open).toHaveBeenCalledTimes(attempt + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(attempt + 2);
    expect(open).toHaveBeenLastCalledWith("CTRL+ALT+space", true);
  }
  const restored = children.at(-1)!;
  restored.reply({ ready: true, trigger: "Super+V" });
  expect(owner.status().trigger).toBe("Super+V");
  restored.child.emit("close");
  await vi.advanceTimersByTimeAsync(1500);
  expect(open).toHaveBeenCalledTimes(delays.length + 2);
  children.at(-1)!.child.emit("close");
  owner.register("disabled");
  await vi.advanceTimersByTimeAsync(60000);
  expect(open).toHaveBeenCalledTimes(delays.length + 2);
  expect(owner.status().state).toBe("disabled");
});

it.each(["dependency", "identity"] as const)("stops automatic recovery on a permanent %s failure", async reason => {
  const { owner, open, reply, children } = await setup();
  reply({ ready: true, trigger: "Ctrl+Alt+Space" });
  for (let attempt = 0; attempt < 4; attempt++) {
    children[attempt]!.child.emit("close");
    await vi.advanceTimersByTimeAsync(1500);
  }
  expect(open).toHaveBeenCalledTimes(4);
  const setupResult = owner.configure();
  children[4]!.reply({ error: reason });
  await expect(setupResult).resolves.toBe("failed");
  await vi.advanceTimersByTimeAsync(60000);
  expect(open).toHaveBeenCalledTimes(5);
  expect(owner.status().state).toBe(reason);
});
