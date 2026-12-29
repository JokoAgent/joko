// @vitest-environment jsdom

import { act, useMemo, useState, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { AppShortcutId, AppShortcutOverrideValue, AppShortcutOverrides } from "../app-shortcuts.js";
import { AppShortcutsSettings, appShortcutRecordingDecision } from "./AppShortcutsSettings.js";
import { ShortcutHelpDialog } from "./ShortcutHelpDialog.js";
import { currentAppShortcutPlatform } from "../app-shortcuts.js";
import { readVoiceInputPreferences, writeVoiceInputPreferences } from "../voice-input-preferences.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("application shortcut settings", () => {
  it("searches live keycaps, reveals unbound rows on search and yields to existing custom keys", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const mac = currentAppShortcutPlatform() === "darwin";
    const render = (overrides: AppShortcutOverrides) => act(async () => root.render(<ShortcutHelpDialog
      overrides={overrides} t={(id, values) => translate("en", id, values)} onCustomize={vi.fn()} />));
    const slash = { ...combo("Slash", "/"), ctrl: !mac, meta: mac };
    const press = async (target: EventTarget = window) => {
      const event = new KeyboardEvent("keydown", { key: "/", code: "Slash", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const help = () => document.querySelector(".shortcut-help");
    await render({ "new-maker": slash });
    expect(await press()).toBe(false);
    await render({ "shortcut-cheatsheet": null });
    expect(await press()).toBe(false);
    await render({});
    const edit = container.appendChild(document.createElement("div"));
    edit.setAttribute("contenteditable", "true");
    expect(await press(edit)).toBe(false);
    const modal = container.appendChild(document.createElement("div"));
    modal.setAttribute("aria-modal", "true");
    expect(await press()).toBe(false);
    modal.remove();
    expect(await press()).toBe(true);
    const search = required(help()?.querySelector<HTMLInputElement>("input"));
    expect(help()?.querySelector('[data-shortcut-help="toggle-right-sidebar"]')).toBeNull();
    expect(help()?.querySelector('[data-shortcut-help="copy-conversation-markdown"]')).toBeNull();
    expect(help()?.textContent).toContain("Quick-switch sessions 1–9");
    await setSearchValue(search, mac ? "⌘/" : "Ctrl+/");
    expect(help()?.querySelectorAll("[data-shortcut-help]")).toHaveLength(1);
    expect(help()?.textContent).toContain("Show keyboard shortcuts");
    await setSearchValue(search, "copy-conversation-markdown");
    expect(help()?.textContent).toContain("Not set");
    await render({ "copy-conversation-markdown": combo("KeyG", "g") });
    expect(help()?.textContent).not.toContain("Not set");
    expect([...required(help()).querySelectorAll("kbd")].map(node => node.textContent)).toEqual([mac ? "⌃" : "Ctrl", "G"]);
    await setSearchValue(search, "missing-command");
    expect(help()?.querySelector('[role="status"]')?.textContent).toBe("No matching shortcuts.");
    expect(await press(search)).toBe(true);
    expect(help()).toBeNull();
    expect(await press()).toBe(true);
    expect(help()?.querySelector("input")?.value).toBe("");
  });

  it("shows the live task Inspector and focus composer shortcuts in Desktop help and settings", async () => {
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { platform: "win32", capabilities: [] } });
    try {
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      roots.push(root);
      const overrides = { "toggle-right-sidebar": { code: "KeyG", shift: true, ctrl: true, meta: false, alt: false } };
      await act(async () => root.render(<>
        <AppShortcutsSettings controller={{} as AppController} overrides={overrides} t={(id, values) => translate("en", id, values)} />
        <ShortcutHelpDialog overrides={overrides} t={(id, values) => translate("en", id, values)} onCustomize={vi.fn()} />
      </>));
      expect(container.querySelector('[aria-label="Edit shortcut for Toggle task details"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="Edit shortcut for Focus message input"]')).not.toBeNull();
      expect(container.querySelector('[data-shortcut-id="open-task-new-window"]')).toBeNull();
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "Slash", key: "/", ctrlKey: true, cancelable: true })); });
      const row = required(document.querySelector('[data-shortcut-help="toggle-right-sidebar"]'));
      expect(row.textContent).toContain("Toggle task details");
      expect([...row.querySelectorAll("kbd")].map(node => node.textContent)).toEqual(["Ctrl", "Shift", "G"]);
      const composer = required(document.querySelector('[data-shortcut-help="focus-composer"]'));
      expect([...composer.querySelectorAll("kbd")].map(node => node.textContent)).toEqual(["Ctrl", "J"]);
    } finally { Reflect.deleteProperty(window, "jokoDesktop"); }
  });

  it.each([
    { id: "rename-task", label: "Rename task", capability: undefined, other: "open-task-new-window" },
    { id: "open-task-new-window", label: "Open task in new window", capability: "session.windows", other: "copy-session-link" },
    { id: "copy-session-link", label: "Copy task link", capability: "navigation.deepLinks", other: "open-task-new-window" }
  ])("offers $label only on a capable Desktop and lists its unbound command on search", async ({ id, label, capability, other }) => {
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      platform: "win32", capabilities: capability ? [capability] : [], sessionWindows: { open: vi.fn() }
    } });
    try {
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      roots.push(root);
      await act(async () => root.render(<>
        <AppShortcutsSettings controller={{} as AppController} overrides={{}} t={(id, values) => translate("en", id, values)} />
        <ShortcutHelpDialog overrides={{}} t={(id, values) => translate("en", id, values)} onCustomize={vi.fn()} />
      </>));
      expect(container.querySelector(`[aria-label="Edit shortcut for ${label}"]`)).not.toBeNull();
      expect(container.querySelector(`[data-shortcut-id="${other}"]`)).toBeNull();
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "Slash", key: "/", ctrlKey: true, cancelable: true })); });
      const row = () => document.querySelector(`[data-shortcut-help="${id}"]`);
      expect(row()).toBeNull();
      await setSearchValue(required(document.querySelector<HTMLInputElement>(".shortcut-help input")), id);
      expect(row()?.textContent).toContain(label);
      expect(row()?.textContent).toContain("Not set");
    } finally { Reflect.deleteProperty(window, "jokoDesktop"); }
  });

  it("renders accessible editors with tokenized physical <kbd> keycaps while keeping delegated actions hidden", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<AppShortcutsSettings
      controller={{
        setAppShortcutOverride: async () => {},
        resetAppShortcutOverrides: async () => {}
      } as unknown as AppController}
      overrides={{}}
      platform="linux"
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.querySelector("h2")?.textContent).toBe("Keyboard shortcuts");
    expect(container.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
    expect(container.querySelectorAll('[aria-label^="Edit shortcut for "]')).toHaveLength(40);
    expect(container.querySelector('[aria-label="Edit shortcut for Show tasks and commands"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Edit shortcut for Show commands"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Edit shortcut for Show keyboard shortcuts"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Edit shortcut for Open terminal"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Edit shortcut for Copy conversation as Markdown"]')).not.toBeNull();
    expect(container.querySelector('[data-shortcut-id="rename-task"]')).toBeNull();
    expect(container.querySelector('[data-shortcut-id="focus-composer"]')).toBeNull();
    expect(container.textContent).toContain("Focus address bar");
    expect(container.textContent).toContain("Reload page");
    expect(container.textContent).not.toContain("Save file");
    expect(container.textContent).not.toContain("Open settings");

    const newSessionRow = required(container.querySelector<HTMLElement>('[data-shortcut-id="new-maker"]'));
    const keycaps = [...newSessionRow.querySelectorAll("kbd.shortcut-keycap")].map((el) => el.textContent);
    expect(keycaps).toEqual(["Ctrl", "N"]);
  });

  it("models wait, unchanged, validation, conflict, and commit recording outcomes", () => {
    expect(appShortcutRecordingDecision("find-in-page", key({ code: "ControlLeft", key: "Control" }), {}, "win32")).toEqual({ kind: "wait" });
    expect(appShortcutRecordingDecision("find-in-page", key(), {}, "win32")).toEqual({ kind: "unchanged" });
    expect(appShortcutRecordingDecision("find-in-page", key({ code: "KeyQ", key: "q", ctrlKey: false }), {}, "win32")).toEqual({
      kind: "reject",
      issue: { kind: "not-bindable" }
    });
    expect(appShortcutRecordingDecision("find-in-page", key({ shiftKey: true }), {}, "win32")).toEqual({
      kind: "reject",
      issue: { kind: "conflict", conflictingId: "search-in-project" }
    });
    expect(appShortcutRecordingDecision("find-in-page", key({ code: "KeyG", key: "g" }), {}, "win32")).toMatchObject({
      kind: "commit",
      combo: { code: "KeyG", ctrl: true }
    });
    expect(appShortcutRecordingDecision("copy-conversation-markdown", key({ code: "KeyY", key: "y" }), {}, "win32"))
      .toMatchObject({ kind: "commit", combo: { code: "KeyY", ctrl: true } });
    expect(appShortcutRecordingDecision("find-in-page", key({ code: "KeyM", key: "m" }), {}, "win32", {
      code: "KeyM", key: "m", meta: false, ctrl: true, alt: false, shift: false, fn: false
    })).toEqual({ kind: "reject", issue: { kind: "voice-conflict" } });
    expect(appShortcutRecordingDecision("find-in-page", key({ code: "KeyM", key: "m" }), {}, "win32", {
      code: "KeyM", key: "m", meta: false, ctrl: true, alt: false, shift: false, fn: true
    })).toMatchObject({ kind: "commit" });
    expect(appShortcutRecordingDecision("new-maker", key({
      code: "NumpadAdd", key: "+", ctrlKey: false, metaKey: true
    }), {}, "darwin")).toEqual({ kind: "reject", issue: { kind: "menu-inexpressible" } });
  });

  it("reports Away Guard registration conflicts and clears them after a macOS rebind or disable", async () => {
    const configureShortcut = vi.fn(async (_key: string | null) => true).mockResolvedValueOnce(false);
    let changed!: () => void;
    const onChanged = (listener: () => void) => { changed = listener; return vi.fn(); };
    vi.stubGlobal("jokoDesktop", { platform: "darwin", capabilities: [], awayGuard: { configureShortcut, onChanged } });
    try {
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      roots.push(root);
      const render = (overrides: AppShortcutOverrides, platform: "darwin" | "win32" = "darwin") => act(async () =>
        root.render(<AppShortcutsSettings controller={{} as AppController} overrides={overrides}
          platform={platform} t={(name, params) => translate("en", name, params)} />));
      const row = () => container.querySelector('[data-shortcut-id="away-guard"]');
      const error = translate("en", "settings.shortcuts.errors.globalRegistrationFailed");
      await render({});
      expect(configureShortcut).toHaveBeenLastCalledWith("Ctrl+Shift+L");
      expect(row()?.textContent).toContain(error);
      await act(async () => { changed(); });
      expect(row()?.textContent).not.toContain(error);
      configureShortcut.mockResolvedValueOnce(false);
      await act(async () => { changed(); });
      expect(row()?.textContent).toContain(error);
      await render({ "away-guard": { code: "KeyJ", ctrl: true, shift: true, alt: false, meta: false } });
      expect(configureShortcut).toHaveBeenLastCalledWith("Ctrl+Shift+J");
      expect(row()?.textContent).not.toContain(error);
      await render({ "away-guard": null });
      expect(configureShortcut).toHaveBeenLastCalledWith(null);
      await render({}, "win32");
      expect(row()).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("yields the Away Guard default to voice and releases only the recording lease on unmount", async () => {
    const configure = vi.fn(async () => undefined);
    const configureShortcut = vi.fn(async (_key: string | null) => true);
    const original = readVoiceInputPreferences().shortcut;
    const shortcut = { code: "KeyL", ctrl: true, shift: true, alt: false, meta: false, fn: false };
    vi.stubGlobal("jokoDesktop", { platform: "darwin", capabilities: [], applicationMenu: { configure }, awayGuard: { configureShortcut } });
    try {
      writeVoiceInputPreferences({ shortcut });
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      roots.push(root);
      await act(async () => root.render(<AppShortcutsSettings controller={{} as AppController} overrides={{}}
        platform="darwin" t={(name, params) => translate("en", name, params)} />));
      expect(configureShortcut).toHaveBeenCalledExactlyOnceWith(null);
      expect(appShortcutRecordingDecision("away-guard", key({ code: "KeyL", key: "l", shiftKey: true }), {}, "darwin", shortcut))
        .toEqual({ kind: "reject", issue: { kind: "voice-conflict" } });
      await act(async () => { writeVoiceInputPreferences({ shortcut: "disabled" }); });
      expect(configureShortcut).toHaveBeenLastCalledWith("Ctrl+Shift+L");
      await act(async () => required(container.querySelector<HTMLButtonElement>('[aria-label="Edit shortcut for Find in page"]')).click());
      expect(configure).toHaveBeenCalledExactlyOnceWith({ shortcutRecording: true });
      await act(async () => root.render(null));
      expect(configure).toHaveBeenLastCalledWith({ shortcutRecording: false });
      expect(configureShortcut.mock.calls).toEqual([[null], ["Ctrl+Shift+L"]]);
    } finally {
      await act(async () => { writeVoiceInputPreferences({ shortcut: original }); });
      vi.unstubAllGlobals();
    }
  });

  it("keeps native shortcut suspension active across unrelated controller refreshes", async () => {
    const configure = vi.fn(async () => undefined);
    vi.stubGlobal("jokoDesktop", { applicationMenu: { configure } });
    try {
      const save = vi.fn(async () => undefined);
      const controller = { setAppShortcutOverride: save } as unknown as AppController;
      const container = document.body.appendChild(document.createElement("div"));
      const root = createRoot(container);
      roots.push(root);
      const render = (value: AppController) => act(async () => root.render(<AppShortcutsSettings controller={value} overrides={{}} platform="win32" t={(name, params) => translate("en", name, params)} />));
      await render(controller);
      await act(async () => required(container.querySelector<HTMLButtonElement>('[aria-label="Edit shortcut for Find in page"]')).click());
      await render({ ...controller });
      expect(configure.mock.calls).toEqual([[{ shortcutRecording: true }]]);
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", key({ code: "KeyG", key: "g" }))); });
      expect(save).toHaveBeenCalledExactlyOnceWith("find-in-page", expect.objectContaining({ code: "KeyG", ctrl: true }));
      expect(configure).toHaveBeenLastCalledWith({ shortcutRecording: false });
    } finally { vi.unstubAllGlobals(); }
  });

  it("requires two-step confirmation before Reset all and restores keyboard focus after per-item and whole-page defaults", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ShortcutHarness />));

    const resetFind = required(container.querySelector<HTMLButtonElement>('[aria-label="Restore default shortcut for Find in page"]'));
    resetFind.focus();
    await act(async () => resetFind.click());
    expect(container.querySelector('[aria-label="Restore default shortcut for Find in page"]')).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit shortcut for Find in page");

    // Step 1: clicking Restore all defaults opens inline confirmation without resetting yet
    const resetAll = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Restore all defaults");
    await act(async () => required(resetAll).click());
    expect(container.querySelector("[data-shortcut-reset-confirm]")?.textContent).toContain("Restore 1 customized shortcuts to defaults?");
    expect(container.querySelector('[aria-label="Restore default shortcut for Search in project"]')).not.toBeNull();

    // Cancel leaves customized overrides intact
    const cancelBtn = [...container.querySelectorAll<HTMLButtonElement>("[data-shortcut-reset-confirm] button")]
      .find((button) => button.textContent === "Cancel");
    await act(async () => required(cancelBtn).click());
    expect(container.querySelector("[data-shortcut-reset-confirm]")).toBeNull();
    expect(container.querySelector('[aria-label="Restore default shortcut for Search in project"]')).not.toBeNull();

    // Step 2: confirm restores all defaults and moves focus to first editable button
    const reopenResetAll = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Restore all defaults");
    await act(async () => required(reopenResetAll).click());
    const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>("[data-shortcut-reset-confirm] button")]
      .find((button) => button.textContent === "Confirm restore");
    await act(async () => required(confirmBtn).click());
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Restore all defaults")).toBe(false);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit shortcut for New session");
  });

  it("filters by All / Customized / Unset and expands all 1-9 quick-switch slots on range search", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ShortcutHarness />));

    const search = required(container.querySelector<HTMLInputElement>('input[type="search"]'));
    const slots = () => container.querySelectorAll('[id^="settings-shortcut-switch-session-"]');
    expect(slots()).toHaveLength(0);

    // Searching "quick switch" matches the range row; expanding shows all 9 slots (cf. d61ffdefe3)
    await setSearchValue(search, "quick switch");
    expect(container.querySelector("[data-shortcut-quick-switch-range]")).not.toBeNull();
    expect(slots()).toHaveLength(0);
    await act(async () => required(container.querySelector<HTMLButtonElement>(".shortcut-settings__range-toggle")).click());
    expect(slots()).toHaveLength(9);

    // Narrowing to a specific slot shows only that slot
    await setSearchValue(search, "Go to session 3");
    expect(slots()).toHaveLength(1);
    expect(slots()[0]?.id).toBe("settings-shortcut-switch-session-3");

    // Customized & Unset filters
    await setSearchValue(search, "");
    const customizedRadio = required([...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((button) => button.textContent === "Customized"));
    await act(async () => customizedRadio.click());
    expect([...container.querySelectorAll<HTMLElement>(".shortcut-settings__row")].map((row) => row.dataset.shortcutId))
      .toEqual(["find-in-page", "search-in-project"]);

    const unsetRadio = required([...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((button) => button.textContent === "Unset"));
    await act(async () => unsetRadio.click());
    expect([...container.querySelectorAll<HTMLElement>(".shortcut-settings__row")].map((row) => row.dataset.shortcutId))
      .toEqual([
        "search-tasks",
        "toggle-plan-mode",
        "toggle-fast-mode",
        "increase-reasoning-effort",
        "decrease-reasoning-effort",
        "switch-split-pane",
        "open-browser-tab",
        "toggle-task-pin",
        "toggle-task-mute",
        "fork-task",
        "copy-conversation-markdown"
      ]);
    expect(container.querySelector("[data-shortcut-quick-switch-range]")).toBeNull();
  });

  it("only explains unavailable region capture on Wayland, including shortcut search but no binding filters", async () => {
    const rootElement = document.body.appendChild(document.createElement("div"));
    const root = createRoot(rootElement);
    roots.push(root);
    const configure = vi.fn(async () => true);
    const setAppShortcutOverride = vi.fn();
    const controller = { setAppShortcutOverride } as unknown as AppController;
    const render = async (session: "wayland" | "x11" | "browser", lang: "en" | "zh-CN" = "en") => {
      vi.stubGlobal("jokoDesktop", session === "browser" ? undefined : {
        platform: "linux", applicationMenu: { configure: vi.fn(async () => undefined) },
        ...(session === "x11" && { regionCapture: { configure } }),
        globalVoice: { wayland: {
          read: async () => session === "wayland" ? { state: "disabled", hyprland: false } : undefined,
          subscribe: () => () => {}
        } }
      });
      await act(async () => root.render(<AppShortcutsSettings key={session} controller={controller} platform="linux" overrides={{}}
        t={(name, params) => translate(lang, name, params)} />));
    };
    const row = () => rootElement.querySelector('[data-shortcut-id="capture-region"]');
    try {
      await render("wayland");
      expect(row()?.getAttribute("aria-disabled")).toBe("true");
      expect(row()?.textContent).toContain("X11");
      expect(row()?.querySelector("button, kbd, input")).toBeNull();
      const search = required(rootElement.querySelector<HTMLInputElement>("input[type=search]"));
      for (const query of ["Wayland capture", "Xorg", "Not supported", "capture-region"]) {
        await setSearchValue(search, query);
        expect(row()).not.toBeNull();
        expect(rootElement.querySelector(".shortcut-settings__empty")).toBeNull();
      }
      await setSearchValue(search, "other action");
      expect(row()).toBeNull();
      await setSearchValue(search, "");
      for (const label of ["Customized", "Unset", "All"]) {
        const option = required([...rootElement.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
          .find(button => button.textContent === label));
        await act(async () => option.click());
        expect(row() !== null).toBe(label === "All");
      }
      await render("wayland", "zh-CN");
      expect(row()?.textContent).toContain("区域截图");
      expect(row()?.textContent).toContain("Wayland");
      expect(configure).not.toHaveBeenCalled();
      expect(setAppShortcutOverride).not.toHaveBeenCalled();
      await render("x11");
      expect(row()?.hasAttribute("aria-disabled")).toBe(false);
      expect(row()?.textContent).toContain("Capture now");
      expect(configure).toHaveBeenCalledOnce();
      await render("browser");
      expect(row()).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("reports capture-region system registration failures and lists active Partner direct-open shortcuts", async () => {
    const configureCapture = vi.fn(async () => false);
    vi.stubGlobal("jokoDesktop", {
      applicationMenu: { configure: vi.fn(async () => undefined) },
      regionCapture: { configure: configureCapture, start: vi.fn(async () => undefined), onAttachment: () => () => undefined }
    });
    const setOverride = vi.fn(async () => undefined);
    const controller = {
      state: { ready: true, connectionState: "connected", connectionGeneration: 1, snapshot: { generation: 1n }, activeProfile: { id: "p1", serverId: "s1", origin: "http://127.0.0.1:1", deviceId: "d1" } },
      setAppShortcutOverride: setOverride,
      listPartners: vi.fn(async () => ({
        partners: [{ id: "partner-nova", displayName: "Nova", lifecycle: "active" }, { id: "partner-old", displayName: "Old", lifecycle: "archived" }],
        directory: { revision: 1n, activeCount: 1, archivedCount: 1, errorCount: 0, updatedAt: 0, templates: [] }
      }))
    } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    try {
      await act(async () => root.render(<AppShortcutsSettings controller={controller} overrides={{}} platform="win32"
        t={(name, params) => translate("en", name, params)} />));
      await vi.waitFor(() => expect(configureCapture).toHaveBeenCalled());
      await vi.waitFor(() => expect(container.querySelector('[data-shortcut-id="capture-region"] [role="alert"]')?.textContent)
        .toContain("global shortcut"));
      await vi.waitFor(() => expect(container.querySelector('[data-shortcut-id="open-partner:partner-nova"]')).not.toBeNull());
      expect(container.querySelector('[data-shortcut-id="open-partner:partner-old"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function ShortcutHarness(): JSX.Element {
  const [overrides, setOverrides] = useState<AppShortcutOverrides>({
    "find-in-page": combo("KeyG", "g"),
    "search-in-project": combo("KeyH", "h")
  });
  const controller = useMemo(() => ({
    setAppShortcutOverride: async (id: AppShortcutId, value: AppShortcutOverrideValue | undefined): Promise<void> => {
      setOverrides((current) => {
        const next = { ...current };
        if (value === undefined) delete next[id];
        else next[id] = value;
        return next;
      });
    },
    resetAppShortcutOverrides: async (): Promise<void> => setOverrides({})
  } as unknown as AppController), []);
  return <AppShortcutsSettings
    controller={controller}
    overrides={overrides}
    platform="win32"
    t={(key, values) => translate("en", key, values)}
  />;
}

async function setSearchValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function combo(code: string, key: string) {
  return { code, key, meta: false, ctrl: true, alt: false, shift: false } as const;
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected rendered shortcut control.");
  return value;
}

function key(overrides: Partial<Pick<KeyboardEvent,
  "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>> = {}) {
  return {
    code: "KeyF",
    key: "f",
    metaKey: false,
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    ...overrides
  };
}
