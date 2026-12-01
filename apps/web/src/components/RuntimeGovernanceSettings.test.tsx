// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { SetupSettingsOverridesSchema } from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot } from "../model.js";
import { RuntimeGovernanceSettings } from "./RuntimeGovernanceSettings.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("RuntimeGovernanceSettings", () => {
  it("covers presets, direct fields, collaboration limits, savepoint status, cleanup, and resets", async () => {
    const updateAgentResourceSettings = vi.fn(async () => undefined);
    const updateCollaborationSettings = vi.fn(async () => undefined);
    const updateGitSafetySettings = vi.fn(async () => undefined);
    const cleanupGitSafetySavepoints = vi.fn(async () => undefined);
    const updateGoalSettings = vi.fn(async () => undefined);
    const setClaudeCompactionPreference = vi.fn(async (_pct?: number) => undefined);
    const controller = {
      state: { activeProfile: { id: "owner" } },
      updateGoalSettings,
      setClaudeCompactionPreference,
      updateAgentResourceSettings,
      updateCollaborationSettings,
      updateGitSafetySettings,
      cleanupGitSafetySavepoints
    } as unknown as AppController;
    const snapshot = emptySnapshot();
    const configured = {
      ...snapshot,
      settings: {
        ...snapshot.settings,
        objectiveDefaults: { maximumTurns: 7, tokenBudget: 600_000 },
        claudeCompactionPreference: { pct: 75, defaultPct: 90, customized: true },
        setupOverrides: create(SetupSettingsOverridesSchema, { goal: { maximumTurns: { value: 7n } } }),
        agentResource: {
          maxConcurrentCommands: 7,
          processPriority: "low" as const,
          capToolchainThreads: true,
          customized: true,
          revision: 1n
        },
        collaboration: {
          workerSoftLimit: 3,
          workerHardLimit: 8,
          workerIdleReleaseMinutes: 0,
          customized: true,
          revision: 2n
        },
        gitSafety: {
          mode: "off" as const,
          pendingTurns: 0,
          trackedSessions: 2,
          trackedRepositories: 1,
          cleanupAvailable: true,
          customized: true,
          revision: 3n
        }
      }
    };
    const pending: Promise<void>[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<RuntimeGovernanceSettings
      controller={controller}
      snapshot={configured}
      runAction={(_key, action) => { pending.push(action()); }}
      t={(key, values) => translate("en", key, values)}
    />));

    expect(container.textContent).toContain("Agent Resource Usage");
    expect(container.textContent).toContain("Collaboration");
    expect(container.textContent).toContain("2 tasks across 1 repositories");

    await clickButton(container, "Background");
    expect(updateAgentResourceSettings).toHaveBeenCalledWith({
      maxConcurrentCommands: 2,
      processPriority: "lowest",
      capToolchainThreads: true
    });

    const commandLimit = inputFor(container, "Concurrent Command Limit");
    await changeAndBlur(commandLimit, "5");
    expect(updateAgentResourceSettings).toHaveBeenCalledWith({ maxConcurrentCommands: 5 });

    const softLimit = inputFor(container, "Worker Soft Limit");
    await changeAndBlur(softLimit, "4");
    expect(updateCollaborationSettings).toHaveBeenCalledWith({ workerSoftLimit: 4 });

    await clickButton(container, "All projects");
    expect(updateGitSafetySettings).toHaveBeenCalledWith({ mode: "all-projects" });

    await clickButton(container, "Clear savepoints");
    expect(cleanupGitSafetySavepoints).toHaveBeenCalledTimes(1);
    await clickButton(container, "Restore default");
    expect(updateCollaborationSettings).toHaveBeenCalledWith({ resetAll: true });
    const section = container.querySelector<HTMLElement>('section[aria-labelledby="goal-default-settings-heading"]')!;
    const tokenBudget = inputFor(section, "Token budget");
    expect(tokenBudget.value).toBe("600000");
    await changeAndBlur(tokenBudget, "");
    await clickButton(tokenBudget.closest("form")!, "Save");
    expect(updateGoalSettings).toHaveBeenLastCalledWith({ tokenBudget: null });
    const turns = inputFor(section, "Maximum turns");
    await clickButton(turns.closest("form")!, "Save");
    expect(updateGoalSettings).toHaveBeenLastCalledWith({ maximumTurns: 7 });
    await clickButton(section, "Restore default");
    expect(updateGoalSettings).toHaveBeenLastCalledWith({ resetAll: true });
    const compaction = container.querySelector<HTMLElement>('section[aria-labelledby="saved-claude-compaction"]')!;
    expect(compaction.textContent).toContain("The default is 90%");
    const pct = inputFor(compaction, "Saved threshold (%)");
    expect(pct.value).toBe("75");
    await changeAndBlur(pct, "78"); expect(setClaudeCompactionPreference).toHaveBeenLastCalledWith(78);
    await clickButton(compaction, "Restore default"); expect(setClaudeCompactionPreference).toHaveBeenLastCalledWith();
    await act(async () => Promise.all(pending));
  });
});

function inputFor(container: HTMLElement, text: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((candidate) => candidate.textContent?.includes(text));
  const input = label?.querySelector<HTMLInputElement>('input[type="number"]');
  if (input === null || input === undefined) throw new Error(`Missing number input: ${text}`);
  return input;
}

async function clickButton(container: HTMLElement, text: string): Promise<void> {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  if (button === undefined) throw new Error(`Missing button: ${text}`);
  await act(async () => button.click());
}

async function changeAndBlur(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.blur());
}
