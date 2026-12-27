import {
  matchesTaskListStatus,
  matchExplicitConversationSearchText,
  parseConversationSearchQuery
} from "@joko/contracts";
import type {
  SessionMessageSearchFiltersView,
  SessionMessageSearchMatchView,
  SessionMessageSearchScopeView,
  SessionView,
  TargetView
} from "../model.js";
import type { MessageSearchSortPreference } from "../local-state.js";
import { foldSearchText, fuzzySidebarMatch, type SidebarFuzzyMatch } from "./coding-ui-behavior.js";

export type ConversationSearchSort = MessageSearchSortPreference;
export const CONVERSATION_SEARCH_RESULT_LIMIT = 24;

export type ConversationSearchStatusFilter = "active" | "archived" | "all";
export type ConversationSearchLastActivityFilter = "1d" | "3d" | "7d" | "30d" | "all";

/**
 * Capability-neutral local filters for conversation search.
 * Backends and targets are discovered at runtime instead of being named here.
 */
export interface ConversationSearchFilters {
  readonly taskSource?: SessionMessageSearchFiltersView["taskSource"];
  readonly status?: ConversationSearchStatusFilter;
  /** A single dynamically discovered backend, or every backend. */
  readonly backendId?: string | "all";
  readonly lastActivity?: ConversationSearchLastActivityFilter;
  /** Navigation project ids. An empty selection matches nothing. */
  readonly projectIds?: readonly string[] | "all";
}

export const ALL_CONVERSATION_SEARCH_FILTERS = {
  status: "all",
  backendId: "all",
  lastActivity: "all",
  projectIds: "all"
} as const satisfies ConversationSearchFilters;

const DAY_MS = 24 * 60 * 60 * 1_000;
const LAST_ACTIVITY_DAY_COUNTS: Readonly<Record<Exclude<ConversationSearchLastActivityFilter, "all">, number>> = {
  "1d": 1,
  "3d": 3,
  "7d": 7,
  "30d": 30
};

export interface ConversationSearchResult {
  readonly session: SessionView;
  readonly target?: TargetView;
  readonly titleMatch: SidebarFuzzyMatch | null;
  readonly hits: readonly SessionMessageSearchMatchView[];
  readonly score: number;
}

export interface ConversationSearchOption {
  readonly key: string;
  readonly kind: "session" | "message" | "expand";
  readonly result: ConversationSearchResult;
  readonly hit?: SessionMessageSearchMatchView;
}

export type ConversationSearchActivation =
  | { readonly kind: "expand"; readonly sessionId: string }
  | { readonly kind: "message"; readonly hit: SessionMessageSearchMatchView }
  | { readonly kind: "session"; readonly session: SessionView };

export function resolveConversationSearchActivation(option: ConversationSearchOption): ConversationSearchActivation {
  if (option.kind === "expand") return { kind: "expand", sessionId: option.result.session.id };
  const hit = option.kind === "message" ? option.hit : undefined;
  return hit === undefined
    ? { kind: "session", session: option.result.session }
    : { kind: "message", hit };
}

/**
 * Builds the shared conversation result projection. The service
 * owns durable message matching; task/project title matching stays local so a
 * task can still be opened when only its visible title matches.
 */
export function projectConversationSearchResults(
  sessions: readonly SessionView[],
  targets: readonly TargetView[],
  matches: readonly SessionMessageSearchMatchView[],
  query: string,
  scope: SessionMessageSearchScopeView,
  sort: ConversationSearchSort,
  maximumResults = CONVERSATION_SEARCH_RESULT_LIMIT,
  filters: ConversationSearchFilters = ALL_CONVERSATION_SEARCH_FILTERS,
  nowMs = Date.now()
): readonly ConversationSearchResult[] {
  const parsed = parseConversationSearchQuery(query);
  if (parsed.explicit && parsed.terms.length === 0) return [];
  const targetById = new Map(targets.map((target) => [target.id, target]));
  const normalizedFilters = normalizeConversationSearchFilters(filters, nowMs);
  const matchingSessions = sessions.filter((session) =>
    sessionMatchesSearchScope(session, scope) && sessionMatchesConversationSearchFilters(session, normalizedFilters, scope));
  const sessionById = new Map(matchingSessions.map((session) => [session.id, session]));
  const hitsBySession = new Map<string, SessionMessageSearchMatchView[]>();
  const seenHits = new Set<string>();
  for (const match of matches) {
    if (!sessionById.has(match.sessionId)) continue;
    const identity = `${match.sessionId}:${match.eventId}`;
    if (seenHits.has(identity)) continue;
    seenHits.add(identity);
    const values = hitsBySession.get(match.sessionId) ?? [];
    values.push(match);
    hitsBySession.set(match.sessionId, values);
  }

  const results = matchingSessions.flatMap((session): ConversationSearchResult[] => {
    const target = session.projectId === undefined ? undefined : targetById.get(session.projectId);
    // Search the visible task title only. Project names remain
    // metadata and an explicit filter; matching them here would return every
    // task in a project for a project-name query.
    const explicitTitleMatch = parsed.explicit ? matchExplicitConversationSearchText(session.name, parsed) : null;
    const titleMatch: SidebarFuzzyMatch | null = parsed.explicit
      ? (explicitTitleMatch === null
          ? null
          : { score: explicitTitleMatch.score, nameRanges: explicitTitleMatch.ranges, targetRanges: [] })
      : fuzzySidebarMatch(session.name, "", query);
    const allHits = (hitsBySession.get(session.id) ?? [])
      .sort((left, right) => right.score - left.score || right.createdAt - left.createdAt || left.eventId.localeCompare(right.eventId));
    if (titleMatch === null && allHits.length === 0) return [];
    const score = Math.max(titleMatch?.score ?? Number.NEGATIVE_INFINITY, allHits[0]?.score ?? Number.NEGATIVE_INFINITY);
    return [{
      session,
      ...(target === undefined ? {} : { target }),
      titleMatch,
      hits: allHits,
      score
    }];
  });

  results.sort((left, right) => {
    if (sort === "activityAsc") {
      return left.session.updatedAt - right.session.updatedAt || relevanceOrder(left, right);
    }
    if (sort === "activityDesc") {
      return right.session.updatedAt - left.session.updatedAt || relevanceOrder(left, right);
    }
    return relevanceOrder(left, right);
  });
  return results.slice(0, Math.max(0, maximumResults));
}

export function flattenConversationSearchOptions(
  results: readonly ConversationSearchResult[],
  expandedSessionIds: ReadonlySet<string> = new Set(),
  maximumCollapsedHits = 3
): readonly ConversationSearchOption[] {
  return results.flatMap((result) => {
    const visibleHits = expandedSessionIds.has(result.session.id)
      ? result.hits
      : result.hits.slice(0, Math.max(0, maximumCollapsedHits));
    const hiddenHitCount = result.hits.length - visibleHits.length;
    return [
      { key: `session:${result.session.id}`, kind: "session" as const, result },
      ...visibleHits.map((hit) => ({
        key: `message:${hit.sessionId}:${hit.eventId}`,
        kind: "message" as const,
        result,
        hit
      })),
      ...(hiddenHitCount === 0 ? [] : [{
        key: `expand:${result.session.id}`,
        kind: "expand" as const,
        result
      }])
    ];
  });
}

export function moveConversationSearchSelection(
  currentIndex: number,
  optionCount: number,
  direction: "next" | "previous" | "first" | "last"
): number {
  if (optionCount <= 0) return -1;
  if (direction === "first") return 0;
  if (direction === "last") return optionCount - 1;
  if (currentIndex < 0 || currentIndex >= optionCount) return direction === "previous" ? optionCount - 1 : 0;
  return direction === "next"
    ? (currentIndex + 1) % optionCount
    : (currentIndex - 1 + optionCount) % optionCount;
}

/** Literal per-token highlighting for keyword result rows. */
export function conversationSearchHighlightRanges(
  text: string,
  query: string,
  maxMergedRanges?: number
): readonly { readonly start: number; readonly end: number }[] {
  if (maxMergedRanges !== undefined && maxMergedRanges <= 0) return [];
  const parsed = parseConversationSearchQuery(query);
  const rawTokens = parsed.explicit
    ? parsed.terms.map((term) => term.text)
    : (query.match(/[\p{L}\p{N}]+/gu) ?? []);
  const tokens = [...new Set(rawTokens.map((token) => token.trim()).filter((token) => token.length > 0))]
    .sort((left, right) => right.length - left.length);
  if (tokens.length === 0) return [];
  const candidate = foldSearchText(text);
  const ranges: { start: number; end: number }[] = [];
  for (const token of tokens) {
    const needle = foldSearchText(token).text;
    if (needle.length === 0) continue;
    let start = candidate.text.indexOf(needle);
    while (start >= 0) {
      const next = candidate.range(start, start + needle.length);
      if (next.end > next.start) {
        if (maxMergedRanges !== undefined) {
          if (!addMergedHighlightRange(ranges, next.start, next.end, maxMergedRanges)) return ranges;
        } else if (!ranges.some((range) => range.start < next.end && next.start < range.end)) {
          ranges.push({ start: next.start, end: next.end });
        }
      }
      start = candidate.text.indexOf(needle, start + needle.length);
    }
  }
  return maxMergedRanges !== undefined ? ranges : ranges.sort((left, right) => left.start - right.start);
}

function addMergedHighlightRange(
  ranges: { start: number; end: number }[],
  start: number,
  end: number,
  limit: number
): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle]!.start < start) low = middle + 1;
    else high = middle;
  }
  const before = ranges[low - 1];
  const after = ranges[low];
  if ((before !== undefined && before.end > start) || (after !== undefined && after.start < end)) return true;

  if (before?.end === start) {
    if (after?.start === end) {
      before.end = after.end;
      ranges.splice(low, 1);
    } else {
      before.end = end;
    }
  } else if (after?.start === end) {
    after.start = start;
  } else {
    if (ranges.length >= limit) return false;
    ranges.splice(low, 0, { start, end });
  }
  return true;
}

function sessionMatchesSearchScope(session: SessionView, scope: SessionMessageSearchScopeView): boolean {
  if (scope.kind === "owner") return true;
  if (scope.kind === "target") return session.targetId === scope.targetId;
  return session.id === scope.sessionId;
}

interface NormalizedConversationSearchFilters {
  readonly taskSource?: SessionMessageSearchFiltersView["taskSource"];
  readonly status: ConversationSearchStatusFilter;
  readonly backendId?: string;
  readonly activityCutoff?: number;
  readonly projectIds?: ReadonlySet<string>;
}

function normalizeConversationSearchFilters(
  filters: ConversationSearchFilters,
  nowMs: number
): NormalizedConversationSearchFilters {
  const lastActivity = filters.lastActivity ?? "all";
  return {
    taskSource: filters.taskSource,
    status: filters.status ?? "all",
    ...(filters.backendId === undefined || filters.backendId === "all"
      ? {}
      : { backendId: filters.backendId }),
    ...(lastActivity === "all"
      ? {}
      : { activityCutoff: nowMs - LAST_ACTIVITY_DAY_COUNTS[lastActivity] * DAY_MS }),
    ...(filters.projectIds === undefined || filters.projectIds === "all"
      ? {}
      : { projectIds: new Set(filters.projectIds) })
  };
}

export function matchesSearchTaskSource(
  session: SessionView | undefined, filter: SessionMessageSearchFiltersView["taskSource"], profileKey?: string
): boolean {
  if (filter === undefined) return true;
  const source = session?.taskSource;
  if (source === undefined) return false;
  if (filter === "ordinary") return source.extensionId === "" && source.installationId === "";
  if (!source.extensionId || !source.installationId) return false;
  if (filter === "plugins") return true;
  const choices = "installations" in filter ? filter.installations : [filter];
  return choices.some(choice => choice.profileKey === profileKey && choice.installationId === source.installationId);
}

function sessionMatchesConversationSearchFilters(
  session: SessionView,
  filters: NormalizedConversationSearchFilters,
  scope: SessionMessageSearchScopeView
): boolean {
  if (!matchesSearchTaskSource(session, filters.taskSource)) return false;
  // In-task search already has one exact session. Only discovery filters out active Workers.
  const identity = scope.kind === "session" ? { archived: session.archived } : session;
  if (!matchesTaskListStatus(identity, filters.status, "search")) return false;
  if (filters.backendId !== undefined && session.backendId !== filters.backendId) return false;
  if (filters.activityCutoff !== undefined && session.updatedAt < filters.activityCutoff) return false;
  if (filters.projectIds !== undefined && (session.projectId === undefined || !filters.projectIds.has(session.projectId))) return false;
  return true;
}

function relevanceOrder(left: ConversationSearchResult, right: ConversationSearchResult): number {
  return Number(right.titleMatch !== null) - Number(left.titleMatch !== null) ||
    right.score - left.score ||
    right.session.updatedAt - left.session.updatedAt ||
    left.session.id.localeCompare(right.session.id);
}
