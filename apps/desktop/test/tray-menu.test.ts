import { describe, expect, it, vi } from "vitest";
import {
  resolveDesktopRemoteDesktopTrayFailureLabels,
  resolveDesktopRemoteDesktopTrayLabels,
  resolveDesktopTrayMenuLabels
} from "../src/i18n/tray-menu.js";
import { desktopCloseToTrayFailureLabels } from "../src/i18n/window-lifecycle.js";
import { TRAY_MENU_CASES } from "./i18n/menu-corpus.js";

import {
  createWindowsTrayQuitAction,
  popUpDesktopTrayMenu,
  usesJavaScriptTrayMenuPopup,
  type DesktopTrayPopupMenu
} from "../src/tray-menu.js";

function popupMenu() {
  let closeListener: (() => void) | undefined;
  return {
    once: vi.fn((_event: "menu-will-close", listener: () => void) => {
      closeListener = listener;
    }),
    removeListener: vi.fn((_event: "menu-will-close", listener: () => void) => {
      if (closeListener === listener) closeListener = undefined;
    }),
    close: () => {
      const listener = closeListener;
      closeListener = undefined;
      listener?.();
    }
  } satisfies DesktopTrayPopupMenu & { close(): void };
}

describe("Windows tray quit", () => {
  it("leaves the committed local runtime running on cancel and admits an explicit confirmation", async () => {
    const runtime = {};
    const probeActivity = vi.fn(async () => ({ blocksShutdown: true }));
    const confirmQuit = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const quit = vi.fn();
    const request = createWindowsTrayQuitAction({ getRuntime: () => runtime, isQuitting: () => false,
      probeActivity, confirmQuit, quit });

    await request();
    expect(confirmQuit).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
    await request();
    expect(quit).toHaveBeenCalledOnce();
  });

  it("quits directly when idle or without a local runtime", async () => {
    let runtime: object | undefined = {};
    const probeActivity = vi.fn(async () => ({ blocksShutdown: false }));
    const confirmQuit = vi.fn(async () => false);
    const quit = vi.fn();
    const request = createWindowsTrayQuitAction({ getRuntime: () => runtime, isQuitting: () => false,
      probeActivity, confirmQuit, quit });

    await request();
    runtime = undefined;
    await request();
    expect(probeActivity).toHaveBeenCalledOnce();
    expect(confirmQuit).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(2);
  });

  it("requires confirmation if activity is unavailable and discards it after the runtime changes", async () => {
    let runtime = {};
    let answer!: (value: boolean) => void;
    const confirmation = new Promise<boolean>(resolve => { answer = resolve; });
    const probeActivity = vi.fn(async () => { throw new Error("runtime activity unavailable"); });
    const confirmQuit = vi.fn(() => confirmation);
    const quit = vi.fn();
    const request = createWindowsTrayQuitAction({ getRuntime: () => runtime, isQuitting: () => false,
      probeActivity, confirmQuit, quit });

    const original = request();
    await request();
    await vi.waitFor(() => expect(confirmQuit).toHaveBeenCalledOnce());
    runtime = {};
    answer(true);
    await original;
    expect(probeActivity).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
  });
});

describe("Desktop tray menu", () => {
  it.each(TRAY_MENU_CASES)("localizes %s tray labels with managed runtime=%s", (locale, managesLocalOrchestrator, open, quit) => {
    expect(resolveDesktopTrayMenuLabels(locale, managesLocalOrchestrator)).toEqual({ open, quit });
  });

  it("localizes the Remote Desktop status and actions", () => {
    expect(resolveDesktopRemoteDesktopTrayLabels("en")).toEqual({
      allow: "Allow Remote Desktop",
      viewing: "Remote Desktop: Viewing",
      controlling: "Remote Desktop: Controlling",
      disconnect: "Disconnect Remote Desktop"
    });
    expect(resolveDesktopRemoteDesktopTrayLabels("zh-CN")).toEqual({
      allow: "允许远程桌面",
      viewing: "远程桌面：正在查看",
      controlling: "远程桌面：正在控制",
      disconnect: "断开远程桌面"
    });
  });

  it("uses the application language for both native tray failure dialogs", () => {
    expect(desktopCloseToTrayFailureLabels("zh-CN")).toEqual({
      title: "Joko 无法收起到托盘", message: "系统托盘图标不可用。",
      detail: "窗口将保持打开，你可以继续访问 Joko 和本地服务。", buttons: ["确定"]
    });
    expect(resolveDesktopRemoteDesktopTrayFailureLabels("zh-CN")).toEqual({
      title: "远程桌面", message: "Joko 无法更新远程桌面设置。", buttons: ["确定"]
    });
    expect(desktopCloseToTrayFailureLabels("en-US")).toMatchObject({
      title: "Joko could not close to the tray", buttons: ["OK"]
    });
    expect(resolveDesktopRemoteDesktopTrayFailureLabels("en-US")).toMatchObject({
      title: "Remote Desktop", buttons: ["OK"]
    });
  });

  it("uses the JavaScript popup path only on Windows", () => {
    expect(usesJavaScriptTrayMenuPopup("win32")).toBe(true);
    expect(usesJavaScriptTrayMenuPopup("darwin")).toBe(false);
    expect(usesJavaScriptTrayMenuPopup("linux")).toBe(false);
  });

  it("builds, caches, and retains an open menu until native dismissal", () => {
    const menu = popupMenu();
    const buildMenu = vi.fn(() => menu);
    let cached: typeof menu | undefined;
    const active = new Set<DesktopTrayPopupMenu>();
    const tray = {
      isDestroyed: () => false,
      popUpContextMenu: vi.fn(),
      focus: vi.fn()
    };

    expect(popUpDesktopTrayMenu({
      tray,
      menu: cached,
      buildMenu,
      retainMenu: (next) => { cached = next; },
      retainActiveMenu: (next) => { active.add(next); },
      releaseActiveMenu: (next) => { active.delete(next); },
      onUnavailable: vi.fn(),
      onError: vi.fn()
    })).toBe(true);

    expect(buildMenu).toHaveBeenCalledOnce();
    expect(cached).toBe(menu);
    expect(active.has(menu)).toBe(true);
    expect(tray.popUpContextMenu).toHaveBeenCalledWith(menu);
    expect(vi.mocked(tray.popUpContextMenu).mock.calls[0]).toHaveLength(1);
    expect(tray.focus).not.toHaveBeenCalled();
    menu.close();
    menu.close();
    expect(active.has(menu)).toBe(false);
    expect(tray.focus).toHaveBeenCalledOnce();

    expect(popUpDesktopTrayMenu({
      tray,
      menu: cached,
      buildMenu,
      retainMenu: (next) => { cached = next; },
      retainActiveMenu: (next) => { active.add(next); },
      releaseActiveMenu: (next) => { active.delete(next); },
      onUnavailable: vi.fn(),
      onError: vi.fn()
    })).toBe(true);
    expect(buildMenu).toHaveBeenCalledOnce();
    expect(tray.popUpContextMenu).toHaveBeenCalledTimes(2);
  });

  it.each([
    [undefined, "missing"],
    [{ isDestroyed: () => true, popUpContextMenu: vi.fn(), focus: vi.fn() }, "destroyed"]
  ] as const)("rejects an unavailable tray before building: %s", (tray, reason) => {
    const buildMenu = vi.fn(popupMenu);
    const onUnavailable = vi.fn();

    expect(popUpDesktopTrayMenu({
      tray,
      menu: undefined,
      buildMenu,
      retainMenu: vi.fn(),
      retainActiveMenu: vi.fn(),
      releaseActiveMenu: vi.fn(),
      onUnavailable,
      onError: vi.fn()
    })).toBe(false);
    expect(onUnavailable).toHaveBeenCalledWith(reason);
    expect(buildMenu).not.toHaveBeenCalled();
  });

  it("releases and reports a menu that fails to open", () => {
    const error = new Error("native popup rejected");
    const menu = popupMenu();
    const retainActiveMenu = vi.fn();
    const releaseActiveMenu = vi.fn();
    const onError = vi.fn();
    const tray = {
      isDestroyed: () => false,
      popUpContextMenu: vi.fn(() => { throw error; }),
      focus: vi.fn()
    };

    expect(popUpDesktopTrayMenu({
      tray,
      menu,
      buildMenu: vi.fn(),
      retainMenu: vi.fn(),
      retainActiveMenu,
      releaseActiveMenu,
      onUnavailable: vi.fn(),
      onError
    })).toBe(false);
    expect(retainActiveMenu).toHaveBeenCalledWith(menu);
    expect(releaseActiveMenu).toHaveBeenCalledWith(menu);
    expect(menu.removeListener).toHaveBeenCalledWith("menu-will-close", expect.any(Function));
    expect(tray.focus).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(error);
  });

  it("reports a notification-area focus failure after otherwise normal dismissal", () => {
    const error = new Error("native focus rejected");
    const menu = popupMenu();
    const onError = vi.fn();
    const tray = {
      isDestroyed: () => false,
      popUpContextMenu: vi.fn(),
      focus: vi.fn(() => { throw error; })
    };

    expect(popUpDesktopTrayMenu({
      tray,
      menu,
      buildMenu: vi.fn(),
      retainMenu: vi.fn(),
      retainActiveMenu: vi.fn(),
      releaseActiveMenu: vi.fn(),
      onUnavailable: vi.fn(),
      onError
    })).toBe(true);

    menu.close();
    expect(onError).toHaveBeenCalledWith(error);
  });
});
