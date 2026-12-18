import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, totalmem } from "node:os";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { create } from "@bufbuild/protobuf";
import { DevicePeerMachineStatusSchema, type DevicePeerMachineStatus } from "@joko/contracts";

const run = promisify(execFile);

export interface MachineActivity {
  readonly idleSeconds?: () => number;
  readonly onBattery?: () => boolean;
  readonly runningTasks?: (signal: AbortSignal) => number | Promise<number>;
}

export async function readLocalMachineStatus(activity: MachineActivity, signal: AbortSignal): Promise<DevicePeerMachineStatus> {
  signal.throwIfAborted();
  const [cpu, memory, disk, idleSeconds, onBattery, runningTasks] = await Promise.all([
    sampleCpu(signal),
    attempt(() => availableMemory(signal)),
    attempt(() => statfs(homedir(), { bigint: true })),
    attempt(activity.idleSeconds),
    attempt(activity.onBattery),
    attempt(activity.runningTasks === undefined ? undefined : () => activity.runningTasks!(signal))
  ]);
  signal.throwIfAborted();
  return create(DevicePeerMachineStatusSchema, {
    ...cpu,
    loadAverage1m: process.platform === "win32" ? undefined : loadavg()[0],
    totalMemoryBytes: BigInt(totalmem()),
    availableMemoryBytes: memory,
    totalDiskBytes: disk === undefined ? undefined : disk.blocks * disk.bsize,
    availableDiskBytes: disk === undefined ? undefined : disk.bavail * disk.bsize,
    idleSeconds: unsignedCount(idleSeconds),
    onBattery,
    runningTasks: unsignedCount(runningTasks)
  });
}

function cpuTimes() {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, logicalCores: cores.length };
}

async function sampleCpu(signal: AbortSignal) {
  const before = cpuTimes();
  await setTimeout(200, undefined, { signal });
  const after = cpuTimes();
  const elapsed = after.total - before.total;
  const idle = after.idle - before.idle;
  const valid = before.logicalCores === after.logicalCores && elapsed > 0 && idle >= 0 && idle <= elapsed;
  return { logicalCores: after.logicalCores, cpuBusyPercent: valid ? Math.round((1 - idle / elapsed) * 100) : undefined };
}

async function availableMemory(signal: AbortSignal): Promise<bigint | undefined> {
  if (process.platform === "darwin") {
    const { stdout } = await run("/usr/bin/vm_stat", [], { signal, timeout: 2_000, maxBuffer: 8_192 });
    return parseDarwinAvailableMemory(stdout);
  }
  if (process.platform === "linux") {
    const meminfo = await readFile("/proc/meminfo", { encoding: "utf8", signal });
    return parseLinuxMemory(meminfo, "MemAvailable") ?? BigInt(freemem());
  }
  return BigInt(freemem());
}

export function parseDarwinAvailableMemory(output: string): bigint | undefined {
  const pageSize = /page size of ([0-9]{1,10}) bytes/u.exec(output)?.[1];
  const free = /^Pages free:\s+([0-9]{1,18})\.$/mu.exec(output)?.[1];
  const inactive = /^Pages inactive:\s+([0-9]{1,18})\.$/mu.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+([0-9]{1,18})\.$/mu.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return undefined;
  return (BigInt(free) + BigInt(inactive) + BigInt(speculative)) * BigInt(pageSize);
}

export function parseLinuxMemory(output: string, field: "MemTotal" | "MemAvailable" | "MemFree" | "Buffers" | "Cached"): bigint | undefined {
  const kib = new RegExp(`^${field}:[ \\t]+([0-9]{1,15}) kB$`, "mu").exec(output)?.[1];
  return kib === undefined ? undefined : BigInt(kib) * 1024n;
}

function unsignedCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff ? value : undefined;
}

async function attempt<T>(read: (() => T | Promise<T>) | undefined): Promise<T | undefined> {
  try { return await read?.(); } catch { return undefined; }
}
