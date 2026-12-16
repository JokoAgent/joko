// @vitest-environment jsdom

import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { AppWithController } from "./App.js";
import { currentAppShortcutPlatform } from "./app-shortcuts.js";
import * as messages from "./i18n.js";
import type { AppController, ControllerState } from "./controller.js";
import { DEFAULT_UI_PREFERENCES } from "./local-state.js";
import { emptySnapshot } from "./model.js";
import { acquireStartupUpdateInteractionBarrier } from "./startup-update-interaction.js";

describe("Desktop application-menu App lifecycle", () => {
  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await import("./components/SettingsPage.js");
  }, 15_000);
  afterAll(() => {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  });

  it("runs the selected window command once by ID, even with duplicate labels, without taking editor or guest shortcuts", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const original = messages.translate;
    const translated = vi.spyOn(messages, "translate").mockImplementation((locale, id, values) =>
      id === "settings.shortcuts.items.new-maker.label" || id === "settings.shortcuts.items.zoom-in.label"
        ? "Shared label" : original(locale, id, values));
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      platform: "win32", capabilities: ["application.menu", "appearance.zoom", "selection.quote.contextMenu"],
      applicationMenu: { configure: vi.fn(async () => undefined), onCommand: vi.fn(() => vi.fn()) },
      selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
    } as unknown as JokoDesktopApi });
    const base = controllerWithState(true, { ...DEFAULT_UI_PREFERENCES, locale: "en" }, true, { kind: "settings" });
    const controller = { ...base, state: { ...base.state, connectionGeneration: 7, machineCaches: [], machinePresenceByProfile: {} } };
    const render = (value: AppController) => act(async () => root.render(createElement(AppWithController, { controller: value })));
    const press = (target: EventTarget, code = "KeyP", extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key: code, code, cancelable: true, bubbles: true,
        ...(code === "KeyP" ? { key: "P", ctrlKey: true, shiftKey: true } : {}), ...extra });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const dialog = () => document.querySelector<HTMLElement>('.command-palette[role="dialog"]');
    const search = () => dialog()!.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const filter = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
      search().dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      window.location.hash = "#/settings/shortcuts";
      await import("./components/SettingsPage.js");
      await render(controller);
      const trigger = container.querySelector<HTMLAnchorElement>(".skip-link")!;
      const editor = container.querySelector<HTMLInputElement>(".shortcut-settings__search input")!;
      editor.focus();
      await act(async () => { expect(press(editor)).toBe(false); });
      expect(document.activeElement).toBe(editor);
      trigger.focus();
      await act(async () => {
        expect(press(trigger, "KeyK", { key: "k", ctrlKey: true })).toBe(false);
        expect(press(trigger, "KeyP", { isComposing: true })).toBe(false);
        expect(press(trigger, "KeyP", { repeat: true })).toBe(false);
      });
      expect(dialog()).toBeNull();
      await act(async () => { expect(press(trigger)).toBe(true); });
      expect(document.activeElement).toBe(search());
      expect(dialog()!.querySelector('[data-command-id="open-terminal"]')).toBeNull();
      await filter("toggle-sidebar");
      expect(dialog()!.querySelector('[aria-disabled="true"]')?.textContent).toContain("The sidebar is hidden in this view.");
      await act(async () => { press(search(), "Enter"); });
      expect(controller.setNavigationOpen).not.toHaveBeenCalled();
      expect(dialog()).not.toBeNull();
      await filter("Shared label");
      const rows = [...dialog()!.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      expect(rows.map(row => row.dataset.commandId)).toEqual(["new-maker", "zoom-in"]);
      await act(async () => { press(search(), "ArrowDown"); });
      expect(search().getAttribute("aria-activedescendant")).toBe(rows[1]!.id);
      await act(async () => { press(search(), "Enter", { isComposing: true }); press(search(), "Enter", { repeat: true }); });
      expect(controller.changeWindowZoom).not.toHaveBeenCalled();
      const input = search();
      await act(async () => { press(input, "Enter"); press(input, "Enter"); rows[1]!.click(); });
      expect(controller.changeWindowZoom).toHaveBeenCalledExactlyOnceWith("increase");
      expect(controller.navigate).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      await act(async () => { press(trigger); });
      await filter("Shared label");
      await act(async () => { press(search(), "Enter"); });
      expect(controller.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "newSession" });
      expect(controller.changeWindowZoom).toHaveBeenCalledTimes(1);
      await act(async () => { press(trigger); });
      await act(async () => { press(search(), "Escape"); });
      expect(document.activeElement).toBe(trigger);
      await act(async () => { press(trigger); });
      const stale = dialog()!.querySelector<HTMLButtonElement>('[data-command-id="new-maker"]')!;
      await render({ ...controller, state: { ...controller.state, connectionGeneration: 8 } });
      expect(dialog()).toBeNull();
      stale.click();
      await render({ ...controller, state: { ...controller.state, sessionAccess: { role: "guest", editableQueueItemIds: new Set<string>() } } });
      await act(async () => { expect(press(trigger)).toBe(false); });
      expect(controller.navigate).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
      translated.mockRestore();
      container.remove();
      window.location.hash = "";
      Reflect.deleteProperty(window, "jokoDesktop");
    }
  });

  it("opens instant shortcut help from the connected workbench, restores focus, and reaches the guarded shortcut settings route", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const mac = currentAppShortcutPlatform() === "darwin";
    const controller = controllerWithState(true, { ...DEFAULT_UI_PREFERENCES, locale: "en" }, true, { kind: "settings" });
    const press = async (target: EventTarget, code = "Slash", extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { code, key: code === "Slash" ? "/" : code, cancelable: true, bubbles: true,
        ...(code === "Slash" ? { metaKey: mac, ctrlKey: !mac } : {}), ...extra });
      await act(async () => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const dialog = () => document.querySelector<HTMLElement>('.shortcut-help[role="dialog"]');
    try {
      window.location.hash = "#/settings/shortcuts";
      await import("./components/SettingsPage.js");
      await act(async () => { root.render(createElement(AppWithController, { controller })); });
      const trigger = container.querySelector<HTMLAnchorElement>(".skip-link")!;
      const editor = container.querySelector<HTMLInputElement>('.shortcut-settings__search input')!;
      editor.focus();
      expect(await press(editor)).toBe(false);
      expect(document.activeElement).toBe(editor);
      expect(dialog()).toBeNull();
      trigger.focus();
      expect(await press(trigger, "Slash", { isComposing: true })).toBe(false);
      expect(await press(trigger, "Slash", { repeat: true })).toBe(false);
      document.body.dataset.appShortcutRecording = "1";
      expect(await press(trigger)).toBe(false);
      delete document.body.dataset.appShortcutRecording;
      expect(await press(trigger)).toBe(true);
      const search = dialog()!.querySelector<HTMLInputElement>('input[type="search"]')!;
      expect(document.activeElement).toBe(search);
      expect(dialog()!.textContent).toContain("New session");
      expect(dialog()!.textContent).not.toContain("Capture screen region");
      expect(await press(search, "Escape", { isComposing: true })).toBe(false);
      expect(dialog()).not.toBeNull();
      expect(await press(search, "Escape")).toBe(true);
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(controller.navigate).not.toHaveBeenCalled();

      window.location.hash = "#/settings";
      expect(await press(trigger)).toBe(true);
      const customize = [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Customize shortcuts")!;
      await act(async () => { customize.click(); });
      expect(dialog()).toBeNull();
      expect(controller.navigate).toHaveBeenCalledWith({ kind: "settings" });
      expect(window.location.hash).toBe("#/settings/shortcuts");
    } finally {
      delete document.body.dataset.appShortcutRecording;
      await act(async () => { root.unmount(); });
      container.remove();
      window.location.hash = "";
    }
  });

  it("can construct the command queue during the first App render before effects subscribe", () => {
    const state: ControllerState = {
      ready: false,
      connectionState: "disconnected",
      profiles: [],
      machineCaches: [],
      machinePresenceByProfile: {},
      discoveredNodes: [],
      discoveryState: "idle",
      managedOrchestratorStatus: undefined,
      automaticConnectionAvailable: true,
      snapshot: emptySnapshot(),
      route: { kind: "session" },
      navigationRevision: 0,
      preferences: DEFAULT_UI_PREFERENCES,
      systemLocale: "en",
      effectiveLocale: "en",
      extensionNotifications: []
    };
    const controller = {
      state,
      navigate: vi.fn(),
      setNavigationOpen: vi.fn(async () => undefined),
      changeWindowZoom: vi.fn(async () => 1)
    } as unknown as AppController;

    expect(() => renderToStaticMarkup(createElement(AppWithController, { controller }))).not.toThrow();
  });

  it("subscribes cold but sends no defaults until persisted preferences are ready", async () => {
    const configure = vi.fn(async () => undefined);
    const unsubscribe = vi.fn();
    const onCommand = vi.fn(() => unsubscribe);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
        appInfo: { get: vi.fn() },
        applicationMenu: { configure, onCommand },
        selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const cold = controllerWithState(false, DEFAULT_UI_PREFERENCES);

    await act(async () => { root.render(createElement(AppWithController, { controller: cold })); });
    expect(onCommand).toHaveBeenCalledOnce();
    expect(configure).not.toHaveBeenCalled();

    const loadedPreferences = {
      ...DEFAULT_UI_PREFERENCES,
      appShortcutOverrides: {
        "new-maker": { code: "KeyJ", meta: true, ctrl: false, alt: false, shift: false },
        "open-settings": null,
        "toggle-sidebar": null
      }
    };
    await act(async () => {
      root.render(createElement(AppWithController, {
        controller: controllerWithState(true, loadedPreferences)
      }));
    });
    expect(configure).toHaveBeenCalledOnce();
    expect(configure).toHaveBeenCalledWith({
      newSessionAccelerator: "Command+J",
      openSettingsAccelerator: null,
      toggleSidebarAccelerator: null
    });

    await act(async () => { root.unmount(); });
    expect(unsubscribe).toHaveBeenCalledOnce();
    container.remove();
    Reflect.deleteProperty(window, "jokoDesktop");
  });

  it("waits for hydration before sending the concrete effective locale to strict Desktop surfaces", async () => {
    const setLocale = vi.fn(async () => undefined);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "win32",
        capabilities: ["app.info", "application.menu", "selection.quote.contextMenu"],
        appInfo: { get: vi.fn() },
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: { setLocale, onAddToChat: vi.fn(() => vi.fn()) }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const coldBase = controllerWithState(false, DEFAULT_UI_PREFERENCES);
    const coldController = {
      ...coldBase,
      state: {
        ...coldBase.state,
        systemLocale: "zh-CN" as const,
        effectiveLocale: "zh-CN" as const
      }
    } as AppController;
    const readyBase = controllerWithState(true, { ...DEFAULT_UI_PREFERENCES, locale: "en" });
    const readyController = {
      ...readyBase,
      state: {
        ...readyBase.state,
        systemLocale: "zh-CN" as const,
        effectiveLocale: "en" as const
      }
    } as AppController;

    await act(async () => { root.render(createElement(AppWithController, { controller: coldController })); });
    expect(setLocale).not.toHaveBeenCalled();

    await act(async () => { root.render(createElement(AppWithController, { controller: readyController })); });
    expect(setLocale).toHaveBeenCalledOnce();
    expect(setLocale).toHaveBeenCalledWith("en");
    expect(setLocale).not.toHaveBeenCalledWith("zh-CN");
    expect(setLocale).not.toHaveBeenCalledWith("system");

    await act(async () => { root.unmount(); });
    container.remove();
    Reflect.deleteProperty(window, "jokoDesktop");
  });

  it("serializes renderer zoom shortcuts and reports a failed save without retiring later input", async () => {
    let resolveFirst: (zoom: number) => void = () => undefined;
    const firstSave = new Promise<number>((resolve) => { resolveFirst = resolve; });
    const changeWindowZoom = vi.fn<AppController["changeWindowZoom"]>()
      .mockImplementationOnce(() => firstSave)
      .mockResolvedValueOnce(1.2)
      .mockRejectedValueOnce(new Error("zoom save failed"))
      .mockResolvedValueOnce(1);
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "win32",
        capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
        appInfo: { get: vi.fn() },
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const disconnected = {
      ...controllerWithState(true, DEFAULT_UI_PREFERENCES),
      changeWindowZoom
    } as AppController;

    await act(async () => { root.render(createElement(AppWithController, { controller: disconnected })); });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "+", code: "Equal", ctrlKey: true, bubbles: true, cancelable: true
      }));
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "+", code: "Equal", ctrlKey: true, bubbles: true, cancelable: true
      }));
      await Promise.resolve();
    });
    expect(changeWindowZoom).toHaveBeenCalledTimes(1);
    expect(changeWindowZoom).toHaveBeenNthCalledWith(1, "increase");

    await act(async () => {
      resolveFirst(1.1);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changeWindowZoom).toHaveBeenCalledTimes(2);
    expect(changeWindowZoom).toHaveBeenNthCalledWith(2, "increase");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "-", code: "Minus", ctrlKey: true, bubbles: true, cancelable: true
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changeWindowZoom).toHaveBeenCalledTimes(3);
    expect(changeWindowZoom).toHaveBeenNthCalledWith(3, "decrease");
    expect(container.textContent).toContain("zoom save failed");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "0", code: "Digit0", ctrlKey: true, bubbles: true, cancelable: true
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(changeWindowZoom).toHaveBeenCalledTimes(4);
    expect(changeWindowZoom).toHaveBeenNthCalledWith(4, "reset");

    await act(async () => { root.unmount(); });
    container.remove();
    Reflect.deleteProperty(window, "jokoDesktop");
  });

  it("shows update feedback and opens native-menu Help through the guarded Settings route", async () => {
    let menuListener: ((command: "open-about" | "open-help" | "check-for-updates") => void) | undefined;
    const helpOpened = vi.fn();
    window.addEventListener("joko:open-help", helpOpened);
    const checkForUpdates = vi.fn(async () => ({ status: "up-to-date" as const }));
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
        appInfo: { get: vi.fn() },
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn((listener: (command: "open-about" | "open-help" | "check-for-updates") => void) => {
            menuListener = listener;
            return vi.fn();
          })
        },
        checkForUpdates,
        selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const disconnected = controllerWithState(true, DEFAULT_UI_PREFERENCES);

    await act(async () => { root.render(createElement(AppWithController, { controller: disconnected })); });
    await act(async () => {
      menuListener?.("check-for-updates");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(checkForUpdates).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("You're on the latest version.");
    expect(container.textContent).toContain("Nearby Joko nodes");

    await act(async () => {
      menuListener?.("open-about");
      await Promise.resolve();
    });
    expect(disconnected.navigate).toHaveBeenCalledWith({ kind: "settings" });
    expect(window.location.hash).toBe("#/settings/about");

    await act(async () => { menuListener?.("open-help"); await Promise.resolve(); });
    expect(disconnected.navigate).toHaveBeenCalledWith({ kind: "settings" });
    expect(window.location.hash).toBe("#/settings/general?help=1");
    await act(async () => { menuListener?.("open-help"); await Promise.resolve(); });
    expect(helpOpened).toHaveBeenCalledTimes(2);

    await act(async () => { root.unmount(); });
    container.remove();
    window.location.hash = "";
    window.removeEventListener("joko:open-help", helpOpened);
    Reflect.deleteProperty(window, "jokoDesktop");
  });

  it("shows current download feedback and opens native Settings during a background download", async () => {
    let menuListener: ((command: "open-settings" | "check-for-updates") => void) | undefined;
    const status: JokoDesktopUpdateStatus = { status: "downloading", version: "0.1.121", progress: 12,
      transferred: 12, total: 100, bytesPerSecond: 1 };
    const getStatus = vi.fn(async () => status);
    const checkForUpdates = vi.fn(async () => ({ status: "up-to-date" as const }));
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      platform: "darwin",
      capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
      appInfo: { get: vi.fn() },
      applicationMenu: { configure: vi.fn(async () => undefined), onCommand: vi.fn((listener: typeof menuListener) => {
        menuListener = listener;
        return vi.fn();
      }) },
      updates: { getStatus }, checkForUpdates,
      selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
    } as unknown as JokoDesktopApi });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const controller = controllerWithState(true, DEFAULT_UI_PREFERENCES);
    try {
      await act(async () => { root.render(createElement(AppWithController, { controller })); });
      expect(menuListener).toBeDefined();
      await act(async () => {
        menuListener?.("check-for-updates");
        menuListener?.("open-settings");
      });
      expect(getStatus).toHaveBeenCalled();
      expect(checkForUpdates).not.toHaveBeenCalled();
      expect(controller.navigate).toHaveBeenCalledWith({ kind: "settings" });
      expect(container.textContent).toContain("Downloading Joko 0.1.121");
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      window.location.hash = "";
      Reflect.deleteProperty(window, "jokoDesktop");
    }
  });

  it("drops Settings and Check for Updates menu commands while startup update owns interaction", async () => {
    let menuListener: ((command: "new-session" | "open-settings" | "check-for-updates") => void) | undefined;
    const checkForUpdates = vi.fn(async () => ({ status: "up-to-date" as const }));
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
        appInfo: { get: vi.fn() },
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn((listener: typeof menuListener) => {
            menuListener = listener;
            return vi.fn();
          })
        },
        checkForUpdates,
        selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const disconnected = controllerWithState(true, DEFAULT_UI_PREFERENCES);

    await act(async () => { root.render(createElement(AppWithController, { controller: disconnected })); });
    const release = acquireStartupUpdateInteractionBarrier();
    try {
      await act(async () => {
        menuListener?.("new-session");
        menuListener?.("open-settings");
        menuListener?.("check-for-updates");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(disconnected.navigate).not.toHaveBeenCalled();
      expect(checkForUpdates).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("You're on the latest version.");
    } finally {
      release();
    }

    await act(async () => {
      menuListener?.("open-settings");
      menuListener?.("check-for-updates");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(disconnected.navigate).toHaveBeenCalledWith({ kind: "settings" });
    expect(checkForUpdates).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("You're on the latest version.");

    await act(async () => { root.unmount(); });
    container.remove();
    Reflect.deleteProperty(window, "jokoDesktop");
  });

  it("renders native About independently of the Orchestrator connection state", async () => {
    window.location.hash = "#/settings/about";
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
        appInfo: {
          get: vi.fn(async () => ({
            name: "Joko",
            version: "9.8.7",
            platform: "darwin" as const,
            electronVersion: "39.2.7"
          }))
        },
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await import("./components/SettingsPage.js");
    await act(async () => {
      root.render(createElement(AppWithController, {
        controller: controllerWithState(true, DEFAULT_UI_PREFERENCES)
      }));
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("About");
    expect(container.textContent).toContain("9.8.7");
    expect(container.textContent).not.toContain("Nearby Joko nodes");

    await act(async () => { root.unmount(); });
    container.remove();
    window.location.hash = "";
    Reflect.deleteProperty(window, "jokoDesktop");
  });

  it("keeps connected About inside the full settings shell", async () => {
    window.location.hash = "#/settings/about";
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        platform: "darwin",
        capabilities: ["app.info", "appearance.zoom", "application.menu", "inspector.detach", "selection.quote.contextMenu"],
        appInfo: {
          get: vi.fn(async () => ({
            name: "Joko",
            version: "9.8.7",
            platform: "darwin" as const,
            electronVersion: "39.2.7"
          }))
        },
        applicationMenu: {
          configure: vi.fn(async () => undefined),
          onCommand: vi.fn(() => vi.fn())
        },
        selectionContextMenu: { setLocale: vi.fn(async () => undefined), onAddToChat: vi.fn() }
      } as unknown as JokoDesktopApi
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await import("./components/SettingsPage.js");
    await act(async () => {
      root.render(createElement(AppWithController, {
        controller: controllerWithState(true, DEFAULT_UI_PREFERENCES, true, { kind: "settings" })
      }));
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    });

    expect(container.querySelector(".settings-nav")).not.toBeNull();
    expect(container.textContent).toContain("9.8.7");

    await act(async () => { root.unmount(); });
    container.remove();
    window.location.hash = "";
    Reflect.deleteProperty(window, "jokoDesktop");
  });
});

function controllerWithState(
  ready: boolean,
  preferences: ControllerState["preferences"],
  connected = false,
  route: ControllerState["route"] = { kind: "session" }
): AppController {
  return {
    state: {
      ready,
      connectionState: connected ? "connected" : "disconnected",
      profiles: [],
      ...(connected ? { activeProfile: { id: "profile", serverId: "server", name: "Local", origin: "http://127.0.0.1" } } : {}),
      discoveredNodes: [],
      discoveryState: "idle",
      managedOrchestratorStatus: undefined,
      snapshot: connected ? { ...emptySnapshot(), revision: 1n } : emptySnapshot(),
      route,
      navigationRevision: 0,
      preferences,
      systemLocale: "en",
      effectiveLocale: preferences.locale === "system" ? "en" : preferences.locale,
      extensionNotifications: []
    },
    navigate: vi.fn(),
    refreshDiscoveredNodes: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    retryManagedOrchestrator: vi.fn(async () => undefined),
    listSkills: vi.fn<AppController["listSkills"]>(async () => ({ revision: 1n, skills: [] })),
    getTaskHistoryMaintenanceSupport: vi.fn(async () => ({ supported: false })),
    setNavigationOpen: vi.fn(async () => undefined),
    setNavigationLayout: vi.fn(async () => undefined),
    changeWindowZoom: vi.fn(async () => 1)
  } as unknown as AppController;
}
