import type { TimelineItemView } from "../model.js";
import { isInternalContinuationTimelineItem } from "../runtime-recovery.js";

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;

export const TIMELINE_NEAR_BOTTOM_THRESHOLD_PX = 100;

export function isTimelineNearBottom(distanceFromEnd: number, threshold = TIMELINE_NEAR_BOTTOM_THRESHOLD_PX): boolean {
  return Number.isFinite(distanceFromEnd) && distanceFromEnd <= threshold;
}

export interface TimelineViewportState {
  readonly anchorItemId?: string;
  readonly anchorOffset: number;
  readonly historyOwnerKey?: string;
  readonly following: boolean;
  readonly nearBottom?: boolean;
  readonly unreadCount: number;
  readonly knownItemIds: ReadonlySet<string>;
  readonly knownUnreadItemIds: ReadonlySet<string>;
  readonly maximumSequence?: bigint;
}

/**
 * Ephemeral viewport memory. The exact service/session generation key is
 * supplied by the owner so remounts cannot leak scroll/follow state.
 */
export class TimelineViewportStore {
  readonly #states = new Map<string, TimelineViewportState>();

  restore(ownerKey: string, items: readonly TimelineItemView[], loadingHistoryOwnerKey?: string): TimelineViewportState {
    const stored = this.#states.get(ownerKey);
    const currentIds = new Set(items.map((item) => item.id));
    const currentUnreadIds = timelineUnreadItemIds(items);
    const currentMaximum = maximumTimelineSequence(items);
    if (stored === undefined) {
      const initial: TimelineViewportState = {
        anchorOffset: 0,
        following: true,
        unreadCount: 0,
        knownItemIds: currentIds,
        knownUnreadItemIds: currentUnreadIds,
        ...(currentMaximum === undefined ? {} : { maximumSequence: currentMaximum })
      };
      this.#states.set(ownerKey, initial);
      return cloneTimelineViewportState(initial);
    }

    const added = countUnreadTimelineItems(stored.knownUnreadItemIds, stored.maximumSequence, items, stored.following);
    const maximumSequence = maximumBigInt(stored.maximumSequence, currentMaximum);
    const landAtLatest = stored.following || stored.nearBottom === true || added > 0;
    const loadingSameHistory = !landAtLatest && loadingHistoryOwnerKey !== undefined && loadingHistoryOwnerKey === stored.historyOwnerKey;
    const anchorItemId = !landAtLatest && stored.anchorItemId !== undefined && (items.length === 0 || currentIds.has(stored.anchorItemId) || loadingSameHistory)
      ? stored.anchorItemId
      : undefined;
    const restored: TimelineViewportState = {
      ...(anchorItemId === undefined ? {} : { anchorItemId }),
      anchorOffset: anchorItemId === undefined ? 0 : stored.anchorOffset,
      historyOwnerKey: stored.historyOwnerKey,
      following: landAtLatest,
      nearBottom: landAtLatest,
      unreadCount: landAtLatest ? 0 : stored.unreadCount,
      knownItemIds: currentIds,
      knownUnreadItemIds: currentUnreadIds,
      ...(maximumSequence === undefined ? {} : { maximumSequence })
    };
    this.#states.set(ownerKey, restored);
    return cloneTimelineViewportState(restored);
  }

  save(ownerKey: string, viewport: Pick<TimelineViewportState, "anchorItemId" | "anchorOffset" | "historyOwnerKey" | "following" | "nearBottom" | "unreadCount">, items: readonly TimelineItemView[]): void {
    const previous = this.#states.get(ownerKey);
    const currentMaximum = maximumTimelineSequence(items);
    const maximumSequence = maximumBigInt(previous?.maximumSequence, currentMaximum);
    const nearBottom = viewport.following || viewport.nearBottom === true;
    this.#states.set(ownerKey, {
      ...(viewport.anchorItemId === undefined ? {} : { anchorItemId: viewport.anchorItemId }),
      anchorOffset: viewport.anchorOffset,
      historyOwnerKey: viewport.historyOwnerKey,
      following: viewport.following,
      nearBottom,
      unreadCount: viewport.following ? 0 : viewport.unreadCount,
      knownItemIds: new Set(items.map((item) => item.id)),
      knownUnreadItemIds: timelineUnreadItemIds(items),
      ...(maximumSequence === undefined ? {} : { maximumSequence })
    });
  }
}

export function repairStreamingMarkdown(markdown: string): string {
  if (markdown.length === 0) return markdown;
  const fence = scanOpenFence(markdown);
  if (fence.open) return markdown.endsWith("\n") ? `${markdown}${fence.marker}` : `${markdown}\n${fence.marker}`;
  if (hasUnclosedInlineCode(fence.outside)) return markdown;

  let repaired = markdown
    .replace(/!\[([^\]\n]*)\]\([^\)\n]*$/, "$1")
    .replace(/!\[([^\]\n]*)$/, "$1")
    .replace(/(^|[^!\\])\[([^\]\n]*)\]\([^\)\n]*$/, "$1$2");
  repaired = balanceTrailingEmphasis(repaired, "**");
  return balanceTrailingEmphasis(repaired, "*");
}

export function streamingMarkdownThrottleDelay(now: number, lastEmission: number, intervalMs = 100): number {
  return Math.max(0, intervalMs - Math.max(0, now - lastEmission));
}

export function streamingMarkdownRenderValue(latest: string, throttled: string, streaming: boolean): string {
  return streaming ? throttled : latest;
}

export function resolveTimelineFollowingOnScroll({
  wasFollowing,
  distanceFromEnd,
  scrollDelta,
  threshold = 100,
  directionDeadZone = 1
}: {
  readonly wasFollowing: boolean;
  readonly distanceFromEnd: number;
  readonly scrollDelta: number;
  readonly threshold?: number;
  readonly directionDeadZone?: number;
}): boolean {
  if (distanceFromEnd >= threshold) {
    if (!wasFollowing) return false;
    return scrollDelta >= -directionDeadZone;
  }
  if (wasFollowing) return true;
  return scrollDelta > directionDeadZone;
}

export function resolveTimelineResizeScrollTop({
  following,
  currentScrollTop,
  scrollHeight,
  clientHeight,
  anchorOffsetDelta
}: {
  readonly following: boolean;
  readonly currentScrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly anchorOffsetDelta: number;
}): number {
  if (following) return Math.max(0, scrollHeight - clientHeight);
  if (Math.abs(anchorOffsetDelta) < 0.5) return currentScrollTop;
  return Math.max(0, currentScrollTop + anchorOffsetDelta);
}

export function resolveTimelineReplyPin(scrollHeight: number, clientHeight: number, currentTop: number, viewportTop: number,
  reply?: { readonly top: number; readonly bottom: number; readonly questionTop?: number }, bottomInset = 0): { readonly top: number; readonly atReplyStart: boolean } {
  const maximum = Math.max(0, scrollHeight - clientHeight), padding = 16, minimumOpening = 120;
  const readable = clientHeight - (Number.isFinite(bottomInset) ? Math.max(0, bottomInset) : 0) - padding;
  if (reply && readable > 0) {
    const lead = reply.top - (reply.questionTop ?? NaN);
    const keepQuestion = readable > minimumOpening && lead >= 0 && lead <= readable - minimumOpening;
    const target = keepQuestion ? reply.questionTop! : reply.top;
    if (reply.bottom - target > readable) {
      const start = Math.max(0, Math.round(currentTop + target - viewportTop - padding));
      if (start < maximum) return { top: start, atReplyStart: true };
    }
  }
  return { top: maximum, atReplyStart: false };
}

export function shouldLoadEarlierTimeline({
  scrollTop,
  hasEarlier,
  loading,
  threshold = 56
}: {
  readonly scrollTop: number;
  readonly hasEarlier: boolean;
  readonly loading: boolean;
  readonly threshold?: number;
}): boolean {
  return hasEarlier && !loading && scrollTop <= threshold;
}

export function countUnreadTimelineItems(
  previousIds: ReadonlySet<string>,
  previousMaximumSequence: bigint | undefined,
  items: readonly TimelineItemView[],
  following: boolean
): number {
  if (following || previousIds.size === 0 || previousMaximumSequence === undefined) return 0;
  const messages: TimelineItemView[] = [];
  const currentIds = new Set<string>();
  for (const item of items) {
    const id = timelineUnreadItemIdentity(item);
    if (currentIds.has(id)) continue;
    currentIds.add(id);
    messages.push(item);
  }
  let lastSeenIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (item !== undefined && previousIds.has(timelineUnreadItemIdentity(item))) {
      lastSeenIndex = index;
      break;
    }
  }
  // An unrelated replacement window cannot establish which rows arrived at
  // the live edge. Its contents become the next baseline without guessing.
  if (lastSeenIndex < 0) return 0;
  let added = 0;
  for (let index = lastSeenIndex + 1; index < messages.length; index += 1) {
    const item = messages[index];
    if (item === undefined || item.sequence <= previousMaximumSequence || !isUnreadTimelineMessage(item)) continue;
    const id = timelineUnreadItemIdentity(item);
    if (!previousIds.has(id)) added += 1;
  }
  return added;
}

/** Logical message identities are independent of virtualized row anchors. */
export function timelineUnreadItemIds(items: readonly TimelineItemView[]): ReadonlySet<string> {
  return new Set(items.map(timelineUnreadItemIdentity));
}

function timelineUnreadItemIdentity(item: TimelineItemView): string {
  if (item.kind === "assistant" || item.kind === "user") return JSON.stringify(["message", item.messageId ?? item.id]);
  if (item.kind === "interaction" && item.interaction !== undefined) return JSON.stringify(["interaction", item.interaction.id]);
  return JSON.stringify(["activity", item.id]);
}

function isUnreadTimelineMessage(item: TimelineItemView): boolean {
  if (item.inlinePlan !== undefined || isInternalContinuationTimelineItem(item)) return false;
  if (item.kind === "assistant") return true;
  if (item.kind === "user") return item.localUserInput !== true;
  return item.kind === "interaction" && (item.interaction?.kind === "question" || item.interaction?.kind === "plan");
}

export function maximumTimelineSequence(items: readonly TimelineItemView[]): bigint | undefined {
  let maximum: bigint | undefined;
  for (const item of items) if (maximum === undefined || item.sequence > maximum) maximum = item.sequence;
  return maximum;
}

export function timelineJumpBehavior(reducedMotion: boolean): ScrollBehavior {
  return reducedMotion ? "auto" : "smooth";
}

/** Merge a search-loaded historical window with the live recent projection. */
export function mergeTimelineWindows(
  recent: readonly TimelineItemView[],
  historical: readonly TimelineItemView[]
): readonly TimelineItemView[] {
  if (historical.length === 0) return recent;
  const byId = new Map<string, TimelineItemView>();
  for (const item of historical) byId.set(item.id, item);
  // Current content and terminal state win; an older page can still supply the
  // first activity anchor and observed time facts missing from a reduced window.
  for (const item of recent) {
    const previous = byId.get(item.id);
    const tool = previous !== undefined && (item.kind === "tool" || item.kind === "toolResult")
      && (previous.kind === "tool" || previous.kind === "toolResult") && item.tool?.id === previous.tool?.id;
    const thinking = previous?.kind === "thinking" && item.kind === "thinking"
      && item.messageId !== undefined && item.contentIndex !== undefined
      && item.messageId === previous.messageId && item.contentIndex === previous.contentIndex;
    if (!previous || !tool && !thinking) { byId.set(item.id, item); continue; }
    const first = previous.sequence < item.sequence ? previous : item;
    const endedAt = tool ? maximumActivityTimestamp(item.endedAt, previous.endedAt) : undefined;
    const lastActivityAt = thinking ? maximumActivityTimestamp(item.lastActivityAt, previous.lastActivityAt) : undefined;
    byId.set(item.id, { ...item, sequence: first.sequence, createdAt: first.createdAt,
      ...(endedAt === undefined ? {} : { endedAt }), ...(lastActivityAt === undefined ? {} : { lastActivityAt }) });
  }
  return [...byId.values()].sort((left, right) => {
    if (left.sequence !== right.sequence) return left.sequence < right.sequence ? -1 : 1;
    return left.id.localeCompare(right.id);
  });
}

function maximumActivityTimestamp(left: number | undefined, right: number | undefined): number | undefined {
  const values = [left, right].filter((value): value is number => value !== undefined && Number.isFinite(value));
  return values.length ? Math.max(...values) : undefined;
}

function cloneTimelineViewportState(state: TimelineViewportState): TimelineViewportState {
  return { ...state, knownItemIds: new Set(state.knownItemIds), knownUnreadItemIds: new Set(state.knownUnreadItemIds) };
}

function maximumBigInt(left: bigint | undefined, right: bigint | undefined): bigint | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left > right ? left : right;
}

function scanOpenFence(markdown: string): { readonly open: boolean; readonly marker: string; readonly outside: string } {
  let marker = "";
  const outside: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = FENCE_LINE.exec(line);
    if (match !== null) {
      const candidate = match[1] ?? "";
      if (marker === "") {
        marker = candidate;
        continue;
      }
      if (candidate[0] === marker[0] && candidate.length >= marker.length && /^[ \t]*$/.test(match[2] ?? "")) {
        marker = "";
      }
      continue;
    }
    if (marker === "") outside.push(line);
  }
  return { open: marker !== "", marker, outside: outside.join("\n") };
}

function hasUnclosedInlineCode(markdown: string): boolean {
  let count = 0;
  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] === "`" && !isEscaped(markdown, index)) count += 1;
  }
  return count % 2 === 1;
}

function balanceTrailingEmphasis(markdown: string, delimiter: "**" | "*"): string {
  const scan = scanEmphasis(markdown, delimiter);
  if (scan.mixed || scan.count % 2 === 0 || scan.last < 0) return markdown;
  const trailing = markdown.slice(scan.last + delimiter.length);
  if (trailing.length === 0 || !trailing.trim() || trailing.includes("\n") || trailing.includes("`") || /^\s/.test(trailing)) return markdown;
  return `${markdown}${delimiter}`;
}

function scanEmphasis(markdown: string, delimiter: "**" | "*"): { readonly count: number; readonly last: number; readonly mixed: boolean } {
  let count = 0;
  let last = -1;
  let mixed = false;
  for (let index = 0; index < markdown.length;) {
    if (markdown[index] !== "*" || isEscaped(markdown, index)) {
      index += 1;
      continue;
    }
    let end = index;
    while (markdown[end] === "*") end += 1;
    const length = end - index;
    if (length >= 3) mixed = true;
    else if (delimiter === "**" && length === 2) {
      count += 1;
      last = index;
    } else if (delimiter === "*" && length === 1 && !isListMarker(markdown, index)) {
      count += 1;
      last = index;
    }
    index = end;
  }
  return { count, last, mixed };
}

function isEscaped(value: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function isListMarker(value: string, index: number): boolean {
  if (value[index + 1] !== " " && value[index + 1] !== "\t") return false;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    if (value[cursor] === "\n") return true;
    if (value[cursor] !== " " && value[cursor] !== "\t") return false;
  }
  return true;
}
