// @vitest-environment jsdom

import { act, forwardRef, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { ComposerDraftStateSchema, ListProviderSharesResponseSchema, PairedComposerDraftSchema, pairedDraftBytes } from "@joko/contracts";
import { sha256HexSync } from "../web-crypto.js";
import { extensionSettingsProfileKey } from "../extension-settings-operation.js";

import { withWorktreePreference, worktreePreferenceKey } from "../local-state.js";
import type { AppController } from "../controller.js";
import type { JSONContent } from "@tiptap/core";
import { composerDocumentPlainText, composerDocumentQuotes, emptyComposerDocument, plainTextToComposerDocument } from "../composer-quote-document.js";
import { serializeComposerMentionPath } from "../composer-mention-path.js";
import { remapComposerInlineMentionReplacement } from "../composer-mention-ranges.js";
import type { VoiceMediaSessionUpdate } from "../voice-input-media.js";
import {
  emptySnapshot,
  type AppSnapshot,
  type BrowserCommentDraftItem,
  type ConnectionProfile,
  type ComposerDraft,
  type ComposerInlineMentionRange,
  type ComposerMentionDraft,
  type NativeSessionCandidateView,
  type NewSessionLocalDraft,
  type ModelView,
  type ProviderRuntimeView,
  type SessionView,
  type TargetWorktreeProbeView,
  type WorktreeSourceView,
  type VoiceInputDictionaryAdviceView
} from "../model.js";
import type { DelayedNewSessionDraft } from "../new-session-flow.js";
import { NewSessionPage } from "./NewSessionPage.js";
import { attachRegionCapture } from "../region-capture-composer.js";

let latestEditorProps: { readonly knownWorkspacePaths?: readonly string[]; readonly document?: JSONContent; readonly editable?: boolean; readonly onDocumentChange?: (document: JSONContent, isComposing: boolean, mapRanges?: (ranges: readonly ComposerInlineMentionRange[]) => readonly ComposerInlineMentionRange[]) => void } | undefined;
let renderVoiceSelection = false;
const voiceCaptures: Array<{
  emit(update: VoiceMediaSessionUpdate): void;
  readonly stop: ReturnType<typeof vi.fn>;
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly dispose: ReturnType<typeof vi.fn>;
}> = [];

vi.mock("../voice-input-media.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../voice-input-media.js")>(),
  supportsVoiceMediaCapture: () => true,
  VoiceInputMediaSession: class {
    currentState = "idle";
    constructor(private readonly options: { onUpdate(update: VoiceMediaSessionUpdate): void }) { voiceCaptures.push(this); }
    emit(update: VoiceMediaSessionUpdate): void { this.currentState = update.state; this.options.onUpdate(update); }
    async start(): Promise<void> { this.emit({ state: "starting" }); }
    stop = vi.fn(async () => this.emit({ state: "submitting" }));
    cancel = vi.fn(async () => this.emit({ state: "cancelled" }));
    dispose = vi.fn(async () => this.emit({ state: "cancelled" }));
  }
}));

vi.mock("./ComposerRichTextEditor.js", () => ({
  ComposerRichTextEditor: forwardRef(function Editor(props: { readonly knownWorkspacePaths?: readonly string[]; readonly document: JSONContent; readonly editable: boolean }, ref) {
    latestEditorProps = props;
    useImperativeHandle(ref, () => ({
      focus: vi.fn(),
      focusFromBlankSurface: vi.fn(),
      insertRouteReference: vi.fn(),
      routeReferenceDrop: vi.fn(() => true),
      insertText: vi.fn(),
      editPastedText: vi.fn()
    }));
    return <div data-testid="editor" data-editable={props.editable} className={renderVoiceSelection ? "composer-rich-editor__content" : undefined}>{renderVoiceSelection ? composerDocumentPlainText(props.document) : null}</div>;
  })
}));
vi.mock("./ModelPicker.js", () => ({ ModelPicker: () => <div data-testid="model-picker" /> }));
vi.mock("./HomeUsageDashboard.js", () => ({ HomeUsageDashboard: () => null }));
vi.mock("./ComposerPastedTextDialog.js", () => ({ ComposerPastedTextDialog: () => null }));

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  Object.defineProperties(URL, {
    createObjectURL: { configurable: true, value: vi.fn((file: File) => `blob:${file.name}`) },
    revokeObjectURL: { configurable: true, value: vi.fn() }
  });
  latestEditorProps = undefined;
  renderVoiceSelection = false;
  voiceCaptures.length = 0;
  window.localStorage.clear();
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "mediaDevices");
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("new-task native draft recovery", () => {
  it.each(["archived", "removed"] as const)("keeps the draft and switches to Dialogue when its project is %s", async disposition => {
    vi.useFakeTimers();
    const path = serializeComposerMentionPath("docs", true);
    const document: JSONContent = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "Read @file and " },
      { type: "composerRouteReference", attrs: { kind: "path", reference: "docs", display: "docs/", serialized: path, directoryWorkspaceId: "workspace-1" } }
    ] }, { type: "composerQuote", attrs: { kind: "message", id: "quote", sessionId: "retained-task", messageId: "answer", role: "assistant", text: "Keep the original quotation" } }] };
    const text = composerDocumentPlainText(document);
    const draft: NewSessionLocalDraft = { ...freshWorktreeDraft(false), text, editorDocument: document,
      mentions: [{ kind: "workspace", id: "file", workspaceId: "workspace-1", token: "@file", label: "file", reference: "file" }],
      inlineMentionRanges: [{ mentionId: "file", from: 5, to: 10 }], extraDirectoryIds: ["original-extra"] };
    const api = controller({ discover: async () => [], draft });
    const submit = vi.fn(async () => undefined), view = await renderPage(api, submit);
    const original = api.state.snapshot;
    const alternate = { ...original.backends[0]!, id: "backend-other", name: "Other backend" };
    const changed = { ...original, revision: 2n, backends: [alternate, ...original.backends], targets: disposition === "archived"
      ? original.targets.map(target => target.id === "target-1" ? { ...target, archived: true } : target)
      : original.targets.filter(target => target.id !== "target-1") };
    const originalDocument = latestEditorProps!.document!;
    await view.rerender({ ...api, state: { ...api.state, connectionState: "offline", snapshot: changed } });
    expect(latestEditorProps?.document).toEqual(originalDocument);
    const unavailable = { ...original, backends: original.backends.map(backend => ({ ...backend, health: "unavailable" as const })) };
    await view.rerender({ ...api, state: { ...api.state, snapshot: unavailable } });
    expect(latestEditorProps?.document).toEqual(originalDocument);
    await view.rerender({ ...api, state: { ...api.state, snapshot: changed } });
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    expect(latestEditorProps?.document?.content?.[0]?.content?.[1]).toEqual({ type: "text", text: path });
    expect(composerDocumentQuotes(latestEditorProps?.document)).toMatchObject([{ sessionId: "retained-task", messageId: "answer" }]);
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text, mentions: [], inlineMentionRanges: [],
      selection: { kind: "dialogue", backendId: "backend-1" }, nativeStart: { kind: "fresh" } }));
    await act(async () => sendButton(view.container).click());
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selection: { kind: "dialogue", backendId: "backend-1" } }),
      expect.objectContaining({ text, mentions: [], inlineMentionRanges: [] }), expect.anything());
  });

  it("pins the offline ordinary form to its original target when leaving before the debounce", async () => {
    vi.useFakeTimers();
    const profile = connectionProfile("paired", "node");
    const api = controller({ discover: async () => [], draft: freshWorktreeDraft(false), profile });
    const open = vi.fn(async () => undefined);
    api.openNewComposerDraft = open;
    const submit = vi.fn(async () => undefined);
    const page = await renderPage({ ...api, state: { ...api.state, connectionState: "offline" } }, submit);
    await act(async () => latestEditorProps!.onDocumentChange!(plainTextToComposerDocument("offline edit"), false));
    await unmountPage(page.root);
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: "offline edit" }),
      { owner: extensionSettingsProfileKey(profile), profileId: profile.id, backendId: "backend-1", backendGeneration: 1,
        target: { id: "target-1", revision: 1n, workspaceId: "workspace-1" } });
    expect(open).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("installs the chosen phone version in the ordinary form and preserves local creation settings", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
    const api = controller({ discover: async () => [], draft: freshWorktreeDraft(false), saveDraft: save,
      profile: connectionProfile("paired", "node") });
    const body = create(PairedComposerDraftSchema, { spans: [
      { value: { case: "text", value: "From phone" } },
      { value: { case: "reference", value: { sourceSessionId: "source", eventId: "event", messageId: "original",
        role: "assistant", label: "assistant", excerpt: "仅选中的片段" } } }
    ] });
    const digest = sha256HexSync(pairedDraftBytes(undefined, body));
    const write = vi.fn();
    api.openNewComposerDraft = async () => ({
      read: async full => create(ComposerDraftStateSchema, { revision: 1n, digest, draft: full ? body : undefined }),
      checkpoint: async () => undefined, write, writePatch: vi.fn()
    });
    const submit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, submit);
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    const before = save.mock.lastCall![0];
    const choose = required([...container.querySelectorAll("button")].find(button => button.textContent === "Use paired version") ?? null);
    expect(composerDocumentPlainText(latestEditorProps!.document!)).toBe(before.text);
    await act(async () => { choose.click(); await vi.advanceTimersByTimeAsync(1); });
    expect(composerDocumentPlainText(latestEditorProps!.document!)).toBe("From phone");
    expect(save.mock.lastCall![0]).toMatchObject({ text: "From phone", selection: before.selection, worktree: before.worktree });
    expect(composerDocumentQuotes(save.mock.lastCall![0].editorDocument)).toMatchObject([
      { kind: "message", sessionId: "source", messageId: "original", sourceEventId: "event", role: "assistant", text: "仅选中的片段" }
    ]);
    expect(submit).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("retains the built-in creator intent through hydration, first-send failure and retry", async () => {
    const draft: NewSessionLocalDraft = { ...restoredDraft(), nativeStart: { kind: "fresh" },
      text: "/joko-plugin-creator Build a timer", editorDocument: plainTextToComposerDocument("/joko-plugin-creator Build a timer"), builtinSkillIntent: "plugin_creator" };
    const api = controller({ discover: async () => [], draft });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Creator is unavailable in the selected environment."))
      .mockResolvedValueOnce(undefined);
    const { container } = await renderPage(api, onSubmit); await flush();
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click()); await flush();
    expect(onSubmit.mock.calls[0]?.[1]).toMatchObject({ text: draft.text, builtinSkillIntent: "plugin_creator" });
    expect(latestEditorProps?.document).toEqual(draft.editorDocument);
    await act(async () => sendButton(container).click()); await flush();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]?.[1]).toMatchObject({ text: draft.text, builtinSkillIntent: "plugin_creator" });
  });

  it("keeps the editor read-only until the active Profile draft has hydrated", async () => {
    const pending = deferred<NewSessionLocalDraft | undefined>();
    const api = controller({ discover: async () => [], snapshotValue: emptySnapshot(), profile: connectionProfile("profile", "server") });
    api.readNewSessionDraft = vi.fn(() => pending.promise);
    const { container } = await renderPage(api, vi.fn(async () => undefined));
    expect(container.querySelector("[data-testid='editor']")?.getAttribute("data-editable")).toBe("false");
    expect(required(container.querySelector<HTMLButtonElement>("[data-home-suggestion-id]")).disabled).toBe(true);
    await act(async () => pending.resolve({
      ...restoredDraft(), selection: { kind: "unselected" }, nativeStart: { kind: "fresh" }
    }));
    await vi.waitFor(() => expect(container.querySelector("[data-testid='editor']")?.getAttribute("data-editable")).toBe("true"));
    expect(required(container.querySelector<HTMLButtonElement>("[data-home-suggestion-id]")).disabled).toBe(false);
  });

  it("does not save one Profile's draft into another while the next Profile hydrates", async () => {
    const firstDraft = { ...restoredDraft(), selection: { kind: "unselected" as const }, nativeStart: { kind: "fresh" as const },
      text: "First Profile", editorDocument: plainTextToComposerDocument("First Profile") };
    const nextDraft = { ...firstDraft, text: "Next Profile", editorDocument: plainTextToComposerDocument("Next Profile") };
    const pending = deferred<NewSessionLocalDraft | undefined>();
    const first = controller({ discover: async () => [], draft: firstDraft, snapshotValue: emptySnapshot(), profile: connectionProfile("first", "server") });
    const nextSave = vi.fn(async () => undefined);
    const next = controller({ discover: async () => [], saveDraft: nextSave, snapshotValue: emptySnapshot(), profile: connectionProfile("next", "server") });
    next.readNewSessionDraft = vi.fn(() => pending.promise);
    const page = await renderPage(first, vi.fn(async () => undefined));
    await vi.waitFor(() => expect(page.container.querySelector("[data-testid='editor']")?.getAttribute("data-editable")).toBe("true"));
    await page.rerender(next);
    expect(page.container.querySelector("[data-testid='editor']")?.getAttribute("data-editable")).toBe("false");
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 500)); });
    expect(nextSave).not.toHaveBeenCalled();
    await act(async () => pending.resolve(nextDraft));
    await vi.waitFor(() => expect(page.container.querySelector("[data-testid='editor']")?.getAttribute("data-editable")).toBe("true"));
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Next Profile");
    await vi.waitFor(() => expect(nextSave).toHaveBeenCalledWith(expect.objectContaining({ text: "Next Profile" })));
    expect(nextSave).not.toHaveBeenCalledWith(expect.objectContaining({ text: "First Profile" }));
  });

  it("persists and rehydrates input without an available Backend or Target", async () => {
    let persisted: NewSessionLocalDraft = {
      ...restoredDraft(),
      selection: { kind: "unselected" },
      nativeStart: { kind: "fresh" },
      text: "Before choosing a Backend",
      editorDocument: plainTextToComposerDocument("Before choosing a Backend")
    };
    const saveDraft = vi.fn(async (draft: NewSessionLocalDraft) => { persisted = draft; });
    const makeController = () => controller({
      discover: async () => [],
      draft: persisted,
      saveDraft,
      snapshotValue: emptySnapshot(),
      profile: connectionProfile("profile", "server")
    });
    const initial = await renderPage(makeController(), vi.fn(async () => undefined));
    await flush();
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Before choosing a Backend");
    expect(sendButton(initial.container).disabled).toBe(true);
    await act(async () => latestEditorProps?.onDocumentChange?.(plainTextToComposerDocument("Still here"), false));
    await vi.waitFor(() => expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({
      selection: { kind: "unselected" }, text: "Still here"
    })));
    await unmountPage(initial.root);
    const reopened = await renderPage(makeController(), vi.fn(async () => undefined));
    await flush();
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Still here");
    expect(sendButton(reopened.container).disabled).toBe(true);
  });

  it("preserves an unavailable draft project and retries its exact workspace without losing input", async () => {
    const prepareWorkspace = vi.fn()
      .mockRejectedValueOnce(new Error("Directory missing"))
      .mockResolvedValueOnce(undefined);
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(false),
      prepareWorkspace
    });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    expect(targetSelect(container).value).toBe("target:target-1");
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Continue this task");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Directory missing");
    expect(sendButton(container).disabled).toBe(true);
    expect(prepareWorkspace).toHaveBeenCalledExactlyOnceWith("target-1", 1n, expect.any(AbortSignal));

    await act(async () => buttonWithText(container, "common.retry").click());
    await flush();
    expect(prepareWorkspace).toHaveBeenCalledTimes(2);
    expect(sendButton(container).disabled).toBe(false);
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Continue this task");
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      selection: { kind: "target", targetId: "target-1" },
      expectedTargetRevision: 1n
    }), expect.anything(), expect.anything());
  });

  it("keeps a missing explicit Target selected and retires an old workspace check when a distinct remote Target is chosen", async () => {
    const oldPreparation = deferred<void>();
    const preparationSignals = new Map<string, AbortSignal>();
    const prepareWorkspace = vi.fn((targetId: string, _expectedRevision: bigint, signal: AbortSignal) => {
      preparationSignals.set(targetId, signal);
      return targetId === "target-1" ? oldPreparation.promise : Promise.resolve();
    });
    const base = snapshot();
    const remoteTarget = {
      ...base.targets[1]!,
      name: "Project",
      remoteWorkspace: { kind: "ssh" as const, hostTargetId: "target-1", hostId: "build-host", workspaceRoot: "/srv/project" }
    };
    const remoteWorkspace = { ...base.workspaces[1]!, name: "Project", serverPath: "/srv/project" };
    const snapshotValue = { ...base, targets: [base.targets[0]!, remoteTarget], workspaces: [base.workspaces[0]!, remoteWorkspace] };
    const missingDraft = { ...freshWorktreeDraft(false), selection: { kind: "target" as const, targetId: "removed-target" } };
    const missingApi = controller({ discover: async () => [], draft: missingDraft, prepareWorkspace, snapshotValue });
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(missingApi, onSubmit);
    await flush();

    expect(targetSelect(container).value).toBe("target:removed-target");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("newTask.projectUnavailable");
    expect(prepareWorkspace).not.toHaveBeenCalled();
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Continue this task");

    const liveApi = { ...missingApi, readNewSessionDraft: vi.fn(async () => freshWorktreeDraft(false)) } as unknown as AppController;
    await rerender(liveApi);
    await act(async () => setSelect(targetSelect(container), "target:target-1"));
    await flush();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("newTask.workspaceChecking");
    const options = [...targetSelect(container).querySelectorAll("option")].map((option) => option.textContent);
    expect(options).toContain("Project · Project / build-host · /srv/project");

    await act(async () => setSelect(targetSelect(container), "target:target-2"));
    await flush();
    expect(targetSelect(container).value).toBe("target:target-2");
    expect(sendButton(container).disabled).toBe(false);
    expect(preparationSignals.get("target-1")?.aborted).toBe(true);
    await act(async () => oldPreparation.resolve());
    await flush();
    expect(targetSelect(container).value).toBe("target:target-2");
    expect(sendButton(container).disabled).toBe(false);
  });

  it("flushes the newest draft when the route leaves before the debounce expires", async () => {
    vi.useFakeTimers();
    const saveDraft = vi.fn(async () => undefined);
    const api = controller({ discover: async () => [candidate()], saveDraft });
    const { root } = await renderPage(api, vi.fn(async () => undefined));
    await flush();

    await act(async () => required(latestEditorProps?.onDocumentChange)(plainTextToComposerDocument("Newest unsaved input"), false));
    expect(saveDraft).not.toHaveBeenCalled();
    await unmountPage(root);

    expect(saveDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: "Newest unsaved input",
      editorDocument: plainTextToComposerDocument("Newest unsaved input")
    }));
  });

  it("does not resurrect the consumed draft when the route leaves during first submission", async () => {
    vi.useFakeTimers();
    const saveDraft = vi.fn(async () => undefined);
    const submitted = deferred<void>();
    const onSubmit = vi.fn(() => submitted.promise);
    const api = controller({ discover: async () => [candidate()], saveDraft });
    const { container, root } = await renderPage(api, onSubmit);
    await flush();

    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledOnce();
    await unmountPage(root);
    expect(saveDraft).not.toHaveBeenCalled();

    await act(async () => submitted.resolve());
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it("retires the screenshot before a replacement backend can finish preparing the same workspace", async () => {
    const preparation = deferred<void>();
    const options = { discover: async () => [], prepareWorkspace: () => preparation.promise,
      draft: { ...restoredDraft(), nativeStart: { kind: "fresh" as const } } };
    const original = controller(options), onSubmit = vi.fn(async () => {}), onRegionCaptureConsumed = vi.fn();
    const { rerender } = await renderPage(original, onSubmit, undefined, undefined, {
      regionCaptureAttachment: { id: "region", action: "explain", language: "", file: new File(["image"], "region.png", { type: "image/png" }) },
      onRegionCaptureConsumed
    });
    expect(original.prepareTargetWorkspace).toHaveBeenCalledOnce();
    expect(onRegionCaptureConsumed).not.toHaveBeenCalled();
    await rerender(controller({ ...options, snapshotValue: snapshot(2) }));
    expect(onRegionCaptureConsumed).toHaveBeenCalledExactlyOnceWith("region");
    await act(async () => preparation.resolve());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(composerDocumentPlainText(latestEditorProps!.document!)).toBe(options.draft.text);
  });

  function screenshotDraft() {
    const model: ModelView = {
      backendId: "backend-1", providerId: "source-one", providerName: "Source one", modelId: "image-model", name: "Image model",
      available: true, supportsImages: true, supportsFast: false, inputModalities: ["text", "image"], outputModalities: ["text"],
      efforts: [], contextWindow: 8_192, maximumOutputTokens: 2_048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
    };
    const base = snapshot();
    const snapshotValue: AppSnapshot = { ...base, models: [model],
      backends: base.backends.map(backend => ({ ...backend, capabilities: new Map([...backend.capabilities,
        ["model.switch", { name: "model.switch", supported: true, options: [] }],
        ["input.image", { name: "input.image", supported: true, options: [], maximumItems: 4 }]]) })) };
    const previous = { id: "original", kind: "image" as const, file: new File(["original"], "original.png", { type: "image/png" }) };
    const draft: NewSessionLocalDraft = { ...restoredDraft(), nativeStart: { kind: "fresh" }, providerId: model.providerId,
      modelId: model.modelId, attachments: [previous], browserComments: [browserComment("kept", 1)] };
    return { previous, draft, snapshotValue };
  }

  it("appends the menu capture to the existing new-task draft alongside its text, images and annotations", async () => {
    vi.useFakeTimers();
    const start = vi.fn(async (_owner: string, _key: string) => true);
    vi.stubGlobal("jokoDesktop", { platform: "darwin", capabilities: [], regionCapture: { startForDraft: start } });
    const { previous, draft, snapshotValue } = screenshotDraft();
    const original = controller({ discover: async () => [], snapshotValue, draft, profile: connectionProfile("profile", "server") });
    const api = { ...original, state: { ...original.state, connectionGeneration: 1 } };
    const onSubmit = vi.fn(async () => {});
    const { container } = await renderPage(api, onSubmit);
    await act(async () => required(container.querySelector<HTMLButtonElement>(".composer-add-menu__trigger")).click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button => button.textContent?.includes("composer.captureHere"));
    expect(item).toBeDefined();
    await act(async () => item!.click());
    expect(start).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(start).toHaveBeenCalledOnce();
    const [owner, draftKey] = start.mock.calls[0]!;
    const file = new File(["region"], "selection.png", { type: "image/png" });
    await act(async () => {
      expect(await attachRegionCapture({ doc: document, owner, draftKey, image: { id: "region", file, kind: "image" },
        current: () => true })).toBe("inserted");
    });
    await act(async () => vi.advanceTimersByTimeAsync(850));
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: draft.text,
      attachments: [expect.objectContaining({ file: previous.file }), expect.objectContaining({ file })],
      browserComments: [expect.objectContaining({ id: "kept" })] }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(["ask", "explain", "translate", "extract"] as const)("handles screenshot %s without sending the restored new-task draft", async action => {
    const { previous, draft, snapshotValue } = screenshotDraft();
    const api = controller({ discover: async () => [], snapshotValue, draft });
    const onRegionCaptureConsumed = vi.fn(), onSubmit = vi.fn(async () => {});
    const file = new File(["image"], "region.png", { type: "image/png" });
    const { container, rerender } = await renderPage(api, onSubmit, undefined, undefined, { onRegionCaptureConsumed,
      regionCaptureAttachment: { id: "region", action, language: action === "translate" ? "pt-BR" : "", file } });
    await rerender(api);
    expect(onRegionCaptureConsumed).toHaveBeenCalledExactlyOnceWith("region");
    expect(composerDocumentPlainText(latestEditorProps!.document!)).toBe(draft.text);
    expect(container.querySelectorAll(".browser-comment-chip article")).toHaveLength(1);
    if (action === "ask") {
      expect(onSubmit).not.toHaveBeenCalled();
      await act(async () => sendButton(container).click());
      expect(onSubmit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: draft.text,
        attachments: [expect.objectContaining({ file: previous.file }), expect.objectContaining({ file })],
        browserComments: [expect.objectContaining({ id: "kept" })] }), expect.anything());
    } else {
      expect(container.textContent).not.toContain("composer.inputUnavailable");
      const prompts = { explain: "composer.screenshotExplain", translate: "composer.screenshotTranslate", extract: "composer.screenshotExtract" };
      expect(onSubmit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: prompts[action], browserComments: [],
        attachments: [expect.objectContaining({ id: "region", file })] }), expect.objectContaining({ preserveSourceDraft: true }));
    }
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("restores, removes, and submits Browser annotations as first-class new-task input", async () => {
    const model: ModelView = {
      backendId: "backend-1", providerId: "source-one", providerName: "Source one", modelId: "image-model", name: "Image model",
      available: true, supportsImages: true, supportsFast: false, inputModalities: ["text", "image"], outputModalities: ["text"],
      efforts: [], contextWindow: 8_192, maximumOutputTokens: 2_048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
    };
    const base = snapshot();
    const comments = [browserComment("first", 1), browserComment("second", 2)];
    const attachment = { id: "notes", kind: "file" as const, file: new File(["notes"], "notes.txt", { type: "text/plain" }) };
    const original = controller({ discover: async () => [] });
    const api = { ...original, state: { ...original.state, snapshot: {
      ...base,
      backends: base.backends.map((backend) => ({ ...backend, capabilities: new Map([
        ...backend.capabilities,
        ["model.switch", { name: "model.switch", supported: true, options: [] }],
        ["input.image", { name: "input.image", supported: true, options: [], maximumItems: 4 }],
        ["input.file", { name: "input.file", supported: true, options: [], maximumItems: 4 }],
        ["workspace.extra_dirs", { name: "workspace.extra_dirs", supported: true, options: ["read_only"] }]
      ]) })),
      models: [model],
      extraDirectories: [{ id: "extra-1", workspaceId: "workspace-1", serverPath: "/extra", access: "readOnly", trusted: true }]
    } }, readNewSessionDraft: vi.fn(async () => ({
      ...restoredDraft(), nativeStart: { kind: "fresh" }, providerId: model.providerId, modelId: model.modelId,
      text: "", editorDocument: emptyComposerDocument(), attachments: [attachment], browserComments: comments,
      extraDirectoryIds: ["extra-1"]
    })) } as unknown as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);

    expect(container.querySelectorAll(".browser-comment-chip article")).toHaveLength(2);
    expect(sendButton(container).disabled).toBe(false);
    await vi.waitFor(() => expect(
      required(container.querySelector<HTMLButtonElement>('button[aria-label="common.add"]')).textContent
    ).toContain("×1"));
    await act(async () => required(container.querySelectorAll<HTMLButtonElement>('button[aria-label="composer.removeBrowserComment"]')[0]).click());
    expect(container.querySelectorAll(".browser-comment-chip article")).toHaveLength(1);
    const suggestion = required(container.querySelector<HTMLButtonElement>("[data-home-suggestion-id]"));
    const suggestionId = required(suggestion.dataset.homeSuggestionId);
    await act(async () => suggestion.click());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(composerDocumentPlainText(latestEditorProps?.document)).toBe(`newTask.homeSuggestions.${suggestionId}.prompt`);
    expect(container.querySelectorAll(".browser-comment-chip article")).toHaveLength(1);
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      selection: { kind: "target", targetId: "target-1" },
      providerId: model.providerId,
      modelId: model.modelId
    }), expect.objectContaining({
      text: `newTask.homeSuggestions.${suggestionId}.prompt`,
      attachments: [attachment],
      browserComments: [expect.objectContaining({ id: "second", markerNumber: 2 })],
      extraDirectoryIds: ["extra-1"]
    }), expect.anything());
  });

  it("blocks a retained workspace mention when its type disappears during pending draft persistence", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const save = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const mention: ComposerMentionDraft = { id: "file", kind: "workspace", reference: "notes.txt", label: "Notes", token: "@notes.txt", workspaceId: "workspace-1" };
    const draft: NewSessionLocalDraft = { ...restoredDraft(), nativeStart: { kind: "fresh" }, text: "@notes.txt", editorDocument: plainTextToComposerDocument("@notes.txt"), mentions: [mention], inlineMentionRanges: [{ mentionId: "file", from: 0, to: 10 }] };
    const api = Object.assign(controller({ discover: async () => [], saveDraft: save }), { readNewSessionDraft: vi.fn(async () => draft) });
    const withOptions = (options: readonly string[]): AppController => ({ ...api, state: { ...api.state, snapshot: { ...api.state.snapshot,
      backends: api.state.snapshot.backends.map((backend) => ({ ...backend, capabilities: new Map([...backend.capabilities, ["input.mention", { name: "input.mention", supported: true, options }]]) }))
    } } });
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(withOptions(["workspace_file"]), onSubmit);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(save).toHaveBeenCalledOnce();
    await act(async () => sendButton(container).click());
    await rerender(withOptions(["artifact"]));
    await act(async () => { release(); await Promise.resolve(); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(sendButton(container).disabled).toBe(true);
    expect(composerDocumentPlainText(latestEditorProps?.document)).toBe("@notes.txt");
    await rerender(withOptions(["workspace_file"]));
    expect(sendButton(container).disabled).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("offers no workspace or resource candidates in a new-task Artifact-only profile", async () => {
    const base = controller({ discover: async () => [] });
    const api = { ...base, state: { ...base.state, snapshot: { ...base.state.snapshot, backends: base.state.snapshot.backends.map((backend) => ({ ...backend,
      capabilities: new Map([...backend.capabilities, ["input.mention", { name: "input.mention", supported: true, options: ["artifact"] }]])
    })) } } };
    const { container } = await renderPage(api, vi.fn(async () => undefined));
    expect(api.listWorkspaceFiles).not.toHaveBeenCalled();
    const add = container.querySelector<HTMLButtonElement>('button[aria-label="common.add"]');
    expect(add).not.toBeNull();
    await act(async () => add!.click());
    expect(document.body.querySelector('[role="menuitem"]')?.textContent).toContain("objective.newAction");
    expect([...document.body.querySelectorAll('[role="menuitem"]')].some(item => item.textContent?.includes("composer.mention"))).toBe(false);
    expect(container.querySelector(".composer-add-menu__directories")).toBeNull();
    expect(document.body.querySelector('[role="option"]')).toBeNull();
    await act(async () => add!.click());
    await act(async () => required(latestEditorProps?.onDocumentChange)(plainTextToComposerDocument("@"), false, (ranges) => ranges));
    expect(document.body.querySelector('[role="option"]')).toBeNull();
  });

  it("submits the exact historical task selected from equal-title candidates", async () => {
    const base = controller({ discover: async () => [] });
    const api = Object.assign({
      ...base,
      state: { ...base.state, snapshot: {
        ...base.state.snapshot,
        sessions: [
          historicalSession({ id: "history-one", name: "Prior task", summary: "First conversation" }),
          historicalSession({ id: "history-two", name: "Prior task", summary: "Second conversation" }),
          historicalSession({ id: "history-closed", name: "Prior task", summary: "Closed conversation", state: "closed" })
        ],
        backends: base.state.snapshot.backends.map((backend) => ({
          ...backend,
          capabilities: new Map([...backend.capabilities, ["input.mention", {
            name: "input.mention", supported: true, options: ["session"]
          }]])
        }))
      } }
    }, {
      readNewSessionDraft: vi.fn(async () => ({
        ...restoredDraft(),
        nativeStart: { kind: "fresh" },
        text: "",
        editorDocument: emptyComposerDocument
      }))
    }) as unknown as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);

    await openMentionMenu(container);
    await act(async () => setInput(required(document.body.querySelector<HTMLInputElement>('input[role="combobox"]')), "Prior task"));
    const options = [...document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.map((option) => option.textContent)).toEqual([
      "Prior taskFirst conversation",
      "Prior taskSecond conversation"
    ]);
    await act(async () => required(options.find((option) => option.textContent?.includes("Second conversation") === true)).click());
    await act(async () => sendButton(container).click());

    const token = '@"Prior task"';
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      text: token,
      mentions: [{
        id: "session:history-two",
        kind: "session",
        reference: "history-two",
        label: "Prior task",
        token
      }],
      inlineMentionRanges: [{ mentionId: "session:history-two", from: 0, to: token.length }]
    }), expect.anything());
    expect(api.listWorkspaceFiles).not.toHaveBeenCalled();
  });

  it("keeps repeated equal-name references at their persisted positions and sends only the occurrence left by the editor transaction", async () => {
    vi.useFakeTimers();
    const draft = repeatedMentionDraft();
    const api = Object.assign(controller({ discover: async () => [] }), { readNewSessionDraft: vi.fn(async () => draft) });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({
      mentions: draft.mentions, inlineMentionRanges: draft.inlineMentionRanges
    }));
    await act(async () => required(latestEditorProps?.onDocumentChange)(plainTextToComposerDocument("@same"), false,
      (ranges) => remapComposerInlineMentionReplacement(ranges, 0, 12, 0)));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const retained = [draft.mentions[1]!];
    const ranges = [{ mentionId: "workspace:first", from: 0, to: 5 }];
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: "@same", mentions: retained, inlineMentionRanges: ranges }));
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      text: "@same", mentions: retained, inlineMentionRanges: ranges
    }), expect.anything());
    onSubmit.mockClear();
    await act(async () => required(latestEditorProps?.onDocumentChange)(plainTextToComposerDocument("@same"), false));
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      text: "@same", mentions: [], inlineMentionRanges: []
    }), expect.anything());
  });

  it("persists exact palette append locations and clears them when a home suggestion or unowned text replaces the draft", async () => {
    vi.useFakeTimers();
    const draft = repeatedMentionDraft();
    const api = Object.assign(controller({ discover: async () => [], listWorkspaceFiles: async () => ({ paths: ["src/guide.md"], truncated: false, revision: "files" }) }), {
      readNewSessionDraft: vi.fn(async () => draft)
    });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await openMentionMenu(container);
    await act(async () => setInput(required(document.body.querySelector<HTMLInputElement>('input[role="combobox"]')), "guide"));
    await act(async () => required(document.body.querySelector<HTMLButtonElement>('[role="option"]')).click());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "@same @same @same @src/guide.md",
      inlineMentionRanges: [...draft.inlineMentionRanges!, { mentionId: "workspace:workspace-1:src/guide.md", from: 18, to: 31 }]
    }));
    const suggestion = required(container.querySelector<HTMLButtonElement>("[data-home-suggestion-id]"));
    const suggestionId = required(suggestion.dataset.homeSuggestionId);
    await act(async () => suggestion.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({
      text: `newTask.homeSuggestions.${suggestionId}.prompt`, mentions: [], inlineMentionRanges: []
    }));
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      text: `newTask.homeSuggestions.${suggestionId}.prompt`, mentions: [], inlineMentionRanges: []
    }), expect.anything());
    onSubmit.mockClear();
    await act(async () => required(latestEditorProps?.onDocumentChange)(plainTextToComposerDocument("@same"), false));
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ text: "@same", mentions: [], inlineMentionRanges: [] }), expect.anything());
  });

  it("keeps the full suggestion prompt in the draft when the current connection cannot submit", async () => {
    vi.useFakeTimers();
    const saveDraft = vi.fn(async () => undefined);
    const connected = controller({ discover: async () => [], saveDraft });
    const api = {
      ...connected,
      state: { ...connected.state, connectionState: "disconnected" as const }
    } as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    const suggestion = required(container.querySelector<HTMLButtonElement>("[data-home-suggestion-id]"));
    const suggestionId = required(suggestion.dataset.homeSuggestionId);

    await act(async () => suggestion.click());
    await flush();

    const prompt = `newTask.homeSuggestions.${suggestionId}.prompt`;
    expect(onSubmit).not.toHaveBeenCalled();
    expect(composerDocumentPlainText(latestEditorProps?.document)).toBe(prompt);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({
      text: prompt,
      editorDocument: plainTextToComposerDocument(prompt),
      mentions: [],
      inlineMentionRanges: []
    }));
  });

  it("retires the selected mention when voice replaces it with the same spelling and preserves other occurrences for first send", async () => {
    vi.useFakeTimers();
    renderVoiceSelection = true;
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const draft = repeatedMentionDraft();
    const api = Object.assign(controller({ discover: async () => [] }), {
      getVoiceInputCapabilities: vi.fn(async () => ({ support: "supported" })),
      readNewSessionDraft: vi.fn(async () => draft)
    });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    const textNode = required(container.querySelector('[data-testid="editor"]')?.firstChild);
    const selection = document.createRange(); selection.setStart(textNode, 0); selection.setEnd(textNode, 5);
    window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(selection);
    await act(async () => required(container.querySelector<HTMLButtonElement>('.voice-input-button button')).click());
    const capture = required(voiceCaptures.at(-1));
    await act(async () => sendButton(container).click());
    expect(capture.stop).toHaveBeenCalledOnce();
    await act(async () => capture.emit(voiceResult("@same")));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      text: "@same @same @same", mentions: draft.mentions,
      inlineMentionRanges: draft.inlineMentionRanges!.slice(1)
    }), expect.anything());
  });

  it.each(["before recovery", "after recovery"])("keeps a model removed from the catalog %s without choosing an available substitute", async (when) => {
    vi.useFakeTimers();
    const selectedModel: ModelView = {
      backendId: "backend-1", providerId: "source-one", providerName: "Source one", modelId: "original-model", name: "Original model",
      available: true, supportsImages: false, supportsFast: true, inputModalities: ["text"], outputModalities: ["text"],
      efforts: ["low", "high"], contextWindow: 8192, maximumOutputTokens: 2048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
    };
    const base = snapshot();
    const makeSnapshot = (missing: boolean): AppSnapshot => ({ ...base,
      backends: base.backends.map((backend) => ({ ...backend, authenticationState: "authenticated", capabilities: new Map([...backend.capabilities,
        ...["model.switch", "model.effort", "model.fast_mode"].map((name) => [name, { name, supported: true, options: [] }] as const)]) })),
      models: [...(missing ? [] : [selectedModel]), { ...selectedModel, modelId: "substitute-model", name: "Available substitute" }]
    });
    const original = controller({ discover: async () => [] });
    const api = { ...original, state: { ...original.state, snapshot: makeSnapshot(when === "before recovery") },
      readNewSessionDraft: vi.fn(async () => ({ ...restoredDraft(), nativeStart: { kind: "fresh" }, providerId: selectedModel.providerId, modelId: selectedModel.modelId, effort: "high", fastMode: true })),
      refreshProviderModels: vi.fn(async () => undefined)
    } as unknown as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(api, onSubmit);
    if (when === "after recovery") await rerender({ ...api, state: { ...api.state, snapshot: makeSnapshot(true) } });
    expect(sendButton(container).disabled).toBe(true);
    expect(container.querySelector('.composer__source-notice')?.textContent).toContain("original-model · source-one");
    expect(container.querySelector('.composer__source-notice')?.textContent).toContain("modelPicker.modelMissing");
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "source-one", modelId: "original-model", effort: "high", fastMode: true, text: "Continue this task" }));
    vi.mocked(api.refreshProviderModels).mockRejectedValueOnce(new Error("Source cannot be reached"));
    await act(async () => { buttonWithText(container, "modelPicker.checkSource").click(); buttonWithText(container, "modelPicker.checkSource").click(); });
    expect(api.refreshProviderModels).toHaveBeenCalledExactlyOnceWith("backend-1", "source-one", false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("modelPicker.sourceCheckFailed");
    await act(async () => buttonWithText(container, "modelPicker.checkSource").click());
    expect(api.refreshProviderModels).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    await rerender({ ...api, state: { ...api.state, snapshot: makeSnapshot(false) } });
    expect(sendButton(container).disabled).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "source-one", modelId: "original-model", effort: "high", fastMode: true }),
      expect.objectContaining({ text: "Continue this task" }), expect.anything());
  });

  it("recovers a native default without selecting another provider or automatically submitting the first input", async () => {
    vi.useFakeTimers();
    const base = snapshot();
    const makeSnapshot = (authenticationState: "expired" | "authenticated"): AppSnapshot => ({ ...base,
      backends: base.backends.map((backend) => ({ ...backend, authenticationState, capabilities: new Map([...backend.capabilities,
        ["model.switch", { name: "model.switch", supported: true, options: [] }]]) }))
    });
    const original = controller({ discover: async () => [] });
    const api = { ...original, state: { ...original.state, snapshot: makeSnapshot("expired") },
      readNewSessionDraft: vi.fn(async () => ({ ...restoredDraft(), nativeStart: { kind: "fresh" } })),
      refreshProviderModels: vi.fn(async () => undefined), refresh: vi.fn(async () => undefined)
    } as unknown as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(api, onSubmit);
    expect(sendButton(container).disabled).toBe(true);
    expect(container.querySelector('.composer__source-notice')?.textContent).toContain("settings.backendNativeDefault");
    expect(container.querySelector('.composer__source-notice')?.textContent).toContain("providerAuth.expired");
    await act(async () => buttonWithText(container, "modelPicker.checkSource").click());
    expect(api.refresh).toHaveBeenCalledOnce();
    expect(api.refreshProviderModels).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    await rerender({ ...api, state: { ...api.state, snapshot: makeSnapshot("authenticated") } });
    expect(sendButton(container).disabled).toBe(false);
    expect(container.querySelector('.composer__source-notice')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "", modelId: "", fastMode: false }),
      expect.objectContaining({ text: "Continue this task" }), expect.anything());
  });

  it("retains a disconnected draft model, authorizes its exact source and requires an explicit first send after recovery", async () => {
    vi.useFakeTimers();
    const selectedModel: ModelView = {
      backendId: "backend-1", providerId: "source-one", providerName: "Source one", modelId: "model-one", name: "Model one",
      available: false, supportsImages: false, supportsFast: true, inputModalities: ["text"], outputModalities: ["text"],
      efforts: ["low", "high"], contextWindow: 8192, maximumOutputTokens: 2048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
    };
    const provider: ProviderRuntimeView = {
      backendId: "backend-1", id: "source-one", name: "Source one", kind: "oauth", compatibility: "native",
      authenticationState: "expired", endpoint: "", ownerManaged: false, supportsLogin: true, loginMethods: ["deviceCode"],
      supportsLogout: true, supportsRefresh: true, credentialSurfaces: [], capabilities: new Set()
    };
    const base = snapshot();
    const makeSnapshot = (ready: boolean): AppSnapshot => ({ ...base,
      backends: base.backends.map((backend) => ({ ...backend, capabilities: new Map([...backend.capabilities,
        ["model.switch", { name: "model.switch", supported: true, options: [] }],
        ["model.effort", { name: "model.effort", supported: true, options: [] }],
        ["model.fast_mode", { name: "model.fast_mode", supported: true, options: [] }]]) })),
      models: [{ ...selectedModel, available: ready }], providers: [{ ...provider, authenticationState: ready ? "authenticated" : "expired" }]
    });
    const original = controller({ discover: async () => [] });
    const api = { ...original, state: { ...original.state, snapshot: makeSnapshot(false) },
      readNewSessionDraft: vi.fn(async () => ({ ...restoredDraft(), nativeStart: { kind: "fresh" }, providerId: provider.id, modelId: selectedModel.modelId, effort: "high", fastMode: true })),
      beginProviderLogin: vi.fn(async () => ({ id: "login-one", providerId: provider.id, method: "deviceCode", state: "completed", updatedAt: 1 })),
      refresh: vi.fn(async () => undefined)
    } as unknown as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(api, onSubmit);
    expect(container.querySelector('.composer__source-notice')?.textContent).toContain("Model one · Source one");
    expect(container.querySelector('.composer__source-notice')?.textContent).toContain("providerAuth.expired");
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: provider.id, modelId: selectedModel.modelId, effort: "high", fastMode: true, text: "Continue this task" }));
    await act(async () => buttonWithText(container, "providerLogin.signIn").click());
    await act(async () => buttonWithText(document.body, "providerLogin.start").click());
    expect(api.beginProviderLogin).toHaveBeenCalledExactlyOnceWith("backend-1", provider.id, "deviceCode");
    expect(api.refresh).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    await rerender({ ...api, state: { ...api.state, snapshot: makeSnapshot(true) } });
    expect(container.querySelector('.composer__source-notice')).toBeNull();
    expect(sendButton(container).disabled).toBe(false);
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Continue this task");
    await rerender({ ...api, state: { ...api.state, snapshot: makeSnapshot(false) } });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(api.beginProviderLogin).toHaveBeenCalledTimes(1);
    await rerender({ ...api, state: { ...api.state, snapshot: makeSnapshot(true) } });
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: provider.id, modelId: selectedModel.modelId, effort: "high", fastMode: true }),
      expect.objectContaining({ text: "Continue this task" }), expect.anything());
  });

  it.each(["cold", "open"] as const)("keeps the original shared Dialogue and its draft when the source becomes unavailable on a %s form", async entry => {
    vi.useFakeTimers();
    const base = snapshot();
    const selection = { kind: "dialogue", backendId: "received-backend" } as const;
    const model: ModelView = {
      backendId: selection.backendId, providerId: "received-provider", providerName: "Shared source", modelId: "received-model", name: "Shared model",
      available: true, supportsImages: false, supportsFast: false, inputModalities: ["text"], outputModalities: ["text"],
      efforts: [], contextWindow: 8192, maximumOutputTokens: 2048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD",
      source: { kind: "share", displayName: "Original computer", nodeId: "original-home", nodeName: "Original computer", nativeAdapterKind: "pi", groupMemberCount: 0, grouped: false }
    };
    const shared = { ...base.backends[0]!, id: selection.backendId, capabilities: new Map([...base.backends[0]!.capabilities,
      ["model.switch", { name: "model.switch", supported: true, options: [] }],
      ["model.remote_execution", { name: "model.remote_execution", supported: true, options: [] }]]) };
    const withShare = (ready: boolean): AppSnapshot => ({ ...base,
      backends: [...base.backends, { ...shared, health: ready ? "healthy" : "unavailable" }], models: ready ? [model] : [] });
    const draft: NewSessionLocalDraft = { ...restoredDraft(), selection, nativeStart: { kind: "fresh" }, providerId: model.providerId, modelId: model.modelId };
    const api = Object.assign(controller({ discover: async () => [], draft, snapshotValue: withShare(entry === "open") }), {
      providerSharing: { list: vi.fn(async () => create(ListProviderSharesResponseSchema, { received: [{
        joinId: "original-grant", backendId: selection.backendId, providerId: model.providerId, providerName: model.providerName, state: "paused"
      }] })) }
    }) as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(api, onSubmit);
    expect(sendButton(container).disabled).toBe(entry === "cold");
    if (entry === "open") await rerender({ ...api, state: { ...api.state, snapshot: withShare(false) } });
    expect(container.querySelector(".composer__source-notice")?.textContent).toContain("modelPicker.sharePaused");
    expect(sendButton(container).disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ selection, providerId: model.providerId,
      modelId: model.modelId, text: "Continue this task" }));
    await rerender({ ...api, state: { ...api.state, snapshot: withShare(true) } });
    expect(container.querySelector(".composer__source-notice")).toBeNull();
    expect(sendButton(container).disabled).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selection, providerId: model.providerId, modelId: model.modelId }),
      expect.objectContaining({ text: "Continue this task" }), expect.anything());
  });

  it("waits for the held capture's final success before first submission and cancels its send intent on target change", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const api = Object.assign(controller({ discover: async () => [] }), {
      getVoiceInputCapabilities: vi.fn(async () => ({ support: "supported" })),
      readNewSessionDraft: vi.fn(async () => ({ ...restoredDraft(), nativeStart: { kind: "fresh" }, text: "Existing:", editorDocument: plainTextToComposerDocument("Existing:") }))
    }) as unknown as AppController;
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    const start = async () => { await act(async () => required(container.querySelector<HTMLButtonElement>('.voice-input-button button')).click()); return required(voiceCaptures.at(-1)); };
    const first = await start();
    await act(async () => { sendButton(container).click(); sendButton(container).click(); });
    expect(first.stop).toHaveBeenCalledOnce(); expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => first.emit({ state: "submitting", session: { ...voiceResult("interim").session!, state: "refining", outcome: undefined } }));
    expect(container.querySelector('.voice-input-overlay[data-state="refining"]')).not.toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => first.emit(voiceResult("final")));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selection: { kind: "target", targetId: "target-1" } }), expect.objectContaining({ text: "Existing:final" }), expect.objectContaining({ ownerDocument: document, signal: expect.any(AbortSignal) }));
    const second = await start();
    await act(async () => sendButton(container).click());
    await act(async () => { const select = required(container.querySelector<HTMLSelectElement>(".new-task-context__control--target select")); select.value = "target:target-2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => second.emit(voiceResult("late")));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("Existing:final");
  });

  it("learns first-prompt voice corrections while fencing cancelled capture, target changes and task creation", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("MediaRecorder", class {});
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const adviceResults: Array<ReturnType<typeof deferred<VoiceInputDictionaryAdviceView>>> = [];
    const advice = vi.fn((_draft: unknown, _signal?: AbortSignal) => {
      const result = deferred<VoiceInputDictionaryAdviceView>();
      adviceResults.push(result);
      return result.promise;
    });
    const api = Object.assign(controller({ discover: async () => [] }), {
      getVoiceInputCapabilities: vi.fn(async () => ({ support: "supported" })),
      getVoiceInputDictionary: vi.fn(async () => ({ revision: 7n, syncEnabled: false, entries: [], candidates: [], suppressedAutomaticTerms: [], refinementTerms: [] })),
      applyVoiceInputDictionaryLearning: vi.fn(),
      adviseVoiceInputDictionaryEdit: advice,
      readNewSessionDraft: vi.fn(async () => ({ ...restoredDraft(), nativeStart: { kind: "fresh" }, text: "", editorDocument: emptyComposerDocument() })),
      createSession: vi.fn()
    }) as unknown as AppController;
    const { container, rerender } = await renderPage(api, onSubmit);
    const edit = async (text: string, isComposing = false) => {
      await act(async () => required(latestEditorProps?.onDocumentChange)(plainTextToComposerDocument(text), isComposing));
    };
    const startCapture = async () => {
      await act(async () => required(container.querySelector<HTMLButtonElement>('button[aria-label="voice.start"]')).click());
      return required(voiceCaptures.at(-1));
    };
    const dictionaryAdvice = (term: string): VoiceInputDictionaryAdviceView => ({ actions: [{ action: "addEntry", term, aliases: ["voice kit"], type: "productName", confidence: "high" }] });
    await flush();
    await act(async () => required(container.querySelector<HTMLButtonElement>('button[aria-label="voice.start"]')).click());
    expect(container.querySelector('.voice-input-overlay[data-state="starting"]')).not.toBeNull();
    expect(sendButton(container).disabled).toBe(false);
    const first = required(voiceCaptures[0]);
    await act(async () => first.emit({ state: "listening" }));
    await act(async () => required(container.querySelector<HTMLButtonElement>('button[aria-label="voice.stop"]')).click());
    expect(first.stop).toHaveBeenCalledOnce();
    await act(async () => first.emit(voiceResult("voice kit", "raw voice kit")));
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("voice kit");
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: "voice kit" }));
    expect(api.createSession).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(sendButton(container).disabled).toBe(false);
    expect(advice).not.toHaveBeenCalled();
    await edit("VoiceKit");
    await edit("VoiceKit unfinished", true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    expect(advice).not.toHaveBeenCalled();
    await edit("VoiceKit");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const refreshedAdvice = vi.fn(advice);
    await rerender({ ...api, state: { ...api.state }, adviseVoiceInputDictionaryEdit: refreshedAdvice });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(advice).toHaveBeenCalledOnce();
    expect(refreshedAdvice).toHaveBeenCalledOnce();
    expect(api.getVoiceInputCapabilities).toHaveBeenCalledOnce();
    expect(advice.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ beforeText: "voice kit", afterText: "VoiceKit", rawTranscriptText: "raw voice kit" }));
    await act(async () => required(adviceResults[0]).resolve(dictionaryAdvice("VoiceKit")));
    expect(api.applyVoiceInputDictionaryLearning).toHaveBeenCalledExactlyOnceWith(7n, dictionaryAdvice("VoiceKit").actions, expect.any(AbortSignal));

    const retired = await startCapture();
    await act(async () => retired.emit(voiceResult("sound kit")));
    await edit("VoiceKitSoundKit");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    expect(advice).toHaveBeenCalledTimes(2);
    const selection = required(container.querySelector<HTMLSelectElement>(".new-task-context__control--target select"));
    await act(async () => {
      selection.value = "target:target-2";
      selection.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(retired.dispose).toHaveBeenCalledOnce();
    expect(advice.mock.calls[1]?.[1]?.aborted).toBe(true);
    await act(async () => required(adviceResults[1]).resolve(dictionaryAdvice("SoundKit")));
    await act(async () => retired.emit(voiceResult("Must not replace the retained draft")));
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("VoiceKitSoundKit");
    expect(api.applyVoiceInputDictionaryLearning).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();

    const moved = await startCapture();
    await act(async () => {
      selection.value = "target:target-1";
      selection.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(moved.dispose).toHaveBeenCalledOnce();
    await act(async () => moved.emit(voiceResult("Late result from a different target")));
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("VoiceKitSoundKit");

    const cancelled = await startCapture();
    await act(async () => required(container.querySelector<HTMLElement>('[data-testid="editor"]')).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(cancelled.cancel).toHaveBeenCalledOnce();
    await act(async () => cancelled.emit(voiceResult("Cancelled result")));
    expect(composerDocumentPlainText(required(latestEditorProps?.document))).toBe("VoiceKitSoundKit");
    await edit("VoiceKitSoundKit updated");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    expect(advice).toHaveBeenCalledTimes(2);

    const submitted = await startCapture();
    await act(async () => submitted.emit(voiceResult("ship kit")));
    await edit("VoiceKitSoundKit updatedShipKit");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    expect(advice).toHaveBeenCalledTimes(3);
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ selection: { kind: "target", targetId: "target-1" } }), expect.objectContaining({ text: "VoiceKitSoundKit updatedShipKit" }), expect.objectContaining({ ownerDocument: document, isCurrent: expect.any(Function) }));
    expect(advice.mock.calls[2]?.[1]?.aborted).toBe(true);
    await act(async () => required(adviceResults[2]).resolve(dictionaryAdvice("ShipKit")));
    expect(api.applyVoiceInputDictionaryLearning).toHaveBeenCalledOnce();
  });

  it("lets a project-scoped route override the saved draft location without discarding the draft", async () => {
    const discover = vi.fn(async () => [candidate()]);
    const { container } = await renderPage(controller({ discover }), vi.fn().mockResolvedValue(undefined), "target-2");
    await flush();
    expect(container.querySelector<HTMLSelectElement>(".new-task-context__control--target select")?.value).toBe("target:target-2");
    expect(discover).toHaveBeenCalledWith("target-2", expect.any(AbortSignal));
  });

  it("lets the dialogue rail action override a saved project location", async () => {
    const discover = vi.fn(async () => [candidate()]);
    const { container } = await renderPage(controller({ discover }), vi.fn().mockResolvedValue(undefined), undefined, "backend-1");
    await flush();
    expect(container.querySelector<HTMLSelectElement>(".new-task-context__control--target select")?.value).toBe("dialogue:backend-1");
    expect(discover).not.toHaveBeenCalled();
  });

  it("keeps task naming out of the draft header", async () => {
    const { container } = await renderPage(controller({ discover: async () => [candidate()] }), vi.fn().mockResolvedValue(undefined));
    await flush();
    expect(container.querySelector(".new-task-context__control--name")).toBeNull();
    expect(container.querySelector('input[aria-label="session.taskName"]')).toBeNull();
  });

  it("does not discover native sessions until the user enters attach mode", async () => {
    const discovery = deferred<readonly NativeSessionCandidateView[]>();
    const discover = vi.fn((_targetId: string, _signal: AbortSignal) => discovery.promise);
    const draft = { ...restoredDraft(), nativeStart: { kind: "fresh" as const } };
    const { container } = await renderPage(controller({ discover, draft }), vi.fn().mockResolvedValue(undefined));

    await flush();
    expect(discover).not.toHaveBeenCalled();
    const startSelect = required(container.querySelector<HTMLSelectElement>(".new-task-context__control--native select"));
    await act(async () => setSelect(startSelect, "attach"));
    await flush();
    expect(discover).toHaveBeenCalledWith("target-1", expect.any(AbortSignal));
    const signal = discover.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);

    await act(async () => setSelect(startSelect, "fresh"));
    expect(signal?.aborted).toBe(true);
    await act(async () => discovery.resolve([candidate({ name: "Retired native task" })]));
    await flush();
    expect(container.textContent).not.toContain("Retired native task");
  });

  it("reviews an external Pi history and imports it while retaining the unsent draft", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const saveDraft = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
    const { container } = await renderPage(controller({ discover: async () => [candidate({ externalHistory: true })], saveDraft }), onSubmit);
    await flush();
    expect(container.textContent).toContain("session.piHistorySource");
    expect(sendButton(container).disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    const accept = buttonWithText(container, "session.importPiHistory");
    expect(accept.disabled).toBe(false);
    await act(async () => accept.click());
    expect(saveDraft).toHaveBeenCalledWith(expect.objectContaining({ text: "Continue this task" }));
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ selection: { kind: "target", targetId: "target-1" }, importHistoryOnly: true,
        nativeStart: { kind: "attach", reference: "native://restored" } }),
      expect.objectContaining({ text: "", attachments: [] }),
      expect.objectContaining({ preserveSourceDraft: true })
    );
  });

  it("blocks a restored native reference while discovery is loading and submits only after authoritative validation", async () => {
    const discovery = deferred<readonly NativeSessionCandidateView[]>();
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(controller({ discover: () => discovery.promise }), onSubmit);

    await flush();
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => discovery.resolve([candidate()]));
    await flush();
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ nativeStart: { kind: "attach", reference: "native://restored" } }),
      expect.objectContaining({ text: "Continue this task" }),
      expect.objectContaining({ ownerDocument: document, isCurrent: expect.any(Function) })
    );
  });

  it("loads the recursive workspace index for nested and post-500 mentions and discloses truncation", async () => {
    const index = deferred<{ readonly paths: readonly string[]; readonly truncated: boolean; readonly revision: string }>();
    const indexedPaths = [
      ...Array.from({ length: 501 }, (_, item) => `root-${item + 1}.ts`),
      "src/deep.ts"
    ];
    const { container } = await renderPage(controller({
      discover: async () => [candidate()],
      listWorkspaceFiles: () => index.promise
    }), vi.fn().mockResolvedValue(undefined));
    await flush();

    await openMentionMenu(container);
    expect(document.body.textContent).toContain("common.loading");
    await act(async () => index.resolve({ paths: indexedPaths, truncated: true, revision: "index-1" }));
    await flush();

    expect(latestEditorProps?.knownWorkspacePaths).toEqual(expect.arrayContaining(["root-501.ts", "src/deep.ts"]));
    const filter = required(document.body.querySelector<HTMLInputElement>('input[role="combobox"]'));
    await act(async () => setInput(filter, "deep.ts"));
    expect(document.body.textContent).toContain("src/deep.ts");
    expect(document.body.textContent).toContain("common.more");
  });

  it("keeps a workspace-index failure visible and retries it explicitly", async () => {
    const listWorkspaceFiles = vi.fn()
      .mockRejectedValueOnce(new Error("index unavailable"))
      .mockResolvedValueOnce({ paths: ["src/recovered.ts"], truncated: false, revision: "index-2" });
    const { container } = await renderPage(controller({
      discover: async () => [candidate()],
      listWorkspaceFiles
    }), vi.fn().mockResolvedValue(undefined));
    await flush();

    await openMentionMenu(container);
    expect(document.body.textContent).toContain("composer.mentionLoadFailed");
    await act(async () => buttonWithText(document.body, "common.retry").click());
    await flush();
    const filter = required(document.body.querySelector<HTMLInputElement>('input[role="combobox"]'));
    await act(async () => setInput(filter, "recovered"));
    expect(document.body.textContent).toContain("src/recovered.ts");
    expect(listWorkspaceFiles).toHaveBeenCalledTimes(2);
  });

  it("keeps send disabled after discovery fails and exposes an explicit retry", async () => {
    const discover = vi.fn()
      .mockRejectedValueOnce(new Error("Discovery unavailable"))
      .mockResolvedValueOnce([candidate()]);
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(controller({ discover }), onSubmit);

    await flush();
    expect(container.textContent).toContain("Discovery unavailable");
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => buttonWithText(container, "session.nativeRetry").click());
    await flush();
    expect(discover).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenNthCalledWith(1, "target-1", expect.any(AbortSignal));
    expect(discover).toHaveBeenNthCalledWith(2, "target-1", expect.any(AbortSignal));
    expect(discover.mock.calls[0]?.[1].aborted).toBe(true);
    expect(discover.mock.calls[1]?.[1]).not.toBe(discover.mock.calls[0]?.[1]);
    expect(sendButton(container).disabled).toBe(false);
  });

  it.each([
    ["missing", []],
    ["bound", [candidate({ boundSessionId: "task-existing" })]],
    ["error", [candidate({ state: "error" })]]
  ] as const)("clears a restored reference when the authoritative candidate is %s", async (label, candidates) => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const saveDraft = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(controller({ discover: async () => candidates, saveDraft }), onSubmit);

    await flush();
    expect(container.textContent).toContain("session.nativeSelectionUnavailable");
    if (label === "missing") expect(container.textContent).toContain("session.noNativeSessions");
    expect(sendButton(container).disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[name="new-task-native-session"]:checked')).toBeNull();
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each(["profile", "Backend generation"] as const)("retires a pending discovery immediately when the %s owner changes", async (ownerKind) => {
    const stale = deferred<readonly NativeSessionCandidateView[]>();
    const current = deferred<readonly NativeSessionCandidateView[]>();
    let discoveryCall = 0;
    const discover = vi.fn((_targetId: string, _signal: AbortSignal) =>
      discoveryCall++ === 0 ? stale.promise : current.promise);
    const first = controller({
      discover,
      profile: connectionProfile("profile-1", "server-1"),
      snapshotValue: snapshot(1)
    });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = await renderPage(first, onSubmit);
    await flush();

    const firstSignal = discover.mock.calls[0]?.[1];
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal?.aborted).toBe(false);
    const next = controller({
      discover,
      profile: ownerKind === "profile"
        ? connectionProfile("profile-2", "server-2")
        : connectionProfile("profile-1", "server-1"),
      snapshotValue: snapshot(ownerKind === "Backend generation" ? 2 : 1)
    });
    await rerender(next);

    expect(firstSignal?.aborted).toBe(true);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(sendButton(container).disabled).toBe(true);
    expect(container.textContent).not.toContain("Stale native task");

    await act(async () => current.resolve([candidate({ name: "Current native task" })]));
    await flush();
    expect(container.textContent).toContain("Current native task");
    expect(sendButton(container).disabled).toBe(false);

    await act(async () => stale.resolve([candidate({ name: "Stale native task" })]));
    await flush();
    expect(container.textContent).not.toContain("Stale native task");
    expect(container.textContent).toContain("Current native task");
  });

  it("retires the old Target result and requires an explicit selection after discovering the new Target", async () => {
    const stale = deferred<readonly NativeSessionCandidateView[]>();
    const current = deferred<readonly NativeSessionCandidateView[]>();
    const discover = vi.fn((targetId: string, _signal: AbortSignal) =>
      targetId === "target-1" ? stale.promise : current.promise);
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(controller({ discover }), onSubmit);
    await flush();

    const firstSignal = discover.mock.calls[0]?.[1];
    await act(async () => setSelect(targetSelect(container), "target:target-2"));
    await flush();
    expect(firstSignal?.aborted).toBe(true);
    expect(discover).toHaveBeenCalledTimes(1);
    const startSelect = required(container.querySelector<HTMLSelectElement>(".new-task-context__control--native select"));
    expect(startSelect.value).toBe("fresh");

    await act(async () => setSelect(startSelect, "attach"));
    await flush();
    expect(discover).toHaveBeenLastCalledWith("target-2", expect.any(AbortSignal));
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => current.resolve([candidate({
      reference: "native://target-2",
      name: "Target two native task",
      workspaceRoot: "/workspace-2"
    })]));
    await flush();
    expect(container.textContent).toContain("Target two native task");
    expect(sendButton(container).disabled).toBe(true);

    await act(async () => required(container.querySelector<HTMLInputElement>('input[name="new-task-native-session"]')).click());
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => stale.resolve([candidate({ name: "Stale native task" })]));
    await flush();
    expect(container.textContent).not.toContain("Stale native task");

    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { kind: "target", targetId: "target-2" },
        nativeStart: { kind: "attach", reference: "native://target-2" }
      }),
      expect.anything(),
      expect.anything()
    );
  });
});

describe("new-task worktree authority", () => {
  const code = { id: "code", revision: "a".repeat(64) }, docs = { id: "docs", revision: "b".repeat(64) };
  const profileProbe = async (targetId: string): Promise<TargetWorktreeProbeView> => ({
    targetId, eligibility: "eligible", repositoryRoot: "/project", canRefreshRemote: true,
    sparseProfiles: { defaultProfile: "code", unavailable: false, profiles: [
      { selection: code, label: "Code", pathCount: 2, summary: "Source and tests" }, { selection: docs, pathCount: 1 }
    ] }
  });
  const listBranches = async () => ["main", "release"].map(name => ({
    name, ref: "refs/heads/" + name, commit: "a".repeat(40), remote: false, current: name === "main"
  }));
  const profileSelect = (root: ParentNode) => required(root.querySelector<HTMLSelectElement>(".worktree-profile-field select"));

  it("isolates the worktree mode by paired device and registered directory, even for one repository", async () => {
    const first = connectionProfile("paired", "node");
    const api = controller({ discover: async () => [], profile: first,
      draft: freshWorktreeDraft(false), probe: profileProbe, listSources: listBranches });
    Object.assign(api, {
      setProjectWorktreeEnabled: async (key: string, enabled: boolean) => {
        Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences, key, enabled ? "immediate" : "main"));
      },
      getTargetWorktreeWorkspaceSummary: async (targetId: string) => ({
        targetId, eligibility: "eligible", repositoryRoot: "/project", linkedWorktrees: []
      })
    });
    const mount = async (profile: ConnectionProfile, serverPath: string) => {
      const current = { ...api, state: { ...api.state, activeProfile: profile, snapshot: { ...api.state.snapshot!,
        workspaces: api.state.snapshot!.workspaces.map(workspace => ({ ...workspace, serverPath })) } } };
      const { container, root } = await renderPage(current, vi.fn(async () => undefined));
      await flush();
      const trigger = required(container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger"));
      await act(async () => trigger.click());
      const toggle = required(container.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="worktreeBar.isolateToggle"]'));
      return { root, toggle, isolated: () => toggle.getAttribute("aria-checked") === "true" };
    };
    const original = await mount(first, "/project/docs");
    expect(original.isolated()).toBe(false);
    await act(async () => original.toggle.click());
    expect(original.isolated()).toBe(true);
    await unmountPage(original.root);
    for (const [profile, path] of [[{ ...first, deviceId: "replacement" }, "/project/docs"],
      [connectionProfile("other", "node-two"), "/project/docs"], [first, "/project/src"]] as const) {
      const other = await mount(profile, path);
      expect(other.isolated()).toBe(false);
      await unmountPage(other.root);
    }
    const restored = await mount(first, "/project/docs/");
    expect(restored.isolated()).toBe(true);
  });

  const computerMode = { mode: "immediate" as const, sequence: 3n, revision: "a".repeat(64),
    projectBinding: "d".repeat(64), atRepositoryRoot: true };

  it.each([false, true])("follows a computer checkout default only on a blank form (has input %s)", async dirty => {
    const changed = deferred<void>();
    const draft = freshWorktreeDraft(false);
    const api = controller({ discover: async () => [], listSources: listBranches,
      draft: dirty ? draft : { ...draft, text: "", editorDocument: emptyComposerDocument() },
      probe: async id => ({ ...await profileProbe(id), onDemandAvailable: true as const,
        sourcePreference: { revision: "c".repeat(64), sequence: 1n, projectBinding: computerMode.projectBinding },
        checkoutDefault: { ...computerMode, sequence: 0n, mode: "on-demand" as const } }) });
    const watch = vi.fn(async function* () {
      await changed.promise;
      yield { checkoutDefault: { ...computerMode, mode: "main" as const, revision: "b".repeat(64) } };
    });
    Object.assign(api, { watchTargetWorktreePreferences: watch });
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(api, submit);
    await flush();
    expect(worktreeCheckbox(container).checked).toBe(true);
    expect(watch).toHaveBeenCalledOnce();
    await act(async () => changed.resolve());
    expect(worktreeCheckbox(container).checked).toBe(dirty);
    expect(api.setNewTaskCheckoutDefault).not.toHaveBeenCalled();
    expect(api.setProjectWorktreeEnabled).not.toHaveBeenCalled();
    if (dirty) {
      await act(async () => sendButton(container).click());
      expect(submit.mock.calls[0]?.[0].worktree).toMatchObject({ onDemand: true, sourceRef: "refs/heads/main" });
    }
  });

  it("keeps an on-demand project choice independent from the global default and sends the selected scope", async () => {
    const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
    const api = controller({ discover: async () => [], profile: connectionProfile("paired", "node"),
      draft: freshWorktreeDraft(true), probe: async id => ({ ...await profileProbe(id), checkoutDefault: computerMode,
        sourcePreference: { revision: "e".repeat(64), projectBinding: computerMode.projectBinding, sequence: 0n },
        onDemandAvailable: true as const }),
      listSources: listBranches, saveDraft: save });
    const set = vi.fn<AppController["setWorktreePreference"]>(async (key, mode) => {
      Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences, key, mode));
    });
    const setDefault = vi.fn<AppController["setNewTaskCheckoutDefault"]>(async (_id, previous, mode) => ({
      ...previous, mode, sequence: previous.sequence + 1n, revision: mode === "main" ? "b".repeat(64) : "c".repeat(64)
    }));
    const echo = deferred<void>();
    Object.assign(api, {
      watchTargetWorktreePreferences: async function* () {
        await echo.promise;
        yield { checkoutDefault: { ...computerMode, mode: "on-demand", revision: "c".repeat(64), sequence: 5n } };
      },
      setNewTaskCheckoutDefault: setDefault,
      setWorktreePreference: set,
      setProjectWorktreeEnabled: (key: string, enabled: boolean) => set(key, enabled ? "immediate" : "main"),
      getTargetWorktreeWorkspaceSummary: async (targetId: string) => ({
        targetId, eligibility: "eligible", repositoryRoot: "/project", linkedWorktrees: []
      })
    });
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(api, submit);
    await flush();
    await act(async () => required(container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger")).click());
    const option = (group: string, name: string) => buttonWithText(required(container.querySelector(
      '[role="radiogroup"][aria-label="worktreeBar.' + group + '"]')), "worktreeBar." + name);
    await act(async () => option("timing", "onDemand").click());
    const key = worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace");
    expect(set).toHaveBeenLastCalledWith(key, "on-demand");
    expect(option("timing", "onDemand").getAttribute("aria-checked")).toBe("true");
    await act(async () => option("global", "main").click());
    expect(setDefault).toHaveBeenCalledExactlyOnceWith("target-1", computerMode, "main", expect.any(AbortSignal));
    expect(set).toHaveBeenCalledOnce();
    expect(option("timing", "onDemand").getAttribute("aria-checked")).toBe("true");
    await act(async () => buttonWithText(container, "worktreeBar.follow").click());
    expect(set).toHaveBeenLastCalledWith(key, "follow");
    expect(container.querySelector('[aria-label="worktreeBar.timing"]')).toBeNull();
    await act(async () => option("global", "onDemand").click());
    await act(async () => echo.resolve());
    expect(container.textContent).toContain("worktreeBar.following");
    expect(option("timing", "onDemand").getAttribute("aria-checked")).toBe("true");
    await vi.waitFor(() => expect(save.mock.lastCall?.[0].worktree).toMatchObject({ onDemand: true, sparseProfile: code }));
    await act(async () => sendButton(container).click());
    expect(submit.mock.calls[0]?.[0].worktree).toEqual({ sourceRef: "refs/heads/main", refreshRemote: false, onDemand: true, sparseProfile: code });
  });

  it("requires an explicit immediate choice when a saved on-demand mode is unavailable", async () => {
    const api = controller({ discover: async () => [], profile: connectionProfile("paired", "node"),
      draft: freshWorktreeDraft(true), worktreeEnabled: true, probe: profileProbe, listSources: listBranches });
    Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences,
      worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace"), "on-demand"));
    Object.assign(api, {
      setProjectWorktreeEnabled: vi.fn(async (key: string, enabled: boolean) => {
        Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences, key, enabled ? "immediate" : "main"));
      })
    });
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(api, submit);
    await flush();
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => buttonWithText(container, "worktreeBar.immediate").click());
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(submit.mock.calls[0]?.[0].worktree).toEqual({ sourceRef: "refs/heads/main", refreshRemote: false, sparseProfile: code });
  });

  it.each(["on", "off", "failed", "invalid"])("requests a worktree name only for the first submitted task text (%s)", async mode => {
    const api = controller({ discover: async () => [], profile: connectionProfile("paired", "node"),
      draft: freshWorktreeDraft(true), worktreeEnabled: true, probe: profileProbe, listSources: listBranches });
    Object.assign(api.state.preferences, { worktreeModelNaming: mode !== "off" });
    const suggestWorktreeName = vi.fn(async () => {
      if (mode === "failed") throw new Error("name unavailable");
      return mode === "invalid" ? "untrusted/path" : "fix-screen";
    });
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage({ ...api, suggestWorktreeName }, submit);
    await flush();
    expect(suggestWorktreeName).not.toHaveBeenCalled();
    await act(async () => sendButton(container).click());
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    if (mode !== "off") expect(suggestWorktreeName).toHaveBeenCalledExactlyOnceWith("target-1", 1n, "Continue this task", expect.anything());
    else expect(suggestWorktreeName).not.toHaveBeenCalled();
    expect(submit.mock.calls[0]?.[0].worktree).toEqual({ sourceRef: "refs/heads/main", refreshRemote: false,
      sparseProfile: code, ...(mode === "on" && { name: "fix-screen" }) });
    expect(submit.mock.calls[0]?.[1].text).toBe("Continue this task");
  });

  it("retires a pending worktree name with the original project and connection", async () => {
    const api = controller({ discover: async () => [], profile: connectionProfile("paired", "node"),
      draft: freshWorktreeDraft(true), worktreeEnabled: true, probe: profileProbe, listSources: listBranches });
    Object.assign(api.state.preferences, { worktreeModelNaming: true });
    let finish!: (name: string) => void;
    const suggestWorktreeName = vi.fn<NonNullable<AppController["suggestWorktreeName"]>>(() => new Promise(resolve => { finish = resolve; }));
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container, root } = await renderPage({ ...api, suggestWorktreeName }, submit);
    await flush();
    await act(async () => sendButton(container).click());
    await vi.waitFor(() => expect(suggestWorktreeName).toHaveBeenCalledOnce());
    await unmountPage(root);
    expect(suggestWorktreeName.mock.calls[0]?.[3].aborted).toBe(true);
    finish("other-project");
    await flush();
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses the project default sparse profile and retains the chosen scope through branch changes and submission", async () => {
    const save = vi.fn(async (_draft: NewSessionLocalDraft) => undefined);
    const api = controller({ discover: async () => [], profile: connectionProfile("paired", "node"),
      draft: freshWorktreeDraft(true), worktreeEnabled: true, probe: profileProbe, listSources: listBranches, saveDraft: save });
    const remember = vi.fn(async () => undefined);
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage({ ...api, setProjectWorktreeProfile: remember }, submit);
    await flush();
    expect(profileSelect(container).value).toBe("code");
    expect(container.textContent).toContain("Source and tests");
    await act(async () => setSelect(profileSelect(container), "docs"));
    expect(remember).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/u), docs);
    await act(async () => setSelect(worktreeSourceSelect(container), "refs/heads/release"));
    await act(async () => worktreeRefreshCheckbox(container).click());
    expect(profileSelect(container).value).toBe("docs");
    await vi.waitFor(() => expect(save.mock.lastCall?.[0].worktree).toMatchObject({ sparseProfile: docs }));
    await act(async () => sendButton(container).click());
    expect(submit.mock.calls[0]?.[0].worktree).toEqual({ sourceRef: "refs/heads/release", refreshRemote: true, sparseProfile: docs });
  });

  it("rechecks the original sparse profile after reconnect without carrying over the branch or borrowing another pairing", async () => {
    const profile = connectionProfile("profile", "server");
    const draft = freshWorktreeDraft(true, "refs/heads/release", true);
    let changed = false;
    const api = controller({ discover: async () => [], profile, worktreeEnabled: true, listSources: listBranches,
      draft: { ...draft, worktree: { ...draft.worktree!, sparseProfile: docs } },
      probe: async id => {
        const probe = { ...await profileProbe(id), checkoutDefault: computerMode };
        return changed ? { ...probe, sparseProfiles: { ...probe.sparseProfiles!, profiles: probe.sparseProfiles!.profiles.slice(0, 1) } } : probe;
      } });
    const { container, rerender } = await renderPage(api, vi.fn().mockResolvedValue(undefined));
    await flush();
    expect(profileSelect(container).value).toBe("docs");
    changed = true;
    const state = { ...api.state, connectionGeneration: 2 };
    await rerender({ ...api, state });
    await flush();
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/main");
    expect(worktreeRefreshCheckbox(container).checked).toBe(false);
    expect(profileSelect(container).value).toBe("?");
    expect(sendButton(container).disabled).toBe(true);
    await rerender({ ...api, state: { ...state, activeProfile: { ...profile, deviceId: "replacement" } } });
    await flush();
    expect(profileSelect(container).value).toBe("code");
  });

  it.each(["changed", "unreadable", "unsupported"] as const)("blocks a %s sparse profile until an explicit new choice", async state => {
    const draft = freshWorktreeDraft(true);
    const api = controller({ discover: async () => [], worktreeEnabled: true, listSources: listBranches,
      draft: { ...draft, worktree: { ...draft.worktree!, sparseProfile: { ...code, revision: "c".repeat(64) } } },
      probe: async id => {
        const value = await profileProbe(id);
        return state === "changed" ? value : { ...value,
          sparseProfiles: state === "unsupported" ? undefined : { unavailable: true, profiles: [] } };
      }
    });
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(api, submit);
    await flush();
    expect(sendButton(container).disabled).toBe(true);
    expect(profileSelect(container).value).toBe("?");
    await act(async () => setSelect(profileSelect(container), state === "changed" ? "code" : ""));
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(submit.mock.calls[0]?.[0].worktree).toEqual({ sourceRef: "refs/heads/main", refreshRemote: false,
      ...(state === "changed" && { sparseProfile: code }) });
  });

  it("keeps the explicit full choice above the sparse profile default on draft hydration", async () => {
    const draft = freshWorktreeDraft(true);
    const api = controller({ discover: async () => [], worktreeEnabled: true, listSources: listBranches, probe: profileProbe,
      draft: { ...draft, worktree: { ...draft.worktree!, sparseProfile: null } } });
    const submit = vi.fn().mockResolvedValue(undefined);
    const { container } = await renderPage(api, submit);
    await flush();
    expect(profileSelect(container).value).toBe("");
    await act(async () => sendButton(container).click());
    expect(submit.mock.calls[0]?.[0].worktree).not.toHaveProperty("sparseProfile");
  });

  it.each([
    [false, true],
    [true, false]
  ] as const)("uses the committed %s preference instead of a stale route draft value", async (committed, staleDraft) => {
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(staleDraft),
      worktreeEnabled: committed,
      probe: async (targetId) => ({ targetId, eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }),
      listSources: async () => [{ ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true }]
    });
    const { container } = await renderPage(api, vi.fn(async () => undefined));
    await flush();

    expect(worktreeCheckbox(container).checked).toBe(committed);
  });

  it.each(["notGitRepository", "alreadyLinked", "gitNotFound"] as const)("keeps the ON preference but creates a plain task after %s is confirmed", async (eligibility) => {
    const probe = vi.fn(async (targetId: string): Promise<TargetWorktreeProbeView> => ({ targetId, eligibility, canRefreshRemote: false }));
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true),
      worktreeEnabled: true,
      probe
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    expect(container.querySelector(".new-task-worktree")).toBeNull();
    expect(api.state.preferences.worktreeModeByProject[worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace")]).toBe("immediate");
    expect(api.setNewTaskCheckoutDefault).not.toHaveBeenCalled();
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());

    expect(probe).toHaveBeenCalledWith("target-1", expect.any(AbortSignal));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("worktree");
  });

  it("does not run a local worktree probe for a Remote target or apply the retained preference", async () => {
    const base = snapshot();
    const remoteSnapshot: AppSnapshot = {
      ...base,
      targets: base.targets.map((target) => target.id === "target-1"
        ? { ...target, remoteWorkspace: { kind: "ssh", hostTargetId: "target-1", hostId: "remote-1", workspaceRoot: "/srv/project" } }
        : target)
    };
    const probe = vi.fn(async (): Promise<TargetWorktreeProbeView> => {
      throw new Error("must not inspect a Remote path locally");
    });
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true),
      snapshotValue: remoteSnapshot,
      worktreeEnabled: true,
      probe
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    expect(probe).not.toHaveBeenCalled();
    expect(container.querySelector(".new-task-worktree")).toBeNull();
    expect(api.state.preferences.worktreeModeByProject[worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace")]).toBe("immediate");
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("worktree");
  });

  it.each(["unavailable", "unsafe"] as const)("fails closed on %s, retries the exact Target, and submits the calibrated source", async (eligibility) => {
    const probe = vi.fn<(targetId: string) => Promise<TargetWorktreeProbeView>>()
      .mockResolvedValueOnce({ targetId: "target-1", eligibility, canRefreshRemote: false })
      .mockResolvedValueOnce({ targetId: "target-1", eligibility: "eligible", currentBranch: "main", canRefreshRemote: true });
    const sources: readonly WorktreeSourceView[] = [
      { ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true },
      { ref: "refs/remotes/origin/topic", commit: "b".repeat(40), name: "origin/topic", remote: true, current: false }
    ];
    const listSources = vi.fn(async () => sources);
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true, "refs/heads/stale", true),
      worktreeEnabled: true,
      probe,
      listSources
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    expect(sendButton(container).disabled).toBe(true);
    expect(container.textContent).toContain(`worktree.ineligible.${eligibility}`);
    await act(async () => buttonWithText(container, "worktree.retry").click());
    await flush();

    expect(probe).toHaveBeenCalledTimes(2);
    expect(listSources).toHaveBeenCalledExactlyOnceWith("target-1", expect.any(AbortSignal));
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/main");
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      setSelect(worktreeSourceSelect(container), "refs/remotes/origin/topic");
      worktreeRefreshCheckbox(container).click();
    });
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      worktree: { sourceRef: "refs/remotes/origin/topic", refreshRemote: true }
    }), expect.anything(), expect.anything());
  });

  it("keeps probe failures and mismatched responses closed until an exact retry succeeds", async () => {
    const probe = vi.fn<(targetId: string) => Promise<TargetWorktreeProbeView>>()
      .mockRejectedValueOnce(new Error("probe transport failed"))
      .mockResolvedValueOnce({ targetId: "target-2", eligibility: "eligible", canRefreshRemote: false })
      .mockResolvedValueOnce({ targetId: "target-1", eligibility: "eligible", currentBranch: "main", canRefreshRemote: false });
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true),
      worktreeEnabled: true,
      probe,
      listSources: async () => [{ ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true }]
    });
    const { container } = await renderPage(api, vi.fn(async () => undefined));
    await flush();

    expect(sendButton(container).disabled).toBe(true);
    expect(container.textContent).toContain("probe transport failed");
    await act(async () => buttonWithText(container, "worktree.retry").click());
    await flush();
    expect(sendButton(container).disabled).toBe(true);
    expect(container.textContent).toContain("worktree.probeTargetMismatch");
    await act(async () => buttonWithText(container, "worktree.retry").click());
    await flush();
    expect(sendButton(container).disabled).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("blocks Send until an ON preference write commits", async () => {
    const saving = deferred<void>();
    let api!: AppController;
    const setPreference = vi.fn(async (enabled: boolean) => {
      await saving.promise;
      Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences,
        worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace"), enabled ? "immediate" : "main"));
    });
    api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(false),
      probe: async (targetId) => ({ targetId, eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }),
      listSources: async () => [{ ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true }],
      setWorktreeEnabled: setPreference
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    await act(async () => worktreeCheckbox(container).click());
    expect(setPreference).toHaveBeenCalledExactlyOnceWith(true);
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => saving.resolve());
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
    }));
  });

  it("keeps the plain draft sendable when an ON preference write fails", async () => {
    const setPreference = vi.fn(async () => { throw new Error("preference write failed"); });
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(false),
      probe: async (targetId) => ({ targetId, eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }),
      listSources: async () => [{ ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true }],
      setWorktreeEnabled: setPreference
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    await act(async () => worktreeCheckbox(container).click());
    await flush();
    expect(worktreeCheckbox(container).checked).toBe(false);
    expect(container.textContent).toContain("preference write failed");
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("worktree");
  });

  it("keeps the explicit OFF escape available while probing and blocks plain Send until that write commits", async () => {
    const saving = deferred<void>();
    const probing = deferred<TargetWorktreeProbeView>();
    let api!: AppController;
    const setPreference = vi.fn(async (enabled: boolean) => {
      await saving.promise;
      Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences,
        worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace"), enabled ? "immediate" : "main"));
    });
    api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true),
      worktreeEnabled: true,
      probe: async () => probing.promise,
      setWorktreeEnabled: setPreference
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    expect(worktreeCheckbox(container).disabled).toBe(false);
    await act(async () => worktreeCheckbox(container).click());
    expect(setPreference).toHaveBeenCalledExactlyOnceWith(false);
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => saving.resolve());
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("worktree");

    await act(async () => probing.resolve({ targetId: "target-1", eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }));
  });

  it("keeps the open project worktree dialog through an opt-out before the probe settles", async () => {
    const probing = deferred<TargetWorktreeProbeView>();
    const loadingSources = deferred<readonly WorktreeSourceView[]>();
    const saving = deferred<void>();
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true),
      worktreeEnabled: true,
      profile: connectionProfile("original", "node"),
      probe: async () => probing.promise,
      listSources: async () => loadingSources.promise
    });
    const setProject = vi.fn(async (key: string, enabled: boolean) => {
      await saving.promise;
      Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences, key, enabled ? "immediate" : "main"));
    });
    Object.assign(api, {
      setProjectWorktreeEnabled: setProject,
      getTargetWorktreeWorkspaceSummary: async (targetId: string) => ({
        targetId, eligibility: "eligible", repositoryRoot: "/workspace", linkedWorktrees: []
      })
    });
    const { container } = await renderPage(api, vi.fn(async () => undefined));
    await flush();
    const trigger = container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger")!;
    await act(async () => trigger.click());
    const dialog = container.querySelector<HTMLElement>(".new-task-branch-popover")!;
    const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
    const toggle = dialog.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="worktreeBar.isolateToggle"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(search);

    await act(async () => toggle.click());
    expect(setProject).toHaveBeenCalledExactlyOnceWith(worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace"), false);
    expect(sendButton(container).disabled).toBe(true);
    expect(toggle.isConnected).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => saving.resolve());
    expect(sendButton(container).disabled).toBe(false);
    expect(api.setNewTaskCheckoutDefault).not.toHaveBeenCalled();
    expect(trigger.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);
    expect(dialog.querySelector<HTMLButtonElement>(".new-task-branch-popover__manage-btn")!.disabled).toBe(true);
    await act(async () => toggle.click());
    expect(setProject).toHaveBeenCalledTimes(1);

    await act(async () => probing.resolve({ targetId: "target-1", eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }));
    expect(toggle.disabled).toBe(true);
    expect(trigger.disabled).toBe(true);
    await act(async () => loadingSources.resolve([
      { ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true }
    ]));
    await flush();
    expect(container.querySelector(".new-task-branch-popover")).toBe(dialog);
    expect(document.activeElement).toBe(search);
    expect(toggle.isConnected).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);
    expect(trigger.disabled).toBe(false);
    expect(dialog.textContent).toContain("main");
  });

  const releaseSources: readonly WorktreeSourceView[] = [
    { ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true },
    { ref: "refs/heads/release", commit: "b".repeat(40), name: "release", remote: false, current: false }
  ];

  it("reclaims Worktree authority for a rehydrated draft on the same connection and Target", async () => {
    const probe = vi.fn(async (targetId: string) => ({ targetId, eligibility: "eligible" as const, canRefreshRemote: false }));
    const api = controller({
      discover: async () => [], draft: freshWorktreeDraft(true, "refs/heads/main"), worktreeEnabled: true, probe,
      listSources: async () => releaseSources
    });
    const onSubmit = vi.fn(async () => undefined);
    const { container, rerender } = await renderPage(api, onSubmit);
    await flush();
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/main");
    const previousCalls = probe.mock.calls.length;
    vi.mocked(api.readNewSessionDraft).mockResolvedValueOnce(freshWorktreeDraft(true, "refs/heads/release"));
    // Explicitly opening the already selected Target rehydrates without changing the owner key.
    await rerender(api, "target-1");
    await flush();
    expect(probe.mock.calls.length).toBeGreaterThan(previousCalls);
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/release");
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      selection: { kind: "target", targetId: "target-1" }, worktree: { sourceRef: "refs/heads/release", refreshRemote: false }
    }), expect.anything(), expect.anything());
  });

  it("persists the selected branch through workspace preparation and retries without sending before validation", async () => {
    vi.useFakeTimers();
    const preparation = deferred<void>();
    const catalog = deferred<readonly WorktreeSourceView[]>();
    const draft = freshWorktreeDraft(true, "refs/heads/release", true);
    const probe = vi.fn<(targetId: string) => Promise<TargetWorktreeProbeView>>()
      .mockResolvedValueOnce({ targetId: "target-1", eligibility: "unavailable", canRefreshRemote: false })
      .mockResolvedValueOnce({ targetId: "target-1", eligibility: "eligible", currentBranch: "main", canRefreshRemote: true });
    const api = controller({ discover: async () => [], draft, worktreeEnabled: true, probe,
      prepareWorkspace: () => preparation.promise, listSources: () => catalog.promise });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await act(async () => { await vi.advanceTimersByTimeAsync(420); });
    expect(probe).not.toHaveBeenCalled();
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ worktree: draft.worktree }));
    expect(sendButton(container).disabled).toBe(true);

    await act(async () => preparation.resolve());
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => buttonWithText(container, "worktree.retry").click());
    expect(api.listTargetWorktreeSources).toHaveBeenCalledExactlyOnceWith("target-1", expect.any(AbortSignal));
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => catalog.resolve(releaseSources));
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/release");
    expect(worktreeRefreshCheckbox(container).checked).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      worktree: { sourceRef: "refs/heads/release", refreshRemote: true }
    }), expect.anything(), expect.anything());
  });

  it("requires an explicit replacement when the saved source is absent from the project's branch catalog", async () => {
    vi.useFakeTimers();
    const draft = freshWorktreeDraft(true, "refs/heads/release", true);
    const api = controller({ discover: async () => [], draft, worktreeEnabled: true,
      probe: async targetId => ({ targetId, eligibility: "eligible", currentBranch: "main", canRefreshRemote: true }),
      listSources: async () => releaseSources.filter(source => source.current) });
    Object.assign(api, {
      getTargetWorktreeWorkspaceSummary: async (targetId: string) => ({ targetId, eligibility: "eligible", linkedWorktrees: [] })
    });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await act(async () => { await vi.advanceTimersByTimeAsync(420); });
    expect(container.querySelector(".new-task-worktree__recovery")?.textContent).toContain("refs/heads/release");
    expect(api.saveNewSessionDraft).toHaveBeenLastCalledWith(expect.objectContaining({ worktree: draft.worktree }));
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => sendButton(container).click());
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => buttonWithText(container, "worktree.source main").click());
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
    }), expect.anything(), expect.anything());
  });

  it.each(["requested Target", "pairing", "connection generation", "Target revision"] as const)(
    "does not reuse a restored source after a change of %s even if the same branch exists", async change => {
      const profile = connectionProfile("profile", "server");
      const api = controller({ discover: async () => [], profile, draft: freshWorktreeDraft(true, "refs/heads/release", true),
        worktreeEnabled: true, probe: async targetId => ({ targetId, eligibility: "eligible", currentBranch: "main", canRefreshRemote: true,
          checkoutDefault: computerMode }),
        listSources: async () => releaseSources });
      const onSubmit = vi.fn(async () => undefined);
      const { container, rerender } = await renderPage(api, onSubmit);
      expect(worktreeSourceSelect(container).value).toBe("refs/heads/release");
      if (change === "requested Target") await rerender(api, "target-2");
      else if (change === "pairing") await rerender({ ...api, state: { ...api.state, activeProfile: { ...profile, deviceId: "replacement" } } });
      else if (change === "connection generation") await rerender({ ...api, state: { ...api.state, connectionGeneration: 2 } });
      else await rerender({ ...api, state: { ...api.state, snapshot: { ...api.state.snapshot,
        targets: api.state.snapshot.targets.map(target => ({ ...target, revision: 2n })) } } });
      await flush();
      expect(worktreeSourceSelect(container).value).toBe("refs/heads/main");
      expect(worktreeRefreshCheckbox(container).checked).toBe(false);
      await act(async () => sendButton(container).click());
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        selection: { kind: "target", targetId: change === "requested Target" ? "target-2" : "target-1" },
        worktree: { sourceRef: "refs/heads/main", refreshRemote: false }
      }), expect.anything(), expect.anything());
    });

  it("retires the worktree popover and its one-time choice when a new connection reuses a Target ID", async () => {
    const probe = vi.fn(async (targetId: string) => ({ targetId, eligibility: "eligible" as const, canRefreshRemote: false }));
    const api = controller({ discover: async () => [], draft: freshWorktreeDraft(true), worktreeEnabled: true, probe });
    Object.assign(api, {
      getTargetWorktreeWorkspaceSummary: async (targetId: string) => ({ targetId, eligibility: "eligible", linkedWorktrees: [] })
    });
    const { container, rerender } = await renderPage(api, vi.fn(async () => undefined));
    await flush();
    await act(async () => container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__clear")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".new-task-worktree-capsule__trigger")!.click());
    const oldDialog = container.querySelector<HTMLElement>(".new-task-branch-popover")!;
    expect(oldDialog.textContent).toContain("worktreeBar.mainOnceBanner");
    const previousCalls = probe.mock.calls.length;
    await rerender({ ...api, state: { ...api.state, connectionGeneration: 2 } });
    await flush();
    expect(probe.mock.calls.length).toBeGreaterThan(previousCalls);
    expect(oldDialog.isConnected).toBe(false);
    expect(container.querySelector(".new-task-branch-popover")).toBeNull();
    expect(container.querySelector(".new-task-worktree-bar")?.getAttribute("data-worktree-mode")).toBe("new");
  });

  it("does not let an unrelated pending preference write block a confirmed-ineligible Target", async () => {
    const saving = deferred<void>();
    let api!: AppController;
    const setPreference = vi.fn(async (enabled: boolean) => {
      await saving.promise;
      Object.assign(api.state.preferences, withWorktreePreference(api.state.preferences,
        worktreePreferenceKey(extensionSettingsProfileKey(api.state.activeProfile!), "/workspace"), enabled ? "immediate" : "main"));
    });
    api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(false),
      probe: async (targetId) => targetId === "target-1"
        ? { targetId, eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }
        : { targetId, eligibility: "notGitRepository", canRefreshRemote: false },
      listSources: async () => [{ ref: "refs/heads/main", commit: "a".repeat(40), name: "main", remote: false, current: true }],
      setWorktreeEnabled: setPreference
    });
    const onSubmit = vi.fn<(session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>>(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    await act(async () => worktreeCheckbox(container).click());
    expect(sendButton(container).disabled).toBe(true);
    await act(async () => setSelect(targetSelect(container), "target:target-2"));
    await flush();

    expect(container.querySelector(".new-task-worktree")).toBeNull();
    expect(sendButton(container).disabled).toBe(false);
    await act(async () => sendButton(container).click());
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("worktree");

    await act(async () => saving.resolve());
  });

  it("retires a late probe and source catalog when the Target changes", async () => {
    const targetOne = deferred<TargetWorktreeProbeView>();
    const probe = vi.fn((targetId: string) => targetId === "target-1"
      ? targetOne.promise
      : Promise.resolve({ targetId, eligibility: "eligible" as const, currentBranch: "develop", canRefreshRemote: false }));
    const listSources = vi.fn(async (targetId: string): Promise<readonly WorktreeSourceView[]> => [{
      ref: `refs/heads/${targetId === "target-1" ? "main" : "develop"}`,
      commit: (targetId === "target-1" ? "a" : "b").repeat(40),
      name: targetId === "target-1" ? "main" : "develop",
      remote: false,
      current: true
    }]);
    const api = controller({
      discover: async () => [],
      draft: freshWorktreeDraft(true, "refs/heads/main"),
      worktreeEnabled: true,
      probe,
      listSources
    });
    const onSubmit = vi.fn(async () => undefined);
    const { container } = await renderPage(api, onSubmit);
    await flush();

    await act(async () => setSelect(targetSelect(container), "target:target-2"));
    await flush();
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/develop");
    await act(async () => targetOne.resolve({ targetId: "target-1", eligibility: "eligible", currentBranch: "main", canRefreshRemote: false }));
    await flush();
    expect(listSources).toHaveBeenCalledTimes(1);
    expect(worktreeSourceSelect(container).value).toBe("refs/heads/develop");

    await act(async () => sendButton(container).click());
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      selection: { kind: "target", targetId: "target-2" },
      worktree: { sourceRef: "refs/heads/develop", refreshRemote: false }
    }), expect.anything(), expect.anything());
  });
});

async function renderPage(
  controllerValue: AppController,
  onSubmit: (session: DelayedNewSessionDraft, input: ComposerDraft) => Promise<void>,
  initialTargetId?: string,
  initialDialogueBackendId?: string,
  capture?: { regionCaptureAttachment: import("../new-session-flow.js").RegionCaptureTaskAttachment; onRegionCaptureConsumed(id: string): void }
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const rerender = async (nextController: AppController, targetId = initialTargetId) => act(async () => root.render(<NewSessionPage
    controller={nextController}
    snapshot={nextController.state.snapshot}
    initialTargetId={targetId}
    initialDialogueBackendId={initialDialogueBackendId}
    {...capture}
    navigationOpen
    t={(key) => key}
    onOpenNavigation={vi.fn()}
    onClose={vi.fn()}
    onSubmit={onSubmit}
  />));
  await rerender(controllerValue);
  return { container, root, rerender };
}

async function unmountPage(root: Root): Promise<void> {
  const index = roots.indexOf(root);
  if (index >= 0) roots.splice(index, 1);
  await act(async () => root.unmount());
}

function controller(options: {
  readonly discover: (targetId: string, signal: AbortSignal) => Promise<readonly NativeSessionCandidateView[]>;
  readonly draft?: NewSessionLocalDraft;
  readonly saveDraft?: (draft: NewSessionLocalDraft) => Promise<void>;
  readonly listWorkspaceFiles?: () => Promise<{ readonly paths: readonly string[]; readonly truncated: boolean; readonly revision: string }>;
  readonly prepareWorkspace?: (targetId: string, expectedRevision: bigint, signal: AbortSignal) => Promise<void>;
  readonly snapshotValue?: AppSnapshot;
  readonly worktreeEnabled?: boolean;
  readonly probe?: (targetId: string, signal: AbortSignal) => Promise<TargetWorktreeProbeView>;
  readonly listSources?: (targetId: string, signal: AbortSignal) => Promise<readonly WorktreeSourceView[]>;
  readonly setWorktreeEnabled?: (enabled: boolean) => Promise<void>;
  readonly profile?: ConnectionProfile;
}): AppController {
  const activeProfile = options.profile ?? (options.probe || options.worktreeEnabled !== undefined
    ? connectionProfile("project-profile", "project-computer") : undefined);
  const modes = activeProfile && options.worktreeEnabled !== undefined ? Object.fromEntries(
    (options.snapshotValue ?? snapshot()).workspaces.map(row => [
      worktreePreferenceKey(extensionSettingsProfileKey(activeProfile), row.serverPath), options.worktreeEnabled ? "immediate" : "main"
    ])) : {};
  return {
    state: {
      connectionState: "connected",
      route: { kind: "newSession" },
      effectiveLocale: "en",
      navigationRevision: 1,
      snapshot: options.snapshotValue ?? snapshot(),
      ...(activeProfile && { activeProfile }),
      preferences: {
        locale: "en",
        composerSendShortcut: "enter",
        worktreeModeByProject: modes
      }
    },
    readNewSessionDraft: vi.fn(async () => options.draft ?? restoredDraft()),
    saveNewSessionDraft: vi.fn(options.saveDraft ?? (async () => undefined)),
    prepareTargetWorkspace: vi.fn(options.prepareWorkspace ?? (async () => undefined)),
    discoverNativeSessions: vi.fn(options.discover),
    probeTargetWorktree: vi.fn(options.probe ?? (async () => ({
      targetId: "target-1",
      eligibility: "unavailable",
      canRefreshRemote: false
    }))),
    listTargetWorktreeSources: vi.fn(options.listSources ?? (async () => [])),
    listWorkspaceFiles: vi.fn(options.listWorkspaceFiles ?? (async () => ({ paths: [], truncated: false, revision: "index-empty" }))),
    setNewTaskCheckoutDefault: vi.fn(),
    setProjectWorktreeEnabled: vi.fn((_key: string, enabled: boolean) => options.setWorktreeEnabled?.(enabled) ?? Promise.resolve())
  } as unknown as AppController;
}

function snapshot(backendGeneration = 1): AppSnapshot {
  const initial = emptySnapshot();
  return {
    ...initial,
    settings: { ...initial.settings, voiceInput: { ...initial.settings.voiceInput, refinementEnabled: true } },
    backends: [{
      id: "backend-1",
      name: "Backend",
      version: "1",
      health: "healthy",
      instanceGeneration: backendGeneration,
      capabilities: new Map([
        ["input.text", { name: "input.text", supported: true, options: [] }],
        ["input.mention", { name: "input.mention", supported: true, options: ["workspace_file", "resource"] }],
        ["session.discovery", { name: "session.discovery", supported: true, options: [] }],
        ["session.resume", { name: "session.resume", supported: true, options: [] }]
      ])
    }],
    targets: [{
      id: "target-1",
      backendId: "backend-1",
      name: "Project",
      workspaceId: "workspace-1",
      revision: 1n,
      workspaceName: "Project",
      trusted: true,
      pinned: false,
      archived: false
    }, {
      id: "target-2",
      backendId: "backend-1",
      name: "Second project",
      workspaceId: "workspace-2",
      revision: 1n,
      workspaceName: "Second project",
      trusted: true,
      pinned: false,
      archived: false
    }],
    workspaces: [{
      id: "workspace-1",
      targetId: "target-1",
      name: "Project",
      kind: "userProject",
      serverPath: "/workspace",
      trusted: true,
      dirty: false,
      revision: "workspace-1",
      entries: []
    }, {
      id: "workspace-2",
      targetId: "target-2",
      name: "Second project",
      kind: "userProject",
      serverPath: "/workspace-2",
      trusted: true,
      dirty: false,
      revision: "workspace-2",
      entries: []
    }]
  };
}

function connectionProfile(id: string, serverId: string): ConnectionProfile {
  return {
    id,
    deviceId: `device-${id}`,
    serverId,
    name: id,
    origin: `https://${id}.example`
  };
}

function restoredDraft(): NewSessionLocalDraft {
  return {
    selection: { kind: "target", targetId: "target-1" },
    nativeStart: { kind: "attach", reference: "native://restored" },
    providerId: "",
    modelId: "",
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    text: "Continue this task",
    editorDocument: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Continue this task" }] }]
    },
    mentions: [],
    inlineMentionRanges: [],
    attachments: []
  };
}

function freshWorktreeDraft(enabled: boolean, sourceRef?: string, refreshRemote = false): NewSessionLocalDraft {
  return {
    ...restoredDraft(),
    nativeStart: { kind: "fresh" },
    worktree: { enabled, ...(sourceRef === undefined ? {} : { sourceRef }), refreshRemote }
  };
}

function repeatedMentionDraft(): NewSessionLocalDraft {
  const mentions: readonly ComposerMentionDraft[] = [
    { id: "workspace:second", kind: "workspace", reference: "second.ts", label: "same", token: "@same", workspaceId: "workspace-1" },
    { id: "workspace:first", kind: "workspace", reference: "first.ts", label: "same", token: "@same", workspaceId: "workspace-1" }
  ];
  return { ...restoredDraft(), nativeStart: { kind: "fresh" }, text: "@same @same @same",
    editorDocument: plainTextToComposerDocument("@same @same @same"), mentions,
    inlineMentionRanges: [
      { mentionId: "workspace:first", from: 0, to: 5 },
      { mentionId: "workspace:second", from: 6, to: 11 },
      { mentionId: "workspace:first", from: 12, to: 17 }
    ]
  };
}

function historicalSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "history-one",
    backendId: "backend-1",
    targetId: "target-1",
    name: "Prior task",
    state: "idle",
    pinned: false,
    archived: false,
    generation: 1n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    updatedAt: 1,
    ...overrides
  };
}

function candidate(overrides: Partial<NativeSessionCandidateView> = {}): NativeSessionCandidateView {
  return {
    id: "native-1",
    reference: "native://restored",
    name: "Restored native task",
    workspaceRoot: "/workspace",
    messageCount: 3,
    modifiedAt: 1,
    state: "ready",
    ...overrides
  };
}

function browserComment(id: string, markerNumber: number): BrowserCommentDraftItem {
  return {
    id,
    markerNumber,
    pageUrl: `https://example.com/${id}`,
    target: { kind: "element", point: { x: 12, y: 24 }, viewport: { width: 800, height: 600 } },
    comment: id,
    screenshot: { id: `${id}-screenshot`, kind: "image", file: new File([id], `${id}.png`, { type: "image/png" }) }
  };
}

function voiceResult(text: string, rawTranscriptText?: string): VoiceMediaSessionUpdate {
  return { state: "done", session: {
    id: "voice-draft", state: "done", outcome: "success", nextChunkSequence: 1n,
    acceptedAudioBytes: 0, acceptedAudioDurationMs: 0, createdAt: 0, updatedAt: 0,
    recoveryAttempts: 0, stallWarning: false,
    result: { text, source: "stable", salvaged: false, ...(rawTranscriptText === undefined ? {} : { rawTranscriptText }) }
  } };
}

function sendButton(container: ParentNode): HTMLButtonElement {
  return required(container.querySelector<HTMLButtonElement>('button.send-button'));
}

function buttonWithText(container: ParentNode, text: string): HTMLButtonElement {
  return required([...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === text));
}

function targetSelect(container: ParentNode): HTMLSelectElement {
  return required(container.querySelector<HTMLSelectElement>(".new-task-context__control--target select"));
}

function worktreeCheckbox(container: ParentNode): HTMLInputElement {
  return required(container.querySelector<HTMLInputElement>('.new-task-worktree__toggle input[type="checkbox"]'));
}

function worktreeSourceSelect(container: ParentNode): HTMLSelectElement {
  return required(container.querySelector<HTMLSelectElement>(".new-task-worktree__options select"));
}

function worktreeRefreshCheckbox(container: ParentNode): HTMLInputElement {
  return required(container.querySelector<HTMLInputElement>('.new-task-worktree__refresh input[type="checkbox"]'));
}

function setSelect(select: HTMLSelectElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

async function openMentionMenu(container: ParentNode): Promise<void> {
  await act(async () => required(container.querySelector<HTMLButtonElement>('button[aria-label="common.add"]')).click());
  await flush();
  const mention = required([...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((button) => button.textContent?.includes("composer.mention") === true));
  await act(async () => mention.click());
  await flush();
}

function setInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected value");
  return value;
}
