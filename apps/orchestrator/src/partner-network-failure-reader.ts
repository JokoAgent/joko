import { create } from "@bufbuild/protobuf";
import { isPartnerNetworkFailureCode, PartnerNetworkFailurePointerSchema, type PartnerNetworkFailurePointer } from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, networkReplyThread, networkHash, networkIdentity, PartnerNetworkStoreError, type PartnerNetworkStore, type NetworkExecution } from "@joko/store";
import { partnerNetworkRuntimeFailureCode } from "./partner-network-failure.js";

export function networkFailureReadKey(row: PartnerNetworkFailurePointer): string {
  return networkHash([row.executionId, row.lease.toString(), row.sourceMessageId, row.threadRootId]);
}

export function pendingNetworkFailures(storage: PartnerNetworkStore, roomId: string, actorId: string) {
  const reader = storage.failureReader(roomId, actorId);
  const latest = storage.executions(roomId).filter(job => (job.failedAt ?? 0) > reader.baseline
    && (job.status === "failed" || job.status === "unknown"))
    .sort((a, b) => a.failedAt! - b.failedAt! || a.id.localeCompare(b.id)).slice(-50);
  if (!latest.length) return [];
  const current = new Map(readCurrentPartnerNetworkFailures(storage, roomId, actorId, latest.map(job => job.sourceMessageId)).map(job => [job.id, job]));
  return latest.flatMap(({ id }) => {
    const job = current.get(id);
    if (!job) return [];
    const row = create(PartnerNetworkFailurePointerSchema, {
      executionId: job.id, lease: BigInt(job.lease), sourceMessageId: job.sourceMessageId,
      threadRootId: networkReplyThread(storage.message(roomId, job.sourceMessageId)), actorId: job.actorId, failureCode: job.failureCode
    });
    return reader.dismissed.includes(networkFailureReadKey(row)) ? [] : [row];
  });
}

/** A bounded source selection, independent of the latest message/execution page.
 * Every pointer is read from the room authority at query time. */
export function readCurrentPartnerNetworkFailures(storage: PartnerNetworkStore, roomId: string, actorId: string, sourceMessageIds: readonly string[]): NetworkExecution[] {
  const { room } = storage.assertJoined(roomId, actorId);
  if (sourceMessageIds.length > 100) throw new PartnerNetworkStoreError("invalid");
  const selected = new Set(sourceMessageIds.map(networkIdentity)), messages = new Map(storage.messages(roomId).map(message => [message.id, message]));
  const visible = new Set([...selected].filter(id => { const message = messages.get(id); return message && !message.deleted
    && (!message.threadRootId || messages.get(message.threadRootId)?.deleted === false); }));
  const jobs = storage.executions(roomId).filter(job => visible.has(job.sourceMessageId)), current = new Map<string, NetworkExecution>();
  // The built-in assistant is independent of companion rounds and plans.
  for (const job of jobs) if (job.actorId === NETWORK_ASSISTANT_ID && job.kind === "reply" && job.accessMode === "owner"
    && job.requesterId === messages.get(job.sourceMessageId)?.authorId) current.set("assistant:" + job.sourceMessageId, job);
  for (const sourceId of visible) {
    const round = storage.rounds.current(roomId, sourceId);
    if (round && round.state !== "stopped") for (const job of jobs) {
      if (job.sourceMessageId !== sourceId || job.roundId !== round.id || job.kind === "plan-step" || job.kind === "plan-decision") continue;
      const key = `${sourceId}\0${job.actorId}`, previous = current.get(key);
      if (!previous || (job.circle ?? 0) > (previous.circle ?? 0)) current.set(key, job);
    }
    const decision = storage.plans.decisionExecution(roomId, sourceId);
    if (decision) {
      const plan = decision.planId ? storage.plans.get(roomId, decision.planId) : undefined;
      if (!plan || !["completed", "stopped", "dismissed", "superseded"].includes(plan.status)) current.set(`decision\0${sourceId}`, decision);
    }
  }
  for (const job of jobs) if (job.kind === "plan-step" && job.planId) {
    const plan = storage.plans.get(roomId, job.planId), step = plan.steps[job.planPosition ?? -1];
    if (plan.status === "waiting" && step?.status === "failed" && step.executionId === job.id && plan.currentStep === job.planPosition) current.set(`step\0${job.planId}\0${job.planPosition}`, job);
  }
  return [...current.values()].filter(job => ["failed", "unknown"].includes(job.status)).map(job => ({ ...job,
    failureCode: isPartnerNetworkFailureCode(job.failureCode) || job.failureCode === "input-unavailable" ? job.failureCode
      : job.failureCode === "timeout" ? "RUNTIME_TIMEOUT" : partnerNetworkRuntimeFailureCode(new Error(job.failureCode)) }));
}
