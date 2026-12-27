import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { DeviceSshGrantSchema, PrepareDeviceSshIdentityRequestSchema, PrepareDeviceSshIdentityResponseSchema } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RemoteHostDraft, RemoteHostView } from "./model.js";
import { connectPairedSsh, pairedTunnelHost, withdrawPairedSsh, type PairedSshReview } from "./paired-device-ssh.js";

const source = { id: "profile", name: "Desktop", serverId: "server", deviceId: "controller", origin: "https://example.test" };
const target = { id: "project", revision: 17n };
const publicKey = "ssh-ed25519 " + "A".repeat(68);
const keyId = "joko-device-" + createHash("sha256").update(JSON.stringify(["local", "server", "controller", "desktop"])).digest("hex").slice(0, 24);
const keyFingerprint = "SHA256:" + "K".repeat(43);
const hostFingerprint = "SHA256:" + "H".repeat(43);

function fixture() {
  const events: string[] = [];
  let active = true;
  let previousFingerprint = "";
  const abort = new AbortController();
  const original = create(DeviceSshGrantSchema, { targetDeviceId: "desktop", targetName: "Studio",
    authority: "approval", controllerDeviceId: source.deviceId, endpoint: { reachable: true, user: "fixture", port: 2222,
      addresses: ["studio.local"], hostKeys: [{ algorithm: "ssh-ed25519", fingerprint: hostFingerprint }] } });
  let current = original;
  const request = vi.fn(async (_id: string, change?: { authority: string; publicKey?: string }) => {
    if (change) {
      expect(change.authority).toBe(current.authority);
      if (change.publicKey) expect(change.publicKey).toBe(publicKey);
      events.push(change.publicKey ? "enroll" : "withdraw");
      current = create(DeviceSshGrantSchema, { ...current, authority: "saved-" + current.authority,
        fingerprint: change.publicKey ? keyFingerprint : "" });
    }
    return current;
  });
  const session = { source, request, assertCurrent() { if (!active) throw new Error("retired"); } };
  const prepare = vi.fn(async (bytes: Uint8Array) => {
    expect(fromBinary(PrepareDeviceSshIdentityRequestSchema, bytes)).toMatchObject({
      localDeviceId: "local", peerServerId: source.serverId, controllerDeviceId: source.deviceId, targetDeviceId: "desktop"
    });
    const { operation } = fromBinary(PrepareDeviceSshIdentityRequestSchema, bytes);
    if (operation.case === "activate") {
      expect(operation.value).toMatchObject({ projectId: "project", hostname: host?.hostname, fingerprint: keyFingerprint,
        expectedHostRevision: host?.revision, hostKey: { fingerprint: hostFingerprint } });
      events.push("activate");
    } else if (operation.case === "relocate") {
      expect(operation.value).toMatchObject({ projectId: target.id, expectedProjectRevision: target.revision,
        expectedHostRevision: host?.revision, fingerprint: previousFingerprint, hostKey: { fingerprint: hostFingerprint } });
      events.push("relocate");
      host = { ...host!, revision: host!.revision + 1n, hostname: operation.value.hostname, port: operation.value.port };
    } else if (operation.case === "withdrawFingerprint") {
      expect(operation.value).toBe(keyFingerprint);
      events.push("disable projects");
    } else events.push("identity");
    return toBinary(PrepareDeviceSshIdentityResponseSchema, create(PrepareDeviceSshIdentityResponseSchema, {
      keyId, fingerprint: keyFingerprint, publicKey, active: operation.case === "activate", boundFingerprint: previousFingerprint
    }));
  });
  let host: RemoteHostView | undefined;
  const hosts = {
    listRemoteHosts: vi.fn(async () => host ? [host] : []),
    createRemoteHost: vi.fn(async (project: string, draft: RemoteHostDraft): Promise<RemoteHostView> => {
      events.push("create");
      expect(project).toBe(target.id);
      expect(draft.reviewedTrust?.expectedTargetRevision).toBe(17n);
      host = { ...draft, agentProxy: undefined, targetId: project, source: "manual", revision: 1n, autoConnect: false,
        autoConnectRevision: 1n, trust: { ...draft.reviewedTrust!, pinnedAt: 1 }, status: { state: "disconnected", changedAt: 1 } };
      return host;
    }),
    updateRemoteHost: vi.fn(async (project: string, id: string, revision: bigint, draft: RemoteHostDraft) => {
      expect([project, id, revision]).toEqual([host?.targetId, host?.id, host?.revision]);
      host = { ...host!, nodeKey: draft.nodeKey, revision: revision + 1n };
      return host;
    }),
    setRemoteHostAutoConnect: vi.fn(async (_project: string, _id: string, revision: bigint, auto: bigint, enabled: boolean) => {
      events.push(enabled ? "enable" : "disable");
      expect([revision, auto]).toEqual([host!.revision, host!.autoConnectRevision]);
      host = { ...host!, autoConnect: enabled, revision: revision + 1n, autoConnectRevision: auto + 1n };
      return host;
    }),
    connectRemoteHost: vi.fn(async (_project: string, _id: string, revision: bigint) => {
      events.push("connect");
      expect(revision).toBe(host!.revision);
      host = { ...host!, status: { state: "ready", changedAt: 3 }, revision: revision + 1n };
      return host;
    }),
    disconnectRemoteHost: vi.fn(async () => { events.push("disconnect"); return host!; })
  };
  const review: PairedSshReview = { hosts, grant: original, signal: abort.signal, session, target };
  const selection = { localDeviceId: "local", address: "studio.local", pin: original.endpoint!.hostKeys[0]!, prepare };
  return { review, selection, hosts, events, request, abort,
    change: (data: Partial<typeof original>) => { current = create(DeviceSshGrantSchema, { ...current, ...data }); },
    retired: () => { active = false; },
    previous: (fingerprint: string) => { previousFingerprint = fingerprint; },
    current: () => current, setHost: (value: RemoteHostView) => { host = value; } };
}

describe("paired computer SSH enrollment", () => {
  it.each(["198.18.1.1", "198.19.255.255", "2001:2::1", "2001:0002:0000:1:2:3:4:5",
    "::ffff:198.19.3.4", "0:0:0:0:0:FFFF:C612:3456"])("rejects a stale paired SSH candidate %s before preparing a key", async address => {
    const f = fixture();
    f.review.grant.endpoint!.addresses.unshift(address);
    await expect(connectPairedSsh(f.review, { ...f.selection, address })).rejects.toMatchObject({ reason: "unavailable" });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.selection.prepare).not.toHaveBeenCalled();
    expect(f.events).toEqual([]);
  });

  it("pins the reviewed host first, enrolls only the public key and reuses the saved identity on retry", async () => {
    const f = fixture();
    const host = await connectPairedSsh(f.review, f.selection);
    expect(f.events).toEqual(["identity", "create", "enroll", "activate", "enable", "connect"]);
    expect(host).toMatchObject({ hostname: "studio.local", port: 2222, user: "fixture", displayName: "Studio",
      nodeKey: { id: keyId, expectedFingerprint: keyFingerprint }, trust: { sha256Fingerprint: hostFingerprint } });
    const retry = { ...f.review, grant: f.current() };
    expect(await connectPairedSsh(retry, f.selection)).toEqual(host);
    expect(f.events.slice(6)).toEqual(["identity", "activate"]);
    await withdrawPairedSsh(retry, "local", f.selection.prepare);
    expect(f.events.slice(-2)).toEqual(["disable projects", "withdraw"]);
  });

  it("sends a one-use route to the private Desktop only after enrollment without storing it in the project", async () => {
    const f = fixture();
    f.review.grant.endpoint!.addresses = ["198.18.1.1"];
    const ticket = "T".repeat(43);
    const tunnel = vi.fn(async () => ticket);
    const review = { ...f.review, session: { ...f.review.session, tunnel, source: {
      ...source, endpointPublicKey: "ed25519:" + "1".repeat(64)
    } } };
    expect(pairedTunnelHost(f.review.session, f.review.grant)).toBeUndefined();
    const address = pairedTunnelHost(review.session, review.grant)!;
    const host = await connectPairedSsh(review, { ...f.selection, address });
    expect(host.hostname).toBe(address);
    expect(tunnel).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: keyFingerprint }), f.selection.pin);
    const activate = fromBinary(PrepareDeviceSshIdentityRequestSchema, f.selection.prepare.mock.calls[1]![0]);
    expect(activate.operation).toMatchObject({ case: "activate", value: { tunnel: { ticket, origin: source.origin,
      endpointPublicKey: review.session.source.endpointPublicKey } } });
    expect(JSON.stringify(host, (_name, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(ticket);
  });

  it.each(["iroh", "tailcat", "webrtc", "http-connect"] as const)("keeps %s connection materials in Desktop on tunnel enrollment", async transportKind => {
    const f = fixture();
    const peer = { ...source, transportKind, endpointPublicKey: "ed25519:" + "2".repeat(64) };
    const session = { ...f.review.session, source: peer };
    const address = pairedTunnelHost(session, f.review.grant)!;
    const digest = createHash("sha256").update(JSON.stringify(["server", "controller", "desktop"])).digest("hex");
    expect(address).toBe("device-" + digest.slice(0, 24) + ".invalid");
    const host = await connectPairedSsh({ ...f.review, session }, { ...f.selection, address });
    expect(host.hostname).toBe(address);
    const { operation } = fromBinary(PrepareDeviceSshIdentityRequestSchema, f.selection.prepare.mock.calls[1]![0]);
    expect(operation).toMatchObject({ case: "activate", value: { peer: { profileId: source.id, origin: source.origin,
      transportKind, endpointPublicKey: peer.endpointPublicKey } } });
    expect(operation.case === "activate" && operation.value.tunnel).toBeUndefined();
  });

  it("moves only a previously bound idle endpoint with its unchanged pin and rejects a retired review", async () => {
    const f = fixture();
    const host = await connectPairedSsh(f.review, f.selection);
    const selection = { ...f.selection, address: "new.local" };
    f.change({ endpoint: { ...f.current().endpoint!, port: 2202, addresses: [selection.address] } });
    const review = { ...f.review, grant: f.current() };
    f.events.length = 0;
    f.previous(keyFingerprint);
    await expect(connectPairedSsh(review, selection)).rejects.toMatchObject({ reason: "conflict" });
    expect(f.events).toEqual(["identity"]);
    const idle = { ...host, revision: host.revision + 1n, status: { state: "disconnected" as const, changedAt: 4 } };
    f.setHost(idle);
    await expect(connectPairedSsh({ ...review, reviewedHost: host }, selection)).rejects.toMatchObject({ reason: "changed" });
    f.previous("");
    await expect(connectPairedSsh(review, selection)).rejects.toMatchObject({ reason: "conflict" });
    f.previous(keyFingerprint);
    f.events.length = 0;
    const updated = await connectPairedSsh({ ...review, reviewedHost: idle }, selection);
    expect(updated).toMatchObject({ id: host.id, hostname: "new.local", port: 2202, trust: host.trust });
    expect(f.events).toEqual(["identity", "relocate", "activate", "connect"]);
    expect(f.hosts.createRemoteHost).toHaveBeenCalledOnce();
  });

  it("refuses an alias with changed trust and never overwrites a different owner", async () => {
    const f = fixture();
    const host = await connectPairedSsh(f.review, f.selection);
    f.setHost({ ...host, trust: { ...host.trust!, sha256Fingerprint: "SHA256:" + "A".repeat(43) } });
    await expect(connectPairedSsh({ ...f.review, grant: f.current() }, f.selection)).rejects.toMatchObject({ reason: "conflict" });
    expect(f.selection.prepare).toHaveBeenCalledTimes(2);
    f.setHost({ ...host, nodeKey: { id: "personal", expectedFingerprint: keyFingerprint } });
    await expect(connectPairedSsh({ ...f.review, grant: f.current() }, f.selection)).rejects.toMatchObject({ reason: "conflict" });
    expect(f.hosts.updateRemoteHost).not.toHaveBeenCalled();
  });

  it("repairs a project after another project rotated the key only with a matching local binding", async () => {
    const f = fixture();
    const host = await connectPairedSsh(f.review, f.selection);
    const previous = "SHA256:" + "C".repeat(43);
    f.setHost({ ...host, status: { state: "disconnected", changedAt: 4 }, revision: 23n, autoConnect: false,
      nodeKey: { id: keyId + "_1", expectedFingerprint: previous } });
    const retry = { ...f.review, grant: f.current() };
    f.previous("SHA256:" + "Z".repeat(43));
    await expect(connectPairedSsh(retry, f.selection)).rejects.toMatchObject({ reason: "conflict" });
    expect(f.hosts.updateRemoteHost).not.toHaveBeenCalled();
    f.previous(previous);
    expect(await connectPairedSsh(retry, f.selection)).toMatchObject({ nodeKey: host.nodeKey, autoConnect: true });
    expect(f.hosts.updateRemoteHost).toHaveBeenCalledOnce();
    expect(f.events.filter(event => event === "enroll")).toHaveLength(1);
  });

  it("stops a stale selection or owner before enrollment", async () => {
    const f = fixture();
    f.change({ authority: "new" });
    await expect(connectPairedSsh(f.review, f.selection)).rejects.toMatchObject({ reason: "changed" });
    expect(f.events).toEqual([]);
    const g = fixture();
    const make = g.selection.prepare.getMockImplementation()!;
    g.selection.prepare.mockImplementationOnce(async bytes => { g.retired(); return make(bytes); });
    await expect(connectPairedSsh(g.review, g.selection)).rejects.toThrow("retired");
    expect(g.events).toEqual(["identity"]);
  });

  it("requires explicit key repair and refuses an address or key absent from the fresh grant", async () => {
    const f = fixture();
    f.selection.prepare.mockResolvedValueOnce(toBinary(PrepareDeviceSshIdentityResponseSchema,
      create(PrepareDeviceSshIdentityResponseSchema, { needsRepair: true, fingerprint: keyFingerprint, keyId })));
    await expect(connectPairedSsh(f.review, f.selection)).rejects.toMatchObject({ reason: "repair", fingerprint: keyFingerprint });
    const endpoint = f.review.grant.endpoint!;
    f.change({ endpoint: { ...endpoint, addresses: ["other.local"] } });
    await expect(connectPairedSsh(f.review, f.selection)).rejects.toMatchObject({ reason: "unavailable" });
    f.change({ endpoint: { ...endpoint, hostKeys: [] } });
    await expect(connectPairedSsh(f.review, f.selection)).rejects.toMatchObject({ reason: "unavailable" });
    expect(f.events).toEqual([]);
  });

  it("does not grant access after local admission failure or connect while remote publication is pending", async () => {
    const f = fixture();
    f.hosts.createRemoteHost.mockRejectedValueOnce(new Error("project changed"));
    await expect(connectPairedSsh(f.review, f.selection)).rejects.toThrow("project changed");
    expect(f.events).toEqual(["identity"]);
    f.change({ pendingReconciliation: true });
    await expect(connectPairedSsh(f.review, f.selection)).rejects.toMatchObject({ reason: "pending" });
    expect(f.events).toEqual(["identity", "identity", "create", "enroll"]);
    f.change({ pendingReconciliation: false });
    expect((await connectPairedSsh({ ...f.review, grant: f.current() }, f.selection)).autoConnect).toBe(true);
    expect(f.events.slice(-4)).toEqual(["identity", "activate", "enable", "connect"]);
  });
});
