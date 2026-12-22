// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { plainTextToComposerDocument } from "../composer-quote-document.js";
import { emptySnapshot, type AppSnapshot, type ModelView, type NewSessionLocalDraft } from "../model.js";
import { readAppDefaultModelPreference, setAppDefaultModelPreference } from "../app-default-model-preferences.js";
import { setModelConfiguration, setModelVisible, resetModelPickerPreferencesForTests } from "../model-picker-preferences.js";
import { NewSessionPage } from "./NewSessionPage.js";

type EditorProps = ComponentProps<typeof import("./ComposerRichTextEditor.js").ComposerRichTextEditor>;
vi.mock("./ComposerRichTextEditor.js", () => ({ ComposerRichTextEditor: forwardRef(function Editor(props: EditorProps, ref) {
  useImperativeHandle(ref, () => ({ focus: vi.fn(), focusFromBlankSurface: vi.fn(), insertRouteReference: vi.fn(), routeReferenceDrop: vi.fn(), insertText: vi.fn(), editPastedText: vi.fn() }));
  return <button type="button" data-testid="write-input" onClick={() => props.onDocumentChange(
    plainTextToComposerDocument("Use the current project model"), false, ranges => ranges
  )}>Write input</button>;
}) }));
vi.mock("./HomeUsageDashboard.js", () => ({ HomeUsageDashboard: () => null }));
const roots: Root[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); window.localStorage.clear(); resetModelPickerPreferencesForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("does not replace a newly selected project when an older model source project finishes creating", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); window.localStorage.clear();
  const snapshot: AppSnapshot = { ...emptySnapshot(), backends: ["primary", "source"].map(id => ({ id, name: id, version: "1", health: "healthy", instanceGeneration: 1,
    capabilities: new Map([...["input.text", "model.switch", "model.effort"].map(name => [name, { name, supported: true, options: [] as string[] }] as const),
      ["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }]]) })),
    targets: ["first", "other"].map(id => ({ id: `target-${id}`, backendId: "primary", name: id, workspaceId: `workspace-${id}`, workspaceName: id, revision: 1n, trusted: true, pinned: false, archived: false })),
    workspaces: ["first", "other"].map(id => ({ id: `workspace-${id}`, targetId: `target-${id}`, name: id, kind: "userProject", serverPath: `D:\\${id}`, trusted: true, dirty: false, entries: [] })),
    models: [model("primary", "first"), model("source", "source")] };
  let finish!: (id: string) => void;
  const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
  const controller = { state: { activeProfile: { id: "connection", serverId: "node", origin: "http://127.0.0.1", deviceId: "device" }, snapshot, route: { kind: "newSession" },
    connectionGeneration: 1, navigationRevision: 1, connectionState: "connected", preferences: { locale: "en", newSessionWorktreeEnabled: false } },
    readNewSessionDraft: vi.fn(async () => undefined), saveNewSessionDraft: save, prepareTargetWorkspace: vi.fn(async () => undefined), probeTargetWorktree: vi.fn(async () => ({ eligibility: "unavailable" })),
    listTargetWorktreeSources: vi.fn(async () => []), refreshProviderModels: vi.fn(async () => undefined), setNewSessionWorktreeEnabled: vi.fn(async () => undefined),
    createTarget: vi.fn(() => new Promise<string>(resolve => { finish = resolve; })) } as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")), root = createRoot(container); roots.push(root);
  const render = (targetId: string) => <NewSessionPage controller={controller} snapshot={snapshot} initialTargetId={targetId} navigationOpen t={key => key}
    onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={vi.fn()} />;
  await act(async () => root.render(render("target-first")));
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  await act(async () => container.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const row = [...document.querySelectorAll<HTMLElement>(".model-picker__row")].find(element => element.textContent?.includes("Model source"))!;
  expect(row).toBeDefined(); await act(async () => row.click()); expect(controller.createTarget).toHaveBeenCalledOnce();
  await act(async () => root.render(render("target-other")));
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { kind: "target", targetId: "target-other" } })));
  await act(async () => finish("late-source-target"));
  expect(readAppDefaultModelPreference("node").current?.backendId).toBe("primary");
  expect(save).not.toHaveBeenLastCalledWith(expect.objectContaining({ selection: { kind: "target", targetId: "late-source-target" } }));
});

it.each([
  ["fresh", "codex", "openai", "chatgpt/gpt-6.3-astra"],
  ["hidden", "codex", "openai", "gpt-6.2-astra"],
  ["fallback", "codex", "openai", "gpt-6.2-sol"],
  ["expired", "claude-code", "claude-code", "claude-opus-5-5"],
  ["proxy", "claude-code", "claude-code", "claude-opus-5-5"],
  ["remembered", "other", "provider", "first"]
] as const)("seeds a new dialogue only from eligible subscriptions and respects the Home selection (%s)", async (scenario, backendId, providerId, modelId) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const native = (backendId: string, id: string): AppSnapshot["providers"][number] => ({
    backendId, id, name: id, kind: "subscription", compatibility: backendId === "codex" ? "openaiResponses" : "anthropic",
    authenticationState: "authenticated", endpoint: "", ownerManaged: false, supportsLogin: false, loginMethods: [],
    supportsLogout: false, supportsRefresh: false, credentialSurfaces: [], capabilities: new Set()
  });
  const snapshot: AppSnapshot = {
    ...emptySnapshot(),
    backends: ["other", "claude-code", "codex"].map(id => ({
      id, name: id, version: "1", health: "healthy", instanceGeneration: 1,
      capabilities: new Map(["input.text", "model.switch", "model.effort"].map(name => [name, { name, supported: true, options: [] }]))
    })),
    providers: [native("claude-code", "claude-code"), { ...native("codex", "openai"),
      authenticationState: scenario === "expired" ? "expired" : "authenticated", ownerManaged: scenario === "proxy" }],
    models: [model("other", "first"),
      ...["older", "claude-opus-5-5"].map(id => ({ ...model("claude-code", id), providerId: "claude-code" })),
      ...["older", "gpt-6.2-sol", "gpt-6.2-astra", "chatgpt/gpt-6.3-astra"].map(id => ({
        ...model("codex", id), providerId: "openai", metadata: { defaultEffort: "high" },
        routingEnabled: scenario !== "fallback" || !id.endsWith("-astra")
      }))]
  };
  if (scenario === "hidden") setModelVisible("node", "codex", "openai", "chatgpt/gpt-6.3-astra", false);
  if (scenario === "remembered") setAppDefaultModelPreference("node", {
    backendId: "other", providerId: "provider", modelId: "first", effort: "low", fastMode: false
  });
  const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
  const controller = { state: { activeProfile: { id: "connection", serverId: "node", origin: "http://127.0.0.1", deviceId: "device" },
    snapshot, route: { kind: "newSession" }, navigationRevision: 1, connectionState: "connected",
    preferences: { locale: "en", newSessionWorktreeEnabled: false } },
    readNewSessionDraft: vi.fn(async () => undefined), saveNewSessionDraft: save,
    listTargetWorktreeSources: vi.fn(async () => []), refreshProviderModels: vi.fn(async () => undefined)
  } as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<NewSessionPage controller={controller} snapshot={snapshot} navigationOpen
    t={key => key} onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={vi.fn()} />));
  const effort = backendId === "codex" ? "high" : "low";
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
    selection: { kind: "dialogue", backendId }, providerId, modelId, effort
  })));
  expect(readAppDefaultModelPreference("node").current).toMatchObject({ backendId, providerId, modelId, effort });
});

it("initializes a future task from exact model effort preferences only when no explicit default exists", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); window.localStorage.clear(); resetModelPickerPreferencesForTests();
  setModelConfiguration("node", "primary", "provider", "first", { effort: "high" });
  const snapshot: AppSnapshot = { ...emptySnapshot(), backends: [{ id: "primary", name: "Primary", version: "1", health: "healthy", instanceGeneration: 1, capabilities: new Map([...["input.text", "model.switch", "model.effort"].map(name => [name, { name, supported: true, options: [] as string[] }] as const), ["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }]]) }], targets: [{ id: "target", backendId: "primary", name: "Target", workspaceId: "workspace", workspaceName: "Workspace", revision: 1n, trusted: true, pinned: false, archived: false }], models: [{ ...model("primary", "first"), metadata: { defaultEffort: "low" } }] };
  const save = vi.fn(async () => undefined);
  const controller = { state: { activeProfile: { id: "connection", serverId: "node", origin: "http://127.0.0.1", deviceId: "device" }, snapshot, route: { kind: "newSession" }, navigationRevision: 1, connectionState: "connected", preferences: { locale: "en", newSessionWorktreeEnabled: false } }, readNewSessionDraft: vi.fn(async () => undefined), saveNewSessionDraft: save, prepareTargetWorkspace: vi.fn(async () => undefined), probeTargetWorktree: vi.fn(async () => ({ eligibility: "unavailable" })), listTargetWorktreeSources: vi.fn(async () => []), refreshProviderModels: vi.fn(async () => undefined), setNewSessionWorktreeEnabled: vi.fn(async () => undefined) } as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")); const root = createRoot(container); roots.push(root);
  await act(async () => root.render(<NewSessionPage controller={controller} snapshot={snapshot} navigationOpen t={key => key} onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={vi.fn()} />));
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: "first", effort: "high" })));
  expect(readAppDefaultModelPreference("node").current).toMatchObject({ modelId: "first", effort: "high" });
});

it("uses the current Backend default for a new task when its remembered model has been disabled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const empty = emptySnapshot(), first = model("primary", "first"), second = model("primary", "second");
  const backendSettings = { backendId: "primary", enabled: true, permissionMode: "ask" as const, planMode: false };
  const original: AppSnapshot = {
    ...empty,
    backends: [{ id: "primary", name: "Primary", version: "1", health: "healthy", instanceGeneration: 1, capabilities: new Map(
      ["input.text", "model.switch", "model.effort"].map(name => [name, { name, supported: true, options: [] }])) }],
    targets: [{ id: "target", backendId: "primary", name: "Target", workspaceId: "workspace", workspaceName: "Workspace", revision: 1n, trusted: true, pinned: false, archived: false }],
    workspaces: [{ id: "workspace", targetId: "target", name: "Workspace", kind: "userProject", serverPath: "/fixture", trusted: true, dirty: false, revision: "workspace-1", entries: [] }],
    models: [first, second],
    settings: { ...empty.settings, backendSettings: [{ ...backendSettings, model: { providerId: first.providerId, modelId: first.modelId, effort: "low", fastMode: false } }] }
  };
  const updated: AppSnapshot = { ...original, models: [{ ...first, routingEnabled: false }, second], settings: { ...original.settings,
    backendSettings: [{ ...backendSettings, model: { providerId: second.providerId, modelId: second.modelId, effort: "high", fastMode: false },
      modelAccess: { disabledProviderIds: [], disabledModels: [{ providerId: first.providerId, modelId: first.modelId }] } }] } };
  const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined), onSubmit = vi.fn(async () => undefined);
  const mount = async (snapshot: AppSnapshot, draft?: NewSessionLocalDraft) => {
    const controller = { state: { activeProfile: { id: "connection", serverId: "node", origin: "http://127.0.0.1", deviceId: "device" }, snapshot,
      route: { kind: "newSession" }, connectionGeneration: 1, navigationRevision: 1, connectionState: "connected", preferences: { locale: "en", newSessionWorktreeEnabled: false } },
    readNewSessionDraft: vi.fn(async () => draft), saveNewSessionDraft: save, prepareTargetWorkspace: vi.fn(async () => undefined),
    probeTargetWorktree: vi.fn(async () => ({ eligibility: "unavailable" })), listTargetWorktreeSources: vi.fn(async () => []),
    refreshProviderModels: vi.fn(async () => undefined) } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container); roots.push(root);
    await act(async () => root.render(<NewSessionPage controller={controller} snapshot={snapshot} initialTargetId="target" navigationOpen
      t={key => key} onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={onSubmit} />));
    return { container, close: async () => { await act(async () => root.unmount()); roots.splice(roots.indexOf(root), 1); container.remove(); } };
  };
  const send = async (container: HTMLElement) => {
    const write = container.querySelector<HTMLButtonElement>('[data-testid="write-input"]')!;
    await act(async () => write.click());
    const submit = container.querySelector<HTMLButtonElement>("button.send-button")!;
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    await act(async () => submit.click());
  };

  const firstTask = await mount(original);
  await vi.waitFor(() => expect(readAppDefaultModelPreference("node").current).toMatchObject({ modelId: first.modelId, effort: "low" }));
  await send(firstTask.container);
  expect(onSubmit).toHaveBeenNthCalledWith(1, expect.objectContaining({ selection: { kind: "target", targetId: "target" },
    providerId: first.providerId, modelId: first.modelId, effort: "low" }),
    expect.objectContaining({ text: "Use the current project model" }), expect.anything());
  await firstTask.close();

  const nextTask = await mount(updated);
  await vi.waitFor(() => expect(nextTask.container.querySelector(".model-picker-trigger")?.textContent).toContain(second.name));
  expect(readAppDefaultModelPreference("node").current?.modelId).toBe(first.modelId);
  await send(nextTask.container);
  expect(onSubmit).toHaveBeenNthCalledWith(2, expect.objectContaining({ selection: { kind: "target", targetId: "target" },
    providerId: second.providerId, modelId: second.modelId, effort: "high" }),
    expect.objectContaining({ text: "Use the current project model" }), expect.anything());
  await nextTask.close();

  save.mockClear();
  const restored = await mount(updated, { selection: { kind: "target", targetId: "target" }, nativeStart: { kind: "fresh" },
    providerId: first.providerId, modelId: first.modelId, fastMode: false, permissionMode: "ask", planMode: false,
    text: "My existing draft", editorDocument: plainTextToComposerDocument("My existing draft"), mentions: [], inlineMentionRanges: [], attachments: [] });
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ text: "My existing draft", modelId: first.modelId })));
  expect(restored.container.querySelector<HTMLButtonElement>("button.send-button")?.disabled).toBe(true);
  expect(onSubmit).toHaveBeenCalledTimes(2);
});

it("uses the actual New Task picker preference for future tasks and preserves the current draft's other axes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); window.localStorage.clear();
  const snapshot: AppSnapshot = { ...emptySnapshot(), backends: ["primary", "secondary"].map(id => ({ id, name: id, version: "1", health: "healthy", instanceGeneration: 1,
    capabilities: new Map([...["input.text", "model.switch", "model.effort", "model.fast_mode", "plan_mode"].map(name => [name, { name, supported: true, options: [] as string[] }] as const),
      ["permission.modes", { name: "permission.modes", supported: true, options: ["ask", "auto"] }]
    ]) })),
    targets: ["primary", "secondary"].map(id => ({ id: `target-${id}`, backendId: id, name: id, workspaceId: `workspace-${id}`, workspaceName: id, revision: 1n, trusted: true, pinned: false, archived: false })),
    models: [model("primary", "first"), model("primary", "second"), model("secondary", "first")] };
  const draft: NewSessionLocalDraft = { selection: { kind: "target", targetId: "target-primary" }, nativeStart: { kind: "fresh" }, providerId: "provider", modelId: "first", effort: "low",
    fastMode: false, permissionMode: "auto", planMode: false, text: "Keep my input", editorDocument: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Keep my input" }] }] }, mentions: [], inlineMentionRanges: [], attachments: [] };
  const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined), onSubmit = vi.fn(async () => undefined);
  const makeController = (saved?: NewSessionLocalDraft) => ({ state: { activeProfile: { id: "connection", serverId: "node", origin: "http://127.0.0.1", deviceId: "device" }, snapshot, route: { kind: "newSession" }, navigationRevision: 1, connectionState: "connected", preferences: { locale: "en", newSessionWorktreeEnabled: false } },
    readNewSessionDraft: vi.fn(async () => saved), saveNewSessionDraft: save, prepareTargetWorkspace: vi.fn(async () => undefined), probeTargetWorktree: vi.fn(async () => ({ eligibility: "unavailable" })),
    listTargetWorktreeSources: vi.fn(async () => []), refreshProviderModels: vi.fn(async () => undefined), setNewSessionWorktreeEnabled: vi.fn(async () => undefined)
  } as unknown as AppController);
  const mount = async (controller: AppController) => {
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container); roots.push(root);
    await act(async () => root.render(<NewSessionPage controller={controller} snapshot={snapshot} navigationOpen t={key => key} onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={onSubmit} />));
    return { root, container };
  };
  const first = await mount(makeController(draft));
  await vi.waitFor(() => expect(first.container.querySelector(".model-picker-trigger")).not.toBeNull());
  await act(async () => first.container.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const row = [...document.querySelectorAll<HTMLButtonElement>(".model-picker__row")].find(element => element.textContent?.includes("Model second"))!;
  expect(row).toBeDefined(); await act(async () => row.click());
  expect(readAppDefaultModelPreference("node").current).toMatchObject({ backendId: "primary", modelId: "second", effort: "low", fastMode: false });
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Keep my input", modelId: "second", permissionMode: "auto", planMode: false })));
  await act(async () => { setAppDefaultModelPreference("node", { backendId: "primary", providerId: "provider", modelId: "first", effort: "high", fastMode: true }); });
  expect(first.container.querySelector(".model-picker-trigger")?.textContent).toContain("Model first");
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Keep my input", effort: "high", fastMode: true, permissionMode: "auto" })));
  await act(async () => { setAppDefaultModelPreference("node", { backendId: "secondary", providerId: "provider", modelId: "first", effort: "high", fastMode: false }); });
  await act(async () => first.root.unmount()); roots.splice(roots.indexOf(first.root), 1); first.container.remove(); save.mockClear();
  const fresh = await mount(makeController());
  await vi.waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { kind: "target", targetId: "target-secondary" }, modelId: "first", effort: "high", fastMode: false })));
  expect(fresh.container.querySelector(".new-task-composer__meta")?.textContent).toContain("secondary");
});
it("reads the controlled computer's default on first cross-machine New Task, respects draft overrides, writes back switches, and fences revocation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); window.localStorage.clear();
  const computerADefault = { backendId: "primary", providerId: "provider", modelId: "first", effort: "low", fastMode: false as const };
  const computerBDefault = { backendId: "secondary", providerId: "provider", modelId: "second", effort: "high", fastMode: true as const };
  setAppDefaultModelPreference("computer-a", computerADefault);
  // Computer A has NEVER cached any preference for computer-b.
  expect(readAppDefaultModelPreference("computer-b").current).toBeUndefined();

  const snapshot: AppSnapshot = {
    ...emptySnapshot(),
    backends: ["primary", "secondary"].map(id => ({
      id, name: id, version: "1", health: "healthy", instanceGeneration: 1,
      capabilities: new Map([
        ...["input.text", "model.switch", "model.effort", "model.fast_mode", "plan_mode"].map(name => [name, { name, supported: true, options: [] as string[] }] as const),
        ["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }]
      ])
    })),
    targets: ["primary", "secondary"].map(id => ({ id: `target-${id}`, backendId: id, name: id, workspaceId: `workspace-${id}`, workspaceName: id, revision: 1n, trusted: true, pinned: false, archived: false })),
    workspaces: ["primary", "secondary"].map(id => ({ id: `workspace-${id}`, targetId: `target-${id}`, name: id, kind: "userProject", serverPath: `D:\\${id}`, trusted: true, dirty: false, entries: [] })),
    models: [model("primary", "first"), model("secondary", "alt"), model("secondary", "second")]
  };

  let remoteCurrent = computerBDefault;
  let revoked = false;
  const getAppDefaultModel = vi.fn(async () => {
    if (revoked) throw new Error("Connection revoked");
    return { current: remoteCurrent, hasLiveOwner: true };
  });
  const requestAppDefaultModel = vi.fn(async (input: { readonly requested: typeof computerBDefault }) => {
    if (revoked) throw new Error("Connection revoked");
    remoteCurrent = input.requested;
    return remoteCurrent;
  });

  const makeRemoteController = (saved?: NewSessionLocalDraft) => {
    const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
    const controller = {
      state: {
        activeProfile: { id: "profile-b", serverId: "computer-b", origin: "http://127.0.0.1:2", deviceId: "dev-a" },
        snapshot, route: { kind: "newSession" }, connectionGeneration: 2, navigationRevision: 1, connectionState: "connected",
        preferences: { locale: "en", newSessionWorktreeEnabled: false }
      },
      appDefaultModelUi: {
        watchAppDefaultModel: vi.fn(), syncAppDefaultModel: vi.fn(), claimAppDefaultModel: vi.fn(),
        getAppDefaultModel, requestAppDefaultModel
      },
      readNewSessionDraft: vi.fn(async () => saved), saveNewSessionDraft: save,
      prepareTargetWorkspace: vi.fn(async () => undefined), probeTargetWorktree: vi.fn(async () => ({ eligibility: "unavailable" })),
      listTargetWorktreeSources: vi.fn(async () => []), refreshProviderModels: vi.fn(async () => undefined),
      setNewSessionWorktreeEnabled: vi.fn(async () => undefined),
      createTarget: vi.fn(async (_workspaceId: string, backendId: string) => `target-${backendId}`)
    } as unknown as AppController;
    return { controller, save };
  };

  // 1. First cross-machine New Task actively reads Computer B's default (secondary / second / high / fast).
  const first = makeRemoteController();
  const c1 = document.body.appendChild(document.createElement("div")), r1 = createRoot(c1); roots.push(r1);
  await act(async () => r1.render(<NewSessionPage controller={first.controller} snapshot={snapshot} navigationOpen t={key => key} onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={vi.fn()} />));
  await vi.waitFor(() => expect(first.save).toHaveBeenLastCalledWith(expect.objectContaining({
    selection: { kind: "target", targetId: "target-secondary" }, modelId: "second", effort: "high", fastMode: true
  })));
  expect(getAppDefaultModel).toHaveBeenCalledTimes(1);
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(computerADefault);

  // 2. Explicit model switch on Computer B writes back to Computer B via requestAppDefaultModel without touching Computer A.
  await act(async () => c1.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const secondaryAltRow = [...document.querySelectorAll<HTMLButtonElement>(".model-picker__row")].find(element => element.textContent?.includes("Model alt"))!;
  expect(secondaryAltRow).toBeDefined();
  await act(async () => secondaryAltRow.click());
  await vi.waitFor(() => expect(requestAppDefaultModel).toHaveBeenCalledTimes(1));
  expect(remoteCurrent.modelId).toBe("alt");
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(computerADefault);
  await act(async () => r1.unmount()); roots.splice(roots.indexOf(r1), 1); c1.remove();

  // 3. Saved draft overrides Computer B's remote default without mutating Computer B's or Computer A's defaults.
  remoteCurrent = computerBDefault;
  requestAppDefaultModel.mockClear();
  const draft: NewSessionLocalDraft = {
    selection: { kind: "target", targetId: "target-primary" }, nativeStart: { kind: "fresh" },
    providerId: "provider", modelId: "first", effort: "low", fastMode: false, permissionMode: "ask", planMode: false,
    text: "Keep my remote draft", editorDocument: plainTextToComposerDocument("Keep my remote draft"),
    mentions: [], inlineMentionRanges: [], attachments: []
  };
  const second = makeRemoteController(draft);
  const c2 = document.body.appendChild(document.createElement("div")), r2 = createRoot(c2); roots.push(r2);
  await act(async () => r2.render(<NewSessionPage controller={second.controller} snapshot={snapshot} navigationOpen t={key => key} onOpenNavigation={() => undefined} onClose={() => undefined} onSubmit={vi.fn()} />));
  await vi.waitFor(() => expect(second.save).toHaveBeenLastCalledWith(expect.objectContaining({
    selection: { kind: "target", targetId: "target-primary" }, modelId: "first", text: "Keep my remote draft"
  })));
  expect(requestAppDefaultModel).not.toHaveBeenCalled();
  expect(remoteCurrent).toEqual(computerBDefault);
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(computerADefault);

  // 4. Revocation during model switch leaves Computer B's and Computer A's defaults unchanged.
  revoked = true;
  await act(async () => c2.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  const secondRow = [...document.querySelectorAll<HTMLButtonElement>(".model-picker__row")].find(element => element.textContent?.includes("Model second"))!;
  expect(secondRow).toBeDefined();
  await act(async () => secondRow.click());
  await vi.waitFor(() => expect(requestAppDefaultModel).toHaveBeenCalledTimes(1));
  expect(remoteCurrent).toEqual(computerBDefault);
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(computerADefault);
});
function model(backendId: string, modelId: string): ModelView {
  return { backendId, providerId: "provider", providerName: "Provider", modelId, name: `Model ${modelId}`, available: true, supportsImages: false, inputModalities: ["text"], outputModalities: ["text"],
    supportsFast: true, efforts: ["low", "high"], contextWindow: 128_000, maximumOutputTokens: 8_000, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD" };
}
