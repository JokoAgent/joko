import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer as createTcpServer, connect as connectTcp, type AddressInfo, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2, {
  type Attributes,
  type Connection,
  type FileEntry,
  type ServerChannel,
  type SFTPWrapper
} from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteSshConnectionController } from "./connection.js";
import { isRemoteFileMissing, RemoteSshError } from "./errors.js";
import { SshKeyManager } from "./keys.js";
import { TofuSshHostKeyVerifier } from "./host-keys.js";
import { SSH_UNICODE_CORPUS } from "./i18n/unicode.test-fixture.js";
import { executeRemoteCheckoutProcess, RemoteGitCheckoutService, type RemoteGitCheckoutExecutionOptions } from "./remote-git-checkout.js";
import { Ssh2ResolvedAgentAuthConnector, type Ssh2ResolvedAgentAuthConnectorOptions } from "./ssh2-connector.js";
import type { RemoteTerminalExit, RemoteTerminalHandle } from "./types.js";

const { Server, utils } = ssh2;

const hostPrivateKey = rsaPrivateKey();
const userPrivateKey = rsaPrivateKey();
const otherPrivateKey = rsaPrivateKey();
const allowedUserKey = parsedPrivateKey(userPrivateKey);

interface TestSshServer {
  readonly port: number;
  readonly commands: string[];
  readonly terminalChannels: ServerChannel[];
  readonly terminalRequests: { term: string; cols: number; rows: number }[];
  readonly terminalSizes: { cols: number; rows: number }[];
  readonly terminalSignals: string[];
  readonly terminalEnvironmentRequests: string[];
  readonly pendingTerminals: (() => void)[];
  openForwarded(remotePort: number): Promise<ServerChannel>;
  closeIdleClients(): void;
  close(): Promise<void>;
}

const servers: TestSshServer[] = [];
const tcpServers: TcpServer[] = [];
const agentDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(tcpServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const directory of agentDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("Ssh2ResolvedAgentAuthConnector", () => {
  it.skipIf(process.platform === "win32")("recovers a cancelled checkout over a new SSH connection after a lost derive receipt", { timeout: 60_000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-ssh-checkout-")));
    agentDirectories.push(root);
    const workspaceRoot = join(root, "owner's project");
    const nodeExecutable = await realpath(process.execPath);
    await mkdir(workspaceRoot);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceRoot, encoding: "utf8", timeout: 10_000 });
    git("init", "--initial-branch=main");
    git("-c", "user.name=Joko", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial");
    const original = git("worktree", "list", "--porcelain");
    const cancel = new AbortController();
    const received: string[] = [];
    let active: RemoteGitCheckoutExecutionOptions | undefined;
    const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const server = await startSshServer({ checkout: (command, stream) => {
      // Only run the in-flight product helper. Never execute a shell command from the channel.
      const request = active;
      const chunks: Buffer[] = [];
      stream.on("error", () => undefined);
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.once("end", () => {
        const input = Buffer.concat(chunks).toString("utf8");
        if (!request || !input || request.input !== input || request.executable !== nodeExecutable
          || command !== "cd -- " + quote(workspaceRoot) + " && exec " + [nodeExecutable, ...request.args].map(quote).join(" ")) {
          stream.exit(1);
          stream.end();
          return;
        }
        const operation = (JSON.parse(input) as { operation: string }).operation;
        received.push(operation);
        try {
          const output = execFileSync(nodeExecutable, request.args, { cwd: workspaceRoot, input, encoding: "utf8", timeout: 15_000 });
          if (operation === "derive" && JSON.parse(output).status === "active") {
            cancel.abort();
            stream.end();
            return;
          }
          stream.write(output);
          stream.exit(0);
        } catch {
          stream.exit(1);
        }
        stream.end();
      });
    } });
    const authority = { targetId: "target", executionIdentity: "sha256:" + "a".repeat(64), targetRevision: "1",
      binding: { kind: "ssh" as const, hostTargetId: "host-target", hostId: "host", workspaceRoot } };
    const service = (connection: Awaited<ReturnType<typeof connect>>, manifestId?: string) => new RemoteGitCheckoutService({
      storageRoot: join(root, "worktrees"), pathStyle: "posix", nodeExecutable,
      assertCurrent: (expected, operation) => {
        if (operation === "release") {
          expect(manifestId).toBeDefined();
          expect(expected).toEqual({ ...authority, manifestId });
        } else {
          expect(expected).toEqual(authority);
        }
      },
      execute: async request => {
        active = request;
        try { return await executeRemoteCheckoutProcess(connection.processes!, workspaceRoot, request); }
        finally { active = undefined; }
      }
    });
    const first = await connect(server.port);
    const creator = service(first);
    const plan = await creator.plan({ sessionId: "child", sourceSessionId: "parent", workspaceId: "workspace-child",
      sourceCwd: workspaceRoot, authority });
    try {
      await expect(creator.derive(plan, cancel.signal)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", stateMayHaveChanged: true });
      expect(cancel.signal.aborted).toBe(true);
      expect(git("worktree", "list", "--porcelain")).toContain(plan.path);
    } finally { await first.close(); }
    const fresh = await connect(server.port);
    try {
      const recovery = service(fresh, plan.manifestId);
      const inspected = await recovery.inspectExact(plan);
      if (inspected.status !== "active") throw new Error("Missing original checkout");
      expect(inspected.lease).toMatchObject({ id: plan.leaseId, path: plan.path, sessionId: "child", branch: plan.branch });
      expect(inspected.lease.remote).toEqual({ ...authority, manifestId: plan.manifestId });
      await expect(recovery.releaseExact({ ...inspected.lease, remote: { ...inspected.lease.remote, manifestId: randomUUID() } }))
        .rejects.toMatchObject({ code: "AUTHORITY_CHANGED", stateMayHaveChanged: false });
      expect(received).toEqual(["probe", "derive", "inspect"]);
      await expect(recovery.releaseExact(inspected.lease)).resolves.toBe("released");
      await expect(recovery.inspectExact(plan)).resolves.toEqual({ status: "released" });
      expect(git("worktree", "list", "--porcelain")).toBe(original);
      expect(received).toEqual(["probe", "derive", "inspect", "release", "inspect"]);
    } finally { await fresh.close(); }
  });

  it("authenticates a dedicated paired key without a system agent and retires a stale grant", { timeout: 90_000 }, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "joko-paired-login-")));
    agentDirectories.push(directory);
    if (process.platform === "win32") execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); [System.IO.Directory]::SetAccessControl($env:JOKO_PAIRED_FIXTURE, $acl)"],
      { windowsHide: true, env: { ...process.env, JOKO_PAIRED_FIXTURE: directory } });
    const agentCommand = vi.fn(async () => { throw new Error("Unrelated agent"); });
    const manager = new SshKeyManager({ directory, agentCommand });
    const signal = new AbortController().signal;
    try {
      const key = await manager.generate({ name: "joko-device-" + "7".repeat(24), comment: "isolated" }, signal);
      const allowedKey = parsedPrivateKey(Buffer.from(await manager.readPublic(key.id, key.sha256Fingerprint, signal)));
      const server = await startSshServer({ allowedKey });
      const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 3_000, keepaliveIntervalMs: 0 });
      const verifyHostKey = vi.fn(async () => {});
      const request = { hostname: "127.0.0.1", port: server.port, user: "maker", signal,
        nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint }, verifyHostKey, onAuthenticating: vi.fn() };
      const connection = await manager.connectPaired(request, connector, () => signal.throwIfAborted());
      try {
        expect(verifyHostKey).toHaveBeenCalledOnce();
        expect(request.onAuthenticating).toHaveBeenCalledOnce();
        expect(await connection.execute!({ command: "bounded-output", timeoutMs: 2_000, maxOutputBytes: 8, signal }))
          .toMatchObject({ stdout: "abcdefgh", outputCapped: true });
      } finally { await connection.close(); }
      let revoked = false;
      await expect(manager.connectPaired({ ...request, verifyHostKey: async () => { revoked = true; } },
        connector, () => { if (revoked) throw new Error("revoked"); })).rejects.toThrow();
      expect(revoked).toBe(true);
      expect(request.onAuthenticating).toHaveBeenCalledOnce();
      expect(agentCommand).not.toHaveBeenCalled();
    } finally { manager.close(); }
  });

  it("performs a real private-key handshake, async host verification, bounded exec, streaming process, and close", async () => {
    const server = await startSshServer();
    const authenticationStates: string[] = [];
    const presented: Array<{ algorithm: string; key: Uint8Array }> = [];
    const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 2_000, keepaliveIntervalMs: 0 });
    const connection = await connector.connect({
      hostname: "127.0.0.1",
      port: server.port,
      user: "maker",
      authentication: { kind: "private_key", privateKey: Buffer.from(userPrivateKey) },
      signal: new AbortController().signal,
      verifyHostKey: async (key) => {
        await Promise.resolve();
        presented.push(key);
      },
      onAuthenticating: () => authenticationStates.push("authenticating")
    });

    expect(authenticationStates).toEqual(["authenticating"]);
    expect(presented).toHaveLength(1);
    expect(presented[0]?.algorithm).toBe("ssh-rsa");
    expect(connection.capabilities).toEqual({
      commandExecution: true,
      processStreaming: true,
      interactiveTerminal: true,
      fileTransfer: true,
      tcpForwarding: true
    });

    const command = await connection.execute!({
      command: "bounded-output",
      cwd: "/workspace with quote'",
      timeoutMs: 1_000,
      maxOutputBytes: 8,
      signal: new AbortController().signal
    });
    expect(command).toMatchObject({ stdout: "abcdefgh", stderr: "warning", outputCapped: true });
    expect(server.commands[0]).toBe("cd -- '/workspace with quote'\"'\"'' && bounded-output");

    const process = await connection.processes!.open({
      executable: "/opt/runtime bin/node",
      args: ["rpc", "one'arg"],
      cwd: "/workspace",
      env: { SAFE_VALUE: "a b" }
    });
    const stdout = collect(process.stdout);
    process.stdin.end("request\n");
    const [exitCode, exitSignal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
      process.once("exit", (code, signal) => resolve([code, signal]));
    });
    expect([exitCode, exitSignal]).toEqual([0, null]);
    expect(await stdout).toBe("request\n");
    expect(server.commands[1]).toBe(
      "cd -- '/workspace' && exec env 'SAFE_VALUE=a b' '/opt/runtime bin/node' 'rpc' 'one'\"'\"'arg'"
    );

    await connection.close();
    await expect(connection.execute!({
      command: "after-close",
      timeoutMs: 100,
      maxOutputBytes: 8,
      signal: new AbortController().signal
    })).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
  });

  it("retires an idle peer-closed carrier and obtains SFTP on a new verified connection", async () => {
    const server = await startSshServer();
    const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 2_000, keepaliveIntervalMs: 0 });
    const scope = { ownerId: "ssh-owner", targetId: "ssh-target" };
    let fingerprint: string | undefined;
    const compareAndPin = vi.fn(async ({ fingerprint: next }: { fingerprint: string }) => {
      if (fingerprint === undefined) { fingerprint = next; return "pinned" as const; }
      expect(next).toBe(fingerprint);
      return "matched" as const;
    });
    const controller = new RemoteSshConnectionController({
      ...scope, id: "idle-host", hostname: "127.0.0.1", port: server.port, user: "maker"
    }, {
      connector: { connect: request => connector.connect({ ...request,
        authentication: { kind: "private_key", privateKey: Buffer.from(userPrivateKey) } }) },
      hostKeyVerifier: new TofuSshHostKeyVerifier({ compareAndPin })
    });
    const status = vi.fn();
    const unsubscribe = controller.onStatus(scope, status);
    try {
      expect((await controller.test(scope)).ok).toBe(true);
      const originalGeneration = controller.transportGeneration(scope);
      const originalFiles = controller.transports(scope).files!;
      expect(await originalFiles.realpath(".")).toBe("/");

      server.closeIdleClients();
      await vi.waitFor(() => expect(controller.snapshot(scope).status).toBe("disconnected"), { timeout: 2_000 });
      expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ status: "disconnected" }), "transport-closed");
      expect(() => controller.transportGeneration(scope)).toThrow(/not ready/);
      await expect(originalFiles.realpath(".")).rejects.toMatchObject({ code: "CONNECTION_FAILED" });

      expect((await controller.test(scope)).ok).toBe(true);
      expect(controller.transportGeneration(scope)).toBeGreaterThan(originalGeneration);
      const replacementFiles = controller.transports(scope).files!;
      expect(replacementFiles).not.toBe(originalFiles);
      expect(await replacementFiles.realpath(".")).toBe("/");
      expect(compareAndPin).toHaveBeenCalledTimes(2);
      await controller.disconnect(scope);
      expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ status: "disconnected" }), undefined);
    } finally {
      unsubscribe();
      await controller.disconnect(scope);
    }
  });

  it("cancels a pending SSH process and closes its late accepted channel", async () => {
    let acceptProcess: (() => ServerChannel) | undefined;
    const server = await startSshServer({ holdProcess: accept => { acceptProcess = accept; } });
    const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 2_000, keepaliveIntervalMs: 0 });
    const connection = await connector.connect({
      hostname: "127.0.0.1", port: server.port, user: "maker",
      authentication: { kind: "private_key", privateKey: Buffer.from(userPrivateKey) },
      signal: new AbortController().signal, verifyHostKey: async () => undefined, onAuthenticating: () => undefined
    });
    try {
      const abort = new AbortController();
      const opening = connection.processes!.open({ executable: "/opt/bin/worker", cwd: "/workspace", args: [], signal: abort.signal });
      await vi.waitFor(() => expect(acceptProcess).toBeDefined());
      const refused = expect(opening).rejects.toMatchObject({ code: "ABORTED" });
      abort.abort();
      await refused;
      const channel = acceptProcess!();
      const closed = once(channel, "close");
      channel.resume();
      await closed;
    } finally { await connection.close(); }
  });

  it("fails authentication without retry and never exposes key material", async () => {
    const server = await startSshServer();
    const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 1_000 });
    const secret = Buffer.from(otherPrivateKey);
    let error: unknown;
    try {
      await connector.connect({
        hostname: "127.0.0.1",
        port: server.port,
        user: "maker",
        authentication: { kind: "private_key", privateKey: secret },
        signal: new AbortController().signal,
        verifyHostKey: async () => undefined,
        onAuthenticating: () => undefined
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "AUTHENTICATION_FAILED", retryable: false });
    expect(JSON.stringify(error)).not.toContain(secret.subarray(0, 32).toString("utf8"));
  });

  it("authenticates through a real service-owned SSH agent endpoint", async () => {
    let endpoint: string;
    if (process.platform === "win32") {
      endpoint = `\\\\.\\pipe\\joko-ssh-agent-${randomUUID()}`;
    } else {
      const directory = await mkdtemp(join(tmpdir(), "jsa-"));
      agentDirectories.push(directory);
      await chmod(directory, 0o700);
      endpoint = join(await realpath(directory), "s");
      if (Buffer.byteLength(endpoint) > 103) throw new Error("The private agent socket pathname exceeds the Unix bound.");
    }
    const otherKey = parsedPrivateKey(otherPrivateKey);
    const offered = [otherKey, allowedUserKey];
    const signed: Buffer[] = [];
    const agent = createTcpServer((socket) => {
      const protocol = new ssh2.AgentProtocol(false);
      protocol.on("identities", (request) => protocol.getIdentitiesReply(request, offered));
      protocol.on("sign", (request, publicKey, data, options) => {
        if (!publicKey.getPublicSSH().equals(allowedUserKey.getPublicSSH())) {
          protocol.failureReply(request);
          return;
        }
        signed.push(publicKey.getPublicSSH());
        protocol.signReply(request, allowedUserKey.sign(data, options.hash));
      });
      socket.pipe(protocol).pipe(socket);
    });
    tcpServers.push(agent);
    await new Promise<void>((resolve, reject) => {
      agent.once("error", reject);
      agent.listen(endpoint, resolve);
    });
    const server = await startSshServer();
    const connector = new Ssh2ResolvedAgentAuthConnector({ systemAgentEndpoint: endpoint, readyTimeoutMs: 2_000 });
    const connection = await connector.connect({
      hostname: "127.0.0.1",
      port: server.port,
      user: "maker",
      authentication: { kind: "system_agent" },
      signal: new AbortController().signal,
      verifyHostKey: async () => undefined,
      onAuthenticating: () => undefined
    });
    expect((await connection.execute!({
      command: "bounded-output",
      timeoutMs: 1_000,
      maxOutputBytes: 16,
      signal: new AbortController().signal
    })).stdout).toBe("abcdefghijklmnop");
    await connection.close();
    signed.length = 0;
    const selectedRequest = { hostname: "127.0.0.1", port: server.port, user: "maker", signal: new AbortController().signal, verifyHostKey: async () => undefined, onAuthenticating: () => undefined };
    const selected = await connector.connect({ ...selectedRequest, authentication: { kind: "agent_key", publicKey: allowedUserKey.getPublicSSH() } });
    await selected.close();
    expect(signed).toEqual([allowedUserKey.getPublicSSH()]);
    // The selected rejected key must not fall through to the allowed identity.
    await expect(connector.connect({ ...selectedRequest, authentication: { kind: "agent_key", publicKey: otherKey.getPublicSSH() } })).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED", retryable: false });
    expect(signed).toHaveLength(1);
    offered.splice(1, 1);
    await expect(connector.connect({ ...selectedRequest, authentication: { kind: "agent_key", publicKey: allowedUserKey.getPublicSSH() } })).rejects.toMatchObject({ code: "NODE_KEY_UNAVAILABLE", retryable: false });
    expect(signed).toHaveLength(1);
  });

  it("preserves a fail-closed host-key verifier error", async () => {
    const server = await startSshServer();
    const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 1_000 });
    await expect(connector.connect({
      hostname: "127.0.0.1",
      port: server.port,
      user: "maker",
      authentication: { kind: "private_key", privateKey: Buffer.from(userPrivateKey) },
      signal: new AbortController().signal,
      verifyHostKey: async () => {
        throw new RemoteSshError("HOST_KEY_CHANGED", "The remote host key changed. Connection was refused.", false);
      },
      onAuthenticating: () => {
        throw new Error("must not authenticate");
      }
    })).rejects.toMatchObject({ code: "HOST_KEY_CHANGED", retryable: false });
  });

  it("closes an executing channel on timeout or abort", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    await expect(connection.execute!({
      command: "never-complete",
      timeoutMs: 20,
      maxOutputBytes: 1_024,
      signal: new AbortController().signal
    })).rejects.toMatchObject({ code: "EXECUTION_TIMEOUT" });
    const abort = new AbortController();
    const operation = connection.execute!({
      command: "never-complete",
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      signal: abort.signal
    });
    abort.abort();
    await expect(operation).rejects.toMatchObject({ code: "ABORTED" });
    await connection.close();
  });

  it("opens only remote-loopback forwarding over the authenticated connection", async () => {
    const target = createTcpServer((socket) => socket.pipe(socket));
    tcpServers.push(target);
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as AddressInfo).port;
    const server = await startSshServer();
    const connection = await connect(server.port);

    const stream = await connection.forwarding!.open({
      destinationHost: "127.0.0.1",
      destinationPort: targetPort
    });
    const reply = once(stream, "data");
    stream.write("forwarded");
    expect(String((await reply)[0])).toBe("forwarded");
    stream.end();
    await expect(connection.forwarding!.open({
      destinationHost: "0.0.0.0" as "127.0.0.1",
      destinationPort: targetPort
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await connection.close();
  });

  it("reverse-forwards a remote loopback listener to a service-node loopback endpoint", async () => {
    const localTarget = createTcpServer((socket) => socket.pipe(socket));
    tcpServers.push(localTarget);
    await new Promise<void>((resolve) => localTarget.listen(0, "127.0.0.1", resolve));
    const localPort = (localTarget.address() as AddressInfo).port;
    const server = await startSshServer();
    const connection = await connect(server.port);

    const listener = await connection.forwarding!.listen({
      localDestinationHost: "127.0.0.1",
      localDestinationPort: localPort,
      remoteListenHost: "127.0.0.1"
    });
    const remoteStream = await server.openForwarded(listener.remotePort);
    const reply = once(remoteStream, "data");
    remoteStream.write("reverse-forwarded");
    expect(String((await reply)[0])).toBe("reverse-forwarded");
    remoteStream.end();

    await listener.close();
    await connection.close();
  });

  it("limits the 100 MiB delivery read to one exact SFTP root, file and live authority", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    try {
      const files = connection.files!;
      const path = "/project/report.txt", maximumBytes = 100 * 1024 * 1024;
      await files.write({ path, content: Buffer.from("Report"), createParents: true, atomic: true });
      const expected = await files.stat(path);
      const delivery = { root: "/project", expected, assertCurrent: vi.fn() };
      await expect(files.read({ path, maximumBytes })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(files.read({ path, maximumBytes, delivery: { ...delivery, root: "/other" } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(files.read({ path, maximumBytes, delivery, allowTruncated: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(files.read({ path, maximumBytes: maximumBytes + 1, delivery })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(Buffer.from(await files.read({ path, maximumBytes, delivery })).toString()).toBe("Report");
      delivery.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Retired"); });
      await expect(files.read({ path, maximumBytes, delivery })).rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
      await files.write({ path, content: Buffer.from("Replacement") });
      await expect(files.read({ path, maximumBytes, delivery })).rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
    } finally { await connection.close(); }
  });

  it("transfers the full 100 MiB delivery over SSH without changing the general file limit", { timeout: 60_000 }, async () => {
    const source = Buffer.alloc(100 * 1024 * 1024);
    source[0] = 123;
    source[source.length - 1] = 234;
    const server = await startSshServer({ deliveryFile: source });
    const connection = await connect(server.port);
    try {
      const files = connection.files!, path = "/project/report.bin";
      const expected = await files.stat(path);
      expect(expected.size).toBe(source.length);
      await expect(files.read({ path, maximumBytes: expected.size })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      const bytes = await files.read({ path, maximumBytes: expected.size,
        delivery: { root: "/project", expected, assertCurrent() {} } });
      expect(bytes.byteLength).toBe(source.length);
      expect(source.equals(bytes)).toBe(true);
    } finally { await connection.close(); }
  });

  it("pipelines a bounded window of delayed SFTP delivery reads and reassembles short out-of-order replies", { timeout: 15_000 }, async () => {
    const source = Buffer.alloc(512 * 1_024 + 13);
    for (let i = 0; i < source.length; i++) source[i] = i % 251;
    let active = 0, peak = 0;
    let first: (() => void) | undefined;
    const replies: number[] = [];
    const server = await startSshServer({ deliveryFile: source, deliveryRead(offset, bytes, send) {
      active++;
      peak = Math.max(peak, active);
      const deliver = () => {
        replies.push(offset);
        active--;
        send(offset === 0 ? bytes.subarray(0, 713) : bytes);
      };
      if (offset === 0) first = deliver;
      else setTimeout(() => {
        deliver();
        first?.();
        first = undefined;
      }, 40);
    } });
    const connection = await connect(server.port);
    try {
      const files = connection.files!, path = "/project/report.bin";
      const expected = await files.stat(path);
      const bytes = await files.read({ path, maximumBytes: source.length, delivery: { root: "/project", expected, assertCurrent() {} } });
      expect(source.equals(bytes)).toBe(true);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(8);
      expect(replies[0]).not.toBe(0);
      expect(replies).toContain(713);
      expect(replies.at(-1)).toBe(source.length);
    } finally { await connection.close(); }
  });

  it("hashes an SFTP HTML source in order within the original read grant and normal file limit", { timeout: 15_000 }, async () => {
    const source = Buffer.alloc(2_100_000);
    for (let i = 0; i < source.length; i++) source[i] = i % 251;
    let active = 0, peak = 0, reads = 0;
    const server = await startSshServer({ deliveryFile: source, deliveryRead(offset, bytes, send) {
      reads++;
      peak = Math.max(peak, ++active);
      setTimeout(() => {
        active--;
        send(offset === 0 ? bytes.subarray(0, 713) : bytes);
      }, offset === 0 ? 40 : 5);
    } });
    const connection = await connect(server.port);
    try {
      const files = connection.files!, path = "/project/report.bin";
      const expected = await files.stat(path);
      const approval = { root: "/project", expected, assertCurrent() {} };
      await expect(files.readDigest!(path, { ...approval, root: "/outside" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(files.readDigest!(path, { ...approval, expected: { ...expected, size: 64 * 1024 * 1024 + 1 } }))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(reads).toBe(0);
      await expect(files.readDigest!(path, approval)).resolves.toBe(createHash("sha256").update(source).digest("hex"));
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(8);
      reads = 0;
      await expect(files.readDigest!(path, { ...approval, assertCurrent() { if (reads > 0) throw new Error("Retired"); } }))
        .rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(8);
    } finally { await connection.close(); }
  });

  it("cancels a stalled SFTP delivery window and obtains a fresh subsystem", { timeout: 12_000 }, async () => {
    const controller = new AbortController();
    const source = Buffer.alloc(512 * 1_024);
    let reads = 0;
    const server = await startSshServer({ deliveryFile: source, deliveryRead() {
      if (++reads === 8) controller.abort();
    } });
    const connection = await connect(server.port);
    try {
      const files = connection.files!, path = "/project/report.bin";
      const expected = await files.stat(path);
      await expect(files.read({ path, maximumBytes: source.length, signal: controller.signal,
        delivery: { root: "/project", expected, assertCurrent() {} } })).rejects.toMatchObject({ code: "ABORTED" });
      expect(reads).toBe(8);
      expect((await files.stat(path)).size).toBe(source.length);
    } finally { controller.abort(); await connection.close(); }
  });

  it.each(["retired", "truncated", "grown"])("discards a %s SFTP delivery without releasing partial bytes", { timeout: 12_000 }, async reason => {
    const source = Buffer.alloc(512 * 1_024, 45);
    let reads = 0;
    const server = await startSshServer({ deliveryFile: source, deliveryRead(offset, bytes, send) {
      reads++;
      if (reason === "truncated" && offset === 0) send(Buffer.alloc(0));
      else if (reason === "grown" && offset === source.length) send(Buffer.of(46));
      else send(bytes);
    } });
    const connection = await connect(server.port);
    try {
      const files = connection.files!, path = "/project/report.bin";
      const expected = await files.stat(path);
      await expect(files.read({ path, maximumBytes: source.length, delivery: {
        root: "/project", expected, assertCurrent() { if (reason === "retired" && reads) throw new Error("Authority retired"); }
      } })).rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
      expect(reads).toBeGreaterThan(0);
      if (reason === "retired") expect(reads).toBeLessThanOrEqual(8);
    } finally { await connection.close(); }
  });

  it("uses a real SFTP subsystem for bounded atomic workspace file operations", { timeout: 15_000 }, async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    const files = connection.files!;

    await expect(files.mkdir("/workspace/nested", { recursive: true, mode: 0o700 })).resolves.toBeUndefined();
    await expect(files.mkdir("/workspace/nested", { recursive: false })).rejects.toBeDefined();
    await expect(files.write({
      path: "/workspace/nested/note.txt",
      content: Buffer.from("remote content"),
      mode: 0o600,
      atomic: true
    })).resolves.toBeUndefined();
    expect(await files.realpath("/workspace/nested/note.txt")).toBe("/workspace/nested/note.txt");
    expect(await files.realpath(".")).toBe("/");
    await expect(files.realpath("workspace/nested")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(await files.stat("/workspace/nested/note.txt")).toMatchObject({
      kind: "file",
      size: 14,
      mode: 0o600
    });
    expect(await files.list("/workspace/nested")).toEqual([
      { name: "note.txt", kind: "file" }
    ]);
    expect(Buffer.from(await files.read({
      path: "/workspace/nested/note.txt",
      maximumBytes: 64
    })).toString("utf8")).toBe("remote content");
    const oversized = await files.read({
      path: "/workspace/nested/note.txt",
      maximumBytes: 4
    }).catch((error: unknown) => error);
    expect(oversized).toMatchObject({ code: "FILE_TRANSFER_FAILED" });
    expect(isRemoteFileMissing(oversized)).toBe(false);
    expect(Buffer.from(await files.read({
      path: "/workspace/nested/note.txt",
      maximumBytes: 4,
      allowTruncated: true
    })).toString("utf8")).toBe("remo");

    const managedPi = `/.joko/runtime/${"a".repeat(32)}/bin/${"b".repeat(64)}/pi`;
    const releaseSize = 104_974_464;
    await expect(files.read({ path: "/workspace/nested/note.txt", maximumBytes: releaseSize, managedPiExecutable: true }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(files.write({ path: "/workspace/nested/note.txt", content: Buffer.of(0), atomic: true, managedPiExecutable: true }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await files.write({ path: managedPi, content: Buffer.from("fixture"), atomic: true, createParents: true, managedPiExecutable: true, mode: 0o700 });
    await expect(files.read({ path: managedPi, maximumBytes: releaseSize })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(Buffer.from(await files.read({ path: managedPi, maximumBytes: releaseSize, managedPiExecutable: true })).toString()).toBe("fixture");

    await files.write({ path: "/workspace/nested/receipt.bin", content: Buffer.from("first"), createOnly: true });
    await expect(files.write({ path: "/workspace/nested/receipt.bin", content: Buffer.from("replacement"), createOnly: true })).rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
    expect(Buffer.from(await files.read({ path: "/workspace/nested/receipt.bin", maximumBytes: 16 })).toString()).toBe("first");

    await files.rename("/workspace/nested/note.txt", "/workspace/nested/renamed.txt");
    await files.remove("/workspace", { recursive: true });
    const missing = await files.stat("/workspace").catch((error: unknown) => error);
    expect(missing).toMatchObject({ code: "FILE_TRANSFER_FAILED", details: { sftpStatus: 2 } });
    expect(isRemoteFileMissing(missing)).toBe(true);
    await connection.close();
  });

  it("cancels an SFTP delete waiting for file attributes before sending REMOVE", async () => {
    const path = "/workspace/note.txt";
    const held = vi.fn();
    const removed = vi.fn();
    let hold = false;
    const server = await startSshServer({
      holdSftpLstat: requested => {
        if (!hold || requested !== path) return false;
        held();
        return true;
      },
      onSftpRemove: removed
    });
    const connection = await connect(server.port);
    const controller = new AbortController();
    try {
      const files = connection.files!;
      await files.mkdir("/workspace");
      await files.write({ path, content: Buffer.from("Keep this file") });
      hold = true;
      const retired = expect(files.remove(path, { signal: controller.signal })).rejects.toMatchObject({ code: "ABORTED" });
      await vi.waitFor(() => expect(held).toHaveBeenCalledOnce());
      controller.abort();
      await retired;
      expect(removed).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await connection.close();
    }
  });

  it("uses standard SFTP rename when a destination appears, even when POSIX replacement is available", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    const openSftp = ssh2.Client.prototype.sftp;
    const negotiate = vi.spyOn(ssh2.Client.prototype, "sftp").mockImplementation(function (this: InstanceType<typeof ssh2.Client>, callback) {
      return openSftp.call(this, (error, channel) => {
        // ssh2's test server leaves the extension list empty. Install the
        // supported extension on the test client so it sends the real packet.
        if (!error) {
          const extensions = Reflect.get(channel, "_extensions") as Record<string, string>;
          extensions["posix-rename@openssh.com"] = "1";
        }
        callback(error, channel);
      });
    });
    try {
      const files = connection.files!;
      const source = "/workspace/source.txt", destination = "/workspace/target.txt";
      await files.mkdir("/workspace");
      await files.write({ path: source, content: Buffer.from("original") });
      await expect(files.stat(destination)).rejects.toSatisfy(isRemoteFileMissing);
      await files.write({ path: destination, content: Buffer.from("concurrent") });
      await expect(files.rename(source, destination)).rejects.toMatchObject({ code: "FILE_TRANSFER_FAILED" });
      const read = async (path: string) => Buffer.from(await files.read({ path, maximumBytes: 64 })).toString("utf8");
      expect(await read(source)).toBe("original");
      expect(await read(destination)).toBe("concurrent");

      await files.write({ path: destination, content: Buffer.from("explicit replacement"), atomic: true });
      expect(await read(destination)).toBe("explicit replacement");
    } finally {
      negotiate.mockRestore();
      await connection.close();
    }
  });
});

describe("SSH interactive terminal transport", () => {
  const request = { executable: "/bin/sh", args: ["-l"], cwd: "/workspace", cols: 80, rows: 24 };

  it("requests a quoted PTY without environment forwarding and preserves streaming UTF-8, input, resize, and confirmed exit", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    const abort = new AbortController();
    const terminal = await connection.terminals!.open({ ...request, executable: "/shell with space", args: ["one'arg", "$(unsafe)"], cwd: "/space ' dir", signal: abort.signal });
    abort.abort(); // A completed creation request never owns the live PTY.
    expect(server.terminalRequests).toEqual([{ term: "xterm-256color", cols: 80, rows: 24 }]);
    expect(server.commands).toEqual(["cd -- '/space '\"'\"' dir' && exec '/shell with space' 'one'\"'\"'arg' '$(unsafe)'"]);
    const channel = server.terminalChannels[0]!;
    let output = "";
    terminal.onData((data) => { output += data; });
    const text = Buffer.from(SSH_UNICODE_CORPUS.text);
    channel.write(text.subarray(0, 3));
    await vi.waitFor(() => expect(output).toBe("A"));
    channel.write(text.subarray(3, 6));
    channel.write(text.subarray(6));
    await vi.waitFor(() => expect(output).toBe(SSH_UNICODE_CORPUS.text));
    terminal.pause();
    channel.write(" paused");
    await terminal.resize(120, 40);
    await vi.waitFor(() => expect(server.terminalSizes).toEqual([{ cols: 120, rows: 40 }]));
    expect(output).toBe(SSH_UNICODE_CORPUS.text);
    terminal.resume();
    await vi.waitFor(() => expect(output).toBe(SSH_UNICODE_CORPUS.paused));
    const input = once(channel, "data");
    await terminal.write("typed\r");
    expect(String((await input)[0])).toBe("typed\r");
    await expect(terminal.write("x".repeat(256 * 1_024 + 1))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(terminal.resize(0, 24)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(server.terminalEnvironmentRequests).toEqual([]);
    const exit = terminalExit(terminal);
    terminal.pause();
    channel.write(" final");
    channel.exit(7);
    channel.end();
    terminal.resume();
    expect(await exit).toEqual({ exitCode: 7, processExitConfirmed: true });
    expect(output).toBe(SSH_UNICODE_CORPUS.finished);
    await expect(terminal.kill()).resolves.toBeUndefined();
    await connection.close();
  });

  it.each(["channel", "connection"] as const)("does not invent success after %s loss", async (loss) => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    const terminal = await connection.terminals!.open(request);
    const exit = terminalExit(terminal);
    if (loss === "channel") server.terminalChannels[0]!.close();
    else await connection.close();
    expect(await exit).toEqual({ exitCode: 1, failureCode: "TERMINAL_UNKNOWN", processExitConfirmed: false });
    await expect(terminal.kill()).rejects.toMatchObject({ code: "TERMINAL_UNKNOWN", details: { stateMayHaveChanged: true } });
    await connection.close();
  });

  it("delivers output sent after exit-status before publishing the final exit", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    const terminal = await connection.terminals!.open(request);
    const events: string[] = [];
    terminal.onData((data) => events.push(data));
    const exit = terminalExit(terminal).then((result) => { events.push("exit"); return result; });
    const channel = server.terminalChannels[0]!;
    channel.write("head");
    channel.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.join("")).toBe("head");
    channel.write("tail");
    channel.end();
    expect(await exit).toEqual({ exitCode: 0, processExitConfirmed: true });
    expect(events.join("")).toBe("headtailexit");
    await connection.close();
  });

  it("honors consumer pause until the full 96 KiB tail is delivered before final exit", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    const terminal = await connection.terminals!.open(request);
    let output = "";
    let pausedBytes = 0;
    let exited = false;
    terminal.onData((data) => {
      expect(exited).toBe(false);
      output += data;
      if (pausedBytes === 0) { pausedBytes = output.length; terminal.pause(); }
    });
    const exit = terminalExit(terminal).then((result) => { exited = true; return result; });
    const channel = server.terminalChannels[0]!;
    channel.write("x".repeat(96 * 1_024));
    channel.exit(0);
    channel.end();
    await vi.waitFor(() => expect(pausedBytes).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(output.length).toBe(pausedBytes);
    expect(exited).toBe(false);
    terminal.resume();
    expect(await exit).toEqual({ exitCode: 0, processExitConfirmed: true });
    expect(output).toBe("x".repeat(96 * 1_024));
    await connection.close();
  });

  it.each(["peer output remains open", "consumer remains paused"] as const)("reports confirmed process exit with failed output after the bounded drain deadline: %s", async (reason) => {
    const server = await startSshServer();
    const connection = await connect(server.port, { terminalDrainTimeoutMs: 150 });
    const terminal = await connection.terminals!.open(request);
    let output = "";
    terminal.onData((data) => { output += data; });
    const exit = terminalExit(terminal);
    const channel = server.terminalChannels[0]!;
    if (reason === "consumer remains paused") {
      terminal.pause();
      channel.write("undelivered");
    }
    channel.exit(0);
    if (reason === "consumer remains paused") channel.end();
    expect(await exit).toEqual({ exitCode: 0, failureCode: "TERMINAL_FAILED", processExitConfirmed: true });
    terminal.resume();
    expect(output).toBe("");
    await expect(terminal.kill()).resolves.toBeUndefined();
    await connection.close();
  });

  it.each([true, false])("waits for explicit stop confirmation (peer confirms: %s)", async (confirmed) => {
    const server = await startSshServer({ confirmTerminalStop: confirmed });
    const connection = await connect(server.port, { terminalStopTimeoutMs: 500 });
    const terminal = await connection.terminals!.open(request);
    const exit = terminalExit(terminal);
    if (confirmed) {
      await expect(terminal.kill()).resolves.toBeUndefined();
      expect(await exit).toMatchObject({ processExitConfirmed: true, signal: 15 });
    } else {
      await expect(terminal.kill()).rejects.toMatchObject({ code: "TERMINAL_UNKNOWN", retryable: false });
      expect(await exit).toMatchObject({ processExitConfirmed: false });
    }
    expect(server.terminalSignals).toContain("TERM");
    await connection.close();
  });

  it.each(["abort", "timeout"] as const)("bounds %s during creation and stops a late acquired PTY", async (outcome) => {
    const server = await startSshServer({ deferTerminal: true });
    const connection = await connect(server.port, { terminalOpenTimeoutMs: 400, terminalStopTimeoutMs: 500 });
    const aborted = new AbortController();
    aborted.abort();
    await expect(connection.terminals!.open({ ...request, signal: aborted.signal })).rejects.toMatchObject({ code: "ABORTED" });
    expect(server.commands).toHaveLength(0);
    const abort = new AbortController();
    const opening = connection.terminals!.open({ ...request, signal: abort.signal });
    const rejected = expect(opening).rejects.toMatchObject({ code: "TERMINAL_UNKNOWN", details: { stateMayHaveChanged: true } });
    await vi.waitFor(() => expect(server.pendingTerminals).toHaveLength(1));
    if (outcome === "abort") abort.abort();
    await rejected;
    server.pendingTerminals[0]!();
    await vi.waitFor(() => expect(server.terminalSignals).toContain("TERM"));
    await connection.close();
  });

  it("accepts a late exit confirmation from the same channel after an unconfirmed stop", async () => {
    const server = await startSshServer({ confirmTerminalStop: false });
    const connection = await connect(server.port, { terminalStopTimeoutMs: 150 });
    const terminal = await connection.terminals!.open(request);
    const exits: RemoteTerminalExit[] = [];
    const output: string[] = [];
    terminal.onExit((exit) => exits.push(exit));
    terminal.onData((data) => output.push(data));
    await expect(terminal.kill()).rejects.toMatchObject({ code: "TERMINAL_UNKNOWN" });
    expect(exits).toEqual([{ exitCode: 1, failureCode: "TERMINAL_UNKNOWN", processExitConfirmed: false }]);
    await expect(terminal.write("do not replay")).rejects.toMatchObject({ code: "TERMINAL_UNAVAILABLE" });
    const channel = server.terminalChannels[0]!;
    channel.write("discarded after failure");
    channel.exit(7);
    channel.end();
    await vi.waitFor(() => expect(exits).toEqual([
      { exitCode: 1, failureCode: "TERMINAL_UNKNOWN", processExitConfirmed: false },
      { exitCode: 7, failureCode: "TERMINAL_UNKNOWN", processExitConfirmed: true }
    ]));
    expect(output).toEqual([]);
    await expect(terminal.kill()).resolves.toBeUndefined();
    expect((await connection.execute!({ command: "bounded-output", timeoutMs: 1_000, maxOutputBytes: 128, signal: new AbortController().signal })).stdout).toBe("abcdefghijklmnop");
    await connection.close();
  });

  it("bounds output received before subscription and rejects unsafe start values before dispatch", async () => {
    const server = await startSshServer();
    const connection = await connect(server.port);
    for (const invalid of [{ ...request, cols: 0 }, { ...request, args: ["bad\0arg"] }]) {
      await expect(connection.terminals!.open(invalid)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(server.commands).toHaveLength(0);
    const terminal = await connection.terminals!.open(request);
    const exit = terminalExit(terminal);
    server.terminalChannels[0]!.write(Buffer.alloc(1_024 * 1_024 + 1, 65));
    expect(await exit).toMatchObject({ failureCode: "TERMINAL_UNKNOWN", processExitConfirmed: false });
    await connection.close();
  });

  it("bounds input waiting for the peer's SSH receive window", async () => {
    const server = await startSshServer({ confirmTerminalStop: false });
    const connection = await connect(server.port, { terminalOperationTimeoutMs: 200 });
    const terminal = await connection.terminals!.open(request);
    server.terminalChannels[0]!.pause();
    const exit = terminalExit(terminal);
    let failure: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try { await terminal.write("x".repeat(256 * 1_024)); }
      catch (error) { failure = error; break; }
    }
    expect(failure).toMatchObject({ code: "TERMINAL_UNKNOWN", details: { stateMayHaveChanged: true } });
    expect(await exit).toMatchObject({ processExitConfirmed: false });
    await connection.close();
  });
});

function terminalExit(terminal: RemoteTerminalHandle): Promise<RemoteTerminalExit> {
  return new Promise((resolve) => { terminal.onExit(resolve); });
}

async function connect(port: number, options: Ssh2ResolvedAgentAuthConnectorOptions = {}) {
  const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 2_000, ...options });
  return connector.connect({
    hostname: "127.0.0.1",
    port,
    user: "maker",
    authentication: { kind: "private_key", privateKey: Buffer.from(userPrivateKey) },
    signal: new AbortController().signal,
    verifyHostKey: async () => undefined,
    onAuthenticating: () => undefined
  });
}

type DeliveryRead = (offset: number, bytes: Buffer, send: (bytes: Buffer) => void) => void;

async function startSshServer(options: {
  allowedKey?: ReturnType<typeof parsedPrivateKey>;
  checkout?: (command: string, stream: ServerChannel) => void;
  deferTerminal?: boolean;
  confirmTerminalStop?: boolean;
  holdProcess?: (accept: () => ServerChannel) => void;
  holdSftpLstat?: (path: string) => boolean;
  onSftpRemove?: (path: string) => void;
  deliveryFile?: Buffer;
  deliveryRead?: DeliveryRead;
} = {}): Promise<TestSshServer> {
  const commands: string[] = [];
  const terminalChannels: ServerChannel[] = [];
  const terminalRequests: { term: string; cols: number; rows: number }[] = [];
  const terminalSizes: { cols: number; rows: number }[] = [];
  const terminalSignals: string[] = [];
  const terminalEnvironmentRequests: string[] = [];
  const pendingTerminals: (() => void)[] = [];
  const clients = new Set<Connection>();
  let readyClient: Connection | undefined;
  let nextForwardedPort = 40_000;
  const server = new Server({ hostKeys: [hostPrivateKey] }, (client) => {
    clients.add(client);
    client.on("error", () => undefined);
    client.once("close", () => clients.delete(client));
    client.on("authentication", (context) => {
      if (context.username !== "maker" || context.method !== "publickey") {
        context.reject();
        return;
      }
      const authorized = options.allowedKey ?? allowedUserKey;
      const allowed = context.key.algo === authorized.type &&
        context.key.data.equals(authorized.getPublicSSH()) &&
        (context.signature === undefined ||
          authorized.verify(context.blob!, context.signature, context.hashAlgo) === true);
      if (allowed) context.accept();
      else context.reject();
    });
    client.on("ready", () => {
      readyClient = client;
      client.on("request", (accept, reject, name, info) => {
        if (
          (info.bindAddr !== "127.0.0.1" && info.bindAddr !== "::1" && info.bindAddr !== "localhost") ||
          (name === "tcpip-forward" && info.bindPort !== 0)
        ) {
          reject?.();
          return;
        }
        if (name === "tcpip-forward") accept?.(nextForwardedPort++);
        else accept?.();
      });
      client.on("session", (accept) => {
        const session = accept();
        let terminal = false;
        let terminalChannel: ServerChannel | undefined;
        session.on("env", (acceptEnv, _reject, info) => {
          terminalEnvironmentRequests.push(info.key);
          acceptEnv?.();
        });
        session.on("pty", (acceptPty, _reject, info) => {
          terminal = true;
          terminalRequests.push({ term: (info as typeof info & { term: string }).term, cols: info.cols, rows: info.rows });
          acceptPty?.();
        });
        session.on("window-change", (acceptWindow, _reject, info) => {
          terminalSizes.push({ cols: info.cols, rows: info.rows });
          acceptWindow?.();
        });
        session.on("signal", (acceptSignal, _reject, info) => {
          terminalSignals.push(info.name);
          acceptSignal?.();
          if (options.confirmTerminalStop !== false && terminalChannel !== undefined) {
            terminalChannel.exit(info.name);
            terminalChannel.end();
          }
        });
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          if (terminal) {
            const open = (): void => {
              terminalChannel = acceptExec();
              terminalChannel.on("error", () => undefined);
              terminalChannels.push(terminalChannel);
            };
            if (options.deferTerminal) pendingTerminals.push(open);
            else open();
            return;
          }
          if (options.checkout) {
            options.checkout(info.command, acceptExec());
            return;
          }
          if (options.holdProcess !== undefined) {
            options.holdProcess(acceptExec);
            return;
          }
          const stream = acceptExec();
          if (info.command.endsWith("never-complete")) return;
          if (info.command.endsWith("bounded-output")) {
            stream.stderr.write("warning");
            stream.write("abcdefghijklmnop");
            stream.exit(0);
            stream.end();
            return;
          }
          echoProcess(stream);
        });
        session.on("sftp", (acceptSftp) => installMemorySftp(acceptSftp(), options.holdSftpLstat, options.onSftpRemove,
          options.deliveryFile, options.deliveryRead));
      });
      client.on("tcpip", (acceptForward, reject, info) => {
        if (
          (info.destIP !== "127.0.0.1" && info.destIP !== "::1" && info.destIP !== "localhost") ||
          info.srcIP !== "127.0.0.1"
        ) {
          reject();
          return;
        }
        const destination = connectTcp(info.destPort, info.destIP === "localhost" ? "127.0.0.1" : info.destIP);
        destination.once("connect", () => {
          const channel = acceptForward();
          channel.pipe(destination).pipe(channel);
        });
        destination.once("error", () => reject());
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const result: TestSshServer = {
    port: (server.address() as AddressInfo).port,
    commands,
    terminalChannels,
    terminalRequests,
    terminalSizes,
    terminalSignals,
    terminalEnvironmentRequests,
    pendingTerminals,
    openForwarded: async (remotePort) => new Promise<ServerChannel>((resolve, reject) => {
      if (readyClient === undefined) {
        reject(new Error("SSH test client is not ready."));
        return;
      }
      readyClient.forwardOut(
        "127.0.0.1",
        remotePort,
        "127.0.0.1",
        45_000,
        (error, stream) => error === undefined ? resolve(stream) : reject(error)
      );
    }),
    closeIdleClients: () => { for (const client of clients) client.end(); },
    close: async () => {
      for (const client of clients) client.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  servers.push(result);
  return result;
}

function echoProcess(stream: ServerChannel): void {
  stream.on("data", (chunk: Buffer | string) => stream.write(chunk));
  stream.once("end", () => {
    stream.exit(0);
    stream.end();
  });
  stream.on("signal", () => {
    stream.exit("TERM");
    stream.end();
  });
}

interface MemoryFile {
  readonly kind: "file" | "directory";
  content: Buffer;
  mode: number;
  modifiedAt: number;
}

interface MemoryHandle {
  readonly path: string;
  readonly kind: "file" | "directory";
  sent?: boolean;
}

function installMemorySftp(sftp: SFTPWrapper, holdLstat?: (path: string) => boolean, onRemove?: (path: string) => void,
  deliveryFile?: Buffer, deliveryRead?: DeliveryRead): void {
  const { OPEN_MODE, STATUS_CODE } = ssh2.utils.sftp;
  const files = new Map<string, MemoryFile>([[
    "/",
    { kind: "directory", content: Buffer.alloc(0), mode: 0o700, modifiedAt: Date.now() }
  ]]);
  const handles = new Map<number, MemoryHandle>();
  if (deliveryFile) {
    files.set("/project", { kind: "directory", content: Buffer.alloc(0), mode: 0o700, modifiedAt: Date.now() });
    files.set("/project/report.bin", { kind: "file", content: deliveryFile, mode: 0o600, modifiedAt: Date.now() });
  }
  let nextHandle = 1;
  const okay = (requestId: number): void => sftp.status(requestId, STATUS_CODE.OK);
  const missing = (requestId: number): void => sftp.status(requestId, STATUS_CODE.NO_SUCH_FILE);
  const failure = (requestId: number): void => sftp.status(requestId, STATUS_CODE.FAILURE);
  const allocate = (requestId: number, handle: MemoryHandle): void => {
    const id = nextHandle++;
    handles.set(id, handle);
    const value = Buffer.alloc(4);
    value.writeUInt32BE(id);
    sftp.handle(requestId, value);
  };
  const resolveHandle = (handle: Buffer): MemoryHandle | undefined =>
    handle.byteLength === 4 ? handles.get(handle.readUInt32BE(0)) : undefined;

  sftp.on("REALPATH", (requestId: number, value: string) => {
    const path = value === "." ? "/" : memoryPath(value);
    if (path === undefined || !files.has(path)) {
      missing(requestId);
      return;
    }
    sftp.name(requestId, [{
      filename: path,
      longname: path,
      attrs: { mode: 0, size: 0, atime: 0, mtime: 0, uid: 0, gid: 0 }
    }]);
  });
  const sendStats = (requestId: number, value: string): void => {
    const path = memoryPath(value);
    const entry = path === undefined ? undefined : files.get(path);
    if (entry === undefined) {
      missing(requestId);
      return;
    }
    sftp.attrs(requestId, memoryAttrs(entry));
  };
  sftp.on("LSTAT", (requestId: number, path: string) => {
    if (!holdLstat?.(path)) sendStats(requestId, path);
  });
  sftp.on("STAT", sendStats);
  sftp.on("FSTAT", (requestId: number, handle: Buffer) => {
    const opened = resolveHandle(handle);
    if (opened) sendStats(requestId, opened.path);
    else failure(requestId);
  });
  sftp.on("OPEN", (requestId: number, value: string, flags: number, attrs: Attributes) => {
    const path = memoryPath(value);
    if (path === undefined || !files.has(memoryParent(path))) {
      missing(requestId);
      return;
    }
    let entry = files.get(path);
    if (entry?.kind === "directory") {
      failure(requestId);
      return;
    }
    if (entry === undefined) {
      if ((flags & OPEN_MODE.CREAT) === 0) {
        missing(requestId);
        return;
      }
      entry = {
        kind: "file",
        content: Buffer.alloc(0),
        mode: typeof attrs.mode === "number" ? attrs.mode & 0o777 : 0o600,
        modifiedAt: Date.now()
      };
      files.set(path, entry);
    } else if ((flags & OPEN_MODE.EXCL) !== 0 && (flags & OPEN_MODE.CREAT) !== 0) {
      failure(requestId);
      return;
    }
    if ((flags & OPEN_MODE.TRUNC) !== 0) entry.content = Buffer.alloc(0);
    allocate(requestId, { path, kind: "file" });
  });
  sftp.on("READ", (requestId: number, handle: Buffer, offset: number, length: number) => {
    const opened = resolveHandle(handle);
    const entry = opened?.kind === "file" ? files.get(opened.path) : undefined;
    if (entry?.kind !== "file") {
      failure(requestId);
      return;
    }
    const send = (bytes: Buffer) => {
      if (!bytes.length) sftp.status(requestId, STATUS_CODE.EOF);
      else sftp.data(requestId, bytes);
    };
    const bytes = entry.content.subarray(offset, Math.min(offset + length, entry.content.byteLength));
    if (deliveryRead && opened?.path === "/project/report.bin") deliveryRead(offset, bytes, send);
    else send(bytes);
  });
  sftp.on("WRITE", (requestId: number, handle: Buffer, offset: number, data: Buffer) => {
    const opened = resolveHandle(handle);
    const entry = opened?.kind === "file" ? files.get(opened.path) : undefined;
    if (entry?.kind !== "file") {
      failure(requestId);
      return;
    }
    const required = offset + data.byteLength;
    if (entry.content.byteLength < required) {
      const expanded = Buffer.alloc(required);
      entry.content.copy(expanded);
      entry.content = expanded;
    }
    data.copy(entry.content, offset);
    entry.modifiedAt = Date.now();
    okay(requestId);
  });
  sftp.on("CLOSE", (requestId: number, handle: Buffer) => {
    if (handle.byteLength !== 4 || !handles.delete(handle.readUInt32BE(0))) {
      failure(requestId);
      return;
    }
    okay(requestId);
  });
  sftp.on("OPENDIR", (requestId: number, value: string) => {
    const path = memoryPath(value);
    if (path === undefined || files.get(path)?.kind !== "directory") {
      missing(requestId);
      return;
    }
    allocate(requestId, { path, kind: "directory" });
  });
  sftp.on("READDIR", (requestId: number, handle: Buffer) => {
    const opened = resolveHandle(handle);
    if (opened?.kind !== "directory") {
      failure(requestId);
      return;
    }
    if (opened.sent === true) {
      sftp.status(requestId, STATUS_CODE.EOF);
      return;
    }
    opened.sent = true;
    const entries: FileEntry[] = [];
    for (const [path, entry] of files) {
      if (path === opened.path || memoryParent(path) !== opened.path) continue;
      const filename = path.slice(opened.path === "/" ? 1 : opened.path.length + 1);
      entries.push({ filename, longname: filename, attrs: memoryAttrs(entry) });
    }
    if (entries.length === 0) sftp.status(requestId, STATUS_CODE.EOF);
    else sftp.name(requestId, entries);
  });
  sftp.on("MKDIR", (requestId: number, value: string, attrs: Attributes) => {
    const path = memoryPath(value);
    if (path === undefined || files.has(path) || files.get(memoryParent(path))?.kind !== "directory") {
      failure(requestId);
      return;
    }
    files.set(path, {
      kind: "directory",
      content: Buffer.alloc(0),
      mode: typeof attrs.mode === "number" ? attrs.mode & 0o777 : 0o700,
      modifiedAt: Date.now()
    });
    okay(requestId);
  });
  sftp.on("REMOVE", (requestId: number, value: string) => {
    onRemove?.(value);
    const path = memoryPath(value);
    if (path === undefined || files.get(path)?.kind !== "file") {
      missing(requestId);
      return;
    }
    files.delete(path);
    okay(requestId);
  });
  sftp.on("RMDIR", (requestId: number, value: string) => {
    const path = memoryPath(value);
    if (
      path === undefined || path === "/" || files.get(path)?.kind !== "directory" ||
      [...files.keys()].some((candidate) => candidate !== path && memoryParent(candidate) === path)
    ) {
      failure(requestId);
      return;
    }
    files.delete(path);
    okay(requestId);
  });
  const rename = (requestId: number, sourceValue: string, destinationValue: string, overwrite: boolean): void => {
    const source = memoryPath(sourceValue);
    const destination = memoryPath(destinationValue);
    const entry = source === undefined ? undefined : files.get(source);
    if (source === undefined || destination === undefined || entry === undefined || !files.has(memoryParent(destination))) {
      missing(requestId);
      return;
    }
    if (!overwrite && files.has(destination)) { failure(requestId); return; }
    files.delete(source);
    files.set(destination, entry);
    okay(requestId);
  };
  sftp.on("RENAME", (requestId, source, destination) => rename(requestId, source, destination, false));
  sftp.on("EXTENDED", (requestId: number, name: string, data: Buffer) => {
    if (name !== "posix-rename@openssh.com") {
      sftp.status(requestId, STATUS_CODE.OP_UNSUPPORTED);
      return;
    }
    const decoded = decodeTwoSshStrings(data);
    if (decoded === undefined) {
      failure(requestId);
      return;
    }
    rename(requestId, decoded[0], decoded[1], true);
  });
}

function memoryAttrs(entry: MemoryFile): Attributes {
  const seconds = Math.trunc(entry.modifiedAt / 1_000);
  return {
    mode: (entry.kind === "directory" ? 0o040000 : 0o100000) | entry.mode,
    size: entry.content.byteLength,
    atime: seconds,
    mtime: seconds,
    uid: 1_000,
    gid: 1_000
  };
}

function memoryPath(value: string): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/") || value.includes("\u0000")) return undefined;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "..")) return undefined;
  const normalized = `/${segments.filter(Boolean).join("/")}`;
  return normalized === "" ? "/" : normalized;
}

function memoryParent(value: string): string {
  const offset = value.lastIndexOf("/");
  return offset <= 0 ? "/" : value.slice(0, offset);
}

function decodeTwoSshStrings(value: Buffer): readonly [string, string] | undefined {
  if (value.byteLength < 8) return undefined;
  const firstLength = value.readUInt32BE(0);
  const secondOffset = 4 + firstLength;
  if (secondOffset + 4 > value.byteLength) return undefined;
  const secondLength = value.readUInt32BE(secondOffset);
  if (secondOffset + 4 + secondLength !== value.byteLength) return undefined;
  return [
    value.subarray(4, secondOffset).toString("utf8"),
    value.subarray(secondOffset + 4).toString("utf8")
  ];
}

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function rsaPrivateKey(): Buffer {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
  return Buffer.from(privateKey.export({ format: "pem", type: "pkcs1" }));
}

function parsedPrivateKey(value: Buffer) {
  const parsed = utils.parseKey(value);
  if (parsed instanceof Error) throw parsed;
  return parsed;
}
