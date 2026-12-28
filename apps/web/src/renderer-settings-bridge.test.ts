import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PermissionDecisionKind, RendererSettingsSection, rendererSettingsReview, rendererValue, rendererValueWire,
  rendererStateWire, rendererStateFromWire, type RendererSnapshot, type ReplyRendererSettingsRequest } from "@joko/contracts";
import { LocalState, withHomeUsageDashboard } from "./local-state.js";
import { setUsageDashboardCollapsed, usageDashboardCollapsed } from "./usage-dashboard-preferences.js";
import type { InteractionView } from "./model.js";
import { createRendererSettingsHandler, RendererSettingsApprovals } from "./renderer-settings-bridge.js";
import { randomUuid } from "./web-crypto.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const check = () => {};

it("stores Files and dashboard visibility only in preferences, preserving collapse and the other owner", async () => {
  const data = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value) } });
  setUsageDashboardCollapsed("first", true);
  const before = new Map(data);
  const local = await LocalState.open(), other = await LocalState.open();
  const section = "preferences", ownerId = "first";
  expect((await local.readRendererSettings(section, check, ownerId)).value).toMatchObject({
    showIgnoredDirectories: false, homeUsageDashboard: true
  });
  await other.mutatePreferences(current => ({
    ...current, showIgnoredDirectories: true, homeUsageDashboardByOwner: { first: false }
  }));
  expect(data).toEqual(before);
  const initial = await local.readRendererSettings(section, check, ownerId);
  expect(initial.value).toMatchObject({ showIgnoredDirectories: true, homeUsageDashboard: false });
  expect(initial.defaults).toMatchObject({ showIgnoredDirectories: false, homeUsageDashboard: true });
  expect((await other.readRendererSettings(section, check, "second")).value).toMatchObject({ homeUsageDashboard: true });
  expect((await other.readRendererSettings(section, check)).value).not.toHaveProperty("homeUsageDashboard");
  expect(JSON.stringify(initial)).not.toContain(ownerId);
  await other.mutatePreferences(current => ({ ...current, homeUsageDashboardByOwner: { ...current.homeUsageDashboardByOwner, second: false } }));
  await expect(local.commitRendererSettings({ section, ownerId, check, expected: initial }, initial.defaults)).rejects.toThrow("changed");
  const expected = await local.readRendererSettings(section, check, ownerId);
  await local.commitRendererSettings({ section, ownerId, check, expected }, expected.defaults);
  expect(await other.readPreferences()).toMatchObject({
    showIgnoredDirectories: false, homeUsageDashboardByOwner: { first: true, second: false }
  });
  expect(data).toEqual(before);
  expect(usageDashboardCollapsed("first")).toBe(true);
  expect((await other.readRendererSettings(section, check, ownerId)).value).toMatchObject({
    showIgnoredDirectories: false, homeUsageDashboard: true
  });
  expect((await other.readRendererSettings(section, check, "second")).value).toMatchObject({ homeUsageDashboard: false });
  expect(() => withHomeUsageDashboard({}, "__proto__", true)).toThrow();
});

it("rejects stale approvals, an incomplete device choice and a dashboard from a different owner scope", async () => {
  const local = await LocalState.open(), other = await LocalState.open();
  const section = "preferences", ownerId = "dashboard";
  const change = (enabled: boolean) => local.mutatePreferences(current => ({
    ...current, homeUsageDashboardByOwner: withHomeUsageDashboard(current.homeUsageDashboardByOwner, ownerId, enabled)
  }));
  await change(false);
  const stale = await local.readRendererSettings(section, check, ownerId);
  await change(true);
  await change(false);
  await expect(other.commitRendererSettings({ section, ownerId, check, expected: stale }, stale.defaults)).rejects.toThrow("changed");
  const state = await other.readRendererSettings(section, check, ownerId);
  for (const field of ["showIgnoredDirectories", "worktreeModelNaming"] as const) {
    const wire = rendererStateWire(section, state);
    for (const part of [wire.current, wire.defaults]) {
      if (part?.section.case !== "preferences") throw new Error("Missing preferences.");
      delete part.section.value[field];
    }
    expect(() => rendererStateFromWire(section, wire)).toThrow();
  }
  const unpaired = await other.readRendererSettings(section, check);
  await expect(other.commitRendererSettings({ section, ownerId, check, expected: unpaired }, unpaired.defaults)).rejects.toThrow("changed");
  await other.commitRendererSettings({ section, ownerId, check, expected: state }, rendererValue(section, { ...state.value, theme: "light" }));
  expect((await local.readRendererSettings(section, check, ownerId)).value).toMatchObject({ theme: "light", homeUsageDashboard: false });
});

it("defaults worktree naming off, invalidates a reviewed change after a toggle and restores it across windows", async () => {
  const local = await LocalState.open(), other = await LocalState.open();
  const section = "preferences";
  const initial = await local.readRendererSettings(section, check);
  expect(initial.value).toMatchObject({ worktreeModelNaming: false });
  expect(initial.defaults).toMatchObject({ worktreeModelNaming: false });
  const enable = rendererValue(section, { ...initial.value, worktreeModelNaming: true });
  await other.mutatePreferences(current => ({ ...current, worktreeModelNaming: true }));
  await other.mutatePreferences(current => ({ ...current, worktreeModelNaming: false }));
  await expect(local.commitRendererSettings({ section, expected: initial, check }, enable)).rejects.toThrow("changed");
  await local.commitRendererSettings({ section, expected: await local.readRendererSettings(section, check), check }, enable);
  const updated = await other.readRendererSettings(section, check);
  expect(updated.value).toMatchObject({ worktreeModelNaming: true });
  await other.commitRendererSettings({ section, expected: updated, check }, updated.defaults);
  expect((await local.readPreferences())?.worktreeModelNaming).toBe(false);
});

it("updates just the approved window fields and rejects a prior revision after an ordinary change and restore", async () => {
  const local = await LocalState.open();
  const other = await LocalState.open();
  const initial = await local.readRendererSettings("preferences", check);
  expect(initial.revision).toBe("initial");
  const next = rendererValue("preferences", { ...initial.value, theme: "light", sendShortcut: "modifier-enter", followUpBehavior: "steer",
    language: "zh-CN", notifications: false, webLinks: "sidebar", localLinks: "external", streamFade: "off", messageNavigation: false });
  await other.mutatePreferences(current => ({ ...current, personalizationPrompts: { owner: "private instructions" }, chatLayout: "wide" }));
  const committed = await local.commitRendererSettings({ section: "preferences", expected: initial, check }, next);
  expect(committed).toMatchObject({ theme: "light", locale: "zh-CN", sessionNotificationsEnabled: false, messageNavRailEnabled: false,
    composerSendShortcut: "modifier-enter", composerFollowUpBehavior: "steer", webLinkOpenPreference: "sidebar",
    localLinkOpenPreference: "external", streamFadeEnabled: false, chatLayout: "wide", personalizationPrompts: { owner: "private instructions" } });
  const read = await other.readRendererSettings("preferences", check);
  expect(read.value).toEqual(next);
  expect(JSON.stringify(read)).not.toContain("private");
  await other.mutatePreferences(current => ({ ...current, theme: "dark" }));
  await other.mutatePreferences(current => ({ ...current, theme: "light" }));
  await expect(local.commitRendererSettings({ section: "preferences", expected: read, check }, initial.value)).rejects.toThrow("changed");
  expect((await local.readRendererSettings("preferences", check)).value).toEqual(next);
  const recent = await local.readRendererSettings("preferences", check);
  const smart = rendererValue("preferences", { ...recent.value, sendShortcut: "smart" });
  await local.commitRendererSettings({ section: "preferences", expected: recent, check }, smart);
  expect((await other.readRendererSettings("preferences", check)).value).toEqual(smart);
  expect((await other.readPreferences())?.composerSendShortcut).toBe("smart");
});

it("fences an expired review inside the write transaction and preserves layout when resetting appearance", async () => {
  const local = await LocalState.open();
  await local.mutatePreferences(current => ({ ...current, terminalSize: 20, windowZoom: 1.4, chatWidthPercent: 90 }));
  const expected = await local.readRendererSettings("appearance", check);
  const review = { section: "appearance" as const, expected, check };
  let called = 0;
  await expect(local.commitRendererSettings({ ...review, check: () => { if (++called === 3) throw new Error("expired"); } }, expected.defaults))
    .rejects.toThrow("expired");
  expect(await local.readRendererSettings("appearance", check)).toEqual(expected);
  await local.commitRendererSettings(review, expected.defaults);
  const restored = await (await LocalState.open()).readPreferences();
  expect(restored).toMatchObject({ terminalSize: null, windowZoom: 1, chatWidthPercent: 90 });
});

it.each([false, true])("edits only the reviewed device wallpaper, fences a replaced image and keeps the image private on reset (Dock %s)", async dock => {
  const local = await LocalState.open();
  await local.mutatePreferences(current => ({ ...current, uiSize: 16, chatWidthPercent: 90 }));
  const id = "b".repeat(64), customImage = { id, url: `joko-wallpaper://image/${id}.webp`, width: 20, height: 20 };
  let native: JokoDesktopWallpaperSettings = { version: 1, revision: 3, mode: "custom", maskOpacity: 0.2, customImage,
    ...(dock && { appIcon: "night", playlist: { entries: [{ key: id, name: "private-night.png" }],
      current: id, trigger: "manual", order: "random", minutes: 10 } }) };
  const set = vi.fn(async ({ expectedRevision, ...patch }: JokoDesktopWallpaperSettingsChange) => {
    if (expectedRevision !== native.revision) throw new Error("changed");
    native = { ...native, ...patch, revision: expectedRevision + 1,
      ...(patch.mode !== undefined && native.playlist && { playlist: { ...native.playlist, current: null } }) };
    return native;
  });
  const denied = vi.fn();
  const wallpaper = { get: async () => native, set, playlist: denied, import: denied, reset: denied, remove: denied, onChanged: vi.fn() };
  vi.stubGlobal("window", { jokoDesktop: { capabilities: ["appearance.wallpaper", ...(dock ? ["appearance.dockIcon"] : [])], wallpaper } });
  let write: unknown;
  const approvals = new RendererSettingsApprovals();
  const reply = vi.fn(async (request: ReplyRendererSettingsRequest) => request.result);
  const client = {
    claimRendererSettings: async () => ({ sessionId: "task", section: RendererSettingsSection.APPEARANCE, remainingMs: 5_000, write }),
    replyRendererSettings: reply
  } as unknown as Parameters<typeof createRendererSettingsHandler>[0];
  const publish = vi.fn(async () => {});
  const handler = createRendererSettingsHandler(client, { approvals, local, signal: new AbortController().signal, check,
    mutate: (_, apply) => apply(), publish });
  const invoke = async () => {
    reply.mockClear();
    await handler.handle(randomUuid());
    expect(reply).toHaveBeenCalledOnce();
    const result = reply.mock.calls[0]![0].result;
    expect(JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(id);
    return result.case === "state" ? rendererStateFromWire("appearance", result.value) : undefined;
  };
  const prepare = async (before: RendererSnapshot, reset = false) => {
    const requested = reset ? before.defaults : rendererValue("appearance", { ...before.value, wallpaperBlur: 12, wallpaperVisibility: 0, wallpaperMotion: "dynamic",
      ...(dock && { appIcon: "portrait" }) });
    const review = rendererSettingsReview("appearance", before.value, requested, reset, false, before.wallpaperRevision);
    expect(review.summary).not.toContain(id);
    expect(review.summary.includes("stops playback")).toBe(reset && "wallpaperPlaylistActive" in before.value && !!before.value.wallpaperPlaylistActive);
    expect(JSON.stringify(before)).not.toContain("private-night.png");
    expect(JSON.stringify(before)).not.toContain(id);
    expect(review.summary.includes("Dock icon")).toBe("appIcon" in before.value);
    const decision = { kind: "permission" as const, decisionId: String(PermissionDecisionKind.ALLOW_ONCE) };
    const interactionId = "renderer-settings-" + randomUuid();
    write = { interactionId, reset, expected: rendererStateWire("appearance", before), requested: rendererValueWire("appearance", requested) };
    await approvals.resolve({ id: interactionId, sessionId: "task", generation: 1n, kind: "permission", risk: "high", title: review.title,
      message: review.summary, createdAt: Date.now(), fields: [], planSteps: [], options: [{ id: decision.decisionId, label: "Allow once" }],
      permissionSubject: { kind: "customTool", toolId: reset ? "reset_app_settings" : "update_app_settings", displayName: "settings", arguments: [] }
    }, decision, async () => {});
  };
  const before = (await invoke())!;
  expect(before).toMatchObject({ wallpaperRevision: 3, value: { wallpaperId: "custom", wallpaperBlur: null, wallpaperMotion: "static", uiSize: 16 } });
  if (dock) expect(before).toMatchObject({ value: { appIcon: "night", wallpaperPlaylistActive: true }, defaults: { appIcon: "default", wallpaperPlaylistActive: false } });
  else {
    expect(before.value).not.toHaveProperty("appIcon");
    expect(before.value).toHaveProperty("wallpaperPlaylistActive", false);
  }
  await prepare(before);
  native = { ...native, revision: 4 };
  expect(await invoke()).toBeUndefined();
  expect(set).not.toHaveBeenCalled();
  write = undefined;
  const fresh = (await invoke())!;
  await prepare(fresh);
  const changed = (await invoke())!;
  expect(changed).toMatchObject({ revision: fresh.revision, wallpaperRevision: 5, value: { wallpaperBlur: 12, wallpaperVisibility: 0, wallpaperMotion: "dynamic" } });
  expect(await invoke()).toBeUndefined();
  expect(set).toHaveBeenCalledOnce();
  expect(set.mock.calls[0]?.[0]).not.toHaveProperty("mode");
  expect(publish).not.toHaveBeenCalled();
  if (dock) expect(native).toMatchObject({ appIcon: "portrait", playlist: { current: id } });
  await prepare(changed, true);
  const reset = (await invoke())!;
  expect(reset).toMatchObject({ wallpaperRevision: 6, value: changed.defaults });
  expect(native).toMatchObject({ mode: "none", visibility: null, blur: null, motion: "static", customImage });
  if (dock) expect(native).toMatchObject({ appIcon: "default", playlist: { current: null, entries: [{ key: id }] } });
  expect(await local.readPreferences()).toMatchObject({ chatWidthPercent: 90 });
  expect(denied).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledOnce();
  await prepare(reset);
  set.mockImplementationOnce(async () => {
    native = { ...native, revision: 7, blur: 12, visibility: 0 };
    throw new Error("IPC reply lost");
  });
  reply.mockClear();
  await handler.handle(randomUuid());
  expect(reply).not.toHaveBeenCalled();
  expect(native.revision).toBe(7);
  native = { ...native, motion: "dynamic", revision: 8, ...(dock && { appIcon: "mark" }) };
  write = undefined;
  const restored = (await invoke())!;
  for (const field of ["motion", "playlistActive"] as const) {
    const wire = rendererStateWire("appearance", restored);
    for (const part of [wire.current, wire.defaults]) {
      if (part?.section.case !== "appearance" || !part.section.value.wallpaper) throw new Error("Missing wallpaper.");
      delete part.section.value.wallpaper[field];
    }
    expect(() => rendererStateFromWire("appearance", wire)).toThrow();
  }
  await prepare(restored, true);
  expect(await invoke()).toMatchObject({ wallpaperRevision: 9, value: restored.defaults });
  expect(set.mock.calls.at(-1)?.[0]).toMatchObject({ motion: "static" });
  expect(native.motion).toBe("static");
  if (dock) expect(native.appIcon).toBe("default");
  else expect(set.mock.calls.at(-1)?.[0]).not.toHaveProperty("appIcon");
});

function consent(state: RendererSnapshot) {
  const approvals = new RendererSettingsApprovals();
  const proposed = rendererValue("preferences", { ...state.value, theme: "light" });
  const review = rendererSettingsReview("preferences", state.value, proposed, false, true);
  const decision = { kind: "permission" as const, decisionId: String(PermissionDecisionKind.ALLOW_ONCE) };
  const id = "renderer-settings-" + randomUuid();
  const view: InteractionView = { id, sessionId: "task", generation: 1n, kind: "permission", risk: "high", title: review.title,
    message: review.summary, createdAt: Date.now(), fields: [], planSteps: [], options: [{ id: decision.decisionId, label: "Allow once" }],
    permissionSubject: { kind: "customTool", toolId: "update_app_settings", displayName: "update_app_settings", arguments: [] } };
  const take = (session = "task", value = proposed) => approvals.take(id, session, "preferences", state, value, false);
  return { approvals, decision, view, take };
}

it("requires this document's single explicit approval of the exact task, subject, proposal and unexpired operation", async () => {
  const local = await LocalState.open();
  const state = await local.readRendererSettings("preferences", check);
  const { approvals, decision, view, take } = consent(state);
  await expect(take()).rejects.toThrow();
  for (const change of [{ risk: "low" as const }, { title: "Another action" }, { message: "Other proposal" },
    { permissionSubject: { kind: "customTool" as const, toolId: "reset_app_settings", displayName: "reset", arguments: [] } }]) {
    await approvals.resolve({ ...view, ...change }, decision, async () => {});
    await expect(take()).rejects.toThrow();
  }
  await approvals.resolve(view, { ...decision, decisionId: String(PermissionDecisionKind.DENY_ONCE) }, async () => {});
  await expect(take()).rejects.toThrow();
  await expect(approvals.resolve(view, decision, async () => { throw new Error("rejected"); })).rejects.toThrow("rejected");
  await expect(take()).rejects.toThrow();
  await approvals.resolve(view, decision, async () => {});
  await expect(take("other task")).rejects.toThrow();
  await approvals.resolve(view, decision, async () => {});
  await expect(take("task", state.value)).rejects.toThrow();
  await approvals.resolve(view, decision, async () => {});
  await expect(take()).resolves.toBeGreaterThan(performance.now());
  await expect(take()).rejects.toThrow();
  await approvals.resolve(view, decision, async () => {});
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 6_000);
  await expect(take()).rejects.toThrow();
});
