// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { ComposerDraftStateSchema, pairedDraftBytes, type PairedComposerDraft } from "@joko/contracts";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { extensionSettingsProfileKey } from "./extension-settings-operation.js";
import { LocalState } from "./local-state.js";
import { flushPairedDraftOutbox } from "./paired-draft-outbox.js";
import { sha256HexSync } from "./web-crypto.js";

const profile = { id: "home", deviceId: "desktop", serverId: "server", name: "Home", origin: "https://home.example" };
const task = { generation: 1n, backendId: "pi", targetId: "repo", owner: extensionSettingsProfileKey(profile) };
const draft = (text: string) => ({ text, mentions: [], attachments: [], deliveryMode: "prompt" as const });
const receipt = (revision: bigint, digest: string) => create(ComposerDraftStateSchema, { revision, digest });
beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange); });
afterEach(() => vi.unstubAllGlobals());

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
