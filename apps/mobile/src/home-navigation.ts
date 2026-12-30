import { matchesPartnerChannelFilters, matchesTaskCreator, taskBackendIds, type TaskBackendSelection, type TaskCreatorFilter,
  type TaskPluginFilter, type ScheduleInboxNotice, activeInboxSchedule, classifyTaskInbox, inboxActivityFromSchedules, InteractionState, matchExplicitConversationSearchText, parseConversationSearchQuery,
  SessionAttentionKind, SessionState, TaskCompletionNotification, taskInboxSections, taskInboxPolicy, partnerGlanceTasks,
  matchesTaskListStatus, taskInboxWakeAt, taskSnoozeDeadline, TargetState, WorkspaceKind, type PartnerGlanceRow, type Session, type Snapshot, type TaskInboxSection } from "@joko/contracts";
import { safeWindowRect, windowDivision, type MobileWindowGeometry } from "./mobile-window-geometry";
import { mobileAttentionAt, mobileSessionAttention } from "./mobile-session-attention";
import { registeredProjectWorkspaces } from "./mobile-projects";
import { timestampMs } from "@bufbuild/protobuf/wkt";

export type MobileHomeStatusFilter = "active" | "archived" | "all";
export type MobileHomeSearchSort = "relevance" | "activityDesc" | "activityAsc";
export const MOBILE_HOME_ACTIVITY_FILTERS = ["all", "1d", "3d", "7d", "30d"] as const;
export const MOBILE_HOME_TASK_SORTS = ["activity", "created", "priority"] as const;
export const MOBILE_HOME_PROJECT_PREVIEW_LIMIT = 5;
export type MobileHomeActivityFilter = typeof MOBILE_HOME_ACTIVITY_FILTERS[number];
export type MobileHomeTaskSort = typeof MOBILE_HOME_TASK_SORTS[number];

export interface MobileHomeContentFilters {
  readonly projectFilter: "all" | readonly string[];
  readonly backendId: TaskBackendSelection | null;
  readonly lastActivity: MobileHomeActivityFilter;
  readonly hideScheduledTasks?: boolean;
  readonly hideMessagingTasks?: boolean;
  readonly hideTaskCreated?: boolean;
  readonly creators?: TaskCreatorFilter | undefined;
  readonly taskSource?: TaskPluginFilter | undefined;
}

export interface MobileHomeDisplayPreferences extends MobileHomeContentFilters {
  readonly inboxFilters?: MobileHomeContentFilters;
  readonly sortBy: MobileHomeTaskSort;
  readonly projectOrder: "activity" | "manual";
  readonly manualProjectOrder: readonly string[];
}

const DEFAULT_CONTENT: MobileHomeContentFilters = {
  projectFilter: "all", backendId: null, lastActivity: "all"
};

export const DEFAULT_MOBILE_HOME_DISPLAY: MobileHomeDisplayPreferences = {
  ...DEFAULT_CONTENT,
  sortBy: "activity",
  projectOrder: "activity",
  manualProjectOrder: []
};

export function mobileHomeFilterCount(display: MobileHomeContentFilters): number {
  return Number(display.projectFilter !== "all") + Number(display.backendId !== null) + Number(display.lastActivity !== "all")
    + Number(!!display.hideScheduledTasks) + Number(!!display.hideMessagingTasks) + Number(!!display.hideTaskCreated)
    + Number(!!display.creators) + Number(!!display.taskSource);
}

export function hasMobileHomeDisplayFilters(display: MobileHomeContentFilters): boolean {
  return mobileHomeFilterCount(display) > 0;
}

function ordering({ sortBy, projectOrder, manualProjectOrder }: MobileHomeDisplayPreferences) {
  return { sortBy, projectOrder, manualProjectOrder };
}

export function mobileHomeDisplayForMode(stored: MobileHomeDisplayPreferences, inbox: boolean): MobileHomeDisplayPreferences {
  return inbox ? { ...ordering(stored), ...(stored.inboxFilters ?? DEFAULT_CONTENT) } : stored;
}

export function resetMobileHomeFilters(display: MobileHomeDisplayPreferences): MobileHomeDisplayPreferences {
  return { ...ordering(display), ...DEFAULT_CONTENT, ...(display.inboxFilters ? { inboxFilters: display.inboxFilters } : {}) };
}

export function withMobileHomeDisplayForMode(stored: MobileHomeDisplayPreferences, inbox: boolean,
  next: MobileHomeDisplayPreferences): MobileHomeDisplayPreferences {
  const { sortBy, projectOrder, manualProjectOrder, inboxFilters: _ignored, ...filters } = next;
  return inbox ? { ...stored, sortBy, projectOrder, manualProjectOrder, inboxFilters: filters }
    : { ...next, ...(stored.inboxFilters ? { inboxFilters: stored.inboxFilters } : {}) };
}

const MOBILE_HOME_ACTIVITY_DAYS: Readonly<Record<Exclude<MobileHomeActivityFilter, "all">, number>> = {
  "1d": 1, "3d": 3, "7d": 7, "30d": 30
};

export interface MobileHomeSearchMatch {
  readonly sessionId: string;
  readonly eventId?: string;
}

export interface MobileHomeSessionItem {
  readonly session: Session;
  readonly navigationName: string;
  readonly groupKind: "dialogue" | "project";
  readonly groupKey: string;
  readonly groupTitle: string;
  readonly unreadRunAt?: number;
  readonly unreadRunNotice?: ScheduleInboxNotice;
  readonly workerRunning?: true;
}

export interface MobileHomeSection {
  readonly key: string;
  readonly kind: "pinned" | "dialogue" | "project" | "search" | "taskInbox";
  readonly title: string;
  readonly items: readonly MobileHomeSessionItem[];
}

export interface BuildMobileHomeSectionsOptions {
  readonly profileScope?: string;
  readonly snapshot: Snapshot | undefined;
  readonly statusFilter: MobileHomeStatusFilter;
  readonly query: string;
  readonly searchSort?: MobileHomeSearchSort;
  readonly searchDisplay?: MobileHomeDisplayPreferences;
  readonly display?: MobileHomeDisplayPreferences;
  readonly projectId?: string;
  readonly now?: number;
  readonly messageSessionIds?: ReadonlySet<string>;
  readonly activeCollaborationLeadSessionIds?: ReadonlySet<string>;
  readonly nestedPartnerTasks?: readonly Pick<PartnerGlanceRow, "sessionId" | "targetId" | "generation">[];
  readonly inboxLabels?: Readonly<Record<TaskInboxSection, string>>;
  readonly labels: {
    readonly dialogue: string;
    readonly project: string;
    readonly pinned: string;
  };
}

export function matchesMobileHomeSearchName(
  item: Pick<MobileHomeSessionItem, "session" | "navigationName">,
  query: string
): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return false;
  const parsed = parseConversationSearchQuery(query);
  if (parsed.explicit) {
    return parsed.terms.length > 0 && matchExplicitConversationSearchText(item.session.displayName, parsed) !== null;
  }
  return item.session.displayName.toLocaleLowerCase().includes(normalized)
    || item.navigationName.toLocaleLowerCase().includes(normalized);
}

// The last owner snapshot carries the same waiting and unread facts offline.
// Never infer either the creator or the plugin from the name of a task.
function mobileContentPredicate(display: MobileHomeContentFilters, snapshot: Snapshot, profileScope: string | undefined,
  now: number, activity: ReturnType<typeof inboxActivityFromSchedules> | undefined, search = false): (session: Session) => boolean {
  const cutoff = display.lastActivity === "all" ? undefined : now - MOBILE_HOME_ACTIVITY_DAYS[display.lastActivity] * 86_400_000;
  const backends = taskBackendIds(display.backendId);
  const known = search && backends.length ? new Set(snapshot.backends.map(item => item.backendId)) : undefined;
  const pending = new Set<string>();
  if (display.hideTaskCreated) {
    for (const request of snapshot.interactions) {
      if (request.state === InteractionState.PENDING) pending.add(request.sessionId);
    }
  }
  return session => {
    if (backends.length && (!backends.includes(session.backendId) || known && !known.has(session.backendId))) return false;
    if (cutoff !== undefined && sessionActivityMillis(session) < cutoff) return false;
    if (display.hideScheduledTasks && (session.automationOrigin?.scheduleId.trim() || session.listOrigin?.partnerRoutine)
      || display.hideMessagingTasks && session.messagingOrigin) return false;
    const attention = mobileAttentionAt(session, now);
    if (display.hideTaskCreated && session.listOrigin?.createdByTask
      && session.state !== SessionState.WAITING && session.state !== SessionState.ERROR
      && attention?.kind !== SessionAttentionKind.ERROR && attention?.kind !== SessionAttentionKind.AWAITING
      && !pending.has(session.sessionId) && activity?.get(session.sessionId)?.notice !== "error") return false;
    if (!matchesTaskCreator(display.creators, profileScope, session.listOrigin)) return false;
    const source = display.taskSource;
    if (!source) return true;
    const original = session.taskSource;
    if (source === "ordinary") return !original?.extensionId;
    if (!original?.extensionId) return false;
    return source === "plugins" || source.some(item => item.profileScope === profileScope && item.installationId === original.installationId);
  };
}

export function buildMobileHomeSections(options: BuildMobileHomeSectionsOptions): MobileHomeSection[] {
  const snapshot = options.snapshot;
  if (!snapshot) return [];
  const normalizedQuery = options.query.trim().toLocaleLowerCase();
  const parsed = parseConversationSearchQuery(options.query);
  if (parsed.explicit && parsed.terms.length === 0) return [];
  const inboxLabels = options.projectId === undefined && !normalizedQuery ? options.inboxLabels : undefined;
  const display = (normalizedQuery ? options.searchDisplay : options.display) ?? DEFAULT_MOBILE_HOME_DISPLAY;
  const now = options.now ?? Date.now();
  const activity = inboxActivityFromSchedules(snapshot.schedules);
  const keep = mobileContentPredicate(display, snapshot, options.profileScope, now, activity, !!normalizedQuery);
  const targets = new Map(snapshot.targets.map((target) => [target.targetId, target]));
  const workspaces = new Map(registeredProjectWorkspaces(snapshot).map((workspace) => [workspace.targetId, workspace]));
  const titleScores = new Map<string, number>();
  const nested = !normalizedQuery && options.projectId === undefined && inboxLabels === undefined
    ? new Map(options.nestedPartnerTasks?.map(row => [row.sessionId, row])) : undefined;
  const items = snapshot.sessions.flatMap((session): MobileHomeSessionItem[] => {
    if (session.hidden || session.derivationOrigin?.sideChat
      || !matchesTaskListStatus(session, inboxLabels === undefined ? options.statusFilter : "all", normalizedQuery ? "search" : "list")) return [];
    const partnerTask = nested?.get(session.sessionId);
    if (partnerTask && !session.pinned && !session.archived && partnerTask.targetId === session.targetId
      && partnerTask.generation === session.nativeBinding?.runtimeGeneration) return [];
    if (inboxLabels !== undefined && session.provisionalDraftId) return [];
    const projectId = session.projectId;
    const target = projectId === undefined ? undefined : targets.get(projectId);
    const workspace = projectId === undefined ? undefined : workspaces.get(projectId);
    const project = workspace?.kind === WorkspaceKind.USER_PROJECT;
    const groupKey = project ? `project:${projectId}` : "dialogue";
    if (options.projectId !== undefined && (!project || projectId !== options.projectId)) return [];
    if (inboxLabels !== undefined || normalizedQuery || !session.pinned) {
      if (display.projectFilter !== "all") {
        if (!display.projectFilter.includes(groupKey)) return [];
        // The ordinary list groups unresolved rows under Dialogue. That fallback
        // is not evidence that a row matches an explicit search restriction.
        if (normalizedQuery) {
          const id = projectId ?? session.targetId;
          if (!id || targets.get(id)?.state !== TargetState.ACTIVE
            || workspaces.get(id)?.kind !== (project ? WorkspaceKind.USER_PROJECT : WorkspaceKind.MANAGED_DIALOGUE)) return [];
        }
      }
      if (!keep(session)) return [];
    }
    const navigationName = target?.displayName || workspace?.displayName || (project ? options.labels.project : options.labels.dialogue);
    if (normalizedQuery) {
      if (parsed.explicit) {
        const titleMatch = matchExplicitConversationSearchText(session.displayName, parsed);
        if (titleMatch !== null) titleScores.set(session.sessionId, titleMatch.score);
        if (titleMatch === null && options.messageSessionIds?.has(session.sessionId) !== true) return [];
      } else {
        const titleMatched = session.displayName.toLocaleLowerCase().includes(normalizedQuery);
        if (titleMatched) titleScores.set(session.sessionId, 1);
        if (!titleMatched && !navigationName.toLocaleLowerCase().includes(normalizedQuery)
          && options.messageSessionIds?.has(session.sessionId) !== true) return [];
      }
    }
    const unreadRunNotice = !session.archived && !session.provisionalDraftId ? activity.get(session.sessionId)?.notice : undefined;
    return [{
      session,
      navigationName,
      ...(unreadRunNotice && { unreadRunNotice }),
      groupKind: project ? "project" : "dialogue",
      groupKey,
      groupTitle: project ? navigationName : options.labels.dialogue,
      ...(!session.archived && options.activeCollaborationLeadSessionIds?.has(session.sessionId) ? { workerRunning: true as const } : {})
    }];
  });
  if (normalizedQuery) {
    if (items.length === 0) return [];
    const ranks = new Map([...(options.messageSessionIds ?? [])].map((sessionId, index) => [sessionId, index] as const));
    const sorted = items.sort((left, right) => {
      const recent = compareHomeItems(right, left);
      if (recent !== 0 && options.searchSort === "activityAsc") return -recent;
      if (recent !== 0 && options.searchSort === "activityDesc") return recent;
      const leftId = left.session.sessionId;
      const rightId = right.session.sessionId;
      return (titleScores.get(rightId) ?? 0) - (titleScores.get(leftId) ?? 0)
        || (ranks.get(leftId) ?? Number.MAX_SAFE_INTEGER) - (ranks.get(rightId) ?? Number.MAX_SAFE_INTEGER)
        || Number(right.session.pinned) - Number(left.session.pinned)
        || recent || leftId.localeCompare(rightId);
    });
    return [{ key: "search", kind: "search", title: "", items: sorted }];
  }
  if (inboxLabels !== undefined) {
    const awaiting = new Set(snapshot.interactions.filter(item => item.state === InteractionState.PENDING).map(item => item.sessionId));
    const schedules = snapshot.schedules.filter(activeInboxSchedule);
    const policy = mobileInboxPolicies(snapshot);
    const subscribedSessions = new Set(schedules.map(schedule => schedule.sessionId));
    const activeScheduleIds = new Set(schedules.map(schedule => schedule.scheduleId));
    const grouped = new Map<TaskInboxSection, MobileHomeSessionItem[]>(taskInboxSections.map(section => [section, []]));
    for (const item of items) {
      const session = item.session;
      const run = activity.get(session.sessionId);
      const attention = mobileAttentionAt(session, now);
      const unreadRunAt = run?.at;
      const section = classifyTaskInbox({ archived: session.archived, pinned: session.pinned, inboxCompletion: session.inboxCompletion, snooze: mobileTaskSnooze(session),
        ...policy(session), inboxAutoRunHoldUntil: mobileAutoRunHold(session),
        awaiting: run?.notice === "error" || awaiting.has(session.sessionId) || session.state === SessionState.WAITING
          || attention?.kind === SessionAttentionKind.ERROR,
        running: item.workerRunning === true || session.state === SessionState.RUNNING || session.state === SessionState.RECOVERING,
        unread: attention !== undefined || run?.notice !== undefined, subscribed: subscribedSessions.has(session.sessionId)
          || (session.automationOrigin !== undefined && activeScheduleIds.has(session.automationOrigin.scheduleId)),
        teammate: session.inboxSnoozeAllowed === false && !session.inboxCompletion || session.taskActivity?.completionNotification === TaskCompletionNotification.TEAMMATE
      }, now);
      if (section !== undefined) grouped.get(section)!.push(unreadRunAt === undefined ? item : { ...item, unreadRunAt });
    }
    return taskInboxSections.flatMap((section): MobileHomeSection[] => {
      const items = sortHomeItems(grouped.get(section)!);
      if (items.length === 0) return [];
      if (section === "archived") items.sort((left, right) => compareTimestamps(
        right.session.inboxCompletion?.handledAt ?? right.session.lastActivityAt,
        left.session.inboxCompletion?.handledAt ?? left.session.lastActivityAt));
      if (section === "snoozed") items.sort((left, right) => taskSnoozeDeadline(mobileTaskSnooze(left.session))
        - taskSnoozeDeadline(mobileTaskSnooze(right.session)));
      return [{ key: section, kind: "taskInbox", title: inboxLabels[section], items }];
    });
  }
  const sections: MobileHomeSection[] = [];
  const pinned = sortHomeItems(items.filter((item) => item.session.pinned));
  if (pinned.length > 0) sections.push({ key: "pinned", kind: "pinned", title: options.labels.pinned, items: pinned });

  const groups = new Map<string, { kind: "dialogue" | "project"; title: string; items: MobileHomeSessionItem[]; recent: MobileHomeSessionItem }>();
  for (const item of items) {
    if (item.session.pinned) continue;
    const current = groups.get(item.groupKey);
    if (current) {
      current.items.push(item);
      if (compareHomeItems(item, current.recent) > 0) current.recent = item;
    } else groups.set(item.groupKey, { kind: item.groupKind, title: item.groupTitle, items: [item], recent: item });
  }
  const grouped = [...groups.entries()]
    .sort(([leftKey, left], [rightKey, right]) => compareHomeItems(right.recent, left.recent) || leftKey.localeCompare(rightKey))
    .map(([key, group]): MobileHomeSection => ({
      key,
      kind: group.kind,
      title: group.title,
      items: sortHomeItems(group.items, display.sortBy, now)
    }));
  if (display.projectOrder === "manual" && options.projectId === undefined) {
    const rank = new Map(display.manualProjectOrder.map((key, index) => [key, index] as const));
    const projects = grouped.filter(section => section.kind === "project").sort((left, right) =>
      (rank.get(left.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.key) ?? Number.MAX_SAFE_INTEGER));
    return [...sections, ...projects, ...grouped.filter(section => section.kind !== "project")];
  }
  return [...sections, ...grouped];
}

/** Reorders the visible projects in their existing slots, retaining the position of hidden projects. */
export function mergeMobileHomeProjectOrder(previous: readonly string[], allProjects: readonly string[], visible: readonly string[]): readonly string[] {
  const known = new Set(allProjects);
  const ordered = [...new Set([...previous, ...allProjects])].filter(key => known.has(key));
  const moved = [...new Set(visible)].filter(key => known.has(key));
  const visibleKeys = new Set(moved);
  let next = 0;
  return ordered.map(key => visibleKeys.has(key) ? moved[next++]! : key);
}

export function previewMobileHomeProject(
  items: readonly MobileHomeSessionItem[], pendingInteractions: ReadonlySet<string>, now: number
): readonly MobileHomeSessionItem[] {
  if (items.length <= MOBILE_HOME_PROJECT_PREVIEW_LIMIT) return items;
  return items.filter(({ session, workerRunning }, index) => index < MOBILE_HOME_PROJECT_PREVIEW_LIMIT
    || sessionActivityMillis(session) >= now - 86_400_000 || homeTaskPriority(session, workerRunning, now) < 3
    || pendingInteractions.has(session.sessionId));
}

function sessionActivityMillis(session: Session): number {
  const time = session.lastActivityAt;
  return time === undefined ? Number.NEGATIVE_INFINITY : Number(time.seconds) * 1_000 + time.nanos / 1_000_000;
}

function mobileInboxPolicies(snapshot: Snapshot | undefined) {
  const muted = new Set(snapshot?.targets.filter(target => target.projectNotificationsMuted).map(target => target.targetId));
  return (session: Session) => ({
    inboxPolicy: taskInboxPolicy(session.taskActivity?.inboxPolicy),
    projectMuted: !!session.projectId && muted.has(session.projectId),
    activityAt: sessionActivityMillis(session),
    lastUserInputAt: session.lastUserInputAt && Number(session.lastUserInputAt.seconds) * 1_000 + session.lastUserInputAt.nanos / 1_000_000
  });
}

export function mobilePartnerTasks(rows: readonly PartnerGlanceRow[], snapshot: Snapshot | undefined,
  now: number, display?: MobileHomeContentFilters, profileScope?: string): ReturnType<typeof partnerGlanceTasks<Session>> {
  const activity = rows.length && snapshot ? inboxActivityFromSchedules(snapshot.schedules) : undefined;
  const keep = snapshot && display && hasMobileHomeDisplayFilters(display)
    ? mobileContentPredicate(display, snapshot, profileScope, now, activity) : undefined;
  const projectIds = display && display.projectFilter !== "all"
    ? new Set(registeredProjectWorkspaces(snapshot).filter(item => item.kind === WorkspaceKind.USER_PROJECT).map(item => item.targetId)) : undefined;
  const awaiting = new Set(rows.length && snapshot ? snapshot.interactions.filter(item => item.state === InteractionState.PENDING)
    .map(item => item.sessionId) : []);
  const policy = mobileInboxPolicies(snapshot);
  const visible = display ? rows.filter(row => {
    if (!row.channel) return true;
    const channel = row.channel, backends = taskBackendIds(display.backendId);
    if (!matchesPartnerChannelFilters(row, display, profileScope) || backends.length && !backends.includes(channel.backendId)) return false;
    if (display.lastActivity !== "all" && (!channel.activityAt || timestampMs(channel.activityAt) < now - MOBILE_HOME_ACTIVITY_DAYS[display.lastActivity] * 86_400_000)) return false;
    return display.projectFilter === "all" || display.projectFilter.includes(channel.projectId && projectIds?.has(channel.projectId)
      ? `project:${channel.projectId}` : "dialogue");
  }) : rows;
  return partnerGlanceTasks(visible, rows.length ? snapshot?.sessions ?? [] : [], task => task.sessionId, task => {
    if (task.hidden || task.provisionalDraftId || task.derivationOrigin?.sideChat || !matchesTaskListStatus(task, "all", "list")) return null;
    if (keep && !keep(task)) return;
    if (projectIds && display && display.projectFilter !== "all"
      && !display.projectFilter.includes(task.projectId && projectIds.has(task.projectId) ? `project:${task.projectId}` : "dialogue")) return;
    const attention = mobileSessionAttention(snapshot, task, now);
    const notice = activity?.get(task.sessionId)?.notice;
    return { targetId: task.targetId, generation: task.nativeBinding?.runtimeGeneration, ...policy(task), archived: task.archived, pinned: task.pinned,
      attention: errorDeadline(task), snooze: mobileTaskSnooze(task), inboxCompletion: task.inboxCompletion, inboxAutoRunHoldUntil: mobileAutoRunHold(task),
      subscribed: mobileTaskFollowsActiveAutomation(snapshot, task),
      awaiting: notice === "error" || awaiting.has(task.sessionId) || task.state === SessionState.WAITING || attention?.kind === SessionAttentionKind.ERROR,
      running: task.state === SessionState.RUNNING || task.state === SessionState.RECOVERING,
      teammate: task.listOrigin?.partnerRoutine === true || task.inboxSnoozeAllowed === false && !task.inboxCompletion
        || task.taskActivity?.completionNotification === TaskCompletionNotification.TEAMMATE,
      unread: attention !== undefined || notice !== undefined, unreadDone: notice === "done" || attention?.kind === SessionAttentionKind.DONE };
  }, now);
}

function mobileAutoRunHold(session: Session): number | undefined {
  const until = session.inboxAutoRunHoldUntil;
  return until === undefined ? undefined : Number(until.seconds) * 1_000 + until.nanos / 1_000_000;
}

function errorDeadline(session: Session) {
  const deadline = session.attention?.errorExpiresAt;
  return deadline && { errorExpiresAt: timestampMs(deadline) };
}

export function mobileTaskInboxWakeAt(session: Session, now: number): number {
  return taskInboxWakeAt({ attention: errorDeadline(session), snooze: mobileTaskSnooze(session), inboxAutoRunHoldUntil: mobileAutoRunHold(session) }, now);
}

export function mobileTaskSnooze(session: Session): { readonly until?: number } | undefined {
  if (session.snooze?.setAt === undefined) return undefined;
  const until = session.snooze.until;
  return until === undefined ? {} : { until: Number(until.seconds) * 1_000 + until.nanos / 1_000_000 };
}

export function mobileTaskFollowsActiveAutomation(snapshot: Snapshot | undefined, session: Session): boolean {
  return snapshot?.schedules.some(schedule => activeInboxSchedule(schedule) && (schedule.sessionId === session.sessionId
      || schedule.scheduleId === session.automationOrigin?.scheduleId)) === true;
}

function sortHomeItems(items: readonly MobileHomeSessionItem[], sortBy: MobileHomeTaskSort = "activity", now = Date.now()): MobileHomeSessionItem[] {
  return [...items].sort((left, right) => {
    const byRecency = compareHomeItems(right, left);
    const comparison = sortBy === "created" ? compareTimestamps(right.session.createdAt, left.session.createdAt)
      : sortBy === "priority" ? homeTaskPriority(left.session, left.workerRunning, now) - homeTaskPriority(right.session, right.workerRunning, now) || byRecency : byRecency;
    return comparison || left.session.sessionId.localeCompare(right.session.sessionId);
  });
}

function homeTaskPriority(session: Session, workerRunning: boolean | undefined, now: number): number {
  const attention = mobileAttentionAt(session, now);
  if (session.state === SessionState.WAITING || attention?.kind === SessionAttentionKind.AWAITING || attention?.kind === SessionAttentionKind.ERROR) return 0;
  if (workerRunning || session.state === SessionState.RUNNING || session.state === SessionState.RECOVERING) return 2;
  if (attention) return 1;
  return 3;
}

function compareHomeItems(left: MobileHomeSessionItem | undefined, right: MobileHomeSessionItem | undefined): number {
  return compareTimestamps(left?.session.lastActivityAt, right?.session.lastActivityAt);
}

function compareTimestamps(
  left: { readonly seconds: bigint; readonly nanos: number } | undefined,
  right: { readonly seconds: bigint; readonly nanos: number } | undefined
): number {
  const leftSeconds = left?.seconds ?? 0n;
  const rightSeconds = right?.seconds ?? 0n;
  if (leftSeconds !== rightSeconds) return leftSeconds > rightSeconds ? 1 : -1;
  const leftNanos = left?.nanos ?? 0;
  const rightNanos = right?.nanos ?? 0;
  return leftNanos === rightNanos ? 0 : leftNanos > rightNanos ? 1 : -1;
}

export const WIDE_SESSION_NAV_MIN_WIDTH = 600;

export interface WideSessionNavLayoutInput {
  readonly windowWidth?: number;
}

export interface WideSessionNavLayout {
  readonly enabled: boolean;
  readonly drawerWidth: number;
}

export function buildWideSessionNavLayout(input: WideSessionNavLayoutInput): WideSessionNavLayout {
  const width = positiveDimension(input.windowWidth);
  if (width < WIDE_SESSION_NAV_MIN_WIDTH) return { enabled: false, drawerWidth: 0 };
  return { enabled: true, drawerWidth: Math.min(width - 24, Math.min(360, Math.max(300, Math.round(width * 0.4)))) };
}

export interface MobileHomeNavigationLayoutInput {
  readonly windowWidth?: number;
  readonly windowHeight?: number;
  readonly safeInsets?: { readonly top?: number; readonly bottom?: number; readonly left?: number; readonly right?: number };
  readonly windowGeometry?: MobileWindowGeometry;
}

export interface MobileHomeNavigationLayout {
  readonly mode: "narrow" | "drawer" | "persistent";
  readonly drawerWidth: number;
  readonly sidebarWidth: number;
  readonly sidebarGap: number;
  readonly detailWidth: number;
}

export function buildMobileHomeNavigationLayout(input: MobileHomeNavigationLayoutInput): MobileHomeNavigationLayout {
  const width = positiveDimension(input.windowWidth);
  const height = positiveDimension(input.windowHeight);
  const geometry = input.windowGeometry;
  const safe = geometry ? safeWindowRect(geometry) : {
    x: positiveDimension(input.safeInsets?.left), y: positiveDimension(input.safeInsets?.top),
    width: Math.max(0, width - positiveDimension(input.safeInsets?.left) - positiveDimension(input.safeInsets?.right)),
    height: Math.max(0, height - positiveDimension(input.safeInsets?.top) - positiveDimension(input.safeInsets?.bottom))
  };
  const division = geometry ? windowDivision(geometry) : null;
  const splitAtDivision = division?.axis === "vertical" && division.first.width >= 240 && division.second.width >= 320;
  if (splitAtDivision || (!division && geometry?.regularWidth !== false && safe.width >= 760 && safe.height >= 480)) {
    const sidebarWidth = splitAtDivision ? division.first.width : Math.min(320, Math.round(safe.width * 0.34));
    const sidebarGap = splitAtDivision ? division.second.x - safe.x - sidebarWidth : 0;
    return { mode: "persistent", drawerWidth: 0, sidebarWidth, sidebarGap, detailWidth: safe.width - sidebarWidth - sidebarGap };
  }
  const quick = buildWideSessionNavLayout({ windowWidth: width });
  return { mode: quick.enabled ? "drawer" : "narrow", drawerWidth: quick.drawerWidth, sidebarWidth: 0, sidebarGap: 0, detailWidth: safe.width };
}

function positiveDimension(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

export interface SwipeRowRegistry {
  onRowOpen(key: string, close: () => void): void;
  onRowClose(key: string): void;
  closeOpenRow(): boolean;
}

export function createSwipeRowRegistry(): SwipeRowRegistry {
  let current: { readonly key: string; readonly close: () => void } | undefined;
  return {
    onRowOpen(key, close) {
      if (current && current.key !== key) current.close();
      current = { key, close };
    },
    onRowClose(key) {
      if (current?.key === key) current = undefined;
    },
    closeOpenRow() {
      if (!current) return false;
      const closing = current;
      current = undefined;
      closing.close();
      return true;
    }
  };
}

export const FULL_SWIPE_PERCENT = 55;

export type SwipeRelease = "mark-read" | "archive" | "reveal-pin" | "reveal-options" | "close";

export function resolveSwipeRelease(translationX: number, rowWidth: number, armed?: "mark-read" | "archive"): SwipeRelease {
  if (!Number.isFinite(translationX) || !Number.isFinite(rowWidth) || rowWidth <= 0) return "close";
  const threshold = Math.min(248, Math.max(160, rowWidth * FULL_SWIPE_PERCENT / 100));
  if (translationX >= threshold - (armed === "mark-read" ? 12 : 0)) return "mark-read";
  if (-translationX >= threshold - (armed === "archive" ? 12 : 0)) return "archive";
  if (translationX >= 44) return "reveal-pin";
  if (translationX <= -44) return "reveal-options";
  return "close";
}

export function shouldClaimHorizontalSwipe(dx: number, dy: number): boolean {
  return Math.abs(dx) >= 8 && Math.abs(dx) > Math.abs(dy) * 1.2;
}

export function shouldCloseDrawer(dx: number, velocityX: number, drawerWidth: number): boolean {
  if (!Number.isFinite(drawerWidth) || drawerWidth <= 0) return true;
  return dx <= -Math.max(64, drawerWidth * 0.2) || velocityX <= -0.65;
}
