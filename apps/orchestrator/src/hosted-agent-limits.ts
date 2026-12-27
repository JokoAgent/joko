import { randomUUID } from "node:crypto";

export interface HostedAgentLimits {
  readonly perDevice: number;
  readonly total: number;
  readonly ownerPerDevice?: number | undefined;
  readonly ownerTotal?: number | undefined;
}
export const DEFAULT_HOSTED_AGENT_LIMITS: HostedAgentLimits = Object.freeze({ perDevice: 16, total: 64 });
export interface HostedAgentSlot {
  readonly id: string;
  /** Called by the actual native-process owner only after it confirms closure. */
  release(): void;
}
export class HostedAgentLimitError extends Error {
  constructor(readonly scope: "device" | "total") { super("The computer has reached its hosted Agent session limit."); }
}
function validLimit(value: number): boolean { return Number.isSafeInteger(value) && value >= 1 && value <= 1000; }

export function validateHostedAgentLimits(value: HostedAgentLimits): HostedAgentLimits {
  const { perDevice, total, ownerPerDevice, ownerTotal } = value;
  if (!validLimit(perDevice) || !validLimit(total) || perDevice > total
    || ownerTotal !== undefined && !validLimit(ownerTotal)
    || ownerPerDevice !== undefined && (!validLimit(ownerPerDevice) || ownerPerDevice > (ownerTotal ?? total))) {
    throw new Error("Hosted Agent limits must be integers from 1 to 1000 with the device limit no greater than the total.");
  }
  return { perDevice, total, ...(ownerPerDevice !== undefined ? { ownerPerDevice } : {}), ...(ownerTotal !== undefined ? { ownerTotal } : {}) };
}

type Trust = "owner" | "guest";

/** Keep the original trust even in shared mode. A policy change regroups live
 * sessions for the next admission without interrupting or reassigning them. */
export class HostedAgentSessionSlots {
  readonly #readLimits: () => HostedAgentLimits;
  readonly #slots = new Map<string, { deviceId: string; trust: Trust }>();
  constructor(readLimits: () => HostedAgentLimits = () => DEFAULT_HOSTED_AGENT_LIMITS) { this.#readLimits = readLimits; }
  reserve(sourceDeviceId: string, trust: Trust = "owner"): HostedAgentSlot {
    if (!sourceDeviceId || sourceDeviceId.length > 1024 || /[\0\r\n]/u.test(sourceDeviceId)) throw new Error("Hosted Agent source device is invalid.");
    const limits = validateHostedAgentLimits(this.#readLimits());
    const separate = limits.ownerPerDevice !== undefined || limits.ownerTotal !== undefined;
    const usage = this.#count(sourceDeviceId, separate ? trust : undefined);
    const perDevice = trust === "owner" ? limits.ownerPerDevice ?? limits.perDevice : limits.perDevice;
    const total = trust === "owner" ? limits.ownerTotal ?? limits.total : limits.total;
    if (usage.device >= perDevice) throw new HostedAgentLimitError("device");
    if (usage.total >= total) throw new HostedAgentLimitError("total");
    const id = randomUUID();
    this.#slots.set(id, { deviceId: sourceDeviceId, trust });
    return { id, release: () => { this.#slots.delete(id); } };
  }
  #count(sourceDeviceId: string, trust?: Trust) {
    let device = 0, total = 0;
    for (const slot of this.#slots.values()) {
      if (trust !== undefined && trust !== slot.trust) continue;
      if (slot.deviceId === sourceDeviceId) device++;
      total++;
    }
    return { device, total };
  }
  get ownerTotal(): number { return this.#count("", "owner").total; }
  usage(sourceDeviceId: string): { readonly device: number; readonly total: number; readonly limits: HostedAgentLimits } {
    return { ...this.#count(sourceDeviceId), limits: validateHostedAgentLimits(this.#readLimits()) };
  }
  summary(): { readonly total: number; readonly devices: number; readonly maximumDevice: number } {
    const devices = new Map<string, number>();
    for (const { deviceId } of this.#slots.values()) devices.set(deviceId, (devices.get(deviceId) ?? 0) + 1);
    return { total: this.#slots.size, devices: devices.size, maximumDevice: Math.max(0, ...devices.values()) };
  }
}
