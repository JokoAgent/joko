import { create, isMessage } from "@bufbuild/protobuf";
import { isDeepStrictEqual } from "node:util";
import { DevicePeerCapabilityKind, DevicePeerCommandSchema, DevicePeerEffectKind, DevicePeerMachineStatusResultSchema,
  DevicePeerWakeStatus, type DevicePeerMachineStatus } from "@joko/contracts";
import { parseDarwinAvailableMemory, parseLinuxMemory, readLocalMachineStatus } from "@joko/device-peer";
import { isRemoteSshError } from "@joko/remote-ssh";
import type { ConnectionRecord, RemoteHostRecord } from "@joko/store";
import type { DevicePeerAuthority, DevicePeerOwner, DevicePeerSelectionView } from "./device-peer-owner.js";
import type { DevicePeerWake } from "./device-peer-wake.js";
import type { RemoteHostRegistry } from "./remote-host-registry.js";

const PROBE_BUDGET_MS = 6_000;
const CONCURRENT_PROBES = 8;
const SSH_STATUS_COMMAND = [
  "export LANG=C LC_ALL=C",
  "platform=$(uname -s) || exit 1",
  "printf 'os=%s\\narch=%s\\n' \"$platform\" \"$(uname -m)\"",
  "case \"$platform\" in",
  "Linux) printf 'cores=%s\\n' \"$(getconf _NPROCESSORS_ONLN)\"; cat /proc/meminfo; read -r load rest < /proc/loadavg ;;",
  "Darwin) printf 'cores=%s\\nmemTotal=%s\\n' \"$(sysctl -n hw.logicalcpu)\" \"$(sysctl -n hw.memsize)\"; vm_stat; set -- $(sysctl -n vm.loadavg); load=$2 ;;",
  "*) exit 2 ;;",
  "esac",
  "printf 'load=%s\\n' \"$load\"",
  "df -Pk \"$HOME\" | awk 'END { print \"disk=\" $2, $4 }'"
].join("\n");

export async function listMachineStatus(input: {
  readonly connection: ConnectionRecord;
  readonly targetId: string;
  readonly displayName: string;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly countLocalRunningTasks: () => number;
  readonly peers: Pick<DevicePeerOwner, "listForCapabilities" | "capture" | "captureLocalMachineStatus" | "dispatch">;
  readonly wake: Pick<DevicePeerWake, "list">;
  readonly ssh: Pick<RemoteHostRegistry, "list" | "get" | "execute" | "capabilities">;
  readonly allowSsh?: boolean;
}) {
  input.assertCurrent();
  const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(PROBE_BUDGET_MS)]);
  const devices = input.wake.list(input.connection);
  const online = new Map(input.peers.listForCapabilities(input.connection, []).map(peer => [peer.targetDeviceId, peer]));
  const hosts = input.allowSsh === false ? [] : input.ssh.list(input.targetId);
  const nativeLocal = input.peers.captureLocalMachineStatus(input.connection);
  const local = (async () => {
    const sampled = nativeLocal && await readPeerMetrics(input.peers, nativeLocal, deadline).catch(() => undefined);
    const metrics = sampled?.availability === "available" ? sampled.metrics
      : publicMetrics(await readLocalMachineStatus({ runningTasks: input.countLocalRunningTasks }, input.signal));
    return { deviceId: "local", displayName: input.displayName, kind: "local", platform: process.platform, online: true,
      availability: "available", metrics };
  })();
  const paired = devices.map(({ status, ...device }) => ({ ...device, kind: "paired", online: status === DevicePeerWakeStatus.ONLINE,
    wakeStatus: DevicePeerWakeStatus[status].toLowerCase() }));
  const peerProbes = paired.map(device => () => readPeerStatus(input, online.get(device.deviceId), device.online, deadline));
  const sshProbes = hosts.map(host => () => readSshStatus(input.ssh, host, deadline, input.assertCurrent));
  const probes = [...peerProbes, ...sshProbes];
  const results: Awaited<ReturnType<(typeof probes)[number]>>[] = new Array(probes.length);
  let next = 0;
  const read = async () => {
    for (let index = next++; index < probes.length; index = next++) results[index] = await probes[index]!();
  };
  const [self] = await Promise.all([local, ...Array.from({ length: Math.min(probes.length, CONCURRENT_PROBES) }, read)]);
  input.assertCurrent();
  const currentDevices = new Set(input.wake.list(input.connection).map(device => device.deviceId));
  const machines = paired.flatMap((device, index) => {
    if (!currentDevices.has(device.deviceId)) return [];
    const result = results[index]!;
    if (result.availability === "available") {
      try { input.peers.capture(input.connection, online.get(device.deviceId)!, ["process"]).assertCurrent(); }
      catch { return [{ ...device, availability: "unreachable" }]; }
    }
    return [{ ...device, ...result }];
  });
  const currentHosts = hosts.length === 0 ? [] : input.ssh.list(input.targetId);
  const ssh = hosts.flatMap((host, index) => {
    if (!currentHosts.some(current => sameHostAuthority(current, host))) return [];
    const sameAddressAs = currentHosts.filter(other => other.id !== host.id && other.hostname === host.hostname).map(other => other.id);
    return [{ id: host.id, kind: "ssh", displayName: host.displayName ?? host.hostname, ...results[paired.length + index],
      ...(sameAddressAs.length === 0 ? {} : { sameAddressAs }) }];
  });
  return { machines: [self, ...machines, ...ssh] };
}

async function readPeerStatus(input: {
  readonly connection: ConnectionRecord;
  readonly peers: Pick<DevicePeerOwner, "capture" | "dispatch">;
}, peer: DevicePeerSelectionView | undefined, online: boolean, signal: AbortSignal) {
  if (!online || !peer) return { availability: "offline" };
  if (!peer.supportsMachineStatus) return { availability: "update_required" };
  if (signal.aborted) return { availability: "unreachable" };
  try {
    const authority = input.peers.capture(input.connection, peer, ["process"]);
    return await readPeerMetrics(input.peers, authority, signal);
  } catch { /* The directory keeps the original row when its route drops. */ }
  return { availability: "unreachable" };
}

async function readPeerMetrics(peers: Pick<DevicePeerOwner, "dispatch">, authority: DevicePeerAuthority, signal: AbortSignal) {
  const command = create(DevicePeerCommandSchema, { capability: DevicePeerCapabilityKind.PROCESS,
    effect: DevicePeerEffectKind.READ_ONLY, action: { case: "readMachineStatus", value: {} } });
  const reply = await peers.dispatch(authority, { capability: "process", action: "readMachineStatus", effectKind: "read_only", payload: command, signal });
  const result = reply.outcome === "completed" ? reply.value as { case?: unknown; value?: unknown } | undefined : undefined;
  if (result?.case === "machineStatus" && isMessage(result.value, DevicePeerMachineStatusResultSchema)) {
    if (!result.value.permitted) return { availability: "remote_control_off" as const };
    if (result.value.status) return { availability: "available" as const, metrics: publicMetrics(result.value.status) };
  }
  return { availability: "unreachable" as const };
}

async function readSshStatus(registry: Pick<RemoteHostRegistry, "get" | "execute" | "capabilities">, host: RemoteHostRecord,
  signal: AbortSignal, assertCurrent: () => void) {
  if (!host.trust) return { availability: host.status.failure?.code === "host_key_changed" ? "host_key_changed" : "unverified" };
  if (!registry.capabilities().commandExecution) return { availability: "unreadable" };
  if (signal.aborted) return { availability: "unreachable" };
  const assertHost = () => {
    signal.throwIfAborted();
    assertCurrent();
    if (!sameHostAuthority(registry.get(host.targetId, host.id), host)) throw new Error("The SSH host changed during the status request.");
  };
  try {
    const { result } = await registry.execute(host.targetId, host.id, { command: SSH_STATUS_COMMAND, timeoutMs: PROBE_BUDGET_MS, signal }, assertHost);
    assertHost();
    const status = result.exitCode === 0 && !result.outputCapped ? parseSshMachineStatus(result.stdout) : undefined;
    return status ? { availability: "reachable", ...status } : { availability: "unreadable" };
  } catch (error) {
    const code = isRemoteSshError(error) ? error.code.toLowerCase() : undefined;
    return { availability: code === "host_key_changed" ? "host_key_changed" : "unreachable", errorCode: code };
  }
}

function sameHostAuthority(current: RemoteHostRecord, original: RemoteHostRecord): boolean {
  return current.id === original.id && current.createdAt === original.createdAt && current.hostname === original.hostname
    && current.port === original.port && current.user === original.user && current.authenticationMode === original.authenticationMode
    && current.credentialReferenceId === original.credentialReferenceId && isDeepStrictEqual(current.trust, original.trust)
    && isDeepStrictEqual(current.nodeKey, original.nodeKey) && isDeepStrictEqual(current.agentProxy, original.agentProxy);
}

export function parseSshMachineStatus(raw: string) {
  if (raw.length > 16_384) return undefined;
  const output = raw.replaceAll("\r\n", "\n");
  const platform = /^os=(Linux|Darwin)$/mu.exec(output)?.[1];
  const architecture = /^arch=([a-zA-Z0-9_]{1,32})$/mu.exec(output)?.[1];
  const logicalCores = Number(/^cores=([0-9]{1,8})$/mu.exec(output)?.[1]);
  const load = Number(/^load=([0-9]{1,8}(?:\.[0-9]{1,8})?)$/mu.exec(output)?.[1]);
  const disk = /^disk=([0-9]{1,15}) ([0-9]{1,15})$/mu.exec(output);
  const macMemory = /^memTotal=([0-9]{1,18})$/mu.exec(output)?.[1];
  const totalMemory = platform === "Darwin" ? macMemory && BigInt(macMemory) : parseLinuxMemory(output, "MemTotal");
  if (!platform || !(logicalCores > 0) || !totalMemory) return undefined;
  let available = platform === "Darwin" ? parseDarwinAvailableMemory(output) : parseLinuxMemory(output, "MemAvailable");
  if (available === undefined && platform === "Linux") {
    const free = parseLinuxMemory(output, "MemFree");
    const buffers = parseLinuxMemory(output, "Buffers");
    const cached = parseLinuxMemory(output, "Cached");
    if (free !== undefined && buffers !== undefined && cached !== undefined) available = free + buffers + cached;
  }
  return { platform, architecture, metrics: {
    logicalCores,
    loadAverage1m: Number.isFinite(load) ? load : undefined,
    totalMemoryBytes: printableBytes(totalMemory),
    availableMemoryBytes: printableBytes(available),
    totalDiskBytes: disk ? printableBytes(BigInt(disk[1]!) * 1024n) : undefined,
    availableDiskBytes: disk ? printableBytes(BigInt(disk[2]!) * 1024n) : undefined
  } };
}

function printableBytes(value: bigint | undefined): number | string | undefined {
  if (value === undefined) return undefined;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

function publicMetrics(status: DevicePeerMachineStatus) {
  const { logicalCores, cpuBusyPercent, loadAverage1m, totalMemoryBytes, availableMemoryBytes, totalDiskBytes, availableDiskBytes,
    idleSeconds, onBattery, runningTasks } = status;
  return { logicalCores, cpuBusyPercent, loadAverage1m, idleSeconds, onBattery, runningTasks,
    totalMemoryBytes: printableBytes(totalMemoryBytes), availableMemoryBytes: printableBytes(availableMemoryBytes),
    totalDiskBytes: printableBytes(totalDiskBytes), availableDiskBytes: printableBytes(availableDiskBytes) };
}
