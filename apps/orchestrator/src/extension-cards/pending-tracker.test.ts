import { describe, expect, it } from "vitest";
import {
  EXTENSION_CARD_PENDING_ACCEPTED_MAX_MS,
  EXTENSION_CARD_PENDING_LEGACY_MS,
  EXTENSION_CARD_PENDING_SLOW_MS,
  EXTENSION_CARD_PENDING_UNCONFIRMED_MS,
  extensionCardPendingFromProto,
  extensionCardPendingToProto,
  readExtensionCardPendingLabel,
} from "@joko/contracts";
import { CardActionPendingTracker, type CardActionPendingChange } from "./pending-tracker.js";
import { sanitizeExtensionCardHtml } from "./sanitizer.js";

function createHarness() {
  let now = 1_000;
  let seq = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const changes: CardActionPendingChange[] = [];
  const tracker = new CardActionPendingTracker({
    now: () => now,
    newClickId: () => `click_id_${String(++seq).padStart(4, "0")}`,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: handle => {
      timers.delete(handle as number);
    },
    onChange: change => {
      changes.push(change);
    },
  });
  const advanceBy = (ms: number) => {
    const target = now + ms;
    while (true) {
      let earliest: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of timers.entries()) {
        if (entry[1].at <= target && (!earliest || entry[1].at < earliest[1].at)) earliest = entry;
      }
      if (!earliest) break;
      timers.delete(earliest[0]);
      now = earliest[1].at;
      earliest[1].fn();
    }
    now = target;
  };
  return { tracker, changes, advanceBy, setNow: (value: number) => { now = value; } };
}

describe("CardActionPendingTracker and sanitizer pending-label support", () => {
  it("sanitizes data-joko-pending-label only on valid actions and strips control characters", () => {
    const clean = sanitizeExtensionCardHtml(
      `<button data-joko-action="merge_pr" data-joko-pending-label="  Merging\u0007\nPR...  ">Merge</button>` +
      `<button data-joko-pending-label="Orphan">No Action</button>`,
    );
    expect(clean.ok).toBe(true);
    if (!clean.ok) return;
    expect(clean.html).toContain(`data-joko-pending-label="Merging PR..."`);
    expect(clean.html).not.toContain("Orphan");
    expect(readExtensionCardPendingLabel(clean.html, "merge_pr")).toBe("Merging PR...");

    const truncated = sanitizeExtensionCardHtml(
      `<button data-joko-action="long_act" data-joko-pending-label="${"A".repeat(48)}">Go</button>`,
    );
    expect(truncated.ok).toBe(true);
    if (!truncated.ok) return;
    expect(readExtensionCardPendingLabel(truncated.html, "long_act")).toBe("A".repeat(32));
  });

  it("transitions labeled actions pending -> slow (4s) -> unconfirmed (45s) and unlocks after unconfirmed", () => {
    const { tracker, advanceBy } = createHarness();
    const clickId = tracker.begin({
      callId: "card-1",
      spawnCallId: "card-1::sp1",
      extensionId: "ext.demo",
      sessionId: "sess-1",
      actionId: "send_mail",
      label: "Sending...",
    });
    expect(tracker.isLocked("card-1")).toBe(true);
    expect(tracker.view("card-1")).toEqual({ clickId, actionId: "send_mail", label: "Sending...", phase: "pending" });

    advanceBy(EXTENSION_CARD_PENDING_SLOW_MS - 1);
    expect(tracker.view("card-1")?.phase).toBe("pending");
    advanceBy(1);
    expect(tracker.view("card-1")?.phase).toBe("slow");
    expect(tracker.isLocked("card-1")).toBe(true);

    advanceBy(EXTENSION_CARD_PENDING_UNCONFIRMED_MS - EXTENSION_CARD_PENDING_SLOW_MS);
    expect(tracker.view("card-1")?.phase).toBe("unconfirmed");
    expect(tracker.isLocked("card-1")).toBe(false);
  });

  it("handles accepted (5m extension), done, and rejected acks with strict extension ownership", () => {
    const { tracker, advanceBy } = createHarness();
    const clickId = tracker.begin({
      callId: "card-2",
      spawnCallId: "card-2::sp1",
      extensionId: "ext.owner",
      sessionId: "sess-1",
      actionId: "deploy",
      label: "Deploying...",
    });
    // Wrong extension cannot acknowledge another extension's clickId.
    expect(tracker.acknowledge("ext.intruder", { clickId, status: "done" })).toBe(false);
    expect(tracker.view("card-2")?.phase).toBe("pending");

    // Accepted extends unconfirmed deadline to acceptedAt + 5m.
    advanceBy(1_000);
    expect(tracker.acknowledge("ext.owner", { clickId, status: "accepted" })).toBe(true);
    advanceBy(EXTENSION_CARD_PENDING_UNCONFIRMED_MS);
    expect(tracker.view("card-2")?.phase).toBe("slow");
    expect(tracker.isLocked("card-2")).toBe(true);

    // Rejected unlocks and stores bounded note; subsequent done does not erase rejection.
    expect(tracker.acknowledge("ext.owner", { clickId, status: "rejected", note: "  Branch\u0000protected  " })).toBe(true);
    expect(tracker.view("card-2")).toEqual({
      clickId,
      actionId: "deploy",
      label: "Deploying...",
      phase: "rejected",
      note: "Branch protected",
    });
    expect(tracker.isLocked("card-2")).toBe(false);
    expect(tracker.acknowledge("ext.owner", { clickId, status: "done" })).toBe(true);
    expect(tracker.view("card-2")?.phase).toBe("rejected");

    // Accepted timeout still expires at 5m if not finished.
    const click2 = tracker.begin({
      callId: "card-3",
      spawnCallId: "card-3::sp1",
      extensionId: "ext.owner",
      sessionId: "sess-1",
      actionId: "sync",
      label: "Syncing...",
    });
    expect(tracker.acknowledge("ext.owner", { clickId: click2, status: "accepted" })).toBe(true);
    advanceBy(EXTENSION_CARD_PENDING_ACCEPTED_MAX_MS);
    expect(tracker.view("card-3")?.phase).toBe("unconfirmed");
    expect(tracker.acknowledge("ext.owner", { clickId: click2, status: "done" })).toBe(true);
    expect(tracker.view("card-3")).toBeNull();
  });

  it("clears pending only when card update answers it (or spawn card updates), and expires unlabeled clicks after 8s", () => {
    const { tracker, advanceBy } = createHarness();
    tracker.begin({
      callId: "card-4",
      spawnCallId: "card-4::sp1",
      extensionId: "ext.demo",
      sessionId: "sess-1",
      actionId: "approve",
      label: "Approving...",
    });
    // Still offers enabled approve button -> unrelated update does not prematurely clear.
    tracker.cardUpdated("card-4", `<button data-joko-action="approve" data-joko-pending-label="Approving...">Approve</button>`);
    expect(tracker.view("card-4")?.phase).toBe("pending");

    // Disabled or removed action clears pending.
    tracker.cardUpdated("card-4", `<button data-joko-action="approve" disabled>Approved</button>`);
    expect(tracker.view("card-4")).toBeNull();

    // Unlabeled action does not lock and expires after legacy 8s.
    tracker.begin({
      callId: "card-5",
      spawnCallId: "card-5::sp1",
      extensionId: "ext.demo",
      sessionId: "sess-1",
      actionId: "refresh",
    });
    expect(tracker.isLocked("card-5")).toBe(false);
    advanceBy(EXTENSION_CARD_PENDING_LEGACY_MS);
    expect(tracker.view("card-5")).toBeNull();

    // Proto roundtrip preserves all pending fields accurately.
    const wire = extensionCardPendingToProto({
      clickId: "click_id_9999",
      actionId: "merge",
      label: "Merging...",
      phase: "rejected",
      note: "Check failed",
    });
    expect(extensionCardPendingFromProto(wire)).toEqual({
      clickId: "click_id_9999",
      actionId: "merge",
      label: "Merging...",
      phase: "rejected",
      note: "Check failed",
    });
  });
});
