import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { expect } from "vitest";
import { EntityKind, OperationMutationSchema, OperationState, RunState, type PluginEngineAccountPool } from "@joko/contracts";
import { Code } from "@connectrpc/connect";
import type { E2eClients } from "./connect-clients.js";
import { waitFor } from "./fixture.js";
import { abortRunMutation, createSessionMutation, modelMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { exerciseEngineRelogin, exerciseEngineStartRefusals } from "./extension-engine-start-failover-fixture.js";

const secret = "private-fixture-input";
export const ACCOUNT_ENGINE_WORKER = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
let pending;
const respond = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (params.harnessId !== "fixture") throw new Error("Wrong engine.");
  const file = params.accountDir && join(params.accountDir, "identity");
  const browserState = params.accountDir && join(params.accountDir, "browser-state");
  const observed = browserState && existsSync(browserState) ? readFileSync(browserState, "utf8") : "";
  if (method === "accountStatus") {
    if (observed === "status-unavailable") return respond(id, null);
    if (observed === "quota-only") return respond(id, { state: "signed-out" });
    const name = file && existsSync(file) ? readFileSync(file, "utf8") : file ? undefined : "Original";
    return respond(id, { state: name && observed !== "signed-out" ? "signed-in" : "signed-out", identity: { name, token: "never-public" }, plan: "Plan", models: ["alpha", "beta", "gamma", "delta"],
      ...(observed === "verify" ? { verification: { url: "https://verify.example/identity" } } : {}),
      fingerprint: "never-return-this-" + name });
  }
  if (method === "usage" && (observed === "verify" || observed === "signed-out" || observed === "usage-unavailable")) return respond(id, null);
  if (method === "usage") return respond(id, { updatedAt: Date.now(), windows: [
    { label: "All models", remainingPercent: !file ? 0 : observed === "after-usage" ? 43.5 : 63.5, resetsAt: Date.now() + 120000, windowMinutes: 60 },
    { label: "Restricted model", models: ["restricted"], remainingPercent: 0 }
  ], balances: [{ currency: "USD", amount: "12.0000" }, { currency: "EUR", amount: "2.20" }], token: "never-public" });
  if (method === "accountLogin" && params.methodId === "token") {
    if (!file || !["${secret}", "backup-engine-input"].includes(params.secret)) return respond(id, { ok: false, error: "invalid-secret" });
    writeFileSync(file, params.secret === "${secret}" ? "Independent identity" : "Backup identity"); return respond(id, { ok: true });
  }
  if (method === "accountLogin" && !("secret" in params) && params.methodId === "web") { pending = id; return; }
  if (method === "accountLoginCancel") { respond(id, { ok: true }); if (pending) respond(pending, { ok: false, error: "cancelled" }); return; }
  throw new Error("Unexpected request.");
});
`;

export async function exerciseEngineAccounts(fixture: RealPiSystemFixture, owner: { clients: E2eClients; authKey: string; connectionId: string }, backendId: string, targetId: string) {
  const { clients, authKey, connectionId } = owner, api = clients.backend;
  const read = async () => (await api.getPluginEngineAccounts({ backendId, refresh: true })).pool!;
  const initial = await waitFor(async () => read().catch(() => undefined), pool => pool?.accounts[0]?.identity === "Original", "the approved account worker reported the original login");
  expect(initial!.accounts[0]).toMatchObject({ original: true, state: "limited", identity: "Original", models: { ids: ["alpha", "beta", "gamma", "delta"] },
    quota: { windows: [{ label: "All models", remainingPercent: 0 }, { label: "Restricted model", models: { ids: ["restricted"] } }],
      balances: [{ currency: "USD", amount: "12.0000" }, { currency: "EUR", amount: "2.20" }] } });
  expect((await api.getProvider({ backendId, providerId: backendId })).provider?.capabilities?.capabilities.map(item => item.name))
    .toEqual(expect.arrayContaining(["provider.engine_accounts", "provider.engine_account_usage"]));
  const select = (pool: PluginEngineAccountPool, operationId: string) => ({ backendId, expectedRevision: pool.revision, expectedAuthority: pool.authority, operationId });
  const selection = select(initial!, "add-independent-account"), login = {};
  const unknownMethod = { selection: select(initial!, "unavailable-engine-method"), login: { methodId: "unknown" } };
  await expect(api.beginPluginEngineLoginInput(unknownMethod)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await expect(api.managePluginEngineAccount({ selection: unknownMethod.selection, action: { case: "login", value: unknownMethod.login } }))
    .rejects.toMatchObject({ code: Code.FailedPrecondition });
  await expect(api.managePluginEngineAccount({ selection, action: { case: "login", value: login } }))
    .rejects.toMatchObject({ code: Code.FailedPrecondition });
  const { ticket } = await api.beginPluginEngineLoginInput({ selection, login });
  const upload = await fetch(new URL(ticket!.relativeEndpoint, fixture.baseUrl), {
    method: "PUT", headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: Buffer.from(secret)
  });
  expect(upload.status).toBe(204);
  const add = { selection, action: { case: "login" as const, value: login }, credentialUploadTicketId: ticket!.ticketId };
  const pending = (await api.managePluginEngineAccount(add)).receipt!;
  expect(pending.state).toBe("pending");
  const stale = select(initial!, "stale-change");
  const done = await waitFor(async () => (await api.getPluginEngineAccounts({ backendId, operationId: selection.operationId })).receipt,
    result => result?.state !== "pending", "the plugin confirmed sign-in");
  expect(done).toMatchObject({ state: "succeeded", accountId: pending.accountId });
  expect((await api.managePluginEngineAccount(add)).receipt).toEqual(done);
  expect(JSON.stringify(fixture.application.store.getOperation(selection.operationId), (_, val) => typeof val === "bigint" ? val.toString() : val)).not.toContain(secret);
  const other = await fixture.pair("Other receipt owner");
  await expect(other.clients.backend.getPluginEngineAccounts({ backendId, operationId: selection.operationId })).rejects.toMatchObject({ code: Code.NotFound });
  const pool = await read();
  expect(pool.accounts).toHaveLength(2);
  expect(pool.accounts[1]).toMatchObject({ id: done!.accountId, identity: "Independent identity", quota: { windows: [{ remainingPercent: 63.5 }, { remainingPercent: 0 }] } });
  const browserState = join(fixture.rootDirectory, "data", "extension-acp", "accounts", backendId, done!.accountId, "browser-state");
  const watching = new AbortController();
  const changes = other.clients.backend.watchPluginEngineAccounts({ backendId, providerId: backendId }, {
    signal: AbortSignal.any([watching.signal, AbortSignal.timeout(25_000)])
  })[Symbol.asyncIterator]();
  try {
    expect((await changes.next()).value?.pool).toEqual(pool);
    expect(pool.canRefreshUsage).toBe(true);
    for (const [nativeState, expectedState] of [
      ["verify", "verification-required"], ["signed-out", "signed-out"], ["ready", "signed-in"], ["usage-unavailable", "signed-in"]
    ] as const) {
      await writeFile(browserState, nativeState);
      const refreshed = (await api.getPluginEngineAccounts({ backendId, refreshAccountId: done!.accountId })).pool!;
      expect(refreshed.accounts[0]?.quota?.observedAt).toEqual(pool.accounts[0]?.quota?.observedAt);
      const checked = refreshed.accounts.find(account => account.id === done!.accountId)!;
      expect(checked.state).toBe(expectedState);
      expect(checked.verificationUrl).toBe(nativeState === "verify" ? "https://verify.example/identity" : "");
      expect(checked.quota?.windows[0]?.remainingPercent).toBe(nativeState === "ready" ? 63.5 : undefined);
      expect((await changes.next()).value?.pool).toEqual(refreshed);
      if (expectedState !== "signed-in") {
        await expect(api.getPluginEngineAccounts({ backendId, refreshUsageAccountId: done!.accountId })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      }
    }
    await writeFile(browserState, "quota-only");
    const refreshedUsage = (await api.getPluginEngineAccounts({ backendId, refreshUsageAccountId: done!.accountId })).pool!;
    expect(refreshedUsage.accounts[0]).toEqual(pool.accounts[0]);
    expect(refreshedUsage.accounts[1]).toMatchObject({ id: done!.accountId, state: "signed-in", identity: "Independent identity",
      quota: { windows: [{ remainingPercent: 63.5 }, { remainingPercent: 0 }] } });
    expect((await changes.next()).value?.pool).toEqual(refreshedUsage);
    await writeFile(browserState, "ready");
    const observedConnection = (await clients.connection.getConnection({ connectionId: other.connectionId })).connection!;
    const loggedOut = await submit(clients.operation, connectionId, create(OperationMutationSchema, {
      preconditions: [{ entity: { kind: EntityKind.CONNECTION, id: other.connectionId }, expectedRevision: observedConnection.version?.revision }],
      payload: { case: "logoutConnection", value: { connectionId: other.connectionId } }
    }));
    expect(loggedOut.state, loggedOut.error?.message).toBe(OperationState.SUCCEEDED);
    await expect(changes.next()).rejects.toMatchObject({ code: Code.Aborted });
    await expect(other.clients.backend.watchPluginEngineAccounts({ backendId })[Symbol.asyncIterator]().next())
      .rejects.toMatchObject({ code: Code.Unauthenticated });
  } finally { watching.abort(); }
  expect(JSON.stringify(pool, (_, val) => typeof val === "bigint" ? val.toString() : val)).not.toMatch(/never-public|never-return-this|private-fixture-input|accountDir/u);
  await expect(api.managePluginEngineAccount({ selection: stale, action: { case: "removeAccountId", value: done!.accountId } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
  const browser = select(pool, "start-engine-browser");
  expect((await api.managePluginEngineAccount({ selection: browser, action: { case: "login", value: { methodId: "web" } } })).receipt?.state).toBe("pending");
  expect((await api.managePluginEngineAccount({ selection: select(pool, "cancel-engine-browser"), action: { case: "cancelLoginId", value: browser.operationId } })).receipt?.state).toBe("succeeded");
  expect((await api.getPluginEngineAccounts({ backendId, operationId: browser.operationId })).receipt?.state).toBe("cancelled");
  expect(await readdir(join(fixture.rootDirectory, "data", "extension-acp", "accounts", backendId))).toEqual([done!.accountId]);
  expect((await api.managePluginEngineAccount({ selection: select(pool, "limit-one-task"), action: { case: "configure", value: {
    accountId: done!.accountId, paused: false, concurrencyLimit: 1 } } })).receipt?.state).toBe("succeeded");
  const created = await submit(clients.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: backendId, modelId: "default", displayName: "Isolated account" }));
  expect(created.state, created.error?.message).toBe(OperationState.SUCCEEDED);
  const sessionId = sessionIdFrom(created);
  const bound = (await api.getPluginEngineAccounts({ backendId, sessionId })).pool!;
  expect(bound.boundAccountId).toBe(done!.accountId);
  expect(bound.accounts).toMatchObject([{ id: done!.accountId, running: 0, concurrencyLimit: 1 }]);
  await expect(api.getPluginEngineAccounts({ backendId, sessionId, refreshUsageAccountId: "default" }))
    .rejects.toMatchObject({ code: Code.FailedPrecondition });
  const taskUsage = await api.getPluginEngineAccounts({ backendId, sessionId, refreshUsageAccountId: done!.accountId });
  expect(taskUsage.pool?.accounts).toMatchObject([{ id: done!.accountId, identity: "Independent identity",
    quota: { windows: [{ remainingPercent: 63.5 }, { remainingPercent: 0 }] } }]);
  expect(await readFile(join(fixture.workspaceDirectory, "engine-identities"), "utf8")).toBe("Independent identity\n");
  const prompt = async (target: E2eClients, input: string, id = sessionId) => {
    const { session } = await target.session.getSession({ sessionId: id });
    return queueRunIdFrom(await submit(target.operation, connectionId, sendInputMutation(id, session!.version!.generation, input)));
  };
  const terminal = (target: E2eClients, runId: string) => waitFor(() => target.run.getRun({ runId }),
    result => [RunState.SUCCEEDED, RunState.FAILED, RunState.ABORTED].some(state => state === result.run?.state), "the account-bound native run settled");
  const activeRun = await prompt(clients, "cancel-check");
  await waitFor(() => clients.session.listSessionTimeline({ sessionId }), result => result.events.some(event =>
    event.identity?.runId === activeRun && event.payload?.kind.case === "toolCallStarted"), "the task occupied the only available slot");
  expect((await api.getPluginEngineAccounts({ backendId, sessionId })).pool?.accounts).toMatchObject([{ running: 1 }]);
  const full = await submit(clients.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: backendId, modelId: "alpha" }));
  expect(full.state).toBe(OperationState.FAILED);
  await expect(api.managePluginEngineAccount({ selection: select(bound, "remove-active-account"), action: {
    case: "removeAccountId", value: done!.accountId } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect((await api.getPluginEngineAccounts({ backendId, operationId: "remove-active-account" })).receipt?.state).toBe("failed");
  expect((await submit(clients.operation, connectionId, abortRunMutation(activeRun))).state).toBe(OperationState.SUCCEEDED);
  expect((await terminal(clients, activeRun)).run?.state).toBe(RunState.ABORTED);
  const limited = await terminal(clients, await prompt(clients, "fixture-account-limit"));
  expect(limited.run?.state).toBe(RunState.FAILED);
  expect(limited.run?.error).toMatchObject({ code: "ACP_MODEL_LIMITED", retryable: false });
  expect(limited.run?.error?.usageResetAt?.seconds).toBeGreaterThan(BigInt(Math.floor(Date.now() / 1000)));
  expect(limited.run?.error?.providerHttpStatus).toBeUndefined();
  expect(limited.run?.error?.message).not.toContain("private-native-text");
  await fixture.close({ removeRoot: false });
  let reopened = await RealPiSystemFixture.start({ rootDirectory: fixture.rootDirectory });
  try {
    const restored = reopened.clients(authKey);
    const catalog = reopened.application.extensionCatalog!;
    expect(catalog.snapshot().recoveredFromCorruption).toBe(false);
    expect(catalog.approvedTaskEngines().map(item => ({ id: item.engine.id, accounts: !!item.accountAuthority }))).toEqual([{ id: "fixture", accounts: true }]);
    const result = await restored.backend.getPluginEngineAccounts({ backendId, sessionId, refresh: true });
    expect(result.pool?.boundAccountId).toBe(done!.accountId);
    expect(result.pool?.accounts.find(account => account.id === done!.accountId)?.identity).toBe("Independent identity");
    expect((await restored.backend.getPluginEngineAccounts({ backendId, operationId: selection.operationId })).receipt).toEqual(done);
    const cooled = await submit(restored.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: backendId, modelId: "alpha" }));
    expect(cooled.state).toBe(OperationState.FAILED);
    const retried = (await terminal(restored, await prompt(restored, "no-stop"))).run;
    expect(retried?.state, retried?.error?.message).toBe(RunState.SUCCEEDED);
    const switched = await submit(restored.operation, connectionId, modelMutation(sessionId, backendId, "beta", "", false));
    expect(switched.state, switched.error?.message).toBe(OperationState.SUCCEEDED);
    const { run } = await terminal(restored, await prompt(restored, "no-stop"));
    expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
    expect(await readFile(join(reopened.workspaceDirectory, "engine-identities"), "utf8")).toBe("Independent identity\nIndependent identity\n");
    expect(await readFile(join(reopened.workspaceDirectory, "acp-launches.txt"), "utf8")).toBe("new\nload\n");
    const accountId = done!.accountId;
    const providerPool = async (providerId: string) => (await restored.backend.getPluginEngineAccounts({ backendId, providerId })).pool!;
    const selected = (pool: PluginEngineAccountPool, id: string) => ({ ...select(pool, id), providerId: pool.providerId });
    expect((await restored.backend.managePluginEngineAccount({ selection: selected(await providerPool(backendId), "separate-provider"), action: {
      case: "place", value: { accountId } } })).receipt?.state).toBe("succeeded");
    const main = await providerPool(backendId), split = main.providers.find(provider => provider.id !== backendId)!.id;
    expect(main.accounts.map(account => account.id)).toEqual(["default"]);
    expect((await providerPool(split)).accounts.map(account => account.id)).toEqual([accountId]);
    await expect(restored.backend.managePluginEngineAccount({ selection: selected(main, "wrong-provider"), action: { case: "removeAccountId", value: accountId } }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    const named = () => restored.backend.listProviders({ backendId, page: { pageSize: 100 } });
    await waitFor(named, result => result.providers.some(provider => provider.providerId === split), "the separate provider appeared in the formal model catalog");
    const splitLogin = selected(await providerPool(split), "start-split-login");
    expect((await restored.backend.managePluginEngineAccount({ selection: splitLogin, action: { case: "login", value: { methodId: "web" } } })).receipt?.state).toBe("pending");
    expect((await restored.backend.getPluginEngineAccounts({ backendId, operationId: splitLogin.operationId })).receipt).toBeUndefined();
    expect((await restored.backend.getPluginEngineAccounts({ backendId, providerId: backendId, operationId: splitLogin.operationId })).receipt).toBeUndefined();
    await expect(restored.backend.managePluginEngineAccount({ selection: { ...splitLogin, providerId: backendId },
      action: { case: "login", value: { methodId: "web" } } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await restored.backend.managePluginEngineAccount({ selection: splitLogin,
      action: { case: "login", value: { methodId: "web" } } })).receipt?.state).toBe("pending");
    expect((await restored.backend.managePluginEngineAccount({ selection: selected(await providerPool(backendId), "cancel-wrong-provider"),
      action: { case: "cancelLoginId", value: splitLogin.operationId } })).receipt).toMatchObject({ state: "failed", reason: "login-unavailable" });
    expect((await restored.backend.getPluginEngineAccounts({ backendId, providerId: split, operationId: splitLogin.operationId })).receipt?.state).toBe("pending");
    expect((await restored.backend.managePluginEngineAccount({ selection: selected(await providerPool(split), "cancel-right-provider"),
      action: { case: "cancelLoginId", value: splitLogin.operationId } })).receipt?.state).toBe("succeeded");
    const splitTask = await submit(restored.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: split, modelId: "default" }));
    expect(splitTask.state, splitTask.error?.message).toBe(OperationState.SUCCEEDED);
    const splitSession = sessionIdFrom(splitTask);
    expect((await restored.session.getSession({ sessionId: splitSession })).session?.model?.model?.providerId).toBe(split);
    expect((await terminal(restored, await prompt(restored, "no-stop", splitSession))).run?.state).toBe(RunState.SUCCEEDED);
    expect((await restored.backend.managePluginEngineAccount({ selection: selected(await providerPool(split), "set-provider-strategy"),
      action: { case: "strategy", value: "order" } })).receipt?.state).toBe("succeeded");
    expect((await providerPool(split)).strategy).toBe("order");
    const merge = { selection: selected(await providerPool(split), "merge-to-main"), action: { case: "mergeIntoProviderId" as const, value: backendId } };
    const merged = (await restored.backend.managePluginEngineAccount(merge)).receipt;
    expect(merged?.state).toBe("succeeded");
    await waitFor(named, result => !result.providers.some(provider => provider.providerId === split), "the merged provider left the new task catalog");
    const alias = (await restored.backend.getPluginEngineAccounts({ backendId, providerId: split, sessionId: splitSession })).pool!;
    expect(alias).toMatchObject({ providerId: split, boundAccountId: accountId, accounts: [{ id: accountId, identity: "Independent identity" }] });
    await expect(providerPool(split)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await restored.backend.managePluginEngineAccount(merge)).receipt).toEqual(merged);
    await expect(submit(restored.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: split, modelId: "default" })))
      .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: "The selected model is not advertised by this Backend instance." });
    expect((await restored.backend.getPluginEngineAccounts({ backendId, providerId: split, sessionId: splitSession })).pool)
      .toMatchObject({ providerId: split, boundAccountId: accountId, accounts: [{ id: accountId }] });
    const continued = (await terminal(restored, await prompt(restored, "no-stop", splitSession))).run;
    expect(continued?.state, continued?.error?.message).toBe(RunState.SUCCEEDED);
    expect((await providerPool(backendId)).accounts.map(account => account.id)).toContain(accountId);
    expect((await terminal(restored, await prompt(restored, "record the original account's notes", splitSession))).run?.state).toBe(RunState.SUCCEEDED);
    const originalBinding = reopened.application.store.getSession(splitSession).descriptor.binding;
    await exerciseEngineStartRefusals(reopened, restored, authKey, connectionId, backendId, targetId);
    const handoffRun = await terminal(restored, await prompt(restored, "check-account-handoff-once", splitSession));
    expect(handoffRun.run?.state, [handoffRun.run?.error?.message,
      ...reopened.application.store.listDiagnostics({ component: "plugin_engine_account_handoff", limit: 3 }).map(row => row.message)].join(" ")).toBe(RunState.SUCCEEDED);
    const moved = (await restored.backend.getPluginEngineAccounts({ backendId, sessionId: splitSession })).pool!;
    expect(moved).toMatchObject({ providerId: split, accounts: [{ identity: "Backup identity" }] });
    expect(moved.boundAccountId).not.toBe(accountId);
    const replacement = reopened.application.store.getSession(splitSession).descriptor.binding;
    expect(replacement.generation).toBeGreaterThan(originalBinding.generation);
    expect(replacement.nativeSessionId).not.toBe(originalBinding.nativeSessionId);
    const trace = join(reopened.workspaceDirectory, "engine-handoff-prompts");
    const first = JSON.parse((await readFile(trace, "utf8")).trim()) as { prompt: string; nativeId: string };
    expect(first.nativeId).toBe(replacement.nativeSessionId);
    expect(first.prompt).toContain("record the original account's notes");
    expect(first.prompt).toMatch(/check-account-handoff-once$/u);
    expect(first.prompt).not.toContain(secret);
    await exerciseEngineRelogin(reopened, restored, authKey, backendId, accountId);
    await reopened.close({ removeRoot: false });
    reopened = await RealPiSystemFixture.start({ rootDirectory: fixture.rootDirectory });
    const afterMove = reopened.clients(authKey);
    expect((await afterMove.backend.getPluginEngineAccounts({ backendId, sessionId: splitSession })).pool)
      .toMatchObject({ providerId: split, boundAccountId: moved.boundAccountId, accounts: [{ identity: "Backup identity" }] });
    expect((await afterMove.backend.getPluginEngineAccounts({ backendId, sessionId, refresh: true })).pool?.accounts)
      .toMatchObject([{ id: accountId, identity: "Independent identity", state: "identity-mismatch", signedInIdentity: "Backup identity" }]);
    const resumed = await terminal(afterMove, await prompt(afterMove, "check-account-handoff-again", splitSession));
    expect(resumed.run?.state, resumed.run?.error?.message).toBe(RunState.SUCCEEDED);
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { prompt: string; nativeId: string });
    expect(requests).toEqual([first, { nativeId: replacement.nativeSessionId, prompt: "check-account-handoff-again" }]);
    const disabled = (await afterMove.backend.getPluginEngineAccounts({ backendId })).pool!;
    expect((await afterMove.backend.managePluginEngineAccount({ selection: selected(disabled, "pause-only-available-account"), action: {
      case: "configure", value: { accountId: moved.boundAccountId!, paused: true } } })).receipt?.state).toBe("succeeded");
    const unavailable = await terminal(afterMove, await prompt(afterMove, "check-account-handoff-without-an-account", splitSession));
    expect(unavailable.run).toMatchObject({ state: RunState.FAILED, error: { code: "ACP_ACCOUNT_UNAVAILABLE" } });
    expect((await readFile(trace, "utf8")).trim().split("\n")).toHaveLength(2);
  } finally { await reopened.close({ removeRoot: true }); }
}
