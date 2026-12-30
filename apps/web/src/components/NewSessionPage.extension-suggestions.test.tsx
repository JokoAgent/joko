// @vitest-environment jsdom
import { act, forwardRef, StrictMode, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerDocumentPlainText, plainTextToComposerDocument } from "../composer-quote-document.js";
import type { AppController, ControllerState } from "../controller.js";
import { emptySnapshot, type AppSnapshot, type ComposerDraft, type ExtensionCatalogEntryView, type NewSessionLocalDraft, type PendingExtensionSuggestionView } from "../model.js";
import { newSessionSuggestionContext } from "../new-session-suggestion-context.js";
import { serializeExtensionSuggestionOwner } from "../extension-suggestion-handoff.js";
import { useNewSessionExtensionSuggestions } from "./use-new-session-extension-suggestions.js";
import { NewSessionPage } from "./NewSessionPage.js";
import type { DelayedNewSessionDraft, NewSessionSubmissionOwner } from "../new-session-flow.js";

vi.mock("./ComposerRichTextEditor.js", () => ({
  ComposerRichTextEditor: forwardRef(function Editor(props: {
    readonly document: Parameters<typeof composerDocumentPlainText>[0];
    readonly onDocumentChange: (doc: ReturnType<typeof plainTextToComposerDocument>) => void;
  }, ref) {
    useImperativeHandle(ref, () => ({ focus: vi.fn(), focusFromBlankSurface: vi.fn(), routeReferenceDrop: vi.fn(), insertRouteReference: vi.fn(), editPastedText: vi.fn() }));
    return <><div data-testid="draft-editor">{composerDocumentPlainText(props.document)}</div>
      <button onClick={() => props.onDocumentChange(plainTextToComposerDocument("/sort-docs Just the reports."))}>Edit arguments</button>
      <button onClick={() => props.onDocumentChange(plainTextToComposerDocument("Different message"))}>Rewrite</button></>;
  })
}));
vi.mock("./ModelPicker.js", () => ({ ModelPicker: () => null }));
vi.mock("./HomeUsageDashboard.js", () => ({ HomeUsageDashboard: () => null }));
vi.mock("./ComposerPastedTextDialog.js", () => ({ ComposerPastedTextDialog: () => null }));

const roots: Root[] = [];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("URL", class extends URL { static override createObjectURL(): string { return "blob:preview"; } static override revokeObjectURL(): void {} });
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it.each([true, false])("promotes the newest unused installation across opening a new page and consumes it on its own platform, desktop=%s", async desktop => {
  if (desktop) vi.stubGlobal("jokoDesktop", { capabilities: [] });
  const first = { id: "first", installed: true, addedAt: 10, pendingRecommendation: true };
  const second = { id: "second", installed: true, addedAt: 20, pendingRecommendation: true };
  const consumed = { id: "used", installed: true, addedAt: 30, packageUpdatedAt: 50 };
  const available = { id: "available", installed: false, pendingRecommendation: true, addedAt: 40 };
  let extensions = [first, second, consumed, available];
  const usedInstallations: Record<string, number> = {};
  const controller = {
    readExtensionSuggestionHistory: async () => ({ recentIds: [], usedInstallations }),
    listExtensions: async () => ({ extensions })
  } as unknown as AppController;
  let priority: string | null | undefined;
  function Probe() {
    priority = useNewSessionExtensionSuggestions(controller, "current").hints.newlyInstalledId;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const open = async (id: number) => act(async () => root.render(<Probe key={id} />));
  await open(1);
  expect(priority).toBe("second");
  if (desktop) second.pendingRecommendation = false;
  else usedInstallations.second = 20;
  await open(2);
  expect(priority).toBe("first");
  extensions = [second, available, consumed];
  await open(3);
  expect(priority).toBeUndefined();
  extensions = [first, { ...second, pendingRecommendation: true, addedAt: 60 }];
  await open(4);
  expect(priority).toBe("second");
});

it.each([true, false])("reads recent suggestions from only the current platform, desktop=%s", async desktop => {
  if (desktop) vi.stubGlobal("jokoDesktop", { capabilities: [] });
  const readExtensionSuggestionHistory = vi.fn(async () => ({ recentIds: ["browser"], usedInstallations: {} }));
  const controller = {
    readExtensionSuggestionHistory,
    listExtensions: async () => ({ extensions: [{ id: "unused" }, { id: "second", recentIndex: 1 }, { id: "first", recentIndex: 0 }] })
  } as unknown as AppController;
  let ids: readonly string[] | undefined;
  function Probe() {
    ids = useNewSessionExtensionSuggestions(controller, "current").hints.recentIds;
    return null;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  await act(async () => root.render(<Probe />));
  expect(ids).toEqual(desktop ? ["first", "second"] : ["browser"]);
  expect(readExtensionSuggestionHistory).toHaveBeenCalledTimes(desktop ? 0 : 1);
});

it.each([
  { kind: "ssh", hostTargetId: "host", hostId: "server", workspaceRoot: "/remote" },
  { kind: "device_peer", controllerDeviceId: "local", targetDeviceId: "peer", workspaceRoot: "/peer" }
] as const)("retires local recommendations and bound commands for a $kind project but keeps built-ins", async remote => {
  const view = await mount({ command: true });
  await act(async () => button("Sort my documents").click());
  expect(editor()).toContain("/sort-docs");
  const reads = view.listExtensions.mock.calls.length;
  await view.changeLocation(remote);
  expect(view.listExtensions).toHaveBeenCalledTimes(reads);
  expect(view.host.querySelectorAll("button[data-home-extension-id]")).toHaveLength(0);
  expect(view.host.querySelectorAll("button[data-home-suggestion-id]")).toHaveLength(4);
  await view.send();
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(view.host.textContent).toContain("extensions.recommendationExpired");
  await act(async () => view.host.querySelector<HTMLButtonElement>("button[data-home-suggestion-id]")!.click());
  expect(editor()).toContain("newTask.homeSuggestions");
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledOnce();
  vi.spyOn(Math, "random").mockReturnValue(0); // Draw the recently used entry on return.
  await view.changeLocation(undefined);
  expect(view.listExtensions).toHaveBeenCalledTimes(reads + 1);
  expect(button("Sort my documents").disabled).toBe(false);
});

it.each([false, true])("uses fresh platform ordering on Shuffle without replacing the clicked batch, desktop=%s", async desktop => {
  if (desktop) vi.stubGlobal("jokoDesktop", { capabilities: [] });
  const view = await mount();
  const batch = () => [...view.host.querySelectorAll<HTMLButtonElement>("[data-home-suggestion-id]")].map(el => el.dataset.homeSuggestionId);
  const first = batch();
  expect(first[0]).toContain(view.extension.id);
  await act(async () => button("Sort my documents").click());
  expect(batch()).toEqual(first);
  await act(async () => button("newTask.homeSuggestions.shuffle").click());
  expect(batch()).toHaveLength(4);
  expect(batch()).not.toContain(first[0]);
  expect(editor()).toContain("Sort the project documents.");
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith(view.extension.id, view.extension.revision, 123);
});

it("fills an installed commandless suggestion once and waits for Send through the existing owner", async () => {
  const view = await mount();
  await act(async () => { button("Sort my documents").click(); button("Sort my documents").click(); });
  expect(view.getExtension).toHaveBeenCalledOnce();
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(editor()).toContain("Sort the project documents.");
  expect(editor()).toContain(view.extension.id);
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith(view.extension.id, view.extension.revision, 123);
  await view.send();
  expect(view.onSubmit).toHaveBeenCalledOnce();
  const input = view.onSubmit.mock.calls[0]![1];
  expect(input.text).toContain("Sort the project documents.");
  expect(input.text).toContain(view.extension.id);
  expect(input.mentions).toEqual([]);
  expect(input.inlineMentionRanges).toEqual([]);
  expect(view.onSubmit.mock.calls[0]![0]).toMatchObject({ selection: { kind: "target", targetId: "project" }, expectedTargetRevision: 3n, permissionMode: "ask" });
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith(view.extension.id, view.extension.revision, 123);
  expect(view.navigate).not.toHaveBeenCalled();
});

it.each([true, false])("binds an authored command to the actual first runtime rather than requiring an old task; advertised=%s", async (advertised) => {
  const view = await mount({ command: true, missingNewCommand: !advertised });
  await act(async () => button("Sort my documents").click());
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(editor()).toBe("/sort-docs Sort the project documents.");
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith(view.extension.id, view.extension.revision, 123);
  await view.send();
  expect(view.onSubmit).toHaveBeenCalledOnce();
  expect(view.getExtension).toHaveBeenCalledTimes(2);
  expect(view.getExtension.mock.calls[1]?.slice(0, 2)).toEqual([view.extension.id, "created-runtime"]);
  expect(view.onSubmit.mock.calls[0]![1].text).toBe("/sort-docs Sort the project documents.");
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledOnce();
  expect(view.dispatched).toHaveBeenCalledTimes(advertised ? 1 : 0);
  if (!advertised) {
    expect(editor()).toBe("/sort-docs Sort the project documents.");
    await view.render();
    expect(view.getExtension).toHaveBeenCalledTimes(2);
  }
});

it("persists the command owner with edited arguments and rechecks it on the new runtime after reopening", async () => {
  const view = await mount({ command: true, missingNewCommand: true });
  await act(async () => button("Sort my documents").click());
  await act(async () => button("Edit arguments").click());
  await vi.waitFor(() => expect(view.saveNewSessionDraft.mock.lastCall?.[0].text).toBe("/sort-docs Just the reports."));
  const restored = await mount({ command: true, missingNewCommand: true, restored: view.saveNewSessionDraft.mock.lastCall![0] });
  expect(restored.onSubmit).not.toHaveBeenCalled();
  await restored.send();
  expect(restored.getExtension).toHaveBeenCalledExactlyOnceWith(restored.extension.id, "created-runtime");
  expect(restored.dispatched).not.toHaveBeenCalled();
  expect(restored.recordExtensionSuggestionUse).not.toHaveBeenCalled();
});

it("rejects a changed target before creating a task and releases the binding when the command is replaced", async () => {
  const view = await mount({ command: true });
  await act(async () => button("Sort my documents").click());
  await view.changeTargetRevision();
  await view.send();
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(view.host.textContent).toContain("extensions.recommendationExpired");
  await act(async () => button("Rewrite").click());
  await view.send();
  expect(view.dispatched).toHaveBeenCalledExactlyOnceWith("Different message");
  expect(view.getExtension).toHaveBeenCalledOnce();
});

it("keeps attachments, browser annotations and extra directories when filling a suggestion", async () => {
  const view = await mount({ richDraft: true });
  await act(async () => button("Sort my documents").click());
  expect(view.onSubmit).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(view.saveNewSessionDraft.mock.lastCall?.[0].text).toContain("Sort the project documents."));
  const draft = view.saveNewSessionDraft.mock.lastCall![0];
  expect(draft.attachments[0]?.file.name).toBe("notes.txt");
  expect(draft.browserComments?.[0]?.screenshot.file.name).toBe("page.png");
  expect(draft.extraDirectoryIds).toEqual(["extra"]);
});

it("freezes the full draft before taking an unavailable recommendation to the exact Extension", async () => {
  const view = await mount({ unavailable: true, richDraft: true });
  await act(async () => button("Sort my documents").click());
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(view.savePendingExtensionSuggestion).toHaveBeenCalledOnce();
  const pending = view.savePendingExtensionSuggestion.mock.calls[0]![0];
  expect(pending).toMatchObject({ phase: "setup", extensionId: view.extension.id, extensionRevision: "7", backendId: "backend", targetId: "project" });
  expect(pending.draft).toMatchObject({ text: "Keep my original draft", selection: { kind: "target", targetId: "project" }, permissionMode: "ask", worktree: { enabled: false } });
  expect(pending.draft.attachments[0]?.file.name).toBe("notes.txt");
  expect(pending.draft.browserComments).toMatchObject([{ id: "annotation", comment: "Keep annotation", screenshot: { id: "screenshot", kind: "image" } }]);
  expect(pending.draft.browserComments?.[0]?.screenshot.file.name).toBe("page.png");
  expect(pending.draft.extraDirectoryIds).toEqual(["extra"]);
  expect(view.saveNewSessionDraft.mock.invocationCallOrder[0]).toBeLessThan(view.savePendingExtensionSuggestion.mock.invocationCallOrder[0]!);
  expect(view.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "tools", extensionId: view.extension.id, recommendationNonce: pending.nonce });
  expect(view.recordExtensionSuggestionUse).not.toHaveBeenCalled();
});

it("does not apply a changed descriptor or a late result from another Target revision", async () => {
  const view = await mount();
  view.getExtension.mockResolvedValueOnce({ revision: 8n, extensions: [{ ...view.extension, recommendations: [{ id: "sort", label: "Sort my documents", prompt: "Changed" }] }], recoveredFromCorruption: false });
  await act(async () => button("Sort my documents").click());
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(editor()).toBe("Keep my original draft");
  let resolve!: (value: Awaited<ReturnType<AppController["getExtension"]>>) => void;
  view.getExtension.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  await act(async () => button("Sort my documents").click());
  await view.changeTargetRevision();
  await act(async () => resolve({ revision: 7n, extensions: [view.extension], recoveredFromCorruption: false }));
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(view.savePendingExtensionSuggestion).not.toHaveBeenCalled();
  expect(editor()).toBe("Keep my original draft");
});

it("atomically consumes a ready return under StrictMode and waits for an explicit send without replaying on failure", async () => {
  const view = await mount({ pending: true, sendFailure: true, strict: true });
  expect(view.consumePendingExtensionSuggestion).toHaveBeenCalledOnce();
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(editor()).toContain("Sort the project documents.");
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith(view.extension.id, view.extension.revision, 123);
  await view.send();
  await view.render();
  expect(view.onSubmit).toHaveBeenCalledOnce();
  expect(view.recordExtensionSuggestionUse).toHaveBeenCalledOnce();
  expect(editor()).toContain("Sort the project documents.");
  expect(view.consumePendingExtensionSuggestion).toHaveBeenCalledOnce();
});

it("retires the setup return when the user replaces the restored draft before a retry", async () => {
  const view = await mount({ pending: true, readFailure: true });
  await act(async () => button("Rewrite").click());
  expect(view.compareAndSetPendingExtensionSuggestion).toHaveBeenCalledOnce();
  expect(view.consumePendingExtensionSuggestion).not.toHaveBeenCalled();
  expect(view.recordExtensionSuggestionUse).not.toHaveBeenCalled();
  expect(view.host.textContent).not.toContain("common.retry");
  expect(editor()).toBe("Different message");
  await view.send();
  expect(view.dispatched).toHaveBeenCalledExactlyOnceWith("Different message");
});

it("keeps a transient return failure retryable and rejects deterministic owner drift without following it", async () => {
  const view = await mount({ pending: true, readFailure: true });
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(view.consumePendingExtensionSuggestion).not.toHaveBeenCalled();
  await act(async () => button("common.retry").click());
  expect(view.onSubmit).not.toHaveBeenCalled();
  expect(editor()).toContain("Sort the project documents.");
  expect(view.consumePendingExtensionSuggestion).toHaveBeenCalledOnce();
  const drift = await mount({ pending: true, drift: true });
  expect(drift.onSubmit).not.toHaveBeenCalled();
  expect(drift.consumePendingExtensionSuggestion).not.toHaveBeenCalled();
  expect(drift.compareAndSetPendingExtensionSuggestion).toHaveBeenCalledOnce();
  expect(drift.host.textContent).toContain("extensions.recommendationExpired");
});

async function mount(options: { unavailable?: boolean; pending?: boolean; sendFailure?: boolean; readFailure?: boolean; drift?: boolean; strict?: boolean; richDraft?: boolean; command?: boolean; missingNewCommand?: boolean; restored?: NewSessionLocalDraft } = {}) {
  let snapshot: AppSnapshot = { ...emptySnapshot(), generation: 2n,
    backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", instanceGeneration: 1,
      capabilities: new Map([["input.text", { name: "input.text", supported: true, options: [] }], ["permission.modes", { name: "permission.modes", supported: true, options: ["ask"] }],
        ["workspace.extra_dirs", { name: "workspace.extra_dirs", supported: true, options: ["read_only"] }]]) }],
    targets: [{ id: "project", revision: 3n, backendId: "backend", name: "Project", workspaceId: "workspace", workspaceName: "Project", trusted: true, pinned: false, archived: false }],
    resources: [{ id: "extension-resource", backendId: "backend", name: "Document organizer", kind: "package", scope: "global", state: "installed", enabled: true,
      source: "local", discoveredRevision: "sha256:content", compatibilityDetails: [], runtimeRequirements: [], warnings: [], disabledLifecycleScripts: [], canToggle: true, requiresExtensionApproval: false, postMutationNotice: false }],
    extraDirectories: [{ id: "extra", workspaceId: "workspace", serverPath: "/extra", access: "readOnly", trusted: true }],
    workspaces: [{ id: "workspace", targetId: "project", name: "Project", kind: "userProject", serverPath: "/project", trusted: true, dirty: false, revision: "1", entries: [] }]
  };
  const extension: ExtensionCatalogEntryView = { id: "extension_0123456789abcdef0123456789abcdef", revision: 7n,
    pendingRecommendation: true, addedAt: 123,
    owner: { kind: "resource", resourceId: "extension-resource", discoveredRevision: "sha256:content", resourceRevision: 4n },
    source: "local", installed: true, installState: "installed", enabled: !options.unavailable,
    name: "Document organizer", description: "Organize documents", sidebarSupported: false, sidebarVisible: false,
    tools: [], permissions: [], commands: [], setup: { state: "notRequired", revision: 0n, fields: [] }, useSupported: false,
    recommendations: [{ id: "sort", label: "Sort my documents", prompt: "Sort the project documents.", ...(options.command ? { command: "sort-docs" } : {}) }]
  };
  const draft: NewSessionLocalDraft = { selection: { kind: "target", targetId: "project" }, nativeStart: { kind: "fresh" }, providerId: "", modelId: "",
    fastMode: false, permissionMode: "ask", planMode: false, text: "Keep my original draft", editorDocument: plainTextToComposerDocument("Keep my original draft"), mentions: [], inlineMentionRanges: [],
    attachments: options.richDraft ? [{ id: "notes", kind: "file", file: new File(["notes"], "notes.txt", { type: "text/plain" }) }] : [],
    browserComments: options.richDraft ? [{ id: "annotation", markerNumber: 1, pageUrl: "https://example.com", comment: "Keep annotation",
      target: { kind: "element", point: { x: 1, y: 2 }, viewport: { width: 400, height: 800 } },
      screenshot: { id: "screenshot", kind: "image", file: new File(["pixels"], "page.png", { type: "image/png" }) } }] : [],
    extraDirectoryIds: options.richDraft ? ["extra"] : [], worktree: { enabled: false, refreshRemote: false } };
  const nonce = "11111111-1111-4111-8111-111111111111";
  const state = { activeProfile: { id: "profile", serverId: "server", deviceId: "device", name: "Node", origin: "http://node" }, snapshot,
    connectionState: "connected", route: { kind: "newSession", ...(options.pending ? { recommendationNonce: nonce } : {}) }, effectiveLocale: "en",
    preferences: { locale: "en", composerSendShortcut: "enter", newSessionWorktreeEnabled: false } } as unknown as ControllerState;
  const getExtension = vi.fn<AppController["getExtension"]>(async (_id, sessionId) => ({ revision: 7n,
    extensions: [options.drift ? { ...extension, revision: 8n } : sessionId === "created-runtime" && !options.missingNewCommand
      ? { ...extension, useSupported: true, commands: [{ name: "sort-docs", description: "Sort docs", sessionId }] } : extension], recoveredFromCorruption: false }));
  if (options.readFailure) getExtension.mockRejectedValueOnce(new Error("Temporary catalog failure"));
  const saveNewSessionDraft = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
  const savePendingExtensionSuggestion = vi.fn(async (_pending: PendingExtensionSuggestionView) => undefined);
  const compareAndSetPendingExtensionSuggestion = vi.fn(async (_expected: PendingExtensionSuggestionView) => true);
  const navigate = vi.fn();
  let recordedId: string | undefined;
  const recordExtensionSuggestionUse = vi.fn(async (id: string, _revision: bigint, pendingAddedAt?: number) => {
    if (pendingAddedAt === extension.addedAt) recordedId = id;
  });
  let stored: PendingExtensionSuggestionView | undefined;
  const consumePendingExtensionSuggestion = vi.fn(async (_nonce: string, _key: string) => { const value = stored; stored = undefined; return value; });
  const controller = { state, readNewSessionDraft: vi.fn(async () => options.restored ?? draft), saveNewSessionDraft,
    readPendingExtensionUse: vi.fn(async () => undefined),
    listExtensions: vi.fn(async () => ({ revision: 7n, extensions: [window.jokoDesktop && recordedId === extension.id
      ? { ...extension, pendingRecommendation: false, recentIndex: 0 } : extension], recoveredFromCorruption: false })), getExtension,
    readExtensionSuggestionHistory: vi.fn(async () => recordedId
      ? { recentIds: [recordedId], usedInstallations: { [recordedId]: extension.addedAt } }
      : { recentIds: [], usedInstallations: {} }), recordExtensionSuggestionUse, savePendingExtensionSuggestion,
    readPendingExtensionSuggestion: vi.fn(async () => stored), compareAndSetPendingExtensionSuggestion, consumePendingExtensionSuggestion,
    prepareTargetWorkspace: vi.fn(async () => undefined), navigate,
    probeTargetWorktree: vi.fn(async (targetId: string) => ({ targetId, eligibility: "unavailable", canRefreshRemote: false })),
    listTargetWorktreeSources: vi.fn(async () => []), setNewSessionWorktreeEnabled: vi.fn(async () => undefined)
  } as unknown as AppController;
  if (options.pending) stored = { nonce, phase: "ready", extensionId: extension.id, extensionRevision: "7", owner: serializeExtensionSuggestionOwner(extension.owner),
    recommendation: extension.recommendations![0]!, selectedLabel: "Sort my documents", selectedPrompt: "Sort the project documents.",
    contextKey: newSessionSuggestionContext(controller, snapshot, draft.selection)!, backendId: "backend", targetId: "project", draft };
  const dispatched = vi.fn();
  const onSubmit = vi.fn(async (_session: DelayedNewSessionDraft, input: ComposerDraft, owner: NewSessionSubmissionOwner) => {
    if (options.sendFailure) throw new Error("Send failed");
    await owner.beforeFirstInput?.("created-runtime");
    dispatched(input.text);
    owner.onFirstInputAccepted?.({ kind: "sent", sessionId: "created-runtime" });
  });
  const host = document.body.appendChild(document.createElement("div")); const root = createRoot(host); roots.push(root);
  const render = async (): Promise<void> => { await act(async () => { const page = <NewSessionPage controller={controller} snapshot={snapshot} recommendationNonce={options.pending ? nonce : undefined}
    navigationOpen t={(key) => key} onOpenNavigation={vi.fn()} onClose={vi.fn()} onSubmit={onSubmit} />;
    root.render(options.strict ? <StrictMode>{page}</StrictMode> : page); await Promise.resolve(); }); };
  await render();
  return { host, extension, getExtension, onSubmit, dispatched, saveNewSessionDraft, savePendingExtensionSuggestion, compareAndSetPendingExtensionSuggestion,
    listExtensions: vi.mocked(controller.listExtensions),
    changeLocation: async (remoteWorkspace: AppSnapshot["targets"][number]["remoteWorkspace"]) => {
      snapshot = { ...snapshot, targets: snapshot.targets.map(target => ({ ...target, remoteWorkspace })) };
      (state as { snapshot: AppSnapshot }).snapshot = snapshot; await render();
    },
    send: () => act(async () => host.querySelector<HTMLButtonElement>(".send-button")!.click()),
    consumePendingExtensionSuggestion, recordExtensionSuggestionUse, navigate, render,
    changeTargetRevision: async () => { snapshot = { ...snapshot, targets: snapshot.targets.map((target) => ({ ...target, revision: target.revision + 1n })) };
      (state as { snapshot: AppSnapshot }).snapshot = snapshot; await render(); } };
}
function button(label: string): HTMLButtonElement { const value = [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label); if (value === undefined) throw new Error(`Missing button ${label}`); return value; }
function editor(): string { return document.querySelector("[data-testid='draft-editor']")?.textContent ?? ""; }
