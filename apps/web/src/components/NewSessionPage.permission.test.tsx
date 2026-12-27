// @vitest-environment jsdom

import type { JSONContent } from "@tiptap/core";
import { act, forwardRef, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { emptySnapshot, type AppSnapshot, type ComposerDraft, type NewSessionLocalDraft } from "../model.js";
import type { DelayedNewSessionDraft, NewSessionSubmissionOwner } from "../new-session-flow.js";
import type { TeamRecord } from "../new-task-team.js";
import { NewSessionPage } from "./NewSessionPage.js";

vi.mock("./ComposerRichTextEditor.js", () => ({
  ComposerRichTextEditor: forwardRef(function Editor(_props: { readonly document: JSONContent }, ref) {
    useImperativeHandle(ref, () => ({
      focus: vi.fn(),
      focusFromBlankSurface: vi.fn(),
      insertRouteReference: vi.fn(),
      routeReferenceDrop: vi.fn(() => true),
      insertText: vi.fn(),
      editPastedText: vi.fn()
    }));
    return <div data-testid="editor" />;
  })
}));
vi.mock("./ModelPicker.js", () => ({ ModelPicker: () => null }));
vi.mock("./HomeUsageDashboard.js", () => ({ HomeUsageDashboard: () => null }));
vi.mock("./ComposerPastedTextDialog.js", () => ({ ComposerPastedTextDialog: () => null }));

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  window.localStorage.clear();
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("NewSessionPage Full Access confirmation", () => {
  it("prepares a managed team dialogue only after a separate trust confirmation and no Lead or member is created", async () => {
    const original = controller(snapshot());
    const ctrl: AppController = { ...original, state: { ...original.state, route: { kind: "newSession" }, connectionGeneration: 1,
      activeProfile: { id: "owner", deviceId: "device", serverId: "server", name: "Work", origin: "https://work.example" } },
      taskTeams: { read: async () => undefined, save: vi.fn(), remove: vi.fn(), observe: vi.fn() },
      prepareTeamDialogue: vi.fn(async () => "target-2"), createCollaborationWorker: vi.fn(), createSession: vi.fn(),
      readNewSessionDraft: async () => ({ ...draft(), selection: { kind: "dialogue", backendId: "backend-1" } }) };
    const { container } = await renderPage(ctrl, vi.fn());
    const panel = required(container.querySelector(".new-task-team"));
    const click = async (label: string) => act(async () => { buttonWithText(panel, label).click(); });
    await click("Use an empty dialogue");
    expect(panel.textContent).toContain("projects.trustWarning");
    await click("common.cancel");
    expect(ctrl.prepareTeamDialogue).not.toHaveBeenCalled();
    await click("Use an empty dialogue");
    await click("Create and trust dialogue workspace");
    expect(ctrl.prepareTeamDialogue).toHaveBeenCalledExactlyOnceWith("backend-1", 1, "Team dialogue", expect.any(String), expect.any(AbortSignal));
    expect(buttonWithText(panel, "collaboration.addWorker").disabled).toBe(false);
    await click("collaboration.addWorker");
    expect(panel.querySelector<HTMLSelectElement>(".new-task-team__fields select")?.value).toBe("target-2");
    expect(ctrl.createSession).not.toHaveBeenCalled();
    expect(ctrl.createCollaborationWorker).not.toHaveBeenCalled();
  });

  it.each(["ask", "bypassPermissions"])("reviews a Worker before submission and reapplies a template without copying the assignment or its review (%s)", async mode => {
    const base = snapshot();
    const current: AppSnapshot = { ...base, models: [{ backendId: "backend-1", providerId: "source", modelId: "model",
      providerName: "Provider", name: "Model", available: true, supportsImages: false, inputModalities: ["text"], outputModalities: ["text"],
      supportsFast: false, efforts: [], contextWindow: 8192, maximumOutputTokens: 1024, currencyCode: "USD" }] };
    const original = controller(current);
    const saved: TeamRecord[] = [];
    const ctrl: AppController = { ...original, state: { ...original.state, route: { kind: "newSession" }, connectionGeneration: 1,
      activeProfile: { id: "owner", deviceId: "device", serverId: "server", name: "Work", origin: "https://work.example" } },
      taskTeams: { read: async () => undefined, save: async value => { saved.push(value); }, remove: vi.fn(), observe: vi.fn() },
      readNewSessionDraft: async () => ({ ...draft(), providerId: "source", modelId: "model" }),
      previewCollaborationWorkerProject: vi.fn(async () => ({ targetId: "target-1", backendId: "backend-1", targetRevision: 1n,
        backendGeneration: 1n, workingDirectory: "/project", defaultPermissionMode: "ask" as const, projectFingerprint: "sha256:" + "1".repeat(64) })) };
    const onSubmit = vi.fn(async (_session: DelayedNewSessionDraft, _input: ComposerDraft, _owner?: NewSessionSubmissionOwner) => undefined);
    const { container } = await renderPage(ctrl, onSubmit);
    const panel = required(container.querySelector(".new-task-team"));
    const click = async (label: string) => act(async () => { buttonWithText(panel, label).click(); });
    const fill = async (selector: string, value: string) => act(async () => {
      const field = required(panel.querySelector(selector));
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("collaboration.addWorker");
    await fill(".new-task-team__fields > label:nth-child(1) input", "Analyst");
    await fill(".new-task-team__fields > label:nth-child(2) input", "review");
    await fill("textarea", "Only for this task");
    const review = async () => {
      await click("Review member");
      if (mode === "bypassPermissions") {
        expect(panel.textContent).toContain("Review required");
        await act(async () => confirmButton().click());
      } else expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    };
    if (mode === "bypassPermissions") {
      const field = required(panel.querySelector<HTMLOptionElement>('option[value="bypassPermissions"]')?.closest("select"));
      await act(async () => setSelect(field, mode));
      await click("Review member");
      await act(async () => buttonWithText(required(document.querySelector('[role="alertdialog"]')), "common.cancel").click());
      expect(ctrl.previewCollaborationWorkerProject).not.toHaveBeenCalled();
      expect(panel.textContent).toContain("Review required");
    }
    await review();
    expect(panel.textContent).toContain("/project");
    await fill('input[aria-label="Template name"]', "Reviewers");
    await click("Save team template");
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved[0])).not.toContain("Only for this task");
    expect(JSON.stringify(saved[0])).not.toContain("sha256:");
    expect(JSON.stringify(saved[0])).not.toContain("target-1");
    await click("Remove member");
    await act(async () => setSelect(required(panel.querySelector<HTMLSelectElement>('select[aria-label="Team templates"]')), "Reviewers"));
    await click("Apply");
    expect(panel.textContent).toContain("Review required");
    expect(panel.querySelector("textarea")?.value).toBe("");
    await fill("textarea", "New assignment");
    await review();
    await act(async () => sendButton(container).click()); await flush();
    expect(onSubmit.mock.calls[0]?.[2]?.team?.members).toMatchObject([{ label: "Analyst", role: "review", assignment: "New assignment",
      targetId: "target-1", permissionMode: mode, review: { directory: "/project" } }]);
  });

  it("binds a template to the new Lead, keeps explicit projects and asks before creating another empty dialogue", async () => {
    const base = snapshot();
    const original = controller({ ...base, targets: [...base.targets, target("target-3", "workspace-3")],
      workspaces: [...base.workspaces, workspace("target-3", "workspace-3")] });
    const row = { id: "original", label: "Follow", role: "Review", assignment: "", targetId: "",
      providerId: "source", modelId: "model", permissionMode: "ask" as const, effort: "", fastMode: false,
      planMode: false, directory: "", createWorktree: false, sourceRef: "" };
    const ctrl: AppController = { ...original, state: { ...original.state, route: { kind: "newSession" }, connectionGeneration: 1,
      activeProfile: { id: "owner", deviceId: "device", serverId: "server", name: "Work", origin: "https://work.example" } },
      taskTeams: { read: async () => ({ kind: "templates", revision: 1, entries: [{ name: "Mixed", team: { version: 1, members: [
        { ...row, projectMode: "lead" },
        { ...row, id: "fixed", label: "Fixed", projectMode: "project", targetId: "target-1", directory: "/workspace-1" },
        { ...row, id: "blank", label: "Empty", projectMode: "dialogue", dialogueBackendId: "backend-1" }
      ] } }] }), save: vi.fn(), remove: vi.fn(), observe: vi.fn() },
      prepareTeamDialogue: vi.fn(async () => "target-3"), createCollaborationWorker: vi.fn(), createSession: vi.fn(),
      readNewSessionDraft: async () => ({ ...draft(), selection: { kind: "target", targetId: "target-2" } }) };
    const { container } = await renderPage(ctrl, vi.fn());
    const panel = required(container.querySelector(".new-task-team"));
    const click = async (label: string) => act(async () => { buttonWithText(panel, label).click(); });
    const selected = () => panel.querySelector<HTMLSelectElement>(".new-task-team__fields select")?.value;
    await act(async () => setSelect(required(panel.querySelector<HTMLSelectElement>('select[aria-label="Team templates"]')), "Mixed"));
    await click("Apply");
    expect(selected()).toBe("target-2");
    await click("Fixed");
    expect(selected()).toBe("target-1");
    await click("Empty");
    expect(selected()).toBeUndefined();
    expect(buttonWithText(panel, "Review member").disabled).toBe(true);
    await click("Use an empty dialogue");
    await click("common.cancel");
    expect(ctrl.prepareTeamDialogue).not.toHaveBeenCalled();
    await click("Use an empty dialogue");
    await click("Create and trust dialogue workspace");
    expect(ctrl.prepareTeamDialogue).toHaveBeenCalledExactlyOnceWith("backend-1", 1, "Team dialogue", expect.any(String), expect.any(AbortSignal));
    expect(selected()).toBe("target-3");
    expect(panel.textContent).toContain("0 / 3 reviewed");
    expect(ctrl.createSession).not.toHaveBeenCalled();
    expect(ctrl.createCollaborationWorker).not.toHaveBeenCalled();
  });

  it("sends the advertised Accept edits mode unchanged without a Full Access confirmation", async () => {
    const base = snapshot(), current = { ...base, backends: base.backends.map(backend => ({ ...backend, capabilities: new Map([
      ...backend.capabilities, ["permission.modes", { name: "permission.modes", supported: true, options: ["ask", "acceptEdits", "auto"] }]
    ]) })) };
    const onSubmit = vi.fn(async (_session: DelayedNewSessionDraft, _input: ComposerDraft) => undefined);
    const { container } = await renderPage(controller(current), onSubmit);
    await act(async () => permissionTrigger(container).click());
    const option = required([...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(candidate => candidate.textContent?.startsWith("permission.edits")));
    await act(async () => option.click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(permissionTrigger(container).textContent).toContain("permission.edits");
    await act(async () => sendButton(container).click()); await flush();
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ permissionMode: "acceptEdits" });
  });

  it("keeps the prior mode on cancel and sends bypassPermissions only after explicit confirmation", async () => {
    const onSubmit = vi.fn(async (_session: DelayedNewSessionDraft, _input: ComposerDraft) => undefined);
    const { container } = await renderPage(controller(snapshot()), onSubmit);

    await selectPermission(container, ".is-auto");
    expect(permissionTrigger(container).textContent).toContain("permission.auto");
    await requestFullAccess(container);
    expect(permissionTrigger(container).textContent).toContain("permission.auto");
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => buttonWithText(required(document.querySelector('[role="alertdialog"]')), "common.cancel").click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(permissionTrigger(container).textContent).toContain("permission.auto");

    await requestFullAccess(container);
    await act(async () => buttonWithText(required(document.querySelector('[role="alertdialog"]')), "common.enable permission.full").click());
    expect(permissionTrigger(container).textContent).toContain("permission.full");
    expect(sendButton(container).disabled).toBe(false);

    await act(async () => sendButton(container).click());
    await flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ permissionMode: "bypassPermissions" }));
  });

  it("retires pending confirmation across selection, Backend, and owner Document lifecycles", async () => {
    const onSubmit = vi.fn(async (_session: DelayedNewSessionDraft, _input: ComposerDraft) => undefined);
    const initial = controller(snapshot());
    const { container, rerender } = await renderPage(initial, onSubmit);

    await requestFullAccess(container);
    const selectionConfirmation = confirmButton();
    await act(async () => setSelect(required(container.querySelector<HTMLSelectElement>(".new-task-context__control--target select")), "target:target-2"));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => selectionConfirmation.click());
    expect(permissionTrigger(container).textContent).toContain("permission.ask");

    await requestFullAccess(container);
    const backendConfirmation = confirmButton();
    await rerender(controller(snapshot(2)));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => backendConfirmation.click());
    expect(permissionTrigger(container).textContent).toContain("permission.ask");

    await requestFullAccess(container);
    const documentConfirmation = confirmButton();
    await act(async () => window.dispatchEvent(new Event("pagehide")));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => documentConfirmation.click());
    expect(permissionTrigger(container).textContent).toContain("permission.ask");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

async function renderPage(
  controllerValue: AppController,
  onSubmit: (session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const rerender = async (nextController: AppController): Promise<void> => {
    await act(async () => root.render(<NewSessionPage
      controller={nextController}
      snapshot={nextController.state.snapshot}
      navigationOpen
      t={(key) => key}
      onOpenNavigation={vi.fn()}
      onClose={vi.fn()}
      onSubmit={onSubmit}
    />));
    await flush();
  };
  await rerender(controllerValue);
  return { container, rerender };
}

function controller(snapshotValue: AppSnapshot): AppController {
  return {
    state: {
      connectionState: "connected",
      snapshot: snapshotValue,
      preferences: { locale: "en", composerSendShortcut: "enter", newSessionWorktreeEnabled: false }
    },
    readNewSessionDraft: vi.fn(async () => draft()),
    saveNewSessionDraft: vi.fn(async () => undefined),
    prepareTargetWorkspace: vi.fn(async () => undefined),
    probeTargetWorktree: vi.fn(async (targetId: string) => ({ targetId, eligibility: "unavailable", canRefreshRemote: false })),
    listTargetWorktreeSources: vi.fn(async () => []),
    setNewSessionWorktreeEnabled: vi.fn(async () => undefined)
  } as unknown as AppController;
}

function snapshot(instanceGeneration = 1): AppSnapshot {
  const initial = emptySnapshot();
  return {
    ...initial,
    backends: [{
      id: "backend-1",
      name: "Backend",
      version: "1",
      instanceGeneration,
      health: "healthy",
      capabilities: new Map([
        ["input.text", { name: "input.text", supported: true, options: [] }],
        ["permission.modes", { name: "permission.modes", supported: true, options: ["ask", "auto", "bypassPermissions"] }]
      ])
    }],
    targets: [target("target-1", "workspace-1"), target("target-2", "workspace-2")],
    workspaces: [workspace("target-1", "workspace-1"), workspace("target-2", "workspace-2")]
  };
}

function target(id: string, workspaceId: string) {
  return {
    id,
    backendId: "backend-1",
    name: id,
    workspaceId,
    revision: 1n,
    workspaceName: id,
    trusted: true,
    pinned: false,
    archived: false
  };
}

function workspace(targetId: string, id: string) {
  return {
    id,
    targetId,
    name: id,
    kind: "userProject" as const,
    serverPath: `/${id}`,
    trusted: true,
    dirty: false,
    revision: id,
    entries: []
  };
}

function draft(): NewSessionLocalDraft {
  return {
    selection: { kind: "target", targetId: "target-1" },
    nativeStart: { kind: "fresh" },
    providerId: "",
    modelId: "",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    text: "Ship it",
    editorDocument: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ship it" }] }] },
    mentions: [],
    inlineMentionRanges: [],
    attachments: []
  };
}

async function requestFullAccess(container: ParentNode): Promise<void> {
  await selectPermission(container, ".is-danger");
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
}

async function selectPermission(container: ParentNode, optionSelector: string): Promise<void> {
  await act(async () => permissionTrigger(container).click());
  const option = required(document.querySelector<HTMLButtonElement>(`.permission-selector__list > button${optionSelector}`));
  await act(async () => option.click());
}

function permissionTrigger(container: ParentNode): HTMLButtonElement {
  return required(container.querySelector<HTMLButtonElement>(".permission-selector__trigger"));
}

function sendButton(container: ParentNode): HTMLButtonElement {
  return required(container.querySelector<HTMLButtonElement>("button.send-button"));
}

function confirmButton(): HTMLButtonElement {
  return buttonWithText(required(document.querySelector('[role="alertdialog"]')), "common.enable permission.full");
}

function buttonWithText(container: ParentNode, text: string): HTMLButtonElement {
  return required([...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === text));
}

function setSelect(select: HTMLSelectElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected test value");
  return value;
}
