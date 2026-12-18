import { create } from "@bufbuild/protobuf";
import { DevicePeerCommandSchema, DevicePeerEffectKind, DevicePeerMachineStatusResultSchema, DevicePeerWakeStatus } from "@joko/contracts";
import { createInProcessDevicePeerHarness, type DevicePeerRequestFrame } from "@joko/device-peer";
import { RemoteSshError } from "@joko/remote-ssh";
import { OperationalStore, type RemoteHostRecord } from "@joko/store";
import { expect, it, vi } from "vitest";
import { DevicePeerOwner, hasEffectiveDeviceControlRelation } from "./device-peer-owner.js";
import { listMachineStatus, parseSshMachineStatus } from "./machine-directory.js";

const linux = ["os=Linux", "arch=aarch64", "cores=8", "MemTotal: 1048576 kB", "MemAvailable: 524288 kB",
  "load=0.25", "disk=1048576 524288"].join("\n");

it("keeps machine status bound to authorized agents, a pinned SSH host, and the original task", async () => {
  const store = new OperationalStore(":memory:");
  const peers = new DevicePeerOwner({ store });
  const controller = store.createConnection({ id: "local", deviceId: "local-device", name: "Local", authKeyDigest: "local-digest",
    device: { defaultName: "Local", kind: "desktop" } });
  const attach = (name: string, supportsMachineStatus: boolean, handle: (frame: DevicePeerRequestFrame) => Promise<{ outcome: "completed"; value: unknown }>) => {
    const connection = store.createConnection({ id: `${name}-connection`, deviceId: name, name, authKeyDigest: `${name}-digest`,
      device: { defaultName: name, kind: "service", platform: "linux" } });
    store.setDeviceRemoteControlEnabled(connection.deviceId, true);
    const grant = (allowed: boolean) => store.setDeviceControlRelation({ controllerDeviceId: controller.deviceId,
      targetDeviceId: connection.deviceId, outboundEnabled: true, inboundAllowed: allowed });
    grant(true);
    const native = createInProcessDevicePeerHarness({ targetDeviceId: connection.deviceId, capabilities: ["process"], agent: { handle } });
    return { connection, grant, route: peers.registerRoute(connection, native.transport, { supportsMachineStatus }) };
  };
  const status = create(DevicePeerMachineStatusResultSchema, { permitted: true, status: {
    logicalCores: 6, availableMemoryBytes: 512n, totalMemoryBytes: 1024n, availableDiskBytes: 4096n, totalDiskBytes: 8192n,
    idleSeconds: 0, onBattery: false, runningTasks: 2
  } });
  const peerRead = vi.fn(async (request: DevicePeerRequestFrame) => {
    expect(request.payload).toMatchObject({ $typeName: DevicePeerCommandSchema.typeName, effect: DevicePeerEffectKind.READ_ONLY,
      action: { case: "readMachineStatus", value: {} } });
    return { outcome: "completed" as const, value: { case: "machineStatus", value: status } };
  });
  const target = attach("paired", true, peerRead);
  const old = attach("old", false, peerRead);
  attach("disabled", true, async () => ({ outcome: "completed", value: {
    case: "machineStatus", value: create(DevicePeerMachineStatusResultSchema)
  } }));
  const original = { id: "trusted", ownerId: "server", targetId: "project", hostname: "example.test", user: "user", port: 22,
    autoConnect: false, autoConnectRevision: 1n, authenticationMode: "system_agent" as const, source: "manual" as const,
    status: { state: "disconnected" as const, changedAt: 1 }, createdAt: 1, updatedAt: 1, revision: 1n } satisfies RemoteHostRecord;
  let trusted: RemoteHostRecord = { ...original, trust: { algorithm: "ssh-ed25519", fingerprint: "SHA256:fixture", pinnedAt: 1 } };
  const unsigned = { ...original, id: "unverified" };
  const ssh = {
    capabilities: () => ({ catalog: true, connectionTest: true, connectionLifecycle: true, commandExecution: true,
      processStreaming: true, fileTransfer: true, tcpForwarding: true, interactiveTerminal: true }),
    get: (_target: string, id: string) => id === trusted.id ? trusted : unsigned,
    list: () => [trusted, unsigned],
    execute: vi.fn(async (_target, id, request, assertCurrent) => {
      expect(id).toBe(trusted.id);
      expect(request.command).toContain("cat /proc/meminfo");
      assertCurrent?.();
      trusted = { ...trusted, revision: trusted.revision + 1n, status: { state: "ready", changedAt: 2 } };
      return { host: trusted, result: { stdout: linux, stderr: "", exitCode: 0, outputCapped: false } };
    })
  } satisfies Parameters<typeof listMachineStatus>[0]["ssh"];
  const snapshot = () => listMachineStatus({ connection: controller, targetId: "project", displayName: "Local", peers, ssh,
    countLocalRunningTasks: () => 3, assertCurrent: () => { store.authorizeConnection(controller.id, controller.authKeyDigest); },
    signal: new AbortController().signal,
    wake: { list: () => [target.connection.deviceId, old.connection.deviceId, "disabled"].filter(id =>
      hasEffectiveDeviceControlRelation(store, controller.deviceId, id)).map(deviceId => ({
      deviceId, displayName: deviceId, platform: "linux", status: DevicePeerWakeStatus.ONLINE
    })) }
  });
  try {
    const first = await snapshot();
    expect(first.machines).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: "local", metrics: expect.objectContaining({ runningTasks: 3 }) }),
      expect.objectContaining({ deviceId: "paired", availability: "available", metrics: expect.objectContaining({ idleSeconds: 0, onBattery: false, runningTasks: 2 }) }),
      expect.objectContaining({ deviceId: "old", availability: "update_required" }),
      expect.objectContaining({ deviceId: "disabled", availability: "remote_control_off" }),
      expect.objectContaining({ id: "unverified", availability: "unverified", sameAddressAs: ["trusted"] }),
      expect.objectContaining({ id: "trusted", availability: "reachable", sameAddressAs: ["unverified"], metrics: expect.objectContaining({ loadAverage1m: 0.25 }) })
    ]));
    expect(peerRead).toHaveBeenCalledOnce();
    expect(ssh.execute).toHaveBeenCalledOnce();

    ssh.execute.mockImplementationOnce(async () => {
      target.grant(false);
      throw new RemoteSshError("HOST_KEY_CHANGED", "The key changed.", false);
    });
    const second = await snapshot();
    expect(second.machines).not.toContainEqual(expect.objectContaining({ deviceId: "paired" }));
    expect(second.machines).toContainEqual(expect.objectContaining({ id: "trusted", availability: "host_key_changed" }));
  } finally { peers.shutdown(); store.close(); }
});

it("reads native Linux and Darwin memory and preserves zero available disk", () => {
  expect(parseSshMachineStatus(linux)).toMatchObject({ platform: "Linux", architecture: "aarch64", metrics: {
    logicalCores: 8, loadAverage1m: 0.25, totalMemoryBytes: 1073741824, availableMemoryBytes: 536870912
  } });
  const mac = ["os=Darwin", "cores=10", "memTotal=68719476736", "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free: 8.", "Pages inactive: 10.", "Pages speculative: 6.", "disk=1234 0"].join("\n");
  expect(parseSshMachineStatus(mac)).toMatchObject({ platform: "Darwin", metrics: { availableMemoryBytes: 393216, availableDiskBytes: 0 } });
  expect(parseSshMachineStatus("os=Windows\ncores=22")).toBeUndefined();
});
