import { describe, expect, it, vi } from "vitest";
import type { RoutineInput, RoutineState } from "@joko/core";
import { RoutineEngine, type RoutineEngineDeps } from "./partner-routine-engine.js";

const definition: RoutineInput = { name: "Daily review", prompt: "Review changes.", enabled: true, silentWhenIdle: false,
  triggers: [{ id: "interval", kind: "interval", intervalMs: 60000 }, { id: "event", kind: "event", sourceId: "extension:calendar", eventType: "changed", filters: [{ field: "scope", operator: "equals", value: "home" }] }] };
function fixture(execute: RoutineEngineDeps["execute"] = async () => ({}), initial: RoutineState | null = null) {
  let saved = initial; let now = 100000; let serial = 0;
  const save = vi.fn(async (state: RoutineState) => { saved = structuredClone(state); });
  const call = vi.fn(execute); const error = vi.fn();
  const deps = { load: async () => structuredClone(saved), save, execute: call, now: () => now, id: () => `identity-${++serial}`, changed: () => undefined, onError: error };
  const engine = new RoutineEngine(deps);
  return { engine, deps, save, call, error, saved: () => saved!, advance: (amount: number) => { now += amount; } };
}
async function idle(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve(); }
describe("durable routine admission", () => {
  it("matches contains without case sensitivity and distinguishes a missing field from an unequal value", async () => {
    const f = fixture(); await f.engine.start();
    const id = "extension:calendar";
    try {
      await f.engine.put("partner", { ...definition, triggers: [{ id: "event", kind: "event", sourceId: id, eventType: "changed", filters: [
        { field: "scope", operator: "contains", value: "Home" }, { field: "hidden", operator: "not-equals", value: "yes" }
      ] }] });
      f.engine.registerSource({ id, name: "Calendar", events: [{ type: "changed", name: "Changed", fields: ["scope", "hidden"] }], status: "listening" });
      const publish = (event: string, data: Record<string, string>) => f.engine.publish(id, { id: event, type: "changed", occurredAt: 100000, data });
      expect(await publish("event-allowed", { scope: "my HOME office" })).toMatchObject({ accepted: 1 });
      expect(await publish("event-rejected", { scope: "my HOME office", hidden: "yes" })).toMatchObject({ accepted: 0 });
      expect(await publish("event-missing", {})).toMatchObject({ accepted: 0 });
    } finally { await f.engine.stop(); }
  });
  it("publishes only the enabled declared subscriptions of the requesting extension and withdraws them on pause", async () => {
    const f = fixture(); await f.engine.start();
    const id = "extension:calendar";
    f.engine.registerSource({ id, name: "Calendar", events: [{ type: "changed", name: "Changed", fields: ["scope"] }], status: "listening" });
    const observed = vi.fn(), stop = f.engine.observePublisherSubscriptions(id, observed);
    try {
      await f.engine.createOnce("partner-one", definition, "original-private-plan");
      await f.engine.createOnce("partner-two", definition, "another-private-plan");
      const expected = [{ events: ["changed"], filters: [{ field: "scope", operator: "equals", value: "home" }] }];
      expect(f.engine.readPublisherSubscriptions(id)).toEqual(expected);
      expect(f.engine.readPublisherSubscriptions("extension:other")).toEqual([]);
      expect(observed.mock.calls).toEqual([[[]], [expected]]);
      await f.engine.setPartnerPaused("partner-one", true);
      expect(observed).toHaveBeenCalledTimes(2);
      await f.engine.setPartnerPaused("partner-two", true);
      expect(observed).toHaveBeenLastCalledWith([]);
      await f.engine.setPartnerPaused("partner-one", false);
      expect(observed).toHaveBeenLastCalledWith(expected);
      stop();
      await f.engine.setPartnerPaused("partner-one", true);
      expect(observed).toHaveBeenLastCalledWith(expected);
    } finally { stop(); await f.engine.stop(); }
  });
  it("retires both host rules before recovering a due cursor or a queued run and preserves the user's timer", async () => {
    const first = fixture();
    await first.engine.start();
    const custom = await first.engine.createOnce("partner-one", definition, "custom-daily-review");
    const saved = structuredClone(first.saved());
    await first.engine.stop();
    for (const builtin of ["follow-up", "todo-check"] as const) {
      const routine = { ...custom, id: `builtin-${builtin}`, builtin, builtinVersion: 1, enabled: builtin === "todo-check" };
      saved.routines.push(routine);
      saved.next[`${routine.id}:interval`] = 99999;
      for (const status of ["queued", "running", "success"] as const) saved.runs.push({
        id: `${builtin}-${status}`, routineId: routine.id, revision: 1, triggerIds: ["interval"], events: [], status, createdAt: 90000, sessionId: "original-task"
      });
    }
    const f = fixture(undefined, saved);
    await f.engine.start();
    for (const routine of f.engine.list().filter(item => item.builtin)) {
      expect(routine.enabled).toBe(false);
      expect(f.engine.nextRunAt(routine.id)).toBeUndefined();
      expect(f.engine.history(routine.id).map(run => run.status).sort()).toEqual(["cancelled", "interrupted", "success"]);
      expect(f.engine.history(routine.id).every(run => run.sessionId === "original-task")).toBe(true);
      await expect(f.engine.put("partner-one", definition, routine.id, routine.revision)).rejects.toThrow("retired");
      await expect(f.engine.runNow("partner-one", routine.id, routine.revision)).rejects.toThrow();
    }
    f.advance(60000); await f.engine.tick(); await idle();
    expect(f.call).toHaveBeenCalledOnce();
    expect(f.call.mock.calls[0]![0].id).toBe(custom.id);
    await f.engine.stop();
  });
  it("commits a running receipt before effects, coalesces matching triggers, deduplicates publications and keeps one lane", async () => {
    let finish!: () => void;
    const f = fixture(async () => { expect(f.saved().runs.find(run => run.status === "running")).toBeDefined(); await new Promise<void>(resolve => { finish = resolve; }); return {}; });
    await f.engine.start(); const routine = await f.engine.createOnce("partner-one", definition, "routine-creation-stable");
    f.engine.registerSource({ id: "extension:calendar", name: "Calendar", events: [{ type: "changed", name: "Changed", fields: ["scope"] }], status: "listening" });
    const event = { id: "event-one", type: "changed", occurredAt: 100000, data: { scope: "home" } };
    expect(await f.engine.publish("extension:calendar", event)).toEqual({ accepted: 1, duplicate: false }); await idle(); expect(f.call).toHaveBeenCalledOnce();
    expect(await f.engine.publish("extension:calendar", event)).toEqual({ accepted: 0, duplicate: true });
    await f.engine.publish("extension:calendar", { ...event, id: "event-outside", data: { scope: "outside" } });
    await f.engine.publish("extension:calendar", { ...event, id: "event-self", originRoutineId: routine.id });
    await f.engine.publish("extension:calendar", { ...event, id: "event-two" }); f.advance(60000); await f.engine.tick(); await idle();
    const queued = f.engine.history(routine.id).filter(run => run.status === "queued");
    expect(queued).toHaveLength(1); expect(queued[0]?.triggerIds.sort()).toEqual(["event", "interval"]); expect(queued[0]?.events).toHaveLength(1); expect(f.call).toHaveBeenCalledOnce();
    const paused = f.engine.setPartnerPaused("partner-one", true); finish(); await paused; await idle(); await f.engine.stop();
    expect(f.engine.history(routine.id).some(run => run.status === "queued")).toBe(false); expect(f.engine.list()[0]?.enabled).toBe(true);
  });
  it("retries terminal persistence without replaying the effect and interrupts ambiguous restart receipts", async () => {
    const f = fixture(); await f.engine.start(); const routine = await f.engine.createOnce("partner-one", definition, "creation-terminal-save");
    let rejectTerminal = true;
    f.save.mockImplementation(async state => { if (rejectTerminal && state.runs.some(run => run.status === "success")) throw new Error("Disk unavailable"); f.deps.load = async () => structuredClone(state); });
    await f.engine.runNow("partner-one", routine.id, routine.revision, "run-stable-terminal"); await idle();
    expect(f.call).toHaveBeenCalledOnce(); expect(f.engine.history(routine.id)[0]?.status).toBe("running");
    rejectTerminal = false; f.advance(30001); await f.engine.tick(); await idle(); expect(f.call).toHaveBeenCalledOnce(); expect(f.engine.history(routine.id)[0]?.status).toBe("success");
    const saved = structuredClone(await f.deps.load())!; saved.runs[0]!.status = "running";
    const reopened = fixture(undefined, saved); await reopened.engine.start(); await idle(); expect(reopened.call).not.toHaveBeenCalled(); expect(reopened.engine.history(routine.id)[0]?.status).toBe("interrupted");
    await f.engine.stop(); await reopened.engine.stop();
  });
  it("keeps disabled preferences across lifecycle suspension and retires an absent creation before a delayed write", async () => {
    const f = fixture(); await f.engine.start();
    const on = await f.engine.createOnce("partner-one", definition, "creation-lifecycle-on");
    const off = await f.engine.createOnce("partner-one", { ...definition, enabled: false }, "creation-lifecycle-off");
    expect(f.engine.nextRunAt(on.id)).toEqual(expect.any(Number)); expect(f.engine.nextRunAt(off.id)).toBeUndefined();
    await f.engine.setPartnerPaused("partner-one", true); f.advance(120000); await f.engine.tick(); expect(f.call).not.toHaveBeenCalled();
    expect(f.engine.nextRunAt(on.id)).toBeUndefined();
    await f.engine.setPartnerPaused("partner-one", false); expect(f.engine.list().map(item => [item.id, item.enabled])).toEqual([[on.id, true], [off.id, false]]);
    expect(f.engine.nextRunAt(on.id)).toEqual(expect.any(Number)); expect(f.engine.nextRunAt(off.id)).toBeUndefined();
    await f.engine.retireCreation("partner-one", "creation-never-dispatched");
    await expect(f.engine.createOnce("partner-one", definition, "creation-never-dispatched")).rejects.toThrow();
    await expect(f.engine.remove("partner-one", on.id, async () => { throw new Error("Cleanup unavailable"); }, on.revision)).rejects.toThrow("Cleanup unavailable");
    const disabled = f.engine.list().find(item => item.id === on.id)!; expect(disabled.enabled).toBe(false);
    await f.engine.remove("partner-one", on.id, async () => undefined, disabled.revision); expect(f.engine.isRetired(on.id)).toBe(true);
    await expect(f.engine.createOnce("partner-one", definition, on.id)).rejects.toThrow(); await f.engine.stop();
  });
  it("rejects persistence failures before Queue admission and recovers the same request without another run", async () => {
    const f = fixture(); await f.engine.start(); const routine = await f.engine.createOnce("partner-one", definition, "creation-pre-dispatch");
    f.save.mockRejectedValueOnce(new Error("Write failed")); await expect(f.engine.runNow("partner-one", routine.id, 1, "stable-manual-request")).rejects.toThrow("Write failed");
    await idle(); expect(f.call).not.toHaveBeenCalled(); expect(f.engine.history(routine.id)).toEqual([]);
    await f.engine.runNow("partner-one", routine.id, 1, "stable-manual-request"); await idle(); await f.engine.runNow("partner-one", routine.id, 1, "stable-manual-request"); await idle();
    expect(f.call).toHaveBeenCalledOnce(); await f.engine.stop();
  });
});
