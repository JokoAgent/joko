import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { DesktopDockIcon } from "./dock-icon.js";
import { DesktopAppPresence } from "./app-presence.js";

it("resolves explicit and inherited themes, ignores late rasters and restores on reactivation", async () => {
  const installed: string[] = [];
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  let wait = true;
  const icon = new DesktopDockIcon("icons", png => installed.push(png.toString()), async path => {
    if (wait) { wait = false; await first; }
    return Buffer.from(basename(path));
  });
  await icon.refresh("default", "dark", true);
  expect(installed).toEqual([]);
  const late = icon.refresh("night", "light", false);
  await icon.refresh("portrait", "system", false);
  release(); await late;
  await icon.refresh("portrait", "system", true);
  await icon.refresh("portrait", "dark", false);
  await icon.refresh("portrait", "dark", false, true);
  await icon.refresh("mark", "light", true);
  await icon.refresh("mark", "dark", false);
  await icon.refresh("night", "light", false);
  await icon.refresh("default", "dark", true);
  expect(installed).toEqual(["avatar-light.svg", "avatar-dark.svg", "avatar-dark.svg",
    "icon-light.svg", "icon-dark.svg", "icon-light.svg"]);
});

it("rasterizes each bundled Dock asset as a full-size PNG", async () => {
  const output: Buffer[] = [];
  const directory = fileURLToPath(new URL("../../../packages/brand-assets/src/", import.meta.url));
  const icon = new DesktopDockIcon(directory, png => output.push(png));
  for (const choice of ["mark", "portrait"] as const) {
    await icon.refresh(choice, "light", true);
    await icon.refresh(choice, "dark", false);
  }
  expect(new Set(output.map(buffer => buffer.toString("base64"))).size).toBe(4);
  for (const png of output) {
    expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 1024, height: 1024 });
  }
});

it("keeps the Dock restore pending when a matching theme change interrupts decoding", async () => {
  const installed = vi.fn();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const icon = new DesktopDockIcon("icons", installed, async path => {
    if (++calls === 2) await waiting;
    return Buffer.from(basename(path));
  });
  await icon.refresh("portrait", "system", false);
  const first = icon.installedRevision;
  const restoring = icon.refresh("portrait", "system", false, true);
  await icon.refresh("portrait", "light", false);
  release();
  await restoring;
  expect(installed).toHaveBeenCalledTimes(2);
  expect(icon.installedRevision).toBeGreaterThan(first);
  expect(installed).toHaveBeenLastCalledWith(Buffer.from("avatar-light.svg"));
});

it("rechecks a delayed Dock disappearance and installs the current choice only after showing", async () => {
  vi.useFakeTimers();
  try {
    let visible = true, choice = "night";
    let finish!: () => void;
    const shown = new Promise<void>(resolve => { finish = resolve; });
    const regular = vi.fn(), restore = vi.fn();
    const dock = { isVisible: () => visible, show: vi.fn(async () => { await shown; visible = true; }) };
    const presence = new DesktopAppPresence({ kind: "dock", dock, regular, restoreIcon: () => restore(choice) }, () => true);
    presence.request();
    expect(regular).not.toHaveBeenCalled();
    visible = false;
    await vi.advanceTimersByTimeAsync(250);
    presence.request();
    expect(regular).toHaveBeenCalledOnce();
    expect(dock.show).toHaveBeenCalledOnce();
    expect(restore).not.toHaveBeenCalled();
    choice = "portrait";
    finish();
    await vi.advanceTimersByTimeAsync(250);
    expect(restore).toHaveBeenCalledExactlyOnceWith("portrait");
    presence.dispose();
  } finally { vi.useRealTimers(); }
});

it("retires native show and raster work when the desktop exits", async () => {
  const install = vi.fn(), restoreIcon = vi.fn();
  let visible = false;
  const dock = { isVisible: () => visible, show: async () => { visible = true; } };
  const presence = new DesktopAppPresence({ kind: "dock", dock, regular: vi.fn(), restoreIcon }, () => true);
  const icon = new DesktopDockIcon("icons", install, async () => Buffer.from("icon"));
  const showing = presence.restore(), loading = icon.refresh("portrait", "system", true);
  presence.dispose();
  icon.retire();
  await Promise.all([showing, loading]);
  await icon.refresh("night", "light", false);
  expect(restoreIcon).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
  expect(icon.installedRevision).toBe(0);
});

it("returns only a live Windows main window to the taskbar outside an exit handoff", async () => {
  let active = true, destroyed = false;
  const setSkipTaskbar = vi.fn();
  const presence = new DesktopAppPresence({ kind: "taskbar", main: () => ({ isDestroyed: () => destroyed, setSkipTaskbar }) }, () => active);
  await presence.restore();
  active = false;
  await presence.restore();
  active = true; destroyed = true;
  await presence.restore();
  expect(setSkipTaskbar).toHaveBeenCalledExactlyOnceWith(false);
  presence.dispose();
});
