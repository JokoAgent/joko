import { createHash, randomBytes, randomUUID } from "node:crypto";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import { expect } from "vitest";
import { createE2eClients } from "./connect-clients.js";
import { submit } from "./operations.js";
import type { RealPiSystemFixture } from "./real-pi-fixture.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const randomKey = () => randomBytes(32).toString("hex");

// Issue an original approval on the source, then claim it using a separately generated receiving key.
export async function preparePairedCredential(source: { origin: string; authKey: string; connectionId: string }, destination: RealPiSystemFixture) {
  const { origin, authKey, connectionId } = source;
  const owner = createE2eClients(origin, authKey);
  const state = contract.DeviceAuthorizationState;
  const anonymous = createE2eClients(origin).connection;
  const invitationId = randomUUID(), invitationSecret = randomKey(), requestId = randomUUID();
  const requesterSecret = randomKey(), receivingKey = randomKey(), deviceName = "Receiving review desktop";
  const { serverId } = await owner.connection.createDeviceAuthorizationInvitation({ invitationId, invitationSecretDigest: digest(invitationSecret) });
  const pending = await anonymous.requestDeviceAuthorization({ invitationId, invitationSecret, requesterSecret, requestId, deviceName,
    deviceKind: contract.DeviceKind.DESKTOP, platform: process.platform, authKeyDigest: digest(receivingKey) });
  expect(pending.authorization?.state).toBe(state.PENDING);
  const decision = (await owner.connection.listDeviceAuthorizations({})).authorizations.find(item => item.invitationId === invitationId);
  expect(decision).toMatchObject({ requestId, deviceName, userCode: pending.authorization!.userCode });
  await owner.connection.resolveDeviceAuthorization({ invitationId, requestId, decision: state.APPROVED });
  const claimed = await anonymous.claimDeviceAuthorization({ invitationId, requestId, requesterSecret });
  expect(claimed.authorization?.state).toBe(state.CLAIMED);
  const requester = createE2eClients(origin, receivingKey).settings;

  const credentials = createClient(contract.CredentialService, createConnectTransport({ baseUrl: origin, httpVersion: "1.1",
    interceptors: [next => request => { request.header.set("authorization", `Bearer ${authKey}`); return next(request); }] }));
  const kind = contract.CredentialKind.HEADER_SECRET;
  const ticket = (await credentials.beginCredentialUpload({ kind })).ticket!;
  const upload = new URL(ticket.relativeEndpoint, origin);
  expect(upload.origin).toBe(new URL(origin).origin);
  const secret = randomKey();
  const response = await fetch(upload, { method: "PUT", redirect: "error", body: Buffer.from(secret),
    headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" } });
  expect(response.ok).toBe(true);
  const apply = async (payload: MessageInitShape<typeof contract.OperationMutationSchema>["payload"]) => {
    const operation = await submit(owner.operation, connectionId, create(contract.OperationMutationSchema, { payload }));
    expect(operation.state, operation.error?.message).toBe(contract.OperationState.SUCCEEDED);
  };
  const credentialReferenceId = randomUUID();
  await apply({ case: "commitCredential", value: { credentialUploadTicketId: ticket.ticketId, credentialReferenceId, kind,
    displayName: "Original migration header" } });
  // This is a migration only. No request goes to the HTTPS service.
  const id = "desktop-approval", endpoint = "https://review-mcp.test/stream", displayName = "Original review service";
  await apply({ case: "upsertMcpServer", value: { mcpServerId: id, expectedRevision: { value: 0n },
    server: { displayName, enabled: false, transport: contract.McpTransport.HTTP_SSE,
      transportConfig: { case: "sse", value: { endpoint } },
      credentialBindings: [{ target: contract.McpCredentialTarget.HEADER, targetName: "Authorization", credentialReferenceId }] } } });
  const server = (await requester.getSetupSettingsOverrides({})).overrides?.mcpServers?.entries.find(row => row.mcpServerId === id);
  expect(server).toMatchObject({ endpoint, displayName, credentialsRequired: true });
  expect(Buffer.from(toBinary(contract.SetupMcpServerSchema, server!)).includes(secret)).toBe(false);

  const local = destination.application.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
    defaultDeviceName: deviceName, platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: randomBytes(32).toString("base64url") });
  destination.application.connections.confirmTrustedDesktopConnection(local.connection.id, local.authKey);
  const receiver = destination.clients(local.authKey).settings;
  const transferId = randomUUID();
  const { offer } = await receiver.prepareSetupMcpCredentialTransfer({ transferId, sourceServerId: serverId, server });
  expect(offer?.transferId).toBe(transferId);
  const code = createHash("sha256").update(toBinary(contract.SetupMcpCredentialOfferSchema, offer!, { writeUnknownFields: false }))
    .digest("hex").slice(0, 8).toUpperCase();
  const request = () => requester.requestSetupMcpCredentialTransfer({ offer });
  const checkPending = async () => {
    const result = await request();
    expect(result.sealed === undefined).toBe(true);
    expect(result.review).toMatchObject({ transferId, confirmationCode: code, requesterDeviceName: deviceName, state: contract.SetupMcpCredentialTransferState.PENDING });
    expect(destination.application.mcpRouter!.list().some(row => row.id === id)).toBe(false);
  };
  return {
    code, displayName, endpoint, deviceName, transferId, checkPending,
    containsSecret: (text: string) => text.includes(secret),
    async verifyReceipt() {
      const sealed = (await request()).sealed!;
      expect(sealed.ciphertext.byteLength).toBeGreaterThan(0);
      expect(Buffer.from(sealed.ciphertext).includes(secret)).toBe(false);
      const receipt = await receiver.applySetupMcpCredentialTransfer({ transferId, sealed });
      expect(receipt).toMatchObject({ transferId, mcpServerId: id });
      const imported = destination.application.mcpRouter!.get(id);
      expect(imported).toMatchObject({ enabled: false, state: "disabled", version: 1n, credentialBindings: [{ name: "Authorization", configured: true }] });
      const reference = imported.credentialBindings[0]!.credentialReferenceId;
      expect(reference !== credentialReferenceId && destination.application.credentials!.resolve(reference) === secret).toBe(true);
      expect(await receiver.applySetupMcpCredentialTransfer({ transferId, sealed })).toEqual(receipt);
    }
  };
}
