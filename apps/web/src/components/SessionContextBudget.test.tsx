// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { RevisionSchema, SessionContextBudgetViewSchema, type SessionContextBudgetView } from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { emptySnapshot, type SessionView } from "../model.js";
import { translate } from "../i18n.js";
import { SessionContextBudget } from "./SessionContextBudget.js";
import { ContextCapacityRing } from "./ContextCapacityRing.js";
const roots: Root[] = [];
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
function fixture() {
  let view = create(SessionContextBudgetViewSchema, { sessionId: "one", generation: 1n, target: { backendId: "pi", providerId: "provider", modelId: "model" }, canConfigure: true,
    defaultWindowTokens: 1_000_000n, maximumWindowTokens: 1_000_000n, effectiveWindowTokens: 1_000_000n, sourceRevision: "catalog-one", revision: { value: 1n } });
  const read = vi.fn(async (_sessionId: string, _generation: bigint, _signal?: AbortSignal): Promise<SessionContextBudgetView> => view);
  const save = vi.fn(async (_original: SessionContextBudgetView, tokens: number | undefined, _signal?: AbortSignal) => { view = create(SessionContextBudgetViewSchema, { ...view, budgetTokens: tokens === undefined ? undefined : BigInt(tokens),
    effectiveWindowTokens: BigInt(tokens ?? 1_000_000), revision: create(RevisionSchema, { value: (view.revision?.value ?? 0n) + 1n }) }); });
  const controller = {
    state: { connectionState: "connected", connectionGeneration: 1, activeProfile: { id: "profile", serverId: "node", origin: "http://localhost:3685" }, snapshot: emptySnapshot() },
    getSessionContextBudget: read, setSessionContextBudget: save
  } as unknown as AppController;
  const session = { id: "one", generation: 1n, backendId: "pi", model: { providerId: "provider", modelId: "model" }, context: { usedTokens: 600_000, contextWindow: 1_000_000 } } as SessionView;
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); roots.push(root);
  const render = async (target = session, current = controller) => { await act(async () => root.render(<SessionContextBudget controller={current} session={target} supported t={t} />)); };
  const open = async () => { await act(async () => host.querySelector("button")!.click()); };
  return { controller, read, save, host, root, render, open, session, view: () => view };
}
it("reads only the shared task window for the ring, refreshes after saving and prefers the SDK observation", async () => {
  const f = fixture();
  const session = { ...f.session, context: { ...f.session.context!, usedTokens: 250_000, contextWindow: 0 },
    model: { ...f.session.model!, backendId: "pi", available: true, contextWindow: 2_000_000,
      source: { kind: "share", nodeId: "member", nodeName: "Shared", nativeAdapterKind: "pi", displayName: "Name", grouped: false, groupMemberCount: 0 } } } as SessionView;
  const render = async (target: SessionView, controller = f.controller) => {
    await act(async () => f.root.render(<SessionContextBudget controller={controller} session={target} supported t={t}>
      {window => <ContextCapacityRing controller={controller} session={target} context={target.context} sharedContextWindow={window}
        modelContextWindow={2_000_000} t={t} />}
    </SessionContextBudget>));
    return f.host.querySelector(".context-capacity-ring")?.textContent;
  };
  expect(await render(session)).toContain("25%");
  expect(f.read).toHaveBeenCalledWith("one", 1n, expect.any(AbortSignal), { limitsOnly: true });
  await act(async () => [...f.host.querySelectorAll("button")].find(button => button.textContent === t("contextBudget.title"))!.click());
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Task context budget"]')!;
  await act(async () => { select.value = "500000"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(f.host.querySelector(".context-capacity-ring")?.textContent).toContain("50%");
  f.read.mockClear();
  expect(await render({ ...session, context: { ...session.context!, contextWindow: 250_000 } })).toContain("100%");
  expect(await render(session, { ...f.controller, state: { ...f.controller.state, sessionAccess: { role: "guest" } } } as AppController)).toContain("—");
  expect(f.read).not.toHaveBeenCalled();
  expect(await render({ ...session, generation: 2n })).toContain("—");
  expect(f.read).toHaveBeenCalledOnce();
});
it("saves an exact percentage for this task and clears the override when choosing model default", async () => {
  const f = fixture(); await f.render(); expect(f.read).not.toHaveBeenCalled(); await f.open();
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Task context budget"]')!;
  expect([...select.options].map(option => option.value)).toEqual(["default", "250000", "500000"]);
  const original = f.view(); await act(async () => { select.value = "500000"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(f.save).toHaveBeenCalledWith(original, 500_000, expect.any(AbortSignal)); expect(select.value).toBe("500000");
  expect(document.body.textContent).toContain(t("contextBudget.compactSoon"));
  expect(f.session.context?.contextWindow).toBe(1_000_000);
  await act(async () => { select.value = "default"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining({ budgetTokens: 500_000n }), undefined, expect.any(AbortSignal));
});
it("keeps a budget save in flight during a refresh of the same authenticated connection", async () => {
  const f = fixture();
  const write = f.save.getMockImplementation()!;
  let release!: () => void;
  f.save.mockImplementationOnce(async (...args) => {
    await new Promise<void>(resolve => { release = resolve; });
    await write(...args);
  });
  await f.render(); await f.open();
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Task context budget"]')!;
  await act(async () => { select.value = "500000"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  const signal = f.save.mock.calls[0]![2]!;
  await f.render(f.session, { ...f.controller, state: { ...f.controller.state } });
  expect(signal.aborted).toBe(false);
  expect(f.read).toHaveBeenCalledOnce();
  expect(select.disabled).toBe(true);
  await act(async () => release());
  expect(select.value).toBe("500000");
  expect(select.disabled).toBe(false);
  expect(f.read).toHaveBeenCalledTimes(2);
});
it("cancels an old task read and ignores its late result after switching tasks", async () => {
  const f = fixture(); let finish!: (view: SessionContextBudgetView) => void;
  f.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })); await f.render(); await f.open();
  const signal = f.read.mock.calls[0]![2]!;
  await f.render({ ...f.session, id: "two" }); expect(signal.aborted).toBe(true);
  await act(async () => finish(create(SessionContextBudgetViewSchema, { ...f.view(), budgetTokens: 333_333n })));
  expect(document.body.textContent).not.toContain("333.3"); expect(f.save).not.toHaveBeenCalled();
});
it("preserves the selection after a rejected save and requires reading the current setting before another edit", async () => {
  const f = fixture(); f.save.mockRejectedValueOnce(new Error("conflict")); await f.render(); await f.open();
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Task context budget"]')!;
  await act(async () => { select.value = "250000"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(select.disabled).toBe(true); expect(select.value).toBe("default"); expect(document.querySelector('[role="alert"]')?.textContent).toBe(t("contextBudget.failed"));
  const retry = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === t("common.retry"))!;
  await act(async () => retry.click()); expect(document.querySelector<HTMLSelectElement>('select[aria-label="Task context budget"]')?.disabled).toBe(false); expect(f.save).toHaveBeenCalledOnce(); expect(f.read).toHaveBeenCalledTimes(2);
});
