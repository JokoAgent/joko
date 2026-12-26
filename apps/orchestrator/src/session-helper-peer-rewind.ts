import { randomUUID } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import {
  TaskControlPeerRewindSchema, TaskControlPeerRewindPreviewSchema, TaskControlPeerRewindReceiptSchema,
  type TaskControlPeerRewind
} from "@joko/contracts";
import { operationBodyHash, type ConnectionRecord, type OperationalStore } from "@joko/store";

import { historyScopeDigest, PeerHistoryAuthority } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import { rewindSessionInput, type RewindInput } from "./session-helper-history-control.js";
import { prepareHistoryRewind, type HelperRewindServices, type RewindConfirmation, type RewindProof } from "./session-helper-rewind.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin } from "./task-control-peer.js";

interface PendingRewind {
  readonly request: string;
  readonly proof: RewindProof;
  readonly expires: number;
}

// The original port owns the preview. Neither a fresh route nor a replay can redeem it.
const pending = new WeakMap<AbortSignal, Map<string, PendingRewind>>();
const stale = () => new SessionHelperError("PRECONDITION_FAILED", "Review the task and request a new rewind preview.");

function remember(route: AbortSignal, request: string, proof: RewindProof) {
  route.throwIfAborted();
  let entries = pending.get(route);
  if (!entries) {
    entries = new Map();
    pending.set(route, entries);
    route.addEventListener("abort", () => pending.delete(route), { once: true });
  }
  if (entries.size >= 64) throw new SessionHelperError("TASK_BUSY", "Wait for pending reviews to expire.");
  const token = randomUUID();
  const ttl = 120_000;
  entries.set(token, { request, proof, expires: Date.now() + ttl });
  setTimeout(() => pending.get(route)?.delete(token), ttl).unref();
  return token;
}

export async function receivePeerRewind(store: OperationalStore, host: Parameters<typeof prepareHistoryRewind>[1],
  services: HelperRewindServices, id: string, input: TaskControlPeerRewind, origin: PeerTaskOrigin, check: () => void) {
  const { route } = origin;
  if (!route || route.aborted) throw stale();
  const authority = new PeerHistoryAuthority(origin, input.ownerScope, () => { route.throwIfAborted(); check(); });
  authority.assertCurrent();
  const parsed = rewindSessionInput.safeParse({ session_id: id, message_client_id: input.eventId,
    stop_if_running: input.stopIfRunning, restore_files: input.restoreFiles });
  if (!parsed.success || input.restoreFiles === undefined || parsed.data.message_client_id !== input.eventId
    || parsed.data.session_id !== id) throw new SessionHelperError("INVALID_ARGS", "Choose a task and a user message.");
  const request = operationBodyHash({ owner: authority.id, ...parsed.data });
  if (input.action.case === "preview" && input.action.value) {
    const plan = await prepareHistoryRewind(store, host, services, parsed.data, authority, authority.assertCurrent, origin.signal);
    plan.assertCurrent();
    const { title, emittedAt, stop, fileCount } = plan.confirmation;
    const token = remember(route, request, plan.proof);
    return { case: "rewindPreview" as const, value: create(TaskControlPeerRewindPreviewSchema, {
      token, title, emittedAtMs: BigInt(emittedAt), stop, fileCount
    }) };
  }
  if (input.action.case !== "confirm") throw stale();
  const token = input.action.value;
  const entries = pending.get(route);
  const review = entries?.get(token);
  if (!entries || !review || review.request !== request || !entries.delete(token) || review.expires <= Date.now()) throw stale();
  const plan = await prepareHistoryRewind(store, host, services, parsed.data, authority, authority.assertCurrent, origin.signal,
    { token, proof: review.proof });
  const result = await plan.execute();
  return { case: "rewound" as const, value: create(TaskControlPeerRewindReceiptSchema, {
    sessionId: result.session_id, stopped: result.stopped, filesRestored: result.files_restored
  }) };
}

export async function rewindPeerHistoryTask(control: CaptureTaskControl | undefined, device: string, args: RewindInput,
  callerId: string, connection: ConnectionRecord, check: () => void,
  approve: (input: RewindConfirmation, guard: () => void) => Promise<boolean>, signal?: AbortSignal) {
  const sessionId = device + "::" + args.session_id;
  const request = { ownerScope: historyScopeDigest([connection.id, callerId, device]), eventId: args.message_client_id,
    stopIfRunning: args.stop_if_running, restoreFiles: args.restore_files };
  check();
  let dispatched = false;
  try {
    const peer = control?.(connection, device)?.rewind;
    if (!peer) throw new TaskControlError("REMOTE_UNSUPPORTED");
    const guard = () => { check(); peer.assertCurrent(); };
    guard();
    const preview = await peer.preview(args.session_id, create(TaskControlPeerRewindSchema, {
      ...request, action: { case: "preview", value: true }
    }), signal);
    guard();
    const confirmed = await approve({ sessionId, title: preview.title, eventId: request.eventId,
      emittedAt: Number(preview.emittedAtMs), stop: preview.stop, restoreFiles: request.restoreFiles,
      ...(preview.fileCount !== undefined && { fileCount: preview.fileCount }) }, guard);
    guard();
    if (!confirmed) throw new SessionHelperError("PERMISSION_DENIED", "The owner did not approve this rewind.");
    dispatched = true;
    const result = await peer.confirm(args.session_id, create(TaskControlPeerRewindSchema, {
      ...request, action: { case: "confirm", value: preview.token }
    }), signal);
    try { guard(); } catch { throw new TaskControlError("REMOTE_RESULT_UNKNOWN"); }
    if (result.sessionId !== args.session_id || result.stopped !== preview.stop
      || preview.fileCount !== undefined && result.filesRestored !== preview.fileCount) {
      throw new TaskControlError("REMOTE_RESULT_UNKNOWN");
    }
    return { session_id: sessionId, stopped: result.stopped, files_restored: result.filesRestored };
  } catch (error) {
    if (!dispatched) {
      check();
      if (error instanceof SessionHelperError) throw error;
    }
    const failure = error instanceof TaskControlError ? error
      : new TaskControlError(dispatched ? "REMOTE_RESULT_UNKNOWN" : "REMOTE_ACCESS_REVOKED");
    throw new SessionHelperError(failure.code, failure.message, { session_id: sessionId });
  }
}
