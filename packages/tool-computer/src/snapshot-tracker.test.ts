import { describe, expect, it } from "vitest";

import {
  ComputerWindowSnapshotTracker,
  DesktopCaptureTracker,
  MAX_DESKTOP_CAPTURE_AGE_MS,
  MAX_DESKTOP_CAPTURES_PER_SESSION,
  SNAPSHOT_MAX_AGE_MS,
  isReusablePostcheckState
} from "./snapshot-tracker.js";

describe("ComputerWindowSnapshotTracker carryForward and isReusablePostcheckState", () => {
  it("retains focus risk across identical postchecks until the original window is retired or replaced", () => {
    const tracker = new ComputerWindowSnapshotTracker();
    const observation = tracker.record(5, 6);
    tracker.record(5, 7);
    tracker.recordSecureFocus(observation, "uncertain");
    expect(tracker.carryForward(observation, 5, 6, "replacement")).toBe(true);
    expect(tracker.hasSecureFocus(5, undefined, true)).toBe(true);
    expect(tracker.hasSecureFocus(5, 6, false)).toBe(false);
    expect(tracker.hasSecureFocus(5, 7, true)).toBe(false);
    expect(tracker.hasSecureFocus(4, undefined, true)).toBe(false);
    tracker.recordSecureFocus(observation, "focused");
    expect(tracker.hasSecureFocus(5, undefined, false)).toBe(true);
    tracker.record(5, 6);
    expect(tracker.hasSecureFocus(5, undefined, true)).toBe(false);
    tracker.recordSecureFocus(tracker.record(5, 6), "focused");
    tracker.invalidate(5, 6);
    expect(tracker.hasSecureFocus(5, 6, true)).toBe(false);
  });

  it("recognizes no_change and value-only diffs while rejecting structural or failed postchecks", () => {
    expect(isReusablePostcheckState({ ok: true, since_status: "no_change" })).toBe(true);
    expect(isReusablePostcheckState({
      ok: true,
      diff: { added: 0, removed: 0, summary: '~ [1] AXTextField "Search" = "query"\n~ [2] AXCheckBox value=1' }
    })).toBe(true);
    expect(isReusablePostcheckState({
      ok: true,
      since_status: "diff",
      diff_counts: { added: 0, removed: 0 },
      tree_diff: '~ [3] AXPopUpButton = "Monthly"'
    })).toBe(true);

    expect(isReusablePostcheckState({ ok: false, since_status: "no_change" })).toBe(false);
    expect(isReusablePostcheckState({ ok: true, degraded: true, since_status: "no_change" })).toBe(false);
    expect(isReusablePostcheckState({
      ok: true,
      diff: { added: 1, removed: 0, summary: "+ [4] AXButton \"Submit\"" }
    })).toBe(false);
    expect(isReusablePostcheckState({
      ok: true,
      diff: { added: 0, removed: 0, summary: "~ [1] AXGroup\n  reindexed: [2] -> [3]" }
    })).toBe(false);
    expect(isReusablePostcheckState({
      ok: true,
      diff: { added: 0, removed: 0, summary: "- [2] AXStaticText \"Loading\"" }
    })).toBe(false);
    expect(isReusablePostcheckState({ ok: true, tree_markdown: "[0] Button" })).toBe(false);
  });

  it("carries forward valid snapshots, marks carried: true, remaps driver snapshot tokens, and rejects expired or mismatched carry", () => {
    let clock = 1_000;
    const tracker = new ComputerWindowSnapshotTracker(() => "tok", () => clock);
    const snapId = tracker.record(50, 9, "s00000001", { query: "form" });
    tracker.registerAlias(snapId, "s00000001");
    const elementKey = tracker.registerElement(snapId, "s00000001:4", 4, { x: 20, y: 30 }, false)!;

    expect(tracker.validate(snapId, 50, 9)).toEqual({ ok: true });
    expect(tracker.isCarried(snapId)).toBe(false);

    tracker.invalidate(50, 9);
    expect(tracker.validate(snapId, 50, 9)).toEqual({
      ok: false,
      reason: "superseded",
      latestSnapshotId: undefined
    });

    expect(tracker.carryForward(snapId, 99, 9)).toBe(false);
    expect(tracker.carryForward(snapId, 50, 10)).toBe(false);
    expect(tracker.carryForward("unknown-snap", 50, 9)).toBe(false);

    clock += 5_000;
    expect(tracker.carryForward(snapId, 50, 9, "s00000002")).toBe(true);
    expect(tracker.isCarried(snapId)).toBe(true);
    expect(tracker.validate(snapId, 50, 9)).toEqual({ ok: true, carried: true });
    expect(tracker.reference(snapId)).toMatchObject({
      snapshotId: snapId,
      processId: 50,
      windowId: 9,
      driverSnapshotId: "s00000002",
      carried: true
    });
    expect(tracker.element(elementKey)).toMatchObject({
      snapshotId: snapId,
      token: "s00000002:4",
      index: 4
    });

    clock += SNAPSHOT_MAX_AGE_MS + 1;
    tracker.invalidate(50, 9);
    expect(tracker.carryForward(snapId, 50, 9)).toBe(false);
  });
});

describe("DesktopCaptureTracker", () => {
  it("enforces TTL, supersession, session cap, coordinate bounds, Retina scaling, and post-action invalidation", () => {
    let clock = 10_000;
    let idSeq = 0;
    const tracker = new DesktopCaptureTracker({
      idFactory: () => `cap${++idSeq}`,
      now: () => clock
    });

    expect(tracker.validate(undefined)).toEqual({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      reason: "unknown_capture"
    });
    expect(tracker.validate("missing")).toEqual({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      reason: "unknown_capture"
    });

    const first = tracker.record({
      driverCaptureId: "drv-1",
      frameWidth: 1440,
      frameHeight: 900,
      coordinateWidth: 2880,
      coordinateHeight: 1800,
      scaleFactor: 2
    });
    expect(first.captureId).toBe("drv-1");

    const scaled = tracker.resolvePoint(first.captureId, 2879, 900);
    expect(scaled).toMatchObject({
      ok: true,
      point: { x: 1440, y: 450 }
    });

    expect(tracker.resolvePoint(first.captureId, -1, 10)).toEqual({
      ok: false,
      errorCode: "COORDINATE_OUT_OF_CAPTURE",
      reason: "coordinate_out_of_bounds"
    });
    expect(tracker.resolvePoint(first.captureId, 2880, 10)).toEqual({
      ok: false,
      errorCode: "COORDINATE_OUT_OF_CAPTURE",
      reason: "coordinate_out_of_bounds"
    });
    expect(tracker.resolvePoint(first.captureId, 10, 1800)).toEqual({
      ok: false,
      errorCode: "COORDINATE_OUT_OF_CAPTURE",
      reason: "coordinate_out_of_bounds"
    });

    // Post-action invalidation forces a fresh get_desktop_state.
    tracker.invalidate("primary");
    expect(tracker.resolvePoint(first.captureId, 100, 100)).toEqual({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      reason: "superseded_capture"
    });

    // Expiry check (> 5 minutes).
    const expiring = tracker.record({
      frameWidth: 1920,
      frameHeight: 1080,
      coordinateWidth: 1920,
      coordinateHeight: 1080
    });
    clock += MAX_DESKTOP_CAPTURE_AGE_MS + 1;
    expect(tracker.validate(expiring.captureId)).toEqual({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      reason: "expired_capture",
      latestCaptureId: expiring.captureId
    });

    // Per-session cap eviction (MAX_DESKTOP_CAPTURES_PER_SESSION = 8).
    const recordedIds: string[] = [];
    for (let i = 0; i < MAX_DESKTOP_CAPTURES_PER_SESSION + 2; i += 1) {
      clock += 10;
      recordedIds.push(
        tracker.record({
          frameWidth: 800,
          frameHeight: 600,
          coordinateWidth: 800,
          coordinateHeight: 600
        }).captureId
      );
    }
    expect(tracker.validate(recordedIds[0])).toMatchObject({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      reason: "unknown_capture"
    });
    expect(tracker.validate(recordedIds.at(-2))).toMatchObject({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      reason: "superseded_capture"
    });
    expect(tracker.validate(recordedIds.at(-1))).toMatchObject({ ok: true });
  });
});
