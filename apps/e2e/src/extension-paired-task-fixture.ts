import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import {
  DeviceKind, InteractionState, OperationMutationSchema, OperationState, PermissionDecisionKind, PermissionMode,
  RunState, TaskModelGroupSchema, TaskModelGroupStrategy
} from "@joko/contracts";
import { expect } from "vitest";
import { authorizePeer } from "./device-peer-system-fixture.js";
import { installLibraryExtension, writeLibraryPackageCatalog } from "./extension-library-system-fixture.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { allowWorkerModel, startPairedWorkerService } from "./paired-worker-service-process.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

/** A separate service process owns the model. The project keeps its task,
 * files, user approval and authenticated source selection. */
export async function exercisePairedPluginTask(externalBrowserExecutable: string) {
  let dispatch = 0;
  const local = await RealPiSystemFixture.start({ externalBrowserExecutable, workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const tools = (request.body as { tools?: readonly { function?: { name?: string } }[] }).tools ?? [];
      const name = tools.find(tool => tool.function?.name?.endsWith("run_plugin_tasks"))?.function?.name;
      if (dispatch && name && JSON.stringify(request.body).includes("Run the installed SDK")) {
        const callId = "paired-plugin-" + dispatch;
        dispatch = 0;
        return { kind: "tool", name, arguments: {}, callId };
      }
      return { kind: "text", text: "SDK call settled" };
    }
  });
  let remote: Awaited<ReturnType<typeof startPairedWorkerService>> | undefined;
  const errors: unknown[] = [];
  try {
    const host = remote = await startPairedWorkerService("model");
    expect(host.serverId).not.toBe(local.application.serverId);
    const owner = await local.pair("Plugin project owner", DeviceKind.DESKTOP);
    const other = await local.pair("Other controller", DeviceKind.DESKTOP);
    const peer = await local.pair("Plugin model computer", DeviceKind.SERVICE);
    await authorizePeer(owner, peer);
    await allowWorkerModel(host.owner);
    await host.connect(local.baseUrl, local.application.serverId, peer);
    const groups = local.application.providerGroups!.taskModels;
    const route = { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
    const catalogDirectory = join(local.rootDirectory, "paired-sdk-catalog");
    await writeLibraryPackageCatalog(catalogDirectory, { taskSdk: { ...route, reviewedDeviceId: peer.deviceId } });
    const { extensionId, permissions } = await installLibraryExtension({ catalogDirectory }, owner);
    expect(permissions).toContainEqual(expect.objectContaining({ permissionId: "runtime-managed-tasks", granted: true }));
    const api = owner.clients.extensionTasks;
    const catalog = async () => {
      await owner.clients.backend.listBackends({});
      return (await api.getPreferences({ extensionId })).preferences!;
    };
    const available = await waitFor(catalog, p => p.models.some(item => item.route?.agentDeviceId === peer.deviceId),
      "the model computer offered to the original plugin controller", 35_000);
    const offered = available.models.find(item => item.route?.agentDeviceId === peer.deviceId)!.route!;
    expect(offered).toMatchObject(route);
    const directory = groups.list();
    const source = directory.sources.find(item => item.available && item.source?.backendId === offered.backendId
      && item.source.providerId === route.providerId && item.source.modelId === route.modelId)?.source;
    if (!source) throw new Error("Missing the approved paired Pi group source.");
    const groupId = "sdk-review";
    groups.save(directory.config?.revision ?? 0n, [create(TaskModelGroupSchema, {
      groupId, name: "SDK paired review", strategy: TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
    })]);
    const settings = await catalog();
    const selected = settings.models.find(item => item.route?.modelGroup === groupId)!.route!;
    expect(selected).toMatchObject({ ...route, backendId: offered.backendId, agentDeviceId: peer.deviceId, selectionKey: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    const targetId = "workspace-real-pi";
    const update = { extensionId, expectedRevision: settings.revision, targetId, model: selected,
      permissionMode: PermissionMode.ASK, supportsModelSources: true };
    const foreign = other.clients.extensionTasks;
    expect((await foreign.getPreferences({ extensionId })).preferences!.models.some(item => item.route?.agentDeviceId)).toBe(false);
    await expect(foreign.updatePreferences(update)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await api.updatePreferences(update)).preferences?.model).toEqual(selected);

    const { store } = local.application;
    const receipt = await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ ...route, backendId: "pi", targetId, displayName: "SDK source" }));
    const opened = await waitFor(async () => (await owner.clients.operation.getOperation({ operationId: receipt.operationId })).operation,
      value => value?.state === OperationState.SUCCEEDED || value?.state === OperationState.FAILED, "plugin tool source");
    if (opened?.state !== OperationState.SUCCEEDED) throw new Error(opened?.error?.message ?? "No Pi task.");
    const sessionId = sessionIdFrom(opened);
    const managed = () => store.listSessions().filter(item => item.descriptor.id !== sessionId);
    const run = async (attempt: number) => {
      dispatch = attempt;
      const start = local.providerRequests.length;
      const { connectionId, clients } = owner;
      const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
      const runId = queueRunIdFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, generation, "Run the installed SDK")));
      const approval = await waitFor(async () => (await clients.interaction.listInteractions({ sessionId })).interactions
        .find(item => item.runId === runId && item.state === InteractionState.PENDING && item.request.case === "permission"),
      item => item !== undefined, "original SDK tool approval", 25_000);
      if (approval?.request.case !== "permission") throw new Error("Missing SDK approval.");
      expect(approval.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
      expect(managed()).toHaveLength(attempt === 1 ? 0 : 1);
      const approved = await submit(clients.operation, connectionId, resolvePermissionMutation({
        connectionId, interactionId: approval.interactionId, generation: approval.generation, decision: PermissionDecisionKind.ALLOW_ONCE
      }));
      expect(approved.state, approved.error?.message).toBe(OperationState.SUCCEEDED);
      const result = await waitFor(() => clients.run.getRun({ runId }),
        item => item.run !== undefined && [RunState.SUCCEEDED, RunState.FAILED, RunState.ABORTED, RunState.CANCELLED].includes(item.run.state),
        "the plugin call and its original Pi turn", 45_000);
      expect(result.run?.state, result.run?.error?.message).toBe(RunState.SUCCEEDED);
      const inputs = local.providerRequests.slice(start);
      expect(inputs.some(item => JSON.stringify(item.body).includes("Original SDK task context"))).toBe(false);
      const messages = inputs.at(-1)?.body["messages"] as Array<{ role: string; tool_call_id?: string; content: unknown }>;
      const replies = messages.filter(message => message.role === "tool" && message.tool_call_id === "paired-plugin-" + attempt);
      expect(replies).toHaveLength(1);
      const content = replies[0]!.content;
      if (typeof content !== "string") throw new Error("Missing the Pi tool's task receipt.");
      return JSON.parse(content) as unknown;
    };
    const first = await run(1);
    expect(first).toMatchObject({ ok: true, result: { status: "SDK_RECEIPT_OK" } });
    expect(managed()).toHaveLength(1);
    const task = managed()[0]!.descriptor;
    expect(task).toMatchObject({ ...route, targetId, backendId: selected.backendId, permissionMode: "ask" });
    expect(groups.binding(task.id)).toMatchObject({ groupId, rotationCommitted: true });
    const queue = store.listQueueItems({ sessionId: task.id });
    expect(queue).toHaveLength(1);
    expect(first).toMatchObject({ result: { taskId: task.id, runId: queue[0]!.runId } });
    expect(queue[0]!.state).toBe("completed");
    expect(queue[0]!.body.files.map(file => file.blob.fileName)).toEqual(["user.txt", "context.txt"]);
    expect(await host.count()).toBe(1);

    const authorize = async (allowed: boolean) => {
      const changed = await submit(peer.clients.operation, peer.connectionId, create(OperationMutationSchema, {
        payload: { case: "setDeviceControllerAllowed", value: { controllerDeviceId: owner.deviceId, allowed } }
      }));
      expect(changed.state, changed.error?.message).toBe(OperationState.SUCCEEDED);
    };
    await authorize(false);
    await waitFor(catalog, p => !p.models.some(item => item.route?.agentDeviceId === peer.deviceId), "the withdrawn plugin source");
    await authorize(true);
    const replaced = await waitFor(catalog, p => p.models.some(item => item.route?.modelGroup === groupId
      && item.route.agentDeviceId === peer.deviceId && item.route.selectionKey && item.route.selectionKey !== selected.selectionKey),
    "a new review key for the same model computer and group", 35_000);
    expect(replaced.model).toEqual(selected);
    const refused = await run(2);
    expect(refused).toMatchObject({ ok: false, result: { status: "SDK_FAILURE_create", code: "ROUTE_UNAVAILABLE" } });
    expect(managed().map(value => value.descriptor.id)).toEqual([task.id]);
    expect(store.listQueueItems({ sessionId: task.id })).toHaveLength(1);
    expect(await host.count()).toBe(1);
  } catch (error) { errors.push(error); }
  // The project must close its existing transport while the model still owns it.
  for (const close of [() => local.close(), () => remote?.close()]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Paired plugin task and cleanup both failed.");
}
