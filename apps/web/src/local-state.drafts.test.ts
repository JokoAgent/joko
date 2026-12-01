import { describe, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import type { ComposerDraft, ConnectionProfile, ExtensionSettingsApi, ExtensionMainViewSurfaceView, PendingMessageFork, PendingSideChatDraft, SideChatOperationView } from "./model.js";
import { recoverSideChatDraft } from "./side-chat-draft-recovery.js";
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

  it("reads only current four-part keys and rejects malformed surface identities", async () => {
    const database = draftDatabase(), state = local(database.value);
    database.seed(JSON.stringify(["server", "profile", "session"]), { revision: 5, draft: draft("Old three-part value") });
    await expect(state.readDraft("server", "profile", "session")).resolves.toBeUndefined();
    await expect(state.readDraft("server", "profile", "session", "task-window:0")).resolves.toBeUndefined();
    await expect(state.saveDraft("server", "profile", "session", draft("Current"))).resolves.toBeUndefined();
    expect(database.keys()).toHaveLength(2);
    for (const surface of ["task-window:-1", "task-window:01", "task-window:1.5", "task-window:9007199254740992", "other"]) {
      await expect(state.readDraft("server", "profile", "session", surface as "application")).rejects.toThrow("valid server");
    }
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
      queueMicrotask(() => queueMicrotask(() => {
        if (settled || pending > 0 || epoch !== sequence) return;
        for (const key of deletions) records.delete(key);
        for (const [key, record] of writes) records.set(key, record);
        settled = true; transaction.oncomplete?.();
      }));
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
        put(record: unknown, key: string) { writes.set(key, record); deletions.delete(key); idle(); return {}; },
        delete(key: string) { writes.delete(key); deletions.add(key); idle(); return {}; },
      }),
      abort() { if (!settled) { settled = true; transaction.onabort?.(); } }
    };
    return transaction;
  } } as unknown as IDBDatabase;
  return { value, keys: () => [...records.keys()], seed: (key: string, record: unknown) => records.set(key, record) };
}
