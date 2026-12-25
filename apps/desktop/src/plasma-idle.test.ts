import { describe, expect, it, vi } from "vitest";
import { desktopUnlocked, PlasmaIdleReader, usesPlasmaWayland } from "./plasma-idle.js";

function fixture() {
  const env: NodeJS.ProcessEnv = {
    XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "X-Session:Plasma",
    WAYLAND_DISPLAY: "wayland-7", XDG_RUNTIME_DIR: "/run/user/101", DBUS_SESSION_BUS_ADDRESS: "user-bus"
  };
  const time = { now: 0, locked: false };
  const check = vi.fn(async (_signal: AbortSignal) => true);
  const close = vi.fn();
  const sample = vi.fn(async (): Promise<number | undefined> => 5_200);
  const monitor = vi.fn((_path: string) => ({ closed: false, sample, close }));
  const reader = new PlasmaIdleReader({ platform: "linux", env, now: () => time.now,
    locked: () => time.locked, check, monitor });
  return { env, time, check, close, monitor, sample, reader };
}

describe("Plasma foreground input", () => {
  it("uses only the selected Linux desktop and exact compositor socket", async () => {
    const { env, reader, monitor } = fixture();
    expect(usesPlasmaWayland("win32", env)).toBe(false);
    expect(usesPlasmaWayland("linux", { ...env, XDG_CURRENT_DESKTOP: "GNOME", DESKTOP_SESSION: "kde" })).toBe(false);
    expect(usesPlasmaWayland("linux", { XDG_SESSION_DESKTOP: "KDE", WAYLAND_SOCKET: "8" })).toBe(true);
    expect(usesPlasmaWayland("linux", { XDG_SESSION_DESKTOP: "KDE", XDG_SESSION_TYPE: "x11" })).toBe(false);
    env["WAYLAND_SOCKET"] = "9";
    expect(await reader.read()).toBeUndefined();
    delete env["WAYLAND_SOCKET"];
    env["WAYLAND_DISPLAY"] = "../wayland-2";
    expect(await reader.read()).toBeUndefined();
    expect(monitor).not.toHaveBeenCalled();
    env["WAYLAND_DISPLAY"] = "/run/user/101/full";
    expect(await reader.read()).toBe(5_200);
    expect(monitor).toHaveBeenCalledExactlyOnceWith("/run/user/101/full");
    reader.close();
  });

  it("shares the in-flight lock query, samples the compositor each time and retires a locked or expired monitor", async () => {
    const { reader, check, monitor, close, sample, time } = fixture();
    let unlock!: (value: boolean) => void;
    check.mockImplementationOnce(async () => new Promise(resolve => { unlock = resolve; }));
    reader.start();
    const a = reader.read();
    const b = reader.read();
    expect(monitor).toHaveBeenCalledExactlyOnceWith("/run/user/101/wayland-7");
    expect(check).toHaveBeenCalledTimes(1);
    expect(sample).not.toHaveBeenCalled();
    unlock(true);
    expect(await Promise.all([a, b])).toEqual([5_200, 5_200]);
    time.now = 999;
    sample.mockResolvedValueOnce(0);
    expect(await reader.read()).toBe(0);
    expect(check).toHaveBeenCalledTimes(1);
    time.now = 1000;
    check.mockResolvedValueOnce(false);
    expect(await reader.read()).toBeUndefined();
    expect(check).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    expect(sample).toHaveBeenCalledTimes(3);
    time.locked = true;
    expect(await reader.read()).toBeUndefined();
    expect(monitor).toHaveBeenCalledOnce();
    time.locked = false;
    check.mockRejectedValueOnce(new Error("timeout"));
    expect(await reader.read()).toBeUndefined();
    expect(monitor).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    reader.close();
  });

  it.each(["disconnect", "screen", "socket", "bus", "cancel", "desktop"])("drops a late unlock after %s", async change => {
    const { check, reader, time, env, sample, close } = fixture();
    const abort = new AbortController();
    let release!: () => void;
    check.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(true); }));
    const pending = reader.read(abort.signal);
    if (change === "disconnect") reader.close();
    if (change === "screen") time.locked = true;
    if (change === "socket") env["WAYLAND_DISPLAY"] = "wayland-8";
    if (change === "bus") env["DBUS_SESSION_BUS_ADDRESS"] = "new-bus";
    if (change === "cancel") abort.abort();
    if (change === "desktop") env["XDG_CURRENT_DESKTOP"] = "GNOME";
    release();
    expect(await pending).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    expect(check.mock.calls[0]![0].aborted).toBe(true);
    expect(sample).not.toHaveBeenCalled();
    reader.close();
  });

  it("rejects a stale lock check during the sync round trip", async () => {
    const { reader, sample, time } = fixture();
    sample.mockImplementationOnce(async () => { time.now = 1_001; return 6_000; });
    expect(await reader.read()).toBeUndefined();
    expect(await reader.read()).toBe(5_200);
    reader.close();
  });

  it("accepts only a unique unlocked verdict and tries the next trusted location only when the executable is absent", async () => {
    const abort = new AbortController();
    const run = vi.fn().mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }))
      .mockResolvedValueOnce({ stdout: "(false,)\n" })
      .mockResolvedValueOnce({ stdout: "(false,)\n(true,)" })
      .mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    const read = () => desktopUnlocked(abort.signal, run as unknown as Parameters<typeof desktopUnlocked>[1]);
    expect(await read()).toBe(true);
    expect(run.mock.calls.slice(0, 2).map(([file]) => file)).toEqual(["/usr/bin/gdbus", "/run/current-system/sw/bin/gdbus"]);
    expect(run).toHaveBeenCalledWith("/usr/bin/gdbus", expect.arrayContaining(["org.kde.screensaver", "/ScreenSaver",
      "org.freedesktop.ScreenSaver.GetActive"]), expect.objectContaining({ timeout: 250, signal: abort.signal }));
    expect(await read()).toBe(false);
    expect(await read()).toBe(false);
    abort.abort();
    expect(await read()).toBe(false);
    expect(run).toHaveBeenCalledTimes(4);
  });
});
