import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import {
  AgentAuthConnectorFailure,
  RemoteSshError,
  parseSshConfig,
  sshHostKeyFingerprint,
  type RemoteProcessHandle,
  type RemoteProcessTransportPort,
  type SshConfigFilePort
} from "@joko/remote-ssh";
import { OperationalStore, type RemoteHostRecord } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { toProtoRevision } from "./proto-mapper.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import {
  createRemoteCodexRuntimeSetupProvider,
  RemoteBackendRuntimeSetupManager,
  type RemoteBackendRuntimeInstallEvent,
  type RemoteBackendRuntimeSnapshot
} from "./remote-backend-runtime-setup.js";
import { REMOTE_CODEX_EXPECTED_VERSION_OUTPUT } from "./remote-codex-installation.js";
import { createRemoteHostConnectService } from "./remote-host-connect-service.js";
import {
  RemoteHostRegistry,
  type ResolvedAgentAuthConnectorPort
} from "./remote-host-registry.js";

const EPHEMERAL_SECRET = "EPHEMERAL_REMOTE_HOST_SECRET";
const PRIVATE_CONNECTOR_TEXT = "PRIVATE_CONNECTOR_TEXT_MUST_NOT_ESCAPE";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("RemoteHostService", () => {
  it("browses only a current trusted SSH Host and fences credentials, revisions, and delayed reads", async () => {
    let finishList: ((entries: readonly { name: string; kind: "directory" }[]) => void) | undefined;
    const files = {
      realpath: vi.fn(async (path: string) => path === "." ? "/home/maker" : path),
      stat: vi.fn(async () => ({ kind: "directory" as const, size: 0, modifiedAt: 0, mode: 0o755 })),
      list: vi.fn(() => new Promise<readonly { name: string; kind: "directory" }[]>(resolve => { finishList = resolve; })),
      read: async () => new Uint8Array(), write: async () => undefined,
      mkdir: async () => undefined, rename: async () => undefined, remove: async () => undefined
    };
    const capabilities = { commandExecution: false, processStreaming: false, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false };
    const connect = vi.fn(async (request: Parameters<ResolvedAgentAuthConnectorPort["connect"]>[0]) => {
      request.onAuthenticating();
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
      return { capabilities, files, close: async () => undefined };
    });
    const fixture = createFixture({ connector: { capabilities, connect } });
    let authorized = true;
    const service = createRemoteHostConnectService(fixture.registry, () => {
      if (!authorized) throw new ConnectError("Connection revoked", Code.Unauthenticated);
      return { connectionId: "connection-a" };
    });
    const host = fixture.registry.create({ targetId: "target-a", id: "build-box", hostname: "host.test", user: "maker", source: "manual" });
    const ready = await fixture.registry.connect("target-a", "build-box", host.revision);
    expect(ready.ok).toBe(true);
    const request = (path: string, hostRevision = fixture.registry.get("target-a", "build-box").revision) => create(contract.ListRemoteHostDirectoriesRequestSchema, {
      targetId: "target-a", hostId: "build-box", path,
      expectedTargetRevision: toProtoRevision(fixture.registry.targetRevision("target-a")),
      expectedHostRevision: toProtoRevision(hostRevision)
    });
    await expect(service.listRemoteHostDirectories(request("relative"), context())).rejects.toSatisfy(connectCode(Code.InvalidArgument));
    await expect(service.listRemoteHostDirectories(request("", host.revision), context())).rejects.toSatisfy(connectCode(Code.Aborted));
    expect(files.realpath).not.toHaveBeenCalled();
    const pending = service.listRemoteHostDirectories(request(""), context());
    await vi.waitFor(() => expect(finishList).toBeTypeOf("function"));
    authorized = false;
    finishList!([{ name: "project", kind: "directory" }]);
    await expect(pending).rejects.toSatisfy(connectCode(Code.Unauthenticated));
    authorized = true;
    const current = service.listRemoteHostDirectories(request("/home/maker"), context());
    await vi.waitFor(() => expect(files.list).toHaveBeenCalledTimes(2));
    finishList!([{ name: "project", kind: "directory" }]);
    await expect(current).resolves.toMatchObject({
      targetId: "target-a", hostId: "build-box", path: "/home/maker", parentPath: "/home",
      directories: [{ name: "project", path: "/home/maker/project" }]
    });
    const delayed = service.listRemoteHostDirectories(request(""), context());
    await vi.waitFor(() => expect(files.list).toHaveBeenCalledTimes(3));
    await fixture.registry.disconnect("target-a", "build-box", fixture.registry.get("target-a", "build-box").revision);
    finishList!([]);
    await expect(delayed).rejects.toSatisfy(connectCode(Code.Aborted));
    expect(connect).toHaveBeenCalledOnce();
  });

  it("inspects an SSH project path without treating inaccessible entries as missing or accepting a stale Host", async () => {
    let releaseList: ((entries: readonly { name: string; kind: "directory" }[]) => void) | undefined;
    let delayList = false;
    const files = {
      realpath: vi.fn(async (path: string) => path === "." ? "/srv" : path),
      stat: vi.fn(async (path: string) => ({ kind: path === "/srv/file" ? "file" as const : "directory" as const, size: 0, modifiedAt: 0, mode: 0o755 })),
      list: vi.fn(async (path: string) => {
        if (delayList && path === "/srv") return await new Promise<readonly { name: string; kind: "directory" }[]>((resolve) => { releaseList = resolve; });
        return path === "/" ? [{ name: "srv", kind: "directory" as const }]
          : path === "/srv" ? [{ name: "existing", kind: "directory" as const }, { name: "file", kind: "file" as const }]
            : [];
      }),
      read: async () => new Uint8Array(), write: async () => undefined,
      mkdir: async () => undefined, rename: async () => undefined, remove: async () => undefined
    };
    const capabilities = { commandExecution: false, processStreaming: false, fileTransfer: true,
      tcpForwarding: false, interactiveTerminal: false };
    const fixture = createFixture({ connector: { capabilities,
      connect: async (request) => {
        request.onAuthenticating();
        await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 2, 3) });
        return { capabilities, files, close: async () => undefined };
      }
    } });
    const service = createRemoteHostConnectService(fixture.registry, () => ({ connectionId: "connection-a" }));
    const host = fixture.registry.create({ targetId: "target-a", id: "build-box", hostname: "host.test", user: "maker", source: "manual" });
    await fixture.registry.connect("target-a", "build-box", host.revision);
    const request = (path: string, revision = fixture.registry.get("target-a", "build-box").revision) => create(contract.InspectRemoteHostDirectoryRequestSchema, {
      targetId: "target-a", hostId: "build-box", path,
      expectedTargetRevision: toProtoRevision(fixture.registry.targetRevision("target-a")),
      expectedHostRevision: toProtoRevision(revision)
    });
    await expect(service.inspectRemoteHostDirectory(request("~/existing"), context())).resolves.toMatchObject({
      targetId: "target-a", hostId: "build-box", exists: true, path: "/srv/existing", kind: contract.RemoteHostDirectoryKind.DIRECTORY
    });
    await expect(service.inspectRemoteHostDirectory(request("/srv/new"), context())).resolves.toMatchObject({
      exists: false, path: "/srv/new", kind: contract.RemoteHostDirectoryKind.MISSING
    });
    await expect(service.inspectRemoteHostDirectory(request("~/file"), context())).resolves.toMatchObject({
      exists: false, path: "/srv/file", kind: contract.RemoteHostDirectoryKind.FILE
    });
    await expect(service.inspectRemoteHostDirectory(request("/srv/new", host.revision), context())).rejects.toSatisfy(connectCode(Code.Aborted));
    delayList = true;
    const delayed = service.inspectRemoteHostDirectory(request("/srv/new"), context());
    await vi.waitFor(() => expect(releaseList).toBeTypeOf("function"));
    await fixture.registry.disconnect("target-a", "build-box", fixture.registry.get("target-a", "build-box").revision);
    releaseList!([]);
    await expect(delayed).rejects.toSatisfy(connectCode(Code.Aborted));
  });

  it("authenticates an owner-private, target-scoped CRUD catalog and paginates canonical projections", async () => {
    const fixture = createFixture();
    const authenticate = vi.fn(() => ({ connectionId: "connection-a" }));
    const service = createRemoteHostConnectService(fixture.registry, authenticate, undefined, fixture.now);
    const callContext = context();

    const first = await service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "request-alpha",
      targetId: "target-a",
      hostId: "alpha",
      hostname: "alpha.example.test",
      user: "maker",
      authenticationMode: contract.RemoteHostAuthenticationMode.PRIVATE_KEY,
      credentialReferenceId: "agent:alpha"
    }), callContext);
    await service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "request-beta",
      targetId: "target-a",
      hostId: "beta",
      hostname: "beta.example.test",
      port: 2202,
      user: "builder",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT
    }), callContext);
    await service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "request-other-target",
      targetId: "target-b",
      hostId: "alpha",
      hostname: "other-target.example.test",
      user: "other",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT
    }), callContext);
    fixture.store.createRemoteHost({
      ownerId: "owner-b",
      targetId: "target-a",
      id: "alpha",
      hostname: "other-owner.example.test",
      user: "other",
      source: "manual"
    });

    expect(first.host).toMatchObject({
      targetId: "target-a",
      hostId: "alpha",
      hostname: "alpha.example.test",
      port: 22,
      credentialReferenceId: "agent:alpha",
      source: contract.RemoteHostSource.MANUAL,
      status: { state: contract.RemoteHostStatus.DISCONNECTED },
      autoConnect: false,
      autoConnectRevision: { value: 1n }
    });
    const firstPage = await service.listRemoteHosts(create(contract.ListRemoteHostsRequestSchema, {
      targetId: "target-a",
      page: create(contract.PageRequestSchema, { pageSize: 1 })
    }), callContext);
    expect((firstPage.hosts ?? []).map((host) => host.hostId)).toEqual(["alpha"]);
    expect(firstPage.page).toMatchObject({ totalSize: 2n });
    expect(firstPage.page?.nextPageToken).not.toBe("");
    const secondPage = await service.listRemoteHosts(create(contract.ListRemoteHostsRequestSchema, {
      targetId: "target-a",
      page: create(contract.PageRequestSchema, {
        pageSize: 1,
        pageToken: firstPage.page?.nextPageToken
      })
    }), callContext);
    expect((secondPage.hosts ?? []).map((host) => host.hostId)).toEqual(["beta"]);
    expect(secondPage.page?.nextPageToken).toBe("");

    const authoritative = await service.getRemoteHost(create(contract.GetRemoteHostRequestSchema, {
      targetId: "target-a",
      hostId: "alpha"
    }), callContext);
    expect(authoritative.host?.hostname).toBe("alpha.example.test");
    const projection = safeJson(authoritative);
    expect(projection).not.toContain("owner-a");
    expect(projection).not.toContain("owner-b");
    expect(projection).not.toContain(EPHEMERAL_SECRET);

    const updated = await service.updateRemoteHost(create(contract.UpdateRemoteHostRequestSchema, {
      targetId: "target-a",
      hostId: "alpha",
      hostname: "alpha.example.test",
      port: 2222,
      user: "deployer",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT,
      expectedRevision: first.host?.revision
    }), callContext);
    expect(updated.host).toMatchObject({ user: "deployer", port: 2222 });
    expect(updated.host?.credentialReferenceId).toBeUndefined();

    const deleted = await service.deleteRemoteHost(create(contract.DeleteRemoteHostRequestSchema, {
      targetId: "target-a",
      hostId: "alpha",
      expectedRevision: updated.host?.revision
    }), callContext);
    expect(deleted.host?.hostId).toBe("alpha");
    await expect(service.getRemoteHost(create(contract.GetRemoteHostRequestSchema, {
      targetId: "target-a",
      hostId: "alpha"
    }), callContext)).rejects.toSatisfy(connectCode(Code.NotFound));
    expect(authenticate.mock.calls.length).toBeGreaterThanOrEqual(9);
  });

  it("requires explicit auto-connect state and both exact revisions without advancing the Host revision", async () => {
    const fixture = createFixture();
    const service = createRemoteHostConnectService(
      fixture.registry,
      () => ({ connectionId: "connection-auto-connect" }),
      undefined,
      fixture.now
    );
    const created = await service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "request-auto-connect",
      targetId: "target-a",
      hostId: "build-box",
      hostname: "build.example.test",
      user: "maker",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT
    }), context());
    expect(created.host).toMatchObject({
      autoConnect: false,
      autoConnectRevision: { value: 1n }
    });

    const baseRequest = {
      targetId: "target-a",
      hostId: "build-box",
      expectedHostRevision: created.host?.revision,
      expectedAutoConnectRevision: created.host?.autoConnectRevision
    };
    await expect(service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      ...baseRequest
    }), context())).rejects.toSatisfy(connectCode(Code.InvalidArgument));
    await expect(service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      targetId: "target-a",
      hostId: "build-box",
      expectedAutoConnectRevision: created.host?.autoConnectRevision,
      enabled: true
    }), context())).rejects.toSatisfy(connectCode(Code.InvalidArgument));
    await expect(service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      targetId: "target-a",
      hostId: "build-box",
      expectedHostRevision: created.host?.revision,
      enabled: true
    }), context())).rejects.toSatisfy(connectCode(Code.InvalidArgument));

    const enabled = await service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      ...baseRequest,
      enabled: true
    }), context());
    expect(enabled.host).toEqual({
      ...created.host,
      autoConnect: true,
      autoConnectRevision: toProtoRevision(2n)
    });

    await expect(service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      ...baseRequest,
      expectedHostRevision: toProtoRevision((created.host?.revision?.value ?? 0n) + 1n),
      expectedAutoConnectRevision: enabled.host?.autoConnectRevision,
      enabled: false
    }), context())).rejects.toSatisfy(connectCode(Code.Aborted));
    await expect(service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      ...baseRequest,
      enabled: false
    }), context())).rejects.toSatisfy(connectCode(Code.Aborted));

    const disabled = await service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      ...baseRequest,
      expectedAutoConnectRevision: enabled.host?.autoConnectRevision,
      enabled: false
    }), context());
    expect(disabled.host).toEqual({
      ...created.host,
      autoConnect: false,
      autoConnectRevision: toProtoRevision(3n)
    });
  });

  it("fences revision before credential resolution and returns only bounded connection failures", async () => {
    const credentialViews: Uint8Array[] = [];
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
        if (request.authentication.kind !== "private_key") throw new Error("unexpected authentication mode");
        credentialViews.push(request.authentication.privateKey);
        request.onAuthenticating();
        if (calls++ > 0) {
          const failure = new AgentAuthConnectorFailure("AUTHENTICATION_FAILED");
          failure.message = PRIVATE_CONNECTOR_TEXT;
          throw failure;
        }
        await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 3, 5, 7) });
        return { close: async () => undefined };
      }
    };
    const resolve = vi.fn(() => EPHEMERAL_SECRET);
    const fixture = createFixture({ connector, resolve });
    const service = createRemoteHostConnectService(
      fixture.registry,
      () => ({ connectionId: "connection-a" }),
      undefined,
      fixture.now
    );
    const created = await service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "request-connect",
      targetId: "target-a",
      hostId: "connectable",
      hostname: "connectable.example.test",
      user: "maker",
      authenticationMode: contract.RemoteHostAuthenticationMode.PRIVATE_KEY,
      credentialReferenceId: "agent:connectable"
    }), context());
    const current = fixture.registry.update({
      targetId: "target-a",
      id: "connectable",
      expectedRevision: created.host?.revision?.value ?? 0n,
      user: "deployer"
    });

    await expect(service.testRemoteHostConnection(create(contract.TestRemoteHostConnectionRequestSchema, {
      targetId: "target-a",
      hostId: "connectable",
      expectedRevision: created.host?.revision
    }), context())).rejects.toSatisfy(connectCode(Code.Aborted));
    expect(resolve).not.toHaveBeenCalled();

    const succeeded = await service.testRemoteHostConnection(create(contract.TestRemoteHostConnectionRequestSchema, {
      targetId: "target-a",
      hostId: "connectable",
      expectedRevision: toProtoRevision(current.revision)
    }), context());
    expect(succeeded.result).toMatchObject({
      outcome: contract.RemoteHostConnectionTestOutcome.SUCCEEDED,
      host: {
        status: { state: contract.RemoteHostStatus.READY },
        trust: { algorithm: "ssh-ed25519", sha256Fingerprint: expect.stringMatching(/^SHA256:/u) }
      }
    });
    expect(safeJson(succeeded)).not.toContain(EPHEMERAL_SECRET);

    const failed = await service.testRemoteHostConnection(create(contract.TestRemoteHostConnectionRequestSchema, {
      targetId: "target-a",
      hostId: "connectable",
      expectedRevision: succeeded.result?.host?.revision
    }), context());
    expect(failed.result).toMatchObject({
      outcome: contract.RemoteHostConnectionTestOutcome.FAILED,
      host: {
        status: {
          state: contract.RemoteHostStatus.FAILED,
          failure: {
            code: contract.RemoteHostFailureCode.AUTHENTICATION_FAILED,
            retryable: false
          }
        }
      }
    });
    expect(safeJson(failed)).not.toContain(EPHEMERAL_SECRET);
    expect(safeJson(failed)).not.toContain(PRIVATE_CONNECTOR_TEXT);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(credentialViews).toHaveLength(2);
    expect(credentialViews.every((value) => [...value].every((byte) => byte === 0))).toBe(true);
  });

  it("replaces a trusted key only with the original Owner's exact rejected handshake observation", async () => {
    const oldKey = Uint8Array.of(1), newKey = Uint8Array.of(2), laterKey = Uint8Array.of(3);
    const algorithm = "ssh-ed25519";
    let presented = oldKey;
    const authenticateSsh = vi.fn();
    const capabilities = { commandExecution: false, processStreaming: false, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false };
    const fixture = createFixture({ connector: { capabilities, async connect(request) {
      await request.verifyHostKey({ algorithm, key: presented });
      authenticateSsh();
      request.onAuthenticating();
      return { close: async () => undefined };
    } } });
    const host = fixture.registry.create({ targetId: "target-a", id: "build-box", hostname: "build.example.test", user: "maker", source: "manual" });
    const ready = await fixture.registry.connect(host.targetId, host.id, host.revision);
    expect(ready.ok).toBe(true);
    const { service, original, observer } = pairedOwners(fixture);
    const input = { targetId: host.targetId, hostId: host.id };
    presented = newKey;
    const testRequest = create(contract.TestRemoteHostConnectionRequestSchema, {
      ...input, expectedRevision: toProtoRevision(ready.host.revision)
    });
    const failed = create(contract.TestRemoteHostConnectionResponseSchema, await service.testRemoteHostConnection(testRequest, original));
    const revision = failed.result?.host?.revision;
    const observed = failed.result?.observedHostKey;
    expect(observed).toMatchObject({ algorithm, sha256Fingerprint: sshHostKeyFingerprint(newKey) });
    const confirm = (replacement?: contract.RemoteHostKeyIdentity, caller = original) => service.clearRemoteHostTrust(
      create(contract.ClearRemoteHostTrustRequestSchema, { ...input, expectedRevision: revision, replacement }), caller);
    await expect(confirm()).rejects.toSatisfy(connectCode(Code.FailedPrecondition));
    await expect(confirm(observed, observer)).rejects.toSatisfy(connectCode(Code.FailedPrecondition));
    await expect(confirm(create(contract.RemoteHostKeyIdentitySchema, { algorithm, sha256Fingerprint: sshHostKeyFingerprint(laterKey) })))
      .rejects.toSatisfy(connectCode(Code.FailedPrecondition));
    expect(fixture.registry.get(host.targetId, host.id).trust).toEqual(ready.host.trust);
    expect(authenticateSsh).toHaveBeenCalledOnce();

    presented = laterKey;
    const replaced = create(contract.ClearRemoteHostTrustResponseSchema, await confirm(observed));
    expect(replaced.host?.trust?.sha256Fingerprint).toBe(sshHostKeyFingerprint(newKey));
    const refused = await fixture.registry.connect(host.targetId, host.id, replaced.host!.revision!.value);
    expect(refused.failure?.code).toBe("host_key_changed");
    expect(refused.host.trust?.fingerprint).toBe(sshHostKeyFingerprint(newKey));
    expect(authenticateSsh).toHaveBeenCalledOnce();
    presented = newKey;
    expect((await fixture.registry.connect(host.targetId, host.id, refused.host.revision)).ok).toBe(true);
    expect(authenticateSsh).toHaveBeenCalledTimes(2);
  });

  it.each(["handshake", "verification"] as const)("prevents a revoked Owner from pinning the first SSH key during %s", async (stage) => {
    let release!: () => void;
    const delayedKey = new Promise<void>((resolve) => { release = resolve; });
    let attempts = 0;
    const connect = vi.fn<ResolvedAgentAuthConnectorPort["connect"]>(async (request) => {
      const original = ++attempts === 1;
      if (original && stage === "handshake") await delayedKey;
      const verification = request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(1, 3, 5, 7) });
      if (original && stage === "verification") owners.manager.revokeDevice(owners.originalDeviceId);
      await verification;
      request.onAuthenticating();
      return { close: async () => undefined };
    });
    const capabilities = { commandExecution: false, processStreaming: false, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false };
    const fixture = createFixture({ connector: { capabilities, connect }, resolve: () => EPHEMERAL_SECRET });
    const owners = pairedOwners(fixture);
    const host = fixture.registry.create({ targetId: "target-a", id: "first-key", hostname: "first.example.test",
      user: "maker", source: "manual", credentialReferenceId: "agent:first-key" });
    const { service, original, observer } = owners;
    const fields = { targetId: host.targetId, hostId: host.id, expectedRevision: toProtoRevision(host.revision) };
    const pending = stage === "handshake"
      ? service.testRemoteHostConnection(create(contract.TestRemoteHostConnectionRequestSchema, fields), original)
      : service.connectRemoteHost(create(contract.ConnectRemoteHostRequestSchema, fields), original);
    const denied = expect(pending).rejects.toSatisfy(connectCode(Code.Unauthenticated));
    if (stage === "handshake") {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
      owners.manager.revokeDevice(owners.originalDeviceId);
      release();
    }
    await denied;
    expect(original.signal.aborted).toBe(false);
    const after = fixture.registry.get(host.targetId, host.id);
    expect(after.trust).toBeUndefined();
    expect(after.status.state).not.toBe("ready");

    const retried = await service.testRemoteHostConnection(create(contract.TestRemoteHostConnectionRequestSchema, {
      ...fields, expectedRevision: toProtoRevision(after.revision)
    }), observer);
    expect(retried.result?.host).toMatchObject({ trust: { algorithm: "ssh-ed25519" },
      status: { state: contract.RemoteHostStatus.READY } });
  });

  it("keeps an in-flight SSH config import from creating entries for a revoked Owner", async () => {
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { release = resolve; });
    const document = parseSshConfig("Host new-project\n  HostName new.example.test\n");
    const importHosts = vi.fn<SshConfigFilePort["importHosts"]>(async (options) => {
      await reading;
      return document.concreteHosts(options);
    });
    const fixture = createFixture({ sshConfig: { importHosts, read: async () => document, upsert: vi.fn(), remove: vi.fn() } });
    const owners = pairedOwners(fixture);
    const refresh = (requestId: string, caller: HandlerContext) => owners.service.refreshRemoteHostCatalog(
      create(contract.RefreshRemoteHostCatalogRequestSchema, { requestId, targetId: "target-a" }), caller);
    const pending = refresh("original-refresh", owners.original);
    const denied = expect(pending).rejects.toSatisfy(connectCode(Code.Unauthenticated));
    await vi.waitFor(() => expect(importHosts).toHaveBeenCalledOnce());
    owners.manager.revokeDevice(owners.originalDeviceId);
    release();
    await denied;
    expect(owners.original.signal.aborted).toBe(false);
    expect(fixture.registry.list("target-a")).toEqual([]);
    await expect(refresh("new-refresh", owners.observer)).resolves.toMatchObject({ hosts: [{ hostId: "new-project" }] });
  });

  it.each(["probe", "launch"] as const)("keeps a revoked installer from dispatching its script during %s", async (stage) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = vi.fn();
    const installBytes = vi.fn();
    const kill = vi.fn(() => true);
    const probeOutput = Buffer.from(["/srv/project", "/home/test/.joko/runtime/v1/codex-home",
      "/home/test/.joko/runtime/v1/codex-home/packages/standalone/current/bin/codex", "codex-cli 9.9.9", "not_installed", ""].join("\0"));
    const open = vi.fn<RemoteProcessTransportPort["open"]>(async (request) => {
      const probe = request.args[0] === "-c";
      if (!probe && stage === "launch") { waiting(); await gate; }
      const handle = Object.assign(new EventEmitter(), {
        pid: 42, exitCode: null as number | null, signalCode: null,
        stdout: new PassThrough(), stderr: new PassThrough(), kill
      });
      const stdin = new Writable({
        write(chunk, _encoding, callback) { if (!probe) installBytes(chunk); callback(); },
        final(callback) {
          const finish = () => {
            handle.stdout.end(probe ? probeOutput : undefined);
            handle.stderr.end();
            handle.exitCode = 0;
            handle.emit("exit", 0, null);
          };
          if (probe && stage === "probe") { waiting(); void gate.then(finish); }
          else queueMicrotask(finish);
          callback();
        }
      });
      return Object.assign(handle, { stdin }) satisfies RemoteProcessHandle;
    });
    const capabilities = { commandExecution: false, processStreaming: true, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false };
    const fixture = createFixture({ connector: { capabilities, async connect(request) {
      await request.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(2, 4, 6, 8) });
      request.onAuthenticating();
      return { capabilities, processes: { open }, close: async () => undefined };
    } }, resolve: () => EPHEMERAL_SECRET });
    const host = fixture.registry.create({ targetId: "target-a", id: "runtime-box", hostname: "runtime.example.test",
      user: "maker", source: "manual", credentialReferenceId: "agent:runtime" });
    const connected = await fixture.registry.connect(host.targetId, host.id, host.revision);
    expect(connected.ok).toBe(true);
    const runtime = new RemoteBackendRuntimeSetupManager({ store: fixture.store, registry: fixture.registry,
      providers: [createRemoteCodexRuntimeSetupProvider("pi")], now: fixture.now });
    cleanups.push(() => runtime.close());
    const owners = pairedOwners(fixture, runtime);
    const request = create(contract.InstallRemoteBackendRuntimeRequestSchema, {
      requestId: "original-install", targetId: host.targetId, hostId: host.id,
      expectedTargetRevision: toProtoRevision(fixture.registry.targetRevision(host.targetId)),
      expectedHostRevision: toProtoRevision(connected.host.revision), reinstall: false
    });
    const original = owners.service.installRemoteBackendRuntime(request, owners.original)[Symbol.asyncIterator]();
    await expect(original.next()).resolves.toMatchObject({ done: false });
    const observed = (async () => {
      const events: contract.InstallRemoteBackendRuntimeResponse[] = [];
      for await (const event of owners.service.installRemoteBackendRuntime(request, owners.observer)) {
        events.push(create(contract.InstallRemoteBackendRuntimeResponseSchema, event));
      }
      return events;
    })();
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
    const denied = expect(original.next()).rejects.toSatisfy(connectCode(Code.Unauthenticated));
    owners.manager.revokeDevice(owners.originalDeviceId);
    release();
    await denied;
    const events = await observed;
    expect(events.at(-1)?.runtime).toMatchObject({ state: contract.RemoteBackendRuntimeState.FAILED,
      failure: { code: contract.RemoteBackendRuntimeFailureCode.AUTHORITY_CHANGED } });
    expect(open.mock.calls.map(([input]) => input.args[0])).toEqual(stage === "probe" ? ["-c"] : ["-c", "-s"]);
    expect(installBytes).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledTimes(stage === "probe" ? 0 : 1);
  });

  it("admits only one installer through two verified aliases of the same SSH account", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let installed = false;
    const installing = vi.fn();
    const commands: Array<{ hostname: string; mode: string }> = [];
    const capabilities = { commandExecution: false, processStreaming: true, fileTransfer: false,
      tcpForwarding: false, interactiveTerminal: false };
    const fixture = createFixture({ connector: { capabilities, async connect(connection) {
      await connection.verifyHostKey({ algorithm: "ssh-ed25519", key: Uint8Array.of(2, 4, 6, 8) });
      connection.onAuthenticating();
      const processes: RemoteProcessTransportPort = { async open(request) {
        const probe = request.args[0] === "-c";
        commands.push({ hostname: connection.hostname, mode: request.args[0]! });
        const handle = Object.assign(new EventEmitter(), {
          pid: 42, exitCode: null as number | null, signalCode: null,
          stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true
        });
        const stdin = new Writable({
          write(_chunk, _encoding, callback) { callback(); },
          final(callback) {
            const finish = () => {
              if (probe) handle.stdout.write(Buffer.from(["/srv/project", "/home/test/.joko/runtime/v1/codex-home",
                "/home/test/.joko/runtime/v1/codex-home/packages/standalone/current/bin/codex",
                installed ? REMOTE_CODEX_EXPECTED_VERSION_OUTPUT : "", installed ? "ready" : "not_installed", ""].join("\0")));
              else { installed = true; handle.stdout.write("JOKO_PHASE validating\nJOKO_PHASE complete\n"); }
              handle.stdout.end();
              handle.stderr.end();
              handle.exitCode = 0; handle.emit("exit", 0, null);
            };
            if (probe) queueMicrotask(finish);
            else { installing(); void gate.then(finish); }
            callback();
          }
        });
        return Object.assign(handle, { stdin }) satisfies RemoteProcessHandle;
      } };
      return { capabilities, processes, close: async () => undefined };
    } } });
    const hosts: RemoteHostRecord[] = [];
    for (const [id, hostname] of [["first-alias", "first.example.test"], ["second-alias", "second.example.test"]] as const) {
      const host = fixture.registry.create({ targetId: "target-a", id, hostname, user: "maker", source: "manual" });
      const connected = await fixture.registry.connect(host.targetId, host.id, host.revision);
      expect(connected.ok).toBe(true); hosts.push(connected.host);
    }
    expect(hosts[0]!.trust).toMatchObject({ fingerprint: hosts[1]!.trust!.fingerprint });
    const runtime = new RemoteBackendRuntimeSetupManager({ store: fixture.store, registry: fixture.registry,
      providers: [createRemoteCodexRuntimeSetupProvider("pi")], now: fixture.now });
    cleanups.push(() => runtime.close());
    const owners = pairedOwners(fixture, runtime);
    const requests = hosts.map(host => ({ targetId: host.targetId, hostId: host.id,
      expectedTargetRevision: toProtoRevision(fixture.registry.targetRevision(host.targetId)),
      expectedHostRevision: toProtoRevision(host.revision) }));
    const originalRequest = create(contract.InstallRemoteBackendRuntimeRequestSchema, { ...requests[0]!, requestId: "alias-install-a" });
    const consume = async () => {
      const events: contract.InstallRemoteBackendRuntimeResponse[] = [];
      for await (const event of owners.service.installRemoteBackendRuntime(originalRequest, owners.original)) {
        events.push(create(contract.InstallRemoteBackendRuntimeResponseSchema, event));
      }
      return events;
    };
    let original: ReturnType<typeof consume> | undefined;
    try {
      for (const request of requests) {
        expect((await owners.service.probeRemoteBackendRuntime(create(contract.ProbeRemoteBackendRuntimeRequestSchema, request), owners.original)).runtime)
          .toMatchObject({ hostId: request.hostId, state: contract.RemoteBackendRuntimeState.NOT_INSTALLED });
      }
      original = consume();
      await vi.waitFor(() => expect(installing).toHaveBeenCalledOnce());
      const beforeAlias = [...commands];
      const other = owners.service.installRemoteBackendRuntime(create(contract.InstallRemoteBackendRuntimeRequestSchema, {
        ...requests[1]!, requestId: "alias-install-b"
      }), owners.observer)[Symbol.asyncIterator]();
      await expect(other.next()).rejects.toSatisfy(connectCode(Code.FailedPrecondition));
      await expect(owners.service.probeRemoteBackendRuntime(create(contract.ProbeRemoteBackendRuntimeRequestSchema, requests[1]!), owners.observer))
        .rejects.toSatisfy(connectCode(Code.FailedPrecondition));
      await expect(owners.service.uninstallRemoteBackendRuntime(create(contract.UninstallRemoteBackendRuntimeRequestSchema, {
        ...requests[1]!, requestId: "alias-uninstall"
      }), owners.observer)).rejects.toSatisfy(connectCode(Code.FailedPrecondition));
      expect(commands).toEqual(beforeAlias);
      expect(commands.filter(command => command.mode === "-s")).toEqual([{ hostname: "first.example.test", mode: "-s" }]);
      release();
      const completed = await original;
      expect(completed.at(-1)?.runtime).toMatchObject({ hostId: hosts[0]!.id, state: contract.RemoteBackendRuntimeState.READY });
      const beforeReplay = [...commands];
      expect(await consume()).toEqual(completed);
      expect(commands).toEqual(beforeReplay);
      expect((await owners.service.probeRemoteBackendRuntime(create(contract.ProbeRemoteBackendRuntimeRequestSchema, requests[1]!), owners.observer)).runtime)
        .toMatchObject({ hostId: hosts[1]!.id, state: contract.RemoteBackendRuntimeState.READY });
      expect(commands.at(-1)).toEqual({ hostname: "second.example.test", mode: "-c" });
      expect(installing).toHaveBeenCalledOnce();
    } finally { release(); await original?.catch(() => undefined); }
  });

  it("streams an initial snapshot and ordered target-local changes until authorization is revoked", async () => {
    const fixture = createFixture();
    let revoke = (): void => undefined;
    const service = createRemoteHostConnectService(
      fixture.registry,
      () => ({ connectionId: "connection-watch" }),
      (_connectionId, listener) => {
        revoke = listener;
        return () => { revoke = (): void => undefined; };
      },
      fixture.now
    );
    const controller = new AbortController();
    const stream = service.watchRemoteHosts(create(contract.WatchRemoteHostsRequestSchema, {
      targetId: "target-a"
    }), context(controller.signal));
    const iterator = stream[Symbol.asyncIterator]();
    const initial = await iterator.next();
    expect(initial.value).toMatchObject({
      sequence: 1n,
      update: { case: "snapshot", value: { hosts: [] } }
    });

    fixture.registry.create({
      targetId: "target-b",
      id: "ignored",
      hostname: "ignored.example.test",
      user: "maker",
      source: "manual"
    });
    const observed = fixture.registry.create({
      targetId: "target-a",
      id: "observed",
      hostname: "observed.example.test",
      user: "maker",
      source: "manual"
    });
    const changed = await iterator.next();
    expect(changed.value).toMatchObject({
      sequence: 2n,
      update: {
        case: "change",
        value: {
          kind: contract.RemoteHostChangeKind.UPSERTED,
          host: { targetId: "target-a", hostId: "observed" }
        }
      }
    });
    await service.setRemoteHostAutoConnect(create(contract.SetRemoteHostAutoConnectRequestSchema, {
      targetId: "target-a",
      hostId: "observed",
      expectedHostRevision: toProtoRevision(observed.revision),
      expectedAutoConnectRevision: toProtoRevision(observed.autoConnectRevision),
      enabled: true
    }), context());
    const preferenceChanged = await iterator.next();
    expect(preferenceChanged.value).toMatchObject({
      sequence: 3n,
      update: {
        case: "change",
        value: {
          kind: contract.RemoteHostChangeKind.UPSERTED,
          host: {
            targetId: "target-a",
            hostId: "observed",
            revision: { value: observed.revision },
            autoConnect: true,
            autoConnectRevision: { value: observed.autoConnectRevision + 1n }
          }
        }
      }
    });
    revoke();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("projects remote runtime setup capability and preserves exact Target and Host revisions across its stream", async () => {
    const fixture = createFixture();
    const hostRecord = fixture.registry.create({
      targetId: "target-a",
      id: "build-box",
      hostname: "build.example.test",
      user: "maker",
      source: "manual"
    });
    const targetRevision = fixture.store.getTarget("target-a").revision;
    const notInstalled = runtimeSnapshot(targetRevision, hostRecord.revision, "not_installed");
    const ready = runtimeSnapshot(targetRevision, hostRecord.revision, "ready");
    const probe = vi.fn(async () => notInstalled);
    const install = vi.fn((_input, _signal): AsyncIterable<RemoteBackendRuntimeInstallEvent> => ({
      async *[Symbol.asyncIterator]() {
        yield {
          requestId: "install-runtime",
          sequence: 1n,
          phase: "downloading",
          runtime: { ...notInstalled, state: "installing", canInstall: false },
          observedAt: fixture.now()
        };
        yield {
          requestId: "install-runtime",
          sequence: 2n,
          phase: "complete",
          runtime: ready,
          observedAt: fixture.now()
        };
      }
    }));
    const uninstall = vi.fn(async () => notInstalled);
    const runtimeSetup = {
      supportsTarget: vi.fn(() => true),
      probe,
      install,
      uninstall
    } as unknown as RemoteBackendRuntimeSetupManager;
    const service = createRemoteHostConnectService(
      fixture.registry,
      () => ({ connectionId: "connection-runtime" }),
      undefined,
      fixture.now,
      runtimeSetup
    );

    const capabilities = await service.getRemoteHostCapabilities(
      create(contract.GetRemoteHostCapabilitiesRequestSchema, { targetId: "target-a" }),
      context()
    );
    expect(capabilities.capabilities).toContainEqual(expect.objectContaining({
      kind: contract.RemoteHostCapabilityKind.BACKEND_RUNTIME_SETUP,
      name: contract.capabilityNames.remoteHostBackendRuntimeSetup,
      support: contract.CapabilitySupport.SUPPORTED
    }));

    const probeSignal = new AbortController().signal;
    const probed = await service.probeRemoteBackendRuntime(create(contract.ProbeRemoteBackendRuntimeRequestSchema, {
      targetId: "target-a",
      hostId: "build-box",
      expectedTargetRevision: toProtoRevision(targetRevision),
      expectedHostRevision: toProtoRevision(hostRecord.revision)
    }), context(probeSignal));
    expect(probe).toHaveBeenCalledWith({
      targetId: "target-a",
      hostId: "build-box",
      expectedTargetRevision: targetRevision,
      expectedHostRevision: hostRecord.revision
    }, probeSignal, expect.any(Function));
    expect(probed.runtime).toMatchObject({
      targetId: "target-a",
      hostId: "build-box",
      state: contract.RemoteBackendRuntimeState.NOT_INSTALLED,
      expectedVersion: "0.166.0"
    });

    const installSignal = new AbortController().signal;
    const streamed: Array<{
      readonly sequence?: bigint;
      readonly phase?: contract.RemoteBackendRuntimeInstallPhase;
      readonly runtime?: { readonly state?: contract.RemoteBackendRuntimeState };
    }> = [];
    for await (const event of service.installRemoteBackendRuntime(create(contract.InstallRemoteBackendRuntimeRequestSchema, {
      requestId: "install-runtime",
      targetId: "target-a",
      hostId: "build-box",
      expectedTargetRevision: toProtoRevision(targetRevision),
      expectedHostRevision: toProtoRevision(hostRecord.revision),
      reinstall: false
    }), context(installSignal))) streamed.push(event);
    expect(install).toHaveBeenCalledWith({
      requestId: "install-runtime",
      targetId: "target-a",
      hostId: "build-box",
      expectedTargetRevision: targetRevision,
      expectedHostRevision: hostRecord.revision,
      reinstall: false
    }, installSignal, expect.any(Function));
    expect(streamed.map((event) => [event.sequence, event.phase, event.runtime?.state])).toEqual([
      [1n, contract.RemoteBackendRuntimeInstallPhase.DOWNLOADING, contract.RemoteBackendRuntimeState.INSTALLING],
      [2n, contract.RemoteBackendRuntimeInstallPhase.COMPLETE, contract.RemoteBackendRuntimeState.READY]
    ]);

    const uninstalled = await service.uninstallRemoteBackendRuntime(create(contract.UninstallRemoteBackendRuntimeRequestSchema, {
      requestId: "uninstall-runtime",
      targetId: "target-a",
      hostId: "build-box",
      expectedTargetRevision: toProtoRevision(targetRevision),
      expectedHostRevision: toProtoRevision(hostRecord.revision)
    }), context());
    expect(uninstall).toHaveBeenCalledWith({
      requestId: "uninstall-runtime",
      targetId: "target-a",
      hostId: "build-box",
      expectedTargetRevision: targetRevision,
      expectedHostRevision: hostRecord.revision
    }, expect.any(Function));
    expect(uninstalled.runtime?.state).toBe(contract.RemoteBackendRuntimeState.NOT_INSTALLED);
    expect(safeJson({ probed, streamed, uninstalled })).not.toContain("backendId");
  });

  it("retires an in-flight runtime probe when its original paired Owner is revoked", async () => {
    const fixture = createFixture();
    const hostRecord = fixture.registry.create({ targetId: "target-a", id: "build-box", hostname: "build.example.test", user: "maker", source: "manual" });
    const targetRevision = fixture.store.getTarget("target-a").revision;
    const ready = runtimeSnapshot(targetRevision, hostRecord.revision, "ready");
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { release = resolve; });
    const probe = vi.fn<RemoteBackendRuntimeSetupManager["probe"]>(async (_input, signal) => {
      await reading;
      if (signal?.aborted) throw new Error("The remote read was cancelled.");
      return ready;
    });
    const owners = pairedOwners(fixture, { probe } as unknown as RemoteBackendRuntimeSetupManager);
    const request = create(contract.ProbeRemoteBackendRuntimeRequestSchema, {
      targetId: "target-a", hostId: "build-box",
      expectedTargetRevision: toProtoRevision(targetRevision), expectedHostRevision: toProtoRevision(hostRecord.revision)
    });
    const pending = owners.service.probeRemoteBackendRuntime(request, owners.original);
    const denied = expect(pending).rejects.toSatisfy(connectCode(Code.Unauthenticated));
    await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
    owners.manager.revokeDevice(owners.originalDeviceId);
    expect(probe.mock.calls[0]![1]?.aborted).toBe(true);
    expect(owners.original.signal.aborted).toBe(false);
    release();
    await denied;
    await expect(owners.service.probeRemoteBackendRuntime(request, owners.observer)).resolves.toMatchObject({
      runtime: { hostId: "build-box", state: contract.RemoteBackendRuntimeState.READY }
    });
  });

  it("advertises connector absence independently and fails closed when the service is unavailable", async () => {
    const fixture = createFixture();
    const service = createRemoteHostConnectService(
      fixture.registry,
      () => ({ connectionId: "connection-a" }),
      undefined,
      fixture.now
    );
    const capabilities = await service.getRemoteHostCapabilities(
      create(contract.GetRemoteHostCapabilitiesRequestSchema, { targetId: "target-a" }),
      context()
    );
    expect(capabilities.capabilities).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: contract.RemoteHostCapabilityKind.CATALOG,
        support: contract.CapabilitySupport.SUPPORTED
      }),
      expect.objectContaining({
        kind: contract.RemoteHostCapabilityKind.CONNECTION_TEST,
        support: contract.CapabilitySupport.UPSTREAM_MISSING
      })
    ]));

    const unavailable = createRemoteHostConnectService(
      undefined,
      () => ({ connectionId: "connection-a" }),
      undefined,
      fixture.now
    );
    const unsupported = await unavailable.getRemoteHostCapabilities(
      create(contract.GetRemoteHostCapabilitiesRequestSchema, { targetId: "target-a" }),
      context()
    );
    expect((unsupported.capabilities ?? [])
      .every((item) => item.support === contract.CapabilitySupport.NOT_IMPLEMENTED))
      .toBe(true);
    await expect(unavailable.listRemoteHosts(create(contract.ListRemoteHostsRequestSchema, {
      targetId: "target-a"
    }), context())).rejects.toSatisfy(connectCode(Code.Unimplemented));

    const unauthenticated = createRemoteHostConnectService(
      fixture.registry,
      () => { throw new ConnectError("Authentication required.", Code.Unauthenticated); }
    );
    await expect(unauthenticated.listRemoteHosts(create(contract.ListRemoteHostsRequestSchema, {
      targetId: "target-a"
    }), context())).rejects.toSatisfy(connectCode(Code.Unauthenticated));
  });

  it("maps service-owned SSH config failures without exposing filesystem or connector text", async () => {
    const fixture = createFixture();
    vi.spyOn(fixture.registry, "refresh").mockRejectedValue(new RemoteSshError(
      "CONFIG_IO",
      PRIVATE_CONNECTOR_TEXT,
      false
    ));
    const service = createRemoteHostConnectService(
      fixture.registry,
      () => ({ connectionId: "connection-a" }),
      undefined,
      fixture.now
    );
    let failure: unknown;
    try {
      await service.refreshRemoteHostCatalog(create(contract.RefreshRemoteHostCatalogRequestSchema, {
        targetId: "target-a",
        requestId: "refresh-config"
      }), context());
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ConnectError);
    expect((failure as ConnectError).code).toBe(Code.Unavailable);
    expect((failure as ConnectError).message).not.toContain(PRIVATE_CONNECTOR_TEXT);
  });
});

interface Fixture {
  readonly store: OperationalStore;
  readonly registry: RemoteHostRegistry;
  readonly now: () => number;
}

function createFixture(options: {
  readonly connector?: ResolvedAgentAuthConnectorPort;
  readonly resolve?: (credentialReferenceId: string) => string;
  readonly sshConfig?: SshConfigFilePort;
} = {}): Fixture {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-remote-host-rpc-"));
  let clock = 10_000;
  const now = () => ++clock;
  const store = new OperationalStore(path.join(directory, "operational.sqlite"), { now });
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
  const registry = new RemoteHostRegistry({
    store,
    ownerId: "owner-a",
    now,
    ...(options.resolve === undefined ? {} : { credentials: { resolve: options.resolve } }),
    ...(options.connector === undefined ? {} : { connector: options.connector }),
    ...(options.sshConfig === undefined ? {} : { sshConfig: options.sshConfig, defaultSshUser: "maker" })
  });
  cleanups.push(async () => {
    await registry.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, registry, now };
}

function pairedOwners(fixture: Fixture, runtimeSetup?: RemoteBackendRuntimeSetupManager) {
  const manager = new ConnectionManager(fixture.store);
  const pair = (name: string) => {
    const key = `remote-host-${name}-key`;
    const connection = fixture.store.createConnection({ id: name, name, authKeyDigest: digestAuthKey(key) });
    const caller = { ...context(), requestHeader: new Headers({ authorization: `Bearer ${key}` }) };
    return { connection, caller };
  };
  const original = pair("original-owner"), observer = pair("current-owner");
  const service = createRemoteHostConnectService(fixture.registry, (caller) => {
    try { return { connectionId: manager.authenticate(caller.requestHeader.get("authorization") ?? undefined).id }; }
    catch { throw new ConnectError("The original connection was revoked.", Code.Unauthenticated); }
  }, (connectionId, listener) => manager.onRevoked(connectionId, listener), fixture.now, runtimeSetup);
  return { manager, service, original: original.caller, observer: observer.caller, originalDeviceId: original.connection.deviceId };
}

function context(signal = new AbortController().signal): HandlerContext {
  return { signal } as HandlerContext;
}

function connectCode(code: Code): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ConnectError && error.code === code;
}

function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "bigint" ? entry.toString() : entry
  );
}

function runtimeSnapshot(
  targetRevision: bigint,
  hostRevision: bigint,
  state: "not_installed" | "ready"
): RemoteBackendRuntimeSnapshot {
  const ready = state === "ready";
  return {
    targetId: "target-a",
    hostId: "build-box",
    displayName: "Codex",
    expectedVersion: "0.166.0",
    ...(ready ? { installedVersion: "0.166.0" } : {}),
    state,
    canInstall: !ready,
    canReinstall: ready,
    canUninstall: ready,
    observedAt: 10_001,
    targetRevision,
    hostRevision
  };
}
