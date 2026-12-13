import { CollaborationSessionRole, type ListCollaborationGoalsResponse, type WorkerDispatchReceipt } from "./gen/joko/v1/collaboration_pb.js";

export type WorkerDispatchReader = (runIds: readonly string[], signal: AbortSignal) => Promise<readonly WorkerDispatchReceipt[]>;
export type WorkerDispatchTarget = { readonly sessionId: string } | { readonly deviceName: string; readonly role: string; readonly reachable: boolean };
export interface WorkerDispatchApi {
  readonly ownerKey: string;
  readonly dispatches: WorkerDispatchReader;
  readonly resolveDispatch: (receipt: WorkerDispatchReceipt, signal: AbortSignal) => Promise<WorkerDispatchTarget>;
}

export async function loadWorkerDispatches(sessionId: string, generation: bigint, runIds: readonly string[], signal: AbortSignal,
  read: (query: { sessionId: string; expectedLeadGeneration: bigint; dispatchRunIds: string[] }) => Promise<ListCollaborationGoalsResponse>) {
  const result: WorkerDispatchReceipt[] = [];
  const ids = [...new Set(runIds.filter(Boolean))], seen = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 100) {
    signal.throwIfAborted();
    const dispatchRunIds = ids.slice(offset, offset + 100);
    const response = await read({ sessionId, expectedLeadGeneration: generation, dispatchRunIds });
    signal.throwIfAborted();
    const goals = new Set(response.access.flatMap(({ goal, role, workerId }) =>
      role === CollaborationSessionRole.LEAD && !workerId && goal?.leadSessionId === sessionId
        && goal.sessionGeneration === generation ? [goal.goalId] : []));
    for (const row of response.dispatchReceipts) {
      const key = JSON.stringify([row.runId, row.workerId]);
      if (!goals.has(row.goalId) || !dispatchRunIds.includes(row.runId) || row.leadGeneration !== generation
        || row.leadSessionId !== sessionId || !row.attemptId || !row.workerId || !row.workerSessionId || row.deviceId === ""
        || !row.deviceId && row.workerSessionId === sessionId || !row.label.trim() || seen.has(key)) {
        throw new Error("The Worker dispatch receipt does not match the original Lead turn.");
      }
      seen.add(key);
      result.push(row);
    }
  }
  return result;
}

export async function verifyWorkerDispatch(read: WorkerDispatchReader, original: WorkerDispatchReceipt, signal: AbortSignal) {
  const current = await read([original.runId], signal);
  signal.throwIfAborted();
  if (!current.some(row => row.leadSessionId === original.leadSessionId && row.leadGeneration === original.leadGeneration
    && row.runId === original.runId && row.attemptId === original.attemptId && row.goalId === original.goalId
    && row.workerId === original.workerId && row.workerSessionId === original.workerSessionId && row.deviceId === original.deviceId)) {
    throw new Error("The original Worker is no longer available.");
  }
}

export type WorkerDispatchMessage = readonly [messageId: string, runId: string, attemptId: string];
export const DISPATCH_LABEL_LIMIT = 3;
export function dispatchLabel(label: string): string {
  const characters = Array.from(label);
  return characters.length > 24 ? characters.slice(0, 24).join("") + "…" : label;
}

export async function workerDispatchRows(api: WorkerDispatchApi, messages: readonly WorkerDispatchMessage[], signal: AbortSignal) {
  const last = new Map(messages.map(([id, runId, attemptId]) => [runId, { id, attemptId }]));
  const rows = new Map<string, WorkerDispatchReceipt[]>();
  const receipts = await api.dispatches([...last.keys()], signal);
  signal.throwIfAborted();
  for (const receipt of receipts) {
    const message = last.get(receipt.runId);
    if (!message || message.attemptId !== receipt.attemptId) continue;
    const group = rows.get(message.id) ?? [];
    group.push(receipt);
    rows.set(message.id, group);
  }
  return { owner: api.ownerKey, rows, api };
}

export function workerDispatchCopy(zh: boolean) {
  return zh
    ? { assigned: "已交给", more: "展开全部", less: "收起", failed: "原任务已不可用", online: "在线", offline: "当前无法连接" }
    : { assigned: "Assigned to", more: "Show all", less: "Show less", failed: "The original task is unavailable", online: "Online", offline: "Unreachable" };
}
