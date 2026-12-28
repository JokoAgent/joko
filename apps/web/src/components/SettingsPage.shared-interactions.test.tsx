// @vitest-environment jsdom

import { act, useCallback, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { recordSidebarFailure, sidebarDiagnosticOwner } from "../sidebar-diagnostics.js";
import { translate } from "../i18n.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type LocalePreference, type Theme } from "../model.js";
import { resolveLocalePreference } from "../system-locale.js";
import { writeVoiceInputPreferences } from "../voice-input-preferences.js";
import { createUnavailableDedicatedHardwareSnapshot, type DedicatedHardwareBridge } from "../dedicated-hardware.js";
import {
  AppearanceSettings,
  DEFAULT_DIAGNOSTIC_RETENTION_SECONDS,
  DiagnosticSettings,
  GeneralSettings,
  SettingsPage
} from "./SettingsPage.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  Object.defineProperty(window, "jokoDesktop", {
    configurable: true,
    value: { capabilities: ["notifications.session"], platform: "win32" }
  });
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(window, "jokoDesktop");
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("shared settings interactions", () => {
  it("gives the theme radiogroup one tab stop and activates Arrow/Home/End destinations", async () => {
    const controller = controllerFixture();
    const container = await renderAppearance(controller);
    const group = required(container.querySelector<HTMLDivElement>('[role="radiogroup"][aria-label="Theme"]'));
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    radios[0]!.focus();
    await act(async () => fireKey(radios[0]!, "ArrowRight"));
    expect(document.activeElement).toBe(radios[1]);
    expect(controller.setTheme).toHaveBeenLastCalledWith("light");
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);

    await act(async () => fireKey(radios[1]!, "End"));
    expect(document.activeElement).toBe(radios[2]);
    expect(controller.setTheme).toHaveBeenLastCalledWith("dark");
    await act(async () => fireKey(radios[2]!, "Home"));
    expect(document.activeElement).toBe(radios[0]);
    expect(controller.setTheme).toHaveBeenLastCalledWith("system");
    await act(async () => fireKey(radios[0]!, "ArrowLeft"));
    expect(document.activeElement).toBe(radios[2]);
    expect(controller.setTheme).toHaveBeenLastCalledWith("dark");
  });

  it("keeps theme persistence visibly pending, then reports success or the latest failure", async () => {
    const saved = deferred<void>();
    const failed = deferred<void>();
    const controller = controllerFixture();
    controller.setTheme = vi.fn()
      .mockImplementationOnce(() => saved.promise)
      .mockImplementationOnce(() => failed.promise);
    const onSuccess = vi.fn();
    const container = await renderAppearance(controller, onSuccess);
    const group = required(container.querySelector<HTMLDivElement>('[role="radiogroup"][aria-label="Theme"]'));
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

    await act(async () => radios[1]!.click());
    expect(group.getAttribute("aria-busy")).toBe("true");
    expect(radios.every((radio) => radio.disabled)).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Working");

    await act(async () => saved.resolve());
    expect(group.getAttribute("aria-busy")).toBe("false");
    expect(onSuccess).toHaveBeenCalledWith("Theme saved.");

    await act(async () => radios[2]!.click());
    await act(async () => failed.reject(new Error("disk unavailable")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not save the theme setting.");
  });

  it("restores keyboard focus after the pending theme control is re-enabled", async () => {
    const saved = deferred<void>();
    const controller = controllerFixture();
    controller.setTheme = vi.fn(() => saved.promise);
    const container = await renderAppearance(controller);
    const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

    radios[0]!.focus();
    await act(async () => fireKey(radios[0]!, "ArrowRight"));
    expect(radios.every((radio) => radio.disabled)).toBe(true);
    await act(async () => saved.resolve());

    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]!.tabIndex).toBe(0);
  });

  it("fences language persistence and exposes pending, failure, and success", async () => {
    const failed = deferred<void>();
    const controller = controllerFixture();
    controller.setLocale = vi.fn()
      .mockImplementationOnce(() => failed.promise)
      .mockResolvedValueOnce(undefined);
    const onSuccess = vi.fn();
    const container = await renderAppearance(controller, onSuccess);
    const language = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Language"]'));

    await chooseOption(language, translate("en", "language.zh-CN"));
    expect(language.disabled).toBe(true);
    expect(language.getAttribute("aria-busy")).toBe("true");
    await act(async () => failed.reject(new Error("disk unavailable")));
    expect(language.disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not save the language setting.");

    await chooseOption(language, translate("en", "language.zh-CN"));
    expect(onSuccess).toHaveBeenCalledWith("语言设置已保存。");
    expect(controller.setLocale).toHaveBeenNthCalledWith(2, "zh-CN");
  });

  it("shows System as the durable default while rendering with its effective locale", async () => {
    const base = controllerFixture();
    const controller = {
      ...base,
      state: { ...base.state, systemLocale: "zh-CN" as const, effectiveLocale: "zh-CN" as const }
    } as AppController;
    const container = await renderAppearance(controller);
    const language = required(container.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${translate("zh-CN", "settings.locale")}"]`));

    const select = required(language.parentElement?.querySelector<HTMLSelectElement>("select"));
    expect(select.value).toBe("system");
    expect(Array.from(select.options, (option) => option.value)).toEqual(["system", "en", "zh-CN"]);
    expect(language.textContent).toContain(translate("zh-CN", "settings.system"));
    expect(container.textContent).not.toContain(translate("zh-CN", "settings.defaults.customized"));
  });

  it("single-flights language changes before the disabled state paints", async () => {
    const saved = deferred<void>();
    const controller = controllerFixture();
    controller.setLocale = vi.fn(() => saved.promise);
    const onSuccess = vi.fn();
    const container = await renderAppearance(controller, onSuccess);
    const language = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Language"]'));

    await chooseOptionTwice(language, translate("en", "language.zh-CN"));
    expect(controller.setLocale).toHaveBeenCalledOnce();
    expect(controller.setLocale).toHaveBeenCalledWith("zh-CN");
    expect(language.disabled).toBe(true);
    expect(container.textContent).toContain(translate("zh-CN", "settings.defaults.customized"));

    await act(async () => saved.resolve());
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledWith(translate("zh-CN", "settings.localeSaveSuccess"));
  });

  it("restores the language default with retry-safe controls and returns owned focus", async () => {
    const saved = deferred<void>();
    const controller = controllerFixture(
      DEFAULT_UI_PREFERENCES.composerSendShortcut,
      DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled,
      "zh-CN"
    );
    controller.setLocale = vi.fn(() => saved.promise);
    const onSuccess = vi.fn();
    const container = await renderAppearance(controller, onSuccess);
    const language = required(container.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${translate("zh-CN", "settings.locale")}"]`));
    const languageControls = required(language.parentElement);
    const reset = required(languageControls.querySelector<HTMLButtonElement>(`[aria-label="${translate("zh-CN", "settings.defaults.restore")}"]`));

    reset.focus();
    await act(async () => reset.click());
    expect(controller.setLocale).toHaveBeenCalledWith(DEFAULT_UI_PREFERENCES.locale);
    expect(language.disabled).toBe(true);
    expect(reset.disabled).toBe(true);
    expect(container.textContent).toContain(translate("en", "settings.defaults.customized"));

    await act(async () => saved.resolve());
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(language);
      expect(languageControls.querySelector(`[aria-label="${translate("en", "settings.defaults.restore")}"]`)).toBeNull();
    });
    expect(onSuccess).toHaveBeenCalledWith(translate("en", "settings.defaults.restored"));
  });

  it("keeps a failed language reset retryable and retires feedback from replaced owners", async () => {
    const failed = deferred<void>();
    const stale = deferred<void>();
    const replacement = deferred<void>();
    const first = controllerFixture(
      DEFAULT_UI_PREFERENCES.composerSendShortcut,
      DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled,
      "zh-CN"
    );
    first.setLocale = vi.fn()
      .mockImplementationOnce(() => failed.promise)
      .mockImplementationOnce(() => stale.promise);
    const onSuccess = vi.fn();
    const mounted = await mount(<AppearanceHarness controller={first} onSuccess={onSuccess} />);
    let reset = required(mounted.container.querySelector<HTMLButtonElement>(`[aria-label="${translate("zh-CN", "settings.defaults.restore")}"]`));

    await act(async () => reset.click());
    await act(async () => failed.reject(new Error("disk unavailable")));
    expect(mounted.container.querySelector('[role="alert"]')?.textContent)
      .toContain(translate("zh-CN", "settings.localeSaveFailed"));
    reset = required(mounted.container.querySelector<HTMLButtonElement>(`[aria-label="${translate("zh-CN", "settings.defaults.restore")}"]`));

    await act(async () => reset.click());
    const second = controllerFixture(
      DEFAULT_UI_PREFERENCES.composerSendShortcut,
      DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled,
      "zh-CN"
    );
    second.setLocale = vi.fn(() => replacement.promise);
    await act(async () => mounted.root.render(<AppearanceHarness controller={second} onSuccess={onSuccess} />));
    await act(async () => stale.resolve());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('[role="alert"]')).toBeNull();

    reset = required(mounted.container.querySelector<HTMLButtonElement>(`[aria-label="${translate("zh-CN", "settings.defaults.restore")}"]`));
    await act(async () => reset.click());
    await act(async () => mounted.root.render(<></>));
    await act(async () => replacement.resolve());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("single-flights notification changes and publishes feedback only after the owned request settles", async () => {
    const saved = deferred<void>();
    const failed = deferred<void>();
    const controller = controllerFixture();
    controller.setSessionNotificationsEnabled = vi.fn()
      .mockImplementationOnce(() => saved.promise)
      .mockImplementationOnce(() => failed.promise);
    const onSuccess = vi.fn();
    const container = await renderGeneral(controller, onSuccess);
    const toggle = required(container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Desktop notifications"]'));

    // Two native events can be queued before React paints the disabled state.
    await act(async () => {
      toggle.click();
      toggle.click();
    });
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute("aria-busy")).toBe("true");
    expect(controller.setSessionNotificationsEnabled).toHaveBeenCalledTimes(1);
    expect(controller.setSessionNotificationsEnabled).toHaveBeenCalledWith(false);

    await act(async () => saved.resolve());
    expect(toggle.disabled).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith("Desktop notifications disabled.");

    await act(async () => toggle.click());
    await act(async () => failed.reject(new Error("latest failure")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not save the desktop notification setting.");
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("restores notification defaults with rollback-safe controls and returns owned focus before they disappear", async () => {
    const saved = deferred<void>();
    const controller = controllerFixture(DEFAULT_UI_PREFERENCES.composerSendShortcut, false);
    controller.setSessionNotificationsEnabled = vi.fn(() => saved.promise);
    const onSuccess = vi.fn();
    const container = await renderStatefulGeneral(controller, onSuccess);
    const toggle = required(container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Desktop notifications"]'));
    const reset = required(container.querySelector<HTMLButtonElement>('[aria-label="Restore default"]'));

    reset.focus();
    await act(async () => reset.click());
    expect(controller.setSessionNotificationsEnabled).toHaveBeenCalledWith(true);
    expect(toggle.disabled).toBe(true);
    expect(reset.disabled).toBe(true);
    expect(container.textContent).toContain("Customized");

    await act(async () => saved.resolve());
    expect(document.activeElement).toBe(toggle);
    expect(container.querySelector('[aria-label="Restore default"]')).toBeNull();
    expect(onSuccess).toHaveBeenCalledWith("Restored default settings");
  });

  it("keeps a failed notification reset retryable and retires feedback from a replaced owner", async () => {
    const failed = deferred<void>();
    const stale = deferred<void>();
    const replacement = deferred<void>();
    const first = controllerFixture(DEFAULT_UI_PREFERENCES.composerSendShortcut, false);
    first.setSessionNotificationsEnabled = vi.fn()
      .mockImplementationOnce(() => failed.promise)
      .mockImplementationOnce(() => stale.promise);
    const onSuccess = vi.fn();
    const mounted = await mount(<GeneralHarness controller={first} onSuccess={onSuccess} />);
    let reset = required(mounted.container.querySelector<HTMLButtonElement>('[aria-label="Restore default"]'));

    await act(async () => reset.click());
    await act(async () => failed.reject(new Error("disk unavailable")));
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("Could not save the desktop notification setting.");
    reset = required(mounted.container.querySelector<HTMLButtonElement>('[aria-label="Restore default"]'));

    await act(async () => reset.click());
    const second = controllerFixture(DEFAULT_UI_PREFERENCES.composerSendShortcut, false);
    second.setSessionNotificationsEnabled = vi.fn(() => replacement.promise);
    await act(async () => mounted.root.render(<GeneralHarness controller={second} onSuccess={onSuccess} />));
    await act(async () => stale.resolve());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('[role="alert"]')).toBeNull();

    reset = required(mounted.container.querySelector<HTMLButtonElement>('[aria-label="Restore default"]'));
    await act(async () => reset.click());
    await act(async () => mounted.root.render(<></>));
    await act(async () => replacement.resolve());
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("selects smart sending and explains the multiline shortcut", async () => {
    const controller = controllerFixture();
    const container = await renderStatefulGeneral(controller, vi.fn());
    const shortcut = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Send shortcut"]'));
    await chooseOption(shortcut, "Smart");
    expect(controller.setComposerSendShortcut).toHaveBeenLastCalledWith("smart");
    expect(container.textContent).toContain("For multiple lines, lists or code");
  });

  it("rejects a Composer send shortcut already owned by Voice Input without mutating preferences", async () => {
    writeVoiceInputPreferences({
      shortcut: {
        code: "Enter",
        key: "Enter",
        meta: false,
        ctrl: true,
        alt: false,
        shift: false,
        fn: false
      }
    });
    const controller = controllerFixture();
    const container = await renderGeneral(controller, () => undefined);
    const shortcut = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Send shortcut"]'));

    await chooseOption(shortcut, "Ctrl/Command+Enter sends");

    expect(controller.setComposerSendShortcut).not.toHaveBeenCalled();
    expect(controller.state.preferences.composerSendShortcut).toBe("enter");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Conflicts with the Voice Input shortcut. Change either the Composer send shortcut or the Voice Input shortcut."
    );
  });

  it("single-flights Composer shortcut selection and reset with pending accessibility and one success each", async () => {
    const selection = deferred<void>();
    const reset = deferred<void>();
    const controller = controllerFixture();
    controller.setComposerSendShortcut = vi.fn()
      .mockImplementationOnce(() => selection.promise)
      .mockImplementationOnce(() => reset.promise);
    const onSuccess = vi.fn();
    const container = await renderStatefulGeneral(controller, onSuccess);
    const shortcut = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Send shortcut"]'));

    await chooseOptionTwice(shortcut, "Ctrl/Command+Enter sends");

    expect(controller.setComposerSendShortcut).toHaveBeenCalledTimes(1);
    expect(controller.setComposerSendShortcut).toHaveBeenLastCalledWith("modifier-enter");
    expect(shortcut.disabled).toBe(true);
    expect(shortcut.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Working");
    expect(container.textContent).toContain("Customized");
    const pendingReset = required(container.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));
    expect(pendingReset.disabled).toBe(true);
    expect(pendingReset.getAttribute("aria-busy")).toBe("true");

    await act(async () => selection.resolve());

    expect(shortcut.disabled).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenLastCalledWith("Saved");
    const restore = required(container.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));
    await act(async () => {
      restore.click();
      restore.click();
    });

    expect(controller.setComposerSendShortcut).toHaveBeenCalledTimes(2);
    expect(controller.setComposerSendShortcut).toHaveBeenLastCalledWith(DEFAULT_UI_PREFERENCES.composerSendShortcut);
    expect(shortcut.disabled).toBe(true);
    expect(restore.disabled).toBe(true);
    expect(restore.getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).toContain("Customized");

    await act(async () => reset.resolve());

    expect(onSuccess).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenLastCalledWith("Restored default settings");
    expect(container.textContent).not.toContain("Customized");
    expect(container.querySelector('button[aria-label="Restore default"]')).toBeNull();
  });

  it("shows a localized Composer shortcut failure after the Controller rolls back its authoritative value", async () => {
    const failed = deferred<void>();
    const controller = controllerFixture();
    controller.setComposerSendShortcut = vi.fn(() => failed.promise);
    const onSuccess = vi.fn();
    const container = await renderStatefulGeneral(controller, onSuccess);
    const shortcut = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Send shortcut"]'));

    await chooseOption(shortcut, "Ctrl/Command+Enter sends");
    expect(shortcut.textContent).toContain("Ctrl/Command+Enter sends");
    await act(async () => failed.reject(new Error("storage failed")));

    expect(shortcut.disabled).toBe(false);
    expect(shortcut.textContent).toContain("Enter sends");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The shortcut could not be saved.");
    expect(container.textContent).not.toContain("Customized");
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("validates Restore default against Voice Input before clearing a customized Composer shortcut", async () => {
    writeVoiceInputPreferences({
      shortcut: {
        code: "Enter",
        key: "Enter",
        meta: true,
        ctrl: false,
        alt: false,
        shift: false,
        fn: false
      }
    });
    const controller = controllerFixture("modifier-enter");
    const container = await renderGeneral(controller, () => undefined);
    const restore = required(container.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));

    await act(async () => restore.click());

    expect(controller.setComposerSendShortcut).not.toHaveBeenCalled();
    expect(controller.state.preferences.composerSendShortcut).toBe("modifier-enter");
    expect(container.textContent).toContain("Customized");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Conflicts with the Voice Input shortcut. Change either the Composer send shortcut or the Voice Input shortcut."
    );
  });

  it("retires late Composer shortcut feedback when the Controller owner changes or the page unmounts", async () => {
    const stale = deferred<void>();
    const afterUnmount = deferred<void>();
    const first = controllerFixture();
    first.setComposerSendShortcut = vi.fn(() => stale.promise);
    const second = controllerFixture();
    second.setComposerSendShortcut = vi.fn(() => afterUnmount.promise);
    const onSuccess = vi.fn();
    const mounted = await mount(<GeneralHarness controller={first} onSuccess={onSuccess} />);
    let shortcut = required(mounted.container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Send shortcut"]'));

    await chooseOption(shortcut, "Ctrl/Command+Enter sends");
    await act(async () => mounted.root.render(<GeneralHarness controller={second} onSuccess={onSuccess} />));
    shortcut = required(mounted.container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Send shortcut"]'));
    expect(shortcut.disabled).toBe(false);
    await chooseOption(shortcut, "Ctrl/Command+Enter sends");
    expect(shortcut.disabled).toBe(true);
    await act(async () => stale.reject(new Error("late old owner failure")));
    expect(shortcut.disabled).toBe(true);
    expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
    expect(onSuccess).not.toHaveBeenCalled();

    await act(async () => mounted.root.render(<></>));
    await act(async () => afterUnmount.resolve());
    expect(onSuccess).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
  });

  it("replaces first-level settings locations instead of adding browser history entries", async () => {
    window.history.replaceState({ marker: "settings" }, "", "/#/settings");
    const before = window.history.length;
    const container = await renderSettingsPage(controllerFixture());
    const general = required(container.querySelector<HTMLButtonElement>('#settings-tab-general'));

    await act(async () => general.click());

    expect(window.location.hash).toBe("#/settings/general");
    expect(window.history.length).toBe(before);
    expect(window.history.state).toEqual({ marker: "settings" });
  });

  it("places dedicated hardware before gamepad and explicitly marks it unavailable without the Desktop capability", async () => {
    window.history.replaceState(null, "", "/#/settings/shortcuts");
    const container = await renderSettingsPage(controllerFixture());
    const hardware = required(container.querySelector<HTMLElement>(".dedicated-hardware-settings"));
    const gamepad = required(container.querySelector<HTMLElement>(".gamepad-settings"));

    expect(hardware.textContent).toContain("Dedicated hardware is available in Joko Desktop.");
    expect(hardware.compareDocumentPosition(gamepad) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it("uses the dedicated hardware bridge only when its Desktop capability is advertised", async () => {
    const snapshot = createUnavailableDedicatedHardwareSnapshot();
    const bridge: DedicatedHardwareBridge = {
      getDedicatedHardwareState: vi.fn(async () => snapshot),
      setDedicatedHardwareSettings: vi.fn(async () => undefined),
      resetDedicatedHardwareSettings: vi.fn(async () => undefined),
      probeDedicatedHardware: vi.fn(async () => snapshot),
      recoverDedicatedHardwareKeymap: vi.fn(async () => snapshot),
      setDedicatedHardwarePreview: vi.fn(async () => undefined),
      publishDedicatedHardwareTasks: vi.fn(async () => undefined),
      acknowledgeDedicatedHardwareTaskFocus: vi.fn(async () => false),
      openDedicatedHardwareInputSettings: vi.fn(async () => true)
    };
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: { capabilities: ["hardware.dedicatedInput"], platform: "win32", dedicatedHardware: bridge }
    });
    window.history.replaceState(null, "", "/#/settings/shortcuts");
    const container = await renderSettingsPage(controllerFixture());

    await vi.waitFor(() => expect(bridge.getDedicatedHardwareState).toHaveBeenCalled());
    expect(container.textContent).not.toContain("Dedicated hardware is available in Joko Desktop.");
    expect(container.textContent).toContain("The skill catalog is not available in this settings view.");
  });

  it("restores chat layout and width defaults from AppearanceSettings", async () => {
    const setChatLayout = vi.fn(async () => undefined);
    const base = controllerFixture();
    const controller = {
      ...base,
      state: {
        ...base.state,
        preferences: { ...base.state.preferences, chatLayout: "wide" as const, chatWidthPercent: 90 }
      },
      setChatLayout
    } as unknown as AppController;
    const onSuccess = vi.fn();
    const container = await renderAppearance(controller, onSuccess);
    const select = required(container.querySelector<HTMLSelectElement>('select[aria-label="Conversation layout"]'));
    const resetBtn = required(select.closest(".setting-row")?.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));

    await act(async () => resetBtn.click());
    expect(setChatLayout).toHaveBeenCalledWith(DEFAULT_UI_PREFERENCES.chatLayout, DEFAULT_UI_PREFERENCES.chatWidthPercent);
    expect(onSuccess).toHaveBeenCalledWith("Restored default settings");
  });

  it("exposes pending, failure, and restore-default controls for composerFollowUpBehavior", async () => {
    const failed = deferred<void>();
    const base = controllerFixture();
    const setComposerFollowUpBehavior = vi.fn()
      .mockImplementationOnce(() => failed.promise)
      .mockResolvedValueOnce(undefined);
    const controller = {
      ...base,
      state: {
        ...base.state,
        preferences: { ...base.state.preferences, composerFollowUpBehavior: "steer" as const }
      },
      setComposerFollowUpBehavior
    } as unknown as AppController;
    const onSuccess = vi.fn();
    const container = await renderGeneral(controller, onSuccess);
    const followUpSelect = required(container.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Messages sent during a run"]'));
    const resetBtn = required(followUpSelect.closest(".setting-row")?.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));

    await act(async () => resetBtn.click());
    expect(followUpSelect.disabled).toBe(true);
    expect(followUpSelect.getAttribute("aria-busy")).toBe("true");
    await act(async () => failed.reject(new Error("save failed")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not save the follow-up behavior.");

    const retryResetBtn = required(followUpSelect.closest(".setting-row")?.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));
    await act(async () => retryResetBtn.click());
    expect(setComposerFollowUpBehavior).toHaveBeenLastCalledWith(DEFAULT_UI_PREFERENCES.composerFollowUpBehavior);
    expect(onSuccess).toHaveBeenCalledWith("Restored default settings");
  });

  it("keeps local sidebar diagnostics scoped to a paired device even when storage is disabled", async () => {
    const profile = { id: "original", deviceId: "device", serverId: "node", origin: "https://local.test", name: "Private node" };
    const owner = sidebarDiagnosticOwner(profile);
    const peer = sidebarDiagnosticOwner({ ...profile, deviceId: "replacement" });
    expect(owner).not.toBe(peer);
    recordSidebarFailure(peer, "Sidebar", new RangeError("unrelated"));
    const base = controllerFixture();
    const controller = { ...base, state: { ...base.state, activeProfile: profile } };
    const container = await render(<DiagnosticSettings controller={controller} snapshot={emptySnapshot()} showHeading={false}
      runAction={vi.fn()} t={(key, values) => translate("en", key, values)} />);
    expect(container.textContent).not.toContain("SIDEBAR_RENDER_FAILED");
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disabled"); });
    try {
      await act(async () => {
        recordSidebarFailure(owner, "SidebarRail", new TypeError("private path"));
        recordSidebarFailure(owner, "SidebarRail", new TypeError("private content"));
        recordSidebarFailure(owner, "SidebarTaskList", new Proxy({}, { getPrototypeOf() { throw new Error("sensitive"); } }));
      });
      expect(container.textContent).toContain("SidebarRail · TypeError × 1");
      expect(container.textContent).toContain("SidebarTaskList · Unknown × 1");
      expect(container.textContent).not.toMatch(/RangeError|private|sensitive|No active diagnostics/u);
    } finally { storage.mockRestore(); }
    const dismiss = [...container.querySelectorAll("button")].find(button => button.textContent === "Dismiss");
    await act(async () => required(dismiss ?? null).click());
    expect(container.textContent).not.toContain("SIDEBAR_RENDER_FAILED");
    expect(JSON.parse(sessionStorage.getItem("joko.sidebarDiagnostics.v1") ?? "[]")).toEqual([
      { owner: peer, component: "Sidebar", kind: "RangeError", at: expect.any(Number), count: 1 }
    ]);
  });

  it("commits DiagnosticSettings retentionSeconds on blur, rolls back rejected values, and restores the 7-day default", async () => {
    const updateDiagnostics = vi.fn()
      .mockRejectedValueOnce(new Error("rejected retention"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    const controller = {
      ...controllerFixture(),
      updateDiagnostics,
      downloadArtifact: vi.fn(),
      createDiagnosticsBundle: vi.fn()
    } as unknown as AppController;
    const baseSnapshot = emptySnapshot();
    const customSnapshot = {
      ...baseSnapshot,
      settings: {
        ...baseSnapshot.settings,
        diagnostics: { ...baseSnapshot.settings.diagnostics, retentionSeconds: 86_400 }
      }
    };
    const actions: string[] = [];
    const pending: Promise<void>[] = [];
    const container = await render(<DiagnosticSettings
      controller={controller}
      snapshot={customSnapshot}
      runAction={(key, action) => {
        actions.push(key);
        pending.push(action().catch(() => undefined));
      }}
      t={(key, values) => translate("en", key, values)}
    />);
    const input = required(container.querySelector<HTMLInputElement>('input[type="number"][aria-label="Retention"]'));
    expect(input.value).toBe("86400");

    // Typing alone does not dispatch updateDiagnostics until blur.
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "3600");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(updateDiagnostics).not.toHaveBeenCalled();

    // First blur rejects -> rolls back to authoritative 86400.
    await act(async () => { input.blur(); });
    await act(async () => Promise.all(pending.splice(0)));
    expect(updateDiagnostics).toHaveBeenCalledWith({ retentionSeconds: 3600 });
    expect(input.value).toBe("86400");

    // Invalid empty draft rolls back on blur without calling updateDiagnostics.
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.blur(); });
    expect(updateDiagnostics).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("86400");

    // Restore default commits DEFAULT_DIAGNOSTIC_RETENTION_SECONDS (604800).
    const resetBtn = required(input.closest(".setting-row")?.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]'));
    await act(async () => resetBtn.click());
    await act(async () => Promise.all(pending.splice(0)));
    expect(updateDiagnostics).toHaveBeenLastCalledWith({ retentionSeconds: DEFAULT_DIAGNOSTIC_RETENTION_SECONDS });
    expect(actions.at(-1)).toBe("diagnostics-retention:reset");
  });
});

function AppearanceHarness({ controller, onSuccess }: {
  readonly controller: AppController;
  readonly onSuccess: (message: string) => void;
}): JSX.Element {
  const [theme, setTheme] = useState<Theme>("system");
  const [localePreference, setLocalePreference] = useState<LocalePreference>(controller.state.preferences.locale);
  const locale = resolveLocalePreference(localePreference, controller.state.systemLocale);
  const localeRef = useRef(localePreference);
  const localeSourceRef = useRef(controller);
  localeRef.current = localePreference;
  localeSourceRef.current = controller;
  useEffect(() => {
    localeRef.current = controller.state.preferences.locale;
    setLocalePreference(controller.state.preferences.locale);
  }, [controller]);
  const controllerSetLocale = controller.setLocale;
  const setWrappedLocale = useCallback(async (next: LocalePreference) => {
    const previous = localeRef.current;
    localeRef.current = next;
    setLocalePreference(next);
    try {
      await controllerSetLocale(next);
    } catch (error) {
      if (localeSourceRef.current === controller) {
        localeRef.current = previous;
        setLocalePreference(previous);
      }
      throw error;
    }
  }, [controller, controllerSetLocale]);
  const wrapped = {
    ...controller,
    state: {
      ...controller.state,
      preferences: { ...controller.state.preferences, theme, locale: localePreference },
      effectiveLocale: locale
    },
    setTheme: async (next: Theme) => {
      const previous = theme;
      setTheme(next);
      try {
        await controller.setTheme(next);
      } catch (error) {
        setTheme(previous);
        throw error;
      }
    },
    setLocale: setWrappedLocale
  } as AppController;
  return <AppearanceSettings
    controller={wrapped}
    locale={locale}
    theme={theme}
    onSuccess={onSuccess}
    onOpenPi={() => undefined}
    t={(key, values) => translate(locale, key, values)}
  />;
}

function GeneralHarness({ controller, onSuccess }: {
  readonly controller: AppController;
  readonly onSuccess: (message: string) => void;
}): JSX.Element {
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    controller.state.preferences.sessionNotificationsEnabled
  );
  const notificationsRef = useRef(notificationsEnabled);
  const [shortcut, setShortcut] = useState(controller.state.preferences.composerSendShortcut);
  const shortcutRef = useRef(shortcut);
  const sourceRef = useRef(controller);
  sourceRef.current = controller;
  notificationsRef.current = notificationsEnabled;
  shortcutRef.current = shortcut;
  useEffect(() => {
    notificationsRef.current = controller.state.preferences.sessionNotificationsEnabled;
    setNotificationsEnabled(controller.state.preferences.sessionNotificationsEnabled);
    shortcutRef.current = controller.state.preferences.composerSendShortcut;
    setShortcut(controller.state.preferences.composerSendShortcut);
  }, [controller]);
  const setSessionNotificationsEnabled = useCallback(async (next: boolean): Promise<void> => {
    const previous = notificationsRef.current;
    notificationsRef.current = next;
    setNotificationsEnabled(next);
    try {
      await controller.setSessionNotificationsEnabled(next);
    } catch (error) {
      if (sourceRef.current === controller) {
        notificationsRef.current = previous;
        setNotificationsEnabled(previous);
      }
      throw error;
    }
  }, [controller]);
  const setComposerSendShortcut = useCallback(async (next: "enter" | "smart" | "modifier-enter"): Promise<void> => {
    const previous = shortcutRef.current;
    shortcutRef.current = next;
    setShortcut(next);
    try {
      await controller.setComposerSendShortcut(next);
    } catch (error) {
      if (sourceRef.current === controller) {
        shortcutRef.current = previous;
        setShortcut(previous);
      }
      throw error;
    }
  }, [controller]);
  const wrapped = {
    ...controller,
    state: {
      ...controller.state,
      preferences: {
        ...controller.state.preferences,
        sessionNotificationsEnabled: notificationsEnabled,
        composerSendShortcut: shortcut
      }
    },
    setSessionNotificationsEnabled,
    setComposerSendShortcut
  } as AppController;
  return <GeneralSettings
    controller={wrapped}
    snapshot={emptySnapshot()}
    runAction={(_key, action) => { void action(); }}
    onSuccess={onSuccess}
    t={(key, values) => translate("en", key, values)}
  />;
}

function controllerFixture(
  composerSendShortcut: "enter" | "smart" | "modifier-enter" = DEFAULT_UI_PREFERENCES.composerSendShortcut,
  sessionNotificationsEnabled = DEFAULT_UI_PREFERENCES.sessionNotificationsEnabled,
  locale: LocalePreference = DEFAULT_UI_PREFERENCES.locale
): AppController {
  return {
    state: {
      preferences: { ...DEFAULT_UI_PREFERENCES, composerSendShortcut, sessionNotificationsEnabled, locale },
      systemLocale: "en",
      effectiveLocale: resolveLocalePreference(locale, "en"),
      profiles: [],
      automaticConnectionAvailable: false
    },
    setTheme: vi.fn(async () => undefined),
    setLocale: vi.fn(async () => undefined),
    setSessionNotificationsEnabled: vi.fn(async () => undefined),
    setComposerSendShortcut: vi.fn(async () => undefined),
    resetLayoutPreferences: vi.fn(async () => undefined),
    navigate: vi.fn()
  } as unknown as AppController;
}

async function renderAppearance(
  controller: AppController,
  onSuccess: (message: string) => void = () => undefined
): Promise<HTMLDivElement> {
  return render(<AppearanceHarness controller={controller} onSuccess={onSuccess} />);
}

async function renderGeneral(
  controller: AppController,
  onSuccess: (message: string) => void
): Promise<HTMLDivElement> {
  return render(<GeneralSettings
    controller={controller}
    snapshot={emptySnapshot()}
    runAction={(_key, action) => { void action(); }}
    onSuccess={onSuccess}
    t={(key, values) => translate("en", key, values)}
  />);
}

async function renderStatefulGeneral(
  controller: AppController,
  onSuccess: (message: string) => void
): Promise<HTMLDivElement> {
  return render(<GeneralHarness controller={controller} onSuccess={onSuccess} />);
}

async function renderSettingsPage(controller: AppController): Promise<HTMLDivElement> {
  return render(<SettingsPage
    controller={controller}
    snapshot={emptySnapshot()}
    locale="en"
    runAction={(_key, action) => { void action(); }}
    t={(key, values) => translate("en", key, values)}
  />);
}

async function render(element: JSX.Element): Promise<HTMLDivElement> {
  return (await mount(element)).container;
}

async function mount(element: JSX.Element): Promise<{ readonly container: HTMLDivElement; readonly root: Root }> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  return { container, root };
}

async function chooseOption(trigger: HTMLButtonElement, label: string): Promise<void> {
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((candidate) => candidate.textContent?.trim() === label);
  await act(async () => required(option).click());
}

async function chooseOptionTwice(trigger: HTMLButtonElement, label: string): Promise<void> {
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((candidate) => candidate.textContent?.trim() === label);
  await act(async () => {
    required(option).click();
    required(option).click();
  });
}

function fireKey(target: HTMLElement, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value?: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve: (value?: T) => resolve(value as T), reject };
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected rendered element");
  return value;
}
