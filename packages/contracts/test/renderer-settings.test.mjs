import assert from "node:assert/strict";
import { test } from "node:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { RendererSettingsService, RendererSettingsSection, RendererSettingsStateSchema, RendererSettingsValueSchema,
  rendererSectionName, rendererSectionWire, rendererSettingsReview, rendererStateFromWire, rendererStateWire,
  rendererValue, rendererValueFromWire, SetupRendererPreferencesSchema, encodeRendererPreferences, decodeRendererPreferences } from "../dist/index.js";

test("smart sending survives setup migration without renumbering either previous binding", () => {
  for (const [composerSendShortcut, number] of [["enter", 1], ["modifier-enter", 2], ["smart", 3]]) {
    const settings = create(SetupRendererPreferencesSchema, { clientStoreId: "ac0050a9-403d-4caf-9a21-1d3eb0254a8d",
      ownerDeviceId: "desktop", ...encodeRendererPreferences({ composerSendShortcut }) });
    const parsed = fromBinary(SetupRendererPreferencesSchema, toBinary(SetupRendererPreferencesSchema, settings));
    assert.equal(parsed.composerSendShortcut, number);
    assert.deepEqual(decodeRendererPreferences(parsed), { composerSendShortcut });
    assert.throws(() => decodeRendererPreferences({ ...parsed, composerSendShortcut: 999 }));
  }
});

test("renderer settings carry selected application fields, present false and an inherited terminal size across the wire", () => {
  const appearance = { uiSize: 14, codeSize: 12, windowZoom: 1.1, uiFamily: "", codeFamily: "Mono", terminalFamily: "", terminalSize: null };
  const preferences = { theme: "system", language: "zh-CN", notifications: false, sendShortcut: "enter", followUpBehavior: "steer",
    webLinks: "sidebar", localLinks: "external", streamFade: "off", messageNavigation: false };
  for (const extra of [{ showIgnoredDirectories: false }, { showIgnoredDirectories: true, homeUsageDashboard: false }]) {
    const state = { revision: "initial", value: { ...preferences, ...extra }, defaults: { ...preferences, ...extra } };
    const wire = fromBinary(RendererSettingsStateSchema, toBinary(RendererSettingsStateSchema, rendererStateWire("preferences", state)));
    assert.deepEqual(rendererStateFromWire("preferences", wire), state);
    wire.defaults.section.value.showIgnoredDirectories = undefined;
    assert.throws(() => rendererStateFromWire("preferences", wire));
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
