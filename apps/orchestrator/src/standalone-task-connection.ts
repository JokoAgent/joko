import { randomUUID } from "node:crypto";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { createClient, createRouterTransport, type CallOptions } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { OrchestratorApplication } from "./application.js";
import { registerConnectServices } from "./connect-services.js";

/** One local paired Connection owns every operation and private upload of an isolated task. */
export function connectStandaloneTask(application: OrchestratorApplication, signal: AbortSignal) {
  const challenge = application.connections.issuePairing("Standalone task");
  const paired = application.connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Standalone task" });
  const transport = createRouterTransport(router => registerConnectServices(router, application));
  const operations = createClient(contract.OperationService, transport), credentials = createClient(contract.CredentialService, transport);
  const options: CallOptions = { headers: { authorization: `Bearer ${paired.authKey}` }, timeoutMs: 120_000 };
  const submit = async (mutation: MessageInitShape<typeof contract.OperationMutationSchema>, callSignal: AbortSignal = signal, operationId = randomUUID()) => {
    const { operation } = await operations.submitOperation({ operationId, connectionId: paired.connection.id, mutation }, { ...options, signal: callSignal });
    if (operation?.state !== contract.OperationState.SUCCEEDED) throw new Error(operation?.error?.message || "The task operation could not be confirmed.");
    return operation.result?.payload;
  };
  const installCredential = async (providerId: string, credentialReferenceId: string, displayName: string, kind: contract.CredentialKind, value: string) => {
    const { ticket } = await credentials.beginCredentialUpload({ kind, providerId }, { ...options, signal });
    if (!ticket || !application.credentials) throw new Error("The standalone credential channel is unavailable.");
    application.credentials.upload(ticket.ticketId, value, paired.connection.id);
    await submit({ payload: { case: "commitCredential", value: { credentialUploadTicketId: ticket.ticketId, credentialReferenceId, providerId, displayName, kind } } });
  };
  return { connectionId: paired.connection.id, transport, options, submit, installCredential };
}
export type StandaloneTaskConnection = ReturnType<typeof connectStandaloneTask>;
