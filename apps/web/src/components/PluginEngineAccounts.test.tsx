// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { PluginEngineAccountPoolSchema, PluginEngineAccountReceiptSchema, PluginEngineAccountSchema, type PluginEngineAccountsApi } from "@joko/contracts";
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
  const api = { ownerKey: "original-connection", read, receipt, manage };
  const controller = { state: { connectionGeneration: 1, effectiveLocale: "en" }, pluginEngineAccounts: () => api } as unknown as AppController;
  const runtime = { backendId: pool.backendId, capabilities: new Set(["provider.engine_accounts"]) } as unknown as ProviderRuntimeView;
  const render = async (target = runtime, sessionId?: string) => {
    await act(async () => root.render(<PluginEngineAccounts controller={controller} t={t} runtime={target} sessionId={sessionId} />));
  };
  return { api, manage, pool, read, receipt, render, runtime };
}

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
  expect(sessionStorage.getItem('joko.engine-account-operation.v2:["original-connection","engine","engine"]')).toBe(originalId);
  expect(JSON.stringify(sessionStorage)).not.toContain("private-fixture-input");
  await act(async () => root.render(null)); await f.render();
  await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(f.receipt).toHaveBeenCalledWith("engine", originalId, expect.any(AbortSignal), "engine");
  expect(f.manage).toHaveBeenCalledOnce(); expect(sessionStorage.length).toBe(0);
  expect(host.textContent).toContain(t("engineAccounts.saved"));
});

it("recovers a legacy pending login only on its original provider and never offers cancellation on another provider", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const old = "joko.engine-account-operation.v1:original-connection:engine";
  sessionStorage.setItem(old, "old-login");
  f.receipt.mockImplementation(async (_, id, __, providerId) => providerId === "engine" ? undefined
    : create(PluginEngineAccountReceiptSchema, { operationId: id, state: "pending" }));
  await f.render(); await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(sessionStorage.getItem(old)).toBe("old-login");
  expect(host.textContent).not.toContain(t("engineAccounts.checkReceipt"));
  f.read.mockResolvedValue(create(PluginEngineAccountPoolSchema, { ...f.pool, providerId: "split" }));
  await f.render({ ...f.runtime, id: "split" }); await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(host.textContent).toContain(t("providerLogin.cancel"));
  expect(sessionStorage.getItem(old)).toBeNull();
  expect(sessionStorage.getItem('joko.engine-account-operation.v2:["original-connection","engine","split"]')).toBe("old-login");
  await f.render(); await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(host.textContent).not.toContain(t("engineAccounts.checkReceipt")); expect(f.manage).not.toHaveBeenCalled();
});
it("shows only the current task's bound account and retires a stale connection read", async () => {
  const f = fixture(); await f.render(f.runtime, "task-one");
  f.pool.accounts[1]!.state = "identity-mismatch";
  f.pool.accounts[1]!.signedInIdentity = "Other login";
  expect(f.read).not.toHaveBeenCalled();
  await click(t("engineAccounts.task")); expect(f.read).toHaveBeenCalledWith("engine", true, expect.any(AbortSignal), "task-one", "engine");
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
