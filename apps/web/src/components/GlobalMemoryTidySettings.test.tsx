// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { GlobalMemoryTidyResultSchema, GlobalMemoryTidyStatusSchema, MemoryTidyCadence, MemoryTidyOutcome, OperationSchema, OperationState } from "@joko/contracts";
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
it("accepts only the original authenticated global tidy result", () => {
  const original = create(OperationSchema, { operationId: "id", connectionId: "connection", state: OperationState.SUCCEEDED,
    mutation: { payload: { case: "runGlobalMemoryTidy", value: {} } }, result: { payload: { case: "globalMemoryTidy", value: { outcome: MemoryTidyOutcome.IDLE } } } });
  expect(memoryTidyReceipt("id", "connection", original)).toMatchObject({ state: "finished", result: { outcome: MemoryTidyOutcome.IDLE } });
  expect(() => memoryTidyReceipt("id", "foreign", original)).toThrow();
  original.mutation!.payload = { case: undefined };
  expect(() => memoryTidyReceipt("id", "connection", original)).toThrow();
});
