import { describe, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import type { ComposerDraft, ConnectionProfile, ExtensionSettingsApi, ExtensionMainViewSurfaceView, PendingMessageFork, PendingSideChatDraft, SideChatOperationView } from "./model.js";
import { recoverSideChatDraft } from "./side-chat-draft-recovery.js";
import { bindTaskDeletions, deleteSelectedTasks, type PendingTaskDeletion, type TaskDeletionReceipt } from "./task-deletion-receipt.js";
import { bindTaskInputRecovery, inputAdmissionUnknown, pendingInputError, type PendingTaskInput, type TaskInputOutcome, type TaskInputRecovery, type TaskInputSubmission } from "./task-input-admission.js";
import { bindExtensionSettingsOperationJournal, extensionSettingsProfilePin, parsePendingExtensionSettingsOperation, type ExtensionSettingsOperationReceipt } from "./extension-settings-operation.js";

describe("durable composer draft surfaces", () => {
  it("retains the original memory tidy operation only for its paired node and clears only a matching receipt", async () => {
    const database = draftDatabase(), before = local(database.value);
    const profile: ConnectionProfile = { id: "c", deviceId: "phone", serverId: "n", name: "Desktop", origin: "https://node.example",
      endpointPublicKey: "a".repeat(64), lastConnectedAt: 1 };
    expect(await before.memoryTidyOperation(profile, "claim", "first")).toBe("first");
    const restarted = local(database.value);
    expect(await restarted.memoryTidyOperation(profile, "claim", "second")).toBe("first");
    expect(await restarted.memoryTidyOperation({ ...profile, serverId: "other" }, "read")).toBeUndefined();
    await restarted.memoryTidyOperation(profile, "finish", "second");
    expect(await restarted.memoryTidyOperation(profile, "read")).toBe("first");
    await restarted.memoryTidyOperation(profile, "finish", "first");
    expect(await restarted.memoryTidyOperation(profile, "read")).toBeUndefined();
  });
  it("restores the exact navigated task slot without sharing a direct task window or another boot owner", async () => {
    const database = draftDatabase();
    const before = local(database.value);
    await before.saveDraft("server", "profile", "second", draft("Main window"));
    await before.saveDraft("server", "profile", "second", draft("Direct second window"), "task-window:1");
    await before.saveDraft("server", "profile", "second", draft("From the first window"), "task-window:1:navigation:first");
    await before.saveDraft("server", "profile", "second", draft("From the third window"), "task-window:1:navigation:third");
    const restarted = local(database.value);
    expect((await restarted.readDraft("server", "profile", "second", "task-window:1:navigation:first"))?.text).toBe("From the first window");
    expect((await restarted.readDraft("server", "profile", "second", "task-window:1:navigation:third"))?.text).toBe("From the third window");
    expect((await restarted.readDraft("server", "profile", "second", "task-window:1"))?.text).toBe("Direct second window");
    expect((await restarted.readDraft("server", "profile", "second"))?.text).toBe("Main window");
    expect(await restarted.readDraft("server", "profile", "first", "task-window:1")).toBeUndefined();
  });

  it("cold-restores the original file and editable image vectors in task and new-task drafts", async () => {
    const database = draftDatabase(), before = local(database.value);
    const file = new File(["original image bytes"], "original.jpg", { type: "image/jpeg", lastModified: 123 });
    const attachment = { id: "image-original", kind: "image" as const, file, annotationStrokes: [{ points: [{ x: 0.2, y: 0.4 }, { x: 0.6, y: 0.8 }] }] };
    const first = { ...draft("Marked image"), attachments: [attachment] };
    const newTask = { selection: { kind: "target" as const, targetId: "project" }, nativeStart: { kind: "fresh" as const }, providerId: "vision", modelId: "multimodal", fastMode: false,
      permissionMode: "ask" as const, planMode: false, text: first.text, editorDocument: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: first.text }] }] }, mentions: [], attachments: first.attachments };
    await before.saveDraft("node", "profile", "task", first, "task-window:1");
    await before.saveNewSessionDraft("node\u0000profile", newTask);
    const restarted = local(database.value), restoredTask = await restarted.readDraft("node", "profile", "task", "task-window:1"), restoredNew = await restarted.readNewSessionDraft("node\u0000profile");
    for (const restored of [restoredTask, restoredNew]) {
      expect(restored?.attachments[0]?.annotationStrokes).toEqual(attachment.annotationStrokes);
      const original = restored!.attachments[0]!.file;
      expect([original.name, original.type, original.lastModified, await original.text()]).toEqual([file.name, file.type, 123, "original image bytes"]);
      expect(restored!.attachments[0]!.previewUrl).toBeUndefined();
    }
    await restarted.saveDraft("node", "profile", "task", { ...first, attachments: [{ id: attachment.id, kind: attachment.kind, file }] }, "task-window:1");
    expect((await local(database.value).readDraft("node", "profile", "task", "task-window:1"))?.attachments[0]?.annotationStrokes).toBeUndefined();
    expect((await local(database.value).readNewSessionDraft("node\u0000profile"))?.attachments[0]?.annotationStrokes).toEqual(attachment.annotationStrokes);
    expect(await restarted.readDraft("node", "profile", "task", "task-window:2")).toBeUndefined();
  });

  it("cold-recovers a selected Side Chat quote from its original operation without creating another task", async () => {
    const database = draftDatabase(), before = local(database.value);
    const receipt: PendingSideChatDraft = { operationId: "side-chat-original", sourceSessionId: "source", sourceGeneration: "4", backendId: "native", targetId: "project",
      quote: { id: "quote", sessionId: "source", kind: "message", text: "Frozen selected answer", messageId: "message", sourceEventId: "event", role: "assistant" } };
    await expect(before.compareAndSetPendingSideChat("node", "profile", "source", undefined, receipt)).resolves.toBe(true);
    const open = vi.fn(async (_sessionId: string, _generation: bigint, options?: { readonly operationId?: string; readonly beforeDispatch?: (operationId: string) => Promise<void> }) => {
      expect(await before.readPendingSideChat("node", "profile", "source")).toEqual(receipt);
      await options?.beforeDispatch?.(receipt.operationId); throw new Error("lost original response");
    });
    const check = vi.fn(async (): Promise<SideChatOperationView> => ({ state: "pending" }));
    const api = (state: LocalState) => ({ openSideChat: open, readSideChatOperation: check,
      readPendingSideChat: (source: string) => state.readPendingSideChat("node", "profile", source),
      savePendingSideChat: (source: string, previous: PendingSideChatDraft | undefined, next: PendingSideChatDraft | undefined) => state.compareAndSetPendingSideChat("node", "profile", source, previous, next),
      adoptPendingSideChat: (expected: PendingSideChatDraft, child: { readonly sessionId: string }, append: boolean, current: () => boolean) =>
        state.adoptPendingSideChat("node", "profile", expected, child.sessionId, "application", "application", append, current) });
    await expect(recoverSideChatDraft(api(before), receipt, { isCurrent: () => true, dispatch: true })).rejects.toThrow("lost original");
    const restarted = local(database.value), retained = await restarted.readPendingSideChat("node", "profile", "source");
    expect(retained).toEqual(receipt); expect(await restarted.readPendingSideChat("node", "other-profile", "source")).toBeUndefined();
    check.mockResolvedValueOnce({ state: "succeeded", sessionId: "exact-child", generation: 4n });
    await expect(recoverSideChatDraft(api(restarted), retained!, { isCurrent: () => true })).resolves.toEqual({ state: "adopted", sessionId: "exact-child" });
    expect(open).toHaveBeenCalledOnce(); expect(await restarted.readPendingSideChat("node", "profile", "source")).toBeUndefined();
    const child = await local(database.value).readDraft("node", "profile", "exact-child");
    expect(JSON.stringify(child?.editorDocument)).toContain("Frozen selected answer");
    expect(JSON.stringify(child?.editorDocument)).toContain('"sourceEventId":"event"');
  });

  it("settles only the original message fork and preserves an existing child draft", async () => {
    const database = draftDatabase(), before = local(database.value);
    const original: PendingMessageFork = { operationId: "original-fork", sourceSessionId: "source", sourceGeneration: "4",
      backendId: "codex", targetId: "project", messageId: "message", eventId: "event", nativeEntryId: "parent",
      displayName: "Original task branch", draft: { text: "The source prompt" } };
    const other = { ...original, operationId: "different-fork", draft: { text: "Different prompt" } };
    await expect(before.stageMessageFork("node", "profile", original, "application")).resolves.toEqual(original);
    const restarted = local(database.value);
    await expect(restarted.stageMessageFork("node", "profile", other, "application")).resolves.toEqual(original);
    expect(await restarted.readPendingMessageFork("node", "other-profile", "source", "event", "application")).toBeUndefined();
    const child = { sessionId: "same-child", surface: "application" } as const;
    await restarted.saveDraft("node", "profile", child.sessionId, draft("Already editing in the child"));
    await expect(restarted.finishMessageFork("node", "profile", other, "application", () => true, child)).resolves.toBe(false);
    await expect(restarted.finishMessageFork("node", "profile", original, "application", () => false, child)).resolves.toBe(false);
    await expect(restarted.finishMessageFork("node", "profile", original, "application", () => true, child)).resolves.toBe(true);
    expect(await restarted.readPendingMessageFork("node", "profile", "source", "event", "application")).toBeUndefined();
    expect((await restarted.readDraft("node", "profile", child.sessionId))?.text).toBe("Already editing in the child");
  });

  it("keeps the original history destination on restart and rejects a different child operation or mixed native boundary", async () => {
    const database = draftDatabase(), before = local(database.value);
    const original: PendingMessageFork = { operationId: "history-operation", sourceSessionId: "source", sourceGeneration: "2",
      targetId: "project", backendId: "source-backend", eventId: "source-event", messageId: "source-message", nativeEntryId: "",
      displayName: "History branch", historyTarget: { backendId: "approved-computer", providerId: "provider", modelId: "m", fastMode: false },
      draft: { text: "Original user prompt" } };
    await before.stageMessageFork("node", "profile", original, "application");
    const restarted = local(database.value);
    const changed = { ...original, historyTarget: { ...original.historyTarget!, backendId: "different-computer" } };
    expect(await restarted.stageMessageFork("node", "profile", changed, "application")).toEqual(original);
    expect(await restarted.finishMessageFork("node", "profile", changed, "application", () => true)).toBe(false);
    await expect(restarted.stageMessageFork("node", "profile", { ...original, nativeEntryId: "native" }, "application")).rejects.toThrow();
    expect(await restarted.finishMessageFork("node", "profile", original, "application", () => true, { sessionId: "child", surface: "application" })).toBe(true);
    expect((await restarted.readDraft("node", "profile", "child"))?.text).toBe("Original user prompt");
  });

  it.each(["operation", "generation", "backend", "target", "quote"] as const)("rejects a changed Side Chat %s before dispatching or querying the original operation", async change => {
    const state = local(draftDatabase().value);
    const receipt: PendingSideChatDraft = { operationId: "side-chat-original", sourceSessionId: "source", sourceGeneration: "4", backendId: "native", targetId: "project",
      quote: { id: "quote", sessionId: "source", kind: "message", text: "Original selected answer", messageId: "message", sourceEventId: "event", role: "assistant" } };
    const replacement: PendingSideChatDraft = { ...receipt,
      ...(change === "operation" ? { operationId: "side-chat-replacement" } : {}),
      ...(change === "generation" ? { sourceGeneration: "5" } : {}),
      ...(change === "backend" ? { backendId: "foreign-native" } : {}),
      ...(change === "target" ? { targetId: "foreign-project" } : {}),
      ...(change === "quote" ? { quote: { ...receipt.quote!, text: "A different selection" } } : {}) };
    await state.compareAndSetPendingSideChat("node", "profile", "source", undefined, replacement);
    const openSideChat = vi.fn(async () => "unexpected-child"), readSideChatOperation = vi.fn(async (): Promise<SideChatOperationView> => ({ state: "pending" }));
    const adoptPendingSideChat = vi.fn(async (): Promise<"stale"> => "stale"), savePendingSideChat = vi.fn(async () => false);
    await expect(recoverSideChatDraft({ openSideChat, readSideChatOperation, adoptPendingSideChat, savePendingSideChat,
      readPendingSideChat: source => state.readPendingSideChat("node", "profile", source) }, receipt, { isCurrent: () => true, dispatch: true }))
      .rejects.toThrow("The original Side Chat draft receipt changed.");
    expect(openSideChat).not.toHaveBeenCalled(); expect(readSideChatOperation).not.toHaveBeenCalled();
    expect(adoptPendingSideChat).not.toHaveBeenCalled(); expect(savePendingSideChat).not.toHaveBeenCalled();
    expect(await state.readPendingSideChat("node", "profile", "source")).toEqual(replacement);
  });

  it("CAS-adopts into the exact task-window child slot and retains an existing draft until explicit insertion", async () => {
    const database = draftDatabase(), state = local(database.value);
    const receipt: PendingSideChatDraft = { operationId: "side-chat-slot", sourceSessionId: "source", sourceGeneration: "2", backendId: "native", targetId: "project",
      quote: { id: "file-quote", sessionId: "source", kind: "file", sourcePath: "src/a.ts", startLine: 2, endLine: 3, text: "Selected source lines" } };
    await state.compareAndSetPendingSideChat("node", "profile", "source", undefined, receipt, "task-window:2");
    await state.saveDraft("node", "profile", "child", draft("User's current draft"), "task-window:2");
    await state.saveDraft("node", "profile", "child", draft("Other repeated window"), "task-window:1");
    await state.saveDraft("node", "profile", "child", draft("Application window"));
    await expect(state.adoptPendingSideChat("node", "profile", receipt, "child", "task-window:2", "task-window:2")).resolves.toBe("existing");
    expect(await state.readPendingSideChat("node", "profile", "source", "task-window:2")).toEqual(receipt);
    await expect(state.adoptPendingSideChat("node", "profile", receipt, "child", "task-window:2", "task-window:2", true, () => false)).resolves.toBe("stale");
    expect((await state.readDraft("node", "profile", "child", "task-window:2"))?.text).toBe("User's current draft");
    await expect(state.adoptPendingSideChat("node", "profile", receipt, "child", "task-window:2", "task-window:2", true)).resolves.toBe("adopted");
    const child = await state.readDraft("node", "profile", "child", "task-window:2");
    expect(child?.text).toContain("User's current draft"); expect(JSON.stringify(child?.editorDocument)).toContain("Selected source lines");
    expect((await state.readDraft("node", "profile", "child", "task-window:1"))?.text).toBe("Other repeated window");
    expect((await state.readDraft("node", "profile", "child"))?.text).toBe("Application window");
    await expect(state.adoptPendingSideChat("node", "profile", receipt, "child", "task-window:2", "task-window:2", true)).resolves.toBe("stale");
  });
  it("cold-restores a content-free native preparation receipt only for its original node and connection", async () => {
    const database = draftDatabase(), state = local(database.value);
    const preparation = { draftId: "original_draft_incarnation", operationId: "prepare-original", configurationKey: "[project,account,model]",
      sessionId: "prepared-task", discardOperationId: "discard-original" };
    const value = { selection: { kind: "target" as const, targetId: "project" }, nativeStart: { kind: "fresh" as const },
      providerId: "account", modelId: "model", fastMode: false, permissionMode: "ask" as const, planMode: false,
      text: "First input stays here", editorDocument: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "First input stays here" }] }] },
      mentions: [], attachments: [], preparation };
    await state.saveNewSessionDraft("node\u0000connection", value);
    expect((await local(database.value).readNewSessionDraft("node\u0000connection"))?.preparation).toEqual(preparation);
    expect(await state.readNewSessionDraft("node\u0000other")).toBeUndefined();
    expect(await state.readNewSessionDraft("other-node\u0000connection")).toBeUndefined();
  });
  it("persists creator intent only with its exact leading invocation and keeps owners independent", async () => {
    const database = draftDatabase(), state = local(database.value);
    const creator: ComposerDraft = { ...draft("/joko-plugin-creator Build a timer"), builtinSkillIntent: "plugin_creator" };
    await state.saveDraft("server", "profile", "session", creator);
    expect(await local(database.value).readDraft("server", "profile", "session")).toMatchObject(creator);
    expect(await state.readDraft("server", "other", "session")).toBeUndefined();
    await state.saveDraft("server", "profile", "session", { ...creator, text: "Ordinary draft" });
    expect((await state.readDraft("server", "profile", "session"))?.builtinSkillIntent).toBeUndefined();
  });

  it("keeps application and repeated task-window slots independent across save, CAS, clear and reopen", async () => {
    const database = draftDatabase(), application = local(database.value), first = local(database.value), second = local(database.value);
    await application.saveDraft("server", "profile", "session", draft("Main"));
    await Promise.all([
      first.saveDraft("server", "profile", "session", draft("First"), "task-window:0"),
      second.saveDraft("server", "profile", "session", draft("Second"), "task-window:1")
    ]);
    expect(database.keys().map(key => JSON.parse(key))).toEqual([
      ["server", "profile", "session", "application"], ["server", "profile", "session", "task-window:0"], ["server", "profile", "session", "task-window:1"]
    ]);
    const old = await first.readDraftSnapshot("server", "profile", "session", "task-window:0");
    expect(old.revision).toBe(1);
    await expect(first.saveDraftIfRevision("server", "profile", "session", draft("First current"), old.revision, "task-window:0")).resolves.toBe(2);
    await expect(first.saveDraftIfRevision("server", "profile", "session", draft("Stale"), old.revision, "task-window:0")).resolves.toBeUndefined();
    await expect(second.saveDraftIfRevision("server", "profile", "session", draft("Second current"), 1, "task-window:1")).resolves.toBe(2);
    await first.saveDraft("server", "profile", "session", draft(""), "task-window:0");
    const reopened = local(database.value);
    expect((await reopened.readDraft("server", "profile", "session", "task-window:0"))?.text).toBe("");
    expect((await reopened.readDraft("server", "profile", "session", "task-window:1"))?.text).toBe("Second current");
    expect((await reopened.readDraft("server", "profile", "session"))?.text).toBe("Main");
    expect((await reopened.readDraftSnapshot("server", "other-profile", "session", "task-window:1")).revision).toBe(0);
  });

  it("keys each draft by server, profile, task and surface and rejects malformed surface identities", async () => {
    const database = draftDatabase(), state = local(database.value);
    await state.saveDraft("server", "profile", "session", draft("Independent"), "task-window:1");
    await expect(state.readDraft("server", "profile", "session")).resolves.toBeUndefined();
    await expect(state.readDraft("server", "profile", "session", "task-window:0")).resolves.toBeUndefined();
    await expect(state.saveDraft("server", "profile", "session", draft("Current"))).resolves.toBeUndefined();
    expect(database.keys()).toEqual(["task-window:1", "application"].map(surface =>
      JSON.stringify(["server", "profile", "session", surface])));
    expect((await state.readDraft("server", "profile", "session", "task-window:1"))?.text).toBe("Independent");
    for (const surface of ["task-window:-1", "task-window:01", "task-window:1.5", "task-window:9007199254740992", "other"]) {
      await expect(state.readDraft("server", "profile", "session", surface as "application")).rejects.toThrow("valid server");
    }
  });

  it("deletes every draft and staged file of the confirmed task and rejects writes from a late window after reopening", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const database = draftDatabase(), windowA = local(database.value), windowB = local(database.value);
      const task = 'task",1', attachment = { id: "image", kind: "image" as const, file: new File(["staged"], "private.png", { type: "image/png" }) };
      const input = { ...draft("Unsent content"), attachments: [attachment] };
      const surfaces = ["application", "task-window:1", "task-window:2:navigation:parent", "partner-window"] as const;
      for (const surface of surfaces) await windowA.saveDraft("server", "profile", task, input, surface);
      const edit = { operationId: "edit", sourceMessageId: "message", sourceEventId: "event", expectedGeneration: 1n, target: { kind: "session_start" as const }, draft: input };
      expect(await windowA.stagePendingMessageEdit("server", "profile", task, "application", edit, 1)).toBe(true);
      for (const [server, profile, id] of [["other", "profile", task], ["server", "other", task], ["server", "profile", task + "sibling"]] as const) {
        await windowA.saveDraft(server, profile, id, draft("Other task"));
      }

      await windowA.discardDeletedSessionDrafts("server", "profile", [task, task]);
      await windowB.saveDraft("server", "profile", task, input, "task-window:3");
      await expect(windowB.saveDraftIfRevision("server", "profile", task, input, 0, "task-window:4")).resolves.toBeUndefined();
      await expect(windowB.stagePendingMessageEdit("server", "profile", task, "application", edit, 0)).resolves.toBe(false);
      await expect(windowB.finishPendingMessageEdit("server", "profile", task, "application", edit.operationId, true)).resolves.toBeUndefined();
      const restarted = local(database.value);
      for (const surface of [...surfaces, "task-window:3", "task-window:4"] as const) {
        expect(await restarted.readDraftSnapshot("server", "profile", task, surface)).toEqual({ revision: 0 });
      }
      for (const [server, profile, id] of [["other", "profile", task], ["server", "other", task], ["server", "profile", task + "sibling"]] as const) {
        expect((await restarted.readDraft(server, profile, id))?.text).toBe("Other task");
      }
      const historyEdit = { operationId: "history-edit", sourceMessageId: "message", sourceEventId: "event", expectedGeneration: 7n, target: { kind: "history" as const }, draft: draft("History edit") };
      expect(await restarted.stagePendingMessageEdit("other", "profile", task, "application", historyEdit, 1)).toBe(true);
      expect(await restarted.readPendingMessageEdit("other", "profile", task, "application")).toMatchObject({
        operationId: "history-edit", target: { kind: "history" }, expectedGeneration: 7n
      });
      await restarted.finishPendingMessageEdit("other", "profile", task, "application", "history-edit", false);
      expect(await restarted.readPendingMessageEdit("other", "profile", task, "application")).toBeUndefined();
      expect(database.keys()).toHaveLength(4);
    } finally { vi.unstubAllGlobals(); }
  });

  it("settles the original side chat and fork receipts without installing drafts into a subsequently deleted child", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const database = draftDatabase(), before = local(database.value);
      const side: PendingSideChatDraft = { operationId: "side", sourceSessionId: "source", sourceGeneration: "4", backendId: "native", targetId: "project",
        quote: { id: "quote", sessionId: "source", kind: "message", text: "Selected", messageId: "message", sourceEventId: "event", role: "assistant" } };
      const fork: PendingMessageFork = { operationId: "fork", sourceSessionId: "source", sourceGeneration: "4", backendId: "native", targetId: "project",
        eventId: "event", messageId: "message", nativeEntryId: "entry", displayName: "Fork", draft: { text: "Text" } };
      await before.compareAndSetPendingSideChat("server", "profile", "source", undefined, side);
      await before.stageMessageFork("server", "profile", fork, "application");
      await before.discardDeletedSessionDrafts("server", "profile", ["child"]);
      const restarted = local(database.value);
      expect(await restarted.adoptPendingSideChat("server", "profile", side, "child")).toBe("stale");
      expect(await restarted.finishMessageFork("server", "profile", fork, "application", () => true, { sessionId: "child", surface: "application" })).toBe(false);
      expect(await restarted.readPendingSideChat("server", "profile", "source")).toBeUndefined();
      expect(await restarted.readPendingMessageFork("server", "profile", "source", "event", "application")).toBeUndefined();
      expect(await restarted.readDraft("server", "profile", "child")).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });

  it("cold-reads only the original paired deletion and keeps the file through missing, in-flight, foreign and retired replies", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const database = draftDatabase(), before = local(database.value);
      const profile: ConnectionProfile = { id: "connection", deviceId: "device", serverId: "node", name: "Original", origin: "https://node.example/",
        endpointPublicKey: `ed25519:${"a".repeat(64)}`, entryId: "entry", transportKind: "iroh" };
      const input = { ...draft("Draft"), attachments: [{ id: "file", kind: "image" as const, file: new File(["staged"], "private.png", { type: "image/png" }) }] };
      await before.saveDraft("node", "connection", "task", input);
      const read = vi.fn(async (_original: PendingTaskDeletion, _signal?: AbortSignal): Promise<TaskDeletionReceipt> => ({ state: "missing" }));
      const dispatch = vi.fn(async (_id: string, _deleteNative: boolean, _operationId: string) => { throw new Error("Connection lost after dispatch"); }), schedule = vi.fn();
      const gateway = { deleteSession: dispatch, deleteSchedule: schedule, read }, intent = { kind: "session" as const, id: "task", deleteNative: true };
      await expect(bindTaskDeletions(profile, before, gateway, () => undefined).remove(intent)).rejects.toThrow("Connection lost after dispatch");
      const restarted = local(database.value), [original] = await restarted.listTaskDeletions(profile);
      expect(original).toEqual({ ...intent, operationId: expect.any(String) }); expect(dispatch).toHaveBeenCalledExactlyOnceWith("task", true, original!.operationId);
      for (const foreign of [{ ...profile, deviceId: "different" }, { ...profile, entryId: "other" }, { ...profile, origin: "https://other.example/" }, { ...profile, endpointPublicKey: `ed25519:${"b".repeat(64)}` }]) {
        expect(await restarted.listTaskDeletions(foreign)).toEqual([]);
      }
      let owned = true;
      const binding = bindTaskDeletions(profile, restarted, gateway, () => { if (!owned) throw new Error("Original node retired"); });
      await expect(binding.remove(intent)).rejects.toThrow("Check the original task deletion");
      const signal = new AbortController().signal;
      read.mockResolvedValueOnce({ state: "pending" });
      expect(await binding.recover(signal)).toBe(true);
      read.mockImplementationOnce(async () => { owned = false; return { state: "succeeded" }; });
      expect(await binding.recover(signal)).toBe(true);
      expect((await restarted.readDraft("node", "connection", "task"))?.attachments[0]?.file.name).toBe("private.png");
      expect(await restarted.listTaskDeletions(profile)).toEqual([original]);
      owned = true; read.mockResolvedValueOnce({ state: "succeeded" });
      expect(await binding.recover(signal)).toBe(false);
      expect(await restarted.listTaskDeletions(profile)).toEqual([]);
      expect(await local(database.value).readDraft("node", "connection", "task")).toBeUndefined();
      expect(read.mock.calls.every(([row]) => row.operationId === original!.operationId)).toBe(true);
      expect(dispatch).toHaveBeenCalledOnce(); expect(schedule).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("continues selected deletions after refusal, separates uncertain replies and only purges confirmed drafts", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const store = local(draftDatabase().value);
      const profile: ConnectionProfile = { id: "c", deviceId: "d", serverId: "n", origin: "https://node.example", name: "Original" };
      const tasks = ["refused", "unknown", "changed", "confirmed", "last"];
      for (const id of tasks) await store.saveDraft("n", "c", id, draft(id));
      const read = vi.fn(async ({ id }: PendingTaskDeletion): Promise<TaskDeletionReceipt> => {
        if (id === "unknown") return { state: "pending" };
        if (id === "confirmed") return { state: "succeeded" };
        return { state: "failed", message: "Denied", stateMayHaveChanged: id === "changed" };
      });
      const dispatch = vi.fn(async (id: string) => { if (id !== "last") throw new Error("Lost response"); });
      const binding = bindTaskDeletions(profile, store, { read, deleteSession: dispatch, deleteSchedule: vi.fn() }, () => undefined);
      const remove = (id: string) => binding.remove({ kind: "session", id, deleteNative: false });
      const result = await deleteSelectedTasks(tasks, () => true, remove);
      expect(result?.completed).toEqual(["confirmed", "last"]);
      expect(result?.unconfirmed).toEqual(["unknown", "changed"]);
      expect(result?.failures).toEqual([{ session: "refused", reason: new Error("Denied") }]);
      expect(dispatch.mock.calls.map(([id]) => id)).toEqual(tasks);
      const originals = await store.listTaskDeletions(profile);
      expect(originals.map(task => task.id).sort()).toEqual(["changed", "unknown"]);
      read.mockRejectedValueOnce(new Error("Still offline"));
      expect((await deleteSelectedTasks(["unknown", "changed"], () => true, remove))?.unconfirmed).toEqual(["unknown", "changed"]);
      expect(dispatch).toHaveBeenCalledTimes(5);
      expect(await store.listTaskDeletions(profile)).toEqual(originals);
      for (const id of tasks.slice(0, 3)) expect((await store.readDraft("n", "c", id))?.text).toBe(id);
      for (const id of tasks.slice(3)) expect(await store.readDraft("n", "c", id)).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });

  it("retires the original deletion selection before another connection can receive a write or result", async () => {
    let active = true;
    const remove = vi.fn(async (_id: string) => { active = false; });
    expect(await deleteSelectedTasks(["a", "b"], () => active, remove)).toBeUndefined();
    expect(remove).toHaveBeenCalledExactlyOnceWith("a");
    expect(await deleteSelectedTasks(["c"], () => active, remove)).toBeUndefined();
    expect(remove).toHaveBeenCalledOnce();
    active = true;
    expect(await deleteSelectedTasks(["d"], () => active, remove)).toBeUndefined();
  });

  it("uses only the original Schedule cleanup manifest after restart and never retires a replacement request", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const state = local(draftDatabase().value);
      const profile: ConnectionProfile = { id: "c", deviceId: "d", serverId: "n", origin: "https://node.example", name: "Original" };
      const request: PendingTaskDeletion = { kind: "schedule", id: "schedule", operationId: "11111111-1111-4111-8111-111111111111" };
      for (const id of ["done", "failed", "in-flight", "foreign"]) await state.saveDraft("n", "c", id, draft(id));
      await state.claimTaskDeletion(profile, request);
      const schedule = { scheduleId: "schedule", disposition: "delete" as const, generatedSessionIds: ["done", "failed", "in-flight"],
        completedSessionIds: ["done", "failed", "foreign"], failures: [{ sessionId: "failed", message: "Failed" }], inflightCount: 1 };
      const read = vi.fn(async (): Promise<TaskDeletionReceipt> => ({ state: "succeeded", schedule }));
      const submit = vi.fn(), binding = bindTaskDeletions(profile, state, { read, deleteSession: vi.fn(), deleteSchedule: submit }, () => undefined);
      await expect(binding.remove({ kind: "schedule", id: "schedule" })).resolves.toEqual(schedule);
      expect(submit).not.toHaveBeenCalled(); expect(read).toHaveBeenCalledExactlyOnceWith(request);
      expect(await state.readDraft("n", "c", "done")).toBeUndefined();
      const replacement = { ...request, operationId: "22222222-2222-4222-8222-222222222222" };
      await state.claimTaskDeletion(profile, replacement); await state.finishTaskDeletion(profile, request, ["failed"]);
      expect(await state.listTaskDeletions(profile)).toEqual([replacement]);
      for (const id of ["failed", "in-flight", "foreign"]) expect((await state.readDraft("n", "c", id))?.text).toBe(id);
    } finally { vi.unstubAllGlobals(); }
  });

  it("holds an unconfirmed ordinary input in its original window until the owner's receipt resolves and restores its failed file once", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const database = draftDatabase(), before = local(database.value);
      const profile: ConnectionProfile = { id: "c", serverId: "n", deviceId: "original-device", name: "Original", origin: "https://node.example/" };
      const original = { ...draft("First input"), attachments: [{ id: "file", kind: "file" as const, file: new File(["original bytes"], "first.txt") }] };
      const digest = "a".repeat(64), slot = "task-window:1";
      const send = vi.fn(async (_id: string, _draft: ComposerDraft, admission: { original: TaskInputSubmission }): Promise<void> => {
        await admission.original.beforeDispatch(digest);
        throw Object.assign(new Error("Lost response"), { code: inputAdmissionUnknown });
      });
      const read = vi.fn(async (_row: PendingTaskInput): Promise<TaskInputOutcome> => "unconfirmed");
      const restored = vi.fn<(_id: string, result: TaskInputRecovery) => void>();
      let active = true;
      const access = { surface: async () => slot as "task-window:1", send, read, restored, current: () => { if (!active) throw new Error("Original node retired"); } };
      await expect(bindTaskInputRecovery(profile, before, access).send("task", original, { expectedGeneration: 4n })).rejects.toSatisfy(pendingInputError);
      const restarted = local(database.value), binding = bindTaskInputRecovery(profile, restarted, access);
      const [record] = await binding.list("task");
      if (!record) throw new Error("Missing original input");
      expect(record).toEqual({ sessionId: "task", generation: 4n, operationId: expect.any(String), mutationDigest: digest });
      expect(await restarted.listTaskInputs(profile, "task", "application")).toEqual([]);
      expect(await restarted.listTaskInputs({ ...profile, deviceId: "other-device" }, "task", slot)).toEqual([]);
      expect(await restarted.listTaskInputs({ ...profile, origin: "https://other.example/" }, "task", slot)).toEqual([]);
      await restarted.saveDraft("n", "c", "task", draft("Later input"), slot);
      send.mockImplementationOnce(async (_id, _draft, admission) => { await admission.original.beforeDispatch("b".repeat(64)); });
      await binding.send("task", draft("Independent user input"), { expectedGeneration: 5n });
      expect(await binding.list("task")).toEqual([record]);
      expect(await binding.check(record)).toBe("unconfirmed");
      read.mockImplementationOnce(async () => { active = false; return "rejected"; });
      await expect(binding.check(record)).rejects.toThrow("Original node retired");
      expect((await restarted.readDraft("n", "c", "task", slot))?.text).toBe("Later input");
      active = true; read.mockResolvedValueOnce("rejected");
      expect(await binding.check(record)).toBe("rejected");
      const recovered = await restarted.readDraft("n", "c", "task", slot);
      expect(recovered?.text).toContain("First input"); expect(recovered?.text).toContain("Later input");
      expect(await recovered?.attachments[0]?.file.text()).toBe("original bytes");
      expect(await binding.list("task")).toEqual([]);
      expect(await binding.check(record)).toBe("unconfirmed");
      expect(restored).toHaveBeenCalledOnce(); expect(send).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("restores a prepared input only on explicit request and prevents its late preparation from being admitted", async () => {
    const state = local(draftDatabase().value);
    const profile: ConnectionProfile = { id: "c", serverId: "n", deviceId: "device", name: "Original", origin: "https://node.example/" };
    const record: PendingTaskInput = { operationId: "11111111-1111-4111-8111-111111111111", sessionId: "task", generation: 3n };
    await state.saveDraft("n", "c", "task", draft("Unsubmitted input"));
    expect(await state.stageTaskInput(profile, "application", record, draft("Unsubmitted input"), true)).toBe(true);
    const send = vi.fn(), read = vi.fn();
    const binding = bindTaskInputRecovery(profile, state, { surface: async () => "application", send, read, current: () => undefined, restored: vi.fn() });
    expect(await binding.check(record)).toBe("unconfirmed");
    expect(await binding.check(record, undefined, true)).toBe("rejected");
    await expect(state.markTaskInputIssued(profile, "application", record, "b".repeat(64))).rejects.toThrow("changed before admission");
    expect((await state.readDraft("n", "c", "task"))?.text).toBe("Unsubmitted input");
    expect(read).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  });

  it("retires the deleted task's input in every window only for the paired owner of the deletion", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const state = local(draftDatabase().value);
      const profile: ConnectionProfile = { id: "c", serverId: "n", deviceId: "original", name: "Original", origin: "https://node.example/" };
      const other = { ...profile, deviceId: "other", origin: "https://other.example/" };
      const record = { operationId: "11111111-1111-4111-8111-111111111111", sessionId: "task", generation: 1n };
      for (const owner of [profile, other]) for (const slot of ["application", "task-window:1"] as const) {
        expect(await state.stageTaskInput(owner, slot, record, draft("Private original"))).toBe(true);
      }
      const deletion = await state.claimTaskDeletion(profile, { kind: "session", id: "task", operationId: "22222222-2222-4222-8222-222222222222", deleteNative: false });
      await state.finishTaskDeletion(profile, deletion, ["task"]);
      for (const slot of ["application", "task-window:1"] as const) {
        expect(await state.listTaskInputs(profile, "task", slot)).toEqual([]);
        expect(await state.listTaskInputs(other, "task", slot)).toEqual([record]);
        expect(await state.stageTaskInput(profile, slot, record, draft("Late original"))).toBe(false);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it("restores multiple rejected inputs in sending order ahead of a newer draft", async () => {
    vi.stubGlobal("IDBKeyRange", { bound: (lower: string, upper: string) => ({ lower, upper }) });
    try {
      const state = local(draftDatabase().value);
      const profile: ConnectionProfile = { id: "c", serverId: "n", deviceId: "device", name: "Original", origin: "https://node.example/" };
      for (const [operationId, text] of [["22222222-2222-4222-8222-222222222222", "First original"], ["11111111-1111-4111-8111-111111111111", "Second original"]] as const) {
        const record = { operationId, sessionId: "task", generation: 1n };
        expect(await state.stageTaskInput(profile, "application", record, draft(text))).toBe(true);
        await state.markTaskInputIssued(profile, "application", record, "a".repeat(64));
      }
      await state.saveDraft("n", "c", "task", draft("Newest local text"));
      const binding = bindTaskInputRecovery(profile, state, { surface: async () => "application", send: vi.fn(),
        read: async () => "rejected", current: () => undefined, restored: vi.fn() });
      for (const record of await binding.list("task")) expect(await binding.check(record)).toBe("rejected");
      const current = (await state.readDraft("n", "c", "task"))!;
      expect(current.text).toMatch(/First original\s+Second original\s+Newest local text/u);
      expect(await binding.list("task")).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("durable original plugin settings operations", () => {
  const profile: ConnectionProfile = { id: "connection", deviceId: "device", serverId: "node", origin: "https://node.example/", name: "Original node",
    endpointPublicKey: `ed25519:${"a".repeat(64)}`, transportKind: "iroh", entryId: "original-entry" };
  const record = () => parsePendingExtensionSettingsOperation({ operationId: "11111111-1111-4111-8111-111111111111", kind: "setExtensionSettingsRoutingData",
    extensionId: "extension-original", resourceId: "resource-original", resourceRevision: "4", discoveredRevision: `sha256:${"b".repeat(64)}`,
    expectedRevision: "7", profile: extensionSettingsProfilePin(profile) });

  it("cold-restores only receipt metadata under the entire original connection pin and rejects secret-shaped extras", async () => {
    const database = draftDatabase(), state = local(database.value), original = record();
    await state.claimExtensionSettingsOperation(profile, original);
    expect(await local(database.value).readExtensionSettingsOperation(profile, original.extensionId)).toEqual(original);
    for (const changed of [{ ...profile, deviceId: "other-device" }, { ...profile, serverId: "other-node" }, { ...profile, origin: "https://other-node.example/" },
      { ...profile, endpointPublicKey: `ed25519:${"c".repeat(64)}` }, { ...profile, transportKind: "https" as const }, { ...profile, entryId: "other-entry" }]) {
      expect(await state.readExtensionSettingsOperation(changed, original.extensionId)).toBeUndefined();
    }
    for (const extra of [{ mutation: { dataJson: "private" } }, { value: "private" }, { credentialUploadTicketId: "private" }, { dir_deposit: { token: "private" } }]) {
      await expect(state.claimExtensionSettingsOperation(profile, { ...original, ...extra })).rejects.toThrow("invalid");
    }
    await expect(state.claimExtensionSettingsOperation(profile, { ...original, profile: { ...original.profile, bearer: "private" } } as unknown as typeof original)).rejects.toThrow("invalid");
    expect(await state.readExtensionSettingsOperation(profile, original.extensionId)).toEqual(original);
    expect(database.keys()).toHaveLength(1);
  });

  it("blocks a new effect after restart, queries only the original receipt and clears its exact CAS after terminal confirmation", async () => {
    const database = draftDatabase(), original = record(); await local(database.value).claimExtensionSettingsOperation(profile, original);
    const restarted = local(database.value), call = vi.fn(async () => ({}));
    const read = vi.fn(async (): Promise<ExtensionSettingsOperationReceipt> => ({ state: "pending" }));
    const source: ExtensionSettingsApi = { open: vi.fn(), close: vi.fn(), call, readOperation: read };
    const api = bindExtensionSettingsOperationJournal(source, restarted, profile, () => undefined), signal = new AbortController().signal;
    expect(await api.pending!(original.extensionId, signal)).toEqual(original);
    await expect(api.call({ extensionId: original.extensionId } as ExtensionMainViewSurfaceView, { kind: "routing.set", revision: "0", dataJson: "{}" }, {} as never, signal)).rejects.toThrow("original");
    expect(call).not.toHaveBeenCalled(); await expect(api.checkOriginal!(original, signal)).resolves.toEqual({ state: "pending" });
    expect(read).toHaveBeenCalledExactlyOnceWith(original, signal); expect(await restarted.readExtensionSettingsOperation(profile, original.extensionId)).toEqual(original);
    read.mockResolvedValueOnce({ state: "succeeded" }); await expect(api.checkOriginal!(original, signal)).resolves.toEqual({ state: "succeeded" });
    expect(await local(database.value).readExtensionSettingsOperation(profile, original.extensionId)).toBeUndefined(); expect(call).not.toHaveBeenCalled();
    await expect(restarted.finishExtensionSettingsOperation(profile, original)).resolves.toBeUndefined();
    const replacement = { ...original, operationId: "22222222-2222-4222-8222-222222222222" };
    await restarted.claimExtensionSettingsOperation(profile, replacement);
    await expect(restarted.finishExtensionSettingsOperation(profile, original)).rejects.toThrow("changed");
    expect(await restarted.readExtensionSettingsOperation(profile, original.extensionId)).toEqual(replacement);
  });

  it("preserves the original record if its node retires while a receipt read is pending", async () => {
    const database = draftDatabase(), state = local(database.value), original = record(); await state.claimExtensionSettingsOperation(profile, original);
    let resolve!: (value: ExtensionSettingsOperationReceipt) => void, owned = true;
    const read = vi.fn(() => new Promise<ExtensionSettingsOperationReceipt>(finish => { resolve = finish; }));
    const api = bindExtensionSettingsOperationJournal({ open: vi.fn(), close: vi.fn(), call: vi.fn(), readOperation: read }, state, profile,
      () => { if (!owned) throw new Error("Original node retired"); });
    const checking = api.checkOriginal!(original, new AbortController().signal), failed = expect(checking).rejects.toThrow("retired");
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce()); owned = false; resolve({ state: "succeeded" }); await failed;
    expect(await local(database.value).readExtensionSettingsOperation(profile, original.extensionId)).toEqual(original);
  });
});

function draft(text: string): ComposerDraft { return { text, mentions: [], attachments: [], deliveryMode: "prompt" }; }
function local(database: IDBDatabase): LocalState {
  return new (LocalState as unknown as new (database: IDBDatabase) => LocalState)(database);
}
function draftDatabase() {
  const records = new Map<string, unknown>();
  const value = { transaction() {
    let settled = false, pending = 0, sequence = 0;
    const writes = new Map<string, unknown>(), deletions = new Set<string>();
    const idle = () => {
      const epoch = ++sequence;
      setTimeout(() => {
        if (settled || pending > 0 || epoch !== sequence) return;
        for (const key of deletions) records.delete(key);
        for (const [key, record] of writes) records.set(key, record);
        settled = true; transaction.oncomplete?.();
      }, 0);
    };
    const transaction = {
      oncomplete: null as (() => void) | null, onabort: null as (() => void) | null, onerror: null as (() => void) | null,
      objectStore: () => ({
        get(key: string) {
          pending++; sequence++;
          const request = { result: undefined as unknown, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
          queueMicrotask(() => { request.result = deletions.has(key) ? undefined : writes.has(key) ? writes.get(key) : records.get(key);
            request.onsuccess?.(); pending--; idle(); });
          return request;
        },
        getAll(range: { lower: string; upper: string }) {
          pending++; sequence++;
          const request = { result: [] as unknown[], onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
          queueMicrotask(() => { request.result = [...records].filter(([key]) => key >= range.lower && key <= range.upper).map(([, value]) => value);
            request.onsuccess?.(); pending--; idle(); });
          return request;
        },
        put(record: unknown, key: string) { writes.set(key, record); deletions.delete(key); idle(); return {}; },
        add(record: unknown, key: string) {
          if (writes.has(key) || !deletions.has(key) && records.has(key)) throw new Error("Duplicate IndexedDB key.");
          writes.set(key, record); deletions.delete(key); idle(); return {};
        },
        delete(key: string | { lower: string; upper: string }) {
          const keys = typeof key === "string" ? [key] : [...records.keys(), ...writes.keys()].filter(value => value >= key.lower && value <= key.upper);
          for (const value of keys) { writes.delete(value); deletions.add(value); }
          idle(); return {};
        },
      }),
      abort() { if (!settled) { settled = true; transaction.onabort?.(); } }
    };
    return transaction;
  } } as unknown as IDBDatabase;
  return { value, keys: () => [...records.keys()] };
}
