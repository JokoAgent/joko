// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { PluginEngineAccountPoolSchema, PluginEngineAccountReceiptSchema, PluginEngineAccountSchema, PluginEngineQuotaSchema, type PluginEngineAccountsApi } from "@joko/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { ProviderRuntimeView } from "../model.js";
import { PluginEngineAccounts } from "./PluginEngineAccounts.js";

const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);
let root: Root, host: HTMLElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren(); sessionStorage.clear(); vi.useRealTimers();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});
async function click(label: string, parent: ParentNode = document) {
  const btn = [...parent.querySelectorAll("button")].find(button => button.textContent === label);
  if (!btn) throw new Error(`Missing button ${label}`);
  await act(async () => btn.click());
}
function fixture() {
  const pool = create(PluginEngineAccountPoolSchema, { backendId: "engine", providerId: "engine", strategy: "expiring", revision: 3n, authority: "approval",
    providers: [{ id: "engine", label: "Main" }, { id: "split", label: "Separate" }],
    methods: [{ id: "token", label: "Plugin key", secret: true, secretLabel: "Key" }], boundAccountId: "isolated",
    accounts: [{ id: "default", identity: "Original user", original: true }, { id: "isolated", identity: "Bound user", state: "signed-in",
      plan: "Plan", quota: { windows: [{ label: "Monthly", remainingPercent: 63.5 }], balances: [{ currency: "USD", amount: "12.0000" }] } }] });
  const read = vi.fn<PluginEngineAccountsApi["read"]>(async () => pool);
  const receipt = vi.fn<PluginEngineAccountsApi["receipt"]>(async (_, operationId) => create(PluginEngineAccountReceiptSchema, { operationId, state: "succeeded" }));
  const manage = vi.fn<PluginEngineAccountsApi["manage"]>(async (_, __, operationId, ___, dispatch) => {
    dispatch();
    return create(PluginEngineAccountReceiptSchema, { operationId, state: "pending" });
  });
  const watch = vi.fn<PluginEngineAccountsApi["watch"]>(async function* (_, signal) {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const api = { ownerKey: "original-connection", read, receipt, manage, watch,
    refreshUsage: vi.fn<PluginEngineAccountsApi["refreshUsage"]>(async () => pool) };
  const openHttpLink = vi.fn(async () => undefined);
  const controller = { state: { connectionGeneration: 1, effectiveLocale: "en" }, pluginEngineAccounts: () => api, openHttpLink } as unknown as AppController;
  const runtime = { id: "engine", backendId: pool.backendId, capabilities: new Set(["provider.engine_accounts"]) } as unknown as ProviderRuntimeView;
  const render = async (target = runtime, sessionId?: string) => {
    await act(async () => root.render(<PluginEngineAccounts controller={controller} t={t} runtime={target} sessionId={sessionId} />));
  };
  return { api, manage, pool, read, receipt, render, runtime, openHttpLink };
}

it("aggregates live plugin quotas only inside the same owner pool and matching model scope", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const seconds = BigInt(Math.floor(Date.now() / 1000));
  const measured = { status: "ready", sampleCount: 4, observedDeltaPercent: 32, requiredDeltaPercent: 10, updatedAt: { seconds } };
  const account = (id: string, remainingPercent: number, fullUsd: number, models: string[], paused = false) =>
    create(PluginEngineAccountSchema, { id, state: "signed-in", paused, quota: { observedAt: { seconds }, windows: [
      { label: "Pro · Weekly", models: { ids: models }, windowMinutes: 10_080, remainingPercent, capacity: { ...measured, fullUsd } },
      { label: "Pro · 5h", models: { ids: models }, windowMinutes: 300, remainingPercent: 0, resetsAt: { seconds: seconds + 10n } }
    ] } });
  f.pool.accounts = [
    account("first", 80, 1200, ["a", "b"]), account("second", 10, 300, ["b", "a"]),
    account("third", 20, 2000, ["a"]), account("paused", 100, 1000, ["a", "b"], true),
    create(PluginEngineAccountSchema, { ...account("expired", 100, 900, ["a", "b"]), state: "identity-mismatch" })
  ];
  await f.render();
  expect(host.textContent).toContain("Pro · a, b · 2 accounts · 0% available · Short limit reached, 66% left this cycle · ~$990 left this cycle");
  expect(host.textContent).toContain("+66% expected");
  expect(host.textContent).not.toContain("3 accounts");
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(host.textContent).not.toContain("Short limit reached");
  expect(host.textContent).toContain("2 accounts · 66% available");
  await f.render(f.runtime, "task-one");
  await click(t("engineAccounts.task"));
  expect(host.textContent).not.toContain("2 accounts");
});

it.each([undefined, "task-one"])("shows learned plugin group totals for %s without inventing a missing balance", async sessionId => {
  const f = fixture(), row = f.pool.accounts[1]!;
  const ready = { status: "ready" as const, fullUsd: 200, remainingUsd: 0, fullTokens: 40_000_000, remainingTokens: 0,
    sampleCount: 4, observedDeltaPercent: 28, requiredDeltaPercent: 10, currentWindowUsd: 100, currentWindowTokens: 20_000_000,
    cacheReadRatio: 0.8, updatedAt: { seconds: 123n } };
  row.quota = create(PluginEngineQuotaSchema, { windows: [
    { label: "Group A", windowMinutes: 10_080, remainingPercent: 0, capacity: ready },
    { label: "Group B", windowMinutes: 10_080, remainingPercent: 20, capacity: { ...ready, fullUsd: 150, remainingUsd: undefined, remainingTokens: undefined } },
    { label: "Group C", windowMinutes: 10_080, remainingPercent: 20, capacity: { status: "warming" as const, sampleCount: 1, observedDeltaPercent: 4, requiredDeltaPercent: 10, currentWindowUsd: 3, currentWindowTokens: 1000, updatedAt: { seconds: 124n } } },
    { label: "Expired", windowMinutes: 10_080, remainingPercent: 0, resetsAt: { seconds: 1n }, capacity: { ...ready, fullUsd: 900 } }
  ] });
  await f.render(f.runtime, sessionId);
  if (sessionId) await click(t("engineAccounts.task"));
  const text = (name: string) => [...document.querySelectorAll("dt")].find(el => el.textContent === name)?.parentElement?.textContent;
  expect(text("Group A")).toContain("~$0 left");
  expect(text("Group B")).toContain("~$150");
  expect(text("Group B")).not.toContain("~$0");
  if (sessionId) expect(text("Group C")).not.toContain("Learning");
  else expect(text("Group C")).toContain("4% of 10%");
  expect(text("Expired")).not.toContain("~$900");
});

it.each([undefined, "task-one"])("refreshes only the account sent to browser verification and observes later sign-out for %s", async sessionId => {
  vi.useFakeTimers();
  const f = fixture(), verifyUrl = "https://verify.example/identity", row = f.pool.accounts[1]!;
  const waiting = create(PluginEngineAccountPoolSchema, { ...f.pool, accounts: [f.pool.accounts[0]!, { ...row, state: "verification-required", verificationUrl: verifyUrl, quota: undefined }] });
  f.read.mockResolvedValue(waiting);
  await f.render(f.runtime, sessionId);
  if (sessionId) await click(t("engineAccounts.task"));
  await click(t("engineAccounts.verify"));
  expect(f.openHttpLink).toHaveBeenCalledWith(verifyUrl, { forceExternal: true });
  let finish!: (pool: typeof waiting) => void;
  f.read.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(f.read).toHaveBeenCalledWith("engine", false, expect.any(AbortSignal), sessionId, "engine", row.id);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(f.read).toHaveBeenCalledOnce();
  await act(async () => finish(f.pool));
  expect(document.body.textContent).toContain("63.5"); expect(document.body.textContent).not.toContain(t("engineAccounts.verify"));
  f.read.mockResolvedValue(create(PluginEngineAccountPoolSchema, { ...f.pool, accounts: [{ ...row, state: "signed-out", quota: undefined }] }));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(f.read).toHaveBeenLastCalledWith("engine", false, expect.any(AbortSignal), sessionId, "engine", undefined);
  expect(document.body.textContent).toContain(t("providerAuth.signedOut")); expect(document.body.textContent).not.toContain("63.5");
  await act(async () => root.render(null)); const count = f.read.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event("focus")); await vi.advanceTimersByTimeAsync(60_000); });
  expect(f.read).toHaveBeenCalledTimes(count); expect(f.manage).not.toHaveBeenCalled();
});

it.each([undefined, "task-one"])("refreshes only the account with missing usage from %s settings and retains identity on failure", async sessionId => {
  const f = fixture(), row = f.pool.accounts[1]!;
  const expired = create(PluginEngineQuotaSchema, { windows: [{ label: "Expired", resetsAt: { seconds: 1n } }] });
  const current = create(PluginEngineAccountPoolSchema, { ...f.pool, canRefreshUsage: true,
    accounts: [{ ...f.pool.accounts[0]!, state: "signed-out" }, { ...row, quota: expired }] });
  const refreshed = create(PluginEngineAccountPoolSchema, { ...current, accounts: [current.accounts[0]!, row] });
  const refreshUsage = vi.fn<PluginEngineAccountsApi["refreshUsage"]>()
    .mockRejectedValueOnce(new Error("Original update unavailable")).mockResolvedValueOnce(refreshed);
  Object.assign(f.api, { refreshUsage });
  f.read.mockResolvedValue(current);
  await f.render(f.runtime, sessionId);
  if (sessionId) await click(t("engineAccounts.task"));
  f.read.mockClear();
  const usageLabel = t("engineAccounts.refreshUsage");
  expect([...document.querySelectorAll("button")].filter(button => button.textContent === usageLabel)).toHaveLength(1);
  await click(usageLabel);
  expect(refreshUsage).toHaveBeenCalledExactlyOnceWith("engine", row.id, expect.any(AbortSignal), sessionId, "engine");
  expect(document.body.textContent).toContain(t("engineAccounts.usageUnavailable"));
  expect(document.body.textContent).toContain("Bound user");

  await click(usageLabel);
  expect(document.body.textContent).toContain("63.5");
  expect(document.body.textContent).not.toContain(t("engineAccounts.usageUnavailable"));
  expect(document.body.textContent).not.toContain(usageLabel);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.manage).not.toHaveBeenCalled();
});

it("shows only the current historical assignment strategy with its translated label", async () => {
  const f = fixture();
  f.read.mockResolvedValue(create(PluginEngineAccountPoolSchema, { ...f.pool, strategy: "weighted" }));
  await f.render();
  const select = [...host.querySelectorAll("select")].find(item => item.value === "weighted")!;
  expect([...select.options].map(option => option.value)).toEqual(["expiring", "order", "weighted"]);
  expect(select.selectedOptions[0]!.textContent).toBe(t("settings.providerGroups.weighted"));
  expect(select.querySelector("optgroup")?.label).toBe(t("settings.providerGroups.retiredStrategies"));
  f.read.mockResolvedValue(f.pool); await click(t("common.refresh"));
  expect(host.querySelector('option[value="weighted"]')).toBeNull();
  expect(f.manage).not.toHaveBeenCalled();
});

it("keeps a newer streamed account over an old read and discards a late frame after the view closes", async () => {
  const f = fixture(), live = create(PluginEngineAccountPoolSchema, { ...f.pool, accounts: [create(PluginEngineAccountSchema, { id: "default", identity: "Live identity", running: 2 })] });
  let releaseRead!: (value: typeof f.pool) => void, releaseFrame!: () => void;
  f.read.mockImplementationOnce(() => new Promise(resolve => { releaseRead = resolve; }));
  const watch = vi.fn<PluginEngineAccountsApi["watch"]>(async function* () {
    yield live;
    await new Promise<void>(resolve => { releaseFrame = resolve; });
    yield f.pool;
  });
  Object.assign(f.api, { watch });
  await f.render();
  expect(watch).toHaveBeenCalledWith("engine", expect.any(AbortSignal), undefined, "engine");
  expect(host.textContent).toContain("Live identity");
  await act(async () => releaseRead(f.pool));
  expect(host.textContent).toContain("2 active"); expect(host.textContent).not.toContain("Bound user");
  await act(async () => root.render(null));
  expect(watch.mock.calls[0]![1].aborted).toBe(true);
  await act(async () => releaseFrame());
  expect(host.textContent).toBe("");
});

it("reopens the account stream on focus after a connection error or a close before the first frame", async () => {
  const f = fixture();
  const watch = vi.fn<PluginEngineAccountsApi["watch"]>(async function* () {});
  watch.mockImplementationOnce(async function* () { throw new Error("Connection interrupted"); });
  Object.assign(f.api, { watch });
  await f.render();
  expect(host.textContent).toContain("Bound user");
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(watch).toHaveBeenCalledTimes(2);
  const changed = create(PluginEngineAccountPoolSchema, { ...f.pool, accounts: [create(PluginEngineAccountSchema, { id: "default", identity: "Original after sign-in" })] });
  f.read.mockResolvedValue(changed);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.textContent).toContain("Original after sign-in"); expect(watch).toHaveBeenCalledTimes(3);
  expect(f.manage).not.toHaveBeenCalled();
});

it.each([
  [undefined, "engineAccounts.unassigned"],
  ["removed-account", "engineAccounts.taskUnavailable"]
] as const)("shows the task account state for binding %s without displaying another identity", async (boundAccountId, message) => {
  const f = fixture();
  f.read.mockResolvedValue(create(PluginEngineAccountPoolSchema, { ...f.pool, boundAccountId }));
  await f.render(f.runtime, "task-one");
  await click(t("engineAccounts.task"));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain(t(message));
  expect(dialog.textContent).not.toContain("Bound user");
  expect(dialog.textContent).not.toContain("Original user");
  expect(dialog.textContent).not.toContain(t("engineAccounts.readFailed"));
});

it("keeps the submitted sign-in operation across remount without sending another password", async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.render();
  expect(host.textContent).toContain("Bound user"); expect(host.textContent).toContain("12.0000");
  await click(t("engineAccounts.add")); const dialog = document.querySelector('[role="dialog"]')!;
  const field = dialog.querySelector<HTMLInputElement>('input[type="password"]')!, form = dialog.querySelector("form")!;
  field.value = "private-fixture-input";
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(f.manage).toHaveBeenCalledOnce();
  const [submitted, action, originalId, , , secret] = f.manage.mock.calls[0]!;
  expect(submitted).toBe(f.pool); expect(action).toMatchObject({ case: "login", value: { methodId: "token" } });
  expect(secret).toBe("private-fixture-input"); expect(field.value).toBe("");
  expect(sessionStorage.getItem('joko.engine-account-operation:["original-connection","engine","engine"]')).toBe(originalId);
  expect(JSON.stringify(sessionStorage)).not.toContain("private-fixture-input");
  await act(async () => root.render(null)); await f.render();
  await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(f.receipt).toHaveBeenCalledWith("engine", originalId, expect.any(AbortSignal), "engine");
  expect(f.manage).toHaveBeenCalledOnce(); expect(sessionStorage.length).toBe(0);
  expect(host.textContent).toContain(t("engineAccounts.saved"));
});

it("only reads the selected provider's pending sign-in and never offers cancellation on another provider", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const key = 'joko.engine-account-operation:["original-connection","engine","split"]';
  sessionStorage.setItem(key, "pending-login");
  f.receipt.mockImplementation(async (_, operationId) => create(PluginEngineAccountReceiptSchema, { operationId, state: "pending" }));
  await f.render(); await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(f.receipt).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain(t("engineAccounts.checkReceipt"));
  f.read.mockResolvedValue(create(PluginEngineAccountPoolSchema, { ...f.pool, providerId: "split" }));
  await f.render({ ...f.runtime, id: "split" }); await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(f.receipt).toHaveBeenCalledExactlyOnceWith("engine", "pending-login", expect.any(AbortSignal), "split");
  expect(host.textContent).toContain(t("providerLogin.cancel"));
  expect(sessionStorage.getItem(key)).toBe("pending-login");
  f.read.mockResolvedValue(f.pool);
  await f.render(); await act(async () => vi.advanceTimersByTimeAsync(1_500));
  expect(f.receipt).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain(t("providerLogin.cancel"));
  expect(host.textContent).not.toContain(t("engineAccounts.checkReceipt")); expect(f.manage).not.toHaveBeenCalled();
});
it("shows only the current task's bound account and retires a stale connection read", async () => {
  const f = fixture(); await f.render(f.runtime, "task-one");
  f.pool.accounts[1]!.state = "identity-mismatch";
  f.pool.accounts[1]!.signedInIdentity = "Other login";
  expect(f.read).not.toHaveBeenCalled();
  await click(t("engineAccounts.task")); expect(f.read).toHaveBeenCalledWith("engine", true, expect.any(AbortSignal), "task-one", "engine", undefined);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Bound user"); expect(dialog.textContent).not.toContain("Original user");
  expect(dialog.textContent).toContain(t("engineAccounts.signedInAs", { identity: "Other login" }));
  expect(dialog.textContent).toContain("Monthly"); expect(dialog.textContent).not.toContain(t("engineAccounts.add"));
  let finish!: (value: typeof f.pool) => void;
  f.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await f.render(); const stale = f.read.mock.calls.at(-1)![2];
  f.api.ownerKey = "replacement";
  f.read.mockResolvedValue(create(PluginEngineAccountPoolSchema, { ...f.pool, accounts: [create(PluginEngineAccountSchema, { identity: "Replacement" })] }));
  await f.render(); expect(stale.aborted).toBe(true);
  await act(async () => finish(f.pool));
  expect(host.textContent).toContain("Replacement"); expect(host.textContent).not.toContain("Bound user");
  const count = f.read.mock.calls.length; await f.render({ ...f.runtime, capabilities: new Set() });
  expect(host.textContent).toBe(""); expect(f.read).toHaveBeenCalledTimes(count);
});
it("sends a placement to the original provider and waits for confirmation before removing a separate provider", async () => {
  const f = fixture();
  f.manage.mockImplementation(async (_, __, operationId, ___, dispatch) => {
    dispatch(); return create(PluginEngineAccountReceiptSchema, { operationId, state: "succeeded" });
  });
  await f.render();
  const move = [...host.querySelectorAll("label")].find(label => label.textContent?.includes(t("engineAccounts.moveTo")))!.querySelector("select")!;
  await act(async () => { move.value = "new"; move.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(f.manage.mock.calls[0]?.[1]).toMatchObject({ case: "place", value: { accountId: "default" } });
  const separate = create(PluginEngineAccountPoolSchema, { ...f.pool, providerId: "split", strategy: "order" });
  f.read.mockResolvedValue(separate);
  await f.render({ ...f.runtime, id: "split" }); await click(t("engineAccounts.removeProvider"));
  expect(f.manage).toHaveBeenCalledOnce();
  await click(t("common.cancel"), document.querySelector('[role="alertdialog"]')!); expect(f.manage).toHaveBeenCalledOnce();
  await click(t("engineAccounts.removeProvider")); await click(t("common.remove"), document.querySelector('[role="alertdialog"]')!);
  expect(f.manage.mock.calls[1]?.slice(0, 2)).toEqual([separate, { case: "removeProviderId", value: "split" }]);
});
