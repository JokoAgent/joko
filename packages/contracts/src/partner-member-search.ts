import { filterPartnerGroupMentionCandidates } from "./partner-group-mentions.js";
import type { PartnerNetworkActor, PartnerNetworkExecution, PartnerNetworkMessage, PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import { canMentionEveryoneInNetwork, partnerNetworkActorName } from "./partner-network.js";

type Reading = Pick<typeof import("pinyin-pro"), "match" | "pinyin">;

function createReadingMatcher({ match, pinyin }: Reading) {
  const readings = new Map<string, readonly string[]>();
  return (name: string, query: string) => {
    if (!/\p{Script=Han}/u.test(name)) return false;
    let terms = readings.get(name);
    if (!terms) {
      const syllables = pinyin(name, { type: "array", toneType: "none", surname: "head", v: true, nonZh: "consecutive" });
      terms = [syllables.join(""), syllables.map(value => value[0]).join("")];
      readings.set(name, terms);
    }
    return terms.some(term => term.includes(query)) || match(name, query, { continuous: true, precision: "start" }) !== null;
  };
}

/** Search only the supplied roster. The displayed spelling and the selected identity stay paired. */
export function createPartnerMemberSearch<T extends { name: string }>(
  reading: Reading, members: readonly T[], displayName?: (member: T) => string
) {
  const roster = members.map(member => ({
    member, name: (displayName?.(member) ?? member.name).normalize("NFKC").trim().toLowerCase(),
    original: member.name.normalize("NFKC").trim().toLowerCase()
  }));
  const matchesReading = createReadingMatcher(reading);
  return (query: string): T[] => {
    const needle = query.normalize("NFKC").trim().toLowerCase();
    if (!needle) return [...members];
    const literal = filterPartnerGroupMentionCandidates(needle, roster);
    const selected = new Set(literal);
    const phonetic = needle.replaceAll("ü", "v");
    const usePinyin = /^[a-z]+$/u.test(phonetic);
    const byReading: T[] = [], byOriginal: T[] = [];
    for (const row of roster) {
      if (selected.has(row)) continue;
      if (usePinyin && matchesReading(row.name, phonetic)) byReading.push(row.member);
      else if (displayName && row.original.includes(needle)) byOriginal.push(row.member);
    }
    return [...literal.map(row => row.member), ...byReading, ...byOriginal];
  };
}

type MentionContext = {
  room: PartnerNetworkRoom;
  /** Only the current room and thread snapshot from the authority. */
  executions?: readonly PartnerNetworkExecution[];
  messages: readonly PartnerNetworkMessage[];
  thread: string;
  quoteId?: string;
};

function normalize(text: string) {
  return text.normalize("NFKC").trim().toLowerCase();
}

function mentionsName(text: string, label: string) {
  if (!/^[a-z0-9_.\s-]+$/u.test(label)) return text.includes(label);
  for (let at = text.indexOf(label); at >= 0; at = text.indexOf(label, at + 1)) {
    if (!/[a-z0-9_]/u.test(text[at - 1] ?? "") && !/[a-z0-9_]/u.test(text[at + label.length] ?? "")) return true;
  }
  return false;
}

/** Suggestions never add recipients. Only explicit picks and the send parser resolve an audience. */
function mentionRanks({ room, executions, messages, thread, quoteId }: MentionContext, joined: readonly PartnerNetworkActor[]) {
  const ranks = new Map<string, number>();
  const limit = thread ? 8 : 6;
  const eligible = new Set(joined.map(actor => actor.id));
  if (room.assistantId) eligible.add(room.assistantId);
  const suggest = (id?: string) => {
    if (id && id !== room.selfId && eligible.has(id) && ranks.size < limit && !ranks.has(id)) ranks.set(id, ranks.size);
  };
  const visible = messages.filter(row => !row.deleted && (!row.kind || row.kind === "message" || row.kind === "thread-share")
    && (row.threadRootId === thread || thread && row.id === thread));
  const byId = new Map(visible.map(row => [row.id, row]));
  if (quoteId) suggest(byId.get(quoteId)?.authorId);
  for (const job of executions ?? []) {
    if (job.roomId === room.id && (job.status === "running" || job.status === "queued")) suggest(job.actorId);
  }
  const recent = visible.filter(row => row.threadRootId === thread).slice(thread ? -50 : -20).reverse();
  for (const row of recent) {
    suggest(row.authorId);
    row.mentions.forEach(suggest);
    if (row.quoteId) suggest(byId.get(row.quoteId)?.authorId);
    if (!thread && row.threadPreview?.rootId === row.id) suggest(row.threadPreview.authorId);
  }
  const root = thread ? byId.get(thread) : undefined;
  if (root) {
    suggest(root.authorId);
    root.mentions.forEach(suggest);
  }
  if (ranks.size === limit) return ranks;

  // A namesake, including the viewer, makes a plain-text hint ambiguous.
  const unique = new Map<string, string | undefined>();
  for (const member of joined) {
    for (const name of [member.nickname, member.name].map(normalize)) {
      if (Array.from(name).length >= 2) unique.set(name, unique.has(name) && unique.get(name) !== member.id ? undefined : member.id);
    }
  }
  const subjects = thread ? [root?.topicTitle, root?.text] : [room.name];
  for (const row of recent.slice(0, thread ? 3 : 5)) subjects.push(row.topicTitle, row.text);
  for (const text of subjects) {
    if (!text || ranks.size === limit) continue;
    const subject = normalize(text);
    for (const [label, id] of unique) {
      if (id && !ranks.has(id) && mentionsName(subject, label)) suggest(id);
      if (ranks.size === limit) break;
    }
  }
  return ranks;
}

type MemberHint = "assistant" | "owned" | "companion" | "owner" | "admin" | "recent" | "thread";

export type NetworkMentionOption =
  | { kind: "member"; actorId: string; label: string; hint: MemberHint | undefined }
  | { kind: "partners" | "everyone"; label: string };

export function createNetworkMentionSearch(reading: Reading, context: MentionContext, labels: { allPartners: string; everyone: string }) {
  const { room } = context;
  const joined = room.members.filter(actor => actor.state === "joined");
  const ranks = mentionRanks(context, joined);
  const matchesReading = createReadingMatcher(reading);
  type Candidate = { actorId: string; label: string; hint: MemberHint | undefined; tier: number;
    base: string; full: string; alias: string; owner: string };
  const roster: Candidate[] = joined.filter(actor => actor.id !== room.selfId).map(actor => {
    const owner = actor.kind === "partner" ? room.members.find(person => person.id === actor.ownerId) : undefined;
    const label = partnerNetworkActorName(actor, room);
    const tier = actor.kind === "partner" && actor.ownerId === room.selfId ? 1 : ranks.has(actor.id) ? 2 :
      actor.kind === "partner" ? 3 : actor.role === "owner" ? 4 : actor.role === "admin" ? 5 : 6;
    const hint: MemberHint | undefined = actor.kind === "partner" ? actor.ownerId === room.selfId ? "owned" : "companion"
      : actor.role === "owner" || actor.role === "admin" ? actor.role : ranks.has(actor.id) ? context.thread ? "thread" : "recent" : undefined;
    return { actorId: actor.id, label, hint, base: normalize(actor.nickname || actor.name), full: normalize(label),
      alias: actor.nickname ? normalize(actor.name) : "", owner: normalize(owner?.nickname || owner?.name || ""), tier };
  });
  if (room.assistantId) roster.unshift({ actorId: room.assistantId, label: "Joko", hint: "assistant", base: "joko", full: "joko", alias: "", owner: "", tier: 0 });
  const broadcasts: NetworkMentionOption[] = [];
  if (room.allowMentionAllPartners) broadcasts.push({ kind: "partners", label: labels.allPartners });
  if (canMentionEveryoneInNetwork(room)) broadcasts.push({ kind: "everyone", label: labels.everyone });

  return (query: string): NetworkMentionOption[] => {
    const needle = normalize(query);
    const phonetic = needle.replaceAll("ü", "v");
    const useReading = /^[a-z]+$/u.test(phonetic);
    const sound = (value: string) => useReading && matchesReading(value, phonetic);
    const match = ({ base, full, alias, owner }: Candidate) => {
      if (base === needle || full === needle) return 0;
      if (base.startsWith(needle) || full.startsWith(needle)) return 1;
      if (base.includes(needle)) return 2;
      if (sound(base)) return 3;
      if (alias.startsWith(needle)) return 4;
      if (alias.includes(needle) || sound(alias)) return 5;
      if (full.includes(needle) || owner.includes(needle) || sound(owner)) return 6;
      return -1;
    };
    const options: { option: NetworkMentionOption; section: number; priority: number; order: number; quality: number }[] = [];
    for (const row of roster) {
      const { actorId, label, tier } = row;
      const option = { kind: "member", actorId, label, hint: row.hint } as const;
      const rank = ranks.get(actorId);
      if (!needle) {
        const section = rank !== undefined ? 0 : tier <= 1 ? 1 : tier === 3 ? 3 : 5;
        options.push({ option, section, priority: rank ?? tier, order: 0, quality: 0 });
        continue;
      }
      const quality = match(row);
      if (quality < 0) continue;
      // Exact matches outrank all hints. Owner-only matches follow every direct name.
      const section = quality === 0 ? 0 : quality === 6 ? 3 : tier <= 2 ? 1 : 2;
      const priority = section === 2 ? quality : tier;
      const order = section === 2 ? tier : rank ?? ranks.size;
      options.push({ option, section, priority, order, quality });
    }
    for (const option of broadcasts) {
      if (!normalize(option.label).includes(needle)) continue;
      options.push({ option, section: needle ? 4 : option.kind === "partners" ? 2 : 4, priority: 0, order: 0, quality: 0 });
    }
    return options.sort((a, b) => a.section - b.section || a.priority - b.priority || a.order - b.order || a.quality - b.quality).map(row => row.option);
  };
}
