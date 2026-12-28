import { describe, expect, it } from "vitest";
import type { SessionAttentionView, SessionView, TimelineHistoryCursorView } from "./model.js";
import { SessionNotificationTracker, shouldDispatchSessionNotifications } from "./session-notifications.js";

function cursor(sequence: bigint): TimelineHistoryCursorView {
  return { opaqueToken: `cursor-${sequence}`, sequence, generation: 3n };
}

function attention(kind: SessionAttentionView["kind"], sequence: bigint, unread = true): SessionAttentionView {
  return {
    kind,
    unread,
    subjectCursor: cursor(sequence - 1n),
    attentionCursor: cursor(sequence),
    readThroughCursor: cursor(sequence - 1n),
    updatedAt: Number(sequence)
  };
}

function session(id: string, value?: SessionAttentionView): SessionView {
  return {
    id,
    backendId: "backend",
    targetId: "target",
    name: `Task ${id}`,
    state: "idle",
    pinned: false,
    archived: false,
    generation: 3n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    ...(value === undefined ? {} : { attention: value }),
    updatedAt: 1
  };
}

describe("session notification tracker", () => {
  it("consumes muted completions by sidebar project without losing errors, requests or dialogue tasks", () => {
    const tracker = new SessionNotificationTracker();
    const muted = new Set(["project", "target"]);
    tracker.observe("owner", []);
    const placed = (kind: SessionAttentionView["kind"], sequence: bigint) =>
      ({ ...session("one", attention(kind, sequence)), projectId: "project" });
    expect(tracker.observe("owner", [placed("done", 1n)], muted)).toEqual([]);
    expect(tracker.observe("owner", [placed("done", 1n)])).toEqual([]);
    expect(tracker.observe("owner", [placed("error", 2n)], muted)).toMatchObject([{ kind: "error" }]);
    expect(tracker.observe("owner", [placed("awaiting", 3n)], muted)).toMatchObject([{ kind: "awaiting" }]);
    expect(tracker.observe("owner", [session("one", attention("done", 4n))], muted)).toMatchObject([{ kind: "done" }]);
  });
  it("consumes hidden activity without notifying or replaying the old edge on reveal", () => {
    const tracker = new SessionNotificationTracker();
    tracker.observe("owner", []);
    const task = { ...session("background", attention("done", 10n)), hidden: true };
    expect(tracker.observe("owner", [task])).toEqual([]);
    expect(tracker.observe("owner", [{ ...task, hidden: false }])).toEqual([]);
    expect(tracker.observe("owner", [{ ...task, hidden: false, attention: attention("error", 11n) }])).toHaveLength(1);
  });
  it("dispatches only through an enabled Desktop host while the window is unfocused", () => {
    expect(shouldDispatchSessionNotifications({ enabled: true, desktopAvailable: true, windowFocused: false })).toBe(true);
    expect(shouldDispatchSessionNotifications({ enabled: false, desktopAvailable: true, windowFocused: false })).toBe(false);
    expect(shouldDispatchSessionNotifications({ enabled: true, desktopAvailable: false, windowFocused: false })).toBe(false);
    expect(shouldDispatchSessionNotifications({ enabled: true, desktopAvailable: true, windowFocused: true })).toBe(false);
  });

  it("does not deliver a manual unread mark as a new task completion", () => {
    const tracker = new SessionNotificationTracker();
    tracker.observe("owner", [session("task", attention("done", 10n, false))]);
    expect(tracker.observe("owner", [session("task", { ...attention("done", 12n), manualUnread: true })])).toEqual([]);
    expect(tracker.observe("owner", [session("task", attention("done", 14n))])).toMatchObject([{ sessionId: "task", kind: "done" }]);
  });

  it("seeds each owner without replaying durable unread attention", () => {
    const tracker = new SessionNotificationTracker();
    expect(tracker.observe("owner-a", [session("old", attention("done", 10n))])).toEqual([]);
    expect(tracker.observe("owner-b", [session("other-old", attention("error", 11n))])).toEqual([]);
  });

  it("emits each new durable attention edge once", () => {
    const tracker = new SessionNotificationTracker();
    expect(tracker.observe("owner", [session("one")])).toEqual([]);

    const done = session("one", attention("done", 20n));
    expect(tracker.observe("owner", [done])).toEqual([
      { sessionId: "one", title: "Task one", kind: "done" }
    ]);
    expect(tracker.observe("owner", [done])).toEqual([]);

    const awaiting = session("one", attention("awaiting", 21n));
    expect(tracker.observe("owner", [awaiting])).toEqual([
      { sessionId: "one", title: "Task one", kind: "awaiting" }
    ]);
  });

  it("consumes read edges and does not replay them when marked unread again", () => {
    const tracker = new SessionNotificationTracker();
    tracker.observe("owner", [session("one")]);
    tracker.observe("owner", [session("one", attention("error", 30n, false))]);
    expect(tracker.observe("owner", [session("one", attention("error", 30n, true))])).toEqual([]);
  });

  it.each(["done", "error"] as const)("keeps one %s notification as its acknowledgement cursor advances", (kind) => {
    const tracker = new SessionNotificationTracker();
    const terminal = attention(kind, 50n);
    tracker.observe("owner", [session("task")]);
    expect(tracker.observe("owner", [session("task", terminal)])).toEqual([
      { sessionId: "task", title: "Task task", kind }
    ]);

    const settled = { ...terminal, attentionCursor: cursor(51n), updatedAt: 51 };
    expect(tracker.observe("owner", [session("task", settled)])).toEqual([]);
    expect(tracker.observe("owner", [session("task", { ...settled, unread: false })])).toEqual([]);
    expect(tracker.observe("owner", [session("task", { ...settled, attentionCursor: cursor(52n) })])).toEqual([]);
    expect(tracker.observe("owner", [session("task", attention(kind, 60n))])).toHaveLength(1);
  });

  it("notifies for a newly-created task after the initial snapshot and prunes deleted identities", () => {
    const tracker = new SessionNotificationTracker();
    tracker.observe("owner", []);
    expect(tracker.observe("owner", [session("new", attention("done", 40n))])).toHaveLength(1);
    tracker.observe("owner", []);
    expect(tracker.observe("owner", [session("new", attention("done", 40n))])).toHaveLength(1);
  });
});
