import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, writePrivateFixture } from "@joko/testkit";
import { expect } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { waitFor } from "./fixture.js";
import { archiveMutation, createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

export function pairedAcpEngine(root: string, guestWorkspace = false) {
  return `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
const audit = ${JSON.stringify(join(root, "acp-hosted-audit"))};
const remote = process.argv.includes("--joko-remote-workspace"), account = process.argv[process.argv.indexOf("--joko-account-dir") + 1];
const sessions = join(account, "native-history");
let nativeId, server, cwd, model = "alpha";
const config = () => [{ id: "model", category: "model", type: "select", currentValue: model, options: ["alpha", "beta"].map(value => ({ value, name: value })) }];
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const guest = process.argv.includes("--joko-guest-workspace");
const log = (method, extra = {}) => appendFileSync(audit, JSON.stringify({ method, remote, guest, id: nativeId, account: basename(account), ...extra }) + "\\n");
async function mcp(method, params, id, authorized = true) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (authorized) headers.authorization = server.headers.find(header => header.name === "Authorization").value;
  const answer = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params, id }) });
  if (!authorized) return answer.status;
  if (!answer.ok) throw Error("Workspace MCP failed " + answer.status);
  const result = await answer.json(); if (result.error || result.result?.isError) throw Error("Source tool refused " + method + ":" + JSON.stringify(result)); return result.result;
}
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line);
  try {
    if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    if (method === "session/new" || method === "session/load") {
      cwd = params.cwd; server = params.mcpServers.find(item => item.name === "joko_source_exec");
      if (remote !== !!server || guest !== (remote && ${guestWorkspace}) || !["Independent identity", "Backup identity"].includes(readFileSync(join(account, "identity"), "utf8"))) throw Error("Wrong task authority");
      if (method === "session/new") { nativeId = randomUUID(); appendFileSync(sessions, nativeId + "\\n"); }
      else { nativeId = params.sessionId; if (!readFileSync(sessions, "utf8").split("\\n").includes(nativeId)) throw Error("Wrong account for native resume"); }
      log(method, { localProjectFile: existsSync(join(cwd, "proof.txt")) }); return send({ id, result: { sessionId: nativeId, configOptions: config() } });
    }
    if (method === "session/set_config_option") { model = params.value; return send({ id, result: { configOptions: config() } }); }
    if (method !== "session/prompt") return;
    if (params.sessionId !== nativeId) throw Error("Wrong native prompt owner");
    const text = params.prompt.at(-1)?.text;
    const denied = await mcp("tools/list", {}, 1, false);
    await mcp("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } }, 2);
    const listed = await mcp("tools/list", {}, 3);
    const read = await mcp("tools/call", { name: "Read", arguments: { file_path: join(cwd, "proof.txt") } }, 4);
    const shell = await mcp("tools/call", { name: "Bash", arguments: { command: "echo acp-project-shell" } }, 5);
    const result = JSON.stringify([read.content, shell.content]);
    if (denied !== 403 || !listed.tools.some(tool => tool.name === "Write") || !result.includes("only-on-project") || !result.includes("acp-project-shell")) throw Error("Missing execution proof");
    log(method, { text, prompt: params.prompt.map(part => part.text).join(" "), note: params.prompt.some(part => part.text?.includes("joko_source_exec")) });
    send({ method: "session/update", params: { sessionId: nativeId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Project proof " + text } } } });
    send({ id, result: { stopReason: "end_turn" } });
  } catch (error) { log("error", { message: String(error) }); send({ id, error: { code: -32603, message: "The fixture rejected the call" } }); }
});
`;
}

export function fixtureEngineAccounts(model: RealPiSystemFixture, modelOwner: PairedClient, backendId: string) {
  const api = modelOwner.clients.backend;
  const selectionFor = async (operationId: string) => {
    const pool = (await api.getPluginEngineAccounts({ backendId })).pool!;
    return { backendId, expectedRevision: pool.revision, expectedAuthority: pool.authority, operationId };
  };
  const addAccount = async (operationId: string, input: string) => {
    const selection = await selectionFor(operationId), { ticket } = await api.beginPluginEngineLoginInput({ selection, login: {} });
    const upload = await fetch(new URL(ticket!.relativeEndpoint, model.baseUrl), {
      method: "PUT", headers: { authorization: `Bearer ${modelOwner.authKey}`, "content-type": "application/octet-stream" }, body: input
    });
    expect(upload.status).toBe(204);
    await api.managePluginEngineAccount({ selection, action: { case: "login", value: {} }, credentialUploadTicketId: ticket!.ticketId });
    return (await waitFor(async () => (await api.getPluginEngineAccounts({ backendId, operationId })).receipt,
      result => result?.state === "succeeded", "the approved plugin's isolated account"))!;
  };
  return { addAccount, selectionFor };
}

export async function exercisePairedAcp(model: RealPiSystemFixture, modelOwner: PairedClient, backendId: string, localTargetId: string) {
  const api = modelOwner.clients.backend, settings = modelOwner.clients.hostedAgent;
  const { addAccount, selectionFor } = fixtureEngineAccounts(model, modelOwner, backendId);
  const receipt = await addAccount("paired-engine-login", "private-fixture-input");
  const local = await submit(modelOwner.clients.operation, modelOwner.connectionId, createSessionMutation({ backendId, targetId: localTargetId, providerId: backendId, modelId: "default" }));
  expect(local.state, local.error?.message).toBe(contract.OperationState.SUCCEEDED);
  let revision = (await settings.getHostedAgentSettings({})).settings!.revision;
  const provider = { backendId, providerId: backendId };
  const published = () => settings.getHostedAgentCatalog({ format: 1 });
  expect((await published()).backends.find(row => row.backendId === backendId)?.providers[0]?.remoteInvocationEnabled).toBe(false);
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "remoteControl", value: { enabled: true } } })).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "provider", value: { ...provider, enabled: true } } })).settings!.revision;
  revision = (await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "modelAccess", value: { ...provider, access: { modelIds: ["alpha"] } } } })).settings!.revision;
  const offer = (await published()).backends.find(row => row.backendId === backendId)!;
  expect(offer.providers[0]?.models.map(item => item.key?.modelId)).toEqual(["alpha"]);
  const publicOffer = JSON.stringify(offer, (_, v) => typeof v === "bigint" ? v.toString() : v);
  for (const secret of [receipt!.accountId, "Independent identity", "private-fixture-input", "never-return-this"]) expect(publicOffer).not.toContain(secret);
  expect(() => model.application.hostedAgents!.shareableProvider(backendId, backendId)).toThrow();
  const rawOpen = { nativeSessionId: "paired-engine-original", start: "create", sessionId: "separate-task", targetId: "separate-project",
    generation: 1, ...provider, modelId: "alpha", permissionMode: "ask", fastMode: false,
    workspace: { platform: process.platform, shell: "bash", isGitRepository: false } };
  for (const [runId, attempt] of [["group-member", { groupMember: true }], ["group-switch", { groupSwitch: "a".repeat(64) }],
    ["disabled-model", { modelId: "beta" }]] as const) {
    await expect(settings.openHostedAgent({ format: 1, openJson: Buffer.from(JSON.stringify({ ...rawOpen, ...attempt, runId })) }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
  }
  const project = await RealPiSystemFixture.start({ enableInternalServer: true });
  let agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined, reopenedModel: RealPiSystemFixture | undefined;
  let releaseTask: (() => Promise<unknown>) | undefined, failure: unknown;
  try {
    const owner = await project.pair("Project owner", contract.DeviceKind.DESKTOP), peer = await project.pair("Plugin model computer", contract.DeviceKind.SERVICE);
    const mutate = async (actor: PairedClient, payload: MessageInitShape<typeof contract.OperationMutationSchema>["payload"]) => {
      const result = await submit(actor.clients.operation, actor.connectionId, create(contract.OperationMutationSchema, { payload }));
      expect(result.state, result.error?.message).toBe(contract.OperationState.SUCCEEDED); return result;
    };
    await mutate(owner, { case: "setDeviceControlTargetEnabled", value: { targetDeviceId: peer.deviceId, enabled: true } });
    await mutate(peer, { case: "setDeviceRemoteControlEnabled", value: { enabled: true } });
    await mutate(peer, { case: "setDeviceControllerAllowed", value: { controllerDeviceId: owner.deviceId, allowed: true } });
    const directory = join(await realpath(model.rootDirectory), "acp-peer");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const config = { controllerOrigin: project.baseUrl, controllerServerId: project.application.serverId, connectionId: peer.connectionId,
      deviceId: peer.deviceId, stateDirectory: directory, credentialPath: join(directory, "credential") };
    await writePrivateFixture(config.credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(model.application, config);
    const remoteBackend = (await waitFor(async () => (await owner.clients.backend.listBackends({})).backends.find(item => item.displayName.startsWith("ACP fixture · ")),
      value => value?.health === contract.BackendHealth.HEALTHY, "the paired model computer's approved ACP engine", 45_000))!;
    const projectPath = join(project.workspaceDirectory, "acp-project");
    await mkdir(projectPath);
    await writeFile(join(projectPath, "proof.txt"), "only-on-project");
    const target = await mutate(owner, { case: "createTarget", value: { backendId: remoteBackend.backendId, displayName: "Paired plugin project",
      workspace: { kind: contract.WorkspaceKind.USER_PROJECT, serverPath: projectPath, createIfMissing: false } } });
    if (target.result?.payload.case !== "target") throw new Error("Missing ACP project target");
    const { workspaceId, targetId } = target.result.payload.value;
    const newSession = () => submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: remoteBackend.backendId, providerId: backendId, modelId: "alpha", targetId, permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS
    }));
    const untrusted = await newSession().then(result => result.state === contract.OperationState.FAILED, () => true);
    expect(untrusted).toBe(true);
    await mutate(owner, { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } });
    const created = await newSession();
    expect(created.state, created.error?.message).toBe(contract.OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(created);
    releaseTask = () => submit(owner.clients.operation, owner.connectionId, archiveMutation(sessionId, true));
    const audit = async () => (await readFile(join(model.rootDirectory, "acp-hosted-audit"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as {
      method: string; remote: boolean; id: string; account: string; text?: string; prompt?: string; localProjectFile?: boolean; note?: boolean; message?: string;
    }).filter(row => row.remote);
    const send = async (text: string, expected = contract.RunState.SUCCEEDED) => {
      const generation = (await owner.clients.session.getSession({ sessionId })).session!.version!.generation;
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId, sendInputMutation(sessionId, generation, text)));
      const run = await waitFor(() => owner.clients.run.getRun({ runId }), result => [contract.RunState.SUCCEEDED, contract.RunState.FAILED].some(state => state === result.run?.state),
        "the Source received the original ACP prompt receipt", 30_000).catch(error => {
          const reasons = ["plugin_engine_account_handoff", "session_runtime_handoff"].flatMap(component =>
            project.application.store.listDiagnostics({ component, limit: 3 }).map(row => row.message));
          throw new Error(`The paired ACP input did not settle. ${reasons.join(" ")}`, { cause: error });
        });
      expect(run.run?.state, `${run.run?.error?.message ?? ""} ${JSON.stringify(await audit())}`).toBe(expected);
      return run.run!;
    };
    await send("first");
    const nativeSessionId = project.application.store.getSession(sessionId).descriptor.binding.nativeSessionId;
    expect(nativeSessionId).toBeTruthy();
    await expect(settings.openHostedAgent({ format: 1, openJson: Buffer.from(JSON.stringify({ ...rawOpen, runId: "another-controller-resume",
      nativeSessionId, sessionId, targetId, start: "resume" })) })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await submit(owner.clients.operation, owner.connectionId, archiveMutation(sessionId, true))).state).toBe(contract.OperationState.SUCCEEDED);
    await agent.close();
    await model.close({ removeRoot: false });
    reopenedModel = await RealPiSystemFixture.start({ rootDirectory: model.rootDirectory, port: Number(new URL(model.baseUrl).port),
      persistedProviderPort: model.providerPort, enableInternalServer: true });
    expect(reopenedModel.application.serverId).toBe(model.application.serverId);
    agent = await startServiceDevicePeerAgent(reopenedModel.application, config);
    await waitFor(async () => (await owner.clients.backend.listBackends({})).backends.find(item => item.backendId === remoteBackend.backendId),
      value => value?.health === contract.BackendHealth.HEALTHY, "the original model device reconnected");
    expect((await submit(owner.clients.operation, owner.connectionId, archiveMutation(sessionId, false))).state).toBe(contract.OperationState.SUCCEEDED);
    await send("second");
    const rows = await audit();
    expect(rows.map(row => row.method)).toEqual(["session/new", "session/prompt", "session/load", "session/prompt"]);
    expect(rows.map(row => row.account)).toEqual(Array(4).fill(receipt!.accountId));
    expect(new Set(rows.map(row => row.id)).size).toBe(1);
    expect(rows.filter(row => row.method !== "session/prompt").every(row => row.localProjectFile === false)).toBe(true);
    expect(rows.filter(row => row.method === "session/prompt").map(row => [row.text, row.note])).toEqual([["first", true], ["second", false]]);
    expect(reopenedModel.application.store.findSession(sessionId)).toBeUndefined();
    const oldBinding = project.application.store.getSession(sessionId).descriptor.binding;
    const command = { kind: "engine_account_state" as const, ...provider, modelId: "alpha", sessionId, targetId, nativeSessionId: oldBinding.nativeSessionId! };
    const readAccount = (change: Partial<typeof command> = {}) => {
      const request = crypto.randomUUID();
      const captured = project.application.hostedAgentSources!.captureNativeForGroup(remoteBackend.backendId, request);
      return captured.client.call(request, request, { ...command, ...change }, AbortSignal.timeout(10_000));
    };
    expect(await readAccount()).toEqual({ number: 2, disabled: false, blocked: false, available: false });
    expect(await readAccount({ targetId: "another-project" })).toBe(null);
    const foreign = await settings.callHostedAgent({ format: 1, runId: "account", callId: "foreign-account",
      commandJson: Buffer.from(JSON.stringify(command)) });
    expect(JSON.parse(Buffer.from(foreign.resultJson).toString())).toBe(null);
    expect((await api.managePluginEngineAccount({ selection: await selectionFor("pause-paired-original"), action: { case: "configure", value: {
      accountId: receipt.accountId, paused: true } } })).receipt?.state).toBe("succeeded");
    expect(await readAccount()).toEqual({ number: 2, disabled: true, blocked: false, available: false });
    expect((await send("no eligible replacement", contract.RunState.FAILED)).error?.code).toBe("ACP_ACCOUNT_UNAVAILABLE");
    expect(project.application.store.getSession(sessionId).descriptor.binding).toEqual(oldBinding);
    expect((await audit()).filter(row => row.method === "session/prompt")).toHaveLength(2);
    const backup = await addAccount("paired-backup-login", "backup-engine-input");
    expect(await readAccount()).toEqual({ number: 2, disabled: true, blocked: false, available: true });
    await send("continue in the original task");
    const moved = project.application.store.getSession(sessionId).descriptor.binding;
    expect(moved.generation).toBeGreaterThan(oldBinding.generation);
    expect(moved.nativeSessionId).not.toBe(oldBinding.nativeSessionId);
    const after = await audit(), prompts = after.filter(row => row.method === "session/prompt");
    expect(prompts).toHaveLength(3);
    expect(prompts[2]?.account).toBe(backup.accountId);
    expect(prompts[2]?.id).not.toBe(rows[0]!.id);
    expect(prompts[2]?.prompt).toContain("Project proof first");
    expect(prompts[2]?.prompt).toContain("continue in the original task");
    expect(await readAccount({ nativeSessionId: moved.nativeSessionId! })).toEqual({ number: 3, disabled: false, blocked: false, available: false });
    await settings.updateHostedAgentSettings({ expectedRevision: revision, update: { case: "provider", value: { ...provider, enabled: false } } });
    await waitFor(async () => (await owner.clients.backend.listBackends({})).backends.find(item => item.backendId === remoteBackend.backendId),
      value => value?.health === contract.BackendHealth.UNAVAILABLE, "the source lost its revoked engine offer");
    expect((await audit()).filter(row => row.method === "session/prompt")).toHaveLength(3);
  } catch (error) { failure = error; throw error; }
  finally {
    const cleanup = [];
    for (const close of [() => releaseTask?.(), () => project.application.close(), () => project.close(), () => agent?.close(),
      () => reopenedModel?.close({ removeRoot: true })]) {
      try { await close(); } catch (error) { cleanup.push(error); }
    }
    if (cleanup.length && !failure) throw new AggregateError(cleanup, "Paired ACP cleanup did not confirm the original runtimes stopped.");
  }
}
