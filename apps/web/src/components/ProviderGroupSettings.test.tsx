// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { ProviderGroupSettings, type ProviderGroupSettingsTranslator } from "./ProviderGroupSettings.js";
import { TaskModelGroupSettings } from "./TaskModelGroupSettings.js";
import type { AppController } from "../controller.js";
import { createProviderGroupSettingsApi, type ProviderGroupSettingsApi } from "../provider-group-settings.js";
const roots: Root[] = [];
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
const t: ProviderGroupSettingsTranslator = (key, values) => key.split(".").at(-1)! + (values?.name ? " " + values.name : "");
function fixture(kind = contract.ProviderGroupMemberKind.LOCAL, available = true, capacity?: number, savedStrategy?: contract.ProviderGroupStrategy,
  fast?: { allowFast?: boolean }) {
  const key = { backendId: "native", providerId: "provider" }, member = create(contract.ProviderGroupMemberSchema, { key: "member", kind,
    ...key, nativeBackendId: key.backendId, nodeId: "node", displayName: "This computer", capacity, weight: 1 });
  let snapshot = create(contract.ProviderGroupSnapshotSchema, { key, revision: 1n, fastPolicySupported: !!fast, config: { ...fast,
    strategy: savedStrategy ?? contract.ProviderGroupStrategy.LEAST_BUSY, autoSwitch: true, members: [member] } });
  const get = vi.fn(async () => snapshot), update = vi.fn(async (_key: typeof key, revision: bigint, config: contract.ProviderGroupConfig | undefined) => {
    expect(revision).toBe(snapshot.revision); snapshot = create(contract.ProviderGroupSnapshotSchema, { key, revision: revision + 1n, config, fastPolicySupported: !!fast }); return snapshot;
  });
  const usage = vi.fn(async () => [create(contract.ProviderGroupUsageRowSchema, { group: key, memberKey: "old-member", nodeId: "old-node", nodeName: "Removed computer", partyId: "person", partyName: "Person",
    modelId: "model", turns: 2n, totalTokens: 14n, costMicros: 1000001n, currencyCode: "USD", estimated: true, tokensComplete: true, costComplete: false })]);
  const quota = vi.fn(async (_query: Omit<contract.GetProviderGroupMemberAccountUsageRequest, '$typeName'>, _signal?: AbortSignal) => create(contract.GetProviderGroupMemberAccountUsageResponseSchema, { memberKey: member.key, revision: 1n, state: 'ready',
    accountUsage: { providerId: key.providerId, primaryWindow: { usedPercent: 12.5, windowMinutes: 300, capacity: { status: "ready" as const, fullUsd: 200, remainingUsd: 175, fullTokens: 40_000_000, remainingTokens: 35_000_000,
    sampleCount: 4, observedDeltaPercent: 28, requiredDeltaPercent: 10, currentWindowUsd: 100, currentWindowTokens: 20_000_000,
    cacheReadRatio: 0.8, updatedAt: { seconds: 100n } } }, credits: { balance: '7.5000' } } }));
  const api: ProviderGroupSettingsApi = { getProviderGroup: get, listProviderGroupCandidates: async () => [create(contract.ProviderGroupCandidateSchema, { member, available })],
    updateProviderGroup: update, getProviderGroupUsage: usage, getProviderGroupMemberAccountUsage: quota };
  return { api, get, update, usage, quota, key };
}
async function mount(f: ReturnType<typeof fixture>) { const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  await act(async () => root.render(<ProviderGroupSettings locale="en" api={f.api} nodeName="Owner" providers={[{ ...f.key, displayName: "Native Provider" }]} t={t} />)); return { container, root }; }
function button(container: HTMLElement, text: string) { const value = [...container.querySelectorAll("button")].find(button => button.textContent === text); if (!value) throw new Error("Missing " + text); return value; }
it("round-trips each exact strategy and explicit or absent limits through the current owner client", async () => {
  const f = fixture();
  const current = await f.get();
  const save = vi.fn();
  const api = createProviderGroupSettingsApi(createClient(contract.ProviderGroupService, createRouterTransport(router =>
    router.service(contract.ProviderGroupService, {
      getProviderGroup: () => ({ group: current }),
      updateProviderGroup(request) {
        if (request.update.case !== "config") throw new Error("Missing group");
        save(request.update.value);
        return { group: { ...current, config: request.update.value } };
      }
    }))));
  const initial = (await api.getProviderGroup(f.key)).config!;
  expect(initial.members[0]?.capacity).toBeUndefined();
  const choices = contract.ProviderGroupStrategy;
  for (const strategy of [choices.LEAST_BUSY, choices.ROUND_ROBIN, choices.ORDERED, choices.WEIGHTED, choices.DRAIN,
    choices.MOST_HEADROOM, choices.LOWEST_COST]) {
    const config = create(contract.ProviderGroupConfigSchema, { ...initial, strategy,
      members: [...initial.members, { ...initial.members[0]!, key: "another", capacity: 4 }] });
    const read = await api.updateProviderGroup(f.key, current.revision, config);
    expect(read.config?.strategy).toBe(strategy);
    expect(read.config?.members.map(row => row.capacity)).toEqual([undefined, 4]);
  }
  for (const capacity of [0, -1, 17, 1.5]) {
    const invalid = create(contract.ProviderGroupConfigSchema, { ...initial, members: [{ ...initial.members[0]!, capacity }] });
    await expect(api.updateProviderGroup(f.key, current.revision, invalid)).rejects.toThrow("Invalid Provider group member");
  }
  expect(save).toHaveBeenCalledTimes(7);
});
it("offers Fast only for supported groups, preserving unset and explicit restrictions across other edits", async () => {
  const control = (view: HTMLElement) => view.querySelector<HTMLButtonElement>('[role="switch"][aria-label="allowFast"]');
  expect(control((await mount(fixture())).container)).toBeNull();
  const f = fixture(undefined, true, undefined, undefined, {}), { container } = await mount(f);
  expect(control(container)?.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("allowFastHint");
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[0]![2]?.allowFast).toBeUndefined();
  await act(async () => control(container)!.click());
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[1]![2]?.allowFast).toBe(false);
  expect(control(container)?.getAttribute("aria-checked")).toBe("false");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="autoSwitch"]')!.click());
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[2]![2]).toMatchObject({ autoSwitch: false, allowFast: false });
  await act(async () => control(container)!.click());
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[3]![2]).toMatchObject({ autoSwitch: false, allowFast: true });
});
it("keeps a concurrently disabled group Fast policy when the owner retries an unrelated edit", async () => {
  const f = fixture(undefined, true, undefined, undefined, { allowFast: true }), { container } = await mount(f);
  const capacity = container.querySelector<HTMLSelectElement>(".provider-group-settings__fields select")!;
  await choose(capacity, "9");
  const remote = (await f.get()).config!;
  await f.update(f.key, 1n, create(contract.ProviderGroupConfigSchema, { ...remote, allowFast: false }));
  f.update.mockRejectedValueOnce(new ConnectError("Changed", Code.Aborted));
  await act(async () => button(container, "save").click());
  expect(container.textContent).toContain("conflict");
  expect(container.querySelector('[aria-label="allowFast"]')?.getAttribute("aria-checked")).toBe("false");
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls.at(-1)?.[2]).toMatchObject({ allowFast: false, members: [{ capacity: 9 }] });
});
it("saves a family, group and source reserve together and can clear the family independently", async () => {
  const source = { providerRouteId: "provider-family/openai", sourceKey: "provider-family/openai", modelId: "text" };
  const catalog = create(contract.ListTaskModelGroupsResponseSchema, { sources: [{ source, available: true, providerName: "OpenAI" }],
    config: { revision: 3n, groups: [{ groupId: "manual", name: "Manual", candidates: [{ source }] }] } });
  const save = vi.fn(async (revision: bigint, groups: contract.TaskModelGroup[], autoReservePercent: Record<string, number>) =>
    create(contract.TaskModelGroupConfigSchema, { revision: revision + 1n, groups, autoReservePercent }));
  const controller = { state: { activeProfile: { id: "p", serverId: "server" }, snapshot: { backends: [] } },
    providerGroups: { taskModels: { list: async () => catalog, save } } } as unknown as AppController;
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  await act(async () => root.render(<TaskModelGroupSettings controller={controller} t={key => key.split(".").at(-1)!} />));
  const fields = [...container.querySelectorAll("select")].filter(entry => entry.options.length === 100);
  expect(fields).toHaveLength(3);
  const choose = async (position: number, percent: string) => act(async () => {
    fields[position]!.value = percent;
    fields[position]!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await choose(0, "20"); await choose(1, "10"); await choose(2, "99");
  await act(async () => button(container, "save").click());
  expect(save).toHaveBeenCalledExactlyOnceWith(3n,
    [expect.objectContaining({ reservePercent: 10, candidates: [expect.objectContaining({ reservePercent: 99 })] })], { openai: 20 }, expect.any(AbortSignal));
  await choose(0, "0"); await act(async () => button(container, "save").click());
  expect(save).toHaveBeenLastCalledWith(4n, [expect.objectContaining({ reservePercent: 10 })], {}, expect.any(AbortSignal));
});
it("persists only the selected local account against the displayed pool revision", async () => {
  const f = fixture(), source = create(contract.ProviderGroupKeySchema, { backendId: "native", providerId: "official" });
  const pool = (included: boolean, revision: bigint) => create(contract.GetLocalOpenAiPoolResponseSchema, { revision,
    accounts: [{ key: f.key, displayName: "My subscription", subscription: true, included: true }, { key: source, displayName: "Work key", included }] });
  const set = vi.fn(async () => pool(true, 8n));
  const { container } = await mount({ ...f, api: { ...f.api, localOpenAiPool: { get: async () => pool(false, 7n), set } } });
  const checkbox = container.querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  await act(async () => checkbox.click());
  expect(set).toHaveBeenCalledExactlyOnceWith(f.key, source, true, 7n, expect.any(AbortSignal));
  expect(checkbox.checked).toBe(true);
});
it('reads only the expanded original account and retires a late result when collapsed', async () => {
  const f = fixture(), { container } = await mount(f);
  expect(f.quota).not.toHaveBeenCalled();
  await act(async () => button(container, 'accountQuota').click());
  expect(f.quota).toHaveBeenCalledExactlyOnceWith({ key: create(contract.ProviderGroupKeySchema, f.key), expectedRevision: 1n, memberKey: 'member' }, expect.any(AbortSignal));
  expect(container.querySelector('[role="region"]')?.textContent).toContain('remaining');
  expect(container.querySelector('[role="region"]')?.textContent).toContain('7.5000');
  expect(container.querySelector('[role="region"]')?.textContent).toContain('~$175');
  await act(async () => button(container, 'accountQuota').click());
  let finish!: (value: Awaited<ReturnType<typeof f.quota>>) => void;
  f.quota.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => button(container, 'accountQuota').click());
  const signal = f.quota.mock.calls[1]?.[1] as AbortSignal;
  await act(async () => button(container, 'accountQuota').click());
  expect(signal.aborted).toBe(true);
  await act(async () => finish(create(contract.GetProviderGroupMemberAccountUsageResponseSchema, { memberKey: 'member', revision: 1n, state: 'ready', accountUsage: { providerId: 'provider', credits: { balance: 'LATE_ACCOUNT' } } })));
  expect(container.textContent).not.toContain('LATE_ACCOUNT'); expect(container.querySelector('[role="region"]')).toBeNull();
});
it('omits learned capacity supplied in an untrusted device member reply', async () => {
  const { container } = await mount(fixture(contract.ProviderGroupMemberKind.DEVICE));
  await act(async () => button(container, 'accountQuota').click());
  expect(container.textContent).toContain('7.5000');
  expect(container.textContent).not.toContain('~$175');
});
it.each([['shared', contract.ProviderGroupMemberKind.SHARE, true], ['offline', contract.ProviderGroupMemberKind.DEVICE, false]] as const)(
  'shows %s accounts without querying their quota', async (_state, kind, available) => {
    const f = fixture(kind, available), { container } = await mount(f);
    await act(async () => button(container, 'accountQuota').click());
    expect(f.quota).not.toHaveBeenCalled();
    expect(container.querySelector('[role="region"]')?.textContent).toContain(available ? 'quotaShared' : 'quotaOffline');
  });
async function choose(element: HTMLSelectElement, value: string) {
  await act(async () => { element.value = value; element.dispatchEvent(new Event("change", { bubbles: true })); });
}
async function input(element: HTMLInputElement, value: string) { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); }); }
it("offers automatic and ordered selection and saves exact member bounds in one CAS with real incomplete usage", async () => {
  const f = fixture(), { container } = await mount(f), strategy = container.querySelectorAll("select")[1]!;
  expect([...strategy.options].map(option => option.value)).toEqual(["1", "3"]);
  await act(async () => { strategy.value = String(contract.ProviderGroupStrategy.ORDERED); strategy.dispatchEvent(new Event("change", { bubbles: true })); });
  const limit = container.querySelector<HTMLSelectElement>(".provider-group-settings__fields select")!;
  expect([...limit.options].map(option => option.value)).toEqual(["unlimited", ...Array.from({ length: 16 }, (_, i) => String(i + 1))]);
  await choose(limit, "17"); expect(button(container, "save").disabled).toBe(true);
  await choose(limit, "16"); await act(async () => button(container, "save").click());
  expect(f.update).toHaveBeenCalledOnce(); expect(f.update.mock.calls[0]![2]).toMatchObject({ strategy: contract.ProviderGroupStrategy.ORDERED,
    members: [{ capacity: 16, weight: 1 }] });
  expect(container.textContent).toContain("Removed computer"); expect(container.textContent).toContain("1.000001"); expect(container.textContent).toContain("incomplete"); expect(container.textContent).toContain("estimated");
});
it.each([contract.ProviderGroupStrategy.ROUND_ROBIN, contract.ProviderGroupStrategy.WEIGHTED, contract.ProviderGroupStrategy.DRAIN,
  contract.ProviderGroupStrategy.MOST_HEADROOM, contract.ProviderGroupStrategy.LOWEST_COST])("keeps the saved selection %s until the owner explicitly replaces it", async saved => {
  const f = fixture(contract.ProviderGroupMemberKind.LOCAL, true, undefined, saved), { container } = await mount(f);
  const strategy = container.querySelectorAll("select")[1]!;
  expect(strategy.value).toBe(String(saved));
  expect([...strategy.options].map(option => option.value)).toEqual(["1", "3", String(saved)]);
  await choose(container.querySelector<HTMLSelectElement>(".provider-group-settings__fields select")!, "2");
  const weight = container.querySelector<HTMLInputElement>('.provider-group-settings__fields input[type="number"]');
  if (saved === contract.ProviderGroupStrategy.WEIGHTED) {
    await input(weight!, "101"); expect(button(container, "save").disabled).toBe(true);
    await input(weight!, "100");
  } else expect(weight).toBeNull();
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[0]?.[2]).toMatchObject({ strategy: saved,
    members: [{ capacity: 2, weight: saved === contract.ProviderGroupStrategy.WEIGHTED ? 100 : 1 }] });
  await act(async () => { strategy.value = "1"; strategy.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => button(container, "save").click());
  expect([...strategy.options].map(option => option.value)).toEqual(["1", "3"]);
  expect(f.update.mock.calls[1]?.[2]?.strategy).toBe(contract.ProviderGroupStrategy.LEAST_BUSY);
});
it("preserves the user's draft after a CAS conflict and never retries the failed mutation", async () => {
  const f = fixture(); f.update.mockRejectedValueOnce(new ConnectError("Changed", Code.Aborted)); const { container } = await mount(f);
  const capacity = container.querySelector<HTMLSelectElement>(".provider-group-settings__fields select")!; await choose(capacity, "9"); await act(async () => button(container, "save").click());
  expect(capacity.value).toBe("9"); expect(container.textContent).toContain("conflict"); expect(f.update).toHaveBeenCalledOnce();
  await act(async () => button(container, "delete").click());
  expect(f.update).toHaveBeenCalledOnce();
  await act(async () => button(dialog(), "delete").click()); expect(f.update.mock.calls[1]![2]).toBeUndefined();
});
it("distinguishes unlimited concurrency from an explicit four on every save", async () => {
  const f = fixture(contract.ProviderGroupMemberKind.LOCAL, true), { container } = await mount(f);
  const limit = [...container.querySelectorAll("select")].find(item => item.querySelector('option[value="unlimited"]'))!;
  expect(limit.value).toBe("unlimited");
  for (const value of ["4", "unlimited"]) {
    await act(async () => { limit.value = value; limit.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => button(container, "save").click());
    expect(f.update.mock.calls.at(-1)?.[2]?.members[0]?.capacity).toBe(value === "unlimited" ? undefined : 4);
  }
});
function dialog() {
  const panel = document.querySelector<HTMLElement>('[role="alertdialog"]');
  if (!panel) throw new Error("Missing group confirmation");
  return panel;
}
async function groupFixture(singleRemote = false) {
  const f = fixture();
  const { LOCAL, DEVICE } = contract.ProviderGroupMemberKind;
  const make = (nodeId: string, key: string, enabled = true, available = true) => create(contract.ProviderGroupCandidateSchema, {
    member: { key, kind: nodeId === "Home" ? LOCAL : DEVICE, nodeId, backendId: "native-" + key, nativeBackendId: "native",
      providerId: key, displayName: nodeId, weight: 1 }, available, remotelyEnabled: enabled, providerName: "Account " + key
  });
  const a = make("Lab", "a"), b = make("Lab", "b"), extra = make("Lab", "extra");
  const desk = make("Desk", "desk"), home = make("Home", "home"), second = make("Home", "second");
  const list = [desk, second, b, home, a, extra, make("Other", "disabled", false), make("Other", "offline", true, false)];
  f.api.listProviderGroupCandidates = async () => list;
  const current = await f.get();
  current.config!.members = singleRemote ? [a.member!] : [home.member!, second.member!, a.member!, b.member!, desk.member!];
  const { container, root } = await mount(f);
  const control = (label: string) => {
    const value = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === label);
    if (!value) throw new Error("Missing " + label);
    return value;
  };
  const choose = (key: string) => {
    const label = [...container.querySelectorAll("label.provider-group-settings__choice")].find(row => row.querySelector("strong")?.textContent === "Account " + key);
    if (!label) throw new Error("Missing " + key);
    return label.querySelector("input")!;
  };
  return { f, container, root, control, choose };
}
it("keeps local members fixed to their device and reorders devices separately from accounts", async () => {
  const { f, control, choose, container } = await groupFixture();
  expect(choose("home").checked).toBe(true);
  for (const key of ["home", "second", "disabled", "offline"]) expect(choose(key).disabled).toBe(true);
  expect(control("moveDeviceUp Lab").disabled).toBe(true);
  expect(control("moveUp Account a").disabled).toBe(true);
  expect(control("moveDown Account b").disabled).toBe(true);
  await act(async () => control("moveDown Account a").click());
  await act(async () => control("moveUp Account second").click());
  await act(async () => choose("extra").click());
  await act(async () => control("moveDeviceUp Desk").click());
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[0]?.[2]?.members.map(member => member.key)).toEqual(["second", "home", "desk", "b", "a", "extra"]);
});
it("requires a named confirmation to remove a remote member and keeps a cancelled draft untouched", async () => {
  const { f, choose, container } = await groupFixture();
  await act(async () => choose("b").click());
  expect(dialog().textContent).toContain("removeMember Account b");
  expect(choose("b").checked).toBe(true);
  await act(async () => button(dialog(), "cancel").click());
  expect(choose("b").checked).toBe(true);
  await act(async () => choose("b").click());
  await act(async () => button(dialog(), "remove").click());
  expect(choose("b").checked).toBe(false);
  expect(f.update).not.toHaveBeenCalled();
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[0]?.[2]?.members.map(member => member.key)).toEqual(["home", "second", "a", "desk"]);
});
it("cannot dissolve a saved group by undoing its only unsaved addition", async () => {
  const { f, choose, container } = await groupFixture(true);
  await act(async () => choose("extra").click());
  await act(async () => choose("a").click());
  await act(async () => button(dialog(), "remove").click());
  await act(async () => choose("extra").click());
  expect(dialog().textContent).toContain("removeLast");
  await act(async () => button(dialog(), "cancel").click());
  expect(choose("extra").checked).toBe(true);
  await act(async () => button(container, "save").click());
  expect(f.update.mock.calls[0]?.[2]?.members.map(member => member.key)).toEqual(["extra"]);
});
it("confirms dissolution of the last remote member and retires a prompt after an authenticated owner changes", async () => {
  const f = fixture(contract.ProviderGroupMemberKind.DEVICE), { container, root } = await mount(f);
  const remove = () => container.querySelector<HTMLInputElement>(".provider-group-settings__choice input")!.click();
  await act(async () => remove());
  expect(dialog().textContent).toContain("removeLast");
  await act(async () => button(dialog(), "cancel").click());
  expect(f.update).not.toHaveBeenCalled();
  await act(async () => remove());
  await act(async () => button(dialog(), "delete").click());
  expect(f.update).toHaveBeenCalledOnce();
  expect(f.update.mock.calls[0]?.slice(0, 3)).toEqual([expect.objectContaining(f.key), 1n, undefined]);
  const next = fixture();
  await act(async () => root.render(<ProviderGroupSettings locale="en" api={next.api} nodeName="Next" providers={[{ ...next.key, displayName: "New" }]} t={t} />));
  await act(async () => button(container, "delete").click());
  const old = button(dialog(), "delete");
  const last = fixture();
  last.get.mockRejectedValueOnce(new Error("Retired"));
  await act(async () => root.render(<ProviderGroupSettings locale="en" api={last.api} nodeName="Last" providers={[{ ...last.key, displayName: "Last" }]} t={t} />));
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(container.querySelector(".provider-group-settings__member")).toBeNull();
  await act(async () => old.click());
  expect(next.update).not.toHaveBeenCalled(); expect(last.update).not.toHaveBeenCalled();
});
it("ignores an old source response after switching the authenticated owner API", async () => {
  const old = fixture(), next = fixture(); let finish!: (value: contract.ProviderGroupSnapshot) => void;
  old.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })); const { root, container } = await mount(old);
  await act(async () => root.render(<ProviderGroupSettings locale="en" api={next.api} nodeName="Next" providers={[{ ...next.key, displayName: "New Provider" }]} t={t} />));
  await act(async () => finish(create(contract.ProviderGroupSnapshotSchema, { key: old.key, revision: 999n, config: { strategy: contract.ProviderGroupStrategy.ORDERED, members: [] } })));
  expect(container.querySelectorAll("select")[1]!.value).toBe(String(contract.ProviderGroupStrategy.LEAST_BUSY)); expect(container.textContent).not.toContain("loadFailed");
});
it("keeps refresh available after the first group read fails with a single provider", async () => {
  const f = fixture(); f.get.mockRejectedValueOnce(new Error("temporary read failure"));
  const { container } = await mount(f);
  expect(container.textContent).toContain("loadFailed");
  expect(container.querySelector('input[type="number"]')).toBeNull();
  await act(async () => button(container, "refresh").click());
  expect(f.get).toHaveBeenCalledTimes(2);
  expect(container.querySelector<HTMLSelectElement>(".provider-group-settings__fields select")?.value).toBe("unlimited");
  expect(container.textContent).not.toContain("loadFailed");
});
it("hides prior usage when the period changes and distinguishes loading, failure, and empty results", async () => {
  const f = fixture(), { container } = await mount(f);
  const panel = container.querySelector<HTMLElement>(".provider-group-settings__usage")!;
  expect(panel.textContent).toContain("1.000001");
  let fail!: (error: unknown) => void;
  f.usage.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  await act(async () => { const select = panel.querySelector("select")!; select.value = "7d"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(panel.querySelector("table")).toBeNull();
  expect(panel.querySelector('[role="status"]')).not.toBeNull();
  expect(panel.textContent).not.toContain("noUsage");
  await act(async () => fail(new Error("usage unavailable")));
  expect(panel.querySelector("table")).toBeNull();
  expect(panel.textContent).toContain("loadFailed");
  expect(panel.textContent).not.toContain("noUsage");
  f.usage.mockResolvedValueOnce([]);
  await act(async () => button(panel, "refresh").click());
  expect(panel.textContent).toContain("noUsage");
  expect(panel.textContent).not.toContain("loadFailed");
});
