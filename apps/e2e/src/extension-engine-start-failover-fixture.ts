import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { OperationState, StateImpact, type PluginEngineAccountPool } from "@joko/contracts";
import type { E2eClients } from "./connect-clients.js";
import type { RealPiSystemFixture } from "./real-pi-fixture.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

export async function exerciseEngineStartRefusals(fixture: RealPiSystemFixture, clients: E2eClients, authKey: string,
  connectionId: string, backendId: string, targetId: string) {
  const { backend: api } = clients;
  const read = async () => (await api.getPluginEngineAccounts({ backendId })).pool!;
  const select = (pool: PluginEngineAccountPool, operationId: string) => ({ backendId, operationId, expectedRevision: pool.revision, expectedAuthority: pool.authority });
  const selection = select(await read(), "add-backup-account"), login = { methodId: "token" };
  const { ticket } = await api.beginPluginEngineLoginInput({ selection, login });
  const upload = await fetch(new URL(ticket!.relativeEndpoint, fixture.baseUrl), { method: "PUT",
    headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: Buffer.from("backup-engine-input") });
  expect(upload.status).toBe(204);
  await api.managePluginEngineAccount({ selection, action: { case: "login", value: login }, credentialUploadTicketId: ticket!.ticketId });
  const backup = await waitFor(async () => (await api.getPluginEngineAccounts({ backendId, operationId: selection.operationId })).receipt,
    result => result?.state === "succeeded", "the separate backup account completed login");
  const before = (await read()).accounts.map(account => account.id);
  expect(before).toHaveLength(3);
  for (const [operationId, ids] of [["reorder-selected", [before[2]!, before[0]!]], ["restore-selected", [before[0]!, before[2]!]]] as const) {
    expect((await api.managePluginEngineAccount({ selection: select(await read(), operationId), action: { case: "reorder", value: { ids: [...ids] } } })).receipt?.state).toBe("succeeded");
    expect((await read()).accounts.map(account => account.id)).toEqual([ids[0], before[1], ids[1]]);
  }
  expect((await api.managePluginEngineAccount({ selection: select(await read(), "try-accounts-in-order"), action: { case: "strategy", value: "order" } })).receipt?.state).toBe("succeeded");
  const marker = join(fixture.workspaceDirectory, "engine-start-policy"), trace = join(fixture.workspaceDirectory, "engine-start-attempts");
  const create = (operationId?: string) => submit(clients.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: backendId, modelId: "default" }), operationId);
  await writeFile(marker, "lose-response");
  const unknown = await create("account-start-lost-ack");
  expect(unknown.state).toBe(OperationState.FAILED);
  expect(unknown.error?.nativeSessionImpact).toBe(StateImpact.MAY_HAVE_CHANGED);
  expect((await create("account-start-lost-ack")).error).toEqual(unknown.error);
  expect(await readFile(trace, "utf8")).toBe("Independent identity:lose-response\n");
  await writeFile(marker, "reject");
  const accepted = await create();
  expect(accepted.state, accepted.error?.message).toBe(OperationState.SUCCEEDED);
  const sessionId = sessionIdFrom(accepted);
  expect((await api.getPluginEngineAccounts({ backendId, sessionId })).pool).toMatchObject({ boundAccountId: backup!.accountId, accounts: [{ identity: "Backup identity" }] });
  expect(await readFile(trace, "utf8")).toBe("Independent identity:lose-response\nIndependent identity:reject\nBackup identity:accepted\n");
}

export async function exerciseEngineRelogin(fixture: RealPiSystemFixture, clients: E2eClients, authKey: string, backendId: string, accountId: string) {
  const api = clients.backend, pool = (await api.getPluginEngineAccounts({ backendId })).pool!;
  const selection = { backendId, operationId: "relogin-as-other-identity", expectedRevision: pool.revision, expectedAuthority: pool.authority };
  const login = { accountId, methodId: "token" };
  const { ticket } = await api.beginPluginEngineLoginInput({ selection, login });
  const upload = await fetch(new URL(ticket!.relativeEndpoint, fixture.baseUrl), { method: "PUT",
    headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: Buffer.from("backup-engine-input") });
  expect(upload.status).toBe(204);
  await api.managePluginEngineAccount({ selection, action: { case: "login", value: login }, credentialUploadTicketId: ticket!.ticketId });
  const result = await waitFor(() => api.getPluginEngineAccounts({ backendId, operationId: selection.operationId }),
    response => response.receipt?.state === "failed", "the original account rejected a different identity");
  expect(result.receipt).toMatchObject({ accountId, reason: "identity-mismatch" });
  expect((await api.getPluginEngineAccounts({ backendId, refresh: true })).pool?.accounts.find(row => row.id === accountId))
    .toMatchObject({ identity: "Independent identity", state: "identity-mismatch", signedInIdentity: "Backup identity" });
}
