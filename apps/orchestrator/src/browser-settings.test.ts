import { rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { BrowserAutomationTarget, BrowserBackendFailureReason, BrowserSettingsPatchSchema, SetupBrowserBackendSchema } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BrowserSettingsController,
  BrowserSettingsEffectError,
  BrowserSettingsValidationError,
  type BrowserRuntimeSettings,
  type BrowserSettingsEffect,
  type BrowserSettingsHooks,
  type BrowserSettingsTransition
} from "./browser-settings.js";

const DEFAULTS: BrowserRuntimeSettings = {
  browserProviderId: "browser",
  enabled: true,
  profileDisplayName: "Joko",
  takeoverTimeoutMs: 15 * 60_000,
  allowUploads: true,
  allowDownloads: true,
  automationTarget: "external"
};
const cleanups: Array<() => void> = [];

afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe("BrowserSettingsController Target policy", () => {
  it("projects the pending native host review only in live browser health", () => {
    const { controller } = createFixture();
    const nativeHostConflict = { reviewId: "pending", pageControlKey: "a".repeat(64), hostName: "ai.joko.browser" };
    controller.setBackendHealth({ active: false, status: "error", reason: "nativeHostInUse", canRecover: true, nativeHostConflict });
    expect(controller.snapshot().backendHealth).toMatchObject({ reason: BrowserBackendFailureReason.NATIVE_HOST_IN_USE, nativeHostConflict });
    expect(controller.portable()).not.toHaveProperty("backendHealth");
    controller.setBackendHealth({ active: false, status: "error", reason: "extensionPairingRequired", canRecover: true });
    expect(controller.snapshot().backendHealth?.reason).toBe(BrowserBackendFailureReason.EXTENSION_PAIRING_REQUIRED);
    expect(controller.snapshot().backendHealth?.nativeHostConflict).toBeUndefined();
    expect(controller.portable()).not.toHaveProperty("backendHealth");
    controller.setBackendHealth({ active: true, status: "ready", canRecover: true });
    expect(controller.snapshot().backendHealth?.nativeHostConflict).toBeUndefined();
  });

  it("only offers explicit backend choices, keeps intervening writes and commits the receiving preference with its setup receipt", async () => {
    const { store, controller, calls } = createFixture();
    expect(controller.portable().automationTarget).toBeUndefined();
    const finish = (counts: { appliedFields: number; retainedFields: number }, persist: (store: OperationalStore) => void) =>
      store.transaction(tx => { persist(tx); return counts; });
    const incoming = create(SetupBrowserBackendSchema, { automationTarget: BrowserAutomationTarget.SIDEBAR, useRealProfile: true });
    const local = controller.apply(create(BrowserSettingsPatchSchema, { browserProviderId: "browser", targetId: "target-a", enabled: false,
      automationTarget: BrowserAutomationTarget.EXTERNAL, allowUploads: false, profileDisplayName: "Local" }));
    const apply = controller.applySetup(incoming, () => {}, finish, () => {});
    await local;
    expect(await apply).toEqual({ appliedFields: 1, retainedFields: 1 });
    expect(calls.map(row => row.effect)).toEqual(["stop", "refresh"]);
    expect(controller.snapshot()).toMatchObject({ automationTarget: BrowserAutomationTarget.EXTERNAL, useRealProfile: true,
      profileDisplayName: "Local", allowUploads: false, pageControlKey: "" });
    expect(controller.enabled("target-a")).toBe(false);
    const next = new BrowserSettingsController({ defaults: DEFAULTS, store, hooks: { start: vi.fn(), stop: vi.fn(), refresh: vi.fn() } });
    expect(next.portable()).toEqual(create(SetupBrowserBackendSchema, { automationTarget: BrowserAutomationTarget.EXTERNAL, useRealProfile: true }));
    expect(await next.applySetup(incoming, () => {}, finish, () => { throw new Error("not idle"); })).toEqual({ appliedFields: 0, retainedFields: 2 });
  });

  it("compensates a failed setup receipt and fences an active browser task before switching", async () => {
    const { store } = createFixture();
    const rollback = vi.fn(async () => {}), refresh = vi.fn(async () => rollback);
    const controller = new BrowserSettingsController({ store, defaults: DEFAULTS, hooks: { start: vi.fn(), stop: vi.fn(), refresh } });
    const incoming = create(SetupBrowserBackendSchema, { automationTarget: BrowserAutomationTarget.SIDEBAR, useRealProfile: false });
    const finish = (_counts: unknown, persist: (store: OperationalStore) => void) =>
      store.transaction(tx => { persist(tx); throw new Error("receipt unavailable"); });
    await expect(controller.applySetup(incoming, () => {}, finish, () => { throw new Error("active task"); })).rejects.toThrow("active task");
    expect(refresh).not.toHaveBeenCalled();
    await expect(controller.applySetup(incoming, () => {}, finish, () => {})).rejects.toThrow("receipt unavailable");
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(controller.portable()).toEqual(create(SetupBrowserBackendSchema));
    expect(controller.automationTarget()).toBe("external");
  });

  it("imports only non-default choices from a legacy browser row and preserves a later explicit false", async () => {
    const { controller } = createFixture({ beforeController: store => store.setSetting("service", "orchestrator", "settings.browser.browser",
      { ...DEFAULTS, format: 1, automationTarget: "sidebar", useRealProfile: false }) });
    expect(controller.portable()).toEqual(create(SetupBrowserBackendSchema, { automationTarget: BrowserAutomationTarget.SIDEBAR }));
    await controller.setUseRealProfile(false);
    expect(controller.portable()).toEqual(create(SetupBrowserBackendSchema, { automationTarget: BrowserAutomationTarget.SIDEBAR, useRealProfile: false }));
  });
  it("persists an exact page control installation and rolls back a selection revoked during activation", async () => {
    const { store } = createFixture();
    const first = { key: "a".repeat(64), extensionId: "first", name: "Browser", version: "1.0" };
    const other = { ...first, key: "b".repeat(64), extensionId: "other" };
    let approved = [first, other];
    const rollback = vi.fn(async () => {});
    const refresh = vi.fn(async ({ next }: BrowserSettingsTransition) => {
      if (next.pageControlKey === other.key) approved = [first];
      return rollback;
    });
    const createController = () => new BrowserSettingsController({ store, defaults: DEFAULTS, pageControlPlugins: () => approved,
      hooks: { start: vi.fn(), stop: vi.fn(), refresh } });
    const controller = createController();
    const patch = (key: string) => controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser", automationTarget: BrowserAutomationTarget.USER_BROWSER, pageControlKey: key
    }));
    expect(controller.snapshot().pageControlPlugins).toMatchObject([first, other]);
    await expect(patch("c".repeat(64))).rejects.toBeInstanceOf(BrowserSettingsValidationError);
    expect(refresh).not.toHaveBeenCalled();
    await patch(first.key);
    expect(createController().snapshot().pageControlKey).toBe(first.key);
    await expect(patch(other.key)).rejects.toBeInstanceOf(BrowserSettingsValidationError);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(controller.pageControlKey()).toBe(first.key);
    expect((await patch("")).pageControlKey).toBe("");
  });

  it("uses the same durable placement row for Agent mode changes and compensates authority loss before commit", async () => {
    const fixture = createFixture();
    expect(await fixture.controller.setAutomationTarget("sidebar")).toBe("sidebar");
    expect(fixture.store.getSetting("service", "orchestrator", "settings.browser.browser").value).toMatchObject({ automationTarget: "sidebar" });
    let current = true;
    const rollback = vi.fn(async () => undefined);
    const guarded = new BrowserSettingsController({ store: fixture.store, defaults: DEFAULTS, hooks: {
      start: async () => undefined, stop: async () => undefined,
      refresh: async () => { current = false; return rollback; }
    } });
    await expect(guarded.setAutomationTarget("external", () => { if (!current) throw new Error("invocation retired"); })).rejects.toBeInstanceOf(BrowserSettingsEffectError);
    expect(rollback).toHaveBeenCalledOnce();
    expect(guarded.automationTarget()).toBe("sidebar");
    expect(fixture.store.getSetting("service", "orchestrator", "settings.browser.browser").value).toMatchObject({ automationTarget: "sidebar" });
  });

  it("stores service configuration separately and isolates Target activation", async () => {
    const fixture = createFixture();
    expect(fixture.controller.snapshot()).toMatchObject({
      profileDisplayName: "Joko",
      targetSettings: [
        { targetId: "target-a", enabled: true },
        { targetId: "target-b", enabled: true }
      ]
    });

    const updated = await fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      targetId: "target-a",
      enabled: false
    }));
    expect(updated.targetSettings).toEqual(expect.arrayContaining([
      expect.objectContaining({ targetId: "target-a", enabled: false }),
      expect.objectContaining({ targetId: "target-b", enabled: true })
    ]));
    expect(fixture.controller.enabled("target-a")).toBe(false);
    expect(fixture.controller.enabled("target-b")).toBe(true);
    expect(fixture.calls).toEqual([expect.objectContaining({ effect: "stop", transition: expect.objectContaining({ targetId: "target-a" }) })]);
    expect(fixture.store.getSetting("service", "orchestrator", "settings.browser.browser").value).toMatchObject({ format: 1, profileDisplayName: "Joko" });
    expect(fixture.store.getSetting("target", "target-a", "settings.browser.browser.enabled").value).toEqual({
      format: 1,
      browserProviderId: "browser",
      enabled: false
    });
  });

  it("updates service placement without changing either Target policy", async () => {
    const fixture = createFixture();
    const updated = await fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      profileDisplayName: "Work browser",
      automationTarget: BrowserAutomationTarget.SIDEBAR
    }));
    expect(updated).toMatchObject({ profileDisplayName: "Work browser", automationTarget: BrowserAutomationTarget.SIDEBAR });
    expect(updated.targetSettings.every((target) => target.enabled)).toBe(true);
    expect(fixture.calls).toEqual([expect.objectContaining({ effect: "refresh" })]);
  });

  it("publishes policy before persistence and retains durable truth when the effect fails", async () => {
    const fixture = createFixture({ fail: "stop" });
    await expect(fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      targetId: "target-a",
      enabled: false
    }))).rejects.toBeInstanceOf(BrowserSettingsEffectError);
    expect(fixture.controller.enabled("target-a")).toBe(true);
    expect(fixture.store.findSetting("target", "target-a", "settings.browser.browser.enabled")).toBeUndefined();
  });

  it("requires a real Target only for activation patches", async () => {
    const fixture = createFixture();
    await expect(fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      enabled: false
    }))).rejects.toBeInstanceOf(BrowserSettingsValidationError);
    await expect(fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      targetId: "missing",
      enabled: false
    }))).rejects.toBeInstanceOf(BrowserSettingsValidationError);
    await expect(fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      allowUploads: false
    }))).resolves.toMatchObject({ allowUploads: false });
  });

  it("persists user-browser target and real-profile snapshots, triggers refresh, rolls back on failure, and decodes legacy records", async () => {
    const fixture = createFixture();
    const switched = await fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      automationTarget: BrowserAutomationTarget.USER_BROWSER
    }));
    expect(switched.automationTarget).toBe(BrowserAutomationTarget.USER_BROWSER);
    expect(fixture.controller.automationTarget()).toBe("user-browser");
    expect(fixture.calls.at(-1)).toMatchObject({ effect: "refresh" });

    const withRealProfile = await fixture.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      automationTarget: BrowserAutomationTarget.EXTERNAL,
      useRealProfile: true
    }));
    expect(withRealProfile.automationTarget).toBe(BrowserAutomationTarget.EXTERNAL);
    expect(withRealProfile.useRealProfile).toBe(true);
    expect(fixture.controller.useRealProfile()).toBe(true);
    expect(fixture.store.getSetting("service", "orchestrator", "settings.browser.browser").value).toMatchObject({
      automationTarget: "external",
      useRealProfile: true
    });

    const failing = createFixture({ fail: "refresh" });
    await expect(failing.controller.apply(create(BrowserSettingsPatchSchema, {
      browserProviderId: "browser",
      useRealProfile: true
    }))).rejects.toBeInstanceOf(BrowserSettingsEffectError);
    expect(failing.controller.useRealProfile()).toBe(false);

    const legacy = createFixture({
      beforeController: (store) => {
        store.setSetting("service", "orchestrator", "settings.browser.browser", {
          format: 1,
          browserProviderId: "browser",
          profileDisplayName: "Legacy",
          takeoverTimeoutMs: 60_000,
          allowUploads: true,
          allowDownloads: true,
          automationTarget: "external"
        });
      }
    });
    expect(legacy.controller.useRealProfile()).toBe(false);
    expect(legacy.controller.snapshot()).toMatchObject({
      profileDisplayName: "Legacy",
      automationTarget: BrowserAutomationTarget.EXTERNAL,
      useRealProfile: false
    });
  });
});

function createFixture(options: {
  readonly fail?: BrowserSettingsEffect;
  readonly beforeController?: (store: OperationalStore) => void;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "joko-browser-settings-"));
  let now = 10_000;
  const store = new OperationalStore(join(root, "operational.sqlite"), { now: () => ++now });
  store.upsertBackend({ id: "pi", adapterKind: "fixture", instanceGeneration: 0, displayName: "Pi", version: "test", health: "healthy", installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  for (const id of ["target-a", "target-b"]) store.upsertTarget({ id, backendId: "pi", displayName: id, workspaceRoot: `D:/${id}`, managed: false, trusted: true });
  options.beforeController?.(store);
  const calls: Array<{ readonly effect: BrowserSettingsEffect; readonly transition: BrowserSettingsTransition }> = [];
  const hook = (effect: BrowserSettingsEffect) => async (transition: BrowserSettingsTransition) => {
    calls.push({ effect, transition });
    if (options.fail === effect) throw new Error(`${effect} failed`);
  };
  const hooks: BrowserSettingsHooks = { start: hook("start"), stop: hook("stop"), refresh: hook("refresh") };
  const controller = new BrowserSettingsController({ store, defaults: DEFAULTS, hooks, now: () => ++now });
  cleanups.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, controller, calls };
}
