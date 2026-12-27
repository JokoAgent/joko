// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DesktopRemoteDesktopApi } from "@joko/contracts";
import type { AppController } from "./controller.js";
import { useRemoteSettingsNavigation } from "./use-remote-settings-navigation.js";

it("returns a settings receipt only after the requested page is visibly mounted on the controlled local profile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let frame!: FrameRequestCallback;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { frame = fn; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  let send!: (id: string, link?: string) => void;
  const claim = vi.fn(async () => true), finish = vi.fn(async (_id: string, _mounted: boolean) => true);
  const api: NonNullable<DesktopRemoteDesktopApi["settingsNavigation"]> = {
    subscribe(callback) { send = callback; return () => {}; }, claim, finish
  };
  Object.defineProperty(window, "jokoDesktop", { configurable: true, value: { capabilities: [], remoteDesktop: { settingsNavigation: api } } });
  const navigate = vi.fn<AppController["navigate"]>();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const profile = { id: "local", deviceId: "desktop", managedLocal: true, serverId: "node", origin: "https://example.test" };
  const state = { activeProfile: profile, connectionGeneration: 3, connectionState: "connected", ready: true, effectiveLocale: "en" };
  const link = "joko://settings-link/providers?device=node";
  function View({ revision, visible, generation = 3 }: { revision: number; visible?: boolean; generation?: number }) {
    const controller = { state: { ...state, navigationRevision: revision, connectionGeneration: generation,
      route: { kind: revision === 1 ? "session" : "settings" } }, navigate } as unknown as AppController;
    useRemoteSettingsNavigation(controller, true);
    return visible ? <div className="settings-page"><div id="settings-panel-providers" role="tabpanel" /></div> : null;
  }
  try {
    await act(async () => root.render(<View revision={1} />));
    await act(async () => send("other", link + "-other"));
    expect(navigate).not.toHaveBeenCalled();
    expect(finish).toHaveBeenLastCalledWith("other", false);
    await act(async () => send("cancelled", link));
    const prior = navigate.mock.calls[0]![1]!;
    expect(prior.isCurrent?.()).toBe(true);
    await act(async () => send("cancelled"));
    expect(prior.signal?.aborted).toBe(true);
    await act(async () => send("wanted", link));
    expect(navigate).toHaveBeenLastCalledWith({ kind: "settings" }, expect.objectContaining({ exactHash: "#/settings/providers" }));
    expect(finish).not.toHaveBeenCalledWith("wanted", true);
    window.location.hash = "#/settings/providers";
    await act(async () => root.render(<View revision={2} visible />));
    const panel = document.getElementById("settings-panel-providers")!;
    vi.spyOn(panel, "getClientRects").mockReturnValue([new DOMRect(0, 0, 500, 300)] as unknown as DOMRectList);
    await act(async () => frame(1));
    expect(finish).toHaveBeenLastCalledWith("wanted", true);
    await act(async () => send("invisible", link));
    await act(async () => root.render(<View revision={3} />));
    await act(async () => frame(2));
    expect(finish).toHaveBeenLastCalledWith("invisible", false);
    await act(async () => send("retired", link));
    await act(async () => root.render(<View revision={4} visible generation={4} />));
    expect(finish).toHaveBeenLastCalledWith("retired", false);
    expect(finish.mock.calls.filter(call => call[1] === true)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    window.location.hash = "";
    Reflect.deleteProperty(window, "jokoDesktop");
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});
