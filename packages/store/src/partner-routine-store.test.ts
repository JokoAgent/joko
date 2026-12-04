import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RoutineState } from "@joko/core";
import { OperationalStore } from "./operational-store.js";
import { PartnerRoutineStore } from "./partner-routine-store.js";

const roots: string[] = []; afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const empty = (): RoutineState => ({ version: 1, routines: [], runs: [], next: {}, receipts: {}, pausedPartnerIds: [], retiredRoutineIds: [] });
describe("Partner routine file authority", () => {
  it("reopens an atomic current snapshot without temporary files and rejects sensitive writes without replacing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-routine-store-")); roots.push(root); const store = new PartnerRoutineStore(root);
    expect(await store.load()).toBeNull(); const state = empty(); await store.save(state);
    const next = empty(); next.routines = [{ id: "rule-one", partnerId: "partner-one", revision: 1, createdAt: 1, updatedAt: 1, name: "Check", prompt: "Review status", enabled: true, silentWhenIdle: false, triggers: [{ id: "interval", kind: "interval", intervalMs: 60000 }] }];
    await store.save(next); expect(await new PartnerRoutineStore(root).load()).toEqual(next); expect(await readdir(root)).toEqual(["routines.json"]);
    next.routines[0]!.prompt = "Authorization: Bearer live-routine-secret";
    await expect(store.save(next)).rejects.toThrow("credentials"); expect(await readFile(join(root, "routines.json"), "utf8")).not.toContain("live-routine-secret");
    expect((await store.load())?.routines[0]?.prompt).toBe("Review status");
  });
  it("fails closed on incomplete, malformed or unsupported snapshots rather than starting an empty scheduler", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-routine-invalid-")); roots.push(root); const store = new PartnerRoutineStore(root);
    for (const value of [{ ...empty(), version: 2 }, { version: 1, routines: [], runs: [] }, { ...empty(), pausedPartnerIds: null }]) {
      await writeFile(join(root, "routines.json"), JSON.stringify(value)); await expect(store.load()).rejects.toThrow("current v1");
    }
    await writeFile(join(root, "routines.json"), "{"); await expect(store.load()).rejects.toThrow();
  });
  it("adopts a legacy current-v1 routine snapshot once and reopens the operational copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-routine-migration-")); roots.push(root);
    const legacy = new PartnerRoutineStore(root);
    const original = { ...empty(), pausedPartnerIds: ["original"] };
    await legacy.save(original);
    const path = join(root, "operational.db");
    const owner = new OperationalStore(path);
    const updated = { ...original, pausedPartnerIds: ["current"], receipts: { "original-event": 100 } };
    try {
      const current = new PartnerRoutineStore(root, owner);
      expect(await current.load()).toEqual(original);
      await current.save(updated);
    } finally { owner.close(); }
    const reopened = new OperationalStore(path);
    try {
      expect(await new PartnerRoutineStore(root, reopened).load()).toEqual(updated);
      expect(await legacy.load()).toEqual(original);
    } finally { reopened.close(); }
  });
  it("keeps historical runs and their request identities outside the repeatedly saved active snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-routine-history-"));
    roots.push(root);
    const original = empty();
    const routineId = "review";
    original.routines = [{ id: routineId, partnerId: "partner-one", revision: 1, createdAt: 1, updatedAt: 1,
      name: "Review", prompt: "Review status", enabled: true, silentWhenIdle: false,
      triggers: [{ id: "interval", kind: "interval", intervalMs: 60_000 }] }];
    const data = { item: "sample ".repeat(512) };
    original.runs = Array.from({ length: 520 }, (_, index) => ({
      id: `run-${index}`, routineId, revision: 1, createdAt: 2, finishedAt: 3, triggerIds: ["interval"],
      events: [{ sourceId: "fixture", event: { id: `event-${index}`, type: "review", occurredAt: 2, data } }], status: "success"
    }));
    original.runs.push({ id: "pending", routineId, revision: 1, createdAt: 2, triggerIds: ["manual"], events: [], status: "queued" });
    const legacy = new PartnerRoutineStore(root);
    await legacy.save(original);
    const path = join(root, "operational.db");
    const owner = new OperationalStore(path);
    try {
      const current = new PartnerRoutineStore(root, owner);
      const active = (await current.load())!;
      expect(active.runs).toMatchObject([{ id: "pending" }]);
      expect(current.history(routineId, 0, 2)?.map(run => run.id)).toEqual(["pending", "run-519"]);
      expect(current.history(routineId, 520, 20)).toEqual([original.runs[0]]);
      expect(current.findRunOwner("run-0")).toBe(routineId);
      active.runs[0]!.status = "success";
      active.runs[0]!.finishedAt = 4;
      expect((await current.save(active)).runs).toEqual([]);
      expect(owner.getSetting<RoutineState>("service", "partner-routines", "state.v1").value.runs).toEqual([]);
    } finally { owner.close(); }
    const reopened = new OperationalStore(path);
    try {
      const current = new PartnerRoutineStore(root, reopened);
      expect((await current.load())?.runs).toEqual([]);
      expect(current.history(routineId, 0, 1)).toMatchObject([{ id: "pending", status: "success" }]);
      expect(current.history(routineId, 1, 1)).toEqual([original.runs[519]]);
      expect(current.findRunOwner("run-0")).toBe(routineId);
      await current.save(empty());
      expect(current.history(routineId, 0, 20)).toEqual([]);
      expect(current.findRunOwner("run-0")).toBeUndefined();
    } finally { reopened.close(); }
  });
});
