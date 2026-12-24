// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ComposerDraftStateSchema, pairedDraftBytes, type PairedComposerDraft } from "@joko/contracts";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extensionSettingsProfileKey } from "./extension-settings-operation.js";
import { LocalState } from "./local-state.js";
import { emptySnapshot, type AppSnapshot, type NewSessionLocalDraft } from "./model.js";
import { appendQuoteToComposerDocument, plainTextToComposerDocument } from "./composer-quote-document.js";
import { flushPairedDraftOutbox, newDraftOriginCurrent } from "./paired-draft-outbox.js";
import type { PairedDraftPort } from "@joko/connection-transport";
import { sha256HexSync } from "./web-crypto.js";

const profile = { id: "home", deviceId: "desktop", serverId: "server", name: "Home", origin: "https://home.example" };
const task = { generation: 1n, backendId: "pi", targetId: "repo", owner: extensionSettingsProfileKey(profile) };
const draft = (text: string) => ({ text, mentions: [], attachments: [], deliveryMode: "prompt" as const });
const receipt = (revision: bigint, digest: string) => create(ComposerDraftStateSchema, { revision, digest });
beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange); });
afterEach(() => vi.unstubAllGlobals());

const scope = profile.serverId + "\u0000" + profile.id;
const origin = { owner: task.owner, profileId: profile.id, backendId: "pi", backendGeneration: 3,
  target: { id: "repo", revision: 4n, workspaceId: "work" } };
const form = (text: string): NewSessionLocalDraft => ({
  selection: { kind: "target", targetId: "repo" }, nativeStart: { kind: "fresh" }, providerId: "provider", modelId: "private-setting",
  fastMode: false, permissionMode: "ask", planMode: false, text, editorDocument: plainTextToComposerDocument(text), mentions: [], attachments: []
});
const replay = (local: LocalState, port: PairedDraftPort, current = () => true) =>
  flushPairedDraftOutbox(local, profile, new AbortController().signal, () => false, () => undefined, { current, open: () => port });

it("replays only an edited new form after reopening storage and reconciles a lost receipt without duplicating it", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  await first.saveNewSessionDraft(scope, form("legacy"));
  await first.saveNewSessionDraft(scope, { ...form("legacy"), planMode: true }, origin);
  expect(await first.pendingNewComposerDraft(profile)).toBeUndefined();
  const offline = form("typed offline");
  await first.saveNewSessionDraft(scope, { ...offline, editorDocument: appendQuoteToComposerDocument(offline.editorDocument, {
    id: "local-only", kind: "message", text: "selected", role: "user", sessionId: "source", messageId: "original", sourceEventId: "event"
  }) }, origin);
  const local = await LocalState.open();
  let head = receipt(0n, "");
  const write = vi.fn(async (revision: bigint, body?: PairedComposerDraft) => {
    expect(body?.spans).toHaveLength(2);
    expect(body?.spans[0]?.value.value).toBe("typed offline");
    expect(body?.spans[1]?.value).toMatchObject({ case: "reference", value: { sourceSessionId: "source", messageId: "original",
      eventId: "event", excerpt: "selected", role: "user" } });
    head = receipt(revision + 1n, sha256HexSync(pairedDraftBytes(undefined, body!)));
    throw new Error("receipt lost");
  });
  const port = { read: async () => head, write };
  expect(await replay(local, port)).toBe(true);
  expect(await local.pendingNewComposerDraft(profile)).toBeDefined();
  expect(await replay(local, port)).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  expect(await local.pendingNewComposerDraft(profile)).toBeUndefined();
  expect(await local.newComposerCheckpoint(profile)).toEqual({ revision: "1", digest: head.digest });
  expect(await local.readNewSessionDraft(scope)).toMatchObject({ text: "typed offline", modelId: "private-setting" });
});

it("keeps the original sent draft clear for the upgrade probe without marking it as acknowledged", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const submitted = "e".repeat(64), operationId = "original";
  vi.spyOn(local, "pendingNewComposerClear").mockResolvedValue({ origin, operationId, submitted, base: { revision: "5", digest: submitted } });
  const finish = vi.spyOn(local, "finishNewComposerClear").mockResolvedValue(undefined);
  const read = vi.fn(async () => receipt(5n, submitted)).mockRejectedValueOnce(new ConnectError("legacy", Code.Unimplemented));
  const write = vi.fn(async () => receipt(6n, "")), afterUpgrade = vi.fn();
  const flush = () => flushPairedDraftOutbox(local, profile, new AbortController().signal, () => false, () => undefined,
    { current: () => true, open: () => ({ read, write }) }, afterUpgrade);
  expect(await flush()).toBe(false);
  expect(afterUpgrade).toHaveBeenCalledWith(15 * 60_000);
  expect(write).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
  expect(await flush()).toBe(false);
  expect(write).toHaveBeenCalledExactlyOnceWith(5n);
  expect(finish).toHaveBeenCalledExactlyOnceWith(profile, operationId);
});

it("keeps a saved task mention pending on an older node and publishes its identity after upgrade", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const token = '@"Earlier task"';
  await first.saveNewSessionDraft(scope, { ...form(token),
    mentions: [{ id: "local-mention", kind: "session", reference: "source-task", label: "Earlier task", token }],
    inlineMentionRanges: [{ mentionId: "local-mention", from: 0, to: token.length }]
  }, origin);
  const local = await LocalState.open();
  const head = receipt(0n, "");
  const write = vi.fn(async (revision: bigint, body?: PairedComposerDraft) => {
    expect(body?.sessionMentions).toMatchObject([{ sessionId: "source-task", label: "Earlier task", start: 0, end: 13 }]);
    return receipt(revision + 1n, sha256HexSync(pairedDraftBytes(undefined, body!)));
  });
  const port = { read: async () => head, write };
  expect(await replay(local, port)).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(await local.newComposerCheckpoint(profile)).toBeUndefined();
  expect((await local.pendingNewComposerDraft(profile))?.draft.mentions).toMatchObject([{ reference: "source-task" }]);
  head.supportsSessionMentions = true;
  expect(await replay(local, port)).toBe(false);
  expect(write).toHaveBeenCalledOnce();
  expect(await local.pendingNewComposerDraft(profile)).toBeUndefined();
  expect((await local.readNewSessionDraft(scope))?.text).toBe(token);
});

it("retains a newer empty-input tombstone when the previous new-form acknowledgement arrives late", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  await local.saveNewSessionDraft(scope, form("first"), origin);
  let head = receipt(0n, "");
  const write = vi.fn(async (revision: bigint, body?: PairedComposerDraft) => {
    head = receipt(revision + 1n, body ? sha256HexSync(pairedDraftBytes(undefined, body)) : "");
    if (revision === 0n) await local.saveNewSessionDraft(scope, form(""), origin);
    return head;
  });
  const port = { read: async () => head, write };
  await replay(local, port);
  expect((await local.pendingNewComposerDraft(profile))?.draft.text).toBe("");
  await replay(local, port);
  expect(write).toHaveBeenLastCalledWith(1n, undefined);
  expect(await local.newComposerCheckpoint(profile)).toEqual({ revision: "2", digest: "" });
  expect(await local.pendingNewComposerDraft(profile)).toBeUndefined();
});

it("rechecks the saved form after checkpointing and sends only the newer edit from a second window", async () => {
  const local = await LocalState.open(), other = await LocalState.open();
  await local.saveProfile(profile, "paired");
  await local.saveNewSessionDraft(scope, form("superseded"), origin);
  const checkpoint = local.newComposerCheckpoint.bind(local);
  const spy = vi.spyOn(local, "newComposerCheckpoint").mockImplementation(async (owner, next, expected) => {
    const prior = await checkpoint(owner, next, expected);
    if (next?.pending !== undefined) await other.saveNewSessionDraft(scope, form("newer form"), origin);
    return prior;
  });
  const port = {
    read: async () => receipt(0n, ""),
    write: vi.fn(async (revision: bigint, body?: PairedComposerDraft) =>
      receipt(revision + 1n, sha256HexSync(pairedDraftBytes(undefined, body!))))
  };
  await replay(local, port);
  spy.mockRestore();
  expect(port.write).not.toHaveBeenCalled();
  expect((await local.pendingNewComposerDraft(profile))?.draft.text).toBe("newer form");
  await replay(local, port);
  expect(port.write).toHaveBeenCalledOnce();
  expect(port.write.mock.calls[0]?.[1]?.spans[0]?.value.value).toBe("newer form");
  expect(await local.pendingNewComposerDraft(profile)).toBeUndefined();
});

it.each(["newer", "pending", "different", "settled"] as const)(
  "retires the saved form only for an accepted receipt when another window records a %s checkpoint", async change => {
    const local = await LocalState.open(), other = await LocalState.open();
    await local.saveProfile(profile, "paired");
    await local.saveNewSessionDraft(scope, form("offline"), origin);
    const saved = await local.pendingNewComposerDraft(profile);
    expect(saved).toBeDefined();
    const write = vi.fn(async (revision: bigint, body?: PairedComposerDraft) => {
      const digest = sha256HexSync(pairedDraftBytes(undefined, body!));
      expect(await other.newComposerCheckpoint(profile)).toEqual({ revision: "0", digest: "", pending: digest });
      await other.newComposerCheckpoint(profile, {
        revision: change === "newer" ? "2" : "1", digest: change === "different" ? "a".repeat(64) : digest,
        ...(change === "pending" ? { pending: "" } : {})
      });
      return receipt(revision + 1n, digest);
    });
    expect(await replay(local, { read: async () => receipt(0n, ""), write })).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    const checkpoint = await local.newComposerCheckpoint(profile);
    expect(checkpoint?.revision).toBe(change === "newer" ? "2" : "1");
    expect(checkpoint?.pending).toBe(change === "pending" ? "" : undefined);
    if (change === "different") expect(checkpoint?.digest).toBe("a".repeat(64));
    expect((await local.pendingNewComposerDraft(profile))?.row).toEqual(change === "settled" ? undefined : saved!.row);
  }
);

it("does not revive a submitted form or push on conflict, a live editor, or a replaced pairing", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  await local.saveNewSessionDraft(scope, form("offline"), origin);
  const port = { read: vi.fn(async () => receipt(2n, "b".repeat(64))), write: vi.fn() };
  await replay(local, port, () => false);
  expect(port.read).not.toHaveBeenCalled();
  await replay(local, port);
  expect(await local.pendingNewComposerDraft(profile)).toBeDefined();
  port.read.mockImplementationOnce(async () => { await local.clearNewSessionDraft(scope); return receipt(0n, ""); });
  await replay(local, port);
  expect(await local.pendingNewComposerDraft(profile)).toBeUndefined();
  expect(await local.readNewSessionDraft(scope)).toBeUndefined();
  await local.saveNewSessionDraft(scope, form("next"), origin);
  const next = { ...profile, deviceId: "replacement" };
  await local.saveProfile(next, "new-pairing");
  expect(await local.pendingNewComposerDraft(next)).toBeUndefined();
  await replay(local, port);
  expect(port.read).toHaveBeenCalledTimes(2);
  expect(port.write).not.toHaveBeenCalled();
});

it("rechecks the original trusted project, workspace and backend generation before a background publish", async () => {
  const target = { ...origin.target, backendId: "pi", name: "Original", workspaceName: "Project", trusted: true, pinned: false, archived: false };
  const snapshot: AppSnapshot = { ...emptySnapshot(), targets: [target], backends: [{ id: "pi", version: "1", name: "Pi",
    health: "healthy", instanceGeneration: 3, capabilities: new Map([["input.text", { name: "input.text", supported: true, options: [] }]]) }] };
  expect(newDraftOriginCurrent(origin, snapshot)).toBe(true);
  for (const changed of [{ trusted: false }, { archived: true }, { workspaceId: "replacement" }, { revision: 5n }, { backendId: "other" }]) {
    expect(newDraftOriginCurrent(origin, { ...snapshot, targets: [{ ...target, ...changed }] })).toBe(false);
  }
  expect(newDraftOriginCurrent(origin, { ...snapshot, backends: [{ ...snapshot.backends[0]!, instanceGeneration: 4 }] })).toBe(false);
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  await local.saveNewSessionDraft(scope, form("original project"), origin);
  let live: AppSnapshot = { ...snapshot, targets: [] };
  const active = () => newDraftOriginCurrent(origin, live);
  const port = { read: vi.fn(async () => {
    live = { ...snapshot, targets: [{ ...target, revision: 5n, workspaceId: "replacement" }] };
    return receipt(0n, "");
  }), write: vi.fn() };
  await replay(local, port, active);
  expect(port.read).not.toHaveBeenCalled();
  live = snapshot;
  await replay(local, port, active);
  await replay(local, port, active);
  expect(port.read).toHaveBeenCalledTimes(1);
  expect(port.write).not.toHaveBeenCalled();
  expect((await local.pendingNewComposerDraft(profile))?.row.target).toEqual(origin.target);
  await local.saveNewSessionDraft(scope, form("original project"), { ...origin, target: live.targets[0]! });
  expect(await local.pendingNewComposerDraft(profile)).toBeUndefined();
});

it("replays an offline edit from a fresh database connection without the original editor and recovers a lost receipt", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  await first.saveDraft(profile.serverId, profile.id, "s", draft("saved before closing"), "application", task);
  const local = await LocalState.open();
  let head = receipt(0n, "");
  const port = { read: async () => head, write: vi.fn(async (revision: bigint, body?: PairedComposerDraft) => {
    expect(body?.spans[0]?.value.value).toBe("saved before closing");
    head = receipt(revision + 1n, sha256HexSync(pairedDraftBytes("s", body!)));
    throw new Error("response lost");
  }) };
  const flush = () => flushPairedDraftOutbox(local, profile, new AbortController().signal, () => true, () => port);
  expect(await flush()).toBe(true);
  expect(await local.listPendingPairedDrafts(profile)).toHaveLength(1);
  expect(await flush()).toBe(false);
  expect(port.write).toHaveBeenCalledTimes(1);
  expect(await local.listPendingPairedDrafts(profile)).toEqual([]);
  expect(await local.pairedDraftCheckpoint(profile, "s", 1n, "application")).toEqual({ revision: "1", digest: head.digest });
  expect((await local.readDraft(profile.serverId, profile.id, "s"))?.text).toBe("saved before closing");
});

it("leaves conflicts to the editor and retires only the exact pending revision", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const save = (text: string) => local.saveDraft(profile.serverId, profile.id, "s", draft(text), "application", task);
  await save("offline");
  await local.pairedDraftCheckpoint(profile, "s", 1n, "application", { revision: "1", digest: "a".repeat(64) });
  const [first] = await local.listPendingPairedDrafts(profile);
  const port = { read: vi.fn(async () => receipt(2n, "b".repeat(64))), write: vi.fn() };
  const flush = () => flushPairedDraftOutbox(local, profile, new AbortController().signal, () => true, () => port);
  await flush();
  expect(port.write).not.toHaveBeenCalled();
  expect((await local.readDraft(profile.serverId, profile.id, "s"))?.text).toBe("offline");
  expect(await local.listPendingPairedDrafts(profile)).toEqual([first]);
  port.read.mockImplementationOnce(async () => { await save("newer edit"); return receipt(1n, "a".repeat(64)); });
  await flush();
  expect(port.write).not.toHaveBeenCalled();
  expect(await local.pendingPairedDraftCurrent(profile, first!, true)).toBe(false);
  expect(await local.listPendingPairedDrafts(profile)).toMatchObject([{ revision: 2 }]);
  await local.discardDeletedSessionDrafts(profile.serverId, profile.id, ["s"]);
  expect(await local.listPendingPairedDrafts(profile)).toEqual([]);
});

it("isolates separate task windows, replaced devices and session generations", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  await local.saveDraft(profile.serverId, profile.id, "s", draft("private window"), "task-window:1", task);
  expect(await local.listPendingPairedDrafts(profile)).toEqual([]);
  await local.saveDraft(profile.serverId, profile.id, "s", draft("main window"), "application", task);
  await local.pairedDraftCheckpoint(profile, "s", 1n, "application", { revision: "3", digest: "b".repeat(64) });
  expect(await local.pairedDraftCheckpoint(profile, "s", 2n, "application")).toBeUndefined();
  const [row] = await local.listPendingPairedDrafts(profile);
  const next = { ...profile, deviceId: "new-device" };
  await local.saveProfile(next, "new-pairing");
  expect(await local.listPendingPairedDrafts(next)).toEqual([]);
  expect(await local.pendingPairedDraftCurrent(profile, row!)).toBe(false);
  await expect(local.pairedDraftCheckpoint(profile, "s", 1n, "application")).rejects.toThrow("unavailable");
});
