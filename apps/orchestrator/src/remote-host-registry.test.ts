import { createHash, generateKeyPairSync } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { PrepareDeviceSshIdentityRequestSchema } from "@joko/contracts";
import { pairedSshConnector, prepareDeviceSshIdentity } from "./device-ssh-identity.js";
import { deviceSshKey } from "./device-ssh-authorized-keys.js";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentAuthConnectorFailure,
  FileSshConfigPort,
  RemoteSshError,
  SshKeyError,
  parseSshConfig,
  sshHostKeyFingerprint,
  type AgentAuthConnection,
  type RemoteFileTransportPort,
  type RemoteForwardingTransportPort,
  type RemoteProcessTransportPort,
  type RemoteSshConfigHost,
  type SshConfigFilePort
} from "@joko/remote-ssh";
import {
  NotFoundError,
  OperationalStore,
  RevisionConflictError,
  StoreError,
  type CreateRemoteHostInput,
  type RemoteHostRecord,
  type RemoteHostStatus
} from "@joko/store";

import {
  RemoteHostRegistry,
  type RemoteHostCredentialResolverPort,
  type RemoteHostNodeKeyResolverPort,
  type RemoteHostCreate,
  type RemoteHostRegistryChange,
  type RemoteHostRegistryOptions,
  type ResolvedAgentAuthConnectorPort,
  type ResolvedAgentAuthConnectorRequest
} from "./remote-host-registry.js";

const cleanups: Array<() => Promise<void> | void> = [];
const CREDENTIAL_VALUE = "EPHEMERAL_CREDENTIAL_VALUE_MUST_NOT_PERSIST";
const RAW_CONNECTOR_ERROR = "RAW_CONNECTOR_ERROR_MUST_NOT_PERSIST";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("RemoteHostRegistry owner-private catalog", () => {
  it("fixes the owner scope and isolates target CRUD, subscriptions, and revisions", () => {
    const fixture = createFixture();
    const registry = fixture.registry();
    const targetAChanges: RemoteHostRegistryChange[] = [];
    const targetBChanges: RemoteHostRegistryChange[] = [];
    registry.subscribe("target-a", (change) => targetAChanges.push(change));
    registry.subscribe("target-b", (change) => targetBChanges.push(change));

    const createdA = registry.create({
      targetId: "target-a",
      id: "shared",
      hostname: "host-a.example.test",
      user: "maker",
      source: "manual",
      credentialReferenceId: "agent:host-a",
      ownerId: "owner-b"
    } as RemoteHostCreate & { readonly ownerId: string });
    const createdB = registry.create({
      targetId: "target-b",
      id: "shared",
      hostname: "host-b.example.test",
      port: 2202,
      user: "builder",
      source: "ssh_config"
    });
    fixture.store.createRemoteHost(hostInput({
      ownerId: "owner-b",
      targetId: "target-a",
      id: "shared",
      hostname: "other-owner.example.test"
    }));

    expect(createdA.ownerId).toBe("owner-a");
    expect(registry.list("target-a")).toEqual([createdA]);
    expect(registry.list("target-b")).toEqual([createdB]);
    expect(registry.get("target-a", "shared").hostname).toBe("host-a.example.test");
    expect(registry.get("target-b", "shared").hostname).toBe("host-b.example.test");
    expect(() => registry.get("target-a", "missing")).toThrow(NotFoundError);
    expect(fixture.store.getRemoteHost("owner-b", "target-a", "shared").hostname)
      .toBe("other-owner.example.test");

    const updated = registry.update({
      targetId: createdA.targetId,
      id: createdA.id,
      expectedRevision: createdA.revision,
      user: "deployer"
    });
    expect(updated.user).toBe("deployer");
    expect(updated.revision).toBeGreaterThan(createdA.revision);
    expect(() => registry.update({
      targetId: createdA.targetId,
      id: createdA.id,
      expectedRevision: createdA.revision,
      user: "stale-writer"
    })).toThrow(RevisionConflictError);

    const deleted = registry.delete({
      targetId: updated.targetId,
      id: updated.id,
      expectedRevision: updated.revision
    });
    expect(deleted.id).toBe("shared");
    expect(() => registry.get("target-a", "shared")).toThrow(NotFoundError);
    expect(targetAChanges.map((change) => change.kind)).toEqual(["upserted", "upserted", "deleted"]);
    expect(targetAChanges.every((change) => change.host.targetId === "target-a")).toBe(true);
    expect(targetBChanges.map((change) => change.host.targetId)).toEqual(["target-b"]);
  });

  it("refreshes the exact target from the service-owned SSH config without overwriting manual hosts", async () => {
    const fixture = createFixture();
    const catalog = configPort([
      configHost({ id: "manual", hostname: "ignored.example.test" }),
      configHost({ id: "changed", hostname: "new.example.test", port: 2202, user: "deployer" }),
      configHost({ id: "added", hostname: "added.example.test" })
    ]);
    const registry = fixture.registry({
      sshConfig: catalog,
      defaultSshUser: "default-user"
    });
    const manual = registry.create(hostCreate({ id: "manual", hostname: "manual.example.test" }));
    let changed = registry.create(hostCreate({
      id: "changed",
      hostname: "old.example.test",
      source: "ssh_config",
      credentialReferenceId: "agent:changed"
    }));
    changed = fixture.store.pinRemoteHostTrust({
      ownerId: changed.ownerId,
      targetId: changed.targetId,
      id: changed.id,
      expectedRevision: changed.revision,
      algorithm: "ssh-ed25519",
      fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      pinnedAt: changed.createdAt
    });
    changed = registry.setAutoConnect({
      targetId: changed.targetId,
      id: changed.id,
      expectedRevision: changed.revision,
      expectedAutoConnectRevision: changed.autoConnectRevision,
      enabled: true
    });
    const removed = registry.create(hostCreate({ id: "removed", source: "ssh_config" }));
    const otherTarget = registry.create(hostCreate({
      targetId: "target-b",
      id: "other-target",
      source: "ssh_config"
    }));
    fixture.store.createRemoteHost(hostInput({
      ownerId: "owner-b",
      id: "other-owner",
      source: "ssh_config"
    }));
    const changes: RemoteHostRegistryChange[] = [];
    registry.subscribe("target-a", (change) => changes.push(change));

    const refreshed = await registry.refresh("target-a");

    expect(catalog.importHosts).toHaveBeenCalledWith({
      ownerId: "owner-a",
      targetId: "target-a",
      defaultUser: "default-user"
    });
    expect(refreshed.map((host) => host.id)).toEqual(["added", "changed", "manual"]);
    expect(registry.get("target-a", manual.id)).toEqual(manual);
    const refreshedChanged = registry.get("target-a", changed.id);
    expect(refreshedChanged).toMatchObject({
      hostname: "new.example.test",
      port: 2202,
      user: "deployer",
      source: "ssh_config",
      credentialReferenceId: "agent:changed",
      autoConnect: true,
      autoConnectRevision: changed.autoConnectRevision
    });
    expect(refreshedChanged.trust).toBeUndefined();
    expect(registry.get("target-a", "added")).toMatchObject({
      autoConnect: false,
      autoConnectRevision: 1n
    });
    expect(() => registry.get("target-a", removed.id)).toThrow(NotFoundError);
    expect(registry.get("target-b", otherTarget.id)).toEqual(otherTarget);
    expect(fixture.store.getRemoteHost("owner-b", "target-a", "other-owner").id).toBe("other-owner");
    expect(changes.map((change) => [change.kind, change.host.id])).toEqual([
      ["deleted", "removed"],
      ["upserted", "changed"],
      ["upserted", "changed"],
      ["upserted", "added"]
    ]);
  });

  it("rejects a disabled agent before reconciling any alias in a mixed config", async () => {
    const fixture = createFixture();
    const document = parseSshConfig([
      "Host stable", "  HostName changed.example.test", "Host added",
      "Host *.internal", "  IdentityAgent none", "Host build.internal"
    ].join("\n"));
    const catalog: SshConfigFilePort = { ...configPort([]), importHosts: async scope => document.concreteHosts(scope) };
    const registry = fixture.registry({ sshConfig: catalog, defaultSshUser: "maker" });
    registry.create(hostCreate({ id: "stable", source: "ssh_config" }));
    registry.create(hostCreate({ id: "absent", source: "ssh_config" }));
    const before = registry.list("target-a");
    const changes: RemoteHostRegistryChange[] = [];
    registry.subscribe("target-a", change => changes.push(change));
    await expect(registry.refresh("target-a")).rejects.toMatchObject({ code: "CONFIG_INVALID", retryable: false });
    expect(registry.list("target-a")).toEqual(before);
    expect(changes).toEqual([]);
    expect(catalog.read).not.toHaveBeenCalled();
    expect(catalog.upsert).not.toHaveBeenCalled();
    expect(catalog.remove).not.toHaveBeenCalled();
  });

  it("activates only a reviewed paired host and revokes signing and automatic connections across projects", async () => {
    const fixture = createFixture();
    const { store } = fixture;
    store.createDevice({ id: "local", kind: "desktop", defaultName: "Local" });
    const requested = { localDeviceId: "local", peerServerId: "peer", controllerDeviceId: "controller", targetDeviceId: "computer" };
    const id = "device-" + createHash("sha256").update(JSON.stringify(["peer", "controller", "computer"])).digest("hex").slice(0, 24);
    const pub = deviceSshKey("ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
      generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32)]).toString("base64"), "");
    const key = Buffer.from("pinned host");
    const pin = { algorithm: "ssh-ed25519", fingerprint: sshHostKeyFingerprint(key) };
    const close = vi.fn(async () => {});
    const connector: ResolvedAgentAuthConnectorPort = {
      capabilities: { commandExecution: true, processStreaming: true, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false },
      connect: vi.fn(async () => { throw new Error("unrelated credential path"); })
    };
    const connectPaired = vi.fn<import("@joko/remote-ssh").SshKeyManager["connectPaired"]>(async (request, _connector, check) => {
      check();
      await request.verifyHostKey({ algorithm: pin.algorithm, key });
      request.onAuthenticating();
      return { close };
    });
    const registry = fixture.registry({ connector,
      pairedConnector: (host, ordinary) => pairedSshConnector(store, { connectPaired }, connector, host, ordinary) });
    const keys = {
      readPublic: async () => pub.identity,
      generate: async ({ name }: { name: string }) => ({
        id: name, name, comment: "", sha256Fingerprint: pub.fingerprint, algorithm: "ssh-ed25519", inAgent: false, modifiedAt: 1
      })
    };
    const prepare = (operation?: Parameters<typeof create<typeof PrepareDeviceSshIdentityRequestSchema>>[1]) =>
      prepareDeviceSshIdentity(store, keys, create(PrepareDeviceSshIdentityRequestSchema, { ...requested, ...operation }),
        new AbortController().signal, () => {}, registry);
    const saved = await prepare();
    if (!("keyId" in saved) || !saved.keyId) throw new Error("Missing paired key.");
    const nodeKey = { id: saved.keyId, expectedFingerprint: pub.fingerprint };
    for (const targetId of ["target-a", "target-b"]) {
      let host = registry.create({ targetId, id, hostname: "computer.local", user: "fixture", source: "manual",
        displayName: "Studio", authenticationMode: "node_key", nodeKey });
      host = store.pinRemoteHostTrust({ ownerId: "owner-a", targetId, id, expectedRevision: host.revision, ...pin });
      if (targetId === "target-a") {
        const ordinary = { connect: vi.fn(async () => { throw new Error("ordinary connection"); }) };
        const legacy = { ...host, hostname: "198.19.0.5" };
        const route = pairedSshConnector(store, { connectPaired }, connector, legacy, ordinary);
        await expect(route.connect({ hostname: legacy.hostname, user: host.user, port: host.port, nodeKey,
          signal: new AbortController().signal, verifyHostKey: vi.fn(), onAuthenticating: vi.fn() }))
          .rejects.toThrow("Refresh paired SSH access.");
        expect(ordinary.connect).not.toHaveBeenCalled();
        expect(connectPaired).not.toHaveBeenCalled();
      }
      const binding = { projectId: targetId, expectedHostRevision: host.revision, hostname: host.hostname, user: host.user, port: host.port,
        hostKey: pin, fingerprint: pub.fingerprint, targetName: "Studio" };
      await expect(prepare({ operation: { case: "activate", value: { ...binding, user: "other" } } })).rejects.toThrow("verified SSH endpoint");
      await expect(prepare({ operation: { case: "activate", value: binding } })).resolves.toMatchObject({ active: true });
      if (targetId === "target-b") host = registry.update({ targetId, id, expectedRevision: host.revision, displayName: "Custom" });
      host = registry.setAutoConnect({ id, targetId, expectedRevision: host.revision, expectedAutoConnectRevision: host.autoConnectRevision, enabled: true });
      expect((await registry.connect(targetId, id, host.revision)).ok).toBe(true);
      const connected = registry.get(targetId, id);
      const revision = store.listSettings("service", "device-ssh-host").map(item => item.revision);
      const renamed = { ...binding, expectedHostRevision: connected.revision, targetName: "Office" };
      await expect(prepare({ operation: { case: "activate", value: renamed } })).resolves.toMatchObject({ active: true });
      expect(store.listSettings("service", "device-ssh-host").map(item => item.revision)).toEqual(revision);
      expect(registry.get(targetId, id)).toEqual(connected);
      expect((await registry.disconnect(targetId, id, connected.revision)).displayName).toBe(targetId === "target-a" ? "Office" : "Custom");
      if (targetId === "target-a") {
        const idle = registry.get(targetId, id);
        const relocate = { ...binding, expectedHostRevision: idle.revision, expectedProjectRevision: store.getTarget(targetId).revision,
          hostname: "new.local", port: 2222 };
        const move = (patch: Partial<typeof relocate> = {}) => prepare({ operation: { case: "relocate", value: { ...relocate, ...patch } } });
        await expect(move({ hostname: "198.18.1.1" })).rejects.toThrow("paired SSH address");
        await expect(prepare({ operation: { case: "activate", value: { ...binding, hostname: "2001:2::7" } } }))
          .rejects.toThrow("paired SSH address");
        expect(registry.get(targetId, id)).toEqual(idle);
        await expect(move({ expectedProjectRevision: 0n })).rejects.toThrow("original project");
        await expect(move({ hostKey: { ...pin, fingerprint: sshHostKeyFingerprint(Buffer.from("other")) } })).rejects.toThrow("original paired");
        const alias = registry.create({ targetId: "target-b", id: "in-use", hostname: "new.local", port: 2222,
          user: "other", source: "manual", authenticationMode: "node_key", nodeKey });
        store.pinRemoteHostTrust({ ownerId: "owner-a", targetId: alias.targetId, id: alias.id, expectedRevision: alias.revision,
          ...pin, fingerprint: sshHostKeyFingerprint(Buffer.from("other")) });
        const observed: RemoteHostRegistryChange[] = [];
        const unsubscribe = registry.subscribe(targetId, change => observed.push(change));
        await expect(move()).rejects.toMatchObject({ code: "HOST_KEY_CHANGED" });
        expect(registry.get(targetId, id)).toEqual(idle);
        expect(observed).toEqual([]);
        await expect(move({ hostname: "office.local" })).resolves.toMatchObject({ active: false, boundFingerprint: pub.fingerprint });
        unsubscribe();
        expect(observed).toHaveLength(1);
        const moved = registry.get(targetId, id);
        expect(moved).toMatchObject({ id, hostname: "office.local", port: 2222, trust: pin, displayName: "Office", nodeKey });
        await expect(move()).rejects.toThrow("original paired");
        await prepare({ operation: { case: "activate", value: { ...relocate, expectedHostRevision: moved.revision,
          hostname: moved.hostname, targetName: "Office" } } });
      }
      const again = registry.get(targetId, id);
      expect((await registry.connect(targetId, id, again.revision)).ok).toBe(true);
    }
    expect(connectPaired).toHaveBeenCalledTimes(4);
    expect(await prepare({ projectId: "target-b" })).toMatchObject({ boundFingerprint: pub.fingerprint });
    expect(await prepare({ projectId: "unrelated" })).toMatchObject({ boundFingerprint: "" });
    expect(await prepare({ operation: { case: "withdrawFingerprint", value: pub.fingerprint } })).toMatchObject({ active: false, withdrawnHosts: 2 });
    expect(close).toHaveBeenCalledTimes(4);
    for (const targetId of ["target-a", "target-b"]) {
      const current = registry.get(targetId, id);
      expect(current).toMatchObject({ autoConnect: false, status: { state: "disconnected" } });
      expect((await registry.connect(targetId, id, current.revision)).ok).toBe(false);
    }
    expect(connectPaired).toHaveBeenCalledTimes(4);
    expect(connector.connect).not.toHaveBeenCalled();
    const removed = registry.get("target-b", id);
    registry.delete({ targetId: "target-b", id, expectedRevision: removed.revision });
    const newHost = registry.create({ targetId: "target-b", id, hostname: "computer.local", user: "fixture",
      source: "manual", authenticationMode: "node_key", nodeKey });
    store.pinRemoteHostTrust({ ownerId: "owner-a", targetId: "target-b", id, expectedRevision: newHost.revision, ...pin });
    expect(await prepare({ projectId: "target-b" })).toMatchObject({ boundFingerprint: "" });
    const retry = registry.get("target-b", id);
    expect((await registry.connect("target-b", id, retry.revision)).ok).toBe(false);
    expect(connectPaired).toHaveBeenCalledTimes(4);
  });

  it("pins a catalog identity on import and never changes the active or saved identity on refresh", async () => {
    const fixture = createFixture();
    const filePath = path.join(fixture.directory, "config");
    const id = "id_work";
    const original = "SHA256:" + "a".repeat(43);
    let fingerprint = original;
    const sshConfig = new FileSshConfigPort({ filePath,
      listKeys: async () => [{ id, sha256Fingerprint: fingerprint, inAgent: true }]
    });
    writeFileSync(filePath, ["Host work", "  IdentityFile ~/.ssh/id_work", "  IdentitiesOnly yes",
      "Host legacy", "  IdentityFile ~/.ssh/id_work", "Host manual", "  IdentityFile ~/.ssh/id_work"].join("\n"));
    const readPublic = vi.fn(async (key: string, expected: string) => {
      if (key !== id || expected !== fingerprint) throw new SshKeyError("key_changed");
      return "selected public key";
    });
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      expect(request.authentication).toEqual({ kind: "agent_key", publicKey: Buffer.from("selected public key") });
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
      request.onAuthenticating();
      return { close: async () => undefined };
    });
    const options = { sshConfig, defaultSshUser: "maker", nodeKeys: { readPublic },
      connector: { capabilities: { commandExecution: false, processStreaming: false, fileTransfer: false,
        tcpForwarding: false, interactiveTerminal: false }, connect } };
    const registry = fixture.registry(options);
    registry.create(hostCreate({ id: "legacy", source: "ssh_config", hostname: "legacy", user: "maker" }));
    const manual = registry.create(hostCreate({ id: "manual" }));
    await registry.refresh("target-a");
    const work = registry.get("target-a", "work");
    const pinned = { authenticationMode: "node_key", nodeKey: { id, expectedFingerprint: original } };
    expect(work).toMatchObject(pinned);
    expect(registry.get("target-a", "legacy")).toMatchObject(pinned);
    expect(registry.get("target-a", "manual")).toEqual(manual);
    expect((await registry.connect(work.targetId, work.id, work.revision)).ok).toBe(true);
    expect(readPublic).toHaveBeenCalledWith(id, original, expect.any(AbortSignal));
    fingerprint = "SHA256:" + "b".repeat(43);
    await expect(registry.refresh("target-a")).rejects.toBeInstanceOf(StoreError);
    expect(registry.get("target-a", "work")).toMatchObject(pinned);
    expect(registry.get("target-a", "legacy")).toMatchObject(pinned);
    expect(connect).toHaveBeenCalledTimes(1);

    const connected = registry.get(work.targetId, work.id);
    registry.setAutoConnect({ id: work.id, targetId: work.targetId, expectedRevision: connected.revision,
      expectedAutoConnectRevision: connected.autoConnectRevision, enabled: true });
    await registry.close();

    const changed = fixture.registry(options);
    await changed.startAutoConnect();
    expect(changed.get(work.targetId, work.id)).toMatchObject({
      ...pinned, autoConnect: true, status: { failure: { code: "node_key_changed", retryable: false } }
    });
    expect(readPublic).toHaveBeenLastCalledWith(id, original, expect.any(AbortSignal));
    expect(connect).toHaveBeenCalledTimes(1);
    await changed.close();

    fingerprint = original;
    const restored = fixture.registry(options);
    await restored.startAutoConnect();
    expect(restored.get(work.targetId, work.id)).toMatchObject({
      ...pinned, autoConnect: true, trust: connected.trust, status: { state: "ready" }
    });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[1]![0].hostname).toBe("work");
  });

  it("imports clean and unconditionally included aliases from a mixed ~/.ssh/config while excluding disabled-agent and proxied hosts", async () => {
    const fixture = createFixture();
    const sshDir = path.join(fixture.directory, ".ssh");
    const confDir = path.join(sshDir, "conf.d");
    mkdirSync(confDir, { recursive: true });
    writeFileSync(path.join(confDir, "included.conf"), [
      "Host included-box",
      "  HostName %h.example.test",
      "  User ci",
      ""
    ].join("\n"));
    writeFileSync(path.join(sshDir, "config"), [
      "Include conf.d/*.conf",
      "Host direct-box",
      "  HostName direct.example.test",
      "Host proxied-box",
      "  HostName internal.example.test",
      "  ProxyJump bastion",
      "Host *.internal",
      "  IdentityAgent none",
      "Host build.internal",
      ""
    ].join("\n"));
    const registry = fixture.registry({
      sshConfig: new FileSshConfigPort({ filePath: path.join(sshDir, "config") }),
      defaultSshUser: "maker"
    });
    const refreshed = await registry.refresh("target-a");
    expect(refreshed.map((host) => ({ id: host.id, hostname: host.hostname, user: host.user }))).toEqual([
      { id: "direct-box", hostname: "direct.example.test", user: "maker" },
      { id: "included-box", hostname: "included-box.example.test", user: "ci" }
    ]);
  });

  it("fails config refresh before mutation for duplicate, wrong-scope, or active routing changes", async () => {
    const fixture = createFixture();
    const importHosts = vi.fn<() => Promise<readonly RemoteSshConfigHost[]>>();
    const catalog = configPort([], importHosts);
    const registry = fixture.registry({ sshConfig: catalog, defaultSshUser: "maker" });
    const stable = registry.create(hostCreate({ id: "stable", source: "ssh_config" }));

    importHosts.mockResolvedValueOnce([
      configHost({ id: "duplicate" }),
      configHost({ id: "duplicate", hostname: "second.example.test" })
    ]);
    await expect(registry.refresh("target-a")).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(registry.list("target-a")).toEqual([stable]);

    importHosts.mockResolvedValueOnce([
      configHost({ ownerId: "owner-b", id: "wrong-owner" })
    ]);
    await expect(registry.refresh("target-a")).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(registry.list("target-a")).toEqual([stable]);

    let active = fixture.store.updateRemoteHostStatus({
      ownerId: stable.ownerId,
      targetId: stable.targetId,
      id: stable.id,
      expectedRevision: stable.revision,
      state: "connecting"
    });
    active = fixture.store.updateRemoteHostStatus({
      ownerId: active.ownerId,
      targetId: active.targetId,
      id: active.id,
      expectedRevision: active.revision,
      state: "authenticating"
    });
    active = fixture.store.updateRemoteHostStatus({
      ownerId: active.ownerId,
      targetId: active.targetId,
      id: active.id,
      expectedRevision: active.revision,
      state: "ready"
    });
    importHosts.mockResolvedValueOnce([
      configHost({ id: active.id, hostname: "changed-while-active.example.test" }),
      configHost({ id: "must-not-be-created" })
    ]);
    await expect(registry.refresh("target-a")).rejects.toBeInstanceOf(StoreError);
    expect(registry.get("target-a", active.id)).toEqual(active);
    expect(() => registry.get("target-a", "must-not-be-created")).toThrow(NotFoundError);
  });
});

describe("RemoteHostRegistry credential and lifecycle boundary", () => {
  it("rechecks file capability and exact file port within the captured process lease without reconnecting", async () => {
    const fixture = createFixture();
    const unavailable = async (): Promise<never> => { throw new Error("No transport I/O in authority test."); };
    const files: RemoteFileTransportPort = { realpath: unavailable, stat: unavailable, list: unavailable, read: unavailable,
      write: unavailable, mkdir: unavailable, rename: unavailable, remove: unavailable };
    const processes: RemoteProcessTransportPort = { open: unavailable };
    const capabilities = { commandExecution: false, processStreaming: true, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false };
    const connection = { capabilities, files, processes, close: async () => undefined };
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(7, 8, 9) });
      request.onAuthenticating(); return connection;
    });
    const registry = fixture.registry({ connector: { capabilities, connect } });
    const host = registry.create(hostCreate());
    const captured = await registry.captureProcessAuthority(host.targetId, host.id);
    expect(captured.lease.files).toBe(files);
    expect(captured.lease.processes).toBe(processes);
    expect(() => captured.assertCurrent()).not.toThrow();
    expect(() => captured.assertFilesCurrent()).not.toThrow();
    capabilities.fileTransfer = false;
    expect(() => captured.assertCurrent()).not.toThrow();
    expect(() => captured.assertFilesCurrent()).toThrow(/file capability/u);
    capabilities.fileTransfer = true;
    connection.files = { ...files };
    expect(() => captured.assertCurrent()).not.toThrow();
    expect(() => captured.assertFilesCurrent()).toThrow(/file capability/u);
    connection.files = files;
    expect(() => captured.assertFilesCurrent()).not.toThrow();
    connection.processes = { ...processes };
    expect(() => captured.assertCurrent()).toThrow(/process-stream capability/u);
    expect(() => captured.assertFilesCurrent()).toThrow(/process-stream capability/u);
    expect(connect).toHaveBeenCalledOnce();
  });

  it("captures the exact process-stream authority and invalidates it without reconnecting during checks", async () => {
    const fixture = createFixture();
    const firstProcesses: RemoteProcessTransportPort = { open: vi.fn(async () => { throw new Error("unused"); }) };
    const secondProcesses: RemoteProcessTransportPort = { open: vi.fn(async () => { throw new Error("unused"); }) };
    const unusedForward = (): Promise<never> => Promise.reject(new Error("unused"));
    const firstForwarding: RemoteForwardingTransportPort = { open: unusedForward, listen: unusedForward };
    const secondForwarding: RemoteForwardingTransportPort = { open: unusedForward, listen: unusedForward };
    const capabilities = { commandExecution: false, processStreaming: true, fileTransfer: false, tcpForwarding: true, interactiveTerminal: false };
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(7, 8, 9) });
      request.onAuthenticating();
      return {
        capabilities,
        processes: connect.mock.calls.length === 1 ? firstProcesses : secondProcesses,
        forwarding: connect.mock.calls.length === 1 ? firstForwarding : secondForwarding,
        close: async () => undefined
      };
    });
    const registry = fixture.registry({ connector: { capabilities, connect } });
    const host = registry.create(hostCreate());
    const first = await registry.captureProcessAuthority(host.targetId, host.id);
    expect(first.host.id).toBe(host.id);
    expect(first.lease.processes).toBe(firstProcesses);
    expect(first.lease.forwarding).toBe(firstForwarding);
    expect(() => first.assertCurrent()).not.toThrow();
    expect(() => first.assertForwardingCurrent()).not.toThrow();
    const disconnected = await registry.disconnect(host.targetId, host.id, registry.get(host.targetId, host.id).revision);
    expect(() => first.assertCurrent()).toThrow();
    expect(connect).toHaveBeenCalledOnce();

    const ready = await registry.connect(host.targetId, host.id, disconnected.revision);
    expect(ready.ok).toBe(true);
    const second = await registry.captureProcessAuthority(host.targetId, host.id);
    expect(second.lease.processes).toBe(secondProcesses);
    expect(second.lease.forwarding).toBe(secondForwarding);
    expect(second.leaseGeneration).not.toBe(first.leaseGeneration);
    expect(() => second.assertCurrent()).not.toThrow();
    expect(() => second.assertForwardingCurrent()).not.toThrow();
    const current = registry.get(host.targetId, host.id);
    fixture.store.updateRemoteHostStatus({
      ownerId: current.ownerId,
      targetId: current.targetId,
      id: current.id,
      expectedRevision: current.revision,
      state: "ready",
      changedAt: current.status.changedAt + 1
    });
    expect(() => second.assertCurrent()).toThrow();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("invalidates a captured file-read authority on disconnect, reconnect and Host revision change without reconnecting during checks", async () => {
    const fixture = createFixture();
    const unavailable = async (): Promise<never> => { throw new Error("No file I/O in authority test."); };
    const files: RemoteFileTransportPort = { realpath: unavailable, stat: unavailable, list: unavailable, read: unavailable, write: unavailable, mkdir: unavailable, rename: unavailable, remove: unavailable };
    const capabilities = { commandExecution: false, processStreaming: false, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false };
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
      request.onAuthenticating();
      return { capabilities, files, close: async () => undefined };
    });
    const registry = fixture.registry({ connector: { capabilities, connect } });
    const host = registry.create(hostCreate());
    const first = await registry.captureTransportAuthority(host.targetId, host.id);
    expect(first.lease.files).toBe(files);
    expect(() => first.assertCurrent()).not.toThrow();
    const disconnected = await registry.disconnect(host.targetId, host.id, registry.get(host.targetId, host.id).revision);
    expect(() => first.assertCurrent()).toThrow();
    expect(connect).toHaveBeenCalledOnce();
    const ready = await registry.connect(host.targetId, host.id, disconnected.revision);
    expect(ready.ok).toBe(true);
    expect(() => first.assertCurrent()).toThrow();
    expect(connect).toHaveBeenCalledTimes(2);
    const second = await registry.captureTransportAuthority(host.targetId, host.id);
    expect(() => second.assertCurrent()).not.toThrow();
    expect(second.leaseGeneration).not.toBe(first.leaseGeneration);
    const current = registry.get(host.targetId, host.id);
    fixture.store.updateRemoteHostStatus({ ownerId: current.ownerId, targetId: current.targetId, id: current.id, expectedRevision: current.revision, state: "ready", changedAt: current.status.changedAt + 1 });
    expect(() => second.assertCurrent()).toThrow();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("resolves the exact selected public identity only after revision admission and never dispatches a changed or canceled node key", async () => {
    const fixture = createFixture();
    const resolve = vi.fn(() => CREDENTIAL_VALUE);
    const readPublic = vi.fn(async (_id: string, _fingerprint: string, _signal: AbortSignal) => "public identity");
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      expect(request.authentication).toEqual({ kind: "agent_key", publicKey: Buffer.from("public identity") });
      expect(request).not.toHaveProperty("nodeKey");
      expect(request).not.toHaveProperty("credentialRef");
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
      request.onAuthenticating();
      return { close: async () => undefined };
    });
    const registry = fixture.registry({ credentials: { resolve }, nodeKeys: { readPublic }, connector: {
      capabilities: { commandExecution: false, processStreaming: false, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false }, connect
    } });
    const nodeKey = { id: "id_work", expectedFingerprint: `SHA256:${"b".repeat(43)}` };
    const host = registry.create(hostCreate({ authenticationMode: "node_key", nodeKey }));
    await expect(registry.connect(host.targetId, host.id, host.revision + 1n)).rejects.toBeInstanceOf(RevisionConflictError);
    expect(readPublic).not.toHaveBeenCalled();
    const ready = await registry.connect(host.targetId, host.id, host.revision);
    expect(ready.ok).toBe(true);
    expect(readPublic).toHaveBeenCalledWith(nodeKey.id, nodeKey.expectedFingerprint, expect.any(AbortSignal));
    const disconnected = await registry.disconnect(host.targetId, host.id, ready.host.revision);
    readPublic.mockRejectedValueOnce(new SshKeyError("key_changed"));
    const changed = await registry.connect(host.targetId, host.id, disconnected.revision);
    expect(changed.failure).toEqual({ code: "node_key_changed", retryable: false });
    expect(connect).toHaveBeenCalledOnce();
    readPublic.mockRejectedValueOnce(new SshKeyError("unsafe_permissions"));
    const unsafe = await registry.connect(host.targetId, host.id, changed.host.revision);
    expect(unsafe.failure).toEqual({ code: "node_key_unavailable", retryable: false });
    expect(connect).toHaveBeenCalledOnce();
    let release!: (value: string) => void;
    readPublic.mockImplementationOnce(() => new Promise<string>(resolve => { release = resolve; }));
    const abort = new AbortController();
    const pending = registry.connect(host.targetId, host.id, unsafe.host.revision, abort.signal);
    await vi.waitFor(() => expect(readPublic).toHaveBeenCalledTimes(4));
    abort.abort(); release("public identity");
    expect((await pending).failure?.code).toBe("aborted");
    expect(connect).toHaveBeenCalledOnce();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("resolves credentials only for a CAS-valid connection and zeroes the bytes when connect settles", async () => {
    const fixture = createFixture();
    const resolve = vi.fn((_referenceId: string) => CREDENTIAL_VALUE);
    let credentialSeenWhileConnecting = "";
    const close = vi.fn(async () => undefined);
    const connector = recordingConnector(async (request) => {
      if (request.authentication.kind !== "private_key") throw new Error("unexpected authentication mode");
      credentialSeenWhileConnecting = Buffer.from(request.authentication.privateKey).toString("utf8");
      request.onAuthenticating();
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
      return { close };
    });
    const registry = fixture.registry({ credentials: { resolve }, connector });
    const created = registry.create(hostCreate({ credentialReferenceId: "agent:runtime-a" }));
    const updated = registry.update({
      targetId: created.targetId,
      id: created.id,
      expectedRevision: created.revision,
      user: "deployer"
    });

    registry.list(created.targetId);
    registry.get(created.targetId, created.id);
    expect(resolve).not.toHaveBeenCalled();
    expect(connector.callCount).toBe(0);
    await expect(registry.connect(created.targetId, created.id, created.revision))
      .rejects.toBeInstanceOf(RevisionConflictError);
    expect(resolve).not.toHaveBeenCalled();
    expect(connector.callCount).toBe(0);

    const outcome = await registry.connect(updated.targetId, updated.id, updated.revision);
    expect(outcome).toMatchObject({ ok: true, host: { status: { state: "ready" } } });
    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith("agent:runtime-a");
    expect(credentialSeenWhileConnecting).toBe(CREDENTIAL_VALUE);
    expect(connector.credentialViews).toHaveLength(1);
    expect([...connector.credentialViews[0]!].every((byte) => byte === 0)).toBe(true);
    expect(safeJson(outcome)).not.toContain(CREDENTIAL_VALUE);
    expect(safeJson(registry.list(updated.targetId))).not.toContain(CREDENTIAL_VALUE);
    expect(safeJson(fixture.store.getRemoteHost("owner-a", updated.targetId, updated.id)))
      .not.toContain(CREDENTIAL_VALUE);

    const disconnected = await registry.disconnect(
      outcome.host.targetId,
      outcome.host.id,
      outcome.host.revision
    );
    expect(disconnected.status.state).toBe("disconnected");
    expect(close).toHaveBeenCalledOnce();
    await registry.close();
    expect(resolve).toHaveBeenCalledOnce();
    fixture.store.close();
    expectDirectoryNotToContain(fixture.directory, CREDENTIAL_VALUE);
  });

  it("holds automatic transport recovery across sleep, rechecks the original trust and retires a cancelled retry", async () => {
    const fixture = createFixture();
    const leases: AbortController[] = [];
    let held = true;
    const connector = recordingConnector(async request => {
      request.onAuthenticating();
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(7, 8, 9) });
      const lease = new AbortController();
      leases.push(lease);
      return { closed: lease.signal, close: async () => { lease.abort(); } };
    });
    const registry = fixture.registry({ credentials: { resolve: () => "short-lived-auth" }, connector,
      readHostWake: () => ({ hostGeneration: 1n, suspendedAt: 1234, remoteHeld: held, networkReady: false }) });
    const created = registry.create(hostCreate({ credentialReferenceId: "agent:lifecycle" }));
    const current = () => registry.get(created.targetId, created.id);
    const first = await registry.connect(created.targetId, created.id, created.revision);
    expect(first.ok).toBe(true);
    leases[0]!.abort();
    expect(current().status.state).toBe("disconnected");
    await new Promise(resolve => setTimeout(resolve, 1_170));
    expect(connector.callCount).toBe(1);
    held = false;
    await vi.waitFor(() => expect(current().status.state).toBe("ready"), { timeout: 3_000 });
    expect(current().trust).toEqual(first.host.trust);
    expect(connector.callCount).toBe(2);
    held = true;
    leases[1]!.abort();
    await new Promise(resolve => setTimeout(resolve, 1_170));
    await registry.close();
    held = false;
    await new Promise(resolve => setTimeout(resolve, 530));
    expect(connector.callCount).toBe(2);
  }, 10_000);

  it("publishes all five states, never retries authentication failure, and persists no raw error", async () => {
    const fixture = createFixture();
    const resolve = vi.fn(() => "short-lived-auth");
    const successfulClose = vi.fn(async () => undefined);
    const connector = recordingConnector(async (request, call) => {
      request.onAuthenticating();
      if (call === 0) {
        await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(7, 8, 9) });
        return { close: successfulClose };
      }
      const failure = new AgentAuthConnectorFailure("AUTHENTICATION_FAILED");
      failure.message = RAW_CONNECTOR_ERROR;
      throw failure;
    });
    const registry = fixture.registry({ credentials: { resolve }, connector });
    const created = registry.create(hostCreate({ credentialReferenceId: "agent:lifecycle" }));
    const states: RemoteHostStatus[] = [created.status.state];
    registry.subscribe(created.targetId, (change) => {
      if (change.kind === "upserted" && change.host.id === created.id) {
        states.push(change.host.status.state);
      }
    });

    const connected = await registry.connect(created.targetId, created.id, created.revision);
    expect(connected.ok).toBe(true);
    const failed = await registry.test(
      connected.host.targetId,
      connected.host.id,
      connected.host.revision
    );
    expect(failed).toMatchObject({
      ok: false,
      host: { status: { state: "failed" } },
      failure: { code: "authentication_failed", retryable: false }
    });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    expect(connector.callCount).toBe(2);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(successfulClose).toHaveBeenCalledOnce();
    expect(connector.credentialViews.every((view) => [...view].every((byte) => byte === 0))).toBe(true);
    expect(collapseAdjacent(states)).toEqual([
      "disconnected",
      "connecting",
      "authenticating",
      "ready",
      "disconnected",
      "connecting",
      "authenticating",
      "failed"
    ]);
    expect(safeJson(failed)).not.toContain(RAW_CONNECTOR_ERROR);
    expect(safeJson(fixture.store.getRemoteHost("owner-a", created.targetId, created.id)))
      .not.toContain(RAW_CONNECTOR_ERROR);

    await registry.close();
    fixture.store.close();
    expectDirectoryNotToContain(fixture.directory, RAW_CONNECTOR_ERROR);
  });
});

describe("RemoteHostRegistry host trust", () => {
  it("pins on first use, matches the same key, and fails closed on a changed key without replacing the pin", async () => {
    const fixture = createFixture();
    const firstKey = Uint8Array.of(10, 20, 30, 40);
    const changedKey = Uint8Array.of(40, 30, 20, 10);
    const keys = [firstKey, firstKey, changedKey] as const;
    const closes: Array<ReturnType<typeof vi.fn>> = [];
    const connector = recordingConnector(async (request, call) => {
      request.onAuthenticating();
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: keys[call]! });
      const close = vi.fn(async () => undefined);
      closes.push(close);
      return { close };
    });
    const registry = fixture.registry({
      credentials: { resolve: () => "temporary-auth" },
      connector
    });
    const created = registry.create(hostCreate({ credentialReferenceId: "agent:trust" }));

    const first = await registry.test(created.targetId, created.id, created.revision);
    expect(first).toMatchObject({ ok: true, host: { status: { state: "ready" } } });
    expect(first.host.trust).toEqual({
      algorithm: "ssh-ed25519",
      fingerprint: sshHostKeyFingerprint(firstKey),
      pinnedAt: expect.any(Number)
    });
    const originalTrust = first.host.trust;

    const matched = await registry.test(first.host.targetId, first.host.id, first.host.revision);
    expect(matched.ok).toBe(true);
    expect(matched.host.trust).toEqual(originalTrust);

    const changed = await registry.test(matched.host.targetId, matched.host.id, matched.host.revision);
    expect(changed).toMatchObject({
      ok: false,
      failure: { code: "host_key_changed", retryable: false },
      host: { status: { state: "failed" } }
    });
    expect(changed.host.trust).toEqual(originalTrust);
    expect(fixture.store.getRemoteHost("owner-a", created.targetId, created.id).trust)
      .toEqual(originalTrust);
    expect(connector.callCount).toBe(3);
    expect(closes).toHaveLength(2);
    expect(closes.every((close) => close.mock.calls.length === 1)).toBe(true);
  });

  it("requires the existing endpoint key before a second alias can authenticate", async () => {
    const fixture = createFixture();
    const originalKey = Uint8Array.of(1, 2, 3, 4), otherKey = Uint8Array.of(4, 3, 2, 1);
    let presented = originalKey;
    const authenticating = vi.fn();
    const connector = recordingConnector(async request => {
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: presented });
      authenticating(request.user);
      request.onAuthenticating();
      return { close: async () => undefined };
    });
    const registry = fixture.registry({ connector, credentials: { resolve: () => "temporary-auth" } });
    const original = registry.create(hostCreate({ credentialReferenceId: "agent:original" }));
    const ready = await registry.test(original.targetId, original.id, original.revision);
    expect(ready.ok).toBe(true);
    presented = otherKey;
    const changed = await registry.test(original.targetId, original.id, ready.host.revision);
    expect(changed.failure?.code).toBe("host_key_changed");

    const alias = registry.create(hostCreate({ id: "second-alias", user: "other-user", credentialReferenceId: "agent:alias" }));
    const refused = await registry.connect(alias.targetId, alias.id, alias.revision);
    expect(refused).toMatchObject({ ok: false, failure: { code: "host_key_changed" } });
    expect(refused.host.trust).toBeUndefined();
    expect(registry.get(original.targetId, original.id).trust).toEqual(ready.host.trust);
    expect(authenticating.mock.calls).toEqual([[original.user]]);

    presented = originalKey;
    const matched = await registry.connect(alias.targetId, alias.id, refused.host.revision);
    expect(matched.ok).toBe(true);
    expect(matched.host.trust?.fingerprint).toBe(sshHostKeyFingerprint(originalKey));
    expect(authenticating.mock.calls).toEqual([[original.user], [alias.user]]);
  });

  it("serializes first-use pins from aliases of the same endpoint", async () => {
    const fixture = createFixture();
    let arrivals = 0;
    let release!: () => void;
    const rendezvous = new Promise<void>((resolve) => { release = resolve; });
    const authenticating = vi.fn();
    const connector = recordingConnector(async (request, call) => {
      if (++arrivals === 2) release();
      await rendezvous;
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(call + 1) });
      authenticating(request.user);
      request.onAuthenticating();
      return { close: async () => undefined };
    });
    const registry = fixture.registry({ connector, credentials: { resolve: () => "temporary-auth" } });
    const a = registry.create(hostCreate({ credentialReferenceId: "agent:first" }));
    const b = registry.create(hostCreate({ targetId: "target-b", id: "other-alias", hostname: a.hostname.toUpperCase(),
      user: "other-user", credentialReferenceId: "agent:second" }));
    const outcomes = await Promise.all([registry.connect(a.targetId, a.id, a.revision), registry.connect(b.targetId, b.id, b.revision)]);
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1);
    expect(outcomes.find(outcome => !outcome.ok)?.failure?.code).toBe("host_key_changed");
    expect(outcomes.filter(outcome => outcome.host.trust !== undefined)).toHaveLength(1);
    expect(authenticating).toHaveBeenCalledOnce();
  });

  it.each([false, true])("refuses automatic authentication after a rejected key change with a legacy cleared pin of %s", async (legacyCleared) => {
    const fixture = createFixture();
    let presented = Uint8Array.of(4);
    const authenticateSsh = vi.fn();
    const connect = vi.fn<ResolvedAgentAuthConnectorPort["connect"]>(async (request) => {
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: presented });
      authenticateSsh();
      request.onAuthenticating();
      return { close: async () => undefined };
    });
    const options = { nodeKeys: { readPublic: async () => "fixture key" }, connector: { connect, capabilities: {
      commandExecution: false, processStreaming: false, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false
    } } };
    const registry = fixture.registry(options);
    const host = registry.create(hostCreate({ authenticationMode: "node_key",
      nodeKey: { id: "node-ssh", expectedFingerprint: `SHA256:${"a".repeat(43)}` } }));
    const enabled = registry.setAutoConnect({ targetId: host.targetId, id: host.id, expectedRevision: host.revision,
      expectedAutoConnectRevision: host.autoConnectRevision, enabled: true });
    const ready = await registry.connect(host.targetId, host.id, enabled.revision);
    expect(ready.ok).toBe(true);
    presented = Uint8Array.of(5);
    const rejected = await registry.test(host.targetId, host.id, ready.host.revision);
    expect(rejected.failure?.code).toBe("host_key_changed");
    if (legacyCleared) fixture.store.clearRemoteHostTrust({ ownerId: host.ownerId, targetId: host.targetId, id: host.id,
      expectedRevision: rejected.host.revision });

    const cold = fixture.registry(options);
    await cold.startAutoConnect();
    expect(connect).toHaveBeenCalledTimes(legacyCleared ? 2 : 3);
    expect(authenticateSsh).toHaveBeenCalledOnce();
    expect(cold.get(host.targetId, host.id).trust).toEqual(legacyCleared ? undefined : ready.host.trust);
  });

  it("allows one DB-backed first-use pin and fails a concurrent first-use connection closed", async () => {
    const fixture = createFixture();
    let arrivals = 0;
    let release = (): void => undefined;
    const rendezvous = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    const key = Uint8Array.of(22, 44, 66, 88);
    const connector = recordingConnector(async (request) => {
      request.onAuthenticating();
      arrivals += 1;
      if (arrivals === 2) release();
      await rendezvous;
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key });
      return { close: vi.fn(async () => undefined) };
    });
    const registryA = fixture.registry({
      credentials: { resolve: () => "temporary-auth-a" },
      connector
    });
    const created = registryA.create(hostCreate({ credentialReferenceId: "agent:concurrent" }));
    const pendingA = registryA.test(created.targetId, created.id, created.revision);

    const registryB = fixture.registry({
      credentials: { resolve: () => "temporary-auth-b" },
      connector
    });
    const current = registryB.get(created.targetId, created.id);
    const pendingB = registryB.test(current.targetId, current.id, current.revision);
    const outcomes = await Promise.all([pendingA, pendingB]);

    expect(connector.callCount).toBe(2);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([
      expect.objectContaining({ failure: { code: "host_key_conflict", retryable: false } })
    ]);
    expect(fixture.store.getRemoteHost("owner-a", created.targetId, created.id).trust).toEqual({
      algorithm: "ssh-ed25519",
      fingerprint: sshHostKeyFingerprint(key),
      pinnedAt: expect.any(Number)
    });
  });
});

describe("RemoteHostRegistry unavailable boundaries", () => {
  it("uses the system agent without credential resolution and fails closed when required capabilities are absent", async () => {
    const fixture = createFixture();
    const resolve = vi.fn(() => "unused-auth");
    const key = Buffer.from("system-agent-host-key");
    let calls = 0;
    const connector: ResolvedAgentAuthConnectorPort = {
      capabilities: {
        commandExecution: false,
        processStreaming: false,
        fileTransfer: false,
        tcpForwarding: false,
        interactiveTerminal: false
      },
      async connect(request) {
        calls += 1;
        expect(request.authentication).toEqual({ kind: "system_agent" });
        request.onAuthenticating();
        await request.verifyHostKey({ algorithm: "ssh-ed25519", key });
        return { close: vi.fn(async () => undefined) };
      }
    };
    const configured = fixture.registry({ credentials: { resolve }, connector });
    const systemAgent = configured.create(hostCreate({
      id: "system-agent",
      authenticationMode: "system_agent"
    }));

    const connected = await configured.test(
      systemAgent.targetId,
      systemAgent.id,
      systemAgent.revision
    );
    expect(connected).toMatchObject({ ok: true, host: { status: { state: "ready" } } });
    expect(resolve).not.toHaveBeenCalled();
    expect(calls).toBe(1);

    const unresolvedKey = configured.create(hostCreate({
      id: "unresolved-private-key",
      authenticationMode: "private_key",
      credentialReferenceId: "agent:missing"
    }));
    const noCredentialRegistry = fixture.registry({ connector });
    const unresolved = await noCredentialRegistry.test(
      unresolvedKey.targetId,
      unresolvedKey.id,
      unresolvedKey.revision
    );
    expect(unresolved).toMatchObject({
      ok: false,
      failure: { code: "authentication_failed", retryable: false },
      host: { status: { state: "failed" } }
    });
    expect(calls).toBe(1);

    const unavailableHost = configured.create(hostCreate({
      id: "connector-unavailable",
      authenticationMode: "private_key",
      credentialReferenceId: "agent:unavailable"
    }));
    const unavailableRegistry = fixture.registry();
    expect(unavailableRegistry.capabilities()).toEqual({
      catalog: true,
      connectionTest: false,
      connectionLifecycle: false,
      commandExecution: false,
      processStreaming: false,
      fileTransfer: false,
      tcpForwarding: false,
      interactiveTerminal: false
    });
    const unavailable = await unavailableRegistry.connect(
      unavailableHost.targetId,
      unavailableHost.id,
      unavailableHost.revision
    );
    expect(unavailable).toMatchObject({
      ok: false,
      failure: { code: "connector_unavailable", retryable: true },
      host: { status: { state: "failed" } }
    });
  });
});

describe("RemoteHostRegistry restart and shutdown", () => {
  it("reconciles owner-scoped leftover connecting, authenticating, and ready snapshots to disconnected", () => {
    const fixture = createFixture();
    const seeded = [
      seedStatus(fixture.store, "connecting", "connecting"),
      seedStatus(fixture.store, "authenticating", "authenticating"),
      seedStatus(fixture.store, "ready", "ready")
    ];
    const otherOwner = seedStatus(fixture.store, "other-ready", "ready", "owner-b");
    const registry = fixture.registry({ ownerId: "owner-a" });

    for (const before of seeded) {
      const after = registry.get(before.targetId, before.id);
      expect(after.status.state).toBe("disconnected");
      expect(after.revision).toBeGreaterThan(before.revision);
    }
    expect(fixture.store.getRemoteHost("owner-b", otherOwner.targetId, otherOwner.id).status.state)
      .toBe("ready");
  });

  it("auto-connects enabled Hosts across node_key, system_agent, and private_key modes and isolates their outcomes", async () => {
    const fixture = createFixture();
    const resolve = vi.fn((referenceId: string) => {
      if (referenceId === "agent:missing") throw new Error("Credential unavailable");
      return CREDENTIAL_VALUE;
    });
    const readPublic = vi.fn(async (id: string) => `public:${id}`);
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      await request.verifyHostKey({
        algorithm: "ssh-ed25519",
        key: Buffer.from(`host-key:${request.hostname}`)
      });
      request.onAuthenticating();
      if (request.hostname === "failing.example.test") {
        expect(request.authentication.kind).toBe("agent_key");
        throw new RemoteSshError(
          "NODE_KEY_UNAVAILABLE",
          "The selected node key is unavailable in the SSH agent.",
          false
        );
      }
      if (request.hostname === "system-agent.example.test") {
        expect(request.authentication.kind).toBe("system_agent");
      } else if (request.hostname === "private-key.example.test") {
        expect(request.authentication.kind).toBe("private_key");
      } else {
        expect(request.authentication.kind).toBe("agent_key");
      }
      return { close: vi.fn(async () => undefined) };
    });
    const registry = fixture.registry({
      credentials: { resolve },
      nodeKeys: { readPublic },
      connector: {
        capabilities: {
          commandExecution: false,
          processStreaming: false,
          fileTransfer: false,
          tcpForwarding: false,
          interactiveTerminal: false
        },
        connect
      }
    });
    const exactNodeKey = (id: string) => ({
      id: `id_${id}`,
      expectedFingerprint: `SHA256:${"b".repeat(43)}`
    });
    const ready = registry.create(hostCreate({
      id: "ready",
      hostname: "ready.example.test",
      authenticationMode: "node_key",
      nodeKey: exactNodeKey("ready")
    }));
    const failing = registry.create(hostCreate({
      id: "failing",
      hostname: "failing.example.test",
      authenticationMode: "node_key",
      nodeKey: exactNodeKey("failing")
    }));
    const disabled = registry.create(hostCreate({
      id: "disabled",
      hostname: "disabled.example.test",
      authenticationMode: "node_key",
      nodeKey: exactNodeKey("disabled")
    }));
    const systemAgent = registry.create(hostCreate({
      id: "system-agent",
      hostname: "system-agent.example.test",
      authenticationMode: "system_agent"
    }));
    const privateKey = registry.create(hostCreate({
      id: "private-key",
      hostname: "private-key.example.test",
      authenticationMode: "private_key",
      credentialReferenceId: "agent:private-key"
    }));
    const missingCredential = registry.create(hostCreate({
      id: "missing-credential",
      hostname: "missing-credential.example.test",
      authenticationMode: "private_key",
      credentialReferenceId: "agent:missing"
    }));
    for (const host of [ready, failing, systemAgent, privateKey, missingCredential]) {
      registry.setAutoConnect({
        targetId: host.targetId,
        id: host.id,
        expectedRevision: host.revision,
        expectedAutoConnectRevision: host.autoConnectRevision,
        enabled: true
      });
    }
    const changes: RemoteHostRegistryChange[] = [];
    registry.subscribe("target-a", (change) => changes.push(change));

    const firstStartup = registry.startAutoConnect();
    expect(registry.startAutoConnect()).toBe(firstStartup);
    await firstStartup;

    expect(connect).toHaveBeenCalledTimes(4);
    expect(connect.mock.calls.map(([request]) => request.hostname).sort()).toEqual([
      "failing.example.test",
      "private-key.example.test",
      "ready.example.test",
      "system-agent.example.test"
    ]);
    expect(readPublic).toHaveBeenCalledTimes(2);
    expect(readPublic).toHaveBeenCalledWith(
      ready.nodeKey!.id,
      ready.nodeKey!.expectedFingerprint,
      expect.any(AbortSignal)
    );
    expect(readPublic).toHaveBeenCalledWith(
      failing.nodeKey!.id,
      failing.nodeKey!.expectedFingerprint,
      expect.any(AbortSignal)
    );
    expect(resolve).toHaveBeenCalledWith("agent:private-key");
    expect(resolve).toHaveBeenCalledWith("agent:missing");

    const connectedReady = registry.get(ready.targetId, ready.id);
    expect(connectedReady).toMatchObject({
      autoConnect: true,
      status: { state: "ready" }
    });
    expect(connectedReady.trust).toBeDefined();
    expect(registry.get(systemAgent.targetId, systemAgent.id)).toMatchObject({
      autoConnect: true,
      status: { state: "ready" }
    });
    expect(registry.get(systemAgent.targetId, systemAgent.id).trust).toBeDefined();
    expect(registry.get(privateKey.targetId, privateKey.id)).toMatchObject({
      autoConnect: true,
      status: { state: "ready" }
    });
    expect(registry.get(privateKey.targetId, privateKey.id).trust).toBeDefined();
    expect(registry.get(failing.targetId, failing.id)).toMatchObject({
      autoConnect: true,
      status: {
        state: "failed",
        failure: { code: "node_key_unavailable", retryable: false }
      }
    });
    expect(registry.get(missingCredential.targetId, missingCredential.id)).toMatchObject({
      autoConnect: true,
      status: {
        state: "failed",
        failure: { code: "authentication_failed", retryable: false }
      }
    });
    expect(changes).toContainEqual(expect.objectContaining({
      kind: "upserted",
      host: expect.objectContaining({
        id: missingCredential.id,
        status: expect.objectContaining({
          state: "failed",
          failure: { code: "authentication_failed", retryable: false }
        })
      })
    }));
    expect(registry.get(disabled.targetId, disabled.id)).toMatchObject({
      autoConnect: false,
      status: { state: "disconnected" }
    });

    const preferenceDisabled = registry.setAutoConnect({
      targetId: connectedReady.targetId,
      id: connectedReady.id,
      expectedRevision: connectedReady.revision,
      expectedAutoConnectRevision: connectedReady.autoConnectRevision,
      enabled: false
    });
    expect(preferenceDisabled).toMatchObject({
      autoConnect: false,
      revision: connectedReady.revision,
      status: { state: "ready" }
    });
    await expect(registry.connect(
      preferenceDisabled.targetId,
      preferenceDisabled.id,
      preferenceDisabled.revision
    )).resolves.toMatchObject({ ok: true });
    expect(connect).toHaveBeenCalledTimes(4);
  });

  it.each(["node_key", "system_agent", "private_key"] as const)(
    "reuses persisted trust across cold restart and blocks host key changes before auth for %s auto-connect",
    async (mode) => {
      const fixture = createFixture();
      let presentedKey = Buffer.from(`trusted-key:${mode}`);
      const authenticated = vi.fn();
      const connect = vi.fn<ResolvedAgentAuthConnectorPort["connect"]>(async (request) => {
        await request.verifyHostKey({ algorithm: "ssh-ed25519", key: presentedKey });
        authenticated(request.authentication.kind);
        request.onAuthenticating();
        return { close: async () => undefined };
      });
      const options = {
        credentials: { resolve: () => CREDENTIAL_VALUE },
        nodeKeys: { readPublic: async () => `public:${mode}` },
        connector: {
          connect,
          capabilities: {
            commandExecution: false,
            processStreaming: false,
            fileTransfer: false,
            tcpForwarding: false,
            interactiveTerminal: false
          }
        }
      };
      const firstRegistry = fixture.registry(options);
      const created = firstRegistry.create(hostCreate({
        id: `host-${mode}`,
        hostname: `${mode}.example.test`,
        authenticationMode: mode,
        ...(mode === "node_key"
          ? { nodeKey: { id: "id_cold", expectedFingerprint: `SHA256:${"d".repeat(43)}` } }
          : mode === "private_key"
            ? { credentialReferenceId: "agent:cold-private" }
            : {})
      }));
      const enabled = firstRegistry.setAutoConnect({
        targetId: created.targetId,
        id: created.id,
        expectedRevision: created.revision,
        expectedAutoConnectRevision: created.autoConnectRevision,
        enabled: true
      });
      // First explicit connect pins the host key.
      const initial = await firstRegistry.connect(enabled.targetId, enabled.id, enabled.revision);
      expect(initial.ok).toBe(true);
      expect(initial.host.trust).toBeDefined();
      await firstRegistry.close();

      // Cold restart with matching host key reconnects using the same auth mode.
      const warmRestart = fixture.registry(options);
      await warmRestart.startAutoConnect();
      const reconnected = warmRestart.get(created.targetId, created.id);
      expect(reconnected.status.state).toBe("ready");
      expect(reconnected.trust).toEqual(initial.host.trust);
      expect(authenticated).toHaveBeenCalledTimes(2);
      const expectedAuthKind = mode === "node_key" ? "agent_key" : mode;
      expect(authenticated).toHaveBeenLastCalledWith(expectedAuthKind);
      await warmRestart.close();

      // Cold restart with a changed host key refuses before authentication and keeps the original pin.
      presentedKey = Buffer.from(`rogue-key:${mode}`);
      const changedRestart = fixture.registry(options);
      await changedRestart.startAutoConnect();
      const refused = changedRestart.get(created.targetId, created.id);
      expect(refused.status).toMatchObject({
        state: "failed",
        failure: { code: "host_key_changed", retryable: false }
      });
      expect(refused.trust).toEqual(initial.host.trust);
      expect(authenticated).toHaveBeenCalledTimes(2);
    }
  );

  it("waits for an in-flight startup connection while closing and closes a late handle", async () => {
    const fixture = createFixture();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lateClose = vi.fn(async () => undefined);
    const readPublic = vi.fn(async () => "public:startup-close");
    const connect = vi.fn(async (request: ResolvedAgentAuthConnectorRequest) => {
      expect(request.authentication.kind).toBe("agent_key");
      request.onAuthenticating();
      await gate;
      return { close: lateClose };
    });
    const registry = fixture.registry({
      nodeKeys: { readPublic },
      connector: {
        capabilities: {
          commandExecution: false,
          processStreaming: false,
          fileTransfer: false,
          tcpForwarding: false,
          interactiveTerminal: false
        },
        connect
      }
    });
    const created = registry.create(hostCreate({
      authenticationMode: "node_key",
      nodeKey: {
        id: "id_startup_close",
        expectedFingerprint: `SHA256:${"c".repeat(43)}`
      }
    }));
    registry.setAutoConnect({
      targetId: created.targetId,
      id: created.id,
      expectedRevision: created.revision,
      expectedAutoConnectRevision: created.autoConnectRevision,
      enabled: true
    });
    let startupSettled = false;
    const startup = registry.startAutoConnect().then(() => { startupSettled = true; });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());

    await registry.close();

    expect(startupSettled).toBe(true);
    expect(fixture.store.getRemoteHost("owner-a", created.targetId, created.id).status.state)
      .toBe("disconnected");
    expect(() => registry.list(created.targetId)).toThrow(StoreError);

    release();
    await vi.waitFor(() => expect(lateClose).toHaveBeenCalledOnce());
    await startup;
  });

  it("closes explicit and registry-wide connections and rejects use after shutdown", async () => {
    const fixture = createFixture();
    const closes: Array<ReturnType<typeof vi.fn>> = [];
    const connector = recordingConnector(async (request, call) => {
      request.onAuthenticating();
      await request.verifyHostKey({
        algorithm: "ssh-ed25519",
        key: Uint8Array.of(90 + call, 80 + call, 70 + call)
      });
      const close = vi.fn(async () => undefined);
      closes.push(close);
      return { close };
    });
    const registry = fixture.registry({
      credentials: { resolve: () => "shutdown-auth" },
      connector
    });
    const first = registry.create(hostCreate({ id: "first", credentialReferenceId: "agent:first" }));
    const second = registry.create(hostCreate({ id: "second", hostname: "another-host.example.test", credentialReferenceId: "agent:second" }));
    const connectedFirst = await registry.connect(first.targetId, first.id, first.revision);
    const connectedSecond = await registry.connect(second.targetId, second.id, second.revision);

    const disconnected = await registry.disconnect(
      connectedFirst.host.targetId,
      connectedFirst.host.id,
      connectedFirst.host.revision
    );
    expect(disconnected.status.state).toBe("disconnected");
    expect(closes[0]).toHaveBeenCalledOnce();
    expect(connectedSecond.host.status.state).toBe("ready");

    await registry.close();
    await registry.close();
    expect(closes[0]).toHaveBeenCalledOnce();
    expect(closes[1]).toHaveBeenCalledOnce();
    expect(fixture.store.getRemoteHost("owner-a", second.targetId, second.id).status.state)
      .toBe("disconnected");
    expect(() => registry.list("target-a")).toThrow(StoreError);
    await expect(registry.connect(second.targetId, second.id, connectedSecond.host.revision))
      .rejects.toBeInstanceOf(StoreError);
  });

  it.each(["replace", "close"] as const)("retires a fresh test while its ready connection is disconnecting (%s)", async action => {
    const fixture = createFixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const oldClose = vi.fn(() => gate);
    const newClose = vi.fn(async () => {});
    const connector = recordingConnector(async (request, index) => {
      request.onAuthenticating();
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(7, 8, 9) });
      return { close: index === 0 ? oldClose : newClose };
    });
    const resolveCredential = vi.fn(() => "test-key");
    const registry = fixture.registry({ credentials: { resolve: resolveCredential }, connector });
    const host = registry.create(hostCreate({ credentialReferenceId: "agent:original" }));
    const ready = await registry.connect(host.targetId, host.id, host.revision);
    expect(ready.ok).toBe(true);
    const fresh = registry.test(host.targetId, host.id, ready.host.revision);
    const rejected = expect(fresh).rejects.toThrow(StoreError);
    try {
      await vi.waitFor(() => expect(oldClose).toHaveBeenCalledOnce());
      const disconnected = registry.get(host.targetId, host.id);
      expect(disconnected.status.state).toBe("disconnected");
      if (action === "replace") {
        const updated = registry.update({ targetId: host.targetId, id: host.id, expectedRevision: disconnected.revision,
          user: "replacement", credentialReferenceId: "agent:replacement" });
        release();
        await rejected;
        expect(connector.callCount).toBe(1);
        expect(resolveCredential).toHaveBeenCalledOnce();
        await expect(registry.connect(host.targetId, host.id, updated.revision)).resolves.toMatchObject({ ok: true });
        expect(connector.safeCalls.at(-1)?.user).toBe("replacement");
        await registry.close();
        expect(newClose).toHaveBeenCalledOnce();
      } else {
        const closing = registry.close();
        expect(registry.close()).toBe(closing);
        await expect(registry.connect(host.targetId, host.id, disconnected.revision)).rejects.toThrow(StoreError);
        let closed = false;
        void closing.then(() => { closed = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(closed).toBe(false);
        release();
        await Promise.all([closing, rejected]);
        expect(connector.callCount).toBe(1);
        expect(resolveCredential).toHaveBeenCalledOnce();
        expect(newClose).not.toHaveBeenCalled();
        expect(fixture.store.getRemoteHost("owner-a", host.targetId, host.id).status.state).toBe("disconnected");
      }
    } finally { release(); }
  });
});

interface RecordingConnector extends ResolvedAgentAuthConnectorPort {
  readonly credentialViews: Uint8Array[];
  readonly safeCalls: Array<{
    readonly hostname: string;
    readonly port: number;
    readonly user: string;
  }>;
  readonly callCount: number;
}

function recordingConnector(
  behavior: (request: ResolvedAgentAuthConnectorRequest, call: number) => Promise<AgentAuthConnection>
): RecordingConnector {
  const credentialViews: Uint8Array[] = [];
  const safeCalls: RecordingConnector["safeCalls"] = [];
  return {
    capabilities: {
      commandExecution: false,
      processStreaming: false,
      fileTransfer: false,
      tcpForwarding: false,
      interactiveTerminal: false
    },
    credentialViews,
    safeCalls,
    get callCount() { return safeCalls.length; },
    async connect(request) {
      const call = safeCalls.length;
      if (request.authentication.kind !== "private_key") throw new Error("unexpected authentication mode");
      credentialViews.push(request.authentication.privateKey);
      safeCalls.push({ hostname: request.hostname, port: request.port, user: request.user });
      return behavior(request, call);
    }
  };
}

function hostCreate(overrides: Partial<RemoteHostCreate> = {}): RemoteHostCreate {
  return {
    targetId: "target-a",
    id: "host-a",
    hostname: "host.example.test",
    port: 22,
    user: "maker",
    source: "manual",
    ...overrides
  };
}

function hostInput(overrides: Partial<CreateRemoteHostInput> = {}): CreateRemoteHostInput {
  return {
    ownerId: "owner-a",
    ...hostCreate(),
    ...overrides
  };
}

function seedStatus(
  store: OperationalStore,
  id: string,
  status: "connecting" | "authenticating" | "ready",
  ownerId = "owner-a"
): RemoteHostRecord {
  let host = store.createRemoteHost(hostInput({ ownerId, id }));
  host = store.updateRemoteHostStatus({
    ownerId: host.ownerId,
    targetId: host.targetId,
    id: host.id,
    expectedRevision: host.revision,
    state: "connecting"
  });
  if (status === "connecting") return host;
  host = store.updateRemoteHostStatus({
    ownerId: host.ownerId,
    targetId: host.targetId,
    id: host.id,
    expectedRevision: host.revision,
    state: "authenticating"
  });
  if (status === "authenticating") return host;
  return store.updateRemoteHostStatus({
    ownerId: host.ownerId,
    targetId: host.targetId,
    id: host.id,
    expectedRevision: host.revision,
    state: "ready"
  });
}

function collapseAdjacent(values: readonly RemoteHostStatus[]): RemoteHostStatus[] {
  return values.filter((value, index) => index === 0 || value !== values[index - 1]);
}

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "bigint" ? entry.toString() : entry
  );
}

function expectDirectoryNotToContain(directory: string, value: string): void {
  const needle = Buffer.from(value);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    expect(readFileSync(path.join(directory, entry.name)).includes(needle)).toBe(false);
  }
}

interface Fixture {
  readonly directory: string;
  readonly store: OperationalStore;
  registry(options?: {
    readonly ownerId?: string;
    readonly credentials?: RemoteHostCredentialResolverPort;
    readonly nodeKeys?: RemoteHostNodeKeyResolverPort;
    readonly connector?: ResolvedAgentAuthConnectorPort;
    readonly pairedConnector?: RemoteHostRegistryOptions["pairedConnector"];
    readonly sshConfig?: SshConfigFilePort;
    readonly defaultSshUser?: string;
    readonly now?: () => number;
    readonly readHostWake?: RemoteHostRegistryOptions["readHostWake"];
  }): RemoteHostRegistry;
}

function createFixture(): Fixture {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-remote-host-registry-"));
  const filePath = path.join(directory, "operational.sqlite");
  let clock = 1_000;
  const now = () => ++clock;
  const store = new OperationalStore(filePath, { now });
  const registries: RemoteHostRegistry[] = [];
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  for (const id of ["target-a", "target-b"]) {
    store.upsertTarget({
      id,
      backendId: "pi",
      displayName: id,
      workspaceRoot: `D:/workspace/${id}`,
      managed: false,
      trusted: true
    });
  }
  cleanups.push(async () => {
    for (const registry of registries) await registry.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    store,
    registry(options = {}) {
      const registry = new RemoteHostRegistry({
        store,
        ownerId: options.ownerId ?? "owner-a",
        now: options.now ?? now,
        readHostWake: options.readHostWake,
        ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
        ...(options.nodeKeys === undefined ? {} : { nodeKeys: options.nodeKeys }),
        ...(options.connector === undefined ? {} : { connector: options.connector }),
        pairedConnector: options.pairedConnector,
        ...(options.sshConfig === undefined ? {} : { sshConfig: options.sshConfig }),
        ...(options.defaultSshUser === undefined ? {} : { defaultSshUser: options.defaultSshUser })
      });
      registries.push(registry);
      return registry;
    }
  };
}

function configHost(overrides: Partial<RemoteSshConfigHost> = {}): RemoteSshConfigHost {
  return {
    ownerId: "owner-a",
    targetId: "target-a",
    id: "imported",
    hostname: "imported.example.test",
    port: 22,
    user: "maker",
    source: "ssh_config",
    ...overrides
  };
}

function configPort(
  hosts: readonly RemoteSshConfigHost[],
  importHosts = vi.fn(async () => hosts)
): SshConfigFilePort & { readonly importHosts: typeof importHosts } {
  return {
    read: vi.fn(async () => { throw new RemoteSshError("CONFIG_IO", "unused", false); }),
    importHosts,
    upsert: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined)
  };
}
