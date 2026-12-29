import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createOrchestratorGateway } from "./gateway.js";

function fixture() {
  const groupReads: contract.ListTaskModelGroupsRequest[] = [];
  const groupSaves: contract.SaveTaskModelGroupsRequest[] = [];
  const payloads: contract.OperationMutation["payload"][] = [];
  let generation = 23n, unknown = false, reject = false;
  const transport = { unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
    let value: unknown;
    if (method.localName === "getSnapshot") value = { snapshot: { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } } };
    else if (method.localName === "listTaskModelGroups") {
      groupReads.push(create(contract.ListTaskModelGroupsRequestSchema, input));
      value = { config: { revision: 3n } };
    } else if (method.localName === "saveTaskModelGroups") {
      groupSaves.push(create(contract.SaveTaskModelGroupsRequestSchema, input));
      value = { config: { revision: input.expectedRevision + 1n, groups: input.groups, autoReservePercent: input.autoReservePercent } };
    }
    else if (method.localName === "getSessionRuntimeControl") value = { control: { generation, handoffState: unknown ? "unknown" : "pending",
      effective: { backendId: "current", providerId: "account", modelId: "same-name", fastMode: false },
      pending: { backendId: "opaque-source", providerId: "account", modelId: "same-name", fastMode: true } } };
    else if (method.localName === "submitOperation") {
      payloads.push(input.mutation.payload);
      if (reject) throw new ConnectError("The model source generation changed", Code.Aborted);
      generation += 1n; value = { operation: { operationId: input.operationId, connectionId: input.connectionId, state: contract.OperationState.SUCCEEDED,
        result: { payload: { case: "acknowledgement", value: { accepted: true } } } } };
    } else throw new Error("Optional service unavailable");
    return { stream: false, method, service: method.parent, header: new Headers(), trailer: new Headers(), message: create(method.output, value as any) };
  }), stream: vi.fn() } as unknown as Transport;
  const gateway = createOrchestratorGateway({ id: "owner", serverId: "node", deviceId: "browser", name: "Node", origin: "https://node.invalid" }, "private-key", {}, () => transport);
  return { gateway, payloads, groupReads, groupSaves, unknown: () => { unknown = true; }, reject: () => { reject = true; } };
}
it("requests subscription pools only when asked through the current owner gateway", async () => {
  const f = fixture(); await f.gateway.connect({ snapshotOnly: true });
  try {
    const models = f.gateway.providerGroupSettingsApi().taskModels!;
    await models.list(undefined, true);
    await models.list();
    await models.list(undefined, false, true);
    expect(f.groupReads.map(input => [input.includeSubscriptionPools, input.includeCapacity])).toEqual([[true, false], [false, false], [false, true]]);
  } finally { f.gateway.disconnect(); }
});
it("preserves automatic reserve percentages and cancellation through the current owner gateway", async () => {
  const f = fixture(); await f.gateway.connect({ snapshotOnly: true });
  try {
    const models = f.gateway.providerGroupSettingsApi().taskModels!;
    const automatic = { openai: 17 };
    const scope = new AbortController();
    const updated = await models.save(3n, [], automatic, scope.signal);
    expect(updated).toMatchObject({ revision: 4n, autoReservePercent: automatic });
    expect(f.groupSaves).toMatchObject([{ expectedRevision: 3n, autoReservePercent: automatic }]);
    scope.abort();
    await expect(models.save(4n, [], {}, scope.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(f.groupSaves).toHaveLength(1);
  } finally { f.gateway.disconnect(); }
});
it("reads the real runtime-control generation and submits a complete exact source configuration through the owner Gateway", async () => {
  const f = fixture(); await f.gateway.connect({ snapshotOnly: true });
  try {
    expect((await f.gateway.getSessionRuntimeControl!("task")).generation).toBe(23n);
    await f.gateway.setRuntimeModel!("task", { backendId: "opaque-source", providerId: "account", modelId: "same-name", effort: "high", fastMode: true });
    expect(f.payloads).toEqual([expect.objectContaining({ case: "setSessionRuntime", value: expect.objectContaining({ sessionId: "task",
      expectedRuntimeGeneration: 23n, backendId: "opaque-source", providerId: "account", modelId: "same-name", effort: "high", fastMode: true }) })]);
    f.reject(); await expect(f.gateway.setRuntimeModel!("task", { backendId: "another-source", providerId: "account", modelId: "same-name", fastMode: false })).rejects.toThrow();
    expect(f.payloads).toHaveLength(2);
    const rejected = f.payloads[1];
    expect(rejected?.case === "setSessionRuntime" && rejected.value.effort).toBeUndefined();
  } finally { f.gateway.disconnect(); }
});
it("always sends the full Worker identity and rejects an unresolved native effect", async () => {
  const f = fixture(); await f.gateway.connect({ snapshotOnly: true });
  const workerTarget = { goalId: "team", leadSessionId: "lead", expectedGoalRevision: { value: 5n },
    workerId: "worker", expectedWorkerRevision: { value: 7n }, expectedSessionGeneration: 11n };
  try {
    const change = () => f.gateway.setRuntimeModel!("task", { workerTarget, backendId: "opaque-source", providerId: "account", modelId: "model", fastMode: false });
    await change();
    expect(f.payloads).toMatchObject([{ case: "setSessionRuntime", value: { sessionId: "task", expectedRuntimeGeneration: 23n, workerTarget } }]);
    const taskModelGroup = { groupId: "review", expectedRevision: 9n };
    await f.gateway.setRuntimeModel!("task", { workerTarget, taskModelGroup });
    expect(f.payloads[1]).toEqual({ case: "setSessionRuntime", value: create(contract.SetSessionRuntimeMutationSchema, {
      sessionId: "task", expectedRuntimeGeneration: 24n, workerTarget, taskModelGroup, taskModelGroupSessionGeneration: 11n
    }) });
    f.unknown();
    await expect(change()).rejects.toThrow("recovered");
    await expect(f.gateway.setRuntimeModel!("task", { workerTarget, taskModelGroup })).rejects.toThrow("recovered");
    expect(f.payloads).toHaveLength(2);
  } finally { f.gateway.disconnect(); }
});
it("refuses to overwrite an unknown handoff before sending any mutation", async () => {
  const f = fixture(); await f.gateway.connect({ snapshotOnly: true });
  try {
    f.unknown(); await expect(f.gateway.setRuntimeModel!("task", { backendId: "opaque-source", providerId: "account", modelId: "same-name", fastMode: false })).rejects.toThrow("recovered");
    expect(f.payloads).toEqual([]);
  } finally { f.gateway.disconnect(); }
});

it("withdraws only the failed model switch that the owner saw without refreshing its generation", async () => {
  const f = fixture(); await f.gateway.connect({ snapshotOnly: true });
  try {
    await f.gateway.withdrawFailedModelSwitch!("task", 12n, "original-failure");
    expect(f.payloads).toEqual([{ case: "setSessionRuntime", value: create(contract.SetSessionRuntimeMutationSchema, {
      sessionId: "task", expectedRuntimeGeneration: 12n, withdrawFailedModelSwitchToken: "original-failure"
    }) }]);
    f.reject();
    await expect(f.gateway.withdrawFailedModelSwitch!("task", 12n, "original-failure")).rejects.toThrow();
    expect(f.payloads).toHaveLength(2);
  } finally { f.gateway.disconnect(); }
});
