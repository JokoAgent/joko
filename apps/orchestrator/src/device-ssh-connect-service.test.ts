import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { DeviceSshService, DeviceSshAccessSchema, ReadDeviceSshAccessResponseSchema, ChangeDeviceSshAccessResponseSchema } from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { createInProcessDevicePeerHarness } from "@joko/device-peer";
import { OperationalStore } from "@joko/store";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { DeviceSshOwner } from "./device-ssh-connect-service.js";
import { makeTestDirectory } from "./test-paths.js";

async function fixture(platform: NodeJS.Platform = "linux") {
  const home = await makeTestDirectory(join(tmpdir(), "joko-ssh-target-"));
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
  const start = () => new DeviceSshOwner({ home, store, connections, peers, platform,
    sessions: { supported: platform !== "win32", byKey: platform === "linux", end } });
  let owner = start();
  onTestFinished(async () => { await owner.dispose(); peers.shutdown(); store.close(); });
  const regular = { headers: { authorization: "Bearer " + desktop.authKey } };
  const host = { headers: { ...regular.headers, [DESKTOP_HOST_AUTHORIZATION_HEADER]: "Bearer " + hostKey } };
  const client = () => createClient(DeviceSshService, createRouterTransport(router => router.service(DeviceSshService, owner.service())));
  const publicKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32)]).toString("base64");
  return { home, file, store, client, regular, host, targetDeviceId, publicKey, end,
    revoke: () => { connections.revokeDevice(targetDeviceId); owner.reconcileAuthorities(); },
    restart: async () => { await owner.dispose(); owner = start(); owner.reconcileAuthorities(); },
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

  it("does not publish keys on an unsupported target", async () => {
    const f = await fixture("win32");
    f.remote(true);
    expect((await f.read()).supported).toBe(false);
    await expect(f.change(0n, true)).rejects.toMatchObject({ code: Code.Unimplemented });
    await expect(readFile(f.file)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
