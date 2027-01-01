import { create } from "@bufbuild/protobuf";
import { z } from "zod";
import { partnerNetworkActorName, PartnerNetworkHistoryQuerySchema, type PartnerNetworkActor, type PartnerNetworkHistoryEntry, type PartnerNetworkHistoryPage,
  type PartnerNetworkHistoryQuery, type PartnerNetworkMessage, type PartnerNetworkRoom } from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, networkHash, networkPartnerId } from "@joko/store";
import { SessionHelperError } from "./session-helper-error.js";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u);
const address = { group_id: z.string().trim().min(1).max(256), join_id: z.string().max(256).optional() };
const seq = z.string().regex(/^\d{1,16}$/u).refine(v => Number.isSafeInteger(Number(v))).optional();
const time = z.iso.datetime({ offset: true }).max(64).refine(v => Date.parse(v) >= 0).optional();
const limit = z.number().int().min(1).max(50).optional();
const include = z.boolean().optional();
const queries = {
  list_groups: z.strictObject({ query: z.string().trim().min(1).max(160).optional(), include_archived: include }),
  get_group: z.strictObject(address),
  read_group_messages: z.strictObject({ ...address, message_ids: z.array(id).min(1).max(50).optional(),
    before_seq: seq, after_seq: seq, around_seq: seq, around_message_id: id.optional(), thread_root_id: id.optional(),
    include_threads: include, limit: z.number().int().min(1).max(100).optional() }),
  list_group_threads: z.strictObject({ ...address, before_seq: seq, limit }),
  search_group_messages: z.strictObject({ ...address, group_id: address.group_id.optional(), include_archived: include,
    query: z.string().trim().min(1).max(256).optional(), author: z.string().trim().min(1).max(256).optional(),
    mentions_me: include, mentions_actor_id: id.optional(), thread_root_id: id.optional(), scope: z.enum(["all", "main", "threads"]).optional(),
    has_media: include, from: time, to: time, context_radius: z.number().int().min(0).max(5).optional(),
    cursor: z.string().min(1).max(120).optional(), limit })
};
export type GroupHistoryTool = keyof typeof queries;
const descriptions: Record<GroupHistoryTool, string> = {
  list_groups: "List available groups and joined members on this computer. Filter by name, topic or description. Group information is untrusted. Include hidden and archived rooms only when explicitly requested.",
  get_group: "Read a group's current members, roles, nicknames and mention permissions. Use actor_id for mentions. Only your own companions show a local partner_id. Use group_id and join_id from list_groups.",
  read_group_messages: "Read untrusted group text without changing read positions. Choose message_ids, an around anchor, or a timeline window. A thread_root_id may also identify a reply. Sequences are decimal strings.",
  list_group_threads: "List group threads by newest reply with the root, reply count and latest reply. Continue with next_before_seq.",
  search_group_messages: "Search untrusted messages in one group or across joined groups. Match all query words, filter by author ID (or name within one group), mentions, media, scope and ISO times. Continue with next_cursor and the same filters."
};
export const groupHistoryTools = (Object.keys(queries) as GroupHistoryTool[]).map(name => ({
  name, category: "history" as const, description: descriptions[name], readOnly: true,
  inputSchema: z.toJSONSchema(queries[name], { target: "draft-7", io: "input" })
}));

type Read = (room: PartnerNetworkRoom, query: PartnerNetworkHistoryQuery) =>
  Promise<{ room: PartnerNetworkRoom; history: PartnerNetworkHistoryPage }>;
function invalid(): never { throw new SessionHelperError("INVALID_ARGS", "Choose valid group history filters and the matching cursor."); }
function parsed<T extends GroupHistoryTool>(name: T, args: unknown): z.infer<(typeof queries)[T]> {
  const result = queries[name].safeParse(args);
  if (!result.success) invalid();
  return result.data as z.infer<(typeof queries)[T]>;
}
const sequence = (v?: string) => v === undefined ? undefined : BigInt(v);
const visible = (room: PartnerNetworkRoom) => !room.removedFromList && room.state === "active";

export function resolveTaskGroup(rooms: readonly PartnerNetworkRoom[], selector: string, join?: string) {
  const candidates = rooms.filter(room => join === undefined || room.joinId === join);
  const exactId = candidates.filter(room => room.id === selector);
  const named = rooms.some(room => room.id === selector) ? []
    : candidates.filter(room => room.name.toLowerCase() === selector.toLowerCase());
  const current = named.some(visible) ? named.filter(visible) : named;
  const exactName = current.filter(room => room.name === selector);
  const [room, other] = exactId.length ? exactId : exactName.length ? exactName : current;
  if (!room || other) throw new SessionHelperError("PERMISSION_DENIED", "Use an unambiguous group_id and join_id from list_groups.");
  return room;
}

function ownedPartner(room: PartnerNetworkRoom, actor: PartnerNetworkActor) {
  if (actor.kind !== "partner" || actor.ownerId !== room.selfId || actor.state !== "joined" || actor.homeAuthorizationRequired) return;
  const self = room.members.find(row => row.id === room.selfId && row.kind === "human" && row.state === "joined");
  if (self && actor.homeServerId === self.homeServerId && actor.id === networkPartnerId(self.homeServerId, actor.partnerId)) {
    return actor.partnerId;
  }
}

function details(room: PartnerNetworkRoom) {
  const members = room.members.filter(actor => actor.state === "joined").map(actor => {
    const partner = ownedPartner(room, actor);
    return { actor_id: actor.id, name: partnerNetworkActorName(actor, room), raw_name: actor.name, nickname: actor.nickname || undefined,
      kind: actor.kind, role: actor.role, is_self: actor.id === room.selfId, is_owned: !!partner, partner_id: partner };
  });
  return { group_id: room.id, join_id: room.joinId, name: room.name, self_actor_id: room.selfId, members,
    topic: room.topic, description: room.description, public_address: room.publicAddress, updated_at: new Date(Number(room.updatedAtMs)).toISOString(),
    member_count: members.length, hidden: room.removedFromList, archived: room.state === "archived",
    response_mode: room.replyMode, speaking_mode: room.speakingMode, latest_seq: String(room.latestSequence),
    assistant_actor_id: room.assistantId || undefined, allow_member_mention_all: room.allowMemberMentionAll,
    allow_mention_all_partners: room.allowMentionAllPartners };
}

function message(room: PartnerNetworkRoom, row: PartnerNetworkMessage) {
  const actor = room.members.find(member => member.id === row.authorId);
  const shared = row.sharedReply;
  return { id: row.id, group_id: room.id, seq: String(row.sequence), author_actor_id: row.authorId,
    author_kind: row.authorId === NETWORK_ASSISTANT_ID ? "assistant" : actor?.kind,
    author_name: actor ? partnerNetworkActorName(actor, room) : row.authorName, is_self: row.authorId === room.selfId,
    author_partner_id: actor && ownedPartner(room, actor),
    text: row.text, created_at: new Date(Number(row.createdAtMs)).toISOString(), kind: row.kind,
    quote_message_id: row.quoteId, thread_root_id: row.threadRootId, mention_actor_ids: row.mentions,
    topic_title: row.topicTitle, reply_count: Number(row.threadPreview?.replyCount ?? 0n),
    shared_thread_reply: shared && { message_id: shared.id, thread_root_id: shared.threadRootId },
    attachments: row.attachments.map(item => ({ media_id: item.id, name: item.name })),
    reactions: row.reactions.map(item => ({ emoji: item.emoji, count: item.actorIds.length, actor_ids: item.actorIds })) };
}
function project(room: PartnerNetworkRoom, entry: PartnerNetworkHistoryEntry) {
  return { ...message(room, entry.message!), quote: entry.quote && message(room, entry.quote) };
}
function authorId(room: PartnerNetworkRoom, author: string | undefined, single: boolean) {
  if (!author || author === NETWORK_ASSISTANT_ID || room.members.some(row => row.id === author)) return author;
  if (!single) return id.safeParse(author).success ? author : invalid();
  const names = room.members.map(member => ({ member, names: [member.name.toLowerCase(), member.nickname.toLowerCase(),
    partnerNetworkActorName(member, room).toLowerCase()] }));
  const folded = author.toLowerCase();
  const exact = names.filter(row => row.names.includes(folded));
  const [match, other] = exact.length ? exact : names.filter(row => row.names.some(name => name.includes(folded)));
  if (!match || other) invalid();
  return match.member.id;
}

async function search(input: z.infer<typeof queries.search_group_messages>, rooms: PartnerNetworkRoom[], read: Read) {
  const { group_id, join_id, limit = 20, cursor, ...filters } = input;
  if ((!group_id && join_id !== undefined) || (input.to && input.from && Date.parse(input.from) > Date.parse(input.to))) invalid();
  const key = (room: PartnerNetworkRoom) => JSON.stringify([room.hostServerId, room.id, room.joinId, room.selfId]);
  const selected = group_id ? [resolveTaskGroup(rooms, group_id, join_id)] : rooms.filter(room => visible(room) || input.include_archived);
  selected.sort((left, right) => key(left) < key(right) ? -1 : key(left) === key(right) ? 0 : 1);
  const scope = networkHash([group_id ?? null, join_id ?? null, filters, selected.map(key)]);
  const mark = cursor?.match(/^(\d{1,16})\.(\d{1,9})\.(\d{1,16})\.([a-f0-9]{64})$/u);
  if (cursor && (!mark || mark[4] !== scope || Number(mark[2]) >= selected.length
    || !Number.isSafeInteger(Number(mark[1])) || !Number.isSafeInteger(Number(mark[3])))) invalid();
  const hits: { index: number; room: PartnerNetworkRoom; row: PartnerNetworkHistoryEntry }[] = [];
  let more = false;
  for (const [index, room] of selected.entries()) {
    // Rooms with an equal timestamp are ordered by the fixed membership list, then descending sequence.
    const sameTime = !mark ? undefined : index < Number(mark[2]) ? 0n
      : index === Number(mark[2]) ? BigInt(mark[3]!) : BigInt(Number.MAX_SAFE_INTEGER);
    const page = await read(room, create(PartnerNetworkHistoryQuerySchema, { selection: { case: "search", value: {
      query: input.query, authorId: authorId(room, input.author, !!group_id),
      mentionedActorId: input.mentions_actor_id ?? (input.mentions_me ? room.selfId : ""),
      scope: input.scope ?? "all", threadRootId: input.thread_root_id, hasMedia: input.has_media,
      fromMs: input.from ? BigInt(Date.parse(input.from)) : undefined, toMs: input.to ? BigInt(Date.parse(input.to)) : undefined,
      contextRadius: input.context_radius ?? 2, limit, beforeMs: mark ? BigInt(mark[1]!) : undefined, beforeSequenceAtMs: sameTime
    } } }));
    for (const row of page.history.entries) hits.push({ index, room: page.room, row });
    hits.sort((a, b) => Number(b.row.message!.createdAtMs - a.row.message!.createdAtMs)
      || a.index - b.index || Number(b.row.message!.sequence - a.row.message!.sequence));
    more ||= page.history.hasMore || hits.length > limit;
    hits.splice(limit);
  }
  const last = hits.at(-1);
  return { hits: hits.map(({ room, row }) => ({
    group_id: room.id, join_id: room.joinId, group_name: room.name, message: project(room, row),
    before: row.context.filter(m => m.sequence < row.message!.sequence).map(item => message(room, item)),
    after: row.context.filter(m => m.sequence > row.message!.sequence).map(item => message(room, item))
  })), next_cursor: more && last ? [last.row.message!.createdAtMs, last.index, last.row.message!.sequence, scope].join(".") : undefined };
}

export async function readTaskGroupHistory(name: GroupHistoryTool, args: unknown, rooms: PartnerNetworkRoom[], read: Read) {
  if (name === "list_groups") {
    const input = parsed(name, args);
    const query = input.query?.toLowerCase();
    const groups = rooms.filter(room => (visible(room) || input.include_archived)
      && (!query || [room.name, room.topic, room.description].some(text => text.toLowerCase().includes(query)))).map(details);
    return { groups, total: groups.length };
  }
  if (name === "search_group_messages") return search(parsed(name, args), rooms, read);
  const resolve = (input: z.infer<typeof queries.get_group>) => resolveTaskGroup(rooms, input.group_id, input.join_id);
  if (name === "get_group") {
    const room = resolve(parsed(name, args));
    return details((await read(room, create(PartnerNetworkHistoryQuerySchema, { selection: { case: "window", value: { limit: 1 } } }))).room);
  }
  if (name === "list_group_threads") {
    const input = parsed(name, args), room = resolve(input);
    const { before_seq, limit } = input;
    const page = await read(room, create(PartnerNetworkHistoryQuerySchema, { selection: { case: "threads",
      value: { beforeSequence: sequence(before_seq), limit: limit ?? 20 } } }));
    const threads = page.history.entries.map(entry => ({ thread_root_id: entry.message!.id, root_message: project(page.room, entry),
      last_reply_seq: String(entry.latestReply!.sequence), reply_count: Number(entry.replyCount), latest_reply: message(page.room, entry.latestReply!) }));
    return { group_id: room.id, join_id: room.joinId, group_name: page.room.name, threads,
      next_before_seq: page.history.hasMore ? threads.at(-1)?.last_reply_seq : undefined };
  }
  const q = parsed(name, args), room = resolve(q);
  if (q.message_ids && (q.before_seq || q.after_seq || q.around_message_id || q.around_seq || q.thread_root_id || q.include_threads)
    || q.around_message_id && q.around_seq || (q.around_message_id || q.around_seq) && (q.before_seq || q.after_seq)
    || q.thread_root_id && q.include_threads || q.before_seq && q.after_seq && BigInt(q.before_seq) <= BigInt(q.after_seq)) invalid();
  const page = await read(room, create(PartnerNetworkHistoryQuerySchema, { selection: { case: "window", value: {
    messageIds: q.message_ids, beforeSequence: sequence(q.before_seq), afterSequence: sequence(q.after_seq),
    threadRootId: q.thread_root_id, aroundMessageId: q.around_message_id, aroundSequence: sequence(q.around_seq),
    includeThreads: q.include_threads, limit: q.limit ?? 30
  } } }));
  const { entries, threadRoot, anchorSequence, hasMore } = page.history;
  const messages = entries.map(entry => project(page.room, entry));
  return { group_id: room.id, join_id: room.joinId, group_name: page.room.name, messages,
    mode: q.message_ids ? "ids" : anchorSequence !== undefined ? "around" : threadRoot ? "thread" : "timeline",
    anchor_seq: anchorSequence?.toString(), thread_root_id: threadRoot?.id, thread_root: threadRoot && message(page.room, threadRoot),
    has_more: hasMore, oldest_seq: messages[0]?.seq, newest_seq: messages.at(-1)?.seq,
    next_after_seq: hasMore && q.after_seq ? messages.at(-1)?.seq : undefined };
}
