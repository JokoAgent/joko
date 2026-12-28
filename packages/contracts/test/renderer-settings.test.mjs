import assert from "node:assert/strict";
import { test } from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { RendererSettingsService, RendererSettingsSection, RendererSettingsStateSchema, RendererSettingsValueSchema,
  rendererSectionName, rendererSectionWire, rendererSettingsReview, rendererStateFromWire, rendererStateWire,
  rendererValue, rendererValueFromWire, SetupRendererPreferencesSchema, encodeRendererPreferences, decodeRendererPreferences } from "../dist/index.js";

test("setup transfer carries the selected smart, enter or modified send shortcut", () => {
  for (const [composerSendShortcut, number] of [["enter", 1], ["modifier-enter", 2], ["smart", 3]]) {
    const settings = create(SetupRendererPreferencesSchema, { clientStoreId: "ac0050a9-403d-4caf-9a21-1d3eb0254a8d",
      ownerDeviceId: "desktop", ...encodeRendererPreferences({ composerSendShortcut }) });
    const parsed = fromBinary(SetupRendererPreferencesSchema, toBinary(SetupRendererPreferencesSchema, settings));
    assert.equal(parsed.composerSendShortcut, number);
    assert.deepEqual(decodeRendererPreferences(parsed), { composerSendShortcut });
    assert.throws(() => decodeRendererPreferences({ ...parsed, composerSendShortcut: 999 }));
  }
});

test("native wallpaper fields stay together and retain explicit zero separately from theme inheritance", () => {
  const defaults = { uiSize: 14, codeSize: 12, windowZoom: 1, uiFamily: "", codeFamily: "Mono", terminalFamily: "", terminalSize: null,
    wallpaperId: "none", wallpaperVisibility: null, wallpaperBlur: null, wallpaperOverlay: 0.2,
    wallpaperMotion: "static", wallpaperPlaylistActive: false };
  const value = { ...defaults, wallpaperId: "custom", wallpaperVisibility: 0, wallpaperOverlay: 1, wallpaperBlur: 0 };
  const state = { revision: "initial", wallpaperRevision: 17, value, defaults };
  const wire = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire("appearance", state)));
  assert.deepEqual(rendererStateFromWire("appearance", wire), state);
  const video = { ...state, value: { ...value, wallpaperMotion: "dynamic" } };
  const mp4 = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire("appearance", video)));
  assert.deepEqual(rendererStateFromWire("appearance", mp4), video);
  const mac = { ...video, defaults: { ...video.defaults, appIcon: "default" }, value: { ...video.value, appIcon: "portrait" } };
  const dock = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire("appearance", mac)));
  assert.deepEqual(rendererStateFromWire("appearance", dock), mac);
  const playing = { ...mac, value: { ...mac.value, wallpaperId: "aurora", wallpaperPlaylistActive: true } };
  const playlist = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire("appearance", playing)));
  assert.deepEqual(rendererStateFromWire("appearance", playlist), playing);
  assert.throws(() => rendererValue("appearance", { ...value, wallpaperId: "aurora", wallpaperPlaylistActive: undefined }));
  assert.throws(() => rendererValue("appearance", { ...playing.value, wallpaperPlaylistActive: null }));
  assert.throws(() => rendererValue("appearance", { ...playing.value, wallpaperId: "other" }));
  assert.throws(() => rendererStateFromWire("appearance", { ...dock, defaults: mp4.defaults }));
  assert.throws(() => rendererValue("appearance", { ...value, appIcon: "file:///icon" }));
  assert.throws(() => rendererValue("appearance", { ...value, appIcon: null }));
  for (const field of ["motion", "playlistActive"]) {
    const incomplete = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, mp4));
    for (const part of [incomplete.current, incomplete.defaults]) delete part.section.value.wallpaper[field];
    assert.throws(() => rendererStateFromWire("appearance", incomplete));
  }
  assert.throws(() => rendererValue("appearance", { ...value, wallpaperMotion: "auto" }));
  for (const wallpaperRevision of [undefined, 0n, 2n ** 54n]) {
    assert.throws(() => rendererStateFromWire("appearance", { ...wire, wallpaperRevision }));
  }
  for (const item of [{ wallpaperId: "file:///private" }, { wallpaperId: undefined }, { wallpaperOverlay: 0.33 },
    { wallpaperBlur: -1 }, { wallpaperBlur: 2.5 }, { wallpaperVisibility: 0.005 }, { wallpaperVisibility: 1.01 }]) {
    assert.throws(() => rendererValue("appearance", { ...value, ...item }));
  }
});

test("renderer settings carry selected application fields, present false and an inherited terminal size across the wire", () => {
  const appearance = { uiSize: 14, codeSize: 12, windowZoom: 1.1, uiFamily: "", codeFamily: "Mono", terminalFamily: "", terminalSize: null };
  const preferences = { theme: "system", language: "zh-CN", notifications: false, sendShortcut: "enter", followUpBehavior: "steer",
    webLinks: "sidebar", localLinks: "external", streamFade: "off", messageNavigation: false,
    showIgnoredDirectories: false, worktreeModelNaming: false };
  for (const extra of [{}, { showIgnoredDirectories: true, homeUsageDashboard: false, worktreeModelNaming: true }]) {
    const state = { revision: "initial", value: { ...preferences, ...extra }, defaults: { ...preferences, ...extra } };
    const wire = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire("preferences", state)));
    assert.deepEqual(rendererStateFromWire("preferences", wire), state);
    for (const field of ["showIgnoredDirectories", "worktreeModelNaming"]) {
      const incomplete = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, wire));
      delete incomplete.defaults.section.value[field];
      assert.throws(() => rendererStateFromWire("preferences", incomplete));
      delete incomplete.current.section.value[field];
      assert.throws(() => rendererStateFromWire("preferences", incomplete));
    }
  }
  assert.throws(() => rendererValue("preferences", { ...preferences, homeUsageDashboard: undefined }));
  assert.throws(() => rendererValue("preferences", { ...preferences, homeUsageDashboard: "false" }));
  for (const [section, value] of Object.entries({ preferences, appearance })) {
    const state = { revision: "initial", value, defaults: value };
    const wire = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire(section, state)));
    assert.deepEqual(rendererStateFromWire(section, wire), state);
    assert.equal(rendererSectionName(rendererSectionWire(section)), section);
    assert.throws(() => rendererStateFromWire(section, { ...wire, revision: "owner" }));
    assert.throws(() => rendererValue(section, { ...value, personalInstructions: "private" }));
    assert.deepEqual(rendererSettingsReview(section, value, value, false, false),
      rendererSettingsReview(section, Object.fromEntries(Object.entries(value).reverse()), value, false, false));
  }
  for (const item of [{ uiSize: 25 }, { terminalSize: 9 }, { uiFamily: "url(example)" }, { codeFamily: "local\nfont" },
    { terminalFamily: "C:\\private" }, { windowZoom: 1.15 }]) assert.throws(() => rendererValue("appearance", { ...appearance, ...item }));
  assert.throws(() => rendererSectionName(RendererSettingsSection.UNSPECIFIED));
  assert.throws(() => rendererValueFromWire("preferences", create(RendererSettingsValueSchema, {
    section: { case: "preferences", value: { ...preferences, notifications: undefined } }
  })));
  assert.deepEqual(RendererSettingsService.methods.map(method => [method.name, method.methodKind]), [
    ["WatchRendererSettings", "server_streaming"], ["ClaimRendererSettings", "unary"], ["ReplyRendererSettings", "unary"]
  ]);
});
