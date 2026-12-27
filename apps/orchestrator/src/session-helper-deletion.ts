import { create } from "@bufbuild/protobuf";
import { TaskControlPeerDeletePreviewSchema, TaskControlPeerDeleteSchema, type TaskControlPeerDelete } from "@joko/contracts";
import { type ConnectionRecord, type OperationalStore } from "@joko/store";

import { historyScopeDigest, PeerDeletionAuthority, PeerHistoryAuthority } from "./history-operation-authority.js";
import { SessionHelperError } from "./session-helper-error.js";
import { peerReviews } from "./session-helper-peer-review.js";
import { TaskControlError, type CaptureTaskControl, type PeerTaskOrigin } from "./task-control-peer.js";

interface Confirmation {
  readonly sessionId: string;
  readonly title: string;
  readonly dependentSideChats: number;
  readonly releaseWorktree: boolean;
}

export type HelperDeletionExecutor = (request: {
  readonly sessionId: string;
  readonly connection: ConnectionRecord | PeerDeletionAuthority;
  readonly assertCurrent: () => void;
}) => Promise<void>;

export interface HelperDeletionServices {
  readonly execute: HelperDeletionExecutor;
  approve(request: Confirmation & {
    readonly queueId: string;
    readonly connectionId: string;
    readonly generation: number;
    readonly assertCurrent: () => void;
  }, signal?: AbortSignal): Promise<boolean>;
}

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "The task changed. Review it again before deleting.");
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The owner did not approve this deletion.");
const reviews = peerReviews<string>(stale);

function preview(store: OperationalStore, id: string, assertTarget: () => void) {
  assertTarget();
  const { proof, dependentSideChats, releaseWorktree } = store.reviewSessionDeletion(id);
  const title = store.getSession(id).descriptor.title ?? "";
  return { proof, title, dependentSideChats, releaseWorktree };
}

function guard(store: OperationalStore, id: string, proof: string, assertTarget: () => void) {
  return () => {
    assertTarget();
    if (store.reviewSessionDeletion(id).proof !== proof) throw stale();
  };
}

/** Only this port issues a deletion authority. Confirmation consumes its
 * review before any await, including the native lifecycle fence. */
export async function receivePeerDeletion(store: OperationalStore, execute: HelperDeletionExecutor,
  id: string, input: TaskControlPeerDelete, origin: PeerTaskOrigin, check: () => void, assertTarget: () => void) {
  const { route } = origin;
  if (!route || route.aborted) throw stale();
  const original = () => { route.throwIfAborted(); check(); };
  const authority = new PeerHistoryAuthority(origin, input.ownerScope, original);
  authority.assertCurrent();
  const request = historyScopeDigest([authority.id, id]);
  if (input.action.case === "preview" && input.action.value) {
    const { proof, ...details } = preview(store, id, assertTarget);
    const token = reviews.remember(route, request, proof);
    return { case: "deletePreview" as const, value: create(TaskControlPeerDeletePreviewSchema, { token, ...details }) };
  }
  if (input.action.case !== "confirm") throw stale();
  const token = input.action.value;
  const proof = reviews.consume(route, request, token);
  const connection = new PeerDeletionAuthority(origin, input.ownerScope, original, id, token);
  const assertCurrent = guard(store, id, proof, () => { connection.assertCurrent(); assertTarget(); });
  assertCurrent();
  await execute({ sessionId: id, connection, assertCurrent });
  connection.assertCurrent();
  return { case: "deletedSessionId" as const, value: id };
}

export async function deleteHelperTask(store: OperationalStore, services: HelperDeletionServices, control: CaptureTaskControl | undefined,
  device: string, id: string, callerId: string, connection: ConnectionRecord, check: () => void, assertTarget: () => void,
  approve: (request: Confirmation, check: () => void) => Promise<boolean>, signal?: AbortSignal) {
  check();
  if (device === "local") {
    const { proof, ...details } = preview(store, id, assertTarget);
    const assertCurrent = guard(store, id, proof, () => { check(); assertTarget(); });
    const confirmed = await approve({ sessionId: id, ...details }, assertCurrent);
    assertCurrent();
    if (!confirmed) throw denied();
    await services.execute({ sessionId: id, connection, assertCurrent });
    check();
    return { session_id: id, status: "deleted" };
  }
  const sessionId = device + "::" + id;
  const ownerScope = historyScopeDigest([connection.id, callerId, device]);
  let dispatched = false;
  try {
    const peer = control?.(connection, device)?.deletion;
    if (!peer) throw new TaskControlError("REMOTE_UNSUPPORTED");
    const assertCurrent = () => { check(); peer.assertCurrent(); };
    assertCurrent();
    const { title, dependentSideChats, releaseWorktree, token } = await peer.preview(id,
      create(TaskControlPeerDeleteSchema, { ownerScope, action: { case: "preview", value: true } }), signal);
    assertCurrent();
    const confirmed = await approve({ sessionId, title, dependentSideChats, releaseWorktree }, assertCurrent);
    assertCurrent();
    if (!confirmed) throw denied();
    dispatched = true;
    const deleted = await peer.confirm(id,
      create(TaskControlPeerDeleteSchema, { ownerScope, action: { case: "confirm", value: token } }), signal);
    try { assertCurrent(); } catch { throw new TaskControlError("REMOTE_RESULT_UNKNOWN"); }
    if (deleted !== id) throw new TaskControlError("REMOTE_RESULT_UNKNOWN");
    return { session_id: sessionId, status: "deleted" };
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
