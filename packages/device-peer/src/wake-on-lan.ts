import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

export interface WakeNetworkInterface {
  readonly address: string;
  readonly prefixLength: number;
  readonly mac: string;
}

export interface WakeNetworkRoute {
  readonly localAddress: string;
  readonly broadcastAddress: string;
  readonly targetMac: string;
}

const MAXIMUM_WAKE_INTERFACES = 16;
const WAKE_PORT = 9;

function parseIpv4(input: string): number | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(input)) return;
  const octets = input.split(".").map(Number);
  if (octets.some(octet => octet > 255) || octets.join(".") !== input) return;
  return octets.reduce((value, octet) => value * 256 + octet, 0);
}

function formatIpv4(ip: number): string {
  return [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join(".");
}

function networkMask(prefixLength: number): number {
  return (0xffffffff << (32 - prefixLength)) >>> 0;
}

export function normalizeWakeNetworkInterfaces(entries: readonly WakeNetworkInterface[]): WakeNetworkInterface[] {
  const result = new Map<string, WakeNetworkInterface>();
  for (const entry of entries.slice(0, MAXIMUM_WAKE_INTERFACES)) {
    const ip = parseIpv4(entry.address);
    const mac = entry.mac.toLowerCase();
    if (ip === undefined || ip >>> 24 === 0 || ip >>> 24 === 127 || ip >>> 24 >= 224
      || !Number.isInteger(entry.prefixLength) || entry.prefixLength < 8 || entry.prefixLength > 30
      || !/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/u.test(mac) || mac === "00:00:00:00:00:00"
      || (Number.parseInt(mac.slice(0, 2), 16) & 1) !== 0) continue;
    const hostMask = ~networkMask(entry.prefixLength) >>> 0;
    if ((ip & hostMask) === 0 || (ip & hostMask) === hostMask) continue;
    result.set(`${entry.address}/${entry.prefixLength}/${mac}`, { address: entry.address, prefixLength: entry.prefixLength, mac });
  }
  return [...result.values()];
}

export function readWakeNetworkInterfaces(): WakeNetworkInterface[] {
  return normalizeWakeNetworkInterfaces(Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).flatMap(entry => {
    if (entry.internal || entry.family !== "IPv4" || entry.cidr === null) return [];
    return [{ address: entry.address, prefixLength: Number(entry.cidr.split("/")[1]), mac: entry.mac }];
  })));
}

export function selectWakeNetworkRoutes(local: readonly WakeNetworkInterface[], target: readonly WakeNetworkInterface[]): WakeNetworkRoute[] {
  const routes = new Map<string, WakeNetworkRoute>();
  const targets = normalizeWakeNetworkInterfaces(target);
  for (const source of normalizeWakeNetworkInterfaces(local)) {
    const sourceIp = parseIpv4(source.address)!;
    const mask = networkMask(source.prefixLength);
    const subnet = (sourceIp & mask) >>> 0;
    const broadcastAddress = formatIpv4((subnet | ~mask) >>> 0);
    for (const destination of targets) {
      if (destination.prefixLength !== source.prefixLength || destination.address === source.address
        || destination.mac === source.mac || ((parseIpv4(destination.address)! & mask) >>> 0) !== subnet) continue;
      const key = `${broadcastAddress}/${destination.mac}`;
      if (!routes.has(key)) routes.set(key, { localAddress: source.address, broadcastAddress, targetMac: destination.mac });
    }
  }
  return [...routes.values()].slice(0, MAXIMUM_WAKE_INTERFACES);
}

/** Sends the conventional 102-byte wake frame through the selected local interface. */
export async function sendWakeNetworkPacket(route: WakeNetworkRoute, assertCurrent: () => void, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const socket = createSocket("udp4");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(deadline.reason);
      deadline.addEventListener("abort", abort, { once: true });
      socket.on("error", reject);
      socket.once("close", () => deadline.removeEventListener("abort", abort));
      socket.bind(0, route.localAddress, () => {
        try {
          deadline.throwIfAborted();
          assertCurrent();
          socket.setBroadcast(true);
          const frame = encodeWakeNetworkPacket(route.targetMac);
          socket.send(frame, WAKE_PORT, route.broadcastAddress, error => { if (error) reject(error); else resolve(); });
        } catch (error) { reject(error); }
      });
    });
  } finally { try { socket.close(); } catch { /* The socket never bound. */ } }
}

export function encodeWakeNetworkPacket(address: string): Buffer {
  if (!/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/iu.test(address)) throw new TypeError("Invalid wake target MAC address.");
  const mac = Buffer.from(address.replaceAll(":", ""), "hex");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => mac)]);
}
