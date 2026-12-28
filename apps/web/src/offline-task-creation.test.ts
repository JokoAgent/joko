// @vitest-environment jsdom
/// <reference types="node" />
import { Blob, File } from "node:buffer";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { EntityKind, ErrorInfoSchema, OperationMutationSchema, OperationResultSchema, OperationSchema, OperationState, StateImpact } from "@joko/contracts";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import type { ConnectionProfile, NewSessionDraft, NewSessionLocalDraft } from "./model.js";
import { queuedTaskCreationReceipt, replayQueuedTaskCreations, type QueuedTaskCreation, type TaskCreationObservation } from "./offline-task-creation.js";

const profile: ConnectionProfile = { id: "pair", serverId: "node", deviceId: "desktop", origin: "https://node.example", name: "Home" };
const options = { nativeStart: { kind: "fresh" as const }, providerId: "model-provider", modelId: "model", fastMode: false, permissionMode: "ask" as const, planMode: false };
const makeRow = (n: number): QueuedTaskCreation => ({ operationId: `00000000-0000-4000-8000-00000000000${n}`,
  firstInputOperationId: `10000000-0000-4000-8000-00000000000${n}`, draft: { ...options, targetId: "project", name: `Task ${n}`,
    expectedTargetRevision: 5n }, targetKey: "original-project", backendId: "backend", enqueuedAt: n, revision: 1 });
const form = (text: string): NewSessionLocalDraft => ({ ...options, selection: { kind: "target", targetId: "project" }, text,
  editorDocument: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }, mentions: [], attachments: [] });
const mutation = (draft: NewSessionDraft) => create(OperationMutationSchema, {
  payload: { case: "createSession", value: { targetId: draft.targetId, backendId: "backend", displayName: draft.name, taskModelGroup: draft.taskModelGroup,
    useWorktree: !!draft.worktree, worktreeName: draft.worktree?.name, worktreeOnDemand: draft.worktree?.onDemand, worktreeSparseProfile: draft.worktree?.sparseProfile } },
  preconditions: [{ entity: { kind: EntityKind.TARGET, id: draft.targetId }, expectedRevision: { value: draft.expectedTargetRevision } }]
});

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory()); vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("Blob", Blob); vi.stubGlobal("File", File);
});
afterEach(() => vi.unstubAllGlobals());

it("keeps independent creations and atomically transfers the original attachment and first operation after a lost creation receipt", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const scope = `${profile.serverId}\u0000${profile.id}`, a = makeRow(1), b = makeRow(2), c = makeRow(3);
  const attachment = { id: "notes", kind: "file" as const, file: new globalThis.File(["original bytes"], "notes.txt", { lastModified: 37, type: "text/plain" }) };
  const annotated = { id: "image", kind: "image" as const, file: new globalThis.File(["raw image"], "image.png", { type: "image/png" }),
    annotationStrokes: [{ kind: "step", step: 7, points: [{ x: 0.5, y: 0.35 }] },
      { kind: "crop", points: [{ x: 0.25, y: 0.1 }, { x: 0.75, y: 0.9 }] }] as const };
  const original = { ...form("Original attachment"), attachments: [attachment, annotated] };
  await first.saveNewSessionDraft(scope, original);
  await first.queueTaskCreation(profile, a, original);
  expect((await first.readNewSessionDraft(scope))?.text).toBe("");
  await first.queueTaskCreation(profile, b, form("Rejected draft"));
  await first.queueTaskCreation(profile, c, form("Cancelled draft"));
  await first.updateQueuedTaskCreation(profile, c.operationId, "cancel");
  await first.saveNewSessionDraft(scope, form("New editor content"));
  const cold = await LocalState.open(), signal = new AbortController().signal;
  expect(await cold.listQueuedTaskCreations({ ...profile, deviceId: "other-device" })).toEqual([]);
  let lost = true;
  const submit = vi.fn(async (row: QueuedTaskCreation): Promise<TaskCreationObservation> => {
    if (row.operationId === a.operationId) throw new Error("The original create response was lost");
    return { state: "rejected" };
  });
  const access = { current: () => true, targetCurrent: () => true, firstInputKey: () => "created-task",
    preparationApi: { createSession: vi.fn() }, prepare: async (draft: NewSessionDraft) => mutation(draft),
    read: async (): Promise<TaskCreationObservation> => lost ? { state: "missing" } : { state: "created", sessionId: "created", backendId: "backend", generation: 7n },
    submit, cancel: vi.fn() };
  expect(await replayQueuedTaskCreations(first, profile, signal, access)).toBe(true);
  expect((await cold.listQueuedTaskCreations(profile)).map(item => [item.record.operationId, item.record.failure])).toEqual([
    [a.operationId, undefined], [b.operationId, "rejected"], [c.operationId, "cancelled"]
  ]);
  lost = false;
  await Promise.all([first, cold].map(local => replayQueuedTaskCreations(local, profile, signal, access)));
  expect(submit.mock.calls.map(([row]) => row.operationId)).toEqual([a.operationId, b.operationId]);
  const pending = await cold.listOfflineTaskInputs(profile);
  expect(pending).toHaveLength(1);
  expect(pending[0]?.record).toMatchObject({ operationId: a.firstInputOperationId, sessionId: "created", generation: 7n });
  expect(pending[0]?.draft.text).toBe(original.text);
  expect(await pending[0]?.draft.attachments[0]?.file.text()).toBe("original bytes");
  expect(await pending[0]?.draft.attachments[1]?.file.text()).toBe("raw image");
  expect(pending[0]?.draft.attachments[1]?.annotationStrokes).toEqual(annotated.annotationStrokes);
  expect((await cold.readNewSessionDraft(scope))?.text).toBe("New editor content");
  await expect(cold.restoreQueuedTaskCreation(profile, b.operationId)).rejects.toThrow("current new-task draft");
  await cold.clearNewSessionDraft(scope);
  await cold.restoreQueuedTaskCreation(profile, b.operationId);
  expect((await cold.readNewSessionDraft(scope))?.text).toBe("Rejected draft");
});

it.each([false, true])("retains the queued sparse profile after reopening and checks the scope on both the mutation and the receipt (on-demand %s)", async onDemand => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const row = makeRow(1);
  const sparseProfile = { id: "client", revision: "a".repeat(64) };
  const worktree = { refreshRemote: false, sparseProfile, ...(onDemand && { onDemand: true as const }) };
  const draft = { ...row.draft, worktree };
  const input = { ...form("Scoped task"), worktree: { ...worktree, enabled: true } };
  await expect(first.queueTaskCreation(profile, { ...row, draft: { ...row.draft, worktree: { refreshRemote: false } } }, input))
    .rejects.toThrow("cannot be queued");
  await first.queueTaskCreation(profile, { ...row, draft }, input);
  const [queued] = await (await LocalState.open()).listQueuedTaskCreations(profile);
  expect(queued!.record.draft.worktree).toEqual(worktree);
  expect(queued!.form.worktree?.sparseProfile).toEqual(sparseProfile);
  const receipt = (scope?: typeof sparseProfile, sent: NewSessionDraft = draft, checkoutPending = onDemand) => {
    const issued = { ...queued!.record, mutation: mutation(sent) };
    return queuedTaskCreationReceipt(issued, profile.id, create(OperationSchema, {
      operationId: row.operationId, connectionId: profile.id, state: OperationState.SUCCEEDED, mutation: issued.mutation,
      result: { createdTaskRuntimeGeneration: 7n, payload: { case: "session", value: {
        targetId: "project", backendId: "backend", sessionId: "created", nativeBinding: { runtimeGeneration: 7n },
        worktree: { sparseProfile: scope, checkoutPending }
      } } }
    }));
  };
  expect(receipt()).toEqual({ state: "bindingChanged" });
  expect(receipt({ ...sparseProfile, revision: "b".repeat(64) })).toEqual({ state: "bindingChanged" });
  expect(receipt(sparseProfile, row.draft)).toEqual({ state: "bindingChanged" });
  expect(receipt(sparseProfile, draft, !onDemand)).toEqual({ state: "bindingChanged" });
  expect(receipt(sparseProfile, { ...draft, worktree: { ...worktree, onDemand: onDemand ? undefined : true } })).toEqual({ state: "bindingChanged" });
  expect(receipt(sparseProfile)).toEqual({ state: "created", sessionId: "created", backendId: "backend", generation: 7n });
});

it("names an offline worktree once across windows, verifies the Git receipt and keeps the original message", async () => {
  const local = await LocalState.open(), other = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const row = makeRow(1), worktree = { refreshRemote: false, onDemand: true as const };
  const draft = { ...row.draft, worktree };
  const input = { ...form("x".repeat(1999) + "🇨🇦" + "private tail"), worktree: { ...worktree, enabled: true } };
  const record = { ...row, draft, worktreeNaming: { phase: "requested" as const } };
  await expect(local.queueTaskCreation(profile, { ...record, worktreeNaming: { phase: "done", name: "unreviewed" } }, input))
    .rejects.toThrow("cannot be queued");
  await local.queueTaskCreation(profile, record, input);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const suggestWorktreeName = vi.fn(async () => { await wait; return "repair-sync"; });
  const prepare = vi.fn(async (value: NewSessionDraft) => mutation(value));
  const access = { current: () => true, targetCurrent: () => true, firstInputKey: () => "input",
    preparationApi: { createSession: vi.fn() }, prepare, suggestWorktreeName, worktreeNamingEnabled: async () => true,
    read: async (): Promise<TaskCreationObservation> => ({ state: "missing" }),
    submit: vi.fn(async (): Promise<TaskCreationObservation> => { throw new Error("reply lost"); }), cancel: vi.fn() };
  const run = (store: LocalState) => replayQueuedTaskCreations(store, profile, new AbortController().signal, access);
  const first = run(local);
  await vi.waitFor(() => expect(suggestWorktreeName).toHaveBeenCalledOnce());
  expect(await run(other)).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
  release();
  expect(await first).toBe(true);
  expect(await run(other)).toBe(true);
  expect(suggestWorktreeName).toHaveBeenCalledExactlyOnceWith("project", 5n, "x".repeat(1999), expect.anything());
  expect(prepare.mock.calls.map(([value]) => value.worktree)).toEqual([{ ...worktree, name: "repair-sync" }]);
  const { record: issued, form: saved } = (await other.listQueuedTaskCreations(profile))[0]!;
  expect(saved.text).toBe(input.text);
  expect(issued.mutation?.payload.value).toMatchObject({ worktreeName: "repair-sync", worktreeOnDemand: true });
  const observe = (branch: string) => queuedTaskCreationReceipt(issued, profile.id, create(OperationSchema, {
    operationId: row.operationId, connectionId: profile.id, state: OperationState.SUCCEEDED, mutation: issued.mutation,
    result: { payload: { case: "session", value: { targetId: "project", backendId: "backend", sessionId: "child",
      nativeBinding: { runtimeGeneration: 1n }, worktree: { checkoutPending: true, branch } } } }
  }));
  expect(observe("joko/ephemeral/repair-sync-stale-a123456789ab-12345678")).toEqual({ state: "bindingChanged" });
  expect(observe("joko/ephemeral/repair-sync-a123456789ab-12345678")).toMatchObject({ state: "created" });
});

it.each(["timed out", "opted out", "cancelled", "lost reply", "old node"])("does not repeat worktree naming after %s", async kind => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const row = makeRow(1), worktree = { refreshRemote: false };
  const input = { ...form("original first message"), worktree: { ...worktree, enabled: true } };
  const record = { ...row, draft: { ...row.draft, worktree }, worktreeNaming: { phase: "requested" as const } };
  await local.queueTaskCreation(profile, record, input);
  if (kind === "timed out") await local.updateQueuedTaskCreation(profile, record, {
    worktreeNaming: { phase: "started", at: Date.now() - 11_000 }
  });
  const prepare = vi.fn(async (value: NewSessionDraft) => mutation(value));
  const suggest = vi.fn(async () => {
    if (kind === "cancelled") await local.updateQueuedTaskCreation(profile, row.operationId, "cancel");
    if (kind === "lost reply") throw new Error("lost model response");
    return "bad/name";
  });
  const access = { current: () => true, targetCurrent: () => true, firstInputKey: () => "first",
    preparationApi: { createSession: vi.fn() }, prepare, suggestWorktreeName: kind === "old node" ? undefined : suggest,
    worktreeNamingEnabled: async () => kind !== "opted out",
    read: async (): Promise<TaskCreationObservation> => ({ state: "missing" }),
    submit: vi.fn(async (): Promise<TaskCreationObservation> => ({ state: "rejected" })), cancel: vi.fn() };
  for (const store of [local, await LocalState.open()]) await replayQueuedTaskCreations(store, profile, new AbortController().signal, access);
  expect(suggest).toHaveBeenCalledTimes(["cancelled", "lost reply"].includes(kind) ? 1 : 0);
  expect(prepare.mock.calls.map(([value]) => value.worktree)).toEqual(kind === "cancelled" ? [] : [worktree]);
  expect(access.submit).toHaveBeenCalledTimes(kind === "cancelled" ? 0 : 1);
});

it("requires the original creation mutation, paired connection and typed nonprovisional Session", () => {
  const row = makeRow(1), issued = { ...row, mutation: mutation(row.draft) };
  const result = create(OperationSchema, { operationId: row.operationId, connectionId: profile.id, state: OperationState.SUCCEEDED,
    mutation: issued.mutation, result: { createdTaskRuntimeGeneration: 7n, payload: { case: "session", value: {
      targetId: "project", backendId: "backend", sessionId: "created", nativeBinding: { runtimeGeneration: 7n }
    } } } });
  expect(queuedTaskCreationReceipt(issued, profile.id, result)).toEqual({ state: "created", sessionId: "created", backendId: "backend", generation: 7n });
  expect(queuedTaskCreationReceipt(issued, "other-pair", result)).toEqual({ state: "unconfirmed" });
  expect(queuedTaskCreationReceipt(issued, profile.id, { ...result, mutation: mutation({ ...row.draft, name: "Other request" }) })).toEqual({ state: "unconfirmed" });
  expect(queuedTaskCreationReceipt(issued, profile.id, create(OperationSchema, { ...result,
    result: create(OperationResultSchema, { payload: result.result?.payload, createdTaskRuntimeGeneration: 6n }) })))
    .toEqual({ state: "bindingChanged" });
  expect(queuedTaskCreationReceipt(issued, profile.id, create(OperationSchema, { ...result, state: OperationState.CANCELLED, result: undefined,
    error: create(ErrorInfoSchema, { nativeSessionImpact: StateImpact.UNCHANGED, queueImpact: StateImpact.UNCHANGED, workspaceImpact: StateImpact.UNCHANGED }) })))
    .toEqual({ state: "rejected" });
});

it("retires an existing unsent task through its Gateway before replaying the grouped first input", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const preparation = { draftId: "original-unsent-draft", operationId: "original-creation", sessionId: "prepared", configurationKey: "original" };
  const taskModelGroup = { groupId: "work", expectedRevision: 7n, hasImages: false };
  const first = makeRow(1);
  const row: QueuedTaskCreation = { ...first, draft: { ...first.draft, taskModelGroup }, preparation };
  const original = { ...form("Send the prepared draft through Work"), preparation };
  await local.saveNewSessionDraft(`${profile.serverId}\u0000${profile.id}`, original);
  await local.queueTaskCreation(profile, row, { ...original, taskModelGroupId: taskModelGroup.groupId }, original);

  const operations: string[] = [];
  class PreparationGateway {
    #originalDraftId = preparation.draftId;
    createSession = vi.fn();
    async discardProvisionalSession(sessionId: string, draftId: string, operationId: string): Promise<void> {
      expect(draftId).toBe(this.#originalDraftId);
      expect(sessionId).toBe(preparation.sessionId);
      expect((await local.listQueuedTaskCreations(profile))[0]?.record.preparation?.discardOperationId).toBe(operationId);
      operations.push("discard");
    }
  }
  const submit = vi.fn(async (queued: QueuedTaskCreation): Promise<TaskCreationObservation> => {
    operations.push("create");
    expect(queued.mutation?.payload).toMatchObject({ case: "createSession", value: { taskModelGroup } });
    expect(queued.preparation).toBeUndefined();
    return { state: "created", sessionId: "grouped-task", backendId: row.backendId, generation: 1n };
  });
  const preparationApi = new PreparationGateway();
  const access = { current: () => true, targetCurrent: () => true, firstInputKey: () => "grouped-task-binding", preparationApi,
    prepare: async (resolved: NewSessionDraft) => mutation(resolved), read: vi.fn(), submit, cancel: vi.fn() };
  const signal = new AbortController().signal;
  const retry = await replayQueuedTaskCreations(local, profile, signal, access);
  expect(operations).toEqual(["discard", "create"]);
  expect(retry).toBe(false);
  expect(preparationApi.createSession).not.toHaveBeenCalled();
  expect(await local.listQueuedTaskCreations(profile)).toHaveLength(0);
  const pending = await local.listOfflineTaskInputs(profile);
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ record: { operationId: row.firstInputOperationId, sessionId: "grouped-task" }, draft: { text: original.text } });
});

it("reconciles the same managed Dialogue workspace before submitting its original task operation", async () => {
  const first = await LocalState.open();
  await first.saveProfile(profile, "paired");
  const source = form("A deferred Dialogue first message"), { expectedTargetRevision: _revision, ...draft } = makeRow(1).draft;
  const row: QueuedTaskCreation = { ...makeRow(1), draft: { ...draft, targetId: "" }, dialogueTargetOperationId: "managed-target-operation" };
  await first.queueTaskCreation(profile, row, { ...source, selection: { kind: "dialogue", backendId: row.backendId } });
  const destination = { id: "resolved-dialogue", revision: 3n, key: "managed-workspace" };
  const resolveDialogue = vi.fn<(entry: QueuedTaskCreation) => Promise<typeof destination>>().mockRejectedValueOnce(new Error("Target response lost"))
    .mockResolvedValue(destination);
  const submit = vi.fn(async (_row: QueuedTaskCreation): Promise<TaskCreationObservation> => ({ state: "created", sessionId: "dialogue", backendId: "backend", generation: 1n }));
  const access = { current: () => true, targetCurrent: () => true, firstInputKey: () => "untrusted-dialogue-binding",
    preparationApi: { createSession: vi.fn() }, prepare: async (resolved: NewSessionDraft) => mutation(resolved), resolveDialogue,
    read: vi.fn(), submit, cancel: vi.fn() };
  const signal = new AbortController().signal;
  expect(await replayQueuedTaskCreations(first, profile, signal, access)).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  const cold = await LocalState.open();
  expect(await replayQueuedTaskCreations(cold, profile, signal, access)).toBe(false);
  expect(resolveDialogue.mock.calls.map(([entry]) => [entry.dialogueTargetOperationId, entry.destinationStarted])).toEqual([
    [row.dialogueTargetOperationId, true], [row.dialogueTargetOperationId, true]
  ]);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ operationId: row.operationId, mutation: { payload: { case: "createSession", value: { targetId: destination.id } } } });
  expect((await cold.listOfflineTaskInputs(profile))[0]?.record).toMatchObject({ operationId: row.firstInputOperationId, sessionId: "dialogue" });
});

it("keeps the approved linked checkout and preserves the first input when its branch drifts", async () => {
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const fixed = { ...makeRow(1), linkedWorktree: { worktreeKey: "link-one", branch: "original" } };
  const changed = { ...makeRow(2), linkedWorktree: { worktreeKey: "link-two", branch: "before" } };
  for (const row of [fixed, changed]) await local.queueTaskCreation(profile, row,
    { ...form(row.draft.name), worktree: { enabled: false, refreshRemote: false, linked: row.linkedWorktree } });
  const resolveLinkedWorktree = vi.fn(async (row: QueuedTaskCreation) => {
    if (row.linkedWorktree?.worktreeKey === "link-one") return { id: "linked-target", revision: 6n, key: "linked-authority" };
    throw new ConnectError("The queued task's worktree changed branches.", Code.FailedPrecondition);
  });
  const submit = vi.fn(async (_row: QueuedTaskCreation): Promise<TaskCreationObservation> => ({ state: "created", sessionId: "linked-task", backendId: "backend", generation: 1n }));
  const access = { current: () => true, targetCurrent: () => true, firstInputKey: () => "linked-task-binding", prepare: async (resolved: NewSessionDraft) => mutation(resolved),
    preparationApi: { createSession: vi.fn() }, resolveLinkedWorktree, read: vi.fn(), submit, cancel: vi.fn() };
  const signal = new AbortController().signal;
  await replayQueuedTaskCreations(local, profile, signal, access);
  expect(resolveLinkedWorktree.mock.calls.map(([row]) => row.linkedWorktree)).toEqual([fixed.linkedWorktree, changed.linkedWorktree]);
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ operationId: fixed.operationId, mutation: {
    payload: { case: "createSession", value: { targetId: "linked-target" } }, preconditions: [{ expectedRevision: { value: 6n } }]
  } });
  expect((await local.listOfflineTaskInputs(profile))[0]?.record.sessionId).toBe("linked-task");
  await local.restoreQueuedTaskCreation(profile, changed.operationId);
  expect(await local.readNewSessionDraft(`${profile.serverId}\u0000${profile.id}`)).toMatchObject({ text: changed.draft.name,
    worktree: { linked: changed.linkedWorktree } });
});
