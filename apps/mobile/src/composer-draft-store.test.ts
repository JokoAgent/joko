import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MobileComposerDraftStore,
  mobileComposerDraftTesting,
  type MobileComposerDraftIdentity
} from "./composer-draft-store";
import type { MobilePlainStorageDriver } from "./connection-storage";
import {
  appendMobileSelectionQuote,
  appendMobileFileSelectionQuote,
  emptyMobileComposerDraft,
  insertMobileArtifactMention,
  insertMobileResourceMention,
  insertMobileSessionMention,
  insertMobileWorkspaceMention,
  insertMobilePastedText,
  insertMobileStructuredClipboardText,
  markMobileComposerSlashCommand,
  plainTextMobileComposerDraft
} from "./mobile-composer-document";

const first = { profileId: "profile-one", sessionId: "session-one" } satisfies MobileComposerDraftIdentity;
const second = { profileId: "profile-one", sessionId: "session-two" } satisfies MobileComposerDraftIdentity;

function memoryDriver() {
  const values = new Map<string, string>();
  const writes: Array<{ key: string; value?: string }> = [];
  const driver: MobilePlainStorageDriver = {
    async getItem(key) { return values.get(key) ?? null; },
    async setItem(key, value) { values.set(key, value); writes.push({ key, value }); },
    async removeItem(key) { values.delete(key); writes.push({ key }); }
  };
  return { driver, values, writes };
}

describe("mobile composer draft store", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([
    { replyQuote: { generation: "3", eventId: "source-event", messageId: "source-message", role: "assistant" as const, excerpt: "Original reply" } },
    { todoQuote: { partnerId: "partner", todoId: "todo", revision: "7", title: "Follow up" } }
  ])("retains a quote-only Partner draft through persistence and reopen", async (quote) => {
    const memory = memoryDriver();
    const draft = { ...emptyMobileComposerDraft(), ...quote };
    const store = new MobileComposerDraftStore(memory.driver);
    store.save(first, draft);
    await store.flush(first);
    const restarted = new MobileComposerDraftStore(memory.driver);
    await expect(restarted.read(first)).resolves.toEqual(draft);
    const { revision } = await restarted.readSnapshot(first);
    expect(restarted.saveIfRevision(first, emptyMobileComposerDraft(), revision)).toBe(true);
    await restarted.flush(first);
    await expect(new MobileComposerDraftStore(memory.driver).read(first)).resolves.toBeNull();
  });

  it("keeps a durable paired clear and guards a newer local edit from a late receipt", async () => {
    const memory = memoryDriver();
    const driver = { ...memory.driver, async getAllKeys() { return [...memory.values.keys()]; } };
    const store = new MobileComposerDraftStore(driver);
    store.save(first, emptyMobileComposerDraft(), "original-pair");
    store.save(second, plainTextMobileComposerDraft("Local draft without a paired edit"));
    await store.flush();

    const reopened = new MobileComposerDraftStore(driver);
    const signal = new AbortController().signal;
    const [clear] = await reopened.pendingPairedTaskDrafts(first.profileId, signal);
    expect(clear).toEqual({ identity: first, revision: 0, replayOwner: "original-pair" });
    await expect(reopened.read(first)).resolves.toBeNull();
    reopened.save(first, plainTextMobileComposerDraft("Newer local edit"), "original-pair");
    await reopened.settlePairedTaskDraft(clear!);
    const [newer] = await reopened.pendingPairedTaskDrafts(first.profileId, signal);
    expect(newer?.draft?.text).toBe("Newer local edit");
    await reopened.settlePairedTaskDraft(newer!);
    const finished = new MobileComposerDraftStore(driver);
    await expect(finished.pendingPairedTaskDrafts(first.profileId, signal)).resolves.toEqual([]);
    await expect(finished.read(first)).resolves.toMatchObject({ text: "Newer local edit" });
  });

  it("persists exact file quote occurrences under the current task draft without manufacturing message authority", async () => {
    const memory = memoryDriver(); const store = new MobileComposerDraftStore(memory.driver);
    const draft = appendMobileFileSelectionQuote(plainTextMobileComposerDraft("Question"), {
      sourceSessionId: first.sessionId, sourcePath: "docs/README.md", text: "x".repeat(4_001)
    }, "file-excerpt").draft;
    store.save(first, draft); await store.flush(first);
    const restarted = new MobileComposerDraftStore(memory.driver);
    expect(await restarted.read(first)).toEqual(draft); expect(await restarted.read(second)).toBeNull();
    expect(draft.atoms[0]).toMatchObject({ kind: "file-quote", text: `${"x".repeat(4_000)}…` });
    expect(JSON.stringify(draft)).not.toContain("sourceMessageId");
  });

  it("retains rewind input across restart under exact task and operation identity without replacing the newer live draft", async () => {
    const memory = memoryDriver(); const store = new MobileComposerDraftStore(memory.driver);
    const input = insertMobilePastedText(plainTextMobileComposerDraft("Original "), { start: 9, end: 9 }, "😀 original\n".repeat(30), "paste").draft;
    store.save(first, plainTextMobileComposerDraft("Newer draft")); await store.flush(first);
    await store.retainOperationInput(first, "rewind", input);
    const restarted = new MobileComposerDraftStore(memory.driver);
    await expect(restarted.readOperationInput(first, "rewind")).resolves.toEqual(input);
    await expect(restarted.read(first)).resolves.toEqual(plainTextMobileComposerDraft("Newer draft"));
    await expect(restarted.readOperationInput(second, "rewind")).resolves.toBeNull();
    await expect(restarted.readOperationInput(first, "other")).resolves.toBeNull();
    const key = [...memory.values.keys()].find((value) => value.includes(".operation-input."))!;
    const record = JSON.parse(memory.values.get(key)!); record.identity.sessionId = second.sessionId;
    memory.values.set(key, JSON.stringify(record));
    await expect(restarted.readOperationInput(first, "rewind")).rejects.toThrow();
    await restarted.clearOperationInput(first, "rewind");
    await expect(restarted.readOperationInput(first, "rewind")).resolves.toBeNull();
  });

  it("debounces the latest structured draft independently for each exact profile and task", async () => {
    const memory = memoryDriver();
    const store = new MobileComposerDraftStore(memory.driver);
    store.save(first, plainTextMobileComposerDraft("one"));
    store.save(first, plainTextMobileComposerDraft("one latest"));
    store.save(second, plainTextMobileComposerDraft("two"));

    await vi.advanceTimersByTimeAsync(mobileComposerDraftTesting.persistDebounceMilliseconds);
    await store.flush();

    expect(memory.values.get(mobileComposerDraftTesting.storageKey(first))).toContain('"text":"one latest"');
    expect(memory.values.get(mobileComposerDraftTesting.storageKey(second))).toContain('"text":"two"');
    expect(memory.writes.filter((write) => write.value?.includes('"text":"one"'))).toHaveLength(0);
  });

  it("lets a newer in-memory edit win over a late storage read", async () => {
    let resolveRead!: (value: string | null) => void;
    const driver: MobilePlainStorageDriver = {
      getItem: () => new Promise((resolve) => { resolveRead = resolve; }),
      async setItem() {},
      async removeItem() {}
    };
    const store = new MobileComposerDraftStore(driver);
    const reading = store.read(first);
    store.save(first, plainTextMobileComposerDraft("typed while loading"));
    resolveRead(JSON.stringify({
      version: 2,
      identity: first,
      draft: plainTextMobileComposerDraft("older stored text")
    }));

    await expect(reading).resolves.toEqual(plainTextMobileComposerDraft("typed while loading"));
    expect(store.readSync(first)).toEqual(plainTextMobileComposerDraft("typed while loading"));
  });

  it("does not revive a cleared draft when an older read completes", async () => {
    let resolveRead!: (value: string | null) => void;
    const driver: MobilePlainStorageDriver = {
      getItem: () => new Promise((resolve) => { resolveRead = resolve; }),
      async setItem() {},
      async removeItem() {}
    };
    const store = new MobileComposerDraftStore(driver);
    const reading = store.read(first);
    const clearing = store.clear(first);
    resolveRead(JSON.stringify({ version: 2, identity: first, draft: plainTextMobileComposerDraft("stale text") }));

    await clearing;
    await expect(reading).resolves.toBeNull();
    expect(store.readSync(first)).toBeNull();
  });

  it("flushes pending content immediately and an empty document removes only the exact draft", async () => {
    const memory = memoryDriver();
    const store = new MobileComposerDraftStore(memory.driver);
    store.save(first, plainTextMobileComposerDraft("one"));
    store.save(second, plainTextMobileComposerDraft("two"));
    await store.flush();
    store.save(first, plainTextMobileComposerDraft(""));
    await store.flush(first);

    expect(memory.values.has(mobileComposerDraftTesting.storageKey(first))).toBe(false);
    expect(memory.values.get(mobileComposerDraftTesting.storageKey(second))).toContain('"text":"two"');
    expect(store.readSync(second)).toEqual(plainTextMobileComposerDraft("two"));
  });

  it("round-trips structured occurrences and clears only the exact submitted version", async () => {
    const memory = memoryDriver();
    const store = new MobileComposerDraftStore(memory.driver);
    const session = insertMobileSessionMention(
      plainTextMobileComposerDraft("Use "),
      { start: 4, end: 4 },
      { sessionId: "source", displayText: "Task" },
      "mention-one"
    );
    const workspace = insertMobileWorkspaceMention(
      session.draft,
      session.selection,
      {
        workspaceId: "workspace", relativePath: "src/main.ts", displayText: "main.ts", directory: false,
        lineRange: { startLine: 2, endLine: 4 }
      },
      "mention-two"
    );
    const resource = insertMobileResourceMention(
      workspace.draft,
      workspace.selection,
      {
        resourceId: "resource", displayText: "Skill", discoveredRevision: "sha256:resource",
        resourceVersion: "7", runtimeGeneration: "8"
      },
      "mention-three"
    );
    const submitted = insertMobileArtifactMention(
      resource.draft,
      resource.selection,
      { artifactId: "artifact", sourceSessionId: "source", displayText: "report.txt" },
      "mention-four"
    ).draft;
    store.save(first, submitted);
    await store.flush(first);
    await expect(new MobileComposerDraftStore(memory.driver).read(first)).resolves.toEqual(submitted);

    const newer = { ...submitted, text: `${submitted.text} later` };
    store.save(first, newer);
    await expect(store.clearIfEqual(first, submitted)).resolves.toBe(false);
    expect(store.readSync(first)).toEqual(newer);
    await expect(store.clearIfEqual(first, newer)).resolves.toBe(true);
    expect(store.readSync(first)).toBeNull();
  });

  it("round-trips v9 selected slash marks, task/project/path atoms, and attachment identities without local-only paths", async () => {
    const memory = memoryDriver();
    const store = new MobileComposerDraftStore(memory.driver);
    const atomized = appendMobileSelectionQuote(insertMobilePastedText(
      markMobileComposerSlashCommand(plainTextMobileComposerDraft("/review Review "), 0, "/review"),
      { start: 15, end: 15 },
      "p".repeat(4_000),
      "paste"
    ).draft, {
      sourceSessionId: "session-one",
      sourceMessageId: "assistant-message",
      sourceEventId: "assistant-event",
      sourceRole: "assistant",
      text: "quoted"
    }, "quote").draft;
    const routed = insertMobileStructuredClipboardText(
      atomized,
      { start: 0, end: 0 },
      "#/tasks/related, #/projects/mobile, and D:\\repo\\src\\main.ts",
      (index) => `route-${index}`,
      { workspacePath: {
        workspaceId: "workspace-one",
        serverPathDisplay: "D:\\repo",
        resolutions: [{
          candidateRelativePath: "src/main.ts",
          relativePath: "src/main.ts",
          directory: false
        }]
      } }
    ).draft;
    const attached = {
      ...routed,
      attachments: [
        {
          state: "local" as const,
          attachmentId: "image-one",
          kind: "image" as const,
          fileName: "pixel.png",
          mediaType: "image/png",
          byteSize: 4,
          sha256Hex: "a".repeat(64),
          capturedAtUnixMs: 100
        },
        {
          state: "uploaded" as const,
          attachmentId: "file-one",
          kind: "file" as const,
          fileName: "proof.pdf",
          mediaType: "application/pdf",
          byteSize: 7,
          sha256Hex: "b".repeat(64),
          capturedAtUnixMs: 101,
          blobId: "blob-file-one"
        }
      ]
    };

    store.save(first, attached);
    await store.flush(first);

    await expect(new MobileComposerDraftStore(memory.driver).read(first)).resolves.toEqual(attached);
    const raw = memory.values.get(mobileComposerDraftTesting.storageKey(first))!;
    expect(raw).toContain('"version":1');
    expect(raw).toContain('"slashCommands":[{"text":"/review"');
    expect(raw).toContain('"routeKind":"path"');
    expect(raw).toContain('"serialized":"@src/main.ts"');
    expect(raw).not.toContain("D:\\\\repo");
    expect(raw).not.toContain("content://");
    expect(raw).not.toContain("file://");
  });

  it("fences recovery writes and clears with the exact in-memory draft revision", async () => {
    const memory = memoryDriver();
    const store = new MobileComposerDraftStore(memory.driver);
    const empty = await store.readSnapshot(first);
    expect(empty).toEqual({ revision: 0 });
    expect(store.saveIfRevision(first, plainTextMobileComposerDraft("recovered"), empty.revision)).toBe(true);
    expect(store.saveIfRevision(first, plainTextMobileComposerDraft("stale overwrite"), empty.revision)).toBe(false);

    const recovered = await store.readSnapshot(first);
    expect(recovered).toMatchObject({ revision: 1, draft: { text: "recovered" } });
    store.save(first, plainTextMobileComposerDraft("newer navigation draft"));
    await expect(store.clearIfRevision(first, recovered.revision)).resolves.toBe(false);
    expect(store.readSync(first)).toEqual(plainTextMobileComposerDraft("newer navigation draft"));
  });

  it("returns one atomic content and revision snapshot when an edit lands during the async read boundary", async () => {
    const store = new MobileComposerDraftStore(memoryDriver().driver);
    store.save(first, plainTextMobileComposerDraft("before"));
    const pending = store.readSnapshot(first);
    store.save(first, plainTextMobileComposerDraft("after"));

    await expect(pending).resolves.toEqual({
      revision: 2,
      draft: plainTextMobileComposerDraft("after")
    });
  });

  it("rejects incompatible shapes, unsupported versions, damaged mention ranges, and cross-owner records", async () => {
    const memory = memoryDriver();
    const key = mobileComposerDraftTesting.storageKey(first);
    memory.values.set(key, "legacy plain text");
    await expect(new MobileComposerDraftStore(memory.driver).read(first)).rejects.toThrow(/could not be read/);

    memory.values.set(key, JSON.stringify({
      version: 1,
      identity: first,
      draft: {
        text: "@Task",
        mentions: [{ kind: "session", mentionId: "mention", sessionId: "source", displayText: "Task", start: 1, end: 5 }],
        atoms: [],
        slashCommands: [],
        attachments: []
      }
    }));
    await expect(new MobileComposerDraftStore(memory.driver).read(first)).rejects.toThrow(/could not be read/);

    memory.values.set(key, JSON.stringify({
      version: 1,
      identity: second,
      draft: plainTextMobileComposerDraft("cross owner")
    }));
    await expect(new MobileComposerDraftStore(memory.driver).read(first)).rejects.toThrow(/could not be read/);

    memory.values.set(key, JSON.stringify({
      version: 4,
      identity: first,
      draft: { text: "old", mentions: [], attachments: [] }
    }));
    await expect(new MobileComposerDraftStore(memory.driver).read(first)).rejects.toThrow(/could not be read/);

    for (const version of [0, 2, 3, 4, 5, 6, 7, 8, 9]) {
      memory.values.set(key, JSON.stringify({
        version,
        identity: first,
        draft: plainTextMobileComposerDraft(`old-v${version}`)
      }));
      await expect(new MobileComposerDraftStore(memory.driver).read(first)).rejects.toThrow(/could not be read/);
    }
  });

  it("reports storage failures without discarding the current in-memory text", async () => {
    const failure = new Error("disk unavailable");
    let writable = false;
    const values = new Map<string, string>();
    const driver: MobilePlainStorageDriver = {
      async getItem() { throw failure; },
      async setItem(key, value) {
        if (!writable) throw failure;
        values.set(key, value);
      },
      async removeItem(key) {
        if (!writable) throw failure;
        values.delete(key);
      }
    };
    const store = new MobileComposerDraftStore(driver);
    const errors: Error[] = [];
    store.subscribeErrors((_identity, error) => errors.push(error));

    await expect(store.read(first)).rejects.toThrow("could not be read");
    store.save(first, plainTextMobileComposerDraft("kept"));
    await vi.advanceTimersByTimeAsync(mobileComposerDraftTesting.persistDebounceMilliseconds);
    await expect(store.flush(first)).rejects.toThrow("could not be written");

    expect(store.readSync(first)).toEqual(plainTextMobileComposerDraft("kept"));
    expect(errors[0]?.message).toContain("could not be read");
    expect(errors.slice(1).every((error) => error.message.includes("could not be written"))).toBe(true);
    writable = true;
    await store.flush(first);
    expect(values.get(mobileComposerDraftTesting.storageKey(first))).toContain('"text":"kept"');
  });
});

it("protects only current node drafts including unflushed text and cold drafts known just by a checkpoint", async () => {
  const memory = memoryDriver();
  const driver = { ...memory.driver, getAllKeys: async () => [...memory.values.keys()] };
  const writer = new MobileComposerDraftStore(driver);
  writer.save(first, plainTextMobileComposerDraft("Stored private input"));
  writer.save({ profileId: "other", sessionId: "other-task" }, plainTextMobileComposerDraft("Different node"));
  await writer.retainOperationInput(second, "prior-operation", plainTextMobileComposerDraft("Prior input"));
  await writer.flush();
  const reader = new MobileComposerDraftStore(driver);
  await reader.pairedDraftCheckpoint(first);
  expect(await reader.protectedTaskIds(first.profileId)).toEqual([first.sessionId]);
  const changed = vi.fn(), stop = reader.observeArchiveDrafts(changed);
  try {
    reader.save(second, plainTextMobileComposerDraft("Unsaved text"));
    expect(new Set(await reader.protectedTaskIds(first.profileId))).toEqual(new Set([first.sessionId, second.sessionId]));
    reader.save(first, emptyMobileComposerDraft(), "paired");
    expect(await reader.protectedTaskIds(first.profileId)).toEqual([second.sessionId]);
    expect(changed).toHaveBeenCalled();
    await reader.flush();
    expect(await new MobileComposerDraftStore(driver).protectedTaskIds(first.profileId)).toEqual([second.sessionId]);
    await expect(new MobileComposerDraftStore(memory.driver).protectedTaskIds(first.profileId)).rejects.toThrow("unavailable");
  } finally { stop(); await reader.flush(); }
});
