import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { create as createTar } from "tar";
import type { OrchestratorApplication } from "./application.js";
import { registerConnectServices } from "./connect-services.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { ExtensionCatalogManager } from "./extension-catalog.js";
import { ExtensionSourceManager } from "./extension-source-manager.js";
import { SessionHost } from "./session-host.js";
import { mkdtemp } from "./test-paths.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { incomingScope, sessionBindingKey } from "./paired-worker-binding.js";
import { PiResourceManager } from "./resource-manager.js";
import { PluginAuthoringTools } from "./plugin-authoring-tools.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "joko-plugin-authoring-"));
  const store = new OperationalStore(join(root, "store.db"));
  cleanups.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.upsertBackend({ id: "engine", displayName: "Engine", adapterKind: "pi", version: "0.85.1", instanceGeneration: 1,
    health: "healthy", installationState: "installed", authenticationState: "authenticated", models: [], tools: [], diagnostics: [],
    capabilities: new Map([["runtime.resources", { key: "runtime.resources", supported: true, options: ["extension", "package", "skill"] }]]) });
  const workspace = join(root, "workspace"), source = join(workspace, "plugin");
  await mkdir(join(source, "extensions"), { recursive: true }); await mkdir(join(source, "ui"));
  await writeFile(join(source, "extensions", "index.js"), "export default function () {}\n");
  await writeFile(join(source, "ui", "index.html"), "<!doctype html><title>Example</title><p>Example</p>");
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "joko-authoring-test", version: "1.0.0", type: "module", files: ["extensions", "ui"],
    scripts: { prepack: 'node -e "process.exit(91)"', postinstall: 'node -e "process.exit(92)"' }, pi: { extensions: ["extensions/index.js"] },
    joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: "extensions/index.js", mainView: { html: "ui/index.html", title: "Example" } }] } } }));
  store.upsertTarget({ id: "target", backendId: "engine", displayName: "Workspace", workspaceRoot: workspace, managed: false, trusted: true });
  store.createSession({ id: "session", backendId: "engine", targetId: "target", title: "Author", binding: { opaqueRef: "native", generation: 1 }, pinned: false, archived: false,
    permissionMode: "ask", fastMode: false, planMode: false, createdAt: 1, updatedAt: 1 });
  const resources = new PiResourceManager({ store, managedRoot: join(root, "resources") }); await resources.initialize();
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] }); await artifacts.initialize();
  const workspaceOwner = { root: workspace, remote: false, assertCurrent: vi.fn() };
  const tools = new PluginAuthoringTools({ store, resources, artifacts, workingRoot: join(root, "authoring"), captureWorkspace: () => workspaceOwner });
  return { root, store, source, resources, artifacts, tools, workspaceOwner, context: { sessionId: "session", targetId: "target", generation: 1 } };
}

async function attachmentFixture() {
  const f = await fixture();
  const { root, store, artifacts, resources } = f;
  const host = new SessionHost(store, artifacts, []);
  cleanups.push(() => host.dispose());
  await host.initialize();
  const credentials = new CredentialManager({ vault: await CredentialVault.open(join(root, "vault.key")), storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  const catalog = new ExtensionCatalogManager({ store, credentials });
  catalog.initialize();
  const sources = new ExtensionSourceManager({ store, cacheRoot: join(root, "source-cache"), homeDirectory: root });
  await sources.initialize();
  const connections = new ConnectionManager(store);
  for (const id of ["author", "observer"]) store.createConnection({ id, name: id, authKeyDigest: digestAuthKey(id + "-key") });
  const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [], artifacts,
    sessionHost: host, extensionCatalog: catalog, extensionSources: sources, connections, piResources: resources
  } as unknown as OrchestratorApplication;
  const transport = createRouterTransport(router => registerConnectServices(router, application));
  const extensions = createClient(contract.ExtensionService, transport), operations = createClient(contract.OperationService, transport);
  const auth = (id = "author") => ({ headers: { authorization: "Bearer " + id + "-key" } });
  const attach = (id: string) => {
    const record = store.transaction(() => store.adoptSessionArtifact({ blob: store.getArtifact(id).blob, sessionId: "session" }));
    return { sessionId: "session", artifactId: id, blobId: id, fileName: record.blob.fileName!, byteSize: BigInt(record.blob.byteLength) };
  };
  const pack = async () => {
    const result = await f.tools.callTool("pack_extension_package", { directory: "plugin" }, new AbortController().signal, f.context);
    expect(result.isError, JSON.stringify(result.content)).toBe(false);
    const blob = result.hostArtifacts![0]!.blob;
    expect(store.getArtifact(blob.id).sessionId).toBe("session");
    return { sessionId: "session", artifactId: blob.id, blobId: blob.id, fileName: blob.fileName!, byteSize: BigInt(blob.byteLength) };
  };
  const preview = (attachment: ReturnType<typeof attach>) =>
    extensions.getExtensionPackagePreview({ backendId: "engine", attachment }, auth()).then(result => result.preview!);
  const adopt = (operationId: string, value: contract.ExtensionPackagePreview, allowSourceReplacement = false, caller = "author") =>
    operations.submitOperation({ operationId, connectionId: caller, mutation: { payload: { case: "adoptExtensionPackage", value: {
      reviewedAttachment: value.reviewedAttachment, backendId: value.backendId, expectedAction: value.action,
      expectedCurrentResourceId: value.currentResource?.resourceId ?? "", expectedCurrentResourceRevision: value.currentResource?.resourceRevision,
      allowSourceReplacement
    } } } }, auth(caller));
  return { ...f, connections, attach, pack, preview, adopt, catalog };
}

it("reviews a task package over Connect and commits only the confirmed bytes through the Resource owner", async () => {
  const f = await attachmentFixture();
  const attachment = await f.pack(), review = await f.preview(attachment);
  expect(review).toMatchObject({ packageName: "joko-authoring-test", action: contract.ExtensionPackageAction.INSTALL,
    reviewedAttachment: { attachment, connectionId: "author", sha256Hex: f.store.getArtifact(attachment.artifactId).blob.sha256 },
    preservesEnabled: false, disabledLifecycleScripts: ["postinstall"] });
  expect(f.resources.list()).toHaveLength(0);
  await expect(f.adopt("wrong-owner", review, false, "observer")).rejects.toMatchObject({ code: Code.Aborted });
  await expect(f.adopt("wrong-bytes", { ...review, reviewedAttachment: { ...review.reviewedAttachment!, sha256Hex: "0".repeat(64) } }))
    .rejects.toMatchObject({ code: Code.Aborted });
  expect((await f.adopt("wrong-tree", { ...review, reviewedAttachment: {
    ...review.reviewedAttachment!, packageContentRevision: "sha256:" + "0".repeat(64)
  } })).operation?.state).toBe(contract.OperationState.FAILED);
  expect(f.resources.list()).toHaveLength(0);
  const installed = await f.adopt("attach-install", review);
  expect(installed.operation).toMatchObject({ state: contract.OperationState.SUCCEEDED, result: { payload: { case: "resource" } } });
  expect((await f.adopt("attach-install", review)).operation?.result).toEqual(installed.operation?.result);
  expect(f.resources.list()).toMatchObject([{ id: review.resourceId, state: "installed", enabled: false,
    discoveredRevision: review.reviewedAttachment?.packageContentRevision }]);
  expect(f.catalog.snapshot().entries.some(entry => entry.owner.kind === "resource" && entry.owner.resourceId === review.resourceId)).toBe(true);
  await writeFile(join(f.source, "extensions", "index.js"), "export default function replacement() {}\n");
  const replacement = await f.preview(await f.pack());
  expect(replacement).toMatchObject({ sourceReplacement: true, action: contract.ExtensionPackageAction.REPLACE,
    currentResource: { resourceId: review.resourceId } });
  expect((await f.adopt("unconfirmed-replacement", replacement)).operation)
    .toMatchObject({ state: contract.OperationState.FAILED, result: { payload: { case: "acknowledgement", value: { accepted: false } } } });
  expect(f.resources.get(review.resourceId).state).toBe("installed");
  expect((await f.adopt("confirmed-replacement", replacement, true)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
  expect(f.resources.get(replacement.resourceId)).toMatchObject({ state: "installed", enabled: false });
  expect(f.resources.get(review.resourceId).state).toBe("removed");
}, 30_000);

it("rejects ordinary archives, external paths, stale Backend generations and revocation during attachment review", async () => {
  const f = await attachmentFixture();
  const archive = join(f.root, "notes.tgz");
  const stage = async (fileName: string, bytes: Uint8Array) =>
    f.attach((await f.artifacts.ingestBytes(bytes, { fileName, mimeType: "application/gzip", expiresAt: Date.now() + 60_000 })).id);
  await mkdir(join(f.root, "package", "extensions"), { recursive: true });
  await writeFile(join(f.root, "package", "extensions", "helper.js"), "export const helper = 1;");
  await writeFile(join(f.root, "package", "package.json"), JSON.stringify({ name: "ordinary", version: "1.0.0" }));
  await createTar({ file: archive, gzip: true, cwd: f.root }, ["package"]);
  const ordinary = await stage("notes.tgz", await readFile(archive));
  await expect(f.preview(ordinary)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await writeFile(join(f.root, "package", "package.json"), JSON.stringify({
    name: "declared-tool", version: "1.0.0", pi: { extensions: ["extensions/helper.js"] }
  }));
  await createTar({ file: archive, gzip: true, cwd: f.root }, ["package"]);
  const valid = await readFile(archive);
  await expect(f.preview(await stage("tool.tgz", valid))).resolves.toMatchObject({ packageName: "declared-tool" });
  await expect(f.preview(await stage("nested.tgz", gzipSync(valid)))).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await createTar({ file: archive, gzip: true, cwd: f.root }, ["package", "workspace/plugin/package.json"]);
  await expect(f.preview(await stage("outside.tgz", await readFile(archive)))).rejects.toMatchObject({ code: Code.FailedPrecondition });
  const attachment = await f.pack();
  await expect(f.preview({ ...attachment, fileName: "../plugin.tgz" })).rejects.toMatchObject({ code: Code.InvalidArgument });
  const reviewed = await f.preview(attachment);
  const backend = f.store.getBackend("engine").descriptor;
  const { generation } = f.store.reserveBackendInstanceGeneration({ backendId: backend.id, adapterKind: backend.adapterKind });
  f.store.publishBackendInstanceDescriptor({ descriptor: { ...backend, instanceGeneration: generation }, expectedCurrentGeneration: backend.instanceGeneration });
  await expect(f.adopt("stale-backend", reviewed)).rejects.toMatchObject({ code: Code.Aborted });
  const inspect = f.resources.inspectPackageCandidate.bind(f.resources);
  vi.spyOn(f.resources, "inspectPackageCandidate").mockImplementationOnce(async (...params) => {
    const inspected = await inspect(...params);
    f.connections.revoke("author");
    return inspected;
  });
  await expect(f.preview(attachment)).rejects.toThrow();
  expect(f.resources.list()).toHaveLength(0);
}, 30_000);
it("refuses Worker attachments even with an earlier ordinary task review or an incomplete pairing index", async () => {
  const f = await attachmentFixture();
  const attachment = await f.pack(), review = await f.preview(attachment);
  const inspect = vi.spyOn(f.resources, "inspectPackageCandidate");
  const serviceKind = vi.spyOn(f.store, "sessionCreationServiceKind").mockReturnValue("collaboration");
  await expect(f.preview(attachment)).rejects.toMatchObject({ code: Code.Aborted });
  serviceKind.mockRestore();
  f.store.setSetting("service", attachment.sessionId, sessionBindingKey, "incoming-worker");
  await expect(f.preview(attachment)).rejects.toMatchObject({ code: Code.Aborted });
  for (const state of ["active", "released"]) {
    f.store.setSetting("service", incomingScope, "incoming-worker", { sessionId: attachment.sessionId, state });
    await expect(f.preview(attachment)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(f.adopt("worker-" + state, review)).rejects.toMatchObject({ code: Code.Aborted });
  }
  expect(inspect).not.toHaveBeenCalled();
  expect(f.resources.list()).toHaveLength(0);
}, 30_000);

it("discards the prepared attachment when authorization is withdrawn before the Resource commit", async () => {
  const f = await attachmentFixture();
  const review = await f.preview(await f.pack());
  const prepare = f.resources.prepareExtensionPackage.bind(f.resources);
  const dispose = vi.spyOn(f.resources, "discardPreparedMutation");
  vi.spyOn(f.resources, "prepareExtensionPackage").mockImplementationOnce(async input => {
    const staged = await prepare(input);
    f.connections.revoke("author");
    return staged;
  });
  expect((await f.adopt("revoked-before-commit", review)).operation).toMatchObject({
    state: contract.OperationState.FAILED, error: { code: "EFFECT_FAILED" },
    result: { payload: { case: "acknowledgement", value: { accepted: false } } }
  });
  await expect(f.preview(review.reviewedAttachment!.attachment!)).rejects.toMatchObject({ code: Code.Unauthenticated });
  expect(dispose).toHaveBeenCalledOnce();
  expect(f.resources.list()).toHaveLength(0);
  expect(f.catalog.snapshot().entries).toHaveLength(0);
}, 30_000);
it("validates real source and returns actual npm archive bytes without running lifecycle scripts or installing", async () => {
  const f = await fixture(); const signal = new AbortController().signal;
  const validated = await f.tools.callTool("validate_extension_package", { directory: "plugin" }, signal, f.context);
  expect(validated.isError).toBe(false); expect(validated.structuredContent).toMatchObject({ name: "joko-authoring-test", validated: true, installed: false });
  const packed = await f.tools.callTool("pack_extension_package", { directory: "plugin" }, signal, f.context);
  expect(packed.isError, JSON.stringify(packed.content)).toBe(false);
  expect(packed.hostArtifacts).toHaveLength(1);
  const blob = packed.hostArtifacts![0]!.blob;
  expect(blob.mimeType).toBe("application/gzip"); expect(blob.fileName).toBe("joko-authoring-test-1.0.0.tgz");
  const stored = await f.artifacts.readBlob(blob);
  expect(Buffer.from(stored.data).subarray(0, 2)).toEqual(Buffer.from([31, 139]));
  expect(f.resources.list({})).toHaveLength(0);
}, 30_000);
it("rejects a malformed declaration, another Workspace and a late Session generation", async () => {
  const f = await fixture(); const signal = new AbortController().signal;
  expect((await f.tools.callTool("validate_extension_package", { directory: "../../elsewhere" }, signal, f.context)).isError).toBe(true);
  const inspect = f.resources.inspectPackageCandidate.bind(f.resources);
  vi.spyOn(f.resources, "inspectPackageCandidate").mockImplementationOnce(async (...args) => {
    const value = await inspect(...args), session = f.store.getSession("session");
    f.store.updateSession("session", { binding: { opaqueRef: "replacement", generation: 2 } }, session.revision); return value;
  });
  expect((await f.tools.callTool("pack_extension_package", { directory: "plugin" }, signal, f.context)).isError).toBe(true);
  await writeFile(join(f.source, "package.json"), JSON.stringify({ name: "broken", version: "1.0.0", pi: { extensions: ["missing.js"] } }));
  expect((await f.tools.callTool("validate_extension_package", { directory: "plugin" }, signal, { ...f.context, generation: 2 })).isError).toBe(true);
});
it("uses the actual task checkout and refuses a Session-level remote Workspace before local reads", async () => {
  const f = await fixture(), signal = new AbortController().signal;
  // The source exists only in the checkout, while the Target still points at the original project.
  f.store.upsertTarget({ ...f.store.getTarget("target").descriptor, workspaceRoot: join(f.root, "original-project") });
  expect((await f.tools.callTool("validate_extension_package", { directory: "plugin" }, signal, f.context)).isError).toBe(false);
  f.workspaceOwner.remote = true;
  const inspect = vi.spyOn(f.resources, "inspectPackageCandidate");
  expect((await f.tools.callTool("pack_extension_package", { directory: "plugin" }, signal, f.context)).isError).toBe(true);
  expect(inspect).not.toHaveBeenCalled();
  f.workspaceOwner.remote = false; f.workspaceOwner.assertCurrent.mockImplementation(() => { throw Error("Checkout lease retired"); });
  expect((await f.tools.callTool("validate_extension_package", { directory: "plugin" }, signal, f.context)).isError).toBe(true);
  expect(inspect).not.toHaveBeenCalled();
});
it("packs the actual runnable example shipped with the creator Skill", async () => {
  const f = await fixture();
  await cp(fileURLToPath(new URL("./system-skills/joko-plugin-creator/examples/status/", import.meta.url)), f.source, { recursive: true, force: true });
  const packed = await f.tools.callTool("pack_extension_package", { directory: "plugin" }, new AbortController().signal, f.context);
  expect(packed.isError, JSON.stringify(packed.content)).toBe(false);
  expect(packed.hostArtifacts?.[0]?.blob.fileName).toBe("joko-status-example-0.1.0.tgz");
  expect(packed.structuredContent).toMatchObject({ name: "joko-status-example", validated: true, installed: false });
}, 30_000);
