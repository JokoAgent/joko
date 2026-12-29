import type { OperationalStore } from "@joko/store";
import type { PairedWorkerSourceLabels } from "@joko/contracts";
import type { IncomingPairedWorker } from "./paired-worker-execution.js";

export const incomingScope = "paired-worker-executions-v1";
export const sessionBindingKey = "paired-worker-execution-v1";
export const WORKER_QUESTION_DENIAL = "Worker policy prevents asking the user directly or managing user questions. "
  + "Use send_to_lead to relay the question and wait for the Lead to reply via send_to_worker. "
  + "This policy supplies no user answer or permission.";
export type WorkerSourceLabels = Pick<PairedWorkerSourceLabels, "deviceName" | "leadTitle">;

export function readIndexedWorker(store: OperationalStore, sessionId: string): IncomingPairedWorker | undefined {
  const index = store.findSetting<string>("service", sessionId, sessionBindingKey);
  if (index) return store.getSetting<IncomingPairedWorker>("service", incomingScope, index.value).value;
}

export function sessionPairedWorkerOrigin(store: OperationalStore, sessionId: string) {
  const binding = readIndexedWorker(store, sessionId);
  if (!binding || binding.sessionId !== sessionId || binding.openingRejected || binding.state === "opening") return undefined;
  return { source: binding.source, released: binding.state === "released" || binding.state === "archived" };
}

/**
 * Authoritative service-owned collaboration Worker identity (local or paired).
 * Active Worker sessions stay inside their Lead's Worker tree; archived Worker
 * sessions are read-only history and cannot be unarchived via ordinary task controls.
 */
export function isCollaborationWorkerSession(store: OperationalStore, sessionId: string): boolean {
  let hasIncomingPairedWorker = false;
  try {
    hasIncomingPairedWorker = readIndexedWorker(store, sessionId) !== undefined;
  } catch {
    hasIncomingPairedWorker = true;
  }
  return hasIncomingPairedWorker
    || store.findCollaborationWorkerBySession?.(sessionId) !== undefined
    || store.sessionCreationServiceKind(sessionId) === "collaboration";
}
