// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { GlobalMemoryTidyResultSchema, GlobalMemoryTidyStatusSchema, MemoryTidyCadence, MemoryTidyOutcome,
  MemoryTidyFailureReason, MemoryTidyTrigger, OperationSchema, OperationState } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import { memoryTidyReceipt, type MemoryTidyApi } from "../memory-tidy.js";
import { GlobalMemoryTidySettings } from "./GlobalMemoryTidySettings.js";

it("offers manual review while off, restores the frequency, and checks a lost original receipt", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const initial = create(GlobalMemoryTidyStatusSchema, { cadence: MemoryTidyCadence.OFF, customized: true });
  let retained = false;
  const result = create(GlobalMemoryTidyResultSchema, { outcome: MemoryTidyOutcome.UPDATED, summary: "Merged duplicates.", touchedPartners: ["Home"] });
  const run = vi.fn<MemoryTidyApi["run"]>(async check => { retained = !check; if (!check) throw new Error("Offline"); return { state: "finished", result }; });
  const set = vi.fn<MemoryTidyApi["set"]>(async () => {});
  const api: MemoryTidyApi = { owner: "owner", pending: async () => retained ? "original" : undefined, set, status: async () => initial, run };
  const button = (text: string) => [...host.querySelectorAll("button")].find(node => node.textContent === text)!;
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);
  try {
    await act(async () => root.render(<GlobalMemoryTidySettings initial={initial} api={api} t={t} />));
    const select = host.querySelector("select")!;
    expect(select.options).toHaveLength(4); expect(select.value).toBe(String(MemoryTidyCadence.OFF));
    await act(async () => { select.value = String(MemoryTidyCadence.BIWEEKLY); select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(set).toHaveBeenLastCalledWith(MemoryTidyCadence.BIWEEKLY);
    await act(async () => button("Restore default").click()); expect(set).toHaveBeenLastCalledWith(undefined);
    await act(async () => button("Run tidy now").click());
    expect(host.textContent).toContain("Offline"); expect(button("Retry original tidy")).toBeTruthy();
    await act(async () => button("Check original receipt").click());
    expect(run.mock.calls.map(call => call[0])).toEqual([false, true]); expect(host.textContent).toContain("Home · Merged duplicates.");
    const updated = create(GlobalMemoryTidyStatusSchema, { cadence: initial.cadence,
      lastResult: { outcome: MemoryTidyOutcome.IDLE, summary: "A later automatic review finished." } });
    await act(async () => root.render(<GlobalMemoryTidySettings initial={updated} api={api} t={t} />));
    expect(host.textContent).toContain("A later automatic review finished."); expect(host.textContent).not.toContain("Merged duplicates.");
  } finally { await act(async () => root.unmount()); host.remove(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); }
});
it("refreshes recent reviews on each open and ignores old replies, attaching the summary only to its matching update", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const initial = create(GlobalMemoryTidyStatusSchema, { cadence: MemoryTidyCadence.WEEKLY });
  const start = timestampFromMs(1_000), end = timestampFromMs(2_345);
  const updated = { trigger: MemoryTidyTrigger.MANUAL, outcome: MemoryTidyOutcome.UPDATED, startedAt: start, finishedAt: end };
  const status = create(GlobalMemoryTidyStatusSchema, { cadence: initial.cadence, lastRunAt: end,
    lastResult: { outcome: MemoryTidyOutcome.UPDATED, summary: "Cleaned up duplicate guidance." },
    recentRuns: [updated, { ...updated, finishedAt: timestampFromMs(2_344) },
      ...[MemoryTidyFailureReason.USAGE_LIMITED, MemoryTidyFailureReason.TIMEOUT, MemoryTidyFailureReason.NOT_READY,
        MemoryTidyFailureReason.NO_MODEL, MemoryTidyFailureReason.FAILED].map(reason =>
        ({ ...updated, trigger: MemoryTidyTrigger.SCHEDULED, outcome: MemoryTidyOutcome.ERROR, reason })),
      { ...updated, outcome: MemoryTidyOutcome.SKIPPED }, { ...updated, startedAt: undefined }] });
  const old = Promise.withResolvers<typeof initial>();
  const read = vi.fn<MemoryTidyApi["status"]>().mockResolvedValueOnce(initial).mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(status).mockRejectedValueOnce(new Error("private diagnostic"));
  const api: MemoryTidyApi = { owner: "owner", pending: async () => undefined, set: vi.fn(), status: read, run: vi.fn() };
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);
  try {
    await act(async () => root.render(<GlobalMemoryTidySettings initial={initial} api={api} t={t} />));
    const open = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const click = () => act(async () => { open.click(); });
    expect(open.getAttribute("aria-expanded")).toBe("false"); expect(read).not.toHaveBeenCalled();
    await click(); expect(host.textContent).toContain("No reviews have run yet.");
    await click(); await click(); await click(); await click();
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => old.resolve(initial));
    const rows = [...host.querySelectorAll("li")];
    expect(rows).toHaveLength(7);
    expect(rows[0]!.textContent).toContain("Manual");
    expect(rows[0]!.textContent).toContain("Cleaned up duplicate guidance.");
    expect(rows[1]!.textContent).not.toContain("Cleaned up");
    expect(rows[0]!.textContent).toContain(new Date(2345).toLocaleString());
    for (const [i, reason] of ["usage limit", "timed out", "not ready", "No local model", "review failed"].entries()) {
      expect(rows[i + 2]!.textContent).toContain("Scheduled"); expect(rows[i + 2]!.textContent).toContain(reason);
    }
    await click(); await click();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not refresh");
    expect(host.textContent).not.toContain("private diagnostic");
    expect(host.querySelectorAll("li")).toHaveLength(7);
    expect(api.run).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
it("accepts only the original authenticated global tidy result", () => {
  const original = create(OperationSchema, { operationId: "id", connectionId: "connection", state: OperationState.SUCCEEDED,
    mutation: { payload: { case: "runGlobalMemoryTidy", value: {} } }, result: { payload: { case: "globalMemoryTidy", value: { outcome: MemoryTidyOutcome.IDLE } } } });
  expect(memoryTidyReceipt("id", "connection", original)).toMatchObject({ state: "finished", result: { outcome: MemoryTidyOutcome.IDLE } });
  expect(() => memoryTidyReceipt("id", "foreign", original)).toThrow();
  original.mutation!.payload = { case: undefined };
  expect(() => memoryTidyReceipt("id", "connection", original)).toThrow();
});
