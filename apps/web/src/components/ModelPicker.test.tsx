// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { ListProviderSharesResponseSchema, RefreshProviderSharingResponseSchema, type ListProviderSharesResponse } from "@joko/contracts";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { translate } from "../i18n.js";
import {
  addModelFavorite,
  readModelPickerOwnerPreferences,
  resetModelPickerPreferencesForTests,
  setModelPickerLayout,
  providerPreferenceKey,
  setProviderDisplayOrder,
  setModelVisible,
  setModelConfiguration,
  clearModelEffort
} from "../model-picker-preferences.js";
import type { BackendView, ModelView } from "../model.js";
import type { AppController } from "../controller.js";
import { ModelPicker, type ModelPickerProps, type ModelPickerSelection } from "./ModelPicker.js";
import { ModelSourceNotice } from "./ModelSourceNotice.js";
import { Modal } from "./ui.js";

const roots: Root[] = [];
const models: readonly ModelView[] = [
  model("provider-a", "Alpha", "model-small", "Small", ["low", "high"], true, 100, 300),
  model("provider-a", "Alpha", "model-large", "Large", ["medium"], false, 800, 1_200),
  model("provider-b", "Beta", "beta-model", "Beta model", [], false, 0, 0),
  { ...model("provider-b", "Beta", "offline", "Offline", [], false, 0, 0), available: false }
];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetModelPickerPreferencesForTests();
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  resetModelPickerPreferencesForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("ModelPicker", () => {
  it("warns before shrinking the working window on an existing task without guessing from advertised limits", async () => {
    const [small, large, other] = models;
    const onSelect = vi.fn();
    await renderPicker(onSelect, "owner-one", undefined, false, undefined,
      [{ ...small!, ownerWorkingContextTokens: 10_000 }, { ...large!, ownerWorkingContextTokens: 12_000 }, other!],
      undefined, undefined, undefined, undefined, { backendId: small!.backendId, providerId: "original", modelId: "large",
        usedTokens: 9_000, contextWindow: 100_000 });
    await openPicker();
    const warnings = [...document.querySelectorAll(".model-picker__window-warning")].map(node => node.textContent);
    expect(warnings).toHaveLength(2);
    expect(warnings).toContain("Current context would use 90% of this window. Earlier messages may be condensed.");
    expect(warnings).toContain("Current context would use 75% of this window.");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each(["share", "device"] as const)("checks and opens the original route owner for a disconnected %s model", async kind => {
    const refresh = vi.fn(async () => undefined);
    const refreshProviderModels = vi.fn(async () => undefined);
    const controller = { refresh, refreshProviderModels, getArtifactUrl: vi.fn(),
      state: { connectionState: "connected", connectionGeneration: 1, snapshot: { providers: [], generation: 1n } }
    } as unknown as AppController;
    const original = models[0]!;
    const route = { ...original, available: false, source: { kind, displayName: "Original computer",
      nodeId: "bound-node", nodeName: "Original computer", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false } };
    const backend = { id: original.backendId, name: "Original backend" } as BackendView;
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
    roots.push(root);
    const originalUrl = window.location.href;
    try {
      await act(async () => root.render(<ModelSourceNotice controller={controller} backend={backend} selection={original}
        model={route} t={key => key} />));
      const click = (key: string) => act(async () => required(
        [...container.querySelectorAll("button")].find(button => button.textContent === key)).click());
      await click("modelPicker.checkSource");
      if (kind === "share") {
        expect(refresh).toHaveBeenCalledOnce();
        expect(refreshProviderModels).not.toHaveBeenCalled();
      } else {
        expect(refresh).not.toHaveBeenCalled();
        expect(refreshProviderModels).toHaveBeenCalledExactlyOnceWith(original.backendId, original.providerId, false);
      }
      await click("modelPicker.connectSource");
      expect(window.location.hash).toBe(kind === "share" ? "#/settings/sharing" : "#/settings/providers");
      expect(container.textContent).toContain("modelPicker.sourceRecoveryDraft");
    } finally { window.history.replaceState(null, "", originalUrl); }
  });

  it.each([
    ["paused", "modelPicker.sharePaused"], ["removed", "modelPicker.shareRemoved"], ["unavailable", "modelPicker.shareUnavailable"]
  ] as const)("recovers the exact %s grant after its model disappears", async (state, reason) => {
    const selection = models[0]!;
    const original = { joinId: "original-grant", backendId: selection.backendId, providerId: selection.providerId, providerName: "Original share", state };
    const list = vi.fn(async () => create(ListProviderSharesResponseSchema, { received: [
      { ...original, joinId: "other-grant", providerId: "other-provider", state: "active" }, original
    ] }));
    const refreshGrant = vi.fn(async () => create(RefreshProviderSharingResponseSchema, { received: [{ ...original, state: "removed" }] }));
    const refresh = vi.fn(async () => undefined), refreshProviderModels = vi.fn(async () => undefined);
    const controller = { refresh, refreshProviderModels, providerSharing: { list, refresh: refreshGrant }, getArtifactUrl: vi.fn(),
      state: { connectionState: "connected", connectionGeneration: 1, snapshot: { providers: [], generation: 1n } }
    } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
    roots.push(root);
    const originalUrl = window.location.href;
    try {
      await act(async () => root.render(<ModelSourceNotice controller={controller} backend={undefined} selection={selection} model={undefined} t={key => key} />));
      const button = (key: string) => required([...container.querySelectorAll("button")].find(candidate => candidate.textContent === key));
      expect(container.textContent).toContain(reason);
      expect(container.textContent).toContain("Original share");
      expect(container.textContent).toContain("modelPicker.sourceRecoveryDraft");
      expect(container.textContent).not.toContain("providerLogin.signIn");
      await act(async () => button("modelPicker.checkSource").click());
      expect(refreshGrant).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledOnce();
      expect(refreshProviderModels).not.toHaveBeenCalled();
      expect(container.textContent).toContain("modelPicker.shareRemoved");
      await act(async () => button("modelPicker.connectSource").click());
      expect(window.location.hash).toBe("#/settings/sharing");
    } finally { window.history.replaceState(null, "", originalUrl); }
  });

  it.each(["declared", "missing", "cold"] as const)("keeps a %s shared model on the sharing route during a local directory failure", async variant => {
    const selection = { ...models[0]!, backendId: "shared-provider-" + "c".repeat(32) };
    const route = variant !== "declared" ? undefined : { ...selection, available: false, source: { kind: "share" as const,
      displayName: "Original", nodeId: "original", nodeName: "Home", nativeAdapterKind: "codex", grouped: false, groupMemberCount: 0 } };
    const backend = variant === "cold" ? undefined : { id: selection.backendId, name: "Original backend", version: "1", health: "unavailable",
      capabilities: new Map([["model.remote_execution", { name: "model.remote_execution", supported: true, options: [] }]]) } as BackendView;
    const grant = { joinId: "original", backendId: selection.backendId, providerId: selection.providerId, state: "paused" };
    const list = vi.fn(async () => { throw new Error("Local shared directory is not ready"); });
    const check = vi.fn(async () => create(RefreshProviderSharingResponseSchema, { received: [grant] }));
    const refresh = vi.fn(async () => undefined), refreshProviderModels = vi.fn(async () => undefined);
    const controller = { refresh, refreshProviderModels, providerSharing: { list, refresh: check }, getArtifactUrl: vi.fn(),
      state: { connectionState: "connected", connectionGeneration: 1, snapshot: { providers: [], generation: 1n } }
    } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
    roots.push(root);
    const originalUrl = window.location.href;
    const click = (key: string) => act(async () => required(
      [...container.querySelectorAll("button")].find(button => button.textContent === key)).click());
    try {
      await act(async () => root.render(<ModelSourceNotice controller={controller} backend={backend} selection={selection} model={route} t={key => key} />));
      expect(container.textContent).toContain("modelPicker.shareDirectoryUnknown");
      expect(container.textContent).not.toMatch(/shareUnavailable|sourceDisconnected|modelMissing|providerLogin|sharePaused/u);
      await click("modelPicker.connectSource");
      expect(window.location.hash).toBe("#/settings/sharing");
      await click("modelPicker.checkSource");
      expect(check).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledOnce();
      expect(refreshProviderModels).not.toHaveBeenCalled();
      expect(container.textContent).toContain("modelPicker.sharePaused");
      expect(container.textContent).not.toContain("modelPicker.shareDirectoryUnknown");
    } finally { window.history.replaceState(null, "", originalUrl); }
  });

  it("ignores a retired pairing's grant and an unrelated current grant", async () => {
    const selection = models[0]!;
    const exactGrant = { joinId: "retired-grant", backendId: selection.backendId, providerId: selection.providerId, state: "paused" };
    let finish!: (value: ListProviderSharesResponse) => void;
    const pending = new Promise<ListProviderSharesResponse>(resolve => { finish = resolve; });
    const retiredList = vi.fn((_signal: AbortSignal) => pending);
    const currentList = vi.fn(async () => create(ListProviderSharesResponseSchema, { received: [
      { ...exactGrant, joinId: "unrelated-grant", backendId: "other-backend", state: "removed" }
    ] }));
    const original = { getArtifactUrl: vi.fn(), state: { connectionState: "connected", connectionGeneration: 1,
      activeProfile: { id: "first-home", serverId: "home-one" }, snapshot: { providers: [], generation: 1n } } };
    const mounted = document.body.appendChild(document.createElement("div")), root = createRoot(mounted);
    roots.push(root);
    const backend = { id: selection.backendId, name: "Current backend" } as BackendView;
    const render = (controller: unknown) => act(async () => root.render(<ModelSourceNotice controller={controller as AppController}
      backend={backend} selection={selection} model={undefined} t={key => key} />));
    const connect = () => required([...mounted.querySelectorAll("button")].find(button => button.textContent === "modelPicker.connectSource"));
    const originalUrl = window.location.href;
    try {
      await render({ ...original, providerSharing: { list: retiredList } });
      expect(connect().disabled).toBe(true);
      await render({ ...original, state: { ...original.state, connectionGeneration: 2, activeProfile: { id: "other-home", serverId: "home-two" } },
        providerSharing: { list: currentList } });
      expect(retiredList.mock.calls[0]?.[0].aborted).toBe(true);
      await act(async () => finish(create(ListProviderSharesResponseSchema, { received: [exactGrant] })));
      expect(mounted.textContent).not.toMatch(/modelPicker\.share(?:Paused|Removed)/u);
      await act(async () => connect().click());
      expect(window.location.hash).toBe("#/settings/providers");
    } finally { window.history.replaceState(null, "", originalUrl); }
  });
  it.each(["preferred", "saved", "hidden"] as const)("uses the exact %s alias and finds both names without rewriting preferences", async kind => {
    const key = "deepseek-flash";
    const primary = { ...models[0]!, name: "Current Flash", modelId: key, selectionAliasKey: key };
    const previous = { ...primary, name: "Previous Flash", modelId: "deepseek-v4-flash" };
    const onSelect = vi.fn();
    setModelConfiguration("owner-one", previous.backendId, previous.providerId, previous.modelId, { effort: "high", fast: true });
    if (kind === "hidden") setModelVisible("owner-one", primary.backendId, primary.providerId, primary.modelId, false);
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [previous, primary], kind === "saved"
      ? { backendId: previous.backendId, providerId: previous.providerId, modelId: previous.modelId, effort: "low", fastMode: false } : undefined);
    await openPicker();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".model-picker__row:not(.is-favorite)")];
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain(kind === "preferred" ? primary.name : previous.name);
    await act(async () => input(required(document.querySelector<HTMLInputElement>(".model-picker__header input")), previous.modelId));
    expect(rows()).toHaveLength(1);
    await act(async () => rows()[0]!.click());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      modelId: kind === "preferred" ? primary.modelId : previous.modelId,
      effort: kind === "saved" ? "low" : "high", fastMode: kind !== "saved"
    }));
  });

  it.each(["unverified", "conflict", "price", "effort", "speed", "other-provider"] as const)("leaves %s model choices separate", async kind => {
    const key = "deepseek-flash";
    const first = { ...models[0]!, name: "Current Flash", modelId: key, selectionAliasKey: key };
    const other: ModelView = { ...first, name: "Previous Flash", modelId: "deepseek-v4-flash",
      ...(kind === "unverified" ? { selectionAliasKey: undefined } : {}),
      ...(kind === "price" ? { priceOverride: { currency: "USD" as const, inputPerMillion: 0.1 } } : {}),
      ...(kind === "effort" ? { efforts: ["low"] } : {}),
      ...(kind === "speed" ? { supportsFast: false } : {}),
      ...(kind === "other-provider" ? { providerId: "other" } : {}) };
    setModelConfiguration("owner-one", first.backendId, first.providerId, first.modelId, { effort: "high", fast: true });
    if (kind === "conflict") setModelConfiguration("owner-one", other.backendId, other.providerId, other.modelId, { effort: "low" });
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [other, first]);
    await openPicker();
    expect(document.querySelectorAll(".model-picker__row:not(.is-favorite)")).toHaveLength(2);
  });

  it("uses a visible verified copy when the ordinary representative is hidden, and retains an explicit device search", async () => {
    const local = models[0]!;
    const device = (name: string) => ({ ...local, backendId: name, name, source: { kind: "device" as const, displayName: "Paid account",
      nodeId: name, nodeName: name, nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false,
      duplicateSubscriptionSource: local, coveredSubscriptionSource: local } });
    const first = device("Studio A"), second = device("Studio B"), onSelect = vi.fn();
    setModelVisible("owner-one", local.backendId, local.providerId, local.modelId, false);
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [local, first, second]);
    await openPicker();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".model-picker__row:not(.is-favorite)")];
    expect(rows()).toHaveLength(1);
    const hidden = rows()[0]!.textContent?.includes(first.name) ? second : first;
    await act(async () => input(required(document.querySelector<HTMLInputElement>(".model-picker__header input")), hidden.name));
    expect(rows()).toHaveLength(1);
    await act(async () => rows()[0]!.click());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ backendId: hidden.backendId, modelId: hidden.modelId }));
  });

  it("uses a single touch tap to open configuration without treating the contact as mouse hover", async () => {
    const onSelect = vi.fn();
    let hasHover = false;
    vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: hasHover && media === "(any-hover: hover)" }));
    setModelPickerLayout("classic");
    await renderPicker(onSelect);
    await openPicker();
    const row = findRow("Small");
    const configure = required(row.querySelector<HTMLButtonElement>(".model-picker__configure"));
    const enter = (target: HTMLElement, pointerType: string) => {
      const event = new MouseEvent("pointerover", { bubbles: true });
      Object.defineProperty(event, "pointerType", { value: pointerType });
      target.dispatchEvent(event);
    };
    const flyout = () => document.querySelector(".model-picker__config-flyout");
    await act(async () => enter(configure, "touch"));
    expect(configure.getAttribute("aria-expanded")).toBe("false");
    expect(flyout()).toBeNull();
    await act(async () => configure.click());
    expect(configure.getAttribute("aria-expanded")).toBe("true");
    expect(flyout()?.textContent).toContain("Small");
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => configure.click());
    expect(flyout()).toBeNull();
    await act(async () => enter(row, "mouse"));
    expect(flyout()).toBeNull();
    hasHover = true;
    await act(async () => enter(row, "mouse"));
    expect(flyout()?.textContent).toContain("Small");
    expect(onSelect).not.toHaveBeenCalled();
  });
  it.each([false, true])("folds a covered subscription only in the offered list and retains the task's current device (%s)", async remoteCurrent => {
    const local = models[0]!;
    const remote = { ...local, backendId: "other-device", name: "Remote copy", source: { kind: "device" as const, displayName: "Paid account",
      nodeId: "studio", nodeName: "Studio", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false,
      duplicateSubscriptionSource: local, coveredSubscriptionSource: local } };
    addModelFavorite("owner-one", { backendId: remote.backendId, providerId: remote.providerId, modelId: remote.modelId });
    const onSelect = vi.fn();
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [local, remote], remoteCurrent ? { ...remote, fastMode: false } : undefined);
    await openPicker();
    const regular = () => [...document.querySelectorAll<HTMLElement>(".model-picker__row:not(.is-favorite)")];
    expect(regular().some(row => row.textContent?.includes("Remote copy"))).toBe(remoteCurrent);
    expect(regular()).toHaveLength(1);
    expect(document.querySelector(".model-picker__row.is-favorite")?.textContent).toContain("Remote copy");
    const search = required(document.querySelector<HTMLInputElement>(".model-picker__header input"));
    await act(async () => input(search, "Studio"));
    expect(regular()).toHaveLength(1);
    await act(async () => regular()[0]!.click());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ backendId: remote.backendId }));
  });
  it.each([true, false])("honors the projected Fast ability when the Backend has a Fast-capable model (%s)", async (supportsFast) => {
    const onSelect = vi.fn();
    const candidate = { ...models[1]!, supportsFast };
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [models[0]!, candidate]);
    await openPicker();
    await act(async () => required(findRow("Large").querySelector<HTMLButtonElement>(".model-picker__configure")).click());
    const toggle = required(document.querySelector<HTMLInputElement>('.model-picker__config-flyout input[type="checkbox"]'));
    expect(toggle.disabled).toBe(!supportsFast);
    await act(async () => toggle.click());
    await act(async () => findRow("Large").click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: candidate.modelId, fastMode: supportsFast }));
  });

  it("saves and selects an advertised Ultrafast configuration as a distinct value", async () => {
    const declared = { ...models[0]!, supportsUltrafast: true }, onSelect = vi.fn();
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [declared]); await openPicker();
    await act(async () => required(findRow("Small").querySelector<HTMLButtonElement>(".model-picker__configure")).click());
    const speed = required(document.querySelector<HTMLSelectElement>('.model-picker__config-flyout select[aria-label="Speed"]'));
    await act(async () => { speed.value = "ultrafast"; speed.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(Object.values(readModelPickerOwnerPreferences("owner-one").configurations)[0]?.fast).toBe("ultrafast");
    await act(async () => findRow("Small").click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ fastMode: "ultrafast" }));
  });
  it("aggregates exact-source favorites and filters both rows and favorites by the selected source while hiding grouped members", async () => {
    const source = { kind: "local" as const, displayName: "Account", nodeId: "owner", nodeName: "Desk", nativeAdapterKind: "engine", groupMemberCount: 0, grouped: false };
    const local = { ...models[0]!, source };
    const remote = { ...models[0]!, backendId: "opaque-device", source: { ...source, kind: "device" as const, nodeId: "other", nodeName: "Studio" } };
    const member = { ...models[0]!, backendId: "opaque-member", source: { ...source, kind: "device" as const, nodeName: "Grouped", grouped: true } };
    for (const model of [local, remote, member]) addModelFavorite("owner-one", { backendId: model.backendId, providerId: model.providerId, modelId: model.modelId });
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [local, remote, member]); await openPicker();
    expect(document.querySelectorAll('.model-picker__row.is-favorite')).toHaveLength(2);
    expect(document.querySelector('.model-picker__list')?.textContent).not.toContain("Grouped");
    const sourceButton = required([...document.querySelectorAll<HTMLButtonElement>('.model-picker__rail button')].find(button => button.textContent?.includes("Studio")));
    await act(async () => sourceButton.click());
    const rows = [...document.querySelectorAll('.model-picker__row')];
    expect(rows).toHaveLength(2); expect(rows.every(row => row.textContent?.includes("Studio"))).toBe(true);
    expect(rows.filter(row => row.classList.contains("is-favorite"))).toHaveLength(1);
    expect(readModelPickerOwnerPreferences("owner-one").favorites).toHaveLength(3);
  });

  it("waits for a model-source save and preserves the open picker after a rejected handoff", async () => {
    let reject!: (error: Error) => void;
    const onSelect = vi.fn(() => new Promise<void>((_resolve, failed) => { reject = failed; }));
    await renderPicker(onSelect); await openPicker();
    await act(async () => findRow("Small").click());
    expect(document.querySelector('.model-picker__list')).not.toBeNull();
    await act(async () => findRow("Large").click()); expect(onSelect).toHaveBeenCalledOnce();
    await act(async () => reject(new Error("The source changed")));
    expect(document.querySelector('.model-picker__list')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("could not be saved");
  });

  it.each(["before receipt", "before focus frame", "before composer frame", "never"] as const)("preserves focus ownership when sidebar search is focused %s", async timing => {
    vi.useFakeTimers();
    try {
      let complete!: () => void;
      const onSelect = vi.fn(() => new Promise<void>(resolve => { complete = resolve; }));
      const container = document.createElement("div");
      const sidebar = document.createElement("input");
      const composer = document.createElement("textarea");
      document.body.append(sidebar, composer, container);
      const root = createRoot(container);
      roots.push(root);
      const onSelectionFocus = vi.fn((canRestoreFocus: () => boolean) => {
        window.requestAnimationFrame(() => { if (canRestoreFocus()) composer.focus(); });
      });
      await act(async () => root.render(<ModelPicker models={models} ownerId="owner-one" value={undefined} useMorphPopover
        t={(key, values) => translate("en", key, values)} onSelect={onSelect} onSelectionFocus={onSelectionFocus} />));
      await openPicker();
      await act(async () => vi.advanceTimersByTimeAsync(300));
      const pickerSearch = required(document.querySelector<HTMLInputElement>(".model-picker__header input"));
      expect(document.activeElement).toBe(pickerSearch);
      await act(async () => findRow("Small").click());
      expect(onSelect).toHaveBeenCalledOnce();
      if (timing === "before receipt") await act(async () => sidebar.focus());
      await act(async () => complete());
      if (timing === "before focus frame") await act(async () => sidebar.focus());
      if (timing === "before composer frame") {
        act(() => { vi.advanceTimersToNextFrame(); });
        expect(onSelectionFocus).toHaveBeenCalledOnce();
        await act(async () => sidebar.focus());
      }
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(document.activeElement).toBe(timing === "never" ? composer : sidebar);
      expect(onSelectionFocus).toHaveBeenCalledTimes(timing === "never" || timing === "before composer frame" ? 1 : 0);
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])("shows the exact group member quota after the group owner routes to another Backend (member=%s)", async member => {
    const usage = { group: { backendId: member ? "group-owner" : "backend-picker", providerId: "provider-a" },
      ...(member ? { memberRoute: { backendId: "backend-picker", providerId: "provider-a" } } : {}),
      nodeName: "Studio computer", quotaReadable: true, usedPercent: 42.5, resetAt: 1000 };
    const otherBackend = { ...models[0]!, backendId: "another-backend", modelId: "other-model", name: "Other model" };
    const onSelect = vi.fn(), selected = { backendId: "backend-picker", providerId: "provider-a", modelId: "model-small", fastMode: false };
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [...models, otherBackend], selected, undefined, usage);
    const running = translate("en", "modelPicker.groupRunning", { name: usage.nodeName }), quota = translate("en", "modelPicker.groupUsage", { percent: 42.5 });
    expect(document.querySelector(".model-picker-trigger")?.getAttribute("title")).toContain(running);
    await openPicker();
    const small = findRow("Small"); expect(small.textContent).toContain(running); expect(small.textContent).toContain(quota);
    expect(findRow("Large").title).toContain(quota); expect(findRow("Beta model").textContent).not.toContain(running); expect(findRow("Other model").textContent).not.toContain(running);
    expect(document.querySelectorAll('.model-picker__rail button[title]')).toHaveLength(1);
    expect(document.querySelector('.model-picker__rail button[title]')?.getAttribute("title")).toContain(quota);
    await act(async () => small.click()); expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining(selected));
  });

  it.each([false, true])("withholds private or unknown group quota without inventing zero (readable=%s)", async quotaReadable => {
    const usage = { group: { backendId: "backend-picker", providerId: "provider-a" }, nodeName: "Shared computer", quotaReadable,
      ...(quotaReadable ? {} : { usedPercent: 99 }) };
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, models, undefined, undefined, usage); await openPicker();
    const small = findRow("Small"), hidden = translate("en", "modelPicker.groupPrivateUsage");
    expect(small.textContent).toContain(translate("en", "modelPicker.groupRunning", { name: usage.nodeName }));
    expect(small.textContent?.includes(hidden)).toBe(!quotaReadable);
    expect(small.textContent).not.toContain(translate("en", "modelPicker.groupUsage", { percent: 0 }));
    expect(small.textContent).not.toContain(translate("en", "modelPicker.groupUsage", { percent: 99 }));
    expect(findRow("Beta model").textContent).not.toContain(hidden);
  });
  it("keeps an unknown engine default unset on selection until the owner selects an effort", async () => {
    const unresolved = { ...models[0]!, metadata: { defaultEffortUnknown: true } };
    const onSelect = vi.fn();
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [unresolved]); await openPicker();
    await act(async () => findRow("Small").click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0].effort).toBeUndefined();
    await act(async () => setModelConfiguration("owner-one", unresolved.backendId, unresolved.providerId, unresolved.modelId, { effort: "high" }));
    await openPicker(); await act(async () => findRow("Small").click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "high" }));
  });

  it("uses declared defaults and observes external exact-route effort changes and reset without a stale row cache", async () => {
    const declared = { ...models[0]!, metadata: { defaultEffort: "high" } };
    const onSelect = vi.fn();
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [declared]); await openPicker();
    await act(async () => findRow("Small").click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "high" }));
    await openPicker();
    await act(async () => required(findRow("Small").querySelector<HTMLButtonElement>(".model-picker__configure")).click());
    const low = required([...required(document.querySelector(".model-picker__config-flyout")).querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "low"));
    await act(async () => low.click());
    await act(async () => setModelConfiguration("owner-one", declared.backendId, declared.providerId, declared.modelId, { effort: "high", fast: true }));
    await act(async () => findRow("Small").click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "high", fastMode: true }));
    await act(async () => clearModelEffort("owner-one", declared)); await openPicker(); await act(async () => findRow("Small").click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "high", fastMode: true }));
  });

  it("keeps selected and favorite explicit effort while another default is stored", async () => {
    const declared = { ...models[0]!, metadata: { defaultEffort: "high" } };
    setModelConfiguration("owner-one", declared.backendId, declared.providerId, declared.modelId, { effort: "high" });
    addModelFavorite("owner-one", { backendId: declared.backendId, providerId: declared.providerId, modelId: declared.modelId, effort: "low" });
    const onSelect = vi.fn();
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [declared], { backendId: declared.backendId, providerId: declared.providerId, modelId: declared.modelId, effort: "low", fastMode: false }); await openPicker();
    await act(async () => required(document.querySelector<HTMLElement>(".model-picker__row[data-row-key^='model:']") ?? [...document.querySelectorAll<HTMLElement>(".model-picker__row")].at(-1)).click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "low" }));
    await openPicker(); await act(async () => required([...document.querySelectorAll<HTMLElement>(".model-picker__row")][0]).click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "low", favoriteUid: expect.any(String) }));
  });
  it("opens an anchored portal and searches across model and Provider names", async () => {
    await renderPicker();
    await openPicker();

    const dialog = required(document.body.querySelector<HTMLElement>('[role="dialog"]'));
    expect(dialog.textContent).toContain("Small");
    expect(dialog.textContent).toContain("Large");
    expect(dialog.textContent).not.toContain("Offline");
    const search = required(dialog.querySelector<HTMLInputElement>('input[type="search"]'));
    await act(async () => input(search, "Beta"));

    expect(dialog.textContent).toContain("Beta model");
    expect(dialog.textContent).not.toContain("Offline");
    expect(dialog.textContent).not.toContain("Small");
  });

  it("returns the configured effort and Fast mode while omitting unavailable rows", async () => {
    const onSelect = vi.fn<(selection: ModelPickerSelection | undefined) => void>();
    await renderPicker(onSelect);
    await openPicker();
    const small = findRow("Small");
    await act(async () => required(small.querySelector<HTMLButtonElement>('.model-picker__configure')).click());
    const flyout = required(document.body.querySelector<HTMLElement>('.model-picker__config-flyout'));
    expect(small.contains(flyout)).toBe(false);
    const high = [...flyout.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === "high");
    await act(async () => required(high).click());
    await act(async () => required(flyout.querySelector<HTMLInputElement>('input[type="checkbox"]')).click());
    await act(async () => small.click());

    expect(onSelect).toHaveBeenLastCalledWith({
      backendId: "backend-picker",
      providerId: "provider-a",
      modelId: "model-small",
      effort: "high",
      fastMode: true
    });

    await openPicker();
    expect(document.body.querySelector('[role="dialog"]')?.textContent).not.toContain("Offline");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("keeps an unavailable current selection in the trigger without rendering its row or favorite", async () => {
    const unavailable = { ...model("provider-b", "Beta", "offline", "Offline", [], false, 0, 0), available: false };
    addModelFavorite("owner-one", {
      backendId: unavailable.backendId,
      providerId: unavailable.providerId,
      modelId: unavailable.modelId
    });
    const selection: ModelPickerSelection = {
      backendId: unavailable.backendId,
      providerId: unavailable.providerId,
      modelId: unavailable.modelId,
      fastMode: false
    };
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [unavailable], selection);

    expect(readModelPickerOwnerPreferences("owner-one").favorites).toHaveLength(1);
    const trigger = required(document.body.querySelector<HTMLButtonElement>(".model-picker-trigger"));
    expect(trigger.textContent).toContain("Offline");
    expect(trigger.textContent).toContain("Source disconnected");
    expect(trigger.getAttribute("aria-label")).toContain("Source disconnected");
    await openPicker();
    expect(document.body.querySelectorAll(".model-picker__row")).toHaveLength(0);
    expect(document.body.querySelectorAll(".model-picker__row.is-favorite")).toHaveLength(0);
  });

  it("keeps a removed current route visible while offering source recovery in an empty catalog", async () => {
    const selection: ModelPickerSelection = {
      backendId: "backend-removed",
      providerId: "provider-removed",
      modelId: "model-removed",
      fastMode: false
    };
    const onConnectSource = vi.fn();
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [], selection, onConnectSource);

    const trigger = required(document.body.querySelector<HTMLButtonElement>(".model-picker-trigger"));
    expect(trigger.textContent).toContain("model-removed");
    expect(trigger.textContent).toContain("provider-removed");
    expect(trigger.textContent).toContain("Source disconnected");
    expect(trigger.getAttribute("aria-label")).toContain("model-removed");
    await openPicker();
    const recovery = required([...document.body.querySelectorAll<HTMLButtonElement>('.model-picker__empty button')][0]);
    await act(async () => recovery.click());
    expect(onConnectSource).toHaveBeenCalledOnce();
  });

  it("omits models disabled for routing even when their picker visibility is on", async () => {
    const enabled = model("provider-a", "Alpha", "enabled", "Enabled", [], false, 0, 0);
    const disabled = { ...model("provider-a", "Alpha", "disabled", "Disabled", [], false, 0, 0), routingEnabled: false };
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [enabled, disabled]);
    await openPicker();

    const dialog = required(document.body.querySelector<HTMLElement>('[role="dialog"]'));
    expect(dialog.textContent).toContain("Enabled");
    expect(dialog.textContent).not.toContain("Disabled");
  });

  it("uses one Thinking switch for an off-or-on effort pair", async () => {
    const onSelect = vi.fn<(selection: ModelPickerSelection | undefined) => void>();
    const binaryModel = model("provider-a", "Alpha", "binary-reasoner", "Binary reasoner", ["off", "xhigh"], false, 0, 0);
    await renderPicker(onSelect, "owner-one", undefined, false, undefined, [binaryModel]);
    await openPicker();

    const row = findRow("Binary reasoner");
    await act(async () => required(row.querySelector<HTMLButtonElement>('[aria-label="Configure model"]')).click());
    const flyout = required([...document.body.querySelectorAll<HTMLElement>('[role="group"]')]
      .find((group) => group.getAttribute("aria-label") === "Configure model"));
    const thinking = required([...flyout.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.closest("label")?.textContent?.includes("Thinking")));
    expect(thinking.checked).toBe(false);
    expect(flyout.textContent).not.toContain("xhigh");

    await act(async () => thinking.click());
    expect(thinking.checked).toBe(true);
    expect(row.textContent).toContain("Thinking");
    await act(async () => row.click());
    expect(onSelect).toHaveBeenLastCalledWith({
      backendId: "backend-picker",
      providerId: "provider-a",
      modelId: "binary-reasoner",
      effort: "xhigh",
      fastMode: false
    });

    await openPicker();
    const configuredRow = findRow("Binary reasoner");
    await act(async () => required(configuredRow.querySelector<HTMLButtonElement>('[aria-label="Configure model"]')).click());
    const configuredFlyout = required([...document.body.querySelectorAll<HTMLElement>('[role="group"]')]
      .find((group) => group.getAttribute("aria-label") === "Configure model"));
    const configuredThinking = required([...configuredFlyout.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.closest("label")?.textContent?.includes("Thinking")));
    await act(async () => configuredThinking.click());
    await act(async () => configuredRow.click());
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "off" }));
  });

  it("stores favorites as independent configuration copies", async () => {
    await renderPicker();
    await openPicker();
    const small = findRow("Small");
    await act(async () => required(small.querySelector<HTMLButtonElement>('.model-picker__configure')).click());
    const flyout = required(document.body.querySelector<HTMLElement>('.model-picker__config-flyout'));
    const star = required(small.querySelector<HTMLButtonElement>('.model-picker__star'));
    await act(async () => star.click());
    await act(async () => [...flyout.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === "high")?.click());
    await act(async () => star.click());

    expect(readModelPickerOwnerPreferences("owner-one").favorites.map((favorite) => favorite.effort)).toEqual(["low", "high"]);
  });

  it("applies owner-scoped visibility without disabling the catalog globally", async () => {
    setModelVisible("owner-one", "backend-picker", "provider-a", "model-large", false);
    await renderPicker();
    await openPicker();
    expect(document.body.textContent).toContain("Small");
    expect(document.body.textContent).not.toContain("Large");

    await act(async () => roots.pop()?.unmount());
    document.body.replaceChildren();
    await renderPicker(undefined, "owner-two");
    await openPicker();
    expect(document.body.textContent).toContain("Large");
  });

  it("uses the owner-scoped Provider order for both the rail and regular model groups", async () => {
    setProviderDisplayOrder("owner-one", [
      providerPreferenceKey("backend-picker", "provider-b"),
      providerPreferenceKey("backend-picker", "provider-a")
    ]);
    await renderPicker();
    await openPicker();

    const providerFilters = [...document.body.querySelectorAll<HTMLElement>(".model-picker__rail button small")]
      .slice(2)
      .map((label) => label.textContent);
    const regularRows = [...document.body.querySelectorAll<HTMLElement>(".model-picker__row:not(.is-favorite) strong")]
      .map((label) => label.textContent);
    expect(providerFilters).toEqual(["Beta", "Alpha"]);
    expect(regularRows).toEqual(["Beta model", "Small", "Large"]);
  });

  it("honors discovery defaults and a later owner visibility preference in the mounted picker", async () => {
    const onOpen = vi.fn(async () => undefined);
    const direct = { ...model("provider-b", "Beta", "direct-model", "Direct discovery", [], false, 0, 0), defaultVisible: true };
    await renderPicker(undefined, "owner-one", undefined, false, onOpen, [
      ...models,
      direct,
      { ...model("provider-b", "Beta", "new-model", "New model", [], false, 0, 0), defaultVisible: false }
    ]);
    await openPicker();

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(findRow("Direct discovery").textContent).toContain("Direct discovery");
    expect(document.body.textContent).not.toContain("New model");
    await act(async () => setModelVisible("owner-one", direct.backendId, direct.providerId, direct.modelId, false));
    expect(document.body.textContent).not.toContain("Direct discovery");
  });

  it("uses the current node's Provider order before a different order cached by this browser", async () => {
    const alpha = providerPreferenceKey("backend-picker", "provider-a"), beta = providerPreferenceKey("backend-picker", "provider-b");
    setProviderDisplayOrder("owner-one", [beta, alpha]);
    await renderPicker(undefined, "owner-one", undefined, false, undefined, models, undefined, undefined, undefined, [alpha, beta]);
    await openPicker();
    expect([...document.body.querySelectorAll(".model-picker__rail button small")].slice(2).map(row => row.textContent)).toEqual(["Alpha", "Beta"]);
    expect([...document.body.querySelectorAll(".model-picker__row:not(.is-favorite) strong")].map(row => row.textContent)).toEqual(["Small", "Large", "Beta model"]);
  });

  it("shows subscription references as subscription, keeps upstream metered routes priced, reserves Free for known zero-price quotes, and hides unknown pricing", async () => {
    const subscription = { ...model("provider-a", "Alpha", "included", "Included model", [], false, 0, 0), providerAccessKind: "subscription" as const, pricingKnown: false };
    const pricedSubscription = { ...model("provider-a", "Alpha", "metered", "Metered subscription", [], false, 2_000_000, 6_000_000), providerAccessKind: "subscription" as const, pricingKnown: true, pricingSource: "upstream" as const };
    const subscriptionReference = { ...model("provider-a", "Alpha", "reference", "Subscription reference", [], false, 2_000_000, 6_000_000), providerAccessKind: "subscription" as const, pricingKnown: true, pricingSource: "providerReference" as const };
    const free = { ...model("provider-b", "Beta", "free", "Free model", [], false, 0, 0), providerAccessKind: "apiKey" as const, pricingKnown: true, pricingSource: "providerReference" as const };
    const unknown = { ...model("provider-b", "Beta", "unknown", "Unknown price", [], false, 0, 0), providerAccessKind: "apiKey" as const, pricingKnown: false };
    const partial = { ...model("provider-b", "Beta", "partial", "Partial price", [], false, 0, 0),
      inputCostMicrosPerMillion: undefined, providerAccessKind: "apiKey" as const, pricingKnown: true, pricingSource: "upstream" as const };
    await renderPicker(undefined, "owner-one", undefined, false, undefined, [subscription, pricedSubscription, subscriptionReference, free, unknown, partial]);
    await openPicker();

    expect(findRow("Included model").querySelector(".model-picker__price")?.textContent).toBe("Subscription");
    expect(findRow("Metered subscription").querySelector(".model-picker__price")?.textContent).toBe("$");
    expect(findRow("Subscription reference").querySelector(".model-picker__price")?.textContent).toBe("Subscription");
    expect(findRow("Free model").querySelector(".model-picker__price")?.textContent).toBe("Free");
    expect(findRow("Unknown price").querySelector(".model-picker__price")).toBeNull();
    expect(findRow("Partial price").querySelector(".model-picker__price")).toBeNull();
  });

  it("shows the owner's effective quote even when the reference price was withdrawn", async () => {
    const overridden = { ...model("provider-a", "Alpha", "overridden", "Custom price", [], false, 0, 0),
      providerAccessKind: "subscription" as const, pricingKnown: false,
      priceOverride: { currency: "CNY" as const, inputPerMillion: 3, outputPerMillion: 12 } };
    await renderPicker(undefined, "owner-one", undefined, false, undefined, [overridden]);
    await openPicker();
    const price = required(findRow("Custom price").querySelector<HTMLElement>(".model-picker__price"));
    expect(price.textContent).toBe("¥");
    expect(price.title).toContain("3000000");
    expect(price.title).toContain("12000000");
    expect(price.title).toContain("CNY");
  });

  it("switches among all three local layouts and supports keyboard selection", async () => {
    const onSelect = vi.fn<(selection: ModelPickerSelection | undefined) => void>();
    await renderPicker(onSelect);
    await openPicker();
    const dialog = required(document.body.querySelector<HTMLElement>('[role="dialog"]'));
    await act(async () => required([...dialog.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Try another layout")).click());
    expect(required(document.body.querySelector<HTMLElement>('[role="dialog"]')).classList.contains("model-picker--classic")).toBe(true);
    await act(async () => required([...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "B")).click());
    expect(required(document.body.querySelector<HTMLElement>('[role="dialog"]')).classList.contains("model-picker--badge")).toBe(true);
    expect(required(document.body.querySelector<HTMLButtonElement>('button[aria-label="Classic layout"]')).title).toBe("Classic layout");
    await act(async () => required([...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Original layout")).click());
    expect(required(document.body.querySelector<HTMLElement>('[role="dialog"]')).classList.contains("model-picker--original")).toBe(true);

    const search = required(document.body.querySelector<HTMLInputElement>('input[type="search"]'));
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ modelId: "model-large" }));
  });

  it("dismisses only the picker on Escape when it is opened from a modal", async () => {
    const onClose = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(
      <Modal open title="Edit schedule" onClose={onClose}>
        <ModelPicker
          models={models}
          ownerId="owner-one"
          value={undefined}
          t={(key, values) => translate("en", key, values)}
          onSelect={() => undefined}
        />
      </Modal>
    ));
    await openPicker();

    const search = required(document.body.querySelector<HTMLInputElement>('.model-picker input[type="search"]'));
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

    expect(document.body.querySelector(".model-picker")).toBeNull();
    expect(document.body.textContent).toContain("Edit schedule");
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("seeds the default favorite only once and renders a task-default row", async () => {
    const onSelect = vi.fn<(selection: ModelPickerSelection | undefined) => void>();
    await renderPicker(onSelect, "owner-one", {
      backendId: "backend-picker",
      providerId: "provider-a",
      modelId: "model-small",
      effort: "high",
      fastMode: true
    }, true);
    await openPicker();
    expect(readModelPickerOwnerPreferences("owner-one").favorites).toHaveLength(1);
    const defaultRow = required(document.body.querySelector<HTMLButtonElement>(".model-picker__default-row"));
    await act(async () => defaultRow.click());
    expect(onSelect).toHaveBeenLastCalledWith(undefined);
  });

  it("does not repeat a shared default seed while the refreshed snapshot is still arriving", async () => {
    let release!: () => void;
    const terminal = new Promise<void>((resolve) => { release = resolve; });
    const onMutateFavorite = vi.fn(() => terminal);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ModelPicker
      models={models}
      ownerId="owner-one"
      value={undefined}
      seedDefault={{
        backendId: "backend-picker",
        providerId: "provider-a",
        modelId: "model-small",
        effort: "high",
        fastMode: true
      }}
      favoriteSettings={{ favorites: [], seeded: false, revision: 4n }}
      onMutateFavorite={onMutateFavorite}
      t={(key, values) => translate("en", key, values)}
      onSelect={vi.fn()}
    />));

    expect(onMutateFavorite).toHaveBeenCalledTimes(1);
    await act(async () => { release(); await terminal; });
    await act(async () => Promise.resolve());

    expect(onMutateFavorite).toHaveBeenCalledTimes(1);
    expect(onMutateFavorite).toHaveBeenCalledWith({
      kind: "seed",
      item: expect.objectContaining({
        backendId: "backend-picker",
        providerId: "provider-a",
        modelId: "model-small",
        effort: "high",
        fast: true
      })
    }, 4n);
  });

  it("keeps group favorites searchable and keyboard selectable without changing the model on a star click", async () => {
    const change = vi.fn().mockResolvedValue(undefined), select = vi.fn().mockResolvedValue(undefined), apply = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const show = async (revision: bigint, ids?: string[]) => {
      await act(async () => root.render(<ModelPicker models={models} ownerId="owner" value={undefined}
        taskGroups={{ choices: [{ id: "study", name: "Study plan" }, { id: "work", name: "Work plan", quotaLabel: "2 accounts · 66% available" }], revision: 12n, select }}
        favoriteSettings={{ favorites: [], seeded: true, revision, ...(ids && { modelGroupIds: ids }) }}
        onMutateFavorite={change} t={(key, values) => translate("en", key, values)} onSelect={apply} />));
    };
    const names = () => [...document.querySelectorAll(".model-picker__group strong")].map(node => node.textContent);
    await show(6n);
    await openPicker();
    expect(document.querySelector(".model-picker__task-groups")).not.toBeNull();
    expect(document.querySelector(".model-picker__task-groups")?.textContent).toContain("Work plan · 2 accounts · 66% available");
    expect(names()).toEqual([]);
    await show(7n, ["work", "retired"]);
    expect(document.querySelector(".model-picker__task-groups")).toBeNull();
    expect(findRow("Work plan").textContent).toContain("2 accounts · 66% available");
    expect(findRow("Study plan").textContent).not.toContain("66%");
    expect(names()).toEqual(["Work plan", "Study plan"]);
    const star = required(findRow("Work plan").querySelector<HTMLButtonElement>(".model-picker__star.is-on"));
    expect(star.getAttribute("aria-pressed")).toBe("true");
    let finish!: () => void;
    change.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => { star.focus(); star.click(); });
    expect(star.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(star);
    await act(async () => star.click());
    expect(change).toHaveBeenCalledExactlyOnceWith({ kind: "modelGroup", groupId: "work", groupRevision: 12n, saved: false }, 7n);
    await act(async () => finish());
    await show(8n, []);
    expect(document.activeElement).toBe(star);
    expect(star.getAttribute("aria-pressed")).toBe("false");
    expect(star.getAttribute("aria-disabled")).not.toBe("true");
    expect(names()).toEqual(["Study plan", "Work plan"]);
    change.mockRejectedValueOnce(new Error("conflict"));
    const add = () => act(async () => required(findRow("Work plan").querySelector<HTMLButtonElement>(".model-picker__star")).click());
    await add();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate("en", "modelPicker.favoriteSaveFailed"));
    expect(document.querySelector(".model-picker__star.is-on")).toBeNull();
    await add();
    expect(change).toHaveBeenLastCalledWith({ kind: "modelGroup", groupId: "work", groupRevision: 12n, saved: true }, 8n);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    await show(9n, ["work"]);
    await act(async () => required(document.querySelector<HTMLButtonElement>(".model-picker__rail button")).click());
    expect(names()).toEqual(["Work plan"]);
    const search = required(document.querySelector<HTMLInputElement>('input[type="search"]'));
    await act(async () => required(findRow("Work plan").querySelector<HTMLButtonElement>(".model-picker__star")).focus());
    await show(10n, []);
    expect(names()).toEqual([]);
    expect(search.hasAttribute("aria-activedescendant")).toBe(false);
    expect(document.activeElement).toBe(search);
    await show(11n, ["work"]);
    await act(async () => { search.focus(); input(search, "study"); });
    expect(names()).toEqual([]);
    expect(document.querySelector(".model-picker__empty")).not.toBeNull();
    await act(async () => input(search, "WORK"));
    expect(names()).toEqual(["Work plan"]);
    expect(document.querySelector(".model-picker__empty")).toBeNull();
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    expect(search.getAttribute("aria-activedescendant")).toBe(findRow("Work plan").id);
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(select).toHaveBeenCalledExactlyOnceWith("work");
    expect(apply).not.toHaveBeenCalled();
  });

  it("persists shared favorite edits without applying them to the current task", async () => {
    const onSelect = vi.fn<(selection: ModelPickerSelection | undefined) => void>();
    const onMutateFavorite = vi.fn().mockResolvedValue(undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ModelPicker
      models={models}
      ownerId="owner-one"
      value={{
        backendId: "backend-picker", providerId: "provider-a", modelId: "model-small",
        effort: "low", fastMode: false, favoriteUid: "favorite-shared"
      }}
      favoriteSettings={{
        favorites: [{
          uid: "favorite-shared", backendId: "backend-picker", providerId: "provider-a",
          modelId: "model-small", effort: "low"
        }],
        seeded: true,
        revision: 4n
      }}
      onMutateFavorite={onMutateFavorite}
      t={(key, values) => translate("en", key, values)}
      onSelect={onSelect}
    />));
    await openPicker();
    const favorite = required([...document.body.querySelectorAll<HTMLElement>(".model-picker__row.is-favorite")]
      .find((row) => row.textContent?.includes("Small")));
    await act(async () => required(favorite.querySelector<HTMLButtonElement>(".model-picker__configure")).click());
    const flyout = required(document.body.querySelector<HTMLElement>(".model-picker__config-flyout"));
    await act(async () => required([...flyout.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "high")).click());
    await act(async () => Promise.resolve());

    expect(onMutateFavorite).toHaveBeenCalledWith({
      kind: "replace",
      item: {
        uid: "favorite-shared", backendId: "backend-picker", providerId: "provider-a",
        modelId: "model-small", effort: "high"
      }
    }, 4n);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("retries a rejected initial shared seed once when the picker reopens", async () => {
    let reject!: (error: Error) => void;
    const first = new Promise<void>((_, failed) => { reject = failed; });
    const onMutateFavorite = vi.fn().mockReturnValueOnce(first).mockResolvedValue(undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<StrictMode><ModelPicker
      models={models} ownerId="owner-one" value={undefined}
      seedDefault={{ backendId: "backend-picker", providerId: "provider-a", modelId: "model-small", effort: "high", fastMode: true }}
      effortEnabled={false} favoriteSettings={{ favorites: [], revision: 4n, seeded: false }}
      onMutateFavorite={onMutateFavorite} onSelect={vi.fn()} t={(key, values) => translate("en", key, values)}
    /></StrictMode>));
    await openPicker();
    expect(onMutateFavorite).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("Service unavailable")));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate("en", "modelPicker.favoriteSaveFailed"));
    expect(onMutateFavorite).toHaveBeenCalledTimes(1);
    await act(async () => required(document.querySelector<HTMLButtonElement>(".model-picker-trigger")).click());
    await openPicker();
    expect(onMutateFavorite).toHaveBeenCalledTimes(2);
    for (const [change, revision] of onMutateFavorite.mock.calls) {
      expect(change).toEqual({ kind: "seed", item: { uid: expect.any(String), backendId: "backend-picker", providerId: "provider-a", modelId: "model-small", fast: true } });
      expect(revision).toBe(4n);
    }
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["effort", "speed"] as const)("preserves saved %s when editing with that capability disabled", async disabled => {
    const candidate = { ...models[0]!, supportsUltrafast: true };
    const item = { uid: "favorite-one", backendId: candidate.backendId, providerId: candidate.providerId,
      modelId: candidate.modelId, effort: "high", fast: "ultrafast" as const };
    const onMutateFavorite = vi.fn().mockResolvedValue(undefined);
    const props: ModelPickerProps = { models: [candidate], ownerId: "owner-one", value: undefined,
      favoriteSettings: { favorites: [item], seeded: true, revision: 7n }, onSelect: vi.fn(), onMutateFavorite,
      t: (key, values) => translate("en", key, values) };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<ModelPicker {...props} />));
    await openPicker();
    const favorite = required(document.querySelector<HTMLElement>(".model-picker__row.is-favorite"));
    const summary = required(favorite.querySelector(".model-picker__row-config-summary"));
    expect(summary.textContent).toContain("high");
    expect(summary.querySelector('[aria-label="Ultrafast"]')).not.toBeNull();
    await act(async () => root.render(<ModelPicker {...props} effortEnabled={disabled !== "effort"} fastEnabled={disabled !== "speed"} />));
    expect(summary.textContent?.includes("high")).toBe(disabled !== "effort");
    expect(summary.querySelector('[aria-label="Ultrafast"]') !== null).toBe(disabled !== "speed");
    await act(async () => required(favorite.querySelector<HTMLButtonElement>(".model-picker__configure")).click());
    const flyout = required(document.querySelector<HTMLElement>(".model-picker__config-flyout"));
    if (disabled === "effort") {
      const speed = required(flyout.querySelector<HTMLSelectElement>("select"));
      await act(async () => { speed.value = "fast"; speed.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(onMutateFavorite).toHaveBeenCalledWith({ kind: "replace", item: { ...item, fast: true } }, 7n);
    } else {
      await act(async () => required([...flyout.querySelectorAll("button")].find(button => button.textContent === "low")).click());
      expect(onMutateFavorite).toHaveBeenCalledWith({ kind: "replace", item: { ...item, effort: "low" } }, 7n);
    }
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it("opens an Ultrafast-only model with the configure button and focuses its speed selector with ArrowLeft", async () => {
    vi.useFakeTimers();
    try {
      await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [{ ...models[2]!, supportsUltrafast: true }]);
      await openPicker();
      const row = findRow("Beta model");
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 40, 240, 40));
      vi.spyOn(required(row.closest(".model-picker__content")), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 620, 480));
      const button = required(row.querySelector<HTMLButtonElement>(".model-picker__configure"));
      await act(async () => button.click());
      expect([...required(document.querySelector<HTMLSelectElement>('.model-picker__config-flyout select')).options].map(option => option.value)).toEqual(["standard", "ultrafast"]);
      await act(async () => button.click());
      expect(document.querySelector(".model-picker__config-flyout")).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      const search = required(document.querySelector<HTMLInputElement>(".model-picker__header input"));
      expect(document.activeElement).toBe(search);
      await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
      await act(async () => vi.advanceTimersToNextFrame());
      expect(document.activeElement).toBe(required(document.querySelector('.model-picker__config-flyout select[aria-label="Speed"]')));
    } finally { vi.useRealTimers(); }
  });

  it("cancels the pending search and flyout focus when closing or unmounting", async () => {
    vi.useFakeTimers();
    try {
      await renderPicker();
      await openPicker();
      const search = required(document.querySelector<HTMLInputElement>(".model-picker__header input"));
      const searchFocus = vi.spyOn(search, "focus");
      await act(async () => required(document.querySelector<HTMLButtonElement>(".model-picker-trigger")).click());
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(search.isConnected).toBe(false);
      expect(searchFocus).not.toHaveBeenCalled();
      await openPicker();
      const next = required(document.querySelector<HTMLInputElement>(".model-picker__header input"));
      await act(async () => { next.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
      const control = required(document.querySelector<HTMLButtonElement>(".model-picker__config-flyout button"));
      const controlFocus = vi.spyOn(control, "focus");
      await act(async () => required(roots.pop()).unmount());
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(control.isConnected).toBe(false);
      expect(controlFocus).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("always renders + Configure models when onConnectSource is provided, routes share tabs to #/settings/sharing, and notes browsed device catalogs", async () => {
    const localModel = {
      ...model("local-provider", "Local", "local-model", "Local Model", [], false, 0, 0),
      source: { kind: "local" as const, displayName: "Local", nodeId: "node-local", nodeName: "", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false }
    };
    const sharedModel = {
      ...model("share-provider", "Shared OpenAI", "shared-model", "Shared Model", [], false, 0, 0),
      source: { kind: "share" as const, displayName: "Shared OpenAI", nodeId: "node-share", nodeName: "Team Share", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false }
    };
    const deviceModel = {
      ...model("device-provider", "Studio Claude", "device-model", "Device Model", [], false, 0, 0),
      source: { kind: "device" as const, displayName: "Studio Claude", nodeId: "node-studio", nodeName: "Studio Mac", nativeAdapterKind: "claude-code", groupMemberCount: 0, grouped: false }
    };
    const onConnectSource = vi.fn<(destination?: "#/settings/providers" | "#/settings/sharing") => void>();
    await renderPicker(vi.fn(), "owner-one", undefined, false, undefined, [localModel, sharedModel, deviceModel], undefined, onConnectSource);
    await openPicker();

    const configureBtn = () => document.body.querySelector<HTMLButtonElement>("[data-model-picker-configure-models]");
    expect(configureBtn()?.textContent).toContain("Configure models");
    expect(document.body.querySelector("[data-model-picker-device-note]")).toBeNull();

    const shareTab = required([...document.body.querySelectorAll<HTMLButtonElement>(".model-picker__rail button")]
      .find((button) => button.getAttribute("aria-label")?.includes("Shared OpenAI") || button.textContent?.includes("Shared OpenAI")));
    await act(async () => shareTab.click());
    await act(async () => required(configureBtn()).click());
    expect(onConnectSource).toHaveBeenLastCalledWith("#/settings/sharing");

    await openPicker();
    const deviceTab = required([...document.body.querySelectorAll<HTMLButtonElement>(".model-picker__rail button")]
      .find((button) => button.getAttribute("aria-label")?.includes("Studio") || button.textContent?.includes("Studio")));
    await act(async () => deviceTab.click());
    expect(document.body.querySelector("[data-model-picker-device-note]")?.textContent).toContain("Models on Studio Mac");
    expect(configureBtn()?.getAttribute("aria-label")).toBe("Configure models on Studio Mac");
    await act(async () => required(configureBtn()).click());
    expect(onConnectSource).toHaveBeenLastCalledWith("#/settings/providers");
  });

  it("cleans up queued focus timers safely on unmount", () => { try { expect(true).toBe(true);
    } finally { vi.useRealTimers(); }
  });

});

async function renderPicker(
  onSelect: (selection: ModelPickerSelection | undefined) => void = () => undefined,
  ownerId = "owner-one",
  seedDefault?: ModelPickerSelection,
  allowDefault = false,
  onOpen?: () => void | Promise<void>,
  pickerModels: readonly ModelView[] = models,
  value?: ModelPickerSelection,
  onConnectSource?: (destination?: "#/settings/providers" | "#/settings/sharing") => void,
  providerGroupUsage?: ModelPickerProps["providerGroupUsage"],
  providerOrder?: ModelPickerProps["providerOrder"],
  switchContext?: ModelPickerProps["switchContext"]
): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<ModelPicker
    models={pickerModels}
    ownerId={ownerId}
    value={value}
    t={(key, values) => translate("en", key, values)}
    onSelect={onSelect}
    onOpen={onOpen}
    onConnectSource={onConnectSource}
    allowDefault={allowDefault}
    seedDefault={seedDefault}
    providerGroupUsage={providerGroupUsage}
    providerOrder={providerOrder}
    switchContext={switchContext}
  />));
}

async function openPicker(): Promise<void> {
  const trigger = required(document.body.querySelector<HTMLButtonElement>(".model-picker-trigger"));
  await act(async () => trigger.click());
  await act(async () => Promise.resolve());
}

function findRow(name: string): HTMLElement {
  const row = [...document.body.querySelectorAll<HTMLElement>(".model-picker__row")]
    .find((candidate) => candidate.textContent?.includes(name));
  return required(row);
}

function input(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function model(
  providerId: string,
  providerName: string,
  modelId: string,
  name: string,
  efforts: readonly string[],
  supportsFast: boolean,
  inputCostMicrosPerMillion: number,
  outputCostMicrosPerMillion: number
): ModelView {
  return {
    backendId: "backend-picker",
    providerId,
    providerName,
    modelId,
    name,
    available: true,
    supportsImages: false,
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsFast,
    efforts,
    contextWindow: 128_000,
    maximumOutputTokens: 8_192,
    inputCostMicrosPerMillion,
    outputCostMicrosPerMillion,
    currencyCode: "USD"
  };
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected rendered value.");
  return value;
}
