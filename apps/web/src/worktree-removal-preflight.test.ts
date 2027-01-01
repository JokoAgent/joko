import { afterEach, describe, expect, test, vi } from "vitest";

import {
  peerWorktreeArchiveBlocker,
  prefetchWorktreeRemovalPreflight,
  resetWorktreeRemovalPreflightCache,
  sameWorktreeRemovalSummary,
  resolveWorktreeRemovalPreflight,
  summarizeWorktreeRemovalPreflights,
  summarizeSessionArchivePreflights
} from "./worktree-removal-preflight.js";
import type { SessionView } from "./model.js";

afterEach(() => resetWorktreeRemovalPreflightCache());

describe("worktree removal preflight", () => {
  test("always refreshes exact automation bindings and never reuses a cached dirty result", async () => {
    const read = vi.fn(async () => ({ hasWorktree: true, gitOperation: false, dirty: true,
      activeBoundScheduleCount: 1, activeBoundScheduleNames: ["Nightly"], archiveConfirmation: "a".repeat(64) }));
    await resolveWorktreeRemovalPreflight("owner", "task", read);
    const summary = await summarizeSessionArchivePreflights(["task", "task"], read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ dirty: 1, activeBoundScheduleCount: 1,
      activeBoundScheduleNames: ["Nightly"], archiveConfirmations: { task: "a".repeat(64) }, archiveUnavailable: false });
    read.mockRejectedValueOnce(new Error("offline"));
    expect(await summarizeSessionArchivePreflights(["task"], read)).toMatchObject({ archiveUnavailable: true, unknown: 1 });
  });

  test("counts paused Git checkouts inside dirty worktrees without counting another task twice", async () => {
    const read = async (id: string) => ({ hasWorktree: true, dirty: id !== "clean", gitOperation: id === "merge",
      activeBoundScheduleCount: 0, activeBoundScheduleNames: [], archiveConfirmation: "a".repeat(64) });
    const selection = ["dirty", "merge", "merge", "clean"];
    const expected = { dirty: 2, clean: 1, gitOperationCount: 1, unknown: 0 };
    expect(await summarizeSessionArchivePreflights(selection, read)).toMatchObject(expected);
    expect(await summarizeWorktreeRemovalPreflights("owner", selection, read)).toEqual({
      ...expected, checkoutStates: { dirty: "dirty", merge: "git-operation", clean: "clean" }
    });
  });

  test("rechecks the original checkouts before deletion even inside the dirty prefetch interval", async () => {
    let merging = "";
    const read = vi.fn(async (id: string) => ({ hasWorktree: true, dirty: true, gitOperation: id === merging }));
    await resolveWorktreeRemovalPreflight("owner", "a", read);
    const initial = await summarizeWorktreeRemovalPreflights("owner", ["a", "b"], read, "initial");
    expect(read).toHaveBeenCalledTimes(2);
    merging = "a";
    const first = await summarizeWorktreeRemovalPreflights("owner", ["a", "b"], read);
    expect(read).toHaveBeenCalledTimes(4);
    expect(sameWorktreeRemovalSummary(initial, first)).toBe(false);
    merging = "b";
    const second = await summarizeWorktreeRemovalPreflights("owner", ["a", "b"], read);
    expect(sameWorktreeRemovalSummary(first, second)).toBe(false);
    expect(sameWorktreeRemovalSummary(second, await summarizeWorktreeRemovalPreflights("owner", ["b", "a"], read))).toBe(true);
  });

  test("bounds stalled archive queries and aborts their original reader", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const result = summarizeSessionArchivePreflights(["task"], async (_id, active) => {
        signal = active;
        return new Promise<never>(() => undefined);
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await result).toMatchObject({ archiveUnavailable: true, unknown: 1 });
      expect(signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  test("reuses only a settled dirty preview and scopes it to the connected owner", async () => {
    const read = vi.fn(async () => ({ hasWorktree: true, gitOperation: false, dirty: true }));

    expect(await resolveWorktreeRemovalPreflight("owner-a", "session-a", read)).toBe("dirty");
    expect(await resolveWorktreeRemovalPreflight("owner-a", "session-a", read)).toBe("dirty");
    expect(read).toHaveBeenCalledTimes(1);

    expect(await resolveWorktreeRemovalPreflight("owner-b", "session-a", read)).toBe("dirty");
    expect(read).toHaveBeenCalledTimes(2);
  });

  test.each([
    [{ hasWorktree: false, gitOperation: false, dirty: false }, "clean"],
    [{ hasWorktree: true, gitOperation: false, dirty: false }, "clean"]
  ] as const)("rechecks a settled non-dirty preview %#", async (preview, expected) => {
    const read = vi.fn(async () => preview);
    prefetchWorktreeRemovalPreflight("owner", "session", read);
    await Promise.resolve();

    expect(await resolveWorktreeRemovalPreflight("owner", "session", read)).toBe(expected);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("keeps failures unknown and summarizes each task identity once", async () => {
    const read = vi.fn(async (sessionId: string) => {
      if (sessionId === "unknown") throw new Error("offline");
      return { hasWorktree: true, gitOperation: false, dirty: sessionId === "dirty" };
    });

    expect(await summarizeWorktreeRemovalPreflights(
      "owner",
      ["clean", "dirty", "unknown", "dirty"],
      read
    )).toEqual({ clean: 1, dirty: 1, gitOperationCount: 0, unknown: 1,
      checkoutStates: { clean: "clean", dirty: "dirty", unknown: "unknown" } });
    expect(read).toHaveBeenCalledTimes(3);
    expect(await resolveWorktreeRemovalPreflight("owner", "unknown", read)).toBe("unknown");
    expect(read).toHaveBeenCalledTimes(4);
  });

  test("fails closed for an impossible preview and a synchronous reader failure", async () => {
    expect(await resolveWorktreeRemovalPreflight("owner", "impossible", async () => ({
      hasWorktree: false, gitOperation: false,
      dirty: true
    }))).toBe("unknown");
    expect(await resolveWorktreeRemovalPreflight("owner", "throw", () => {
      throw new Error("transport setup failed");
    })).toBe("unknown");
  });

  test("blocks ordinary unarchive for archived collaboration Worker sessions while allowing ordinary task unarchive", () => {
    const archivedWorker = { id: "w-1", archived: true, collaborationWorker: true } as unknown as SessionView;
    const archivedOrdinary = { id: "s-1", archived: true } as unknown as SessionView;
    expect(peerWorktreeArchiveBlocker(archivedWorker, false)).toBe("session.collaborationWorkerRestoreUnavailable");
    expect(peerWorktreeArchiveBlocker(archivedOrdinary, false)).toBeUndefined();
  });
});
