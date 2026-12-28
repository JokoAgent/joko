import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
  TaskControlPeerProjectEditReviewSchema, TaskControlPeerProjectEditSchema, TaskControlPeerProjectPatchSchema,
  TaskControlPeerProjectSavedSchema, type TaskControlPeerProjectAction, type TaskControlPeerProjectEdit,
  type TaskControlPeerProjectPatch
} from "@joko/contracts";
import { operationBodyHash, type ConnectionRecord } from "@joko/store";
import { historyScopeDigest, type PeerHistoryAuthority } from "./history-operation-authority.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
import { peerReviews } from "./session-helper-peer-review.js";
import type { HelperProjectServices } from "./session-helper-project-changes.js";
import {
  describeProjectChange, parseProjectChange, resumeProjectRefresh, reviewProjectProfile, saveProjectProfile,
  type captureProjectProfile, type SavedProjectProfile
} from "./session-helper-project-profile.js";
import { TaskControlError, type TaskChangeResult } from "./task-control-peer.js";
import { projectPatchDigest } from "./task-control-projects.js";

const stale = () => new SessionHelperError("PRECONDITION_FAILED", "Review the original project and its current directories again.");
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The original task owner must approve this project change.");
const conflict = () => new SessionHelperError("REQUEST_CONFLICT", "The original project request has different inputs.");
const unknown = () => new TaskControlError("REMOTE_RESULT_UNKNOWN");
const reviews = peerReviews<{ services: HelperProjectServices; review: Awaited<ReturnType<typeof reviewProjectProfile>> }>(stale);

export function unpackProjectPatch(patch: TaskControlPeerProjectPatch) {
  if (patch.notificationsMuted !== undefined) return { field: "notificationsMuted", value: patch.notificationsMuted };
  return { field: "profile", value: {
    ...(patch.name !== undefined && { name: patch.name }), ...(patch.icon !== undefined && { icon: patch.icon || null }),
    ...(patch.directories && { directories: patch.directories.entries.map(row => ({ path: row.path, access: row.writable ? "write" : "read" })) })
  } };
}

export async function receivePeerProjectEdit(services: HelperProjectServices, input: TaskControlPeerProjectEdit,
  key: string, project: ReturnType<typeof captureProjectProfile>, authority: PeerHistoryAuthority,
  route: AbortSignal, active: AbortSignal): Promise<TaskChangeResult> {
  const { store } = services;
  const { phase, operationId, inputDigest } = input;
  const id = "peer-project-edit-" + historyScopeDigest([authority.id, operationId]);
  const operation = { id, kind: "peer_project_edit", body: { owner: authority.id, key: operationBodyHash(key),
    targetId: project.target.id, inputDigest } };
  const request = historyScopeDigest([id, operationBodyHash(operation.body)]);
  const check = authority.assertCurrent;
  const existing = store.findOperation(id);
  if (existing && (existing.kind !== operation.kind || existing.bodyHash !== operationBodyHash(operation.body))) throw conflict();
  if (phase.case === "preview") {
    if (existing) throw stale();
    const review = await reviewProjectProfile(services, project, unpackProjectPatch(phase.value));
    check();
    const previous = review.change.directories ? review.rows.map(row => ({ path: services.redact(row.path), writable: row.access === "read_write" })) : [];
    const token = reviews.remember(route, request, { services, review });
    return { case: "projectEditReview", value: create(TaskControlPeerProjectEditReviewSchema, { token, previous }) };
  }
  const execute = (write: () => SavedProjectProfile) => {
    check();
    return store.runOperation<SavedProjectProfile>(operation, write);
  };
  const present = async ({ value }: ReturnType<typeof execute>): Promise<TaskChangeResult> => {
    check();
    if (!value.approved) throw denied();
    const pending = value.refresh && await resumeProjectRefresh(services, value.refresh, id, check);
    check();
    return { case: "projectSaved", value: create(TaskControlPeerProjectSavedSchema, { saved: true, runtimeRefreshPending: !!pending }) };
  };
  if (phase.case === "status") {
    if (!existing || existing.status !== "completed") throw unknown();
    return present(execute(() => { throw stale(); }));
  }
  if (phase.case !== "confirm" || existing) throw stale();
  const proof = reviews.consume(route, request, phase.value);
  if (proof.services !== services) throw stale();
  return saveProjectProfile(services, proof.review, { id, active, check, execute, present });
}

export type PeerProjectSender = {
  services: HelperProjectServices;
  pending: Set<string>;
  context: BridgeToolCallContext;
  args: Readonly<Record<string, unknown>>;
  device: string;
  ownerScope: string;
  connection: ConnectionRecord;
  active: AbortSignal;
  check(): void;
  invoke(action: TaskControlPeerProjectAction["action"]): Promise<TaskChangeResult>;
};

// The local receipt records permission only. An approved replay may query
// the operation on the original peer but may never dispatch another write.
export async function reviewPeerProjectOperation<T>(sender: PeerProjectSender, tool: "update_project_info" | "create_project",
  prepare: (operationId: string) => Promise<{ token: string; pathHash?: string } | undefined>,
  finish: (operationId: string, receiptId: string, token?: string, pathHash?: string) => Promise<T>) {
  const { context, connection, check, services: { store }, ownerScope, pending, args } = sender;
  const { requestIdentity, effectIdentity, inputQueueItem } = context;
  if (!inputQueueItem || !requestIdentity || !effectIdentity || !/^[a-f0-9]{64}$/u.test(requestIdentity)
    || !/^[a-f0-9]{64}$/u.test(effectIdentity)) throw denied();
  const id = "helper-" + tool.replaceAll("_", "-") + "-" + requestIdentity;
  const operationId = historyScopeDigest([requestIdentity, effectIdentity, ownerScope]);
  const operation = { id, kind: "review_peer_" + tool, body: { operationId, inputHash: operationBodyHash(args) } };
  if (pending.has(id)) throw new SessionHelperError("REQUEST_PENDING", "This project change is in progress.");
  pending.add(id);
  try {
    check();
    const existing = store.findOperation(id);
    if (existing && (existing.kind !== operation.kind || existing.bodyHash !== operationBodyHash(operation.body))) throw conflict();
    const review = existing ? undefined : await prepare(operationId);
    check();
    const approval = store.runAuthorizedOperation<{ approved: boolean; pathHash?: string }>(connection.id, connection.authKeyDigest, operation, () => {
      check();
      if (existing) throw stale();
      return { approved: !!review, ...(review?.pathHash && { pathHash: review.pathHash }) };
    });
    if (!approval.value.approved) throw denied();
    check();
    return await finish(operationId, id, approval.replayed ? undefined : review?.token, approval.value.pathHash);
  } finally { pending.delete(id); }
}

export async function sendPeerProjectEdit(sender: PeerProjectSender, path: string, hostId?: string) {
  const { services, context, args, device, connection, active, check, invoke } = sender;
  const { store, approve, redact } = services;
  const change = await parseProjectChange(args.field, args.value, path, redact, false, !!hostId, true);
  const { patch, directories, name } = change;
  const preview = create(TaskControlPeerProjectPatchSchema, {
    ...(name !== undefined && { name }), ...(patch.projectIcon !== undefined && { icon: patch.projectIcon }),
    ...(patch.projectNotificationsMuted !== undefined && { notificationsMuted: patch.projectNotificationsMuted }),
    ...(directories && { directories: { entries: directories.map(row => ({ path: row.path, writable: row.access === "read_write" })) } })
  });
  const inputDigest = projectPatchDigest(preview);
  const edit = (operationId: string, phase: TaskControlPeerProjectEdit["phase"]) =>
    invoke({ case: "edit", value: create(TaskControlPeerProjectEditSchema, { operationId, inputDigest, phase }) });
  return reviewPeerProjectOperation(sender, "update_project_info", async operationId => {
    const reply = await edit(operationId, { case: "preview", value: preview });
    if (reply.case !== "projectEditReview") throw unknown();
    const zh = persistedLocale(store) === "zh-CN";
    const location = [device, ...(hostId ? ["SSH   " + hostId] : []), path].join("\n");
    const approved = await approve({
      id: "helper-peer-project-profile-" + randomUUID(), queueId: context.inputQueueItem!.id, connectionId: connection.id,
      generation: context.generation, tool: "update_project_info", assertCurrent: check, ...(directories && { risk: "high" as const }),
      title: zh ? "保存配对电脑的项目设置？" : "Save the project settings on the paired computer?",
      summary: describeProjectChange(zh, location, change, reply.value.previous.map(row => ({
        path: row.path, access: row.writable ? "read_write" : "read_only"
      })), redact)
    }, active);
    return approved ? { token: reply.value.token } : undefined;
  }, async (operationId, id, token) => {
    const result = await edit(operationId, token ? { case: "confirm", value: token } : { case: "status", value: true });
    if (result.case !== "projectSaved") throw unknown();
    return { saved: true, operation_id: id, replayed: !token, ...(result.value.runtimeRefreshPending && { runtime_refresh_pending: true }) };
  });
}
