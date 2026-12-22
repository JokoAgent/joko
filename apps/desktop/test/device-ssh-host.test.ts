import { create } from "@bufbuild/protobuf";
import { createRouterTransport } from "@connectrpc/connect";
import { ConnectionService, DeviceSshService, WatchDeviceSshDialsResponseSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { relayDesktopSsh } from "../src/device-ssh-host.js";

function fixture(failure?: string) {
  const peer = { profileId: "desktop-remote", origin: "https://node.example", endpointPublicKey: "ed25519:" + "1".repeat(64), transportKind: "iroh" };
  const locator = { kind: "iroh", endpointId: "2".repeat(64), ticket: "protected-iroh-ticket" };
  const pin = { algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "P".repeat(43) };
  const dial = create(WatchDeviceSshDialsResponseSchema, { dialId: "d".repeat(43), peer, peerServerId: "remote",
    controllerDeviceId: "laptop", targetDeviceId: "studio", fingerprint: "SHA256:" + "F".repeat(43), hostKey: pin,
    user: "fixture", port: 2222 });
  const calls: string[] = [];
  const stop = new AbortController();
  const key = "k".repeat(43);
  const read = vi.fn(async (id: string) => {
    if (id.startsWith("transport_")) {
      calls.push("locator");
      return JSON.stringify({ owner: JSON.stringify([peer.profileId, peer.origin, failure === "locator" ? "other" : "remote",
        peer.endpointPublicKey, peer.transportKind]), transport: locator });
    }
    calls.push("key");
    expect(id).toBe(peer.profileId);
    return key;
  });
  const remote = createRouterTransport(router => {
    router.service(ConnectionService, { getServerInfo(_, context) {
      expect(context.requestHeader.has("authorization")).toBe(false);
      calls.push("identity");
      return { server: { serverId: failure === "identity" ? "other" : "remote" } };
    } });
    router.service(DeviceSshService, {
      readDeviceSshGrant(request, context) {
        expect(context.requestHeader.get("authorization")).toBe("Bearer " + key);
        expect(request.targetDeviceId).toBe("studio");
        calls.push("grant");
        return { grant: { targetDeviceId: "studio", targetName: "Studio", authority: "fresh", controllerDeviceId: failure === "controller" ? "other" : "laptop",
          fingerprint: failure === "key" ? "" : dial.fingerprint, pendingReconciliation: failure === "pending",
          endpoint: { reachable: true, hostKeys: failure === "pin" ? [] : [pin], port: 2222, user: failure === "user" ? "other" : "fixture" } } };
      },
      issueDeviceSshTunnel(request, context) {
        expect(context.requestHeader.get("authorization")).toBe("Bearer " + key);
        expect(request).toMatchObject({ targetDeviceId: "studio", expectedAuthority: "fresh", fingerprint: dial.fingerprint,
          hostKey: pin, expectedPort: 2222 });
        calls.push("issue");
        return { ticket: "t".repeat(43) };
      },
      async *openDeviceSshTunnel(request, context) {
        expect(context.requestHeader.has("authorization")).toBe(false);
        expect(request.ticket).toBe("t".repeat(43));
        yield { event: { case: "streamToken" as const, value: "s".repeat(43) } };
        yield { event: { case: "data" as const, value: Uint8Array.of(9, 2) } };
        if (!context.signal.aborted) await new Promise(resolve => context.signal.addEventListener("abort", resolve, { once: true }));
      },
      writeDeviceSshTunnel(request, context) {
        expect(context.requestHeader.has("authorization")).toBe(false);
        expect(request).toMatchObject({ streamToken: "s".repeat(43), sequence: 1n, data: Uint8Array.of(1, 2) });
        calls.push("target");
        return { sequence: failure === "ack" ? 9n : request.sequence };
      }
    });
  });
  const local = createRouterTransport(router => router.service(DeviceSshService, {
    async *acceptDeviceSshDial(request, context) {
      expect(request.dialId).toBe(dial.dialId);
      if (request.refused) { calls.push("refused"); return; }
      expect(request.targetName).toBe("Studio");
      calls.push("accept");
      yield { ready: true };
      yield { data: Uint8Array.of(1, 2) };
      if (!context.signal.aborted) await new Promise(resolve => context.signal.addEventListener("abort", resolve, { once: true }));
    },
    writeDeviceSshDial(request) {
      expect(request).toMatchObject({ dialId: dial.dialId, sequence: 1n, data: Uint8Array.of(9, 2) });
      calls.push("local");
      return { sequence: request.sequence };
    }
  }));
  const run = () => relayDesktopSsh(dial, local, stop.signal, read, options => {
    expect(options).toMatchObject({ baseUrl: peer.origin, endpointPublicKey: peer.endpointPublicKey,
      transportKind: "iroh", endpointTransport: locator });
    return remote;
  });
  return { calls, run, stop };
}

it("reopens the same pinned client transport before releasing a credential and relays both SSH directions", async () => {
  const f = fixture();
  const done = f.run().catch(error => { if (!f.stop.signal.aborted) throw error; });
  try {
    await vi.waitFor(() => expect(f.calls).toEqual(expect.arrayContaining(["local", "target"])));
    expect(f.calls.slice(0, 6)).toEqual(["locator", "identity", "key", "grant", "issue", "accept"]);
  } finally { f.stop.abort(); await done; }
});

it.each(["locator", "identity", "controller", "key", "pending", "pin", "user"])("refuses a stale %s before accepting a cold route", async reason => {
  const f = fixture(reason);
  await expect(f.run()).rejects.toThrow();
  if (reason === "locator" || reason === "identity") expect(f.calls).not.toContain("key");
  expect(f.calls).not.toContain("issue");
  expect(f.calls).toContain("refused");
  expect(f.calls).not.toContain("accept");
});

it("retires the stream if the peer acknowledges the wrong SSH frame", async () => {
  const f = fixture("ack");
  await expect(f.run()).rejects.toThrow("unavailable");
  expect(f.calls.filter(item => item === "target")).toHaveLength(1);
});
