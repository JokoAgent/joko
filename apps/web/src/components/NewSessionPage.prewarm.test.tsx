// @vitest-environment jsdom
import type { JSONContent } from "@tiptap/core";
import { act, forwardRef, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { worktreePreferenceKey } from "../local-state.js";
import { extensionSettingsProfileKey } from "../extension-settings-operation.js";
import type { AppController } from "../controller.js";
import { plainTextToComposerDocument } from "../composer-quote-document.js";
import { emptySnapshot, type AppSnapshot, type ComposerInlineMentionRange, type NewSessionDraft, type NewSessionLocalDraft } from "../model.js";
import type { DelayedNewSessionDraft, NewSessionSubmissionOwner } from "../new-session-flow.js";
import { NewSessionPage } from "./NewSessionPage.js";

let editor: { document: JSONContent; editable: boolean;
  onDocumentChange(document: JSONContent, composing: boolean, map: (ranges: readonly ComposerInlineMentionRange[]) => readonly ComposerInlineMentionRange[]): void };
vi.mock("./ComposerRichTextEditor.js", () => ({ ComposerRichTextEditor: forwardRef(function Editor(props: typeof editor, ref) {
  editor = props; useImperativeHandle(ref, () => ({ focus: vi.fn(), focusFromBlankSurface: vi.fn(), insertRouteReference: vi.fn(),
    routeReferenceDrop: vi.fn(), insertText: vi.fn(), editPastedText: vi.fn() })); return <div />;
}) }));
vi.mock("./HomeUsageDashboard.js", () => ({ HomeUsageDashboard: () => null }));
vi.mock("./ModelPicker.js", () => ({ ModelPicker: () => null }));
const roots: Root[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); localStorage.clear(); vi.unstubAllGlobals(); });

async function renderDraft(queue?: NonNullable<AppController["queuedTaskCreations"]>["queue"], restore?: (id: string) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("requestAnimationFrame", () => 0);
  const base = emptySnapshot();
  const snapshot: AppSnapshot = { ...base, settings: { ...base.settings, taskModelGroupsAvailable: true }, generation: 1n, backends: [{ id: "native", name: "Native", version: "1", health: "healthy", instanceGeneration: 1,
    capabilities: new Map([...["input.text", "model.switch", "session.prewarm"].map(name => [name, { name, supported: true, options: [] as string[] }] as const),
      ["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }]]) }],
    targets: [{ id: "project", revision: 2n, backendId: "native", name: "Project", workspaceId: "workspace", workspaceName: "Project", trusted: true, pinned: false, archived: false }],
    workspaces: [{ id: "workspace", targetId: "project", name: "Project", kind: "userProject", serverPath: "D:/project", trusted: true, dirty: false, entries: [] }],
    models: [{ backendId: "native", providerId: "account", providerName: "Account", modelId: "model", name: "Model", available: true,
      supportsImages: false, supportsFast: false, efforts: [], inputModalities: ["text"], outputModalities: ["text"], contextWindow: 1000, maximumOutputTokens: 100,
      inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD" }] };
  let saved: NewSessionLocalDraft | undefined;
  const save = vi.fn(async (draft: NewSessionLocalDraft) => { saved = draft; });
  let creations = 0;
  const create = vi.fn(async (_draft: NewSessionDraft) => ({ sessionId: `prepared-${++creations}`, generation: 1n }));
  const discard = vi.fn(async (_sessionId: string, _draftId: string, _operationId: string) => undefined);
  const api = { state: { activeProfile: { id: "connection", serverId: "node", deviceId: "device", origin: "https://node.example" }, snapshot,
    connectionGeneration: 1, navigationRevision: 1, connectionState: "connected", route: { kind: "newSession" }, preferences: { locale: "en" } },
    navigate: vi.fn(), readNewSessionDraft: vi.fn(async (): Promise<NewSessionLocalDraft | undefined> => undefined), saveNewSessionDraft: save,
    ...(queue === undefined ? {} : { queuedTaskCreations: {
      canStart: () => true, canQueue: () => false, list: async () => restore
        ? [{ operationId: "retained", canCancel: false, state: "cancelled", preview: "Cancel this deferred task" }] : [],
      subscribe: () => () => undefined, queue, restore
    } }),
    providerGroups: { taskModels: { list: async () => ({ config: { revision: 7n, groups: [{ groupId: "work", name: "Work", candidates: [] }] },
      automaticGroups: [{ groupId: "auto-provider-smart", name: "OpenAI · Model", candidates: [] }], sources: [] }),
      preview: async () => ({ selected: { modelName: "Group model", providerName: "Account", computerName: "Node" } }) } },
    prepareTargetWorkspace: vi.fn(async () => undefined), probeTargetWorktree: vi.fn(async () => ({ targetId: "project", eligibility: "notGitRepository", canRefreshRemote: false })),
    refreshProviderModels: vi.fn(async () => undefined), listTargetWorktreeSources: vi.fn(async () => []),
    createSession: create, readSessionPreparation: vi.fn(async () => ({ state: "pending" as const })),
    prewarmSession: vi.fn(async () => undefined), discardProvisionalSession: discard };
  const controller = api as unknown as AppController;
  const submit = vi.fn(async (_draft: DelayedNewSessionDraft, _input: unknown, owner: NewSessionSubmissionOwner) => {
    await owner.queueFirstInput?.({ signal: owner.signal, created: () => undefined, accepted: () => undefined });
  });
  const container = document.body.appendChild(document.createElement("div")), root = createRoot(container); roots.push(root);
  const display = async (targetId: string | undefined, revision: bigint, serverId = "node") => {
    const updated = { ...snapshot, targets: snapshot.targets.map(target => ({ ...target, revision })) };
    const current = { ...controller, state: { ...api.state, snapshot: updated, activeProfile: { ...api.state.activeProfile, serverId } } } as unknown as AppController;
    await act(async () => root.render(<NewSessionPage controller={current} snapshot={updated} initialTargetId={targetId} navigationOpen t={key => key}
      onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={submit} />));
  };
  await display("project", 2n);
  await act(async () => { await vi.waitFor(() => expect(saved).toBeDefined()); });
  return { container, create, discard, submit, save, saved: () => saved, display, navigate: api.navigate, read: api.readNewSessionDraft };
}

it("keeps a queued restore through a project revision while invalidating the old submit and suppressing blank saves", async () => {
  const pending = Promise.withResolvers<void>();
  const form = await renderDraft(async () => {}, () => pending.promise);
  const text = "Cancel this deferred task";
  const original = { ...form.saved()!, text, editorDocument: plainTextToComposerDocument(text) };
  const restore = Array.from(form.container.querySelectorAll("button")).find(row => row.textContent === "composer.restoreQueuedInput")!;
  form.save.mockClear();
  await act(async () => restore.click());
  await form.display("project", 3n);
  expect.soft(editor.editable).toBe(false);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 480)); });
  expect.soft(form.save).not.toHaveBeenCalled();
  form.read.mockResolvedValue(original);
  await act(async () => pending.resolve());
  expect(form.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "newSession" });
  await form.display(undefined, 3n);
  expect(editor.document).toEqual(original.editorDocument);
  expect(editor.editable).toBe(true);
  expect(form.create).not.toHaveBeenCalled();
  expect(form.submit).not.toHaveBeenCalled();
});

it("does not navigate the replacement computer when the original queued restore settles", async () => {
  const pending = Promise.withResolvers<void>();
  const form = await renderDraft(async () => {}, () => pending.promise);
  const restore = Array.from(form.container.querySelectorAll("button")).find(row => row.textContent === "composer.restoreQueuedInput")!;
  await act(async () => restore.click());
  await form.display("project", 2n, "replacement");
  await act(async () => pending.resolve());
  expect(form.navigate).not.toHaveBeenCalled();
  expect(editor.editable).toBe(true);
  expect(form.submit).not.toHaveBeenCalled();
});

it("does not commit an older empty editor over a queued draft while restoration is still in flight", async () => {
  const pending = Promise.withResolvers<void>();
  const restore = vi.fn(async (_id: string) => pending.promise);
  const { container, save } = await renderDraft(async () => {}, restore);
  const restoreButton = Array.from(container.querySelectorAll("button")).find(row => row.textContent === "composer.restoreQueuedInput")!;
  save.mockClear();
  try {
    await act(async () => restoreButton.click());
    expect(restore).toHaveBeenCalledExactlyOnceWith("retained");
    await act(async () => roots.pop()!.unmount());
    expect(save).not.toHaveBeenCalled();
  } finally { await act(async () => pending.resolve()); }
});

it("prepares on real input, discards a cleared draft, and sends by adopting the next exact task", async () => {
  const { container, create, discard, submit, saved } = await renderDraft();
  expect(create).not.toHaveBeenCalled();
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument("Unsent first draft"), false, ranges => ranges));
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(saved()?.preparation?.sessionId).toBe("prepared-1"));
  expect(create.mock.calls[0]![0]).not.toHaveProperty("text");
  const originalDraft = saved()!.preparation!;
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument(""), false, ranges => ranges));
  await vi.waitFor(() => expect(discard).toHaveBeenCalledWith("prepared-1", originalDraft.draftId, expect.any(String)), { timeout: 2500 });
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument("Keep this exact first input"), false, ranges => ranges));
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(saved()?.preparation?.sessionId).toBe("prepared-2"));
  await act(async () => container.querySelector<HTMLButtonElement>("button.send-button")!.click());
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]![0]).toMatchObject({ reuseProvisionalSessionId: "prepared-2", provisionalDraftId: saved()!.preparation!.draftId });
  expect(create).toHaveBeenCalledTimes(2);
});

it("stages a grouped first input against the committed draft after a slow local save", async () => {
  const queue = vi.fn<NonNullable<AppController["queuedTaskCreations"]>["queue"]>(async () => undefined);
  const { container, saved, save } = await renderDraft(queue);
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument("Unsent prepared input"), false, ranges => ranges));
  await act(async () => { await vi.waitFor(() => expect(saved()?.preparation?.sessionId).toBe("prepared-1")); });

  const entered = Promise.withResolvers<NewSessionLocalDraft>();
  const release = Promise.withResolvers<void>();
  const persist = save.getMockImplementation()!;
  save.mockImplementationOnce(async draft => {
    entered.resolve(draft);
    await release.promise;
    await persist(draft);
  });
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument("Send the newer input through Work"), false, ranges => ranges));
  const inFlight = await entered.promise;

  try {
    const group = container.querySelector<HTMLSelectElement>('select[aria-label="modelGroups.title"]')!;
    await act(async () => {
      group.value = "group:work";
      group.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>("button.send-button")!.click());
    expect(queue).not.toHaveBeenCalled();
  } finally {
    await act(async () => release.resolve());
  }

  expect(queue).toHaveBeenCalledOnce();
  const [draft, form, lastSaved] = queue.mock.calls[0]!;
  expect(draft.taskModelGroup?.groupId).toBe("work");
  expect(form.text).toBe("Send the newer input through Work");
  expect(form.preparation?.sessionId).toBe("prepared-1");
  expect(lastSaved).toBe(inFlight);
});

it.each(["work", "auto-provider-smart"])("retires the exact prepared task before sending through %s and reuses a lost discard receipt", async groupId => {
  const { container, create, discard, submit, saved } = await renderDraft();
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument("Send this through the group"), false, ranges => ranges));
  await vi.waitFor(() => expect(saved()?.preparation?.sessionId).toBe("prepared-1"));
  const original = saved()!.preparation!;
  const group = container.querySelector<HTMLSelectElement>('select[aria-label="modelGroups.title"]')!;
  await act(async () => {
    group.value = "group:" + groupId;
    group.dispatchEvent(new Event("change", { bubbles: true }));
  });
  discard.mockRejectedValueOnce(new Error("Discard receipt unavailable"));
  const send = () => container.querySelector<HTMLButtonElement>("button.send-button")!.click();
  await act(async () => send());
  expect(discard).toHaveBeenCalledWith("prepared-1", original.draftId, expect.any(String));
  expect(submit).not.toHaveBeenCalled();
  expect(saved()?.preparation?.discardOperationId).toBe(discard.mock.calls[0]![2]);
  await act(async () => send());
  expect(discard).toHaveBeenCalledTimes(2);
  expect(discard.mock.calls[1]).toEqual(discard.mock.calls[0]);
  expect(create).toHaveBeenCalledOnce();
  expect(saved()?.preparation).toBeUndefined();
  expect(submit).toHaveBeenCalledOnce();
  const draft = submit.mock.calls[0]![0];
  expect(draft.taskModelGroup).toEqual({ groupId, expectedRevision: 7n, hasImages: false });
  expect(draft.reuseProvisionalSessionId).toBeUndefined();
});

it.each([
  { onDemand: false, preference: false }, { onDemand: true, preference: false },
  { onDemand: false, preference: true }, { onDemand: true, preference: true },
  { onDemand: false, preference: true, live: true }
])("precreates the chosen worktree and adopts it on send (project on-demand $onDemand, preference $preference, live $live)", async ({ onDemand, preference, live }) => {
  const preferred = "refs/heads/topic", main = "refs/heads/main";
  const revision = "a".repeat(64);
  const sourceRef = preference && !onDemand && !live ? preferred : main;
  const projectBinding = "d".repeat(64);
  let publish!: () => void, changeAgain!: () => void;
  const watchTargetWorktreePreferences = vi.fn(async function* () {
    if (!live) return;
    await new Promise<void>(resolve => { publish = resolve; });
    yield { sourcePreference: { revision: "b".repeat(64), projectBinding, sequence: 2n, sourceRef: main } };
    await new Promise<void>(resolve => { changeAgain = resolve; });
    yield { sourcePreference: { revision: "c".repeat(64), projectBinding, sequence: 3n, sourceRef: preferred },
      checkoutDefault: { mode: "main" as const, sequence: 2n, revision: "d".repeat(64), projectBinding, atRepositoryRoot: true } };
  });
  const setTargetWorktreeSourcePreference = vi.fn(async () => ({ revision: "b".repeat(64), projectBinding, sequence: 2n, sourceRef: main }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const base = emptySnapshot();
  const snapshot: AppSnapshot = {
    ...base,
    settings: { ...base.settings, taskModelGroupsAvailable: false },
    generation: 1n,
    backends: [{
      id: "native",
      name: "Native",
      version: "1",
      health: "healthy",
      instanceGeneration: 1,
      capabilities: new Map([
        ...["input.text", "model.switch", "session.prewarm"].map(name => [name, { name, supported: true, options: [] as string[] }] as const),
        ["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }]
      ])
    }],
    targets: [
      { id: "project", revision: 2n, backendId: "native", name: "Project", workspaceId: "workspace", workspaceName: "Project", trusted: true, pinned: false, archived: false }
    ],
    workspaces: [
      { id: "workspace", targetId: "project", name: "Project", kind: "userProject", serverPath: "D:/project", trusted: true, dirty: false, entries: [] }
    ],
    models: [{
      backendId: "native",
      providerId: "account",
      providerName: "Account",
      modelId: "model",
      name: "Model",
      available: true,
      supportsImages: false,
      supportsFast: false,
      efforts: [],
      inputModalities: ["text"],
      outputModalities: ["text"],
      contextWindow: 1000,
      maximumOutputTokens: 100,
      inputCostMicrosPerMillion: 0,
      outputCostMicrosPerMillion: 0,
      currencyCode: "USD"
    }]
  };
  let saved: NewSessionLocalDraft | undefined;
  let creations = 0;
  const create = vi.fn(async (_draft: NewSessionDraft) => ({ sessionId: `prepared-wt-${++creations}`, generation: 1n }));
  const discard = vi.fn(async (_sessionId: string, _draftId: string, _operationId: string) => undefined);
  const submit = vi.fn(async (_draft: DelayedNewSessionDraft, _input: unknown, owner: NewSessionSubmissionOwner) => {
    await owner.queueFirstInput?.({ signal: owner.signal, created: () => undefined, accepted: () => undefined });
  });
  const activeProfile = { id: "connection", serverId: "node", deviceId: "device", name: "Node", origin: "https://node.example" };
  const api = {
    state: {
      activeProfile,
      snapshot,
      connectionGeneration: 1,
      navigationRevision: 1,
      connectionState: "connected",
      route: { kind: "newSession" },
      preferences: { locale: "en",
        ...(onDemand && { worktreeModeByProject: { [worktreePreferenceKey(extensionSettingsProfileKey(activeProfile), "D:/project")]: "on-demand" } }) }
    },
    setProjectWorktreeEnabled: vi.fn(),
    watchTargetWorktreePreferences, setTargetWorktreeSourcePreference,
    readNewSessionDraft: vi.fn(async () => undefined),
    saveNewSessionDraft: vi.fn(async (draft: NewSessionLocalDraft) => { saved = draft; }),
    prepareTargetWorkspace: vi.fn(async () => undefined),
    probeTargetWorktree: vi.fn(async () => ({
      targetId: "project",
      eligibility: "eligible" as const,
      canRefreshRemote: false,
      checkoutDefault: { mode: "immediate" as const, sequence: 1n, revision, projectBinding, atRepositoryRoot: true },
      ...(onDemand && { onDemandAvailable: true as const }),
      ...(preference && { sourcePreference: { revision, projectBinding, sequence: 1n, sourceRef: preferred } }),
      repositoryRoot: "D:/project",
      currentBranch: "main"
    })),
    listTargetWorktreeSources: vi.fn(async () => [
      { ref: main, name: "main", remote: false, commit: "a".repeat(40), current: true },
      { ref: preferred, name: "topic", remote: false, commit: "b".repeat(40), current: false }
    ]),
    listTargetLinkedWorktrees: vi.fn(async () => []),
    refreshProviderModels: vi.fn(async () => undefined),
    createSession: create,
    readSessionPreparation: vi.fn(async () => ({ state: "pending" as const })),
    prewarmSession: vi.fn(async () => undefined),
    discardProvisionalSession: discard
  } as unknown as AppController;

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(
    <NewSessionPage
      controller={api}
      snapshot={snapshot}
      initialTargetId="project"
      navigationOpen
      t={key => key}
      onOpenNavigation={() => undefined}
      onClose={() => undefined}
      onSubmit={submit}
    />
  ));
  await vi.waitFor(() => expect(saved).toBeDefined());

  if (preference) {
    await vi.waitFor(() => expect(saved?.worktree?.sourceRef).toBe(preferred));
    expect(setTargetWorktreeSourcePreference).not.toHaveBeenCalled();
    if (live) {
      expect(watchTargetWorktreePreferences).toHaveBeenCalledOnce();
      await act(async () => publish());
      await vi.waitFor(() => expect(saved?.worktree?.sourceRef).toBe(main));
    }
    if (onDemand) {
      const selector = container.querySelector<HTMLOptionElement>('option[value="refs/heads/main"]')!.closest("select")!;
      await act(async () => { selector.value = main; selector.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(setTargetWorktreeSourcePreference).toHaveBeenCalledExactlyOnceWith("project", revision, main, expect.any(AbortSignal));
      await vi.waitFor(() => expect(saved?.worktree?.sourceRef).toBe(main));
    }
  }

  // Typing with worktree enabled prepares a provisional session carrying worktree configuration.
  await act(async () => editor.onDocumentChange(plainTextToComposerDocument("Worktree draft input"), false, ranges => ranges));
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0]![0]).toMatchObject({
    targetId: "project",
    worktree: { sourceRef, refreshRemote: false, ...(onDemand && { onDemand: true }) }
  });
  await vi.waitFor(() => expect(saved?.preparation?.sessionId).toBe("prepared-wt-1"));
  expect(saved?.worktree?.onDemand).toBe(onDemand ? true : undefined);
  const wtPrep = saved!.preparation!;
  if (live) {
    await act(async () => changeAgain());
    expect(container.textContent).toContain("worktreeBar.useSavedBranch");
    expect(saved?.worktree?.sourceRef).toBe(main);
    expect(setTargetWorktreeSourcePreference).not.toHaveBeenCalled();
  }

  // Sending adopts the precreated worktree session without creating a second session.
  await act(async () => container.querySelector<HTMLButtonElement>("button.send-button")!.click());
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]![0]).toMatchObject({
    reuseProvisionalSessionId: "prepared-wt-1",
    provisionalDraftId: wtPrep.draftId,
    worktree: { sourceRef, refreshRemote: false, ...(onDemand && { onDemand: true }) }
  });
  expect(create).toHaveBeenCalledOnce();
});
