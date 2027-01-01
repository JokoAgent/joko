// @vitest-environment jsdom
import type { JSONContent } from "@tiptap/core";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import type { DraftCheckpoint } from "@joko/connection-transport";
import { ComposerDraftStateSchema, pairedDraftBytes, PairedComposerDraftSchema, PersonalDevelopmentDoctorRunSchema, PersonalDevelopmentStateSchema } from "@joko/contracts";
import { sha256HexSync } from "../web-crypto.js";
import { attachRegionCapture } from "../region-capture-composer.js";
import { act, createRef, forwardRef, useImperativeHandle, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { remapComposerInlineMentionReplacement } from "../composer-mention-ranges.js";
import { appendQuoteToComposerDocument, composerDocumentPlainText, composerDocumentQuotes, plainTextToComposerDocument } from "../composer-quote-document.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { GAMEPAD_SKILL_EVENT } from "../gamepad-client.js";
import { emptySnapshot, type BackendView, type ComposerDraft, type ComposerInlineMentionRange, type ModelView, type ObjectiveView, type ExtensionCatalogEntryView, type RuntimeCommandView, type SessionView } from "../model.js";
import { replaceComposerDocumentTextRange } from "./composer-inline-mention.js";
import { ExtensionHostUiScope } from "./ExtensionHostUi.js";
import { Composer, type PrepareRewindDraft, type RewindDraftContinuation } from "./Composer.js";
import type { ObjectiveDialogHandoffRequest } from "./ObjectiveIndicator.js";
import { WORKSPACE_ENTRY_DRAG_MIME, encodeWorkspaceEntryDragPayload } from "./workspace-tree-state.js";

const editorHarness = vi.hoisted(() => ({
  caret: 0,
  restoredCaret: undefined as number | undefined,
  routeDropActions: [] as Array<Record<string, unknown>>
}));

vi.mock("./composer-inline-mention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./composer-inline-mention.js")>();
  return {
    ...actual,
    composerCaretTextOffset: (root: HTMLElement | null) => root?.ownerDocument.activeElement?.getAttribute("data-mock-composer-editor") === "true"
      ? editorHarness.caret
      : undefined,
    setComposerCaretTextOffset: (root: HTMLElement | null, _selection: Selection | null, offset: number) => {
      editorHarness.caret = offset;
      editorHarness.restoredCaret = offset;
      const editor = root?.ownerDocument.querySelector<HTMLTextAreaElement>('[data-mock-composer-editor="true"]') ?? null;
      editor?.setSelectionRange(Math.min(offset, editor.value.length), Math.min(offset, editor.value.length));
      return editor !== null;
    }
  };
});

vi.mock("./ComposerRichTextEditor.js", () => ({
  ComposerRichTextEditor: forwardRef(function MockComposerRichTextEditor(props: {
    readonly document: JSONContent;
    readonly editable: boolean;
    readonly onDocumentChange: (
      document: JSONContent,
      isComposing: boolean,
      mapRanges: (ranges: readonly ComposerInlineMentionRange[]) => readonly ComposerInlineMentionRange[]
    ) => void;
    readonly onKeyDown: (event: KeyboardEvent, document: JSONContent) => boolean;
  }, forwardedRef) {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(forwardedRef, () => ({
      focus: (position?: "start" | "end") => {
        const editor = textareaRef.current;
        if (editor === null) return;
        editor.focus();
        if (position !== undefined) {
          const offset = position === "start" ? 0 : editor.value.length;
          editorHarness.caret = offset;
          editorHarness.restoredCaret = offset;
          editor.setSelectionRange(offset, offset);
        }
      },
      focusFromBlankSurface: () => textareaRef.current?.focus(),
      editPastedText: () => false,
      insertRouteReference: () => false,
      routeReferenceDrop: (action: Record<string, unknown>) => {
        editorHarness.routeDropActions.push(action);
        return true;
      }
    }), []);
    return <textarea
      ref={textareaRef}
      data-mock-composer-editor="true"
      className="composer-rich-editor__content"
      aria-label="Draft"
      readOnly={!props.editable}
      value={composerDocumentPlainText(props.document)}
      onInput={(event) => {
        const nextText = event.currentTarget.value;
        const previousText = composerDocumentPlainText(props.document);
        const splice = singleTextSplice(previousText, nextText);
        editorHarness.caret = event.currentTarget.selectionStart ?? nextText.length;
        const nextDocument = replaceComposerDocumentTextRange(
          props.document,
          splice.from,
          splice.to,
          splice.replacement
        ) ?? plainTextToComposerDocument(nextText);
        props.onDocumentChange(
          nextDocument,
          (event.nativeEvent as InputEvent).isComposing,
          (ranges) => remapComposerInlineMentionReplacement(
            ranges,
            splice.from,
            splice.to,
            splice.replacement.length
          )
        );
      }}
      onKeyDown={(event) => {
        if (props.onKeyDown(event.nativeEvent, props.document)) event.preventDefault();
      }}
    />;
  })
}));

const roots: Root[] = [];
const rafCallbacks: FrameRequestCallback[] = [];
const baseSession: SessionView = {
  id: "task-one",
  backendId: "backend-one",
  targetId: "target-one",
  name: "Task one",
  state: "idle",
  pinned: false,
  archived: false,
  generation: 1n,
  fastMode: false,
  permissionMode: "ask",
  planMode: false,
  updatedAt: 0
};
const baseTarget = {
  id: baseSession.targetId,
  revision: 1n,
  backendId: baseSession.backendId,
  name: "Target one",
  workspaceId: "workspace-one",
  workspaceName: "Workspace",
  trusted: true,
  pinned: false,
  archived: false
};
const commands: readonly RuntimeCommandView[] = [{
  id: "deploy",
  name: "deploy",
  description: "Deploy an exact build",
  source: "skill",
  inputMode: "text",
  resourceId: "resource-skill",
  loaded: true
}];

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    rafCallbacks.push(callback);
    return rafCallbacks.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  editorHarness.caret = 0;
  editorHarness.restoredCaret = undefined;
  editorHarness.routeDropActions.splice(0);
});

afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  window.localStorage.clear();
  rafCallbacks.splice(0);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([["win32", false], ["darwin", false], ["linux", false], ["win32", true]] as const)(
  "starts the screenshot from its image-capable task menu on %s and keeps it unsent with pending send %s", async (platform, sending) => {
  vi.useFakeTimers();
  const start = vi.fn(async (_owner: string, _key: string) => true);
  vi.stubGlobal("jokoDesktop", { platform, capabilities: [], regionCapture: { startForDraft: start } });
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL() { return "blob:region"; }
    static override revokeObjectURL() {}
  });
  const view = await mount(draft("edited text"));
  const action = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent?.includes("composer.captureHere"));
  await act(async () => view.add().click());
  expect(action()).toBeUndefined();
  await act(async () => view.add().click());
  const model: ModelView = { ...personalDevelopmentModel, supportsImages: true, inputModalities: ["text", "image"] };
  const backend = { ...view.backend, capabilities: new Map([...view.backend.capabilities,
    ["input.image", { name: "input.image", supported: true, options: [], maximumItems: 5 }] as const]) };
  await view.render({ ...baseSession, model }, view.api, backend);
  await act(async () => view.add().click());
  if (platform === "linux") { expect(action()).toBeUndefined(); return; }
  expect(action()).toBeDefined();
  await act(async () => action()!.click());
  expect(start).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1_100));
  expect(start).toHaveBeenCalledOnce();
  const [owner, draftKey] = start.mock.calls[0]!;
  const file = new File(["captured"], "selection.png", { type: "image/png" });
  if (sending) {
    let finish!: () => void;
    vi.mocked(view.api.send).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => view.send().click());
    expect(view.api.send).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.objectContaining({ text: "edited text", attachments: [] }),
      { expectedGeneration: baseSession.generation });
    const incoming = attachRegionCapture({ doc: document, owner, draftKey, image: { id: "region", file, kind: "image" }, current: () => true });
    await act(async () => vi.advanceTimersByTimeAsync(29_800));
    expect(document.querySelector(".attachment-chip")).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(await incoming).toBe("inserted");
    expect(document.querySelector(".attachment-chip")?.textContent).toContain(file.name);
    await act(async () => finish());
    await settleActions(view.actions);
    await act(async () => vi.advanceTimersByTimeAsync(850));
    expect(view.api.send).toHaveBeenCalledOnce();
    expect(view.drafts.get(baseSession.id)).toMatchObject({ text: "", attachments: [{ file, kind: "image" }] });
    return;
  }
  await act(async () => {
    expect(await attachRegionCapture({ doc: document, owner, draftKey, image: { id: "region", file, kind: "image" },
      current: () => true })).toBe("inserted");
  });
  await act(async () => vi.advanceTimersByTimeAsync(850));
  expect(view.drafts.get(baseSession.id)).toMatchObject({ text: "edited text", attachments: [{ file, kind: "image" }] });
  expect(view.api.send).not.toHaveBeenCalled();
});

it("acknowledges the edited draft after an existing task resumes in the same connection", async () => {
  vi.useFakeTimers();
  const view = await mount(draft(""));
  const prewarmSession = vi.fn<NonNullable<AppController["prewarmSession"]>>(async () => undefined);
  const controller = { ...view.api, prewarmSession };
  const capabilities = new Map(view.backend.capabilities);
  capabilities.set("session.prewarm", { name: "session.prewarm", supported: true, options: [] });
  const backend = { ...view.backend, capabilities };
  await view.render(baseSession, controller, backend);
  const text = "Continue the original task";
  await input(view.editor(), text, text.length);

  await view.render({ ...baseSession, generation: 2n }, controller, backend);
  expect(view.editor().value).toBe(text);
  await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(prewarmSession).toHaveBeenCalledExactlyOnceWith(baseSession.id, undefined, expect.any(AbortSignal), 2n);
  const request = prewarmSession.mock.calls[0]?.[2];
  expect(request?.aborted).toBe(false);

  await view.render({ ...baseSession, generation: 3n }, {
    ...controller,
    state: { ...controller.state, connectionGeneration: 2 }
  }, backend);
  await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(request?.aborted).toBe(true);
  expect(view.editor().value).toBe(text);
  expect(prewarmSession).toHaveBeenCalledOnce();
  expect(view.api.send).not.toHaveBeenCalled();
});

it("keeps editor transactions from replacing a draft while its owner is still reading it", async () => {
  vi.useFakeTimers();
  const view = await mount(draft("Previous task draft"));
  const outgoingEdit = "Unsaved edit";
  await input(view.editor(), outgoingEdit, outgoingEdit.length);
  expect(view.api.saveDraft).not.toHaveBeenCalled();
  const read = Promise.withResolvers<Awaited<ReturnType<AppController["readDraftSnapshot"]>>>();
  const readDraftSnapshot = vi.fn(() => read.promise);
  await view.render(baseSession, { ...view.api, readDraftSnapshot });
  expect(view.api.saveDraft).toHaveBeenLastCalledWith(baseSession.id, expect.objectContaining({ text: outgoingEdit }));
  expect(readDraftSnapshot).toHaveBeenCalledExactlyOnceWith(baseSession.id);
  expect(view.editor().readOnly).toBe(true);
  expect(view.editor().value).toBe("");

  await input(view.editor(), "", 0);
  await act(async () => read.resolve({ revision: 2, draft: draft("Saved task draft") }));
  expect(view.editor().readOnly).toBe(false);
  expect(view.editor().value).toBe("Saved task draft");

  const edited = "Saved task draft, edited";
  await input(view.editor(), edited, edited.length);
  expect(view.editor().value).toBe(edited);
});

it.each(["during hydration", "before the focus frame", "collapsed"] as const)(
  "respects the timeline selection %s when a saved task draft arrives",
  async timing => {
    const view = await mount(draft("Previous task draft"));
    const read = Promise.withResolvers<Awaited<ReturnType<AppController["readDraftSnapshot"]>>>();
    const controller = { ...view.api, readDraftSnapshot: vi.fn(() => read.promise) };
    await view.render(baseSession, controller, undefined, undefined, undefined, true);
    expect(view.editor().readOnly).toBe(true);
    const reply = document.body.appendChild(document.createElement("article"));
    const text = reply.appendChild(document.createTextNode("A Pi plugin reply"));
    const selection = document.getSelection()!;
    if (timing === "during hydration") selection.setBaseAndExtent(text, 1, text, 12);
    await act(async () => read.resolve({ revision: 2, draft: draft("Saved task draft") }));
    if (timing === "before the focus frame") selection.setBaseAndExtent(text, 12, text, 1);
    if (timing === "collapsed") selection.collapse(text, 1);
    expect(document.activeElement).toBe(document.body);
    await flushAnimationFrames();
    expect(view.editor().readOnly).toBe(false);
    expect(view.editor().value).toBe("Saved task draft");
    if (timing === "collapsed") {
      expect(document.activeElement).toBe(view.editor());
    } else {
      expect(document.activeElement).toBe(document.body);
      expect(selection.toString()).toBe(" Pi plugin ");
    }
    expect(view.api.send).not.toHaveBeenCalled();
    selection.removeAllRanges();
  }
);

it.each(["pending read", "scheduled frame", "released pointer"] as const)(
  "preserves the start of a reply drag across composer hydration (%s)",
  async timing => {
    const view = await mount(draft("Previous task draft"));
    const read = Promise.withResolvers<Awaited<ReturnType<AppController["readDraftSnapshot"]>>>();
    const controller = { ...view.api, readDraftSnapshot: vi.fn(() => read.promise) };
    await view.render(baseSession, controller, undefined, undefined, undefined, true);
    const reply = document.body.appendChild(document.createElement("article"));
    reply.dataset.selectionQuoteBody = "answer";
    const text = reply.appendChild(document.createTextNode("A Pi plugin reply"));
    const selection = document.getSelection()!;
    const start = () => {
      reply.dispatchEvent(Object.assign(new MouseEvent("pointerdown", { button: 0, buttons: 1, bubbles: true }), { pointerId: 7 }));
      selection.collapse(text, 1);
    };
    const finish = () => document.dispatchEvent(Object.assign(new MouseEvent("pointerup", { bubbles: true }), { pointerId: 7 }));
    if (timing === "pending read") start();
    await act(async () => read.resolve({ revision: 2, draft: draft("Original draft") }));
    if (timing !== "pending read") start();
    if (timing === "released pointer") finish();
    expect(selection.isCollapsed).toBe(true);
    await flushAnimationFrames();
    expect(view.editor().value).toBe("Original draft");
    if (timing === "released pointer") {
      expect(document.activeElement).toBe(view.editor());
    } else {
      expect(document.activeElement).toBe(document.body);
      expect(selection.anchorNode).toBe(text);
      expect(selection.anchorOffset).toBe(1);
      selection.extend(text, 12);
      finish();
      expect(selection.toString()).toBe(" Pi plugin ");
    }
    expect(view.api.send).not.toHaveBeenCalled();
    selection.removeAllRanges();
    reply.remove();
  }
);

it("restores an empty composer with one conditional save and no delayed autosave or Send", async () => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  const restore = await act(async () => view.rewindDraftRef.current!(() => true));
  expect(restore).toBeDefined();
  expect(view.api.saveDraft).not.toHaveBeenCalled();
  expect(view.compareAndSave).not.toHaveBeenCalled();

  await act(async () => restore!("Earlier user input\nSecond line"));
  expect(view.editor().value).toBe("Earlier user input\nSecond line");
  expect(view.compareAndSave).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.objectContaining({ text: "Earlier user input\nSecond line" }), 1);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(view.api.saveDraft).not.toHaveBeenCalled();
  expect(view.api.send).not.toHaveBeenCalled();
});

it.each(["editor", "durable draft"] as const)("keeps later input in the %s after preparing rewind recovery", async (destination) => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  const restore = await act(async () => view.rewindDraftRef.current!(() => true));
  expect(restore).toBeDefined();
  if (destination === "editor") await input(view.editor(), "Later user input", 16);
  else view.writeElsewhere("Later user input");

  await act(async () => restore!("Earlier user input"));
  if (destination === "editor") {
    expect(view.editor().value).toBe("Later user input");
    expect(view.compareAndSave).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(500));
  } else {
    expect(view.editor().value).toBe("");
    expect(view.compareAndSave).toHaveBeenCalledOnce();
  }
  expect(view.drafts.get(baseSession.id)?.text).toBe("Later user input");
});

it("keeps an occupied composer outside the rewind draft recovery", async () => {
  const view = await mountRewindDraft(draft("Keep the current draft"));
  await expect(view.rewindDraftRef.current!(() => true)).resolves.toBeUndefined();
  expect(view.compareAndSave).not.toHaveBeenCalled();
  expect(view.editor().value).toBe("Keep the current draft");
});

it("preserves another window's saved input when an empty composer has a pending hydration autosave", async () => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  view.writeElsewhere("Draft saved in another window");

  await expect(view.rewindDraftRef.current!(() => true)).resolves.toBeUndefined();
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(view.api.saveDraft).not.toHaveBeenCalled();
  expect(view.compareAndSave).not.toHaveBeenCalled();
  expect(view.drafts.get(baseSession.id)?.text).toBe("Draft saved in another window");
});

it("retires the prepared rewind draft when the composer changes tasks", async () => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  const restore = await act(async () => view.rewindDraftRef.current!(() => true));
  expect(restore).toBeDefined();

  await view.render({ ...baseSession, id: "task-two" });
  await act(async () => restore!("Earlier user input"));
  expect(view.compareAndSave).not.toHaveBeenCalled();
  expect(view.editor().value).toBe("second task");
  expect(view.drafts.get(baseSession.id)?.text).toBe("");
});

it.each([true, false])("uses the original empty draft revision on a confirmed replacement: unchanged=%s", async unchanged => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  let revision: number | undefined;
  await act(async () => view.rewindDraftRef.current!(() => true, value => { revision = value; }));
  expect(revision).toBe(1);
  const generation = baseSession.generation + 2n;
  const finish = vi.fn();
  const readGeneration = vi.fn(async () => generation);
  const intent: RewindDraftContinuation = { revision: revision!, text: "Earlier user input", sourceGeneration: baseSession.generation,
    isCurrent: () => true, finish };
  if (!unchanged) view.writeElsewhere("A different saved draft");
  await view.render({ ...baseSession, generation }, undefined, undefined, undefined, intent);
  await act(async () => vi.advanceTimersByTimeAsync(500));
  if (unchanged) expect(view.api.saveDraft).not.toHaveBeenCalled();
  await view.render({ ...baseSession, generation }, undefined, undefined, undefined, { ...intent, confirmation: { generation, readGeneration } });
  expect(view.editor().value).toBe(unchanged ? "Earlier user input" : "A different saved draft");
  expect(readGeneration).toHaveBeenCalledTimes(unchanged ? 1 : 0);
  expect(view.compareAndSave).toHaveBeenCalledTimes(unchanged ? 1 : 0);
  expect(finish).toHaveBeenCalledOnce();
  expect(view.api.send).not.toHaveBeenCalled();
});

it("inserts a bound skill only from the current task runtime catalog without sending", async () => {
  const view = await mount(draft("Please "));
  const target = document.querySelector<HTMLElement>("[data-gamepad-skill]");
  expect(target).not.toBeNull();
  const binding = { kind: "skill", serverId: "server-one", resourceId: "resource-skill", name: "Review" };
  await act(async () => { target!.dispatchEvent(new CustomEvent(GAMEPAD_SKILL_EVENT, { detail: binding })); await Promise.resolve(); });
  await vi.waitFor(() => expect(view.editor().value).toBe("Please /deploy"));
  expect(view.api.listCommands).toHaveBeenCalledExactlyOnceWith("task-one");
  expect(view.api.send).not.toHaveBeenCalled();

  vi.mocked(view.api.listCommands).mockResolvedValueOnce([]);
  await act(async () => { target!.dispatchEvent(new CustomEvent(GAMEPAD_SKILL_EVENT, { detail: binding })); await Promise.resolve(); });
  await vi.waitFor(() => expect(document.querySelector("[role='alert']")?.textContent).toContain("settings.gamepad.skillInputUnavailable"));
  expect(view.editor().value).toBe("Please /deploy");
});

it("keeps an on-demand draft local until it is a direct prompt and restores commands after checkout", async () => {
  const view = await mount(draft("/learn"));
  const worktree = {
    leaseId: "project", workspaceId: "checkout", workingPath: "/checkout", repositoryRoot: "/project",
    branch: "task", sourceRef: "main", sourceCommit: "a".repeat(40), sourceStrategy: "explicit" as const,
    sourceRefreshed: false, state: "active" as const, acquiredAt: 1, updatedAt: 1
  };
  await view.render({ ...baseSession, worktree: { ...worktree, checkoutPending: true } });
  expect(view.send().disabled).toBe(true);
  await act(async () => view.send().click());
  await settleActions(view.actions);
  expect(view.editor().value).toBe("/learn");
  expect(view.api.listCommands).not.toHaveBeenCalled();
  expect(view.api.startSkillLearning).not.toHaveBeenCalled();
  expect(view.api.send).not.toHaveBeenCalled();
  await input(view.editor(), "Read the project", 16);
  expect(view.send().disabled).toBe(false);
  await act(async () => view.send().click());
  await settleActions(view.actions);
  expect(view.api.send).toHaveBeenCalledTimes(1);
  await view.render({ ...baseSession, generation: 2n, worktree });
  await input(view.editor(), "/learn", 6);
  await act(async () => view.send().click());
  await settleActions(view.actions);
  expect(view.api.startSkillLearning).toHaveBeenCalledTimes(1);
  expect(view.api.send).toHaveBeenCalledTimes(1);
});

it("starts application-owned learning from the current task or free text without sending a user message", async () => {
  const fromTask = await mount(draft("/learn"));
  await act(async () => fromTask.send().click());
  await settleActions(fromTask.actions);

  expect(fromTask.api.listCommands).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.any(AbortSignal));
  expect(fromTask.api.startSkillLearning).toHaveBeenCalledExactlyOnceWith({
    requestId: expect.any(String),
    targetId: baseSession.targetId,
    sourceSessionId: baseSession.id,
    instruction: ""
  }, expect.any(AbortSignal));
  expect(fromTask.api.send).not.toHaveBeenCalled();
  expect(fromTask.api.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "distillation-task" });
  expect(fromTask.editor().value).toBe("");
  expect(fromTask.drafts.get(baseSession.id)?.text).toBe("");

  const fromText = await mount(draft("/learn  turn this checklist into a skill "));
  await act(async () => fromText.send().click());
  await settleActions(fromText.actions);
  expect(fromText.api.startSkillLearning).toHaveBeenCalledExactlyOnceWith({
    requestId: expect.any(String),
    targetId: baseSession.targetId,
    instruction: "turn this checklist into a skill"
  }, expect.any(AbortSignal));
  expect(fromText.api.send).not.toHaveBeenCalled();
});

it("runs the personal development doctor without enqueueing a user input or creating a coding task", async () => {
  const view = await mountPersonalDevelopment(draft("/joko-make-doctor"));
  await act(async () => view.send().click()); await settleActions(view.actions);
  expect(view.api.startPersonalDevelopmentDoctor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mode: "check", sessionId: baseSession.id, targetId: baseSession.targetId, request: ""
  }), expect.any(String), expect.any(AbortSignal));
  expect(view.api.send).not.toHaveBeenCalled(); expect(view.api.startPersonalDevelopmentTask).not.toHaveBeenCalled();
  expect(view.editor().value).toBe(""); expect(view.api.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "doctor-session" });
});

it("opens personal development preflight and submits prepare doctor only after explicit model confirmation", async () => {
  const view = await mountPersonalDevelopment(draft("/joko-make Add a keyboard shortcut"));
  await act(async () => view.send().click()); await settleActions(view.actions);
  const form = document.querySelector<HTMLFormElement>(".personal-development-task-form");
  expect(form).not.toBeNull(); expect(form?.querySelector("textarea")?.value).toBe("Add a keyboard shortcut");
  expect(view.api.startPersonalDevelopmentDoctor).not.toHaveBeenCalled();
  const submit = form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await vi.waitFor(() => expect(submit.disabled).toBe(false));
  await act(async () => { submit.click(); await Promise.resolve(); }); await settleActions(view.actions);
  expect(view.api.startPersonalDevelopmentDoctor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "prepare", sessionId: baseSession.id,
    targetId: baseSession.targetId, providerId: "personal-provider", modelId: "personal-model", request: "Add a keyboard shortcut" }), expect.any(String), expect.any(AbortSignal));
  expect(view.api.send).not.toHaveBeenCalled(); expect(view.api.startPersonalDevelopmentTask).not.toHaveBeenCalled();
});

it.each(["joko-make", "joko-make-doctor"])("keeps an exact loaded /%s Skill in the runtime command lane", async name => {
  const text = `/${name}${name === "joko-make" ? " Add a shortcut" : ""}`;
  const view = await mountPersonalDevelopment(draft(text));
  vi.mocked(view.api.listCommands).mockResolvedValueOnce([{ id: `skill-${name}`, name, description: "Loaded command", source: "skill", inputMode: "text", loaded: true }]);
  await act(async () => view.send().click()); await settleActions(view.actions);
  expect(view.api.send).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.objectContaining({ text }), { expectedGeneration: baseSession.generation });
  expect(view.api.startPersonalDevelopmentDoctor).not.toHaveBeenCalled(); expect(document.querySelector(".personal-development-task-form")).toBeNull();
});

it("rejects personal command attachments and ignores a doctor reply after the source composer changes task", async () => {
  const attachment = { id: "personal-evidence", kind: "file" as const, file: new File(["evidence"], "evidence.txt", { type: "text/plain" }) };
  const blocked = await mountPersonalDevelopment({ ...draft("/joko-make-doctor"), attachments: [attachment] });
  await act(async () => blocked.send().click()); await settleActions(blocked.actions);
  expect(document.querySelector("[role='alert']")?.textContent).toContain("personalDevelopment.noAttachments");
  expect(blocked.api.startPersonalDevelopmentDoctor).not.toHaveBeenCalled(); expect(blocked.api.send).not.toHaveBeenCalled();
  expect(blocked.drafts.get(baseSession.id)?.attachments).toEqual([attachment]);

  const late = await mountPersonalDevelopment(draft("/joko-make-doctor"));
  let finish!: () => void;
  vi.mocked(late.api.startPersonalDevelopmentDoctor).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(create(PersonalDevelopmentDoctorRunSchema, { runId: "late-doctor", sessionId: "stale-session", mode: "check" })); }));
  await act(async () => late.send().click()); await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  await late.render({ ...baseSession, id: "task-two", generation: 2n });
  await act(async () => finish()); await settleActions(late.actions);
  expect(late.api.navigate).not.toHaveBeenCalled(); expect(late.api.send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(late.editor().value).toBe("second task"));
  expect(late.drafts.get(baseSession.id)?.text).toBe("/joko-make-doctor");
});

it("refreshes command ownership at dispatch and sends a loaded runtime /learn exactly once", async () => {
  const view = await mount(draft("/learn runtime evidence"));
  const runtimeLearn: RuntimeCommandView = {
    id: "runtime-learn",
    name: "learn",
    description: "Runtime learning skill",
    source: "skill",
    inputMode: "text",
    resourceId: "runtime-learn-resource",
    loaded: true
  };
  vi.mocked(view.api.listCommands).mockResolvedValueOnce([...commands, runtimeLearn]);

  await act(async () => view.send().click());
  await settleActions(view.actions);

  expect(view.api.listCommands).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.any(AbortSignal));
  expect(view.api.startSkillLearning).not.toHaveBeenCalled();
  expect(view.api.send).toHaveBeenCalledTimes(1);
  expect(view.api.send).toHaveBeenCalledWith(baseSession.id, expect.objectContaining({
    text: "/learn runtime evidence"
  }), { expectedGeneration: baseSession.generation });

  const pinned = await mount(draft("/learn pinned runtime"));
  let finishCommands!: (value: readonly RuntimeCommandView[]) => void;
  vi.mocked(pinned.api.listCommands).mockImplementationOnce(() => new Promise((resolve) => { finishCommands = resolve; }));
  await act(async () => pinned.send().click());
  await vi.waitFor(() => expect(finishCommands).toBeTypeOf("function"));
  const replacementSend = vi.fn(async () => undefined);
  const replacementController = { ...pinned.api, send: replacementSend } as unknown as AppController;
  await pinned.render(baseSession, replacementController);
  await act(async () => finishCommands([...commands, runtimeLearn]));
  await settleActions(pinned.actions);
  expect(pinned.api.send).toHaveBeenCalledTimes(1);
  expect(replacementSend).not.toHaveBeenCalled();
  expect(pinned.api.startSkillLearning).not.toHaveBeenCalled();
});

it("clears only the accepted /learn invocation and preserves edits made while learning starts", async () => {
  const view = await mount(draft("/learn original evidence"));
  let finishLearning!: () => void;
  vi.mocked(view.api.startSkillLearning).mockImplementationOnce((input: { readonly sourceSessionId?: string }) => new Promise((resolve) => {
    finishLearning = () => resolve({
      id: "delayed-learning-run",
      revision: 1n,
      state: "distilling",
      sourceKind: input.sourceSessionId === undefined ? "text" : "session",
      backendId: baseSession.backendId,
      targetId: baseSession.targetId,
      ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
      distillationSessionId: "delayed-distillation-task",
      summary: "Learning",
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 2
    });
  }));
  await act(async () => view.send().click());
  await vi.waitFor(() => expect(finishLearning).toBeTypeOf("function"));
  await input(view.editor(), "A newer unrelated draft", 23);
  await act(async () => finishLearning());
  await settleActions(view.actions);
  expect(view.editor().value).toBe("A newer unrelated draft");
  expect(view.drafts.get(baseSession.id)?.text).toBe("A newer unrelated draft");
  expect(view.api.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "delayed-distillation-task" });
  expect(view.api.send).not.toHaveBeenCalled();
});

it("sets, clears, and opens the application-owned /goal with fresh ownership and draft fences", async () => {
  const setView = await mount(draft("/goal Ship the complete feature"), document, true);
  await act(async () => setView.send().click());
  await settleActions(setView.actions);
  expect(setView.api.listCommands).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.any(AbortSignal));
  expect(setView.api.setObjective).toHaveBeenCalledExactlyOnceWith(
    baseSession.id,
    baseSession.generation,
    "Ship the complete feature",
    undefined,
    expect.any(AbortSignal)
  );
  expect(setView.api.send).not.toHaveBeenCalled();
  expect(setView.editor().value).toBe("");

  const clearView = await mount(draft("/goal clear"), document, true);
  const currentObjective = objective("Current objective", baseSession.generation);
  vi.mocked(clearView.api.getObjective).mockResolvedValueOnce(currentObjective);
  await act(async () => clearView.send().click());
  await settleActions(clearView.actions);
  expect(clearView.api.getObjective).toHaveBeenCalledWith(baseSession.id, expect.any(AbortSignal));
  expect(clearView.api.clearObjective).toHaveBeenCalledWith(currentObjective, expect.any(AbortSignal));
  expect(clearView.editor().value).toBe("");

  const openView = await mount(draft("/goal"), document, true);
  await act(async () => openView.send().click());
  await settleActions(openView.actions);
  expect(openView.openObjective).toHaveBeenCalledTimes(1);
  expect(openView.editor().value).toBe("/goal");
  await act(async () => openView.completeObjectiveDialog());
  await vi.waitFor(() => expect(openView.editor().value).toBe(""));

  const failed = await mount(draft("/goal Keep this draft"), document, true);
  vi.mocked(failed.api.setObjective).mockRejectedValueOnce(new Error("Objective busy"));
  await act(async () => failed.send().click());
  await settleActions(failed.actions);
  expect(failed.editor().value).toBe("/goal Keep this draft");
  expect(failed.actionErrors).toEqual([expect.objectContaining({ message: "Objective busy" })]);
});

it("opens a fenced Home /goal handoff after hydration and consumes only its unchanged durable draft", async () => {
  const attachment = { id: "home-goal-file", file: new File(["evidence"], "evidence.txt", { type: "text/plain" }), kind: "file" as const };
  const expectedDraft = { ...draft("/goal"), attachments: [attachment] };
  const handoff: ObjectiveDialogHandoffRequest = {
    id: "home-goal-request",
    serverId: "server-one",
    profileId: "profile-one",
    origin: "https://localhost",
    connectionGeneration: 1,
    sessionId: baseSession.id,
    sessionGeneration: baseSession.generation,
    expectedDraft
  };
  const view = await mount(expectedDraft, document, true, handoff);
  await vi.waitFor(() => expect(view.openObjective).toHaveBeenCalledWith(expect.any(Function), handoff));
  expect(view.editor().value).toBe("/goal");
  expect(view.drafts.get(baseSession.id)?.attachments).toEqual([attachment]);

  await act(async () => view.completeObjectiveDialog());
  await vi.waitFor(() => expect(view.editor().value).toBe(""));
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe(""));
  expect(view.drafts.get(baseSession.id)?.attachments).toEqual([]);

  const changed = await mount(expectedDraft, document, true, { ...handoff, id: "changed-home-goal" });
  await vi.waitFor(() => expect(changed.openObjective).toHaveBeenCalledTimes(1));
  await input(changed.editor(), "A newer draft", 13);
  await act(async () => changed.completeObjectiveDialog());
  expect(changed.editor().value).toBe("A newer draft");

  const raced = await mount(draft(""), document, true, { ...handoff, id: "raced-home-goal" });
  await vi.waitFor(() => expect(raced.openObjective).toHaveBeenCalledTimes(1));
  expect(raced.editor().value).toBe("/goal");
  expect(raced.drafts.get(baseSession.id)?.attachments).toEqual([attachment]);
});

it("keeps the current Skill on the task when an attachment-only first input is returned to the editor", async () => {
  const file = { id: "failed-upload", file: new File(["evidence"], "evidence.txt", { type: "text/plain" }), kind: "file" as const };
  const current = { ...draft("/joko-plugin-creator Make a timer"), builtinSkillIntent: "plugin_creator" as const };
  const input = { ...draft(""), attachments: [file] }, recovered = { ...current, attachments: [file] };
  const view = await mount(current);
  await view.render(baseSession, { ...view.api, state: { ...view.api.state, rejectedFirstInputRecovery: {
    eventId: 1, sessionId: baseSession.id, input, draft: recovered, revision: 2
  } } });
  await act(async () => {
    await vi.waitFor(() => expect(view.drafts.get(baseSession.id)).toMatchObject({ text: current.text, builtinSkillIntent: "plugin_creator", attachments: [file] }));
  });
  expect(view.api.send).not.toHaveBeenCalled();
  await act(async () => view.send().click());
  await settleActions(view.actions);
  expect(view.api.send).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.objectContaining({ text: current.text, builtinSkillIntent: "plugin_creator", attachments: [file] }),
    { expectedGeneration: baseSession.generation });
});

it("waits for the matching rejected first-input recovery before opening a Home /goal handoff", async () => {
  const attachment = { id: "restored-home-goal-file", file: new File(["evidence"], "evidence.txt", { type: "text/plain" }), kind: "file" as const };
  const expectedDraft = { ...draft("/goal"), attachments: [attachment] };
  const handoff: ObjectiveDialogHandoffRequest = {
    id: "restored-home-goal-request",
    serverId: "server-one",
    profileId: "profile-one",
    origin: "https://localhost",
    connectionGeneration: 1,
    sessionId: baseSession.id,
    sessionGeneration: baseSession.generation,
    expectedDraft
  };
  const recovery = {
    eventId: 1,
    sessionId: baseSession.id,
    input: expectedDraft,
    draft: expectedDraft,
    revision: 2
  } satisfies NonNullable<AppController["state"]["rejectedFirstInputRecovery"]>;
  const view = await mount(draft(""), document, true);
  view.drafts.set(baseSession.id, expectedDraft);
  await view.render(baseSession, {
    ...view.api,
    state: { ...view.api.state, rejectedFirstInputRecovery: recovery }
  }, view.backend, handoff);

  await vi.waitFor(() => expect(view.openObjective).toHaveBeenCalledWith(expect.any(Function), handoff));
  expect(view.rejectObjectiveDialogHandoff).not.toHaveBeenCalled();
  expect(view.editor().value).toBe("/goal");
  expect(view.drafts.get(baseSession.id)?.attachments).toEqual([attachment]);
});

it("hands a freshly loaded runtime /goal Skill the complete invocation exactly once", async () => {
  const view = await mount(draft("/goal runtime owned"), document, true);
  vi.mocked(view.api.listCommands).mockResolvedValueOnce([...commands, {
    id: "runtime-goal",
    name: "goal",
    description: "Runtime goal Skill",
    source: "skill",
    inputMode: "text",
    resourceId: "runtime-goal-resource",
    loaded: true
  }]);
  await act(async () => view.send().click());
  await settleActions(view.actions);
  expect(view.api.setObjective).not.toHaveBeenCalled();
  expect(view.api.send).toHaveBeenCalledTimes(1);
  expect(view.api.send).toHaveBeenCalledWith(baseSession.id, expect.objectContaining({ text: "/goal runtime owned" }), {
    expectedGeneration: baseSession.generation
  });
});

it("retains an application-owned /goal draft across catalog, structured-input, and changed-draft outcomes", async () => {
  const catalogFailure = await mount(draft("/goal keep catalog failure"), document, true);
  vi.mocked(catalogFailure.api.listCommands).mockRejectedValueOnce(new Error("Command catalog unavailable"));
  await act(async () => catalogFailure.send().click());
  await settleActions(catalogFailure.actions);
  expect(catalogFailure.api.setObjective).not.toHaveBeenCalled();
  expect(catalogFailure.editor().value).toBe("/goal keep catalog failure");
  expect(catalogFailure.actionErrors).toEqual([expect.objectContaining({ message: "Command catalog unavailable" })]);

  const attachment = { id: "objective-file", file: new File(["evidence"], "evidence.txt", { type: "text/plain" }), kind: "file" as const };
  const structured = await mount({ ...draft("/goal structured"), attachments: [attachment] }, document, true);
  await act(async () => structured.send().click());
  await settleActions(structured.actions);
  expect(structured.api.setObjective).not.toHaveBeenCalled();
  expect(structured.editor().value).toBe("/goal structured");
  expect(structured.drafts.get(baseSession.id)?.attachments).toEqual([attachment]);

  const changed = await mount(draft("/goal original"), document, true);
  let finishSet!: () => void;
  vi.mocked(changed.api.setObjective).mockImplementationOnce((_sessionId, generation, text) => new Promise((resolve) => {
    finishSet = () => resolve(objective(text, generation));
  }));
  await act(async () => changed.send().click());
  await vi.waitFor(() => expect(finishSet).toBeTypeOf("function"));
  await input(changed.editor(), "A newer unrelated draft", 23);
  await act(async () => finishSet());
  await settleActions(changed.actions);
  expect(changed.editor().value).toBe("A newer unrelated draft");
  await act(async () => changed.add().focus());
  await vi.waitFor(() => expect(changed.drafts.get(baseSession.id)?.text).toBe("A newer unrelated draft"));
  expect(changed.actionErrors).toEqual([]);
});

it("keeps /learn drafts on hub, structured-input, busy, and owner-retirement failures", async () => {
  const catalogFailure = await mount(draft("/learn keep catalog failure"));
  vi.mocked(catalogFailure.api.listCommands).mockRejectedValueOnce(new Error("Command catalog unavailable"));
  await act(async () => catalogFailure.send().click());
  await settleActions(catalogFailure.actions);
  expect(catalogFailure.editor().value).toBe("/learn keep catalog failure");
  expect(catalogFailure.api.startSkillLearning).not.toHaveBeenCalled();
  expect(catalogFailure.actionErrors).toEqual([expect.objectContaining({ message: "Command catalog unavailable" })]);

  const hub = await mount(draft("/learn hub:shared-skill"));
  await act(async () => hub.send().click());
  await settleActions(hub.actions);
  expect(hub.api.startSkillLearning).not.toHaveBeenCalled();
  expect(hub.api.send).not.toHaveBeenCalled();
  expect(hub.editor().value).toBe("/learn hub:shared-skill");
  expect(hub.actionErrors).toEqual([expect.objectContaining({ message: expect.stringContaining("Skill hub") })]);

  const attachment = { id: "evidence-file", file: new File(["evidence"], "evidence.txt", { type: "text/plain" }), kind: "file" as const };
  const structured = await mount({ ...draft("/learn"), attachments: [attachment] });
  await act(async () => structured.send().click());
  await settleActions(structured.actions);
  expect(structured.api.startSkillLearning).not.toHaveBeenCalled();
  expect(structured.editor().value).toBe("/learn");
  expect(structured.drafts.get(baseSession.id)?.attachments).toEqual([attachment]);

  const mention = { id: "notes", kind: "workspace" as const, reference: "notes.md", label: "notes", token: "@notes", workspaceId: "workspace-one" };
  const mentioned = await mount({
    ...draft("/learn @notes"),
    mentions: [mention],
    inlineMentionRanges: [{ mentionId: mention.id, from: 7, to: 13 }]
  });
  await act(async () => mentioned.send().click());
  await settleActions(mentioned.actions);
  expect(mentioned.api.startSkillLearning).not.toHaveBeenCalled();
  expect(mentioned.editor().value).toBe("/learn @notes");
  expect(mentioned.drafts.get(baseSession.id)?.mentions).toEqual([mention]);

  const busy = await mount(draft("/learn keep this"));
  vi.mocked(busy.api.startSkillLearning).mockRejectedValueOnce(new Error("Learning is busy"));
  await act(async () => busy.send().click());
  await settleActions(busy.actions);
  expect(busy.editor().value).toBe("/learn keep this");
  expect(busy.actionErrors).toEqual([expect.objectContaining({ message: "Learning is busy" })]);

  const failedRun = await mount(draft("/learn keep failed evidence"));
  vi.mocked(failedRun.api.startSkillLearning).mockResolvedValueOnce({
    id: "failed-learning-run",
    revision: 2n,
    state: "failed",
    sourceKind: "text",
    backendId: baseSession.backendId,
    targetId: baseSession.targetId,
    distillationSessionId: "orphaned-distillation-task",
    summary: "Failed learning",
    error: "Learning could not start",
    createdAt: 1,
    updatedAt: 2,
    expiresAt: 3
  });
  await act(async () => failedRun.send().click());
  await settleActions(failedRun.actions);
  expect(failedRun.editor().value).toBe("/learn keep failed evidence");
  expect(failedRun.api.navigate).not.toHaveBeenCalled();
  expect(failedRun.actionErrors).toEqual([expect.objectContaining({ message: "Learning could not start" })]);

  const retired = await mount(draft("/learn"));
  let finishCommands!: (value: readonly RuntimeCommandView[]) => void;
  vi.mocked(retired.api.listCommands).mockImplementationOnce(() => new Promise((resolve) => { finishCommands = resolve; }));
  await act(async () => retired.send().click());
  await vi.waitFor(() => expect(finishCommands).toBeTypeOf("function"));
  await retired.render({ ...baseSession, id: "task-two", generation: 2n });
  await act(async () => finishCommands(commands));
  await settleActions(retired.actions);
  expect(retired.api.startSkillLearning).not.toHaveBeenCalled();
  expect(retired.api.send).not.toHaveBeenCalled();
  await retired.render(baseSession);
  await vi.waitFor(() => expect(retired.editor().value).toBe("/learn"));

  const aborted = await mount(draft("/learn abort with owner"));
  let catalogSignal: AbortSignal | undefined;
  vi.mocked(aborted.api.listCommands).mockImplementationOnce((_sessionId, signal) => new Promise((_resolve, reject) => {
    catalogSignal = signal;
    signal?.addEventListener("abort", () => reject(new DOMException("Retired", "AbortError")), { once: true });
  }));
  await act(async () => aborted.send().click());
  await vi.waitFor(() => expect(catalogSignal).toBeInstanceOf(AbortSignal));
  await aborted.render({ ...baseSession, id: "task-three", generation: 3n });
  await settleActions(aborted.actions);
  expect(catalogSignal?.aborted).toBe(true);
  expect(aborted.actionErrors).toEqual([]);

  const lateFailure = await mount(draft("/learn retire before failed result"));
  let finishFailedLearning!: () => void;
  vi.mocked(lateFailure.api.startSkillLearning).mockImplementationOnce(() => new Promise((resolve) => {
    finishFailedLearning = () => resolve({
      id: "retired-failed-learning-run",
      revision: 1n,
      state: "failed",
      sourceKind: "text",
      backendId: baseSession.backendId,
      targetId: baseSession.targetId,
      distillationSessionId: "retired-orphaned-task",
      summary: "Retired failure",
      error: "This old failure must stay hidden",
      createdAt: 1,
      updatedAt: 2,
      expiresAt: 3
    });
  }));
  await act(async () => lateFailure.send().click());
  await vi.waitFor(() => expect(finishFailedLearning).toBeTypeOf("function"));
  await lateFailure.render({ ...baseSession, id: "task-four", generation: 4n });
  await act(async () => finishFailedLearning());
  await settleActions(lateFailure.actions);
  expect(lateFailure.actionErrors).toEqual([]);
  expect(lateFailure.api.navigate).not.toHaveBeenCalled();
});

it("discards a skill catalog response after the composer changes task", async () => {
  const view = await mount(draft("First"));
  let finish!: (commands: readonly RuntimeCommandView[]) => void;
  vi.mocked(view.api.listCommands).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const target = document.querySelector<HTMLElement>("[data-gamepad-skill]")!;
  await act(async () => target.dispatchEvent(new CustomEvent(GAMEPAD_SKILL_EVENT, {
    detail: { kind: "skill", serverId: "server-one", resourceId: "resource-skill", name: "Review" }
  })));
  await view.render({ ...baseSession, id: "task-two", generation: 2n });
  await act(async () => { finish(commands); await Promise.resolve(); });
  expect(view.editor().value).toBe("second task");
  expect(view.api.send).not.toHaveBeenCalled();
});

it("replaces the complete slash run at a moved caret while preserving quote structure and mention authority", async () => {
  const quote = { id: "quote-one", kind: "message" as const, text: "quoted evidence", sessionId: baseSession.id, messageId: "message-one", role: "assistant" as const };
  const sourceText = "Ask @notes /helpOops";
  const mention = { id: "notes", kind: "workspace" as const, reference: "notes.md", label: "notes", token: "@notes", workspaceId: "workspace-one" };
  const sourceDocument = appendQuoteToComposerDocument(plainTextToComposerDocument(sourceText), quote);
  const view = await mount({
    text: sourceText,
    editorDocument: sourceDocument,
    attachments: [],
    mentions: [mention],
    inlineMentionRanges: [{ mentionId: mention.id, from: 4, to: 10 }],
    deliveryMode: "prompt"
  });

  const editor = view.editor();
  editor.focus();
  editorHarness.caret = 16; // Ask @notes /help|Oops
  await act(async () => document.dispatchEvent(new Event("selectionchange")));

  const palette = typedPalette();
  expect(palette).not.toBeNull();
  expect(document.activeElement).toBe(editor);
  expect(optionLabels(palette!)).toEqual(["/help"]);

  expect(await press(editor, "Enter")).toBe(true);
  await flushAnimationFrames();
  expect(editor.value).toBe("Ask @notes /help");
  expect(editor.value).not.toContain("Oops");
  expect(editorHarness.restoredCaret).toBe(editor.value.length);
  expect(document.activeElement).toBe(editor);
  expect(typedPalette()).toBeNull();

  await act(async () => view.send().click());
  await act(async () => Promise.all(view.actions));
  expect(view.api.send).toHaveBeenCalledTimes(1);
  const sent = vi.mocked(view.api.send).mock.calls[0]?.[1];
  expect(sent).toEqual(expect.objectContaining({
    text: "Ask @notes /help",
    mentions: [mention],
    inlineMentionRanges: [{ mentionId: mention.id, from: 4, to: 10 }]
  }));
  expect(composerDocumentQuotes(sent?.editorDocument ?? {}).map((item) => item.id)).toEqual([quote.id]);
});

async function pluginCommandsView(text: string, conflict?: "revision" | "generation" | "alias" | "package") {
  const view = await mount(draft(text));
  const names = ["earlier", "upgrade", "recent"];
  const extensions = names.map((name, index) => ({
    id: "ext-" + name, revision: 3n, installed: true, enabled: true, addedAt: index + 1,
    ...(name === "earlier" ? { recentIndex: 0 } : name === "upgrade" ? { packageUpdatedAt: 20, pendingRecommendation: true } : {}),
    owner: { kind: "resource", resourceId: name, resourceRevision: 7n, discoveredRevision: "content-" + name }
  } as ExtensionCatalogEntryView));
  if (conflict === "package") extensions.push({ ...extensions[1]!, id: "same-package" });
  const items = [...names].reverse().map((name): RuntimeCommandView => ({
    id: name, resourceId: name, sessionId: baseSession.id, name, source: "extension", description: name,
    extensionResource: { resourceVersion: conflict === "revision" ? 6n : 7n, sessionGeneration: conflict === "generation" ? 9n : 1n,
      discoveredRevision: "content-" + name }, loaded: true, inputMode: "text"
  }));
  items.splice(1, 0, ...commands);
  if (conflict === "alias") items.push({ ...commands[0]!, id: "skill-overlap", name: "upgrade" });
  const api = { ...view.api, state: { ...view.api.state, snapshot: { ...view.api.state.snapshot, extensions } } };
  await view.render(baseSession, api, view.backend, undefined, undefined, false, items);
  return view;
}

it("ranks only loaded extension command positions, preserving the original skill slot", async () => {
  const view = await pluginCommandsView("/");
  view.editor().focus();
  editorHarness.caret = 1;
  await act(async () => document.dispatchEvent(new Event("selectionchange")));
  expect(optionLabels(typedPalette()!).slice(-4)).toEqual(["/earlier", "/deploy", "/upgrade", "/recent"]);
  expect(view.api.recordExtensionSuggestionUse).not.toHaveBeenCalled();
});

it("records an exact leading extension only once after the task accepts the original input", async () => {
  const view = await pluginCommandsView("/upgrade inspect");
  let accepted!: () => void;
  vi.mocked(view.api.send).mockImplementationOnce(() => new Promise<void>(resolve => { accepted = resolve; }));
  await act(async () => view.send().click());
  await vi.waitFor(() => expect(accepted).toBeTypeOf("function"));
  expect(view.api.recordExtensionSuggestionUse).not.toHaveBeenCalled();
  await act(async () => accepted());
  await settleActions(view.actions);
  expect(view.api.send).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.objectContaining({ text: "/upgrade inspect" }), expect.anything());
  expect(view.api.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith("ext-upgrade", 3n, 2);
});

it.each(["rejected", "revision", "generation", "alias", "package", "middle"] as const)(
  "does not attribute unaccepted or ambiguous task command usage (%s)", async reason => {
    const view = await pluginCommandsView(reason === "middle" ? "discuss /upgrade" : "/upgrade inspect",
      reason === "middle" || reason === "rejected" ? undefined : reason);
    if (reason === "rejected") vi.mocked(view.api.send).mockRejectedValueOnce(new Error("not accepted"));
    await act(async () => view.send().click());
    await settleActions(view.actions);
    expect(view.api.send).toHaveBeenCalledOnce();
    expect(view.api.recordExtensionSuggestionUse).not.toHaveBeenCalled();
  });

it("keeps keyboard ownership in the editor and leaves add-menu command search independent", async () => {
  const view = await mount(draft("/"));
  const editor = view.editor();
  editor.focus();
  editorHarness.caret = 1;
  await act(async () => document.dispatchEvent(new Event("selectionchange")));

  expect(document.activeElement).toBe(editor);
  expect(optionLabels(typedPalette()!)).toEqual(["/help", "/learn", "/jump-session", "/cmd", "/clear", "/review", "/deploy"]);
  await input(editor, "/bui", 4);
  expect(document.activeElement).toBe(editor);
  expect(optionLabels(typedPalette()!)).toEqual(["/deploy"]);
  await input(editor, "/", 1);
  expect(await press(editor, "End")).toBe(true);
  expect(selectedOption()?.textContent).toContain("/deploy");
  expect(await press(editor, "Home")).toBe(true);
  expect(selectedOption()?.textContent).toContain("/help");
  expect(await press(editor, "ArrowUp")).toBe(true);
  expect(selectedOption()?.textContent).toContain("/deploy");
  expect(await press(editor, "ArrowDown")).toBe(true);
  expect(selectedOption()?.textContent).toContain("/help");
  expect(await press(editor, "Enter")).toBe(true);
  await flushAnimationFrames();
  expect(editor.value).toBe("/help");
  expect(document.activeElement).toBe(editor);

  await input(editor, "/", 1);
  expect(await press(editor, "ArrowDown")).toBe(true);
  expect(await press(editor, "Tab")).toBe(true);
  await flushAnimationFrames();
  expect(editor.value).toBe("/learn");
  expect(document.activeElement).toBe(editor);

  await input(editor, "/nothing-matches", 16);
  expect(optionLabels(typedPalette()!)).toEqual([]);
  expect(await press(editor, "Enter")).toBe(true);
  expect(editor.value).toBe("/nothing-matches");
  expect(view.api.send).not.toHaveBeenCalled();

  await input(editor, "/", 1);
  expect(await press(editor, "Escape")).toBe(true);
  await flushAnimationFrames();
  expect(typedPalette()).toBeNull();
  expect(document.activeElement).toBe(editor);
  await act(async () => document.dispatchEvent(new Event("selectionchange")));
  expect(typedPalette()).toBeNull();

  await act(async () => view.add().click());
  const commandAction = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((button) => button.textContent?.includes("composer.commands"));
  expect(commandAction).toBeDefined();
  await act(async () => commandAction!.click());
  const search = document.body.querySelector<HTMLInputElement>('input[aria-label="common.filter composer.commands"]');
  expect(search).not.toBeNull();
  await input(search!, "build", 5);
  const addPalette = search!.closest(".composer-palette");
  expect(optionLabels(addPalette!)).toEqual(["/deploy"]);
  expect(typedPalette()).toBeNull();
});

it("advertises /learn only for the connected writable task's exact Skill-capable Target", async () => {
  const view = await mount(draft("/"));
  const editor = view.editor();
  editor.focus();
  editorHarness.caret = 1;
  await act(async () => document.dispatchEvent(new Event("selectionchange")));
  expect(optionLabels(required(typedPalette()))).toContain("/learn");

  const withoutTarget = {
    ...view.api,
    state: { ...view.api.state, snapshot: { ...view.api.state.snapshot, targets: [] } }
  } as unknown as AppController;
  await view.render(baseSession, withoutTarget);
  expect(optionLabels(required(typedPalette()))).not.toContain("/learn");

  const withoutSkill = {
    ...view.backend,
    capabilities: new Map([...view.backend.capabilities].filter(([name]) => name !== "runtime.resources"))
  };
  await view.render(baseSession, view.api, withoutSkill);
  expect(optionLabels(required(typedPalette()))).not.toContain("/learn");

  await view.render(baseSession, view.api, { ...view.backend, health: "unavailable" });
  expect(optionLabels(required(typedPalette()))).not.toContain("/learn");

  await view.render({ ...baseSession, archived: true }, view.api, view.backend);
  expect(optionLabels(required(typedPalette()))).not.toContain("/learn");

  const disconnected = {
    ...view.api,
    state: { ...view.api.state, connectionState: "disconnected" as const }
  } as unknown as AppController;
  await view.render(baseSession, disconnected, view.backend);
  expect(optionLabels(required(typedPalette()))).not.toContain("/learn");
});

it("never opens the typed command palette for IME composition or shell mode and retires it with its task owner", async () => {
  const view = await mount(draft(""));
  const editor = view.editor();
  await input(editor, "/re", 3, true);
  expect(typedPalette()).toBeNull();

  await input(editor, "/re", 3, false);
  expect(typedPalette()).not.toBeNull();
  await act(async () => view.shell().click());
  await flushAnimationFrames();
  expect(typedPalette()).toBeNull();
  await input(editor, "/rev", 4, false);
  expect(typedPalette()).toBeNull();

  const nextSession = { ...baseSession, id: "task-two", name: "Task two", generation: 2n };
  await view.render(nextSession);
  expect(typedPalette()).toBeNull();
  expect(view.editor().value).toBe("second task");
});

it("keeps selection ownership, command navigation, focus, and caret restoration in a mounted owner document", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const ownerDocument = required(frame.contentDocument);
  const ownerWindow = required(frame.contentWindow);
  installAnimationFrameRuntime(ownerWindow);
  const ownerTimer = vi.spyOn(ownerWindow, "setTimeout").mockImplementation(() => 1);
  const view = await mount(draft("/"), ownerDocument);
  const editor = view.editor();
  editorHarness.caret = 0;
  await act(async () => {
    editor.focus();
    editor.setSelectionRange(0, 0);
    await Promise.resolve();
  });
  expect(typedPalette(ownerDocument)).toBeNull();
  expect(ownerDocument).not.toBe(document);
  editorHarness.caret = 1;

  await act(async () => ownerDocument.dispatchEvent(new (ownerWindow as Window & typeof globalThis).Event("selectionchange")));
  expect(ownerDocument.activeElement).toBe(editor);
  expect(document.activeElement).not.toBe(editor);
  expect(optionLabels(required(typedPalette(ownerDocument)))).toEqual(["/help", "/learn", "/jump-session", "/cmd", "/clear", "/review", "/deploy"]);
  expect(ownerTimer).not.toHaveBeenCalledWith(expect.any(Function), 420);

  expect(await press(editor, "End")).toBe(true);
  expect(selectedOption(ownerDocument)?.textContent).toContain("/deploy");
  expect(await press(editor, "Enter")).toBe(true);
  await flushAnimationFrames();
  expect(editor.value).toBe("/deploy");
  expect(editorHarness.restoredCaret).toBe(editor.value.length);
  expect(ownerDocument.activeElement).toBe(editor);
  expect(typedPalette(ownerDocument)).toBeNull();
  const [save] = required(ownerTimer.mock.calls.findLast(([, delay]) => delay === 420));
  if (typeof save !== "function") throw new Error("The owner document has no pending draft callback.");
  await act(async () => { save(); });
  expect(view.api.saveDraft).toHaveBeenCalledExactlyOnceWith(baseSession.id, expect.objectContaining({ text: "/deploy" }));
});

it("owns private drag position and cancellation in the mounted document without falling through to OS files", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const ownerDocument = required(frame.contentDocument);
  const ownerWindow = required(frame.contentWindow);
  installAnimationFrameRuntime(ownerWindow);
  const view = await mount(draft("anchor"), ownerDocument);
  const composer = required(ownerDocument.querySelector<HTMLElement>(".composer"));
  editorHarness.routeDropActions.splice(0);

  const payload = encodeWorkspaceEntryDragPayload({
    version: 1,
    workspaceId: "workspace-one",
    kind: "file",
    path: "src/main.ts",
    name: "main.ts"
  });
  let readable = false;
  const privateTransfer = dragTransfer({
    types: [WORKSPACE_ENTRY_DRAG_MIME],
    getData: (type) => readable && type === WORKSPACE_ENTRY_DRAG_MIME ? payload : ""
  });
  await dispatchDrag(composer, "dragenter", privateTransfer, 31, 47);
  await dispatchDrag(composer, "dragover", privateTransfer, 37, 53);
  expect(composer.querySelector(".composer__drop")).toBeNull();
  expect(editorHarness.routeDropActions.filter((action) => action["kind"] === "move").at(-1)).toEqual({ kind: "move", clientX: 37, clientY: 53 });

  readable = true;
  await dispatchDrag(composer, "drop", privateTransfer, 41, 59);
  const commits = editorHarness.routeDropActions.filter((action) => action["kind"] === "commit");
  expect(commits).toHaveLength(1);
  expect(commits[0]).toMatchObject({
    kind: "commit",
    clientX: 41,
    clientY: 59,
    insertion: { source: "workspace", attrs: { reference: "src/main.ts" } }
  });

  const file = new File(["ordinary"], "ordinary.txt", { type: "text/plain" });
  editorHarness.routeDropActions.splice(0);
  const malformed = dragTransfer({
    types: [WORKSPACE_ENTRY_DRAG_MIME, "Files"],
    files: [file],
    getData: (type) => type === WORKSPACE_ENTRY_DRAG_MIME ? "{bad" : ""
  });
  await dispatchDrag(composer, "drop", malformed, 1, 2);
  expect(editorHarness.routeDropActions.some((action) => action["kind"] === "commit")).toBe(false);
  expect(ownerDocument.querySelector(".attachment-list")).toBeNull();

  const ordinary = dragTransfer({ types: ["Files"], files: [file] });
  await dispatchDrag(composer, "drop", ordinary, 3, 4);
  await vi.waitFor(() => expect(ownerDocument.querySelector(".attachment-list")?.textContent).toContain("ordinary.txt"));

  editorHarness.routeDropActions.splice(0);
  readable = false;
  await dispatchDrag(composer, "dragenter", privateTransfer, 5, 6);
  await act(async () => ownerDocument.dispatchEvent(new (ownerWindow as Window & typeof globalThis).Event("dragend", { bubbles: true })));
  expect(editorHarness.routeDropActions.at(-1)).toEqual({ kind: "cancel" });
});

it("flushes a structured draft on task change and waits for it before quick return hydration", async () => {
  const source: ComposerDraft = {
    ...draft("Read @notes"),
    mentions: [{ id: "mention-one", kind: "workspace", reference: "notes.md", label: "notes", token: "@notes", workspaceId: "workspace-one" }],
    inlineMentionRanges: [{ mentionId: "mention-one", from: 5, to: 11 }],
    attachments: [{ id: "attachment-one", file: new File(["notes"], "notes.txt", { type: "text/plain" }), kind: "file" }]
  };
  const view = await mount(source);
  let finishSave!: () => void;
  vi.mocked(view.api.saveDraft).mockImplementationOnce((sessionId, draftValue) => new Promise<void>((resolve) => {
    finishSave = () => { view.drafts.set(sessionId, draftValue); resolve(); };
  }));
  await input(view.editor(), "Read @notes now", 15);
  await view.render({ ...baseSession, id: "task-two", name: "Task two", generation: 2n });
  await vi.waitFor(() => expect(finishSave).toBeTypeOf("function"));
  expect(view.editor().value).toBe("second task");
  const returningController = {
    ...view.api,
    saveDraft: (sessionId: string, draftValue: ComposerDraft) => view.api.saveDraft(sessionId, draftValue)
  };
  await view.render(baseSession, returningController);
  expect(view.editor().value).not.toBe("Read @notes now");
  await act(async () => { finishSave(); await Promise.resolve(); });
  await vi.waitFor(() => expect(view.editor().value).toBe("Read @notes now"));
  const persisted = view.drafts.get(baseSession.id);
  expect(persisted).toMatchObject({
    text: "Read @notes now",
    mentions: source.mentions,
    inlineMentionRanges: source.inlineMentionRanges,
    attachments: source.attachments,
    deliveryMode: source.deliveryMode
  });
  expect(persisted?.editorDocument).toEqual(plainTextToComposerDocument("Read @notes now"));
  expect(view.drafts.get("task-two")?.text).toBe("second task");

  await input(view.editor(), "Read @notes now!", 16);
  await view.hide();
  await view.render(baseSession);
  await vi.waitFor(() => expect(view.editor().value).toBe("Read @notes now!"));

  await input(view.editor(), "Read @notes now!!", 17);
  await act(async () => view.add().focus());
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe("Read @notes now!!"));
  await input(view.editor(), "Read @notes now!!!", 18);
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe("Read @notes now!!!"));
});

it("recovers a failed outgoing save and keeps an earlier save before send clear", async () => {
  const view = await mount(draft("Start"));
  let failSave!: () => void;
  vi.mocked(view.api.saveDraft).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
    failSave = () => reject(new Error("Draft storage unavailable"));
  }));
  await input(view.editor(), "Unsent work", 11);
  await view.render({ ...baseSession, id: "task-two", name: "Task two", generation: 2n });
  await vi.waitFor(() => expect(failSave).toBeTypeOf("function"));
  await view.render(baseSession);
  await act(async () => { failSave(); await Promise.resolve(); });
  await vi.waitFor(() => expect(view.editor().value).toBe("Unsent work"));
  expect(document.querySelector("[role='alert']")?.textContent).toContain("Draft storage unavailable");
  await act(async () => view.add().focus());
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe("Unsent work"));

  let finishSave!: () => void;
  vi.mocked(view.api.saveDraft).mockImplementationOnce((sessionId, draftValue) => new Promise<void>((resolve) => {
    finishSave = () => { view.drafts.set(sessionId, draftValue); resolve(); };
  }));
  await input(view.editor(), "Ready to send", 13);
  await act(async () => view.add().focus());
  await vi.waitFor(() => expect(finishSave).toBeTypeOf("function"));
  await act(async () => view.send().click());
  await act(async () => { finishSave(); await Promise.resolve(); });
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe(""));
  expect(view.api.send).toHaveBeenCalledWith(baseSession.id, expect.objectContaining({ text: "Ready to send" }), { expectedGeneration: baseSession.generation });
  await view.render({ ...baseSession, id: "task-two", name: "Task two", generation: 2n });
  await view.render(baseSession);
  expect(view.editor().value).toBe("");
});

it("does not clear a newly returned task draft when an earlier reset completes", async () => {
  const view = await mount(draft("/clear"));
  let finishReset!: () => void;
  vi.mocked(view.api.resetSession).mockImplementationOnce(() => new Promise<void>((resolve) => { finishReset = resolve; }));
  await act(async () => view.send().click());
  await vi.waitFor(() => expect(finishReset).toBeTypeOf("function"));
  await view.render({ ...baseSession, id: "task-two", name: "Task two", generation: 2n });
  await view.render(baseSession);
  await vi.waitFor(() => expect(view.editor().value).toBe("/clear"));
  await input(view.editor(), "New task draft", 14);
  await act(async () => { finishReset(); await Promise.resolve(); });
  await act(async () => view.add().focus());
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe("New task draft"));
  expect(view.editor().value).toBe("New task draft");
  expect(vi.mocked(view.api.saveDraft).mock.calls.at(-1)?.[1].text).toBe("New task draft");
});

it("does not clear a new mounted owner after the old reset completes", async () => {
  const view = await mount(draft("/clear"));
  let finishReset!: () => void;
  vi.mocked(view.api.resetSession).mockImplementationOnce(() => new Promise<void>((resolve) => { finishReset = resolve; }));
  await act(async () => view.send().click());
  await vi.waitFor(() => expect(finishReset).toBeTypeOf("function"));
  await view.hide();
  await view.render(baseSession);
  await vi.waitFor(() => expect(view.editor().value).toBe("/clear"));
  await input(view.editor(), "Fresh draft", 11);
  await act(async () => { finishReset(); await Promise.resolve(); });
  await act(async () => view.add().focus());
  await vi.waitFor(() => expect(view.drafts.get(baseSession.id)?.text).toBe("Fresh draft"));
  expect(view.editor().value).toBe("Fresh draft");
});

async function mount(
  initialDraft: ComposerDraft,
  ownerDocument: Document = document,
  objectiveEnabled = false,
  objectiveDialogHandoff?: ObjectiveDialogHandoffRequest,
  rejectedFirstInputRecovery?: NonNullable<AppController["state"]["rejectedFirstInputRecovery"]>
) {
  const drafts = new Map<string, ComposerDraft>([
    [baseSession.id, initialDraft],
    ["task-two", draft("second task")]
  ]);
  const api = {
    state: { connectionState: "connected", connectionGeneration: 1, activeProfile: { serverId: "server-one", id: "profile-one", origin: "https://localhost" }, snapshot: { ...emptySnapshot(), targets: [baseTarget] }, preferences: DEFAULT_UI_PREFERENCES, ...(rejectedFirstInputRecovery === undefined ? {} : { rejectedFirstInputRecovery }) },
    readDraft: vi.fn(async (sessionId: string) => drafts.get(sessionId)),
    readDraftSnapshot: vi.fn(async (sessionId: string) => ({ revision: 1, draft: drafts.get(sessionId) })),
    saveDraft: vi.fn(async (sessionId: string, draftValue: ComposerDraft) => { drafts.set(sessionId, draftValue); }),
    send: vi.fn(async () => undefined),
    recordExtensionSuggestionUse: vi.fn(async () => undefined),
    startSkillLearning: vi.fn(async (input: { readonly sourceSessionId?: string }) => ({
      id: "learning-run",
      revision: 1n,
      state: "distilling" as const,
      sourceKind: input.sourceSessionId === undefined ? "text" as const : "session" as const,
      backendId: baseSession.backendId,
      targetId: baseSession.targetId,
      ...(input.sourceSessionId === undefined ? {} : { sourceSessionId: input.sourceSessionId }),
      distillationSessionId: "distillation-task",
      summary: "Learning",
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 2
    })),
    getObjective: vi.fn(async () => undefined),
    setObjective: vi.fn(async (_sessionId: string, generation: bigint, text: string) => objective(text, generation)),
    updateObjective: vi.fn(async (current) => current),
    pauseObjective: vi.fn(async (current) => current),
    resumeObjective: vi.fn(async (current) => current),
    clearObjective: vi.fn(async () => undefined),
    navigate: vi.fn(() => undefined),
    resetSession: vi.fn(async () => undefined),
    getVoiceInputCapabilities: vi.fn(async () => ({})),
    listCommands: vi.fn(async () => commands),
    listWorkspaceFiles: vi.fn(async () => ({ paths: ["notes.md"], truncated: false, revision: "1" }))
  } as unknown as AppController;
  const backend: BackendView = {
    id: baseSession.backendId,
    name: "Backend one",
    version: "1",
    health: "healthy",
    authenticationState: "notRequired",
    capabilities: new Map([
      ["input.text", { name: "input.text", supported: true, options: [] }],
      ["input.mention", { name: "input.mention", supported: true, options: ["workspace_file"] }],
      ["input.file", { name: "input.file", supported: true, options: [], maximumItems: 5 }],
      ["runtime.user_shell", { name: "runtime.user_shell", supported: true, options: [] }],
      ["session.reset", { name: "session.reset", supported: true, options: [] }],
      ["review.isolated", { name: "review.isolated", supported: true, options: [] }],
      ["runtime.resources", { name: "runtime.resources", supported: true, options: ["skill"] }]
    ])
  };
  const workspace = { id: "workspace-one", targetId: baseSession.targetId, name: "Workspace", kind: "userProject" as const, serverPath: "/workspace", trusted: true, dirty: false, entries: [] };
  const host = ownerDocument.body.appendChild(ownerDocument.createElement("div"));
  const root = createRoot(host);
  roots.push(root);
  const actions: Promise<unknown>[] = [];
  const actionErrors: unknown[] = [];
  const rewindDraftRef = createRef<PrepareRewindDraft>();
  let completeObjectiveDialog = (): void => undefined;
  const openObjective = vi.fn((onSaved: () => void) => { completeObjectiveDialog = onSaved; });
  const rejectObjectiveDialogHandoff = vi.fn();
  let activeController = api;
  let activeObjectiveDialogHandoff = objectiveDialogHandoff;
  const render = async (
    session: SessionView,
    nextController: AppController = activeController,
    nextBackend: BackendView = backend,
    nextObjectiveDialogHandoff: ObjectiveDialogHandoffRequest | undefined = activeObjectiveDialogHandoff,
    rewindDraftContinuation?: RewindDraftContinuation,
    autoFocus = false,
    runtimeCommands: readonly RuntimeCommandView[] = commands
  ) => {
    activeController = nextController;
    activeObjectiveDialogHandoff = nextObjectiveDialogHandoff;
    const composer = <Composer
      controller={activeController}
      session={session}
      backend={nextBackend}
      autoFocus={autoFocus}
      queue={[]}
      workspace={workspace}
      extraDirectories={[]}
      resources={[{
        sessionId: session.id,
        id: "resource-skill",
        name: "Review",
        kind: "skill",
        discoveredRevision: "skill-revision",
        resourceVersion: "1",
        runtimeGeneration: 1
      }]}
      commands={runtimeCommands}
      objectiveDialogHandoff={activeObjectiveDialogHandoff}
      rewindDraftRef={rewindDraftRef}
      rewindDraftContinuation={rewindDraftContinuation}
      messageHistory={[]}
      t={(key) => key}
      runAction={(_key, action) => { actions.push(action().catch((error: unknown) => { actionErrors.push(error); })); }}
      onLocalSend={() => undefined}
      onOpenObjective={objectiveEnabled ? openObjective : undefined}
      onObjectiveDialogHandoffRejected={rejectObjectiveDialogHandoff}
    />;
    await act(async () => root.render(activeController.callExtensionComposer
      ? <ExtensionHostUiScope controller={activeController} session={session} t={key => key}>{composer}</ExtensionHostUiScope>
      : composer));
  };
  await render(baseSession);
  return {
    api,
    backend,
    drafts,
    actions,
    actionErrors,
    rewindDraftRef,
    openObjective,
    rejectObjectiveDialogHandoff,
    completeObjectiveDialog: () => completeObjectiveDialog(),
    render,
    hide: async () => { await act(async () => root.render(null)); },
    editor: () => host.querySelector<HTMLTextAreaElement>('[data-mock-composer-editor="true"]')!,
    send: () => host.querySelector<HTMLButtonElement>(".send-button")!,
    add: () => host.querySelector<HTMLButtonElement>('button[aria-label="common.add"]')!,
    shell: () => host.querySelector<HTMLButtonElement>('button[aria-label="composer.shellEnter"]')!
  };
}

it("inserts only current plugin suggestions in the original slash and mention ranges without sending", async () => {
  vi.useFakeTimers();
  const view = await mount(draft(""));
  const entry = { id: "approved", name: "Review", revision: 3n, owner: { kind: "resource" }, installed: true, enabled: true,
    installState: "installed", setup: { state: "ready" }, hostUi: { contributions: ["/", "@"].map(trigger => ({
      title: "Test", contributionId: trigger === "/" ? "command" : "at", position: "composer.completion", invokesTool: true, trigger,
      taskScoped: true, status: false, inline: false
    })) } };
  const call = vi.fn<NonNullable<AppController["callExtensionComposer"]>>(async input => {
    if (input.kind !== "completion") throw new Error("Missing query.");
    return { handled: true, files: [], items: [{ id: "first", label: "Plugin suggestion " + input.query, insertText: "Approved text" }] };
  });
  const api = { ...view.api, callExtensionComposer: call, state: { ...view.api.state,
    snapshot: { ...view.api.state.snapshot, extensionCatalogRevision: 3n, extensions: [entry] } },
    listExtensions: async () => ({ extensions: [entry] }) } as unknown as AppController;
  await view.render(baseSession, api);
  const suggest = async (text: string) => {
    await input(view.editor(), text, text.length);
    await act(async () => { await vi.advanceTimersByTimeAsync(210); });
  };
  const option = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes("Plugin suggestion"));
  await suggest("/first");
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ id: "command", trigger: "/", query: "first",
    sessionId: baseSession.id, generation: baseSession.generation, revision: 3n }), expect.anything());
  await act(async () => option()!.click());
  expect(view.editor().value).toBe("Approved text");
  await input(view.editor(), "Hello @a", 8);
  await suggest("Hello @atom");
  expect(call).toHaveBeenCalledTimes(2);
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ id: "at", trigger: "@", query: "atom" }), expect.anything());
  await act(async () => option()!.click());
  expect(view.editor().value).toBe("Hello Approved text");
  await suggest("/retired");
  const signal = call.mock.calls.at(-1)![1];
  expect(option()).toBeDefined();
  await view.render(baseSession, { ...api, state: { ...api.state, connectionGeneration: 2 } });
  expect(signal.aborted).toBe(true);
  expect(option()).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(210); });
  expect(call).toHaveBeenCalledTimes(3);
  expect(option()).toBeUndefined();
  expect(view.api.send).not.toHaveBeenCalled();
});

it("saves an offline edit for the original paired task on leaving the editor", async () => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  const saveDraft = vi.fn(view.api.saveDraft);
  const api = { ...view.api, saveDraft, state: { ...view.api.state, connectionState: "offline" as const } };
  await view.render({ ...baseSession, composerDraftSync: true }, api);
  await input(view.editor(), "keep offline", 12);
  await view.render({ ...baseSession, id: "another-task" }, api);
  await act(async () => { await vi.advanceTimersByTimeAsync(800); });
  expect(saveDraft).toHaveBeenCalledWith(baseSession.id, expect.objectContaining({ text: "keep offline" }),
    { generation: baseSession.generation, backendId: baseSession.backendId, targetId: baseSession.targetId });
});

it("keeps following successive paired drafts in the mounted task through a short disconnect, a repeated body and a clear", async () => {
  vi.useFakeTimers();
  const view = await mountRewindDraft(draft(""));
  let head = create(ComposerDraftStateSchema);
  const publish = (revision: bigint, text?: string) => {
    const body = text === undefined ? undefined : create(PairedComposerDraftSchema, { spans: [{ value: { case: "text", value: text } }] });
    head = create(ComposerDraftStateSchema, { revision, writerDeviceId: "phone",
      digest: body ? sha256HexSync(pairedDraftBytes(baseSession.id, body)) : "", draft: body });
  };
  publish(1n, "edited on the phone");
  const read = vi.fn(async (include: boolean) => create(ComposerDraftStateSchema, { ...head, draft: include ? head.draft : undefined }));
  let acknowledged: DraftCheckpoint | undefined;
  const checkpoint = vi.fn(async (next?: DraftCheckpoint) => {
    if (next) acknowledged = next;
    return acknowledged;
  });
  const write = vi.fn();
  const openPairedDraft = vi.fn(async () => ({ read, write, writePatch: vi.fn(), checkpoint }));
  await view.render({ ...baseSession, composerDraftSync: true }, { ...view.api, openPairedDraft });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(read).toHaveBeenCalledWith(true);
  expect(view.editor().value).toBe("edited on the phone");
  expect(view.drafts.get(baseSession.id)?.text).toBe("edited on the phone");
  expect(acknowledged).toEqual({ revision: "1", digest: head.digest });

  publish(2n, "updated while the task stays open");
  read.mockRejectedValueOnce(new ConnectError("Paired node briefly unavailable", Code.Unavailable));
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(view.editor().value).toBe("edited on the phone");
  expect(acknowledged?.revision).toBe("1");
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(view.editor().value).toBe("updated while the task stays open");
  expect(view.drafts.get(baseSession.id)?.text).toBe("updated while the task stays open");
  expect(acknowledged).toEqual({ revision: "2", digest: head.digest });

  const installs = view.compareAndSave.mock.calls.length;
  publish(3n, "updated while the task stays open");
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(view.compareAndSave).toHaveBeenCalledTimes(installs);
  expect(acknowledged).toEqual({ revision: "3", digest: head.digest });

  publish(4n);
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(view.editor().value).toBe("");
  expect(view.drafts.get(baseSession.id)?.text).toBe("");
  expect(acknowledged).toEqual({ revision: "4", digest: "" });
  expect(write).not.toHaveBeenCalled();
  expect(view.api.send).not.toHaveBeenCalled();
});

async function mountRewindDraft(initialDraft: ComposerDraft) {
  const view = await mount(initialDraft);
  let revision = 1;
  vi.mocked(view.api.readDraftSnapshot).mockImplementation(async (sessionId) => ({ revision, draft: view.drafts.get(sessionId) }));
  vi.mocked(view.api.saveDraft).mockImplementation(async (sessionId, value) => {
    view.drafts.set(sessionId, value);
    revision += 1;
  });
  const compareAndSave = vi.fn<AppController["saveDraftIfRevision"]>(async (sessionId, value, expected) => {
    if (expected !== revision) return undefined;
    view.drafts.set(sessionId, value);
    return ++revision;
  });
  view.api.saveDraftIfRevision = compareAndSave;
  const writeElsewhere = (text: string): void => {
    view.drafts.set(baseSession.id, draft(text));
    revision += 1;
  };
  return { ...view, compareAndSave, writeElsewhere };
}

async function mountPersonalDevelopment(initialDraft: ComposerDraft) {
  vi.stubGlobal("jokoDesktop", { capabilities: ["development.personal"] });
  const view = await mount(initialDraft);
  Object.assign(view.api.state.activeProfile!, { managedLocal: true, deviceId: "personal-device", origin: "https://local.invalid" });
  Object.assign(view.api.state, { ready: true, snapshot: { ...view.api.state.snapshot, models: [personalDevelopmentModel] } });
  Object.assign(view.api, {
    getPersonalDevelopment: vi.fn(async () => ({ available: true, unavailableReason: "", state: create(PersonalDevelopmentStateSchema, {
      generation: 1n, environment: { status: "ready" }, source: { status: "ready" }, versions: { selected: "original" }
    }) })),
    watchPersonalDevelopment: vi.fn(async () => undefined),
    runPersonalDevelopmentAction: vi.fn(async () => create(PersonalDevelopmentStateSchema, {
      generation: 1n, environment: { status: "ready" }, source: { status: "ready" }, versions: { selected: "original" }
    })),
    startPersonalDevelopmentDoctor: vi.fn(async (input: { readonly mode?: string }) => create(PersonalDevelopmentDoctorRunSchema, { runId: "doctor-run", sessionId: "doctor-session", mode: input.mode ?? "check" })),
    startPersonalDevelopmentTask: vi.fn(async () => ({ taskId: "coding-task", sessionId: "coding-session" }))
  });
  await view.render(baseSession); return view;
}

const personalDevelopmentModel: ModelView = {
  backendId: baseSession.backendId, providerId: "personal-provider", providerName: "Provider", modelId: "personal-model", name: "Model",
  available: true, supportsImages: false, supportsFast: false, inputModalities: ["text"], outputModalities: ["text"], efforts: [],
  contextWindow: 8192, maximumOutputTokens: 2048, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD"
};

function draft(text: string): ComposerDraft {
  return { text, editorDocument: plainTextToComposerDocument(text), attachments: [], mentions: [], inlineMentionRanges: [], deliveryMode: "prompt" };
}

function objective(text: string, sessionGeneration: bigint): ObjectiveView {
  return {
    sessionId: baseSession.id,
    text,
    status: "active",
    noProgressTurnLimit: 3,
    turnsUsed: 0,
    tokensUsed: 0,
    noProgressTurns: 0,
    ownerGeneration: 1n,
    sessionGeneration,
    startedAt: 1,
    revision: 1n
  };
}

async function input(element: HTMLTextAreaElement | HTMLInputElement, value: string, caret: number, isComposing = false): Promise<void> {
  await act(async () => {
    element.focus();
    const prototype = Object.getPrototypeOf(element) as object;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
    element.setSelectionRange(caret, caret);
    editorHarness.caret = caret;
    const ownerWindow = required(element.ownerDocument.defaultView) as Window & typeof globalThis;
    element.dispatchEvent(new ownerWindow.InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", isComposing }));
  });
}

async function press(element: HTMLElement, key: string): Promise<boolean> {
  const ownerWindow = required(element.ownerDocument.defaultView) as Window & typeof globalThis;
  const event = new ownerWindow.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key });
  await act(async () => element.dispatchEvent(event));
  return event.defaultPrevented;
}

async function flushAnimationFrames(): Promise<void> {
  await act(async () => {
    for (const callback of rafCallbacks.splice(0)) callback(0);
  });
}

async function settleActions(actions: readonly Promise<unknown>[]): Promise<void> {
  let index = 0;
  while (index < actions.length) {
    const action = actions[index];
    index += 1;
    await act(async () => { await action; });
  }
}

function typedPalette(ownerDocument: Document = document): HTMLElement | null {
  return ownerDocument.body.querySelector<HTMLElement>('[data-composer-typed-command-palette="true"]');
}

function selectedOption(ownerDocument: Document = document): HTMLElement | null {
  return typedPalette(ownerDocument)?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ?? null;
}

function installAnimationFrameRuntime(ownerWindow: Window): void {
  Object.defineProperties(ownerWindow, {
    requestAnimationFrame: {
      configurable: true,
      value: (callback: FrameRequestCallback) => {
        rafCallbacks.push(callback);
        return rafCallbacks.length;
      }
    },
    cancelAnimationFrame: { configurable: true, value: () => undefined }
  });
}

function optionLabels(root: Element): readonly string[] {
  return [...root.querySelectorAll<HTMLElement>('[role="option"] span')].map((item) => item.textContent ?? "");
}

function singleTextSplice(previous: string, next: string): { readonly from: number; readonly to: number; readonly replacement: string } {
  let from = 0;
  while (from < previous.length && from < next.length && previous[from] === next[from]) from += 1;
  let suffix = 0;
  while (
    suffix < previous.length - from
    && suffix < next.length - from
    && previous[previous.length - suffix - 1] === next[next.length - suffix - 1]
  ) suffix += 1;
  return {
    from,
    to: previous.length - suffix,
    replacement: next.slice(from, next.length - suffix)
  };
}

interface TestDragTransfer {
  readonly types: readonly string[];
  readonly files: readonly File[];
  dropEffect: string;
  getData(type: string): string;
}

function dragTransfer(options: {
  readonly types: readonly string[];
  readonly files?: readonly File[];
  readonly getData?: (type: string) => string;
}): TestDragTransfer {
  return {
    types: options.types,
    files: options.files ?? [],
    dropEffect: "none",
    getData: options.getData ?? (() => "")
  };
}

async function dispatchDrag(element: HTMLElement, type: string, transfer: TestDragTransfer, clientX: number, clientY: number): Promise<void> {
  const ownerWindow = required(element.ownerDocument.defaultView) as Window & typeof globalThis;
  const event = new ownerWindow.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: transfer },
    clientX: { value: clientX },
    clientY: { value: clientY },
    relatedTarget: { value: null }
  });
  await act(async () => element.dispatchEvent(event));
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected test value");
  return value;
}
