import { describe, expect, it } from "vitest";
import { Code, ConnectError } from "@connectrpc/connect";

import { emptySnapshot, type InteractionView, type SessionView, type TargetView } from "./model.js";
import { liveInboxSources } from "./task-inbox-sources.js";
import {
  DEFAULT_SIDEBAR_OWNER_LAYOUT,
  SIDEBAR_DIALOGUE_FILTER_ID,
  advanceSidebarViewedPriority,
  createSidebarDoneAttentionVisibilityState,
  createSidebarViewedPriorityState,
  filterSidebarSessions,
  holdSidebarViewedPriorityRank,
  liveAwaitingSessionIds,
  manualSidebarOrderAfterVisibleReorder,
  normalizeManualSidebarOrder,
  normalizeSidebarOwnerLayouts,
  normalizeSidebarDisplayPreferences,
  normalizeSidebarSessionInfoFields,
  promoteNewPinnedSidebarIds,
  projectSidebarReadAttention,
  reconcileSidebarDoneAttentionVisibility,
  retrySessionAttentionAcknowledgement,
  SessionAttentionAcknowledgementRetryTracker,
  sessionAttentionAcknowledgementKey,
  sessionAttentionAcknowledgementRetryDelayMs,
  sidebarContentFilterCount,
  sidebarGroupIndicatorState,
  sidebarAttentionReadKey,
  sidebarSessionIndicatorState,
  sidebarSessionNaturalPriority,
  sidebarOwnerLayoutFor,
  sortSidebarSessions,
  sortSidebarTargets,
  toggleSidebarProjectFilter,
  toggleSidebarSessionInfoField,
  visibleSidebarAttention,
  viewerAttentionCursor,
  viewerAttentionCursorWhenHistoryReady,
  withSidebarDisplayPreferences,
  withSidebarOwnerLayout
} from "./sidebar-layout.js";

describe("owner-scoped sidebar layout", () => {
  it("keeps the empty project preference independent across task and Inbox reloads", () => {
    const tasks = normalizeSidebarDisplayPreferences({ hideEmptyProjects: true, inboxDisplayFilters: { hideEmptyProjects: "true" } });
    expect(tasks.hideEmptyProjects).toBe(true);
    expect(tasks.inboxDisplayFilters?.hideEmptyProjects).toBeUndefined();
    const inbox = withSidebarDisplayPreferences(tasks, { listMode: "inbox", inboxDisplayFilters: { hideEmptyProjects: true, lastActivity: "7d" } });
    const restored = normalizeSidebarDisplayPreferences(JSON.parse(JSON.stringify(withSidebarDisplayPreferences(inbox, {
      listMode: "tasks", hideEmptyProjects: false
    }))));
    expect(restored.hideEmptyProjects).toBeUndefined();
    expect(restored.inboxDisplayFilters).toMatchObject({ hideEmptyProjects: true, lastActivity: "7d" });
    expect(withSidebarDisplayPreferences(restored, { inboxDisplayFilters: { hideEmptyProjects: false } }).inboxDisplayFilters)
      .toEqual({ lastActivity: "7d", backendId: "all" });
  });

  it("keeps a missing collapsed avatar choice separate from an explicit no for each owner", () => {
    const list = { compact: true, collapsed: true, icons: false };
    let layouts = withSidebarOwnerLayout({}, "first", { partnerList: list });
    layouts = withSidebarOwnerLayout(layouts, "second", { partnerList: { ...list, collapsedAvatars: false } });
    const restore = normalizeSidebarOwnerLayouts(JSON.parse(JSON.stringify(layouts)));
    expect(sidebarOwnerLayoutFor(restore, "first").partnerList).toStrictEqual(list);
    expect(sidebarOwnerLayoutFor(restore, "second").partnerList?.collapsedAvatars).toBe(false);
    expect(sidebarOwnerLayoutFor(withSidebarOwnerLayout(restore, "first", {
      partnerList: { ...list, collapsedAvatars: true }
    }), "first").partnerList?.collapsedAvatars).toBe(true);
  });

  it("restores legacy task filters and merges Inbox changes in their original mode and owner", () => {
    let display = normalizeSidebarDisplayPreferences({ status: "archived", backendId: "pi", lastActivity: "1d" });
    expect(display.listMode).toBe("tasks");
    display = withSidebarDisplayPreferences(display, { listMode: "inbox", inboxDisplayFilters: { backendId: "codex" } });
    display = withSidebarDisplayPreferences(display, { inboxDisplayFilters: { lastActivity: "7d" } });
    expect(normalizeSidebarDisplayPreferences(display)).toMatchObject({ listMode: "inbox", status: "archived", backendId: "pi", lastActivity: "1d",
      inboxDisplayFilters: { backendId: "codex", lastActivity: "7d" } });

    let layouts = withSidebarOwnerLayout({}, "first", { projectFilter: ["task-project"], hideMessagingTasks: true });
    layouts = withSidebarOwnerLayout(layouts, "first", { inboxSourceFilters: { projectFilter: ["inbox-project"], taskSource: "plugins" } });
    layouts = withSidebarOwnerLayout(layouts, "first", { inboxSourceFilters: { hideScheduledTasks: true }, collapsedInboxSections: ["working"] });
    layouts = withSidebarOwnerLayout(layouts, "first", { inboxSourceFilters: { taskSource: undefined } });
    const restored = normalizeSidebarOwnerLayouts(layouts);
    expect(sidebarOwnerLayoutFor(restored, "first")).toMatchObject({ projectFilter: ["task-project"], hideMessagingTasks: true,
      inboxSourceFilters: { projectFilter: ["inbox-project"], hideScheduledTasks: true }, collapsedInboxSections: ["working"] });
    expect(sidebarOwnerLayoutFor(restored, "first").inboxSourceFilters?.taskSource).toBeUndefined();
    expect(sidebarOwnerLayoutFor(restored, "second")).toEqual(DEFAULT_SIDEBAR_OWNER_LAYOUT);
  });

  it("persists only task-list source categories for the current owner and counts them independently", () => {
    const saved = withSidebarOwnerLayout({}, "owner-a", { taskSource: "plugins", projectFilter: ["target"] });
    const restored = normalizeSidebarOwnerLayouts({ ...saved, "owner-b": { taskSource: { installationId: "foreign" } } });
    const filters = normalizeSidebarDisplayPreferences({});
    expect(sidebarContentFilterCount({ ...filters, ...sidebarOwnerLayoutFor(restored, "owner-a") })).toBe(2);
    expect(sidebarOwnerLayoutFor(restored, "owner-b")).toEqual(DEFAULT_SIDEBAR_OWNER_LAYOUT);
    const changed = withSidebarOwnerLayout(restored, "owner-b", { taskSource: "ordinary" });
    expect(sidebarOwnerLayoutFor(changed, "owner-a").taskSource).toBe("plugins");
    expect(sidebarOwnerLayoutFor(changed, "owner-b").taskSource).toBe("ordinary");
    const cleared = withSidebarOwnerLayout(changed, "owner-b", { taskSource: undefined });
    expect(sidebarOwnerLayoutFor(cleared, "owner-b")).toEqual(DEFAULT_SIDEBAR_OWNER_LAYOUT);
    expect(sidebarContentFilterCount({ ...filters, ...sidebarOwnerLayoutFor(cleared, "owner-b") })).toBe(0);
  });

  it("only hides schedule-created rows for an owner that explicitly opted in", () => {
    const restored = normalizeSidebarOwnerLayouts({
      enabled: { hideScheduledTasks: true, taskSource: "plugins" },
      other: { hideScheduledTasks: "true" }
    });
    const enabled = sidebarOwnerLayoutFor(restored, "enabled");
    expect(sidebarContentFilterCount({ ...normalizeSidebarDisplayPreferences({}), ...enabled })).toBe(2);
    expect(sidebarOwnerLayoutFor(restored, "other")).toEqual(DEFAULT_SIDEBAR_OWNER_LAYOUT);
    const off = withSidebarOwnerLayout(restored, "enabled", { hideScheduledTasks: false });
    expect(sidebarOwnerLayoutFor(off, "enabled")).toEqual({ ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "plugins" });
  });

  it("keeps each Orchestrator owner's custom order and collapsed projects isolated", () => {
    const first = withSidebarOwnerLayout({}, "owner-a", {
      manualProjectOrder: ["target-b", "target-a"],
      collapsedProjectIds: ["target-b"],
      collapsedDialogue: true
    });
    const both = withSidebarOwnerLayout(first, "owner-b", { manualPinnedOrder: ["session-a"] });

    expect(sidebarOwnerLayoutFor(both, "owner-a")).toMatchObject({
      manualProjectOrder: ["target-b", "target-a"],
      collapsedProjectIds: ["target-b"],
      collapsedDialogue: true
    });
    expect(sidebarOwnerLayoutFor(both, "owner-b")).toEqual({
      ...DEFAULT_SIDEBAR_OWNER_LAYOUT,
      manualPinnedOrder: ["session-a"]
    });
    expect(sidebarOwnerLayoutFor(both, "missing")).toBe(DEFAULT_SIDEBAR_OWNER_LAYOUT);
  });

  it("retains separate plugin installations with the same ID in owner-scoped source settings", () => {
    const one = { profileScope: '"profile-one\\u0000authority-one"', installationId: "same" };
    const two = { profileScope: '"profile-two\\u0000authority-two"', installationId: "same" };
    const restored = normalizeSidebarOwnerLayouts({ first: { taskSource: [one, one, two, { ...one, profileScope: "bad\nprofile" }], hideMessagingTasks: true },
      second: { taskSource: [{ installationId: "unscoped" }], hideMessagingTasks: "true" } });
    expect(sidebarOwnerLayoutFor(restored, "first")).toMatchObject({ taskSource: [one, two], hideMessagingTasks: true });
    expect(sidebarOwnerLayoutFor(restored, "second")).toEqual(DEFAULT_SIDEBAR_OWNER_LAYOUT);
  });

  it("stores separate creator and derived task choices without retaining labels or malformed owners", () => {
    const original = { profileScope: "original", partnerId: "same" }, other = { ...original, profileScope: "other" };
    const invalid = { ...original, profileScope: "bad\nowner" };
    const restored = normalizeSidebarOwnerLayouts({ first: { hideTaskCreated: true, creators: [original, { ...original, name: "private" }, invalid, other],
      inboxSourceFilters: { creators: "none", hideTaskCreated: "true" } }, second: { creators: [invalid] } });
    const layout = sidebarOwnerLayoutFor(restored, "first");
    expect(layout.creators).toEqual([original, other]);
    expect(layout.hideTaskCreated).toBe(true);
    expect(layout.inboxSourceFilters?.creators).toBe("none");
    expect(layout.inboxSourceFilters?.hideTaskCreated).toBeUndefined();
    expect(sidebarOwnerLayoutFor(restored, "second").creators).toBeUndefined();
  });

  it("rejects malformed persisted values and bounds opaque identity arrays", () => {
    const restored = normalizeSidebarOwnerLayouts({
      owner: {
        manualProjectOrder: ["target-a", "target-a", "", "bad\nidentity", "target-b"],
        manualPinnedOrder: null,
        collapsedProjectIds: ["target-b"]
      },
      "bad\nowner": { groupBy: "flat" }
    });

    expect(restored).toEqual({
      owner: {
        ...DEFAULT_SIDEBAR_OWNER_LAYOUT,
        manualProjectOrder: ["target-a", "target-b"],
        collapsedProjectIds: ["target-b"]
      }
    });
  });

  it("keeps display choices global", () => {
    expect(normalizeSidebarDisplayPreferences({
      status: "all",
      backendId: "backend-a",
      lastActivity: "7d",
      groupBy: "flat",
      groupDialogue: false,
      groupDevice: false,
      showDeviceStrip: true,
      sortBy: "priority",
      projectOrder: "custom",
      mainViewMode: "text",
      pinnedViewMode: "card",
      sessionInfoFields: ["cost", "time", "cost", "pr", "worktree", "unknown"]
    })).toEqual({
      status: "all",
      listMode: "tasks",
      backendId: "backend-a",
      lastActivity: "7d",
      groupBy: "flat",
      groupDialogue: false,
      groupDevice: false,
      showDeviceStrip: true,
      sortBy: "priority",
      projectOrder: "custom",
      mainViewMode: "text",
      pinnedViewMode: "card",
      sessionInfoFields: ["cost", "time", "pr", "worktree"]
    });
  });

  it("accepts only the current created-time sort preference", () => {
    expect(normalizeSidebarDisplayPreferences({ sortBy: "created" }).sortBy).toBe("created");
    expect(normalizeSidebarDisplayPreferences({ sortBy: "creation" }).sortBy).toBe("recency");
  });

  it("defaults display density safely and keeps explicit empty or user-ordered session information", () => {
    expect(normalizeSidebarDisplayPreferences({ mainViewMode: "tiles", pinnedViewMode: "tiles" })).toMatchObject({
      mainViewMode: "list",
      pinnedViewMode: "text",
      sessionInfoFields: ["time"]
    });
    expect(normalizeSidebarSessionInfoFields([])).toEqual([]);
    expect(normalizeSidebarSessionInfoFields(["tokens", "cost", "tokens", null, "pr", "worktree"]))
      .toEqual(["tokens", "cost", "pr", "worktree"]);

    const withoutTime = toggleSidebarSessionInfoField(["time", "tokens"], "time");
    expect(withoutTime).toEqual(["tokens"]);
    expect(toggleSidebarSessionInfoField(withoutTime, "time")).toEqual(["tokens", "time"]);
  });

  it("filters only the main list and keeps project selection non-empty", () => {
    const now = Date.parse("2026-08-27T00:00:00.000Z");
    const project = { ...session("project", "idle", now - 1_000), backendId: "backend-a", projectId: "target-a" };
    const old = { ...session("old", "idle", now - 8 * 86_400_000), backendId: "backend-a", projectId: "target-a" };
    const dialogue = { ...session("dialogue", "idle", now - 1_000), backendId: "backend-a" };
    const other = { ...session("other", "idle", now - 1_000), backendId: "backend-b", projectId: "target-a" };
    expect(filterSidebarSessions([project, old, dialogue, other], {
      backendId: "backend-a",
      lastActivity: "7d",
      projectFilter: ["target-a"]
    }, now).map((candidate) => candidate.id)).toEqual(["project"]);
    const display = normalizeSidebarDisplayPreferences({ backendId: ["backend-b", null, "backend-a", "backend-b", "all"],
      inboxDisplayFilters: { backendId: ["backend-b", {}] } });
    expect(display.backendId).toEqual(["backend-b", "backend-a"]);
    expect(display.inboxDisplayFilters?.backendId).toBe("backend-b");
    expect(filterSidebarSessions([project, old, dialogue, other], {
      ...display, lastActivity: "7d", projectFilter: ["target-a"]
    }, now).map(candidate => candidate.id)).toEqual(["project", "other"]);
    expect(toggleSidebarProjectFilter("all", "target-a")).toEqual(["target-a"]);
    expect(toggleSidebarProjectFilter(["target-a"], "target-a")).toBe("all");
  });

  it("filters hidden project membership as Dialogue without changing strict created order", () => {
    const hidden = new Set(["target-hidden"]);
    const olderDialogue = { ...session("dialogue", "idle", 90), createdAt: 10 };
    const hiddenProject = { ...session("hidden-project", "idle", 10), projectId: "target-hidden", createdAt: 30 };
    const visibleProject = { ...session("visible-project", "idle", 100), projectId: "target-visible", createdAt: 40 };
    const filtered = filterSidebarSessions([olderDialogue, hiddenProject, visibleProject], {
      backendId: "all",
      lastActivity: "all",
      projectFilter: [SIDEBAR_DIALOGUE_FILTER_ID]
    }, 1_000, hidden);

    expect(filtered.map((candidate) => candidate.id)).toEqual(["dialogue", "hidden-project"]);
    expect(sortSidebarSessions(filtered, "created").map((candidate) => candidate.id))
      .toEqual(["hidden-project", "dialogue"]);
    expect(hiddenProject.projectId).toBe("target-hidden");
  });
});

describe("filtered manual sidebar ordering", () => {
  it("reconciles removals and appends new projects in discovery order", () => {
    expect(normalizeManualSidebarOrder(
      ["removed", "target-c", "target-a", "target-c"],
      ["target-a", "target-b", "target-c", "target-d"]
    )).toEqual(["target-c", "target-a", "target-b", "target-d"]);
  });

  it("reorders only visible slots so archive/search-hidden projects restore exactly", () => {
    expect(manualSidebarOrderAfterVisibleReorder(
      ["active-a", "archived-a", "active-b", "archived-b"],
      ["active-a", "archived-a", "active-b", "archived-b"],
      ["active-b", "active-a"]
    )).toEqual(["active-b", "archived-a", "active-a", "archived-b"]);

    expect(manualSidebarOrderAfterVisibleReorder(
      ["active-b", "archived-a", "active-a", "archived-b"],
      ["active-a", "archived-a", "active-b", "archived-b"],
      ["archived-b", "archived-a"]
    )).toEqual(["active-b", "archived-b", "active-a", "archived-a"]);
  });

  it("promotes a re-pinned task and keeps every other pinned rank stable", () => {
    expect(promoteNewPinnedSidebarIds(
      ["pin-a", "pin-b", "pin-c"],
      ["pin-a", "pin-b", "pin-c"],
      ["pin-c"]
    )).toEqual(["pin-c", "pin-a", "pin-b"]);
  });
});

describe("sidebar task sorting", () => {
  it("orders by creation time without letting later activity move a task", () => {
    const olderCreated = { ...session("older-created", "idle", 900), createdAt: 10 };
    const newerB = { ...session("newer-b", "idle", 20), createdAt: 30 };
    const newerA = { ...session("newer-a", "idle", 10), createdAt: 30 };

    expect(sortSidebarSessions([olderCreated, newerB, newerA], "created").map((item) => item.id))
      .toEqual(["newer-a", "newer-b", "older-created"]);
    expect(sortSidebarSessions([
      { ...olderCreated, updatedAt: 10_000 },
      newerB,
      newerA
    ], "created").map((item) => item.id)).toEqual(["newer-a", "newer-b", "older-created"]);
  });

  it("uses typed unread awaiting/error, unread done, running, then rest without state guesses", () => {
    const sessions = [
      session("idle-new", "idle", 40),
      session("running", "running", 10),
      { ...session("awaiting", "waiting", 5), attention: attention("awaiting", true, 21n) },
      { ...session("error", "error", 6), attention: attention("error", true, 22n) },
      {
        ...session("done-unread", "idle", 2),
        attention: attention("done", true, 20n)
      },
      session("idle-old", "idle", 20),
      session("raw-waiting-read", "waiting", 30),
      session("raw-error-read", "error", 25)
    ];

    expect(sortSidebarSessions(sessions, "recency").map((item) => item.id)).toEqual([
      "idle-new", "raw-waiting-read", "raw-error-read", "idle-old", "running", "error", "awaiting", "done-unread"
    ]);
    expect(sortSidebarSessions(sessions, "priority").map((item) => item.id)).toEqual([
      "error", "awaiting", "done-unread", "running", "idle-new", "raw-waiting-read", "raw-error-read", "idle-old"
    ]);
    expect(sidebarSessionNaturalPriority(session("waiting", "waiting", 1))).toBe(3);
    expect(sidebarSessionNaturalPriority(session("error", "error", 1))).toBe(3);
  });

  it("orders project rows by activity/priority until custom order takes authority", () => {
    const targets = [target("a"), target("b"), target("c")];
    const sessions = [
      { ...session("a-new", "idle", 50), targetId: "a", projectId: "a", createdAt: 10 },
      { ...session("b-waiting", "waiting", 10), targetId: "b", projectId: "b", createdAt: 30, attention: attention("awaiting", true, 30n) },
      { ...session("c-running", "running", 40), targetId: "c", projectId: "c", createdAt: 20 }
    ];

    expect(sortSidebarTargets(targets, sessions, "recency", "activity", []).map((item) => item.id)).toEqual(["a", "c", "b"]);
    expect(sortSidebarTargets(targets, sessions, "created", "activity", []).map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(sortSidebarTargets(targets, sessions, "priority", "activity", []).map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(sortSidebarTargets(targets, sessions, "created", "custom", ["c", "a", "b"]).map((item) => item.id)).toEqual(["c", "a", "b"]);
    expect(sortSidebarTargets(targets, sessions, "priority", "custom", ["c", "a", "b"]).map((item) => item.id)).toEqual(["c", "a", "b"]);
  });

  it("holds a clicked unread completion until leave, then places it at the top of rest", () => {
    const state = createSidebarViewedPriorityState();
    const unreadDone = { ...session("done", "idle", 10), attention: attention("done", true, 40n) };
    const readDone = { ...unreadDone, attention: attention("done", false, 40n) };
    const other = session("other", "idle", 900);

    // Click capture happens before navigation/acknowledgement.
    holdSidebarViewedPriorityRank(state, unreadDone);
    advanceSidebarViewedPriority(state, readDone, 500);
    expect(state.heldPriorityRanks.get(readDone.id)).toBe(1);
    expect(sortSidebarSessions([other, readDone], "priority", {
      viewedSessionId: readDone.id,
      heldPriorityRanks: state.heldPriorityRanks,
      recentlyViewedAtMs: state.recentlyViewedAtMs
    }).map((item) => item.id)).toEqual(["done", "other"]);

    const leaveAt = 1_000;
    advanceSidebarViewedPriority(state, other, leaveAt);
    expect(state.heldPriorityRanks.has(readDone.id)).toBe(false);
    expect(state.recentlyViewedAtMs.get(readDone.id)).toBe(leaveAt);
    expect(sortSidebarSessions([other, readDone], "priority", {
      heldPriorityRanks: state.heldPriorityRanks,
      recentlyViewedAtMs: state.recentlyViewedAtMs,
      viewedSessionId: other.id
    }).map((item) => item.id)).toEqual(["done", "other"]);
  });

  it("captures unread rank for direct routes before applying active suppression", () => {
    const state = createSidebarViewedPriorityState();
    const done = { ...session("direct-done", "idle", 10), attention: attention("done", true, 41n) };
    advanceSidebarViewedPriority(state, done, 100);
    expect(state.heldPriorityRanks.get(done.id)).toBe(1);

    const activeDoneAgain = { ...done, attention: attention("done", true, 42n) };
    advanceSidebarViewedPriority(state, activeDoneAgain, 200);
    expect(state.heldPriorityRanks.get(done.id)).toBe(1);
  });

  it("does not capture a hidden done rank on click or direct route before the 500ms reveal", () => {
    const done = { ...session("hidden-done", "idle", 10), attention: attention("done", true, 43n) };
    const visibility = createSidebarDoneAttentionVisibilityState();
    const hidden = reconcileSidebarDoneAttentionVisibility(visibility, [done], 1_000);
    const context = { visibleDoneAttentionKeys: hidden.visibleAttentionKeys };

    const clicked = createSidebarViewedPriorityState();
    holdSidebarViewedPriorityRank(clicked, done, context);
    expect(clicked.heldPriorityRanks.get(done.id)).toBe(3);

    const direct = createSidebarViewedPriorityState();
    advanceSidebarViewedPriority(direct, done, 1_100, context);
    expect(direct.heldPriorityRanks.get(done.id)).toBe(3);
    advanceSidebarViewedPriority(direct, session("other", "idle", 20), 1_200, context);
    expect(direct.recentlyViewedAtMs.has(done.id)).toBe(false);
  });

  it("does not reorder rest tasks merely because they were browsed", () => {
    const state = createSidebarViewedPriorityState();
    const older = session("older", "idle", 10);
    const newer = session("newer", "idle", 20);
    advanceSidebarViewedPriority(state, older, 100);
    advanceSidebarViewedPriority(state, newer, 200);
    expect(state.recentlyViewedAtMs.has(older.id)).toBe(false);
    expect(sortSidebarSessions([older, newer], "priority", {
      heldPriorityRanks: state.heldPriorityRanks,
      recentlyViewedAtMs: state.recentlyViewedAtMs,
      viewedSessionId: newer.id
    }).map((item) => item.id)).toEqual(["newer", "older"]);
  });

  it("suppresses active normal attention synchronously while preserving error and click-held rank", () => {
    const done = { ...session("done", "idle", 10), attention: attention("done", true, 50n) };
    const awaiting = { ...session("awaiting", "waiting", 20), attention: attention("awaiting", true, 51n) };
    const error = { ...session("error", "error", 30), attention: attention("error", true, 52n) };
    expect(sidebarSessionNaturalPriority(done, { viewedSessionId: done.id })).toBe(3);
    expect(sidebarSessionNaturalPriority(awaiting, { viewedSessionId: awaiting.id })).toBe(3);
    expect(sidebarSessionNaturalPriority(error, { viewedSessionId: error.id })).toBe(0);
    expect(viewerAttentionCursor(done)).toEqual(done.attention?.attentionCursor);
    expect(viewerAttentionCursor(awaiting)).toEqual(awaiting.attention?.attentionCursor);
    expect(viewerAttentionCursor(error)).toBeUndefined();

    const state = createSidebarViewedPriorityState();
    holdSidebarViewedPriorityRank(state, done);
    advanceSidebarViewedPriority(state, done, 100);
    expect(state.heldPriorityRanks.get(done.id)).toBe(1);
  });

  it("acknowledges only after exact history initialization and bounds transient retries", () => {
    const done = { ...session("done", "idle", 10), attention: attention("done", true, 50n) };
    const ready = {
      sessionId: done.id,
      generation: 7n,
      initialized: true,
      loading: false
    };
    expect(viewerAttentionCursorWhenHistoryReady(done, 7n, ready, true)).toEqual(done.attention?.attentionCursor);
    expect(viewerAttentionCursorWhenHistoryReady(done, 7n, ready, false)).toBeUndefined();
    expect(viewerAttentionCursorWhenHistoryReady(done, 8n, ready, true)).toBeUndefined();
    expect(viewerAttentionCursorWhenHistoryReady(done, 7n, { ...ready, sessionId: "other" }, true)).toBeUndefined();
    expect(viewerAttentionCursorWhenHistoryReady(done, 7n, { ...ready, initialized: false }, true)).toBeUndefined();
    expect(viewerAttentionCursorWhenHistoryReady(done, 7n, { ...ready, loading: true }, true)).toBeUndefined();
    expect(viewerAttentionCursorWhenHistoryReady(done, 7n, { ...ready, error: "failed" }, true)).toBeUndefined();

    const cursor = done.attention?.attentionCursor;
    if (cursor === undefined) throw new Error("Expected attention cursor");
    const key = sessionAttentionAcknowledgementKey("server-a", "profile-a", done.id, 7n, cursor);
    expect(sessionAttentionAcknowledgementKey("server-a", "profile-a", done.id, 7n, cursor)).toBe(key);
    expect(new Set([
      key,
      sessionAttentionAcknowledgementKey("server-b", "profile-a", done.id, 7n, cursor),
      sessionAttentionAcknowledgementKey("server-a", "profile-b", done.id, 7n, cursor),
      sessionAttentionAcknowledgementKey("server-a", "profile-a", "other", 7n, cursor),
      sessionAttentionAcknowledgementKey("server-a", "profile-a", done.id, 8n, cursor),
      sessionAttentionAcknowledgementKey("server-a", "profile-a", done.id, 7n, { ...cursor, generation: cursor.generation + 1n }),
      sessionAttentionAcknowledgementKey("server-a", "profile-a", done.id, 7n, { ...cursor, sequence: cursor.sequence + 1n }),
      sessionAttentionAcknowledgementKey("server-a", "profile-a", done.id, 7n, { ...cursor, opaqueToken: `${cursor.opaqueToken}-next` })
    ]).size).toBe(8);

    expect(retrySessionAttentionAcknowledgement(new Error("transport reset"))).toBe(true);
    expect(retrySessionAttentionAcknowledgement({ code: "revision_conflict" })).toBe(false);
    expect(retrySessionAttentionAcknowledgement({ code: "generation_mismatch" })).toBe(false);
    for (const code of [Code.PermissionDenied, Code.Unauthenticated, Code.NotFound, Code.FailedPrecondition, "permission_denied"]) {
      expect(retrySessionAttentionAcknowledgement({ code })).toBe(false);
    }
    expect(sessionAttentionAcknowledgementRetryDelayMs(1)).toBe(250);
    expect(sessionAttentionAcknowledgementRetryDelayMs(2)).toBe(500);
    expect(sessionAttentionAcknowledgementRetryDelayMs(99)).toBe(4_000);

    const retry = new SessionAttentionAcknowledgementRetryTracker();
    retry.activate("session\u0000cursor-50");
    expect(retry.begin("session\u0000cursor-50")).toBe(true);
    expect(retry.begin("session\u0000cursor-50")).toBe(false);
    expect(retry.failed("session\u0000cursor-50", new Error("transport reset"))).toBe(250);
    expect(retry.begin("session\u0000cursor-50")).toBe(false);
    expect(retry.release("session\u0000cursor-50")).toBe(true);
    expect(retry.begin("session\u0000cursor-50")).toBe(true);
    retry.succeeded("session\u0000cursor-50");
    expect(retry.begin("session\u0000cursor-50")).toBe(false);

    retry.activate("session\u0000cursor-51");
    expect(retry.begin("session\u0000cursor-51")).toBe(true);
    expect(retry.failed("session\u0000cursor-51", { code: "revision_conflict" })).toBeUndefined();
    expect(retry.begin("session\u0000cursor-51")).toBe(false);
    retry.activate(undefined);
    expect(retry.release("session\u0000cursor-51")).toBe(false);
  });

  it("keeps viewed completion clear across delayed snapshots and leaves newer or rebound attention visible", () => {
    const task = { ...session("task", "idle", 10), attention: attention("done", true, 50n) };
    const cursors = new Map([[sidebarAttentionReadKey(task), task.attention.attentionCursor]]);
    const earlier = { ...task, attention: attention("done", true, 49n) };
    const newer = { ...task, attention: attention("done", true, 51n) };
    const error = { ...task, attention: attention("error", true, 49n) };
    const rebound = { ...task, generation: task.generation + 1n };
    const newEpoch = { ...task, attention: { ...task.attention,
      attentionCursor: { ...task.attention.attentionCursor, generation: 99n } } };
    expect(projectSidebarReadAttention([earlier, task, newer, error, rebound, newEpoch], cursors).map(item => item.attention?.unread))
      .toEqual([false, false, true, true, true, true]);
    expect(task.attention.unread).toBe(true);
  });

  it("waits for a fresh projection after a Connect RPC cursor conflict while retrying availability failures", () => {
    const conflict = new ConnectError("The attention projection changed.", Code.Aborted);
    expect(retrySessionAttentionAcknowledgement(conflict)).toBe(false);
    const retry = new SessionAttentionAcknowledgementRetryTracker();
    retry.activate("old-cursor");
    expect(retry.begin("old-cursor")).toBe(true);
    expect(retry.failed("old-cursor", conflict)).toBeUndefined();
    expect(retry.release("old-cursor")).toBe(false);
    expect(retry.begin("old-cursor")).toBe(false);
    retry.activate("new-cursor");
    expect(retry.begin("new-cursor")).toBe(true);
    expect(retry.failed("new-cursor", new ConnectError("The service is unavailable.", Code.Unavailable))).toBe(250);
    expect(retry.release("new-cursor")).toBe(true);
    expect(retry.begin("new-cursor")).toBe(true);
  });

  it("shows a Lead's running Worker in the right slot and clears it when the observation is gone", () => {
    const lead = session("lead", "idle", 1_000);
    const active = { activeCollaborationLeadSessionIds: new Set([lead.id]) };
    expect(sidebarSessionIndicatorState(lead, active)).toBe("running");
    expect(sidebarGroupIndicatorState([lead], active)).toBe("running");
    expect(sidebarSessionIndicatorState({ ...lead, archived: true }, active)).toBeUndefined();
    expect(sidebarSessionIndicatorState(lead)).toBeUndefined();
    expect(lead.state).toBe("idle");
  });

  it("shares the 500ms done visibility gate across priority and indicators", () => {
    const done = { ...session("done", "idle", 10), attention: { ...attention("done", true, 60n), updatedAt: -9_999_999_999 } };
    const running = session("running", "running", 20);
    const awaiting = { ...session("awaiting", "waiting", 30), attention: attention("awaiting", true, 61n) };
    const error = { ...session("error", "error", 40), attention: attention("error", true, 62n) };
    const state = createSidebarDoneAttentionVisibilityState();
    const first = reconcileSidebarDoneAttentionVisibility(state, [done, awaiting, error], 10_000);
    const before = reconcileSidebarDoneAttentionVisibility(state, [done, awaiting, error], 10_499);
    const after = reconcileSidebarDoneAttentionVisibility(state, [done, awaiting, error], 10_500);

    expect(first.nextRevealDelayMs).toBe(500);
    expect(before.nextRevealDelayMs).toBe(1);
    expect(visibleSidebarAttention(done, { visibleDoneAttentionKeys: before.visibleAttentionKeys })).toBeUndefined();
    expect(sidebarSessionNaturalPriority(done, { visibleDoneAttentionKeys: before.visibleAttentionKeys })).toBe(3);
    expect(after.nextRevealDelayMs).toBeUndefined();
    expect(visibleSidebarAttention(done, { visibleDoneAttentionKeys: after.visibleAttentionKeys })).toEqual(done.attention);
    expect(sidebarSessionNaturalPriority(done, { visibleDoneAttentionKeys: after.visibleAttentionKeys })).toBe(1);
    expect(sidebarSessionNaturalPriority(awaiting, { visibleDoneAttentionKeys: first.visibleAttentionKeys })).toBe(0);
    expect(sidebarSessionNaturalPriority(error, { visibleDoneAttentionKeys: first.visibleAttentionKeys })).toBe(0);

    // A running projection arriving before the deadline carries a cleared
    // attention row, so there is no delayed completion left to reveal.
    const runningWithStaleDone = { ...done, state: "running" as const };
    const cancelled = reconcileSidebarDoneAttentionVisibility(state, [runningWithStaleDone], 10_250);
    expect(cancelled.nextRevealDelayMs).toBeUndefined();
    expect(state.observations.size).toBe(0);

    // runChanged(waiting) is published before its authoritative awaiting
    // attention event. It must cancel an already revealed completion so the
    // intermediate snapshot cannot flash or sort as done.
    const revealedState = createSidebarDoneAttentionVisibilityState();
    reconcileSidebarDoneAttentionVisibility(revealedState, [done], 20_000);
    const revealed = reconcileSidebarDoneAttentionVisibility(revealedState, [done], 20_500);
    expect(revealed.visibleAttentionKeys.size).toBe(1);
    const waitingWithStaleDone = { ...done, state: "waiting" as const };
    const waitingFrame = reconcileSidebarDoneAttentionVisibility(revealedState, [waitingWithStaleDone], 20_501);
    expect(waitingFrame.visibleAttentionKeys.size).toBe(0);
    expect(sidebarSessionIndicatorState(waitingWithStaleDone, { visibleDoneAttentionKeys: waitingFrame.visibleAttentionKeys })).toBeUndefined();
    const awaitingAfterWaiting = { ...waitingWithStaleDone, attention: attention("awaiting", true, 63n) };
    expect(sidebarSessionIndicatorState(awaitingAfterWaiting, { visibleDoneAttentionKeys: waitingFrame.visibleAttentionKeys })).toBe("awaiting");

    // Right-slot priority is independent from list priority: running outranks
    // done, while error still outranks awaiting for a collapsed project.
    expect(sidebarSessionIndicatorState(runningWithStaleDone, { visibleDoneAttentionKeys: after.visibleAttentionKeys })).toBe("running");
    const runningWithUnreadError = { ...error, state: "running" as const };
    expect(sidebarSessionIndicatorState(runningWithUnreadError)).toBe("error");
    expect(visibleSidebarAttention(runningWithUnreadError, {})).toEqual(error.attention);
    expect(visibleSidebarAttention(runningWithStaleDone, {})).toEqual(done.attention);
    expect(sidebarGroupIndicatorState([done, running], { visibleDoneAttentionKeys: after.visibleAttentionKeys })).toBe("running");
    expect(sidebarGroupIndicatorState([done], { visibleDoneAttentionKeys: before.visibleAttentionKeys })).toBeUndefined();
    expect(sidebarGroupIndicatorState([done], { visibleDoneAttentionKeys: after.visibleAttentionKeys })).toBe("done");
    expect(sidebarGroupIndicatorState([awaiting, error], { visibleDoneAttentionKeys: first.visibleAttentionKeys })).toBe("error");

    // Remote timestamps cannot bypass or stretch the local monotonic window;
    // a new exact cursor restarts it and is revealed exactly once.
    const sameSubjectNewFence = {
      ...done,
      attention: { ...done.attention!, attentionCursor: { opaqueToken: "cursor-fence", sequence: 69n, generation: 0n } }
    };
    const stableSubjectState = createSidebarDoneAttentionVisibilityState();
    reconcileSidebarDoneAttentionVisibility(stableSubjectState, [done], 30_000);
    reconcileSidebarDoneAttentionVisibility(stableSubjectState, [done], 30_500);
    const stableFence = reconcileSidebarDoneAttentionVisibility(stableSubjectState, [sameSubjectNewFence], 30_501);
    expect(stableFence.nextRevealDelayMs).toBeUndefined();
    expect(visibleSidebarAttention(sameSubjectNewFence, { visibleDoneAttentionKeys: stableFence.visibleAttentionKeys })).toEqual(sameSubjectNewFence.attention);

    const newerDone = {
      ...done,
      attention: {
        ...done.attention!,
        subjectCursor: { opaqueToken: "cursor-new", sequence: 70n, generation: 0n },
        attentionCursor: { opaqueToken: "cursor-new", sequence: 70n, generation: 0n }
      }
    };
    const restarted = reconcileSidebarDoneAttentionVisibility(stableSubjectState, [newerDone], 50_000);
    expect(restarted.nextRevealDelayMs).toBe(500);
    expect(reconcileSidebarDoneAttentionVisibility(stableSubjectState, [newerDone], 50_500).visibleAttentionKeys.size).toBe(1);
    expect(reconcileSidebarDoneAttentionVisibility(stableSubjectState, [newerDone], 500_000).nextRevealDelayMs).toBeUndefined();
  });

  it("keeps tasks with live unanswered interactions or active input handoffs awaiting in sidebar and inbox even after being viewed", () => {
    const viewedInteractionTask: SessionView = {
      ...session("task-question", "idle", 100),
      generation: 3n,
      attention: attention("awaiting", false, 80n)
    };
    const viewedHandoffTask: SessionView = {
      ...session("task-handoff", "running", 110),
      generation: 5n,
      attention: attention("done", false, 81n)
    };
    const staleGenerationTask: SessionView = {
      ...session("task-stale", "idle", 120),
      generation: 4n,
      attention: attention("awaiting", false, 82n)
    };
    const liveQuestion: InteractionView = {
      id: "ask-1",
      sessionId: viewedInteractionTask.id,
      generation: 3n,
      kind: "question",
      title: "Question",
      message: "Pick one",
      options: [],
      fields: [],
      planSteps: [],
      createdAt: 100
    };
    const staleQuestion: InteractionView = {
      ...liveQuestion,
      id: "ask-stale",
      sessionId: staleGenerationTask.id,
      generation: 2n
    };
    const snapshot = {
      ...emptySnapshot(),
      sessions: [viewedInteractionTask, viewedHandoffTask, staleGenerationTask],
      interactions: [liveQuestion, staleQuestion],
      inputHandoffs: [
        {
          requestId: "handoff-live",
          sessionId: viewedHandoffTask.id,
          generation: 5,
          stepNumber: 1
        },
        {
          requestId: "handoff-stale",
          sessionId: staleGenerationTask.id,
          generation: 2,
          stepNumber: 1
        }
      ]
    };

    const awaitingIds = liveAwaitingSessionIds(snapshot);
    expect(awaitingIds).toEqual(new Set(["task-question", "task-handoff"]));
    expect(sidebarSessionNaturalPriority(viewedInteractionTask, {
      viewedSessionId: viewedInteractionTask.id,
      awaitingSessionIds: awaitingIds
    })).toBe(0);
    expect(sidebarSessionIndicatorState(viewedInteractionTask, {
      viewedSessionId: viewedInteractionTask.id,
      awaitingSessionIds: awaitingIds
    })).toBe("awaiting");
    expect(sidebarSessionNaturalPriority(viewedHandoffTask, {
      viewedSessionId: viewedHandoffTask.id,
      awaitingSessionIds: awaitingIds
    })).toBe(0);
    expect(sidebarSessionIndicatorState(viewedHandoffTask, {
      viewedSessionId: viewedHandoffTask.id,
      awaitingSessionIds: awaitingIds
    })).toBe("awaiting");
    expect(sidebarSessionNaturalPriority(staleGenerationTask, {
      viewedSessionId: staleGenerationTask.id,
      awaitingSessionIds: awaitingIds
    })).toBe(3);

    const inboxSources = liveInboxSources(snapshot);
    expect(inboxSources.map((entry) => [entry.session.id, entry.awaiting])).toEqual([
      ["task-question", true],
      ["task-handoff", true],
      ["task-stale", false]
    ]);
  });
});

function session(id: string, state: SessionView["state"], updatedAt: number): SessionView {
  return {
    id,
    backendId: "pi",
    targetId: "target",
    name: id,
    state,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    pinned: false,
    archived: false,
    generation: 0n,
    updatedAt
  };
}

function attention(
  kind: NonNullable<SessionView["attention"]>["kind"],
  unread: boolean,
  sequence: bigint
): NonNullable<SessionView["attention"]> {
  return {
    kind,
    unread,
    subjectCursor: { opaqueToken: `cursor-${sequence}`, sequence, generation: 0n },
    attentionCursor: { opaqueToken: `cursor-${sequence}`, sequence, generation: 0n },
    readThroughCursor: {
      opaqueToken: unread ? "cursor-0" : `cursor-${sequence}`,
      sequence: unread ? 0n : sequence,
      generation: 0n
    },
    updatedAt: Number(sequence)
  };
}

function target(id: string): TargetView {
  return {
    id,
    backendId: "pi",
    name: id,
    workspaceId: `workspace-${id}`,
    revision: 1n,
    workspaceName: id,
    trusted: true,
    pinned: false,
    archived: false
  };
}
