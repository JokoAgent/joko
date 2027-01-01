import type { ConnectionProfile, ScheduleDeletionResultView } from "./model.js";
import { Code, ConnectError } from "@connectrpc/connect";
import { randomUuid } from "./web-crypto.js";

export type TaskDeletionIntent = { readonly kind: "session"; readonly id: string; readonly deleteNative: boolean }
  | { readonly kind: "schedule"; readonly id: string };
export type PendingTaskDeletion = TaskDeletionIntent & { readonly operationId: string };
export type TaskDeletionReceipt = { readonly state: "pending" | "missing" }
  | { readonly state: "failed"; readonly message: string; readonly stateMayHaveChanged: boolean }
  | { readonly state: "succeeded"; readonly schedule?: ScheduleDeletionResultView };

export function savedTaskDeletion(value: unknown): PendingTaskDeletion {
  const record = value as Partial<PendingTaskDeletion> | null;
  if (!record || typeof record !== "object" || typeof record.id !== "string" || !record.id || record.id.trim() !== record.id || record.id.length > 512 || /[\u0000-\u001f\u007f]/u.test(record.id)
    || typeof record.operationId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(record.operationId)) {
    throw new Error("The original task deletion identity is invalid.");
  }
  if (record.kind === "session" && typeof record.deleteNative === "boolean" && Object.keys(record).length === 4) {
    return { kind: "session", id: record.id, deleteNative: record.deleteNative, operationId: record.operationId };
  }
  if (record.kind === "schedule" && Object.keys(record).length === 3) return { kind: "schedule", id: record.id, operationId: record.operationId };
  throw new Error("The original task deletion intent is invalid.");
}

export function confirmedScheduleDraftDeletions(result: ScheduleDeletionResultView, scheduleId: string): readonly string[] {
  if (result.scheduleId !== scheduleId || result.disposition !== "delete") throw new Error("The original Schedule deletion has not been confirmed.");
  const generated = new Set(result.generatedSessionIds), failed = new Set(result.failures.map(item => item.sessionId));
  return result.completedSessionIds.filter(id => generated.has(id) && !failed.has(id));
}

interface DeletionStore {
  listTaskDeletions(profile: ConnectionProfile): Promise<readonly PendingTaskDeletion[]>;
  claimTaskDeletion(profile: ConnectionProfile, record: PendingTaskDeletion): Promise<PendingTaskDeletion>;
  finishTaskDeletion(profile: ConnectionProfile, record: PendingTaskDeletion, deletedIds: readonly string[]): Promise<void>;
}

interface DeletionGateway {
  deleteSession(id: string, deleteNative: boolean, operationId: string): Promise<void>;
  deleteSchedule(id: string, disposition: "delete", operationId: string): Promise<ScheduleDeletionResultView>;
  read(record: PendingTaskDeletion, signal?: AbortSignal): Promise<TaskDeletionReceipt>;
}

class UnconfirmedTaskDeletion extends Error {}

export async function deleteSelectedTasks<T>(
  sessions: readonly T[], current: () => boolean, remove: (session: T) => Promise<unknown>
) {
  const completed: T[] = [], unconfirmed: T[] = [];
  const failures: { session: T; reason: unknown }[] = [];
  for (const session of sessions) {
    if (!current()) return;
    try { await remove(session); completed.push(session); }
    catch (reason) {
      if (reason instanceof UnconfirmedTaskDeletion) unconfirmed.push(session);
      else failures.push({ session, reason });
    }
  }
  if (current()) return { completed, unconfirmed, failures };
}

/** Repeated clicks and reopened windows can read only the deletion already claimed by this paired connection. */
export function bindTaskDeletions(profile: ConnectionProfile, store: DeletionStore, gateway: DeletionGateway, current: () => void) {
  const pending = new EventTarget();
  const unconfirmed = (cause?: unknown): never => {
    pending.dispatchEvent(new Event("pending"));
    throw new UnconfirmedTaskDeletion(cause instanceof Error ? cause.message
      : "Check the original task deletion after the node confirms its result.", { cause });
  };
  const settle = async (record: PendingTaskDeletion, receipt: TaskDeletionReceipt) => {
    current();
    if (receipt.state === "failed" && !receipt.stateMayHaveChanged) await store.finishTaskDeletion(profile, record, []);
    if (receipt.state !== "succeeded") return;
    if (record.kind === "session" && receipt.schedule || record.kind === "schedule" && !receipt.schedule) throw new Error("The original task deletion receipt is invalid.");
    const ids = receipt.schedule ? confirmedScheduleDraftDeletions(receipt.schedule, record.id) : [record.id];
    await store.finishTaskDeletion(profile, record, ids);
  };
  return {
    pending,
    async remove(intent: TaskDeletionIntent, validate?: () => void): Promise<ScheduleDeletionResultView | undefined> {
      current();
      const request = savedTaskDeletion({ ...intent, operationId: randomUuid() });
      const record = await store.claimTaskDeletion(profile, request);
      let dispatched = false, receipt: TaskDeletionReceipt;
      try {
        current();
        if (record.operationId !== request.operationId) {
          if (record.kind === "session" && intent.kind === "session" && record.deleteNative !== intent.deleteNative) {
            throw new Error("Check the original task deletion before changing native cleanup.");
          }
          receipt = await gateway.read(record).catch(unconfirmed);
        } else {
          validate?.();
          dispatched = true;
          if (record.kind === "session") {
            await gateway.deleteSession(record.id, record.deleteNative, record.operationId);
            receipt = { state: "succeeded" };
          } else {
            receipt = { state: "succeeded", schedule: await gateway.deleteSchedule(record.id, "delete", record.operationId) };
          }
        }
      } catch (error) {
        if (record.operationId === request.operationId && !dispatched) await store.finishTaskDeletion(profile, record, []);
        if (!dispatched) throw error;
        const observed = await gateway.read(record).catch(() => undefined);
        if (observed?.state === "missing" && error instanceof ConnectError &&
          [Code.InvalidArgument, Code.PermissionDenied, Code.Unauthenticated, Code.FailedPrecondition].includes(error.code)) {
          current(); await store.finishTaskDeletion(profile, record, []); throw error;
        }
        if (!observed || observed.state === "pending" || observed.state === "missing") return unconfirmed(error);
        receipt = observed;
      }
      await settle(record, receipt);
      if (receipt.state === "failed") {
        if (receipt.stateMayHaveChanged) return unconfirmed(new Error(receipt.message));
        throw new Error(receipt.message);
      }
      if (receipt.state !== "succeeded") return unconfirmed();
      return receipt.schedule;
    },
    async recover(signal: AbortSignal): Promise<boolean> {
      current();
      const records = await store.listTaskDeletions(profile);
      let awaitingResult = false;
      for (const record of records) {
        current(); signal.throwIfAborted();
        try {
          const receipt = await gateway.read(record, signal);
          signal.throwIfAborted(); await settle(record, receipt);
          if (receipt.state === "pending" || receipt.state === "missing" || receipt.state === "failed" && receipt.stateMayHaveChanged) awaitingResult = true;
        } catch { signal.throwIfAborted(); awaitingResult = true; }
      }
      return awaitingResult;
    }
  };
}

/** A live pairing resumes only its own receipts, never the destructive request. */
export function watchTaskDeletions(pendingDeletions: ReturnType<typeof bindTaskDeletions>) {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, requested = false, delay = 2000;
  const recover = async () => {
    if (abort.signal.aborted) return;
    if (running) { requested = true; return; }
    clearTimeout(timer);
    running = true;
    const pending = await pendingDeletions.recover(abort.signal).catch(() => false);
    running = false;
    if (requested) { requested = false; void recover(); return; }
    if (pending && !abort.signal.aborted) {
      timer = setTimeout(() => void recover(), delay);
      delay = Math.min(delay * 2, 60_000);
    } else delay = 2000;
  };
  const wake = () => { delay = 2000; void recover(); };
  void recover();
  pendingDeletions.pending.addEventListener("pending", wake);
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);
  return () => { abort.abort(); clearTimeout(timer); pendingDeletions.pending.removeEventListener("pending", wake);
    window.removeEventListener("focus", wake); window.removeEventListener("online", wake); };
}
