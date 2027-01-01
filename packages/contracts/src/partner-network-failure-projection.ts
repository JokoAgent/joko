import type { PartnerNetworkExecution, PartnerNetworkLocalDiagnostic, ReadPartnerNetworkFailuresResponse, PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import { partnerNetworkFailureMessage } from "./partner-network-failure.js";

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
