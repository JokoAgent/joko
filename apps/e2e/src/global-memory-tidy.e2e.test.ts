import { randomUUID } from "node:crypto";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { AppDefaultModelService, MemoryTidyCadence, MemoryTidyOutcome, MemoryTidyTrigger, OperationMutationSchema, PartnerDraftSchema, PermissionMode, SubmitOperationRequestSchema,
  SubmitOperationResponseSchema, TaskShareMethod, TaskSharingService } from "@joko/contracts";
import { afterEach, expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { queueItemFrom, sendInputMutation, submit } from "./operations.js";
import { RealPiSystemFixture, REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, type CapturedProviderRequest } from "./real-pi-fixture.js";

let fixture: RealPiSystemFixture | undefined;
let guestHome: RealPiSystemFixture | undefined;
let defaultPicker: AbortController | undefined;
afterEach(async () => { defaultPicker?.abort(); await guestHome?.close({ removeRoot: true }); guestHome = undefined; await fixture?.close({ removeRoot: true }); fixture = undefined; });
function transport(baseUrl: string, authKey: string) {
  return createConnectTransport({ baseUrl, httpVersion: "1.1",
    interceptors: [next => request => { request.header.set("authorization", `Bearer ${authKey}`); return next(request); }] });
}
it("uses the original default model once for two local Homes and keeps each actual edit, native permission, undo and replay after reopening", { timeout: 120_000 }, async () => {
  const calls: CapturedProviderRequest[] = [];
  let partnerId = "", skillsOnlyId = "", entryId = "";
  fixture = await RealPiSystemFixture.start({ keepRoot: true, taskSharing: true, providerResponder: async ({ request }) => {
    const body = JSON.stringify(request.body);
    if (!body.includes("You maintain the memory")) return { kind: "text",
      text: body.includes("PRIVATE-GUEST-INPUT") ? "PRIVATE-GUEST-ANSWER" : body.includes("PRIVATE-OFF-HOME-CONVERSATION") ? "PRIVATE-OFF-HOME-ANSWER" : "The original checklist has three items." };
    calls.push(request);
    return { kind: "text", text: JSON.stringify({ summary: "Removed a duplicate note and trimmed a skill.", partners: [{ id: partnerId,
      memories: [{ action: "remove", id: entryId, reason: "Duplicate note" }], skills: [] }, { id: skillsOnlyId, memories: [],
        skills: [{ action: "update", slug: "check-format", title: "Check format", description: "Formatting checks", body: "Run the formatter once.", reason: "Repeated step" }] }] }) };
  } });
  const root = fixture.rootDirectory, port = Number(new URL(fixture.baseUrl).port), actor = await fixture.pair("Owner");
  const { clients } = actor;
  const ownerTransport = transport(fixture.baseUrl, actor.authKey);
  const defaults = createClient(AppDefaultModelService, ownerTransport);
  defaultPicker = new AbortController();
  const uiOwnerId = randomUUID(), watch = defaults.watchAppDefaultModel({ uiOwnerId }, { signal: defaultPicker.signal })[Symbol.asyncIterator]();
  expect((await watch.next()).value?.ready).toBe(true);
  expect((await defaults.syncAppDefaultModel({ uiOwnerId, current: { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID } })).accepted).toBe(true);
  const change = (payload: NonNullable<MessageInitShape<typeof OperationMutationSchema>["payload"]>, id = randomUUID()) =>
    submit(clients.operation, actor.connectionId, create(OperationMutationSchema, { payload }), id);
  const partner = async (displayName: string) => {
    const directory = await clients.partner.getPartnerDirectory({});
    return (await clients.partner.createPartner({ requestId: randomUUID(), expectedDirectoryRevision: directory.directory!.revision,
      draft: create(PartnerDraftSchema, { displayName, avatar: { value: { case: "presetId", value: "mint-crane" } }, identitySource: "Organize local notes.",
        templateId: "general", usesDirectoryDefaults: false, capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID,
          modelId: REAL_PI_MODEL_ID }], permissionMode: PermissionMode.AUTO } }) })).partner!;
  };
  const enabled = await partner("Original Home"), disabled = await partner("Skills-only Home");
  partnerId = enabled.partnerId; skillsOnlyId = disabled.partnerId;
  const send = async (sessionId: string, text: string) => {
    const generation = BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation);
    await submit(clients.operation, actor.connectionId, sendInputMutation(sessionId, generation, text));
    await waitFor(async () => fixture!.application.store.listRuns({ sessionId })[0]?.descriptor.state,
      state => state === "completed", "original Partner conversation", 45_000);
  };
  await send(enabled.canonicalSessionId!, "Always keep the formatting checklist short.");
  guestHome = await RealPiSystemFixture.start({ taskSharing: true });
  const visitor = await guestHome.pair("Visiting computer");
  const shares = createClient(TaskSharingService, ownerTransport), guest = createClient(TaskSharingService, transport(guestHome.baseUrl, visitor.authKey));
  const sessionId = enabled.canonicalSessionId!, share = (await shares.createTaskShare({ operationId: randomUUID(), sessionId })).share!;
  const invitation = (await shares.createTaskShareInvitation({ operationId: randomUUID(), shareId: share.shareId })).invitation;
  const joined = (await guest.joinTaskShare({ operationId: randomUUID(), invitation, displayName: "Visiting member" })).intent!.joined!;
  const snapshot = (await guest.getJoinedTaskSnapshot({ joinId: joined.joinId })).state!.snapshot!;
  const forwarded = await guest.invokeJoinedTask({ joinId: joined.joinId, method: TaskShareMethod.SUBMIT_OPERATION,
    requestBytes: toBinary(SubmitOperationRequestSchema, create(SubmitOperationRequestSchema, { operationId: randomUUID(),
      mutation: sendInputMutation(sessionId, snapshot.sessions[0]!.nativeBinding!.runtimeGeneration, "PRIVATE-GUEST-INPUT") })) });
  const guestRun = queueItemFrom(fromBinary(SubmitOperationResponseSchema, forwarded.responseBytes).operation!).runId;
  await waitFor(async () => fixture!.application.store.findRun(guestRun)?.descriptor.state, state => state === "completed", "original guest turn", 45_000);
  const guestReply = fixture.application.store.findLatestAssistantReplyForRuns(sessionId, [guestRun]);
  expect(guestReply?.payload).toMatchObject({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "PRIVATE-GUEST-ANSWER" }] });
  await guestHome.close({ removeRoot: true }); guestHome = undefined;
  const save = (targetId: string, marker: string) => fixture!.application.store.putMakerMemoryEntry({ targetId, kind: "project",
    slug: "note", title: marker, description: marker, body: marker, mode: "create" });
  entryId = save(enabled.homeTargetId, "Public to maintenance").id;
  const hidden = save(disabled.homeTargetId, "PRIVATE-OFF-HOME-NOTE").id;
  const pref = (await clients.partner.getPartnerMemoryPreferences({ partnerId: disabled.partnerId })).preferences!;
  await clients.partner.updatePartnerMemoryPreferences({ partnerId: disabled.partnerId, expectedPartnerRevision: pref.owner!.revision,
    expectedRevision: pref.revision, enabled: false });
  await send(disabled.canonicalSessionId!, "PRIVATE-OFF-HOME-CONVERSATION");
  const skills = fixture.application.partnerSkills!;
  await skills.applyNightlySkill(skillsOnlyId, skills.owner(skillsOnlyId).revision!.value, "check-format", undefined,
    { title: "Check format", description: "Formatting checks", body: "Run the formatter. Run it again.", enabled: true },
    new AbortController().signal, () => {}, () => {});
  expect((await clients.settings.getSettings({})).settings?.memory?.globalTidy).toMatchObject({ cadence: MemoryTidyCadence.WEEKLY, customized: false });
  await change({ case: "setGlobalMemoryTidyCadence", value: { choice: { case: "cadence", value: MemoryTidyCadence.OFF } } });
  const manual = create(OperationMutationSchema, { payload: { case: "runGlobalMemoryTidy", value: {} } }), id = randomUUID();
  await expect(fixture.clients("invalid").operation.submitOperation({ operationId: id, connectionId: actor.connectionId, mutation: manual }))
    .rejects.toMatchObject({ code: Code.Unauthenticated });
  const operation = await submit(clients.operation, actor.connectionId, manual, id);
  expect(operation.result?.payload, JSON.stringify(operation.result?.payload.value)).toMatchObject({ case: "globalMemoryTidy", value: { outcome: MemoryTidyOutcome.UPDATED } });
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0]!.body)).toContain("Public to maintenance");
  expect(JSON.stringify(calls[0]!.body)).toContain("Always keep the formatting checklist short.");
  const nativeReply = fixture.application.store.listEvents({ sessionId: enabled.canonicalSessionId!, messageCompleteOnly: true, activeNativeTimeline: true, limit: 64 })
    .find(event => event.runId !== guestRun && event.payload.type === "message_complete" && event.payload.role === "assistant" && event.payload.nativeHistory?.identity);
  expect(nativeReply).toBeDefined();
  expect(JSON.stringify(calls[0]!.body)).toContain(nativeReply!.id);
  expect(JSON.stringify(calls[0]!.body)).toContain("The original checklist has three items.");
  expect(JSON.stringify(calls[0]!.body)).toContain("Run the formatter. Run it again.");
  expect(JSON.stringify(calls[0]!.body)).not.toContain("PRIVATE-OFF-HOME-NOTE");
  expect(JSON.stringify(calls[0]!.body)).not.toContain("PRIVATE-OFF-HOME-CONVERSATION");
  expect(JSON.stringify(calls[0]!.body)).not.toContain("PRIVATE-OFF-HOME-ANSWER");
  expect(JSON.stringify(calls[0]!.body)).not.toContain("PRIVATE-GUEST-INPUT");
  expect(JSON.stringify(calls[0]!.body)).not.toContain("PRIVATE-GUEST-ANSWER");
  expect(calls[0]!.body["model"]).toBe(REAL_PI_MODEL_ID);
  expect(operation.result?.payload).toMatchObject({ case: "globalMemoryTidy", value: { outcome: MemoryTidyOutcome.UPDATED, touchedPartners: ["Original Home", "Skills-only Home"] } });
  expect(fixture.application.store.findMakerMemoryEntry(enabled.homeTargetId, "project", "note")).toBeUndefined();
  expect(fixture.application.store.findMakerMemoryEntry(disabled.homeTargetId, "project", "note")?.id).toBe(hidden);
  const original = (await clients.partnerRoutine.getPartnerNightlyLearning({ partnerId })).history.find(run => run.id === id)!;
  expect(original).toMatchObject({ globalTidy: true, conversationCount: 1, changes: [{ title: "Public to maintenance", undone: false }] });
  const skill = (await clients.partner.listPartnerSkills({ partnerId: skillsOnlyId, limit: 10 })).skills[0]!;
  expect((await clients.partner.readPartnerSkill({ partnerId: skillsOnlyId, skillId: skill.id })).skill?.body).toBe("Run the formatter once.");
  defaultPicker.abort();
  await fixture.close(); fixture = undefined;
  fixture = await RealPiSystemFixture.start({ rootDirectory: root, port, keepRoot: true });
  const restored = fixture.clients(actor.authKey);
  expect((await restored.settings.getSettings({})).settings?.memory?.globalTidy).toMatchObject({ cadence: MemoryTidyCadence.OFF, customized: true,
    running: false, lastResult: { outcome: MemoryTidyOutcome.UPDATED, touchedPartners: ["Original Home", "Skills-only Home"] } });
  expect((await submit(restored.operation, actor.connectionId, manual, id)).result).toEqual(operation.result);
  const runs = (await restored.settings.getSettings({})).settings?.memory?.globalTidy?.recentRuns;
  expect(runs).toMatchObject([{ trigger: MemoryTidyTrigger.MANUAL, outcome: MemoryTidyOutcome.UPDATED,
    startedAt: { seconds: expect.any(BigInt) }, finishedAt: { seconds: expect.any(BigInt) } }]);
  expect(runs?.[0]?.finishedAt).toEqual((await restored.settings.getSettings({})).settings?.memory?.globalTidy?.lastRunAt);
  expect((await restored.operation.getOperation({ operationId: id })).operation?.result).toEqual(operation.result);
  const ledger = await restored.partnerRoutine.getPartnerNightlyLearning({ partnerId });
  await restored.partnerRoutine.updatePartnerNightlyLearning({ partnerId, expectedPartnerRevision: ledger.partnerRevision,
    expectedStateRevision: ledger.stateRevision, expectedScheduleRevision: ledger.scheduleRevision,
    action: { case: "change", value: { runId: id, changeId: original.changes[0]!.id, redo: false } } });
  expect(fixture.application.store.findMakerMemoryEntry(enabled.homeTargetId, "project", "note")).toMatchObject({ id: entryId, body: "Public to maintenance" });
});
