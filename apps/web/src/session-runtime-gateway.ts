import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { createClient, type Transport } from "@connectrpc/connect";
import { SessionService, SetSessionRuntimeMutationSchema, encodeModelSpeed, type CollaborationWorkerRuntimeTargetSchema, type OperationMutation, type TaskShareRuntimeControl } from "@joko/contracts";

export type SessionRuntimeModelSelection = {
  readonly workerTarget: MessageInitShape<typeof CollaborationWorkerRuntimeTargetSchema>;
  readonly taskModelGroup: { readonly groupId: string; readonly expectedRevision: bigint };
} | {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly effort?: string;
  readonly fastMode: boolean | "ultrafast";
  readonly workerTarget?: MessageInitShape<typeof CollaborationWorkerRuntimeTargetSchema>;
};
export interface SessionRuntimeGatewayPort {
  capture(): { readonly transport: Transport; readonly signal: AbortSignal; readonly assertCurrent: () => void };
  submit(payload: OperationMutation["payload"]): Promise<unknown>;
}

/** Reads the runtime-control generation, which is independent of the native
 * Session generation. A stale/failed change is never silently replayed. */
export function createSessionRuntimeGateway(port: SessionRuntimeGatewayPort) {
  const read = async (sessionId: string): Promise<TaskShareRuntimeControl> => {
    const scope = port.capture(); scope.assertCurrent();
    const result = await createClient(SessionService, scope.transport).getSessionRuntimeControl({ sessionId }, { signal: scope.signal });
    scope.assertCurrent();
    if (!result.control) throw new Error("The task runtime selection is unavailable.");
    return result.control;
  };
  return {
    getSessionRuntimeControl: read,
    withdrawFailedModelSwitch: async (sessionId: string, generation: bigint, token: string): Promise<void> => {
      const scope = port.capture(); scope.assertCurrent();
      await port.submit({ case: "setSessionRuntime", value: create(SetSessionRuntimeMutationSchema,
        { sessionId, expectedRuntimeGeneration: generation, withdrawFailedModelSwitchToken: token }) });
      scope.assertCurrent();
    },
    setRuntimeModel: async (sessionId: string, selection: SessionRuntimeModelSelection): Promise<void> => {
      const scope = port.capture(); scope.assertCurrent();
      const control = await createClient(SessionService, scope.transport).getSessionRuntimeControl({ sessionId }, { signal: scope.signal });
      scope.assertCurrent();
      if (!control.control || control.control.handoffState === "unknown") throw new Error("The previous runtime handoff needs to be recovered.");
      await port.submit({ case: "setSessionRuntime", value: create(SetSessionRuntimeMutationSchema, { sessionId,
        ...(selection.workerTarget && { workerTarget: selection.workerTarget }),
        expectedRuntimeGeneration: control.control.generation,
        ...("taskModelGroup" in selection
          ? { taskModelGroup: selection.taskModelGroup, taskModelGroupSessionGeneration: selection.workerTarget.expectedSessionGeneration }
          : { backendId: selection.backendId, providerId: selection.providerId, modelId: selection.modelId,
            ...(selection.effort === undefined ? {} : { effort: selection.effort }), ...encodeModelSpeed(selection.fastMode) })
      }) });
      scope.assertCurrent();
    }
  };
}
