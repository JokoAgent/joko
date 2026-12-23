// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { readModelConfiguration, readModelPickerOwnerPreferences, resetModelPickerPreferencesForTests, setModelConfiguration } from "../model-picker-preferences.js";
import { emptySnapshot, type AppSnapshot, type ManagedModelRuntimeView, type ModelPriceOverrideView, type ModelView, type ModelWorkingContextTarget, type ModelWorkingContextView, type ProviderConfigurationView, type ProviderModelConfigurationView } from "../model.js";
import { ProviderSettings } from "./SettingsPage.js";

const roots: Root[] = [];
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); window.localStorage.clear(); resetModelPickerPreferencesForTests(); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetModelPickerPreferencesForTests(); });

describe("ProviderSettings model advanced journey", () => {
  it("applies a catalog image correction to the original aliases and restores their separate native defaults", async () => {
    const observed = { revision: 1n, sourceRevision: "native-catalog", mixed: true, mixedDefaults: true, effectiveMixed: true, canConfigure: true };
    const get = vi.fn(async () => observed);
    const set = vi.fn(async (_routes, view, enabled) => ({ ...view, enabled, revision: view.revision + 1n, mixed: false }));
    await mount({ getModelImageInputOverride: get, setModelImageInputOverride: set }); await open();
    const picker = required(document.querySelector<HTMLButtonElement>('[aria-label="Image input"]'));
    expect(picker.textContent).toContain("Varies by route");
    const routes = { backendId: "a", providerId: "provider", modelId: "model-primary",
      relatedTargets: [{ backendId: "b", providerId: "provider", modelId: "model-secondary" }] };
    expect(get).toHaveBeenCalledWith(routes, expect.any(AbortSignal));
    await selectProtocol(picker, "Unsupported");
    expect(set).toHaveBeenCalledWith(routes, observed, false, expect.any(AbortSignal));
    expect(picker.textContent).toContain("Unsupported");
    await selectProtocol(picker, "Follow catalog (Varies by route)");
    expect(set).toHaveBeenLastCalledWith(routes, expect.objectContaining({ enabled: false, revision: 2n }), undefined, expect.any(AbortSignal));
  });

  it("shows a saved override and its conflict after reference prices disappear", async () => {
    const get = vi.fn(async (): Promise<ModelPriceOverrideView> => ({
      backendId: "a", providerId: "provider", modelId: "model-primary",
      reference: { currency: "USD" }, effective: { currency: "USD", inputPerMillion: 3, outputPerMillion: 6 },
      override: { inputPerMillion: 3 }, conflict: true, referenceAvailable: false, allowedCurrencies: ["USD"]
    }));
    await mount({ getModelPriceOverride: get }, undefined, { pricingKnown: false });
    await open();
    expect(get).toHaveBeenCalledWith("a", "provider", "model-primary", expect.any(AbortSignal));
    const drawer = required(document.querySelector(".model-advanced-drawer"));
    expect(drawer.textContent).toContain("3 USD / 1M");
    expect(drawer.textContent).toContain("6 USD / 1M");
    expect(drawer.textContent).toContain("reference price has changed");
  });

  it("opens published tariffs with date/token boundaries and distinct one-hour cache prices", async () => {
    await mount({}, undefined, { referenceTariffs: [{ currencyCode: "USD", variant: "fast", inputPerMillion: 8,
      outputPerMillion: 40, cacheWritePerMillion: 10, cacheWrite1hPerMillion: 16, minInputTokens: 272001,
      effectiveFrom: "2026-09-22", effectiveUntil: "2027-01-01", sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing", verifiedAt: "2026-09-23" }] });
    await open();
    const details = required([...document.querySelectorAll(".model-advanced-drawer details")].find(element => element.textContent?.includes("Reference tariffs")));
    await act(async () => details.querySelector("summary")?.click());
    expect(details.textContent).toContain("2027-01-01 (exclusive)");
    expect(details.textContent).toContain("272001 ≤ tokens");
    expect(details.textContent).toContain("16 USD / 1M");
    expect(details.querySelector("a")?.getAttribute("rel")).toBe("noopener noreferrer");
  });
  it("opens the actual row into complete declared facts, route differences and keyboard close", async () => {
    const mounted = await mount(); await open();
    const dialog = required(document.querySelector<HTMLElement>(".model-advanced-drawer"));
    expect(document.activeElement?.tagName).toBe("H2");
    expect(dialog.textContent).toContain("A declared description");
    expect(dialog.textContent).toContain("Native protocol");
    expect(dialog.textContent).toContain("Protocol compatibility conversion");
    expect(dialog.textContent).toContain("100,123");
    expect(dialog.textContent).toContain("Estimated");
    expect(dialog.textContent).toContain("Model specifications");
    expect(dialog.textContent).toContain("Image input");
    expect(dialog.textContent).toContain("Not declared");
    expect(dialog.querySelector("code")?.textContent).toBe("model-primary");
    expect(dialog.querySelectorAll(".model-advanced-drawer__columns > div")).toHaveLength(2);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector(".model-advanced-drawer")).toBeNull();
    expect(document.activeElement).toBe(mounted.container.querySelector(".provider-model-advanced-button"));
  });

  it.each([
    { a: false, b: true, expected: ["Runtime a · Unsupported", "Runtime b · Supported"] },
    { a: true, b: false, expected: ["Runtime a · Supported", "Runtime b · Unsupported"] },
    { a: undefined, b: true, expected: ["Runtime a · Not declared", "Runtime b · Supported"] },
    { a: false, b: undefined, expected: ["Runtime a · Unsupported", "Runtime b · Not declared"] },
    { a: true, b: true, expected: ["Supported"] },
    { a: undefined, b: undefined, expected: ["Not declared"] }
  ])("shows declared Fast support independently of admission for chat engines a=$a and b=$b", async ({ a, b, expected }) => {
    const mounted = await mount({ models: [
      model("a", "model-primary", { supportsFast: !a, metadata: { fastMode: a } }),
      model("b", "model-secondary", { supportsFast: !b, metadata: { fastMode: b } })
    ] });
    await open();
    const fast = required([...document.querySelectorAll(".model-advanced-drawer .model-advanced-fact")]
      .find(row => row.firstElementChild?.textContent === "Fast"));
    expect([...required(fast.lastElementChild).children].map(item => item.textContent)).toEqual(expected);
    expect(mounted.api.saveProvider).not.toHaveBeenCalled();
    expect(mounted.api.updateBackendSettings).not.toHaveBeenCalled();
  });

  it("uses persistent effort only for an advertising route and keeps the nearest lower effort for its sibling", async () => {
    await mount({ models: [
      model("a", "model-primary", { efforts: ["high", "persistent", "ultra"] }),
      model("b", "model-secondary", { efforts: ["low", "xhigh"] })
    ] });
    await open();
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".model-advanced-efforts button")];
    expect(buttons.map(button => button.textContent)).toEqual(["low", "high", "xhigh", "ultra", "persistent"]);
    await clickText("persistent", ".model-advanced-efforts");
    const saved = readModelPickerOwnerPreferences("node");
    expect(readModelConfiguration(saved, "a", "provider", "model-primary")?.effort).toBe("persistent");
    expect(readModelConfiguration(saved, "b", "provider", "model-secondary")?.effort).toBe("xhigh");
  });

  it.each([true, "ultrafast"] as const)("applies effort to exact routes and preserves the stored speed %s", async fast => {
    setModelConfiguration("node", "a", "provider", "model-primary", { effort: "high", fast });
    setModelConfiguration("node", "b", "provider", "model-secondary", { effort: "low" });
    const mounted = await mount({}, undefined, { supportsUltrafast: fast === "ultrafast" }); await open();
    expect(document.body.textContent).toContain("Runtime defaults differ");
    const displayOnly = required([...document.querySelectorAll<HTMLButtonElement>(".model-advanced-efforts button")].find(item => item.textContent === "ultra"));
    expect(displayOnly.disabled).toBe(true);
    await clickText("high", ".model-advanced-efforts");
    expect(readModelConfiguration(readModelPickerOwnerPreferences("node"), "a", "provider", "model-primary")).toEqual({ effort: "high", fast });
    expect(readModelConfiguration(readModelPickerOwnerPreferences("node"), "b", "provider", "model-secondary")).toEqual({ effort: "medium" });
    await clickText("Restore recommended effort");
    expect(readModelConfiguration(readModelPickerOwnerPreferences("node"), "a", "provider", "model-primary")).toEqual({ fast });
    expect(readModelConfiguration(readModelPickerOwnerPreferences("node"), "b", "provider", "model-secondary")).toBeUndefined();
    expect(mounted.api.updateBackendSettings).not.toHaveBeenCalled();
  });

  const first = { backendId: "a", providerId: "provider", modelId: "model-primary" };
  const second = { backendId: "b", providerId: "provider", modelId: "model-secondary" };
  const group = { ...first, relatedTargets: [second] };
  const localSource = (nativeAdapterKind: string) => ({
    kind: "local" as const, displayName: "Provider", nodeId: "", nodeName: "", nativeAdapterKind, groupMemberCount: 0, grouped: false
  });
  const localPair = () => [
    model("a", first.modelId, { source: localSource("pi") }),
    model("b", second.modelId, { source: localSource("codex") })
  ];
  const facts = (label: string) => required([...document.querySelectorAll(".model-advanced-drawer .model-advanced-fact")]
    .find(row => row.firstElementChild?.textContent === label)).lastElementChild!;

  it("reads exact engine budgets separately from the reported catalog windows without saving", async () => {
    const get = vi.fn(async (target: ModelWorkingContextTarget) => {
      if (target.relatedTargets) return context({ limitTokens: 80_000, defaultContextWindowTokens: 400_000, effectiveContextWindowTokens: 400_000 });
      return target.backendId === "a"
        ? context({ target: first, mixed: false, customized: false, defaultContextWindowTokens: 400_000, effectiveContextWindowTokens: 400_000 })
        : context({ target: second, mixed: false, limitTokens: 80_000, defaultContextWindowTokens: 128_000, effectiveContextWindowTokens: 80_000 });
    });
    const mounted = await mount({ workingContexts: true, getModelWorkingContext: get, models: [
      model("a", first.modelId, { source: localSource("pi"), contextWindow: 1_000_000, metadata: { contextWindowSource: "estimated", contextWindowMax: 1_050_000 } }),
      model("b", second.modelId, { source: localSource("codex"), contextWindow: 128_000, metadata: { contextWindowSource: "declared" } })
    ] });
    await open();
    expect(facts("Context window tokens").textContent).toContain("Runtime a · 1,000,000 tokens");
    expect(facts("Context window tokens").querySelector("small")?.textContent).toBe("Estimated");
    expect(facts("Context window tokens").textContent).toContain("Runtime b · 128,000 tokens");
    expect(facts("Maximum context capacity").textContent).toContain("Runtime a · 1,050,000 tokens");
    expect(facts("Maximum context capacity").textContent).toContain("Runtime b · Not declared");
    expect(facts("Runtime a").textContent).toContain("Effective budget · 400,000");
    expect(facts("Runtime b").textContent).toContain("Default budget · 128,000");
    expect(facts("Runtime b").textContent).toContain("Effective budget · 80,000");
    // One grouped edit observation, the existing compaction read, then one exact read per route.
    expect(get.mock.calls.map(([target]) => target)).toEqual([group, first, first, second]);
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.resetModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.saveProvider).not.toHaveBeenCalled();
    expect(mounted.api.updateBackendSettings).not.toHaveBeenCalled();
  });

  it("only adds per-engine reads for explicit local sources and retires them when the source is withdrawn", async () => {
    const primary = model("a", first.modelId, { source: localSource("pi") });
    const missing = model("b", second.modelId, { contextWindow: 128_000 });
    const get = vi.fn(async (target: ModelWorkingContextTarget, _signal: AbortSignal) => target.backendId === "a"
      ? context({ mixed: false }) : context({ target: second, mixed: false, effectiveContextWindowTokens: 64_000 }));
    const mounted = await mount({ workingContexts: true, getModelWorkingContext: get, models: [primary, missing] });
    const replaceSource = async (route: ModelView) => {
      mounted.api.state.snapshot = { ...mounted.api.state.snapshot, models: [primary, route] };
      await act(async () => mounted.root.render(mounted.element()));
    };
    const reads = () => get.mock.calls.map(([target]) => target);
    await open();
    expect(reads()).toEqual([group, first]);
    expect(facts("Runtime a · Effective budget").textContent).toContain("100,123");
    expect(facts("Context window tokens").textContent).toContain("Runtime b · 128,000 tokens");
    await replaceSource({ ...missing, source: { ...localSource("codex"), kind: "device", nodeId: "other", nodeName: "Other" } });
    expect(reads()).toEqual([group, first]);
    await replaceSource({ ...missing, source: localSource("codex") });
    expect(reads()).toEqual([group, first, first, second]);
    expect(facts("Runtime b").textContent).toContain("Effective budget · 64,000");
    const signal = get.mock.calls[3]![1];
    expect(signal.aborted).toBe(false);
    await replaceSource(missing);
    expect(signal.aborted).toBe(true);
    expect(reads()).toEqual([group, first, first, second]);
    expect(document.body.textContent).not.toContain("64,000");
    expect(facts("Context window tokens").textContent).toContain("Runtime b · 128,000 tokens");
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.resetModelWorkingContext).not.toHaveBeenCalled();
  });

  it.each(["unknown", "different target", "old revision"] as const)("never borrows a sibling budget for a route with %s", async kind => {
    const get = vi.fn(async (target: ModelWorkingContextTarget) => target.backendId === "a" ? context({ mixed: false })
      : context({ mixed: false, target: kind === "different target" ? first : second, revision: kind === "old revision" ? 6n : 7n,
        defaultContextWindowTokens: undefined, effectiveContextWindowTokens: kind === "unknown" ? undefined : 512_345 }));
    const mounted = await mount({ workingContexts: true, getModelWorkingContext: get, models: localPair() });
    await open();
    expect(facts("Runtime a").textContent).toContain("Effective budget · 100,123");
    expect(facts("Runtime b").textContent).toContain("Effective budget · Not declared");
    expect(document.body.textContent).not.toContain("512,345");
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
  });

  it("retires a late per-engine budget before reopening the same route on a new connection", async () => {
    let finish!: (value: ModelWorkingContextView) => void;
    let oldSignal: AbortSignal | undefined;
    const get = vi.fn(async (target: ModelWorkingContextTarget, signal: AbortSignal) => {
      if (target.backendId === "a") return context({ mixed: false });
      if (oldSignal) return context({ target: second, mixed: false, effectiveContextWindowTokens: 64_000 });
      oldSignal = signal;
      return new Promise<ModelWorkingContextView>(resolve => { finish = resolve; });
    });
    const mounted = await mount({ workingContexts: true, getModelWorkingContext: get, models: localPair() });
    await open();
    expect(oldSignal?.aborted).toBe(false);
    await act(async () => { mounted.api.state.connectionGeneration++; mounted.root.render(mounted.element()); });
    expect(oldSignal?.aborted).toBe(true);
    expect(document.querySelector(".model-advanced-drawer")).toBeNull();
    await open();
    await act(async () => finish(context({ target: second, mixed: false, effectiveContextWindowTokens: 512_345 })));
    expect(facts("Runtime b").textContent).toContain("Effective budget · 64,000");
    expect(document.body.textContent).not.toContain("512,345");
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(document.body.textContent).not.toContain("Effective budget · 64,000");
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.resetModelWorkingContext).not.toHaveBeenCalled();
  });

  it("retires the drawer and its price editor when the logical model leaves the same owner's catalog", async () => {
    const sibling = model("a", "other", { logicalId: "other" }); // Same display name, different logical row.
    const models = [model("a", first.modelId), model("b", second.modelId), sibling];
    const get = vi.fn(async (_target: ModelWorkingContextTarget, _signal: AbortSignal) =>
      context({ mixed: false, effectiveContextWindowTokens: 72_345 }));
    let finish!: (price: ModelPriceOverrideView) => void;
    const pending = new Promise<ModelPriceOverrideView>(resolve => { finish = resolve; });
    const prices = vi.fn((_backend: string, _provider: string, _model: string, _signal: AbortSignal) => pending);
    const setPrice = vi.fn(), resetPrice = vi.fn();
    const mounted = await mount({ models, workingContexts: true, getModelWorkingContext: get,
      getModelPriceOverride: prices, setModelPriceOverride: setPrice, resetModelPriceOverride: resetPrice });
    await open();
    expect(facts("Runtime a · Effective budget").textContent).toContain("72,345");
    await clickText("Edit API estimate");
    expect(document.querySelector(".model-price-dialog")).not.toBeNull();
    expect(get.mock.calls.map(([target]) => target)).toEqual([group, first]);
    expect(prices.mock.calls.map(([backend, provider, id]) => [backend, provider, id])).toEqual([
      ["a", "provider", first.modelId], ["a", "provider", first.modelId]
    ]);
    const signals = [...get.mock.calls.map(([, signal]) => signal), ...prices.mock.calls.map(([, , , signal]) => signal)];
    expect(signals.every(signal => !signal.aborted)).toBe(true);

    await mounted.projectModels([sibling]);
    expect(document.querySelector(".model-advanced-drawer, .model-price-dialog")).toBeNull();
    expect(document.body.textContent).not.toContain("72,345");
    expect(signals.every(signal => signal.aborted)).toBe(true);
    await mounted.projectModels(models);
    await act(async () => finish({ ...first, reference: { currency: "USD" }, effective: { currency: "USD", inputPerMillion: 99 },
      referenceAvailable: true, allowedCurrencies: ["USD"] }));
    expect(mounted.container.querySelectorAll(".provider-model-advanced-button")).toHaveLength(2);
    expect(document.querySelector(".model-advanced-drawer, .model-price-dialog")).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
    expect(prices).toHaveBeenCalledTimes(2);
    expect(setPrice).not.toHaveBeenCalled();
    expect(resetPrice).not.toHaveBeenCalled();
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.resetModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.updateBackendSettings).not.toHaveBeenCalled();
    expect(mounted.api.saveProvider).not.toHaveBeenCalled();
  });

  it("keeps the existing drawer for filtered, disabled and unavailable rows still in the catalog", async () => {
    const models = localPair();
    const others = Array.from({ length: 8 }, (_, index) =>
      model("a", `other-${index}`, { logicalId: `other-${index}`, name: `Other ${index}` }));
    const mounted = await mount({ models: [...models, ...others] });
    const search = required(mounted.container.querySelector<HTMLInputElement>(".provider-model-search input"));
    await open();
    const drawer = required(document.querySelector(".model-advanced-drawer"));
    await edit(search, "Other");
    expect(mounted.container.querySelectorAll(".provider-model-row")).toHaveLength(8);
    expect(document.querySelector(".model-advanced-drawer")).toBe(drawer);
    await edit(search, "");
    await mounted.projectModels(models.map(route => ({ ...route, routingEnabled: false })));
    expect(mounted.container.querySelector(".provider-model-group--disabled .provider-model-row")).not.toBeNull();
    expect(document.querySelector(".model-advanced-drawer")).toBe(drawer);
    await mounted.projectModels(models.map(route => ({ ...route, available: false })));
    expect(mounted.container.querySelector(".provider-model-route-empty")).not.toBeNull();
    expect(document.querySelector(".model-advanced-drawer")).toBe(drawer);
    expect(mounted.api.getModelWorkingContext).toHaveBeenCalledOnce();
    expect(mounted.api.getModelPriceOverride).toHaveBeenCalledOnce();
    expect(mounted.api.updateBackendSettings).not.toHaveBeenCalled();
  });

  it.each([
    ["150.123k", 150_123], ["0.184321 M", 184_321], ["15.1234万", 151_234], ["12.3456 萬", 123_456],
    ["123457 tokens", 123_457], ["111111", 111_111], ["100M", 100_000_000], ["100000.0 token", 100_000]
  ] as const)("saves %s on blur and displays the exact token count", async (input, expected) => {
    const mounted = await mount(); await open();
    const field = contextInput();
    await edit(field, input);
    await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expected, expect.any(AbortSignal));
    expect(field.value).toBe(String(expected));
  });

  it("rejects fractional tokens, malformed values and out-of-range budgets, and allows clearing", async () => {
    const mounted = await mount(); await open();
    const field = contextInput();
    for (const draft of ["1e6", "0.1000001M", "150.0001K", "100,123", "100000001", "99999", "-1"]) {
      await edit(field, draft);
      await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
      expect(field.getAttribute("aria-invalid")).toBe("true");
    }
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    await edit(field, "");
    await act(async () => { field.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), undefined, expect.any(AbortSignal));
    expect(field.value).toBe("100123");
  });

  it("edits a specific alias budget and applies shared preferences to all actual members", async () => {
    const key = "deepseek-flash", previous = "deepseek-v4-flash";
    const row = (backend: string, id: string) => model(backend, id, { selectionAliasKey: key, logicalId: id });
    const entries = [row("a", previous), row("b", previous), row("a", key)];
    setModelConfiguration("node", "a", "provider", previous, { effort: "high" });
    const mounted = await mount({ models: entries });
    expect(document.querySelectorAll(".provider-model-advanced-button")).toHaveLength(1);
    await open();
    expect(mounted.api.getModelWorkingContext).toHaveBeenLastCalledWith(expect.objectContaining({ backendId: "a", modelId: key }), expect.anything());
    await clickText("low");
    for (const entry of entries) expect(readModelConfiguration(readModelPickerOwnerPreferences("node"),
      entry.backendId, entry.providerId, entry.modelId)?.effort).toBe("low");
    const trigger = required(document.querySelector<HTMLButtonElement>(".model-advanced-drawer .field [role=combobox]"));
    await selectProtocol(trigger, previous);
    await edit(contextInput(), "125K"); await clickText("Save", ".model-working-context");
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledExactlyOnceWith({
      backendId: "a", providerId: "provider", modelId: previous,
      relatedTargets: [{ backendId: "b", providerId: "provider", modelId: previous }]
    }, expect.anything(), 125_000, expect.any(AbortSignal));
    await mounted.projectModels(entries.map(item => item.modelId === previous ? { ...item, selectionAliasKey: undefined } : item));
    expect(document.querySelectorAll(".provider-model-advanced-button")).toHaveLength(2);
    expect(document.querySelector(".model-advanced-drawer")).not.toBeNull();
    expect(document.querySelector(".model-advanced-drawer")?.textContent).not.toContain("Model ID for route settings");
  });

  it("preserves exact unedited token counts and saves one grouped context above declared capacity", async () => {
    const mounted = await mount(); await open();
    const input = contextInput();
    expect(input.value).toBe("100123");
    await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    await edit(input, "100.5"); await clickText("Save", ".model-working-context");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(mounted.api.setModelWorkingContext).not.toHaveBeenCalled();
    await edit(input, "150K"); await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledTimes(1);
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledWith({ backendId: "a", providerId: "provider", modelId: "model-primary", relatedTargets: [{ backendId: "b", providerId: "provider", modelId: "model-secondary" }] }, expect.objectContaining({ revision: 7n, sourceRevision: "source-7" }), 150_000, expect.any(AbortSignal));
    expect(document.body.textContent).toContain("exceeds the reported model capacity");
    expect(document.body.textContent).toContain("100,123");
    await clickText("Restore default context", ".model-working-context");
    expect(mounted.api.resetModelWorkingContext).toHaveBeenCalledTimes(1);
  });

  it("reads back the committed context after a failed write and keeps a visible retry", async () => {
    let reads = 0;
    const mounted = await mount({ getModelWorkingContext: vi.fn(async () => ++reads === 1 ? context() : context({ limitTokens: 120_000, effectiveContextWindowTokens: 120_000, revision: 8n })), setModelWorkingContext: vi.fn(async () => { throw new Error("Refresh failed"); }) });
    await open(); await edit(contextInput(), "150000"); await clickText("Save", ".model-working-context");
    expect(mounted.api.getModelWorkingContext).toHaveBeenCalledTimes(2);
    expect(contextInput().value).toBe("120000");
    expect(document.querySelector(".model-working-context [role='alert']")?.textContent).toContain("could not be saved or loaded");
    await clickText("Retry", ".model-working-context");
    expect(mounted.api.getModelWorkingContext).toHaveBeenCalledTimes(3);
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledTimes(1);
  });

  it("keeps a model context write pending through snapshots of the same connection", async () => {
    let finish!: (value: ModelWorkingContextView) => void;
    const write = vi.fn<AppController["setModelWorkingContext"]>(() => new Promise(resolve => { finish = resolve; }));
    const mounted = await mount({ setModelWorkingContext: write });
    await open(); await edit(contextInput(), "150000"); await clickText("Save", ".model-working-context");
    const signal = write.mock.calls[0]![3]!;
    const refreshed = { ...mounted.api, state: { ...mounted.api.state } } as unknown as AppController;
    await act(async () => mounted.root.render(mounted.element(refreshed)));
    expect(signal.aborted).toBe(false);
    expect(mounted.api.getModelWorkingContext).toHaveBeenCalledOnce();
    expect(contextInput().disabled).toBe(true);
    await act(async () => finish(context({ limitTokens: 150_000, effectiveContextWindowTokens: 150_000, revision: 8n })));
    expect(contextInput().value).toBe("150000");
    expect(contextInput().disabled).toBe(false);
  });

  it("keeps the working default distinct from capacity and warns only above the reported maximum", async () => {
    await mount({}, undefined, { metadata: { contextWindowSource: "estimated", contextWindowMax: 256_000 } }); await open();
    expect(document.body.textContent).toContain("Maximum context capacity");
    expect(document.body.textContent).toContain("256,000");
    expect(document.body.textContent).toContain("Estimated");
    expect(contextInput().value).toBe("100123");
    await edit(contextInput(), "200000");
    expect(document.body.textContent).not.toContain("exceeds the reported model capacity");
    await edit(contextInput(), "300000");
    expect(document.body.textContent).toContain("exceeds the reported model capacity");
  });

  it("shows a load failure, retries explicitly and leaves a capability readonly budget visible", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(context({ canConfigure: false }));
    await mount({ getModelWorkingContext: get }); await open();
    await clickText("Retry", ".model-working-context");
    expect(contextInput().disabled).toBe(true);
    expect(document.body.textContent).toContain("cannot be changed on this route");
    expect(document.body.textContent).toContain("Routes have different overrides");
  });

  it.each(["pi", "other"] as const)("saves and restores the ratio on the exact %s route of a mounted model drawer", async kind => {
    let current = context({ defaultAutoCompactionThresholdPercent: 90, limitTokens: 100_000 });
    const setThreshold = vi.fn(async (_route: unknown, _observed: unknown, percent: number | null) => {
      current = { ...current, autoCompactionThresholdPercent: percent ?? undefined, revision: current.revision + 1n };
      return current;
    });
    const setWindow = vi.fn(async (_route: unknown, _observed: unknown, tokens: number) => {
      current = { ...current, limitTokens: tokens, effectiveContextWindowTokens: tokens, revision: current.revision + 1n };
      return current;
    });
    await mount({ getModelWorkingContext: vi.fn(async () => current),
      setModelAutoCompactionThreshold: setThreshold, setModelWorkingContext: setWindow }, undefined, {}, kind === "pi", kind === "other");
    await open();
    const picker = required(document.querySelector<HTMLButtonElement>('[aria-label="Model auto-compaction threshold"]'));
    const pct = kind === "pi" ? 50 : 93;
    await selectProtocol(picker, `${pct}%`);
    const route = { backendId: kind === "pi" ? "a" : "b", providerId: "provider", modelId: kind === "pi" ? "model-primary" : "model-secondary" };
    expect(setThreshold).toHaveBeenCalledWith(route, expect.objectContaining({ revision: 7n, limitTokens: 100_000 }), pct, expect.any(AbortSignal));
    expect(picker.textContent).toContain(`${pct}%`);
    await edit(contextInput(), "120000");
    await clickText("Save", ".model-working-context");
    expect(setWindow).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ revision: 8n }), 120_000, expect.any(AbortSignal));
    await selectProtocol(picker, "Use Backend setting (90%)");
    expect(setThreshold).toHaveBeenLastCalledWith(route, expect.objectContaining({ revision: 9n, autoCompactionThresholdPercent: pct, limitTokens: 120_000 }), null, expect.any(AbortSignal));
    expect(picker.textContent).toContain("Use Backend setting (90%)");
  });

  it("edits only an advertised manual protocol through full Provider CAS and shows failures", async () => {
    const saveProvider = vi.fn().mockRejectedValueOnce(new Error("CAS conflict")).mockResolvedValue(undefined);
    const mounted = await mount({ saveProvider }); await open();
    const select = required(document.querySelector<HTMLButtonElement>('[aria-label="Runtime a · Model API override"]'));
    await selectProtocol(select, "Anthropic Messages");
    expect(saveProvider).toHaveBeenCalledWith(expect.objectContaining({ revision: 2n, runtimes: [expect.objectContaining({ backendId: "a", endpoint: "https://provider.invalid/v1", models: [expect.objectContaining({ modelId: "model-primary", compatibility: "anthropic" })] }), expect.objectContaining({ backendId: "b", models: [expect.objectContaining({ modelId: "model-secondary" })] })] }), expect.any(AbortSignal));
    expect(document.body.textContent).toContain("The change failed");
    await selectProtocol(select, "OpenAI Chat Completions");
    expect(saveProvider).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain("The change failed");
    const toggle = required(document.querySelector<HTMLButtonElement>('[aria-label="Show model on Runtime a"]'));
    await act(async () => toggle.click());
    await clickText("Restore default visibility");
    expect(readModelPickerOwnerPreferences("node").visibility).toEqual({});
    await clickText("Disable model");
    expect(mounted.api.updateBackendSettings).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".model-advanced-drawer")).toBeNull();
  });

  it("keeps automatic and explicit catalog selections distinct on the original model route", async () => {
    const saveProvider = vi.fn(async () => undefined);
    const mounted = await mount({ saveProvider });
    const snapshot = mounted.api.state.snapshot;
    const base = "https://openrouter.ai/api";
    const configured = configuration();
    const first = configured.runtimes[0]!;
    const original = { ...first, endpoint: base + "/v1", compatibility: "openaiCompletions" as const, catalogPresetId: "openrouter" };
    const project = async (selection?: string) => {
      mounted.api.state.snapshot = { ...snapshot,
        backends: snapshot.backends.map(backend => backend.id !== "a" ? backend : { ...backend,
          providerRuntimeSupport: { protocols: ["openaiCompletions", "anthropic"], fields: ["modelEndpoint"] } }),
        settings: { ...snapshot.settings, providers: [{ ...configured, runtimes: [
          { ...original, models: [{ ...first.models[0]!, catalogInterfaceId: selection }] }, configured.runtimes[1]!
        ] }] }
      };
      await act(async () => mounted.root.render(mounted.element()));
    };
    await project();
    await open();
    const select = required(document.querySelector<HTMLButtonElement>('[aria-label="Runtime a · Model API override"]'));
    await selectProtocol(select, "Automatic interface");
    expect(saveProvider).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 2n, runtimes: [
      expect.objectContaining({ ...original, models: [expect.objectContaining({ modelId: "model-primary", catalogInterfaceId: "auto" })] }),
      configured.runtimes[1]
    ] }), expect.any(AbortSignal));

    await project("auto");
    expect(select.textContent).toContain("Automatic interface");
    await selectProtocol(select, "Anthropic Messages · /api");
    expect(saveProvider).toHaveBeenLastCalledWith(expect.objectContaining({ runtimes: [
      expect.objectContaining({ models: [expect.objectContaining({ modelId: "model-primary", catalogInterfaceId: "openrouter-anthropic-messages",
        compatibility: "anthropic", endpoint: base })] }), configured.runtimes[1]
    ] }), expect.any(AbortSignal));
    await selectProtocol(select, "Inherit provider API");
    expect(saveProvider).toHaveBeenLastCalledWith(expect.objectContaining({ runtimes: [
      expect.objectContaining({ models: [expect.objectContaining({ catalogInterfaceId: "", compatibility: undefined, endpoint: undefined })] }),
      configured.runtimes[1]
    ] }), expect.any(AbortSignal));
  });

  it.each(["read", "write"] as const)("retires a late %s when the connection occurrence changes", async kind => {
    let finish!: (value: ModelWorkingContextView) => void;
    let signal: AbortSignal | undefined;
    const delayed = vi.fn((_target: unknown, _observedOrSignal: unknown, _tokens?: number, requestSignal?: AbortSignal) => { signal = kind === "read" ? _observedOrSignal as AbortSignal : requestSignal; return new Promise<ModelWorkingContextView>(resolve => { finish = resolve; }); });
    const mounted = await mount(kind === "read" ? { getModelWorkingContext: delayed } : { setModelWorkingContext: delayed });
    await open();
    if (kind === "write") { await edit(contextInput(), "150000"); await clickText("Save", ".model-working-context"); }
    await act(async () => { mounted.api.state.connectionGeneration = 2; mounted.root.render(mounted.element()); });
    expect(signal?.aborted).toBe(true);
    expect(document.querySelector(".model-advanced-drawer")).toBeNull();
    await act(async () => finish(context({ limitTokens: 180_000 })));
    expect(document.querySelector(".model-advanced-drawer")).toBeNull();
  });

  it("reuses the existing repository context with owner blocking and no local delete action", async () => {
    const mounted = await mount({}, repositoryRuntime()); const priorReads = mounted.api.getManagedModelContext.mock.calls.length; await open();
    expect(mounted.api.getModelWorkingContext).not.toHaveBeenCalled();
    expect(mounted.api.getManagedModelContext).toHaveBeenCalledTimes(priorReads + 1);
    expect(document.querySelector(".managed-model-runtime-context input")?.hasAttribute("disabled")).toBe(true);
    expect(document.querySelectorAll(".model-advanced-engine select")).toHaveLength(0);
    expect(document.querySelector(".model-advanced-drawer__actions")?.textContent).not.toContain("Delete local model");
  });

  it("uses advertised local routes for delete confirmation without guessing a runtime identity", async () => {
    const runtime = repositoryRuntime();
    const deleteManagedModel = vi.fn(async () => runtime);
    await mount({ deleteManagedModel }, { ...runtime, capabilities: { ...runtime.capabilities, canConfigure: true, supportsRepositoryModels: false, canDeleteModels: true } });
    await open(); await clickText("Delete local model");
    expect(deleteManagedModel).not.toHaveBeenCalled();
    await clickText("Delete");
    expect(deleteManagedModel).toHaveBeenCalledExactlyOnceWith("repository", "model-primary");
    expect(document.querySelector(".model-advanced-drawer")).toBeNull();
  });

  it("retires a background write and rechecks in foreground without replacing the dirty draft", async () => {
    let finish!: (value: ModelWorkingContextView) => void;
    let signal: AbortSignal | undefined;
    const mounted = await mount({ setModelWorkingContext: vi.fn((_target: unknown, _observed: unknown, _tokens: number, requestSignal: AbortSignal) => { signal = requestSignal; return new Promise<ModelWorkingContextView>(resolve => { finish = resolve; }); }) });
    await open(); await edit(contextInput(), "150000"); await clickText("Save", ".model-working-context");
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(signal?.aborted).toBe(true);
    expect(contextInput().disabled).toBe(true);
    await act(async () => finish(context({ limitTokens: 180_000 })));
    expect(contextInput().value).toBe("150000");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(mounted.api.getModelWorkingContext).toHaveBeenCalledTimes(2);
    expect(contextInput().value).toBe("150000");
    expect(contextInput().disabled).toBe(false);
    expect(mounted.api.setModelWorkingContext).toHaveBeenCalledTimes(1);
  });

  it("opens the existing price editor from the Drawer and rereads its saved current price", async () => {
    let value: ModelPriceOverrideView = { backendId: "a", providerId: "provider", modelId: "model-primary", reference: { currency: "USD", inputPerMillion: 1, outputPerMillion: 2 }, effective: { currency: "USD", inputPerMillion: 3, outputPerMillion: 6 }, override: { currency: "USD", inputPerMillion: 3, outputPerMillion: 6 }, allowedCurrencies: ["USD"], referenceAvailable: true, revision: 1n };
    const get = vi.fn(async () => value);
    const set = vi.fn(async (_backend: string, _provider: string, _model: string, desired: typeof value.effective) => { value = { ...value, effective: desired, override: desired, revision: 2n }; return value; });
    await mount({ getModelPriceOverride: get, setModelPriceOverride: set }, undefined, { pricingKnown: true, pricingSource: "providerReference" });
    await open();
    expect(document.querySelector(".model-advanced-drawer del")?.textContent).toBe("1 USD");
    await clickText("Edit API estimate");
    const priceDialog = required(document.querySelector<HTMLElement>(".model-price-dialog"));
    const input = required(priceDialog.querySelector<HTMLInputElement>("input"));
    await edit(input, "4");
    await act(async () => required(priceDialog.querySelector("form")).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(set).toHaveBeenCalledWith("a", "provider", "model-primary", { currency: "USD", inputPerMillion: 4, outputPerMillion: 6 });
    expect(document.querySelector(".model-price-dialog")).toBeNull();
    expect(document.querySelector(".model-advanced-drawer")?.textContent).toContain("4 USD / 1M");
    expect(get).toHaveBeenCalledTimes(3);
  });
});

async function mount({ models, workingContexts, ...overrides }: Record<string, unknown> & { models?: readonly ModelView[]; workingContexts?: boolean } = {}, managed?: ManagedModelRuntimeView, modelOverrides: Partial<ModelView> = {}, includePi = false, secondaryWorkingContext = false) {
  const config = configuration();
  const snapshot: AppSnapshot = { ...emptySnapshot(), models: models ?? [model("a", "model-primary", modelOverrides), model("b", "model-secondary", { efforts: ["low", "medium"], metadata: { defaultEffort: "medium", outboundProtocol: "anthropic-messages", protocolMode: "compatibility" } })],
    backends: ["a", "b"].map(id => ({ id, name: `Runtime ${id}`, version: "1", health: "healthy",
      capabilities: new Map([["input.image", { name: "input.image", supported: true, options: [] }], ...(workingContexts || id === "b" && secondaryWorkingContext
        ? [["model.working_context", { name: "model.working_context", supported: true, options: [] }] as const] : [])]),
      providerRuntimeSupport: { protocols: ["openaiChat", "anthropic"], fields: ["modelCompatibility"] } })),
    providers: ["a", "b"].map(backendId => ({ backendId, id: "provider", name: "Provider", kind: "customEndpoint", compatibility: "openaiChat", authenticationState: "notRequired", endpoint: "https://provider.invalid/v1", ownerManaged: true, supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false, capabilities: new Set(), credentialSurfaces: [], loginMethods: [], routingEnabled: true })),
    ...(managed === undefined ? {} : { managedModelRuntimes: [managed] }), settings: { ...emptySnapshot().settings, providers: [config],
      pi: includePi ? [{ backendId: "a", autoCompaction: true, autoCompactionThresholdPercent: 90, autoCompactionThresholdCustomized: true,
        autoRetry: true, steeringMode: "all", followUpMode: "all" }] : [] }
  };
  const api = { state: { activeProfile: { id: "profile", serverId: "node", name: "Node", origin: "https://node.invalid" }, connectionState: "connected", connectionGeneration: 1, effectiveLocale: "en", preferences: { locale: "en" }, snapshot },
    refreshProviderModels: vi.fn(async () => undefined), refreshManagedModelRuntimes: vi.fn(async () => undefined), saveProvider: vi.fn(async () => undefined), updateBackendSettings: vi.fn(async () => undefined),
    getModelWorkingContext: vi.fn(async () => context()), setModelWorkingContext: vi.fn(async (_target: unknown, _observed: unknown, tokens?: number) => context({ limitTokens: tokens, effectiveContextWindowTokens: tokens, revision: 8n })), resetModelWorkingContext: vi.fn(async () => context({ limitTokens: undefined, customized: false, mixed: false })),
    getManagedModelContext: vi.fn(async () => ({ defaultContextWindowTokens: 32_000, effectiveContextWindowTokens: 32_000, maximumContextWindowTokens: 262_144, presets: [262_144], customized: false, canConfigure: false, pendingApply: false })),
    getModelPriceOverride: vi.fn(async (backendId: string, providerId: string, modelId: string): Promise<ModelPriceOverrideView> => ({
      backendId, providerId, modelId, reference: { currency: "USD" }, effective: { currency: "USD" }, referenceAvailable: false, allowedCurrencies: ["USD", "CNY"]
    })), ...overrides
  };
  const controller = api as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")); const root = createRoot(container); roots.push(root);
  const element = (value = controller) => <ProviderSettings controller={value} snapshot={value.state.snapshot} runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />;
  const projectModels = async (rows: readonly ModelView[]) => {
    api.state.snapshot = { ...api.state.snapshot, models: rows };
    await act(async () => root.render(element()));
  };
  await act(async () => root.render(element())); return { root, container, api, element, projectModels };
}
function context(overrides: Partial<ModelWorkingContextView> = {}): ModelWorkingContextView { return { target: { backendId: "a", providerId: "provider", modelId: "model-primary" }, defaultContextWindowTokens: 100_123, effectiveContextWindowTokens: 100_123, customized: true, mixed: true, revision: 7n, sourceRevision: "source-7", canConfigure: true, ...overrides }; }
function model(backendId: string, modelId: string, overrides: Partial<ModelView> = {}): ModelView { return { backendId, providerId: "provider", providerName: "Provider", modelId, logicalId: "logical-model", name: "Advanced Model", available: true, routingEnabled: true, supportsImages: false, inputModalities: ["text"], outputModalities: ["text"], supportsFast: true, efforts: ["low", "high"], contextWindow: 100_123, maximumOutputTokens: 4_096, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD", metadata: { description: "A declared description", defaultEffort: "high", displayEfforts: ["ultra"], fastMode: false, imageInput: undefined, contextWindowSource: "declared", maxOutputTokensSource: "estimated", outboundProtocol: "openai-responses", referenceProtocol: "openai-responses", protocolMode: "matching" }, ...overrides }; }
function configuration(): ProviderConfigurationView { return { id: "provider", name: "Provider", kind: "customEndpoint", enabled: true, revision: 2n, runtimes: ["a", "b"].map((backendId, index) => ({ backendId, compatibility: "openaiChat", endpoint: "https://provider.invalid/v1", credentialId: "", credentialOrigin: "", keyless: true, authHeader: false, environmentName: "", headers: [], models: [configuredModel(index === 0 ? "model-primary" : "model-secondary")] })) }; }
function configuredModel(modelId: string): ProviderModelConfigurationView { return { modelId, name: "Advanced Model", reasoning: true, inputModalities: ["text"], contextWindowTokens: 100_123, maximumOutputTokens: 4_096, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, cacheReadCostMicrosPerMillion: 0, cacheWriteCostMicrosPerMillion: 0, thinkingLevels: [], supportsFastMode: false }; }
function repositoryRuntime(): ManagedModelRuntimeView { return { id: "repository", name: "Repository runtime", state: "ready", source: "running", revision: 1n, capabilities: { canInstall: true, canCancelInstall: false, canStart: false, canListModels: true, canPullModels: true, canDeleteModels: false, canPausePulls: true, canResumePulls: true, canCancelPulls: true, supportsCustomModels: true, supportsCuratedCatalog: true, supportsModelPreflight: true, supportsRepositoryModels: true, canConfigure: false }, installPreflight: { allowed: true, memory: "sufficient", disk: "sufficient", requiredDiskBytes: 1 }, installedModels: [{ name: "model-primary", displayName: "Advanced Model", sizeBytes: 1, contextWindowTokens: 32_000, supportsTools: true, supportsImages: false, repositoryModel: { repository: "Owner/Model", file: "Model.gguf" } }], catalog: [], transfers: [], providerRoutes: [{ backendId: "a", providerId: "provider" }, { backendId: "b", providerId: "provider" }] }; }
async function open(): Promise<void> { await act(async () => { const button = required(document.querySelector<HTMLButtonElement>(".provider-model-advanced-button")); button.focus(); button.click(); }); }
async function clickText(text: string, scope = ".model-advanced-drawer"): Promise<void> { const button = required([...required(document.querySelector(scope)).querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === text)); await act(async () => button.click()); }
async function selectProtocol(trigger: HTMLButtonElement, label: string): Promise<void> { await act(async () => trigger.click()); const option = required([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === label)); await act(async () => option.click()); }
function contextInput(): HTMLInputElement { return required(document.querySelector<HTMLInputElement>(".model-working-context input")); }
async function edit(input: HTMLInputElement, value: string): Promise<void> { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); }); }
function required<T>(value: T | null | undefined): T { if (value === undefined || value === null) throw new Error("Required mounted element is absent"); return value; }
