import { describe, expect, it, vi } from "vitest";
import { globalWorktreePreference, projectWorktreeOverride, withWorktreePreference, normalizeUiPreferences } from "./local-state.js";
import { sameConversationPreferences, withConversationPreferences } from "./conversation-preference-sync.js";
import { DEFAULT_UI_PREFERENCES, LocalState, worktreePreferenceKey, withProjectWorktreeProfile, type UiPreferences } from "./local-state.js";
import { DEFAULT_SIDEBAR_OWNER_LAYOUT, withSidebarOwnerLayout } from "./sidebar-layout.js";
import { subscribeAppearancePreferencesChange } from "./appearance-preference-sync.js";
import { currentAppShortcutPlatform, withAppShortcutOverride, type AppShortcutCombo } from "./app-shortcuts.js";
import { subscribeAppShortcutPreferencesChange } from "./app-shortcut-preference-sync.js";
import { subscribeSessionNotificationPreferenceChange } from "./session-notification-preference-sync.js";
import { subscribeLocalePreferenceChange } from "./locale-preference-sync.js";
import { subscribeConversationPreferencesChange } from "./conversation-preference-sync.js";

describe("cross-window durable UI preference mutations", () => {
  it("scopes sparse profile preferences to the original computer and repository, including explicit full checkout", async () => {
    const database = memoryPreferenceDatabase(), local = memoryLocalState(database.database);
    const first = worktreePreferenceKey("computer", "D:\\Project\\"), second = worktreePreferenceKey("other", "D:\\Project");
    expect(first).toBe(worktreePreferenceKey("computer", "d:/Project"));
    expect(first).not.toBe(second);
    const profile = { id: "code", revision: "a".repeat(64) };
    const profiles = withProjectWorktreeProfile(withProjectWorktreeProfile({}, first, profile), second, null);
    await local.savePreferences({ ...DEFAULT_UI_PREFERENCES, worktreeProfilesByProject: profiles });
    expect((await memoryLocalState(database.database).readPreferences())?.worktreeProfilesByProject).toEqual({ [first]: profile, [second]: null });
    let updated = profiles;
    for (let i = 0; i < 128; i++) updated = withProjectWorktreeProfile(updated, worktreePreferenceKey("other", "/repo/" + i), null);
    expect(Object.keys(updated)).toHaveLength(128);
    expect(updated[first]).toBeUndefined();
    expect(() => withProjectWorktreeProfile({}, second, { ...profile, revision: "" })).toThrow();
  });

  it("keeps global and project on-demand defaults through reopen, sync, eviction and returning to follow", async () => {
    const database = memoryPreferenceDatabase(), local = memoryLocalState(database.database);
    const key = (path: string) => worktreePreferenceKey("owner", path);
    const old = normalizeUiPreferences({ newSessionWorktreeEnabled: true,
      worktreeModeByProject: { [key("/fixed")]: "main", [key("/old")]: "immediate" } });
    expect(globalWorktreePreference(old)).toBe("immediate");
    const global = withWorktreePreference(old, undefined, "on-demand");
    expect(sameConversationPreferences(old, global)).toBe(false);
    expect(globalWorktreePreference(global)).toBe("on-demand");
    expect(projectWorktreeOverride(global, key("/old"))).toBe("immediate");
    expect(projectWorktreeOverride(global, key("/fixed"))).toBe("main");
    const pinned = withWorktreePreference(global, key("C:\\work\\project\\"), "on-demand");
    const sync = withConversationPreferences(old, pinned);
    expect(projectWorktreeOverride(sync, key("c:/work/project"))).toBe("on-demand");
    const changed = withWorktreePreference(sync, undefined, "main");
    expect(globalWorktreePreference(changed)).toBe("main");
    expect(projectWorktreeOverride(changed, key("C:/work/project"))).toBe("on-demand");
    await local.savePreferences(changed);
    const restore = await memoryLocalState(database.database).readPreferences();
    expect(restore).toEqual(changed);
    const follow = withWorktreePreference(restore!, key("C:/work/project"), "follow");
    expect(projectWorktreeOverride(follow, key("C:/work/project"))).toBeUndefined();
    expect(follow.worktreeModeByProject).toEqual({ [key("/fixed")]: "main", [key("/old")]: "immediate" });
    expect(projectWorktreeOverride(restore!, worktreePreferenceKey("other", "c:/work/project"))).toBeUndefined();
    let next = pinned;
    for (let i = 0; i < 200; i++) next = withWorktreePreference(next, key("/p/" + i), "immediate");
    expect(Object.keys(next.worktreeModeByProject)).toHaveLength(200);
    expect(new Set(Object.values(next.worktreeModeByProject))).toEqual(new Set(["immediate"]));
    expect(() => withWorktreePreference(pinned, "/unscoped", "main")).toThrow();
    expect(() => withWorktreePreference(pinned, "__proto__", "follow")).toThrow();
    expect(() => withWorktreePreference(pinned, undefined, "follow")).toThrow();
  });

  it("rechecks approved application shortcuts against late edits and replays the original per-action receipt", async () => {
    const database = memoryPreferenceDatabase(), local = memoryLocalState(database.database), check = () => {};
    const clientStoreId = await local.initializeSetupAppearanceOwner(), retire = local.bindRendererDocument(clientStoreId);
    const combo = { code: "KeyG", ctrl: true, alt: true, shift: true, meta: false };
    const platform = currentAppShortcutPlatform(), entries = [{ action: "search-tasks", combo }, { action: "new-maker", combo: null },
      { action: "toggle-sidebar", combo: null }, { action: "open-partner:p-1", combo: { ...combo, code: "KeyM" } }];
    const body = { kind: "applyPreferences" as const, requestId: crypto.randomUUID(), clientStoreId, expiresAt: Date.now() + 60_000,
      operationKey: "a".repeat(64), bodyHash: "b".repeat(64), values: { appShortcuts: { platform, entries } } };
    local.approveRendererPreferences(clientStoreId, body.operationKey, body.bodyHash, body.expiresAt, check);
    await local.savePreferences({ ...DEFAULT_UI_PREFERENCES, appShortcutOverrides: { "open-terminal": combo, "new-maker": { ...combo, code: "KeyY" } } });
    await expect(local.applySetupRendererPreferences({ ...body, values: { appShortcuts: {
      platform: platform === "win32" ? "linux" : "win32", entries } } }, check)).rejects.toThrow("platform");
    const receipt = { kind: "applied", appliedFields: 2, retainedFields: 2 };
    expect(await local.applySetupRendererPreferences(body, check)).toEqual(receipt);
    expect((await local.readSetupRendererPreferences(clientStoreId, check)).appShortcuts).toEqual({ platform,
      entries: [{ action: "open-terminal", combo }, { action: "new-maker", combo: { ...combo, code: "KeyY" } }, entries[2], entries[3]] });
    await local.mutatePreferences(current => ({ ...current, appShortcutOverrides: {} }));
    expect(await local.applySetupRendererPreferences(body, check)).toEqual(receipt);
    expect((await local.readSetupRendererPreferences(clientStoreId, check)).appShortcuts).toBeUndefined();
    retire();
  });
  it("binds application preference approval to this document, database, body and expiry while replaying a committed original independently", async () => {
    const database = memoryPreferenceDatabase(), local = memoryLocalState(database.database), check = () => {};
    const clientStoreId = await local.initializeSetupAppearanceOwner(), retire = local.bindRendererDocument(clientStoreId);
    await local.savePreferences({ ...DEFAULT_UI_PREFERENCES, localLinkOpenPreference: "external", personalizationPrompts: { owner: "private" } });
    expect(await local.readSetupRendererPreferences(clientStoreId, check)).toEqual({});
    await local.mutatePreferences(current => current, ["theme", "locale", "sessionNotificationsEnabled"]);
    expect(await local.readSetupRendererPreferences(clientStoreId, check)).toEqual({ theme: "dark", locale: "system", sessionNotificationsEnabled: true });
    const body = { kind: "applyPreferences" as const, requestId: crypto.randomUUID(), clientStoreId, expiresAt: Date.now() + 60_000,
      operationKey: "a".repeat(64), bodyHash: "b".repeat(64), values: { theme: "light" as const, composerFollowUpBehavior: "steer" as const, streamFadeEnabled: false } };
    const approve = (expiresAt: number, current = check) => local.approveRendererPreferences(clientStoreId, body.operationKey, body.bodyHash, expiresAt, current);
    expect(await local.applySetupRendererPreferences(body, check)).toEqual({ kind: "reviewRejected" });
    const now = Date.now(), time = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      approve(now + 50); time.mockReturnValue(now + 50);
      expect(await local.applySetupRendererPreferences(body, check)).toEqual({ kind: "reviewRejected" });
      expect(() => approve(now + 50)).toThrow("Review");
      approve(now + 90_000);
      expect(await local.applySetupRendererPreferences({ ...body, bodyHash: "c".repeat(64) }, check)).toEqual({ kind: "reviewRejected" });
      expect(await local.applySetupRendererPreferences({ ...body, operationKey: "d".repeat(64) }, check)).toEqual({ kind: "reviewRejected" });
      retire(); local.bindRendererDocument(clientStoreId);
      expect(await local.applySetupRendererPreferences(body, check)).toEqual({ kind: "reviewRejected" });
      let active = true;
      approve(now + 90_000, () => { if (!active) throw new Error("reviewer changed"); }); active = false;
      expect(await local.applySetupRendererPreferences(body, check)).toEqual({ kind: "reviewRejected" });
      approve(now + 90_000); database.failNextPut();
      await expect(local.applySetupRendererPreferences(body, check)).rejects.toThrow("preference write failed");
      expect((await local.readPreferences())?.composerFollowUpBehavior).toBe("queue");
      const receipt = { kind: "applied", appliedFields: 2, retainedFields: 1 };
      expect(await local.applySetupRendererPreferences(body, check)).toEqual(receipt);
      await local.mutatePreferences(current => ({ ...current, composerFollowUpBehavior: "queue" }), ["composerFollowUpBehavior"]);
      time.mockReturnValue(now + 120_000);
      const reopened = memoryLocalState(database.database); reopened.bindRendererDocument(clientStoreId);
      expect(await reopened.applySetupRendererPreferences({ ...body, expiresAt: now + 130_000 }, check)).toEqual(receipt);
      await expect(reopened.applySetupRendererPreferences({ ...body, bodyHash: "c".repeat(64) }, check)).rejects.toThrow("original preference receipt");
      await expect(reopened.applySetupRendererPreferences({ ...body, clientStoreId: crypto.randomUUID() }, check)).rejects.toThrow("original application database");
      expect(await reopened.readSetupRendererPreferences(clientStoreId, check)).toEqual({ theme: "dark", locale: "system", sessionNotificationsEnabled: true, streamFadeEnabled: false });
      expect(await reopened.readPreferences()).toMatchObject({ composerFollowUpBehavior: "queue", localLinkOpenPreference: "external", personalizationPrompts: { owner: "private" } });
    } finally { time.mockRestore(); }
  });

  it("distinguishes an untouched default theme from an explicit dark selection on the receiving device", async () => {
    const database = memoryPreferenceDatabase({ theme: "dark", chatWidthPercent: 70 }), local = memoryLocalState(database.database), check = () => {};
    const id = await local.initializeSetupAppearanceOwner(); local.bindRendererDocument(id);
    await local.mutatePreferences(current => ({ ...current, messageNavRailEnabled: false }), ["messageNavRailEnabled"]);
    expect(await local.readSetupRendererPreferences(id, check)).toEqual({ messageNavRailEnabled: false });
    const body = { kind: "applyPreferences" as const, requestId: crypto.randomUUID(), clientStoreId: id, operationKey: "a".repeat(64),
      bodyHash: "b".repeat(64), expiresAt: Date.now() + 30_000, values: { theme: "light" as const } };
    local.approveRendererPreferences(id, body.operationKey, body.bodyHash, body.expiresAt, check);
    expect(await local.applySetupRendererPreferences(body, check)).toEqual({ kind: "applied", appliedFields: 1, retainedFields: 0 });
    expect(await local.readSetupRendererPreferences(id, check)).toEqual({ theme: "light", messageNavRailEnabled: false });
    await local.mutatePreferences(current => ({ ...current, theme: "dark" }), ["theme"]);
    const next = { ...body, requestId: crypto.randomUUID(), operationKey: "c".repeat(64), bodyHash: "d".repeat(64) };
    local.approveRendererPreferences(id, next.operationKey, next.bodyHash, next.expiresAt, check);
    expect(await local.applySetupRendererPreferences(next, check)).toEqual({ kind: "applied", appliedFields: 0, retainedFields: 1 });
    expect(await local.readSetupRendererPreferences(id, check)).toEqual({ theme: "dark", messageNavRailEnabled: false });
  });

  it("rehydrates queue for old records and removes a restored follow-up default from the saved preferences", async () => {
    const database = memoryPreferenceDatabase(), local = memoryLocalState(database.database);
    await local.savePreferences({ ...DEFAULT_UI_PREFERENCES, composerSendShortcut: "modifier-enter" });
    expect(database.readUiRecord()).not.toHaveProperty("composerFollowUpBehavior");
    expect((await local.readPreferences())?.composerFollowUpBehavior).toBe("queue");
    await local.mutatePreferences(current => ({ ...current, composerFollowUpBehavior: "steer" }));
    expect(await memoryLocalState(database.database).readPreferences()).toMatchObject({ composerFollowUpBehavior: "steer", composerSendShortcut: "modifier-enter" });
    await local.mutatePreferences(current => ({ ...current, composerFollowUpBehavior: "queue" }));
    expect(database.readUiRecord()).not.toHaveProperty("composerFollowUpBehavior");
  });

  it("commits an appearance receipt atomically with conditional choices and respects ordinary resets and revoked document authority", async () => {
    const database = memoryPreferenceDatabase(), local = memoryLocalState(database.database);
    const clientStoreId = await local.initializeSetupAppearanceOwner(), check = () => {};
    const body = { kind: "apply" as const, requestId: crypto.randomUUID(), clientStoreId, expiresAt: Date.now() + 30_000,
      operationKey: "a".repeat(64), bodyHash: "b".repeat(64), values: { uiFamily: "", uiSize: 19, windowZoom: 1.2 } };
    await local.savePreferences({ ...DEFAULT_UI_PREFERENCES, uiSize: 18, codeFamily: "file:///local-only", chatWidthPercent: 70 });
    expect(await local.readSetupAppearance(clientStoreId, check)).toEqual({ uiSize: 18 });
    database.failNextPut();
    await expect(local.applySetupAppearance(body, check)).rejects.toThrow("preference write failed");
    const revoked = vi.fn().mockImplementationOnce(check).mockImplementationOnce(check).mockImplementation(() => { throw new Error("revoked"); });
    await expect(local.applySetupAppearance(body, revoked)).rejects.toThrow("revoked");
    expect((await local.readPreferences())?.windowZoom).toBe(1);
    expect(await local.applySetupAppearance(body, check)).toEqual({ appliedFields: 2, retainedFields: 1 });
    expect(await local.readSetupAppearance(clientStoreId, check)).toEqual({ uiFamily: "", uiSize: 18, windowZoom: 1.2 });
    await local.mutatePreferences(current => ({ ...current, windowZoom: 1.4 }), ["uiFamily", "windowZoom"]);
    const reopened = memoryLocalState(database.database);
    expect(await reopened.initializeSetupAppearanceOwner()).toBe(clientStoreId);
    expect(await reopened.applySetupAppearance(body, check)).toEqual({ appliedFields: 2, retainedFields: 1 });
    expect(await reopened.readSetupAppearance(clientStoreId, check)).toEqual({ uiSize: 18, windowZoom: 1.4 });
    expect(await reopened.readPreferences()).toMatchObject({ chatWidthPercent: 70, codeFamily: "file:///local-only" });
    await expect(reopened.applySetupAppearance({ ...body, bodyHash: "c".repeat(64) }, check)).rejects.toThrow("different body");
    await expect(reopened.applySetupAppearance({ ...body, clientStoreId: crypto.randomUUID() }, check)).rejects.toThrow("original appearance database");
  });

  it("merges a stale renderer's unrelated patch with the latest durable owner layout", async () => {
    const database = memoryPreferenceDatabase();
    const firstWindow = memoryLocalState(database.database);
    const secondWindow = memoryLocalState(database.database);
    await firstWindow.savePreferences({
      ...DEFAULT_UI_PREFERENCES,
      sidebarOwnerLayouts: {
        owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: ["other"] }
      }
    });
    const staleSecondWindowSnapshot = await secondWindow.readPreferences();

    await firstWindow.mutatePreferences((current) => ({
      ...current,
      sidebarOwnerLayouts: withSidebarOwnerLayout(current.sidebarOwnerLayouts, "owner", {
        projectFilter: ["other", "restored"]
      })
    }));
    await secondWindow.mutatePreferences((current) => ({ ...current, theme: "light" }));

    expect(staleSecondWindowSnapshot?.sidebarOwnerLayouts.owner?.projectFilter).toEqual(["other"]);
    await expect(firstWindow.readPreferences()).resolves.toMatchObject({
      theme: "light",
      sidebarOwnerLayouts: {
        owner: { projectFilter: ["other", "restored"] }
      }
    });
  });

  it("keeps exact owner patches from separate renderers in one durable value", async () => {
    const database = memoryPreferenceDatabase();
    const firstWindow = memoryLocalState(database.database);
    const secondWindow = memoryLocalState(database.database);

    await firstWindow.mutatePreferences((current) => ({
      ...current,
      sidebarOwnerLayouts: withSidebarOwnerLayout(current.sidebarOwnerLayouts, "owner-a", {
        projectFilter: ["project-a"]
      })
    }));
    await secondWindow.mutatePreferences((current) => ({
      ...current,
      sidebarOwnerLayouts: withSidebarOwnerLayout(current.sidebarOwnerLayouts, "owner-b", {
        projectFilter: ["project-b"]
      })
    }));

    expect((await firstWindow.readPreferences())?.sidebarOwnerLayouts).toMatchObject({
      "owner-a": { projectFilter: ["project-a"] },
      "owner-b": { projectFilter: ["project-b"] }
    });
  });

  it("canonically clears the optional automatic connection target without resetting unrelated fields", async () => {
    const database = memoryPreferenceDatabase();
    const state = memoryLocalState(database.database);
    await state.savePreferences({
      ...DEFAULT_UI_PREFERENCES,
      theme: "light",
      automaticConnectionTarget: { kind: "profile", profileId: "profile-a" }
    });

    await state.mutatePreferences((current) => ({ ...current, automaticConnectionTarget: undefined }));

    const restored = await state.readPreferences();
    expect(restored).toMatchObject({ theme: "light" });
    expect(Object.hasOwn(restored ?? {}, "automaticConnectionTarget")).toBe(false);
  });

  it("stores only a customized composer send shortcut and rehydrates the omitted default", async () => {
    const database = memoryPreferenceDatabase();
    const state = memoryLocalState(database.database);
    await state.savePreferences({
      ...DEFAULT_UI_PREFERENCES,
      theme: "light",
      composerSendShortcut: "modifier-enter"
    });

    expect(database.readUiRecord()).toMatchObject({
      theme: "light",
      composerSendShortcut: "modifier-enter"
    });

    await state.mutatePreferences((current) => ({ ...current, composerSendShortcut: "enter" }));

    expect(database.readUiRecord()).toMatchObject({ theme: "light" });
    expect(database.readUiRecord()).not.toHaveProperty("composerSendShortcut");
    await expect(state.readPreferences()).resolves.toMatchObject({
      theme: "light",
      composerSendShortcut: "enter"
    });
  });

  it("leaves the previous durable value intact when the readwrite transaction aborts", async () => {
    const database = memoryPreferenceDatabase();
    const state = memoryLocalState(database.database);
    await state.savePreferences({ ...DEFAULT_UI_PREFERENCES, theme: "light" });
    database.failNextPut();

    await expect(state.mutatePreferences((current) => ({ ...current, theme: "dark" })))
      .rejects.toThrow("preference write failed");
    await expect(state.readPreferences()).resolves.toMatchObject({ theme: "light" });
  });

  it("publishes only successfully committed changes to the shared appearance projection", async () => {
    const database = memoryPreferenceDatabase();
    const publishedDurableUiRecords: unknown[] = [];
    const channels = new Set<TestChannel>();
    class TestChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(readonly name: string) { channels.add(this); }
      postMessage(value: unknown): void {
        if (this.name === "joko:appearance-preferences:v1") {
          publishedDurableUiRecords.push(database.readUiRecord());
        }
        for (const peer of channels) if (peer !== this && peer.name === this.name) {
          queueMicrotask(() => peer.onmessage?.({ data: value } as MessageEvent<unknown>));
        }
      }
      close(): void { channels.delete(this); }
    }
    vi.stubGlobal("BroadcastChannel", TestChannel);
    try {
      const state = memoryLocalState(database.database);
      const changed = vi.fn();
      const close = subscribeAppearancePreferencesChange(changed);

      await state.mutatePreferences((current) => ({ ...current, uiSize: 18 }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);
      expect(publishedDurableUiRecords.at(-1)).toMatchObject({ uiSize: 18 });

      await state.mutatePreferences((current) => ({ ...current, windowZoom: 1.5 }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(2);
      expect(publishedDurableUiRecords).toHaveLength(2);
      expect(publishedDurableUiRecords.at(-1)).toMatchObject({ windowZoom: 1.5 });

      await state.mutatePreferences((current) => ({ ...current, windowZoom: 1.5 }));
      await state.mutatePreferences((current) => ({ ...current, theme: "light" }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(3);
      expect(publishedDurableUiRecords).toHaveLength(3);
      expect(publishedDurableUiRecords.at(-1)).toMatchObject({ theme: "light", windowZoom: 1.5 });

      await state.mutatePreferences((current) => ({ ...current, theme: "light" }));
      await state.mutatePreferences((current) => ({ ...current, locale: "zh-CN" }));
      await state.mutatePreferences((current) => ({ ...current, composerSendShortcut: "modifier-enter" }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(3);
      expect(publishedDurableUiRecords).toHaveLength(3);

      database.failNextPut();
      await expect(state.mutatePreferences((current) => ({ ...current, theme: "dark" })))
        .rejects.toThrow("preference write failed");
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(3);
      expect(publishedDurableUiRecords).toHaveLength(3);
      expect(database.readUiRecord()).toMatchObject({ theme: "light", windowZoom: 1.5 });
      close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("publishes every successfully committed shortcut change but not same, failed, or unrelated mutations", async () => {
    const database = memoryPreferenceDatabase();
    const publishedDurableUiRecords: unknown[] = [];
    const channels = new Set<TestChannel>();
    class TestChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(readonly name: string) { channels.add(this); }
      postMessage(value: unknown): void {
        if (this.name === "joko:app-shortcut-preferences:v1") {
          publishedDurableUiRecords.push(database.readUiRecord());
        }
        for (const peer of channels) if (peer !== this && peer.name === this.name) {
          queueMicrotask(() => peer.onmessage?.({ data: value } as MessageEvent<unknown>));
        }
      }
      close(): void { channels.delete(this); }
    }
    vi.stubGlobal("BroadcastChannel", TestChannel);
    try {
      const state = memoryLocalState(database.database);
      const changed = vi.fn();
      const close = subscribeAppShortcutPreferencesChange(changed);
      const rebind = shortcut("KeyG", "g");

      await state.mutatePreferences((current) => ({
        ...current,
        appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, "browser-back", rebind)
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);
      expect(publishedDurableUiRecords.at(-1)).toMatchObject({
        appShortcutOverrides: { "browser-back": rebind }
      });

      await state.mutatePreferences((current) => ({
        ...current,
        appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, "browser-back", { ...rebind })
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);

      await state.mutatePreferences((current) => ({
        ...current,
        appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, "search-in-project", null)
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(2);
      expect(publishedDurableUiRecords.at(-1)).toMatchObject({
        appShortcutOverrides: { "browser-back": rebind, "search-in-project": null }
      });

      await state.mutatePreferences((current) => ({
        ...current,
        appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, "browser-back", undefined)
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(3);
      expect(publishedDurableUiRecords.at(-1)).toMatchObject({
        appShortcutOverrides: { "search-in-project": null }
      });

      await state.mutatePreferences((current) => ({ ...current, appShortcutOverrides: {} }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(4);
      expect((publishedDurableUiRecords.at(-1) as { appShortcutOverrides: unknown }).appShortcutOverrides).toEqual({});

      await state.mutatePreferences((current) => ({ ...current, appShortcutOverrides: {} }));
      await state.mutatePreferences((current) => ({ ...current, locale: "zh-CN" }));
      await state.mutatePreferences((current) => ({ ...current, composerSendShortcut: "modifier-enter" }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(4);
      expect(publishedDurableUiRecords).toHaveLength(4);

      await state.mutatePreferences((current) => ({
        ...current,
        appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, "browser-back", rebind)
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(5);
      expect(publishedDurableUiRecords).toHaveLength(5);

      database.failNextPut();
      await expect(state.mutatePreferences((current) => ({
        ...current,
        appShortcutOverrides: withAppShortcutOverride(current.appShortcutOverrides, "browser-back", null)
      }))).rejects.toThrow("preference write failed");
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(5);
      expect(publishedDurableUiRecords).toHaveLength(5);
      expect(database.readUiRecord()).toMatchObject({
        appShortcutOverrides: { "browser-back": rebind }
      });
      close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("publishes only committed session-notification changes and omits the restored default", async () => {
    const database = memoryPreferenceDatabase();
    const publishedDurableUiRecords: unknown[] = [];
    const channels = new Set<TestChannel>();
    class TestChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(readonly name: string) { channels.add(this); }
      postMessage(value: unknown): void {
        if (this.name === "joko:session-notification-preference:v1") {
          publishedDurableUiRecords.push(database.readUiRecord());
        }
        for (const peer of channels) if (peer !== this && peer.name === this.name) {
          queueMicrotask(() => peer.onmessage?.({ data: value } as MessageEvent<unknown>));
        }
      }
      close(): void { channels.delete(this); }
    }
    vi.stubGlobal("BroadcastChannel", TestChannel);
    try {
      const state = memoryLocalState(database.database);
      const changed = vi.fn();
      const unsubscribe = subscribeSessionNotificationPreferenceChange(changed);

      await state.mutatePreferences((current) => ({
        ...current,
        theme: "light",
        sessionNotificationsEnabled: false
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);
      expect(publishedDurableUiRecords[0]).toMatchObject({
        theme: "light",
        sessionNotificationsEnabled: false
      });

      await state.mutatePreferences((current) => ({ ...current, sessionNotificationsEnabled: false }));
      await state.mutatePreferences((current) => ({ ...current, locale: "zh-CN" }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);

      database.failNextPut();
      await expect(state.mutatePreferences((current) => ({
        ...current,
        sessionNotificationsEnabled: true
      }))).rejects.toThrow("preference write failed");
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);
      expect(database.readUiRecord()).toMatchObject({
        theme: "light",
        locale: "zh-CN",
        sessionNotificationsEnabled: false
      });

      await state.mutatePreferences((current) => ({
        ...current,
        sessionNotificationsEnabled: true
      }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(2);
      expect(publishedDurableUiRecords).toHaveLength(2);
      expect(publishedDurableUiRecords[1]).toMatchObject({ theme: "light", locale: "zh-CN" });
      expect(publishedDurableUiRecords[1]).not.toHaveProperty("sessionNotificationsEnabled");
      await expect(state.readPreferences()).resolves.toMatchObject({
        theme: "light",
        locale: "zh-CN",
        sessionNotificationsEnabled: true
      });
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("publishes only committed locale changes and omits the restored default", async () => {
    const database = memoryPreferenceDatabase();
    const publishedDurableUiRecords: unknown[] = [];
    const channels = new Set<TestChannel>();
    class TestChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(readonly name: string) { channels.add(this); }
      postMessage(value: unknown): void {
        if (this.name === "joko:locale-preference:v1") {
          publishedDurableUiRecords.push(database.readUiRecord());
        }
        for (const peer of channels) if (peer !== this && peer.name === this.name) {
          queueMicrotask(() => peer.onmessage?.({ data: value } as MessageEvent<unknown>));
        }
      }
      close(): void { channels.delete(this); }
    }
    vi.stubGlobal("BroadcastChannel", TestChannel);
    try {
      const state = memoryLocalState(database.database);
      const changed = vi.fn();
      const unsubscribe = subscribeLocalePreferenceChange(changed);

      await state.mutatePreferences((current) => ({ ...current, theme: "light", locale: "zh-CN" }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);
      expect(publishedDurableUiRecords[0]).toMatchObject({ theme: "light", locale: "zh-CN" });

      await state.mutatePreferences((current) => ({ ...current, locale: "zh-CN" }));
      await state.mutatePreferences((current) => ({ ...current, sessionNotificationsEnabled: false }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(publishedDurableUiRecords).toHaveLength(1);

      database.failNextPut();
      await expect(state.mutatePreferences((current) => ({ ...current, locale: "en-XA" })))
        .rejects.toThrow("preference write failed");
      await Promise.resolve();
      expect(changed).toHaveBeenCalledOnce();
      expect(database.readUiRecord()).toMatchObject({ locale: "zh-CN", sessionNotificationsEnabled: false });

      await state.mutatePreferences((current) => ({ ...current, locale: DEFAULT_UI_PREFERENCES.locale }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(2);
      expect(publishedDurableUiRecords).toHaveLength(2);
      expect(publishedDurableUiRecords[1]).toMatchObject({ theme: "light", sessionNotificationsEnabled: false });
      expect(publishedDurableUiRecords[1]).not.toHaveProperty("locale");
      await expect(state.readPreferences()).resolves.toMatchObject({ locale: "system" });
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("publishes one content-free conversation hint only after changed durable fields commit and reset", async () => {
  const database = memoryPreferenceDatabase();
  const published: Array<{ readonly value: unknown; readonly durable: unknown }> = [];
  const channels = new Set<TestChannel>();
  class TestChannel {
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    constructor(readonly name: string) { channels.add(this); }
    postMessage(value: unknown): void {
      if (this.name === "joko:conversation-preferences:v1") published.push({ value, durable: database.readUiRecord() });
      for (const peer of channels) if (peer !== this && peer.name === this.name) {
        queueMicrotask(() => peer.onmessage?.({ data: value } as MessageEvent<unknown>));
      }
    }
    close(): void { channels.delete(this); }
  }
  vi.stubGlobal("BroadcastChannel", TestChannel);
  try {
    const state = memoryLocalState(database.database);
    const changed = vi.fn();
    const unsubscribe = subscribeConversationPreferencesChange(changed);
    const patches = [
      { composerSendShortcut: "modifier-enter" as const }, { messageNavRailEnabled: false }, { streamFadeEnabled: false },
      { webLinkOpenPreference: "sidebar" as const }, { localLinkOpenPreference: "external" as const },
      { personalizationPrompts: { "owner-a": "Use concise answers.", "owner-b": "Explain tradeoffs." } },
      { newSessionWorktreeEnabled: true }
    ];
    for (const [index, patch] of patches.entries()) {
      await state.mutatePreferences((current) => ({ ...current, ...patch }));
      await state.mutatePreferences((current) => ({ ...current, ...patch }));
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(index + 1);
      expect(published[index]).toMatchObject({ value: { kind: "conversation-preferences-changed" }, durable: patch });
    }
    await state.mutatePreferences((current) => ({ ...current, theme: "light", locale: "zh-CN" }));
    expect(published).toHaveLength(patches.length);
    database.failNextPut();
    await expect(state.mutatePreferences((current) => ({ ...current, composerSendShortcut: "enter" })))
      .rejects.toThrow("preference write failed");
    expect(published).toHaveLength(patches.length);
    await state.mutatePreferences((current) => ({
      ...current,
      personalizationPrompts: { "owner-b": "Explain tradeoffs.", "owner-a": "Use concise answers." }
    }));
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(patches.length + 1);
    expect(published[patches.length]?.value).toEqual({ kind: "conversation-preferences-changed" });
    expect(Object.keys((published[patches.length]?.durable as UiPreferences).personalizationPrompts)).toEqual(["owner-b", "owner-a"]);
    await state.mutatePreferences((current) => ({
      ...current, composerSendShortcut: "enter", messageNavRailEnabled: true, streamFadeEnabled: true,
      webLinkOpenPreference: "external", localLinkOpenPreference: "sidebar", personalizationPrompts: {}, newSessionWorktreeEnabled: false
    }));
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(patches.length + 2);
    expect(published[patches.length + 1]?.durable).toMatchObject({ theme: "light", locale: "zh-CN" });
    for (const patch of patches) expect(published[patches.length + 1]?.durable).not.toHaveProperty(Object.keys(patch)[0]!);
    unsubscribe();
    vi.stubGlobal("BroadcastChannel", undefined);
    await expect(state.mutatePreferences((current) => ({ ...current, composerSendShortcut: "modifier-enter" }))).resolves.toMatchObject({
      composerSendShortcut: "modifier-enter"
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("device-local recent projects", () => {
  it("prunes retired projects in the owning recent list without dropping another project's entry", async () => {
    const database = memoryPreferenceDatabase(), first = memoryLocalState(database.database), second = memoryLocalState(database.database);
    const scope = "server-a\u0000profile-a", otherScope = "server-a\u0000profile-b";
    const retired = { targetId: "retired", workspaceId: "old", name: "Retired", serverPath: "/srv/old", lastUsedAt: 1 };
    const current = { targetId: "current", workspaceId: "still-here", name: "Current", serverPath: "/srv/current", lastUsedAt: 1 };
    await first.recordRecentProject(scope, retired);
    await first.recordRecentProject(otherScope, retired);
    await second.recordRecentProject(scope, current);
    await expect(second.readRecentProjects(scope, entry => entry.targetId === retired.targetId)).resolves.toMatchObject([
      { targetId: current.targetId, workspaceId: current.workspaceId, serverPath: current.serverPath }
    ]);
    expect((await first.readRecentProjects(scope)).map(entry => entry.targetId)).toEqual([current.targetId]);
    expect((await first.readRecentProjects(otherScope)).map(entry => entry.targetId)).toEqual([retired.targetId]);
  });

  it("partitions exact connection owners and keeps failed removal from inventing a successful state", async () => {
    const database = memoryPreferenceDatabase();
    const firstWindow = memoryLocalState(database.database);
    const secondWindow = memoryLocalState(database.database);
    const project = { targetId: "target", workspaceId: "workspace", name: "Project", serverPath: "/srv/project", lastUsedAt: 1 };
    await firstWindow.recordRecentProject("server-a\u0000profile-a", project);
    await expect(secondWindow.readRecentProjects("server-a\u0000profile-a")).resolves.toEqual([expect.objectContaining({
      targetId: project.targetId, workspaceId: project.workspaceId, serverPath: project.serverPath
    })]);
    await expect(secondWindow.readRecentProjects("server-a\u0000profile-b")).resolves.toEqual([]);
    await expect(secondWindow.readRecentProjects("server-b\u0000profile-a")).resolves.toEqual([]);

    database.failNextPut();
    await expect(secondWindow.removeRecentProject("server-a\u0000profile-a", project)).rejects.toThrow("preference write failed");
    await expect(firstWindow.readRecentProjects("server-a\u0000profile-a")).resolves.toHaveLength(1);
    await secondWindow.removeRecentProject("server-a\u0000profile-a", project);
    await expect(firstWindow.readRecentProjects("server-a\u0000profile-a")).resolves.toEqual([]);
  });
});

function memoryLocalState(database: IDBDatabase): LocalState {
  const LocalStateConstructor = LocalState as unknown as new (database: IDBDatabase) => LocalState;
  return new LocalStateConstructor(database);
}

function shortcut(code: string, key?: string): AppShortcutCombo {
  return {
    code,
    ...(key === undefined ? {} : { key }),
    meta: false,
    ctrl: true,
    alt: false,
    shift: false
  };
}

function memoryPreferenceDatabase(initial?: unknown): {
  readonly database: IDBDatabase;
  readonly failNextPut: () => void;
  readonly readUiRecord: () => unknown;
} {
  const records = new Map<IDBValidKey, unknown>();
  if (initial !== undefined) records.set("ui", initial);
  let rejectNextPut = false;
  const database = {
    transaction(): IDBTransaction {
      const writes = new Map<IDBValidKey, unknown>();
      let failed = false;
      let settled = false;
      let scheduled = false;
      function finish() {
        if (scheduled || settled) return;
        scheduled = true;
        setTimeout(() => {
          if (settled) return;
          settled = true;
          if (failed) {
            transaction.error = new DOMException("preference write failed", "AbortError");
            transaction.onabort?.(new Event("abort"));
          } else {
            for (const [key, value] of writes) records.set(key, value);
            transaction.oncomplete?.(new Event("complete"));
          }
        }, 0);
      }
      const transaction = {
        error: null as DOMException | null,
        oncomplete: null as ((event: Event) => void) | null,
        onabort: null as ((event: Event) => void) | null,
        onerror: null as ((event: Event) => void) | null,
        commit: finish,
        abort() { failed = true; finish(); },
        objectStore(): IDBObjectStore {
          return {
            get(key: IDBValidKey): IDBRequest<unknown> {
              const request = {
                result: undefined as unknown,
                error: null as DOMException | null,
                onsuccess: null as ((event: Event) => void) | null,
                onerror: null as ((event: Event) => void) | null
              };
              queueMicrotask(() => {
                request.result = writes.has(key) ? writes.get(key) : records.get(key);
                request.onsuccess?.(new Event("success"));
                finish();
              });
              return request as unknown as IDBRequest<unknown>;
            },
            put(value: unknown, key?: IDBValidKey): IDBRequest<IDBValidKey> {
              if (key === undefined) throw new Error("The in-memory preference store requires a key.");
              writes.set(key, value);
              failed ||= rejectNextPut;
              rejectNextPut = false;
              finish();
              return {} as IDBRequest<IDBValidKey>;
            }
          } as IDBObjectStore;
        }
      };
      return transaction as unknown as IDBTransaction;
    }
  } as unknown as IDBDatabase;
  return {
    database,
    failNextPut: () => { rejectNextPut = true; },
    readUiRecord: () => records.get("ui")
  };
}
