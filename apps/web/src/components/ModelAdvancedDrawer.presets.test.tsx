// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type ModelView, type ModelWorkingContextView } from "../model.js";
import { ModelAdvancedDrawer } from "./ModelAdvancedDrawer.js";

const roots: Root[] = [];
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

function claude1MModel(): ModelView {
  return {
    backendId: "claude-code",
    providerId: "claude-code",
    providerName: "Claude Code",
    modelId: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    available: true,
    supportsImages: true,
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsFast: true,
    currencyCode: "USD",
    contextWindow: 1_000_000,
    maximumOutputTokens: 128_000,
    efforts: ["low", "medium", "high"],
    metadata: { contextWindowMax: 1_000_000, contextWindowSource: "declared" }
  };
}

describe("ModelAdvancedDrawer Claude 400K context presets", () => {
  it("renders 400K/700K/1M presets, applies 1M directly, and discards dirty draft when clicking Default", async () => {
    let current: ModelWorkingContextView = {
      target: { backendId: "claude-code", providerId: "claude-code", modelId: "claude-opus-4-6" },
      defaultContextWindowTokens: 400_000,
      effectiveContextWindowTokens: 400_000,
      customized: false,
      mixed: false,
      revision: 1n,
      sourceRevision: "src-1",
      canConfigure: true
    };
    const setModelWorkingContext = vi.fn(async (_target, _observed, tokens?: number) => {
      current = { ...current, limitTokens: tokens, effectiveContextWindowTokens: tokens ?? 400_000, customized: tokens !== undefined, revision: current.revision + 1n };
      return current;
    });
    const resetModelWorkingContext = vi.fn(async () => {
      current = { ...current, limitTokens: undefined, effectiveContextWindowTokens: 400_000, customized: false, revision: current.revision + 1n };
      return current;
    });
    const controller = {
      state: { connectionState: "connected", effectiveLocale: "en", snapshot: emptySnapshot() },
      getModelWorkingContext: vi.fn(async () => current),
      setModelWorkingContext,
      resetModelWorkingContext,
      getModelImageInputOverride: vi.fn(async () => ({ canConfigure: false, mixed: false, mixedDefaults: false })),
      getModelPriceOverride: vi.fn(async () => undefined)
    } as unknown as AppController;

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(
      <ModelAdvancedDrawer
        controller={controller}
        snapshot={emptySnapshot()}
        routes={[claude1MModel()]}
        ownerKey="owner-1"
        priceRevision={0}
        onClose={vi.fn()}
        onEditPrice={vi.fn()}
        onSetEnabled={vi.fn(async () => undefined)}
        t={t}
      />
    ));

    await act(async () => vi.waitFor(() => expect(document.body.querySelector("[data-context-limit-presets]")).not.toBeNull()));
    expect(document.body.textContent).toContain("400K working context");

    const presetButtons = [...document.body.querySelectorAll<HTMLButtonElement>("[data-context-limit-preset]")];
    expect(presetButtons.map(b => b.getAttribute("data-context-limit-preset"))).toEqual(["400000", "700000", "1000000"]);
    expect(presetButtons[0]!.textContent).toContain("400K");
    expect(presetButtons[0]!.getAttribute("aria-pressed")).toBe("true");

    // Click 1M preset -> sets 1_000_000 directly
    await act(async () => presetButtons[2]!.click());
    expect(setModelWorkingContext).toHaveBeenCalledTimes(1);
    expect(setModelWorkingContext.mock.calls[0]![2]).toBe(1_000_000);

    // Type a draft value then click Default preset -> must reset without saving the draft on blur
    const input = document.body.querySelector<HTMLInputElement>('.model-working-context input[inputmode="numeric"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "650");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      presetButtons[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      presetButtons[0]!.click();
    });
    expect(resetModelWorkingContext).toHaveBeenCalledTimes(1);
    expect(setModelWorkingContext).toHaveBeenCalledTimes(1);
  });

  it("omits quick presets and Claude 400K hint on 200K models", async () => {
    const model200k: ModelView = {
      ...claude1MModel(),
      modelId: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      contextWindow: 200_000,
      metadata: { contextWindowSource: "declared" }
    };
    const controller = {
      state: { connectionState: "connected", effectiveLocale: "en", snapshot: emptySnapshot() },
      getModelWorkingContext: vi.fn(async () => ({
        target: { backendId: "claude-code", providerId: "claude-code", modelId: "claude-haiku-4-5" },
        defaultContextWindowTokens: 200_000,
        effectiveContextWindowTokens: 200_000,
        customized: false,
        mixed: false,
        revision: 1n,
        sourceRevision: "src-2",
        canConfigure: true
      })),
      setModelWorkingContext: vi.fn(),
      resetModelWorkingContext: vi.fn(),
      getModelImageInputOverride: vi.fn(async () => ({ canConfigure: false, mixed: false, mixedDefaults: false })),
      getModelPriceOverride: vi.fn(async () => undefined)
    } as unknown as AppController;

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(
      <ModelAdvancedDrawer
        controller={controller}
        snapshot={emptySnapshot()}
        routes={[model200k]}
        ownerKey="owner-2"
        priceRevision={0}
        onClose={vi.fn()}
        onEditPrice={vi.fn()}
        onSetEnabled={vi.fn(async () => undefined)}
        t={t}
      />
    ));

    await act(async () => vi.waitFor(() => expect(controller.getModelWorkingContext).toHaveBeenCalled()));
    expect(document.body.querySelector("[data-context-limit-presets]")).toBeNull();
    expect(document.body.textContent).not.toContain("400K working context");
  });

  it("omits Claude 400K hint when a 1M Claude route has an explicit 1M working default", async () => {
    const controller = {
      state: { connectionState: "connected", effectiveLocale: "en", snapshot: emptySnapshot() },
      getModelWorkingContext: vi.fn(async () => ({
        target: { backendId: "claude-code", providerId: "claude-code", modelId: "claude-opus-5-5" },
        defaultContextWindowTokens: 1_000_000,
        effectiveContextWindowTokens: 1_000_000,
        customized: false,
        mixed: false,
        revision: 1n,
        sourceRevision: "src-3",
        canConfigure: true
      })),
      setModelWorkingContext: vi.fn(),
      resetModelWorkingContext: vi.fn(),
      getModelImageInputOverride: vi.fn(async () => ({ canConfigure: false, mixed: false, mixedDefaults: false })),
      getModelPriceOverride: vi.fn(async () => undefined)
    } as unknown as AppController;

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => root.render(
      <ModelAdvancedDrawer
        controller={controller}
        snapshot={emptySnapshot()}
        routes={[claude1MModel()]}
        ownerKey="owner-3"
        priceRevision={0}
        onClose={vi.fn()}
        onEditPrice={vi.fn()}
        onSetEnabled={vi.fn(async () => undefined)}
        t={t}
      />
    ));

    await act(async () => vi.waitFor(() => expect(document.body.querySelector("[data-context-limit-presets]")).not.toBeNull()));
    expect(document.body.textContent).not.toContain("400K working context");
    expect(document.body.textContent).toContain("Controls runtime context");
  });
});
