import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PermissionDecisionKind, rendererSettingsReview, rendererValue, type RendererSnapshot } from "@joko/contracts";
import { LocalState } from "./local-state.js";
import type { InteractionView } from "./model.js";
import { RendererSettingsApprovals } from "./renderer-settings-bridge.js";
import { randomUuid } from "./web-crypto.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const check = () => {};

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
