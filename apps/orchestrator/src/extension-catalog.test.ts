import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { registerConnectServices } from "./connect-services.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { ExtensionCatalogManager } from "./extension-catalog.js";
import { ExtensionStatusSubscriptions, type StatusWatch } from "./extension-status-subscriptions.js";
import { statusWatchControls } from "./extension-remote-status.js";
import { resolveHostAction, type ExtensionHostAction } from "./extension-host-actions.js";
import { ExtensionProjectPolicies } from "./extension-project-policy.js";
import type { ExtensionSourceDescriptor } from "./extension-source-manager.js";
import type { McpServerDescriptor } from "./mcp-router.js";
import type { PiResourceDescriptor } from "./resource-manager.js";
import { extensionNetworkCredentialReference } from "./extension-cards/network-manifest.js";
import { ExtensionSettingsManager } from "./extension-settings.js";
import { EXTENSION_NODE_PERMISSION_ID, parseExtensionHostUi, parseExtensionRuntime } from "./extension-surface-manifest.js";
import type { ExtensionMainViewSurface } from "./extension-main-view-manager.js";
import { SessionHost } from "./session-host.js";
import { SessionHelperSettings } from "./session-helper-settings.js";
import { RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";

const NOW = 1_800_000_000_000;

const registeredSettings = [
  { id: "show_labels", type: "boolean", title: "Labels", default: false },
  { id: "zoom", type: "number", title: "Scale", default: 1, min: 0.1, max: 3 },
  { id: "color", type: "string", title: "Color", maxLength: 4, default: "blue",
    options: [{ label: "Blue", value: "blue" }, { label: "Red", value: "red" }] }
];

it("validates scalar plugin fields, constraints, options and defaults on package ingestion", () => {
  expect(parseExtensionHostUi({ settings: registeredSettings }).settings).toEqual(registeredSettings);
  for (const settings of [
    [...registeredSettings, registeredSettings[0]], [{ ...registeredSettings[0], id: "constructor" }],
    [{ ...registeredSettings[0], min: 0 }], [{ ...registeredSettings[0], default: 1 }],
    [{ ...registeredSettings[1], max: 0 }], [{ ...registeredSettings[1], maxLength: 4 }],
    [{ ...registeredSettings[1], default: Infinity }], [{ ...registeredSettings[2], maxLength: 3 }],
    [{ ...registeredSettings[2], default: "pink" }], [{ ...registeredSettings[2], options: [] }],
    [{ ...registeredSettings[2], options: [registeredSettings[2]!.options![0], registeredSettings[2]!.options![0]] }]
  ]) expect(() => parseExtensionHostUi({ settings })).toThrow();
});

it("reviews plugin settings against the approved installation, preserves private runtime keys and replays the original result", async () => {
  const { root, store, credentials, catalog } = await fixture();
  try {
    const vault = await CredentialVault.open(join(root, "vault.key"));
    const hostUi = parseExtensionHostUi({ settings: registeredSettings });
    const installed = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", hostUi }] });
    const entry = catalog.reconcile([installed], []).entries[0]!;
    const notifyDeclared = vi.fn((_id: string, assertCurrent: () => void) => assertCurrent());
    const manager = new ExtensionSettingsManager({ store, vault, credentials, catalog, fetch, notifyDeclared });
    const connections = new ConnectionManager(store, { now: () => NOW });
    const challenge = connections.issuePairing("owner", { id: "owner", defaultName: "Owner", kind: "web" });
    const { connection } = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "owner" });
    const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
    const service = new SessionHelperSettings({ store, plugins: manager.declared, approve, locale: () => "en", archive: () => undefined,
      governance: new RuntimeGovernanceSettingsRepository({ store, now: () => NOW }), applyPriority: async () => {} });
    const call = (name: string, args: Record<string, unknown>, index = 0, canUpdate = true) => service.call(name, args, {
      sessionId: "task", targetId: "private-target", generation: 1, inputQueueItem: { id: "queue", runId: "run", attemptId: "attempt" },
      requestIdentity: index.toString(16).padStart(64, "0"), effectIdentity: index.toString(16).padStart(64, "a")
    }, { connection, canUpdate, assertCurrent: () => {} });
    const section = "plugins." + entry.id;
    const read = async () => await call("get_app_settings", { section }) as { revision: string };
    const list = () => call("list_app_settings", { query: section });
    expect(await list()).toEqual({ sections: [] });
    let setup = catalog.beginSetup(entry.id, entry.revision);
    const attemptId = setup.setup.attemptId!;
    for (const fieldId of ["permission-confirmation", contract.EXTENSION_HOST_UI_PERMISSION]) {
      if (setup.setup.fields.some(field => field.id === fieldId)) {
        setup = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId, value: true, expectedRevision: setup.revision });
      }
    }
    const ready = catalog.completeSetup(entry.id, attemptId, setup.revision);
    expect(ready.permissions).toContainEqual(expect.objectContaining({ id: contract.EXTENSION_HOST_UI_PERMISSION, granted: true }));
    expect(await list()).toMatchObject({ sections: [{ section, canReset: true }] });
    const write = (data: unknown) => store.setSetting("service", "extension-runtime-kv", entry.id,
      vault.seal(JSON.stringify({ version: 1, data }), entry.id));
    const raw = () => store.findSetting<ReturnType<typeof vault.seal>>("service", "extension-runtime-kv", entry.id)!.value;
    const kv = () => JSON.parse(vault.open(raw(), entry.id)).data;
    write({ zoom: 2, color: "old", runtime: { private: "never disclosed" } });
    const before = await read();
    expect(before).toMatchObject({ value: { zoom: 2, color: "blue", show_labels: false }, overrides: { zoom: 2 },
      patchSchema: { properties: { zoom: { minimum: 0.1, maximum: 3 }, color: { enum: ["blue", "red"] } } } });
    expect(JSON.stringify(before)).not.toContain("never disclosed");
    const update = { section, expectedRevision: before.revision, patch: { show_labels: true, color: "red" } };
    for (const patch of [{}, { zoom: 4 }, { color: "pink" }, { show_labels: 0 }, { runtime: "expose" }]) {
      await expect(call("update_app_settings", { ...update, patch }, 1)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    await expect(call("update_app_settings", update, 1, false)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(approve).not.toHaveBeenCalled();
    const saved = await call("update_app_settings", update, 1) as { revision: string };
    expect(saved).toMatchObject({ value: { zoom: 2, show_labels: true, color: "red" }, replayed: false });
    expect(approve.mock.calls[0]![0].summary).not.toContain("never disclosed");
    expect(kv()).toEqual({ zoom: 2, color: "red", show_labels: true, runtime: { private: "never disclosed" } });
    expect(notifyDeclared).toHaveBeenCalledOnce();
    approve.mockImplementationOnce(async () => false);
    const reset = { section, expectedRevision: saved.revision };
    await expect(call("reset_app_settings", reset, 2)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(call("reset_app_settings", reset, 2)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(approve).toHaveBeenCalledTimes(2);
    await call("reset_app_settings", reset, 3);
    expect(kv()).toEqual({ runtime: { private: "never disclosed" } });
    expect(await call("update_app_settings", update, 1)).toMatchObject({ ...saved, replayed: true });
    expect(notifyDeclared).toHaveBeenCalledTimes(2);
    expect(kv()).toEqual({ runtime: { private: "never disclosed" } });
    approve.mockImplementationOnce(async () => { write({ zoom: 1.5 }); return true; });
    await expect(call("update_app_settings", { ...update, expectedRevision: (await read()).revision }, 4))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(kv()).toEqual({ zoom: 1.5 });
    approve.mockImplementationOnce(async () => {
      catalog.reviewHostUi(entry.id, ready.revision, attemptId, "disable");
      return true;
    });
    await expect(call("reset_app_settings", { section, expectedRevision: (await read()).revision }, 5))
      .rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(kv()).toEqual({ zoom: 1.5 });
    expect(await list()).toEqual({ sections: [] });
    await expect(read()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  } finally { store.close(); }
});

it("recovers incompatible parameters in the original Vault owner, fences ABA writes and clears only the selected secret", async () => {
  const { root, store, credentials, catalog } = await fixture();
  try {
    const vault = await CredentialVault.open(join(root, "vault.key"));
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html", tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, readOnly: true }],
      network: { hosts: ["api.example.com"], secrets: [
        { key: "token", label: "Token", inject: { header: "X-Token", format: "{value}" }, check: { url: "https://api.example.com/check", bodyFormat: '{"value":"{value}"}', validPath: "active", validValue: true } },
        { key: "secondary", label: "Second token", inject: { header: "X-Second", format: "{value}" } }
      ] } });
    const packageResource = resource({ kind: "package", discoveredRevision: `sha256:${"a".repeat(64)}`, resourceDetails: [{
      kind: "extension", name: "Settings", entryPath: "extension.ts", settings: { html: "ui/settings/index.html" }, runtime,
      compatibility: "supported", compatibilityIssues: [], detectedApis: [], adaptedApis: [], unsupportedApis: []
    }] });
    const extension = catalog.reconcile([packageResource], []).entries[0]!;
    const surface: ExtensionMainViewSurface = { id: `extension_surface_${"a".repeat(32)}`, extensionId: extension.id, endpoint: "/private", expiresAt: NOW + 600_000,
      authority: { extensionId: extension.id, resourceId: packageResource.id, resourceRevision: packageResource.versionNumber,
        discoveredRevision: packageResource.discoveredRevision, backendId: "pi", backendRevision: 1n, backendGeneration: 1,
        packageName: "sample-settings", extensionEntry: "extension.ts", mainView: { html: "ui/settings/index.html" }, settings: { html: "ui/settings/index.html" } } };
    const manager = new ExtensionSettingsManager({ store, vault, credentials, catalog, fetch: vi.fn(async () => Response.json({ active: true, secret: "upstream-hidden" })) });
    expect(manager.read(surface)).toEqual({ revision: "0", dataJson: "{}" });
    manager.write(surface, "0", '{"folder":"inbox"}');
    const saved = manager.read(surface);
    expect(saved.dataJson).toBe('{"folder":"inbox"}');
    expect(JSON.stringify(store.findSetting("service", "extension-runtime-kv", extension.id)?.value)).not.toContain("inbox");
    // The existing runtime writes this exact encrypted setting too. Even an ABA
    // parameter value cannot make an older editor revision current again.
    store.setSetting("service", "extension-runtime-kv", extension.id, vault.seal('{"version":1,"data":{"folder":"other"}}', extension.id));
    store.setSetting("service", "extension-runtime-kv", extension.id, vault.seal('{"version":1,"data":{"folder":"inbox"}}', extension.id));
    expect(() => manager.write(surface, saved.revision, '{"folder":"stale"}')).toThrow(/changed/u);
    const legacy = store.setSetting("service", "extension-runtime-kv", extension.id, vault.seal('{"version":1,"data":["old folder"]}', extension.id));
    const editor = manager.read(surface);
    expect(editor).toEqual({ revision: legacy.revision.toString(), dataJson: "{}" });
    expect(() => manager.write(surface, saved.revision, '{"folder":"stale"}')).toThrow(/changed/u);
    expect(store.findSetting("service", "extension-runtime-kv", extension.id)?.value).toEqual(legacy.value);
    manager.write(surface, editor.revision, '{"folder":"recovered"}');
    const recovered = manager.read(surface);
    expect(recovered.dataJson).toBe('{"folder":"recovered"}');
    expect(BigInt(recovered.revision)).toBeGreaterThan(legacy.revision);
    const candidate = manager.beginCheck(surface, "token", "connection-one");
    credentials.upload(candidate.credentialUploadTicketId, "uninstalled-candidate", "connection-one");
    expect(await manager.check(surface, "token", candidate.credentialUploadTicketId, "connection-one", new AbortController().signal, () => undefined)).toEqual({ valid: true });
    expect(credentials.list()).toHaveLength(0);
    let current = catalog.beginSetup(extension.id, extension.revision);
    for (const [field, secret] of [["network-secret:token", "installed-first"], ["network-secret:secondary", "installed-second"]] as const) {
      const ticket = catalog.beginSetupCredentialUpload({ extensionId: extension.id, attemptId: current.setup.attemptId!, fieldId: field, kind: "header_secret", connectionId: "connection-one" });
      credentials.upload(ticket.credentialUploadTicketId, secret, "connection-one");
      current = await catalog.commitSetupCredential({ extensionId: extension.id, attemptId: current.setup.attemptId!, fieldId: field,
        credentialUploadTicketId: ticket.credentialUploadTicketId, connectionId: "connection-one", expectedRevision: current.revision });
    }
    const network = runtime.network!;
    const installedSecrets = network.secrets ?? [];
    expect(installedSecrets).toHaveLength(2);
    const references = ["token", "secondary"].map(key => extensionNetworkCredentialReference(extension.id, network,
      installedSecrets.find(secret => secret.key === key)!));
    expect(references.filter(reference => credentials.find(reference) !== undefined)).toHaveLength(2);
    expect(credentials.list()).toHaveLength(0);
    current = await catalog.clearSetupCredential(extension.id, "network-secret:token", current.revision, () => undefined);
    expect(references.filter(reference => credentials.find(reference) !== undefined)).toHaveLength(1);
    expect(credentials.find(references[0]!)).toBeUndefined();
    expect(credentials.resolve(references[1]!)).toBe("installed-second");
    expect(credentials.list()).toHaveLength(0);
    expect(current.setup.fields.find(field => field.id === "network-secret:token")?.configured).toBe(false);
    expect(current.setup.fields.find(field => field.id === "network-secret:secondary")?.configured).toBe(true);
    expect(() => manager.write(surface, manager.read(surface).revision, '{"value":"installed-second"}')).toThrow(/credentials/u);
    catalog.reconcile([resource({ ...packageResource, versionNumber: 5n })], []);
    expect(() => manager.read(surface)).toThrow(/installation changed/u);
  } finally { store.close(); }
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "joko-extension-catalog-"));
  const store = new OperationalStore(join(root, "orchestrator.db"), { now: () => NOW });
  const credentials = new CredentialManager({
    vault: await CredentialVault.open(join(root, "vault.key")),
    storagePath: join(root, "credentials.json"),
    now: () => NOW
  });
  await credentials.initialize();
  const catalog = new ExtensionCatalogManager({ store, credentials, now: () => NOW });
  catalog.initialize();
  return { root, store, credentials, catalog };
}

it("keeps the previous credential when setup is cancelled during the credential file replacement", async () => {
  const { root, store, credentials, catalog } = await fixture();
  try {
    const secret = { key: "token", label: "Token", inject: { header: "X-Token", format: "{value}" } };
    const network = { hosts: ["api.example.test"], secrets: [secret] };
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html", tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, readOnly: true }], network });
    const installed = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime }] });
    const entry = catalog.reconcile([installed], []).entries[0]!;
    const attempt = catalog.beginSetup(entry.id, entry.revision), attemptId = attempt.setup.attemptId!;
    const args = { extensionId: entry.id, attemptId, fieldId: "network-secret:token", connectionId: "setup-connection" };
    const upload = (value: string) => {
      const { credentialUploadTicketId } = catalog.beginSetupCredentialUpload({ ...args, kind: "header_secret" });
      credentials.upload(credentialUploadTicketId, value, args.connectionId);
      return credentialUploadTicketId;
    };
    const saved = await catalog.commitSetupCredential({ ...args, expectedRevision: attempt.revision, credentialUploadTicketId: upload("fixture-original") });
    const reference = extensionNetworkCredentialReference(entry.id, network, secret);
    const original = credentials.find(reference);
    expect(original?.generation).toBeDefined();

    const commit = credentials.commitManagedUpload.bind(credentials);
    vi.spyOn(credentials, "commitManagedUpload").mockImplementationOnce(async input => {
      const adoption = input.adoption!;
      let checks = 0;
      return commit({ ...input, adoption: { ...adoption, assertCurrent: () => {
        adoption.assertCurrent();
        // The second Vault check runs immediately before the staged file replaces the old file.
        if (++checks === 2) catalog.cancelSetup(entry.id, attemptId, saved.revision);
      } } });
    });
    await expect(catalog.commitSetupCredential({ ...args, expectedRevision: saved.revision,
      credentialUploadTicketId: upload("fixture-replacement") })).rejects.toThrow("changed concurrently");
    expect(catalog.snapshot().entries[0]?.setup.state).toBe("cancelled");
    expect(credentials.find(reference)?.generation).toBe(original?.generation);
    const reopened = new CredentialManager({ vault: await CredentialVault.open(join(root, "vault.key")), storagePath: join(root, "credentials.json"), now: () => NOW });
    await reopened.initialize();
    expect(reopened.find(reference)?.generation).toBe(original?.generation);
  } finally { store.close(); }
});

it("reclaims the bounded upload capacity when the original setup attempt is cancelled", async () => {
  const { store, credentials, catalog } = await fixture();
  try {
    const network = { hosts: ["api.example.test"], secrets: [{ key: "token", label: "Token", inject: { header: "X-Token", format: "{value}" } }] };
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html",
      tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, readOnly: true }], network });
    const entry = catalog.reconcile([resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime }] })], []).entries[0]!;
    const setup = catalog.beginSetup(entry.id, entry.revision);
    const args = { extensionId: entry.id, attemptId: setup.setup.attemptId!, fieldId: "network-secret:token",
      connectionId: "setup-connection", kind: "header_secret" as const };
    const ids = Array.from({ length: 128 }, () => catalog.beginSetupCredentialUpload(args).credentialUploadTicketId);
    expect(() => catalog.beginSetupCredentialUpload(args)).toThrow("Too many pending");
    const cancelled = catalog.cancelSetup(entry.id, args.attemptId, setup.revision);
    expect(() => credentials.upload(ids[0]!, "retired test input", args.connectionId)).toThrow("invalid, expired, or already consumed");
    const next = catalog.beginSetup(entry.id, cancelled.revision);
    expect(catalog.beginSetupCredentialUpload({ ...args, attemptId: next.setup.attemptId! }).credentialUploadTicketId).toBeTruthy();
  } finally { store.close(); }
});

it("keeps script-enabled phone previews separate from ordinary interactive cards and other plugin grants", async () => {
  const { catalog, store } = await fixture();
  try {
    const shape = { html: "ui/runtime/index.html", tools: [{ name: "play", description: "Play", inputSchema: { type: "object" } }] };
    expect(() => parseExtensionRuntime({ ...shape, card: { mobilePreview: "true" } })).toThrow();
    const runtime = parseExtensionRuntime({ ...shape, card: { mobilePreview: true } });
    const installation = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime }] });
    let entry = catalog.reconcile([installation], []).entries[0]!;
    const granted = (id: string) => entry.permissions.find(permission => permission.id === id)?.granted;
    for (const grant of [false, true]) {
      entry = catalog.beginSetup(entry.id, entry.revision);
      const attemptId = entry.setup.attemptId!;
      if (grant) entry = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId: "runtime-card-preview",
        value: true, expectedRevision: entry.revision });
      entry = catalog.completeSetup(entry.id, attemptId, entry.revision);
      expect(granted("runtime-card")).toBe(true);
      expect(granted("runtime-card-preview")).toBe(grant);
    }
    entry = catalog.reconcile([{ ...installation, enabled: false }], []).entries[0]!;
    expect(granted("runtime-card-preview")).toBe(false);
  } finally { store.close(); }
});

it("keeps plugin Provider usage off until this installation receives its own grant", async () => {
  const { catalog, store } = await fixture();
  try {
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html", tools: [], usage: true, deviceSync: true });
    const installation = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime }] });
    let entry = catalog.reconcile([installation], []).entries[0]!;
    const granted = (id: string) => entry.permissions.find(value => value.id === id)?.granted;
    for (const grant of [false, true]) {
      entry = catalog.beginSetup(entry.id, entry.revision);
      const attemptId = entry.setup.attemptId!;
      if (grant) entry = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId: "runtime-provider-usage",
        value: true, expectedRevision: entry.revision });
      entry = catalog.completeSetup(entry.id, attemptId, entry.revision);
      expect(granted("runtime-device-sync")).toBe(true);
      expect(granted("runtime-provider-usage")).toBe(grant);
    }
    entry = catalog.reconcile([{ ...installation, enabled: false }], []).entries[0]!;
    expect(granted("runtime-provider-usage")).toBe(false);
  } finally { store.close(); }
});

it("requires a separate current grant for a packaged worker even when HTTPS is already approved", async () => {
  const { catalog, store } = await fixture();
  try {
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html", tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
      network: { hosts: ["files.example.test"] }, node: { entry: "worker.mjs", methods: ["read"] } });
    const installation = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime }] });
    let entry = catalog.reconcile([installation], []).entries[0]!;
    const isGranted = () => entry.permissions.find(permission => permission.id === EXTENSION_NODE_PERMISSION_ID)?.granted;
    const finishSetup = (grantWorker: boolean) => {
      entry = catalog.beginSetup(entry.id, entry.revision);
      const attemptId = entry.setup.attemptId!;
      const approve = (fieldId: string) => {
        entry = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId, value: true, expectedRevision: entry.revision });
      };
      approve("permission-confirmation");
      if (grantWorker) approve(EXTENSION_NODE_PERMISSION_ID);
      entry = catalog.completeSetup(entry.id, attemptId, entry.revision);
    };
    finishSetup(false);
    expect(entry.setup.state).toBe("ready");
    expect(isGranted()).toBe(false);
    finishSetup(true);
    expect(isGranted()).toBe(true);
    entry = catalog.reconcile([{ ...installation, enabled: false }], []).entries[0]!;
    expect(isGranted()).toBe(false);
  } finally { store.close(); }
});

it("derives the paired status controller from the authenticated connection and fences an open popover", async () => {
  const { root, store, catalog } = await fixture();
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  const host = new SessionHost(store, artifacts, []);
  try {
    await artifacts.initialize(); await host.initialize();
    const connection = (id: string) => {
      store.createConnection({ id, name: id, authKeyDigest: digestAuthKey(id), device: { kind: "desktop", defaultName: id } });
      return { headers: { authorization: `Bearer ${id}` } };
    };
    const auth = connection("original"), other = connection("other");
    connection("device");
    const device = store.setDeviceRemoteControlEnabled("device", true);
    const relation = store.setDeviceControlRelation({ controllerDeviceId: "original", targetDeviceId: device.id,
      outboundEnabled: true, inboundAllowed: true });
    const remoteWorkspace = { kind: "device_peer" as const, controllerDeviceId: "original", targetDeviceId: device.id, workspaceRoot: "/project" };
    store.upsertBackend({ id: "pi", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "pi", instanceGeneration: 1,
      installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "peer", backendId: "pi", displayName: "Peer", workspaceRoot: "/project", managed: false, trusted: true, remoteWorkspace });
    store.createSession({ id: "task", backendId: "pi", targetId: "peer", title: "Task", binding: { opaqueRef: "native", generation: 1 },
      pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1, remoteWorkspace });
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html",
      tools: [{ name: "check", description: "Check", inputSchema: { type: "object" }, readOnly: true }] });
    const hostUi = parseExtensionHostUi({ capabilities: ["history", "draft"], views: [
      { id: "info", title: "Info", scope: "task", html: "ui/info/index.html" }
    ], contributions: [
      { id: "run", title: "Check", position: "statusbar", kind: "button", remoteSessions: true, tool: "check" },
      { id: "details", title: "Details", position: "statusbar.trailing", kind: "button", remoteSessions: true, view: "info", presentation: "popover" },
      { id: "only-here", title: "Local", position: "statusbar", kind: "button", tool: "check" },
      { id: "progress", title: "Progress", position: "statusbar", kind: "status", remoteSessions: true, liveStatus: true },
      { id: "info-live", title: "Status", position: "statusbar.trailing", kind: "button", remoteSessions: true, liveStatus: true,
        view: "info", presentation: "popover" }
    ] });
    const installed = resource({ kind: "package", packageIdentity: "test-status",
      resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime, hostUi }] });
    let entry = catalog.reconcile([installed], []).entries[0]!;
    const grant = (paired: boolean) => {
      entry = catalog.beginSetup(entry.id, entry.revision);
      const attemptId = entry.setup.attemptId!;
      for (const fieldId of [contract.EXTENSION_HOST_UI_PERMISSION, contract.EXTENSION_COMPOSER_DRAFT_PERMISSION,
        ...(paired ? [contract.EXTENSION_REMOTE_STATUS_PERMISSION, contract.EXTENSION_LIVE_STATUS_PERMISSION] : [])])
        entry = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId, value: true, expectedRevision: entry.revision });
      entry = catalog.completeSetup(entry.id, attemptId, entry.revision);
    };
    let recheck: (() => void) | undefined;
    const open = vi.fn(async (input: { authority: ExtensionMainViewSurface["authority"]; assertAuthorityCurrent: () => void }) => {
      recheck = input.assertAuthorityCurrent;
      return { id: "surface", extensionId: entry.id, endpoint: "/page", expiresAt: NOW + 1000, authority: input.authority };
    });
    const invoked = vi.fn();
    const statuses = new ExtensionStatusSubscriptions(text => text), demand = vi.fn();
    const observeStatus = (input: StatusWatch) => {
      const read = () => statusWatchControls(store, catalog.get(input.extensionId), input);
      return statuses.observe(input, "sandbox", read(), new AbortController().signal, read, demand);
    };
    const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [],
      sessionHost: host, extensionCatalog: catalog, connections: new ConnectionManager(store), extensionProjects: new ExtensionProjectPolicies(store),
      extensionMainViews: { open }, extensionHostActions: { statuses, observeStatus, hostAction: async (action: ExtensionHostAction) => {
        const selected = resolveHostAction(action, catalog.get(action.extensionId), store);
        invoked(selected.tool, action.remoteStatus);
      } }, piResources: { list: () => [installed], get: () => installed }
    } as unknown as OrchestratorApplication;
    const extensions = createClient(contract.ExtensionService, createRouterTransport(router => registerConnectServices(router, application)));
    const read = async () => (await extensions.getExtension({ extensionId: entry.id }, auth)).extension!.hostUi!.contributions;
    grant(false);
    expect((await read()).map(control => control.remoteSessions)).toEqual([false, false, false]);
    grant(true);
    expect((await read()).map(control => control.remoteSessions)).toEqual([true, true, false, true, true]);
    expect((await read()).filter(control => control.liveStatus).map(control => control.contributionId)).toEqual(["progress", "info-live"]);
    const request = { sessionId: "task", extensionId: entry.id, expectedSessionGeneration: 1n, expectedRevision: { value: entry.revision },
      placement: { case: "contributionId" as const, value: "run" }, remoteStatus: { targetDeviceId: device.id,
        targetDeviceRevision: device.revision, relationRevision: relation.revision } };
    await expect(extensions.invokeExtensionHostUi(request, other)).rejects.toThrow();
    await expect(extensions.invokeExtensionHostUi({ ...request, remoteStatus: undefined }, auth)).rejects.toThrow();
    await expect(extensions.invokeExtensionHostUi({ ...request, placement: { ...request.placement, value: "only-here" } }, auth)).rejects.toThrow();
    await expect(extensions.invokeExtensionHostUi(request, auth)).resolves.toMatchObject({ completed: true });
    expect(invoked).toHaveBeenCalledOnce();
    expect(invoked).toHaveBeenCalledWith("check", expect.objectContaining({ controllerDeviceId: "original", targetDeviceId: "device" }));
    const popup = { ...request, placement: { ...request.placement, value: "details" } };
    await expect(extensions.openExtensionHostUi(popup, other)).rejects.toThrow();
    await expect(extensions.openExtensionHostUi({ ...popup, expectedSessionGeneration: undefined }, auth)).rejects.toThrow();
    await expect(extensions.openExtensionHostUi(popup, auth)).resolves.toMatchObject({ surface: { taskSessionId: "task", draftEnabled: false } });
    expect(open).toHaveBeenCalledOnce();
    expect(recheck).not.toThrow();
    const livePopup = { ...popup, placement: { ...popup.placement, value: "info-live" } };
    await expect(extensions.openExtensionHostUi(livePopup, auth)).rejects.toThrow();
    const abort = new AbortController();
    const feed = extensions.observeExtensionStatus(request, { ...auth, signal: abort.signal })[Symbol.asyncIterator]();
    try {
      const initial = await feed.next();
      if (initial.done) throw new Error("Missing status");
      const statusSubscriptionId = initial.value.subscriptionId;
      const target = { subscriptionId: statusSubscriptionId, sessionId: request.sessionId, deviceId: device.id };
      expect(demand).toHaveBeenCalledWith([{ ...target, id: "progress" }, { ...target, id: "info-live" }]);
      await expect(extensions.openExtensionHostUi({ ...livePopup, statusSubscriptionId }, other)).rejects.toThrow();
      await expect(extensions.openExtensionHostUi({ ...livePopup, statusSubscriptionId }, auth)).resolves.toMatchObject({ surface: { taskSessionId: "task" } });
      expect(recheck).not.toThrow();
      expect(statuses.publish("sandbox", { type: "host-status", updates: [
        { id: "progress", target, state: { title: "Ready" } }, { id: "info-live", target, state: { disabled: true } }
      ] })).toEqual({ ok: true, observed: [true, true] });
      expect((await feed.next()).value).toMatchObject({ controls: [{ title: "Ready" }, { disabled: true }] });
      expect(recheck).toThrow();
      await expect(extensions.openExtensionHostUi({ ...livePopup, statusSubscriptionId }, auth)).rejects.toThrow();
      await extensions.openExtensionHostUi(popup, auth);
    } finally { abort.abort(); await feed.return?.(); }
    store.setDeviceControlRelation({ controllerDeviceId: "original", targetDeviceId: device.id, inboundAllowed: false });
    expect(recheck).toThrow();
  } finally { await host.dispose(); store.close(); }
});

it("defers, enables and withdraws only the original installed plugin controls without replacing other setup decisions", async () => {
  const { root, store, credentials, catalog } = await fixture();
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  const host = new SessionHost(store, artifacts, []);
  try {
    await artifacts.initialize();
    await host.initialize();
    const key = "plugin-controls-original", auth = { headers: { authorization: `Bearer ${key}` } };
    store.createConnection({ id: "original", name: "Original", authKeyDigest: digestAuthKey(key) });
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html",
      tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
      network: { hosts: ["files.example.test"] }, node: { entry: "worker.mjs", methods: ["read"] } });
    const hostUi = parseExtensionHostUi({ settings: registeredSettings, contributions: [
      { id: "review", title: "Review", position: "composer.toolbar", tool: "read" },
      { id: "file", title: "Read", position: "composer.attachment", accept: { extensions: [".notes"] }, tool: "read" },
      { id: "suggest", title: "Suggestions", position: "composer.completion", trigger: "/", tool: "read" }
    ] });
    const installed = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime, hostUi }] });
    const entry = catalog.reconcile([installed], []).entries[0]!;
    expect(entry.hostUiPromptDeferred).toBeUndefined();
    let setup = catalog.beginSetup(entry.id, entry.revision);
    const attemptId = setup.setup.attemptId!;
    expect(() => catalog.reviewHostUi(entry.id, setup.revision, attemptId, "enable")).toThrow();
    for (const fieldId of ["permission-confirmation", EXTENSION_NODE_PERMISSION_ID]) {
      setup = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId, value: true, expectedRevision: setup.revision });
    }
    const original = catalog.completeSetup(entry.id, attemptId, setup.revision);
    const notifyDeclared = vi.fn((_id: string, assertCurrent: () => void) => assertCurrent());
    const extensionSettings = new ExtensionSettingsManager({ store, credentials, catalog, fetch, notifyDeclared,
      vault: await CredentialVault.open(join(root, "vault.key")) });
    const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [],
      sessionHost: host, extensionCatalog: catalog, connections: new ConnectionManager(store), extensionSettings,
      piResources: { list: () => [installed], get: () => installed }
    } as unknown as OrchestratorApplication;
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport), extensions = createClient(contract.ExtensionService, transport);
    const read = async () => (await extensions.getExtension({ extensionId: entry.id }, auth)).extension!;
    const settings = async (value: bigint, surfaceId?: string) => contract.readPluginSettingSnapshot(
      await extensions.getExtensionHostSettings({ extensionId: entry.id, expectedRevision: { value }, surfaceId }, auth), entry.id, value);
    const submit = (operationId: string, revision: bigint, decision: { case: "enabled"; value: boolean } | { case: "deferPrompt"; value: boolean },
      headers = auth) => operations.submitOperation({ operationId, mutation: { payload: { case: "reviewExtensionHostUi",
        value: { extensionId: entry.id, expectedRevision: { value: revision }, attemptId, decision } } } }, headers);
    const grant = { case: "enabled" as const, value: true }, defer = { case: "deferPrompt" as const, value: true };
    const accepted = { operation: { state: contract.OperationState.SUCCEEDED } };
    expect(await read()).toMatchObject({ hostUiPromptDeferred: false });
    expect((await read()).hostUi).toBeUndefined();
    await expect(submit("anonymous", original.revision, grant, { headers: { authorization: "" } })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(submit("bad-defer", original.revision, { case: "deferPrompt", value: false })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(submit("later", original.revision, defer)).resolves.toMatchObject(accepted);
    await expect(submit("later", original.revision, defer)).resolves.toMatchObject(accepted);
    const later = await read();
    expect(later.hostUiPromptDeferred).toBe(true);
    expect(later.hostUi).toBeUndefined();
    await expect(settings(later.revision!.value)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const reopened = new ExtensionCatalogManager({ store, credentials });
    reopened.initialize();
    expect(reopened.reconcile([installed], []).entries[0]!.hostUiPromptDeferred).toBe(true);
    expect(() => catalog.reviewHostUi(entry.id, later.revision!.value, "another", "enable")).toThrow();
    expect(() => catalog.reviewHostUi(entry.id, original.revision, attemptId, "enable")).toThrow();
    await expect(submit("enable", later.revision!.value, grant)).resolves.toMatchObject(accepted);
    const enabled = await read();
    expect(enabled.hostUi?.contributions.map(control => control.contributionId)).toEqual(["review"]);
    expect(enabled.permissions.filter(item => item.granted).map(item => item.permissionId))
      .toEqual(expect.arrayContaining([EXTENSION_NODE_PERMISSION_ID, contract.EXTENSION_HOST_UI_PERMISSION]));
    const otherPermissions = (value: contract.ExtensionCatalogEntry) => value.permissions.filter(item => item.permissionId !== contract.EXTENSION_HOST_UI_PERMISSION);
    expect(otherPermissions(enabled)).toEqual(otherPermissions(later));
    const revision = enabled.revision!.value;
    expect(enabled.hostUi?.hasSettings).toBe(true);
    await expect(settings(revision, "other-surface")).rejects.toMatchObject({ code: Code.PermissionDenied });
    const initial = await settings(revision);
    expect(initial.fields).toEqual(registeredSettings);
    expect(initial.value).toEqual({ show_labels: false, zoom: 1, color: "blue" });
    const change = (operationId: string, settingsRevision: string, patch?: Record<string, contract.PluginSettingValue>, surfaceId?: string) =>
      operations.submitOperation({ operationId, mutation: { payload: { case: "updateExtensionHostSettings", value: {
        extensionId: entry.id, expectedRevision: { value: revision }, settingsRevision, surfaceId,
        change: patch ? { case: "patch", value: { fields: Object.fromEntries(Object.entries(patch)
          .map(([id, value]) => [id, contract.toPluginSetting(value)])) } } : { case: "reset", value: true }
      } } } }, auth);
    const values = { show_labels: true, zoom: 0.75, color: "red" };
    await expect(change("other", initial.revision, values, "other-surface")).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(change("invalid", initial.revision, { zoom: 5 })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(change("update", initial.revision, values)).resolves.toMatchObject(accepted);
    const saved = await settings(revision);
    expect(saved).toMatchObject({ value: values, overrides: values });
    await expect(change("update", initial.revision, values)).resolves.toMatchObject(accepted);
    expect(await settings(revision)).toEqual(saved);
    expect(notifyDeclared).toHaveBeenCalledTimes(1);
    await expect(change("stale", initial.revision)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(change("reset", saved.revision)).resolves.toMatchObject(accepted);
    const reset = await settings(revision);
    expect(reset).toMatchObject({ value: initial.value, overrides: {} });
    expect(reset.revision).not.toEqual(initial.revision);
    expect(notifyDeclared).toHaveBeenCalledTimes(2);
    await expect(submit("withdraw", enabled.revision!.value, { case: "enabled", value: false })).resolves.toMatchObject(accepted);
    const withdrawn = await read();
    await expect(settings(withdrawn.revision!.value)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(change("replaced", reset.revision, values)).rejects.toThrow();
    expect(withdrawn.hostUi).toBeUndefined();
    expect(withdrawn.hostUiPromptDeferred).toBe(true);
    expect(otherPermissions(withdrawn)).toEqual(otherPermissions(later));
    expect(withdrawn.setup?.attemptId).toBe(attemptId);
    expect(withdrawn.setup?.fields).toEqual(later.setup?.fields);
    const disabled = catalog.reconcile([{ ...installed, enabled: false }], []).entries[0]!;
    expect(disabled.hostUiPromptDeferred).toBeUndefined();
    expect(() => catalog.reviewHostUi(entry.id, disabled.revision, attemptId, "enable")).toThrow();
  } finally { await host.dispose(); store.close(); }
});

it("stops setup revocation after the original device loses authority between credential retirements", async () => {
  const { root, store, credentials, catalog } = await fixture();
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  const host = new SessionHost(store, artifacts, []);
  try {
    await artifacts.initialize();
    await host.initialize();
    const originalKey = "extension-revoke-original", observerKey = "extension-revoke-observer";
    const original = store.createConnection({ id: "setup-original", name: "Original", authKeyDigest: digestAuthKey(originalKey) });
    store.createConnection({ id: "setup-observer", name: "Observer", authKeyDigest: digestAuthKey(observerKey) });
    const network = { hosts: ["api.example.test"], secrets: ["first", "second"].map(key => ({
      key, label: key, inject: { header: `X-${key}`, format: "{value}" }
    })) };
    const installed = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts",
      runtime: { html: "ui/runtime/index.html", tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, readOnly: true }], network }
    }] });
    const entry = catalog.reconcile([installed], []).entries[0]!;
    let setup = catalog.beginSetup(entry.id, entry.revision);
    const attemptId = setup.setup.attemptId!;
    for (const field of setup.setup.fields.filter(field => field.kind === "secret")) {
      const ticket = catalog.beginSetupCredentialUpload({ extensionId: entry.id, attemptId, fieldId: field.id,
        kind: "header_secret", connectionId: original.id });
      credentials.upload(ticket.credentialUploadTicketId, `fixture-${field.id}`, original.id);
      setup = await catalog.commitSetupCredential({ extensionId: entry.id, attemptId, fieldId: field.id,
        credentialUploadTicketId: ticket.credentialUploadTicketId, connectionId: original.id, expectedRevision: setup.revision });
    }
    setup = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId: "permission-confirmation", value: true, expectedRevision: setup.revision });
    const ready = catalog.completeSetup(entry.id, attemptId, setup.revision);
    expect(ready.setup.state).toBe("ready");
    const [first, second] = network.secrets.map(secret => extensionNetworkCredentialReference(entry.id, network, secret));
    const retire = credentials.retireManagedCredential.bind(credentials);
    let unpause!: () => void, persisted!: () => void;
    const pending = new Promise<void>(resolve => { unpause = resolve; });
    const firstRetired = new Promise<void>(resolve => { persisted = resolve; });
    const calls = vi.spyOn(credentials, "retireManagedCredential").mockImplementation(async (...input) => {
      const result = await retire(...input);
      if (input[0] === first) { persisted(); await pending; }
      return result;
    });
    const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [],
      sessionHost: host, extensionCatalog: catalog, connections: new ConnectionManager(store),
      piResources: { list: () => [installed], get: () => installed }
    } as unknown as OrchestratorApplication;
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport);
    const extensions = createClient(contract.ExtensionService, transport);
    const authorization = (key: string) => ({ headers: { authorization: `Bearer ${key}` } });
    const submitRevoke = (operationId: string, key: string) => operations.submitOperation({ operationId, mutation: {
      payload: { case: "revokeExtensionSetup", value: { extensionId: entry.id, expectedRevision: { value: ready.revision } } }
    } }, authorization(key));
    const started = submitRevoke("setup-revoke-first-device", originalKey);
    try {
      await Promise.race([firstRetired, started.then(() => { throw new Error("Setup revocation finished before the first credential retired."); })]);
      expect(credentials.find(first!)).toBeUndefined();
      expect(credentials.resolve(second!)).toBe("fixture-network-secret:second");
      await expect(operations.submitOperation({ operationId: "setup-revoke-device", mutation: { payload: {
        case: "revokeDevice", value: { deviceId: original.deviceId }
      } } }, authorization(observerKey))).resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
    } finally { unpause(); }
    await expect(started).resolves.toMatchObject({ operation: { state: contract.OperationState.FAILED } });
    expect(calls.mock.calls.map(([reference]) => reference)).toEqual([first]);
    expect(credentials.resolve(second!)).toBe("fixture-network-secret:second");
    await expect(extensions.getExtension({ extensionId: entry.id }, authorization(observerKey))).resolves.toMatchObject({
      extension: { setup: { fields: expect.arrayContaining([
        expect.objectContaining({ fieldId: "network-secret:first", configured: false }),
        expect.objectContaining({ fieldId: "network-secret:second", configured: true })
      ]) } }
    });
    await expect(submitRevoke("setup-revoke-first-device", originalKey)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(submitRevoke("setup-revoke-second-device", observerKey)).resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
    expect(credentials.find(second!)).toBeUndefined();
  } finally { await host.dispose(); store.close(); }
});

it.each(["sidebar", "setup"] as const)("fences a credential clear against a concurrent %s change through the settings operation", async change => {
  const { root, store, credentials, catalog } = await fixture();
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  const host = new SessionHost(store, artifacts, []);
  try {
    await artifacts.initialize();
    await host.initialize();
    const originalKey = "settings-clear-original", observerKey = "settings-clear-observer";
    const original = store.createConnection({ id: "clear-original", name: "Original", authKeyDigest: digestAuthKey(originalKey) });
    store.createConnection({ id: "clear-observer", name: "Observer", authKeyDigest: digestAuthKey(observerKey) });
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "fixture", health: "healthy", adapterKind: "fixture", instanceGeneration: 1,
      installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    const secret = { key: "token", label: "Token", inject: { header: "X-Token", format: "{value}" } };
    const network = { hosts: ["api.example.test"], secrets: [secret] };
    const settings = { html: "ui/settings/index.html" }, extensionEntry = "extension.ts", packageName = "@fixture/settings";
    const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html", tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, readOnly: true }], network });
    const installed = resource({ kind: "package", packageIdentity: packageName, resourceDetails: [{ ...resource().resourceDetails[0]!,
      entryPath: extensionEntry, mainView: { html: "ui/index.html" }, settings, runtime }] });
    const entry = catalog.reconcile([installed], []).entries[0]!;
    const backend = store.getBackend(installed.backendId);
    const surface: ExtensionMainViewSurface = { id: `extension_surface_${"b".repeat(32)}`, extensionId: entry.id, endpoint: "/private", expiresAt: NOW + 600_000,
      authority: { extensionId: entry.id, resourceId: installed.id, resourceRevision: installed.versionNumber,
        discoveredRevision: installed.discoveredRevision, backendId: installed.backendId, backendRevision: backend.revision,
        backendGeneration: backend.descriptor.instanceGeneration, packageName, packageVersion: installed.version, extensionEntry, mainView: settings, settings } };
    const fieldId = "network-secret:token", attempt = catalog.beginSetup(entry.id, entry.revision);
    const upload = catalog.beginSetupCredentialUpload({ extensionId: entry.id, attemptId: attempt.setup.attemptId!, fieldId, kind: "header_secret", connectionId: original.id });
    credentials.upload(upload.credentialUploadTicketId, "fixture-header-token", original.id);
    const saved = await catalog.commitSetupCredential({ extensionId: entry.id, attemptId: attempt.setup.attemptId!, fieldId,
      credentialUploadTicketId: upload.credentialUploadTicketId, connectionId: original.id, expectedRevision: attempt.revision });
    const reference = extensionNetworkCredentialReference(entry.id, network, secret);
    const generation = credentials.find(reference)?.generation;
    expect(generation).toBeTruthy();
    const retire = credentials.retireManagedCredential.bind(credentials);
    let resume!: () => void, reachedPause!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const atPause = new Promise<void>(resolve => { reachedPause = resolve; });
    const retireCall = vi.spyOn(credentials, "retireManagedCredential").mockImplementation(async (...input) => {
      if (change === "sidebar") {
        const deleted = await retire(...input);
        reachedPause(); await paused;
        return deleted;
      }
      reachedPause(); await paused;
      return retire(...input);
    });
    const vault = await CredentialVault.open(join(root, "vault.key"));
    const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [], sessionHost: host,
      extensionCatalog: catalog, connections: new ConnectionManager(store), piResources: { list: () => [installed], get: () => installed },
      extensionSettings: new ExtensionSettingsManager({ store, vault, credentials, catalog,
        fetch: vi.fn(async () => { throw new Error("Credential clear must stay local."); }) }),
      extensionMainViews: { getSurface: async () => surface, isSurfaceCurrent: (id: string, connection: string) => id === surface.id && connection === original.id }
    } as unknown as OrchestratorApplication;
    const transport = createRouterTransport(router => registerConnectServices(router, application));
    const operations = createClient(contract.OperationService, transport), extensions = createClient(contract.ExtensionService, transport);
    const originalAuth = { headers: { authorization: `Bearer ${originalKey}` } };
    const observerAuth = { headers: { authorization: `Bearer ${observerKey}` } };
    const revision = { extensionId: entry.id, expectedRevision: { value: saved.revision } };
    const clear = { operationId: "settings-clear-secret", mutation: { payload: {
      case: "clearExtensionSetupCredential" as const, value: { ...revision, surfaceId: surface.id, fieldId }
    } } };
    const clearing = operations.submitOperation(clear, originalAuth);
    try {
      await Promise.race([atPause, clearing.then(() => { throw new Error("Clear finished before the Vault interleaving."); })]);
      const payload = change === "sidebar" ? { case: "setExtensionSidebarVisible" as const, value: { ...revision, visible: true } }
        : { case: "beginExtensionSetup" as const, value: revision };
      await expect(operations.submitOperation({ operationId: "settings-concurrent-edit", mutation: { payload } }, observerAuth))
        .resolves.toMatchObject({ operation: { state: contract.OperationState.SUCCEEDED } });
    } finally { resume(); }
    const result = change === "sidebar" ? contract.OperationState.SUCCEEDED : contract.OperationState.FAILED;
    await expect(clearing).resolves.toMatchObject({ operation: { state: result } });
    await expect(operations.getOperation({ operationId: clear.operationId }, originalAuth)).resolves.toMatchObject({ operation: { state: result } });
    await expect(operations.submitOperation(clear, originalAuth)).resolves.toMatchObject({ operation: { state: result } });
    expect(retireCall).toHaveBeenCalledOnce();
    expect(credentials.find(reference)?.generation).toBe(change === "sidebar" ? undefined : generation);
    await expect(extensions.getExtension({ extensionId: entry.id }, observerAuth)).resolves.toMatchObject({ extension: {
      sidebarVisible: change === "sidebar", setup: { fields: expect.arrayContaining([expect.objectContaining({ fieldId, configured: change === "setup" })]) }
    } });
  } finally { await host.dispose(); store.close(); }
});

function resource(overrides: Partial<PiResourceDescriptor> = {}): PiResourceDescriptor {
  return {
    id: "resource-extension-a",
    backendId: "pi",
    kind: "extension",
    scope: "managed",
    name: "Workspace navigator",
    version: "1.2.0",
    sourceKind: "local",
    sourceIdentity: "local:workspace-navigator",
    sourceDisplay: "D:\\extensions\\workspace-navigator",
    canonicalPathFingerprint: "sha256:canonical-path",
    symbolicLinkDetected: false,
    specialFileDetected: false,
    discoveredRevision: "sha256:resource-generation-a",
    resourceDetails: [{
      kind: "extension",
      name: "Workspace navigator",
      compatibility: "supported",
      compatibilityIssues: [],
      detectedApis: ["notify"],
      adaptedApis: ["notify"],
      unsupportedApis: []
    }],
    runtimeRequirements: [],
    warnings: [],
    disabledLifecycleScripts: [],
    canToggle: true,
    requiresExtensionApproval: true,
    extensionContentFingerprint: "sha256:extension-content",
    postMutationNotice: false,
    state: "loaded",
    enabled: true,
    versionNumber: 4n,
    updatedAt: NOW,
    ...overrides
  };
}

function mcp(overrides: Partial<McpServerDescriptor> = {}): McpServerDescriptor {
  return {
    id: "mcp-search",
    displayName: "Research connector",
    transport: "streamable_http",
    endpointDisplay: "https://research.example/mcp",
    enabled: true,
    state: "connected",
    runtimeGeneration: 2,
    tools: [{
      serverId: "mcp-search",
      name: "search",
      description: "Search the connected corpus",
      inputSchema: { type: "object" },
      requiresPermission: true
    }],
    credentialBindings: [{
      target: "header",
      name: "Authorization",
      credentialReferenceId: "cred_extension_research",
      configured: false
    }],
    configuration: { case: "streamableHttp", endpoint: "https://research.example/mcp" },
    version: 3n,
    updatedAt: NOW,
    ...overrides
  };
}

function source(overrides: Partial<ExtensionSourceDescriptor> = {}): ExtensionSourceDescriptor {
  return {
    id: "extension_source_0123456789abcdef0123456789abcdef",
    revision: 3n,
    source: { kind: "git", repositoryUrl: "https://example.test/extensions.git", sparsePaths: [] },
    sourceIdentity: '["git","https://example.test/extensions.git",null,[]]',
    sourceDisplay: "https://example.test/extensions.git",
    name: "community-extensions",
    state: "ready",
    contentRevision: `sha256:${"a".repeat(64)}`,
    entries: [{
      id: "extension_source_entry_0123456789abcdef0123456789abcdef",
      revision: `sha256:${"b".repeat(64)}`,
      contentRevision: `sha256:${"b".repeat(64)}`,
      packageContentRevision: `sha256:${"c".repeat(64)}`,
      resourceId: "resource-extension-a",
      packageRelativePath: "packages/navigation",
      extensionRelativePath: "extensions/navigation.ts",
      bindingName: "Workspace navigator",
      bindingOrdinal: 0,
      name: "Workspace navigator",
      packageName: "@sample/navigation",
      version: "1.2.0",
      author: "Package Author",
      description: "Navigate a workspace"
    }],
    declaredEntryCount: 1,
    skippedEntryCount: 0,
    unreadableEntryCount: 0,
    addedAt: NOW,
    refreshedAt: NOW,
    ...overrides
  };
}

describe("ExtensionCatalogManager", () => {
  it("keeps recommendation priority for each unused managed installation until an accepted use or removal", async () => {
    const { store, credentials } = await fixture();
    let now = NOW;
    const start = () => {
      const owner = new ExtensionCatalogManager({ store, credentials, now: () => now });
      owner.initialize();
      return owner;
    };
    try {
      const owner = start();
      const pkg = resource({ kind: "package", sourceKind: "extension_source" });
      const discovered = resource({ id: "discovered", scope: "project" });
      const offered = owner.reconcile([discovered], [], [source()]);
      expect(offered.entries.some(item => item.pendingRecommendation)).toBe(false);
      const installed = owner.reconcile([pkg, discovered], []).entries.find(item => item.name === pkg.resourceDetails[0]!.name && item.owner.kind === "resource" && item.owner.resourceId === pkg.id)!;
      expect(installed.pendingRecommendation).toBe(true);
      now += 1_000;
      const other = { ...pkg, id: "sibling" };
      const items = owner.reconcile([pkg, other, discovered], []).entries;
      expect(items.filter(item => item.pendingRecommendation)).toHaveLength(2);
      const current = items.find(item => item.addedAt === now)!;
      const restarted = start();
      restarted.reconcile([pkg, other, discovered], []);
      expect(restarted.get(current.id)?.pendingRecommendation).toBe(true);
      expect(() => restarted.recordSuggestionUse(current.id, current.revision + 1n)).toThrow(/changed/u);
      const write = vi.spyOn(store, "recordExtensionCatalogChange").mockImplementationOnce(() => { throw new Error("write failed"); });
      try { expect(() => restarted.recordSuggestionUse(current.id, current.revision)).toThrow("write failed"); }
      finally { write.mockRestore(); }
      expect(restarted.get(current.id)?.pendingRecommendation).toBe(true);
      restarted.recordSuggestionUse(current.id, current.revision);
      expect(restarted.get(current.id)).toMatchObject({ recentIndex: 0, revision: current.revision });
      expect(restarted.get(current.id)?.pendingRecommendation).toBeUndefined();
      now += 1_000;
      const updated = { ...other, versionNumber: 2n, discoveredRevision: "sha256:" + "d".repeat(64) };
      const again = start();
      const remaining = again.reconcile([updated, pkg, discovered], []).entries.filter(item => item.pendingRecommendation);
      expect(remaining.map(item => item.id)).toEqual([installed.id]);
      again.reconcile([pkg, discovered], []);
      again.reconcile([updated, pkg, discovered], []);
      expect(again.get(current.id)).toMatchObject({ pendingRecommendation: true, addedAt: now });
    } finally { store.close(); }
  });

  it("advances installed activity only for adopted package content and remembers it across restart", async () => {
    const { store, credentials } = await fixture();
    let now = NOW;
    const start = () => {
      const owner = new ExtensionCatalogManager({ store, credentials, now: () => now });
      owner.initialize();
      return owner;
    };
    try {
      const owner = start();
      const original = resource();
      const entry = owner.reconcile([original], []).entries[0]!;
      expect(entry.addedAt).toBe(NOW);
      expect(entry.packageUpdatedAt).toBeUndefined();
      now += 1_000;
      owner.recordSuggestionUse(entry.id, entry.revision);
      const disabled = { ...original, enabled: false, state: "disabled" as const, updatedAt: now, versionNumber: 2n };
      expect(owner.reconcile([disabled], []).entries[0]!.packageUpdatedAt).toBeUndefined();
      now += 1_000;
      const updated = { ...disabled, discoveredRevision: "sha256:" + "d".repeat(64), versionNumber: 3n, updatedAt: now };
      const installed = owner.reconcile([updated], []).entries[0]!;
      expect(installed).toMatchObject({ addedAt: NOW, packageUpdatedAt: now, recentIndex: 0 });
      now += 1_000;
      const restarted = start();
      const enabled = { ...updated, state: "loaded" as const, enabled: true, versionNumber: 4n, updatedAt: now };
      expect(restarted.reconcile([enabled], []).entries[0]).toMatchObject({ addedAt: NOW, packageUpdatedAt: NOW + 2_000, recentIndex: 0 });
      restarted.reconcile([], []);
      const newInstallation = restarted.reconcile([enabled], []).entries[0]!;
      expect(newInstallation.packageUpdatedAt).toBeUndefined();
      expect(newInstallation.addedAt).toBe(now);
    } finally { store.close(); }
  });

  it("keeps the original addition time and a bounded host order without invalidating plugin grants through restart", async () => {
    const { store, credentials } = await fixture();
    let now = NOW;
    const start = () => {
      const owner = new ExtensionCatalogManager({ store, credentials, now: () => now });
      owner.initialize();
      return owner;
    };
    try {
      const owner = start();
      const items = Array.from({ length: 102 }, (_, i) => resource({ id: "resource-" + i }));
      const first = owner.reconcile([items[0]!], []).entries[0]!;
      expect(first.addedAt).toBe(NOW);
      now += 1_000;
      const snapshot = owner.reconcile(items, []);
      const others = snapshot.entries.filter(item => item.id !== first.id);
      expect(others).toHaveLength(101);
      expect(others[0]!.addedAt).toBe(now);
      const changed = vi.fn();
      owner.onAuthorityChanged(changed);
      for (const entry of snapshot.entries) owner.recordSuggestionUse(entry.id, entry.revision);
      owner.recordSuggestionUse(first.id, first.revision);
      const ordered = owner.snapshot();
      expect(ordered.entries.filter(item => item.recentIndex !== undefined)).toHaveLength(100);
      expect(ordered.revision).toBeGreaterThan(snapshot.revision);
      expect(owner.get(first.id)).toMatchObject({ addedAt: NOW, recentIndex: 0, revision: first.revision, setup: first.setup });
      expect(changed).not.toHaveBeenCalled();
      expect(() => owner.recordSuggestionUse(first.id, first.revision + 1n)).toThrow(/changed/u);
      const fail = vi.spyOn(store, "recordExtensionCatalogChange").mockImplementationOnce(() => { throw new Error("write failed"); });
      try {
        expect(() => owner.recordSuggestionUse(others[0]!.id, others[0]!.revision)).toThrow("write failed");
        expect(owner.snapshot()).toEqual(ordered);
        expect(changed).not.toHaveBeenCalled();
      } finally { fail.mockRestore(); }
      const restarted = start();
      expect(restarted.reconcile(items, [])).toEqual(ordered);
      now += 1_000;
      restarted.reconcile(items.slice(1), []);
      const reinstalled = restarted.reconcile(items, []).entries.find(entry => entry.id === first.id)!;
      expect(reinstalled.recentIndex).toBeUndefined();
      expect(reinstalled.addedAt).toBe(now);
      expect(restarted.snapshot().entries.some(entry => entry.recentIndex === 0)).toBe(true);
    } finally { store.close(); }
  });

  it("uses host setup for runtime network secrets and requires fresh approval when destinations expand", async () => {
    const { store, credentials, catalog } = await fixture();
    try {
      const network = { hosts: ["api.example.test"], secrets: [{ key: "key", label: "Account key", inject: { header: "Authorization", format: "Bearer {value}" } }] };
      const runtime = { html: "ui/runtime/index.html", tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" }, readOnly: true }], network };
      const original = resource(), detail = original.resourceDetails[0]!;
      const installed = resource({ kind: "package", resourceDetails: [{ ...detail, entryPath: "extensions/main.ts", runtime }] });
      const entry = catalog.reconcile([installed], []).entries[0]!;
      expect(entry.setup.state).toBe("required"); expect(entry.permissions.some(permission => permission.description.includes("api.example.test"))).toBe(true);
      const attempt = catalog.beginSetup(entry.id, entry.revision), attemptId = attempt.setup.attemptId!;
      const field = attempt.setup.fields.find(field => field.kind === "secret")!;
      const ticket = catalog.beginSetupCredentialUpload({ extensionId: entry.id, attemptId, fieldId: field.id, kind: "api_key", connectionId: "owner" });
      credentials.upload(ticket.credentialUploadTicketId, "host-only-fixture-secret", "owner");
      const committed = await catalog.commitSetupCredential({ extensionId: entry.id, attemptId, fieldId: field.id,
        credentialUploadTicketId: ticket.credentialUploadTicketId, connectionId: "owner", expectedRevision: attempt.revision });
      const confirmed = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, fieldId: "permission-confirmation", value: true, expectedRevision: committed.revision });
      expect(catalog.completeSetup(entry.id, attemptId, confirmed.revision).setup.state).toBe("ready");
      const reference = extensionNetworkCredentialReference(entry.id, network, network.secrets[0]!);
      expect(credentials.resolve(reference)).toBe("host-only-fixture-secret"); expect(credentials.list()).toEqual([]);
      const changedNetwork = { ...network, hosts: [...network.hosts, "uploads.example.test"] };
      const updated = catalog.reconcile([resource({ ...installed, resourceDetails: [{ ...detail, entryPath: "extensions/main.ts", runtime: { ...runtime, network: changedNetwork } }] })], []).entries[0]!;
      expect(updated.setup.state).toBe("required");
      expect(credentials.find(extensionNetworkCredentialReference(entry.id, changedNetwork, changedNetwork.secrets[0]!))).toBeUndefined();
      expect(JSON.stringify(store.listSettings(), (_key, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain("host-only-fixture-secret");
    } finally { store.close(); }
  });
  it("projects installed/local/market detail and exposes Use only for an exact live Resource command", async () => {
    const { store, catalog } = await fixture();
    try {
      const initial = catalog.reconcile([resource()], [mcp()]);
      expect(initial.entries).toHaveLength(2);
      expect(initial.entries.map((entry) => entry.source).sort()).toEqual(["local", "market"]);

      const extension = initial.entries.find((entry) => entry.owner.kind === "resource");
      expect(extension).toMatchObject({
        installed: true,
        installState: "installed",
        enabled: true,
        useSupported: false,
        setup: { state: "not_required" }
      });
      const observed = catalog.snapshot({
        sessionId: "session-a",
        commands: [
          { name: "open-nav", description: "Open navigation", source: "extension", inputMode: "text", loaded: true, resourceId: "other-resource" },
          { name: "open-nav", description: "Open navigation", source: "extension", inputMode: "text", loaded: true, resourceId: "resource-extension-a" }
        ]
      }).entries.find((entry) => entry.id === extension?.id);
      expect(observed?.commands).toEqual([{ name: "open-nav", description: "Open navigation", sessionId: "session-a" }]);
      expect(observed?.useSupported).toBe(true);
    } finally {
      store.close();
    }
  });

  it("projects an exact source-owned available entry and keeps its Extension ID when Resource takes ownership", async () => {
    const { store, catalog } = await fixture();
    try {
      const available = catalog.reconcile([], [], [source()]).entries[0]!;
      expect(available).toMatchObject({
        owner: {
          kind: "source",
          sourceId: "extension_source_0123456789abcdef0123456789abcdef",
          sourceRevision: 3n,
          entryId: "extension_source_entry_0123456789abcdef0123456789abcdef",
          contentRevision: `sha256:${"b".repeat(64)}`
        },
        source: "market",
        installed: false,
        installState: "available",
        enabled: false,
        sidebarSupported: false
      });

      const adopted = catalog.reconcile([resource()], [], [source()]).entries[0]!;
      expect(adopted.id).toBe(available.id);
      expect(adopted).toMatchObject({ owner: { kind: "resource", resourceId: "resource-extension-a" }, installed: true });
      expect(adopted.revision).toBeGreaterThan(available.revision);
    } finally {
      store.close();
    }
  });

  it("projects a declared main view as the only sidebar-capable Extension surface", async () => {
    const { store, catalog } = await fixture();
    const mainView = { html: "ui/navigation/index.html", title: "Navigator", icon: "layout" as const };
    try {
      const sourceEntry = source({ entries: [{ ...source().entries[0]!, mainView }] });
      const available = catalog.reconcile([], [], [sourceEntry]).entries[0]!;
      expect(available).toMatchObject({ installed: false, mainView, sidebarSupported: true, sidebarVisible: false });

      const installedResource = resource({
        resourceDetails: [{
          ...resource().resourceDetails[0]!,
          entryPath: "extensions/navigation.ts",
          mainView
        }]
      });
      const installed = catalog.reconcile([installedResource], [], [sourceEntry]).entries[0]!;
      expect(installed).toMatchObject({ installed: true, enabled: true, mainView, sidebarSupported: true, sidebarVisible: false });
      const visible = catalog.setSidebarVisible(installed.id, true, installed.revision);
      expect(visible.sidebarVisible).toBe(true);
    } finally {
      store.close();
    }
  });

  it("keeps a declared Library capability on the stable Source-to-Resource Extension identity", async () => {
    const { store, catalog } = await fixture();
    const library = { schemaVersion: 1 as const };
    try {
      const sourceEntry = source({ entries: [{ ...source().entries[0]!, library }] });
      const available = catalog.reconcile([], [], [sourceEntry]).entries[0]!;
      expect(available).toMatchObject({ installed: false, library });

      const installedResource = resource({
        resourceDetails: [{
          ...resource().resourceDetails[0]!,
          entryPath: "extensions/navigation.ts",
          library
        }]
      });
      const installed = catalog.reconcile([installedResource], [], [sourceEntry]).entries[0]!;
      expect(installed.id).toBe(available.id);
      expect(installed).toMatchObject({ installed: true, enabled: true, library });
    } finally {
      store.close();
    }
  });

  it("projects exact recommendations across Source-to-Resource ownership and revisions author text changes", async () => {
    const { store, catalog } = await fixture();
    const recommendations = [{
      id: "review-workspace",
      label: "Review workspace",
      prompt: "Review this workspace for correctness.",
      command: "review",
      locales: { "zh-CN": { label: "审查工作区", prompt: "审查此工作区的正确性。" } }
    }, {
      id: "plan-work",
      label: "Plan work",
      prompt: "Create a concrete implementation plan."
    }] as const;
    try {
      const sourceEntry = source({ entries: [{ ...source().entries[0]!, recommendations }] });
      const available = catalog.reconcile([], [], [sourceEntry]).entries[0]!;
      expect(available.recommendations).toEqual(recommendations);

      const installedResource = resource({
        resourceDetails: [{
          ...resource().resourceDetails[0]!,
          entryPath: "extensions/navigation.ts",
          recommendations
        }]
      });
      const installed = catalog.reconcile([installedResource], [], [sourceEntry]).entries[0]!;
      expect(installed.id).toBe(available.id);
      expect(installed.recommendations).toEqual(recommendations);

      const changedRecommendations = [{
        ...recommendations[0],
        prompt: "Review this workspace and propose concrete fixes."
      }] as const;
      const changed = catalog.reconcile([resource({
        resourceDetails: [{
          ...resource().resourceDetails[0]!,
          entryPath: "extensions/navigation.ts",
          recommendations: changedRecommendations
        }]
      })], [], [sourceEntry]).entries[0]!;
      expect(changed.id).toBe(installed.id);
      expect(changed.revision).toBeGreaterThan(installed.revision);
      expect(changed.recommendations).toEqual(changedRecommendations);
    } finally {
      store.close();
    }
  });

  it("projects same-source updates and treats a removed then re-added source as explicit replacement provenance", async () => {
    const { store, catalog } = await fixture();
    try {
      const original = source({
        entries: [{
          ...source().entries[0]!,
          packageContentRevision: `sha256:${"d".repeat(64)}`
        }]
      });
      const installed = resource({
        kind: "package",
        sourceKind: "extension_source",
        sourceIdentity: "extension-source-package",
        sourceDisplay: original.sourceDisplay,
        discoveredRevision: `sha256:${"d".repeat(64)}`,
        packageIdentity: "@sample/navigation",
        extensionSource: {
          sourceId: original.id,
          sourceRevision: original.revision,
          packageRelativePath: "packages/navigation",
          packageContentRevision: `sha256:${"d".repeat(64)}`
        },
        requiresExtensionApproval: false
      });
      const current = catalog.reconcile([installed], [], [original]).entries[0]!;
      expect(current.installState).toBe("installed");
      expect(current.update).toBeUndefined();

      const refreshed = source({
        revision: 4n,
        entries: [{
          ...source().entries[0]!,
          revision: `sha256:${"e".repeat(64)}`,
          contentRevision: `sha256:${"e".repeat(64)}`,
          packageContentRevision: `sha256:${"f".repeat(64)}`,
          version: "2.0.0"
        }]
      });
      const update = catalog.reconcile([installed], [], [refreshed]).entries[0]!;
      expect(update.id).toBe(current.id);
      expect(update.revision).toBeGreaterThan(current.revision);
      expect(update).toMatchObject({
        installState: "update_available",
        update: {
          sourceId: original.id,
          sourceRevision: 4n,
          entryId: refreshed.entries[0]!.id,
          contentRevision: refreshed.entries[0]!.contentRevision,
          availableVersion: "2.0.0",
          sourceReplacement: false
        }
      });

      const removed = catalog.reconcile([installed], [], []).entries[0]!;
      expect(removed.installState).toBe("installed");
      expect(removed.update).toBeUndefined();
      const readded = source({
        id: "extension_source_fedcba9876543210fedcba9876543210",
        revision: 1n,
        entries: [{
          ...original.entries[0]!,
          id: "extension_source_entry_fedcba9876543210fedcba9876543210"
        }]
      });
      const replacement = catalog.reconcile([installed], [], [readded]).entries[0]!;
      expect(replacement).toMatchObject({
        installState: "update_available",
        update: {
          sourceId: readded.id,
          sourceRevision: 1n,
          entryId: readded.entries[0]!.id,
          sourceReplacement: true
        }
      });

      const installedV2 = { ...installed, version: "2.0.0" };
      const rolledBackSameSource = source({
        revision: 5n,
        entries: [{
          ...original.entries[0]!,
          revision: `sha256:${"a".repeat(64)}`,
          contentRevision: `sha256:${"a".repeat(64)}`,
          packageContentRevision: `sha256:${"b".repeat(64)}`,
          version: "1.5.0"
        }]
      });
      const downgraded = catalog.reconcile(
        [{ ...installedV2, state: "update_available" }],
        [],
        [rolledBackSameSource]
      ).entries[0]!;
      expect(downgraded.installState).toBe("installed");
      expect(downgraded.update).toBeUndefined();

      const sameVersionRepair = source({
        revision: 6n,
        entries: [{
          ...rolledBackSameSource.entries[0]!,
          version: "2.0.0"
        }]
      });
      expect(catalog.reconcile([installedV2], [], [sameVersionRepair]).entries[0]).toMatchObject({
        installState: "update_available",
        update: { availableVersion: "2.0.0", sourceReplacement: false }
      });

      const crossSourceOlder = source({
        id: readded.id,
        revision: 2n,
        entries: [{
          ...readded.entries[0]!,
          packageContentRevision: `sha256:${"c".repeat(64)}`,
          version: "1.5.0"
        }]
      });
      expect(catalog.reconcile([installedV2], [], [crossSourceOlder]).entries[0]).toMatchObject({
        installState: "update_available",
        update: { availableVersion: "1.5.0", sourceReplacement: true }
      });
    } finally {
      store.close();
    }
  });

  it("keeps the authenticated owner stream open and replays only the committed catalog changes", async () => {
    const { root, store, catalog } = await fixture();
    const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
    const host = new SessionHost(store, artifacts, []);
    const stop = new AbortController();
    try {
      await artifacts.initialize();
      await host.initialize();
      const key = "catalog-stream-observer";
      store.createConnection({ id: "catalog-observer", name: "Observer", authKeyDigest: digestAuthKey(key) });
      const application = { config: { publicOrigin: "https://orchestrator.example.test" }, store, adapters: [],
        sessionHost: host, extensionCatalog: catalog, connections: new ConnectionManager(store) } as unknown as OrchestratorApplication;
      const events = createClient(contract.EventService, createRouterTransport(router => registerConnectServices(router, application)));
      const options = { headers: { authorization: `Bearer ${key}` }, signal: stop.signal };
      const owner = { idleHeartbeat: true, scope: { kind: { case: "owner" as const, value: {} } } };
      const stream = events.streamEvents(owner, options)[Symbol.asyncIterator]();
      for (const row of store.listEvents({})) expect((await stream.next()).value?.event?.eventId).toBe(row.id);
      expect((await stream.next()).value).toMatchObject({ idleHeartbeat: true });
      store.recordExtensionOAuthChange();
      const afterCursor = (await stream.next()).value?.event?.cursor;
      if (!afterCursor) throw new Error("Missing the original service cursor.");
      const request = { ...owner, afterCursor };
      catalog.reconcile([resource()], []);
      const installed = (await stream.next()).value?.event;
      expect(installed).toMatchObject({ identity: { sessionId: "", backendId: "", targetId: "" },
        payload: { kind: { case: "projectionInvalidated", value: { scope: "owner",
          reason: contract.SnapshotInvalidationReason.PROJECTION_REBUILT,
          minimumRevision: { value: store.getSetting("service", "orchestrator", "extension_catalog").revision } } } } });
      catalog.reconcile([resource()], []);
      catalog.reconcile([], []);
      const removed = (await stream.next()).value?.event;
      expect(removed?.cursor?.sequence).toBe(afterCursor.sequence + 2n);
      const replay = events.streamEvents(request, options)[Symbol.asyncIterator]();
      expect((await replay.next()).value?.event).toEqual(installed);
      expect((await replay.next()).value?.event).toEqual(removed);
      expect((await replay.next()).value).toMatchObject({ idleHeartbeat: true });
      const other = events.streamEvents({ ...request, scope: { kind: { case: "backend", value: { backendId: "pi" } } } }, options)[Symbol.asyncIterator]();
      expect((await other.next()).value).toMatchObject({ idleHeartbeat: true });
      expect(store.listEvents({ afterCursor: afterCursor.sequence }).map(event => event.payload))
        .toEqual([{ type: "extension_catalog_changed" }, { type: "extension_catalog_changed" }]);
      stop.abort();
      await Promise.all([stream.return?.(), replay.return?.(), other.return?.()]);
    } finally { stop.abort(); await host.dispose(); store.close(); }
  });

  it("advances exact owner revisions and rolls back an unpublished reconcile", async () => {
    const { store, catalog } = await fixture();
    try {
      const initial = catalog.reconcile([resource()], []).entries[0]!;
      const before = store.health().globalCursor;
      const authorityChanged = vi.fn();
      const stop = catalog.onAuthorityChanged(authorityChanged);
      const persistence = vi.spyOn(store, "setSetting");
      persistence.mockImplementationOnce(() => { throw new Error("storage unavailable"); });

      expect(() => catalog.reconcile([resource({ versionNumber: 5n })], [])).toThrow("storage unavailable");
      expect(authorityChanged).not.toHaveBeenCalled();
      expect(store.health().globalCursor).toBe(before);
      const saved = store.getSetting("service", "orchestrator", "extension_catalog");
      vi.spyOn(store, "recordExtensionCatalogChange").mockImplementationOnce(() => { throw new Error("event unavailable"); });
      expect(() => catalog.reconcile([resource({ versionNumber: 5n })], [])).toThrow("event unavailable");
      expect(store.getSetting("service", "orchestrator", "extension_catalog")).toEqual(saved);
      expect(store.health().globalCursor).toBe(before);
      expect(authorityChanged).not.toHaveBeenCalled();
      expect(catalog.snapshot().entries[0]).toMatchObject({
        revision: initial.revision,
        owner: { kind: "resource", resourceVersion: 4n }
      });

      const advanced = catalog.reconcile([resource({ versionNumber: 5n })], []).entries[0]!;
      expect(advanced.revision).toBeGreaterThan(initial.revision);
      expect(advanced.owner).toMatchObject({ kind: "resource", resourceVersion: 5n });
      expect(authorityChanged).toHaveBeenCalledWith([initial.id]);
      stop();
    } finally {
      store.close();
    }
  });

  it("projects a withdrawn setup confirmation as incomplete and allows confirming the same attempt", async () => {
    const { store, catalog } = await fixture();
    try {
      const runtime = parseExtensionRuntime({ html: "ui/runtime/index.html", tools: [{ name: "read", description: "Read", inputSchema: { type: "object" }, readOnly: true }],
        network: { hosts: ["api.example.test"] } });
      const installed = resource({ kind: "package", resourceDetails: [{ ...resource().resourceDetails[0]!, entryPath: "extension.ts", runtime }] });
      const entry = catalog.reconcile([installed], []).entries[0]!;
      let setup = catalog.beginSetup(entry.id, entry.revision);
      const attemptId = setup.setup.attemptId!;
      expect(setup.setup.fields).toEqual([expect.objectContaining({ id: "permission-confirmation", kind: "confirmation", required: true, configured: false })]);
      const confirm = (value: boolean) => catalog.submitSetupInteraction({ extensionId: entry.id, attemptId,
        fieldId: "permission-confirmation", value, expectedRevision: setup.revision });

      setup = confirm(true);
      expect(setup.setup.fields[0]?.configured).toBe(true);
      setup = confirm(false);
      expect(setup.setup.fields[0]?.configured).toBe(false);
      expect(catalog.snapshot().entries[0]?.setup).toMatchObject({ attemptId, state: "in_progress", fields: [{ configured: false }] });
      expect(() => catalog.completeSetup(entry.id, attemptId, setup.revision)).toThrow(/incomplete/u);

      setup = confirm(true);
      expect(catalog.completeSetup(entry.id, attemptId, setup.revision).setup.state).toBe("ready");
    } finally { store.close(); }
  });

  it("keeps setup secrets in the Credential owner, fences mutations, and preserves authorization across enable changes", async () => {
    const { store, credentials, catalog } = await fixture();
    const secret = "extension-private-token-with-entropy";
    try {
      const entry = catalog.reconcile([], [mcp()]).entries[0]!;
      expect(entry.setup.state).toBe("required");
      const started = catalog.beginSetup(entry.id, entry.revision);
      const attemptId = started.setup.attemptId!;
      const credentialField = started.setup.fields.find((field) => field.kind === "secret")!;
      const confirmationField = started.setup.fields.find((field) => field.kind === "confirmation")!;
      const ticket = catalog.beginSetupCredentialUpload({
        extensionId: entry.id,
        attemptId,
        fieldId: credentialField.id,
        kind: "header_secret",
        connectionId: "connection-a"
      });
      credentials.upload(ticket.credentialUploadTicketId, secret, "connection-a");
      const credentialCommitted = await catalog.commitSetupCredential({
        extensionId: entry.id,
        attemptId,
        fieldId: credentialField.id,
        credentialUploadTicketId: ticket.credentialUploadTicketId,
        connectionId: "connection-a",
        expectedRevision: started.revision
      });
      const confirmed = catalog.submitSetupInteraction({
        extensionId: entry.id,
        attemptId,
        fieldId: confirmationField.id,
        value: true,
        expectedRevision: credentialCommitted.revision
      });
      const ready = catalog.completeSetup(entry.id, attemptId, confirmed.revision);
      expect(ready.setup.state).toBe("ready");
      // A pure tool-provider remains available to the Agent but has no
      // composer entry action until it advertises a runtime command.
      expect(ready.useSupported).toBe(false);
      expect(credentials.list()).toEqual([]);
      expect(credentials.resolve("cred_extension_research")).toBe(secret);
      expect(JSON.stringify(store.listSettings(), (_key, value) => typeof value === "bigint" ? value.toString(10) : value)).not.toContain(secret);

      expect(ready).toMatchObject({ sidebarSupported: false, sidebarVisible: false });
      expect(() => catalog.setSidebarVisible(entry.id, true, ready.revision)).toThrow(/does not advertise/u);
      const disabled = catalog.reconcile([], [mcp({ enabled: false, state: "disabled", version: 4n })]).entries[0]!;
      expect(disabled).toMatchObject({ sidebarVisible: false, enabled: false, useSupported: false, setup: { state: "ready" } });
      expect(disabled.revision).toBeGreaterThan(ready.revision);

      const changedAuthority = catalog.reconcile([], [mcp({
        endpointDisplay: "https://other.example/mcp",
        configuration: { case: "streamableHttp", endpoint: "https://other.example/mcp" },
        version: 5n
      })]).entries[0]!;
      expect(changedAuthority.setup.state).toBe("required");
      expect(changedAuthority.sidebarVisible).toBe(false);
    } finally {
      store.close();
    }
  });

  it("supports cancel, retry, failure and revoke without treating a stale attempt as ready", async () => {
    const { store, catalog } = await fixture();
    try {
      const server = mcp({ credentialBindings: [] });
      const entry = catalog.reconcile([], [server]).entries[0]!;
      const first = catalog.beginSetup(entry.id, entry.revision);
      const firstAttempt = first.setup.attemptId!;
      const cancelled = catalog.cancelSetup(entry.id, firstAttempt, first.revision);
      expect(cancelled.setup.state).toBe("cancelled");

      const retry = catalog.beginSetup(entry.id, cancelled.revision);
      expect(retry.setup.attemptId).not.toBe(firstAttempt);
      const failed = catalog.failSetup(entry.id, retry.setup.attemptId!, "Connection could not be verified");
      expect(failed.setup).toMatchObject({ state: "failed", error: "Connection could not be verified" });
      const finalAttempt = catalog.beginSetup(entry.id, failed.revision);
      const confirmation = finalAttempt.setup.fields.find((field) => field.kind === "confirmation")!;
      const confirmed = catalog.submitSetupInteraction({
        extensionId: entry.id,
        attemptId: finalAttempt.setup.attemptId!,
        fieldId: confirmation.id,
        value: true,
        expectedRevision: finalAttempt.revision
      });
      const ready = catalog.completeSetup(entry.id, finalAttempt.setup.attemptId!, confirmed.revision);
      expect(ready.setup.state).toBe("ready");
      expect(() => catalog.completeSetup(entry.id, firstAttempt, ready.revision)).toThrow(/stale/u);
      await expect(catalog.revokeSetup(entry.id, ready.revision, () => undefined)).resolves.toMatchObject({ setup: { state: "required" } });
    } finally {
      store.close();
    }
  });

  it("restores approved setup decisions and requires fresh approval for an older redacted grant", async () => {
    const { store, credentials, catalog } = await fixture();
    try {
      const server = mcp({ credentialBindings: [] });
      const entry = catalog.reconcile([], [server]).entries[0]!;
      const started = catalog.beginSetup(entry.id, entry.revision), attemptId = started.setup.attemptId!;
      const confirmed = catalog.submitSetupInteraction({ extensionId: entry.id, attemptId, expectedRevision: started.revision,
        fieldId: started.setup.fields.find(field => field.kind === "confirmation")!.id, value: true });
      catalog.completeSetup(entry.id, attemptId, confirmed.revision);
      const reload = () => {
        const owner = new ExtensionCatalogManager({ store, credentials, now: () => NOW });
        owner.initialize(); return owner.reconcile([], [server]);
      };
      expect(reload()).toMatchObject({ recoveredFromCorruption: false, entries: [{ id: entry.id, setup: { state: "ready", attemptId } }] });
      const saved = store.getSetting<{ format: number; revision: string; records: Array<Record<string, unknown>> }>("service", "orchestrator", "extension_catalog").value;
      store.setSetting("service", "orchestrator", "extension_catalog", { ...saved, records: saved.records.map(({ setupGrant, ...record }) =>
        ({ ...record, authorization: setupGrant })) });
      expect(reload()).toMatchObject({ recoveredFromCorruption: false, entries: [{ id: entry.id, setup: { state: "failed", attemptId } }] });
    } finally { store.close(); }
  });

  it("resets malformed durable state, reports recovery, and persists a clean catalog", async () => {
    const { store, credentials } = await fixture();
    try {
      store.setSetting("service", "orchestrator", "extension_catalog", {
        format: 1,
        revision: "not-a-revision",
        records: [{ secret: "must-not-be-trusted" }]
      });
      const recovered = new ExtensionCatalogManager({ store, credentials, now: () => NOW });
      recovered.initialize();
      const snapshot = recovered.reconcile([resource()], []);
      expect(snapshot.recoveredFromCorruption).toBe(true);
      expect(snapshot.entries[0]).toMatchObject({ sidebarVisible: false, setup: { state: "not_required" } });

      const restarted = new ExtensionCatalogManager({ store, credentials, now: () => NOW });
      restarted.initialize();
      expect(restarted.reconcile([resource()], []).recoveredFromCorruption).toBe(false);
    } finally {
      store.close();
    }
  });
});
