import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { CodexBackendAdapter } from "@joko/adapter-codex";
import type { TargetDescriptor } from "@joko/core";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import type {
  RemoteProcessHandle,
  RemoteProcessStartRequest,
  RemoteProcessTransportPort,
  RemoteForwardingTransportPort,
  RemoteSshTransportLease
} from "@joko/remote-ssh";
import type { RemoteHostRecord, StoredTarget } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteCodexRuntimeResolver } from "./remote-codex-read-runtime.js";
import { uninstallRemoteCodex } from "./remote-codex-installation.js";
import type { RemoteExecutionRouter } from "./remote-execution-router.js";
import type { CodexMcpBridgeManager } from "./remote-codex-mcp-bridge.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("RemoteCodexRuntimeResolver", () => {
  it("rejects native candidate discovery on a warm SSH runtime after uninstall", async () => {
    const fixture = createFixture({ nativeThread: true });
    const adapter = new CodexBackendAdapter({ instanceGeneration: 1, remoteRuntimes: fixture.resolver });
    cleanups.push(() => adapter.dispose());
    const target = { ...fixture.target, workspaceRoot: "/srv/project-real",
      remoteWorkspace: { ...fixture.target.remoteWorkspace!, workspaceRoot: "/srv/project-real" } };
    fixture.stored = { ...fixture.stored, descriptor: target };
    await expect(adapter.listNativeSessions(target)).resolves.toMatchObject([{ nativeSessionId: "native-thread" }]);
    const runtime = await fixture.resolver.resolve(target);
    const generation = runtime.host.generation;
    await expect(uninstallRemoteCodex(fixture.processes, runtime.assertCurrent)).resolves.toMatchObject({ state: "not_installed" });

    await expect(adapter.listNativeSessions(target)).rejects.toThrow("The remote Codex runtime is unavailable");
    expect(fixture.processes.clientMessages.filter((message) => message.method === "thread/list")).toHaveLength(1);
    expect(await fixture.resolver.resolve(target)).toBe(runtime);
    expect(runtime.host.isActiveGeneration(generation)).toBe(true);
  });

  it.each([false, true])("preflights a prepared target without stored runtime authority (Device peer=%s)", async peerWin32 => {
    const fixture = createFixture({ peerWin32 });
    cleanups.push(() => fixture.resolver.forceShutdown());
    const binding = fixture.target.remoteWorkspace!;
    const target = { ...fixture.target, id: "prepared-target", trusted: false,
      remoteWorkspace: { ...binding, workspaceRoot: peerWin32 ? binding.workspaceRoot : "/srv/project-real" } };
    let current = true;
    const assertCurrent = () => { if (!current) throw new Error("Prepared authority retired"); };
    await expect(fixture.resolver.validateRegistration(target, assertCurrent)).resolves.toBeUndefined();
    expect(fixture.readTarget).not.toHaveBeenCalled();
    expect(fixture.capture).toHaveBeenCalledExactlyOnceWith(target.remoteWorkspace);
    expect(fixture.processes.requests).toHaveLength(peerWin32 ? 0 : 1);
    current = false;
    await expect(fixture.resolver.validateRegistration(target, assertCurrent)).rejects.toThrow("Prepared authority retired");
    expect(fixture.capture).toHaveBeenCalledOnce();
    await expect(fixture.resolver.resolve(target)).rejects.toThrow();
  });

  it.each([{ label: "SSH", options: {} as FixtureOptions }, { label: "Device", options: { peerWin32: true } as FixtureOptions }])(
    "opens the exact audited $label exec-server on its captured transport and rejects a retired authority", async ({ options }) => {
      const fixture = createFixture(options);
      cleanups.push(() => fixture.resolver.forceShutdown());
      const runtime = await fixture.resolver.resolve(fixture.target), signal = new AbortController().signal;
      const child = await runtime.openExecServerProcess!(signal);
      try {
        expect(fixture.processes.requests.at(-1)).toMatchObject({
          executable: options.peerWin32 ? DEVICE_PEER_RUNTIME_EXECUTABLES.codex : "/home/test/.joko/runtime/v1/codex-home/packages/standalone/current/bin/codex",
          args: ["exec-server", "--listen", "stdio://"], cwd: runtime.workspaceRoot,
          env: { CODEX_HOME: options.peerWin32 ? "C:\\work\\project\\.joko\\runtime\\v1\\codex-home" : "/home/test/.joko/runtime/v1/codex-home" }
        });
        fixture.authorityCurrent = false;
        await expect(runtime.openExecServerProcess!(signal)).rejects.toThrow();
      } finally { child.kill(); }
    });
  it.each([{}, { peerWin32: true }])("never boots the remote daemon if its desktop policy cannot be published (%j)", async options => {
    const fixture = createFixture(options);
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    const spy = vi.spyOn(fixture.processes, "open").mockImplementation(async request => {
      expect(request.args[1]).toContain("joko-computer.rules");
      const handle = new FakeRemoteProcess();
      setImmediate(() => handle.finish(20));
      return handle;
    });
    await expect(runtime.host.ensureStarted()).rejects.toThrow();
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0]![0].args[1]).toContain("joko-computer.rules");
  });

  it("runs the audited Codex locator on a Win32 Device peer without PATH probing", async () => {
    const fixture = createFixture({ peerWin32: true });
    cleanups.push(() => fixture.resolver.forceShutdown());

    const runtime = await fixture.resolver.resolve(fixture.target);
    expect(runtime.workspaceRoot).toBe("C:\\work\\project");
    expect(fixture.processes.requests).toEqual([]);
    await runtime.host.ensureStarted();
    expect(fixture.processes.requests[0]).toMatchObject({ executable: DEVICE_PEER_RUNTIME_EXECUTABLES.node,
      args: ["-e", expect.stringContaining("joko-computer.rules")], cwd: runtime.workspaceRoot });

    expect(fixture.processes.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        executable: DEVICE_PEER_RUNTIME_EXECUTABLES.codex,
        cwd: "C:\\work\\project",
        env: { CODEX_HOME: "C:\\work\\project\\.joko\\runtime\\v1\\codex-home" }
      })
    ]));
    expect(fixture.processes.requests.some((request) => request.executable === "/bin/sh")).toBe(false);
  });

  it("runs the audited Codex locator on a POSIX Device peer without an SSH shell probe", async () => {
    const fixture = createFixture({ peerPosix: true });
    cleanups.push(() => fixture.resolver.forceShutdown());

    const runtime = await fixture.resolver.resolve(fixture.target);
    expect(runtime.workspaceRoot).toBe("/work/project");
    expect(fixture.processes.requests).toEqual([]);
    await runtime.host.ensureStarted();

    expect(fixture.processes.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        executable: DEVICE_PEER_RUNTIME_EXECUTABLES.codex,
        cwd: "/work/project",
        env: { CODEX_HOME: "/work/project/.joko/runtime/v1/codex-home" }
      })
    ]));
    expect(fixture.processes.requests.some((request) => request.executable === "/bin/sh")).toBe(false);
  });

  it.each([
    { label: "SSH", options: {} as FixtureOptions, roots: ["/srv/worktree-a", "/srv/worktree-b"] as const },
    { label: "Device peer", options: { peerWin32: true } as FixtureOptions,
      roots: ["C:\\work\\worktree-a", "C:\\work\\worktree-b"] as const }
  ])("keeps two concurrent derived $label workspaces independently current", async ({ options, roots }) => {
    const fixture = createFixture(options);
    cleanups.push(() => fixture.resolver.forceShutdown());
    const derived = roots.map((workspaceRoot) => ({
      ...fixture.target,
      workspaceRoot,
      remoteWorkspace: { ...fixture.target.remoteWorkspace!, workspaceRoot }
    }));

    const [first, second] = await Promise.all(derived.map(async (target) => fixture.resolver.resolve(target)));
    expect(first).not.toBe(second);
    expect(first!.workspaceRoot).toBe(roots[0]);
    expect(second!.workspaceRoot).toBe(roots[1]);
    expect(() => first!.assertCurrent()).not.toThrow();
    expect(() => second!.assertCurrent()).not.toThrow();
    expect(fixture.capture).toHaveBeenCalledTimes(2);
  });

  it("uses the fixed isolated runtime, bootstraps the daemon, and carries JSON-RPC over its bounded WebSocket proxy", async () => {
    const fixture = createFixture({ daemonInitiallyReady: false });
    cleanups.push(() => fixture.resolver.forceShutdown());

    const runtime = await fixture.resolver.resolve(fixture.target);
    expect(runtime.workspaceRoot).toBe("/srv/project-real");
    expect(runtime.profileKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(runtime.executionDomain).not.toContain("private-fixture-secret");
    expect(fixture.processes.requests[0]).toMatchObject({
      executable: "/bin/sh",
      cwd: "/srv/project",
      args: ["-c", expect.stringContaining(".joko-runtime-ready-v1")]
    });

    const generation = await runtime.host.ensureStarted();
    expect(runtime.host.isActiveGeneration(generation)).toBe(true);
    await expect(runtime.host.request("thread/list", {
      cwd: "/srv/project-real",
      limit: 100,
      useStateDbOnly: true
    })).resolves.toMatchObject({ value: { data: [], nextCursor: null } });
    const invocations = fixture.processes.requests.map((request) => request.args.join(" "));
    expect(invocations).toEqual([
      expect.stringContaining("packages/standalone/current/bin/codex"),
      expect.stringContaining("joko-computer.rules"),
      "app-server daemon version",
      "app-server daemon bootstrap --remote-control",
      "app-server daemon version",
      "app-server proxy --sock /home/test/.joko/runtime/v1/codex-home/app-server-control/app-server-control.sock"
    ]);
    expect(fixture.processes.requests[1]).toMatchObject({ executable: "/bin/sh", cwd: "/srv/project-real",
      args: ["-c", expect.stringContaining("joko-computer.rules"), "joko-rules", "/home/test/.joko/runtime/v1/codex-home"] });
    for (const request of fixture.processes.requests.slice(2)) {
      expect(request).toMatchObject({
        executable: "/home/test/.joko/runtime/v1/codex-home/packages/standalone/current/bin/codex",
        cwd: "/srv/project-real",
        env: { CODEX_HOME: "/home/test/.joko/runtime/v1/codex-home" }
      });
    }
    expect(fixture.processes.clientMessages.map((message) => message.method)).toEqual([
      "initialize",
      "initialized",
      "thread/list"
    ]);

    const cached = await fixture.resolver.resolve(fixture.target);
    expect(cached).toBe(runtime);
    expect(fixture.capture).toHaveBeenCalledOnce();
  });

  it("cancels the owned daemon bootstrap when the Codex host is retired during startup", async () => {
    let reportBootstrap!: (value: { request: RemoteProcessStartRequest; handle: FakeRemoteProcess }) => void;
    const entered = new Promise<{ request: RemoteProcessStartRequest; handle: FakeRemoteProcess }>(resolve => { reportBootstrap = resolve; });
    const fixture = createFixture({ daemonInitiallyReady: false, holdDaemonBootstrap: (request, handle) => reportBootstrap({ request, handle }) });
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    const starting = runtime.host.ensureStarted().then(() => undefined, error => error);
    const bootstrap = await entered;
    await runtime.host.forceShutdown();
    expect(bootstrap.request.signal?.aborted).toBe(true);
    expect(bootstrap.handle.signalCode).toBe("SIGKILL");
    expect(await starting).toBeInstanceOf(Error);
    expect(fixture.processes.requests.some(request => request.args[1] === "proxy")).toBe(false);
  });

  it("drains a daemon version response already buffered with exit status before the SSH handle is adopted", async () => {
    const fixture = createFixture({ daemonVersionBeforeOpen: true });
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    await runtime.host.ensureStarted();
    await expect(runtime.host.request("thread/list", { cwd: "/srv/project-real", limit: 100, useStateDbOnly: true }))
      .resolves.toMatchObject({ value: { data: [], nextCursor: null } });
    expect(fixture.processes.requests.slice(1).map(request => request.args.join(" "))).toEqual([
      expect.stringContaining("joko-computer.rules"),
      "app-server daemon version",
      "app-server proxy --sock /home/test/.joko/runtime/v1/codex-home/app-server-control/app-server-control.sock"
    ]);
  });

  it("retires a late SSH proxy handle when the Target is renamed before adoption", async () => {
    const fixture = createFixture({});
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    const open = fixture.processes.open.bind(fixture.processes);
    let enter!: (value: { readonly handle: RemoteProcessHandle; readonly signal: AbortSignal }) => void;
    const entered = new Promise<{ readonly handle: RemoteProcessHandle; readonly signal: AbortSignal }>((resolve) => { enter = resolve; });
    let resume!: () => void;
    const hold = new Promise<void>((resolve) => { resume = resolve; });
    vi.spyOn(fixture.processes, "open").mockImplementation(async (request) => {
      const handle = await open(request);
      if (request.args[1] === "proxy") {
        enter({ handle, signal: request.signal! });
        await hold;
      }
      return handle;
    });
    const startup = runtime.host.ensureStarted().catch((error: unknown) => error);
    try {
      const { handle, signal } = await entered;
      const kill = vi.spyOn(handle, "kill");
      const renamed = { ...fixture.target, displayName: "Renamed project" };
      const previousRevision = fixture.stored.revision;
      fixture.stored = { ...fixture.stored, descriptor: renamed, revision: fixture.stored.revision + 1n };
      fixture.resolver.adoptTargetDisplayNameChange(renamed.id, previousRevision, fixture.stored.revision);
      resume();
      expect(await startup).toMatchObject({ code: "spawn_failed" });
      expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      expect(handle.signalCode).toBe("SIGKILL");
      expect(signal.aborted).toBe(true);
      expect(fixture.processes.clientMessages).toEqual([]);

      const current = await fixture.resolver.resolve(renamed);
      expect(current).not.toBe(runtime);
      await current.host.ensureStarted();
      expect(fixture.processes.clientMessages.map(message => message.method)).toContain("initialize");
    } finally { resume(); }
  });

  it("keeps an initialized SSH runtime current through the exact committed display-name edit", async () => {
    const fixture = createFixture({});
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    const generation = await runtime.host.ensureStarted();
    const requestCount = fixture.processes.requests.length;
    const previousRevision = fixture.stored.revision;
    const renamed = { ...fixture.target, displayName: "Renamed project" };
    fixture.stored = { ...fixture.stored, descriptor: renamed, revision: previousRevision + 1n };
    fixture.resolver.adoptTargetDisplayNameChange(renamed.id, previousRevision, fixture.stored.revision);
    expect(() => runtime.assertCurrent()).not.toThrow();
    expect(await fixture.resolver.resolve(renamed)).toBe(runtime);
    expect(runtime.host.isActiveGeneration(generation)).toBe(true);
    await expect(runtime.host.request("thread/list", { cwd: "/srv/project-real", limit: 100, useStateDbOnly: true }))
      .resolves.toMatchObject({ value: { data: [], nextCursor: null } });
    expect(fixture.processes.requests).toHaveLength(requestCount);
    expect(fixture.processes.clientMessages.filter(message => message.method === "initialize")).toHaveLength(1);
    fixture.authorityCurrent = false;
    expect(() => runtime.assertCurrent()).toThrow("SSH authority changed");
  });

  it.each(["trust", "binding", "revision", "trust-aba", "ssh"] as const)("keeps the original %s fence across a display-name edit", async change => {
    const fixture = createFixture({});
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    await runtime.host.ensureStarted();
    const original = fixture.stored;
    if (change === "revision") fixture.stored = { ...fixture.stored, revision: fixture.stored.revision + 1n };
    if (change === "trust-aba") {
      fixture.stored = { ...fixture.stored, descriptor: { ...fixture.target, trusted: false }, revision: fixture.stored.revision + 1n };
      expect(() => runtime.assertCurrent()).toThrow("Target authority changed");
      fixture.stored = { ...fixture.stored, descriptor: fixture.target, revision: fixture.stored.revision + 1n };
    }
    const previousRevision = fixture.stored.revision;
    const renamed = { ...original.descriptor, displayName: "Renamed project",
      ...(change === "trust" ? { trusted: false } : {}),
      ...(change === "binding" ? { remoteWorkspace: { ...fixture.target.remoteWorkspace!, hostId: "other-host" } } : {}) };
    fixture.stored = { ...fixture.stored, descriptor: renamed, revision: previousRevision + 1n };
    if (change === "ssh") fixture.authorityCurrent = false;
    fixture.resolver.adoptTargetDisplayNameChange(renamed.id, previousRevision, fixture.stored.revision);
    expect(() => runtime.assertCurrent()).toThrow("Target authority changed");
    expect(fixture.processes.clientMessages.filter(message => message.method === "initialize")).toHaveLength(1);
  });

  it("fences exact Target and SSH authority revisions and never surfaces remote stderr", async () => {
    const fixture = createFixture({ probeVersion: "codex-cli 9.9.9", stderr: "private-fixture-secret" });
    cleanups.push(() => fixture.resolver.forceShutdown());
    const failure = await fixture.resolver.resolve(fixture.target).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain("private-fixture-secret");
    expect(fixture.processes.requests).toHaveLength(1);

    const valid = createFixture({});
    cleanups.push(() => valid.resolver.forceShutdown());
    const runtime = await valid.resolver.resolve(valid.target);
    runtime.assertCurrent();
    valid.stored = { ...valid.stored, revision: valid.stored.revision + 1n };
    expect(() => runtime.assertCurrent()).toThrow("Target authority changed");

    const sshDrift = createFixture({});
    cleanups.push(() => sshDrift.resolver.forceShutdown());
    const sshRuntime = await sshDrift.resolver.resolve(sshDrift.target);
    sshDrift.authorityCurrent = false;
    expect(() => sshRuntime.assertCurrent()).toThrow("SSH authority changed");
  });

  it("rejects authority drift before a mutation write and marks a post-write disconnect uncertain", async () => {
    const stale = createFixture({});
    cleanups.push(() => stale.resolver.forceShutdown());
    const staleRuntime = await stale.resolver.resolve(stale.target);
    await staleRuntime.host.ensureStarted();
    stale.authorityCurrent = false;
    await expect(staleRuntime.host.request("turn/start", { threadId: "thread-one", input: [] }, {
      mutation: true,
      beforeDispatch: staleRuntime.assertCurrent
    })).rejects.toThrow("SSH authority changed");
    expect(stale.processes.clientMessages.map((message) => message.method)).not.toContain("turn/start");

    const disconnected = createFixture({ disconnectOnMethod: "turn/start" });
    cleanups.push(() => disconnected.resolver.forceShutdown());
    const disconnectedRuntime = await disconnected.resolver.resolve(disconnected.target);
    await disconnectedRuntime.host.ensureStarted();
    await expect(disconnectedRuntime.host.request("turn/start", { threadId: "thread-one", input: [] }, {
      mutation: true,
      beforeDispatch: disconnectedRuntime.assertCurrent
    })).rejects.toMatchObject({ stateMayHaveChanged: true });
    expect(disconnected.processes.clientMessages.filter((message) => message.method === "turn/start")).toHaveLength(1);
  });

  it("opens and retires MCP routes through the forwarding capability captured with the app-server process", async () => {
    const released = vi.fn(async () => undefined);
    const shutdown = vi.fn(async () => undefined);
    const open = vi.fn(async (authority, input) => {
      authority.assertCurrent();
      authority.assertForwardingCurrent();
      expect(authority.forwarding).toBeDefined();
      expect(input).toMatchObject({ sessionId: "session-one", targetId: "target-codex", generation: 2, threadId: "thread-one" });
      return { routes: [], assertCurrent: authority.assertCurrent, release: released };
    });
    const fixture = createFixture({ mcpBridge: { open, shutdown } });
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    const bridge = await runtime.openMcpBridge!({
      sessionId: "session-one", targetId: fixture.target.id, generation: 2, threadId: "thread-one",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => { throw new Error("No call expected."); }
    });
    expect(open).toHaveBeenCalledOnce();
    fixture.authorityCurrent = false;
    expect(() => bridge.assertCurrent()).toThrow("SSH authority changed");
    await fixture.resolver.forceShutdown();
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it("rechecks the original mutation authority after async proof at the actual WebSocket frame head", async () => {
    const fixture = createFixture({});
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    await runtime.host.ensureStarted();
    let release!: () => void;
    let entered!: () => void;
    const proofEntered = new Promise<void>(resolve => { entered = resolve; });
    const proof = new Promise<void>(resolve => { release = resolve; });
    let queueCurrent = true;
    const request = runtime.host.request("turn/start", { threadId: "thread-one", input: [] }, {
      mutation: true,
      beforeDispatch: () => { if (!queueCurrent) throw new Error("Original Queue authority changed."); },
      beforeDispatchAsync: async () => { entered(); await proof; }
    });
    const outcome = request.catch((error: unknown) => error);
    await proofEntered; queueCurrent = false; release();
    await expect(outcome).resolves.toMatchObject({ message: "Original Queue authority changed." });
    expect(fixture.processes.clientMessages.some(message => message.method === "turn/start")).toBe(false);
  });

  it("does not write a remote mutation whose request was cancelled while the file proof was pending", async () => {
    const fixture = createFixture({});
    cleanups.push(() => fixture.resolver.forceShutdown());
    const runtime = await fixture.resolver.resolve(fixture.target);
    await runtime.host.ensureStarted();
    let release!: () => void;
    let entered!: () => void;
    const proofEntered = new Promise<void>(resolve => { entered = resolve; });
    const proof = new Promise<void>(resolve => { release = resolve; });
    const controller = new AbortController();
    const outcome = runtime.host.request("turn/start", { threadId: "thread-one", input: [] }, {
      mutation: true, signal: controller.signal, beforeDispatchAsync: async () => { entered(); await proof; }
    }).catch((error: unknown) => error);
    await proofEntered; controller.abort(); release();
    await expect(outcome).resolves.toMatchObject({ stateMayHaveChanged: false });
    expect(fixture.processes.clientMessages.some(message => message.method === "turn/start")).toBe(false);
  });
});

interface FixtureOptions {
  readonly nativeThread?: boolean;
  readonly peerWin32?: boolean;
  readonly peerPosix?: boolean;
  readonly daemonInitiallyReady?: boolean;
  readonly daemonVersionBeforeOpen?: boolean;
  readonly holdDaemonBootstrap?: (request: RemoteProcessStartRequest, handle: FakeRemoteProcess) => void;
  readonly probeVersion?: string;
  readonly stderr?: string;
  readonly disconnectOnMethod?: string;
  readonly mcpBridge?: Pick<CodexMcpBridgeManager, "open" | "shutdown">;
}

function createFixture(options: FixtureOptions) {
  const remoteWorkspace = options.peerWin32 === true
    ? { kind: "device_peer" as const, controllerDeviceId: "controller-a", targetDeviceId: "desktop-win", workspaceRoot: "C:\\work\\project" }
    : options.peerPosix === true
      ? { kind: "device_peer" as const, controllerDeviceId: "controller-a", targetDeviceId: "desktop-posix", workspaceRoot: "/work/project" }
    : { kind: "ssh" as const, hostTargetId: "target-codex", hostId: "host-a", workspaceRoot: "/srv/project" };
  const target: TargetDescriptor = {
    id: "target-codex",
    backendId: "codex",
    displayName: "Remote Codex",
    workspaceRoot: "D:\\service-owned-placeholder",
    managed: false,
    trusted: true,
    remoteWorkspace
  };
  const host: RemoteHostRecord = {
    autoConnect: false,
    autoConnectRevision: 1n,
    ownerId: "owner-a",
    targetId: target.id,
    id: "host-a",
    hostname: "host.example",
    port: 22,
    user: "test",
    source: "manual",
    authenticationMode: "system_agent",
    trust: { algorithm: "ssh-ed25519", fingerprint: "SHA256:pinned-host", pinnedAt: 1 },
    status: { state: "ready", changedAt: 1 },
    createdAt: 1,
    updatedAt: 1,
    revision: 7n
  };
  const processes = new FakeRemoteProcesses(options);
  const forwarding: RemoteForwardingTransportPort = {
    open: async () => { throw new Error("Unexpected forwarding stream."); },
    listen: async () => { throw new Error("Unexpected reverse-forward listener."); }
  };
  const lease: RemoteSshTransportLease = {
    capabilities: {
      commandExecution: true,
      processStreaming: true,
      interactiveTerminal: true,
      fileTransfer: true,
      tcpForwarding: true
    },
    processes,
    forwarding
  };
  const fixture = {
    target,
    host,
    processes,
    stored: {
      descriptor: target,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
      revision: 11n
    } satisfies StoredTarget,
    authorityCurrent: true,
    capture: vi.fn()
  };
  fixture.capture.mockImplementation(async (binding) => ({
    kind: remoteWorkspace.kind,
    binding,
    executionIdentity: remoteWorkspace.kind === "device_peer"
      ? JSON.stringify({ kind: "device_peer", controllerDeviceId: "controller-a", targetDeviceId: remoteWorkspace.targetDeviceId })
      : JSON.stringify({ ownerId: host.ownerId, hostId: host.id }),
    authorityIdentity: `${host.revision}:3`,
    pathStyle: options.peerWin32 === true ? "win32" as const : "posix" as const,
    processes,
    forwarding,
    assertCurrent: () => { if (!fixture.authorityCurrent) throw new Error("SSH authority changed"); },
    assertForwardingCurrent: () => { if (!fixture.authorityCurrent) throw new Error("SSH forwarding authority changed"); }
  }));
  const readTarget = vi.fn(() => fixture.stored);
  const resolver = new RemoteCodexRuntimeResolver({
    store: { getTarget: readTarget },
    remoteExecution: { processes: fixture.capture } as unknown as Pick<RemoteExecutionRouter, "processes">,
    ...(options.mcpBridge === undefined ? {} : { mcpBridge: options.mcpBridge })
  });
  return Object.assign(fixture, { resolver, readTarget });
}

class FakeRemoteProcesses implements RemoteProcessTransportPort {
  readonly requests: RemoteProcessStartRequest[] = [];
  readonly clientMessages: Array<{ readonly method: string; readonly id?: number }> = [];
  #daemonReady: boolean;
  readonly #daemonVersionBeforeOpen: boolean;
  readonly #holdDaemonBootstrap: FixtureOptions["holdDaemonBootstrap"];
  readonly #probeVersion: string;
  readonly #stderr: string;
  readonly #disconnectOnMethod: string | undefined;
  readonly #peerWin32: boolean;
  readonly #nativeThread: boolean;
  #runtimeAdmitted = true;

  constructor(options: FixtureOptions) {
    this.#daemonReady = options.daemonInitiallyReady ?? true;
    this.#daemonVersionBeforeOpen = options.daemonVersionBeforeOpen === true;
    this.#holdDaemonBootstrap = options.holdDaemonBootstrap;
    this.#probeVersion = options.probeVersion ?? "codex-cli 0.177.0";
    this.#stderr = options.stderr ?? "";
    this.#disconnectOnMethod = options.disconnectOnMethod;
    this.#peerWin32 = options.peerWin32 === true;
    this.#nativeThread = options.nativeThread === true;
  }

  async open(request: RemoteProcessStartRequest): Promise<RemoteProcessHandle> {
    this.requests.push({
      ...request,
      args: [...request.args],
      ...(request.env === undefined ? {} : { env: { ...request.env } })
    });
    if ((request.executable === "/bin/sh" || request.executable === DEVICE_PEER_RUNTIME_EXECUTABLES.node)
      && request.args[1]?.includes("joko-computer.rules")) {
      const handle = new FakeRemoteProcess();
      setImmediate(() => handle.finish(0));
      return handle;
    }
    if (request.executable === "/bin/sh") {
      const processHandle = new FakeRemoteProcess();
      setImmediate(() => {
        if (request.args[1]?.includes('rm -f "$sentinel"')) {
          this.#runtimeAdmitted = false;
          processHandle.finish(0);
          return;
        }
        if (this.#stderr.length > 0) processHandle.stderr.write(this.#stderr);
        const canonicalWorkspace = request.cwd === "/srv/project" ? "/srv/project-real" : request.cwd;
        processHandle.stdout.write(Buffer.from([
          canonicalWorkspace,
          "/home/test/.joko/runtime/v1/codex-home",
          "/home/test/.joko/runtime/v1/codex-home/packages/standalone/current/bin/codex",
          this.#probeVersion,
          this.#runtimeAdmitted && this.#probeVersion === "codex-cli 0.177.0" ? "ready" : "not_installed",
          ""
        ].join("\0"), "utf8"));
        processHandle.finish(0);
      });
      return processHandle;
    }
    const command = request.args.join(" ");
    if (command === "exec-server --listen stdio://") return new FakeRemoteProcess();
    if (command === "app-server daemon version") {
      const processHandle = new FakeRemoteProcess();
      const version = () => {
        if (!this.#daemonReady) {
          if (this.#stderr.length > 0) processHandle.stderr.write(this.#stderr);
          processHandle.finish(1);
          return;
        }
        processHandle.stdout.write(JSON.stringify({
          socketPath: this.#peerWin32
            ? "\\\\.\\pipe\\joko-codex-app-server"
            : `${request.env?.CODEX_HOME ?? "/home/test/.joko/runtime/v1/codex-home"}/app-server-control/app-server-control.sock`
        }));
        processHandle.finish(0);
      };
      if (this.#daemonVersionBeforeOpen) version();
      else setImmediate(version);
      return processHandle;
    }
    if (command === "app-server daemon bootstrap --remote-control") {
      const processHandle = new FakeRemoteProcess();
      if (this.#holdDaemonBootstrap !== undefined) {
        this.#holdDaemonBootstrap(request, processHandle);
        return processHandle;
      }
      setImmediate(() => {
        this.#daemonReady = true;
        processHandle.finish(0);
      });
      return processHandle;
    }
    if (command.startsWith("app-server proxy --sock ")) {
      return new FakeRemoteProcess((chunk, processHandle) => this.#acceptProxyInput(chunk, processHandle), true);
    }
    throw new Error("unexpected remote process fixture request");
  }

  #acceptProxyInput(chunk: Buffer, processHandle: FakeRemoteProcess): void {
    const text = chunk.toString("ascii");
    if (text.startsWith("GET / HTTP/1.1\r\n")) {
      const key = /\r\nSec-WebSocket-Key: ([^\r\n]+)\r\n/iu.exec(text)?.[1];
      if (key === undefined) throw new Error("missing fixture WebSocket key");
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`, "ascii")
        .digest("base64");
      processHandle.stdout.write(Buffer.from([
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        ""
      ].join("\r\n"), "ascii"));
      return;
    }
    const frame = readClientFrame(chunk);
    if (frame.opcode === 0x8) {
      processHandle.stdout.write(serverFrame(0x8, Buffer.alloc(0)));
      processHandle.finish(0);
      return;
    }
    if (frame.opcode !== 0x1) throw new Error("unexpected fixture WebSocket opcode");
    const message = JSON.parse(frame.payload.toString("utf8")) as { readonly method: string; readonly id?: number };
    this.clientMessages.push(message);
    if (message.id === undefined) return;
    if (message.method === this.#disconnectOnMethod) {
      processHandle.finish(1);
      return;
    }
    const result = message.method === "initialize"
      ? {
          userAgent: "codex-cli/0.177.0 (linux; x86_64) joko/0.1.0",
          codexHome: "/home/test/.joko/runtime/v1/codex-home",
          platformFamily: "unix",
          platformOs: "linux"
        }
      : message.method === "thread/list"
        ? { data: this.#nativeThread ? [{ id: "native-thread", cwd: "/srv/project-real", turns: [] }] : [], nextCursor: null, backwardsCursor: null }
        : {};
    processHandle.stdout.write(serverFrame(0x1, Buffer.from(JSON.stringify({ id: message.id, result }), "utf8")));
  }
}

class FakeRemoteProcess extends EventEmitter implements RemoteProcessHandle {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  #finished = false;

  constructor(onInput?: (chunk: Buffer, processHandle: FakeRemoteProcess) => void, finishOnEnd = false) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        try {
          onInput?.(Buffer.from(chunk), this);
          callback();
        } catch (error) {
          callback(error as Error);
        }
      },
      final: (callback) => {
        if (finishOnEnd) queueMicrotask(() => this.finish(this.exitCode ?? 0));
        callback();
      }
    });
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.#finished) return false;
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.finish(null);
    return true;
  }

  finish(code: number | null): void {
    if (this.#finished) return;
    this.#finished = true;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", this.exitCode, this.signalCode);
  }
}

function readClientFrame(frame: Buffer): { readonly opcode: number; readonly payload: Buffer } {
  const opcode = frame[0]! & 0x0f;
  let length = frame[1]! & 0x7f;
  let offset = 2;
  if (length === 126) {
    length = frame.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    length = Number(frame.readBigUInt64BE(offset));
    offset += 8;
  }
  expect((frame[1]! & 0x80) !== 0).toBe(true);
  const mask = frame.subarray(offset, offset + 4);
  offset += 4;
  const payload = Buffer.from(frame.subarray(offset, offset + length));
  for (let index = 0; index < payload.byteLength; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
  return { opcode, payload };
}

function serverFrame(opcode: number, payload: Buffer): Buffer {
  const extended = payload.byteLength < 126 ? 0 : payload.byteLength <= 0xffff ? 2 : 8;
  const frame = Buffer.alloc(2 + extended + payload.byteLength);
  frame[0] = 0x80 | opcode;
  if (extended === 0) frame[1] = payload.byteLength;
  else if (extended === 2) {
    frame[1] = 126;
    frame.writeUInt16BE(payload.byteLength, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(payload.byteLength), 2);
  }
  payload.copy(frame, 2 + extended);
  return frame;
}
