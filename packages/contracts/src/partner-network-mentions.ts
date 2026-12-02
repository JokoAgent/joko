/**
 * 群聊输入框里的 @ 点名：纯文本解析，不依赖 React 与 IPC。
 *
 * 输入框是普通 textarea，点名以 `@名字 ` 的形式留在正文里。发送时以正文为准重新解析
 * （手打的 `@小满` 与从候选里选的效果一致）。选择候选时记下的 actorId 用于消歧，
 * 成员离群后仍保留显式目标，由宿主拒绝失效目标。宿主按解析结果决定谁回答
 * （the group mention contract §4.1）。
 */
interface NetworkMention { readonly all: boolean; readonly allPartners: boolean; readonly actorIds: string[]; }

/** Older room authorities could positively grant companion broadcasts before advertising support separately. */
export function supportsNetworkMentionAudiences(room: { readonly supportsMentionAudiences: boolean; readonly allowMentionAllPartners: boolean }): boolean {
  return room.supportsMentionAudiences || room.allowMentionAllPartners;
}

export interface NetworkMentionMember {
  actorId: string;
  name: string;
  /** The authority's undecorated name, so an existing @name still resolves. */
  displayName?: string;
  nickname?: string | null;
}

/** A mention picked from the candidate list; `label` is the text after `@`. */
export interface NetworkTrackedMention {
  actorId: string;
  label: string;
  replyAuthor?: true;
  /** UTF-16 index of this picked token's `@` in the untrimmed draft. */
  start: number;
}

export interface NetworkMentionQuery {
  /** Index of the `@`. */
  start: number;
  /** Text typed after `@`, up to the caret. */
  query: string;
}

/** 候选词最长这么多字；再长就当成普通正文，不再弹候选。 */
const MAX_MENTION_QUERY_CHARS = 32;

/** `@` 紧跟在这些字符后面时是邮箱或标识符的一部分，不是点名。 */
const WORD_BEFORE_AT = /[A-Za-z0-9._%+-]/;
const LATIN_WORD_CHAR = /[A-Za-z0-9_]/;

function isMentionStart(text: string, at: number): boolean {
  return at === 0 || !WORD_BEFORE_AT.test(text[at - 1] ?? '');
}

/**
 * 中文名后面常常直接接正文（「@小满帮我查一下」），所以名字不要求后面跟空格；
 * 只有以拉丁字母或数字结尾的名字才要求词边界，免得 `@Anna` 被当成 `@Ann`。
 */
function endsAtBoundary(label: string, next: string | undefined): boolean {
  if (next === undefined) return true;
  const last = label[label.length - 1] ?? '';
  return !(LATIN_WORD_CHAR.test(last) && LATIN_WORD_CHAR.test(next));
}

interface LabelEntry {
  label: string;
  audience?: "people" | "partners";
  actorIds: string[];
  aliasIds?: string[];
}

interface NetworkMentionInput {
  members: readonly NetworkMentionMember[];
  allLabels: readonly string[];
  allPartnerLabels?: readonly string[];
  tracked?: readonly NetworkTrackedMention[];
}

function buildLabelEntries(input: NetworkMentionInput): LabelEntry[] {
  const byLabel = new Map<string, LabelEntry>();
  for (const [labels, audience] of [[input.allLabels, "people"], [input.allPartnerLabels ?? [], "partners"]] as const) {
    for (const raw of labels) {
      const label = raw.trim();
      if (label) byLabel.set(label, { label, audience, actorIds: [] });
    }
  }
  for (const member of input.members) {
    const name = member.name.trim();
    for (const raw of [name, member.nickname || member.displayName || ""]) {
      const label = raw.trim();
      if (!label || byLabel.get(label)?.audience) continue;
      const entry: LabelEntry = byLabel.get(label) ?? { label, actorIds: [] };
      const owners = label === name ? entry.actorIds : (entry.aliasIds ??= []);
      if (!owners.includes(member.actorId)) owners.push(member.actorId);
      byLabel.set(label, entry);
    }
  }
  return [...byLabel.values()].sort((a, b) => b.label.length - a.label.length);
}

interface MentionToken {
  start: number;
  end: number;
  entry: LabelEntry;
}

function validPick(text: string, pick: NetworkTrackedMention): boolean {
  const label = pick.label.trim();
  return !!label && pick.start >= 0 && text.startsWith(`@${label}`, pick.start) && isMentionStart(text, pick.start)
    && endsAtBoundary(label, text[pick.start + label.length + 1]);
}

/** A longer typed name, including a name containing @, cannot consume a picked identity. */
function scanMentionTokens(text: string, entries: readonly LabelEntry[], tracked: readonly NetworkTrackedMention[] = [], foldBroadcasts = false): MentionToken[] {
  const tokens: MentionToken[] = [];
  const picked = tracked.filter(pick => validPick(text, pick)).sort((a, b) => a.start - b.start || b.label.length - a.label.length);
  let cursor = 0;
  let index = text.indexOf('@');
  while (index >= 0) {
    while (cursor < picked.length && picked[cursor]!.start < index) cursor++;
    const pick = picked[cursor];
    let entry: LabelEntry | undefined;
    if (pick?.start === index) {
      entry = { label: pick.label.trim(), actorIds: [pick.actorId] };
    } else if (isMentionStart(text, index)) {
      entry = entries.find(candidate => {
        const end = index + 1 + candidate.label.length;
        return (!pick || end <= pick.start) && endsAtBoundary(candidate.label, text[end]) &&
          (text.startsWith(candidate.label, index + 1) || foldBroadcasts && candidate.audience !== undefined &&
            text.slice(index + 1, end).toLowerCase() === candidate.label.toLowerCase());
      });
    }
    const next = index + 1 + (entry?.label.length ?? 0);
    if (entry) tokens.push({ start: index, end: next, entry });
    index = text.indexOf('@', next);
  }
  return tokens;
}

export function inspectNetworkMentions(text: string, input: NetworkMentionInput, foldBroadcasts = false) {
  const entries = buildLabelEntries(input);
  const actorIds: string[] = [];
  const ambiguous = new Set<string>();
  let all = false, allPartners = false;
  for (const { entry } of scanMentionTokens(text, entries, input.tracked, foldBroadcasts)) {
    if (entry.audience === "people") all = true;
    if (entry.audience === "partners") allPartners = true;
    const owners = entry.actorIds.length ? entry.actorIds : entry.aliasIds ?? [];
    if (owners.length > 1) ambiguous.add(entry.label);
    else if (owners[0] && !actorIds.includes(owners[0])) actorIds.push(owners[0]);
  }
  return { mentions: { all, allPartners, actorIds }, ambiguousLabels: [...ambiguous] };
}

export function resolveNetworkMentions(text: string, input: NetworkMentionInput): NetworkMention {
  return inspectNetworkMentions(text, input).mentions;
}

/** Move intact picked tokens with a text edit; forget tokens the edit replaces. */
export function retainNetworkTrackedMentions(
  previousText: string,
  text: string,
  input: {
    members: readonly NetworkMentionMember[];
    allLabels: readonly string[];
    allPartnerLabels?: readonly string[];
    tracked: readonly NetworkTrackedMention[];
    /** Previous selection start (or new caret after deletion) disambiguates identical tokens. */
    editStart?: number;
    /** Selected text is replaced even when its characters also match the new suffix. */
    editEnd?: number;
  },
): NetworkTrackedMention[] {
  const prefixLimit = Math.min(previousText.length, text.length, Math.max(0, input.editStart ?? previousText.length));
  let prefix = 0;
  while (prefix < prefixLimit && previousText[prefix] === text[prefix]) prefix++;
  let previousEnd = previousText.length, nextEnd = text.length;
  const suffixLimit = Math.max(prefix, input.editEnd ?? prefix);
  while (previousEnd > suffixLimit && nextEnd > prefix && previousText[previousEnd - 1] === text[nextEnd - 1]) {
    previousEnd--; nextEnd--;
  }
  const delta = text.length - previousText.length;
  const tracked = input.tracked.flatMap(mention => {
    if (mention.start + 1 + mention.label.trim().length <= prefix) return [mention];
    if (mention.start >= previousEnd) return [{ ...mention, start: mention.start + delta }];
    return []; // This particular token was edited or deleted, even if a namesake remains.
  });
  return tracked.filter(mention => validPick(text, mention));
}

/** The `@query` being typed right before the caret, if any. */
export function findNetworkMentionQuery(text: string, caret: number, members: readonly { name: string }[] = []): NetworkMentionQuery | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const at = before.lastIndexOf('@');
  if (at < 0 || !isMentionStart(before, at)) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_MENTION_QUERY_CHARS || /\s/.test(query)) {
    const prefix = query.normalize('NFKC').toLowerCase();
    if (/\s$/u.test(query) || !members.some(member => member.name.normalize('NFKC').trim().toLowerCase().startsWith(prefix))) return null;
  }
  return { start: at, query };
}

/** Case-insensitive match; names starting with the query come first. */
export function filterNetworkMentionCandidates<T extends { name: string }>(
  query: string,
  candidates: readonly T[],
): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...candidates];
  const prefix: T[] = [];
  const inner: T[] = [];
  for (const candidate of candidates) {
    const name = candidate.name.toLocaleLowerCase();
    if (name.startsWith(needle)) prefix.push(candidate);
    else if (name.includes(needle)) inner.push(candidate);
  }
  return [...prefix, ...inner];
}

/** Replace `@query` (from `start` to `end`) with `@label ` and return the new caret. */
export function insertNetworkMention(
  text: string,
  range: { start: number; end: number },
  label: string,
): { text: string; caret: number } {
  const after = text.slice(range.end);
  const inserted = after.startsWith(' ') ? `@${label}` : `@${label} `;
  const caret = range.start + inserted.length + (after.startsWith(' ') ? 1 : 0);
  return { text: text.slice(0, range.start) + inserted + after, caret };
}

/** A picker replaces the active query. A timeline or menu pick otherwise appends to the draft. */
export function pickNetworkMention(
  draft: string, queryRange: { start: number; end: number } | undefined, label: string, actorId: string | undefined,
  input: Parameters<typeof retainNetworkTrackedMentions>[2]
) {
  const text = queryRange || !draft || /\s$/u.test(draft) ? draft : draft + " ";
  const range = queryRange ?? { start: text.length, end: text.length };
  const result = insertNetworkMention(text, range, label);
  const tracked = retainNetworkTrackedMentions(text, result.text, { ...input, editStart: range.start, editEnd: range.end });
  if (actorId) tracked.push({ actorId, label, start: range.start });
  return { ...result, tracked };
}

/** Replacing a quote changes only its intact, automatically inserted addressee. */
export function quoteNetworkAuthor(text: string, tracked: readonly NetworkTrackedMention[], author?: NetworkMentionMember) {
  const previous = tracked.find(pick => pick.replyAuthor && pick.start === 0 && validPick(text, pick));
  const label = author?.name.trim();
  if (!previous && !label) return undefined;
  let end = previous ? previous.label.length + 1 : 0;
  if (previous && text[end] === " ") end++;
  const result = label ? insertNetworkMention(text, { start: 0, end }, label) : { text: text.slice(end), caret: 0 };
  const offset = result.text.length - text.length;
  const picks = tracked.filter(pick => pick !== previous).map(pick => ({ ...pick, start: pick.start + offset }));
  if (author && label) picks.unshift({ actorId: author.actorId, label, start: 0, replyAuthor: true });
  return { ...result, tracked: picks };
}

export interface NetworkTextSegment {
  text: string;
  mention: boolean;
}

/** Split message text so `@name` tokens can be shown as mention chips. */
export function splitNetworkMentionSegments(
  text: string,
  labels: readonly string[],
): NetworkTextSegment[] {
  const entries = [...new Set(labels.map((label) => label.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((label) => ({ label, all: false, actorIds: [] }));
  const segments: NetworkTextSegment[] = [];
  let cursor = 0;
  for (const token of scanMentionTokens(text, entries)) {
    if (token.start > cursor) segments.push({ text: text.slice(cursor, token.start), mention: false });
    segments.push({ text: text.slice(token.start, token.end), mention: true });
    cursor = token.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mention: false });
  return segments;
}
