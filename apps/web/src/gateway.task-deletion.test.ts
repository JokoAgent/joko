import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import { GetOperationResponseSchema, GetSnapshotResponseSchema, OperationMutationSchema, OperationResultSchema, OperationSchema, OperationState, SessionState,
  SubmitOperationResponseSchema, WatchOperationResponseSchema, type Operation, type SubmitOperationRequest } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createOrchestratorGateway } from "./gateway.js";

it("waits for the original task's terminal deletion, reads a lost receipt once and rejects unrelated or reversible states", async () => {
  const profile = { id: "connection", deviceId: "device", name: "Browser", origin: "https://orchestrator.example", serverId: "server" };
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let outcome: (operation: Operation) => Operation = value => value;
  let lost = false, original: Operation;
  const submissions: string[] = [], reads: string[] = [], watches: string[] = [];
  const transport = {
    unary: vi.fn(async (method, _signal, _timeout, _headers, input) => {
      let message;
      if (method.localName === "getSnapshot") message = create(GetSnapshotResponseSchema, { snapshot: {} });
      else if (method.localName === "submitOperation") {
        const request = input as SubmitOperationRequest;
        expect(request).toMatchObject({ connectionId: profile.id, mutation: { payload: { case: "deleteSession", value: { sessionId: "task", deleteNativeSession: false, deleteArtifacts: false } } } });
        submissions.push(request.operationId);
        original = create(OperationSchema, { operationId: request.operationId, connectionId: profile.id, mutation: request.mutation, state: OperationState.SUCCEEDED,
          result: { payload: { case: "session", value: { sessionId: "task", state: SessionState.CLOSED } } } });
        if (lost) throw new ConnectError("Disconnected before submit response", Code.Unavailable);
        message = create(SubmitOperationResponseSchema, { operation: { ...original, state: OperationState.ACCEPTED, result: undefined } });
      } else if (method.localName === "getOperation") {
        expect(input).toMatchObject({ operationId: original.operationId });
        reads.push(original.operationId);
        message = create(GetOperationResponseSchema, { operation: outcome(original) });
      } else throw new Error(`Unexpected RPC ${method.localName}`);
      return { stream: false, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
    }),
    stream: vi.fn(async (method: any) => ({ stream: true, service: method.parent, method, header: new Headers(), trailer: new Headers(),
      message: method.localName === "watchOperation" ? (async function* () {
        watches.push(original.operationId); await ready; yield create(WatchOperationResponseSchema, { operation: outcome(original) });
      })() : (async function* () { await new Promise<never>(() => undefined); })() }))
  } as Transport;
  const gateway = createOrchestratorGateway(profile, "secret", {}, () => transport);
  await gateway.connect();
  try {
    let finished = false;
    const deleting = gateway.deleteSession("task", false).then(() => { finished = true; });
    await vi.waitFor(() => expect(watches).toHaveLength(1));
    expect(watches).toEqual(submissions); expect(finished).toBe(false); release(); await deleting;
    lost = true;
    await expect(gateway.deleteSession("task", false)).resolves.toBeUndefined();
    expect(submissions).toHaveLength(2); expect(reads).toEqual([submissions[1]]);
    for (const change of [
      { operationId: "other-operation" }, { connectionId: "other-connection" },
      { result: create(OperationResultSchema, { payload: { case: "session", value: { sessionId: "other-task", state: SessionState.CLOSED } } }) },
      { result: create(OperationResultSchema, { payload: { case: "session", value: { sessionId: "task", state: SessionState.CLOSING, archived: true } } }) }
    ]) {
      outcome = original => create(OperationSchema, { ...original, ...change });
      await expect(gateway.deleteSession("task", false)).rejects.toThrow("original task deletion");
    }
    expect(submissions).toHaveLength(6); expect(reads).toEqual(submissions.slice(1));
    const requested = { kind: "session" as const, id: "task", deleteNative: false, operationId: submissions.at(-1)! };
    outcome = operation => operation;
    await expect(gateway.readTaskDeletion!(requested)).resolves.toEqual({ state: "succeeded" });
    await expect(gateway.readTaskDeletion!({ ...requested, deleteNative: true })).rejects.toThrow("identity changed");
    await expect(gateway.readTaskDeletion!({ kind: "schedule", id: requested.id, operationId: requested.operationId })).rejects.toThrow("identity changed");
    outcome = operation => create(OperationSchema, { ...operation, connectionId: "foreign" });
    await expect(gateway.readTaskDeletion!(requested)).rejects.toThrow("identity changed");
    outcome = operation => create(OperationSchema, { ...operation, mutation: create(OperationMutationSchema, { payload: { case: "deleteSession", value: { sessionId: requested.id, deleteArtifacts: true } } }) });
    await expect(gateway.readTaskDeletion!(requested)).rejects.toThrow("identity changed");
    expect(submissions).toHaveLength(6);
  } finally { gateway.disconnect(); }
});
