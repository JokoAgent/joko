import { create } from "@bufbuild/protobuf";
import { PartnerNetworkHistoryPageSchema, type PartnerNetworkHistoryQuery, type PartnerNetworkMessage } from "@joko/contracts";
import { PartnerNetworkStoreError, networkIdentity, networkText, type NetworkMessage } from "@joko/store";

function invalid(): never { throw new PartnerNetworkStoreError("invalid"); }
function missing(): never { throw new PartnerNetworkStoreError("not_found"); }
function integer(value: bigint | undefined) {
  if (value === undefined) return undefined;
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) invalid();
  return Number(value);
}

/** Work from one authorized room revision. No paging through UI snapshots or reader mutations. */
export function partnerNetworkHistory(query: PartnerNetworkHistoryQuery, original: readonly NetworkMessage[],
  project: (row: NetworkMessage) => PartnerNetworkMessage) {
  const selection = query.selection;
  if (!selection.case) invalid();
  const { limit } = selection.value;
  if (limit < 1 || limit > (selection.case === "window" ? 100 : 50)) invalid();
  const messages: NetworkMessage[] = [];
  const byId = new Map<string, NetworkMessage>();
  const lanes = new Map<string, NetworkMessage[]>();
  // The store returns ascending sequences. A deleted root also withdraws its children.
  for (const row of original) {
    if (row.deleted || row.threadRootId && !byId.has(row.threadRootId)) continue;
    messages.push(row);
    byId.set(row.id, row);
    const lane = lanes.get(row.threadRootId) ?? [];
    lane.push(row);
    lanes.set(row.threadRootId, lane);
  }
  const get = (id: string) => byId.get(networkIdentity(id)) ?? missing();
  const rootOf = (row: NetworkMessage) => row.threadRootId ? get(row.threadRootId) : row;
  const entry = (row: NetworkMessage) => {
    const quote = byId.get(row.quoteId);
    return { message: project(row), quote: quote && quote.threadRootId === row.threadRootId ? project(quote) : undefined };
  };

  if (selection.case === "threads") {
    const before = integer(selection.value.beforeSequence);
    const threads = [...lanes].flatMap(([id, replies]) => {
      if (!id) return [];
      const last = replies.at(-1)!;
      return before !== undefined && last.sequence >= before ? [] : [{ root: get(id), last, count: replies.length }];
    }).sort((a, b) => b.last.sequence - a.last.sequence);
    return create(PartnerNetworkHistoryPageSchema, {
      entries: threads.slice(0, limit).map(({ root, last, count }) => ({
        ...entry(root), latestReply: project(last), replyCount: BigInt(count)
      })), hasMore: threads.length > limit
    });
  }

  if (selection.case === "search") {
    const q = selection.value;
    const from = integer(q.fromMs), to = integer(q.toMs);
    const before = integer(q.beforeMs), seq = integer(q.beforeSequenceAtMs);
    if (q.contextRadius > 5 || !["all", "main", "threads"].includes(q.scope)
      || (from !== undefined && to !== undefined && from > to) || (before === undefined) !== (seq === undefined)) invalid();
    for (const id of [q.authorId, q.mentionedActorId, q.threadRootId]) if (id) networkIdentity(id);
    const words = networkText(q.query, 256, true).toLowerCase().split(/\s+/u).filter(Boolean);
    const matches = messages.filter(row => {
      if (q.authorId && q.authorId !== row.authorId || q.mentionedActorId && !row.mentions.includes(q.mentionedActorId)
        || q.threadRootId && row.threadRootId !== q.threadRootId
        || q.scope === "main" && row.threadRootId || q.scope === "threads" && !row.threadRootId
        || q.hasMedia !== undefined && q.hasMedia !== (row.attachments.length > 0)
        || from !== undefined && row.createdAt < from || to !== undefined && row.createdAt > to
        || before !== undefined && (row.createdAt > before || row.createdAt === before && row.sequence >= seq!)) return false;
      const text = [row.text, row.topicTitle, ...row.attachments.map(item => item.name)].join("\n").toLowerCase();
      return words.every(word => text.includes(word));
    }).sort((a, b) => b.createdAt - a.createdAt || b.sequence - a.sequence);
    const entries = matches.slice(0, limit).map(row => {
      const lane = lanes.get(row.threadRootId)!;
      const index = lane.indexOf(row);
      const context = lane.slice(Math.max(0, index - q.contextRadius), index + q.contextRadius + 1)
        .filter(neighbor => neighbor !== row).map(project);
      return { ...entry(row), context };
    });
    return create(PartnerNetworkHistoryPageSchema, { entries, hasMore: matches.length > limit });
  }

  const q = selection.value;
  const before = integer(q.beforeSequence), after = integer(q.afterSequence), around = integer(q.aroundSequence);
  const anchored = !!q.aroundMessageId || around !== undefined;
  const ranged = before !== undefined || after !== undefined;
  if (q.messageIds.length) {
    if (q.messageIds.length > 50 || anchored || ranged || q.threadRootId || q.includeThreads) invalid();
    const ids = new Set(q.messageIds.map(networkIdentity));
    return create(PartnerNetworkHistoryPageSchema, { entries: messages.filter(row => ids.has(row.id)).map(entry) });
  }
  if (anchored && ranged || q.aroundMessageId && around !== undefined || q.includeThreads && q.threadRootId
    || before !== undefined && after !== undefined && before <= after
    || after !== undefined && after > (original.at(-1)?.sequence ?? 0)) invalid();
  const anchor = q.aroundMessageId ? get(q.aroundMessageId) : around === undefined ? undefined
    : messages.find(row => row.sequence === around) ?? missing();
  const root = q.threadRootId ? rootOf(get(q.threadRootId)) : anchor?.threadRootId ? rootOf(anchor) : undefined;
  if (root && anchor && rootOf(anchor) !== root) invalid();
  const lane = root ? lanes.get(root.id) ?? [] : q.includeThreads ? messages : lanes.get("") ?? [];
  const rows = lane.filter(row => (before === undefined || row.sequence < before) && (after === undefined || row.sequence > after));
  const start = anchor ? Math.max(0, Math.min(rows.length - limit, rows.indexOf(anchor) - Math.floor(limit / 2)))
    : after !== undefined ? 0 : Math.max(0, rows.length - limit);
  return create(PartnerNetworkHistoryPageSchema, {
    entries: rows.slice(start, start + limit).map(entry), threadRoot: root && project(root),
    anchorSequence: anchor && BigInt(anchor.sequence), hasMore: rows.length > limit
  });
}
