import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { link, mkdir, open, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { dirname, join, posix as remotePath, win32, type PlatformPath } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

import {
  createPiAdapter,
  MANAGED_SUBAGENT_NODE_ENV,
  MANAGED_SUBAGENT_RUNNER_FILE_NAME,
  PUBLISHED_PI_LOCAL_CLI,
  PUBLISHED_PI_PACKAGE_ROOT,
  type PiProcessHandle,
  type PiProcessSpec
} from "@joko/adapter-pi";
import { assertManagedBridgeHandshake, provisionManagedBridge } from "@joko/adapter-pi/testing";
import type { AdapterContext, NativeSessionDerivationLifecycle, RemoteWorkspaceBinding } from "@joko/core";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import type {
  RemoteDirectoryEntry,
  RemoteFileReadRequest,
  RemoteFileStat,
  RemoteFileTransportPort,
  RemoteFileWriteRequest,
  RemoteProcessHandle,
  RemoteProcessStartRequest,
  RemoteSshTransportLease
} from "@joko/remote-ssh";
import { OperationalStore, OperationPreviouslyFailedError } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MULTILINGUAL_FIXTURES } from "./i18n/multilingual-fixtures.js";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import type { RemoteHostRegistry } from "./remote-host-registry.js";
import { REMOTE_PI_BROKER_SOURCE_SHA256 } from "./remote-pi-broker-source.js";
import type { RemoteWorkspaceAuthority } from "./remote-execution-router.js";
import { RemotePiProcessFactory, syncRemotePiMirror } from "./remote-pi-process.js";
import { SessionHost } from "./session-host.js";

const temporaryDirectories: string[] = [];

const TEST_REMOTE_WORKSPACE = Object.freeze({
  kind: "ssh",
  hostTargetId: "target-a",
  hostId: "host-a",
  workspaceRoot: "/workspace"
} satisfies RemoteWorkspaceBinding);

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("RemotePiProcessFactory", () => {
  it.each(["files", "bytes"] as const)("shares the existing Pi mirror %s limit across nested sessions and artifacts", async limit => {
    const directory = await mkdtemp(join(tmpdir(), "joko-remote-pi-mirror-limit-"));
    temporaryDirectories.push(directory);
    const files = new PiMemoryRemoteFiles();
    await files.write({ path: "/sessions/nested/native.jsonl", content: Buffer.from("one"), createParents: true });
    await files.write({ path: "/artifacts/notes.txt", content: Buffer.from("two"), createParents: true });
    const read = vi.spyOn(files, "read");
    const budget = { files: limit === "files" ? 19_999 : 0, bytes: limit === "bytes" ? 128 * 1024 * 1024 - 4 : 0, directories: 0 };
    const sessions = join(directory, "sessions"), artifacts = join(directory, "artifacts");
    await syncRemotePiMirror(files, "/sessions", sessions, "sessions", budget);
    expect(await readFile(join(sessions, "nested", "native.jsonl"), "utf8")).toBe("one");
    await expect(syncRemotePiMirror(files, "/artifacts", artifacts, "artifacts", budget)).rejects.toThrow();
    if (limit === "files") expect(read).toHaveBeenCalledTimes(1);
    else expect(read).toHaveBeenLastCalledWith({ path: "/artifacts/notes.txt", maximumBytes: 1 });
    expect(await readdir(artifacts)).toEqual([]);
  });

  it("keeps a retired native Session out of the active Pi mirror on repeated synchronization", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-remote-pi-retired-mirror-"));
    temporaryDirectories.push(directory);
    const files = new PiMemoryRemoteFiles();
    const saved = "/remote/.trash-" + "c".repeat(64);
    await files.write({ path: saved, content: Buffer.from("retired"), createParents: true });
    await files.write({ path: "/remote/active.jsonl", content: Buffer.from("active"), createParents: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      await syncRemotePiMirror(files, "/remote", directory, "sessions");
      expect(await readdir(directory)).toEqual(["active.jsonl"]);
      expect(await readFile(join(directory, "active.jsonl"), "utf8")).toBe("active");
      expect(Buffer.from(await files.read({ path: saved, maximumBytes: 16 })).toString()).toBe("retired");
    }
  });

  it.each(["sessions", "artifacts"] as const)("removes just its private temporary file when Pi %s mirror publication fails", async kind => {
    const directory = await mkdtemp(join(tmpdir(), "joko-remote-pi-mirror-retry-"));
    temporaryDirectories.push(directory);
    const name = kind === "sessions" ? "native.jsonl" : "notes.txt";
    const files = new PiMemoryRemoteFiles();
    await files.write({ path: `/remote/${name}`, content: Buffer.from("original"), createParents: true });
    const destination = join(directory, name);
    await mkdir(destination);
    await writeFile(join(destination, "existing.txt"), "keep");
    await expect(syncRemotePiMirror(files, "/remote", directory, kind)).rejects.toThrow();
    expect(await readdir(directory)).toEqual([name]);
    expect(await readFile(join(destination, "existing.txt"), "utf8")).toBe("keep");
    await rename(destination, join(directory, "retained"));
    await syncRemotePiMirror(files, "/remote", directory, kind);
    expect(await readFile(destination, "utf8")).toBe("original");
  });

  it.each([1, 2])("leaves SSH runtime files untouched when the original Owner is revoked during workspace preflight %s", async (preflight) => {
    const directory = await mkdtemp(join(tmpdir(), "joko-remote-pi-create-authority-"));
    temporaryDirectories.push(directory);
    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const open = vi.fn(async () => { throw new Error("The retired creation reached SSH process startup."); });
    const capabilities = { commandExecution: false, processStreaming: true, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false };
    const registry = { transports: async () => ({ host: {}, lease: { capabilities, files, processes: { open } } }) } as unknown as RemoteHostRegistry;
    const factory = remoteFactory(registry, join(directory, "authority"));
    const store = new OperationalStore(join(directory, "store.db"));
    const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"),
      repository: new OperationalArtifactRepository(store), ingestRoots: [directory] });
    const adapter = createPiAdapter({ agentHome: join(directory, "agent-home"), sessionRoot: join(directory, "sessions"),
      versionProbe: async () => "pi 99.1.0", includeManagedSubagentTools: () => false,
      providers: [{ id: "local", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", keyless: true,
        models: [{ id: "test-model", contextWindow: 32_768, maxTokens: 4_096 }] }],
      validateRemoteWorkspace: (target, signal) => factory.validate(target.remoteWorkspace!, signal), processFactory: factory.create });
    const host = new SessionHost(store, artifacts, [adapter]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      await artifacts.initialize();
      await host.initialize();
      const target = { id: TEST_REMOTE_WORKSPACE.hostTargetId, backendId: "pi", workspaceRoot: "/workspace",
        displayName: "Remote project", remoteWorkspace: TEST_REMOTE_WORKSPACE, managed: true, trusted: true };
      await host.registerTarget(target);
      const connection = store.createConnection({ id: "original-owner", name: "Original", authKeyDigest: "original-digest" });
      const healthy = store.createConnection({ id: "other-owner", name: "Other", authKeyDigest: "other-digest" });
      const stat = files.stat.bind(files);
      const reached = vi.fn();
      let workspaceReads = 0;
      vi.spyOn(files, "stat").mockImplementation(async (path) => {
        const result = await stat(path);
        if (path === "/workspace" && ++workspaceReads === preflight) { reached(); await gate; }
        return result;
      });
      const mkdirRemote = vi.spyOn(files, "mkdir"), writeRemote = vi.spyOn(files, "write");
      const operationId = "revoked-ssh-pi-create";
      const creation = host.createSession({ operationId, connection, targetId: target.id, title: "Remote task",
        providerId: "local", modelId: "test-model", fastMode: false, permissionMode: "ask", planMode: false });
      pending = creation.catch(() => undefined);
      await vi.waitFor(() => expect(reached).toHaveBeenCalledOnce());
      store.revokeDevice(connection.deviceId);
      release();
      await expect(creation).rejects.toBeInstanceOf(OperationPreviouslyFailedError);
      expect(store.getOperation(operationId).status).toBe("failed");
      expect(store.listSessions()).toEqual([]);
      expect(mkdirRemote).not.toHaveBeenCalled();
      expect(writeRemote).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(store.authorizeConnection(healthy.id, healthy.authKeyDigest).id).toBe(healthy.id);
    } finally { release(); await pending; await host.dispose(); store.close(); }
  });

  it.each(["cleanup", "unknown", "adopt"] as const)("keeps the exact remote navigation receipt across restart for %s", async (outcome) => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-navigation-"));
    temporaryDirectories.push(fixture);
    const sessions = join(fixture, "sessions");
    const runtime = join(fixture, "runtime");
    await Promise.all([mkdir(sessions), mkdir(runtime)]);
    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    await seedRemoteNativeSession(files, testNativeSession());
    const bridge = new ManualRemoteProcess();
    const processRequests: RemoteProcessStartRequest[] = [];
    const registry = { transports: async () => ({ host: {}, lease: {
      capabilities: { commandExecution: true, processStreaming: true, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false },
      files, processes: { open: async (request: RemoteProcessStartRequest) => {
        processRequests.push(request);
        return request.args[1] === "kill" ? new ManualRemoteProcess() : bridge;
      } }
    } }) } as unknown as RemoteHostRegistry;
    const operationId = `navigation-${outcome}`;
    const sourceBinding = { opaqueRef: join(sessions, "native.jsonl"), nativeSessionId: "native", generation: 1 };
    const binding = { opaqueRef: join(sessions, "replacement.jsonl"), nativeSessionId: "replacement", generation: 2 };
    const shadowSessionId = `navigate-shadow-${createHash("sha256").update(operationId).digest("hex")}`;
    const target = { id: "target-a", backendId: "pi", workspaceRoot: "/workspace", remoteWorkspace: TEST_REMOTE_WORKSPACE,
      displayName: "Remote", trusted: true, managed: true };
    const context = { operationId, sessionId: "source-session", target, signal: new AbortController().signal } as AdapterContext;
    const lifecycle: NativeSessionDerivationLifecycle & { binding: typeof binding } = { operationId, kind: "navigate",
      sourceSessionId: context.sessionId, sessionId: context.sessionId, sourceBinding, binding, sourceTarget: target, target };
    const authorityRoot = join(fixture, "authority");
    const factory = remoteFactory(registry, authorityRoot);
    await factory.navigationOwner.prepare({ context, binding, sourceBinding, shadowSessionId, localSessionsRoot: sessions });
    await expect(factory.navigationOwner.prepare({ context, binding, sourceBinding, shadowSessionId, localSessionsRoot: sessions })).rejects.toThrow("cannot be replayed");
    const receiptPath = join(authorityRoot, "navigation", `${createHash("sha256").update(operationId).digest("hex")}.json`);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, any>;
    expect(receipt).toMatchObject({ operationId, sourceBinding, binding, shadowSessionId, state: "prepared", shadowStarted: false });
    expect(files.text(receipt.remoteSessionPath)).toContain('"id":"replacement"');
    let mapped: PiProcessHandle | undefined;
    if (outcome !== "cleanup") {
      await factory.navigationOwner.beginShadow(context);
      if (outcome === "adopt") {
        const cli = join(fixture, "pi-cli.mjs");
        const control = join(runtime, "control.json");
        await Promise.all([writeFile(cli, "export {};"), writeFile(control, '{"generation":2}'),
          writeFile(binding.opaqueRef, `${JSON.stringify({ type: "session", version: 3, id: "replacement", timestamp: new Date(0).toISOString(), cwd: "/workspace" })}\n`)]);
        mapped = await factory.create({ command: process.execPath, args: [cli, "--session", binding.opaqueRef], cwd: "/workspace",
          env: { JOKO_PI_TARGET_ID: "target-a", JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
            JOKO_PI_REMOTE_RECOVERY_IDENTITY: testRecoveryIdentity(shadowSessionId, "target-a", TEST_REMOTE_WORKSPACE),
            JOKO_PI_GENERATION: "2", JOKO_PI_CONTROL_FILE: control, PI_CODING_AGENT_SESSION_DIR: sessions }, remoteWorkspace: TEST_REMOTE_WORKSPACE });
      }
    }
    const restarted = remoteFactory(registry, authorityRoot);
    if (outcome === "unknown") {
      await expect(restarted.navigationOwner.cleanup(lifecycle, context.signal)).rejects.toThrow("retirement is uncertain");
      expect(files.has(receipt.remoteSessionPath)).toBe(true);
      expect(processRequests).toHaveLength(0);
    } else {
      if (outcome === "adopt") {
        await restarted.navigationOwner.adopt(lifecycle, context.signal);
        expect(processRequests.filter((request) => request.args[1] === "kill")).toHaveLength(1);
        expect(files.has(receipt.remoteSessionPath)).toBe(true);
        await restarted.navigationOwner.adopt(lifecycle, context.signal);
        expect(processRequests.filter((request) => request.args[1] === "kill")).toHaveLength(1);
        const terminal = new Promise<void>((resolveExit) => mapped!.once("exit", () => resolveExit()));
        bridge.stdout.write(testFrame(4, 1, terminalContent(0, null))); bridge.complete(0); await terminal;
      } else {
        await restarted.navigationOwner.cleanup(lifecycle, context.signal);
        await restarted.navigationOwner.cleanup(lifecycle, context.signal);
        expect(files.has(receipt.remoteSessionPath)).toBe(false);
      }
      expect(JSON.parse(await readFile(receiptPath, "utf8")).state).toBe(outcome === "adopt" ? "adopted" : "cleaned");
    }
    expect(files.text(files.paths.join(receipt.remoteSessionsRoot, "native.jsonl"))).toBe(testNativeSession());
  });
  it.each(["ready", "handshake disconnected", "unbound authority", "hardlinked custom CLI"] as const)("routes a Win32 Device-peer Pi broker through the reserved Node locator with native target paths (%s)", async state => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-peer-win32-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime");
    const sessions = join(fixture, "sessions");
    const control = join(runtime, "control.json");
    const cli = join(fixture, "pi-cli.mjs");
    await mkdir(runtime, { recursive: true });
    await mkdir(sessions, { recursive: true });
    await writeFile(control, JSON.stringify({ generation: 1 }), { mode: 0o600 });
    await writeFile(cli, "export {};", { mode: 0o600 });

    const binding = {
      kind: "device_peer" as const,
      controllerDeviceId: "controller-device",
      targetDeviceId: "windows-device",
      workspaceRoot: "C:\\Joko\\Workspace"
    };
    const files = new PiMemoryRemoteFiles("win32");
    await files.mkdir(binding.workspaceRoot, { recursive: true });
    await files.mkdir("C:\\Users\\maker", { recursive: true });
    const requests: RemoteProcessStartRequest[] = [];
    const remoteProcess = new SignalOnlyRemoteProcess({ mismatchedAuthority: state === "unbound authority" });
    const controlProcess = new ManualRemoteProcess();
    const authorityRoot = join(fixture, "authority");
    const store: Pick<OperationalStore, "getTarget"> = {
      getTarget: () => ({ descriptor: { id: "target-peer", remoteWorkspace: binding } })
    } as unknown as Pick<OperationalStore, "getTarget">;
    const factory = new RemotePiProcessFactory({
      authorityRoot,
      store,
      remoteExecution: {
        workspace: async () => ({
          kind: "device_peer" as const,
          binding,
          executionIdentity: "peer-execution",
          authorityIdentity: "peer-authority",
          pathStyle: "win32" as const,
          files,
          processes: {
            open: async (request) => {
              requests.push(request);
              return request.args[1] === "kill" ? controlProcess : remoteProcess;
            }
          },
          assertCurrent: () => undefined,
          assertFilesCurrent: () => undefined,
          assertForwardingCurrent: () => undefined
        })
      }
    });
    const recoveryIdentity = testRecoveryIdentity("peer-session", "target-peer", binding);
    if (state === "hardlinked custom CLI") await link(cli, join(fixture, "another.mjs"));
    if (state === "handshake disconnected") {
      remoteProcess.stdin.once("data", () => remoteProcess.emit("error", new Error("Device stream closed")));
    }
    const opening = factory.create({
      command: process.execPath,
      args: [cli],
      cwd: binding.workspaceRoot,
      env: {
        JOKO_PI_TARGET_ID: "target-peer",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "bridge-token-peer",
        JOKO_PI_CONTROL_FILE: control,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: binding
    });
    if (state === "hardlinked custom CLI") {
      await expect(opening).rejects.toThrow("unsafe file type or link count");
      expect(requests).toHaveLength(0);
      return;
    }
    if (state === "unbound authority" || state === "handshake disconnected") {
      await expect(opening).rejects.toThrow(state === "unbound authority"
        ? "authority control did not bind its returned envelope" : "Remote Pi authority handshake transport failed");
      expect(remoteProcess.signals).toEqual(["SIGKILL"]);
      expect(requests).toHaveLength(1);
      return;
    }
    const mapped = await opening;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      executable: DEVICE_PEER_RUNTIME_EXECUTABLES.node,
      cwd: binding.workspaceRoot
    });
    expect(requests[0]!.args.slice(0, 3)).toEqual([
      expect.stringMatching(/^C:\\Users\\maker\\\.joko\\pi-broker\\broker-[a-f0-9]{64}\.mjs$/u),
      "bridge",
      "C:\\Users\\maker\\.joko\\pi-broker"
    ]);
    const bootstrap = JSON.parse(remoteProcess.input[0]!.toString("utf8")) as Record<string, unknown>;
    expect(bootstrap).toMatchObject({ executable: "node", cwd: binding.workspaceRoot });
    expect(bootstrap.runtimeRoot).toMatch(/^C:\\Users\\maker\\\.joko\\runtime\\[a-f0-9]{32}$/u);
    expect((bootstrap.args as string[])[0]).toMatch(
      /^C:\\Users\\maker\\\.joko\\runtime\\[a-f0-9]{32}\\assets\\[a-f0-9]{64}-pi-cli\.mjs$/u
    );
    mapped.kill("SIGKILL");
    await waitUntil(() => requests.length === 2);
    expect(requests[1]).toMatchObject({
      executable: DEVICE_PEER_RUNTIME_EXECUTABLES.node,
      args: [
        expect.stringMatching(/^C:\\Users\\maker\\\.joko\\pi-broker\\broker-[a-f0-9]{64}\.mjs$/u),
        "kill",
        "C:\\Users\\maker\\.joko\\pi-broker"
      ],
      cwd: binding.workspaceRoot
    });
    expect(requests.every((request) => request.cwd === binding.workspaceRoot)).toBe(true);
    const exited = new Promise<void>((resolve) => {
      mapped.once("exit", () => resolve());
    });
    remoteProcess.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    remoteProcess.stdout.end();
    remoteProcess.stderr.end();
    remoteProcess.complete(0);
    await exited;
  });
  it("installs the broker, sends secrets only in its bounded bootstrap, maps paths, and retains attachable state", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime");
    const agentHome = join(fixture, "agent-home");
    const sessions = join(agentHome, "sessions");
    const managedRunRoot = join(agentHome, "subagent-runs");
    await mkdir(runtime, { recursive: true });
    await mkdir(sessions, { recursive: true });
    await mkdir(managedRunRoot, { recursive: true });
    const control = join(runtime, "control.json");
    const retryControl = join(runtime, "silent-encrypted-retry.json");
    const descriptor = join(runtime, "mcp.json");
    const cli = join(fixture, "pi-cli.mjs");
    const managedSupport = join(runtime, "managed-support");
    const managedExtension = join(managedSupport, "joko-managed-subagent.ts");
    const managedRunner = join(managedSupport, MANAGED_SUBAGENT_RUNNER_FILE_NAME);
    await mkdir(managedSupport, { recursive: true });
    await Promise.all([
      writeFile(control, JSON.stringify({ generation: 1 }), { mode: 0o600 }),
      writeFile(retryControl, JSON.stringify({ format: 1, generation: 1, enabled: false }), { mode: 0o600 }),
      writeFile(descriptor, JSON.stringify({ endpoint: "http://127.0.0.1:39471/rpc" }), { mode: 0o600 }),
      writeFile(cli, "export {};", { mode: 0o600 }),
      writeFile(managedExtension, "export const extension = true;\n", { mode: 0o600 }),
      writeFile(managedRunner, "module.exports = { runner: true };\n", { mode: 0o600 })
    ]);

    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    let releaseAuthorityCommit!: () => void;
    const authorityCommitGate = new Promise<void>((resolveCommit) => {
      releaseAuthorityCommit = resolveCommit;
    });
    const remoteProcess = new ManualRemoteProcess({ authorityCommitGate });
    const managedStoreOperations: Record<string, unknown>[] = [];
    let pagination: { wrongRevision: boolean } | undefined;
    let processRequest: RemoteProcessStartRequest | undefined;
    let forwardClosed = false;
    const lease: RemoteSshTransportLease = {
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: true,
        interactiveTerminal: false
      },
      files,
      processes: {
        open: async (request) => {
          if (request.args[1] === "store") {
            return new ManagedStoreRemoteProcess(managedStoreOperations, pagination);
          }
          processRequest = request;
          return remoteProcess;
        }
      },
      forwarding: {
        open: async () => { throw new Error("Direct forwarding was not expected."); },
        listen: async (request) => {
          expect(request).toMatchObject({ localDestinationHost: "127.0.0.1", localDestinationPort: 39471 });
          return {
            remoteHost: "127.0.0.1",
            remotePort: 41234,
            close: async () => { forwardClosed = true; }
          };
        }
      }
    };
    const scopes: Array<readonly [string, string]> = [];
    const registry = {
      list: () => [{ targetId: "target-a", id: "host-a" }],
      boundHost: () => ({ targetId: "target-a", id: "host-a" }),
      transports: async (targetId: string, hostId: string) => {
        scopes.push([targetId, hostId]);
        return { host: {}, lease };
      }
    } as unknown as RemoteHostRegistry;
    const authorityRoot = join(fixture, "authority");
    const managedAuthority = { targetTrusted: true, executionCurrent: true };
    const factory = remoteFactory(registry, authorityRoot, managedAuthority);
    const secret = "runtime-only-provider-secret";
    const nativeAuthReservationToken = "r".repeat(43);
    const productSessionId = "11111111-1111-4111-8111-111111111111";
    const recoveryIdentity = testRecoveryIdentity(productSessionId, "target-a", TEST_REMOTE_WORKSPACE);
    const spec: PiProcessSpec = {
      command: process.execPath,
      args: [cli, "--mode", "rpc", "--extension", managedExtension],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "bridge-token-a",
        JOKO_PI_CONTROL_FILE: control,
        JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE: retryControl,
        JOKO_PI_MCP_DESCRIPTOR_FILE: descriptor,
        PI_CODING_AGENT_SESSION_DIR: sessions,
        JOKO_PI_SUBAGENT_RUN_ROOT: managedRunRoot,
        JOKO_PI_PRODUCT_SESSION_ID: productSessionId,
        [MANAGED_SUBAGENT_NODE_ENV]: process.execPath,
        JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN: nativeAuthReservationToken,
        PROVIDER_RUNTIME_KEY: secret
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    };

    let factoryResolved = false;
    const creating = Promise.resolve(factory.create(spec)).then((value: PiProcessHandle) => {
      factoryResolved = true;
      return value;
    });
    await waitUntil(() => remoteProcess.authorityCommits.length === 1);
    expect(factoryResolved).toBe(false);
    const [provisionalAuthorityFile] = await readdir(authorityRoot);
    expect(provisionalAuthorityFile).toMatch(/^[a-f0-9]{32}\.json$/u);
    const provisionalAuthority = JSON.parse(
      await readFile(join(authorityRoot, provisionalAuthorityFile!), "utf8")
    ) as Record<string, any>;
    expect(remoteProcess.authorityCommits[0]).toMatchObject({
      format: 1,
      identity: provisionalAuthority.authority.identity,
      epoch: provisionalAuthority.authority.epoch,
      authorityDigest: createHash("sha256")
        .update(JSON.stringify(provisionalAuthority.authority))
        .digest("hex"),
      attestation: provisionalAuthority.authority.attestation
    });
    releaseAuthorityCommit();
    const mapped = await creating;
    expect(scopes).toEqual([["target-a", "host-a"]]);
    expect(processRequest).toMatchObject({ executable: "node", cwd: "/home/maker" });
    expect(processRequest?.args).toEqual([
      `/home/maker/.joko/pi-broker/broker-${REMOTE_PI_BROKER_SOURCE_SHA256}.mjs`,
      "bridge",
      "/home/maker/.joko/pi-broker",
      expect.stringMatching(/^[a-f0-9]{32}$/u),
      expect.stringMatching(/^[a-f0-9]{64}$/u),
      expect.stringMatching(/^[a-f0-9-]{36}$/u)
    ]);
    expect(processRequest?.env).toEqual({ JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 });
    const bootstrap = JSON.parse(remoteProcess.input[0]!.toString("utf8")) as {
      executable: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
      relay: { port: number; descriptorPath: string; descriptor: Record<string, unknown> };
      authority: { trustedRunnerScriptSha256: string };
      currentNativeAuthReservationToken: string;
    };
    expect(bootstrap).toMatchObject({ executable: "node", cwd: "/workspace" });
    expect(bootstrap.args[0]).toMatch(/^\/home\/maker\/\.joko\/runtime\/[a-f0-9]{32}\/assets\//u);
    expect(bootstrap.env.PROVIDER_RUNTIME_KEY).toBe(secret);
    expect(bootstrap.env[MANAGED_SUBAGENT_NODE_ENV]).toBe("<joko-broker-node-executable>");
    expect(bootstrap.env.JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN)
      .toBe("<joko-broker-native-auth-reservation>");
    expect(bootstrap.currentNativeAuthReservationToken).toBe(nativeAuthReservationToken);
    const remoteManagedRunRoot = bootstrap.env.JOKO_PI_SUBAGENT_RUN_ROOT!;
    expect(remoteManagedRunRoot).toMatch(
      /^\/home\/maker\/\.joko\/subagent-runs\/[a-f0-9]{32}$/u
    );
    expect(remoteManagedRunRoot).not.toContain("/runtime/");
    expect(files.has(remoteManagedRunRoot)).toBe(true);
    expect(bootstrap.authority.trustedRunnerScriptSha256).toBe(
      createHash("sha256").update("module.exports = { runner: true };\n").digest("hex")
    );
    const remoteExtension = bootstrap.args[bootstrap.args.indexOf("--extension") + 1]!;
    expect(files.text(remotePath.join(remotePath.dirname(remoteExtension), MANAGED_SUBAGENT_RUNNER_FILE_NAME)))
      .toBe("module.exports = { runner: true };\n");
    expect(bootstrap.relay).toMatchObject({ port: 41234 });
    expect(bootstrap.relay.descriptor).toMatchObject({ endpoint: "http://127.0.0.1:41234/rpc" });
    expect(files.text(`/home/maker/.joko/pi-broker/broker-${REMOTE_PI_BROKER_SOURCE_SHA256}.mjs`)).not.toContain(secret);
    expect(files.allText()).not.toContain(secret);
    expect(files.allText()).not.toContain(nativeAuthReservationToken);

    const remoteControl = bootstrap.env.JOKO_PI_CONTROL_FILE!;
    const remoteRetryControl = bootstrap.env.JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE!;
    const retired = AbortSignal.abort(new Error("SSH project retired"));
    await expect(mapped.flushRuntimeControl!(retired)).rejects.toThrow("SSH project retired");
    for (const approvedRoots of [[{ path: "/srv/Docs", access: "read_write" }], []]) {
      const replacement = control + ".replacement";
      await writeFile(replacement, JSON.stringify({ generation: 1, approvedRoots }), { mode: 0o600 });
      await rename(replacement, control);
      await mapped.flushRuntimeControl!(new AbortController().signal);
      expect(JSON.parse(files.text(remoteControl))).toMatchObject({ generation: 1, approvedRoots });
      expect(await files.stat(remoteControl)).toMatchObject({ mode: 0o600 });
    }
    expect(JSON.parse(files.text(remoteRetryControl))).toMatchObject({ format: 1, generation: 1, enabled: false });
    for (const [index, enabled] of [true, false, true].entries()) {
      const temporary = `${retryControl}.${index}.tmp`;
      await writeFile(temporary, JSON.stringify({ format: 1, generation: 1, enabled }), { mode: 0o600 });
      await rename(temporary, retryControl);
      await waitUntil(() => JSON.parse(files.text(remoteRetryControl)).enabled === enabled);
      expect(JSON.parse(files.text(remoteRetryControl))).toEqual({ format: 1, generation: 1, enabled });
    }
    expect(await files.stat(remoteRetryControl)).toMatchObject({ mode: 0o600 });
    expect(scopes).toEqual([["target-a", "host-a"]]);
    mapped.stdin.write(`${JSON.stringify({ control })}\n`);
    await waitUntil(() => remoteProcess.input.some((entry, index) => index > 0 && decodeTestFrame(entry).type === 1));
    const inbound = remoteProcess.input.find((entry, index) => index > 0 && decodeTestFrame(entry).type === 1)!;
    expect(JSON.parse(decodeTestFrame(inbound).content.toString("utf8"))).toEqual({ control: remoteControl });

    const remoteSessions = bootstrap.env.PI_CODING_AGENT_SESSION_DIR!;
    await files.write({
      path: remotePath.join(remoteSessions, "session-a.jsonl"),
      content: Buffer.from('{"type":"message"}\n'),
      mode: 0o600,
      createParents: true
    });
    const output = once(mapped.stdout, "data");
    remoteProcess.stdout.write(testFrame(2, 1, Buffer.from(`${JSON.stringify({ sessionFile: remotePath.join(remoteSessions, "session-a.jsonl") })}\n`)));
    expect(JSON.parse(String((await output)[0]))).toEqual({ sessionFile: join(sessions, "session-a.jsonl") });
    remoteProcess.stdout.write(testFrame(4, 2, terminalContent(0, null)));
    remoteProcess.stdout.end();
    remoteProcess.stderr.end();

    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      mapped.once("exit", (code, signal) => resolve([code, signal]));
    });
    remoteProcess.complete(0);
    expect(await exited).toEqual([0, null]);
    expect(await readFile(join(sessions, "session-a.jsonl"), "utf8")).toBe('{"type":"message"}\n');
    expect(forwardClosed).toBe(true);
    expect(files.has(remoteControl)).toBe(true);

    const sessionKey = createHash("sha256").update(productSessionId).digest("hex").slice(0, 40);
    const store = await factory.storeFor({
      sessionId: productSessionId,
      targetId: "target-a",
      bindingOpaqueRef: join(sessions, "session-a.jsonl"),
      generation: 1
    });
    expect(store).toBeDefined();
    const scanInput = { sessionId: productSessionId, sessionKey, limitBytes: 256 * 1024 };
    const captures = scopes.length;
    const nativeSession = { fileName: "session-a.jsonl", nativeSessionId: "native-id",
      recoveryKey: "a".repeat(64), sha256: "b".repeat(64) };
    const deletion = { sessionId: productSessionId, sessionKey, deletionReceipt: MANAGED_STORE_DELETION_RECEIPT, nativeSession };
    await expect(store!.finalizeDeletion({ ...deletion, nativeSession: { ...nativeSession, fileName: "../another.jsonl" } }))
      .rejects.toThrow("no exact file identity");
    await expect(store!.finalizeDeletion({ ...deletion, sessionId: "unrelated" })).rejects.toThrow("Session identity fence");
    managedAuthority.targetTrusted = false;
    await expect(store!.finalizeDeletion(deletion)).rejects.toThrow("Target authority changed");
    await expect(store!.scan(scanInput)).rejects.toThrow("Target authority changed");
    expect(scopes).toHaveLength(captures);
    managedAuthority.targetTrusted = true;
    managedAuthority.executionCurrent = false;
    await expect(store!.finalizeDeletion(deletion)).rejects.toThrow("Remote execution authority changed");
    await expect(store!.scan(scanInput)).rejects.toThrow("Remote execution authority changed");
    expect(managedStoreOperations).toEqual([]);
    managedAuthority.executionCurrent = true;
    const scan = await store!.scan(scanInput);
    expect(scan).toMatchObject({ unchanged: false, retryAfterMs: 1_000 });
    expect(scan.runs).toHaveLength(1);
    expect(scan.runs[0]).toMatchObject({ resumeSafe: true, controlSafe: true });
    const tail = await store!.readTail({
      sessionId: productSessionId,
      runId: scan.runs[0]!.runId,
      runnerInstanceId: scan.runs[0]!.runnerInstanceId,
      artifactRevision: scan.runs[0]!.transcriptRevision,
      pathKind: "transcript",
      offset: 0,
      maxBytes: 1024
    });
    expect(Buffer.from(tail.content).toString("utf8")).toBe("entry\n");
    const controlScope = {
      sessionId: productSessionId,
      runId: scan.runs[0]!.runId,
      runnerInstanceId: scan.runs[0]!.runnerInstanceId,
      launchToken: scan.runs[0]!.launchToken,
      runnerScriptSha256: scan.runs[0]!.runnerScriptSha256,
      expectedControlRevision: scan.runs[0]!.controlRevision
    };
    const runtimeControl = { generation: 2, policyGeneration: 3, permissionMode: "ask" as const, planMode: false,
      fastMode: false, approvedRoots: [], runtimePolicy: "standard" as const, writtenAt: new Date().toISOString() };
    await expect(store!.writeRuntimeControl({ ...controlScope, control: runtimeControl })).resolves.toBe(true);
    expect(managedStoreOperations.at(-1)).toMatchObject({ operation: "write-runtime-control", control: runtimeControl,
      runId: controlScope.runId, runnerInstanceId: controlScope.runnerInstanceId, launchToken: controlScope.launchToken });
    await store!.writeControl({
      ...controlScope,
      kind: "control",
      value: { format: 1, action: "stop" }
    });
    const approvalValue = { format: 1, action: "approval",
      value: JSON.stringify({ decision: "default", ownerUserInstructions: [`主人😀${"\u0001".repeat(15_996)}`] }) };
    expect(Buffer.byteLength(JSON.stringify(approvalValue))).toBeGreaterThan(64 * 1024);
    await store!.writeControl({ ...controlScope, kind: "approval", value: approvalValue });
    expect(managedStoreOperations.at(-1)).toMatchObject({ kind: "approval", value: approvalValue });
    await expect(store!.writeControl({ ...controlScope, kind: "control", value: approvalValue }))
      .rejects.toThrow("control value is invalid");
    await store!.dispose();
    await expect(store!.scan(scanInput)).rejects.toThrow("store is retired");

    const restartedFactory = remoteFactory(registry, authorityRoot);
    const rediscovered = await restartedFactory.storeFor({
      sessionId: productSessionId,
      targetId: "target-a",
      bindingOpaqueRef: join(sessions, "session-a.jsonl"),
      generation: 2
    });
    expect(rediscovered).toBeDefined();
    expect(await rediscovered!.scan({
      sessionId: productSessionId,
      sessionKey,
      afterRevision: scan.revision,
      limitBytes: 256 * 1024
    })).toMatchObject({ revision: scan.revision, unchanged: true, runs: [] });
    pagination = { wrongRevision: false };
    expect((await rediscovered!.scan(scanInput)).runs.map((run) => run.runId))
      .toEqual([MANAGED_STORE_RUN_ID, MANAGED_STORE_SECOND_RUN_ID]);
    expect(managedStoreOperations.at(-1)).toMatchObject({ page: { scanId: MANAGED_STORE_SCAN_ID, index: 1 } });
    pagination = { wrongRevision: true };
    await expect(rediscovered!.scan(scanInput)).rejects.toThrow("scan page crossed its revision or size fence");
    pagination = undefined;
    const removal = await rediscovered!.stopAndRemoveSession({
      sessionId: productSessionId,
      sessionKey,
      timeoutMs: 5_000
    });
    expect(removal).toEqual({
      terminalRunIds: [MANAGED_STORE_RUN_ID],
      removed: true,
      deletionReceipt: MANAGED_STORE_DELETION_RECEIPT
    });
    const activePath = remotePath.join(remoteSessions, nativeSession.fileName);
    const last = Buffer.from(testNativeSession("last approved bytes"));
    await files.write({ path: activePath, content: last, mode: 0o600 });
    const originalRead = files.read.bind(files);
    let releaseRead!: () => void;
    const paused = new Promise<void>(resolve => { releaseRead = resolve; });
    let captured = false;
    const pendingRead = vi.spyOn(files, "read").mockImplementation(async request => {
      const content = await originalRead(request);
      if (request.path === activePath && !captured) { captured = true; await paused; }
      return content;
    });
    const mirror = syncRemotePiMirror(files, remoteSessions, sessions, "sessions");
    try {
      await waitUntil(() => captured);
      let settled = false;
      const retire = rediscovered!.finalizeDeletion({ ...deletion, nativeSession: {
        ...nativeSession, nativeSessionId: "native", sha256: createHash("sha256").update(last).digest("hex")
      } }).then(() => { settled = true; });
      await waitUntil(() => !files.has(activePath));
      expect(settled).toBe(false);
      releaseRead();
      await retire;
      expect(await readFile(join(sessions, nativeSession.fileName))).toEqual(last);
    } finally { releaseRead(); pendingRead.mockRestore(); await mirror; }
    const initiallyFinalizedAuthority = JSON.parse(
      await readFile(join(authorityRoot, provisionalAuthorityFile!), "utf8")
    ) as Record<string, any>;
    const finalizedFactory = remoteFactory(registry, authorityRoot);
    const finalizedStore = await finalizedFactory.storeFor({
      sessionId: productSessionId,
      targetId: "target-a",
      bindingOpaqueRef: join(sessions, "session-a.jsonl"),
      generation: 2
    });
    expect(finalizedStore).toBeDefined();
    await finalizedStore!.finalizeDeletion({
      sessionId: productSessionId,
      sessionKey,
      deletionReceipt: MANAGED_STORE_DELETION_RECEIPT
    });
    const finalizedAuthority = JSON.parse(
      await readFile(join(authorityRoot, provisionalAuthorityFile!), "utf8")
    ) as Record<string, any>;
    expect(finalizedAuthority.deletion).toMatchObject({
      format: 1,
      receipt: MANAGED_STORE_DELETION_RECEIPT,
      finalizedAt: initiallyFinalizedAuthority.deletion.finalizedAt
    });
    expect(finalizedAuthority).not.toHaveProperty("currentBearer");
    expect(JSON.stringify(finalizedAuthority)).not.toContain(nativeAuthReservationToken);
    expect(managedStoreOperations.map((value) => value.operation)).toEqual([
      "scan", "read-tail", "write-runtime-control", "write-control", "write-control", "scan", "scan", "scan", "scan", "scan", "stop-remove-session",
      "finalize-deletion", "finalize-deletion"
    ]);
    expect(managedStoreOperations.every((value) =>
      value.action === "managed-store" && value.identity === provisionalAuthority.authority.identity
      && (value.authority as Record<string, unknown>).attestation === provisionalAuthority.authority.attestation
    )).toBe(true);
    expect(JSON.stringify(managedStoreOperations)).not.toContain(secret);
    expect(JSON.stringify(managedStoreOperations)).not.toContain("bridge-token-a");
  });

  it("rejects missing transport capabilities without initializing unused authority storage", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-capabilities-"));
    temporaryDirectories.push(fixture);
    const authorityRoot = join(fixture, "authority");
    await writeFile(authorityRoot, "unused authority storage", { mode: 0o600 });
    const registry = {
      transports: async () => ({
        host: {},
        lease: {
          capabilities: {
            commandExecution: true,
            processStreaming: false,
            fileTransfer: false,
            tcpForwarding: false,
            interactiveTerminal: false
          }
        }
      })
    } as unknown as RemoteHostRegistry;
    const factory = remoteFactory(registry, authorityRoot);
    await expect(factory.validate(TEST_REMOTE_WORKSPACE)).rejects.toThrow("file transport is unavailable");
    expect(await readFile(authorityRoot, "utf8")).toBe("unused authority storage");
  });

  it("stages immutable snapshots when local launch assets and a resumed session mutate during transfer", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-snapshot-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime");
    const sessions = join(fixture, "sessions");
    await Promise.all([mkdir(runtime, { recursive: true }), mkdir(sessions, { recursive: true })]);
    const control = join(runtime, "control.json");
    const cli = join(fixture, "pi-cli.mjs");
    const nativeSession = join(sessions, "native.jsonl");
    await Promise.all([
      writeFile(control, JSON.stringify({ generation: 1 }), { mode: 0o600 }),
      writeFile(cli, "export const snapshot = 'original';\n", { mode: 0o600 }),
      writeFile(nativeSession, testNativeSession("original"), { mode: 0o600 })
    ]);
    let mutated = false;
    const files = new PiMemoryRemoteFiles(async (request) => {
      if (mutated || !request.path.endsWith("pi-cli.mjs")) return;
      mutated = true;
      await Promise.all([
        writeFile(cli, "export const snapshot = 'mutated';\n", { mode: 0o600 }),
        writeFile(nativeSession, testNativeSession("mutated"), { mode: 0o600 })
      ]);
    });
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    await seedRemoteNativeSession(files, testNativeSession("original"));
    const bridge = new ManualRemoteProcess();
    const lease: RemoteSshTransportLease = {
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: false,
        interactiveTerminal: false
      },
      files,
      processes: { open: async () => bridge }
    };
    const registry = {
      transports: async () => ({ host: {}, lease })
    } as unknown as RemoteHostRegistry;
    const mapped = await remoteFactory(registry, join(fixture, "authority")).create({
      command: process.execPath,
      args: [cli, "--mode", "rpc", "--session", nativeSession],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: "b".repeat(64),
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "bridge-token-a",
        JOKO_PI_CONTROL_FILE: control,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });
    const bootstrap = JSON.parse(bridge.input[0]!.toString("utf8")) as Record<string, any>;
    const sessionIndex = bootstrap.args.indexOf("--session");
    expect(mutated).toBe(true);
    expect(files.text(bootstrap.args[0])).toBe("export const snapshot = 'original';\n");
    expect(files.text(bootstrap.args[sessionIndex + 1])).toBe(
      testNativeSession("original")
    );
    expect(files.readPaths).toContain(bootstrap.args[0]);
    expect(files.readPaths).toContain(bootstrap.args[sessionIndex + 1]);
    expect(await readFile(cli, "utf8")).toContain("mutated");
    expect(await readFile(nativeSession, "utf8")).toContain("mutated");

    const terminal = new Promise<void>((resolveExit) => mapped.once("exit", () => resolveExit()));
    bridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    bridge.complete(0);
    await terminal;
  });

  const releaseExecutable = process.env["JOKO_PI_STANDALONE_TEST_EXECUTABLE"];
  const publishedEntries = ["default", "npm bin", "target PATH",
    ...(releaseExecutable === undefined ? [] : ["standalone archive" as const])] as const;
  it.runIf(process.platform === "linux").each(publishedEntries)("starts the published %s SSH Pi RPC without changing owned argv", async entry => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-published-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime"), sessions = join(fixture, "sessions"), staged = join(fixture, "staged");
    await Promise.all([mkdir(runtime), mkdir(sessions)]);
    const control = join(runtime, "control.json");
    const extensionPath = await provisionManagedBridge(runtime);
    await writeFile(control, JSON.stringify({ generation: 1, policyGeneration: 0, permissionMode: "ask",
      planMode: false, fastMode: false, approvedRoots: [], runtimePolicy: "standard" }));
    const files = new PiMemoryRemoteFiles(async request => {
      const member = request.path.match(/^\/home\/maker\/\.joko\/runtime\/[^/]+\/(.+)$/u)?.[1];
      if (member === undefined) return;
      const destination = join(staged, ...member.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, request.content, { mode: request.mode ?? 0o600 });
    });
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const bridge = new ManualRemoteProcess();
    const standalone = entry === "standalone archive";
    const publishedCli = entry === "default" ? PUBLISHED_PI_LOCAL_CLI : join(PUBLISHED_PI_PACKAGE_ROOT, "dist", "bundle", "cli.js");
    const targetPath = join(fixture, "target-bin");
    if (entry === "target PATH") {
      await mkdir(targetPath);
      await symlink(publishedCli, join(targetPath, "pi"));
    }
    let probes = 0;
    const lease: RemoteSshTransportLease = {
      capabilities: { commandExecution: true, processStreaming: true, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false },
      files, processes: { open: async request => {
        if (request.args[0] !== "--input-type=module") return bridge;
        probes++;
        expect(request).toMatchObject({ executable: "node", cwd: "/home/maker", env: {} });
        return spawn(process.execPath, request.args, { cwd: fixture, env: { PATH: targetPath }, stdio: ["pipe", "pipe", "pipe"] });
      } }
    };
    const registry = { transports: async () => ({ host: {}, lease }) } as unknown as RemoteHostRegistry;
    const args = ["--mode", "rpc", "--no-session", "--no-extensions", "--offline", "--extension"];
    const mapped = await remoteFactory(registry, join(fixture, "authority")).create({
      command: standalone ? releaseExecutable! : entry === "target PATH" ? "pi" : process.execPath,
      args: [...(standalone || entry === "target PATH" ? [] : [publishedCli]), ...args, extensionPath],
      cwd: "/workspace", remoteWorkspace: TEST_REMOTE_WORKSPACE,
      env: { JOKO_PI_TARGET_ID: "target-a", JOKO_PI_SPAWN_IDENTITY: "a".repeat(64), JOKO_PI_REMOTE_RECOVERY_IDENTITY: "b".repeat(64),
        JOKO_PI_GENERATION: "1", JOKO_PI_MCP_TOKEN: "bridge-token-a", JOKO_PI_CONTROL_FILE: control, PI_CODING_AGENT_SESSION_DIR: sessions }
    });
    try {
      const bootstrap = JSON.parse(bridge.input[0]!.toString("utf8")) as { executable: string; args: string[] };
      expect(probes).toBe(entry === "target PATH" ? 1 : 0);
      expect(bootstrap.args.slice(standalone ? 0 : 1, -1)).toEqual(args);
      if (standalone) {
        expect(bootstrap.executable).toMatch(/\/bin\/[a-f0-9]{64}\/pi$/u);
      } else {
        expect(bootstrap.executable).toBe("node");
        expect(bootstrap.args[0]).toMatch(entry === "target PATH" ? /\/assets\/[a-f0-9]{64}-pi-path\.mjs$/u
          : /\/assets\/[a-f0-9]{64}-pi-runtime\/node_modules\/@earendil-works\/pi-coding-agent\/joko-rpc-launch\.mjs$/u);
      }
      expect(bootstrap.args.at(-1)).toMatch(/\/managed\/joko-managed-bridge\.ts$/u);
      const localStagedPath = (remote: string) => join(staged, ...remote.split("/").slice(6));
      const stagedExtension = localStagedPath(bootstrap.args.at(-1)!);
      const executable = standalone ? localStagedPath(bootstrap.executable) : process.execPath;
      if (standalone) {
        const publishedOptions = join(dirname(executable), "node_modules", "@earendil-works", "pi-ai", "dist", "api", "simple-options.js");
        expect(await readFile(publishedOptions, "utf8")).toContain("function buildBaseOptions");
      }
      const launchArgs = [...(standalone ? [] : [localStagedPath(bootstrap.args[0]!)]), ...args, stagedExtension];
      const child = spawn(executable, launchArgs, {
        cwd: fixture, env: { HOME: fixture, PI_CODING_AGENT_DIR: join(fixture, "agent-home"),
          PI_SKIP_VERSION_CHECK: "1", JOKO_PI_GENERATION: "1", JOKO_PI_CONTROL_FILE: join(staged, "control.json") },
        stdio: ["pipe", "pipe", "pipe"]
      });
      const closed = once(child, "close");
      child.stdin.on("error", () => undefined);
      let diagnostics = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-2_048); });
      const lines = createInterface({ input: child.stdout });
      const watchdog = setTimeout(() => child.kill(), 10_000);
      try {
        child.stdin.write('{"id":"staged-pi-commands","type":"get_commands"}\n{"id":"staged-pi-state","type":"get_state"}\n');
        const responses = new Map<string, { id: string; data?: unknown }>();
        for await (const line of lines) {
          const received = JSON.parse(line) as { id?: string; data?: unknown };
          if (typeof received.id === "string" && received.id.startsWith("staged-pi-")) {
            responses.set(received.id, { ...received, id: received.id });
            if (responses.size === 2) break;
          }
        }
        expect(responses.get("staged-pi-state"), diagnostics).toMatchObject({ type: "response", command: "get_state", success: true });
        const commands = responses.get("staged-pi-commands");
        expect(commands, diagnostics).toMatchObject({ type: "response", command: "get_commands", success: true });
        expect(() => assertManagedBridgeHandshake(commands?.data, stagedExtension), diagnostics).not.toThrow();
        expect((await readFile(`/proc/${child.pid}/cmdline`, "utf8")).split("\0")).toEqual([executable, ...launchArgs, ""]);
        if (standalone) expect(await realpath(`/proc/${child.pid}/exe`)).toBe(await realpath(executable));
      } finally {
        clearTimeout(watchdog);
        lines.close();
        child.stdin.end();
        child.kill();
        await closed;
      }
    } finally {
      const terminal = new Promise<void>(resolveExit => mapped.once("exit", () => resolveExit()));
      bridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
      bridge.complete(0);
      await terminal;
    }
  }, 30_000);

  it("stages a release-sized Linux Pi executable with its RPC startup files before opening the SSH broker", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-release-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime"), sessions = join(fixture, "sessions"), release = join(fixture, "release");
    await Promise.all([mkdir(runtime), mkdir(sessions), mkdir(join(release, "theme"), { recursive: true })]);
    const control = join(runtime, "control.json");
    const executable = join(release, "pi");
    const size = 104_974_464;
    const header = Buffer.alloc(20);
    header.writeUInt32BE(0x7f454c46);
    header[4] = 2;
    header[5] = 1;
    header.writeUInt16LE(0x3e, 18);
    const handle = await open(executable, "wx", 0o700);
    try {
      await handle.write(header, 0, header.byteLength, 0);
      await handle.truncate(size);
      await handle.write(Buffer.of(42), 0, 1, size - 1);
    } finally { await handle.close(); }
    const packageJson = JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.5.2" });
    await Promise.all([
      writeFile(control, JSON.stringify({ generation: 1 })),
      writeFile(join(release, "package.json"), packageJson),
      writeFile(join(release, "theme", "dark.json"), '{"name":"dark"}'),
      writeFile(join(release, "theme", "light.json"), '{"name":"light"}'),
      writeFile(join(release, "unrelated-local-file"), "private fixture")
    ]);
    const files = new PiMemoryRemoteFiles(request => {
      if (!request.path.endsWith("/pi")) return;
      expect(request).toMatchObject({ managedPiExecutable: true, atomic: true });
      expect(request.content.byteLength).toBe(size);
      expect(request.content[size - 1]).toBe(42);
    });
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const reads = vi.spyOn(files, "read");
    const bridge = new ManualRemoteProcess();
    const lease: RemoteSshTransportLease = {
      capabilities: { commandExecution: true, processStreaming: true, fileTransfer: true, tcpForwarding: false, interactiveTerminal: false },
      files, processes: { open: async () => bridge }
    };
    const registry = { transports: async () => ({ host: {}, lease }) } as unknown as RemoteHostRegistry;
    const mapped = await remoteFactory(registry, join(fixture, "authority")).create({
      command: executable, args: ["--mode", "rpc"], cwd: "/workspace", remoteWorkspace: TEST_REMOTE_WORKSPACE,
      env: { JOKO_PI_TARGET_ID: "target-a", JOKO_PI_SPAWN_IDENTITY: "a".repeat(64), JOKO_PI_REMOTE_RECOVERY_IDENTITY: "b".repeat(64),
        JOKO_PI_GENERATION: "1", JOKO_PI_MCP_TOKEN: "bridge-token-a", JOKO_PI_CONTROL_FILE: control, PI_CODING_AGENT_SESSION_DIR: sessions }
    });
    const bootstrap = JSON.parse(bridge.input[0]!.toString("utf8")) as { executable: string };
    expect(bootstrap.executable).toMatch(/\/bin\/[a-f0-9]{64}\/pi$/u);
    const remoteRelease = remotePath.dirname(bootstrap.executable);
    expect(reads).toHaveBeenCalledWith({ path: bootstrap.executable, maximumBytes: size, managedPiExecutable: true });
    expect(files.text(`${remoteRelease}/package.json`)).toBe(packageJson);
    expect(files.text(`${remoteRelease}/theme/dark.json`)).toBe('{"name":"dark"}');
    expect(files.text(`${remoteRelease}/theme/light.json`)).toBe('{"name":"light"}');
    expect((await files.list(remoteRelease)).map(entry => entry.name).sort()).toEqual(["node_modules", "package.json", "pi", "theme"]);
    expect(files.text(`${remoteRelease}/node_modules/@earendil-works/pi-ai/dist/api/simple-options.js`))
      .toContain("function buildBaseOptions");

    const terminal = new Promise<void>((resolveExit) => mapped.once("exit", () => resolveExit()));
    bridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    bridge.complete(0);
    await terminal;
  }, 15_000);

  it.each(["bridge exit", "lost output acknowledgement", "verified child absence", "retired Target"] as const)("resolves %s against the original remote child", async (loss) => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-reconnect-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime");
    const sessions = join(fixture, "sessions");
    await mkdir(runtime, { recursive: true });
    await mkdir(sessions, { recursive: true });
    const control = join(runtime, "control.json");
    const descriptor = join(runtime, "mcp.json");
    const cli = join(fixture, "pi-cli.mjs");
    await writeFile(control, JSON.stringify({ generation: 1 }), { mode: 0o600 });
    await writeFile(descriptor, JSON.stringify({ endpoint: "http://127.0.0.1:39471/rpc" }), { mode: 0o600 });
    await writeFile(cli, "export {};", { mode: 0o600 });

    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const bridges = [
      new ManualRemoteProcess(),
      new ManualRemoteProcess(loss === "verified child absence" ? { recoveryRejection: "child_absent" } : {})
    ];
    const requests: RemoteProcessStartRequest[] = [];
    let transportCall = 0;
    let forwardCloseCount = 0;
    const leaseFor = (bridge: ManualRemoteProcess): RemoteSshTransportLease => ({
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: true,
        interactiveTerminal: false
      },
      files,
      processes: {
        open: async (request) => {
          requests.push(request);
          return bridge;
        }
      },
      forwarding: {
        open: async () => { throw new Error("Direct forwarding was not expected."); },
        listen: async () => ({
          remoteHost: "127.0.0.1",
          remotePort: 41_000 + transportCall,
          close: async () => { forwardCloseCount += 1; }
        })
      }
    });
    const registry = {
      transports: async () => {
        const index = Math.min(transportCall, bridges.length - 1);
        transportCall += 1;
        return { host: {}, lease: leaseFor(bridges[index]!) };
      }
    } as unknown as RemoteHostRegistry;
    const authority = { targetTrusted: true, executionCurrent: true };
    const factory = remoteFactory(registry, join(fixture, "authority"), authority);
    const mapped = await factory.create({
      command: process.execPath,
      args: [cli, "--mode", "rpc"],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: "b".repeat(64),
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "bridge-token-a",
        JOKO_PI_CONTROL_FILE: control,
        JOKO_PI_MCP_DESCRIPTOR_FILE: descriptor,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });

    const output: string[] = [];
    let exits = 0;
    const terminal = new Promise<[number | null, NodeJS.Signals | null]>((resolveExit) => {
      mapped.on("exit", (code, signal) => {
        exits += 1;
        resolveExit([code, signal]);
      });
    });
    if (loss === "retired Target") {
      const observedError = vi.fn();
      mapped.on("error", observedError);
      authority.targetTrusted = false;
      bridges[0]!.complete(75);
      expect(await terminal).toEqual([null, null]);
      expect(transportCall).toBe(1);
      expect(observedError).toHaveBeenCalledOnce();
      expect(bridges[1]!.input).toHaveLength(0);
      return;
    }
    mapped.stdout.on("data", (chunk: Buffer | string) => output.push(String(chunk)));
    bridges[0]!.stdout.write(testFrame(2, 1, Buffer.from('{"phase":"before"}\n')));
    const splitLine = Buffer.from(`${JSON.stringify({ phase: MULTILINGUAL_FIXTURES.splitPhase })}\n`, "utf8");
    const splitAt = splitLine.indexOf(Buffer.from(MULTILINGUAL_FIXTURES.splitCharacter, "utf8")) + 1;
    mapped.stdin.write('{"type":"uncertain"}\n');
    await waitUntil(() => bridges[0]!.input.some((entry, index) => index > 0 && decodeTestFrame(entry).type === 1));
    const uncertainFirst = bridges[0]!.input.find((entry, index) => index > 0 && decodeTestFrame(entry).type === 1)!;
    await waitUntil(() => bridges[0]!.input.some((entry, index) => index > 0 && decodeTestFrame(entry).type === 6));
    if (loss === "lost output acknowledgement") bridges[0]!.stdin.end();
    bridges[0]!.stdout.write(testFrame(2, 2, splitLine.subarray(0, splitAt)));
    if (loss !== "lost output acknowledgement") bridges[0]!.complete(75);
    await waitUntil(() => bridges[1]!.input.length > 0);
    const firstBootstrap = JSON.parse(bridges[0]!.input[0]!.toString("utf8")) as {
      launchHash: string;
      relay: { port: number };
    };
    const secondBootstrap = JSON.parse(bridges[1]!.input[0]!.toString("utf8")) as {
      launchHash: string;
      relay: { port: number };
      outputCursor: number;
      authority: { recovery: { processStartIdentity: string; epoch: number } };
    };
    expect(secondBootstrap.launchHash).toBe(firstBootstrap.launchHash);
    expect(secondBootstrap.relay.port).not.toBe(firstBootstrap.relay.port);
    expect(secondBootstrap.outputCursor).toBe(2);
    expect(secondBootstrap.authority.recovery).toMatchObject({ processStartIdentity: "c".repeat(64), epoch: 1 });
    if (loss === "verified child absence") {
      expect(await terminal).toEqual([null, null]);
      expect(exits).toBe(1);
      expect(requests.map((request) => request.args[1])).toEqual(["bridge", "bridge"]);
      expect(forwardCloseCount).toBe(2);
      return;
    }
    expect(exits).toBe(0);

    await waitUntil(() => bridges[1]!.input.some((entry, index) => index > 0 && decodeTestFrame(entry).type === 1));
    const uncertainReplay = bridges[1]!.input.find((entry, index) => index > 0 && decodeTestFrame(entry).type === 1)!;
    expect(decodeTestFrame(uncertainReplay)).toEqual(decodeTestFrame(uncertainFirst));
    bridges[1]!.stdout.write(testFrame(2, 1, Buffer.from('{"phase":"before"}\n')));
    bridges[1]!.stdout.write(testFrame(2, 2, splitLine.subarray(0, splitAt)));
    bridges[1]!.stdout.write(testFrame(7, 1));
    bridges[1]!.stdout.write(testFrame(2, 3, splitLine.subarray(splitAt)));
    mapped.stdin.write('{"type":"continue"}\n');
    await waitUntil(() => bridges[1]!.input.filter((entry, index) => index > 0 && decodeTestFrame(entry).type === 1).length > 1);
    const continued = bridges[1]!.input.filter((entry, index) => index > 0 && decodeTestFrame(entry).type === 1).at(-1)!;
    expect(decodeTestFrame(continued).content.toString("utf8")).toBe('{"type":"continue"}\n');
    bridges[1]!.stdout.write(testFrame(7, 2));

    bridges[1]!.stdout.write(testFrame(4, 4, terminalContent(0, null)));
    bridges[1]!.complete(0);
    expect(await terminal).toEqual([0, null]);
    await new Promise((resolveWait) => setImmediate(resolveWait));
    expect(exits).toBe(1);
    expect(output.join("").match(/"phase":"before"/gu)).toHaveLength(1);
    expect(output.join("")).toContain(JSON.stringify({ phase: MULTILINGUAL_FIXTURES.splitPhase }));
    expect(requests).toHaveLength(2);
    expect(forwardCloseCount).toBe(2);
  }, 15_000);

  it("recovers one attested child across service factories without replaying consumed output or input", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-service-recovery-"));
    temporaryDirectories.push(fixture);
    const runtimeOne = join(fixture, "runtime-one");
    const runtimeTwo = join(fixture, "runtime-two");
    const agentHomeOne = join(runtimeOne, "agent-home");
    const agentHomeTwo = join(runtimeTwo, "agent-home");
    const sessions = join(fixture, "sessions");
    await Promise.all([
      mkdir(agentHomeOne, { recursive: true }),
      mkdir(agentHomeTwo, { recursive: true }),
      mkdir(sessions, { recursive: true })
    ]);
    const controlOne = join(runtimeOne, "control.json");
    const controlTwo = join(runtimeTwo, "control.json");
    const cli = join(fixture, "pi-cli.mjs");
    const nativeSession = join(sessions, "native.jsonl");
    await Promise.all([
      writeFile(controlOne, JSON.stringify({ generation: 1 }), { mode: 0o600 }),
      writeFile(controlTwo, JSON.stringify({ generation: 2 }), { mode: 0o600 }),
      writeFile(cli, "export {};", { mode: 0o600 }),
      writeFile(nativeSession, testNativeSession(), { mode: 0o600 }),
      ...[agentHomeOne, agentHomeTwo].flatMap((agentHome) => [
        writeFile(join(agentHome, "models.json"), '{"providers":[]}\n', { mode: 0o600 }),
        writeFile(join(agentHome, "settings.json"), '{"theme":"dark"}\n', { mode: 0o600 })
      ])
    ]);

    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const firstBridge = new ManualRemoteProcess({ clockOffsetMs: 6 * 60 * 60 * 1_000 });
    const secondBridge = new ManualRemoteProcess({
      inputAcknowledged: 1,
      outputSequence: 2,
      recoveryOutputHighWater: 2,
      clockOffsetMs: -6 * 60 * 60 * 1_000
    });
    const bridges = [firstBridge, secondBridge];
    const requests: RemoteProcessStartRequest[] = [];
    let opened = 0;
    const lease: RemoteSshTransportLease = {
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: false,
        interactiveTerminal: false
      },
      files,
      processes: {
        open: async (request) => {
          requests.push(request);
          return bridges[Math.min(opened++, bridges.length - 1)]!;
        }
      }
    };
    const registry = {
      transports: async () => ({ host: {}, lease })
    } as unknown as RemoteHostRegistry;
    const authorityRoot = join(fixture, "authority");
    const recoveryIdentity = "b".repeat(64);
    const first = await remoteFactory(registry, authorityRoot).create({
      command: process.execPath,
      args: [cli, "--mode", "rpc", "--session-dir", sessions, "--session-id", "native-g1"],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "service-bearer-one",
        JOKO_PI_CONTROL_FILE: controlOne,
        PI_CODING_AGENT_DIR: agentHomeOne,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });
    const firstOutput = once(first.stdout, "data");
    firstBridge.stdout.write(testFrame(2, 1, Buffer.from('{"phase":"consumed"}\n')));
    expect(String((await firstOutput)[0])).toContain('"phase":"consumed"');
    await waitUntil(() => firstBridge.input.some((entry, index) =>
      index > 0 && decodeTestFrame(entry).type === 6 && decodeTestFrame(entry).sequence === 1));
    first.stdin.write('{"type":"first-input"}\n');
    await waitUntil(() => firstBridge.input.some((entry, index) =>
      index > 0 && decodeTestFrame(entry).type === 1));
    firstBridge.stdout.write(testFrame(7, 1));
    await writeFile(nativeSession, `${testNativeSession()}{"type":"message"}\n`, { mode: 0o600 });
    await seedRemoteNativeSession(files, `${testNativeSession()}{"type":"message"}\n`);

    const secondSpec: PiProcessSpec = {
      command: process.execPath,
      args: [cli, "--mode", "rpc", "--session-dir", sessions, "--session", nativeSession],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "f".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: "2",
        JOKO_PI_MCP_TOKEN: "service-bearer-two",
        JOKO_PI_CONTROL_FILE: controlTwo,
        PI_CODING_AGENT_DIR: agentHomeTwo,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    };
    const [authorityFile] = await readdir(authorityRoot);
    const authorityLink = join(fixture, "linked-authority.json");
    await link(join(authorityRoot, authorityFile!), authorityLink);
    await expect(
      remoteFactory(registry, authorityRoot).create(secondSpec)
    ).rejects.toThrow("not a regular file");
    await unlink(authorityLink);
    const authorityPath = join(authorityRoot, authorityFile!);
    const clockRollbackRecord = JSON.parse(await readFile(authorityPath, "utf8")) as Record<string, unknown>;
    clockRollbackRecord.updatedAt = Date.now() + 6 * 60 * 60 * 1_000;
    await writeFile(authorityPath, `${JSON.stringify(clockRollbackRecord)}\n`, { mode: 0o600 });

    const second = await remoteFactory(registry, authorityRoot).create(secondSpec);
    expect((second as { readonly serviceRecovery?: unknown }).serviceRecovery).toEqual({ required: true });
    const firstBootstrap = JSON.parse(firstBridge.input[0]!.toString("utf8")) as Record<string, any>;
    const secondBootstrap = JSON.parse(secondBridge.input[0]!.toString("utf8")) as Record<string, any>;
    expect(requests[1]?.args[3]).toBe(requests[0]?.args[3]);
    expect(secondBootstrap.authority.compatibilityHash).toBe(firstBootstrap.authority.compatibilityHash);
    expect(secondBootstrap.authority.candidateProcessLaunchHash)
      .not.toBe(firstBootstrap.authority.candidateProcessLaunchHash);
    expect(secondBootstrap.authority.recovery.childProcessLaunchHash)
      .toBe(firstBootstrap.authority.candidateProcessLaunchHash);
    expect(secondBootstrap.authority.recovery.startedAt).toBeGreaterThan(Date.now() + 5 * 60 * 60 * 1_000);
    expect(secondBootstrap.env.JOKO_PI_MCP_TOKEN).toBe("service-bearer-two");

    const recoveredOutput: string[] = [];
    second.stdout.on("data", (chunk: Buffer | string) => recoveredOutput.push(String(chunk)));
    secondBridge.stdout.write(testFrame(2, 1, Buffer.from('{"phase":"consumed"}\n')));
    secondBridge.stdout.write(testFrame(2, 2, Buffer.from('{"type":"response","id":"old"}\n')));
    secondBridge.stdout.write(testFrame(2, 3, Buffer.from('{"phase":"current"}\n')));
    await waitUntil(() => recoveredOutput.join("").includes('"phase":"current"'));
    await waitUntil(() => secondBridge.input.some((entry, index) =>
      index > 0 && decodeTestFrame(entry).type === 6 && decodeTestFrame(entry).sequence === 3));
    expect(recoveredOutput.join("")).not.toContain('"phase":"consumed"');
    expect(recoveredOutput.join("")).not.toContain('"id":"old"');
    second.stdin.write('{"type":"next-input"}\n');
    await waitUntil(() => secondBridge.input.some((entry, index) =>
      index > 0 && decodeTestFrame(entry).type === 1));
    const nextInput = secondBridge.input.find((entry, index) => index > 0 && decodeTestFrame(entry).type === 1)!;
    expect(decodeTestFrame(nextInput).sequence).toBe(2);

    const authorityFiles = await readdir(authorityRoot);
    expect(authorityFiles).toHaveLength(1);
    const authorityText = await readFile(join(authorityRoot, authorityFiles[0]!), "utf8");
    expect(authorityText).not.toContain("service-bearer-one");
    expect(authorityText).not.toContain("service-bearer-two");
    const persistedAuthority = JSON.parse(authorityText) as Record<string, any>;
    expect(persistedAuthority).toMatchObject({
      authority: {
        pid: 4242,
        processStartIdentity: "c".repeat(64),
        childProcessLaunchHash: firstBootstrap.authority.candidateProcessLaunchHash,
        runtimeGeneration: 2,
        epoch: 2,
        issuedAt: expect.any(Number)
      },
      outputCursor: 3
    });
    expect(persistedAuthority.authority.issuedAt).toBeLessThan(Date.now() - 5 * 60 * 60 * 1_000);

    let exits = 0;
    const terminal = new Promise<[number | null, NodeJS.Signals | null]>((resolveExit) => {
      second.on("exit", (code, signal) => {
        exits += 1;
        resolveExit([code, signal]);
      });
    });
    secondBridge.stdout.write(testFrame(4, 4, terminalContent(0, null)));
    secondBridge.complete(0);
    expect(await terminal).toEqual([0, null]);
    expect(exits).toBe(1);
    const firstTerminal = new Promise<void>((resolveExit) => {
      first.once("exit", () => resolveExit());
    });
    firstBridge.stdout.write(testFrame(4, 2, terminalContent(0, null)));
    firstBridge.complete(0);
    await firstTerminal;
  });

  it("replaces a verified absent child once without sending a stale kill", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-absent-child-"));
    temporaryDirectories.push(fixture);
    const runtimeOne = join(fixture, "runtime-one");
    const runtimeTwo = join(fixture, "runtime-two");
    const sessions = join(fixture, "sessions");
    await Promise.all([
      mkdir(runtimeOne, { recursive: true }),
      mkdir(runtimeTwo, { recursive: true }),
      mkdir(sessions, { recursive: true })
    ]);
    const controlOne = join(runtimeOne, "control.json");
    const controlTwo = join(runtimeTwo, "control.json");
    const cli = join(fixture, "pi-cli.mjs");
    const nativeSession = join(sessions, "native.jsonl");
    await Promise.all([
      writeFile(controlOne, JSON.stringify({ generation: 1 }), { mode: 0o600 }),
      writeFile(controlTwo, JSON.stringify({ generation: 2 }), { mode: 0o600 }),
      writeFile(cli, "export {};", { mode: 0o600 }),
      writeFile(nativeSession, testNativeSession(), { mode: 0o600 })
    ]);

    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const initialBridge = new ManualRemoteProcess();
    const absentBridge = new ManualRemoteProcess({ recoveryRejection: "child_absent" });
    const freshBridge = new ManualRemoteProcess();
    const bridges = [initialBridge, absentBridge, freshBridge];
    const requests: RemoteProcessStartRequest[] = [];
    let bridgeIndex = 0;
    const lease: RemoteSshTransportLease = {
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: false,
        interactiveTerminal: false
      },
      files,
      processes: {
        open: async (request) => {
          requests.push(request);
          if (request.args[1] === "kill") throw new Error("A stale child must not receive a kill request.");
          return bridges[bridgeIndex++]!;
        }
      }
    };
    const registry = {
      transports: async () => ({ host: {}, lease })
    } as unknown as RemoteHostRegistry;
    const authorityRoot = join(fixture, "authority");
    const recoveryIdentity = "b".repeat(64);
    const first = await remoteFactory(registry, authorityRoot).create({
      command: process.execPath,
      args: [cli, "--mode", "rpc", "--session-id", "native-g1"],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "service-bearer-one",
        JOKO_PI_CONTROL_FILE: controlOne,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });

    await seedRemoteNativeSession(files, `${testNativeSession()}{"type":"message","id":"remote-later"}\n`);
    const second = await remoteFactory(registry, authorityRoot).create({
      command: process.execPath,
      args: [cli, "--mode", "rpc", "--session", nativeSession],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "f".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: "2",
        JOKO_PI_MCP_TOKEN: "service-bearer-two",
        JOKO_PI_CONTROL_FILE: controlTwo,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });
    expect(bridgeIndex).toBe(3);
    expect(requests.filter((request) => request.args[1] === "kill")).toHaveLength(0);
    const rejected = JSON.parse(absentBridge.input[0]!.toString("utf8")) as Record<string, any>;
    const fresh = JSON.parse(freshBridge.input[0]!.toString("utf8")) as Record<string, any>;
    expect(rejected.authority.recovery).toMatchObject({ runtimeGeneration: 1, pid: 4242 });
    expect(fresh.authority).not.toHaveProperty("recovery");
    expect(files.text(fresh.args[fresh.args.indexOf("--session") + 1])).toContain("remote-later");
    const [authorityFile] = await readdir(authorityRoot);
    expect(JSON.parse(await readFile(join(authorityRoot, authorityFile!), "utf8"))).toMatchObject({
      authority: { runtimeGeneration: 2, epoch: 1, pid: 4242 }
    });

    const firstTerminal = new Promise<void>((resolveExit) => first.once("exit", () => resolveExit()));
    initialBridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    initialBridge.complete(0);
    await firstTerminal;
    const secondTerminal = new Promise<void>((resolveExit) => second.once("exit", () => resolveExit()));
    freshBridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    freshBridge.complete(0);
    await secondTerminal;
  });

  it.each(["--launch-resource", "--append-system-prompt"])("orders a verified restart when an otherwise stable absolute %s file changes", async (resourceFlag) => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-resource-restart-"));
    temporaryDirectories.push(fixture);
    const runtimeOne = join(fixture, "runtime-one");
    const runtimeTwo = join(fixture, "runtime-two");
    const sessions = join(fixture, "sessions");
    await Promise.all([
      mkdir(runtimeOne, { recursive: true }),
      mkdir(runtimeTwo, { recursive: true }),
      mkdir(sessions, { recursive: true })
    ]);
    const controlOne = join(runtimeOne, "control.json");
    const controlTwo = join(runtimeTwo, "control.json");
    const resourceOne = join(runtimeOne, "launch-resource.json");
    const resourceTwo = join(runtimeTwo, "launch-resource.json");
    const cli = join(fixture, "pi-cli.mjs");
    await Promise.all([
      writeFile(controlOne, JSON.stringify({ generation: 1 }), { mode: 0o600 }),
      writeFile(controlTwo, JSON.stringify({ generation: 2 }), { mode: 0o600 }),
      writeFile(resourceOne, '{"shape":"one"}\n', { mode: 0o600 }),
      writeFile(resourceTwo, '{"shape":"two"}\n', { mode: 0o600 }),
      writeFile(cli, "export {};", { mode: 0o600 })
    ]);

    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const initialBridge = new ManualRemoteProcess();
    const mismatchBridge = new ManualRemoteProcess({ recoveryRejection: "launch_mismatch" });
    const killRequest = new ManualRemoteProcess();
    const freshBridge = new ManualRemoteProcess();
    const bridges = [initialBridge, mismatchBridge, freshBridge];
    const requests: RemoteProcessStartRequest[] = [];
    let bridgeIndex = 0;
    const lease: RemoteSshTransportLease = {
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: false,
        interactiveTerminal: false
      },
      files,
      processes: {
        open: async (request) => {
          requests.push(request);
          return request.args[1] === "kill" ? killRequest : bridges[bridgeIndex++]!;
        }
      }
    };
    const registry = {
      transports: async () => ({ host: {}, lease })
    } as unknown as RemoteHostRegistry;
    const authorityRoot = join(fixture, "authority");
    const recoveryIdentity = "b".repeat(64);
    const spec = (generation: number, control: string, resource: string): PiProcessSpec => ({
      command: process.execPath,
      args: [cli, "--mode", "rpc", resourceFlag, resource],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: (generation === 1 ? "a" : "f").repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: recoveryIdentity,
        JOKO_PI_GENERATION: String(generation),
        JOKO_PI_MCP_TOKEN: `service-bearer-${generation}`,
        JOKO_PI_CONTROL_FILE: control,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });

    const first = await remoteFactory(registry, authorityRoot)
      .create(spec(1, controlOne, resourceOne));
    const second = await remoteFactory(registry, authorityRoot)
      .create(spec(2, controlTwo, resourceTwo));
    const initial = JSON.parse(initialBridge.input[0]!.toString("utf8")) as Record<string, any>;
    const rejected = JSON.parse(mismatchBridge.input[0]!.toString("utf8")) as Record<string, any>;
    const fresh = JSON.parse(freshBridge.input[0]!.toString("utf8")) as Record<string, any>;
    expect(initial.authority.compatibilityHash).not.toBe(rejected.authority.compatibilityHash);
    expect(JSON.parse(killRequest.input[0]!.toString("utf8"))).toMatchObject({
      action: "kill",
      authority: { compatibilityHash: initial.authority.compatibilityHash }
    });
    expect(fresh.authority).not.toHaveProperty("recovery");
    expect(files.text(fresh.args[fresh.args.indexOf(resourceFlag) + 1]))
      .toBe('{"shape":"two"}\n');
    expect(bridgeIndex).toBe(3);
    expect(requests.filter((request) => request.args[1] === "kill")).toHaveLength(1);

    const firstTerminal = new Promise<void>((resolveExit) => first.once("exit", () => resolveExit()));
    initialBridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    initialBridge.complete(0);
    await firstTerminal;
    const secondTerminal = new Promise<void>((resolveExit) => second.once("exit", () => resolveExit()));
    freshBridge.stdout.write(testFrame(4, 1, terminalContent(0, null)));
    freshBridge.complete(0);
    await secondTerminal;
  });

  it.each(["acknowledged", "control stream failed"] as const)("routes explicit termination to the broker-owned child identity (%s)", async result => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-kill-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime");
    const sessions = join(fixture, "sessions");
    await mkdir(runtime, { recursive: true });
    await mkdir(sessions, { recursive: true });
    const control = join(runtime, "control.json");
    const cli = join(fixture, "pi-cli.mjs");
    await writeFile(control, JSON.stringify({ generation: 1 }), { mode: 0o600 });
    await writeFile(cli, "export {};", { mode: 0o600 });
    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const bridge = new SignalOnlyRemoteProcess();
    const auxiliary = new ManualRemoteProcess({ completeKill: result === "acknowledged" });
    if (result === "control stream failed") {
      auxiliary.stdin.once("data", () => auxiliary.stderr.emit("error", new Error("Control transport disconnected")));
    }
    const requests: RemoteProcessStartRequest[] = [];
    const lease: RemoteSshTransportLease = {
      capabilities: {
        commandExecution: true,
        processStreaming: true,
        fileTransfer: true,
        tcpForwarding: false,
        interactiveTerminal: false
      },
      files,
      processes: {
        open: async (request) => {
          requests.push(request);
          return request.args[1] === "kill" ? auxiliary : bridge;
        }
      }
    };
    const registry = {
      transports: async () => ({ host: {}, lease })
    } as unknown as RemoteHostRegistry;
    const mapped = await remoteFactory(registry, join(fixture, "authority")).create({
      command: process.execPath,
      args: [cli, "--mode", "rpc"],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: "b".repeat(64),
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "bridge-token-a",
        JOKO_PI_CONTROL_FILE: control,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });
    expect(mapped.kill("SIGKILL")).toBe(true);
    await waitUntil(() => requests.length === 2);
    expect(requests[1]?.args.slice(1)).toEqual([
      "kill",
      "/home/maker/.joko/pi-broker"
    ]);
    await waitUntil(() => auxiliary.input.length > 0);
    expect(JSON.parse(auxiliary.input[0]!.toString("utf8"))).toMatchObject({
      action: "kill",
      signal: "SIGKILL",
      identity: expect.stringMatching(/^[a-f0-9]{32}$/u),
      authority: { processStartIdentity: "c".repeat(64) }
    });
    expect(bridge.signals).toEqual(["SIGKILL"]);
    if (result === "control stream failed") {
      await waitUntil(() => auxiliary.signalCode === "SIGKILL");
      expect(mapped.exitCode).toBeNull();
    } else await waitUntil(() => auxiliary.exitCode === 0);
    const terminal = new Promise<[number | null, NodeJS.Signals | null]>((resolveExit) => {
      mapped.once("exit", (code, signal) => resolveExit([code, signal]));
    });
    bridge.stdout.write(testFrame(4, 1, terminalContent(null, "SIGKILL")));
    bridge.complete(null, "SIGKILL");
    expect(await terminal).toEqual([null, "SIGKILL"]);
  });

  it.each([
    ["an output sequence gap", () => testFrame(2, 2, Buffer.from("skipped\n")), true],
    ["a forged input acknowledgement", () => testFrame(7, 1), true],
    ["an oversized frame declaration", () => oversizedTestFrameHeader(), true],
    ["a sequence gap with unconfirmed termination", () => testFrame(2, 2, Buffer.from("skipped\n")), false]
  ] as const)("fails the attachment closed on %s", async (_label, maliciousFrame, confirmKill) => {
    const fixture = await mkdtemp(join(tmpdir(), "joko-remote-pi-invalid-frame-"));
    temporaryDirectories.push(fixture);
    const runtime = join(fixture, "runtime");
    const sessions = join(fixture, "sessions");
    await mkdir(runtime, { recursive: true });
    await mkdir(sessions, { recursive: true });
    const control = join(runtime, "control.json");
    const cli = join(fixture, "pi-cli.mjs");
    await writeFile(control, JSON.stringify({ generation: 1 }), { mode: 0o600 });
    await writeFile(cli, "export {};", { mode: 0o600 });
    const files = new PiMemoryRemoteFiles();
    await files.mkdir("/workspace", { recursive: true });
    await files.mkdir("/home/maker", { recursive: true });
    const first = new SignalOnlyRemoteProcess();
    const second = new SignalOnlyRemoteProcess();
    const auxiliary = new ManualRemoteProcess({ completeKill: confirmKill });
    let transportCall = 0;
    let reattachedKillRequests = 0;
    const registry = {
      transports: async () => {
        const currentBridge = transportCall++ === 0 ? first : second;
        return {
          host: {},
          lease: {
            capabilities: {
              commandExecution: true,
              processStreaming: true,
              fileTransfer: true,
              tcpForwarding: false,
              interactiveTerminal: false
            },
            files,
            processes: {
              open: async (request) => {
                if (request.args[1] !== "kill") return currentBridge;
                if (currentBridge === first) return auxiliary;
                reattachedKillRequests += 1;
                throw new Error("The reattached broker control connection is unavailable.");
              }
            }
          } satisfies RemoteSshTransportLease
        };
      }
    } as unknown as RemoteHostRegistry;
    const mapped = await remoteFactory(registry, join(fixture, "authority")).create({
      command: process.execPath,
      args: [cli, "--mode", "rpc"],
      cwd: "/workspace",
      env: {
        JOKO_PI_TARGET_ID: "target-a",
        JOKO_PI_SPAWN_IDENTITY: "a".repeat(64),
        JOKO_PI_REMOTE_RECOVERY_IDENTITY: "b".repeat(64),
        JOKO_PI_GENERATION: "1",
        JOKO_PI_MCP_TOKEN: "bridge-token-a",
        JOKO_PI_CONTROL_FILE: control,
        PI_CODING_AGENT_SESSION_DIR: sessions
      },
      remoteWorkspace: { kind: "ssh", hostTargetId: "target-a", hostId: "host-a", workspaceRoot: "/workspace" }
    });
    const observedExit = vi.fn();
    const terminal = new Promise<[number | null, NodeJS.Signals | null]>((resolveExit) => {
      mapped.once("exit", (code, signal) => { observedExit(); resolveExit([code, signal]); });
    });
    first.stdout.write(maliciousFrame());
    if (confirmKill) {
      expect(await terminal).toEqual([null, null]);
      expect(transportCall).toBe(1);
    } else {
      await waitUntil(() => auxiliary.input.length > 0);
      expect(observedExit).not.toHaveBeenCalled();
      auxiliary.complete(1);
      await waitUntil(() => reattachedKillRequests > 0);
      expect(transportCall).toBe(2);
      expect(observedExit).not.toHaveBeenCalled();
      expect(JSON.parse(second.input[0]!.toString("utf8"))).toMatchObject({
        authority: { recovery: { processStartIdentity: "c".repeat(64), epoch: 1 } }
      });
      second.stdout.write(testFrame(4, 1, terminalContent(0, null)));
      second.complete(0);
      expect(await terminal).toEqual([0, null]);
    }
    expect(first.signals).toContain("SIGKILL");
  });
});

function terminalContent(code: number | null, signal: NodeJS.Signals | null): Buffer {
  return Buffer.from(JSON.stringify({ code, signal }), "utf8");
}

function testFrame(type: number, sequence: number, content: Uint8Array = Buffer.alloc(0)): Buffer {
  const acceptedContent = Buffer.from(content);
  const frame = Buffer.allocUnsafe(13 + acceptedContent.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(acceptedContent.byteLength + 8, 1);
  frame.writeBigUInt64BE(BigInt(sequence), 5);
  acceptedContent.copy(frame, 13);
  return frame;
}

function testControlFrame(type: number, value: unknown): Buffer {
  const content = Buffer.from(JSON.stringify(value), "utf8");
  const frame = Buffer.allocUnsafe(5 + content.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(content.byteLength, 1);
  content.copy(frame, 5);
  return frame;
}

function decodeTestFrame(frame: Buffer): { readonly type: number; readonly sequence: number; readonly content: Buffer } {
  const length = frame.readUInt32BE(1);
  if (frame.byteLength !== length + 5 || length < 8) throw new Error("Invalid test frame.");
  return {
    type: frame.readUInt8(0),
    sequence: Number(frame.readBigUInt64BE(5)),
    content: frame.subarray(13)
  };
}

function oversizedTestFrameHeader(): Buffer {
  const frame = Buffer.alloc(5);
  frame.writeUInt8(2, 0);
  frame.writeUInt32BE(64 * 1024 * 1024 + 1, 1);
  return frame;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for remote bridge state.");
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

type PiMemoryEntry =
  | { kind: "directory"; mode: number; modifiedAt: number }
  | { kind: "file"; mode: number; modifiedAt: number; content: Buffer };

const MANAGED_STORE_RUN_ID = "22222222-2222-4222-8222-222222222222";
const MANAGED_STORE_SECOND_RUN_ID = "22222222-2222-4222-8222-222222222223";
const MANAGED_STORE_SCAN_ID = "22222222-2222-4222-8222-222222222224";
const MANAGED_STORE_RUNNER_ID = "33333333-3333-4333-8333-333333333333";
const MANAGED_STORE_LAUNCH_TOKEN = "44444444-4444-4444-8444-444444444444";
const MANAGED_STORE_SCRIPT_HASH = "5".repeat(64);
const MANAGED_STORE_RUN_REVISION = "6".repeat(64);
const MANAGED_STORE_REVISION = "7".repeat(64);
const MANAGED_STORE_DELETION_RECEIPT = "9".repeat(64);

class ManagedStoreRemoteProcess extends EventEmitter implements RemoteProcessHandle {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  #pending = Buffer.alloc(0);

  constructor(readonly operations: Record<string, unknown>[], pagination?: { readonly wrongRevision: boolean }) {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.#pending = Buffer.concat([this.#pending, Buffer.from(chunk)]);
      const newline = this.#pending.indexOf(0x0a);
      if (newline < 0) return;
      const request = JSON.parse(this.#pending.subarray(0, newline).toString("utf8")) as Record<string, unknown>;
      this.operations.push(request);
      const operation = request.operation;
      let response: Record<string, unknown>;
      if (operation === "scan") {
        const continuing = request.page !== undefined;
        const identity = {
          runId: continuing ? MANAGED_STORE_SECOND_RUN_ID : MANAGED_STORE_RUN_ID,
          runnerInstanceId: MANAGED_STORE_RUNNER_ID,
          launchToken: MANAGED_STORE_LAUNCH_TOKEN,
          runnerScriptSha256: MANAGED_STORE_SCRIPT_HASH
        };
        const revision = pagination === undefined || continuing && pagination.wrongRevision
          ? MANAGED_STORE_REVISION
          : createHash("sha256").update(JSON.stringify([
            request.sessionId, [MANAGED_STORE_RUN_ID, MANAGED_STORE_RUN_REVISION],
            [MANAGED_STORE_SECOND_RUN_ID, MANAGED_STORE_RUN_REVISION]
          ])).digest("hex");
        response = {
          ok: true,
          authorityVerified: true,
          revision,
          unchanged: request.afterRevision === revision,
          retryAfterMs: 1_000,
          ...(pagination !== undefined && !continuing ? { nextPage: { scanId: MANAGED_STORE_SCAN_ID, index: 1 } } : {}),
          runs: request.afterRevision === revision ? [] : [{
            ...identity,
            revision: MANAGED_STORE_RUN_REVISION,
            controlRevision: MANAGED_STORE_RUN_REVISION,
            transcriptRevision: MANAGED_STORE_RUN_REVISION,
            resultRevision: MANAGED_STORE_RUN_REVISION,
            config: { ...identity },
            status: { ...identity },
            owner: { ...identity },
            transcriptBytes: 6,
            resultBytes: 0,
            resumeSafe: true,
            controlSafe: true
          }]
        };
      } else if (operation === "read-tail") {
        response = {
          ok: true,
          authorityVerified: true,
          artifactRevision: MANAGED_STORE_RUN_REVISION,
          offset: 0,
          nextOffset: 6,
          eof: true,
          content: Buffer.from("entry\n").toString("base64")
        };
      } else if (operation === "write-runtime-control") {
        response = { ok: true, authorityVerified: true, updated: true };
      } else if (operation === "write-control") {
        response = {
          ok: true,
          authorityVerified: true,
          controlRevision: MANAGED_STORE_RUN_REVISION,
          receipt: "8".repeat(64)
        };
      } else if (operation === "stop-remove-session") {
        response = {
          ok: true,
          authorityVerified: true,
          terminalRunIds: [MANAGED_STORE_RUN_ID],
          removed: true,
          deletionReceipt: MANAGED_STORE_DELETION_RECEIPT
        };
      } else if (operation === "finalize-deletion") {
        response = {
          ok: true,
          authorityVerified: true,
          finalized: true,
          deletionReceipt: MANAGED_STORE_DELETION_RECEIPT
        };
      } else {
        response = { ok: false };
      }
      this.stdout.end(`${JSON.stringify(response)}\n`);
      this.stderr.end();
      queueMicrotask(() => this.complete(0));
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.complete(null, signal === "SIGTERM" ? "SIGTERM" : "SIGKILL");
    return true;
  }

  private complete(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

class PiMemoryRemoteFiles implements RemoteFileTransportPort {
  readonly #entries = new Map<string, PiMemoryEntry>();
  readonly readPaths: string[] = [];
  #clock = 1;

  readonly pathStyle: "posix" | "win32";
  readonly beforeWrite: ((request: RemoteFileWriteRequest) => void | Promise<void>) | undefined;

  constructor(
    pathStyleOrBefore: "posix" | "win32" | ((request: RemoteFileWriteRequest) => void | Promise<void>) = "posix",
    beforeWrite?: (request: RemoteFileWriteRequest) => void | Promise<void>
  ) {
    this.pathStyle = typeof pathStyleOrBefore === "string" ? pathStyleOrBefore : "posix";
    this.beforeWrite = typeof pathStyleOrBefore === "function" ? pathStyleOrBefore : beforeWrite;
  }

  get paths(): PlatformPath { return this.pathStyle === "win32" ? win32 : remotePath; }

  async realpath(path: string): Promise<string> {
    const accepted = path === "."
      ? this.pathStyle === "win32" ? "C:\\Users\\maker" : "/home/maker"
      : normalizeRemote(path, this.pathStyle);
    this.require(accepted);
    return accepted;
  }

  async stat(path: string): Promise<RemoteFileStat> {
    const entry = this.require(normalizeRemote(path, this.pathStyle));
    return {
      kind: entry.kind,
      size: entry.kind === "file" ? entry.content.byteLength : 0,
      modifiedAt: entry.modifiedAt,
      mode: entry.mode
    };
  }

  async list(path: string): Promise<readonly RemoteDirectoryEntry[]> {
    const parent = normalizeRemote(path, this.pathStyle);
    if (this.require(parent).kind !== "directory") throw new Error("Not a directory.");
    const prefix = `${parent}${this.paths.sep}`;
    return [...this.#entries]
      .filter(([candidate]) => candidate.startsWith(prefix) && !candidate.slice(prefix.length).includes(this.paths.sep))
      .map(([candidate, entry]) => ({ name: candidate.slice(prefix.length), kind: entry.kind }));
  }

  async read(request: RemoteFileReadRequest): Promise<Uint8Array> {
    const path = normalizeRemote(request.path, this.pathStyle);
    this.readPaths.push(path);
    const entry = this.require(path);
    if (entry.kind !== "file" || entry.content.byteLength > request.maximumBytes) throw new Error("Read failed.");
    return Buffer.from(entry.content);
  }

  async write(request: RemoteFileWriteRequest): Promise<void> {
    await this.beforeWrite?.(request);
    const accepted = normalizeRemote(request.path, this.pathStyle);
    if (request.createParents === true) await this.mkdir(this.paths.dirname(accepted), { recursive: true });
    this.#entries.set(accepted, {
      kind: "file",
      mode: request.mode ?? 0o600,
      modifiedAt: this.#clock++,
      content: Buffer.from(request.content)
    });
  }

  async mkdir(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): Promise<void> {
    const accepted = normalizeRemote(path, this.pathStyle);
    if (this.#entries.has(accepted)) return;
    const parent = this.paths.dirname(accepted);
    if (parent !== accepted && !this.#entries.has(parent)) {
      if (options?.recursive !== true) throw new Error("Parent is missing.");
      await this.mkdir(parent, options);
    }
    this.#entries.set(accepted, { kind: "directory", mode: options?.mode ?? 0o700, modifiedAt: this.#clock++ });
  }

  async rename(sourcePath: string, destinationPath: string): Promise<void> {
    const source = normalizeRemote(sourcePath, this.pathStyle);
    const destination = normalizeRemote(destinationPath, this.pathStyle);
    const entry = this.require(source);
    this.#entries.delete(source);
    this.#entries.set(destination, entry);
  }

  async remove(path: string, options?: { readonly recursive?: boolean }): Promise<void> {
    const accepted = normalizeRemote(path, this.pathStyle);
    if (options?.recursive === true) {
      for (const candidate of [...this.#entries.keys()]) {
        if (candidate === accepted || candidate.startsWith(`${accepted}${this.paths.sep}`)) this.#entries.delete(candidate);
      }
      return;
    }
    this.#entries.delete(accepted);
  }

  text(path: string): string {
    const entry = this.require(normalizeRemote(path, this.pathStyle));
    if (entry.kind !== "file") throw new Error("Not a file.");
    return entry.content.toString("utf8");
  }

  allText(): string {
    return [...this.#entries.values()]
      .filter((entry): entry is Extract<PiMemoryEntry, { kind: "file" }> => entry.kind === "file")
      .map((entry) => entry.content.toString("utf8"))
      .join("\n");
  }

  has(path: string): boolean {
    return this.#entries.has(normalizeRemote(path, this.pathStyle));
  }

  private require(path: string): PiMemoryEntry {
    const entry = this.#entries.get(path);
    if (entry === undefined) throw new Error(`Remote path is missing: ${path}`);
    return entry;
  }
}

class ManualRemoteProcess extends EventEmitter implements RemoteProcessHandle {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly input: Buffer[] = [];
  readonly authorityCommits: Record<string, unknown>[] = [];
  #controlPending = Buffer.alloc(0);
  #bootstrapped = false;
  #authorityCommitPending = Buffer.alloc(0);
  #awaitingAuthorityCommit = false;
  #authorityCommitEpoch = 0;
  #authorityCommitDigest = "";
  readonly #authorityCommitGate: Promise<void> | undefined;
  readonly #authorityState: {
    readonly inputAcknowledged: number;
    readonly outputSequence?: number;
    readonly recoveryOutputHighWater?: number;
  };

  constructor(authorityState: {
    readonly inputAcknowledged?: number;
    readonly outputSequence?: number;
    readonly recoveryOutputHighWater?: number;
    readonly recoveryRejection?: "child_absent" | "launch_mismatch";
    readonly mismatchedAuthority?: boolean;
    readonly clockOffsetMs?: number;
    readonly authorityCommitGate?: Promise<void>;
    readonly completeKill?: boolean;
  } = {}) {
    super();
    this.#authorityCommitGate = authorityState.authorityCommitGate;
    this.#authorityState = {
      inputAcknowledged: authorityState.inputAcknowledged ?? 0,
      ...(authorityState.outputSequence === undefined ? {} : { outputSequence: authorityState.outputSequence }),
      ...(authorityState.recoveryOutputHighWater === undefined
        ? {}
        : { recoveryOutputHighWater: authorityState.recoveryOutputHighWater })
    };
    this.stdin.on("data", (chunk: Buffer | string) => {
      const content = Buffer.from(chunk);
      if (this.#bootstrapped) {
        this.#consumePostBootstrapInput(content);
        return;
      }
      this.input.push(content);
      this.#controlPending = Buffer.concat([this.#controlPending, content]);
      const newline = this.#controlPending.indexOf(0x0a);
      if (newline < 0) return;
      const value = JSON.parse(this.#controlPending.subarray(0, newline).toString("utf8")) as Record<string, unknown>;
      this.#bootstrapped = true;
      if (value.action === "kill") {
        if (authorityState.completeKill !== false) queueMicrotask(() => this.complete(0));
        return;
      }
      if (value.action !== "ensure") return;
      const requested = value.authority as Record<string, unknown>;
      const recovery = requested.recovery as Record<string, unknown> | undefined;
      const generation = Number(requested.runtimeGeneration);
      const outputCursor = Number(value.outputCursor ?? 0);
      const recovering = recovery !== undefined && generation === Number(recovery.runtimeGeneration) + 1;
      if (recovery !== undefined && authorityState.recoveryRejection !== undefined) {
        this.stdout.write(testControlFrame(8, {
          ok: false,
          recoveryRejected: true,
          authorityVerified: true,
          reason: authorityState.recoveryRejection
        }));
        return;
      }
      const authority = recovery === undefined ? {
        format: 1,
        targetId: requested.targetId,
        routeIdentity: requested.routeIdentity,
        recoveryIdentity: requested.recoveryIdentity,
        spawnIdentity: requested.spawnIdentity,
        runtimeGeneration: generation,
        compatibilityHash: requested.compatibilityHash,
        trustedRunnerScriptSha256: requested.trustedRunnerScriptSha256,
        identity: value.identity,
        launchHash: value.launchHash,
        childProcessLaunchHash: requested.candidateProcessLaunchHash,
        pid: 4242,
        processStartIdentity: "c".repeat(64),
        startedAt: Date.now() + (authorityState.clockOffsetMs ?? 0) - 1_000,
        epoch: 1,
        issuedAt: Date.now() + (authorityState.clockOffsetMs ?? 0),
        attestation: "d".repeat(64)
      } : {
        ...recovery,
        spawnIdentity: requested.spawnIdentity,
        runtimeGeneration: generation,
        epoch: Number(recovery.epoch) + (recovering ? 1 : 0),
        issuedAt: recovering
          ? Date.now() + (authorityState.clockOffsetMs ?? 0)
          : recovery.issuedAt,
        attestation: recovering ? "e".repeat(64) : recovery.attestation
      };
      const authorityDigest = createHash("sha256").update(JSON.stringify(authority)).digest("hex");
      this.#awaitingAuthorityCommit = true;
      this.#authorityCommitEpoch = Number(authority.epoch);
      this.#authorityCommitDigest = authorityDigest;
      this.stdout.write(testControlFrame(8, {
        ok: true,
        authority: authorityState.mismatchedAuthority ? { ...authority, pid: 4243 } : authority,
        state: {
          inputAcknowledged: this.#authorityState.inputAcknowledged,
          outputAcknowledged: outputCursor,
          outputSequence: this.#authorityState.outputSequence ?? outputCursor,
          authorityCommitRequired: true,
          authorityDigest,
          ...(recovering ? {
            recoveryOutputHighWater: this.#authorityState.recoveryOutputHighWater ?? outputCursor
          } : {})
        }
      }));
    });
  }

  #consumePostBootstrapInput(content: Buffer): void {
    if (!this.#awaitingAuthorityCommit) {
      this.input.push(content);
      return;
    }
    this.#authorityCommitPending = Buffer.concat([this.#authorityCommitPending, content]);
    if (this.#authorityCommitPending.byteLength < 5) return;
    const type = this.#authorityCommitPending.readUInt8(0);
    const length = this.#authorityCommitPending.readUInt32BE(1);
    if (type !== 9 || length > 64 * 1024) throw new Error("Invalid authority commit test frame.");
    if (this.#authorityCommitPending.byteLength < length + 5) return;
    const commit = JSON.parse(
      this.#authorityCommitPending.subarray(5, length + 5).toString("utf8")
    ) as Record<string, unknown>;
    if (
      commit.format !== 1 || commit.epoch !== this.#authorityCommitEpoch ||
      commit.authorityDigest !== this.#authorityCommitDigest
    ) throw new Error("Invalid authority commit test envelope.");
    this.authorityCommits.push(commit);
    this.#awaitingAuthorityCommit = false;
    const tail = this.#authorityCommitPending.subarray(length + 5);
    this.#authorityCommitPending = Buffer.alloc(0);
    const acknowledge = (): void => {
      this.stdout.write(testControlFrame(10, {
        ok: true,
        epoch: this.#authorityCommitEpoch,
        authorityDigest: this.#authorityCommitDigest
      }));
      if (tail.byteLength > 0) this.input.push(tail);
    };
    if (this.#authorityCommitGate === undefined) acknowledge();
    else void this.#authorityCommitGate.then(acknowledge);
  }

  kill(): boolean {
    this.complete(-1, "SIGKILL");
    return true;
  }

  complete(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

class SignalOnlyRemoteProcess extends ManualRemoteProcess {
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];

  override kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }
}

function remoteFactory(registry: Pick<RemoteHostRegistry, "transports">, authorityRoot: string, authority = {
  targetTrusted: true, executionCurrent: true
}): RemotePiProcessFactory {
  const store = {
    getTarget: (targetId: string) => ({
      descriptor: {
        id: targetId,
        trusted: authority.targetTrusted,
        managed: true,
        remoteWorkspace: TEST_REMOTE_WORKSPACE
      }
    })
  } as unknown as Pick<OperationalStore, "getTarget">;
  return new RemotePiProcessFactory({
    authorityRoot,
    store,
    remoteExecution: {
      workspace: async (binding, signal) => {
        if (binding.kind !== "ssh") throw new Error("The SSH test transport received a peer binding.");
        const { lease } = await registry.transports(binding.hostTargetId, binding.hostId, signal);
        if (!lease.capabilities.fileTransfer || lease.files === undefined) {
          throw new Error("Remote file transport is unavailable.");
        }
        if (!lease.capabilities.processStreaming || lease.processes === undefined) {
          throw new Error("Remote process transport is unavailable.");
        }
        return {
          kind: "ssh",
          binding,
          executionIdentity: "ssh-test-execution",
          authorityIdentity: "ssh-test-authority",
          pathStyle: "posix",
          files: lease.files,
          processes: { open: async (request) => request.args[0]?.includes("/session-")
            ? new SessionFileRemoteProcess(lease.files!) : lease.processes!.open(request) },
          ...(lease.capabilities.tcpForwarding && lease.forwarding !== undefined
            ? { forwarding: lease.forwarding }
            : {}),
          assertCurrent: () => { if (!authority.executionCurrent) throw new Error("Remote execution authority changed."); },
          assertFilesCurrent: () => undefined,
          assertForwardingCurrent: () => undefined
        } satisfies RemoteWorkspaceAuthority;
      }
    }
  });
}

function testNativeSession(snapshot?: string): string {
  return `${JSON.stringify({ type: "session", version: 3, id: "native", timestamp: new Date(0).toISOString(), cwd: "/workspace", ...(snapshot === undefined ? {} : { snapshot }) })}\n`;
}

async function seedRemoteNativeSession(files: PiMemoryRemoteFiles, content: string): Promise<void> {
  const root = remotePath.join("/home/maker", ".joko", "sessions", createHash("sha256").update([
    "target-a", JSON.stringify({ kind: "ssh", hostTargetId: "target-a", hostId: "host-a" })
  ].join("\0")).digest("hex").slice(0, 32));
  await files.write({ path: remotePath.join(root, "native.jsonl"), content: Buffer.from(content), createParents: true, mode: 0o600 });
}

class SessionFileRemoteProcess extends EventEmitter implements RemoteProcessHandle {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  constructor(files: RemoteFileTransportPort) {
    super();
    const chunks: Buffer[] = [];
    this.stdin.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    this.stdin.on("end", () => { void (async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, any>;
        let existing: Buffer | undefined;
        try { existing = Buffer.from(await files.read({ path: body.path, maximumBytes: 64 * 1024 * 1024 })); } catch { /* Missing fixture native storage. */ }
        if (existing !== undefined) {
          const header = JSON.parse(existing.toString("utf8").split("\n")[0]!);
          if (header.type !== "session" || header.version !== 3 || header.id !== body.nativeSessionId || header.cwd !== body.cwd) throw new Error("Identity mismatch");
        }
        if (body.action === "trash") {
          if (!existing || createHash("sha256").update(existing).digest("hex") !== body.sha256) throw new Error("Wrong deletion snapshot");
          await files.remove(body.path);
          this.stdout.end(JSON.stringify({ ok: true, trashed: true, sha256: body.sha256, recoveryKey: body.recoveryKey }));
        } else if (body.action === "remove") {
          if (existing !== undefined) await files.remove(body.path);
          this.stdout.end(JSON.stringify({ ok: true, removed: existing !== undefined }));
        } else {
          if (existing === undefined) {
            if (body.action === "confirm") throw new Error("Missing Session");
            await files.write({ path: body.path, content: Buffer.from(body.content, "base64"), mode: 0o600 });
          }
          this.stdout.end(JSON.stringify({ ok: true, created: existing === undefined }));
        }
        this.exitCode = 0;
      } catch { this.stdout.end(); this.exitCode = 1; }
      this.stderr.end();
      this.emit("exit", this.exitCode, null);
    })(); });
  }
  kill(): boolean { this.signalCode = "SIGKILL"; this.stdout.end(); this.stderr.end(); this.emit("exit", null, "SIGKILL"); return true; }
}

function testRecoveryIdentity(
  sessionId: string,
  targetId: string,
  binding: RemoteWorkspaceBinding
): string {
  const routeIdentity = binding.kind === "ssh"
    ? JSON.stringify({ kind: binding.kind, hostTargetId: binding.hostTargetId, hostId: binding.hostId })
    : JSON.stringify({
        kind: binding.kind,
        controllerDeviceId: binding.controllerDeviceId,
        targetDeviceId: binding.targetDeviceId
      });
  return createHash("sha256").update([sessionId, targetId, routeIdentity].join("\0")).digest("hex");
}

function normalizeRemote(value: string, pathStyle: "posix" | "win32" = "posix"): string {
  const paths = pathStyle === "win32" ? win32 : remotePath;
  if (!paths.isAbsolute(value)) throw new Error("Remote path must be absolute.");
  const normalized = paths.normalize(value);
  if (normalized !== value) throw new Error("Unsafe remote path.");
  return normalized;
}
