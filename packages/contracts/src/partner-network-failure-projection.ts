import type { PartnerNetworkExecution, PartnerNetworkFailurePointer, PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";

export function partnerFailureLabel(count: number, locale: string) {
  return locale === "zh-CN" ? { locate: `查看 ${count} 条伙伴执行失败提醒`, dismiss: "全部标为已读" }
    : { locate: `View ${count} companion failure${count === 1 ? "" : "s"}`, dismiss: "Mark all as read" };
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
    const seenFailures = rows.filter(row => {
      const key = JSON.stringify([row.executionId, String(row.lease), row.sourceMessageId, row.threadRootId]);
      if (this.#pending.has(key)) return false;
      this.#pending.add(key);
      keys.push(key);
      return true;
    });
    return { seenFailures, release: () => { for (const key of keys.splice(0)) this.#pending.delete(key); } };
  }
}

export function networkFailureSourceBatches(messages: readonly { readonly id: string; readonly deleted?: boolean }[]): readonly string[][] {
  const ids = [...new Set(messages.filter(message => !message.deleted).map(message => message.id).filter(Boolean))];
  return Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => ids.slice(index * 100, index * 100 + 100));
}
/** Ephemeral UI state only. A response replaces the complete currently loaded source set. */
export class PartnerNetworkFailureProjection {
  #version = 0;
  #rows: readonly PartnerNetworkExecution[] = [];
  get rows(): readonly PartnerNetworkExecution[] { return this.#rows; }
  clear(): void { this.#version++; this.#rows = []; }
  async refresh(messages: readonly { readonly id: string; readonly deleted?: boolean }[], query: (ids: readonly string[], signal: AbortSignal) => Promise<readonly PartnerNetworkExecution[]>, signal: AbortSignal): Promise<boolean> {
    const version = ++this.#version, batches = networkFailureSourceBatches(messages), ids = new Set(batches.flat());
    this.#rows = this.#rows.filter(job => ids.has(job.sourceMessageId));
    const results = await Promise.all(batches.map(batch => query(batch, signal)));
    if (signal.aborted || version !== this.#version) return false;
    this.#rows = [...new Map(results.flat().filter(job => ids.has(job.sourceMessageId) && ["failed", "unknown"].includes(job.status)).map(job => [`${job.id}:${job.lease}`, job])).values()];
    return true;
  }
}
