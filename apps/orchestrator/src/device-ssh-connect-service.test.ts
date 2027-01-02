import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { ConnectionService, DeviceSshService, DeviceSshAccessSchema, ReadDeviceSshAccessResponseSchema, ChangeDeviceSshAccessResponseSchema } from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { createInProcessDevicePeerHarness } from "@joko/device-peer";
import { SshKeyManager, Ssh2ResolvedAgentAuthConnector, sshHostKeyFingerprint } from "@joko/remote-ssh";
import ssh2, { type Client, type Connection, type SFTPWrapper } from "ssh2";
import { OperationalStore } from "@joko/store";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { DeviceSshTunnelRoutes, openPairedSshStream } from "./device-ssh-tunnel-client.js";
import { DeviceSshOwner } from "./device-ssh-connect-service.js";
import { makeTestDirectory } from "./test-paths.js";

async function protectFixture(home: string) {
  if (process.platform === "win32") await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); [System.IO.Directory]::SetAccessControl($env:JOKO_SSH_IDENTITY_FIXTURE, $acl)"],
    { windowsHide: true, env: { ...process.env, JOKO_SSH_IDENTITY_FIXTURE: home } });
}

function generatePublicKey(): string {
  return "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32)]).toString("base64");
}

async function fixture(platform: NodeJS.Platform = "linux", liveHome?: string) {
  const home = liveHome ?? await makeTestDirectory(join(tmpdir(), "joko-ssh-target-"));
  const file = join(home, ".ssh", "authorized_keys");
  const store = new OperationalStore(":memory:");
  const connections = new ConnectionManager(store);
  const peers = new DevicePeerOwner({ store, localDesktopHostConnection: connection => connections.isLocalDesktopHostConnection(connection) });
  const hostKey = "h".repeat(43);
  const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
    desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform, appVersion: "development",
    desktopHostAuthKey: hostKey });
  connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
  const targetDeviceId = desktop.connection.deviceId;
  const harness = createInProcessDevicePeerHarness({ targetDeviceId, capabilities: ["remote_desktop"], agent: { handle: async () => ({ outcome: "completed", value: undefined }) } });
  peers.registerRoute(connections.authenticateDevicePeerAgent("Bearer " + hostKey), harness.transport);
  const end = vi.fn(async (keys: ReadonlySet<string> | "all", check: () => void) => {
    check();
    return { ended: 1, remaining: 0, unmapped: 0, unavailable: false, allSessions: keys === "all" };
  });
  const endpoint = vi.fn(async () => ({ user: "fixture", port: 2222, addresses: ["laptop.local"], reachable: true,
    hostKeys: [{ algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "A".repeat(43) }] }));
  const identities = new SshKeyManager({ directory: join(home, ".ssh") });
  onTestFinished(() => identities.close());
  let routes = new DeviceSshTunnelRoutes();
  const start = () => new DeviceSshOwner({ home, store, connections, peers, platform, endpoint, identities, routes,
    ...(liveHome ? {} : { sessions: { supported: platform !== "win32", byKey: platform === "linux", end } }) });
  let owner = start();
  onTestFinished(async () => { await owner.dispose(); peers.shutdown(); store.close(); });
  const regular = { headers: { authorization: "Bearer " + desktop.authKey } };
  const host = { headers: { ...regular.headers, [DESKTOP_HOST_AUTHORIZATION_HEADER]: "Bearer " + hostKey } };
  const transport = () => createRouterTransport(router => {
    router.service(ConnectionService, { getServerInfo: () => ({ server: { serverId: "paired" } }) });
    router.service(DeviceSshService, owner.service());
  });
  const client = () => createClient(DeviceSshService, transport());
  const publicKey = generatePublicKey();
  const pair = (name: string, kind: "desktop" | "mobile" = "desktop") => {
    const challenge = connections.issuePairing(name, { defaultName: name, kind, platform: kind === "desktop" ? "linux" : "android" });
    const { connection, authKey } = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: name });
    const options = { headers: { authorization: "Bearer " + authKey } };
    const deviceId = connection.deviceId;
    return {
      deviceId,
      ticket: async (port: number, authority: string, fingerprint: string, pin = "SHA256:" + "A".repeat(43)) => (await client().issueDeviceSshTunnel({
        targetDeviceId, expectedAuthority: authority, fingerprint, expectedPort: port,
        hostKey: { algorithm: "ssh-ed25519", fingerprint: pin }
      }, options)).ticket,
      discover: () => client().readDeviceSshGrant({}, options).then(response => response.grant!),
      read: () => client().readDeviceSshGrant({ targetDeviceId }, options).then(response => response.grant!),
      save: (expectedAuthority: string, value?: string) => client().changeDeviceSshGrant({
        targetDeviceId, expectedAuthority, change: value ? { case: "publicKey", value } : { case: "withdraw", value: true }
      }, options).then(response => response.grant!),
      allow: async (allowed = true) => {
        const snapshot = await client().readDeviceSshAccess({}, host);
        const item = snapshot.controllers.find(candidate => candidate.deviceId === deviceId)!;
        return client().changeDeviceSshAccess({ targetDeviceId, expectedRevision: snapshot.revision,
          change: { case: "controller", value: { deviceId, authority: item.authority, allowed } } }, host);
      },
      revoke: () => connections.revoke(connection.id),
      relation: (change: { inboundAllowed?: boolean; outboundEnabled?: boolean }) => {
        store.setDeviceControlRelation({ controllerDeviceId: deviceId, targetDeviceId, ...change });
        owner.reconcileAuthorities();
      }
    };
  };
  return { home, file, store, client, regular, host, targetDeviceId, publicKey, end, pair, endpoint, transport,
    revoke: () => { connections.revokeDevice(targetDeviceId); owner.reconcileAuthorities(); },
    routes: () => routes,
    restart: async () => { await owner.dispose(); routes = new DeviceSshTunnelRoutes(); owner = start(); owner.reconcileAuthorities(); },
    remote: (enabled: boolean) => { store.setDeviceRemoteControlEnabled(targetDeviceId, enabled); owner.reconcileAuthorities(); },
    read: () => client().readDeviceSshAccess({}, host),
    change: (expectedRevision: bigint, enabled: boolean) => client().changeDeviceSshAccess({
      targetDeviceId, expectedRevision, change: { case: "enabled", value: enabled }
    }, host),
    add: (expectedRevision: bigint, value = publicKey) => client().changeDeviceSshAccess({
      targetDeviceId, expectedRevision, change: { case: "add", value: { publicKey: value, label: "laptop" } }
    }, host)
  };
}

describe("desktop SSH access", () => {
  const directory = process.env.JOKO_E2E_SSH_DIRECTORY;
  const port = Number(process.env.JOKO_E2E_SSH_PORT);
  it.skipIf(directory === undefined && process.env.JOKO_E2E_SSH_PORT === undefined)(
    "checks live OpenSSH revocation, original sessions and the next login", { timeout: 45_000 }, async () => {
      if ((process.platform !== "linux" && process.platform !== "darwin") || !directory || !isAbsolute(directory)
          || !Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error("Missing owned OpenSSH listener.");
      }
      const home = join(directory, "owner");
      await mkdir(home, { mode: 0o700 });
      const f = await fixture(process.platform, home);
      const host = ssh2.utils.parseKey(await readFile(join(directory, "host.pub")));
      if (host instanceof Error) throw host;
      const pinned = host.getPublicSSH();
      const probe = join(directory, "workspace", "probe");
      const clients = new Set<Client>();
      onTestFinished(() => { for (const client of clients) client.destroy(); });
      const login = async (identity: "managed" | "client") => {
        const client = new ssh2.Client();
        clients.add(client);
        const closed = new Promise<void>(resolve => client.once("close", () => { clients.delete(client); resolve(); }));
        // The revoked connection may report a transport error before close.
        client.on("error", () => {});
        const privateKey = await readFile(join(directory, identity));
        const ready = once(client, "ready");
        client.connect({ host: "127.0.0.1", port, username: userInfo().username, privateKey,
          readyTimeout: 5000, hostVerifier: (key: Buffer) => pinned.equals(key) });
        await ready;
        const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
          client.sftp((error, channel) => error ? reject(error) : resolve(channel)));
        const read = () => new Promise<string>((resolve, reject) =>
          sftp.readFile(probe, (error, bytes) => error ? reject(error) : resolve(bytes.toString("utf8"))));
        return { closed, read };
      };
      f.remote(true);
      const enabled = await f.change(0n, true);
      const added = await f.add(enabled.revision, await readFile(join(directory, "managed.pub"), "utf8"));
      expect(added).toMatchObject({ enabled: true, canEndSessions: true, canEndKeySessions: process.platform === "linux" });
      expect(added.keys).toHaveLength(1);
      await writeFile(probe, "both connected");
      const managed = await login("managed"), independent = await login("client");
      expect(await managed.read()).toBe("both connected");
      expect(await independent.read()).toBe("both connected");
      const removed = await f.client().changeDeviceSshAccess({ targetDeviceId: f.targetDeviceId, expectedRevision: added.revision,
        change: { case: "removeFingerprint", value: added.keys[0]!.fingerprint } }, f.host);
      expect(removed.keys).toEqual([]);
      expect(removed.pendingReconciliation).toBe(false);
      expect(await readFile(f.file, "utf8")).toBe("");
      if (process.platform === "linux") {
        expect(removed.lastCleanup).toMatchObject({ ended: 1, remaining: 0, unmapped: 0, unavailable: false, allSessions: false });
        await managed.closed;
      } else {
        expect(removed.lastCleanup).toBeUndefined();
      }
      await expect(login("managed")).rejects.toMatchObject({ level: "client-authentication" });
      await writeFile(probe, "survived revocation");
      expect(await independent.read()).toBe("survived revocation");
      if (process.platform === "darwin") expect(await managed.read()).toBe("survived revocation");
    });

  it("preserves the original Desktop settings wire fields in both v1 replies", () => {
    const original = create(DeviceSshAccessSchema, { targetDeviceId: "desktop", revision: 92n, remoteControlEnabled: true,
      supported: true, enabled: true, pendingReconciliation: true, keys: [{ label: "owner", fingerprint: "key" }],
      canEndSessions: true, canEndKeySessions: true, lastCleanup: { ended: 3, remaining: 2, unmapped: 1 } });
    const wire = toBinary(DeviceSshAccessSchema, original);
    const read = fromBinary(ReadDeviceSshAccessResponseSchema, wire);
    const changed = fromBinary(ChangeDeviceSshAccessResponseSchema, wire);
    expect(fromBinary(DeviceSshAccessSchema, toBinary(ReadDeviceSshAccessResponseSchema, read))).toEqual(original);
    expect(fromBinary(DeviceSshAccessSchema, toBinary(ChangeDeviceSshAccessResponseSchema, changed))).toEqual(original);
    for (const schema of [ReadDeviceSshAccessResponseSchema, ChangeDeviceSshAccessResponseSchema]) {
      expect(schema.fields.map(field => [field.number, field.name, field.fieldKind])).toEqual(
        DeviceSshAccessSchema.fields.map(field => [field.number, field.name, field.fieldKind]));
    }
  });

  it("binds manual keys to the private Desktop and original revision and reconciles remote control on restart", async () => {
    const f = await fixture();
    await expect(f.client().readDeviceSshAccess({}, f.regular)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(f.client().changeDeviceSshAccess({ targetDeviceId: f.targetDeviceId,
      change: { case: "enabled", value: true } }, f.regular)).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await f.read()).toMatchObject({ enabled: false, supported: true, revision: 0n });
    await expect(f.change(0n, true)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    f.remote(true);
    await expect(f.client().changeDeviceSshAccess({ targetDeviceId: "other",
      change: { case: "enabled", value: true } }, f.host)).rejects.toMatchObject({ code: Code.Aborted });
    const first = await f.change(0n, true);
    await expect(f.add(first.revision, "not a public key")).rejects.toMatchObject({ code: Code.InvalidArgument });
    const edits = await Promise.allSettled([f.add(first.revision), f.add(first.revision)]);
    expect(edits.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(edits.find(result => result.status === "rejected")).toMatchObject({ reason: { code: Code.Aborted } });
    const added = await f.read();
    expect(added.keys).toMatchObject([{ fingerprint: expect.stringMatching(/^SHA256:/u), label: "laptop" }]);
    expect(added.pendingReconciliation).toBe(false);
    expect(await readFile(f.file, "utf8")).toContain(f.publicKey);
    await expect(f.add(added.revision)).rejects.toMatchObject({ code: Code.AlreadyExists });
    f.remote(false);
    expect(await f.read()).toMatchObject({ remoteControlEnabled: false, lastCleanup: { ended: 1, allSessions: false } });
    expect(f.end).toHaveBeenCalledWith(new Set([added.keys[0]!.fingerprint]), expect.any(Function));
    expect(await readFile(f.file, "utf8")).toBe("");
    await f.restart();
    expect((await f.read()).keys).toHaveLength(1);
    expect(await readFile(f.file, "utf8")).toBe("");
    f.remote(true);
    await f.read();
    expect(await readFile(f.file, "utf8")).toContain(f.publicKey);
    const removed = await f.client().changeDeviceSshAccess({ targetDeviceId: f.targetDeviceId, expectedRevision: (await f.read()).revision,
      change: { case: "removeFingerprint", value: added.keys[0]!.fingerprint } }, f.host);
    expect(removed.keys).toEqual([]);
    expect(f.end).toHaveBeenCalledTimes(2);
    expect(await readFile(f.file, "utf8")).toBe("");
    await expect(f.change(added.revision, true)).rejects.toMatchObject({ code: Code.Aborted });
  });

  it("keeps a failed withdrawal visible and retries it on the next launch", async () => {
    const f = await fixture("darwin");
    f.remote(true);
    const added = await f.add((await f.change(0n, true)).revision);
    const managed = await readFile(f.file, "utf8");
    await writeFile(f.file, managed + managed);
    const off = await f.change(added.revision, false);
    expect(off).toMatchObject({ enabled: false, pendingReconciliation: true });
    expect(await readFile(f.file, "utf8")).toBe(managed + managed);
    await writeFile(f.file, managed);
    await f.restart();
    expect(await f.read()).toMatchObject({ enabled: false, pendingReconciliation: false });
    expect(await readFile(f.file, "utf8")).toBe("");
  });

  it("withdraws a revoked target without relying on another authorized settings read", async () => {
    const f = await fixture();
    f.remote(true);
    await f.add((await f.change(0n, true)).revision);
    expect(await readFile(f.file, "utf8")).toContain(f.publicKey);
    f.revoke();
    await expect(f.read()).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect.poll(() => readFile(f.file, "utf8")).toBe("");
  });

  it("requires explicit private confirmation to disconnect all sessions and refuses stale repeats", async () => {
    const f = await fixture("darwin");
    const request = { targetDeviceId: f.targetDeviceId, change: { case: "endAllSessions" as const, value: true } };
    await expect(f.client().changeDeviceSshAccess(request, f.regular)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(f.client().changeDeviceSshAccess({ ...request, change: { ...request.change, value: false } }, f.host))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(f.end).not.toHaveBeenCalled();
    await expect(f.client().changeDeviceSshAccess(request, f.host)).resolves.toMatchObject({
      canEndSessions: true, canEndKeySessions: false, lastCleanup: { ended: 1, allSessions: true }
    });
    await expect(f.client().changeDeviceSshAccess(request, f.host)).rejects.toMatchObject({ code: Code.Aborted });
    expect(f.end).toHaveBeenCalledOnce();
    expect(f.end).toHaveBeenCalledWith("all", expect.any(Function));
  });

  it("renews a cold paired tunnel only through the original private Desktop and retires it when the binding changes", async () => {
    const f = await fixture();
    await f.restart();
    const client = f.client(), lifetime = new AbortController();
    onTestFinished(() => lifetime.abort());
    const local = { ...f.host, signal: lifetime.signal };
    const denied = client.watchDeviceSshDials({}, f.regular)[Symbol.asyncIterator]();
    await expect(denied.next()).rejects.toMatchObject({ code: Code.Unauthenticated });
    const spec = { localDeviceId: f.targetDeviceId, peerServerId: "node-2", controllerDeviceId: "controller",
      targetDeviceId: "target", user: "fixture", port: 2222, fingerprint: "SHA256:" + "B".repeat(43),
      hostKey: { algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "A".repeat(43) },
      peer: { profileId: "remote", origin: "https://paired.example", endpointPublicKey: "ed25519:" + "1".repeat(64), transportKind: "iroh" } };
    let current = true;
    const renew = () => f.routes().take("binding", 4n, "device-" + "0".repeat(24) + ".invalid", 2222, lifetime.signal,
      { spec, check: () => { if (!current) throw new Error("retired"); } });
    // Auto-connect can start before Desktop attaches.
    const pending = renew();
    const inbox = client.watchDeviceSshDials({}, local)[Symbol.asyncIterator]();
    const offer = (await inbox.next()).value!;
    expect(offer).toMatchObject({ peer: spec.peer, peerServerId: spec.peerServerId, hostKey: spec.hostKey, fingerprint: spec.fingerprint });
    const { dialId } = offer;
    await expect(client.acceptDeviceSshDial({ dialId }, f.regular)[Symbol.asyncIterator]().next())
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    const frames = client.acceptDeviceSshDial({ dialId }, local)[Symbol.asyncIterator]();
    expect((await frames.next()).value).toMatchObject({ ready: true });
    const socket = (await pending)!;
    await expect(client.acceptDeviceSshDial({ dialId }, local)[Symbol.asyncIterator]().next())
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    socket.write(Buffer.alloc(65537, 42));
    expect((await frames.next()).value.data.length).toBe(65536);
    expect((await frames.next()).value.data).toEqual(new Uint8Array([42]));
    const data = once(socket, "data");
    const frame = { dialId, data: Uint8Array.of(9, 3), sequence: 1n };
    await expect(client.writeDeviceSshDial(frame, f.regular)).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect((await client.writeDeviceSshDial(frame, local)).sequence).toBe(1n);
    expect((await data)[0]).toEqual(Buffer.from(frame.data));
    await expect(client.writeDeviceSshDial(frame, local)).rejects.toMatchObject({ code: Code.InvalidArgument });
    current = false;
    await expect(client.writeDeviceSshDial({ ...frame, sequence: 2n }, local)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(socket.destroyed).toBe(true);
    current = true;
    const retry = expect(renew()).rejects.toThrow();
    const second = (await inbox.next()).value!;
    expect(second.dialId).not.toBe(dialId);
    expect((await client.acceptDeviceSshDial({ dialId: second.dialId, refused: true }, local)[Symbol.asyncIterator]().next()).done).toBe(true);
    await retry;
    lifetime.abort();
  });

  it("relays only the approved daemon through a one-shot tunnel and closes it on revocation", async () => {
    const f = await fixture();
    const sockets = new Set<Socket>();
    const server = createServer(socket => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => sockets.delete(socket));
      socket.write("SSH-2.0-test\r\n");
      socket.pipe(socket);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => { for (const socket of sockets) socket.destroy(); server.close(); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing SSH fixture.");
    const { port } = address;
    const endpoint = { ...await f.endpoint(), port };
    f.endpoint.mockResolvedValue(endpoint);
    const laptop = f.pair("Laptop"), other = f.pair("Other");
    f.remote(true);
    await f.change(0n, true);
    await laptop.allow();
    const initial = await laptop.read();
    await expect(laptop.ticket(port, initial.authority, "unknown")).rejects.toMatchObject({ code: Code.PermissionDenied });
    const saved = await laptop.save(initial.authority, f.publicKey);
    await expect(other.ticket(port, saved.authority, saved.fingerprint)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(laptop.ticket(port, initial.authority, saved.fingerprint)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(laptop.ticket(port + 1, saved.authority, saved.fingerprint)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const issue = () => laptop.ticket(port, saved.authority, saved.fingerprint);
    const target = f.transport();
    const ticket = await issue();
    const signal = AbortSignal.timeout(10_000);
    await expect(openPairedSshStream(target, "different-server", ticket, signal)).rejects.toThrow();
    expect(sockets.size).toBe(0);
    const open = await openPairedSshStream(target, "paired", ticket, signal);
    const bytes: Buffer[] = [];
    open.on("data", data => bytes.push(data));
    await expect(openPairedSshStream(target, "paired", ticket, signal)).rejects.toThrow();
    const message = Buffer.alloc(140_000, 42);
    open.write(message);
    const expected = Buffer.concat([Buffer.from("SSH-2.0-test\r\n"), message]);
    await vi.waitFor(() => expect(Buffer.concat(bytes).length).toBe(expected.length), { timeout: 5000 });
    expect(Buffer.concat(bytes).equals(expected)).toBe(true);
    const stream = f.client().openDeviceSshTunnel({ ticket: await issue() }, { signal })[Symbol.asyncIterator]();
    const first = await stream.next();
    if (first.done || first.value.event.case !== "streamToken") throw new Error("Missing SSH stream receipt.");
    const streamToken = first.value.event.value;
    const write = (sequence: bigint, size = 1) => f.client().writeDeviceSshTunnel({ streamToken, sequence, data: Buffer.alloc(size) });
    await expect(write(2n)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(write(1n, 65537)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(write(1n)).resolves.toMatchObject({ sequence: 1n });
    await expect(write(1n)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const unused = await issue();
    const closed = new Promise<void>(resolve => open.once("close", resolve));
    await laptop.allow(false);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
    await closed;
    await expect(write(2n)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await stream.return?.();
    await expect(openPairedSshStream(target, "paired", unused, signal)).rejects.toThrow();
  });

  it("signs a real SSH login through the paired tunnel, checks the host pin and destroys the live carrier on opt-out",
    { timeout: 90_000 }, async () => {
      const f = await fixture();
      const controllerHome = await makeTestDirectory(join(tmpdir(), "joko-ssh-controller-"));
      await protectFixture(controllerHome);
      const keys = new SshKeyManager({ directory: join(controllerHome, "device-ssh-identities") });
      onTestFinished(() => keys.close());
      const signal = AbortSignal.timeout(60_000);
      const key = await keys.generate({ name: "joko-device-" + "7".repeat(24), comment: "isolated" }, signal);
      const publicKey = await keys.readPublic(key.id, key.sha256Fingerprint, signal);
      const daemon = ssh2.utils.generateKeyPairSync("ed25519");
      const host = ssh2.utils.parseKey(daemon.public);
      const controller = ssh2.utils.parseKey(publicKey);
      if (host instanceof Error || controller instanceof Error) throw new Error("Missing SSH test keys.");
      const pin = sshHostKeyFingerprint(host.getPublicSSH());
      const clients = new Set<Connection>();
      const signed = vi.fn();
      const server = new ssh2.Server({ hostKeys: [daemon.private] }, client => {
        clients.add(client);
        client.on("error", () => {});
        client.once("close", () => clients.delete(client));
        client.on("authentication", auth => {
          if (auth.method !== "publickey" || auth.username !== "fixture" || !auth.key.data.equals(controller.getPublicSSH())) {
            auth.reject(); return;
          }
          if (auth.signature) {
            if (controller.verify(auth.blob!, auth.signature, auth.hashAlgo) !== true) { auth.reject(); return; }
            signed();
          }
          auth.accept();
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      onTestFinished(() => { for (const client of clients) client.end(); server.close(); });
      const listening = server.address();
      if (!listening || typeof listening === "string") throw new Error("Missing test SSH daemon port.");
      const port = listening.port;
      f.endpoint.mockResolvedValue({ ...await f.endpoint(), port, hostKeys: [{ algorithm: host.type, fingerprint: pin }] });
      const laptop = f.pair("Laptop");
      f.remote(true);
      await f.change(0n, true);
      await laptop.allow();
      const saved = await laptop.save((await laptop.read()).authority, publicKey.split(" ").slice(0, 2).join(" "));
      const connector = new Ssh2ResolvedAgentAuthConnector({ readyTimeoutMs: 8_000, keepaliveIntervalMs: 0 });
      const connect = async (expected: string) => {
        const ticket = await laptop.ticket(port, saved.authority, saved.fingerprint, pin);
        const socket = await openPairedSshStream(f.transport(), "paired", ticket, signal);
        try {
          return await keys.connectPaired({ hostname: "no-dns.invalid", port, user: "fixture", signal,
            nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint }, onAuthenticating: () => {},
            verifyHostKey: async presented => {
              if (sshHostKeyFingerprint(presented.key) !== expected) throw new Error("Incorrect pin.");
            }
          }, { capabilities: connector.capabilities, connect: request => connector.connect({ ...request, socket }) }, () => signal.throwIfAborted());
        } catch (error) { socket.destroy(); throw error; }
      };
      await expect(connect("not the approved host")).rejects.toThrow();
      expect(signed).not.toHaveBeenCalled();
      const authenticated = await connect(pin);
      try {
        expect(signed).toHaveBeenCalledOnce();
        expect(authenticated.closed?.aborted).toBe(false);
        await laptop.allow(false);
        await vi.waitFor(() => expect(authenticated.closed?.aborted).toBe(true), { timeout: 5000 });
        expect(await readFile(f.file, "utf8")).toBe("");
      } finally { await authenticated.close(); }
    }
  );

  it("retains a dedicated local identity per pairing, never adopting a changed public key without repair", { timeout: 90_000 }, async () => {
    const f = await fixture("win32");
    await protectFixture(f.home);
    const request = { localDeviceId: f.targetDeviceId, peerServerId: "server-1", targetDeviceId: "target", controllerDeviceId: "controller" };
    await expect(f.client().prepareDeviceSshIdentity(request, f.regular)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(f.client().prepareDeviceSshIdentity({ ...request, localDeviceId: "other" }, f.host)).rejects.toMatchObject({ code: Code.Aborted });
    await expect(f.client().prepareDeviceSshIdentity({ ...request, targetDeviceId: "../other" }, f.host)).rejects.toMatchObject({ code: Code.InvalidArgument });
    const createIdentity = () => f.client().prepareDeviceSshIdentity(request, f.host);
    const [first, second] = await Promise.all([createIdentity(), createIdentity()]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ keyId: expect.stringMatching(/^joko-device-[a-f0-9]{24}$/u), needsRepair: false,
      publicKey: expect.stringMatching(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/u), fingerprint: expect.stringMatching(/^SHA256:/u) });
    expect(JSON.stringify(first)).not.toContain("PRIVATE");
    await f.restart();
    expect(await createIdentity()).toEqual(first);
    const other = await f.client().prepareDeviceSshIdentity({ ...request, peerServerId: "server-2" }, f.host);
    expect(other.fingerprint).not.toBe(first.fingerprint);
    const pubFile = join(f.home, ".ssh", first.keyId + ".pub");
    await writeFile(pubFile, other.publicKey);
    expect(await createIdentity()).toMatchObject({ keyId: first.keyId, fingerprint: first.fingerprint, needsRepair: true, publicKey: "" });
    await expect(f.client().prepareDeviceSshIdentity({ ...request, replaceFingerprint: other.fingerprint }, f.host))
      .rejects.toMatchObject({ code: Code.Aborted });
    const repaired = await f.client().prepareDeviceSshIdentity({ ...request, replaceFingerprint: first.fingerprint }, f.host);
    expect(repaired.keyId).not.toBe(first.keyId);
    expect(repaired.fingerprint).not.toBe(other.fingerprint);
    expect(await createIdentity()).toEqual(repaired);
    expect(await readFile(pubFile, "utf8")).toBe(other.publicKey);
  });

  it("restricts enrollment to an explicitly approved paired desktop and the current grant", async () => {
    const f = await fixture();
    const first = f.pair("Laptop"), second = f.pair("Desk"), mobile = f.pair("Phone", "mobile");
    f.remote(true);
    const enabled = await f.change(0n, true);
    expect(enabled.controllers.map(item => item.deviceId).sort()).toEqual([first.deviceId, second.deviceId].sort());
    f.endpoint.mockClear();
    await expect(first.discover()).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(f.endpoint).not.toHaveBeenCalled();
    await expect(first.read()).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(mobile.read()).rejects.toMatchObject({ code: Code.PermissionDenied });
    await first.allow();
    const grant = await first.read();
    expect(await first.discover()).toEqual(grant);
    expect(grant.endpoint).toMatchObject({ user: "fixture", port: 2222, addresses: ["laptop.local"], reachable: true });
    await expect(first.save(grant.authority, f.publicKey + " comment")).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect(grant).toMatchObject({ targetDeviceId: f.targetDeviceId, controllerDeviceId: first.deviceId, fingerprint: "" });
    await expect(second.save(grant.authority, f.publicKey)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(first.save(grant.authority, "not a key")).rejects.toMatchObject({ code: Code.InvalidArgument });
    const enrolled = await first.save(grant.authority, f.publicKey);
    expect(await first.save(enrolled.authority, f.publicKey)).toEqual(enrolled);
    expect(enrolled.fingerprint).toMatch(/^SHA256:/u);
    expect(await readFile(f.file, "utf8")).toContain(f.publicKey + " joko-device");
    await expect(first.save(grant.authority)).rejects.toMatchObject({ code: Code.Aborted });
    await second.allow();
    await expect(second.save((await second.read()).authority, f.publicKey)).rejects.toMatchObject({ code: Code.AlreadyExists });
    await expect(second.save((await first.read()).authority)).rejects.toMatchObject({ code: Code.Aborted });
    const snapshot = await f.read();
    expect(snapshot.keys).toMatchObject([{ label: "Laptop", controllerDeviceId: first.deviceId }]);
    await f.client().changeDeviceSshAccess({ targetDeviceId: f.targetDeviceId, expectedRevision: snapshot.revision,
      change: { case: "removeFingerprint", value: enrolled.fingerprint } }, f.host);
    await expect(first.read()).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(first.save(enrolled.authority, f.publicKey)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(await readFile(f.file, "utf8")).toBe("");
    expect(f.end).toHaveBeenCalledWith(new Set([enrolled.fingerprint]), expect.any(Function));
  });

  it("rotates only the requesting controller key and preserves owner keys across restart and withdrawal", async () => {
    const f = await fixture();
    const desktop = f.pair("Laptop");
    f.remote(true);
    const enabled = await f.change(0n, true);
    await f.add(enabled.revision);
    await desktop.allow();
    const original = await desktop.read();
    await expect(desktop.save(original.authority, f.publicKey)).rejects.toMatchObject({ code: Code.AlreadyExists });
    const initial = await desktop.save(original.authority, generatePublicKey());
    const replacement = generatePublicKey();
    const updated = await desktop.save(initial.authority, replacement);
    expect(updated.fingerprint).not.toBe(initial.fingerprint);
    expect(f.end).toHaveBeenCalledWith(new Set([initial.fingerprint]), expect.any(Function));
    await f.restart();
    expect((await desktop.read()).fingerprint).toBe(updated.fingerprint);
    expect((await desktop.save((await desktop.read()).authority)).fingerprint).toBe("");
    expect(await readFile(f.file, "utf8")).toContain(f.publicKey + " joko-manual");
    expect(await readFile(f.file, "utf8")).not.toContain(replacement);
  });

  it.each(["inbound", "outbound", "connection", "opt-out", "remote", "ssh"])(
    "cleans up the paired key after losing %s and never silently re-enrolls it", async reason => {
      const f = await fixture();
      const laptop = f.pair("Laptop");
      f.remote(true);
      await f.change(0n, true);
      await laptop.allow();
      const saved = await laptop.save((await laptop.read()).authority, f.publicKey);
      if (reason === "inbound") { laptop.relation({ inboundAllowed: false }); laptop.relation({ inboundAllowed: true }); }
      if (reason === "outbound") { laptop.relation({ outboundEnabled: false }); laptop.relation({ outboundEnabled: true }); }
      if (reason === "connection") laptop.revoke();
      if (reason === "opt-out") await laptop.allow(false);
      if (reason === "remote") { f.remote(false); f.remote(true); }
      if (reason === "ssh") { await f.change((await f.read()).revision, false); await f.change((await f.read()).revision, true); }
      expect((await f.read()).keys).toEqual([]);
      expect(await readFile(f.file, "utf8")).toBe("");
      expect(f.end).toHaveBeenCalledWith(new Set([saved.fingerprint]), expect.any(Function));
      await f.restart();
      expect((await f.read()).keys).toEqual([]);
      await expect(laptop.read()).rejects.toMatchObject({ code: reason === "connection" ? Code.Unauthenticated : Code.PermissionDenied });
    }
  );

  it("does not publish keys on an unsupported target", async () => {
    const f = await fixture("win32");
    f.remote(true);
    expect((await f.read()).supported).toBe(false);
    await expect(f.change(0n, true)).rejects.toMatchObject({ code: Code.Unimplemented });
    await expect(readFile(f.file)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
