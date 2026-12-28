// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import {
  emptySnapshot,
  type CollaborationGoalTreeView,
  type ModelView,
  type SessionView
} from "../model.js";
import { CollaborationGoalPanel } from "./CollaborationGoalPanel.js";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("CollaborationGoalPanel in-place worker runtime switching (D3-A3)", () => {
  it("opens the worker runtime editor, switches backend/model/effort/fast, calls setRuntimeModel, and refreshes the goal tree", async () => {
    const models: readonly ModelView[] = [
      {
        backendId: "pi",
        providerId: "anthropic",
        providerName: "Anthropic",
        modelId: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        available: true,
        supportsImages: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        contextWindow: 200_000,
        maximumOutputTokens: 16_000,
        currencyCode: "USD",
        efforts: ["low", "medium", "high"],
        supportsFast: true,
        supportsUltrafast: false
      },
      {
        backendId: "codex",
        providerId: "openai",
        providerName: "OpenAI",
        modelId: "gpt-5.4",
        name: "GPT-5.4",
        available: true,
        supportsImages: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        contextWindow: 200_000,
        maximumOutputTokens: 16_000,
        currencyCode: "USD",
        efforts: ["medium", "high"],
        supportsFast: true,
        supportsUltrafast: true
      }
    ];

    const session: SessionView = {
      id: "lead-1",
      backendId: "pi",
      targetId: "target-pi",
      name: "Lead",
      generation: 1n,
      state: "idle",
      pinned: false,
      archived: false,
      fastMode: false,
      planMode: false,
      permissionMode: "ask",
      updatedAt: 10
    };

    const initialTree: CollaborationGoalTreeView = {
      goal: {
        id: "goal-1",
        leadId: "lead-1",
        leadSessionId: "lead-1",
        backendId: "pi",
        targetId: "target-pi",
        backendInstanceGeneration: 1n,
        sessionGeneration: 1n,
        title: "Ship D3-A3",
        objective: "Switch worker runtime in place",
        status: "active",
        maximumWorkers: 4,
        revision: 1n,
        createdAt: 1,
        updatedAt: 10
      },
      workers: [
        {
          id: "worker-1",
          goalId: "goal-1",
          label: "Reviewer",
          role: "reviewer",
          assignment: "Check diff",
          status: "idle",
          focused: false,
          runtimeReleased: false,
          softLimitWarning: false,
          sessionId: "worker-session-1",
          sessionGeneration: 1n,
          createdAt: 1,
          updatedAt: 10,
          revision: 1n,
          route: {
            backendId: "pi",
            targetId: "target-pi",
            providerId: "anthropic",
            modelId: "claude-sonnet-4-6",
            effort: "low",
            fastMode: false,
            permissionMode: "ask",
            planMode: false
          }
        }
      ],
      queue: []
    };

    const updatedTree: CollaborationGoalTreeView = {
      ...initialTree,
      workers: [
        {
          ...initialTree.workers[0]!,
          route: {
            ...initialTree.workers[0]!.route,
            backendId: "codex",
            targetId: "target-pi",
            providerId: "openai",
            modelId: "gpt-5.4",
            effort: "high",
            fastMode: "ultrafast"
          }
        }
      ]
    };

    const setRuntimeModel = vi.fn(async () => undefined);
    const getCollaborationGoal = vi.fn()
      .mockResolvedValueOnce(initialTree)
      .mockResolvedValue(updatedTree);

    const snapshot = {
      ...emptySnapshot(),
      settings: { ...emptySnapshot().settings, workerModelGroupsAvailable: true },
      backends: [
        { id: "pi", name: "Pi", adapterKind: "pi", health: "healthy", capabilities: new Map(), models: [], tools: [], diagnostics: [] },
        { id: "codex", name: "Codex", adapterKind: "codex", health: "healthy", capabilities: new Map(), models: [], tools: [], diagnostics: [] }
      ],
      targets: [
        { id: "target-pi", backendId: "pi", name: "Project Pi", trusted: true, archived: false, managed: false },
        { id: "target-codex", backendId: "codex", name: "Project Codex", trusted: true, archived: false, managed: false }
      ],
      sessions: [session]
    };

    const controller = {
      state: { effectiveLocale: "en", snapshot, activeProfile: { id: "local", serverId: "owner" } },
      providerGroups: { taskModels: { list: async () => ({ config: { revision: 19n, groups: [{ groupId: "review", name: "Review group" }] } }) } },
      listCollaborationGoals: vi.fn(async () => [{ goal: initialTree.goal, role: "lead" as const }]),
      getCollaborationGoal,
      setRuntimeModel,
      setModel: vi.fn()
    } as unknown as AppController;

    const renderTeam = (available: readonly ModelView[]) => act(async () => {
      root.render(
        <CollaborationGoalPanel
          controller={controller}
          ownerKey="owner-1"
          locale="en"
          session={session}
          models={available}
          open
          readOnly={false}
          onClose={vi.fn()}
          t={(key) => key}
        />
      );
    });

    await renderTeam(models);
    await vi.waitFor(() => expect(host.textContent).toContain("collaboration.changeRuntime"));
    const changeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === "collaboration.changeRuntime");
    expect(changeBtn).toBeDefined();
    await act(async () => changeBtn!.click());

    const form = host.querySelector<HTMLFormElement>(".collaboration-panel__worker-runtime-edit");
    expect(form).not.toBeNull();

    // Switch backend to codex, pick effort "high", and toggle ultrafast.
    const backendSelect = form!.querySelector<HTMLSelectElement>('select[aria-label="collaboration.workerBackend"]')!;
    await act(async () => {
      backendSelect.value = "codex";
      backendSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const effortSelect = form!.querySelector<HTMLSelectElement>('select[aria-label="controls.effort"]')!;
    await act(async () => {
      effortSelect.value = "high";
      effortSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const speedSelect = form!.querySelector<HTMLSelectElement>('select[aria-label="controls.speed"]')!;
    expect(speedSelect).not.toBeNull();
    await act(async () => {
      speedSelect.value = "ultrafast";
      speedSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Submit the runtime form.
    const saveBtn = form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => saveBtn.click());

    await vi.waitFor(() => expect(setRuntimeModel).toHaveBeenCalledWith("worker-session-1", {
      workerTarget: { goalId: "goal-1", leadSessionId: "lead-1", expectedGoalRevision: { value: 1n },
        workerId: "worker-1", expectedWorkerRevision: { value: 1n }, expectedSessionGeneration: 1n },
      backendId: "codex",
      providerId: "openai",
      modelId: "gpt-5.4",
      effort: "high",
      fastMode: "ultrafast"
    }));
    await vi.waitFor(() => expect(host.textContent).toContain("gpt-5.4"));

    await act(async () => changeBtn!.click());
    const reopened = host.querySelector<HTMLFormElement>(".collaboration-panel__worker-runtime-edit")!;
    expect(reopened.querySelector<HTMLSelectElement>('select[aria-label="collaboration.workerBackend"]')?.value).toBe("codex");
    await act(async () => reopened.querySelector<HTMLButtonElement>('[role="combobox"]')!.click());
    const group = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(row => row.textContent === "Review group");
    expect(group).toBeDefined();
    await act(async () => group!.click());
    expect(reopened.querySelector('select[aria-label="controls.model"]')).toBeNull();
    await act(async () => reopened.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await vi.waitFor(() => expect(setRuntimeModel).toHaveBeenLastCalledWith("worker-session-1", {
      workerTarget: { goalId: "goal-1", leadSessionId: "lead-1", expectedGoalRevision: { value: 1n },
        workerId: "worker-1", expectedWorkerRevision: { value: 1n }, expectedSessionGeneration: 1n },
      taskModelGroup: { groupId: "review", expectedRevision: 19n }
    }));

    await renderTeam(models.map(model => model.backendId === "codex" ? { ...model, modelId: "different" } : model));
    await act(async () => changeBtn!.click());
    const missing = host.querySelector<HTMLFormElement>(".collaboration-panel__worker-runtime-edit")!;
    expect(missing.textContent).toContain("modelPicker.modelMissing");
    const save = missing.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(save.disabled).toBe(true);
    await act(async () => save.click());
    expect(setRuntimeModel).toHaveBeenCalledTimes(2);
  });
});
