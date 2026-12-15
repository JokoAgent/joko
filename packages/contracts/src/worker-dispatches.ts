import {
  CollaborationSessionRole,
  ReplyAccessBlockReason,
  type ListCollaborationGoalsResponse,
  type WorkerDispatchReceipt,
} from "./gen/joko/v1/collaboration_pb.js";

export type ReplyAccessBlockKind = "remote-control" | "controller-revoked";

export function replyAccessBlockKind(reason: ReplyAccessBlockReason | undefined): ReplyAccessBlockKind | undefined {
  if (reason === ReplyAccessBlockReason.REMOTE_CONTROL) return "remote-control";
  if (reason === ReplyAccessBlockReason.CONTROLLER_REVOKED) return "controller-revoked";
  return undefined;
}

export interface WorkerDispatchReplyAccessApi {
  readonly canRecover: boolean;
  /** Returns the active block kind, `null` when confirmed allowed, or `undefined` when unknown. */
  readonly currentBlock: (deviceId: string) => ReplyAccessBlockKind | null | undefined;
  readonly deviceName: (deviceId: string) => string | undefined;
  readonly allowRemoteControl: () => Promise<void>;
  readonly restoreController: (deviceId: string) => Promise<void>;
}

export type WorkerDispatchReader = (runIds: readonly string[], signal: AbortSignal) => Promise<readonly WorkerDispatchReceipt[]>;
export interface WorkerDispatchPairedJump {
  readonly profileId: string;
  readonly serverId: string;
  readonly sessionId: string;
}
export type WorkerDispatchTarget =
  | { readonly sessionId: string }
  | { readonly deviceName: string; readonly role: string; readonly reachable: boolean; readonly jump?: WorkerDispatchPairedJump };
export interface WorkerDispatchApi {
  readonly ownerKey: string;
  readonly dispatches: WorkerDispatchReader;
  readonly resolveDispatch: (receipt: WorkerDispatchReceipt, signal: AbortSignal) => Promise<WorkerDispatchTarget>;
  readonly openPaired?: (jump: WorkerDispatchPairedJump, signal: AbortSignal) => Promise<void>;
  readonly replyAccess?: WorkerDispatchReplyAccessApi;
}

export function findTrustedPairedProfile<T extends { readonly serverId: string }>(
  profiles: readonly T[],
  targetServerId: string | undefined,
  activeServerId: string | undefined,
): T | undefined {
  if (!targetServerId || !activeServerId || targetServerId === activeServerId) return undefined;
  const matches = profiles.filter(profile => profile.serverId === targetServerId);
  return matches.length === 1 ? matches[0] : undefined;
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

export function replyAccessCopy(zh: boolean) {
  return zh
    ? {
        offSent: "消息已发出，但这台电脑没有允许配对设备控制本机，对方的回复发不回来。",
        offNotSent: "消息没有发出：需要这台电脑先允许配对设备控制本机。",
        revokedSent: "消息已发出，但你撤销过对方电脑对本机的控制，对方的回复发不回来。",
        revokedNotSent: "消息没有发出：需要先恢复对方电脑对本机的控制。",
        allow: "允许控制本机",
        restore: "恢复控制",
        grantedSent: "已允许，对方之后的回复可以发回来。",
        grantedNotSent: "已允许，可以让当前任务再发一次。",
        failed: "没能修改设置，请稍后再试。",
      }
    : {
        offSent: "Message sent, but this computer doesn't allow control from paired devices, so replies can't come back.",
        offNotSent: "Not sent. This computer needs to allow control from paired devices first.",
        revokedSent: "Message sent, but you revoked that computer's control of this one, so replies can't come back.",
        revokedNotSent: "Not sent. Restore that computer's control of this computer first.",
        allow: "Allow control",
        restore: "Restore control",
        grantedSent: "Allowed. Replies can now come back here.",
        grantedNotSent: "Allowed. Ask this task to send it again.",
        failed: "Couldn't change the setting. Try again later.",
      };
}
