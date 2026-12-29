import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { captureModelPriceReference, modelPricesWithOverride } from "@joko/core";

import { localProviderOwnerTokens, OperationalStore, StaleGenerationError, StoreError, UsageReportCapacityError, UsageReportQueryError } from "./index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("durable usage ledger", () => {
  it("limits a team usage read to the supplied owner and tasks and keeps reported, estimated and unknown amounts separate", () => {
    const f = createFixture();
    const count = { inputTokens: 10, totalTokens: 10 };
    f.store.recordUsageObservation(observation({ ...count, sourceId: "estimated" }));
    f.store.recordUsageObservation(observation({ ...count, sourceId: "paid", modelId: "paid", reportedCostMicros: 57 }));
    f.store.recordUsageObservation(observation({ ...count, sourceId: "unknown", modelId: "other", currencyCode: "CNY", costRates: undefined }));
    f.store.recordUsageObservation(observation({ ...count, sourceId: "another", modelId: "other", ownerId: "another" }));
    f.reopen();
    expect(f.store.sessionUsageTotals("owner-a", []).size).toBe(0);
    expect(f.store.sessionUsageTotals("owner-a", ["absent"]).size).toBe(0);
    const entries = f.store.sessionUsageTotals("owner-a", ["session-1", "absent", "session-1"]);
    expect(Array.from(entries.keys())).toEqual(["session-1"]);
    expect(entries.get("session-1")).toMatchObject([
      { currencyCode: "CNY", totalTokens: 10, costComplete: false },
      { currencyCode: "USD", totalTokens: 10, costMicros: 57, costComplete: true, estimated: false },
      { currencyCode: "USD", totalTokens: 10, costMicros: 20, costComplete: true, estimated: true }
    ]);
  });

  it("allocates cached owner tokens once across local midnight and fails closed on legacy mixed buckets", () => {
    const f = createFixture();
    const account = { ownerId: "owner-a", backendId: "backend-a", providerId: "provider-a" };
    const midnight = new Date(2026, 2, 8).getTime(), previous = "2026-03-07", current = "2026-03-08";
    const record = (at: number, count: number) => f.store.recordUsageObservation(observation({
      measuredAt: at, inputTokens: count, outputTokens: count, cacheReadTokens: 2 * count, cacheWriteTokens: 3 * count, totalTokens: 7 * count
    }));
    record(midnight - 1, 4);
    record(midnight, 6);
    record(midnight + 1, 8);
    record(midnight + 1, 8);
    f.reopen();
    expect(localProviderOwnerTokens(f.store, account, previous, previous)).toBe(28);
    expect(localProviderOwnerTokens(f.store, account, current, current)).toBe(28);
    expect(localProviderOwnerTokens(f.store, account, previous, current)).toBe(56);
    for (const other of [{ providerId: "other" }, { backendId: "other" }, { ownerId: "other" }]) {
      expect(localProviderOwnerTokens(f.store, { ...account, ...other }, previous, current)).toBe(0);
    }
    const rows = f.store.listSettings("service", "usage.local-split.v1");
    if (new Date(midnight).getTimezoneOffset() === 0) { expect(rows).toHaveLength(0); return; }
    expect(rows).toHaveLength(1);
    f.store.deleteSetting("service", "usage.local-split.v1", rows[0]!.key);
    expect(() => localProviderOwnerTokens(f.store, account, current, current)).toThrow(/midnight/u);
    expect(localProviderOwnerTokens(f.store, account, previous, current)).toBe(56);
  });

  it("counts the first derived amount after an empty cursor and then only its increment", () => {
    const fixture = createFixture();
    const measuredAt = Date.UTC(2026, 7, 23);
    expect(fixture.store.recordUsageObservation(observation({ measuredAt })).changed).toBe(false);
    const first = observation({ measuredAt: measuredAt + 1, inputTokens: 1_000, outputTokens: 1_000, totalTokens: 2_000,
      reportedCostMicros: 30_000, reportedCostEstimated: true });
    expect(fixture.store.recordUsageObservation(first)).toMatchObject({ totalTokens: 2_000, costMicros: 30_000, costComplete: true, estimated: true });
    fixture.reopen();
    const second = { ...first, measuredAt: measuredAt + 2, inputTokens: 2_000, outputTokens: 2_000, totalTokens: 4_000, reportedCostMicros: 60_000 };
    expect(fixture.store.recordUsageObservation(second)).toMatchObject({ totalTokens: 2_000, costMicros: 30_000, costComplete: true, estimated: true });
    expect(fixture.store.summarizeUsageLedger({ ownerId: "owner-a" })).toMatchObject({ totalTokens: 4_000, costMicros: 60_000, estimated: true });
  });

  it("prices only new one-hour and short cache writes when their cumulative mix changes across restart", () => {
    const fixture = createFixture();
    const rates = { cacheWriteMicrosPerMillion: 5_000_000, cacheWrite1hMicrosPerMillion: 8_000_000 };
    const record = (minute: number, total: number, oneHour?: number) => fixture.store.recordUsageObservation(observation({
      measuredAt: Date.UTC(2026, 9, 29, 1, minute), cacheWriteTokens: total, cacheWrite1hTokens: oneHour, totalTokens: total, costRates: rates
    }));
    expect(record(0, 2_000, 1_000)).toMatchObject({ costMicros: 13_000, costComplete: true });
    fixture.reopen();
    expect(record(1, 4_000, 1_000)).toMatchObject({ costMicros: 10_000, costComplete: true });
    fixture.reopen();
    expect(record(2, 6_000, 3_000)).toMatchObject({ costMicros: 16_000, costComplete: true });
    expect(record(3, 6_000, 3_000).changed).toBe(false);
    expect(fixture.store.listUsageLedger({ ownerId: "owner-a" })[0]).toMatchObject({ cacheWriteTokens: 6_000, costMicros: 39_000, costComplete: true });
    expect(record(4, 7_000)).toMatchObject({ cacheWriteTokens: 1_000, costMicros: 0, costComplete: false });
    expect(record(5, 8_000, 4_000)).toMatchObject({ cacheWriteTokens: 1_000, costMicros: 0, costComplete: false });
    expect(record(6, 1_000, 1_000)).toMatchObject({ cacheWriteTokens: 1_000, costMicros: 8_000, costComplete: true });
    expect(() => record(7, 1_000, 1_001)).toThrow("exceed");
  });

  it("keeps a missing input price incomplete across restart and preserves the recorded estimate", () => {
    const fixture = createFixture();
    const result = fixture.store.recordUsageObservation(observation({ inputTokens: 100, outputTokens: 100, totalTokens: 200,
      costRates: { outputMicrosPerMillion: 2_000_000 } }));
    expect(result).toMatchObject({ costMicros: 200, costComplete: false, estimated: true });
    fixture.reopen();
    const query = { ownerId: "owner-a", group: "model" as const, pageSize: 1 };
    const report = fixture.store.getUsageReport(query);
    expect(report.totals[0]).toMatchObject({ costMicros: 200 });
    const duplicate = fixture.store.recordUsageObservation(observation({ inputTokens: 100, outputTokens: 100, totalTokens: 200,
      costRates: { inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 9_000_000 } }));
    expect(duplicate.changed).toBe(false);
    expect(fixture.store.getUsageReport(query).totals).toEqual(report.totals);
  });
  it("pages historical route totals without repricing or borrowing the current task model", () => {
    const fixture = createFixture();
    const record = (sourceId: string, providerId: string, modelId: string, tokens: number, day: number, currencyCode = "USD") => fixture.store.recordUsageObservation(observation({
      sourceId, providerId, modelId, inputTokens: tokens, totalTokens: tokens, measuredAt: Date.UTC(2026, 7, day),
      reportedCostMicros: tokens, currencyCode, costRates: undefined
    }));
    record("run:first", "provider-a", "model-a", 90, 21);
    record("run:second", "provider-b", "model-a", 20, 22, "CNY");
    record("run:third", "provider-a", "model-b", 40, 23);
    const query = { ownerId: "owner-a", group: "model" as const, pageSize: 1 };
    const first = fixture.store.getUsageReport(query);
    expect(first).toMatchObject({ totalGroups: 3, entries: [{ providerId: "provider-a", modelId: "model-a", totals: [{ totalTokens: 90 }] }] });
    expect(first.totals).toEqual(expect.arrayContaining([
      expect.objectContaining({ currencyCode: "USD", totalTokens: 130 }), expect.objectContaining({ currencyCode: "CNY", totalTokens: 20 })
    ]));
    fixture.store.updateSession("session-1", { pinned: true }, fixture.store.getSession("session-1").revision);
    fixture.reopen();
    expect(fixture.store.getUsageReport(query).totals).toEqual(expect.arrayContaining([
      expect.objectContaining({ currencyCode: "USD", costMicros: 130 }),
      expect.objectContaining({ currencyCode: "CNY", costMicros: 20 })
    ]));
    expect(fixture.store.getUsageReport({ ...query, pageToken: first.nextPageToken }).entries[0]).toMatchObject({ modelId: "model-b" });
    expect(fixture.store.getUsageReport({ ...query, ownerId: "owner-b" }).entries).toEqual([]);
    expect(fixture.store.getUsageReport({ ...query, providerId: "provider-b", modelId: "model-a", fromDay: "2026-08-22", throughDay: "2026-08-22" })).toMatchObject({ totalGroups: 1, totals: [{ totalTokens: 20 }] });
    expect(() => fixture.store.getUsageReport({ ...query, providerId: "provider-b", pageToken: first.nextPageToken })).toThrow("cursor");
    for (const invalid of [{ fromDay: "2026-02-30" }, { fromDay: "2026-08-23", throughDay: "2026-08-21" }, { pageSize: 101 }, { pageToken: "malformed" }]) {
      expect(() => fixture.store.getUsageReport({ ...query, ...invalid })).toThrow(UsageReportQueryError);
    }
    const task = fixture.store.getUsageReport({ ...query, group: "task" });
    expect(task.entries[0]).toMatchObject({ sessionId: "session-1", title: "Task", referenceAvailable: true, modelId: "", totals: expect.any(Array) });
    record("run:fourth", "retired-provider", "retired-model", 5, 24);
    expect(() => fixture.store.getUsageReport({ ...query, pageToken: first.nextPageToken })).toThrow("changed concurrently");
    expect(fixture.store.getUsageReport({ ...query, providerId: "retired-provider" }).entries).toHaveLength(1);
    const beforeDeletion = fixture.store.getUsageReport(query);
    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", { archived: true, deletedAt: Date.UTC(2026, 7, 25) }, session.revision);
    const deletedTask = fixture.store.getUsageReport({ ...query, group: "task", sessionId: "session-1" });
    expect(deletedTask.entries).toEqual([expect.objectContaining({ sessionId: "session-1", referenceAvailable: false, title: "" })]);
    expect(deletedTask.totals).toEqual(beforeDeletion.totals);
    expect(fixture.store.getUsageReport({ ...query, pageToken: beforeDeletion.nextPageToken }).entries).toHaveLength(1);
  });

  it("invalidates task pages when a referenced task is renamed or deleted", () => {
    const fixture = createFixture();
    const original = fixture.store.getSession("session-1").descriptor;
    fixture.store.createSession({ ...original, id: "session-2", binding: { ...original.binding, opaqueRef: "native/second.jsonl" } });
    for (const sessionId of ["session-1", "session-2"]) fixture.store.recordUsageObservation(observation({ sessionId, totalTokens: 1, inputTokens: 1 }));
    const query = { ownerId: "owner-a", group: "task" as const, pageSize: 1 };
    for (const patch of [{ title: "Renamed task" }, { archived: true, deletedAt: Date.UTC(2026, 7, 25) }]) {
      const page = fixture.store.getUsageReport(query);
      fixture.store.updateSession("session-2", patch, fixture.store.getSession("session-2").revision);
      expect(() => fixture.store.getUsageReport({ ...query, pageToken: page.nextPageToken })).toThrow("changed concurrently");
    }
  });

  it("bounds currency aggregation even for one task and allows a narrower report after a capacity failure", { timeout: 20_000 }, () => {
    const fixture = createFixture();
    for (let index = 0; index < 257; index += 1) {
      fixture.store.recordUsageObservation(observation({
        sourceId: `run:${index}`, providerId: `provider-${index}`, totalTokens: 1, inputTokens: 1,
        currencyCode: `Q${String.fromCharCode(65 + Math.floor(index / 26))}${String.fromCharCode(65 + index % 26)}`,
        reportedCostMicros: 1, costRates: undefined
      }));
    }
    const query = { ownerId: "owner-a", group: "task" as const, pageSize: 1 };
    expect(() => fixture.store.getUsageReport(query)).toThrow(UsageReportCapacityError);
    expect(fixture.store.getUsageReport({ ...query, providerId: "provider-0" })).toMatchObject({ totalGroups: 1, totals: [{ currencyCode: "QAA", totalTokens: 1 }] });
  });

  it.each(["USD", "CNY"])("reports unsafe aggregates across a second %s route without losing exact bounded totals", (secondCurrency) => {
    const fixture = createFixture();
    for (const modelId of ["model-large-a", "model-large-b"]) fixture.store.recordUsageObservation(observation({
      sourceId: `run:${modelId}`, modelId, totalTokens: Number.MAX_SAFE_INTEGER, inputTokens: Number.MAX_SAFE_INTEGER,
      reportedCostMicros: 0, costRates: undefined, currencyCode: modelId === "model-large-a" ? "USD" : secondCurrency
    }));
    const query = { ownerId: "owner-a", group: "model" as const, pageSize: 1 };
    expect(() => fixture.store.getUsageReport(query)).toThrow(UsageReportCapacityError);
    expect(fixture.store.getUsageReport({ ...query, modelId: "model-large-a" }).totals[0]!.totalTokens).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("deduplicates cumulative observations across restarts and attributes only new deltas", () => {
    const fixture = createFixture();
    const first = fixture.store.recordUsageObservation(observation({
      measuredAt: Date.UTC(2026, 7, 23, 12),
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125
    }));
    expect(first).toMatchObject({ changed: true, inputTokens: 100, outputTokens: 25, totalTokens: 125 });
    expect(first.costMicros).toBe(350);
    expect(fixture.store.recordUsageObservation(observation({
      measuredAt: Date.UTC(2026, 7, 23, 12, 1),
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125
    })).changed).toBe(false);

    fixture.reopen();
    const later = fixture.store.recordUsageObservation(observation({
      measuredAt: Date.UTC(2026, 7, 24, 1),
      inputTokens: 150,
      outputTokens: 40,
      totalTokens: 190
    }));
    expect(later).toMatchObject({ inputTokens: 50, outputTokens: 15, totalTokens: 65, day: "2026-08-24" });
    expect(later.costMicros).toBe(190);

    const rows = fixture.store.listUsageLedger({ ownerId: "owner-a" });
    expect(rows.map((row) => ({ day: row.day, input: row.inputTokens, output: row.outputTokens, cost: row.costMicros }))).toEqual([
      { day: "2026-08-23", input: 100, output: 25, cost: 350 },
      { day: "2026-08-24", input: 50, output: 15, cost: 190 }
    ]);
    expect(fixture.store.listUsageLedger({ ownerId: "owner-b" })).toEqual([]);
  });

  it("deduplicates independent cumulative sources without colliding with the Session runtime cursor", () => {
    const fixture = createFixture();
    fixture.store.recordUsageObservation(observation({
      inputTokens: 100,
      totalTokens: 100
    }));
    const child = observation({
      sourceId: "delegated-run:worker-a",
      providerId: "provider-child",
      modelId: "model-child",
      inputTokens: 40,
      totalTokens: 40,
      reportedCostMicros: 400,
      costRates: undefined
    });
    expect(fixture.store.recordUsageObservation(child)).toMatchObject({
      changed: true,
      inputTokens: 40,
      totalTokens: 40,
      costMicros: 400
    });
    expect(fixture.store.recordUsageObservation(child).changed).toBe(false);

    fixture.reopen();
    expect(fixture.store.recordUsageObservation({
      ...child,
      measuredAt: child.measuredAt + 1,
      inputTokens: 55,
      totalTokens: 55,
      reportedCostMicros: 550
    })).toMatchObject({ changed: true, inputTokens: 15, totalTokens: 15, costMicros: 150 });
    expect(fixture.store.recordUsageObservation(observation({
      measuredAt: child.measuredAt + 2,
      inputTokens: 100,
      totalTokens: 100
    })).changed).toBe(false);

    expect(fixture.store.listUsageLedger({ ownerId: "owner-a", providerId: "provider-child" }))
      .toEqual([expect.objectContaining({ inputTokens: 55, totalTokens: 55, costMicros: 550 })]);
    expect(fixture.store.summarizeUsageLedger({ ownerId: "owner-a" }))
      .toMatchObject({ inputTokens: 155, totalTokens: 155 });
  });

  it("ignores out-of-order cumulative observations and rejects conflicting equal-time payloads", () => {
    const fixture = createFixture();
    const newer = observation({
      measuredAt: 2_000,
      inputTokens: 100,
      totalTokens: 100,
      reportedCostMicros: 100_000,
      costRates: undefined
    });
    expect(fixture.store.recordUsageObservation(newer)).toMatchObject({
      changed: true,
      inputTokens: 100,
      totalTokens: 100,
      costMicros: 100_000
    });
    expect(fixture.store.recordUsageObservation({
      ...newer,
      measuredAt: 1_000,
      inputTokens: 50,
      totalTokens: 50,
      reportedCostMicros: 50_000
    })).toMatchObject({ changed: false, inputTokens: 0, totalTokens: 0, costMicros: 0 });
    expect(fixture.store.recordUsageObservation(newer).changed).toBe(false);
    expect(() => fixture.store.recordUsageObservation({
      ...newer,
      inputTokens: 101,
      totalTokens: 101
    })).toThrow(StoreError);

    expect(fixture.store.summarizeUsageLedger({ ownerId: "owner-a" })).toMatchObject({
      inputTokens: 100,
      totalTokens: 100,
      costMicros: 100_000
    });
  });

  it("survives generation/model changes without recounting a cumulative prefix and handles rollback", () => {
    const fixture = createFixture();
    fixture.store.recordUsageObservation(observation({
      measuredAt: Date.UTC(2026, 7, 23),
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100
    }));
    const session = fixture.store.getSession("session-1");
    fixture.store.updateSession("session-1", {
      binding: { ...session.descriptor.binding, generation: 1 },
      providerId: "provider-b",
      modelId: "model-b"
    }, session.revision, Date.UTC(2026, 7, 24));

    const handoff = fixture.store.recordUsageObservation(observation({
      generation: 1,
      providerId: "provider-b",
      modelId: "model-b",
      measuredAt: Date.UTC(2026, 7, 24, 1),
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100
    }));
    expect(handoff.changed).toBe(false);
    const rollback = fixture.store.recordUsageObservation(observation({
      generation: 1,
      providerId: "provider-b",
      modelId: "model-b",
      measuredAt: Date.UTC(2026, 7, 24, 2),
      inputTokens: 12,
      outputTokens: 3,
      totalTokens: 15,
      reportedCostMicros: 45,
      costRates: undefined
    }));
    expect(rollback).toMatchObject({ changed: true, inputTokens: 12, outputTokens: 3, totalTokens: 15 });
    // An authoritative cost appearing after an estimated prefix is baselined,
    // not added in full a second time.
    expect(rollback.costMicros).toBe(0);
    expect(rollback.costComplete).toBe(false);

    const next = fixture.store.recordUsageObservation(observation({
      generation: 1,
      providerId: "provider-b",
      modelId: "model-b",
      measuredAt: Date.UTC(2026, 7, 24, 3),
      inputTokens: 20,
      outputTokens: 5,
      totalTokens: 25,
      reportedCostMicros: 75,
      costRates: undefined
    }));
    expect(next.costMicros).toBe(30);
    expect(next.estimated).toBe(false);

    const rows = fixture.store.listUsageLedger({ ownerId: "owner-a", providerId: "provider-b" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ generation: 1, modelId: "model-b", inputTokens: 20, outputTokens: 5, totalTokens: 25, costMicros: 30, costComplete: false });
    expect(fixture.store.summarizeUsageLedger({ ownerId: "owner-a" })).toMatchObject({
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      costComplete: false
    });
  });

  it("rejects stale generations and keeps unknown pricing explicit", () => {
    const fixture = createFixture();
    expect(() => fixture.store.recordUsageObservation(observation({ generation: 1 }))).toThrow(StaleGenerationError);
    const result = fixture.store.recordUsageObservation(observation({
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      costRates: undefined
    }));
    expect(result).toMatchObject({ changed: true, costMicros: 0, costComplete: false, estimated: true });
    expect(fixture.store.listUsageLedger({ ownerId: "owner-a" })[0]).toMatchObject({
      costMicros: 0,
      costComplete: false,
      estimated: true,
      currencyCode: "USD"
    });
  });

  it("keeps exact Backend/Provider/model price overrides isolated and restorable", () => {
    const fixture = createFixture();
    const saved = fixture.store.upsertModelPriceOverride({
      ownerId: "owner-a",
      backendId: "backend-a",
      providerId: "provider-a",
      modelId: "model-a",
      values: { currencyCode: "CNY", input: 7.5, output: 21, cacheRead: 0.75, cacheWrite: null },
      updatedAt: 42
    });
    expect(saved).toMatchObject({
      ownerId: "owner-a",
      backendId: "backend-a",
      providerId: "provider-a",
      modelId: "model-a",
      values: { currencyCode: "CNY", cacheRead: 0.75, cacheWrite: null },
      updatedAt: 42
    });
    expect(saved.values.cacheWrite).toBeNull();
    fixture.store.upsertModelPriceOverride({
      ownerId: "owner-a",
      backendId: "backend-b",
      providerId: "provider-a",
      modelId: "model-a",
      values: { input: 1, cacheRead: null },
      baseReference: captureModelPriceReference({ cost: { input: 2, output: 6, cacheRead: 0.2 } }, 43),
      updatedAt: 43
    });
    expect(fixture.store.findModelPriceOverride("owner-b", "backend-a", "provider-a", "model-a"))
      .toBeUndefined();
    expect(fixture.store.findModelPriceOverride("owner-a", "backend-c", "provider-a", "model-a"))
      .toBeUndefined();
    expect(fixture.store.findModelPriceOverride("owner-a", "backend-a", "provider-a", "model-b"))
      .toBeUndefined();

    fixture.reopen();
    expect(fixture.store.findModelPriceOverride("owner-a", "backend-a", "provider-a", "model-a"))
      .toMatchObject({ values: { currencyCode: "CNY", input: 7.5 } });
    expect(fixture.store.findModelPriceOverride("owner-a", "backend-b", "provider-a", "model-a"))
      .toMatchObject({ values: { input: 1, cacheRead: null }, baseReference: { at: 43, model: { cost: { input: 2, output: 6 } } } });
    const restored = fixture.store.findModelPriceOverride("owner-a", "backend-b", "provider-a", "model-a")!;
    expect(restored.values.output).toBeUndefined();
    expect(modelPricesWithOverride({ cost: { input: 4, output: 12, cacheRead: 0.4 } }, restored, { at: 44 })?.cost)
      .toEqual({ input: 1, output: 12 });
    expect(fixture.store.deleteModelPriceOverride("owner-a", "backend-a", "provider-a", "model-a"))
      .toBe(true);
    expect(fixture.store.deleteModelPriceOverride("owner-a", "backend-a", "provider-a", "model-a"))
      .toBe(false);
    expect(fixture.store.listModelPriceOverrides("owner-a")).toHaveLength(1);
  });
});

function observation(overrides: Partial<Parameters<OperationalStore["recordUsageObservation"]>[0]> = {}) {
  return {
    ownerId: "owner-a",
    sessionId: "session-1",
    sourceId: "session-runtime",
    generation: 0,
    backendId: "backend-a",
    providerId: "provider-a",
    modelId: "model-a",
    measuredAt: Date.UTC(2026, 7, 23),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costRates: {
      inputMicrosPerMillion: 2_000_000,
      outputMicrosPerMillion: 6_000_000,
      cacheReadMicrosPerMillion: 200_000,
      cacheWriteMicrosPerMillion: 2_000_000
    },
    ...overrides
  };
}

function createFixture(): { readonly store: OperationalStore; reopen(): OperationalStore } {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-usage-ledger-"));
  const filePath = path.join(directory, "operational.sqlite");
  let store = new OperationalStore(filePath);
  store.upsertBackend({
    id: "backend-a",
    displayName: "Backend",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-a",
    backendId: "backend-a",
    displayName: "Project",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  store.createSession({
    id: "session-1",
    backendId: "backend-a",
    targetId: "target-a",
    title: "Task",
    binding: { opaqueRef: "native/task.jsonl", generation: 0 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    providerId: "provider-a",
    modelId: "model-a",
    fastMode: false,
    createdAt: 1,
    updatedAt: 1
  });
  cleanups.push(() => {
    try { store.close(); } catch { /* already closed by reopen */ }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get store() { return store; },
    reopen() {
      store.close();
      store = new OperationalStore(filePath);
      return store;
    }
  };
}
