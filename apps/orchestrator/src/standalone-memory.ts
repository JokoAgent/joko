import { BackendMemoryKind, CapabilitySupport, type MemorySettings } from "@joko/contracts";
import { standaloneUsesOneMemoryOwner } from "./standalone-catalog.js";
import type { StandaloneTaskConnection } from "./standalone-task-connection.js";

export interface StandaloneMemory { makerMemory: boolean; nativeMemory: boolean }

export function standaloneMemorySelection(makerMemory: boolean | undefined, nativeMemory: boolean | undefined, backendId: string): StandaloneMemory | undefined {
  if (makerMemory === undefined && nativeMemory === undefined) return undefined;
  if (makerMemory === undefined || nativeMemory === undefined) throw new Error("Declare makerMemory and nativeMemory together in the deployment profile.");
  if (makerMemory && nativeMemory && standaloneUsesOneMemoryOwner(backendId)) throw new Error("Maker Memory and Backend-native memory are mutually exclusive on Codex and Claude Code.");
  return { makerMemory, nativeMemory };
}

export async function saveStandaloneMemory(input: StandaloneMemory, backendId: string, connection: StandaloneTaskConnection) {
  // The native Codex and Claude controls belong to the Backend only while Maker Memory is off.
  const patch = backendId !== "pi" && input.makerMemory ? { makerEnabled: true }
    : { makerEnabled: input.makerMemory, backendId, backendEnabled: input.nativeMemory };
  const result = await connection.submit({ payload: { case: "updateMemorySettings", value: { patch } } });
  const confirmed = result?.case === "acknowledgement" ? result.value.accepted
    : result?.case === "settings" && result.value.memory?.makerEnabled === input.makerMemory;
  if (!confirmed) {
    throw new Error("The private standalone service did not confirm the requested memory settings.");
  }
}

export function standaloneMemoryReceipt(input: StandaloneMemory, backendId: string, settings: MemorySettings | undefined) {
  const backend = settings?.backends.find(item => item.backendId === backendId);
  const digest = backendId === "pi";
  const expectedKind = digest ? BackendMemoryKind.COMPACTION_DIGEST : BackendMemoryKind.NATIVE_AUTO_MEMORY;
  if (!settings || settings.makerEnabled !== input.makerMemory || settings.makerSupport !== CapabilitySupport.SUPPORTED
    || !backend || backend.kind !== expectedKind || backend.support !== CapabilitySupport.SUPPORTED || backend.reason) {
    throw new Error("The selected Backend did not confirm the standalone memory policy.");
  }
  const effective = (digest ? settings.makerEnabled : !settings.makerEnabled) && backend.enabled;
  const expected = (digest ? input.makerMemory : !input.makerMemory) && input.nativeMemory;
  if (effective !== expected || (digest || !input.makerMemory) && backend.enabled !== input.nativeMemory) {
    throw new Error("The selected Backend memory setting differs from the deployment profile.");
  }
  return { status: "configured", makerEnabled: settings.makerEnabled, requestedBackendMemory: input.nativeMemory,
    backendKind: digest ? "compaction-digest" : "native-auto-memory", effectiveBackendMemory: effective } as const;
}
