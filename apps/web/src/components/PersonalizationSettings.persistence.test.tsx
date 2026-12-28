// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { translate } from "../i18n.js";
import { emptySnapshot } from "../model.js";
import { PersonalizationSettings } from "./SettingsPage.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("PersonalizationSettings persistence", () => {
  it("clears durable overrides through dedicated reset operations", async () => {
    const base = emptySnapshot();
    const snapshot = {
      ...base,
      settings: {
        ...base.settings,
        pi: [{
          backendId: "pi",
          autoCompaction: true,
          autoCompactionThresholdPercent: 68,
          autoCompactionThresholdCustomized: true,
          autoRetry: true,
          steeringMode: "oneAtATime" as const,
          followUpMode: "oneAtATime" as const
        }],
        messageSearch: {
          ...base.settings.messageSearch,
          semanticIndexEnabled: false,
          vectorAvailable: true,
          embeddingProviderAvailable: true,
          customized: true
        },
        promptRecommendation: {
          enabled: false,
          available: false,
          unavailableReason: "No prediction route.",
          customized: true
        },
        visionBridge: {
          ...base.settings.visionBridge,
          enabled: true,
          customizedFields: ["enabled"]
        }
      }
    };
    const resetPersonalizationPrompt = vi.fn(async () => undefined);
    const updatePiSettings = vi.fn(async () => undefined);
    const resetLinkOpenPreference = vi.fn(async () => undefined);
    const resetStreamFadeEnabled = vi.fn(async () => undefined);
    const resetPromptRecommendationSettings = vi.fn(async () => undefined);
    const updateVisionBridgeSettings = vi.fn(async () => undefined);
    const resetMessageSearchSettings = vi.fn(async () => undefined);
    const resetMessageNavRailEnabled = vi.fn(async () => undefined);
    const setWorktreeModelNaming = vi.fn(async () => undefined);
    const setShowIgnoredDirectories = vi.fn(async () => undefined);
    const setHomeUsageDashboard = vi.fn(async () => undefined);
    const controller = {
      getPersonalizationPrompt: () => "Keep replies concise.",
      resetPersonalizationPrompt,
      updatePiSettings,
      resetLinkOpenPreference,
      resetStreamFadeEnabled,
      resetPromptRecommendationSettings,
      updateVisionBridgeSettings,
      resetMessageSearchSettings,
      resetMessageNavRailEnabled,
      setWorktreeModelNaming,
      setShowIgnoredDirectories,
      setHomeUsageDashboard,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: {
          ...DEFAULT_UI_PREFERENCES,
          locale: "en",
          webLinkOpenPreference: "sidebar",
          localLinkOpenPreference: "external",
          streamFadeEnabled: false,
          worktreeModelNaming: true,
          showIgnoredDirectories: true,
          homeUsageDashboardByOwner: { "orchestrator-one": false },
          messageNavRailEnabled: false
        },
        snapshot
      }
    } as unknown as AppController;
    const actionKeys: string[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<PersonalizationSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(key, action) => {
        actionKeys.push(key);
        void action();
      }}
      onSuccess={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const restore = async (scope: Element | null): Promise<void> => {
      const button = required(scope?.querySelector<HTMLButtonElement>('[aria-label="Restore default"]') ?? null);
      await act(async () => {
        button.click();
        await Promise.resolve();
      });
    };
    await restore(container.querySelector('[aria-labelledby="personalization-prompt-heading"]'));
    await restore(container.querySelector('[aria-labelledby="vision-bridge-title"]'));
    await restore(container.querySelector('[aria-labelledby="personalization-compaction-heading"]'));
    await restore(required(container.querySelector('[aria-label="Select external web link destination"]')).closest(".personalization-link-row"));
    await restore(required(container.querySelector('[aria-label="Select local and Workspace HTML destination"]')).closest(".personalization-link-row"));
    await restore(container.querySelector('[aria-labelledby="personalization-stream-heading"]'));
    await restore(container.querySelector(".prompt-recommendation"));
    await restore(required(container.querySelector<HTMLInputElement>('[aria-label="Toggle chat semantic indexing"]')).closest(".personalization-tip-row"));
    await restore(required(container.querySelector<HTMLInputElement>('[aria-label="Toggle question navigation rail"]')).closest(".personalization-tip-row"));
    await restore(required(container.querySelector<HTMLInputElement>('[aria-label="Show ignored directories"]')).closest(".personalization-tip-row"));
    await restore(required(container.querySelector<HTMLInputElement>('[aria-label="Show usage on Home"]')).closest(".personalization-tip-row"));
    await restore(required(container.querySelector<HTMLInputElement>('[aria-label="Name worktree branches with a model"]')).closest(".personalization-tip-row"));
    expect(setWorktreeModelNaming).toHaveBeenCalledExactlyOnceWith(false);
    expect(setShowIgnoredDirectories).toHaveBeenCalledExactlyOnceWith(false);
    expect(setHomeUsageDashboard).toHaveBeenCalledExactlyOnceWith(true);

    expect(resetPersonalizationPrompt).toHaveBeenCalledOnce();
    expect(updateVisionBridgeSettings).toHaveBeenCalledWith({ resetAll: true });
    expect(updatePiSettings).toHaveBeenCalledWith("pi", { resetAutoCompactionThresholdPercent: true });
    expect(resetLinkOpenPreference.mock.calls).toEqual([["web"], ["local"]]);
    expect(resetStreamFadeEnabled).toHaveBeenCalledOnce();
    expect(resetPromptRecommendationSettings).toHaveBeenCalledOnce();
    expect(resetMessageSearchSettings).toHaveBeenCalledOnce();
    expect(resetMessageNavRailEnabled).toHaveBeenCalledOnce();
    expect(required(container.querySelector<HTMLInputElement>('[aria-label="Toggle prompt recommendations"]')).disabled).toBe(true);
    expect(actionKeys).toEqual([
      "personalization-prompt:reset",
      "vision-bridge-reset",
      "pi-auto-compact-threshold:reset",
      "link-open:web:reset",
      "link-open:local:reset",
      "stream-fade:reset",
      "prompt-recommendation:reset",
      "message-search-semantic-index:reset",
      "message-nav-rail:reset",
      "display:showIgnoredDirectories:false",
      "display:homeUsageDashboard:true",
      "display:worktreeModelNaming:false"
    ]);
  });

  it("keeps link rows independent while saving and rolls only a failed row back", async () => {
    const snapshot = emptySnapshot();
    let rejectSave: (error: Error) => void = () => undefined;
    const save = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectSave = reject; }));
    const controller = {
      getPersonalizationPrompt: () => "",
      setLinkOpenPreference: save,
      state: {
        activeProfile: { id: "profile-one", serverId: "orchestrator-one", name: "Orchestrator", origin: "https://orchestrator.invalid" },
        preferences: {
          ...DEFAULT_UI_PREFERENCES,
          locale: "en",
          webLinkOpenPreference: "external",
          localLinkOpenPreference: "sidebar",
          streamFadeEnabled: true,
          messageNavRailEnabled: true
        },
        snapshot
      }
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<PersonalizationSettings
      controller={controller}
      snapshot={snapshot}
      runAction={(_key, action) => { void action().catch(() => undefined); }}
      onSuccess={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    const web = required(container.querySelector('[aria-label="Select external web link destination"]'));
    const local = required(container.querySelector('[aria-label="Select local and Workspace HTML destination"]'));
    expect([...web.querySelectorAll('[role="radio"]')].map((item) => item.textContent)).toEqual(["Sidebar Browser", "System browser"]);
    expect([...local.querySelectorAll('[role="radio"]')].map((item) => item.textContent)).toEqual(["Sidebar Browser", "External Browser"]);
    expect(local.closest(".personalization-link-row")?.textContent).toContain("a dedicated managed Browser for Workspace HTML");
    const external = required(local.querySelector<HTMLButtonElement>('[role="radio"]:last-child'));
    await act(async () => {
      external.click();
      await Promise.resolve();
    });

    expect(save).toHaveBeenCalledWith("local", "external");
    expect(external.disabled).toBe(true);
    expect(local.closest(".personalization-link-row")?.getAttribute("aria-busy")).toBe("true");
    expect(required(web.querySelector<HTMLButtonElement>('[role="radio"]')).disabled).toBe(false);
    expect(required(web.querySelector('[role="radio"]:last-child')).getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      rejectSave(new Error("write failed"));
      await Promise.resolve();
    });
    const sidebar = required(local.querySelector<HTMLButtonElement>('[role="radio"]:first-child'));
    expect(sidebar.getAttribute("aria-checked")).toBe("true");
    expect(external.getAttribute("aria-checked")).toBe("false");
    expect(external.disabled).toBe(false);
    expect(local.closest(".personalization-link-row")?.getAttribute("aria-busy")).toBe("false");
    expect(required(web.querySelector('[role="radio"]:last-child')).getAttribute("aria-checked")).toBe("true");
  });
});

function required<T>(value: T | null): T {
  if (value === null) throw new Error("Expected rendered value.");
  return value;
}
