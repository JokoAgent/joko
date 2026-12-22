import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it.each(["model share", "token total"] as const)("keeps a shared Pi %s limit on its original member across two Homes without repeating the provider request", { timeout: 90_000 }, async limit => {
  const host = await RealPiSystemFixture.start({ taskSharing: true, providerUsage: { promptTokens: 7, completionTokens: 3 } });
  let recipient: RealPiSystemFixture | undefined;
  try {
    const { hostedAgent, providerSharing: sharing } = (await host.pair("Model owner")).clients;
    const initial = await hostedAgent.getHostedAgentSettings({});
    const computer = await hostedAgent.updateHostedAgentSettings({ expectedRevision: initial.settings!.revision,
      update: { case: "remoteControl", value: { enabled: true } } });
    const provider = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID };
    await hostedAgent.updateHostedAgentSettings({ expectedRevision: computer.settings!.revision,
      update: { case: "provider", value: { ...provider, enabled: true } } });
    const issued = await sharing.createProviderShareLink({ operationId: randomUUID(), ...provider, providerName: "Local Pi", owner: { name: "Owner" } });
    recipient = await RealPiSystemFixture.start({ taskSharing: true });
    const user = await recipient.pair("Original recipient"), home = user.clients.providerSharing;
    const { intent } = await home.applyProviderShare({ operationId: randomUUID(), link: issued.link, person: { name: "Original" } });
    const { share } = await sharing.decideProviderShareRequest({ operationId: randomUUID(), requestId: intent!.request!.requestId, approve: true });
    const member = share!.members[0]!;
    const saved = await sharing.setProviderShareModelAccess({ operationId: randomUUID(), shareId: share!.shareId, memberId: member.memberId,
      memberGeneration: member.generation, expectedRevision: share!.revision, access: contract.toRemoteModelAccess([REAL_PI_MODEL_ID]),
      budget: { basis: "member-input-output-7d", enabled: true, rules: [{ id: "original", modelId: REAL_PI_MODEL_ID, maxPercent: 35 }] } });
    const policy = limit === "model share" ? saved.share! : (await sharing.setProviderShareMemberTokenLimit({
      operationId: randomUUID(), shareId: share!.shareId, memberId: member.memberId, expectedRevision: saved.share!.revision,
      memberGeneration: saved.share!.members[0]!.generation, change: { case: "maxTokens", value: 10n }
    })).share!;
    const received = (await home.refreshProviderSharing({})).received[0]!;
    expect(received).toMatchObject({ shareId: share!.shareId, memberId: member.memberId, generation: policy.members[0]!.generation, state: "active" });
    const read = async () => (await home.getReceivedProviderShareInsights({ joinId: received.joinId, includeUsage: false })).insights!;
    const initialUsage = await read();
    expect(initialUsage.memberBudget).toMatchObject({ state: "empty", totalTokens: 0n, rules: [{ blocked: false }] });
    if (limit === "token total") expect(initialUsage.memberTokenLimit).toMatchObject({ state: "empty", usedTokens: 0n, limitTokens: 10n, blocked: false });
    else expect(initialUsage.memberTokenLimit).toBeUndefined();
    const backendId = received.backendId;
    await waitFor(async () => (await user.clients.backend.listBackends({})).backends.find(row => row.backendId === backendId),
      value => value?.health === contract.BackendHealth.HEALTHY, "the admitted shared Pi model", 20_000);
    const serverPath = join(recipient.workspaceDirectory, "member-project");
    await mkdir(serverPath);
    const mutate = async (payload: MessageInitShape<typeof contract.OperationMutationSchema>["payload"]) => {
      const op = await submit(user.clients.operation, user.connectionId, create(contract.OperationMutationSchema, { payload }));
      expect(op.state, op.error?.message).toBe(contract.OperationState.SUCCEEDED);
      return op;
    };
    const registered = await mutate({ case: "createTarget", value: { backendId, displayName: "Original project",
      workspace: { kind: contract.WorkspaceKind.USER_PROJECT, serverPath, createIfMissing: false } } });
    if (registered.result?.payload.case !== "target") throw new Error("Missing the recipient's project.");
    const { workspaceId, targetId } = registered.result.payload.value;
    await mutate({ case: "setWorkspaceTrust", value: { workspaceId, trusted: true } });
    const start = () => submit(user.clients.operation, user.connectionId,
      createSessionMutation({ backendId, targetId, providerId: provider.providerId, modelId: REAL_PI_MODEL_ID }));
    const task = await start();
    expect(task.state, task.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(task);
    const send = async (text: string) => {
      const generation = (await user.clients.session.getSession({ sessionId })).session!.version!.generation;
      const runId = queueRunIdFrom(await submit(user.clients.operation, user.connectionId, sendInputMutation(sessionId, generation, text)));
      const { run } = await waitFor(() => user.clients.run.getRun({ runId }), result =>
        result.run?.state === contract.RunState.SUCCEEDED || result.run?.state === contract.RunState.FAILED, "the original shared task result", 30_000);
      return run!;
    };
    const first = await send("Reply with a short greeting.");
    expect(first.state, first.error?.message).toBe(contract.RunState.SUCCEEDED);
    expect(host.providerRequests).toHaveLength(1);
    // First native use registers the source device. Read against that revision,
    // so the periodic refresh cannot invalidate an in-flight pre-registration proof.
    const owned = (await sharing.listProviderShares({})).owned.find(item => item.shareId === received.shareId)!;
    expect(owned.revision).toBeGreaterThan(policy.revision);
    const current = await waitFor(async () => (await home.refreshProviderSharing({})).received.find(item => item.joinId === received.joinId),
      row => row?.accessRevision === owned.revision, "the admitted device's share revision");
    expect(current).toMatchObject({ memberId: received.memberId, shareId: received.shareId, generation: received.generation, state: "active" });
    const view = await waitFor(read, value => value.memberBudget?.state === "recorded", "the original member's settled usage");
    expect(view).toMatchObject({ days: [], usageStatus: "disabled", memberBudget: { totalTokens: 10n,
      rules: [{ tokens: 10n, usedPercent: 100, blocked: true, rule: { modelId: REAL_PI_MODEL_ID, maxPercent: 35 } }] } });
    if (limit === "token total") expect(view.memberTokenLimit).toMatchObject({ state: "recorded", usedTokens: 10n, limitTokens: 10n, blocked: true });
    else expect(view.memberTokenLimit).toBeUndefined();
    const denied = { code: limit === "token total" ? "HOSTED_AGENT_MEMBER_TOKEN_LIMIT_PAUSED" : "HOSTED_AGENT_MEMBER_BUDGET_PAUSED", retryable: false,
      queueImpact: contract.StateImpact.UNCHANGED, workspaceImpact: contract.StateImpact.UNCHANGED,
      nativeSessionImpact: contract.StateImpact.UNCHANGED };
    expect(await send("Do not dispatch again.")).toMatchObject({ state: contract.RunState.FAILED, error: denied });
    expect(await start()).toMatchObject({ state: contract.OperationState.FAILED, error: denied });
    const after = await read();
    expect(after.memberBudget).toEqual(view.memberBudget);
    expect(after.memberTokenLimit).toEqual(view.memberTokenLimit);
    expect(host.providerRequests).toHaveLength(1);
    expect(recipient.providerRequests).toHaveLength(0);
  } finally {
    try { await recipient?.close({ removeRoot: true }); } finally { await host.close({ removeRoot: true }); }
  }
});
