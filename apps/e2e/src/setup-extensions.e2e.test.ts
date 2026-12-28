import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { CompletePairingResponseSchema, CredentialKind, ExtensionPackageAction, ExtensionSetupState, ExtensionSourceLocationSchema, GetSetupExtensionGitSourceRequestSchema,
  OperationMutationSchema, OperationState, SetupPluginCredentialSchema, SetupPluginCredentialTransferState, SubmitOperationRequestSchema,
  SetupCredentialTransferKind, setupPluginCredentialId,
  type SubmitOperationRequest } from "@joko/contracts";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import type { PairedClient } from "./connect-clients.js";
import { pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { submit } from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";

// The product executor handles real remote sources. Named fixture origins use
// the test-owned Git repositories through a fixture-only executor.
const repositories = vi.hoisted(() => new Map<string, string>());
const beforeClone = vi.hoisted(() => new Map<string, () => Promise<void>>());
vi.mock("../../orchestrator/src/source-git-executor.js", async original => {
  type Execute = (args: readonly string[], options: { cwd?: string; timeoutMs: number; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;
  const module = await original<{ executeSourceGit: Execute }>();
  const executeSourceGit: Execute = async (args, options) => {
    const url = args[0] === "clone" ? args.find(arg => repositories.has(arg)) : undefined;
    if (!url) return module.executeSourceGit(args, options);
    await beforeClone.get(url)?.();
    options.signal?.throwIfAborted();
    return git("git", ["-c", "core.longpaths=true", ...args.map(arg => arg === url ? repositories.get(url)! : arg)], {
      cwd: options.cwd, signal: options.signal, timeout: options.timeoutMs, maxBuffer: 16 * 1024 * 1024
    });
  };
  return { ...module, executeSourceGit };
});

const git = promisify(execFile), widget = "@fixture/widget", market = "fixture-plugin-market";
async function writeCatalog(root: string, version: string, form: boolean, local = false, setup = false, userCredentials = false, inference = false, engine = false) {
  const folder = join(root, "fixture-directory"), entries = ["first.js", "second.js"];
  await Promise.all([mkdir(join(root, ".agents", "plugins"), { recursive: true }), mkdir(folder, { recursive: true })]);
  if (setup) await mkdir(join(folder, "view"));
  await Promise.all([writeFile(join(root, ".agents", "plugins", "marketplace.json"), JSON.stringify({
    name: local ? "local-plugin-market" : market, displayName: "Friendly display alias", plugins: [{ name: "Widget display", source: "fixture-directory" }]
  })), writeFile(join(folder, "package.json"), JSON.stringify({ ...(!local && { name: widget }), version, pi: { extensions: entries },
    ...((form || setup || engine) && { joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: entries[0],
      ...(engine && { taskEngines: [{ id: "local", name: "Local fixture", protocol: "acp", entry: "task.mjs" }] }),
      ...(form && { library: { schemaVersion: 1 }, form: true }),
      ...(setup && { runtime: { html: "view/index.html", ...(inference && { text: { oneshot: true } }),
        tools: [{ name: "fixture_info", description: "Read fixture information",
        inputSchema: { type: "object" }, readOnly: true }], network: { hosts: ["api.fixture.invalid"],
        ...(userCredentials && { secrets: [
          { key: "api_token", label: "Fixture access token", source: "user", inject: { header: "Authorization", format: "Bearer {value}" } },
          { key: "tenant_key", label: "Fixture tenant key", source: "user", inject: { header: "X-Fixture-Tenant", format: "{value}" } }
        ] }) } } }) }] } } }) })),
    ...entries.map(name => writeFile(join(folder, name), "export default function plugin() {}\n")),
    ...(engine ? [writeFile(join(folder, "task.mjs"), "throw new Error('Review must not launch an engine')")] : []),
    ...(setup ? [writeFile(join(folder, "view", "index.html"), "<!doctype html><title>Fixture</title>")] : [])]);
  if (!local) {
    await git("git", ["init", "--quiet"], { cwd: root });
    await git("git", ["add", "."], { cwd: root });
    await git("git", ["-c", "user.name=Setup fixture", "-c", "user.email=setup@example.invalid", "commit", "-m", "Fixture release " + version], { cwd: root });
  }
}

async function change(owner: PairedClient, payload: NonNullable<MessageInitShape<typeof OperationMutationSchema>["payload"]>) {
  const op = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, { payload }));
  expect(op.state, op.error?.message).toBe(OperationState.SUCCEEDED); return op;
}
async function add(owner: PairedClient, location: MessageInitShape<typeof ExtensionSourceLocationSchema>) {
  const { catalogRevision } = await owner.clients.extension.listExtensionSources({});
  await change(owner, { case: "addExtensionSource", value: { expectedCatalogRevision: catalogRevision, source: location } });
  const added = (await owner.clients.extension.listExtensionSources({})).sources.find(source => source.location?.kind.case === location.kind?.case);
  if (!added) throw new Error("The new catalog was absent from the source manager.");
  expect(added.discoveredExtensionCount, added.error).toBe(2); return added;
}
async function install(owner: PairedClient, sourceId: string) {
  const available = (await owner.clients.extension.listExtensions({})).extensions.find(entry =>
    entry.owner?.kind.case === "source" && entry.owner.kind.value.sourceId === sourceId)!;
  const { preview } = await owner.clients.extension.getExtensionPackagePreview({ extensionId: available.extensionId, expectedRevision: available.revision, backendId: "pi" });
  expect(preview?.action).toBe(ExtensionPackageAction.INSTALL);
  return change(owner, { case: "adoptExtensionPackage", value: { extensionId: available.extensionId, expectedRevision: preview!.extensionRevision,
    backendId: "pi", expectedAction: preview!.action, allowSourceReplacement: false } });
}
async function toggle(owner: PairedClient, resourceId: string, enabled: boolean) {
  const entry = (await owner.clients.extension.listExtensions({})).extensions.find(item => item.owner?.kind.case === "resource" && item.owner.kind.value.resourceId === resourceId)!;
  return change(owner, { case: "setExtensionEnabled", value: { extensionId: entry.extensionId, expectedRevision: entry.revision, enabled } });
}
const gitSource = (url: string): NonNullable<MessageInitShape<typeof ExtensionSourceLocationSchema>["kind"]> =>
  ({ case: "git", value: { repositoryUrl: url } });

function managed(node: RealPiSystemFixture): PairedClient {
  const identity = node.application.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
    defaultDeviceName: "Plugin setup Desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: randomBytes(32).toString("base64url") });
  node.application.connections.confirmTrustedDesktopConnection(identity.connection.id, identity.authKey);
  return { deviceId: identity.connection.deviceId, connectionId: identity.connection.id,
    authKey: identity.authKey, clients: node.clients(identity.authKey) };
}

const firstBinding = async (owner: PairedClient) => (await owner.clients.extension.listExtensions({ installed: true })).extensions.find(entry => entry.name === "first.js")!;

async function savePluginKey(node: RealPiSystemFixture, owner: PairedClient, key: string, value: string) {
  let binding = await firstBinding(owner);
  await change(owner, { case: "beginExtensionSetup", value: { extensionId: binding.extensionId, expectedRevision: binding.revision } });
  binding = await firstBinding(owner);
  const attemptId = binding.setup!.attemptId, fieldId = "network-secret:" + key;
  const ticket = (await owner.clients.extension.beginExtensionSetupCredentialUpload({
    extensionId: binding.extensionId, attemptId, fieldId, kind: CredentialKind.HEADER_SECRET
  })).ticket!;
  const uploaded = await fetch(new URL(ticket.relativeEndpoint, node.baseUrl), { method: "PUT", headers: {
    authorization: "Bearer " + owner.authKey, "content-type": "application/octet-stream"
  }, body: Buffer.from(value) });
  expect(uploaded.ok).toBe(true);
  await change(owner, { case: "commitExtensionSetupCredential", value: { extensionId: binding.extensionId, expectedRevision: binding.revision,
    attemptId, fieldId, credentialUploadTicketId: ticket.ticketId } });
}

it("transfers approved engine preferences without exporting account routes or replacing a newer local choice", { timeout: 150_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination = await RealPiSystemFixture.start();
  const origin = "https://plugin-engine-fixture.invalid/catalog.git";
  try {
    const root = join(source.rootDirectory, "engine-catalog");
    repositories.set(origin, root);
    await writeCatalog(root, "1.0.0", false, false, false, false, false, true);
    const from = managed(source), to = managed(destination);
    await Promise.all([from, to].map(async owner => {
      await install(owner, (await add(owner, { kind: gitSource(origin) })).sourceId);
      const { enabled, extensionId, revision } = await firstBinding(owner);
      if (!enabled) await change(owner, { case: "setExtensionEnabled", value: { extensionId, expectedRevision: revision, enabled: true } });
    }));
    const read = async (owner: PairedClient) => (await owner.clients.settings.getSettings({})).settings!.backends.find(row => row.pluginEngine);
    const approve = async (owner: PairedClient) => {
      const { extensionId, revision } = await firstBinding(owner);
      await change(owner, { case: "beginExtensionSetup", value: { extensionId, expectedRevision: revision } });
      const row = await firstBinding(owner), attemptId = row.setup!.attemptId;
      await change(owner, { case: "submitExtensionSetupInteraction", value: { extensionId, attemptId, expectedRevision: row.revision,
        fieldId: "task-engine:local", value: { case: "confirmed", value: true } } });
      await change(owner, { case: "completeExtensionSetup", value: { extensionId, attemptId, expectedRevision: (await firstBinding(owner)).revision } });
      return (await waitFor(() => read(owner), Boolean, "the local task engine approval"))!;
    };
    const rename = async (owner: PairedClient, value: string) => {
      const current = (await read(owner))!;
      return change(owner, { case: "updateBackendSettings", value: { patch: { backendId: current.backendId,
        pluginEngine: { editToken: current.pluginEngine!.editToken, change: { case: "name", value } } } } });
    };
    const { backendId } = await approve(from);
    await rename(from, "My engine");
    for (const modelId of ["default", undefined]) {
      await change(from, { case: "updateBackendSettings", value: { patch: { backendId,
        modelAccessUpdate: { providerId: backendId, modelId, enabled: false } } } });
    }
    const exported = (await from.clients.settings.getSetupSettingsOverrides({})).overrides!;
    const engine = exported.pluginEngines!.entries[0]!;
    expect(engine).toMatchObject({ engineId: "local", preferences: { name: "My engine" }, suspended: true, disabledModelIds: ["default"] });
    expect(JSON.stringify([engine, exported.modelVisibility])).not.toContain(backendId);
    expect(JSON.stringify(engine)).not.toContain(origin);
    expect(engine.receiverToken).toBeUndefined();
    const inspect = async () => (await to.clients.settings.getSetupSettingsOverrides({ includePluginPreferencesCatalog: true })).overrides!.pluginEngines;
    expect(await inspect()).toBeUndefined();
    const receiving = await approve(to);
    const local = (await inspect())!.entries[0]!;
    expect(local.binding).toEqual(engine.binding);
    expect(local.packageRevision).toEqual(engine.packageRevision);
    const apply = (entry = engine, operationId = randomUUID(), owner = to) => submit(owner.clients.operation, owner.connectionId,
      create(OperationMutationSchema, { payload: { case: "applySetupSettingsGroup", value: { group: {
        case: "pluginEngines", value: { entries: [{ ...entry, receiverToken: local.receiverToken }] }
      } } } }), operationId);
    await expect(apply({ ...engine, packageRevision: "wrong-release" })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(apply({ ...engine, disabledModelIds: ["missing"] })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await read(to))!.pluginEngine).toEqual(receiving.pluginEngine);
    const id = randomUUID();
    const receipt = await apply(engine, id);
    expect(receipt.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 3, retainedFields: 0 } });
    expect(await read(to)).toMatchObject({ pluginEngine: { preferences: { name: "My engine" } },
      modelAccess: { disabledProviderIds: [receiving.backendId], disabledModels: [{ providerId: receiving.backendId, modelId: "default" }] } });
    await rename(to, "New choice");
    expect((await apply()).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 3 } });
    await rename(to, "");
    await expect(apply()).rejects.toMatchObject({ code: Code.Aborted });
    const rootDirectory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory });
    const restored = { ...to, clients: destination.clients(to.authKey) };
    expect((await apply(engine, id, restored)).result).toEqual(receipt.result);
    const state = await waitFor(() => read(restored), Boolean, "the original approval after restarting");
    expect(state!.pluginEngine!.preferences?.name).toBeUndefined();
    expect(state!.modelAccess?.disabledProviderIds).toEqual([receiving.backendId]);
  } finally { repositories.delete(origin); await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]); }
});

it("migrates only the installed plugin inference limit and retains the receiving choice across replay and restart", { timeout: 150_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination = await RealPiSystemFixture.start();
  const origin = "https://plugin-inference-fixture.invalid/catalog.git";
  try {
    const root = join(source.rootDirectory, "inference-catalog");
    repositories.set(origin, root);
    await writeCatalog(root, "1.0.0", false, false, true, false, true);
    const from = managed(source), to = managed(destination);
    const [left, right] = await Promise.all([add(from, { kind: gitSource(origin) }), add(to, { kind: gitSource(origin) })]);
    await Promise.all([install(from, left.sourceId), install(to, right.sourceId)]);
    const settings = async (owner: PairedClient) => {
      const { extensionId } = await firstBinding(owner);
      return (await owner.clients.extensionTasks.getPreferences({ extensionId })).preferences!;
    };
    const initial = await settings(from);
    const before = { extensionId: initial.extensionId, expectedExtensionRevision: initial.concurrency!.extensionRevision,
      expectedRevision: initial.concurrency!.revision, limit: 2n };
    await expect(source.anonymous.extensionTasks.setInferenceConcurrency(before)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await from.clients.extensionTasks.setInferenceConcurrency(before);
    await expect(from.clients.extensionTasks.setInferenceConcurrency({ ...before, limit: 1n })).rejects.toMatchObject({ code: Code.Aborted });
    const exported = (await from.clients.settings.getSetupSettingsOverrides({})).overrides!.pluginConcurrency!;
    expect(exported.entries).toMatchObject([{ binding: { packageName: widget, marketName: market, bindingName: "first.js" }, limit: 2n }]);
    const entry = exported.entries[0]!;
    expect(entry.receiverToken).toBeUndefined();
    expect(JSON.stringify(entry.binding)).not.toContain(origin);
    expect((await to.clients.settings.getSetupSettingsOverrides({})).overrides?.pluginConcurrency).toBeUndefined();
    const receiving = async () => (await to.clients.settings.getSetupSettingsOverrides({ includePluginPreferencesCatalog: true }))
      .overrides!.pluginConcurrency!.entries[0]!;
    const local = await receiving();
    expect(local.binding).toEqual(entry.binding);
    expect(local.receiverToken).toBeTruthy();
    const patch = create(OperationMutationSchema, { payload: { case: "applySetupSettingsGroup", value: { group: {
      case: "pluginConcurrency", value: { entries: [{ ...local, limit: entry.limit }] }
    } } } });
    const requestId = randomUUID();
    const apply = (id: string) => submit(to.clients.operation, to.connectionId, patch, id);
    const receipt = await apply(requestId);
    expect(receipt.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
    const current = await settings(to);
    expect(current.concurrency?.limit).toBe(2n);
    expect(current.model).toBeUndefined();
    await to.clients.extensionTasks.setInferenceConcurrency({ extensionId: current.extensionId, limit: 1n,
      expectedExtensionRevision: current.concurrency!.extensionRevision, expectedRevision: current.concurrency!.revision });
    expect((await apply(randomUUID())).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
    const rootDirectory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory });
    const receiver = { ...to, clients: destination.clients(to.authKey) };
    const replay = await submit(receiver.clients.operation, receiver.connectionId, patch, requestId);
    expect(replay.result).toEqual(receipt.result);
    const restored = await settings(receiver);
    expect(restored.concurrency?.limit).toBe(1n);
    expect(restored.revision).toEqual(current.revision);
    await receiver.clients.extensionTasks.setInferenceConcurrency({ extensionId: restored.extensionId,
      expectedExtensionRevision: restored.concurrency!.extensionRevision, expectedRevision: restored.concurrency!.revision });
    await expect(submit(receiver.clients.operation, receiver.connectionId, patch)).rejects.toMatchObject({ code: Code.Aborted });
    expect((await settings(receiver)).concurrency?.limit).toBeUndefined();
  } finally { repositories.delete(origin); await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]); }
});

it("imports an approved user key only into the exact installed plugin field and adopts it through the normal setup attempt after restart", { timeout: 180_000 }, async () => {
  const source = await RealPiSystemFixture.start();
  let destination = await RealPiSystemFixture.start();
  const origin = "https://plugin-credential-fixture.invalid/catalog.git";
  try {
    const root = join(source.rootDirectory, "credential-plugin-catalog");
    repositories.set(origin, root);
    await writeCatalog(root, "1.0.0", false, false, true, true);
    const from = managed(source), to = managed(destination), requester = await source.pair("Plugin credential receiver");
    const [left, right] = await Promise.all([add(from, { kind: gitSource(origin) }), add(to, { kind: gitSource(origin) })]);
    await Promise.all([install(from, left.sourceId), install(to, right.sourceId)]);
    const value = "original-controlled-plugin-user-value";
    await savePluginKey(source, from, "api_token", value);
    await savePluginKey(source, from, "tenant_key", "different-source-tenant-key");
    await savePluginKey(destination, to, "tenant_key", "original-receiving-tenant-key");
    const hints = async (actor: PairedClient) => (await actor.clients.settings.getSetupSettingsOverrides({})).overrides?.credentialHints?.pluginCredentials ?? [];
    const sourceRows = await hints(requester);
    expect(sourceRows).toHaveLength(2);
    const credential = sourceRows.find(row => row.fieldKey === "api_token")!;
    expect(credential).toMatchObject({ packageName: widget, marketName: market, bindingName: "first.js", saved: true });
    expect(credential.credentialTransferRevision?.value).toBeGreaterThan(0n);
    expect(Buffer.from(toBinary(SetupPluginCredentialSchema, credential)).includes(value)).toBe(false);
    const receivingHints = await hints(to);
    expect(receivingHints).toMatchObject([{ fieldKey: "api_token", saved: false }, { fieldKey: "tenant_key", saved: true }]);
    const receivingTenant = receivingHints.find(row => row.fieldKey === "tenant_key");
    const transferId = randomUUID(), begin = { transferId, sourceServerId: source.application.serverId, credential };
    await expect(to.clients.settings.prepareSetupPluginCredentialTransfer({ ...begin, credential: {
      ...credential, declarationSha256: "a".repeat(64)
    } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(to.clients.settings.prepareSetupPluginCredentialTransfer({ ...begin, credential: sourceRows.find(row => row.fieldKey === "tenant_key") }))
      .rejects.toMatchObject({ code: Code.AlreadyExists });
    const offer = (await to.clients.settings.prepareSetupPluginCredentialTransfer(begin)).offer!;
    expect((await requester.clients.settings.requestSetupPluginCredentialTransfer({ offer })).sealed).toBeUndefined();
    await expect(requester.clients.settings.resolveSetupPluginCredentialTransfer({ transferId, approve: true })).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await from.clients.settings.resolveSetupPluginCredentialTransfer({ transferId, approve: true })).review?.state)
      .toBe(SetupPluginCredentialTransferState.APPROVED);
    const sealed = (await requester.clients.settings.requestSetupPluginCredentialTransfer({ offer })).sealed!;
    expect(Buffer.from(sealed.ciphertext).includes(value)).toBe(false);
    const vault = destination.application.credentials!, write = vault.compareAndSetManagedSecret.bind(vault);
    let ref = "";
    const lostWrite = vi.spyOn(vault, "compareAndSetManagedSecret").mockImplementationOnce(async input => {
      expect(await write(input)).toBe(true);
      ref = input.credentialReferenceId;
      throw new Error("The plugin credential write reply was lost.");
    });
    try { await expect(to.clients.settings.applySetupPluginCredentialTransfer({ transferId, sealed })).rejects.toBeDefined(); }
    finally { lostWrite.mockRestore(); }
    expect(ref).toMatch(/^extension-network:/u);
    expect(vault.find(ref)).toBeUndefined();
    expect(() => vault.resolve(ref)).toThrow("Credential reference does not exist.");
    expect((await to.clients.settings.listSetupPluginCredentialTransfers({})).received).toEqual([]);
    const directory = destination.rootDirectory;
    await destination.close({ removeRoot: false });
    destination = await RealPiSystemFixture.start({ rootDirectory: directory });
    const receiver = { ...to, clients: destination.clients(to.authKey) };
    expect(destination.application.credentials!.list().some(row => row.credentialReferenceId === ref)).toBe(false);
    expect(destination.application.credentials!.find(ref)).toBeUndefined();
    const waiting = (await receiver.clients.settings.listSetupPluginCredentialTransfers({})).pending;
    expect(waiting).toMatchObject([{ transferId, itemId: setupPluginCredentialId(credential) }]);
    const resumed = await receiver.clients.settings.resumeSetupCredentialTransfer({ kind: SetupCredentialTransferKind.PLUGIN, transferId });
    expect(resumed.receipt).toEqual(waiting[0]);
    const receipt = await receiver.clients.settings.applySetupPluginCredentialTransfer({ transferId, sealed });
    expect(receipt).toMatchObject({ transferId, itemId: setupPluginCredentialId(credential) });
    expect(destination.application.credentials!.find(ref)?.configured).toBe(true);
    expect(destination.application.credentials!.resolve(ref)).toBe(value);
    expect((await receiver.clients.settings.listSetupPluginCredentialTransfers({})).received).toMatchObject([{ transferId, itemId: receipt.itemId }]);
    let target = await firstBinding(receiver);
    expect(target.setup?.state).not.toBe(ExtensionSetupState.READY);
    await change(receiver, { case: "beginExtensionSetup", value: { extensionId: target.extensionId, expectedRevision: target.revision } });
    target = await firstBinding(receiver);
    expect(target.setup?.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldId: "network-secret:api_token", configured: true }),
      expect.objectContaining({ fieldId: "network-secret:tenant_key", configured: true }),
      expect.objectContaining({ fieldId: "permission-confirmation", configured: false })
    ]));
    const attemptId = target.setup!.attemptId;
    await change(receiver, { case: "submitExtensionSetupInteraction", value: { extensionId: target.extensionId, expectedRevision: target.revision,
      attemptId, fieldId: "permission-confirmation", value: { case: "confirmed", value: true } } });
    target = await firstBinding(receiver);
    await change(receiver, { case: "completeExtensionSetup", value: { extensionId: target.extensionId, expectedRevision: target.revision, attemptId } });
    expect((await firstBinding(receiver)).setup?.state).toBe(ExtensionSetupState.READY);
    expect((await hints(receiver)).find(row => row.fieldKey === "tenant_key")).toEqual(receivingTenant);
    await savePluginKey(source, from, "api_token", "new-source-plugin-key");
    await expect(requester.clients.settings.requestSetupPluginCredentialTransfer({ offer })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(await receiver.clients.settings.applySetupPluginCredentialTransfer({ transferId, sealed })).toEqual(receipt);
  } finally { repositories.delete(origin); await Promise.allSettled([source.close({ removeRoot: true }), destination.close({ removeRoot: true })]); }
});

it("reconstructs earlier Git entries from the immutable cache and installed manifest after restart, keeping directory names manual", { timeout: 150_000 }, async () => {
  let node = await RealPiSystemFixture.start();
  try {
    let owner = await node.pair("Plugin catalog owner");
    const repo = join(node.rootDirectory, "private-git-directory"), local = join(node.rootDirectory, "private-folder"), url = "https://legacy.example.invalid/plugins.git";
    repositories.set(url, repo); await Promise.all([writeCatalog(repo, "1.0", false), writeCatalog(local, "0.1", false, true)]);
    const origin = await add(owner, { kind: gitSource(url) }), folder = await add(owner, { kind: { case: "local", value: { path: local } } });
    const key = "extension_sources";
    const legacy = node.application.store.findSetting<{ format: number; revision: string; sources: { entries: { packageNameDeclared?: boolean }[] }[] }>("service", "orchestrator", key)!.value;
    for (const source of legacy.sources) for (const entry of source.entries) delete entry.packageNameDeclared;
    node.application.store.setSetting("service", "orchestrator", key, legacy);
    async function restart() {
      const rootDirectory = node.rootDirectory; await node.close({ removeRoot: false });
      node = await RealPiSystemFixture.start({ rootDirectory }); owner = { ...owner, clients: node.clients(owner.authKey) };
    }
    await restart();
    const receiving = await owner.clients.extension.listSetupExtensionPackages({ receivingCatalog: true });
    expect(receiving.packages.map(row => row.packageName)).toEqual([widget]);
    expect(receiving.packages[0]?.receiver).toMatchObject({ installed: false });
    await install(owner, origin.sourceId); await install(owner, folder.sourceId);
    const resources = node.application.store.findSetting<{ format: number; records: { packageNameDeclared?: boolean; source: { gitMarketName?: string } }[] }>(
      "service", "orchestrator", "pi_resource_catalog")!.value;
    for (const record of resources.records) { delete record.packageNameDeclared; delete record.source.gitMarketName; }
    node.application.store.setSetting("service", "orchestrator", "pi_resource_catalog", resources);
    await restart();
    const legacyInstalled = await owner.clients.extension.listSetupExtensionPackages({});
    expect(legacyInstalled.packages).toHaveLength(2); expect(legacyInstalled.packages.find(row => row.packageName === widget)?.gitMarketName).toBe(market);
    expect(legacyInstalled.packages.find(row => !row.packageName)?.gitMarketName).toBeUndefined();
    const page = await owner.clients.extension.listSetupExtensionPackages({ page: { pageSize: 1 } });
    expect(page.page?.nextPageToken).toBeTruthy();
    await change(owner, { case: "removeExtensionSource", value: { sourceId: origin.sourceId, expectedRevision: origin.revision } });
    await expect(owner.clients.extension.listSetupExtensionPackages({ page: { pageToken: page.page!.nextPageToken } })).rejects.toMatchObject({ code: Code.Aborted });
    expect((await owner.clients.extension.listSetupExtensionPackages({})).packages.every(row => !row.gitMarketName)).toBe(true);
  } finally { repositories.clear(); await node.close({ removeRoot: true }); }
});

const mounted = process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR ? it : it.skip;

it("fences an ordinary Git catalog addition and its original operation when the receiving device is revoked during clone", { timeout: 100_000 }, async () => {
  const node = await RealPiSystemFixture.start(), url = "https://revocation.example.invalid/catalog.git", repo = join(node.rootDirectory, "catalog-fixture");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    const admin = await node.pair("Catalog administrator"), actor = await node.pair("Retiring catalog receiver");
    await writeCatalog(repo, "1.0", false); repositories.set(url, repo);
    let started!: () => void; const cloned = new Promise<void>(resolve => { started = resolve; });
    beforeClone.set(url, async () => { started(); await held; });
    const id = randomUUID(), mutation = create(OperationMutationSchema, { payload: { case: "addExtensionSource", value: {
      expectedCatalogRevision: { value: 0n }, source: { kind: gitSource(url) } } } });
    const pending = submit(actor.clients.operation, actor.connectionId, mutation, id).then(op => op.state, () => undefined);
    await Promise.race([cloned, pending.then(state => { throw new Error("The catalog operation ended before cloning: " + state); })]);
    expect(node.application.store.getOperation(id).status).toBe("started");
    await change(admin, { case: "revokeDevice", value: { deviceId: actor.deviceId, reason: "Revoke add-source permission before discovery finishes" } });
    release(); expect(await pending).not.toBe(OperationState.SUCCEEDED);
    await expect.poll(() => node.application.store.getOperation(id), { timeout: 15_000 }).toMatchObject({
      status: "failed", connectionId: actor.connectionId, kind: "addExtensionSource"
    });
    expect(await admin.clients.extension.listExtensionSources({})).toMatchObject({ sources: [], catalogRevision: { value: 0n } });
    await expect(actor.clients.extension.listExtensionSources({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  } finally { release(); beforeClone.delete(url); repositories.delete(url); await node.close(); }
});

mounted("discovers a selected missing Git source, restores only its add-source receipt after restart, then separately reviews the plugin installation", {
  timeout: 240_000
}, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory });
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] });
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    const [from, to] = await Promise.all([source.pair("Registry source owner"), destination.pair("Receiving registry owner")]);
    const repo = join(source.rootDirectory, "fixture-registry"), url = "https://registry.example.invalid/acme/plugins.git";
    await writeCatalog(repo, "3.0", false, false, true); await git("git", ["tag", "release-3"], { cwd: repo }); repositories.set(url, repo);
    const location = { repositoryUrl: url, ref: "release-3", sparsePaths: [".agents", "fixture-directory"] };
    const origin = await add(from, { kind: { case: "git", value: location } });
    await install(from, origin.sourceId);
    const sourceBinding = async () => (await from.clients.extension.listExtensions({ installed: true })).extensions.find(entry => entry.name === "first.js")!;
    let originalSetup = await sourceBinding();
    await change(from, { case: "beginExtensionSetup", value: { extensionId: originalSetup.extensionId, expectedRevision: originalSetup.revision } });
    originalSetup = await sourceBinding();
    const attemptId = originalSetup.setup!.attemptId;
    await change(from, { case: "submitExtensionSetupInteraction", value: { extensionId: originalSetup.extensionId,
      expectedRevision: originalSetup.revision, attemptId, fieldId: "permission-confirmation", value: { case: "confirmed", value: true } } });
    originalSetup = await sourceBinding();
    await change(from, { case: "completeExtensionSetup", value: { extensionId: originalSetup.extensionId, expectedRevision: originalSetup.revision, attemptId } });
    const selected = (await from.clients.extension.listSetupExtensionPackages({})).packages[0]!;
    expect(selected.bindings).toMatchObject([{ name: "first.js", setupReady: true, receiverExtensionId: "" },
      { name: "second.js", receiverExtensionId: "" }]);
    expect(selected.bindings[1]).not.toHaveProperty("setupReady");
    const selection = { backendId: "pi", packageName: widget, gitMarketName: market, installedContentRevision: selected.packageContentRevision! };
    const availability = await from.clients.extension.getSetupExtensionGitSource(selection);
    expect(availability.available).toBe(true); expect(availability.source).toBeUndefined();
    expect(await from.clients.extension.getSetupExtensionGitSource({ ...selection, includeLocation: true })).toMatchObject({ available: true, source: location });
    for (const changed of [{ packageName: "another" }, { gitMarketName: "another" }, { installedContentRevision: "sha256:" + "b".repeat(64) }]) {
      const missing = await from.clients.extension.getSetupExtensionGitSource({ ...selection, ...changed, includeLocation: true });
      expect(missing.available).toBe(false); expect(missing.source).toBeUndefined();
    }
    await expect(source.anonymous.extension.getSetupExtensionGitSource({ ...selection, includeLocation: true })).rejects.toMatchObject({ code: Code.Unauthenticated });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
    await routeFixtureDiscovery(context, destination.baseUrl);
    const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks"); await pairMountedNode(page, source, "Source for catalog setup");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    const paired = page.waitForResponse(reply => reply.url() === destination.baseUrl + "/joko.v1.ConnectionService/CompletePairing" && reply.request().method() === "POST");
    await pairMountedNode(page, destination, "Receiving catalog setup");
    const browserPair = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
    const requests: SubmitOperationRequest[] = [], lookups: boolean[] = [], submitPath = destination.baseUrl + "/joko.v1.OperationService/SubmitOperation",
      readPath = destination.baseUrl + "/joko.v1.OperationService/GetOperation";
    page.on("request", request => {
      const bytes = request.postDataBuffer(); if (!bytes) return;
      if (request.url() === source.baseUrl + "/joko.v1.ExtensionService/GetSetupExtensionGitSource") lookups.push(fromBinary(GetSetupExtensionGitSourceRequestSchema, bytes).includeLocation);
      if (request.url() !== submitPath) return;
      const op = fromBinary(SubmitOperationRequestSchema, bytes);
      if (["addExtensionSource", "adoptExtensionPackage", "setExtensionEnabled"].includes(op.mutation?.payload.case ?? "")) requests.push(op);
    });
    await page.goto(destination.baseUrl + "/#/settings/general");
    const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
    const preview = async () => { await settings.getByRole("combobox").selectOption({ index: 1 }); await settings.getByRole("button", { name: "Preview source settings" }).click(); };
    const catalogs = settings.getByRole("region", { name: "Plugin catalog sources" });
    await preview(); await catalogs.getByRole("button", { name: "Review Git source" }).waitFor();
    expect(lookups).toContain(false); expect(lookups).not.toContain(true); expect(await catalogs.innerText()).not.toContain(url);
    await catalogs.getByRole("button", { name: "Review Git source" }).click();
    const review = catalogs.locator("fieldset"); await review.getByText(url, { exact: true }).waitFor();
    expect(await review.innerText()).toContain("release-3"); expect(await review.innerText()).toContain("fixture-directory"); expect(requests).toHaveLength(0);
    expect((await to.clients.extension.listExtensionSources({})).sources).toHaveLength(0);
    await page.route(submitPath, async route => { if (!route.request().postDataBuffer()) return route.continue();
      await route.fetch(); await route.abort("failed"); });
    await page.route(readPath, route => route.abort("failed")); await review.getByRole("button", { name: "Discover source" }).click();
    await catalogs.getByRole("button", { name: "Check original receipt" }).waitFor(); expect(requests).toHaveLength(1);
    const recorded = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: requests[0]!.operationId })).operation!;
    expect(recorded).toMatchObject({ connectionId: browserPair.connection!.connectionId, state: OperationState.SUCCEEDED, mutation: requests[0]!.mutation,
      result: { payload: { case: "acknowledgement", value: { accepted: true } } } });
    expect(recorded.mutation?.payload).toMatchObject({ case: "addExtensionSource", value: { expectedCatalogRevision: { value: 0n },
      source: { kind: { case: "git", value: location } } } });
    expect((await to.clients.extension.listExtensionSources({})).sources).toMatchObject([{ name: market, location: { kind: { case: "git", value: location } } }]);
    expect((await to.clients.extension.listExtensions({ installed: true })).extensions).toHaveLength(0);
    await page.unroute(submitPath); await page.unroute(readPath); await page.goto("about:blank");
    const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
    await destination.close({ removeRoot: false }); destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory });
    await page.goto(destination.baseUrl + "/#/settings/general");
    await reconnectSavedMountedNode(page, destination.baseUrl);
    await page.evaluate(() => { globalThis.location.hash = "#/settings/general"; });
    await catalogs.getByRole("button", { name: "Check original receipt" }).click();
    await expect.poll(() => catalogs.innerText()).toContain("confirmed the original add-source operation");
    expect(requests).toHaveLength(1);
    const again = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: recorded.operationId })).operation!;
    expect(again).toMatchObject({ mutation: recorded.mutation, requestSha256Hex: recorded.requestSha256Hex, result: recorded.result });
    await preview(); const plugins = settings.getByRole("region", { name: "Global plugins" });
    await plugins.getByRole("button", { name: "Review plugin" }).click(); await plugins.getByRole("button", { name: "Install", exact: true }).waitFor();
    expect(requests).toHaveLength(1); await plugins.getByRole("button", { name: "Install", exact: true }).click();
    await plugins.getByText(widget + " · The receiving node confirmed the requested setting.", { exact: true }).waitFor();
    expect(requests.map(op => op.mutation?.payload.case)).toEqual(["addExtensionSource", "adoptExtensionPackage"]);
    const receiving = destination.clients(to.authKey).extension;
    expect((await receiving.listSetupExtensionPackages({})).packages[0]).toMatchObject({ packageName: widget, enabled: false, gitMarketName: market });
    const receivingBinding = async () => (await receiving.listExtensions({ installed: true })).extensions.find(entry => entry.name === "first.js")!;
    const current = await receivingBinding();
    expect(current.setup?.state).toBe(ExtensionSetupState.REQUIRED);
    const setup = plugins.getByRole("button", { name: "Open setup for first.js", exact: true });
    await setup.click();
    const params = () => new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
    await expect.poll(() => params().get("extension")).toBe(current.extensionId);
    expect(params().get("profile")).toBe(browserPair.connection!.connectionId);
    expect((await receivingBinding()).setup?.state).toBe(ExtensionSetupState.REQUIRED);
    expect((await sourceBinding()).setup?.state).toBe(ExtensionSetupState.READY);
  } finally { repositories.clear(); await browser.close(); await Promise.all([source.close(), destination.close({ removeRoot: true })]); }
});

mounted("reviews the receiving Git package and every binding, rechecks new permissions, and recovers the original global plugin operation on two paired services", {
  timeout: 240_000
}, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory });
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] });
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    const [from, to] = await Promise.all([source.pair("Plugin source owner"), destination.pair("Plugin receiving owner")]);
    const fromRepo = join(source.rootDirectory, "private-origin"), toRepo = join(destination.rootDirectory, "private-catalog"), local = join(source.rootDirectory, "private-local");
    const fromUrl = "https://source.example.invalid/plugins.git", toUrl = "https://receiver.example.invalid/catalog.git";
    repositories.set(fromUrl, fromRepo); repositories.set(toUrl, toRepo);
    await Promise.all([writeCatalog(fromRepo, "1.0.0", false), writeCatalog(toRepo, "1.1.0", false), writeCatalog(local, "0.1.0", false, true)]);
    const [origin, receiver] = await Promise.all([add(from, { kind: gitSource(fromUrl) }), add(to, { kind: gitSource(toUrl) })]);
    const sourceInstall = (await install(from, origin.sourceId)).result!.payload;
    if (sourceInstall.case !== "resource") throw new Error("Missing original installation receipt.");
    await toggle(from, sourceInstall.value.resourceId, true);
    const localSource = await add(from, { kind: { case: "local", value: { path: local } } });
    await install(from, localSource.sourceId);
    expect(origin.sourceId).not.toBe(receiver.sourceId);
    await expect(source.anonymous.extension.listSetupExtensionPackages({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    const narrow = await from.clients.extension.listSetupExtensionPackages({}), sourcePackage = narrow.packages.find(row => row.packageName === widget)!;
    expect(sourcePackage).toMatchObject({ backendId: "pi", enabled: true, version: "1.0.0", gitMarketName: market,
      bindings: [{ name: "first.js", ordinal: 0, receiverExtensionId: "" }, { name: "second.js", ordinal: 0, receiverExtensionId: "" }] });
    expect(narrow.packages.some(row => !row.packageName && !row.gitMarketName)).toBe(true);
    const portable = JSON.stringify(narrow.packages, (_key, value) => typeof value === "bigint" ? String(value) : value);
    for (const hidden of [sourceInstall.value.resourceId, origin.sourceId, fromUrl, fromRepo, "fixture-directory", "Friendly display alias"]) expect(portable).not.toContain(hidden);
    expect(sourcePackage.receiver).toBeUndefined();
    await change(from, { case: "removeExtensionSource", value: { sourceId: origin.sourceId, expectedRevision: origin.revision } });
    expect((await from.clients.extension.listSetupExtensionPackages({})).packages.find(row => row.packageName === widget)).toMatchObject({
      gitMarketName: market, packageContentRevision: sourceInstall.value.discoveredRevision });
    expect((await from.clients.settings.getSetupSettingsOverrides({ inspectComputer: true }))).toMatchObject({ newComputer: false, hasSetupItems: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
    await routeFixtureDiscovery(context, destination.baseUrl);
    const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks");
    const sourcePaired = page.waitForResponse(reply => reply.url() === source.baseUrl + "/joko.v1.ConnectionService/CompletePairing" && reply.request().method() === "POST");
    await pairMountedNode(page, source, "Source for plugins");
    const browserSource = fromBinary(CompletePairingResponseSchema, await (await sourcePaired).body()).result!;
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    const paired = page.waitForResponse(reply => reply.url() === destination.baseUrl + "/joko.v1.ConnectionService/CompletePairing" && reply.request().method() === "POST");
    await pairMountedNode(page, destination, "Receiving plugins");
    const browserPair = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
    const requests: SubmitOperationRequest[] = [], submitPath = destination.baseUrl + "/joko.v1.OperationService/SubmitOperation",
      readPath = destination.baseUrl + "/joko.v1.OperationService/GetOperation";
    page.on("request", request => {
      if (request.url() !== submitPath || !request.postDataBuffer()) return;
      const op = fromBinary(SubmitOperationRequestSchema, request.postDataBuffer()!);
      if (op.mutation?.payload.case === "adoptExtensionPackage" || op.mutation?.payload.case === "setExtensionEnabled") requests.push(op);
    });
    await page.goto(destination.baseUrl + "/#/settings/general");
    const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
    const preview = async () => { await settings.getByRole("combobox").selectOption({ index: 1 });
      await settings.getByRole("button", { name: "Preview source settings" }).click(); };
    const plugins = settings.getByRole("region", { name: "Global plugins" }), selected = plugins.locator("article").filter({ has: page.getByText(widget, { exact: true }) });
    await preview(); await selected.getByText("Receiving version · v1.1.0").waitFor();
    await plugins.getByText("Install this local plugin manually.").waitFor();
    await selected.getByRole("button", { name: "Review plugin" }).click();
    const review = plugins.locator("fieldset"); await review.getByRole("button", { name: "Install", exact: true }).waitFor();
    expect(await review.textContent()).not.toContain("Host forms");
    await writeCatalog(toRepo, "1.2.0", true);
    await change(to, { case: "refreshExtensionSource", value: { sourceId: receiver.sourceId, expectedRevision: receiver.revision } });
    expect((await to.clients.extension.listSetupExtensionPackages({ receivingCatalog: true })).packages.map(row => row.version)).toContain("1.2.0");
    await review.getByRole("button", { name: "Install", exact: true }).click();
    await expect.poll(() => plugins.innerText()).toContain("changed"); expect(requests).toHaveLength(0);
    await preview(); await selected.getByText("Receiving version · v1.2.0").waitFor();
    await selected.getByRole("button", { name: "Review plugin" }).click();
    await expect.poll(() => review.innerText()).toContain("Host forms");
    expect(await review.innerText()).toContain("second.js"); expect(requests).toHaveLength(0);
    await page.route(submitPath, async route => {
      const bytes = route.request().postDataBuffer();
      if (bytes && fromBinary(SubmitOperationRequestSchema, bytes).mutation?.payload.case === "setExtensionEnabled") {
        await route.fetch(); await route.abort("failed"); return;
      }
      await route.continue();
    });
    await page.route(readPath, route => route.abort("failed"));
    await review.getByRole("button", { name: "Install", exact: true }).click();
    await plugins.getByRole("button", { name: "Check original receipt" }).waitFor();
    expect(requests.map(request => request.mutation?.payload.case)).toEqual(["adoptExtensionPackage", "setExtensionEnabled"]);
    const api = destination.clients(browserPair.authKey).operation;
    const original = (await api.getOperation({ operationId: requests[1]!.operationId })).operation!;
    const adopted = (await api.getOperation({ operationId: requests[0]!.operationId })).operation!.result!.payload;
    if (adopted.case !== "resource") throw new Error("The native installer omitted its receipt.");
    expect(adopted.value).toMatchObject({ version: "1.2.0", enabled: false });
    expect(original).toMatchObject({ mutation: requests[1]!.mutation, connectionId: browserPair.connection!.connectionId,
      result: { payload: { case: "resource", value: { resourceId: adopted.value.resourceId, enabled: true } } } });
    const installed = (await to.clients.extension.listExtensions({ installed: true })).extensions.filter(entry =>
      entry.owner?.kind.case === "resource" && entry.owner.kind.value.resourceId === adopted.value.resourceId);
    expect(installed.map(entry => entry.name).sort()).toEqual(["first.js", "second.js"]); expect(installed.every(entry => entry.enabled)).toBe(true);
    await toggle(to, adopted.value.resourceId, false);
    await page.unroute(submitPath); await page.unroute(readPath); await page.goto("about:blank");
    const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
    await destination.close({ removeRoot: false }); destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory });
    const restored = await destination.clients(browserPair.authKey).operation.getOperation({ operationId: original.operationId });
    expect(restored.operation).toMatchObject({ mutation: original.mutation, requestSha256Hex: original.requestSha256Hex, result: original.result });
    await page.goto(destination.baseUrl + "/#/settings/general");
    await reconnectSavedMountedNode(page, destination.baseUrl);
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    await plugins.getByRole("button", { name: "Check original receipt" }).click();
    await expect.poll(() => plugins.innerText()).toContain(widget + " · The receiving node confirmed the requested setting.");
    expect(requests).toHaveLength(2);
    const after = await destination.clients(to.authKey).extension.listSetupExtensionPackages({ receivingCatalog: true });
    expect(after.packages.find(row => row.packageName === widget)).toMatchObject({ gitMarketName: market, enabled: false });
    await preview(); await selected.getByRole("button", { name: "Review plugin" }).click();
    await review.getByRole("button", { name: "Apply plugin setting" }).waitFor();
    await change(from, { case: "revokeDevice", value: { deviceId: browserSource.device!.deviceId, reason: "Retire source preview authorization" } });
    const denied = page.waitForResponse(reply => reply.url() === source.baseUrl + "/joko.v1.ExtensionService/ListSetupExtensionPackages"
      && reply.status() === 401, { timeout: 15_000 });
    await review.getByRole("button", { name: "Apply plugin setting" }).click(); await denied;
    expect(requests).toHaveLength(2);
    expect((await destination.clients(to.authKey).extension.listSetupExtensionPackages({})).packages.find(row => row.packageName === widget)?.enabled).toBe(false);
  } finally { repositories.clear(); await browser.close(); await Promise.all([source.close(), destination.close({ removeRoot: true })]); }
});
