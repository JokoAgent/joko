import { describe, expect, it } from "vitest";

import {
  groupAlertWindow,
  taskAlertAddress,
  taskAlertWindow,
  SessionWindowRegistry,
  partnerWindowOwnerMayRequest,
  sessionWindowOwnerMayRequest
} from "../src/session-window-owner.js";

describe("task application-window owner", () => {
  it("matches the active task across renderer counters but never across node, owner, stream or task generations", () => {
    const key = ["work", "node", "13", "3", "task", "original device", null];
    const target = taskAlertAddress(JSON.stringify(key))!;
    const windows = { isFocused: () => false, isMinimized: () => false, isDestroyed: () => false, webContents: { isDestroyed: () => false } };
    const entry = { window: windows, owner: { profileId: "work", sessionId: "task" }, lastFocus: 0, booting: false,
      sessions: [JSON.stringify([...key.slice(0, 6), 9])] };
    expect(taskAlertWindow([entry], target)).toBe(windows);
    for (const [i, other] of ["another", "other", "14", "4", "other-task", "replacement", -1].entries()) {
      const sessions = [JSON.stringify(key.map((value, index) => i === index ? other : value))];
      expect(taskAlertWindow([{ ...entry, sessions }], target)).toBeUndefined();
    }
    const empty = { ...entry, sessions: [] };
    expect(taskAlertWindow([empty], target)).toBeUndefined();
    expect(taskAlertWindow([{ ...empty, booting: true }], target)).toBe(windows);
    const companion = { ...entry, owner: { kind: "private", profileId: "work", conversationId: "bot", serverId: "node" } } as const;
    expect(taskAlertWindow([companion], target, "bot")).toBe(windows);
    expect(taskAlertWindow([companion], target, "elsewhere")).toBeUndefined();
    expect(taskAlertWindow([{ ...companion, owner: { ...companion.owner, kind: "group" } }], target, "bot")).toBeUndefined();
    expect(taskAlertWindow([{ ...companion, sessions: [], booting: true }], target)).toBeUndefined();
    expect(taskAlertWindow([{ ...companion, sessions: [], booting: true }], target, "bot")).toBe(windows);
    for (const invalid of ["invalid", "[]", JSON.stringify([...key, "extra"]), JSON.stringify(key.slice(1))]) {
      expect(taskAlertAddress(invalid)).toBeUndefined();
    }
  });

  it("ranks only live windows on the selected group and node by focus, visibility and last focus", () => {
    const target = { kind: "group", profileId: "work", serverId: "node", conversationId: "network:host:room",
      messageLink: "joko://partner-group/network%3Ahost%3Aroom?server=node&message=msg&sequence=3&thread=root" } as const;
    const candidate = (lastFocus: number, focused = false, minimized = false) => ({
      lastFocus, owner: { ...target, messageLink: undefined },
      window: { isFocused: () => focused, isMinimized: () => minimized, isDestroyed: () => false, webContents: { isDestroyed: () => false } }
    });
    const first = candidate(1), recent = candidate(2), focused = candidate(0, true), mini = candidate(3, false, true);
    const invalid = [{ profileId: "personal" }, { serverId: "other" }, { conversationId: "network:join:room" },
      { kind: "private" as const }].map(change => ({ ...focused, owner: { ...first.owner, ...change } }));
    invalid.push({ ...focused, window: { ...focused.window, isDestroyed: () => true } },
      { ...focused, window: { ...focused.window, webContents: { isDestroyed: () => true } } });
    expect(groupAlertWindow(invalid, target)).toBeUndefined();
    expect(groupAlertWindow([...invalid, first, recent, mini], target)).toBe(recent.window);
    expect(groupAlertWindow([recent, focused, mini], target)).toBe(focused.window);
    expect(groupAlertWindow([mini], target)).toBe(mini.window);
  });

  it("restricts Partner opens and drops to the sender's profile and bound node", () => {
    const owner = { kind: "private", profileId: "work", serverId: "original", conversationId: "pat" } as const;
    const group = { ...owner, kind: "group", conversationId: "team" } as const;
    const task = { profileId: "work", sessionId: "main" };
    expect(partnerWindowOwnerMayRequest(undefined, undefined, owner)).toBe(true);
    expect(partnerWindowOwnerMayRequest(task, undefined, group)).toBe(true);
    expect(partnerWindowOwnerMayRequest(undefined, owner, group)).toBe(true);
    expect(partnerWindowOwnerMayRequest(task, undefined, { ...owner, profileId: "other" })).toBe(false);
    expect(partnerWindowOwnerMayRequest(undefined, owner, { ...group, serverId: "replaced" })).toBe(false);
    expect(partnerWindowOwnerMayRequest(undefined, owner, { ...group, profileId: "other" })).toBe(false);
    expect(partnerWindowOwnerMayRequest(undefined, undefined, { ...group, conversationId: "" })).toBe(false);
  });

  it("registers independent native instances of the same task without an artificial count limit", () => {
    const registry = new SessionWindowRegistry<ReturnType<typeof nativeWindow>, object>();
    const owner = { profileId: "profile-a", sessionId: "task-one" };
    const windows = Array.from({ length: 33 }, (_, index) => nativeWindow(index + 1));
    const records = windows.map(window => registry.register(window, owner));
    expect([...registry.values()]).toEqual(windows); expect(records.map(record => record.draftSlot)).toEqual(windows.map((_, index) => index));
    expect(records.every(record => Object.isFrozen(record.owner))).toBe(true);
    expect(registry.ownerForContents(windows[0]!.webContents)).toEqual(owner);
    expect(registry.contextForContents(windows[1]!.webContents)).toEqual({ ...owner, draftSlot: 1 });
    expect(registry.register(windows[1]!, owner)).toBe(records[1]);
    registry.retire(windows[0]!);
    expect(registry.has(1)).toBe(false); expect(registry.hasContents(windows[0]!.webContents)).toBe(false);
    expect(registry.contextForContents(windows[1]!.webContents)?.draftSlot).toBe(1);
    expect(registry.register(nativeWindow(34), owner).draftSlot).toBe(0);
    registry.clear(); expect([...registry.values()]).toEqual([]); expect(registry.hasContents(windows[1]!.webContents)).toBe(false);
  });

  it("allows a primary owner to select a profile but fences child windows to their bound profile", () => {
    const requested = { profileId: "profile-a", sessionId: "task-two" } as const;
    expect(sessionWindowOwnerMayRequest(undefined, requested)).toBe(true);
    expect(sessionWindowOwnerMayRequest({ profileId: "profile-a", sessionId: "task-one" }, requested)).toBe(true);
    expect(sessionWindowOwnerMayRequest({ profileId: "profile-b", sessionId: "task-one" }, requested)).toBe(false);
  });

  it("rejects malformed owner components before creating a private key", () => {
    const registry = new SessionWindowRegistry<ReturnType<typeof nativeWindow>, object>();
    expect(() => registry.register(nativeWindow(1), { profileId: " profile", sessionId: "task" }))
      .toThrow("Task window owner is invalid.");
    expect(sessionWindowOwnerMayRequest(undefined, { profileId: "profile", sessionId: "" })).toBe(false);
  });

  it("keeps slots separate by profile and task and ignores a late retired instance with a reused native ID", () => {
    const registry = new SessionWindowRegistry<ReturnType<typeof nativeWindow>, object>(), first = nativeWindow(1), sibling = nativeWindow(2);
    const owner = { profileId: "profile-a", sessionId: "task-one" };
    registry.register(first, owner); registry.register(sibling, owner);
    expect(registry.register(nativeWindow(3), { profileId: "profile-b", sessionId: owner.sessionId }).draftSlot).toBe(0);
    expect(registry.register(nativeWindow(4), { profileId: owner.profileId, sessionId: "task-two" }).draftSlot).toBe(0);
    const replacement = nativeWindow(1); expect(registry.register(replacement, owner).draftSlot).toBe(0);
    registry.retire(first);
    expect(registry.get(1)).toBe(replacement); expect(registry.ownerForContents(first.webContents)).toBeUndefined();
    expect(registry.contextForContents(replacement.webContents)).toEqual({ ...owner, draftSlot: 0 });
    expect(registry.contextForContents(sibling.webContents)).toEqual({ ...owner, draftSlot: 1 });
    expect(() => registry.register(replacement, { ...owner, sessionId: "other" })).toThrow("cannot change");
  });

  it("retires captured native contents after destroyed getters become unavailable without touching a sibling", () => {
    const registry = new SessionWindowRegistry<ReturnType<typeof nativeWindow>, object>(), contents = {}, sibling = nativeWindow(2);
    let destroyed = false;
    const window = { id: 1, get webContents() { if (destroyed) throw new Error("Destroyed native window"); return contents; }, isDestroyed: () => destroyed };
    const owner = { profileId: "profile", sessionId: "task" };
    registry.register(window, owner); registry.register(sibling, owner); destroyed = true;
    expect(() => registry.retire(window)).not.toThrow(); expect(registry.has(1)).toBe(false); expect(registry.hasContents(contents)).toBe(false);
    expect(registry.contextForContents(sibling.webContents)).toEqual({ ...owner, draftSlot: 1 });
  });
});

function nativeWindow(id: number) { return { id, webContents: {}, isDestroyed: () => false }; }
