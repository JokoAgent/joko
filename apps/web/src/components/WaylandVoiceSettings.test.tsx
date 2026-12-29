// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import { buildSettingsSearchDocuments, searchSettings } from "./settings-search.js";
import { useWaylandVoice, WaylandVoiceSettings } from "./WaylandVoiceSettings.js";

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "jokoDesktop");
});

const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
function Panel() {
  const status = useWaylandVoice();
  return <WaylandVoiceSettings t={t} status={status} />;
}

it("does not advertise a portal outside Wayland and makes both real settings destinations searchable", () => {
  const context = { visibleSections: ["voice", "shortcuts"] as const, desktopCapabilities: [] };
  expect(searchSettings(buildSettingsSearchDocuments(t, context), "Wayland")).toEqual([]);
  const hits = searchSettings(buildSettingsSearchDocuments(t, { ...context, waylandVoiceAvailable: true }), "Wayland");
  expect(hits.map(hit => hit.entry.section).sort()).toEqual(["shortcuts", "voice"]);
});

it("shows only the live portal receipt, opens settings on a click and preserves a binding on cancellation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let notify!: (status: JokoWaylandVoiceStatus) => void;
  let finish!: (status: JokoWaylandVoiceStatus) => void;
  const initial = new Promise<JokoWaylandVoiceStatus>(resolve => { finish = resolve; });
  const unsubscribe = vi.fn();
  const configure = vi.fn(async () => "cancelled");
  const wayland = { read: () => initial, configure,
    subscribe(listener: typeof notify) { notify = listener; return unsubscribe; } };
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { globalVoice: { wayland } } });
  const holder = document.createElement("div");
  const root = createRoot(holder);
  try {
    await act(async () => root.render(<Panel />));
    expect(holder.textContent).toBe("");
    await act(async () => notify({ state: "bound", hyprland: true }));
    await act(async () => finish({ state: "unavailable", hyprland: true }));
    expect(holder.textContent).toContain("joko:voice-input");
    expect(holder.textContent).toContain("Registered with the desktop");
    expect(configure).not.toHaveBeenCalled();
    await act(async () => holder.querySelector("button")!.click());
    expect(configure).toHaveBeenCalledTimes(1);
    expect(holder.textContent).toContain("cancelled");
    await act(async () => notify({ state: "bound", hyprland: false, trigger: "Super+V" }));
    expect(holder.querySelector("kbd")?.textContent).toBe("Meta + V");
    expect(holder.textContent).not.toContain("joko:voice-input");
    for (const [trigger, shown] of [
      ["Press <Shift><Primary>space", "Ctrl + Shift + Space"],
      ["mod4+Mod1+control+KP_Enter", "Ctrl + Alt + Meta + Enter"],
      ["<ctrl><Primary>bracketleft", "Ctrl + ["],
      ["shift+prior", "Shift + PageUp"],
      ["F24", "F24"], ["press left", "←"], ["mod4++", "mod4++"],
      ["Raw binding", "Raw binding"], ["<Other>space", "<Other>space"]
    ] as const) {
      await act(async () => notify({ state: "bound", hyprland: false, trigger }));
      expect(holder.querySelector("kbd")?.textContent).toBe(shown);
    }
    expect(configure).toHaveBeenCalledTimes(1);
    await act(async () => notify({ state: "identity", hyprland: false }));
    expect(holder.querySelector("kbd")).toBeNull();
    expect(holder.textContent).toContain("installed desktop entry");
  } finally { await act(async () => root.unmount()); }
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
