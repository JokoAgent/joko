import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { expect } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { fixtureEngineAccounts } from "./extension-acp-paired-fixture.js";
import { waitFor } from "./fixture.js";
import { archiveMutation, createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

export async function exerciseSharedAcpQuota(model: RealPiSystemFixture, modelOwner: PairedClient, backendId: string, localTargetId: string) {
  const { addAccount, selectionFor } = fixtureEngineAccounts(model, modelOwner, backendId);
  const independent = await addAccount("shared-engine-login", "private-fixture-input");
  const local = await submit(modelOwner.clients.operation, modelOwner.connectionId, createSessionMutation({ backendId, targetId: localTargetId, providerId: backendId, modelId: "default" }));
  expect(local.state, local.error?.message).toBe(contract.OperationState.SUCCEEDED);
  const { hostedAgent, providerSharing: sharing } = modelOwner.clients;
  const settings = await hostedAgent.getHostedAgentSettings({});
  const computer = await hostedAgent.updateHostedAgentSettings({ expectedRevision: settings.settings!.revision, update: { case: "remoteControl", value: { enabled: true } } });
  const provider = { backendId, providerId: backendId };
  await hostedAgent.updateHostedAgentSettings({ expectedRevision: computer.settings!.revision, update: { case: "provider", value: { ...provider, enabled: true } } });
  const issued = await sharing.createProviderShareLink({ operationId: "offer-plugin", ...provider, providerName: "Shared plugin", owner: { name: "Model owner" } });
  let recipient = await RealPiSystemFixture.start({ taskSharing: true });
  let releaseTask: (() => Promise<unknown>) | undefined;
  try {
    let user = await recipient.pair("Recipient"), home = user.clients.providerSharing;
    const { intent } = await home.applyProviderShare({ operationId: "request-plugin", link: issued.link, person: { name: "Project owner" } });
    const approved = await sharing.decideProviderShareRequest({ operationId: "approve-plugin", requestId: intent!.request!.requestId, approve: true });
    const received = (await home.refreshProviderSharing({})).received[0]!;
    expect(received).toMatchObject({ shareId: issued.share!.shareId, state: "active" });
    const read = async () => (await home.getReceivedProviderShareInsights({ joinId: received.joinId })).insights!;
    const inspect = () => {
      const { connections, providerSharing } = recipient.application;
      const connection = connections.authenticate(`Bearer ${user.authKey}`);
      return providerSharing!.home.insights(received.joinId, false, {
        deviceId: connection.deviceId, signal: new AbortController().signal, assertCurrent: () => connections.fence(connection)
      }, { singleAccountOnly: true, cachedQuotaOnly: true, quotaModelId: "alpha" });
    };
    expect(await read()).toMatchObject({ quotaStatus: "disabled", accounts: [] });
    await sharing.setProviderShareVisibility({ operationId: "open-quota", shareId: received.shareId,
      expectedRevision: approved.share!.revision, visibility: { quota: true, usage: false } });
    await home.refreshProviderSharing({});
    const shown = await read();
    expect(shown).toMatchObject({ quotaStatus: "ready", usageStatus: "disabled", quotaPartial: false,
      accounts: [{ state: "ready", usage: { providerId: "shared-provider", credits: { balance: "12.0000", currencyCode: "USD" } } },
        { state: "ready", usage: { providerId: "shared-provider", credits: { balance: "12.0000", currencyCode: "USD" } } }] });
    expect(shown.accounts.map(row => row.usage?.buckets.map(bucket => [bucket.displayName, bucket.primaryWindow?.usedPercent])))
      .toEqual([[["All models", 100], ["Restricted model", 100]], [["All models", 36.5], ["Restricted model", 100]]]);
    expect(await inspect()).toMatchObject({ quotaStatus: "unavailable", accounts: [] });
    const publicView = JSON.stringify(shown, (_, value) => typeof value === "bigint" ? value.toString() : value);
    for (const hidden of [independent.accountId, "Independent identity", "private-fixture-input", "never-public", "never-return-this", "EUR", backendId]) expect(publicView).not.toContain(hidden);

    const remoteBackend = await waitFor(async () => (await user.clients.backend.listBackends({})).backends.find(row => row.backendId === received.backendId),
      value => value?.health === contract.BackendHealth.HEALTHY, "the admitted guest plugin model in the recipient's task picker", 20_000);
    const projectPath = join(recipient.workspaceDirectory, "shared-project");
    await mkdir(projectPath); await writeFile(join(projectPath, "proof.txt"), "only-on-project");
    const mutate = async (payload: MessageInitShape<typeof contract.OperationMutationSchema>["payload"]) => {
      const op = await submit(user.clients.operation, user.connectionId, create(contract.OperationMutationSchema, { payload }));
      expect(op.state, op.error?.message).toBe(contract.OperationState.SUCCEEDED); return op;
    };
    const registered = await mutate({ case: "createTarget", value: { backendId: remoteBackend!.backendId, displayName: "Recipient's project",
      workspace: { kind: contract.WorkspaceKind.USER_PROJECT, serverPath: projectPath, createIfMissing: false } } });
    if (registered.result?.payload.case !== "target") throw Error("The shared plugin project was not registered.");
    const { workspaceId, targetId } = registered.result.payload.value;
    await mutate({ case: "setWorkspaceTrust", value: { workspaceId, trusted: true } });
    const task = await submit(user.clients.operation, user.connectionId, createSessionMutation({ backendId: remoteBackend!.backendId,
      targetId, providerId: backendId, modelId: "alpha", permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS }));
    expect(task.state, task.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(task);
    releaseTask = () => submit(user.clients.operation, user.connectionId, archiveMutation(sessionId, true));
    const send = async (text: string) => {
      const generation = (await user.clients.session.getSession({ sessionId })).session!.version!.generation;
      const runId = queueRunIdFrom(await submit(user.clients.operation, user.connectionId, sendInputMutation(sessionId, generation, text)));
      const { run } = await waitFor(() => user.clients.run.getRun({ runId }), result => [contract.RunState.SUCCEEDED, contract.RunState.FAILED].some(state => state === result.run?.state),
        "the guest's original task receipt", 30_000);
      expect(run?.state, run?.error?.message).toBe(contract.RunState.SUCCEEDED);
    };
    const audit = async () => (await readFile(join(model.rootDirectory, "acp-hosted-audit"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as {
      method: string; guest: boolean; account: string; id: string; text?: string; localProjectFile?: boolean;
    }).filter(row => row.guest);
    await send("guest task");
    expect((await submit(user.clients.operation, user.connectionId, archiveMutation(sessionId, true))).state).toBe(contract.OperationState.SUCCEEDED);
    await recipient.close({ removeRoot: false });
    recipient = await RealPiSystemFixture.start({ taskSharing: true, rootDirectory: recipient.rootDirectory, port: Number(new URL(recipient.baseUrl).port),
      persistedProviderPort: recipient.providerPort });
    user = { ...user, clients: recipient.clients(user.authKey) }; home = user.clients.providerSharing;
    expect((await home.refreshProviderSharing({})).received).toMatchObject([{ joinId: received.joinId, state: "active" }]);
    expect((await read()).accounts).toHaveLength(2);
    expect((await user.clients.backend.listBackends({})).backends.find(row => row.backendId === received.backendId)?.health).toBe(contract.BackendHealth.HEALTHY);
    expect((await submit(user.clients.operation, user.connectionId, archiveMutation(sessionId, false))).state).toBe(contract.OperationState.SUCCEEDED);
    await send("after restart");
    const trace = await audit();
    expect(trace).toMatchObject([{ method: "session/new", account: independent.accountId, localProjectFile: false },
      { method: "session/prompt", account: independent.accountId, text: "guest task" },
      { method: "session/load", account: independent.accountId, localProjectFile: false },
      { method: "session/prompt", account: independent.accountId, text: "after restart" }]);
    expect(new Set(trace.map(row => row.id)).size).toBe(1);
    expect((await submit(user.clients.operation, user.connectionId, archiveMutation(sessionId, true))).state).toBe(contract.OperationState.SUCCEEDED);
    releaseTask = undefined;
    expect((await modelOwner.clients.backend.managePluginEngineAccount({ selection: await selectionFor("pause-shared-account"),
      action: { case: "configure", value: { accountId: independent.accountId, paused: true } } })).receipt?.state).toBe("succeeded");
    expect((await read()).accounts.map(row => row.usage?.primaryWindow?.usedPercent)).toEqual([100]);
    expect(await inspect()).toMatchObject({ quotaStatus: "ready", accounts: [{ state: "ready", usage: {
      credits: { balance: "12.0000", currencyCode: "USD" },
      buckets: [{ displayName: "All models", scoped: false, primaryWindow: { usedPercent: 100 } }]
    } }] });
    const current = (await sharing.listProviderShares({})).owned.find(row => row.shareId === received.shareId)!;
    const closed = await sharing.setProviderShareVisibility({ operationId: "close-quota", shareId: received.shareId, expectedRevision: current.revision, visibility: { quota: false, usage: false } });
    await home.refreshProviderSharing({});
    expect(await read()).toMatchObject({ quotaStatus: "disabled", accounts: [] });
    expect(await inspect()).toMatchObject({ quotaStatus: "disabled", accounts: [] });
    const restricted = await sharing.setProviderShareModelAccess({ operationId: "restrict-plugin-models", shareId: received.shareId, memberId: received.memberId,
      expectedRevision: closed.share!.revision, memberGeneration: received.generation, access: { modelIds: ["alpha"] } });
    const member = restricted.share!.members.find(row => row.memberId === received.memberId)!;
    expect(member.generation).toBeGreaterThan(received.generation);
    await home.refreshProviderSharing({});
    expect((await user.clients.backend.listModels({ backendId: received.backendId })).models.map(row => row.key?.modelId)).toEqual(["alpha"]);
    await sharing.setProviderShareMember({ operationId: "revoke-plugin", shareId: received.shareId, memberId: received.memberId,
      generation: member.generation, action: "remove" });
    expect((await home.refreshProviderSharing({})).received).toMatchObject([{ joinId: received.joinId, state: "removed", models: [] }]);
    await expect(read()).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await user.clients.backend.getBackend({ backendId: received.backendId })).backend?.health).toBe(contract.BackendHealth.UNAVAILABLE);
    expect((await user.clients.backend.listBackends({})).backends.find(row => row.backendId === received.backendId)?.health).toBe(contract.BackendHealth.UNAVAILABLE);
    expect((await user.clients.backend.listModels({ backendId: received.backendId })).models.map(row => row.key?.modelId)).toEqual([]);
    expect((await user.clients.backend.listProviders({ backendId: received.backendId })).providers.map(row => row.providerId)).toEqual([]);
    await recipient.close({ removeRoot: false });
    recipient = await RealPiSystemFixture.start({ taskSharing: true, rootDirectory: recipient.rootDirectory, port: Number(new URL(recipient.baseUrl).port),
      persistedProviderPort: recipient.providerPort });
    expect(recipient.application.store.getBackend(received.backendId).descriptor.models).toEqual([]);
    const reopened = recipient.clients(user.authKey);
    expect((await reopened.backend.listModels({ backendId: received.backendId })).models).toEqual([]);
    await expect(reopened.providerSharing.getReceivedProviderShareInsights({ joinId: received.joinId })).rejects.toMatchObject({ code: Code.PermissionDenied });
  } finally {
    await releaseTask?.().catch(() => undefined);
    await recipient.close({ removeRoot: true });
  }
}
