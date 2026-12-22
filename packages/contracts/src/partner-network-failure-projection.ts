import { create } from "@bufbuild/protobuf";
import { PartnerNetworkFailurePointerSchema, type PartnerNetworkExecution, type PartnerNetworkLocalDiagnostic, type ReadPartnerNetworkFailuresResponse, type PartnerNetworkFailurePointer, type PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import { partnerNetworkActorName, partnerNetworkMessages } from "./partner-network.js";
import { partnerNetworkFailureMessage } from "./partner-network-failure.js";

export function partnerFailureLabel(count: number, locale: string, single?: { actor: string | undefined; scope: string | undefined }) {
  const copy = locale === "zh-CN" ? { locate: `查看 ${count} 条伙伴执行失败提醒`, dismiss: "全部标为已读", title: "伙伴执行失败" }
    : { locate: `View ${count} companion failure${count === 1 ? "" : "s"}`, dismiss: "Mark all as read", title: "Companion failures" };
  return { ...copy, locate: [copy.locate, single?.actor, single?.scope].filter(Boolean).join(" · ") };
}

export function partnerFailureEntry(row: PartnerNetworkFailurePointer, room: PartnerNetworkRoom | undefined, locale: string,
  bySource: ReadonlyMap<string, readonly PartnerNetworkExecution[]>) {
  const execution = bySource.get(row.sourceMessageId)?.find(job => job.id === row.executionId && job.lease === row.lease);
  const actorId = row.actorId ?? execution?.actorId;
  const member = room?.members.find(actor => actor.id === actorId);
  const copy = partnerNetworkMessages(locale);
  return {
    actor: actorId && room?.assistantId === actorId ? "Joko" : member && room ? partnerNetworkActorName(member, room) : undefined,
    scope: row.threadRootId ? copy.replies : room?.name || copy.title,
    summary: partnerNetworkFailureMessage(row.failureCode ?? execution?.failureCode ?? "", locale)
  };
}
export function projectedPartnerFailures(pending: readonly PartnerNetworkFailurePointer[], thread: string,
  bySource: ReadonlyMap<string, readonly PartnerNetworkExecution[]>) {
  return pending.filter(row => row.threadRootId === thread && bySource.get(row.sourceMessageId)?.some(job =>
    job.id === row.executionId && job.lease === row.lease && job.sourceMessageId === row.sourceMessageId));
}

/** One joined room view. Match the authority's failure reader key, even
 * when a new viewport overlaps a request whose reply hasn't arrived. */
export class PartnerFailureReads {
  readonly #pending = new Set<string>();
  #confirmed = 0n;

  confirm(revision: bigint) {
    if (revision > this.#confirmed) this.#confirmed = revision;
  }

  // A poll can cross an acknowledgement on the wire. Reject the old
  // active snapshot without suppressing a denial or membership change.
  supersedes(room: PartnerNetworkRoom) {
    return room.revision < this.#confirmed && room.state === "active" && room.availability === "available"
      && room.members.some(member => member.id === room.selfId && member.state === "joined");
  }

  begin(rows: readonly PartnerNetworkFailurePointer[]) {
    const keys: string[] = [];
    const seenFailures: PartnerNetworkFailurePointer[] = [];
    for (const { executionId, lease, sourceMessageId, threadRootId } of rows) {
      const key = JSON.stringify([executionId, String(lease), sourceMessageId, threadRootId]);
      if (this.#pending.has(key)) continue;
      this.#pending.add(key);
      keys.push(key);
      seenFailures.push(create(PartnerNetworkFailurePointerSchema, { executionId, lease, sourceMessageId, threadRootId }));
    }
    return { seenFailures, release: () => { for (const key of keys.splice(0)) this.#pending.delete(key); } };
  }
}

export function networkFailureSourceBatches(messages: readonly { readonly id: string; readonly deleted?: boolean }[]): readonly string[][] {
  const ids = [...new Set(messages.filter(message => !message.deleted).map(message => message.id).filter(Boolean))];
  return Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => ids.slice(index * 100, index * 100 + 100));
}
export type PartnerNetworkFailureView = PartnerNetworkExecution & { readonly diagnostic?: PartnerNetworkLocalDiagnostic };

export function partnerNetworkFailureViews(response: ReadPartnerNetworkFailuresResponse): PartnerNetworkFailureView[] {
  const diagnostics = new Map((response.localDiagnostics ?? []).map(row => [row.executionId, row]));
  return response.executions.map(job => {
    const row = diagnostics.get(job.id);
    return job.status === "failed" && row && row.lease === job.lease && row.actorId === job.actorId && row.sourceMessageId === job.sourceMessageId
      ? { ...job, diagnostic: row } : job;
  });
}

export function partnerNetworkFailureDetails(job: PartnerNetworkFailureView, room: PartnerNetworkRoom | undefined, locale: string) {
  const detail = job.diagnostic;
  const assistant = !!room?.assistantId && job.actorId === room.assistantId && job.requesterId === room.selfId
    && job.accessMode === "owner" && job.accessRevision === BigInt(room.assistantRevision ?? 0);
  if (!detail || room?.availability !== "available" || room.state !== "active" || job.roomId !== room.id
    || !room.members.some(actor => actor.id === room.selfId && actor.state === "joined" && actor.kind === "human")
    || !assistant && !room.members.some(actor => actor.id === job.actorId && actor.ownerId === room.selfId && actor.kind === "partner"
      && actor.state === "joined" && actor.accessRevision === job.accessRevision)) return;
  const zh = locale === "zh-CN";
  const stage = new Map([
    ["dispatch", zh ? "分派任务" : "Dispatch"], ["runtime", zh ? "伙伴执行" : "Execution"],
    ["runtime-closed", zh ? "执行进程已关闭" : "Runtime closed"], ["delivery", zh ? "发送回复" : "Reply delivery"]
  ]).get(detail.stage);
  if (!stage) return;
  const summary = ["EFFORT_UNSUPPORTED", "MODEL_EFFORT_UNSUPPORTED"].includes(detail.errorCode)
    ? zh ? "当前模型不支持所选推理强度，请在伙伴所属电脑调整后重试。" : "This model does not support the selected reasoning effort. Adjust it on the companion’s computer and retry."
    : partnerNetworkFailureMessage(job.failureCode, locale);
  const text = [[stage, detail.httpStatus && "HTTP " + detail.httpStatus, detail.errorCode].filter(Boolean).join(" · "), summary].join("\n");
  return { text, label: zh ? "本机失败详情" : "Local failure details", copy: zh ? "复制诊断" : "Copy diagnostics",
    copied: zh ? "已复制" : "Copied", failed: zh ? "复制失败，请重试" : "Copy failed. Try again." };
}

/** Ephemeral UI state only. A response replaces the complete currently loaded source set. */
export class PartnerNetworkFailureProjection {
  #version = 0;
  #rows: readonly PartnerNetworkFailureView[] = [];
  get rows(): readonly PartnerNetworkFailureView[] { return this.#rows; }
  clear(): void { this.#version++; this.#rows = []; }
  async refresh(messages: readonly { readonly id: string; readonly deleted?: boolean }[], query: (ids: readonly string[], signal: AbortSignal) => Promise<readonly PartnerNetworkFailureView[]>, signal: AbortSignal): Promise<boolean> {
    const version = ++this.#version, batches = networkFailureSourceBatches(messages), ids = new Set(batches.flat());
    this.#rows = this.#rows.filter(job => ids.has(job.sourceMessageId));
    const results = await Promise.all(batches.map(batch => query(batch, signal)));
    if (signal.aborted || version !== this.#version) return false;
    this.#rows = [...new Map(results.flat().filter(job => ids.has(job.sourceMessageId) && ["failed", "unknown"].includes(job.status)).map(job => [`${job.id}:${job.lease}`, job])).values()];
    return true;
  }
}
