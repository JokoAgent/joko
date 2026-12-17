import { create } from "@bufbuild/protobuf";
import { OperationMutationSchema, OperationState, RunState, sessionHandoffMetricsLabel } from "@joko/contracts";
import type { AdapterContext, PromptInput } from "@joko/core";
import type { FakeAdapterProfile } from "@joko/testkit";

import { InstrumentedFakeAdapter, waitFor, type OrchestratorE2eFixture, type PairedClient } from "./fixture.js";
import { mobileFavoriteModel } from "./native-mobile-model-fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";

export const nativeHandoffReceiverId = "native-handoff-receiver";
export const nativeHandoffTaskTitle = "Original mobile handoff task";
export const nativeHandoffPriorInput = "Remember the obsidian hinge for the mobile handoff.";
export const nativeHandoffReply = "I can continue with the obsidian hinge.";
const receiverModel = { providerId: "continuation", modelId: "text" };

export class NativeMobileHandoffReceiver extends InstrumentedFakeAdapter {
  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.sendCalls.push(input);
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: nativeHandoffReply }] });
    await context.emit({ type: "done", outcome: "completed" });
  }
}

export function nativeHandoffProfiles(original: FakeAdapterProfile): FakeAdapterProfile[] {
  const sender = { ...original, capabilities: original.capabilities.map(capability => capability.key === "permission.modes"
    ? { ...capability, options: original.permissionModes } : capability) };
  const receiver = { ...sender, id: nativeHandoffReceiverId, displayName: "Handoff runtime",
    models: sender.models.filter(model => model.providerId === mobileFavoriteModel.providerId && model.modelId === mobileFavoriteModel.modelId)
      .map(model => ({ ...model, ...receiverModel, displayName: "Handoff text" })) };
  return [sender, receiver];
}

export async function provisionNativeHandoff(fixture: OrchestratorE2eFixture, manager: PairedClient, sender: string) {
  const store = fixture.application.store;
  const mutate = (mutation: Parameters<typeof submit>[2]) => submit(manager.clients.operation, manager.connectionId, mutation);
  const sessionId = sessionIdFrom(await mutate(createSessionMutation({ backendId: sender, targetId: fixture.targetId(sender),
    displayName: nativeHandoffTaskTitle, ...mobileFavoriteModel })));
  const send = async (text: string) => {
    const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const runId = queueRunIdFrom(await mutate(sendInputMutation(sessionId, generation, text)));
    await waitFor(() => manager.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED,
      "the original mobile handoff Run");
  };
  await send(nativeHandoffPriorInput);
  const runtime = (await manager.clients.session.getSessionRuntimeControl({ sessionId })).control;
  if (!runtime) throw new Error("The original task did not publish its runtime generation.");
  const selection = await mutate(create(OperationMutationSchema, { payload: { case: "setSessionRuntime", value: {
    sessionId, expectedRuntimeGeneration: runtime.generation, backendId: nativeHandoffReceiverId, ...receiverModel
  } } }));
  if (selection.state !== OperationState.SUCCEEDED) throw new Error(selection.error?.message ?? "Could not select the handoff recipient.");
  await send("Continue once on the selected runtime.");
  const sends = fixture.adapter(nativeHandoffReceiverId).sendCalls;
  if (sends.length !== 1 || !sends[0]?.text.includes(nativeHandoffPriorInput) || store.listRuns({ sessionId }).length !== 2) {
    throw new Error("The receiving runtime must get the previous work in exactly one continuation.");
  }
  const handoff = store.listEvents({ sessionId, activeNativeTimeline: true }).find(event => event.payload.type === "runtime_handoff");
  if (handoff?.payload.type !== "runtime_handoff" || handoff.payload.toBackendId !== nativeHandoffReceiverId) {
    throw new Error("The active timeline did not retain the original handoff boundary.");
  }
  const receipt = (await manager.clients.session.getSessionRuntimeControl({ sessionId, handoffEventId: handoff.id })).handoff;
  if (!receipt?.consumed || !receipt.preview.includes(nativeHandoffPriorInput) || !receipt.metrics?.handoffTokens) {
    throw new Error("The original runtime handoff did not retain its consumed preview and token estimate.");
  }
  return { sessionId, eventId: handoff.id, preview: receipt.preview, metrics: sessionHandoffMetricsLabel("en", receipt.metrics) };
}
