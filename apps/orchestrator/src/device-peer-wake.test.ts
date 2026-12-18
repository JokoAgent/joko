import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInProcessDevicePeerHarness, encodeWakeNetworkPacket, type WakeNetworkRoute } from "@joko/device-peer";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import { DevicePeerService, DevicePeerWakeStatus as Status } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { CredentialVault } from "./credential-vault.js";
import { ConnectionManager, digestAuthKey } from "./connection-manager.js";
import { createDevicePeerConnectService } from "./device-peer-connect-service.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { DevicePeerWake } from "./device-peer-wake.js";

it("keeps the native profile private and wakes an authorized offline computer once on the same subnet", async () => {
  const store = new OperationalStore(":memory:");
  const owner = new DevicePeerOwner({ store });
  const vault = await CredentialVault.open(join(await mkdtemp(join(tmpdir(), "joko-wake-test-")), "vault.key"));
  const controller = store.createConnection({ id: "phone", deviceId: "phone-device", name: "Phone", authKeyDigest: digestAuthKey("phone-test"),
    device: { defaultName: "Phone", kind: "mobile" } });
  const target = store.createConnection({ id: "target", deviceId: "native-desktop", name: "Paired computer", authKeyDigest: "desktop-test",
    device: { defaultName: "Paired computer", kind: "desktop", platform: "windows" } });
  store.setDeviceRemoteControlEnabled(target.deviceId, true);
  const relation = (inboundAllowed: boolean) => store.setDeviceControlRelation({ controllerDeviceId: controller.deviceId,
    targetDeviceId: target.deviceId, outboundEnabled: true, inboundAllowed });
  relation(true);
  const targetNetwork = { address: "192.168.53.219", prefixLength: 25, mac: "02:11:22:33:44:55" };
  let relayNetwork = { address: "192.168.53.27", prefixLength: 25, mac: "02:11:22:33:44:66" };
  const send = vi.fn(async (route: WakeNetworkRoute, beforeSend: () => void) => {
    beforeSend();
    const packet = encodeWakeNetworkPacket(route.targetMac);
    expect(packet).toHaveLength(102);
    expect(packet.toString("hex")).toBe("ff".repeat(6) + "021122334455".repeat(16));
  });
  const makeWake = (now: number) => new DevicePeerWake({ store, owner, vault, interfaces: () => [relayNetwork], send, now: () => now });
  const wake = makeWake(50_000), signal = new AbortController().signal;
  const connections = new ConnectionManager(store);
  const client = createClient(DevicePeerService, createRouterTransport(router =>
    router.service(DevicePeerService, createDevicePeerConnectService({ owner, store, connections, wake }))));
  const original = { targetDeviceId: target.deviceId, requestId: "original" };
  const phone = { headers: { authorization: "Bearer phone-test" } };
  try {
    const native = createInProcessDevicePeerHarness({ targetDeviceId: target.deviceId, capabilities: ["files"],
      agent: { handle: async () => ({ outcome: "completed", value: undefined }) } });
    const route = owner.registerRoute(target, native.transport);
    wake.report(target, [targetNetwork]);
    const listed = wake.list(controller);
    expect(listed).toEqual([{ deviceId: target.deviceId, displayName: "Paired computer", platform: "windows", status: Status.ONLINE }]);
    expect(JSON.stringify(store.listSettings(), (_, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain(targetNetwork.mac);
    expect((await wake.wake(controller, target.deviceId, "while-online", signal)).status).toBe(Status.ONLINE);
    owner.retireRoute(route, "connection_closed");
    expect(wake.list(controller)[0]?.status).toBe(Status.NO_SAME_NETWORK_RELAY);
    expect((await wake.wake(controller, target.deviceId, "wrong-subnet", signal)).status).toBe(Status.NO_SAME_NETWORK_RELAY);
    expect(send).not.toHaveBeenCalled();

    relayNetwork = { ...relayNetwork, address: "192.168.53.180" };
    expect(wake.list(controller)[0]?.status).toBe(Status.READY);
    expect((await client.readDevicePeerWake(original, phone)).receipt).toBeUndefined();
    expect(store.findOperation("wake-device-peer:original")).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    const receipt = await wake.wake(controller, target.deviceId, "original", signal);
    expect(receipt).toMatchObject({ status: Status.SENT, packetsSent: 1 });
    await expect(client.readDevicePeerWake(original, phone)).resolves.toMatchObject({ receipt });
    expect(makeWake(52_000).read(controller, target.deviceId, "original")).toEqual(receipt);
    const other = store.createConnection({ id: "other-phone", deviceId: "second-device", name: "Second",
      authKeyDigest: digestAuthKey("other-test"), device: { defaultName: "Second", kind: "mobile" } });
    store.setDeviceControlRelation({ controllerDeviceId: other.deviceId, targetDeviceId: target.deviceId,
      outboundEnabled: true, inboundAllowed: true });
    await expect(client.readDevicePeerWake(original, { headers: { authorization: "Bearer other-test" } }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(send.mock.calls[0]?.[0]).toEqual({ localAddress: relayNetwork.address, broadcastAddress: "192.168.53.255", targetMac: targetNetwork.mac });
    await expect(makeWake(52_000).wake(controller, target.deviceId, "original", signal)).resolves.toEqual(receipt);
    await expect(wake.wake(controller, target.deviceId, "repeat", signal)).resolves.toMatchObject({ status: Status.RATE_LIMITED });
    expect(send).toHaveBeenCalledTimes(1);

    const relay = store.createConnection({ id: "relay", deviceId: "relay-device", name: "LAN relay", authKeyDigest: "relay-test",
      device: { defaultName: "LAN relay", kind: "service", platform: "linux" } });
    store.setDeviceRemoteControlEnabled(relay.deviceId, true);
    store.setDeviceControlRelation({ controllerDeviceId: controller.deviceId, targetDeviceId: relay.deviceId,
      outboundEnabled: true, inboundAllowed: true });
    await expect(client.readDevicePeerWake({ ...original, targetDeviceId: relay.deviceId }, phone))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    const relayRequests = vi.fn(async () => ({ outcome: "completed" as const, value: { case: "wakePeerNetwork", value: { packetsSent: 1 } } }));
    const relayHarness = createInProcessDevicePeerHarness({ targetDeviceId: relay.deviceId, capabilities: ["process"], agent: { handle: relayRequests } });
    const relayRoute = owner.registerRoute(relay, relayHarness.transport);
    wake.report(relay, [{ ...relayNetwork, mac: "02:11:22:33:44:77" }]);
    relayNetwork = { ...relayNetwork, address: "192.168.53.27" };
    const relayWake = makeWake(90_000);
    await expect(relayWake.wake(controller, target.deviceId, "via-relay", signal)).resolves.toMatchObject({ status: Status.SENT, packetsSent: 1 });
    expect(relayRequests).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(1);
    owner.retireRoute(relayRoute, "connection_closed");
    expect(wake.list(controller).find(device => device.deviceId === target.deviceId)?.status).toBe(Status.NO_SAME_NETWORK_RELAY);

    relayNetwork = { ...relayNetwork, address: "192.168.53.180" };
    send.mockImplementationOnce(async (_route, beforeSend) => {
      relation(false);
      beforeSend();
      throw new Error("An unauthorized wake must never reach the socket.");
    });
    await expect(makeWake(130_000).wake(controller, target.deviceId, "revoked-in-flight", signal)).rejects.toBeDefined();
    await expect(client.readDevicePeerWake(original, phone)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(wake.list(controller).some(device => device.deviceId === target.deviceId)).toBe(false);
    await expect(wake.wake(controller, target.deviceId, "revoked", signal)).rejects.toBeDefined();
  } finally { owner.shutdown(); store.close(); }
});
