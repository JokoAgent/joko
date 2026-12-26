// @vitest-environment jsdom
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import type { ComposerDraft, ConnectionProfile } from "./model.js";
import { bindTaskInputRecovery, inputAdmissionUnknown, replayOfflineTaskInputs, type TaskInputOutcome, type TaskInputSubmission } from "./task-input-admission.js";

const profile: ConnectionProfile = {
  id: "original", serverId: "node", deviceId: "desktop", name: "Home", origin: "https://home.example"
};
const draft = (text: string): ComposerDraft => ({ text, deliveryMode: "prompt", attachments: [], mentions: [] });
beforeEach(() => { vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange); });
afterEach(() => vi.unstubAllGlobals());

it("atomically queues the original draft and cold-replays inputs in order after the first receipt was lost", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const send = vi.fn(async (_id: string, input: ComposerDraft, admission: { readonly original: TaskInputSubmission }) => {
    await admission.original.beforeDispatch("a".repeat(64));
    if (input.text === "First offline input") {
      throw Object.assign(new Error("response lost"), { code: inputAdmissionUnknown });
    }
  });
  let outcome: TaskInputOutcome = "unconfirmed";
  const read = vi.fn(async () => outcome);
  const restored = vi.fn();
  const access = { surface: async () => "application" as const, read, send, restored, current() {} };
  const binding = bindTaskInputRecovery(profile, first, access,
    { local: first, sessionKey: (id, generation) => id === "task" && generation === 7n ? "original-task-binding" : undefined });
  await first.saveDraft(profile.serverId, profile.id, "task", draft("First offline input"));
  const firstRev = (await first.readDraftSnapshot(profile.serverId, profile.id, "task")).revision;
  expect(await binding.queue!("task", draft("First offline input"), 7n, firstRev)).toBe(firstRev + 1);
  expect((await first.readDraft(profile.serverId, profile.id, "task"))?.text).toBe("");
  await first.saveDraft(profile.serverId, profile.id, "task", draft("Second offline input"));
  await expect(binding.queue!("task", draft("Stale draft text"), 7n, firstRev)).rejects.toThrow("draft changed");
  const secondRev = (await first.readDraftSnapshot(profile.serverId, profile.id, "task")).revision;
  await binding.queue!("task", draft("Second offline input"), 7n, secondRev);
  await first.saveDraft(profile.serverId, profile.id, "task", draft("Leave this newer draft alone"));
  const [a, b] = await first.listOfflineTaskInputs(profile);
  expect(a?.record.operationId).not.toBe(b?.record.operationId);
  const local = await LocalState.open();
  const signal = new AbortController().signal;
  const replay = (current = () => true) => replayOfflineTaskInputs(local, profile, signal, { current, send, read, restored });
  await replay(() => false);
  expect(send).not.toHaveBeenCalled();
  expect(await local.listOfflineTaskInputs({ ...profile, deviceId: "replacement" })).toEqual([]);
  await replay();
  expect(send).toHaveBeenCalledOnce();
  outcome = "accepted";
  await replay();
  expect(send.mock.calls.map(([, input, admission]) => [input.text, admission.original.operationId])).toEqual([
    ["First offline input", a!.record.operationId], ["Second offline input", b!.record.operationId]
  ]);
  expect(await local.listOfflineTaskInputs(profile)).toEqual([]);
  expect((await local.readDraft(profile.serverId, profile.id, "task"))?.text).toBe("Leave this newer draft alone");
  expect(restored).not.toHaveBeenCalled();
});

it("claims delivery in one browser window and restores only an input cancelled before admission", async () => {
  const first = await LocalState.open(), other = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const send = vi.fn(), read = vi.fn(), restored = vi.fn();
  const binding = bindTaskInputRecovery(profile, first, { surface: async () => "application", send, read, restored, current() {} },
    { local: first, sessionKey: () => "original-task-binding" });
  await binding.queue!("task", draft("Unstarted queued input"), 7n, 0);
  const [unstarted] = await binding.list("task");
  expect(await binding.check(unstarted!, undefined, true)).toBe("unconfirmed");
  await binding.cancelQueued!(unstarted!);
  expect((await first.readDraft(profile.serverId, profile.id, "task"))?.text).toBe("Unstarted queued input");
  expect(restored).toHaveBeenCalledOnce();
  const { revision } = await first.readDraftSnapshot(profile.serverId, profile.id, "task");
  await binding.queue!("task", draft("Unstarted queued input"), 7n, revision);
  const [next] = await binding.list("task");
  const results = await Promise.allSettled([first, other].map(local =>
    local.markTaskInputIssued(profile, "application", next!, "b".repeat(64))));
  expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  await binding.cancelQueued!(next!);
  expect((await first.listOfflineTaskInputs(profile))[0]?.record.mutationDigest).toBe("b".repeat(64));
});

it("keeps the original Operation when the network drops before the host receives a marked input", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const restored = vi.fn(), read = vi.fn(async () => "missing" as const);
  let delivered = false;
  const send = vi.fn(async (_id: string, _input: ComposerDraft, admission: { readonly original: TaskInputSubmission }) => {
    await admission.original.beforeDispatch("a".repeat(64));
    if (!delivered) throw new Error("request dropped before the host saw it");
  });
  const binding = bindTaskInputRecovery(profile, first, { surface: async () => "application", send, read, restored, current() {} },
    { local: first, sessionKey: () => "original-task-binding" });
  await binding.queue!("task", draft("Send after restart"), 7n, 0);
  const signal = new AbortController().signal;
  const original = (await first.listOfflineTaskInputs(profile))[0]!.record;
  const replay = (local: LocalState) => replayOfflineTaskInputs(local, profile, signal, { current: () => true, send, read, restored });
  expect(await replay(first)).toBe(true);
  const cold = await LocalState.open();
  expect((await cold.listOfflineTaskInputs(profile))[0]?.record.offline?.requireOrdinaryTask).toBe(true);
  delivered = true;
  expect(await replay(cold)).toBe(false);
  expect(send.mock.calls.map(([, , admission]) => admission.original.requireOrdinaryTask)).toEqual([true, true]);
  expect(send.mock.calls.map(([, input, admission]) => [input.text, admission.original.operationId])).toEqual([
    ["Send after restart", original.operationId], ["Send after restart", original.operationId]
  ]);
  expect(await cold.listOfflineTaskInputs(profile)).toEqual([]);
  expect(restored).not.toHaveBeenCalled();
});

it("keeps a foreign pending input out of the replacement composer and guards discard against a concurrent delivery", async () => {
  const first = await LocalState.open(), other = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const restored = vi.fn(), send = vi.fn(), read = vi.fn();
  let ordinary = true;
  const binding = bindTaskInputRecovery(profile, first, { surface: async () => "application", send, read, restored, current() {} },
    { local: first, sessionKey: () => ordinary ? "ordinary" : undefined, ownsDraft: () => ordinary });
  const revision = await binding.queue!("task", draft("Earlier draft"), 7n, 0);
  await binding.queue!("task", draft("Original draft"), 7n, revision);
  const [unissued, claimed] = await binding.list("task");
  ordinary = false;
  expect(binding.canQueue!("task", 7n)).toBe(false);
  await binding.cancelQueued!(unissued!);
  expect(restored).not.toHaveBeenCalled();
  expect(await binding.list("task")).toHaveLength(2);
  await binding.discardQueued!(unissued!);
  await other.markTaskInputIssued(profile, "application", claimed!, "b".repeat(64));
  await binding.discardQueued!(claimed!);
  expect(await binding.list("task")).toEqual([{ ...claimed, mutationDigest: "b".repeat(64) }]);
  expect(restored).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("protects drafts in other task windows and unresolved offline admission on the original node only", async () => {
  const local = await LocalState.open();
  const other = { ...profile, id: "another-profile", deviceId: "another-device" };
  await local.saveProfile(profile, "paired");
  await local.saveProfile(other, "other-credential");
  const source = local.taskArchiveDrafts(profile);
  const changed = vi.fn(), stop = source.subscribe(changed);
  try {
    await local.saveDraft(other.serverId, other.id, "foreign", draft("Other node"));
    await local.saveDraft(profile.serverId, profile.id, "empty", draft(""));
    await local.saveDraft(profile.serverId, profile.id, "pane", draft("Visible only in the other window"), "task-window:9");
    await local.saveDraft(profile.serverId, profile.id, "pane", draft("Partner draft"), "partner-window");
    expect(await source.read()).toEqual(["pane"]);
    await local.saveDraft(profile.serverId, profile.id, "pane", draft(""), "task-window:9");
    expect(await source.read()).toEqual(["pane"]);
    const binding = bindTaskInputRecovery(profile, local,
      { surface: async () => "application", send: vi.fn(), read: vi.fn(), restored: vi.fn(), current() {} },
      { local, sessionKey: () => "original-task-binding" });
    await binding.queue!("queued", draft("Queued and unconfirmed"), 3n, 0);
    expect([...await source.read()].sort()).toEqual(["pane", "queued"]);
    await local.saveDraft(profile.serverId, profile.id, "pane", draft(""), "partner-window");
    const cold = await LocalState.open();
    expect(await cold.taskArchiveDrafts(profile).read()).toEqual(["queued"]);
    expect(await cold.taskArchiveDrafts(other).read()).toEqual(["foreign"]);
    await expect(cold.taskArchiveDrafts({ ...profile, deviceId: "replaced" }).read()).rejects.toThrow("profile changed");
    expect(changed).toHaveBeenCalled();
  } finally { stop(); }
});
