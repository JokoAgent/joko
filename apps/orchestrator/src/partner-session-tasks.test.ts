import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { OperationalStore, PartnerStore, PartnerNetworkStore } from "@joko/store";
import type { AdapterContext, PromptInput } from "@joko/core";
import { projectPiInputSchema } from "@joko/adapter-pi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, createRouterTransport, Code, ConnectError } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { SessionHost } from "./session-host.js";
import { PartnerManager } from "./partner-manager.js";
import { PartnerAutonomyManager } from "./partner-autonomy.js";
import { PartnerSessionTaskManager } from "./partner-session-tasks.js";
import { sessionTaskActivity } from "./session-task-activity.js";
import { PartnerSessionTaskTools } from "./partner-session-task-tools.js";
import { ConnectionManager } from "./connection-manager.js";
import { registerConnectServices } from "./connect-services.js";
import { AppDefaultModelCoordinator } from "./app-default-model.js";
import { RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";
import { SessionHelperSettings } from "./session-helper-settings.js";
import { readPartnerModel, type HelperPartnerModels } from "./session-helper-partner-model.js";
import { createPublicServer } from "./server.js";
import type { OrchestratorApplication } from "./application.js";
import { PartnerSessionTaskGroupPublisher } from "./partner-session-task-group-publisher.js";
import { PartnerNetworkHost } from "./partner-network-host.js";
import { SESSION_RUNTIME_STATE_SETTING_KEY } from "./session-runtime-state.js";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const profile = { ...PI_LIKE_PROFILE, permissionModes: ["ask", "auto", "bypassPermissions"] as const, streamDelayMs: 30_000, capabilities: [...PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "permission.modes"
  ? { key: "permission.modes", supported: true, options: ["ask", "auto", "bypassPermissions"] } : capability), { key: "permission.change", supported: true }],
  models: [...PI_LIKE_PROFILE.models, { ...PI_LIKE_PROFILE.models[0]!, modelId: "backup" }] };
class RecordedAdapter extends FakeBackendAdapter {
  readonly inputs: Array<{ input: PromptInput; context: AdapterContext }> = [];
  override async send(input: PromptInput, context: AdapterContext) { this.inputs.push({ input, context }); return super.send(input, context); }
  async complete(sessionId: string, text: string) {
    const context = this.inputs.filter(item => item.context.sessionId === sessionId).at(-1)!.context;
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] });
    await context.emit({ type: "done", outcome: "completed" });
  }
  async fail(sessionId: string, text: string) {
    const context = this.inputs.filter(item => item.context.sessionId === sessionId).at(-1)!.context;
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] });
    await context.emit({ type: "error", terminal: true, error: { code: "QUOTA_EXCEEDED", message: "Account quota exhausted.",
      phase: "stream", retryable: false, stateMayHaveChanged: false, recovery: "Select another approved account." } });
    await context.emit({ type: "done", outcome: "failed" });
  }
}
describe("Partner independent Session tasks", () => {
  it("uses the independent task's frozen group chain after the Partner model settings change", async () => {
    const f = await fixture(), exact = f.partner.capabilities.modelChain[0]!;
    const grouped = await f.partners.updatePartner(f.partner.id, f.partner.revision, {
      capabilities: { ...f.partner.capabilities, modelChain: [{ ...exact, taskModelGroupId: "writers" }] } });
    const task = await f.tasks.start(f.parent, "task:frozen-group", { instruction: "Keep the original work" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.partners.updatePartner(grouped.id, grouped.revision, { capabilities: f.partner.capabilities });
    const first = { ...exact, backendId: f.secondary.id };
    expect(f.tasks.fallback({ sessionId: task.sessionId!, current: exact, currentHop: 0, visitedRoutes: [] },
      id => id === "writers" ? [first, exact] : undefined)).toEqual({ owned: true, candidate: first });
    await f.primary.complete(task.sessionId!, "Retained result");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("completed"));
  });
  it("keeps each execution receipt in the original Owner timeline before attempting the hidden return", async () => {
    const f = await fixture();
    const parentGeneration = f.store.getSession(f.parent).descriptor.binding.generation;
    const receipts = () => f.store.listEvents({ sessionId: f.parent, activeNativeTimeline: true })
      .flatMap(event => event.payload.type === "partner_session_task_receipt" ? [event.payload.receipt] : []);
    const nativeEnqueue = f.host.enqueueServiceInput.bind(f.host);
    const outcomesAtReturn: string[][] = [];
    vi.spyOn(f.host, "enqueueServiceInput").mockImplementation(input => {
      if (input.sessionId !== f.parent || !input.operationId.startsWith("task:visible:result:")) return nativeEnqueue(input);
      outcomesAtReturn.push(receipts().flatMap(receipt => receipt.status === "completed" && receipt.result ? [receipt.result] : []));
      throw new Error("Original return admission is held in this fixture.");
    });
    const task = await f.tasks.start(f.parent, "task:visible", { title: "Independent inspection", instruction: "Read the first result" }, () => undefined);
    expect(receipts()).toMatchObject([{ taskId: task.id, execution: 1, status: "preparing" }]);
    await vi.waitFor(() => expect(f.primary.inputs.filter(input => input.context.sessionId === task.sessionId)).toHaveLength(1));
    await f.primary.complete(task.sessionId!, "First retained result");
    await vi.waitFor(() => expect(outcomesAtReturn).toContainEqual(["First retained result"]));
    await f.tasks.message(f.parent, task.id, "task:visible:continue", { mode: "queue", message: "Read the second result" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.filter(input => input.context.sessionId === task.sessionId)).toHaveLength(2));
    await f.primary.complete(task.sessionId!, "Second retained result");
    await vi.waitFor(() => expect(outcomesAtReturn).toContainEqual(["First retained result", "Second retained result"]));
    expect(f.store.listRuns({ sessionId: f.parent })).toEqual([]);
    expect(f.store.listEvents({ sessionId: task.sessionId! }).every(event => event.payload.type !== "partner_session_task_receipt")).toBe(true);

    expect(await f.partners.restartPartner({ requestId: "restart-receipt-parent", partnerId: f.partner.id, expectedRevision: f.partner.revision }))
      .toMatchObject({ phase: "ready" });
    expect(f.host.isSessionActive(f.parent)).toBe(false);
    // The ordinary restart keeps the binding. Exercise a later binding
    // generation as well, without sending a new public prompt to the parent.
    const { binding } = f.store.getSession(f.parent).descriptor;
    f.store.updateSession(f.parent, { binding: { ...binding, generation: parentGeneration + 1 } });
    await f.tasks.close();
    f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now);
    await f.tasks.initialize();
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Receipt owner");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Receipt owner" });
    const transport = createRouterTransport(router => registerConnectServices(router, { config: { publicOrigin: "http://127.0.0.1" },
      store: f.store, connections, sessionHost: f.host, adapters: [f.primary, f.secondary] } as unknown as OrchestratorApplication));
    const client = createClient(contract.SessionService, transport);
    const timeline: contract.Event[] = [];
    let beforeCursor: contract.EventCursor | undefined;
    do {
      const page = await client.listSessionTimeline({ sessionId: f.parent, beforeCursor, limit: 1 },
        { headers: { authorization: `Bearer ${paired.authKey}` } });
      expect(page.events.length).toBeLessThanOrEqual(1);
      timeline.unshift(...page.events);
      beforeCursor = page.nextBeforeCursor;
    } while (beforeCursor !== undefined && timeline.length < 100);
    expect(beforeCursor).toBeUndefined();
    expect(timeline.flatMap(event => event.payload?.kind.case === "partnerSessionTaskReceipt" ? [event.payload.kind.value] : []))
      .toMatchObject([
        { taskId: task.id, execution: 1, status: contract.PartnerSessionTaskStatus.PREPARING },
        { taskId: task.id, execution: 1, status: contract.PartnerSessionTaskStatus.COMPLETED, taskSessionId: task.sessionId, result: "First retained result" },
        { taskId: task.id, execution: 2, status: contract.PartnerSessionTaskStatus.PREPARING },
        { taskId: task.id, execution: 2, status: contract.PartnerSessionTaskStatus.COMPLETED, taskSessionId: task.sessionId, result: "Second retained result" }
      ]);
  });

  it("binds group navigation to the original independent task, membership and authority after the lane ends", async () => {
    const f = await fixture(), group = await groupFixture(f);
    const task = await f.tasks.start(group.sessionId, "group-owned-navigation", {
      instruction: "PRIVATE_GROUP_OBJECTIVE", title: "Shared report", workingDir: f.project
    }, () => undefined);
    group.endExecution();
    await f.tasks.close();
    f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now, undefined, group.publisher());
    await f.tasks.initialize();
    let rooms = group.host.list();
    const partnerAutonomy = new PartnerAutonomyManager({ store: f.store, profiles: f.partnerStore, partners: f.partners,
      tasks: f.tasks, network: { serverId: "task-home", rooms: () => rooms } });
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Group navigation owner");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Group navigation owner" });
    const transport = createRouterTransport(router => registerConnectServices(router, { config: { publicOrigin: "http://127.0.0.1" },
      store: f.store, connections, sessionHost: f.host, adapters: [f.primary, f.secondary], partners: f.partners,
      partnerSessionTasks: f.tasks, partnerAutonomy } as unknown as OrchestratorApplication));
    const service = createClient(contract.PartnerService, transport), auth = { headers: { authorization: `Bearer ${paired.authKey}` } };
    const read = () => service.getPartnerGlance({ partnerId: f.partner.id }, auth);
    await expect(service.listPartners({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    const directory = await service.listPartners({}, auth);
    expect(directory.taskGroups).toHaveLength(1);
    expect(directory.taskGroups[0]).toMatchObject({ hostServerId: "task-home", roomId: group.room.id, joinId: "",
      name: "Task room", partnerId: f.partner.id, actorId: group.actor.id, accessRevision: group.actor.accessRevision });
    const observed = await read(), row = observed.rows.find(item => item.sessionId === task.sessionId)!;
    expect(row).toMatchObject({ group: directory.taskGroups[0], creatorPartnerId: f.partner.id, targetId: task.targetId });
    expect(JSON.stringify(row.group, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("PRIVATE_GROUP_OBJECTIVE");
    const original = rooms[0]!;
    for (const changed of [{ removedFromList: true }, { availability: "denied" }, { joinId: "replacement" },
      { hostServerId: "different-host" }, { selfId: "another-reader" }, { members: original.members.map(actor =>
        actor.id === group.actor.id ? { ...actor, accessRevision: actor.accessRevision + 1n } : actor) }]) {
      rooms = [{ ...original, ...changed }];
      expect((await service.listPartners({}, auth)).taskGroups).toEqual([]);
      const current = (await read()).rows.find(item => item.sessionId === task.sessionId)!;
      expect(current.group).toBeUndefined();
      expect(contract.samePartnerGlanceTask(row, current)).toBe(false);
    }
    rooms = [original];
    expect((await read()).rows.find(item => item.sessionId === task.sessionId)?.group).toEqual(row.group);
  });

  it("admits the active owner group tool, retains its group parent and returns output after that execution ends without waking either lane", async () => {
    const f = await fixture(), group = await groupFixture(f), tools = new PartnerSessionTaskTools(f.tasks);
    const session = f.store.getSession(group.sessionId).descriptor;
    const context = { sessionId: session.id, targetId: session.targetId, generation: session.binding.generation, providerGeneration: 1, effectIdentity: "e".repeat(64) };
    expect(tools.includeForSession(session.id, session.targetId)).toBe(true);
    const reply = await tools.callTool("start_session_task", { instruction: "PRIVATE_GROUP_TASK_OBJECTIVE", title: "Group report", working_dir: f.project }, undefined, context);
    expect(reply.isError).toBe(false); expect(JSON.parse(reply.content[0]!.text)).toMatchObject({ completion_destination: "group" });
    const task = f.tasks.list(f.partner.id)[0]!;
    expect(task.parentSessionId).toBe(group.sessionId); expect(task.group).toMatchObject({ roomId: group.room.id, actorId: group.actor.id });
    expect(group.messages()).toHaveLength(1); expect(group.messages()[0]?.task).toMatchObject({ title: "Group report", status: "running" });
    expect(JSON.stringify(group.messages())).not.toContain("PRIVATE_GROUP_TASK_OBJECTIVE");
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === task.sessionId)).toBe(true));
    group.endExecution(); expect(tools.includeForSession(session.id, session.targetId)).toBe(false);
    expect(() => f.tasks.check(group.sessionId, task.id)).toThrow();
    const artifact = await f.artifacts.ingestBytes(new TextEncoder().encode("Group report"), { fileName: "group-report.txt", mimeType: "text/plain", expiresAt: Date.now() + 60_000 });
    f.store.transaction(store => store.adoptSessionArtifact({ sessionId: task.sessionId!, runId: task.runId!, blob: store.getArtifact(artifact.id).blob }));
    const text = "Full independent result. ".repeat(1200); await f.primary.complete(task.sessionId!, text);
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ status: "completed", deliveredExecution: 1 }));
    const terminal = group.messages().filter(message => message.task?.status === "completed" || message.kind === "message");
    expect(terminal.map(message => message.text).join("")).toBe(text); expect(terminal.flatMap(message => message.attachments)).toHaveLength(1);
    expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]); expect(f.store.listQueueItems({ sessionId: group.sessionId })).toEqual([]);
    expect(f.store.listSessions()).toHaveLength(3); expect((await f.tasks.check(f.parent, task.id)).parentSessionId).toBe(group.sessionId);
    await f.tasks.message(f.parent, task.id, "owner-private-followup", { mode: "queue", message: "Add a conclusion" }, () => undefined);
    await f.tasks.message(f.parent, task.id, "owner-private-followup", { mode: "queue", message: "Add a conclusion" }, () => undefined);
    const continued = f.tasks.list(f.partner.id)[0]!;
    expect(continued).toMatchObject({ execution: 2, parentSessionId: group.sessionId });
    expect(f.tasks.view(continued, f.parent).queue).toHaveLength(1);
    expect(group.messages().filter(message => message.task?.status === "running").map(message => message.task?.execution)).toEqual([1, 2]);
    await vi.waitFor(() => expect(f.primary.inputs.filter(item => item.context.sessionId === task.sessionId)).toHaveLength(2));
    await f.primary.complete(task.sessionId!, "Conclusion added.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBe(2));
    expect(f.store.listQueueItems({ sessionId: task.sessionId! })).toHaveLength(2); expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]);
  });
  it("rejects another group scope and durably returns an archived-room result to the owner's existing private lane", async () => {
    const f = await fixture(), group = await groupFixture(f);
    const task = await f.tasks.start(group.sessionId, "group-owned-task", { instruction: "Complete the work", workingDir: f.project }, () => undefined);
    group.changeAccess(); expect(() => f.tasks.check(group.sessionId, task.id)).toThrow("authorized conversation"); group.changeAccess();
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === task.sessionId)).toBe(true));
    const room = group.host.storage.get(group.room.id);
    group.host.storage.manage({ operationId: "archive", roomId: room.id, actorId: group.actor.ownerId, expectedRevision: room.revision, action: "archive", targetId: "", value: "", throughSequence: 0 });
    const artifact = await f.artifacts.ingestBytes(new TextEncoder().encode("Private fallback file"), { fileName: "fallback.txt", mimeType: "text/plain", expiresAt: Date.now() + 60_000 });
    f.store.transaction(store => store.adoptSessionArtifact({ sessionId: task.sessionId!, runId: task.runId!, blob: store.getArtifact(artifact.id).blob }));
    group.endExecution(); await f.primary.complete(task.sessionId!, "Retained fallback result");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ status: "completed", groupFallback: true, deliveredExecution: 1 }));
    expect(f.tasks.view(f.tasks.list(f.partner.id)[0]!)).toMatchObject({ completion_destination: "private" });
    expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]); expect(f.store.listRuns({ sessionId: f.parent })).toEqual([]);
    const returned = f.store.listEvents({ sessionId: f.parent }).filter(event => event.payload.type === "message_complete");
    expect(returned).toHaveLength(1); expect(returned[0]?.payload).toMatchObject({ role: "assistant", blocks: [{ kind: "text", text: "Retained fallback result" }, { kind: "artifact", label: "fallback.txt" }] });
    expect(returned[0]?.metadata).toMatchObject({ namespace: "joko.partner_task_result", fields: { taskId: task.id, sourceRoomId: group.room.id } });
    const adopted = f.store.listArtifacts({ sessionId: f.parent }); expect(adopted).toHaveLength(1); expect(adopted[0]?.blob.id).not.toBe(artifact.id);
    expect(new TextDecoder().decode((await f.artifacts.readBlob(adopted[0]!.blob)).data)).toBe("Private fallback file");
    expect(f.store.listSessions()).toHaveLength(3); expect(f.store.listQueueItems({ sessionId: task.sessionId! })).toHaveLength(1);
    await f.tasks.close(); f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now, undefined, group.publisher()); await f.tasks.initialize();
    expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]); expect(f.store.listEvents({ sessionId: f.parent }).filter(event => event.payload.type === "message_complete")).toHaveLength(1);
  });
  it.each(["archived", "replaced"])("persists a failed fallback when its original private destination is %s without selecting another lane", async kind => {
    const f = await fixture(), group = await groupFixture(f);
    const task = await f.tasks.start(group.sessionId, `group-fallback-${kind}`, { instruction: "Preserve the independent output", workingDir: f.project }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === task.sessionId)).toBe(true));
    const room = group.host.storage.get(group.room.id);
    group.host.storage.manage({ operationId: "archive", roomId: room.id, actorId: group.actor.ownerId, expectedRevision: room.revision, action: "archive", targetId: "", value: "", throughSequence: 0 });
    let replacement: string | undefined;
    if (kind === "archived") { const old = f.store.getSession(f.parent); f.store.updateSession(f.parent, { archived: true }, old.revision); }
    else {
      replacement = (await f.host.createServiceSession({ operationId: "new-canonical", serviceKind: "partner", targetId: f.partner.homeTargetId, title: "New private lane",
        providerId: "test", modelId: "text", effort: "medium", fastMode: false, permissionMode: "ask", planMode: false, assertServiceScope() {} })).value.sessionId;
      const profile = f.partners.getPartner(f.partner.id), changed = f.partnerStore.replaceCanonicalSession({ partnerId: profile.id, expectedRevision: profile.revision,
        expectedProfileVersion: profile.profileVersion, expectedCanonicalSessionId: f.parent, sessionId: replacement });
      f.partnerStore.markReady(changed.id, changed.revision);
    }
    group.endExecution(); await f.primary.complete(task.sessionId!, "The result remains in the original independent task.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.groupDeliveryError).toContain("original private destination"));
    expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ status: "completed", groupFallback: true, result: "The result remains in the original independent task." });
    expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBeUndefined();
    expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]); expect(f.store.listEvents({ sessionId: f.parent }).filter(event => event.payload.type === "message_complete")).toEqual([]);
    if (replacement) expect(f.store.listEvents({ sessionId: replacement }).filter(event => event.payload.type === "message_complete")).toEqual([]);
    const terminal = f.store.listSettings("service", "partner.session-task-group-deliveries").map(row => row.value as { kind: string; state: string });
    expect(terminal.find(row => row.kind === "terminal")?.state).toBe("failed");
    await f.tasks.close(); f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now, undefined, group.publisher()); await f.tasks.initialize();
    expect(f.tasks.view(f.tasks.list(f.partner.id)[0]!)).toHaveProperty("completion_delivery_error"); expect(f.store.listQueueItems({ sessionId: task.sessionId! })).toHaveLength(1);
  });
  it("recovers a pending earlier result after restart while a new execution continues without replacing its current state", async () => {
    const f = await fixture(), group = await groupFixture(f);
    const task = await f.tasks.start(group.sessionId, "group-pending-result", { instruction: "First round", workingDir: f.project }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === task.sessionId)).toBe(true));
    group.setResultUnavailable(true); group.endExecution(); await f.primary.complete(task.sessionId!, "First result waiting for the channel.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.status).toBe("completed"));
    expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBeUndefined();
    await f.tasks.message(f.parent, task.id, "group-next-round", { mode: "queue", message: "Second round" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.filter(item => item.context.sessionId === task.sessionId)).toHaveLength(2));
    expect(f.tasks.list(f.partner.id)[0]?.execution).toBe(2);
    await f.tasks.close(); group.setResultUnavailable(false); f.advance(1001);
    f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now, undefined, group.publisher()); await f.tasks.initialize();
    expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ execution: 2, status: "running" });
    expect(group.messages().filter(message => message.task?.status === "completed").map(message => message.task?.execution)).toEqual([1]);
    await f.primary.complete(task.sessionId!, "Second result.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBe(2));
    expect(group.messages().filter(message => message.task?.status === "completed").map(message => message.task?.execution)).toEqual([1, 2]);
    expect(f.store.listQueueItems({ sessionId: task.sessionId! })).toHaveLength(2); expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]);
  });
  it("freezes exact Full access on an admitted independent Task while later Tasks use the new profile", async () => {
    const f = await fixture();
    const full = await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities, permissionMode: "bypassPermissions" } });
    const first = await f.tasks.start(f.parent, "task:full-permission", { instruction: "First owned task" }, () => undefined);
    expect(first.permissionMode).toBe("bypassPermissions");
    expect(f.store.getSession(first.sessionId!).descriptor.permissionMode).toBe("bypassPermissions");
    await f.partners.updatePartner(full.id, full.revision, { capabilities: { ...full.capabilities, permissionMode: "ask" } });
    expect(f.tasks.list(full.id).find(row => row.id === first.id)?.permissionMode).toBe("bypassPermissions");
    expect(f.store.getSession(first.sessionId!).descriptor.permissionMode).toBe("bypassPermissions");
    const next = await f.tasks.start(f.parent, "task:ask-permission", { instruction: "Next owned task" }, () => undefined);
    expect(next.permissionMode).toBe("ask"); expect(f.store.getSession(next.sessionId!).descriptor.permissionMode).toBe("ask");
  });
  it("retains ordered admitted Runs for one execution through restart and resets them on explicit reopening", async () => {
    const f = await fixture(), task = await f.tasks.start(f.parent, "task:output-runs", { instruction: "Produce outputs" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.tasks.message(f.parent, task.id, "task:output-followup", { mode: "queue", message: "Add another output" }, () => undefined);
    await f.tasks.message(f.parent, task.id, "task:output-followup", { mode: "queue", message: "Add another output" }, () => undefined);
    const runIds = f.store.listQueueItems({ sessionId: task.sessionId! }).map(row => row.runId);
    expect(runIds).toHaveLength(2); expect(f.tasks.list(f.partner.id)[0]!.executionRunIds).toEqual(runIds);
    await f.tasks.close(); f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now); await f.tasks.initialize();
    expect(f.tasks.list(f.partner.id)[0]!.executionRunIds).toEqual(runIds);
    await f.primary.complete(task.sessionId!, "First output");
    await vi.waitFor(() => expect(f.primary.inputs.filter(row => row.context.sessionId === task.sessionId)).toHaveLength(2));
    await f.primary.complete(task.sessionId!, "Second output");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("completed"));
    await f.tasks.message(f.parent, task.id, "task:output-new-execution", { mode: "queue", message: "New execution" }, () => undefined);
    const reopened = f.tasks.list(f.partner.id)[0]!;
    expect(reopened.execution).toBe(2); expect(reopened.executionRunIds).toEqual([reopened.runId]);
    expect(runIds).not.toContain(reopened.runId);
    await f.tasks.close(); f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now); await f.tasks.initialize();
    expect(f.tasks.list(f.partner.id)[0]!.executionRunIds).toEqual(reopened.executionRunIds);
  });
  it("rejects a persisted Task without the current execution Run identity shape", async () => {
    const f = await fixture(), task = await f.tasks.start(f.parent, "task:output-shape", { instruction: "Keep exact Runs" }, () => undefined);
    await f.tasks.close();
    const current = f.store.getSetting<import("./partner-session-tasks.js").PartnerSessionTaskRecord>("service", "partner.session-tasks", task.id).value;
    const { executionRunIds: _runIds, ...old } = current;
    f.store.setSetting("service", "partner.session-tasks", task.id, old);
    expect(() => new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now)).toThrow();
    f.store.setSetting("service", "partner.session-tasks", task.id, current);
  });
  it("waits for a Host-owned continuation of the original Run", async () => {
    const f = await fixture(), task = await f.tasks.start(f.parent, "task:continued-result", { instruction: "Complete the report" }, () => undefined);
    const sessionId = task.sessionId!;
    const originalQueueId = f.store.findQueueItemByRunId(sessionId, task.runId!)!.id;
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.inputQueueItemId === originalQueueId)).toBe(true));
    const continuation = f.host.enqueueServiceInput({ operationId: "task:host-continuation", sessionId, parentRunId: task.runId!, source: "system",
      prompt: { text: "Continue the report", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
    await f.primary.complete(sessionId, "Preparation complete");
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.inputQueueItemId === continuation.queueItemId)).toBe(true));
    expect((await f.tasks.check(f.parent, task.id)).deliveredExecution).toBeUndefined();
    await f.primary.complete(sessionId, "Completed report");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ status: "completed", result: "Completed report", deliveredExecution: 1 }));
  });

  it.each(["during", "after"] as const)("keeps the original execution result when an ordinary Run produces outputs %s settlement", async timing => {
    const f = await fixture(), task = await f.tasks.start(f.parent, "task:original-result", { instruction: "Return the original report" }, () => undefined);
    const sessionId = task.sessionId!;
    const contextFor = async (runId: string) => {
      const queueId = f.store.findQueueItemByRunId(sessionId, runId)!.id;
      const match = () => f.primary.inputs.find(row => row.context.inputQueueItemId === queueId);
      await vi.waitFor(() => expect(match()).toBeDefined());
      return match()!.context;
    };
    const original = await contextFor(task.runId!);
    await original.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Original report" }] });
    if (timing === "after") {
      await original.emit({ type: "done", outcome: "completed" });
      await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBe(1));
    }

    const connection = f.store.createConnection({ id: "result-owner", name: "Owner", authKeyDigest: "result-key" });
    const later = f.host.enqueueInput({ sessionId, connection, operationId: "task:ordinary-followup", prompt: {
      text: "Read my separate image", images: [], files: [], mentions: [], disposition: timing === "during" ? "follow_up" : "prompt"
    } }).value;
    const ordinary = await contextFor(later.runId);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW8sAAAAASUVORK5CYII=", "base64");
    const blob = await f.artifacts.ingestBytes(png, { fileName: "ordinary.png", mimeType: "image/png", expiresAt: Date.now() + 60_000 });
    f.store.transaction(store => store.adoptSessionArtifact({ sessionId, runId: later.runId, blob: store.getArtifact(blob.id).blob }));
    await ordinary.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Separate user reply" }] });
    if (timing === "during") await original.emit({ type: "done", outcome: "completed" });
    await ordinary.emit({ type: "done", outcome: "completed" });

    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBe(1));
    const checked = f.tasks.view(await f.tasks.check(f.parent, task.id));
    expect(checked).toMatchObject({ status: "completed", result: "Original report", artifacts: [] });
    expect(f.store.listArtifacts({ sessionId, runId: later.runId }).map(item => item.blob.id)).toEqual([blob.id]);
    const results = f.store.listQueueItems({ sessionId: f.parent });
    expect(results).toHaveLength(1);
    expect(results[0]!.body.text).toContain("Original report");
    expect(results[0]!.body.text).not.toContain("Separate user reply");
    expect(results[0]!.body.text).not.toContain(blob.id);
  });

  it("creates one visible task, freezes a cross-Backend preference and returns adopted artifacts once", async () => {
    const f = await fixture(), selected = await f.partners.updatePartner(f.partner.id, f.partner.revision, { taskModelOverride: f.route });
    const created = await f.tasks.start(f.parent, "task:first", { instruction: "Produce the report", title: "Report", workingDir: f.project }, () => undefined);
    const child = f.store.getSession(created.sessionId!).descriptor;
    expect(sessionTaskActivity(f.store, f.store.getSession(child.id))?.completionNotification).toBe("pending");
    expect(child).toMatchObject({ backendId: f.secondary.id, providerId: "test", modelId: "text", effort: "medium", permissionMode: "ask", planMode: false });
    expect(f.store.listSessions()).toHaveLength(2); expect(f.store.getSession(f.parent).descriptor.backendId).toBe(f.primary.id);
    expect(f.store.listQueueItems({ sessionId: child.id })).toHaveLength(1); expect(f.partnerStore.getSessionLink(child.id)).toBeUndefined();
    await f.partners.updatePartner(f.partner.id, selected.revision, { taskModelOverride: null });
    expect((await f.tasks.start(f.parent, "task:first", { instruction: "Produce the report", title: "Report", workingDir: f.project }, () => undefined)).sessionId).toBe(child.id);
    await expect(f.tasks.start(f.parent, "task:first", { instruction: "Different request" }, () => undefined)).rejects.toThrow("different request");
    await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(1));
    const artifact = await f.artifacts.ingestBytes(new TextEncoder().encode("Report"), { fileName: "report.txt", mimeType: "text/plain", expiresAt: Date.now() + 60_000 });
    f.store.transaction(store => store.adoptSessionArtifact({ sessionId: child.id, runId: created.runId!, blob: store.getArtifact(artifact.id).blob }));
    await f.secondary.complete(child.id, "Report ready.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ status: "completed", result: "Report ready.", deliveredExecution: 1 }));
    expect(sessionTaskActivity(f.store, f.store.getSession(child.id))).toMatchObject({ completionNotification: "teammate", completedReplySummary: "Report ready." });
    expect(f.tasks.view(f.tasks.list(f.partner.id)[0]!)).toMatchObject({ artifacts: [{ id: artifact.id, name: "report.txt" }] });
    const returned = f.store.listQueueItems({ sessionId: f.parent }); expect(returned).toHaveLength(1); expect(returned[0]!.body.text).toContain(artifact.id);
    await f.tasks.message(f.parent, created.id, "task:followup", { mode: "queue", message: "Add a summary" }, () => undefined);
    await f.tasks.message(f.parent, created.id, "task:followup", { mode: "queue", message: "Add a summary" }, () => undefined);
    expect(f.store.listSessions()).toHaveLength(2); expect(f.store.getSession(child.id).descriptor.backendId).toBe(f.secondary.id);
    expect(f.store.listQueueItems({ sessionId: child.id })).toHaveLength(2); expect(f.tasks.list(f.partner.id)[0]!.execution).toBe(2);
    expect(f.tasks.inspectRoute.bind(f.tasks, f.parent, created.id)).toThrow();
  });
  it("releases completion notification ownership when the original requester can no longer accept a result", async () => {
    const f = await fixture();
    const task = await f.tasks.start(f.parent, "task:orphaned", { instruction: "Prepare the result", workingDir: f.project }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.some(input => input.context.sessionId === task.sessionId)).toBe(true));
    const parent = f.store.getSession(f.parent);
    f.store.updateSession(f.parent, { archived: true }, parent.revision);
    await f.primary.complete(task.sessionId!, "Independent result");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.status).toBe("completed"));
    await vi.waitFor(() => expect(sessionTaskActivity(f.store, f.store.getSession(task.sessionId!))?.completionNotification).toBe("none"));
    expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]);
  });
  it.each(["after ready", "during closing"])("dispatches a result produced %s to the original restarted Partner", async timing => {
    const f = await fixture();
    const task = await f.tasks.start(f.parent, "task:restart-return", { instruction: "Prepare the result" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === task.sessionId)).toBe(true));
    expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]);
    const resultId = `${task.id}:result:${task.execution}`;
    const enqueue = vi.spyOn(f.host, "enqueueServiceInput");
    const input = { requestId: "restart-result-parent", partnerId: f.partner.id, expectedRevision: f.partner.revision };
    const finish = () => f.primary.complete(task.sessionId!, "Result from the original execution.");
    if (timing === "during closing") {
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const restartHost = f.host.restartPartnerSession.bind(f.host);
      const restart = vi.spyOn(f.host, "restartPartnerSession").mockImplementationOnce(request => restartHost({ ...request,
        pauseGoal: async () => { await request.pauseGoal(); enter(); await gate; } }));
      const pending = f.partners.restartPartner(input);
      try {
        await entered;
        await finish();
        await vi.waitFor(() => expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ operationId: resultId, sessionId: f.parent })));
        expect(f.partnerStore.isPartnerSessionRestarting(f.parent)).toBe(true);
        expect(f.store.findOperation(resultId)).toBeUndefined();
        expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ status: "completed" });
        expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBeUndefined();
      } finally {
        release();
        await pending;
        restart.mockRestore();
      }
      expect(await pending).toMatchObject({ phase: "ready" });
    } else {
      expect(await f.partners.restartPartner(input)).toMatchObject({ phase: "ready" });
      await finish();
    }
    expect(f.store.getQueueControl(f.parent)).toMatchObject({ paused: false, resumeOnUserInput: false });
    await vi.waitFor(() => expect(f.primary.inputs.filter(item => item.context.sessionId === f.parent).map(item => item.input.text))
      .toEqual([expect.stringContaining("Result from the original execution.")]));
    expect(f.store.getOperation(resultId)).toMatchObject({ kind: "service_send_input", status: "completed", body: { sessionId: f.parent, originSessionId: task.sessionId } });
    expect(f.tasks.list(f.partner.id)[0]?.deliveredExecution).toBe(task.execution);
    expect(await f.partners.restartPartner(input)).toMatchObject({ phase: "ready" });
    expect(f.store.listQueueItems({ sessionId: f.parent }).map(item => item.operationId)).toEqual([resultId]);
  });
  it("preserves the pending queue across pause/restart and resumes without replaying the original objective", async () => {
    const f = await fixture(); const created = await f.tasks.start(f.parent, "task:pause", { instruction: "Implement the change", workingDir: f.project }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === created.sessionId)).toBe(true));
    await f.tasks.message(f.parent, created.id, "task:pending", { mode: "queue", message: "Also document it" }, () => undefined);
    const paused = await f.tasks.stop(f.parent, created.id, "task:hold", "pause", () => undefined);
    expect(paused.control).toBe("paused"); expect(f.store.getQueueControl(created.sessionId!).paused).toBe(true);
    const queued = f.store.listQueueItems({ sessionId: created.sessionId!, states: ["accepted"] }); expect(queued).toHaveLength(1);
    await f.tasks.close(); f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now); await f.tasks.initialize();
    expect(f.tasks.isHeld(created.sessionId!)).toBe(true);
    await expect(f.tasks.message(f.parent, created.id, "task:blocked", { mode: "queue", message: "Repeat it" }, () => undefined)).rejects.toThrow("Resume");
    f.advance(10_000);
    const resumed = await f.tasks.message(f.parent, created.id, "task:resume", { mode: "resume" }, () => undefined);
    expect(resumed.control).toBe("active"); expect(resumed.deadlineAt).toBe(created.deadlineAt + 10_000);
    expect(resumed.pauseAt).toBeUndefined(); expect(resumed.queuePauseRevision).toBeUndefined();
    expect(f.store.listQueueItems({ sessionId: created.sessionId! })).toHaveLength(2);
    expect(f.store.listQueueItems({ sessionId: created.sessionId! }).filter(item => item.body.text === "Implement the change")).toHaveLength(1);
    f.advance(5_000);
    await f.tasks.stop(f.parent, created.id, "task:hold-again", "pause", () => undefined);
    f.advance(3_000);
    const resumedAgain = await f.tasks.message(f.parent, created.id, "task:resume-again", { mode: "resume" }, () => undefined);
    expect(resumedAgain.deadlineAt).toBe(created.deadlineAt + 13_000); expect(resumedAgain.pauseAt).toBeUndefined();
  });
  it.each(["confirmed close", "newer manual pause", "unrelated abort"])("recovers an interrupted cancellation with %s", async condition => {
    const f = await fixture();
    const task = await f.tasks.start(f.parent, "task:cancel-before-restart", { instruction: "Run once" }, () => undefined);
    const sessionId = task.sessionId!;
    await vi.waitFor(() => expect(f.store.findQueueItemByRunId(sessionId, task.runId!)?.state).toBe("backend_accepted"));
    await f.tasks.close();

    // Retain the persisted v1 checkpoint between the Host's close and the
    // independent task's final write.
    const operationId = `partner-task-control:${"c".repeat(64)}`;
    const held = { ...f.tasks.list(f.partner.id)[0]!, control: "cancelling", pauseAt: f.now(), updatedAt: f.now() };
    f.store.setSetting("service", "partner.session-tasks", task.id, held);
    const revision = f.host.preparePartnerPauseQueue({ sessionId, operationId, wasQueuePaused: false });
    f.store.setSetting("service", "partner.session-tasks", task.id, { ...held, queuePauseRevision: revision!.toString() });
    if (condition === "unrelated abort") {
      f.store.cancelQueueItem({ queueItemId: f.store.findQueueItemByRunId(sessionId, task.runId!)!.id, traceId: "unrelated-cancel" });
    } else {
      await f.host.pausePartnerSession({ sessionId, operationId, assertCurrent: () => undefined, pauseGoal: async () => undefined, cancelQueued: true });
    }
    if (condition === "newer manual pause") f.store.setQueuePaused({ sessionId, paused: true, reason: "Manual hold", traceId: "manual-hold" });
    expect(f.store.getRun(task.runId!).descriptor.state).toBe("aborted");
    expect(f.store.findOperation(operationId)).toBeUndefined();
    await f.host.dispose();

    const adapter = new RecordedAdapter(profile);
    const cold = new SessionHost(f.store, f.artifacts, [adapter], {
      partnerSessionPaused: id => f.partnerStore.isPartnerSessionPaused(id) || f.tasks.isHeld(id)
    });
    const close = vi.spyOn(adapter, "closeSession");
    f.tasks = new PartnerSessionTaskManager(f.store, f.partners, cold, f.workspaces, f.managed, f.now);
    cleanups.push(async () => { await f.tasks.close(); await cold.dispose(); });
    await cold.initialize();
    await f.tasks.initialize();
    const checked = await f.tasks.check(f.parent, task.id);
    expect(close).not.toHaveBeenCalled();
    expect(adapter.inputs.filter(item => item.context.sessionId === sessionId)).toEqual([]);
    if (condition === "unrelated abort") {
      expect(checked).toMatchObject({ control: "cancelling", execution: task.execution });
      expect(f.store.getQueueControl(sessionId).paused).toBe(true);
      expect(f.store.findOperation(operationId)).toBeUndefined();
      expect(f.store.listQueueItems({ sessionId: f.parent })).toEqual([]);
    } else {
      expect(checked).toMatchObject({ control: "active", status: "cancelled", execution: task.execution, runId: task.runId });
      expect(f.store.getOperation(operationId)).toMatchObject({ status: "completed", response: { taskId: task.id, sessionId, execution: task.execution, status: "cancelled" } });
      expect(f.store.getOperation(`${operationId}:resume-queue`).body).toEqual({ sessionId, queuePauseRevision: revision!.toString() });
      expect(f.store.getQueueControl(sessionId).paused).toBe(condition === "newer manual pause");
      expect(f.store.listQueueItems({ sessionId: f.parent }).map(item => item.operationId)).toEqual([`${task.id}:result:${task.execution}`]);
    }
  });

  it("commits the tool's original cancellation and does not apply its replay to a later execution", async () => {
    const f = await fixture();
    const task = await f.tasks.start(f.parent, "task:cancel-execution", { instruction: "Original input" }, () => undefined);
    const sessionId = task.sessionId!;
    await vi.waitFor(() => expect(f.store.findQueueItemByRunId(sessionId, task.runId!)?.state).toBe("backend_accepted"));
    await f.tasks.message(f.parent, task.id, "cancel-pending-input", { mode: "queue", message: "Pending input" }, () => undefined);
    const effectIdentity = "b".repeat(64);
    const operationId = `partner-task-control:${effectIdentity}`;
    const tool = new PartnerSessionTaskTools(f.tasks);
    const stop = () => {
      const parent = f.store.getSession(f.parent).descriptor;
      return tool.callTool("stop_session_task", { task_id: task.id, mode: "cancel" }, undefined, {
        sessionId: parent.id, targetId: parent.targetId, generation: parent.binding.generation, providerGeneration: 1, effectIdentity
      });
    };
    const stopped = await stop();
    expect(stopped.isError).toBe(false);
    expect(JSON.parse(stopped.content[0]!.text)).toMatchObject({ status: "cancelled", control: "active", stop_confirmed: true });
    const receipt = f.store.getOperation(operationId);
    expect(receipt).toMatchObject({ status: "completed", response: { taskId: task.id, sessionId, execution: task.execution, status: "cancelled" } });
    expect(f.store.listQueueItems({ sessionId }).map(item => item.state)).toEqual(["cancelled", "cancelled"]);
    expect(f.store.getQueueControl(sessionId).paused).toBe(false);

    const next = await f.tasks.message(f.parent, task.id, "cancel-next-execution", { mode: "queue", message: "Start the next execution" }, () => undefined);
    expect(next.execution).toBe(task.execution + 1);
    expect((await stop()).isError).toBe(false);
    expect(f.store.getOperation(operationId)).toEqual(receipt);
    await vi.waitFor(() => expect(f.primary.inputs.filter(item => item.context.sessionId === sessionId).map(item => item.input.text))
      .toEqual(["Original input", "Start the next execution"]));
    expect(f.store.getRun(next.runId!).descriptor.state).not.toBe("aborted");
  });

  it("rolls back an interrupted task resume and accepts the original keyed message once after recovery", async () => {
    const f = await fixture();
    const task = await f.tasks.start(f.parent, "task:resume-rollback", { instruction: "Original task input" }, () => undefined);
    const parent = f.store.getSession(f.parent).descriptor;
    const context = { sessionId: parent.id, targetId: parent.targetId, generation: parent.binding.generation, providerGeneration: 1 };
    const request = { task_id: task.id, mode: "resume", message: "Continue with this exact input.", idempotency_key: "original-resume" };
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === task.sessionId)).toBe(true));
    const held = await f.tasks.stop(f.parent, task.id, "task:resume-rollback:hold", "pause", () => undefined);
    expect(held.control).toBe("paused");
    expect(f.store.getRun(task.runId!).descriptor.state).toBe("aborted");
    const originalEnqueue = f.host.enqueueServiceInput.bind(f.host);
    let operationId = "";
    let interruptedState: unknown;
    const enqueue = vi.spyOn(f.host, "enqueueServiceInput").mockImplementationOnce(input => {
      operationId = input.operationId.slice(0, -":resume-input".length);
      originalEnqueue(input);
      interruptedState = {
        inputState: f.store.findOperation(input.operationId)?.status,
        taskHeld: f.tasks.isHeld(task.sessionId!),
        queuePaused: f.store.getQueueControl(task.sessionId!).paused,
        deferDispatch: input.deferDispatch,
        nativeSends: f.primary.inputs.filter(item => item.context.sessionId === task.sessionId).length
      };
      throw new Error("Controlled interruption before the resume transaction commits.");
    });
    const call = (args = request) => new PartnerSessionTaskTools(f.tasks).callTool("message_session_task", args, undefined, context);
    try {
      await expect(call()).resolves.toMatchObject({ isError: true });
      expect(enqueue).toHaveBeenCalledOnce();
    } finally { enqueue.mockRestore(); }
    expect(interruptedState).toEqual({ inputState: "completed", taskHeld: false, queuePaused: false, deferDispatch: true, nativeSends: 1 });
    expect(f.store.findOperation(`${operationId}:resume-input`)).toBeUndefined();
    expect(f.store.findOperation(`${operationId}:resume-queue`)).toBeUndefined();
    expect(f.store.findOperation(`${operationId}:resume-task`)).toBeUndefined();
    expect(f.store.getQueueControl(task.sessionId!).paused).toBe(true);

    await f.tasks.close();
    f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now);
    await f.tasks.initialize();
    expect(f.tasks.list(f.partner.id)[0]).toMatchObject({ control: "paused", status: "waiting" });
    expect(f.store.listQueueItems({ sessionId: f.parent })).toHaveLength(0);
    const resumed = await call();
    expect(resumed.isError).toBe(false);
    const receipt = JSON.parse(resumed.content[0]!.text).message_receipt;
    expect(receipt?.queued_message_id).toEqual(expect.any(String));
    expect(f.store.getQueueItem(receipt.queued_message_id).body.text).toBe(request.message);
    expect(f.store.getQueueControl(task.sessionId!).paused).toBe(false);
    const replay = await call();
    expect(replay.isError).toBe(false);
    expect(JSON.parse(replay.content[0]!.text).message_receipt.queued_message_id).toBe(receipt.queued_message_id);
    await expect(call({ ...request, message: "Different input with the same key." })).resolves.toMatchObject({ isError: true });
    await vi.waitFor(() => expect(f.primary.inputs.filter(item => item.context.sessionId === task.sessionId).map(item => item.input.text))
      .toEqual(["Original task input", request.message]));
  });
  it("uses the owned queue boundary for edits and rejects consuming input and unavailable steer", async () => {
    const f = await fixture(), created = await f.tasks.start(f.parent, "task:queue", { instruction: "Do work" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.tasks.message(f.parent, created.id, "task:queued", { mode: "queue", message: "Pending" }, () => undefined);
    const own = f.tasks.view(await f.tasks.check(f.parent, created.id)).queue.find(item => item.state === "accepted")!;
    await f.tasks.message(f.parent, created.id, "task:edit", { mode: "edit", queuedMessageId: own.id, message: "Edited" }, () => undefined);
    expect(f.store.getQueueItem(own.id).body.text).toBe("Edited");
    await f.tasks.message(f.parent, created.id, "task:withdraw", { mode: "withdraw", queuedMessageId: own.id }, () => undefined);
    expect(f.store.getQueueItem(own.id).state).toBe("cancelled");
    await expect(f.tasks.message(f.parent, created.id, "task:edit-consumed", { mode: "edit", queuedMessageId: f.store.listQueueItems({ sessionId: created.sessionId! }).find(item => item.state !== "cancelled")!.id, message: "Unsafe" }, () => undefined)).rejects.toThrow("unconsumed");
    const foreign = f.host.enqueueServiceInput({ sessionId: created.sessionId!, operationId: "task:user-origin", prompt: { text: "User input", images: [], files: [], mentions: [], disposition: "prompt" }, source: "system" });
    await expect(f.tasks.message(f.parent, created.id, "task:edit-foreign", { mode: "withdraw", queuedMessageId: foreign.value.queueItemId }, () => undefined)).rejects.toThrow("own unconsumed");
    await f.tasks.stop(f.parent, created.id, "task:cancel", "cancel", () => undefined);
    const before = f.store.listQueueItems({ sessionId: created.sessionId! }).length;
    await expect(f.tasks.message(f.parent, created.id, "task:steer-idle", { mode: "steer", message: "Urgent" }, () => undefined)).rejects.toThrow("no queued fallback");
    expect(f.store.listQueueItems({ sessionId: created.sessionId! })).toHaveLength(before);
  });
  it("observes unknown dispatch after recovery without creating or resending anything", async () => {
    const f = await fixture(); const original = f.primary.send.bind(f.primary);
    vi.spyOn(f.primary, "send").mockImplementation(async (input, context) => { f.primary.injectFault(context.sessionId, "dispatch_unknown"); return original(input, context); });
    const created = await f.tasks.start(f.parent, "task:unknown", { instruction: "One attempt only" }, () => undefined);
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("unknown"));
    await f.tasks.close(); f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now); await f.tasks.initialize();
    await f.tasks.check(f.parent, created.id); await f.tasks.start(f.parent, created.id, { instruction: "One attempt only" }, () => undefined);
    expect(f.primary.send).toHaveBeenCalledOnce(); expect(f.store.listSessions()).toHaveLength(2); expect(f.store.listQueueItems({ sessionId: created.sessionId! })).toHaveLength(1);
  });
  it("keeps the original timeout budget when reopening an ended task and times out only that execution", async () => {
    const f = await fixture(), created = await f.tasks.start(f.parent, "task:deadline", { instruction: "Bounded task", timeoutMs: 1000 }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1)); f.advance(1001);
    const ended = await f.tasks.check(f.parent, created.id); expect(ended.status).toBe("timed-out"); expect(ended.control).toBe("active");
    await f.tasks.message(f.parent, created.id, "task:new-execution", { mode: "queue", message: "Continue completed work" }, () => undefined);
    const reopened = f.tasks.list(f.partner.id)[0]!; expect(reopened.deadlineAt).toBe(f.now() + 1000); expect(reopened.timeoutMs).toBe(1000); expect(reopened.sessionId).toBe(created.sessionId);
  });
  it("leaves a successful independent task on its current model", async () => {
    const f = await fixture();
    await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities,
      modelChain: [...f.partner.capabilities.modelChain, { ...f.partner.capabilities.modelChain[0]!, modelId: "backup" }] } });
    const task = await f.tasks.start(f.parent, "task:successful-route", { instruction: "Finish once" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.primary.complete(task.sessionId!, "Done");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("completed"));
    expect(f.tasks.inspectRoute(f.parent, task.id).next).toBeUndefined();
  });
  it("advances only a frozen configured route after failure and explicit selection has no backup", async () => {
    const f = await fixture(), current = await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities,
      modelChain: [...f.partner.capabilities.modelChain, { ...f.partner.capabilities.modelChain[0]!, modelId: "backup" }] } });
    const created = await f.tasks.start(f.parent, "task:routes", { instruction: "Work" }, () => undefined); await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.primary.fail(created.sessionId!, "Work stopped at the account limit."); await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("failed"));
    const inspected = f.tasks.inspectRoute(f.parent, created.id); expect(inspected.next?.modelId).toBe("backup");
    await expect(f.tasks.advanceRoute(f.parent, created.id, inspected.generation, "0".repeat(64), () => undefined)).rejects.toThrow("changed");
    await f.tasks.advanceRoute(f.parent, created.id, inspected.generation, inspected.selection_token!, () => undefined);
    expect(f.host.getSessionRuntimeControl(created.sessionId!).effective?.modelId).toBe("backup");
    await f.partners.updatePartner(f.partner.id, current.revision, { taskModelOverride: f.route });
    const explicit = await f.tasks.start(f.parent, "task:explicit", { instruction: "Selected" }, () => undefined); await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(1));
    await f.secondary.complete(explicit.sessionId!, "Done"); await vi.waitFor(() => expect(f.tasks.list(f.partner.id).find(task => task.id === explicit.id)!.status).toBe("completed"));
    expect(f.tasks.inspectRoute(f.parent, explicit.id).next).toBeUndefined();
  });
  it("keeps independent task controls on the adopted Backend through recovery and timeout", async () => {
    const f = await fixture();
    const backup = { ...f.route, modelId: "backup" };
    await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities,
      modelChain: [...f.partner.capabilities.modelChain, f.route, backup] } });
    const task = await f.tasks.start(f.parent, "task:mixed", { instruction: "Start here", workingDir: f.project, timeoutMs: 10_000 }, () => undefined);
    const sessionId = task.sessionId!;
    const currentTask = () => f.tasks.list(f.partner.id).find(candidate => candidate.id === task.id)!;
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    const original = f.store.getSession(sessionId).descriptor;
    expect(f.tasks.fallback({ sessionId: original.id, current: f.host.getSessionRuntimeControl(original.id).effective!,
      visitedRoutes: [], currentHop: 0 })).toEqual({ owned: true, candidate: f.route });
    await f.primary.fail(sessionId, "Initial work done.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("failed"));
    const route = f.tasks.inspectRoute(f.parent, task.id);
    expect(route.next?.backendId).toBe(f.secondary.id);
    await f.tasks.advanceRoute(f.parent, task.id, route.generation, route.selection_token!, () => undefined);
    expect(f.host.getSessionRuntimeControl(sessionId).pending?.profile.backendId).toBe(f.secondary.id);
    await f.tasks.message(f.parent, task.id, "task:mixed-next", { mode: "queue", message: "Continue there" }, () => undefined);
    await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(1));
    expect(f.store.getSession(sessionId).descriptor).toMatchObject({ id: original.id, targetId: original.targetId,
      backendId: f.secondary.id, permissionMode: original.permissionMode });
    expect(f.secondary.inputs[0]!.input.text).toContain("Initial work done.");
    expect(f.store.getTarget(original.targetId).descriptor.backendId).toBe(f.primary.id);

    const active = f.secondary.inputs[0]!.context;
    const pending = active.requestInteraction({ id: "handoff-permission", kind: "permission", title: "Continue work",
      toolName: "command", summary: "Run the next check", risk: "low", choices: ["allow_once", "deny_once"] });
    await vi.waitFor(() => expect(currentTask().status).toBe("waiting"));
    const interaction = f.store.listInteractions({ sessionId, status: "open" })[0]!;
    const parent = f.store.getSession(f.parent).descriptor;
    const tools = new PartnerSessionTaskTools(f.tasks);
    const caller = { sessionId: parent.id, targetId: parent.targetId, generation: parent.binding.generation, providerGeneration: 1, effectIdentity: "b".repeat(64) };
    const answer = (generation: number) => tools.callTool("message_session_task", { task_id: task.id,
      interaction_id: interaction.id, interaction_generation: generation, decision: "allow_once" }, undefined, caller);
    expect(interaction.generation).toBeGreaterThan(original.binding.generation);
    expect((await answer(original.binding.generation)).isError).toBe(true);
    const answered = await answer(interaction.generation);
    expect(answered.isError, answered.content[0]!.text).toBe(false);
    await expect(pending).resolves.toMatchObject({ kind: "selected", value: "allow_once" });
    expect(currentTask().status).toBe("running");

    expect(interaction.runId).toBeDefined();
    const stopRun = vi.spyOn(f.host, "abort");
    const abort = vi.spyOn(f.secondary, "abort");
    const stopped = await tools.callTool("stop_session_task", { task_id: task.id, mode: "request-stop" }, undefined,
      { ...caller, effectIdentity: "d".repeat(64) });
    expect(stopped.isError, stopped.content[0]!.text).toBe(false);
    expect(stopRun).toHaveBeenCalledWith(sessionId, interaction.runId, expect.any(Function));
    expect(abort).toHaveBeenCalledWith(expect.objectContaining({ sessionId, generation: interaction.generation,
      assertRunControlCurrent: expect.any(Function) }));
    await vi.waitFor(() => expect(currentTask().status).toBe("cancelled"));

    await f.tasks.close();
    f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now);
    await f.tasks.initialize();
    expect(f.tasks.inspectRoute(f.parent, task.id).current).toMatchObject(f.route);
    await f.tasks.message(f.parent, task.id, "task:mixed-after-restart", { mode: "queue", message: "Continue after restart" }, () => undefined);
    await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(2));
    await f.secondary.complete(sessionId, "Work completed on the adopted route.");
    await vi.waitFor(() => expect(currentTask()).toMatchObject({ status: "completed", result: "Work completed on the adopted route." }));
    await f.tasks.message(f.parent, task.id, "task:mixed-more", { mode: "queue", message: "Check one more file" }, () => undefined);
    await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(3));
    await f.secondary.fail(sessionId, "The second route also ran out of quota.");
    await vi.waitFor(() => expect(currentTask().status).toBe("failed"));
    await vi.waitFor(() => f.host.assertSessionLifecycleIdle(sessionId));
    const next = f.tasks.inspectRoute(f.parent, task.id);
    expect(next.next).toEqual(backup);
    await f.tasks.advanceRoute(f.parent, task.id, next.generation, next.selection_token!, () => undefined);
    expect(f.host.getSessionRuntimeControl(sessionId).effective).toMatchObject(backup);

    await f.tasks.message(f.parent, task.id, "task:mixed-deadline", { mode: "queue", message: "Check the final result" }, () => undefined);
    await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(4));
    f.advance(10_001);
    expect(await f.tasks.check(f.parent, task.id)).toMatchObject({ sessionId, status: "timed-out", timeoutMs: 10_000 });
    const target = f.store.getTarget(original.targetId);
    f.store.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
    await expect(f.tasks.message(f.parent, task.id, "task:mixed-retired", { mode: "queue", message: "More work" }, () => undefined))
      .rejects.toMatchObject({ code: "TASK_CHANGED" });
    expect(f.store.findOperation("task:mixed-retired")).toBeUndefined();
    expect(f.store.listSessions()).toHaveLength(2);
  });
  it("rechecks the original group authority inside route selection before staging a handoff", async () => {
    const f = await fixture();
    await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities,
      modelChain: [...f.partner.capabilities.modelChain, f.route] } });
    const group = await groupFixture(f);
    const task = await f.tasks.start(group.sessionId, "group-route-task", { instruction: "Work in the group project", workingDir: f.project }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.primary.fail(task.sessionId!, "The first route reached its limit.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]?.status).toBe("failed"));
    const selected = f.tasks.inspectRoute(group.sessionId, task.id);
    expect(selected.next).toEqual(f.route);
    const setRuntime = f.host.setSessionRuntimeControl.bind(f.host);
    vi.spyOn(f.host, "setSessionRuntimeControl").mockImplementationOnce(async input => {
      group.endExecution();
      return setRuntime(input);
    });
    const caller = f.tasks.caller(group.sessionId);
    await expect(f.tasks.advanceRoute(group.sessionId, task.id, selected.generation, selected.selection_token!, caller.assertCurrent))
      .rejects.toThrow("owner execution ended");
    expect(f.host.getSessionRuntimeControl(task.sessionId!).pending).toBeUndefined();
    expect(f.store.getSession(task.sessionId!).descriptor.backendId).toBe(f.primary.id);
    expect(f.secondary.inputs).toEqual([]);
  });
  it("rechecks context headroom before adopting a suggestion and leaves owner-selected routes outside the chain alone", async () => {
    const f = await fixture();
    await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities,
      modelChain: [...f.partner.capabilities.modelChain, { ...f.partner.capabilities.modelChain[0]!, modelId: "backup" }] } });
    const task = await f.tasks.start(f.parent, "task:headroom", { instruction: "Work" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    await f.primary.fail(task.sessionId!, "Partial work is retained.");
    await vi.waitFor(() => expect(f.tasks.list(f.partner.id)[0]!.status).toBe("failed"));
    const descriptor = f.store.getBackend(f.primary.id).descriptor;
    f.store.upsertBackend({ ...descriptor, models: descriptor.models.map(model => ({ ...model,
      contextWindow: model.modelId === "text" ? 1_000_000 : 272_000 })) });
    const usage = (contextTokens: number) => f.store.setSetting("session", task.sessionId!, SESSION_RUNTIME_STATE_SETTING_KEY,
      { updatedAt: f.now(), usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        cost: 0, contextTokens, contextWindow: 1_000_000 } });
    usage(40_000);
    const inspected = f.tasks.inspectRoute(f.parent, task.id);
    expect(inspected.next?.modelId).toBe("backup");
    usage(220_000);
    expect(f.tasks.inspectRoute(f.parent, task.id).next).toBeUndefined();
    await expect(f.tasks.advanceRoute(f.parent, task.id, inspected.generation, inspected.selection_token!, () => undefined)).rejects.toThrow("changed");
    await f.host.setSessionRuntimeControl({ sessionId: task.sessionId!, expectedGeneration: inspected.generation,
      patch: { backendId: f.secondary.id, providerId: "test", modelId: "text", fastMode: false } });
    expect(f.tasks.inspectRoute(f.parent, task.id).next).toBeUndefined();
  });
  it("binds tools to the actual canonical Caller and accepts only discovered explicit routes", async () => {
    const f = await fixture(), tools = new PartnerSessionTaskTools(f.tasks), descriptor = f.store.getSession(f.parent).descriptor;
    const messageTool = tools.tools.find(tool => tool.name === "message_session_task")!;
    expect(projectPiInputSchema(messageTool.inputSchema, messageTool.name).fields).toContainEqual(expect.objectContaining({
      fieldPath: "answers[].value.value", type: "unknown"
    }));
    const context = { sessionId: f.parent, targetId: descriptor.targetId, generation: descriptor.binding.generation, providerGeneration: 1, effectIdentity: "a".repeat(64) };
    const directory = JSON.parse((await tools.callTool("get_session_task_models", {}, undefined, context)).content[0]!.text!);
    const route = directory.available.find((entry: { backendId: string; efforts: string[] }) => entry.backendId === f.secondary.id && entry.efforts.includes("high"));
    const reply = await tools.callTool("start_session_task", { instruction: "Independent", model_selection: { id: route.id, effort: "high" } }, undefined, context);
    expect(reply.isError, reply.content[0]!.text).toBe(false); const task = JSON.parse(reply.content[0]!.text!);
    expect(f.store.getSession(task.session_id).descriptor).toMatchObject({ backendId: f.secondary.id, effort: "high" });
    expect((await tools.callTool("check_session_task", { task_id: task.task_id }, undefined, { ...context, generation: context.generation + 1 })).isError).toBe(true);
    expect((await tools.callTool("start_session_task", { instruction: "Unavailable", model_selection: { id: "guessed-route" } }, undefined, { ...context, effectIdentity: "b".repeat(64) })).isError).toBe(true);
    expect((await tools.callTool("start_session_task", { instruction: "Invalid", model_selection: { id: route.id, harness: "guess" } }, undefined, context)).isError).toBe(true);
    expect(f.store.listSessions()).toHaveLength(2);
  });
  it("fails an unavailable isolated-worktree preparation before dispatch without shared-directory fallback", async () => {
    const f = await fixture(), created = await f.tasks.start(f.parent, "task:worktree", { instruction: "Isolated work", workingDir: f.project, useWorktree: true }, () => undefined);
    expect(created.status).toBe("failed"); expect(f.primary.inputs).toEqual([]); expect(f.store.listQueueItems()).toEqual([]);
    expect(f.tasks.list(f.partner.id)[0]!.useWorktree).toBe(true);
  });
  it("returns an exact open permission to the requester and accepts only its current decision", async () => {
    const f = await fixture(), task = await f.tasks.start(f.parent, "task:decision", { instruction: "Work with permission" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs).toHaveLength(1));
    const context = f.primary.inputs[0]!.context;
    const pending = context.requestInteraction({ id: "task-permission", kind: "permission", title: "Execute command", toolName: "command", summary: "Run the required command", risk: "low", choices: ["allow_once", "deny_once"] });
    await vi.waitFor(() => expect(f.store.listQueueItems({ sessionId: f.parent })).toHaveLength(1));
    await vi.waitFor(() => expect(f.primary.inputs.some(item => item.context.sessionId === f.parent)).toBe(true));
    expect(f.store.listQueueItems({ sessionId: f.parent })[0]!.body.text).toContain("task-permission");
    const interaction = f.store.listInteractions({ sessionId: task.sessionId!, status: "open" })[0]!;
    const paused = await f.tasks.stop(f.parent, task.id, "task:pause-decision", "pause", () => undefined);
    expect(paused.control).toBe("paused"); expect(f.store.getInteraction(interaction.id).status).toBe("open");
    expect(f.tasks.view(paused).stop_confirmed).toBe(false);
    expect(() => f.host.resolveInteraction(interaction.id, interaction.generation, { kind: "permission", decision: "allow_once" }, "human-paused-answer")).toThrow("Resume");
    await f.tasks.message(f.parent, task.id, "task:resume-decision", { mode: "resume" }, () => undefined);
    const tools = new PartnerSessionTaskTools(f.tasks), parent = f.store.getSession(f.parent).descriptor;
    const caller = { sessionId: f.parent, targetId: parent.targetId, generation: parent.binding.generation, providerGeneration: 1, effectIdentity: "c".repeat(64) };
    expect((await tools.callTool("message_session_task", { task_id: task.id, interaction_id: interaction.id, interaction_generation: interaction.generation + 1, decision: "allow_once" }, undefined, caller)).isError).toBe(true);
    const answered = await tools.callTool("message_session_task", { task_id: task.id, interaction_id: interaction.id, interaction_generation: interaction.generation, decision: "allow_once" }, undefined, caller);
    expect(answered.isError, answered.content[0]!.text).toBe(false);
    expect(await pending).toMatchObject({ kind: "selected", value: "allow_once" });
    expect(f.store.listQueueItems({ sessionId: f.parent })).toHaveLength(1);
  });
  it("includes cross-Backend independent work in Partner pause and deletion ownership", async () => {
    const f = await fixture(), selected = await f.partners.updatePartner(f.partner.id, f.partner.revision, { taskModelOverride: f.route });
    const task = await f.tasks.start(f.parent, "task:lifecycle", { instruction: "Independent work" }, () => undefined);
    await vi.waitFor(() => expect(f.secondary.inputs).toHaveLength(1));
    await f.tasks.message(f.parent, task.id, "task:lifecycle-pending", { mode: "queue", message: "Pending input" }, () => undefined);
    const paused = await f.partners.setLifecycle(f.partner.id, selected.revision, "paused");
    expect(f.store.countQueueItems({ sessionId: task.sessionId!, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"] })).toBe(0);
    expect(f.tasks.isHeld(task.sessionId!)).toBe(true);
    const deletion = await f.partners.deletePartner({ requestId: "delete-own-tasks", partnerId: f.partner.id, expectedRevision: paused.revision, keepLocalProject: false, confirmName: paused.displayName });
    expect(deletion.phase).toBe("completed"); expect(f.store.getSession(task.sessionId!).descriptor.archived).toBe(true);
    expect(f.tasks.list(f.partner.id)).toEqual([]);
  });
  it.each(["canonical", "topic", "retired topic"] as const)("authenticates HTTP controls for an independent task from a %s Session", async origin => {
    const f = await fixture(30_000, undefined, origin === "canonical" ? undefined : "pi");
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Task observer");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Task observer" });
    let parentId = f.parent;
    if (origin !== "canonical") {
      const parent = f.store.getSession(f.parent).descriptor;
      const event = f.store.appendEvent({ backendId: parent.backendId, targetId: parent.targetId, sessionId: parent.id,
        generation: parent.binding.generation, traceId: "task-topic-root", payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Project summary" }] } });
      const root = f.store.findVisibleSessionMessageOrigin({ sessionId: parent.id, eventId: event.id })!;
      const topic = await f.partners.ensureTopic({ operationId: "task-topic", connection: paired.connection, partnerId: f.partner.id,
        expectedRevision: f.partner.revision, root: { sessionId: parent.id, generation: parent.binding.generation, eventId: root.eventId, messageId: root.messageId },
        assertCurrent() {} });
      parentId = topic.link.sessionId;
    }
    const task = await f.tasks.start(parentId, "task:http", { instruction: "Visible task" }, () => undefined);
    await vi.waitFor(() => expect(f.primary.inputs.filter(input => input.context.sessionId === task.sessionId)).toHaveLength(1));
    const server = await createPublicServer({ config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false, corsOrigins: [], webDirectory: join(f.root, "no-web"), dataDirectory: f.managed },
      store: f.store, connections, artifacts: {}, blobTransfers: {}, artifactRepository: {}, workspaces: f.workspaces, workspaceChanges: {}, scheduler: {}, adapters: [f.primary, f.secondary], browserActivity: [],
      sessionHost: f.host, partners: f.partners, partnerSessionTasks: f.tasks } as unknown as OrchestratorApplication); server.log.level = "silent";
    try {
      const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      const transport = createConnectTransport({ baseUrl, httpVersion: "1.1", interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
      const client = createClient(contract.PartnerService, transport), listed = await client.listPartnerSessions({ partnerId: f.partner.id });
      expect(listed.tasks).toMatchObject([{ id: task.id, sessionId: task.sessionId, status: contract.PartnerSessionTaskStatus.RUNNING }]);
      const paused = await client.controlPartnerSessionTask({ requestId: "human-pause", partnerId: f.partner.id, taskId: task.id, expectedPartnerRevision: { value: f.partner.revision }, expectedTaskRevision: listed.tasks[0]!.revision, action: contract.PartnerSessionTaskAction.PAUSE });
      expect(paused.task?.control).toBe(contract.PartnerSessionTaskControl.PAUSED); expect(f.store.getQueueControl(task.sessionId!).paused).toBe(true);
      await expect(client.controlPartnerSessionTask({ requestId: "stale-control", partnerId: f.partner.id, taskId: task.id, expectedPartnerRevision: { value: f.partner.revision }, expectedTaskRevision: listed.tasks[0]!.revision, action: contract.PartnerSessionTaskAction.RESUME })).rejects.toMatchObject({ code: Code.Aborted });
      const resumed = await client.controlPartnerSessionTask({ requestId: "human-resume", partnerId: f.partner.id, taskId: task.id,
        expectedPartnerRevision: { value: f.partner.revision }, expectedTaskRevision: paused.task!.revision, action: contract.PartnerSessionTaskAction.RESUME });
      expect(resumed.task?.control).toBe(contract.PartnerSessionTaskControl.ACTIVE);
      await vi.waitFor(() => {
        expect(f.primary.inputs.filter(input => input.context.sessionId === task.sessionId)).toHaveLength(2);
        expect(f.tasks.list(f.partner.id).find(row => row.id === task.id)?.status).toBe("running");
      });
      if (origin === "retired topic") {
        const operationId = "archive-original-topic";
        f.store.prepareSessionLifecycleCleanup({ operationId, sessionId: parentId, disposition: "archive" });
        const pending = await client.listPartnerSessions({ partnerId: f.partner.id });
        await expect(client.controlPartnerSessionTask({ requestId: "pending-topic-cancel", partnerId: f.partner.id, taskId: task.id,
          expectedPartnerRevision: { value: f.partner.revision }, expectedTaskRevision: pending.tasks.find(row => row.id === task.id)!.revision,
          action: contract.PartnerSessionTaskAction.CANCEL })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect(f.store.findOperation("partner-task-client:pending-topic-cancel")).toBeUndefined();
        await f.host.prepareSessionLifecycleClose(parentId, "archive");
        await f.host.closeIfActive(parentId);
        f.store.advanceSessionLifecycleCleanup({ operationId, phase: "close" });
        f.store.finalizeSessionLifecycleCleanup({ operationId });
        expect(f.store.getSession(parentId).descriptor.archived).toBe(true);
      }
      const running = await client.listPartnerSessions({ partnerId: f.partner.id });
      const currentTask = { partnerId: f.partner.id, taskId: task.id, expectedPartnerRevision: { value: f.partner.revision },
        expectedTaskRevision: running.tasks.find(row => row.id === task.id)!.revision };
      if (origin === "retired topic") {
        await expect(client.controlPartnerSessionTask({ ...currentTask, requestId: "retired-topic-pause", action: contract.PartnerSessionTaskAction.PAUSE }))
          .rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(client.controlPartnerSessionTask({ ...currentTask, requestId: "retired-topic-resume", action: contract.PartnerSessionTaskAction.RESUME }))
          .rejects.toMatchObject({ code: Code.FailedPrecondition });
        expect(() => f.tasks.stop(f.parent, task.id, "canonical-tool-cancel", "cancel", () => undefined)).toThrow("authorized conversation");
      }
      const cancelled = await client.controlPartnerSessionTask({ ...currentTask, requestId: "human-cancel", action: contract.PartnerSessionTaskAction.CANCEL });
      expect(cancelled.task?.status).toBe(contract.PartnerSessionTaskStatus.CANCELLED);
      const unauthenticated = createClient(contract.PartnerService, createConnectTransport({ baseUrl, httpVersion: "1.1" }));
      await expect(unauthenticated.listPartnerSessions({ partnerId: f.partner.id })).rejects.toMatchObject({ code: Code.Unauthenticated });
      if (origin === "retired topic") {
        const execution = f.tasks.list(f.partner.id).find(row => row.id === task.id)!.execution;
        expect(f.store.findOperation(`${task.id}:result:${execution}`)).toBeUndefined();
        expect(f.primary.inputs.filter(input => input.context.sessionId === f.parent)).toHaveLength(0);
        expect(f.store.getOperation("partner-task-client:human-cancel")).toMatchObject({ status: "completed", response: { taskId: task.id, sessionId: task.sessionId } });
      }
    } finally { await server.close(); }
  });
  it("hands off a canonical Partner after a generated authenticated HTTP profile change and publishes the durable boundary", async () => {
    const f = await fixture(0);
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Runtime observer");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Runtime observer" });
    const server = await createPublicServer({ config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false, corsOrigins: [], webDirectory: join(f.root, "no-web"), dataDirectory: f.managed },
      store: f.store, connections, artifacts: {}, blobTransfers: {}, artifactRepository: {}, workspaces: f.workspaces, workspaceChanges: {}, scheduler: {}, adapters: [f.primary, f.secondary], browserActivity: [],
      sessionHost: f.host, partners: f.partners, partnerSessionTasks: f.tasks } as unknown as OrchestratorApplication); server.log.level = "silent";
    try {
      const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      const transport = createConnectTransport({ baseUrl, httpVersion: "1.1", interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
      const client = createClient(contract.PartnerService, transport);
      const changed = await client.updatePartner({ partnerId: f.partner.id, expectedRevision: { value: f.partner.revision },
        patch: { description: "Profile configured through authenticated HTTP", modelChain: { routes: [f.route, ...f.partner.capabilities.modelChain].map(route => ({ ...route, ...contract.encodeModelSpeed(route.fastMode) })) }, permissionMode: contract.PermissionMode.ASK, planMode: false } });
      expect(changed.partner?.canonicalSessionId).toBe(f.parent);
      expect(changed.partner?.description).toBe("Profile configured through authenticated HTTP");
      expect(f.store.getSession(f.parent).descriptor.backendId).toBe(f.primary.id);
      const sent = f.host.enqueueServiceInput({ operationId: "http-handoff-send", sessionId: f.parent, source: "system",
        prompt: { text: "Continue through the public profile", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
      await vi.waitFor(() => expect(f.store.getRun(sent.runId).descriptor.state).toBe("completed"));
      expect((await client.getPartner({ partnerId: f.partner.id })).partner?.capabilities?.modelChain[0]?.backendId).toBe(f.secondary.id);
      expect((await client.getPartner({ partnerId: f.partner.id })).partner?.description).toBe("Profile configured through authenticated HTTP");
      expect(f.store.getSession(f.parent).descriptor.backendId).toBe(f.secondary.id);
      expect(f.store.listEvents({ sessionId: f.parent }).some(event => event.payload.type === "runtime_handoff")).toBe(true);
      expect(f.store.getQueueItem(sent.queueItemId).body.text).toBe("Continue through the public profile");
    } finally { await server.close(); }
  });
  it("reviews only the Partner default model and restores the current application choice without changing individual grants or the picker", async () => {
    let defaults: AppDefaultModelCoordinator | undefined;
    const f = await fixture(0, () => {
      const current = defaults?.current();
      if (!current) return;
      return { backendId: current.backendId, providerId: current.providerId, modelId: current.modelId,
        ...(current.effort && { effort: current.effort }), fastMode: current.fastMode };
    });
    defaults = new AppDefaultModelCoordinator(f.store, () => f.host.appDefaultModelChoices(), async () => {}, f.now);
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Original owner");
    const { connection } = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Original owner" });
    const owner = "partner-model-picker";
    const watch = () => defaults!.watch(connection.id, owner, () => {}, () => {});
    let close = watch();
    const choices = defaults.read().available;
    const primary = choices.find(row => row.backendId === f.primary.id && row.modelId === "text")!;
    const secondary = choices.find(row => row.backendId === f.secondary.id && row.modelId === "text")!;
    const sync = (hidden: string[] = []) => defaults!.sync(connection.id, owner, primary, hidden, []);
    sync();
    const following = await f.partners.createPartner({ requestId: "review-following", expectedDirectoryRevision: f.partnerStore.directoryState().revision,
      displayName: "Following model", avatar: "mint-crane", identitySource: "Keep permissions", templateId: "general",
      capabilities: f.partners.directory().state.defaultCapabilities!, usesDirectoryDefaults: true });
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const group = "authors", groupId = JSON.stringify(["group", group]);
    let generation = 1;
    const target: HelperPartnerModels = { defaults, partners: f.partners, providerGeneration: 1,
      groups: { config: { revision: 1n, groups: [], autoReservePercent: {} }, localFallbackReader: () => id => id === group ? [f.route] : undefined,
        captureCardSelection: () => {
          const current = generation;
          return () => { if (generation !== current) throw new Error("Source changed"); };
        } },
      localModels: () => ({
        captureDirect: () => () => {},
        choices: [{ name: "Authors", source: "group", select: { model_group: group } },
          ...choices.map(value => ({ name: value.modelId, source: "local", select: { agent_kind: value.backendId,
            provider_id: value.providerId, model: value.modelId, provider_device_id: "local" } }))]
      }) };
    const service = new SessionHelperSettings({ store: f.store, partnerModels: () => target, locale: () => "en",
      archive: () => undefined, governance: new RuntimeGovernanceSettingsRepository({ store: f.store, now: f.now }),
      approve, applyPriority: async () => {} });
    const section = "teammate-default-model";
    const call = (name: string, args: Record<string, unknown>, index = 0) => service.call(name, args, {
      sessionId: f.parent, targetId: f.partner.homeTargetId, generation: 1, inputQueueItem: { id: "queue", runId: "run", attemptId: "attempt" },
      requestIdentity: index.toString(16).padStart(64, "0"), effectIdentity: index.toString(16).padStart(64, "a")
    }, { connection, canUpdate: true, assertCurrent: () => {} });
    const request = () => ({ section, expectedRevision: readPartnerModel(target).revision });
    const update = (id = secondary.id) => ({ ...request(), patch: { modelChain: [{ id }] } });
    expect(await call("get_app_settings", { section })).toMatchObject({ followsAppDefault: true, followers: 1,
      value: { modelChain: [{ id: primary.id }] }, options: expect.arrayContaining([expect.objectContaining({ id: groupId })]) });
    for (const patch of [{ modelChain: [{ id: secondary.id }, { id: primary.id }] }, { modelChain: [{ id: secondary.id, effort: "invalid" }] },
      { modelChain: [{ id: secondary.id }], permissionMode: "bypassPermissions" }, { modelChain: [{ id: groupId, effort: "low" }] }]) {
      await expect(call("update_app_settings", { ...request(), patch })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    expect(approve).not.toHaveBeenCalled();
    approve.mockImplementationOnce(async () => { sync([secondary.id]); sync(); return true; });
    await expect(call("update_app_settings", update(), 1)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    approve.mockImplementationOnce(async () => { close(); close = watch(); sync(); return true; });
    await expect(call("update_app_settings", update(), 2)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    approve.mockImplementationOnce(async () => { generation++; return true; });
    await expect(call("update_app_settings", update(groupId), 3)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(f.partnerStore.getPartner(following.id)).toEqual(following);
    const change = update();
    for (const replayed of [false, true]) {
      expect(await call("update_app_settings", change, 4)).toMatchObject({ replayed, followsAppDefault: false,
        value: { modelChain: [{ id: secondary.id }] }, ...(!replayed && { liveProjection: "applied" }) });
    }
    expect(approve).toHaveBeenCalledTimes(4);
    expect(f.host.getSessionRuntimeControl(following.canonicalSessionId!).pending?.profile.backendId).toBe(f.secondary.id);
    expect(await call("update_app_settings", update(groupId), 5)).toMatchObject({ followsAppDefault: false,
      value: { modelChain: [{ id: groupId }] } });
    expect(f.partnerStore.getPartner(following.id).capabilities.modelChain[0]?.taskModelGroupId).toBe(group);
    expect(await call("reset_app_settings", request(), 6)).toMatchObject({ followsAppDefault: true, value: { modelChain: [{ id: primary.id }] } });
    expect(defaults.current()).toEqual(primary);
    expect(f.partnerStore.getPartner(following.id).capabilities).toEqual(following.capabilities);
    expect(f.partnerStore.getPartner(f.partner.id)).toEqual(f.partner);
    expect(f.partnerStore.directoryState().defaultCapabilities).toBeUndefined();
    defaults.sync(connection.id, owner, secondary, [], []);
    await f.partners.followAppDefaultModel();
    expect(f.partnerStore.getPartner(following.id).capabilities.modelChain[0]?.backendId).toBe(secondary.backendId);
    expect(f.partnerStore.getPartner(f.partner.id)).toEqual(f.partner);
    close();
  });

  it("confirms UI-owned defaults through authenticated HTTP and follows only uncustomized Partner models", async () => {
    let defaults: AppDefaultModelCoordinator | undefined;
    const f = await fixture(0, () => { const route = defaults?.current(); if (!route) return undefined; const { effort, ...base } = route; return { ...base, ...(effort ? { effort } : {}) }; });
    defaults = new AppDefaultModelCoordinator(f.store, () => f.host.appDefaultModelChoices(), () => f.partners.followAppDefaultModel(), f.now);
    const connections = new ConnectionManager(f.store), challenge = connections.issuePairing("Default picker");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Default picker" });
    const server = await createPublicServer({ config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false, corsOrigins: [], webDirectory: join(f.root, "no-web"), dataDirectory: f.managed },
      store: f.store, connections, artifacts: {}, blobTransfers: {}, artifactRepository: {}, workspaces: f.workspaces, workspaceChanges: {}, scheduler: {}, adapters: [f.primary, f.secondary], browserActivity: [],
      sessionHost: f.host, partners: f.partners, partnerSessionTasks: f.tasks, appDefaultModels: defaults } as unknown as OrchestratorApplication); server.log.level = "silent";
    const abort = new AbortController();
    try {
      const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      const transport = createConnectTransport({ baseUrl, httpVersion: "1.1", interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
      const ui = createClient(contract.AppDefaultModelService, transport), owner = "current-default-picker";
      const watch = ui.watchAppDefaultModel({ uiOwnerId: owner }, { signal: abort.signal })[Symbol.asyncIterator]();
      expect((await watch.next()).value?.ready).toBe(true);
      const primary = defaults.read().available.find(item => item.backendId === f.primary.id && item.modelId === "text")!;
      const secondary = defaults.read().available.find(item => item.backendId === f.secondary.id && item.modelId === "text")!;
      const primaryWire = create(contract.AppDefaultModelRouteSchema, { ...primary, ...contract.encodeModelSpeed(primary.fastMode) });
      expect(primary).toBeDefined(); expect(secondary).toBeDefined();
      expect((await ui.syncAppDefaultModel({ uiOwnerId: owner, current: primaryWire })).accepted).toBe(true);
      const capabilities = f.partners.directory().state.defaultCapabilities!;
      const following = await f.partners.createPartner({ requestId: "following-create", expectedDirectoryRevision: f.partnerStore.directoryState().revision,
        displayName: "Following default", avatar: "mint-crane", identitySource: "Keep the configured modes.", templateId: "general", capabilities, usesDirectoryDefaults: true });
      const selected = defaults.select({ sessionId: f.parent, id: secondary.id, assertCaller: () => undefined });
      const requested = (await watch.next()).value!.requestId;
      expect(f.store.listEvents({ sessionId: f.parent }).at(-1)?.payload).toMatchObject({ type: "app_default_model_requested", requestId: requested });
      const claim = await ui.claimAppDefaultModel({ uiOwnerId: owner, requestId: requested });
      expect(claim.remainingMs).toBeGreaterThan(0); expect(claim.expected?.backendId).toBe(f.primary.id);
      await expect(ui.claimAppDefaultModel({ uiOwnerId: owner, requestId: requested })).rejects.toThrow();
      await ui.syncAppDefaultModel({ uiOwnerId: owner, current: claim.requested, confirmedRequestId: requested });
      expect((await selected).current.backendId).toBe(f.secondary.id);
      expect(f.partnerStore.directoryState().defaultCapabilities).toBeUndefined();
      expect(f.partners.getPartner(following.id)).toMatchObject({ usesDirectoryDefaults: true, capabilities: { modelChain: [{ backendId: f.secondary.id }], permissionMode: capabilities.permissionMode, planMode: capabilities.planMode } });
      expect(f.host.getSessionRuntimeControl(following.canonicalSessionId!).pending?.profile.backendId).toBe(f.secondary.id);
      expect(f.partners.getPartner(f.partner.id)).toEqual(f.partner); expect(f.store.getSession(f.parent).descriptor.backendId).toBe(f.primary.id);
      await f.partners.updateDirectoryDefaults(f.partnerStore.directoryState().revision, capabilities);
      const frozen = f.partners.getPartner(following.id);
      await ui.syncAppDefaultModel({ uiOwnerId: owner, current: primaryWire });
      await vi.waitFor(() => expect(defaults!.read().current?.backendId).toBe(f.primary.id));
      expect(f.partners.getPartner(following.id)).toEqual(frozen); expect(f.partnerStore.directoryState().defaultCapabilities).toEqual(capabilities);
      await ui.syncAppDefaultModel({ uiOwnerId: owner, current: primaryWire, hiddenRouteIds: [secondary.id] });
      await expect(defaults.select({ sessionId: f.parent, id: secondary.id, assertCaller: () => undefined })).rejects.toThrow("enabled model");
      await ui.syncAppDefaultModel({ uiOwnerId: owner, current: primaryWire });
      const lateAbort = new AbortController(), expired = defaults.select({ sessionId: f.parent, id: secondary.id, assertCaller: () => undefined, signal: lateAbort.signal }).catch(error => error);
      const lateId = (await watch.next()).value!.requestId; f.advance(5_001);
      await expect(ui.claimAppDefaultModel({ uiOwnerId: owner, requestId: lateId })).rejects.toThrow(); lateAbort.abort();
      expect(await expired).toBeInstanceOf(Error);
      const disconnected = defaults.select({ sessionId: f.parent, id: secondary.id, assertCaller: () => undefined }).catch(error => error);
      await watch.next(); abort.abort(); await watch.return?.();
      expect(await disconnected).toBeInstanceOf(Error);
      expect(defaults.read().current?.backendId).toBe(f.primary.id);
      await expect(defaults.select({ sessionId: f.parent, id: secondary.id, assertCaller: () => undefined })).rejects.toThrow("not confirmed");
      expect(new AppDefaultModelCoordinator(f.store, () => f.host.appDefaultModelChoices(), async () => undefined).read().current).toBeNull();
      await expect(ui.claimAppDefaultModel({ uiOwnerId: owner, requestId: requested })).rejects.toThrow();
      const anonymous = createClient(contract.AppDefaultModelService, createConnectTransport({ baseUrl, httpVersion: "1.1" }));
      await expect(anonymous.syncAppDefaultModel({ uiOwnerId: owner, current: primaryWire })).rejects.toThrow();
      await expect(anonymous.getAppDefaultModel({})).rejects.toThrow();
      await expect(anonymous.requestAppDefaultModel({ requested: primaryWire })).rejects.toThrow();
    } finally { abort.abort(); await server.close(); }
  });
  it("serves GetAppDefaultModel and RequestAppDefaultModel across paired computers with ownership receipts and revocation fencing", async () => {
    const f = await fixture(0);
    const defaults = new AppDefaultModelCoordinator(f.store, () => f.host.appDefaultModelChoices(), async () => undefined, f.now);
    const connections = new ConnectionManager(f.store);
    const challengeB = connections.issuePairing("Computer B UI");
    const pairedB = connections.completePairing({ challengeId: challengeB.id, code: challengeB.code, connectionName: "Computer B UI" });
    const challengeA = connections.issuePairing("Computer A Controller");
    const pairedA = connections.completePairing({ challengeId: challengeA.id, code: challengeA.code, connectionName: "Computer A Controller" });
    const server = await createPublicServer({ config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false, corsOrigins: [], webDirectory: join(f.root, "no-web"), dataDirectory: f.managed },
      store: f.store, connections, artifacts: {}, blobTransfers: {}, artifactRepository: {}, workspaces: f.workspaces, workspaceChanges: {}, scheduler: {}, adapters: [f.primary, f.secondary], browserActivity: [],
      sessionHost: f.host, partners: f.partners, partnerSessionTasks: f.tasks, appDefaultModels: defaults } as unknown as OrchestratorApplication); server.log.level = "silent";
    const abort = new AbortController();
    try {
      const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      const clientFor = (authKey: string) => createClient(contract.AppDefaultModelService, createConnectTransport({
        baseUrl, httpVersion: "1.1", interceptors: [next => request => { request.header.set("authorization", `Bearer ${authKey}`); return next(request); }]
      }));
      const uiB = clientFor(pairedB.authKey), remoteA = clientFor(pairedA.authKey), ownerB = "computer-b-default-owner";
      const watchB = uiB.watchAppDefaultModel({ uiOwnerId: ownerB }, { signal: abort.signal })[Symbol.asyncIterator]();
      expect((await watchB.next()).value?.ready).toBe(true);
      const primary = defaults.read().available.find(item => item.backendId === f.primary.id && item.modelId === "text")!;
      const secondary = defaults.read().available.find(item => item.backendId === f.secondary.id && item.modelId === "text")!;
      const primaryWire = create(contract.AppDefaultModelRouteSchema, { ...primary, ...contract.encodeModelSpeed(primary.fastMode) });
      const secondaryWire = create(contract.AppDefaultModelRouteSchema, { ...secondary, ...contract.encodeModelSpeed(secondary.fastMode) });
      expect((await uiB.syncAppDefaultModel({ uiOwnerId: ownerB, current: primaryWire })).accepted).toBe(true);

      // 1. Computer A actively reads Computer B's live default model.
      const readB = await remoteA.getAppDefaultModel({});
      expect(readB.hasLiveOwner).toBe(true);
      expect(readB.current?.backendId).toBe(f.primary.id);
      expect(readB.current?.modelId).toBe(primary.modelId);

      // 2. Computer A switches model in an active session -> writes back through B's ownership + 5s claim/receipt loop.
      const sessionWriteBack = remoteA.requestAppDefaultModel({ requested: secondaryWire, sessionId: f.parent });
      const req1 = (await watchB.next()).value!.requestId;
      expect(f.store.listEvents({ sessionId: f.parent }).at(-1)?.payload).toMatchObject({ type: "app_default_model_requested", requestId: req1 });
      const claim1 = await uiB.claimAppDefaultModel({ uiOwnerId: ownerB, requestId: req1 });
      expect(claim1.expected?.backendId).toBe(f.primary.id);
      expect(claim1.requested?.backendId).toBe(f.secondary.id);
      await uiB.syncAppDefaultModel({ uiOwnerId: ownerB, current: claim1.requested, confirmedRequestId: req1 });
      expect((await sessionWriteBack).current?.backendId).toBe(f.secondary.id);
      expect((await remoteA.getAppDefaultModel({})).current?.backendId).toBe(f.secondary.id);

      // 3. Computer A switches model on New Task (no sessionId) -> still reuses B's ownership + claim/receipt loop.
      const newTaskWriteBack = remoteA.requestAppDefaultModel({ requested: primaryWire });
      const req2 = (await watchB.next()).value!.requestId;
      const claim2 = await uiB.claimAppDefaultModel({ uiOwnerId: ownerB, requestId: req2 });
      await uiB.syncAppDefaultModel({ uiOwnerId: ownerB, current: claim2.requested, confirmedRequestId: req2 });
      expect((await newTaskWriteBack).current?.backendId).toBe(f.primary.id);

      // 4. Mid-flight revocation fences Computer A before confirmation -> B's default stays unchanged.
      const midFlight = remoteA.requestAppDefaultModel({ requested: secondaryWire, sessionId: f.parent }).catch(error => error);
      const req3 = (await watchB.next()).value!.requestId;
      connections.revoke(pairedA.connection.id);
      await expect(uiB.claimAppDefaultModel({ uiOwnerId: ownerB, requestId: req3 })).rejects.toThrow();
      expect(await midFlight).toBeInstanceOf(Error);
      expect(defaults.read().current?.backendId).toBe(f.primary.id);

      // 5. Post-revocation reads and writebacks fail closed immediately.
      await expect(remoteA.getAppDefaultModel({})).rejects.toThrow();
      await expect(remoteA.requestAppDefaultModel({ requested: secondaryWire })).rejects.toThrow();
      expect(defaults.read().current?.backendId).toBe(f.primary.id);
    } finally { abort.abort(); await server.close(); }
  });
  it("settles safety policy refusals as refused, skips fallback routes, and delivers a non-actionable receipt for both CONTENT_POLICY errors and refusal stopReason", async () => {
    const f = await fixture(0);
    await f.partners.updatePartner(f.partner.id, f.partner.revision, {
      capabilities: {
        modelChain: [f.partner.capabilities.modelChain[0]!, f.route],
        permissionMode: "ask",
        planMode: false
      }
    });
    const originalSend = f.primary.send.bind(f.primary);
    const sendSpy = vi.spyOn(f.primary, "send");

    // 1. ACP/Codex/Claude CONTENT_POLICY refusal with stateMayHaveChanged: true must become "refused" (never "unknown" or fallback).
    sendSpy.mockImplementation(async (input, context) => {
      if (context.sessionId === f.parent) return originalSend(input, context);
      if (input.text.includes("Blocked by provider policy")) {
        await context.emit({ type: "run_state", state: "running" });
        const artifact = await f.artifacts.ingestBytes(new TextEncoder().encode("partial"), {
          fileName: "unpublished.txt", mimeType: "text/plain", expiresAt: Date.now() + 60_000 });
        const runId = f.store.listQueueItems({ sessionId: context.sessionId })[0]!.runId;
        f.store.transaction(store => store.adoptSessionArtifact({ sessionId: context.sessionId, runId, blob: store.getArtifact(artifact.id).blob }));
        await context.emit({
          type: "error",
          terminal: true,
          error: {
            code: "CONTENT_POLICY",
            message: "Raw upstream provider policy detail",
            phase: "stream",
            retryable: false,
            stateMayHaveChanged: true,
            recovery: ""
          }
        });
        await context.emit({ type: "done", outcome: "failed" });
        return;
      }
      if (input.text.includes("Blocked in Responses stream")) {
        await context.emit({ type: "run_state", state: "running" });
        await context.emit({
          type: "message_complete",
          role: "assistant",
          blocks: [{ kind: "text", text: "I cannot assist with that." }],
          stopReason: "refusal",
          nativeHistory: {}
        });
        await context.emit({ type: "done", outcome: "completed" });
        return;
      }
      return originalSend(input, context);
    });
    const acpTask = await f.tasks.start(f.parent, "task:refused-acp", { instruction: "Blocked by provider policy" }, () => undefined);
    await vi.waitFor(() => {
      const current = f.tasks.list(f.partner.id).find(row => row.id === acpTask.id);
      expect(current?.status).toBe("refused");
      expect(current?.deliveredExecution).toBe(1);
    });
    const acpRecord = f.tasks.list(f.partner.id).find(row => row.id === acpTask.id)!;
    expect(acpRecord.error).toBe("The model provider blocked this response under its safety policy.");
    expect(f.store.getRun(acpRecord.runId!).descriptor.terminalReason).toBe("refused");
    expect(f.secondary.inputs).toHaveLength(0);
    expect(f.tasks.inspectRoute(f.parent, acpTask.id).next).toBeUndefined();
    const acpReceipts = f.store.listEvents({ sessionId: f.parent })
      .flatMap(event => event.payload.type === "partner_session_task_receipt" && event.payload.receipt.taskId === acpTask.id ? [event.payload.receipt] : []);
    expect(acpReceipts).toEqual([
      expect.objectContaining({ taskId: acpTask.id, execution: 1, status: "preparing" }),
      expect.objectContaining({ taskId: acpTask.id, execution: 1, status: "refused", taskSessionId: acpRecord.sessionId })
    ]);
    let acpParentReturn: (typeof f.primary.inputs)[number] | undefined;
    await vi.waitFor(() => {
      acpParentReturn = f.primary.inputs.find(input => input.context.sessionId === f.parent && input.input.text.includes(acpTask.id));
      expect(acpParentReturn).toBeDefined();
    });
    expect(acpParentReturn!.input.text).toContain("informational only; do not retry, replay, or start another task");
    expect(acpParentReturn!.input.text).toContain('"status":"refused"');
    expect(acpParentReturn!.input.text).not.toContain("Raw upstream provider policy detail");
    expect(f.store.listArtifacts({ sessionId: acpRecord.sessionId! })).toHaveLength(1);
    expect(JSON.parse(acpParentReturn!.input.text.split("\n").at(-1)!)).toEqual({
      taskId: acpTask.id, sessionId: acpRecord.sessionId, status: "refused" });

    // 2. Responses completion with stopReason: "refusal" also settles as "refused" with a non-actionable receipt.
    const responsesTask = await f.tasks.start(f.parent, "task:refused-responses", { instruction: "Blocked in Responses stream" }, () => undefined);
    await vi.waitFor(() => {
      const current = f.tasks.list(f.partner.id).find(row => row.id === responsesTask.id);
      expect(current?.status).toBe("refused");
      expect(current?.deliveredExecution).toBe(1);
    });
    expect(f.secondary.inputs).toHaveLength(0);
    expect(f.tasks.inspectRoute(f.parent, responsesTask.id).next).toBeUndefined();
    let responsesParentReturn: (typeof f.primary.inputs)[number] | undefined;
    await vi.waitFor(() => {
      responsesParentReturn = f.primary.inputs.find(input => input.context.sessionId === f.parent && input.input.text.includes(responsesTask.id));
      expect(responsesParentReturn).toBeDefined();
    });
    expect(responsesParentReturn!.input.text).toContain("informational only; do not retry, replay, or start another task");
    expect(responsesParentReturn!.input.text).toContain('"status":"refused"');
    expect(contract.partnerSessionTaskReceiptLabel("en", "refused")).toBe("Blocked by safety policy");
    expect(contract.partnerSessionTaskReceiptLabel("zh-CN", "refused")).toBe("安全策略已拦截");
  });
});
async function fixture(streamDelayMs = 30_000, appDefaultModel?: () => SessionRuntimeProfile | undefined, primaryAdapterKind?: "pi") {
  const root = mkdtempSync(join(tmpdir(), "joko-session-task-")), managed = join(root, "managed"), project = join(root, "project"); mkdirSync(managed); mkdirSync(project);
  const store = new OperationalStore(join(managed, "operational.db")), partnerStore = new PartnerStore(join(managed, "partners.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(managed, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] }); await artifacts.initialize();
  const primary = new RecordedAdapter({ ...profile, streamDelayMs }), secondary = new RecordedAdapter({ ...profile, streamDelayMs, id: "task-secondary" }); let tasks!: PartnerSessionTaskManager;
  if (primaryAdapterKind) {
    const describe = primary.describe.bind(primary);
    vi.spyOn(primary, "describe").mockImplementation(async () => ({ ...await describe(), adapterKind: primaryAdapterKind }));
  }
  const host = new SessionHost(store, artifacts, [primary, secondary], { partnerSessionPaused: sessionId => partnerStore.isPartnerSessionPaused(sessionId) || tasks?.isHeld(sessionId) === true,
    partnerSessionRestarting: sessionId => partnerStore.isPartnerSessionRestarting(sessionId),
    partnerSessionRetiring: sessionId => partnerStore.isPartnerSessionRetiring(sessionId) || tasks?.isRetiring(sessionId) === true,
    partnerTargetRetired: targetId => partnerStore.isPartnerTargetRetired(targetId),
    serviceSessionRuntimeFallback: input => tasks?.fallback(input) ?? { owned: false } }); await host.initialize();
  const workspaces = { register: vi.fn(async (input: { id: string; root: string; displayName: string; trusted: boolean }) => input), unregister: vi.fn() };
  const partners = new PartnerManager({ store: partnerStore, operationalStore: store, sessionHost: host, workspaceService: workspaces, homesRoot: join(managed, "partner-homes"),
    ...(appDefaultModel === undefined ? {} : { appDefaultModel }),
    ownedIndependentSessions: partnerId => tasks?.ownedSessions(partnerId) ?? [], forgetIndependentTasks: partnerId => tasks?.forgetPartner(partnerId),
    resumeIndependentReturns: async partnerId => tasks?.refreshPartner(partnerId) });
  const partner = await partners.createPartner({ requestId: "task-partner-create", expectedDirectoryRevision: partnerStore.directoryState().revision, displayName: "Aster", avatar: "mint-crane", identitySource: "You help with projects.", templateId: "general", usesDirectoryDefaults: false,
    capabilities: { modelChain: [{ backendId: primary.id, providerId: "test", modelId: "text", effort: "medium", fastMode: false }], permissionMode: "ask", planMode: false } });
  let now = Date.now(); const clock = () => now;
  tasks = new PartnerSessionTaskManager(store, partners, host, workspaces, managed, clock); await tasks.initialize();
  cleanups.push(async () => { await tasks.close(); await host.dispose(); partnerStore.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, managed, project, store, partnerStore, artifacts, primary, secondary, host, partners, partner, parent: partner.canonicalSessionId!, workspaces,
    get tasks() { return tasks; }, set tasks(value: PartnerSessionTaskManager) { tasks = value; }, now: clock, advance(milliseconds: number) { now += milliseconds; },
    route: { backendId: secondary.id, providerId: "test", modelId: "text", effort: "medium", fastMode: false } };
}
async function groupFixture(f: Awaited<ReturnType<typeof fixture>>) {
  await f.tasks.close();
  await f.host.registerTarget({ id: "group-lane-target", backendId: f.primary.id, workspaceRoot: f.project, trusted: true, managed: false, displayName: "Group project" });
  const session = await f.host.createServiceSession({ operationId: "group-lane-create", serviceKind: "partner", targetId: "group-lane-target",
    title: "Group lane", providerId: "test", modelId: "text", effort: "medium", fastMode: false, permissionMode: "ask", planMode: false, assertServiceScope: () => undefined });
  const sessionId = session.value.sessionId, host = new PartnerNetworkHost({ storage: new PartnerNetworkStore(f.store), serverId: "task-home", origin: "http://127.0.0.1",
    endpointPublicKey: `ed25519:${"a".repeat(64)}`,
    mediaDirectory: join(f.root, "group-media"), partner: id => ({ id, name: f.partner.displayName, description: "Partner" }) });
  const room = host.create(create(contract.CreatePartnerNetworkRequestSchema, { operationId: "task-room-create", name: "Task room", displayName: "Owner", partnerIds: [f.partner.id] }));
  const actor = room.members.find(member => member.kind === "partner")!; let active = true, accessRevision = "1", resultUnavailable = false;
  const publisher = () => new PartnerSessionTaskGroupPublisher(f.store, {
    capture: id => id === sessionId && active ? { profile: f.partners.getPartner(f.partner.id), roomId: room.id, joinId: "", hostServerId: "task-home", actorId: actor.id,
      ownerId: actor.ownerId, sourceMessageId: "group-source", accessRevision, executionId: "owner-execution", executionLease: "1", assertCurrent() { if (!active) throw new Error("The owner execution ended."); } } : undefined,
    homeServerId: () => "task-home", publish: async (origin, request) => { if (resultUnavailable && request.task?.status === "completed") throw new ConnectError("Channel unavailable", Code.Unavailable); return host.publish(request, origin.ownerId); },
    media: (origin, request, signal) => host.media(request, origin.ownerId, { signal, assertCurrent() { signal.throwIfAborted(); } }),
    readArtifact: async blob => (await f.artifacts.readBlob(blob)).data
  }, f.now);
  f.tasks = new PartnerSessionTaskManager(f.store, f.partners, f.host, f.workspaces, f.managed, f.now, undefined, publisher()); await f.tasks.initialize();
  cleanups.push(() => host.close());
  return { sessionId, room, actor, host, publisher, messages: () => host.storage.messages(room.id), endExecution: () => { active = false; },
    setResultUnavailable: (value: boolean) => { resultUnavailable = value; },
    changeAccess: () => { accessRevision = accessRevision === "1" ? "2" : "1"; } };
}
