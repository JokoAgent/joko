// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAXIMUM_SESSION_SPLIT_PANES,
  addSessionSplit,
  clearSessionSplitLayoutForTests,
  normalizeSessionSplitLayout,
  readSessionSplitLayout,
  reconcileSessionSplit,
  removeSessionSplit,
  replaceSessionSplit,
  resizeSessionSplit,
  sessionSplitPanes,
  sessionSplitSessionIds,
  splitPaneId,
  conversationPane,
  writeSessionSplitLayout
} from "./session-split-layout.js";

describe("session split layout", () => {
  beforeEach(() => {
    localStorage.clear();
    clearSessionSplitLayoutForTests();
    vi.restoreAllMocks();
  });

  it("builds a recursive four-side tree and collapses unary branches", () => {
    let layout = addSessionSplit({}, "session-b", "session-a", "right");
    layout = addSessionSplit(layout, "session-c", "session-b", "bottom");
    layout = addSessionSplit(layout, "session-d", "session-c", "left");
    expect(sessionSplitPanes(layout.root).map((pane) => pane.sessionId)).toEqual([
      "session-a",
      "session-b",
      "session-d",
      "session-c"
    ]);
    layout = removeSessionSplit(layout, "session-b");
    expect(sessionSplitPanes(layout.root).map((pane) => pane.sessionId)).toEqual([
      "session-a",
      "session-d",
      "session-c"
    ]);
    layout = removeSessionSplit(layout, "session-a");
    layout = removeSessionSplit(layout, "session-d");
    expect(layout).toEqual({});
  });

  it("keeps authenticated group destinations distinct from same-id tasks across edits and cold restore", () => {
    const group = { kind: "group", source: "computer-a", id: "same" } as const;
    const remote = { ...group, id: "network:join-1:room-1" };
    const pair = addSessionSplit({}, group, "same", "left");
    const id = splitPaneId(conversationPane(pair, group)!);
    expect(id).not.toBe("same");
    expect(sessionSplitSessionIds(pair)).toEqual(["same"]);
    const layout = addSessionSplit(pair, remote, id, "right");
    expect(addSessionSplit(layout, { ...remote }, "same", "bottom")).toBe(layout);
    expect(sessionSplitPanes(layout.root)).toHaveLength(3);
    writeSessionSplitLayout("computer-a", layout);
    clearSessionSplitLayoutForTests();
    const restored = readSessionSplitLayout("computer-a");
    expect(restored).toEqual(layout);
    expect(reconcileSessionSplit(restored, new Set(["same"]))).toBe(restored);
    expect(reconcileSessionSplit(restored, new Set())).toEqual({});
    const replaced = replaceSessionSplit(restored, id, "new-task");
    expect(conversationPane(replaced, group)).toBeUndefined();
    expect(sessionSplitSessionIds(replaced)).toEqual(["new-task", "same"]);
    const closed = removeSessionSplit(restored, id);
    expect(sessionSplitSessionIds(closed)).toEqual(["same"]);
    expect(conversationPane(closed, remote)?.conversation).toEqual(remote);
    expect(removeSessionSplit(closed, "same")).toEqual({});
    const partner = { kind: "remote", source: "computer-b", id: "same" } as const;
    const mixed = addSessionSplit(restored, partner, id, "bottom");
    expect(sessionSplitSessionIds(mixed)).toEqual(["same"]);
    writeSessionSplitLayout("computer-a", mixed);
    clearSessionSplitLayoutForTests();
    expect(readSessionSplitLayout("computer-a")).toEqual(mixed);
    expect(conversationPane(mixed, partner)?.key).not.toBe(conversationPane(mixed, group)?.key);
  });

  it("rejects malformed, ambiguous or authority-bearing conversation destinations on cold restore", () => {
    const group = { kind: "group", source: "computer-a", id: "network:host:room-1" } as const;
    const pair = addSessionSplit({}, group, "same", "left");
    for (const change of [{ id: "network:host:" }, { id: "" }, { source: " " }, { credential: "no" }, { kind: "session" }]) {
      const raw = JSON.parse(JSON.stringify({ version: 1, root: pair.root }));
      Object.assign(raw.root.first.conversation, change);
      expect(normalizeSessionSplitLayout(raw)).toEqual({});
    }
    const raw = JSON.parse(JSON.stringify({ version: 1, root: pair.root }));
    raw.root.second.sessionId = splitPaneId(conversationPane(pair, group)!);
    expect(normalizeSessionSplitLayout(raw)).toEqual({});
  });

  it("rejects duplicates, missing anchors, and panes beyond the bounded maximum", () => {
    let layout = addSessionSplit({}, "session-2", "session-1", "right");
    expect(addSessionSplit(layout, "session-2", "session-1", "left")).toBe(layout);
    expect(addSessionSplit(layout, "session-3", "missing", "left")).toBe(layout);
    for (let index = 3; index <= MAXIMUM_SESSION_SPLIT_PANES; index += 1) {
      layout = addSessionSplit(layout, `session-${index}`, "session-1", "right");
    }
    expect(sessionSplitPanes(layout.root)).toHaveLength(MAXIMUM_SESSION_SPLIT_PANES);
    expect(addSessionSplit(layout, "session-overflow", "session-1", "right")).toBe(layout);
  });

  it("clamps resize, replaces only a unique pane, and reconciles deleted sessions", () => {
    let layout = addSessionSplit({}, "session-b", "session-a", "bottom");
    const splitKey = layout.root?.key ?? "";
    layout = resizeSessionSplit(layout, splitKey, 99);
    expect(layout.root?.kind === "split" ? layout.root.ratio : undefined).toBe(0.9);
    layout = replaceSessionSplit(layout, "session-b", "session-c");
    expect(sessionSplitPanes(layout.root).map((pane) => pane.sessionId)).toEqual(["session-a", "session-c"]);
    expect(replaceSessionSplit(layout, "session-a", "session-c")).toBe(layout);
    expect(reconcileSessionSplit(layout, new Set(["session-c"]))).toEqual({});
  });

  it("rejects persisted trees outside the current complete shape", () => {
    const corrupt = {
      version: 1,
      root: {
        kind: "split",
        key: "same",
        axis: "column",
        ratio: -5,
        first: { kind: "pane", key: "same", sessionId: " session-a " },
        second: {
          kind: "split",
          key: "same",
          ratio: Number.NaN,
          first: { kind: "pane", key: "p", sessionId: "session-a" },
          second: { kind: "pane", key: "p", sessionId: "session-b" }
        }
      }
    };
    expect(normalizeSessionSplitLayout(corrupt)).toEqual({});
    expect(normalizeSessionSplitLayout({ version: 2, root: corrupt.root })).toEqual({});
    expect(normalizeSessionSplitLayout({ root: corrupt.root })).toEqual({});
  });

  it("partitions layouts by owner and retains an in-memory fallback when storage is blocked", () => {
    const layoutA = addSessionSplit({}, "session-b", "session-a", "right");
    writeSessionSplitLayout("owner-a", layoutA);
    expect(sessionSplitPanes(readSessionSplitLayout("owner-a").root)).toHaveLength(2);
    expect(readSessionSplitLayout("owner-b")).toEqual({});

    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    writeSessionSplitLayout("owner-c", layoutA);
    expect(setItem).toHaveBeenCalled();
    expect(sessionSplitPanes(readSessionSplitLayout("owner-c").root)).toHaveLength(2);
  });
});
