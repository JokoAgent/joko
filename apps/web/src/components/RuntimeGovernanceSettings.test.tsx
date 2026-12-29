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
    const setCodexCompactionPreference = vi.fn(async () => undefined);
    const codexCompactionPreference = { enabled: true, customized: true, revision: 3n, backendId: "codex-main", backendInstanceGeneration: 5n };
    const controller = {
      state: { activeProfile: { id: "owner" } },
      updateGoalSettings,
      setClaudeCompactionPreference,
      setCodexCompactionPreference,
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
        codexCompactionPreference,
        claudeCompactionPreference: { pct: 75, defaultPct: 90, customized: true },
        setupOverrides: create(SetupSettingsOverridesSchema, { goal: { maximumTurns: { value: 7n } } }),
        agentResource: {
          maxConcurrentCommands: 7,
          maxDelegationDepth: 9,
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
    const depth = inputFor(container, "Maximum delegation depth");
    for (const value of ["", "-1", "3.5", "17", "9"]) {
      await changeAndBlur(depth, value);
      expect(depth.value).toBe("9");
    }
    expect(updateAgentResourceSettings).toHaveBeenCalledTimes(2);
    await changeAndBlur(depth, "0");
    expect(updateAgentResourceSettings).toHaveBeenLastCalledWith({ maxDelegationDepth: 0 });

    const softLimit = inputFor(container, "Worker Soft Limit");
    await changeAndBlur(softLimit, "4");
    expect(updateCollaborationSettings).toHaveBeenCalledWith({ workerSoftLimit: 4 });

    const defaultPermission = container.querySelector<HTMLSelectElement>('select[aria-label="Default Worker Permission"]')!;
    expect(defaultPermission.value).toBe("");
    expect(defaultPermission.selectedOptions[0]?.textContent).toBe("Default (Ask before actions)");
    await act(async () => {
      defaultPermission.value = "auto";
      defaultPermission.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(updateCollaborationSettings).toHaveBeenCalledWith({ defaultWorkerPermissionMode: "auto" });
    await act(async () => {
      defaultPermission.value = "";
      defaultPermission.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(updateCollaborationSettings).toHaveBeenCalledWith({ defaultWorkerPermissionMode: null });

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
    const codex = container.querySelector<HTMLElement>('section[aria-labelledby="codex-compaction-heading"]')!;
    const toggle = codex.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use server compaction"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(setCodexCompactionPreference).toHaveBeenLastCalledWith(codexCompactionPreference, false);
    await clickButton(codex, "Restore default");
    expect(setCodexCompactionPreference).toHaveBeenLastCalledWith(codexCompactionPreference);
    await act(async () => Promise.all(pending));
  });

  it("rolls back rejected numeric onBlur and submit drafts to the authoritative snapshot values", async () => {
    const updateAgentResourceSettings = vi.fn(async () => { throw new Error("agent resource rejected"); });
    const updateCollaborationSettings = vi.fn(async () => { throw new Error("collaboration rejected"); });
    const updateGoalSettings = vi.fn(async () => { throw new Error("goal rejected"); });
    const setClaudeCompactionPreference = vi.fn(async () => { throw new Error("compaction rejected"); });
    const controller = {
      state: { activeProfile: { id: "owner" } },
      updateGoalSettings,
      setClaudeCompactionPreference,
      updateAgentResourceSettings,
      updateCollaborationSettings,
      updateGitSafetySettings: vi.fn(async () => undefined),
      cleanupGitSafetySavepoints: vi.fn(async () => undefined)
    } as unknown as AppController;
    const snapshot = emptySnapshot();
    const configured = {
      ...snapshot,
      settings: {
        ...snapshot.settings,
        objectiveDefaults: { maximumTurns: 7, tokenBudget: 600_000 },
        claudeCompactionPreference: { pct: 75, defaultPct: 90, customized: true },
        agentResource: {
          maxConcurrentCommands: 6,
          maxDelegationDepth: 4,
          processPriority: "normal" as const,
          capToolchainThreads: false,
          customized: false,
          revision: 1n
        },
        collaboration: {
          workerSoftLimit: 3,
          workerHardLimit: 8,
          workerIdleReleaseMinutes: 0,
          customized: false,
          revision: 1n
        }
      }
    };
    const caught: unknown[] = [];
    const pending: Promise<void>[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<RuntimeGovernanceSettings
      controller={controller}
      snapshot={configured}
      runAction={(_key, action) => { pending.push(action().catch((err) => { caught.push(err); })); }}
      t={(key, values) => translate("en", key, values)}
    />));

    const commandLimit = inputFor(container, "Concurrent Command Limit");
    await changeAndBlur(commandLimit, "12");
    await act(async () => Promise.all(pending.splice(0)));
    expect(commandLimit.value).toBe("6");
    const depth = inputFor(container, "Maximum delegation depth");
    await changeAndBlur(depth, "16");
    await act(async () => Promise.all(pending.splice(0)));
    expect(updateAgentResourceSettings).toHaveBeenLastCalledWith({ maxDelegationDepth: 16 });
    expect(depth.value).toBe("4");

    const softLimit = inputFor(container, "Worker Soft Limit");
    await changeAndBlur(softLimit, "5");
    await act(async () => Promise.all(pending.splice(0)));
    expect(softLimit.value).toBe("3");

    const goalSection = container.querySelector<HTMLElement>('section[aria-labelledby="goal-default-settings-heading"]')!;
    const turns = inputFor(goalSection, "Maximum turns");
    await changeAndBlur(turns, "15");
    await clickButton(turns.closest("form")!, "Save");
    await act(async () => Promise.all(pending.splice(0)));
    expect(turns.value).toBe("7");

    const compaction = container.querySelector<HTMLElement>('section[aria-labelledby="saved-claude-compaction"]')!;
    const pct = inputFor(compaction, "Saved threshold (%)");
    await changeAndBlur(pct, "82");
    await act(async () => Promise.all(pending.splice(0)));
    expect(pct.value).toBe("75");
    expect(caught).toHaveLength(5);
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
