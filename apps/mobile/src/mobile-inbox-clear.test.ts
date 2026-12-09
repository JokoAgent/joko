import { expect, it, vi } from "vitest";
import { MobileInboxClear } from "./mobile-inbox-clear";

it("waits for the final successful disposition when the inbox projection arrives first", async () => {
  const cleared = vi.fn(), tracker = new MobileInboxClear(cleared);
  tracker.observe(["a", "b"]);
  await tracker.act("a", async () => true); tracker.observe(["b"]);
  let settle!: (ok: boolean) => void;
  const last = tracker.act("b", () => new Promise(resolve => { settle = resolve; }));
  tracker.observe([]); expect(cleared).not.toHaveBeenCalled();
  settle(true); await last; tracker.observe([]); expect(cleared).toHaveBeenCalledOnce();
});

it("excludes external departures, cancellations, expired actions, reappearing rows and a retired screen", async () => {
  let now = 0;
  const cleared = vi.fn(), tracker = new MobileInboxClear(cleared, () => now);
  tracker.observe([]); tracker.observe(["external"]); tracker.observe([]);
  tracker.observe(["external", "manual"]); await tracker.act("manual", async () => true); tracker.observe([]);
  tracker.observe(["cancelled"]); await tracker.act("cancelled", async () => false); tracker.observe([]);
  tracker.observe(["old"]); await tracker.act("old", async () => true); now += 30_001; tracker.observe([]);
  tracker.observe(["back", "other"]); await tracker.act("back", async () => true); tracker.observe(["other"]);
  tracker.observe(["back", "other"]); await tracker.act("other", async () => true); tracker.observe([]);
  tracker.observe(["retired"]); const retired = tracker.act("retired", async () => true);
  tracker.observe([]); tracker.reset(); await retired;
  expect(cleared).not.toHaveBeenCalled();
});

it("prunes an earlier external departure while other pending items remain so clearing the final item locally still celebrates", async () => {
  const cleared = vi.fn(), tracker = new MobileInboxClear(cleared);
  tracker.observe(["external-first", "local-final"]);
  // "external-first" departs externally while "local-final" still remains in pending
  tracker.observe(["local-final"]);
  expect(cleared).not.toHaveBeenCalled();
  // User locally clears the final remaining item
  await tracker.act("local-final", async () => true);
  tracker.observe([]);
  expect(cleared).toHaveBeenCalledOnce();
});
