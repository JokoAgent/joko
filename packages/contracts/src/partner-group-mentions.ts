import { inspectNetworkMentions, splitNetworkMentionSegments } from "./partner-network-mentions.js";

interface PartnerGroupMention { readonly all: boolean; readonly partnerIds: string[]; }

export interface PartnerGroupMentionMember {
  partnerId: string;
  name: string;
}

/** A mention picked from the candidate list; `label` is the text after `@`. */
export interface PartnerGroupTrackedMention {
  partnerId: string;
  label: string;
  /** UTF-16 offset of this occurrence's `@` in the draft. */
  start: number;
}

export interface PartnerGroupMentionQuery {
  /** Index of the `@`. */
  start: number;
  /** Text typed after `@`, up to the caret. */
  query: string;
}

/** 候选词最长这么多字；再长就当成普通正文，不再弹候选。 */
const MAX_MENTION_QUERY_CHARS = 32;

export const partnerGroupBroadcastLabels = ['所有人', '所有伙伴', '全員', '모두', 'everyone', 'all'] as const;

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

export function inspectPartnerGroupMentions(
  text: string,
  input: {
    members: readonly PartnerGroupMentionMember[];
    allLabels?: readonly string[];
    tracked?: readonly PartnerGroupTrackedMention[];
  },
) {
  const { mentions, ambiguousLabels } = inspectNetworkMentions(text, {
    members: input.members.map(member => ({ name: member.name, actorId: member.partnerId })),
    allLabels: input.allLabels ?? partnerGroupBroadcastLabels,
    tracked: input.tracked?.map(pick => ({ actorId: pick.partnerId, start: pick.start, label: pick.label }))
  }, true);
  return { mentions: { all: mentions.all, partnerIds: mentions.actorIds }, ambiguousLabels };
}

export function resolvePartnerGroupMentions(text: string, input: Parameters<typeof inspectPartnerGroupMentions>[1]): PartnerGroupMention {
  return inspectPartnerGroupMentions(text, input).mentions;
}

/** Move picks outside the replaced range and retire a pick when its token is edited. */
export function retainPartnerGroupTrackedMentions(
  before: string, after: string, tracked: readonly PartnerGroupTrackedMention[], selection: { start: number; end: number },
): PartnerGroupTrackedMention[] {
  let prefix = 0;
  while (prefix < selection.start && prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let oldEnd = before.length, newEnd = after.length;
  while (oldEnd > selection.end && newEnd > prefix && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  const delta = after.length - before.length;
  return tracked.flatMap(pick => {
    const end = pick.start + 1 + pick.label.length;
    if (end > prefix && pick.start < oldEnd) return [];
    const start = end <= prefix ? pick.start : pick.start + delta;
    return isMentionStart(after, start) && endsAtBoundary(pick.label, after[start + 1 + pick.label.length])
      ? [{ ...pick, start }] : [];
  });
}

/** The `@query` being typed right before the caret, if any. */
export function findPartnerGroupMentionQuery(text: string, caret: number): PartnerGroupMentionQuery | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const at = before.lastIndexOf('@');
  if (at < 0 || !isMentionStart(before, at)) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_MENTION_QUERY_CHARS || /\s/.test(query)) return null;
  return { start: at, query };
}

/** Keep roster order within each literal match rank. */
export function filterPartnerGroupMentionCandidates<T extends { name: string }>(
  query: string,
  candidates: readonly T[],
): T[] {
  const needle = query.normalize('NFKC').trim().toLowerCase();
  if (!needle) return [...candidates];
  const exact: T[] = [];
  const prefix: T[] = [];
  const inner: T[] = [];
  for (const candidate of candidates) {
    const name = candidate.name.normalize('NFKC').trim().toLowerCase();
    if (name === needle) exact.push(candidate);
    else if (name.startsWith(needle)) prefix.push(candidate);
    else if (name.includes(needle)) inner.push(candidate);
  }
  return [...exact, ...prefix, ...inner];
}

/** Replace `@query` (from `start` to `end`) with `@label ` and return the new caret. */
export function insertPartnerGroupMention(
  text: string,
  range: { start: number; end: number },
  label: string,
  tracked: readonly PartnerGroupTrackedMention[] = [],
  partnerId?: string,
): { text: string; caret: number; tracked: PartnerGroupTrackedMention[] } {
  const after = text.slice(range.end);
  const inserted = after.startsWith(' ') ? `@${label}` : `@${label} `;
  const caret = range.start + inserted.length + (after.startsWith(' ') ? 1 : 0);
  const next = text.slice(0, range.start) + inserted + after;
  const remaining = retainPartnerGroupTrackedMentions(text, next, tracked, range);
  if (partnerId) remaining.push({ partnerId, label, start: range.start });
  return { text: next, caret, tracked: remaining };
}

export interface PartnerGroupTextSegment {
  text: string;
  mention: boolean;
}

/** Split message text so `@name` tokens can be shown as mention chips. */
export function splitPartnerGroupMentionSegments(
  text: string,
  labels: readonly string[],
): PartnerGroupTextSegment[] {
  return splitNetworkMentionSegments(text, labels);
}
