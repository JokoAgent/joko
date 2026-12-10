import type { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, powerMonitor, type MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMacScreenGuard } from "../src/mac-screen-guard.js";
import { lockDesktopRemoteDesktopScreen, readDesktopRemoteDesktopInputPermission, requestMacConsoleLock } from "../src/remote-desktop-input.js";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return { app: new EventEmitter(), dialog: { showMessageBox: vi.fn(async () => ({})) },
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => "active" }) };
});
vi.mock("../src/remote-desktop-input.js", () => ({
  lockDesktopRemoteDesktopScreen: vi.fn(), readDesktopRemoteDesktopInputPermission: vi.fn(), requestMacConsoleLock: vi.fn(),
  resolveDesktopRemoteDesktopInputBinary: vi.fn()
}));

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "joko-away-"));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  vi.mocked(requestMacConsoleLock).mockResolvedValue("locked");
  vi.mocked(readDesktopRemoteDesktopInputPermission).mockResolvedValue("granted");
});
afterEach(async () => {
  (app as unknown as EventEmitter).emit("quit");
  vi.useRealTimers();
  vi.clearAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function item(menu: MenuItemConstructorOptions, label: string): MenuItemConstructorOptions {
  if (menu.label === label) return menu;
  const children = Array.isArray(menu.submenu) ? menu.submenu : [];
  return children.flatMap(child => [child, ...(Array.isArray(child.submenu) ? child.submenu : [])])
    .find(child => child.label === label)!;
}
function click(menu: MenuItemConstructorOptions, label: string): Promise<void> {
  return (item(menu, label).click as () => Promise<void>)();
}

it("restores the private delay and grants a fresh idle interval on unlock", async () => {
  const path = join(directory, "guard.json");
  const open = () => installMacScreenGuard(path, () => "en", vi.fn());
  let menu = await open();
  expect(item(menu(), "Off").checked).toBe(true);
  await click(menu(), "30 seconds");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ idleDelay: 30 });
  (app as unknown as EventEmitter).emit("quit");
  menu = await open();
  expect(item(menu(), "30 seconds").checked).toBe(true);
  await vi.advanceTimersByTimeAsync(28_000);
  (powerMonitor as unknown as EventEmitter).emit("unlock-screen");
  await vi.advanceTimersByTimeAsync(28_000);
  expect(requestMacConsoleLock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(requestMacConsoleLock).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.any(AbortSignal), 30);
});

it("invalidates pending automatic work on disable and coalesces independent manual requests", async () => {
  const menu = await installMacScreenGuard(join(directory, "guard.json"), () => "en", vi.fn());
  await click(menu(), "30 seconds");
  let finish!: (result: { waitSeconds: number }) => void;
  vi.mocked(requestMacConsoleLock).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(30_000);
  const [current] = vi.mocked(requestMacConsoleLock).mock.calls[0]!;
  await click(menu(), "Off");
  expect(current()).toBe(false);
  const first = click(menu(), "Lock This Mac Now");
  const second = click(menu(), "Lock This Mac Now");
  finish({ waitSeconds: 30 });
  await Promise.all([first, second]);
  expect(lockDesktopRemoteDesktopScreen).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.any(AbortSignal));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(requestMacConsoleLock).toHaveBeenCalledOnce();
});

it("keeps automatic locking off when Accessibility permission is missing", async () => {
  vi.mocked(readDesktopRemoteDesktopInputPermission).mockResolvedValue("missing");
  const menu = await installMacScreenGuard(join(directory, "guard.json"), () => "en", vi.fn());
  await click(menu(), "60 seconds");
  expect(item(menu(), "Off").checked).toBe(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(requestMacConsoleLock).not.toHaveBeenCalled();
});
