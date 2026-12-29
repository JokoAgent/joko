// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { HostedAgentSettingsView, HostedAgentSettingsUpdate } from "../hosted-agent-settings.js";
import { translate } from "../i18n.js";
import { HostedAgentSettings } from "./HostedAgentSettings.js";

const roots: Root[] = [];
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
const t = (key: Parameters<typeof translate>[1], values?: Readonly<Record<string, string | number>>) => translate("zh-CN", key, values);
function fixture(name = "测试节点", inheritedReservePercent?: number) {
  let settings: HostedAgentSettingsView = { revision: 1n, remoteControlEnabled: false, providers: [{ backendId: "native-a", providerId: "provider", enabled: true }],
    limits: { perDevice: 16, total: 64 }, providerIdleMinutes: 30, idleReleaseMinutes: 0, limitsOverridden: false, usage: { total: 3, devices: 2, maximumDevice: 2 } };
  const getHostedAgentSettings = vi.fn(async () => settings);
  const getHostedAgentCatalog = vi.fn(async () => ({ backends: [{ backendId: "native-a", displayName: "真实运行时", providers: [{ providerId: "provider", displayName: "模型账户", connected: true, modelCount: 2, inheritedReservePercent }] }] }));
  const updateHostedAgentSettings = vi.fn(async (update: HostedAgentSettingsUpdate, expected: bigint, _signal?: AbortSignal) => {
    expect(expected).toBe(settings.revision);
    settings = { ...settings, revision: settings.revision + 1n,
      ...(update.kind === "remoteControl" ? { remoteControlEnabled: update.enabled } : update.kind === "provider" ? { providers: [{ backendId: update.backendId, providerId: update.providerId, enabled: update.enabled }] }
        : update.kind === "guestHomeRetention" ? { guestHomeRetention: { enabled: update.enabled, days: update.days } }
        : update.kind === "providerReserve" ? { providers: [{ ...settings.providers[0]!, reservePercent: update.percent }] }
        : update.kind === "providerIdle" ? { providerIdleMinutes: update.minutes } : update.kind === "idleRelease" ? { idleReleaseMinutes: update.minutes }
        : update.kind === "replaceLimits" ? { limits: update.limits, limitsOverridden: true }
        : update.kind === "limits" ? { limits: { perDevice: update.perDevice, total: update.total }, limitsOverridden: true }
          : { limits: { perDevice: 16, total: 64 }, limitsOverridden: false }) };
    return settings;
  });
  const controller = { getHostedAgentSettings, getHostedAgentCatalog, updateHostedAgentSettings, state: { activeProfile: { id: name, serverId: name, name }, connectionState: "connected", connectionGeneration: 1 } } as unknown as AppController;
  return { controller, getHostedAgentSettings, updateHostedAgentSettings, set: (value: Partial<HostedAgentSettingsView>) => { settings = { ...settings, ...value }; }, value: () => settings };
}
async function mount(controller: AppController) {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  await act(async () => root.render(<HostedAgentSettings controller={controller} t={t} />));
  return { container, root };
}
async function change(input: HTMLInputElement, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
}
function button(container: HTMLElement, text: string): HTMLButtonElement { const result = [...container.querySelectorAll("button")].find(value => value.textContent === text); if (!result) throw new Error(`Missing button ${text}.`); return result; }

it("edits only supported host reserves, validates drafts and distinguishes zero from inheritance", async () => {
  expect((await mount(fixture().controller)).container.textContent).not.toContain("为本机预留额度");
  const f = fixture("执行机", 20), { container } = await mount(f.controller);
  const field = () => container.querySelector<HTMLInputElement>('[aria-label="为本机预留额度"]')!;
  const key = async (value: string) => act(async () => { field().dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })); });
  expect(field().value).toBe(""); expect(field().placeholder).toBe("20");
  await change(field(), "100"); await key("Enter");
  expect(field().getAttribute("aria-invalid")).toBe("true"); expect(f.updateHostedAgentSettings).not.toHaveBeenCalled();
  await key("Escape"); expect(field().value).toBe("");
  await change(field(), "029"); await key("Enter");
  expect(f.updateHostedAgentSettings.mock.calls[0]?.slice(0, 2)).toEqual([
    { kind: "providerReserve", backendId: "native-a", providerId: "provider", percent: 29 }, 1n]);
  await act(async () => button(container, "+").click());
  expect(field().value).toBe("30");
  await act(async () => button(container, "0%").click());
  expect(field().value).toBe("0");
  await act(async () => button(container, "继承 20%").click());
  expect(field().value).toBe(""); expect(f.value().providers[0]?.enabled).toBe(true);
  expect(f.updateHostedAgentSettings.mock.calls.map(([update]) => update.kind === "providerReserve" && update.percent)).toEqual([29, 30, 0, undefined]);
});

it("keeps paused Provider choices, enables the exact native route and lowers limits without changing existing usage", async () => {
  const f = fixture(), { container } = await mount(f.controller);
  const master = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="允许远程调用模型"]')!;
  const provider = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="允许远程调用真实运行时的模型账户"]')!;
  expect(provider.disabled).toBe(true); expect(provider.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("默认 16 / 64"); expect(container.textContent).toContain("已有 3 个运行");
  await act(async () => master.click()); expect(f.updateHostedAgentSettings.mock.calls[0]?.slice(0, 2)).toEqual([{ kind: "remoteControl", enabled: true }, 1n]);
  const inputs = container.querySelectorAll<HTMLInputElement>('input[type="number"]'); await change(inputs[0]!, "1"); await change(inputs[1]!, "2");
  await act(async () => provider.click()); expect(f.updateHostedAgentSettings.mock.calls[1]?.slice(0, 2)).toEqual([{ kind: "provider", backendId: "native-a", providerId: "provider", enabled: false }, 2n]);
  expect(inputs[0]!.value).toBe("1"); expect(inputs[1]!.value).toBe("2");
  await act(async () => button(container, "保存").click()); expect(f.value().limits).toEqual({ perDevice: 1, total: 2 });
  expect(container.textContent).toContain("已有 3 个运行"); expect(container.textContent).toContain("降低额度不会停止现有运行");
  await act(async () => button(container, "恢复默认额度").click()); expect(f.value().limits).toEqual({ perDevice: 16, total: 64 });
});

it("only shows owner limits on capable hosts and saves inheritance, separate usage and return to shared admission", async () => {
  const older = await mount(fixture().controller);
  expect(older.container.textContent).not.toContain("所有者额度");
  const f = fixture();
  f.set({ supportsOwnerLimits: true, usage: { total: 3, devices: 2, maximumDevice: 2, ownerTotal: 1 } });
  const { container } = await mount(f.controller);
  const fields = container.querySelectorAll<HTMLInputElement>("form input[type=number]");
  const device = fields[2]!, total = fields[3]!;
  expect(device.value).toBe(""); expect(device.placeholder).toBe("16");
  await change(total, "1"); await change(device, "2");
  expect(button(container, "保存").disabled).toBe(true);
  await change(device, "");
  await act(async () => button(container, "保存").click());
  expect(f.updateHostedAgentSettings.mock.calls[0]?.slice(0, 2)).toEqual([
    { kind: "replaceLimits", limits: { perDevice: 16, total: 64, ownerTotal: 1 } }, 1n]);
  expect(container.textContent).toContain("所有者 1/1 · 访客 2/64");
  await change(device, "1"); await change(total, "3");
  await act(async () => button(container, "保存").click());
  expect(f.value().limits).toEqual({ perDevice: 16, total: 64, ownerPerDevice: 1, ownerTotal: 3 });
  await change(device, ""); await change(total, "");
  await act(async () => button(container, "保存").click());
  expect(f.value().limits).toEqual({ perDevice: 16, total: 64 });
  expect(container.textContent).toContain("与访客共用");
  expect(container.textContent).toContain("3 / 64");
});

it("rejects invalid quotas and reloads a CAS conflict without replaying the update or losing the reviewed draft", async () => {
  const f = fixture(); f.set({ remoteControlEnabled: true }); const { container } = await mount(f.controller);
  const inputs = container.querySelectorAll<HTMLInputElement>('input[type="number"]');
  await change(inputs[0]!, "0"); expect(button(container, "保存").disabled).toBe(true); expect(container.textContent).toContain("1–1000");
  await change(inputs[0]!, "1"); await change(inputs[1]!, "1001"); expect(button(container, "保存").disabled).toBe(true);
  await change(inputs[1]!, "2");
  f.updateHostedAgentSettings.mockImplementationOnce(async () => { f.set({ revision: 7n, limits: { perDevice: 8, total: 32 } }); throw new ConnectError("Concurrent change.", Code.Aborted); });
  await act(async () => button(container, "保存").click());
  expect(f.updateHostedAgentSettings).toHaveBeenCalledTimes(1); expect(f.getHostedAgentSettings).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("当前状态已刷新"); expect(container.textContent).toContain("当前：8"); expect(inputs[0]!.value).toBe("1"); expect(inputs[1]!.value).toBe("2");
  await act(async () => button(container, "保存").click()); expect(f.updateHostedAgentSettings.mock.calls[1]?.[1]).toBe(7n);
});

it("offers cleanup only on an enabled host and account but lets the owner turn an existing policy off after revocation", async () => {
  const f = fixture();
  f.set({ guestHomeRetention: { enabled: false, days: -1 } });
  const { container } = await mount(f.controller);
  const toggle = () => container.querySelector('[role="switch"][aria-label="清理闲置访客数据"]');
  const [master, provider] = container.querySelectorAll<HTMLButtonElement>('[role="switch"]');
  expect(toggle()).toBeNull();
  await act(async () => master!.click());
  expect(toggle()).not.toBeNull();
  await act(async () => provider!.click());
  expect(toggle()).toBeNull();
  const active = fixture();
  active.set({ guestHomeRetention: { enabled: true, days: 7 } });
  const revoked = (await mount({ ...active.controller, getHostedAgentCatalog: async () => ({ backends: [] }) } as AppController)).container;
  expect(revoked.querySelector('[role="switch"]')).toBeNull();
  expect(revoked.querySelector('input[max="3650"]')).toBeNull();
  await act(async () => button(revoked, "关闭自动清理").click());
  expect(active.value()).toMatchObject({ remoteControlEnabled: false, guestHomeRetention: { enabled: false, days: -1 } });
  expect(revoked.textContent).not.toContain("清理闲置访客数据");
});

it("keeps guest retention opt-in, validates whole days, and restores the disabled setting on the same host", async () => {
  const legacy = fixture();
  legacy.set({ remoteControlEnabled: true });
  expect((await mount(legacy.controller)).container.textContent).not.toContain("清理闲置访客数据");
  const f = fixture();
  f.set({ remoteControlEnabled: true, guestHomeRetention: { enabled: false, days: -1 } });
  const { container } = await mount(f.controller);
  const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="清理闲置访客数据"]')!;
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(f.updateHostedAgentSettings).not.toHaveBeenCalled();
  const input = container.querySelector<HTMLInputElement>('input[max="3650"]')!, form = input.closest("form")!;
  expect(input.value).toBe("");
  expect(form.textContent).toContain("永久删除");
  for (const invalid of ["0", "1.5", "3651", ""]) {
    await change(input, invalid);
    expect(button(form, "保存").disabled).toBe(true);
  }
  await change(input, "1");
  await act(async () => button(form, "保存").click());
  expect(f.value()).toMatchObject({ guestHomeRetention: { enabled: true, days: 1 }, providerIdleMinutes: 30, idleReleaseMinutes: 0 });
  await act(async () => button(toggle().closest("form")!, "关闭自动清理").click());
  expect(f.updateHostedAgentSettings.mock.calls.map(([update, revision]) => [update, revision])).toEqual([
    [{ kind: "guestHomeRetention", enabled: true, days: 1 }, 1n], [{ kind: "guestHomeRetention", enabled: false, days: -1 }, 2n]
  ]);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector('input[max="3650"]')).toBeNull();
});

it("edits and restores the Provider's idle setting while retaining independent controller pressure and quotas", async () => {
  const f = fixture(), { container } = await mount(f.controller);
  const input = container.querySelector<HTMLInputElement>('input[max="1440"]')!, form = input.closest("form")!;
  const save = () => button(form, "保存");
  expect(input.value).toBe("30"); expect(container.textContent).toContain("即使运行数量未达上限");
  await change(input, "1441"); expect(save().disabled).toBe(true); expect(form.textContent).toContain("0–1440");
  await change(input, "0"); await act(async () => save().click());
  expect(f.value()).toMatchObject({ providerIdleMinutes: 0, idleReleaseMinutes: 0, limits: { perDevice: 16, total: 64 } });
  await change(input, "1440"); await act(async () => save().click()); expect(f.value().providerIdleMinutes).toBe(1440);
  await act(async () => button(form, "恢复默认 30 分钟").click()); expect(input.value).toBe("30");
  expect(f.updateHostedAgentSettings.mock.calls.map(([update]) => update)).toEqual([
    { kind: "providerIdle", minutes: 0 }, { kind: "providerIdle", minutes: 1440 }, { kind: "providerIdle", minutes: 30 }
  ]);
});

it("retires pending reads when the selected node changes and hides owner controls in a shared guest task", async () => {
  const old = fixture("旧节点"), next = fixture("新节点");
  let finish!: (settings: HostedAgentSettingsView) => void; let oldSignal: AbortSignal | undefined;
  old.getHostedAgentSettings.mockImplementationOnce((signal?: AbortSignal) => { oldSignal = signal; return new Promise(resolve => { finish = resolve; }); });
  const { container, root } = await mount(old.controller);
  await act(async () => root.render(<HostedAgentSettings controller={next.controller} t={t} />)); expect(oldSignal?.aborted).toBe(true);
  await act(async () => finish({ ...old.value(), remoteControlEnabled: true }));
  expect(container.textContent).toContain("本节点：新节点"); expect(container.textContent).not.toContain("本节点：旧节点");
  expect(container.querySelector('[role="switch"][aria-label="允许远程调用模型"]')?.getAttribute("aria-checked")).toBe("false");
  const guest = { ...next.controller, state: { ...next.controller.state, sessionAccess: { role: "guest" } } } as unknown as AppController;
  await act(async () => root.render(<HostedAgentSettings controller={guest} t={t} />)); expect(container.textContent).toBe("");
});

it("hides accountless localKeyless ACP plugin harnesses from Hosted Agent toggles while keeping account-backed plugin engines", async () => {
  const f = fixture();
  const controller = {
    ...f.controller,
    getHostedAgentCatalog: vi.fn(async () => ({
      backends: [
        {
          backendId: "plugin-acp-pure",
          displayName: "Pure ACP Harness",
          nativeAdapterKind: "plugin-acp",
          providers: [{ providerId: "plugin-acp-pure", displayName: "Pure ACP Harness", accessKind: "localKeyless", connected: true, modelCount: 1 }]
        },
        {
          backendId: "plugin-acp-gemini",
          displayName: "Google Gemini Engine",
          nativeAdapterKind: "plugin-acp",
          providers: [{ providerId: "plugin-acp-gemini", displayName: "Google Gemini Accounts", accessKind: "localKeyless", connected: true, modelCount: 2 }]
        }
      ]
    })),
    state: {
      ...f.controller.state,
      snapshot: {
        backends: [
          { id: "plugin-acp-pure", capabilities: new Map() },
          { id: "plugin-acp-gemini", capabilities: new Map([["provider.engine_accounts", { name: "provider.engine_accounts", supported: true, options: [] }]]) }
        ],
        providers: []
      }
    }
  } as unknown as AppController;
  const { container } = await mount(controller);
  expect(container.textContent).toContain("Google Gemini Engine");
  expect(container.textContent).toContain("Google Gemini Accounts");
  expect(container.textContent).not.toContain("Pure ACP Harness");
});

it("edits and resets idleReleaseMinutes back to the 0-minute default", async () => {
  const f = fixture(), { container } = await mount(f.controller);
  const idleReleaseInput = container.querySelector<HTMLInputElement>('input[max="120"]')!;
  const idleReleaseForm = idleReleaseInput.closest("form")!;
  expect(idleReleaseInput.value).toBe("0");
  expect(button(idleReleaseForm, "恢复默认 0 分钟").disabled).toBe(true);

  await change(idleReleaseInput, "45");
  await act(async () => button(idleReleaseForm, "保存").click());
  expect(f.value().idleReleaseMinutes).toBe(45);

  const resetBtn = button(idleReleaseForm, "恢复默认 0 分钟");
  expect(resetBtn.disabled).toBe(false);
  await act(async () => resetBtn.click());
  expect(f.value().idleReleaseMinutes).toBe(0);
  expect(idleReleaseInput.value).toBe("0");
  expect(f.updateHostedAgentSettings.mock.calls.map(([update]) => update)).toEqual([
    { kind: "idleRelease", minutes: 45 },
    { kind: "idleRelease", minutes: 0 }
  ]);
});
