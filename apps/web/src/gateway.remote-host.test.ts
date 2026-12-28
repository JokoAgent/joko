import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { createRouterTransport, type Transport } from "@connectrpc/connect";
import {
  CapabilitySupport,
  DeviceSshService,
  ProjectArtworkKind, GetProjectArtworkResponseSchema,
  ExtraDirectoryAccess as Access, GetProjectDirectoryReviewResponseSchema, ListReviewedSshProjectDirectoriesResponseSchema,
  BeginCredentialUploadResponseSchema,
  CreateRemoteHostResponseSchema,
  EntityKind,
  InteractionKind,
  InteractionState,
  GetRemoteHostCapabilitiesResponseSchema,
  GetSnapshotResponseSchema,
  InspectRemoteHostDirectoryResponseSchema,
  ListRemoteHostsResponseSchema,
  ListRemoteHostDirectoriesResponseSchema,
  OperationState,
  RemoteHostAuthenticationMode,
  InstallRemoteBackendRuntimeResponseSchema,
  ProbeRemoteBackendRuntimeResponseSchema,
  UninstallRemoteBackendRuntimeResponseSchema,
  RemoteBackendRuntimeInstallPhase,
  RemoteBackendRuntimeState,
  RemoteHostCapabilityKind,
  RemoteHostDirectoryKind,
  RemoteHostFailureCode,
  RemoteHostSource,
  RemoteHostStatus,
  SetRemoteHostAutoConnectResponseSchema,
  SnapshotSchema,
  SubmitOperationResponseSchema,
  TestRemoteHostConnectionResponseSchema,
  WatchRemoteHostsResponseSchema,
  RemoteHostChangeKind
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOrchestratorGateway, mapSnapshot } from "./gateway.js";
import type { AppSnapshot } from "./model.js";

describe("Remote Host gateway", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists SSH project folders only with the original review and rejects stale or local replies", async () => {
    const reviewKey = "sha256:" + "a".repeat(64);
    const location = { hostId: "builder", hostTargetId: "source", workspaceRootDisplay: "/project" };
    const reply = create(ListReviewedSshProjectDirectoriesResponseSchema, { path: "/opt", parentPath: "/", sshReviewKey: reviewKey,
      directories: [{ name: "docs", path: "/opt/docs" }] });
    const list = vi.fn((request: unknown) => {
      expect(request).toMatchObject({ targetId: "remote", expectedRevision: { value: 7n }, reviewKey, path: "/opt" });
      return reply;
    });
    const transport = remoteTransport((method, request) => {
      if (method === "getProjectDirectoryReview") return create(GetProjectDirectoryReviewResponseSchema,
        { targetId: "remote", targetRevision: { value: 7n }, reviewKey, canAdd: true, sshLocation: location });
      if (method === "listReviewedSshProjectDirectories") return list(request);
      throw new Error(method);
    });
    const paired = createOrchestratorGateway(
      { id: "paired", deviceId: "controller", name: "Desktop", origin: "http://127.0.0.1:4318", serverId: "paired-server" },
      "test-pairing", {}, () => transport
    );
    const signal = new AbortController().signal;
    await paired.connect();
    const review = await paired.getProjectDirectoryReview("remote", 7n, signal);
    const browse = () => paired.listReviewedSshProjectDirectories(review, "/opt", signal);
    await expect(paired.listReviewedSshProjectDirectories({ ...review }, "/opt", signal)).rejects.toThrow("current connection");
    await expect(browse()).resolves.toMatchObject({ directories: [{ path: "/opt/docs" }] });
    list.mockReturnValueOnce(create(ListReviewedSshProjectDirectoriesResponseSchema, { path: "/opt", parentPath: "/" }));
    await expect(browse()).rejects.toThrow("listing changed");
    list.mockReturnValueOnce({ ...reply, sshReviewKey: "foreign" });
    await expect(browse()).rejects.toThrow("listing changed");
    list.mockReturnValueOnce({ ...reply, parentPath: "/other" });
    await expect(browse()).rejects.toThrow("listing changed");
    await paired.disconnect();
    await expect(browse()).rejects.toThrow();
    expect(list).toHaveBeenCalledTimes(4);
  });

  it("keeps an SSH directory save pending through a stale snapshot until reopening uses its committed revision", async () => {
    const targetId = "target-one", reviewKey = "sha256:" + "e".repeat(64);
    const sshLocation = { hostId: "builder", hostTargetId: "source", workspaceRootDisplay: "/project" };
    const next = [{ serverPath: "/notes", access: Access.READ_WRITE as const }];
    let revision = 6n, reads = 0, snapshot: AppSnapshot | undefined;
    const stale = Promise.withResolvers<void>(), fresh = Promise.withResolvers<void>();
    const submitted = vi.fn();
    const transport = remoteTransport((method, request) => {
      if (method === "getProjectDirectoryReview") {
        if (request.expectedRevision.value !== revision) throw new Error("The project changed. Refresh its settings.");
        return create(GetProjectDirectoryReviewResponseSchema, { targetId, targetRevision: { value: revision },
          reviewKey, canAdd: true, sshLocation, directories: revision === 6n ? [] : next });
      }
      if (method !== "submitOperation") throw new Error(method);
      submitted();
      revision++;
      return create(SubmitOperationResponseSchema, { operation: { operationId: request.operationId, connectionId: request.connectionId,
        mutation: { preconditions: request.mutation.preconditions, payload: { case: "updateTarget", value: { targetId } } },
        result: { payload: { case: "target", value: { targetId, version: { revision: { value: revision } } } } },
        state: OperationState.SUCCEEDED } });
    }, async () => {
      const observed = revision, index = ++reads;
      if (index === 2) await stale.promise;
      if (index === 3) await fresh.promise;
      return { targets: [{ targetId, backendId: "pi", displayName: "Project", workspaceId: "workspace-one",
        sshProjectDirectoryReviewAvailable: true, version: { revision: { value: observed } },
        location: { kind: { case: "sshHost", value: sshLocation } } }] };
    });
    const paired = createOrchestratorGateway(
      { id: "paired", deviceId: "controller", name: "Desktop", origin: "http://127.0.0.1:4318", serverId: "paired-server" },
      "test-pairing", { onSnapshot: value => { snapshot = value; } }, () => transport
    );
    try {
      await paired.connect();
      const open = () => paired.getProjectDirectoryReview(targetId, snapshot!.targets[0]!.revision, new AbortController().signal);
      const review = await open(), earlier = paired.refresh();
      await vi.waitFor(() => expect(reads).toBe(2));
      const close = vi.fn();
      const save = paired.updateTarget(targetId, { directoryChange: { review, next } }, 6n, vi.fn()).then(close);
      await vi.waitFor(() => expect(submitted).toHaveBeenCalledOnce());
      stale.resolve();
      await earlier;
      await vi.waitFor(() => expect(reads).toBe(3));
      expect(snapshot!.targets[0]!.revision).toBe(6n);
      expect(close).not.toHaveBeenCalled();
      fresh.resolve();
      await save;
      expect(close).toHaveBeenCalledOnce();
      expect(snapshot!.targets[0]).toMatchObject({ revision: 7n, projectDirectoryReviewAvailable: true });
      expect((await open()).directories).toEqual(next);
    } finally { stale.resolve(); fresh.resolve(); paired.disconnect(); }
  });

  it("binds a reviewed directory replacement to the original connection, target, revision and terminal receipt", async () => {
    let revision = 6n;
    const reviewKey = "sha256:" + "f".repeat(64), calls: unknown[] = [];
    const original = { serverPath: "/archive", access: Access.READ_ONLY } as const;
    const added = { serverPath: "/latest", access: Access.READ_WRITE } as const;
    let mismatch = false;
    const transport = remoteTransport((method, request) => {
      if (method === "getProjectDirectoryReview") {
        expect(request).toMatchObject({ targetId: "source", expectedRevision: { value: revision } });
        return create(GetProjectDirectoryReviewResponseSchema, { targetId: request.targetId, targetRevision: { value: revision },
          reviewKey, canAdd: true, directories: revision === 6n ? [original] : [added, original], runtimeRefreshPending: revision > 6n });
      }
      if (method !== "submitOperation") throw new Error(method);
      calls.push(request);
      revision++;
      return create(SubmitOperationResponseSchema, { operation: { operationId: request.operationId, connectionId: request.connectionId,
        mutation: { preconditions: request.mutation.preconditions, payload: { case: "updateTarget", value: { targetId: "source" } } },
        result: { payload: { case: "target", value: { targetId: mismatch ? "foreign" : "source", version: { revision: { value: revision } } } } },
        state: OperationState.SUCCEEDED } });
    });
    const paired = createOrchestratorGateway(
      { id: "paired", deviceId: "controller", name: "Desktop", origin: "http://127.0.0.1:4318", serverId: "paired-server" },
      "test-pairing", {}, () => transport
    );
    const signal = new AbortController().signal;
    await paired.connect();
    const review = await paired.getProjectDirectoryReview("source", 6n, signal);
    const next = [added, original];
    const patch = { name: "Saved", projectIcon: "text:S", projectNotificationsMuted: true, directoryChange: { review, next } };
    await expect(paired.updateTarget("foreign", patch, 6n)).rejects.toThrow("current connection");
    await expect(paired.updateTarget("source", patch, 7n)).rejects.toThrow("current connection");
    await expect(paired.updateTarget("source", { ...patch, directoryChange: { review: { ...review }, next } }, 6n)).rejects.toThrow("current connection");
    await expect(paired.updateTarget("source", { ...patch, directoryChange: {
      review, next: [{ ...original, access: Access.READ_WRITE }] } }, 6n)).rejects.toThrow("Review directory access");
    expect(calls).toEqual([]);
    const report = vi.fn();
    await paired.updateTarget("source", patch, 6n, report);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ connectionId: "paired", mutation: {
      preconditions: [{ entity: { kind: EntityKind.TARGET, id: "source" }, expectedRevision: { value: 6n } }],
      payload: { case: "updateTarget", value: { targetId: "source", displayName: "Saved", projectIcon: "text:S",
        projectNotificationsMuted: true, projectDirectories: { reviewKey, directories: next } } } } });
    expect(report).toHaveBeenCalledExactlyOnceWith(true);
    const after = await paired.getProjectDirectoryReview("source", 7n, signal);
    mismatch = true;
    await expect(paired.updateTarget("source", { directoryChange: { review: after, next: [] } }, 7n, report))
      .rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(report).toHaveBeenCalledOnce();
    paired.disconnect();
    await paired.connect();
    await expect(paired.updateTarget("source", patch, 6n)).rejects.toThrow("current connection");
    expect(calls).toHaveLength(2);
    paired.disconnect();
  });

  it("binds automatic artwork to the requested target and revision, with no public sources on a passive read", async () => {
    let revision = 6n;
    const calls: boolean[] = [];
    const transport = remoteTransport((method, request) => {
      expect(method).toBe("getProjectArtwork");
      expect(request).toMatchObject({ targetId: "source", expectedRevision: { value: 6n } });
      calls.push(request.includePublicSources);
      return create(GetProjectArtworkResponseSchema, { targetId: request.targetId, targetRevision: { value: revision }, kind: ProjectArtworkKind.GITHUB,
        source: "https://github.com/acme", candidate: true,
        png: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAMAAADVRocKAAAAA1BMVEUWapGny8LnAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAIElEQVRoge3BgQAAAADDoPlTX+AIVQEAAAAAAAAAAHQNJGAAAbenHgoAAAAASUVORK5CYII=", "base64") });
    });
    const paired = createOrchestratorGateway(
      { id: "paired", deviceId: "controller", name: "Desktop", origin: "http://127.0.0.1:4318", serverId: "paired-server" },
      "test-pairing", {}, () => transport
    );
    const signal = new AbortController().signal;
    await paired.connect();
    await expect(paired.getProjectArtwork("source", 6n, false, signal)).rejects.toThrow("Invalid project artwork");
    await expect(paired.getProjectArtwork("source", 6n, true, signal)).resolves.toMatchObject({
      kind: "github", candidate: true, source: "https://github.com/acme", image: expect.stringMatching(/^data:image\/png;base64,/u)
    });
    revision = 7n;
    await expect(paired.getProjectArtwork("source", 6n, true, signal)).rejects.toThrow("project changed");
    expect(calls).toEqual([false, true, true]);
    paired.disconnect();
  });

  it("binds discovery, enrollment and withdrawal to the paired profile and original SSH target over Connect", async () => {
    let controllerDeviceId = "controller", targetDeviceId = "desktop";
    const grant = () => ({ controllerDeviceId, targetDeviceId, authority: "approval" });
    const edits: unknown[] = [];
    const transport = createRouterTransport(router => router.service(DeviceSshService, {
      issueDeviceSshTunnel: request => {
        expect(request).toMatchObject({ targetDeviceId: "desktop", expectedAuthority: "approval", expectedPort: 22,
          fingerprint: "key", hostKey: { algorithm: "ssh-ed25519", fingerprint: "host" } });
        return { ticket: "T".repeat(43) };
      },
      readDeviceSshGrant: request => {
        expect(request.targetDeviceId === "" || request.targetDeviceId === "desktop").toBe(true);
        return { grant: { ...grant(), fingerprint: "key",
          endpoint: { port: 22, hostKeys: [{ algorithm: "ssh-ed25519", fingerprint: "host" }] } } };
      },
      changeDeviceSshGrant: request => {
        expect(request.targetDeviceId).toBe("desktop");
        expect(request.expectedAuthority).toBe("approval");
        edits.push(request.change);
        return { grant: grant() };
      }
    }));
    const paired = createOrchestratorGateway(
      { id: "paired", deviceId: "controller", name: "Desktop", origin: "http://127.0.0.1:4318", serverId: "paired-server" },
      "test-pairing", {}, () => transport
    );
    const signal = new AbortController().signal;
    const reviewed = await paired.deviceSshGrant!("", signal);
    expect(reviewed).toMatchObject(grant());
    expect(await paired.deviceSshTunnel!(reviewed, reviewed.endpoint!.hostKeys[0]!, signal)).toBe("T".repeat(43));
    await paired.deviceSshGrant!("desktop", signal, { authority: "approval", publicKey: "public" });
    await paired.deviceSshGrant!("desktop", signal, { authority: "approval" });
    expect(edits).toEqual([{ case: "publicKey", value: "public" }, { case: "withdraw", value: true }]);
    controllerDeviceId = "other";
    await expect(paired.deviceSshGrant!("", signal)).rejects.toThrow("paired SSH computer changed");
    controllerDeviceId = "controller"; targetDeviceId = "swapped";
    await expect(paired.deviceSshGrant!("desktop", signal)).rejects.toThrow("paired SSH computer changed");
    paired.disconnect();
  });

  it("uses the generated SSH directory contract and rejects a listing for another Host revision", async () => {
    const requests: any[] = [];
    let wrongRevision = false;
    const gateway = createOrchestratorGateway(
      { id: "remote-directory", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => remoteTransport((method, input) => {
        if (method !== "listRemoteHostDirectories") throw new Error(`Unexpected method: ${method}`);
        requests.push(input);
        return create(ListRemoteHostDirectoriesResponseSchema, {
          targetId: "target-one", hostId: "build-box", targetRevision: { value: 7n },
          hostRevision: { value: wrongRevision ? 5n : 4n }, path: "/home/joko", parentPath: "/home",
          directories: [{ name: "project", path: "/home/joko/project" }]
        });
      })
    );
    await gateway.connect();
    await expect(gateway.listRemoteHostDirectories("target-one", "build-box", 7n, 4n, "")).resolves.toMatchObject({
      path: "/home/joko", directories: [{ name: "project", path: "/home/joko/project" }]
    });
    expect(requests[0]).toEqual({ targetId: "target-one", hostId: "build-box",
      expectedTargetRevision: { value: 7n }, expectedHostRevision: { value: 4n }, path: "" });
    await expect(gateway.listRemoteHostDirectories("target-one", "build-box", 7n, 4n, "~")).resolves.toMatchObject({ path: "/home/joko" });
    expect(requests[1].path).toBe("~");
    wrongRevision = true;
    await expect(gateway.listRemoteHostDirectories("target-one", "build-box", 7n, 4n, "")).rejects.toThrow("another SSH Host or revision");
    gateway.disconnect();
  });

  it("maps remote project inspection and creation to the exact source Target and Host revisions", async () => {
    const requests: Array<{ readonly method: string; readonly input: any }> = [];
    const gateway = createOrchestratorGateway(
      { id: "remote-project", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => remoteTransport((method, input) => {
        requests.push({ method, input });
        if (method === "inspectRemoteHostDirectory") {
          return create(InspectRemoteHostDirectoryResponseSchema, {
            targetId: "source-target", hostId: "build-box",
            targetRevision: { value: 9n }, hostRevision: { value: 4n },
            exists: false,
            ...(input.path === "~/file" ? { kind: RemoteHostDirectoryKind.FILE, path: "/srv/file" } : { path: "/srv/new-project" })
          });
        }
        if (method === "submitOperation") {
          return create(SubmitOperationResponseSchema, {
            operation: {
              operationId: input.operationId,
              connectionId: input.connectionId,
              state: OperationState.SUCCEEDED,
              result: { payload: { case: "target", value: { targetId: "created-target" } } }
            }
          });
        }
        throw new Error(`Unexpected method: ${method}`);
      })
    );
    await gateway.connect();

    await expect(gateway.inspectRemoteHostDirectory(
      "source-target", "build-box", 9n, 4n, "~/new-project"
    )).resolves.toEqual({
      targetId: "source-target", hostId: "build-box", targetRevision: 9n, hostRevision: 4n,
      exists: false, kind: "missing", path: "/srv/new-project"
    });
    await expect(gateway.inspectRemoteHostDirectory("source-target", "build-box", 9n, 4n, "~/file"))
      .resolves.toMatchObject({ exists: false, kind: "file", path: "/srv/file" });
    await expect(gateway.createRemoteTarget({
      name: "  New remote project  ", backendId: "pi", hostTargetId: "source-target",
      hostId: "build-box", expectedHostTargetRevision: 9n, expectedHostRevision: 4n,
      workspacePath: "/srv/new-project", createIfMissing: true
    })).resolves.toBe("created-target");

    expect(requests.find(({ method }) => method === "inspectRemoteHostDirectory")?.input).toEqual({
      targetId: "source-target", hostId: "build-box",
      expectedTargetRevision: { value: 9n }, expectedHostRevision: { value: 4n },
      path: "~/new-project"
    });
    const submitted = requests.find(({ method }) => method === "submitOperation")?.input.mutation;
    expect(submitted?.payload).toMatchObject({
      case: "createRemoteTarget",
      value: {
        backendId: "pi", displayName: "New remote project", hostTargetId: "source-target",
        hostId: "build-box", expectedHostRevision: { value: 4n },
        workspacePath: "/srv/new-project", createIfMissing: true, requireCanonicalWorkspacePath: true
      }
    });
    expect(submitted?.preconditions).toMatchObject([{
      entity: { kind: EntityKind.TARGET, id: "source-target" }, expectedRevision: { value: 9n }
    }]);
    gateway.disconnect();
  });

  it.each([undefined, 0n])("rejects a Target projection without a usable revision (%s)", (revision) => {
    expect(() => mapSnapshot(create(SnapshotSchema, { targets: [{
      targetId: "target-one", backendId: "backend", workspaceId: "workspace-one",
      ...(revision === undefined ? {} : { version: { revision: { value: revision } } })
    }] }))).toThrow("Target without a current revision");
  });
  it.each([undefined, {}])("rejects a Target projection without an explicit workspace location (%s)", (location) => {
    expect(() => mapSnapshot(create(SnapshotSchema, { targets: [{
      targetId: "target-one", backendId: "backend", workspaceId: "workspace-one",
      version: { revision: { value: 1n } },
      ...(location === undefined ? {} : { location })
    }] }))).toThrow("Target without an explicit workspace location");
  });
  it("rejects an incomplete SSH workspace location without a source Target", () => {
    expect(() => mapSnapshot(create(SnapshotSchema, { targets: [{
      targetId: "target-one", backendId: "backend", workspaceId: "workspace-one",
      version: { revision: { value: 1n } },
      location: { kind: { case: "sshHost", value: { hostId: "build-box", workspaceRootDisplay: "/srv/project" } } }
    }] }))).toThrow("incomplete SSH workspace location");
  });
  it("uses generated contracts for capability, CRUD, status, TOFU, and remote workspace binding", async () => {
    const requests: Array<{ readonly method: string; readonly input: any }> = [];
    let snapshot: AppSnapshot | undefined;
    const transport = remoteTransport((method, input) => {
      requests.push({ method, input });
      if (method === "getRemoteHostCapabilities") {
        return create(GetRemoteHostCapabilitiesResponseSchema, {
          capabilities: [
            RemoteHostCapabilityKind.CATALOG,
            RemoteHostCapabilityKind.MANAGEMENT,
            RemoteHostCapabilityKind.CONNECTION_TEST,
            RemoteHostCapabilityKind.PROCESS_STREAMING,
            RemoteHostCapabilityKind.FILE_TRANSFER,
            RemoteHostCapabilityKind.TCP_FORWARDING,
            RemoteHostCapabilityKind.BACKEND_RUNTIME_SETUP
          ].map((kind) => ({ kind, name: `capability-${kind}`, support: CapabilitySupport.SUPPORTED }))
        });
      }
      if (method === "listRemoteHosts") {
        return create(ListRemoteHostsResponseSchema, { hosts: [host()], page: { totalSize: 1n } });
      }
      if (method === "createRemoteHost") return create(CreateRemoteHostResponseSchema, { host: host() });
      if (method === "setRemoteHostAutoConnect") return create(SetRemoteHostAutoConnectResponseSchema, {
        host: host({ autoConnect: input.enabled, autoConnectRevision: { value: 3n } })
      });
      if (method === "testRemoteHostConnection") {
        return create(TestRemoteHostConnectionResponseSchema, { result: { outcome: 1, host: host() } });
      }
      if (method === "submitOperation") {
        return create(SubmitOperationResponseSchema, {
          operation: {
            operationId: input.operationId,
            connectionId: input.connectionId,
            state: OperationState.SUCCEEDED
          }
        });
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const gateway = createOrchestratorGateway(
      { id: "remote-connection", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318" , serverId: "server-test" },
      "auth-key",
      { onSnapshot: (value) => { snapshot = value; } },
      () => transport
    );
    await gateway.connect();

    expect(snapshot?.targets[0]?.revision).toBe(7n);
    expect(snapshot?.targets[0]?.remoteWorkspace).toEqual({
      kind: "ssh",
      hostTargetId: "target-one",
      hostId: "build-box",
      workspaceRoot: "/srv/project"
    });
    await expect(gateway.getRemoteHostCapabilities("target-one")).resolves.toMatchObject({
      catalog: true,
      management: true,
      connectionTest: true,
      processStreaming: true,
      fileTransfer: true,
      tcpForwarding: true,
      connectionControl: false,
      commandExecution: false,
      backendRuntimeSetup: true
    });
    await expect(gateway.listRemoteHosts("target-one")).resolves.toEqual([{
      targetId: "target-one",
      id: "build-box",
      hostname: "build.internal",
      port: 22,
      user: "joko",
      source: "manual",
      authentication: "privateKey",
      credentialReferenceId: "ssh-key-reference",
      trust: {
        algorithm: "ssh-ed25519",
        sha256Fingerprint: "SHA256:public-fingerprint",
        pinnedAt: 10_000
      },
      status: {
        state: "failed",
        changedAt: 11_000,
        failure: { code: "hostKeyChanged", retryable: false }
      },
      autoConnect: false,
      autoConnectRevision: 2n,
      revision: 4n
    }]);
    await gateway.createRemoteHost("target-one", {
      id: "build-box",
      hostname: "build.internal",
      port: 22,
      user: "joko",
      authentication: "privateKey",
      credentialReferenceId: "ssh-key-reference"
    });
    await gateway.testRemoteHostConnection("target-one", "build-box", 4n);
    await expect(gateway.setRemoteHostAutoConnect("target-one", "build-box", 4n, 2n, false)).resolves.toMatchObject({
      id: "build-box",
      autoConnect: false,
      autoConnectRevision: 3n,
      revision: 4n
    });
    await gateway.updateTarget("target-one", {
      projectIcon: "", projectNotificationsMuted: false,
      workspaceLocation: { kind: "remote", hostId: "build-box", workspaceRoot: "  /srv/project  " }
    }, 7n);

    expect(requests.find((request) => request.method === "listRemoteHosts")?.input).toEqual({
      targetId: "target-one",
      page: { pageSize: 500, pageToken: "" }
    });
    const createInput = requests.find((request) => request.method === "createRemoteHost")?.input;
    expect(createInput).toMatchObject({
      targetId: "target-one",
      hostId: "build-box",
      authenticationMode: RemoteHostAuthenticationMode.PRIVATE_KEY,
      credentialReferenceId: "ssh-key-reference"
    });
    expect(JSON.stringify(createInput)).not.toContain("PRIVATE KEY");
    expect(requests.find((request) => request.method === "testRemoteHostConnection")?.input).toEqual({
      targetId: "target-one",
      hostId: "build-box",
      expectedRevision: { value: 4n }
    });
    expect(requests.find((request) => request.method === "setRemoteHostAutoConnect")?.input).toEqual({
      targetId: "target-one",
      hostId: "build-box",
      expectedHostRevision: { value: 4n },
      expectedAutoConnectRevision: { value: 2n },
      enabled: false
    });
    expect(requests.find((request) => request.method === "submitOperation")?.input.mutation.payload).toMatchObject({
      case: "updateTarget",
      value: {
        targetId: "target-one",
        projectIcon: "", projectNotificationsMuted: false,
        location: { kind: {
          case: "sshHost",
          value: { hostId: "build-box", workspaceRootDisplay: "/srv/project" }
        } }
      }
    });
    expect(requests.find((request) => request.method === "submitOperation")?.input.mutation.preconditions).toMatchObject([{
      entity: { kind: EntityKind.TARGET, id: "target-one" }, expectedRevision: { value: 7n }
    }]);
    await gateway.updateTarget("target-one", {
      workspaceLocation: { kind: "remote", hostId: "build-box", workspaceRoot: "/srv/project " }
    }, 7n);
    expect(requests.filter(request => request.method === "submitOperation").at(-1)?.input.mutation.payload).toMatchObject({
      case: "updateTarget", value: { location: { kind: { case: "sshHost", value: { workspaceRootDisplay: "/srv/project " } } } }
    });
    gateway.disconnect();
  });

  it("maps exact runtime setup revisions and ordered installation progress without exposing Backend selection", async () => {
    const requests: Array<{ readonly method: string; readonly input: any }> = [];
    const transport = remoteTransport((method, input) => {
      requests.push({ method, input });
      if (method === "probeRemoteBackendRuntime") return create(ProbeRemoteBackendRuntimeResponseSchema, { runtime: runtime() });
      if (method === "uninstallRemoteBackendRuntime") return create(UninstallRemoteBackendRuntimeResponseSchema, {
        runtime: runtime({ state: RemoteBackendRuntimeState.NOT_INSTALLED, installedVersion: "0.177.0", canInstall: true, canReinstall: false, canUninstall: false })
      });
      throw new Error(`Unexpected method: ${method}`);
    });
    vi.mocked(transport.stream).mockImplementation(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: AsyncIterable<any>) => {
      if (method.localName !== "installRemoteBackendRuntime") return response(method, idleStream(), true);
      const iterator = input[Symbol.asyncIterator]();
      const first = await iterator.next();
      const request = first.value;
      requests.push({ method: method.localName, input: request });
      return response(method, (async function* () {
        yield create(InstallRemoteBackendRuntimeResponseSchema, {
          requestId: request.requestId, sequence: 1n, phase: RemoteBackendRuntimeInstallPhase.DOWNLOADING,
          runtime: runtime({ state: RemoteBackendRuntimeState.INSTALLING, canInstall: false, canReinstall: false, canUninstall: false }),
          observedAt: { seconds: 20n }
        });
        yield create(InstallRemoteBackendRuntimeResponseSchema, {
          requestId: request.requestId, sequence: 2n, phase: RemoteBackendRuntimeInstallPhase.COMPLETE,
          runtime: runtime(), observedAt: { seconds: 21n }
        });
      })(), true);
    });
    const gateway = createOrchestratorGateway(
      { id: "runtime", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => transport
    );
    await gateway.connect();

    await expect(gateway.probeRemoteBackendRuntime("target-one", "build-box", 7n, 4n)).resolves.toMatchObject({
      displayName: "Codex", expectedVersion: "0.177.0", installedVersion: "0.177.0", state: "ready",
      targetRevision: 7n, hostRevision: 4n
    });
    const progress = [];
    for await (const event of gateway.installRemoteBackendRuntime("target-one", "build-box", 7n, 4n, true)) progress.push(event);
    expect(progress.map((event) => event.phase)).toEqual(["downloading", "complete"]);
    await expect(gateway.uninstallRemoteBackendRuntime("target-one", "build-box", 7n, 4n)).resolves.toMatchObject({ state: "notInstalled" });
    const runtimeRequests = requests.filter(({ method }) => method.includes("RemoteBackendRuntime"));
    expect(runtimeRequests.map(({ method }) => method)).toEqual([
      "probeRemoteBackendRuntime", "installRemoteBackendRuntime", "uninstallRemoteBackendRuntime"
    ]);
    for (const { input } of runtimeRequests) {
      expect(input).toMatchObject({
        targetId: "target-one", hostId: "build-box",
        expectedTargetRevision: { value: 7n }, expectedHostRevision: { value: 4n }
      });
      expect(input).not.toHaveProperty("backendId");
    }
    gateway.disconnect();
  });

  it("rejects drifted runtime authority and non-contiguous install progress", async () => {
    const transport = remoteTransport((method) => {
      if (method === "probeRemoteBackendRuntime") {
        return create(ProbeRemoteBackendRuntimeResponseSchema, {
          runtime: runtime({ targetRevision: { value: 8n } })
        });
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    vi.mocked(transport.stream).mockImplementation(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: AsyncIterable<any>) => {
      if (method.localName !== "installRemoteBackendRuntime") return response(method, idleStream(), true);
      const request = (await input[Symbol.asyncIterator]().next()).value;
      return response(method, (async function* () {
        yield create(InstallRemoteBackendRuntimeResponseSchema, {
          requestId: request.requestId,
          sequence: 2n,
          phase: RemoteBackendRuntimeInstallPhase.DOWNLOADING,
          runtime: runtime({ state: RemoteBackendRuntimeState.INSTALLING, canInstall: false, canReinstall: false, canUninstall: false }),
          observedAt: { seconds: 20n }
        });
      })(), true);
    });
    const gateway = createOrchestratorGateway(
      { id: "runtime-invalid", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => transport
    );
    await gateway.connect();

    await expect(gateway.probeRemoteBackendRuntime("target-one", "build-box", 7n, 4n))
      .rejects.toThrow("incomplete remote Backend runtime");
    await expect((async () => {
      for await (const _event of gateway.installRemoteBackendRuntime("target-one", "build-box", 7n, 4n, false)) {
        // Consume the stream so continuity validation runs.
      }
    })()).rejects.toThrow("invalid remote Backend runtime progress");
    gateway.disconnect();
  });

  it("requires a full initial Remote Host snapshot before accepting changes", async () => {
    const transport = remoteTransport(() => { throw new Error("Unexpected unary request"); });
    vi.mocked(transport.stream).mockImplementation(async (method: any) => response(method,
      method.localName === "watchRemoteHosts" ? (async function* () {
        yield create(WatchRemoteHostsResponseSchema, {
          sequence: 1n,
          update: { case: "change", value: { kind: RemoteHostChangeKind.UPSERTED, host: host() } }
        });
      })() : idleStream(), true));
    const gateway = createOrchestratorGateway(
      { id: "remote-watch", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => transport
    );
    await gateway.connect();
    await expect(gateway.watchRemoteHosts("target-one")[Symbol.asyncIterator]().next()).rejects.toThrow("initial Remote Host snapshot");
    gateway.disconnect();
  });

  it.each(["ticket", "upload"] as const)("retires a credential action during %s without continuing on a replacement connection", async (stage) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const submissions: unknown[] = [];
    const fetch = vi.fn(async () => {
      if (stage === "upload") { entered(); await pending; }
      return new Response(undefined, { status: 204 });
    });
    vi.stubGlobal("fetch", fetch);
    const transport = remoteTransport(async (method, input) => {
      if (method === "beginCredentialUpload") {
        if (stage === "ticket") { entered(); await pending; }
        return create(BeginCredentialUploadResponseSchema, { ticket: {
          ticketId: "original-ticket", relativeEndpoint: "/v1/credential-uploads/original-ticket", maximumBytes: 1024n
        } });
      }
      if (method === "submitOperation") {
        submissions.push(input);
        return create(SubmitOperationResponseSchema, { operation: { operationId: input.operationId, state: OperationState.SUCCEEDED } });
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const gateway = createOrchestratorGateway(
      { id: "remote-credential", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => transport
    );
    await gateway.connect();
    const action = gateway.saveCredential({ id: "key-reference", name: "Test key", kind: "sshPrivateKey", providerId: "", secret: "test-only-secret" });
    const outcome = action.then(() => undefined, (error: unknown) => error);
    await started;
    await gateway.connect();
    release();
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(stage === "ticket" ? 0 : 1);
    expect(submissions).toEqual([]);
    gateway.disconnect();
  });

  it("honors caller retirement after key upload without committing its reference", async () => {
    const caller = new AbortController();
    const submissions: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => {
      caller.abort();
      return new Response(undefined, { status: 204 });
    }));
    const transport = remoteTransport((method, input) => {
      if (method === "beginCredentialUpload") return create(BeginCredentialUploadResponseSchema, { ticket: {
        ticketId: "caller-ticket", relativeEndpoint: "/v1/credential-uploads/caller-ticket", maximumBytes: 1024n
      } });
      if (method !== "submitOperation") throw new Error(`Unexpected method: ${method}`);
      submissions.push(input);
      return create(SubmitOperationResponseSchema, { operation: { operationId: input.operationId, state: OperationState.SUCCEEDED } });
    });
    const gateway = createOrchestratorGateway(
      { id: "remote-caller", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => transport
    );
    await gateway.connect();
    await expect(gateway.saveCredential({ id: "key-reference", name: "Test key", kind: "sshPrivateKey", providerId: "", secret: "test-only-secret" }, caller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(submissions).toEqual([]);
    gateway.disconnect();
  });

  it.each(["provider", "voice"] as const)("fences the %s continuation after its credential upload has returned", async (consumer) => {
    const submissions: unknown[] = [];
    let tickets = 0;
    const transport = remoteTransport((method, input) => {
      if (method === "beginCredentialUpload") {
        tickets += 1;
        return create(BeginCredentialUploadResponseSchema, { ticket: {
          ticketId: "owned-ticket", relativeEndpoint: "/v1/credential-uploads/owned-ticket", maximumBytes: 1024n
        } });
      }
      if (method !== "submitOperation") throw new Error(`Unexpected method: ${method}`);
      submissions.push(input);
      return create(SubmitOperationResponseSchema, { operation: { operationId: input.operationId, state: OperationState.SUCCEEDED } });
    });
    const gateway = createOrchestratorGateway(
      { id: "credential-consumer", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", {}, () => transport
    );
    await gateway.connect();
    vi.stubGlobal("fetch", vi.fn(async () => {
      const response = new Response(undefined, { status: 204 });
      Object.defineProperty(response, "ok", { get: () => { gateway.disconnect(); return true; } });
      return response;
    }));
    const action = consumer === "provider"
      ? gateway.saveProviderCredentialSurface("backend", "provider", "apiKey", "test-only-secret")
      : gateway.updateVoiceInputServiceSettings({
          enabled: true, protocol: "openAiCompatibleBatch", endpoint: "https://voice.example/transcribe", model: "model", resourceId: "", keyless: false,
          secret: "test-only-secret", fallbackSecret: "test-only-fallback", fallbackEnabled: true,
          fallbackProtocol: "openAiCompatibleBatch", fallbackEndpoint: "https://voice.example/fallback", fallbackModel: "fallback", fallbackResourceId: "", fallbackKeyless: false,
          refinementEnabled: false, expectedRevision: 1n
        });
    await expect(action).rejects.toMatchObject({ name: "AbortError" });
    expect(tickets).toBe(1);
    expect(submissions).toEqual([]);
    gateway.disconnect();
  });

  it("submits an ordinary text question without opening or uploading through a credential channel", async () => {
    const methods: string[] = [];
    const submissions: any[] = [];
    let snapshot: AppSnapshot | undefined;
    const transport = remoteTransport((method, input) => {
      methods.push(method);
      if (method !== "submitOperation") throw new Error(`Unexpected method: ${method}`);
      submissions.push(input);
      return create(SubmitOperationResponseSchema, {
        operation: { operationId: input.operationId, state: OperationState.SUCCEEDED }
      });
    }, { interactions: [{
      interactionId: "question", sessionId: "task", kind: InteractionKind.QUESTION, state: InteractionState.PENDING,
      generation: 4n,
      request: { case: "question", value: { title: "Release notes", fields: [{
        fieldId: "notes", label: "Notes", required: true, input: { case: "text", value: { multiline: true } }
      }] } }
    }] });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const gateway = createOrchestratorGateway(
      { id: "question-answer", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key", { onSnapshot: (value) => { snapshot = value; } }, () => transport
    );
    await gateway.connect();
    await gateway.resolveInteraction(snapshot!.interactions[0]!, {
      kind: "question",
      answers: { notes: { kind: "text", value: "Ready" } }
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(methods).not.toContain("beginCredentialUpload");
    expect(methods.filter((method) => method === "submitOperation")).toHaveLength(1);
    expect(submissions[0]?.mutation?.payload?.value?.resolution?.decision).toMatchObject({
      case: "question",
      value: { answers: [{ fieldId: "notes", value: { case: "text", value: "Ready" } }] }
    });
    gateway.disconnect();
  });

  it("fails closed on an incomplete private-key projection", async () => {
    const transport = remoteTransport((method) => {
      if (method === "listRemoteHosts") {
        return create(ListRemoteHostsResponseSchema, {
          hosts: [host({ credentialReferenceId: undefined })],
          page: { totalSize: 1n }
        });
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const gateway = createOrchestratorGateway(
      { id: "remote-malformed", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318" , serverId: "server-test" },
      "auth-key",
      {},
      () => transport
    );
    await gateway.connect();
    await expect(gateway.listRemoteHosts("target-one")).rejects.toThrow("inconsistent Remote Host authentication");
    gateway.disconnect();
  });

  it.each([undefined, { value: 0n }])("fails closed without a current auto-connect revision (%s)", async (autoConnectRevision) => {
    const gateway = createOrchestratorGateway(
      { id: "remote-auto-connect-malformed", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key",
      {},
      () => remoteTransport((method) => {
        if (method !== "listRemoteHosts") throw new Error(`Unexpected method: ${method}`);
        return create(ListRemoteHostsResponseSchema, {
          hosts: [host({ autoConnectRevision })],
          page: { totalSize: 1n }
        });
      })
    );
    await gateway.connect();
    await expect(gateway.listRemoteHosts("target-one")).rejects.toThrow("incomplete Remote Host");
    gateway.disconnect();
  });

  it("fails closed without an explicit auto-connect value", async () => {
    const gateway = createOrchestratorGateway(
      { id: "remote-auto-connect-value-malformed", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318", serverId: "server-test" },
      "auth-key",
      {},
      () => remoteTransport((method) => {
        if (method !== "listRemoteHosts") throw new Error(`Unexpected method: ${method}`);
        return create(ListRemoteHostsResponseSchema, {
          hosts: [host({ autoConnect: undefined })],
          page: { totalSize: 1n }
        });
      })
    );
    await gateway.connect();
    await expect(gateway.listRemoteHosts("target-one")).rejects.toThrow("incomplete Remote Host");
    gateway.disconnect();
  });

  it("collects every Remote Host page and rejects a cyclic cursor without publishing a partial catalog", async () => {
    const pageTokens: string[] = [];
    const transport = remoteTransport((method, input) => {
      if (method !== "listRemoteHosts") throw new Error(`Unexpected method: ${method}`);
      pageTokens.push(input.page.pageToken);
      return input.page.pageToken === ""
        ? create(ListRemoteHostsResponseSchema, {
            hosts: [host({ hostId: "build-a", hostname: "a.internal" })],
            page: { nextPageToken: "page-2", totalSize: 2n }
          })
        : create(ListRemoteHostsResponseSchema, {
            hosts: [host({ hostId: "build-b", hostname: "b.internal" })],
            page: { totalSize: 2n }
          });
    });
    const gateway = createOrchestratorGateway(
      { id: "remote-pages", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318" , serverId: "server-test" },
      "auth-key",
      {},
      () => transport
    );
    await gateway.connect();

    await expect(gateway.listRemoteHosts("target-one")).resolves.toMatchObject([
      { id: "build-a" },
      { id: "build-b" }
    ]);
    expect(pageTokens).toEqual(["", "page-2"]);
    gateway.disconnect();

    let calls = 0;
    const cyclicGateway = createOrchestratorGateway(
      { id: "remote-cycle", deviceId: "device-test", name: "Browser", origin: "http://127.0.0.1:4318" , serverId: "server-test" },
      "auth-key",
      {},
      () => remoteTransport((method) => {
        if (method !== "listRemoteHosts") throw new Error(`Unexpected method: ${method}`);
        calls += 1;
        return create(ListRemoteHostsResponseSchema, {
          hosts: [host()],
          page: { nextPageToken: "loop", totalSize: 2n }
        });
      })
    );
    await cyclicGateway.connect();
    await expect(cyclicGateway.listRemoteHosts("target-one")).rejects.toThrow("cyclic Remote Host catalog page token");
    expect(calls).toBe(2);
    cyclicGateway.disconnect();
  });
});

type RemoteSnapshotFields = Pick<MessageInitShape<typeof SnapshotSchema>, "interactions" | "targets">;
function remoteTransport(handler: (method: string, input: any) => unknown,
  snapshotFields: RemoteSnapshotFields | (() => Promise<RemoteSnapshotFields>) = {}): Transport {
  return {
    unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      if (method.localName === "getSnapshot") {
        return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, {
            generation: 1n,
            resumeCursor: { generation: 1n, sequence: 0n },
            targets: [{
              targetId: "target-one",
              backendId: "pi",
              displayName: "Project",
              workspaceId: "workspace-one",
              version: { revision: { value: 7n } },
              location: { kind: { case: "sshHost", value: {
                hostTargetId: "target-one", hostId: "build-box", workspaceRootDisplay: "/srv/project"
              } } }
            }],
            ...typeof snapshotFields === "function" ? await snapshotFields() : snapshotFields
          })
        }));
      }
      return response(method, await handler(method.localName, input));
    }),
    stream: vi.fn(async (method: any) => response(method, idleStream(), true))
  } as unknown as Transport;
}

function host(patch: Record<string, unknown> = {}): any {
  return {
    targetId: "target-one",
    hostId: "build-box",
    hostname: "build.internal",
    port: 22,
    user: "joko",
    source: RemoteHostSource.MANUAL,
    authenticationMode: RemoteHostAuthenticationMode.PRIVATE_KEY,
    credentialReferenceId: "ssh-key-reference",
    trust: {
      algorithm: "ssh-ed25519",
      sha256Fingerprint: "SHA256:public-fingerprint",
      pinnedAt: { seconds: 10n, nanos: 0 }
    },
    status: {
      state: RemoteHostStatus.FAILED,
      changedAt: { seconds: 11n, nanos: 0 },
      failure: { code: RemoteHostFailureCode.HOST_KEY_CHANGED, retryable: false }
    },
    autoConnect: false,
    autoConnectRevision: { value: 2n },
    revision: { value: 4n },
    ...patch
  };
}

function runtime(patch: Record<string, unknown> = {}): any {
  return {
    targetId: "target-one",
    hostId: "build-box",
    displayName: "Codex",
    expectedVersion: "0.177.0",
    installedVersion: "0.177.0",
    state: RemoteBackendRuntimeState.READY,
    canInstall: false,
    canReinstall: true,
    canUninstall: true,
    observedAt: { seconds: 12n, nanos: 0 },
    targetRevision: { value: 7n },
    hostRevision: { value: 4n },
    ...patch
  };
}

function response(method: any, message: unknown, stream = false): any {
  return { stream, service: method.parent, method, header: new Headers(), trailer: new Headers(), message };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}
