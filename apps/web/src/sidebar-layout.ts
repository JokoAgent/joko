import { Code } from "@connectrpc/connect";
import { matchesTaskListStatus, normalizeTaskBackendSelection, normalizeTaskCreatorFilter, normalizeTaskPluginFilter,
  taskBackendIds, taskInboxSections, type TaskBackendSelection, type TaskCreatorFilter, type TaskInboxSection,
  type TaskPluginFilter, type TaskPluginInstance } from "@joko/contracts";
import type { InteractionView, SessionView, TargetView, TimelineHistoryCursorView } from "./model.js";

export type SidebarGroupBy = "project" | "flat";
export type SidebarTaskSort = "recency" | "created" | "priority";
export type SidebarProjectOrder = "activity" | "custom";
export type SidebarStatus = "active" | "archived" | "all";
export type SidebarLastActivity = "all" | "1d" | "3d" | "7d" | "30d";
export type SidebarMainViewMode = "text" | "list";
export type SidebarPinnedViewMode = "text" | "list" | "card";
export type SidebarListMode = "tasks" | "inbox";
export type SidebarSessionInfoField = "project" | "projectName" | "backend" | "automation" | "teammate" | "remote"
  | "time" | "pr" | "worktree" | "tokens" | "cost";
export type SidebarProjectFilter = "all" | readonly string[];
export type SidebarPluginInstance = TaskPluginInstance;
export type SidebarTaskSource = TaskPluginFilter;

export const SIDEBAR_DIALOGUE_FILTER_ID = "$dialogue";

export interface SidebarListDisplayFilters {
  readonly hideEmptyProjects?: boolean;
  readonly backendId: TaskBackendSelection;
  readonly lastActivity: SidebarLastActivity;
}

/** Keep display strategy local to the application, independent of the
 * connected data owner. */
export interface SidebarDisplayPreferences extends SidebarListDisplayFilters {
  readonly status: SidebarStatus;
  readonly listMode: SidebarListMode;
  readonly inboxDisplayFilters?: Partial<SidebarListDisplayFilters>;
  readonly groupBy: SidebarGroupBy;
  readonly groupDialogue: boolean;
  readonly groupDevice: boolean;
  readonly showDeviceStrip: boolean;
  readonly sortBy: SidebarTaskSort;
  readonly projectOrder: SidebarProjectOrder;
  readonly mainViewMode: SidebarMainViewMode;
  readonly pinnedViewMode: SidebarPinnedViewMode;
  /** Selected fields are rendered in this exact user-owned order. */
  readonly sessionInfoFields: readonly SidebarSessionInfoField[];
}

export interface SidebarListSourceFilters {
  readonly projectFilter: SidebarProjectFilter;
  /** Omitted for all sources, including legacy sessions without a source projection. */
  readonly taskSource?: SidebarTaskSource | undefined;
  readonly hideScheduledTasks?: boolean;
  readonly hideMessagingTasks?: boolean;
  readonly hideTaskCreated?: boolean;
  readonly creators?: TaskCreatorFilter | undefined;
}

/** Icons leave the last text layout intact for "show all". */
export interface SidebarPartnerList {
  readonly compact: boolean;
  readonly icons: boolean;
  readonly collapsed: boolean;
  readonly collapsedAvatars?: boolean;
}

export const DEFAULT_SIDEBAR_PARTNER_LIST: SidebarPartnerList = {
  compact: false, icons: false, collapsed: false
};

/** Orders and collapse state are data-owner scoped. IDs are opaque service
 * identities; names and paths never enter this browser-owned record. */
export interface SidebarOwnerLayout extends SidebarListSourceFilters {
  readonly partnerList?: SidebarPartnerList;
  readonly inboxSourceFilters?: Partial<SidebarListSourceFilters>;
  readonly collapsedPinned?: boolean;
  readonly collapsedInboxSections?: readonly TaskInboxSection[];
  readonly manualProjectOrder: readonly string[];
  readonly manualPinnedOrder: readonly string[];
  readonly collapsedProjectIds: readonly string[];
  readonly collapsedDialogue: boolean;
}

export type SidebarOwnerLayouts = Readonly<Record<string, SidebarOwnerLayout>>;
export type SidebarOwnerLayoutUpdate = Partial<SidebarOwnerLayout> |
  ((layout: SidebarOwnerLayout) => Partial<SidebarOwnerLayout>);

export type SidebarLayout = SidebarDisplayPreferences & SidebarOwnerLayout;

export interface SidebarPriorityContext {
  readonly activeCollaborationLeadSessionIds?: ReadonlySet<string>;
  /** Live unanswered interactions (matching session.generation) or active inputHandoffs.
   * These remain awaiting/Pending even while or after the task is viewed. */
  readonly awaitingSessionIds?: ReadonlySet<string>;
  readonly heldPriorityRanks?: ReadonlyMap<string, number>;
  readonly recentlyViewedAtMs?: ReadonlyMap<string, number>;
  /** The active task consumes normal done/awaiting attention immediately.
   * Suppress it synchronously so the acknowledgement effect cannot expose a
   * transient priority jump; error attention remains viewer-immune. */
  readonly viewedSessionId?: string;
  /** Exact done-attention receipts that survived the local 500ms
   * stability window. Keeping this as a shared projection makes row, rail,
   * sorting, and collapsed-project aggregation observe one transition. */
  readonly visibleDoneAttentionKeys?: ReadonlySet<string>;
}

export interface SidebarViewedPriorityState {
  prevViewedId?: string;
  readonly heldPriorityRanks: Map<string, number>;
  readonly recentlyViewedAtMs: Map<string, number>;
}

interface SidebarDoneAttentionObservation {
  readonly attentionKey: string;
  readonly firstObservedAtMs: number;
  revealed: boolean;
}

export interface SidebarDoneAttentionVisibilityState {
  readonly observations: Map<string, SidebarDoneAttentionObservation>;
}

export interface SidebarDoneAttentionVisibilityProjection {
  readonly visibleAttentionKeys: ReadonlySet<string>;
  readonly nextRevealDelayMs?: number;
}

export type SidebarRightStatus = "error" | "awaiting" | "running" | "done";

export const DEFAULT_SIDEBAR_DISPLAY_PREFERENCES: SidebarDisplayPreferences = {
  status: "active",
  listMode: "tasks",
  backendId: "all",
  lastActivity: "all",
  groupBy: "project",
  groupDialogue: true,
  groupDevice: true,
  showDeviceStrip: false,
  sortBy: "recency",
  projectOrder: "activity",
  mainViewMode: "list",
  pinnedViewMode: "text",
  sessionInfoFields: ["time"]
};

export const DEFAULT_SIDEBAR_OWNER_LAYOUT: SidebarOwnerLayout = {
  projectFilter: "all",
  manualProjectOrder: [],
  manualPinnedOrder: [],
  collapsedProjectIds: [],
  collapsedDialogue: false
};

const MAXIMUM_OWNER_LAYOUTS = 32;
const MAXIMUM_ORDERED_IDENTITIES = 2_048;
const MAXIMUM_IDENTITY_LENGTH = 4_096;
export const SIDEBAR_DONE_ATTENTION_DELAY_MS = 500;
export const SESSION_ATTENTION_ACK_RETRY_BASE_MS = 250;
export const SESSION_ATTENTION_ACK_RETRY_MAX_MS = 4_000;

export function sessionAttentionAcknowledgementRetryDelayMs(failureCount: number): number {
  const boundedFailureCount = Number.isFinite(failureCount)
    ? Math.max(1, Math.min(16, Math.trunc(failureCount)))
    : 1;
  return Math.min(
    SESSION_ATTENTION_ACK_RETRY_MAX_MS,
    SESSION_ATTENTION_ACK_RETRY_BASE_MS * (2 ** (boundedFailureCount - 1))
  );
}

/** Exact-CAS failures wait for a newer authoritative projection; only
 * transport/service availability failures retry the same cursor. */
export function retrySessionAttentionAcknowledgement(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String(error.code).toLocaleLowerCase()
    : "";
  return !new Set([
    String(Code.Aborted),
    String(Code.PermissionDenied),
    String(Code.Unauthenticated),
    String(Code.NotFound),
    String(Code.FailedPrecondition),
    "permission_denied",
    "unauthenticated",
    "revision_conflict",
    "generation_mismatch",
    "invalid_state_transition",
    "not_found",
    "operation_id_conflict",
    "operation_previously_failed"
  ]).has(code);
}

/** Small exact-key state machine used by the App effect. It prevents rerender
 * duplication, backs off transient failures, and makes route/cursor changes
 * invalidate both in-flight completions and scheduled retries. */
export class SessionAttentionAcknowledgementRetryTracker {
  #activeKey: string | undefined;
  #failureCount = 0;
  #phase: "ready" | "inFlight" | "waiting" | "settled" | "blocked" = "ready";

  activate(key: string | undefined): void {
    if (key === this.#activeKey) return;
    this.#activeKey = key;
    this.#failureCount = 0;
    this.#phase = "ready";
  }

  begin(key: string): boolean {
    if (this.#activeKey !== key || this.#phase !== "ready") return false;
    this.#phase = "inFlight";
    return true;
  }

  failed(key: string, error: unknown): number | undefined {
    if (this.#activeKey !== key || this.#phase !== "inFlight") return undefined;
    if (!retrySessionAttentionAcknowledgement(error)) {
      this.#phase = "blocked";
      return undefined;
    }
    this.#failureCount += 1;
    this.#phase = "waiting";
    return sessionAttentionAcknowledgementRetryDelayMs(this.#failureCount);
  }

  release(key: string): boolean {
    if (this.#activeKey !== key || this.#phase !== "waiting") return false;
    this.#phase = "ready";
    return true;
  }

  succeeded(key: string): void {
    if (this.#activeKey === key && this.#phase === "inFlight") this.#phase = "settled";
  }
}

export function createSidebarDoneAttentionVisibilityState(): SidebarDoneAttentionVisibilityState {
  return { observations: new Map() };
}

/** The done debounce uses local receipt time, not a comparison between a
 * service clock and a browser clock. A new exact cursor starts one monotonic
 * 500ms window; a running/cleared/newer projection cancels the old window. */
export function reconcileSidebarDoneAttentionVisibility(
  state: SidebarDoneAttentionVisibilityState,
  sessions: readonly SessionView[],
  monotonicNowMs: number
): SidebarDoneAttentionVisibilityProjection {
  if (!Number.isFinite(monotonicNowMs)) throw new Error("Sidebar attention clock must be finite.");
  const retainedSessionIds = new Set<string>();
  const visibleAttentionKeys = new Set<string>();
  let nextRevealDelayMs: number | undefined;
  for (const session of sessions) {
    const attention = session.attention;
    if (
      attention?.unread !== true ||
      attention.kind !== "done" ||
      session.state === "running" ||
      session.state === "retrying" ||
      session.state === "waiting"
    ) {
      state.observations.delete(session.id);
      continue;
    }
    retainedSessionIds.add(session.id);
    const attentionKey = sidebarDoneAttentionKey(session.id, attention.subjectCursor.opaqueToken);
    const previous = state.observations.get(session.id);
    const observation = previous?.attentionKey === attentionKey
      ? previous
      : { attentionKey, firstObservedAtMs: monotonicNowMs, revealed: false };
    state.observations.set(session.id, observation);
    const elapsedMs = Math.max(0, monotonicNowMs - observation.firstObservedAtMs);
    if (!observation.revealed && elapsedMs >= SIDEBAR_DONE_ATTENTION_DELAY_MS) {
      observation.revealed = true;
    }
    if (observation.revealed) {
      visibleAttentionKeys.add(attentionKey);
      continue;
    }
    const delayMs = Math.max(1, Math.ceil(SIDEBAR_DONE_ATTENTION_DELAY_MS - elapsedMs));
    nextRevealDelayMs = nextRevealDelayMs === undefined
      ? delayMs
      : Math.min(nextRevealDelayMs, delayMs);
  }
  for (const sessionId of state.observations.keys()) {
    if (!retainedSessionIds.has(sessionId)) state.observations.delete(sessionId);
  }
  return {
    visibleAttentionKeys,
    ...(nextRevealDelayMs === undefined ? {} : { nextRevealDelayMs })
  };
}

export function sidebarDoneAttentionKey(sessionId: string, cursorToken: string): string {
  return `${sessionId}\u0000${cursorToken}`;
}

export function normalizeSidebarOwnerLayouts(value: unknown): SidebarOwnerLayouts {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, SidebarOwnerLayout> = {};
  for (const [ownerId, candidate] of Object.entries(value).slice(0, MAXIMUM_OWNER_LAYOUTS)) {
    if (!validIdentity(ownerId)) continue;
    result[ownerId] = normalizeSidebarOwnerLayout(candidate);
  }
  return result;
}

export function normalizeSidebarOwnerLayout(value: unknown): SidebarOwnerLayout {
  const record = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const inbox = record["inboxSourceFilters"];
  const collapsed = record["collapsedInboxSections"];
  const partners = record["partnerList"];
  const list = partners !== null && typeof partners === "object" && !Array.isArray(partners)
    ? partners as Record<string, unknown> : undefined;
  return {
    ...normalizeSidebarListSourceFilters(record),
    ...(list ? { partnerList: {
      compact: list["compact"] === true, icons: list["icons"] === true,
      collapsed: list["collapsed"] === true,
      ...(typeof list["collapsedAvatars"] === "boolean" ? { collapsedAvatars: list["collapsedAvatars"] } : {})
    } } : {}),
    ...(inbox !== null && typeof inbox === "object" && !Array.isArray(inbox)
      ? { inboxSourceFilters: normalizeSidebarListSourceFilters(inbox as Record<string, unknown>) } : {}),
    ...(record["collapsedPinned"] === true ? { collapsedPinned: true } : {}),
    ...(Array.isArray(collapsed) ? { collapsedInboxSections: taskInboxSections.filter(section => collapsed.includes(section)) } : {}),
    manualProjectOrder: normalizeIdentityList(record["manualProjectOrder"]),
    manualPinnedOrder: normalizeIdentityList(record["manualPinnedOrder"]),
    collapsedProjectIds: normalizeIdentityList(record["collapsedProjectIds"]),
    collapsedDialogue: record["collapsedDialogue"] === true
  };
}

function normalizeSidebarListSourceFilters(record: Record<string, unknown>): SidebarListSourceFilters {
  const taskSource = normalizeTaskPluginFilter(record["taskSource"]);
  const creators = normalizeTaskCreatorFilter(record["creators"]);
  return {
    projectFilter: normalizeSidebarProjectFilter(record["projectFilter"]),
    ...(taskSource === undefined ? {} : { taskSource }),
    ...(record["hideScheduledTasks"] === true ? { hideScheduledTasks: true } : {}),
    ...(record["hideMessagingTasks"] === true ? { hideMessagingTasks: true } : {}),
    ...(record["hideTaskCreated"] === true ? { hideTaskCreated: true } : {}),
    ...(creators === undefined ? {} : { creators })
  };
}

export function normalizeSidebarDisplayPreferences(value: unknown): SidebarDisplayPreferences {
  const record = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const inbox = record["inboxDisplayFilters"];
  return {
    ...normalizeSidebarListDisplayFilters(record),
    status: record["status"] === "archived" || record["status"] === "all" ? record["status"] : "active",
    listMode: record["listMode"] === "inbox" ? "inbox" : "tasks",
    ...(inbox !== null && typeof inbox === "object" && !Array.isArray(inbox)
      ? { inboxDisplayFilters: normalizeSidebarListDisplayFilters(inbox as Record<string, unknown>) } : {}),
    groupBy: record["groupBy"] === "flat" ? "flat" : "project",
    groupDialogue: record["groupDialogue"] !== false,
    groupDevice: record["groupDevice"] !== false,
    showDeviceStrip: record["showDeviceStrip"] === true,
    sortBy: record["sortBy"] === "created" || record["sortBy"] === "priority"
      ? record["sortBy"]
      : "recency",
    projectOrder: record["projectOrder"] === "custom" ? "custom" : "activity",
    mainViewMode: record["mainViewMode"] === "text" ? "text" : "list",
    pinnedViewMode: record["pinnedViewMode"] === "list" || record["pinnedViewMode"] === "card"
      ? record["pinnedViewMode"]
      : "text",
    sessionInfoFields: normalizeSidebarSessionInfoFields(record["sessionInfoFields"])
  };
}

function normalizeSidebarListDisplayFilters(record: Record<string, unknown>): SidebarListDisplayFilters {
  const lastActivity = record["lastActivity"];
  return {
    ...(record["hideEmptyProjects"] === true ? { hideEmptyProjects: true } : {}),
    backendId: normalizeTaskBackendSelection(record["backendId"]) ?? "all",
    lastActivity: lastActivity === "1d" || lastActivity === "3d" || lastActivity === "7d" || lastActivity === "30d" ? lastActivity : "all"
  };
}

export function normalizeSidebarSessionInfoFields(value: unknown): readonly SidebarSessionInfoField[] {
  if (!Array.isArray(value)) return DEFAULT_SIDEBAR_DISPLAY_PREFERENCES.sessionInfoFields;
  const allowed = new Set<SidebarSessionInfoField>(["project", "projectName", "backend", "automation", "teammate", "remote", "time", "pr", "worktree", "tokens", "cost"]);
  const seen = new Set<SidebarSessionInfoField>();
  const result: SidebarSessionInfoField[] = [];
  for (const candidate of value) {
    if (typeof candidate !== "string" || !allowed.has(candidate as SidebarSessionInfoField)) continue;
    const field = candidate as SidebarSessionInfoField;
    if (seen.has(field)) continue;
    seen.add(field);
    result.push(field);
  }
  return result;
}

export function normalizeSidebarProjectFilter(value: unknown): SidebarProjectFilter {
  if (value === "all") return "all";
  const ids = normalizeIdentityList(value);
  return ids.length === 0 ? "all" : ids;
}

export function toggleSidebarProjectFilter(
  filter: SidebarProjectFilter,
  projectId: string
): SidebarProjectFilter {
  if (!validIdentity(projectId)) return filter;
  if (filter === "all") return [projectId];
  const normalized = normalizeSidebarProjectFilter(filter);
  if (normalized === "all") return [projectId];
  const next = normalized.includes(projectId)
    ? normalized.filter((candidate) => candidate !== projectId)
    : [...normalized, projectId];
  return next.length === 0 ? "all" : next;
}

export function sidebarContentFilterCount(layout: Pick<
  SidebarLayout,
  "status" | "backendId" | "lastActivity" | "projectFilter" | "taskSource" | "hideScheduledTasks" | "hideMessagingTasks" | "hideTaskCreated" | "creators"
>): number {
  return Number(layout.status !== "active")
    + Number(layout.backendId !== "all")
    + Number(layout.lastActivity !== "all")
    + Number(layout.projectFilter !== "all")
    + Number(layout.taskSource !== undefined)
    + Number(layout.hideScheduledTasks === true)
    + Number(layout.hideMessagingTasks === true)
    + Number(layout.hideTaskCreated === true)
    + Number(layout.creators !== undefined);
}

export function filterSidebarSessions(
  sessions: readonly SessionView[],
  layout: Pick<SidebarLayout, "backendId" | "lastActivity" | "projectFilter">,
  nowMs: number,
  hiddenProjectIds: ReadonlySet<string> = new Set()
): readonly SessionView[] {
  if (!Number.isFinite(nowMs)) throw new Error("Sidebar filter clock must be finite.");
  const projectIds = layout.projectFilter === "all" ? undefined : new Set(layout.projectFilter);
  const cutoff = sidebarLastActivityCutoff(layout.lastActivity, nowMs);
  const backends = taskBackendIds(layout.backendId);
  return sessions.filter((session) => {
    if (backends.length && !backends.includes(session.backendId)) return false;
    if (cutoff !== undefined && session.updatedAt < cutoff) return false;
    if (projectIds === undefined) return true;
    const projectId = sidebarNavigationProjectId(session, hiddenProjectIds);
    return projectId === undefined
      ? projectIds.has(SIDEBAR_DIALOGUE_FILTER_ID)
      : projectIds.has(projectId);
  });
}

/** Hiding a project changes its navigation group, never the Session's persisted membership. */
export function sidebarNavigationProjectId(session: Pick<SessionView, "projectId">, hiddenProjectIds: ReadonlySet<string>): string | undefined {
  return session.projectId !== undefined && hiddenProjectIds.has(session.projectId) ? undefined : session.projectId;
}

export function sidebarLastActivityCutoff(
  lastActivity: SidebarLastActivity,
  nowMs: number
): number | undefined {
  if (lastActivity === "all") return undefined;
  const days = lastActivity === "1d" ? 1 : lastActivity === "3d" ? 3 : lastActivity === "7d" ? 7 : 30;
  return nowMs - days * 24 * 60 * 60 * 1_000;
}

/** Re-selecting a field moves it to the end, matching the visible information order. */
export function toggleSidebarSessionInfoField(
  fields: readonly SidebarSessionInfoField[],
  field: SidebarSessionInfoField
): readonly SidebarSessionInfoField[] {
  const normalized = normalizeSidebarSessionInfoFields(fields);
  return normalized.includes(field)
    ? normalized.filter((candidate) => candidate !== field)
    : [...normalized, field];
}

export function withSidebarDisplayPreferences(
  preferences: SidebarDisplayPreferences,
  patch: Partial<SidebarDisplayPreferences>
): SidebarDisplayPreferences {
  return normalizeSidebarDisplayPreferences({ ...preferences, ...patch,
    ...(patch.inboxDisplayFilters === undefined ? {} : { inboxDisplayFilters: { ...preferences.inboxDisplayFilters, ...patch.inboxDisplayFilters } })
  });
}

export function sidebarOwnerLayoutFor(layouts: SidebarOwnerLayouts, ownerId: string | undefined): SidebarOwnerLayout {
  if (ownerId === undefined || !validIdentity(ownerId)) return DEFAULT_SIDEBAR_OWNER_LAYOUT;
  return layouts[ownerId] ?? DEFAULT_SIDEBAR_OWNER_LAYOUT;
}

export function withSidebarOwnerLayout(
  layouts: SidebarOwnerLayouts,
  ownerId: string,
  update: SidebarOwnerLayoutUpdate
): SidebarOwnerLayouts {
  if (!validIdentity(ownerId)) return layouts;
  const previous = sidebarOwnerLayoutFor(layouts, ownerId);
  const patch = typeof update === "function" ? update(previous) : update;
  const nextLayout = normalizeSidebarOwnerLayout({
    ...previous,
    ...patch,
    ...(patch.inboxSourceFilters === undefined ? {} : { inboxSourceFilters: { ...previous.inboxSourceFilters, ...patch.inboxSourceFilters } })
  });
  const entries = Object.entries(layouts).filter(([candidate]) => candidate !== ownerId);
  // Keep the active owner even when malformed IndexedDB data was already over
  // the bound. Most-recently changed owners stay at the end of insertion order.
  const retained = entries.slice(Math.max(0, entries.length - (MAXIMUM_OWNER_LAYOUTS - 1)));
  return Object.fromEntries([...retained, [ownerId, nextLayout]]);
}

/** Reconciles a persisted manual order against the complete current catalogue.
 * Existing active identities keep their rank, stale identities are removed,
 * and newly discovered identities append in the supplied discovery order. */
export function normalizeManualSidebarOrder(
  previous: readonly string[],
  activeIds: readonly string[]
): readonly string[] {
  const active = new Set(normalizeIdentityList(activeIds));
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of previous) {
    if (!active.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  for (const id of activeIds) {
    if (!active.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Filtered-drag invariant: only visible slots are rewritten. Hidden
 * projects/tasks keep their exact full-order positions across search, archive,
 * project filters, and later restoration. */
export function mergeVisibleSidebarReorder(
  currentFullOrder: readonly string[],
  visibleNewOrder: readonly string[]
): readonly string[] {
  const visible = new Set(visibleNewOrder);
  const queue = [...visibleNewOrder];
  const result: string[] = [];
  for (const id of currentFullOrder) {
    if (!visible.has(id)) {
      result.push(id);
      continue;
    }
    result.push(queue.shift() ?? id);
  }
  result.push(...queue);
  return result;
}

export function manualSidebarOrderAfterVisibleReorder(
  previous: readonly string[],
  allActiveIds: readonly string[],
  visibleNewOrder: readonly string[]
): readonly string[] {
  return mergeVisibleSidebarReorder(
    normalizeManualSidebarOrder(previous, allActiveIds),
    normalizeIdentityList(visibleNewOrder)
  );
}

export function promoteNewPinnedSidebarIds(
  previous: readonly string[],
  allPinnedIds: readonly string[],
  newlyPinnedIds: readonly string[]
): readonly string[] {
  const normalized = normalizeManualSidebarOrder(previous, allPinnedIds);
  const newlyPinned = new Set(newlyPinnedIds);
  return [
    ...allPinnedIds.filter((id, index) => newlyPinned.has(id) && allPinnedIds.indexOf(id) === index),
    ...normalized.filter((id) => !newlyPinned.has(id))
  ];
}

export function sortSidebarSessions(
  sessions: readonly SessionView[],
  sortBy: SidebarTaskSort,
  priorityContext: SidebarPriorityContext = {}
): readonly SessionView[] {
  return [...sessions].sort((left, right) => {
    if (sortBy === "created") {
      return (right.createdAt ?? 0) - (left.createdAt ?? 0)
        || left.id.localeCompare(right.id);
    }
    if (sortBy === "priority") {
      const priority = sidebarSessionPriority(left, priorityContext) - sidebarSessionPriority(right, priorityContext);
      if (priority !== 0) return priority;
      return sidebarPriorityRecencyMs(right, priorityContext) - sidebarPriorityRecencyMs(left, priorityContext)
        || left.id.localeCompare(right.id);
    }
    return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id);
  });
}

export function sortSidebarTargets(
  targets: readonly TargetView[],
  sessions: readonly SessionView[],
  sortBy: SidebarTaskSort,
  projectOrder: SidebarProjectOrder,
  manualProjectOrder: readonly string[],
  priorityContext: SidebarPriorityContext = {}
): readonly TargetView[] {
  if (projectOrder === "custom") {
    // Filtering the last task out of a project must not retire its manual slot.
    const rank = new Map(normalizeManualSidebarOrder(manualProjectOrder, targets.map(target => target.id)).map((id, index) => [id, index]));
    return [...targets].sort((left, right) =>
      (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER)
      || left.name.localeCompare(right.name)
      || left.id.localeCompare(right.id));
  }
  const summaries = new Map(targets.map((target) => {
    const owned = sessions.filter((session) => session.projectId === target.id);
    return [target.id, {
      priority: owned.length === 0
        ? Number.MAX_SAFE_INTEGER
        : Math.min(...owned.map((session) => sidebarSessionPriority(session, priorityContext))),
      activity: owned.reduce(
        (latest, session) => Math.max(
          latest,
          sortBy === "priority"
            ? sidebarPriorityRecencyMs(session, priorityContext)
            : sortBy === "created"
              ? session.createdAt ?? 0
              : session.updatedAt
        ),
        0
      )
    }];
  }));
  return [...targets].sort((left, right) => {
    const leftSummary = summaries.get(left.id)!;
    const rightSummary = summaries.get(right.id)!;
    if (sortBy === "priority" && leftSummary.priority !== rightSummary.priority) {
      return leftSummary.priority - rightSummary.priority;
    }
    return rightSummary.activity - leftSummary.activity
      || left.name.localeCompare(right.name)
      || left.id.localeCompare(right.id);
  });
}

export function liveAwaitingSessionIds(snapshot: {
  readonly sessions: readonly Pick<SessionView, "id" | "generation">[];
  readonly interactions: readonly Pick<InteractionView, "sessionId" | "generation">[];
  readonly inputHandoffs?: readonly { readonly sessionId: string; readonly requestId: string; readonly generation: number; readonly stepNumber: number }[];
}): ReadonlySet<string> {
  const generations = new Map(snapshot.sessions.map((session) => [session.id, session.generation] as const));
  const awaiting = new Set<string>();
  for (const interaction of snapshot.interactions) {
    if (generations.get(interaction.sessionId) === interaction.generation) {
      awaiting.add(interaction.sessionId);
    }
  }
  for (const handoff of snapshot.inputHandoffs ?? []) {
    const sessionGeneration = generations.get(handoff.sessionId);
    if (
      sessionGeneration !== undefined &&
      Number.isSafeInteger(handoff.generation) &&
      handoff.generation > 0 &&
      BigInt(handoff.generation) === sessionGeneration &&
      typeof handoff.requestId === "string" &&
      handoff.requestId.length > 0 &&
      handoff.requestId.length <= 128 &&
      Number.isSafeInteger(handoff.stepNumber) &&
      handoff.stepNumber > 0
    ) {
      awaiting.add(handoff.sessionId);
    }
  }
  return awaiting;
}

export function sidebarSessionNaturalPriority(
  session: SessionView,
  context: Pick<SidebarPriorityContext, "viewedSessionId" | "visibleDoneAttentionKeys" | "awaitingSessionIds"> = {}
): number {
  const attention = visibleSidebarAttention(session, context);
  if (
    (!session.archived && context.awaitingSessionIds?.has(session.id) === true) ||
    (attention?.unread === true && (attention.kind === "awaiting" || attention.kind === "error"))
  ) return 0;
  if (attention?.kind === "done" && attention.unread) return 1;
  if (session.state === "running" || session.state === "retrying") return 2;
  return 3;
}

export function sidebarSessionPriority(
  session: SessionView,
  context: SidebarPriorityContext = {}
): number {
  const natural = sidebarSessionNaturalPriority(session, context);
  const held = context.heldPriorityRanks?.get(session.id);
  return held === undefined ? natural : Math.min(natural, held);
}

export function sidebarPriorityRecencyMs(
  session: SessionView,
  context: SidebarPriorityContext = {}
): number {
  if (sidebarSessionNaturalPriority(session, context) !== 3) return session.updatedAt;
  return Math.max(session.updatedAt, context.recentlyViewedAtMs?.get(session.id) ?? 0);
}

export function createSidebarViewedPriorityState(): SidebarViewedPriorityState {
  return { heldPriorityRanks: new Map(), recentlyViewedAtMs: new Map() };
}

export function holdSidebarViewedPriorityRank(
  state: SidebarViewedPriorityState,
  session: SessionView,
  context: Pick<SidebarPriorityContext, "viewedSessionId" | "visibleDoneAttentionKeys" | "awaitingSessionIds"> = {}
): void {
  const natural = sidebarSessionNaturalPriority(session, context);
  const held = state.heldPriorityRanks.get(session.id);
  state.heldPriorityRanks.set(session.id, held === undefined ? natural : Math.min(held, natural));
}

export function advanceSidebarViewedPriority(
  state: SidebarViewedPriorityState,
  viewedSession: SessionView | undefined,
  nowMs: number,
  context: Pick<SidebarPriorityContext, "visibleDoneAttentionKeys" | "awaitingSessionIds"> = {}
): SidebarViewedPriorityState {
  const newlyViewed = viewedSession !== undefined && state.prevViewedId !== viewedSession.id;
  if (state.prevViewedId !== undefined && state.prevViewedId !== viewedSession?.id) {
    if (state.heldPriorityRanks.get(state.prevViewedId) === 1) {
      state.recentlyViewedAtMs.set(state.prevViewedId, nowMs);
    }
    state.heldPriorityRanks.delete(state.prevViewedId);
  }
  if (viewedSession !== undefined) {
    holdSidebarViewedPriorityRank(
      state,
      viewedSession,
      newlyViewed ? context : { ...context, viewedSessionId: viewedSession.id }
    );
  }
  state.prevViewedId = viewedSession?.id;
  return state;
}

export function ordinaryActiveTask(session: SessionView): boolean {
  return !session.hidden && !session.derivationOrigin?.sideChat && matchesTaskListStatus(session, "active", "list");
}

export function viewerAttentionCursor(session: SessionView): TimelineHistoryCursorView | undefined {
  const attention = session.attention;
  if ((session.collaborationWorker || session.pairedWorkerOrigin)
    && (attention?.kind !== "done" || attention.manualUnread)) return undefined;
  return attention?.unread === true && attention.kind !== "error"
    ? attention.attentionCursor
    : undefined;
}

export function viewerAttentionCursorWhenHistoryReady(
  session: SessionView,
  snapshotGeneration: bigint,
  history: {
    readonly sessionId: string;
    readonly generation: bigint;
    readonly initialized: boolean;
    readonly loading: boolean;
    readonly error?: string;
  } | undefined,
  documentForeground: boolean
): TimelineHistoryCursorView | undefined {
  if (
    !documentForeground ||
    history?.sessionId !== session.id ||
    history.generation !== snapshotGeneration ||
    !history.initialized ||
    history.loading ||
    history.error !== undefined
  ) return undefined;
  return viewerAttentionCursor(session);
}

export function sessionAttentionAcknowledgementKey(
  serverId: string,
  profileId: string,
  sessionId: string,
  snapshotGeneration: bigint,
  cursor: TimelineHistoryCursorView
): string {
  return JSON.stringify([
    serverId,
    profileId,
    sessionId,
    snapshotGeneration.toString(),
    cursor.generation.toString(),
    cursor.sequence.toString(),
    cursor.opaqueToken
  ]);
}

export function sidebarAttentionReadKey(session: Pick<SessionView, "id" | "backendId" | "targetId" | "generation">): string {
  return JSON.stringify([session.id, session.backendId, session.targetId, session.generation.toString()]);
}

export function projectSidebarReadAttention(sessions: readonly SessionView[], cursors: ReadonlyMap<string, TimelineHistoryCursorView>): readonly SessionView[] {
  if (!cursors.size) return sessions;
  return sessions.map(session => {
    const attention = session.attention;
    if (!attention?.unread || attention.kind === "error") return session;
    const seen = cursors.get(sidebarAttentionReadKey(session)), current = attention.attentionCursor;
    return seen?.generation === current.generation && seen.sequence >= current.sequence
      ? { ...session, attention: { ...attention, unread: false } } : session;
  });
}

export function visibleSidebarAttention(
  session: SessionView,
  context: Pick<SidebarPriorityContext, "viewedSessionId" | "visibleDoneAttentionKeys"> = {}
): SessionView["attention"] {
  const attention = session.attention;
  if (attention?.unread !== true) return undefined;
  if (attention.kind === "error" && attention.errorExpiresAt !== undefined && Date.now() >= attention.errorExpiresAt) return undefined;
  if (attention.manualUnread) return attention;
  if (context.viewedSessionId === session.id && attention.kind !== "error") return undefined;
  if (attention.kind === "done" && context.visibleDoneAttentionKeys !== undefined) {
    const key = sidebarDoneAttentionKey(session.id, attention.subjectCursor.opaqueToken);
    if (!context.visibleDoneAttentionKeys.has(key)) return undefined;
  }
  return attention;
}

export function sidebarSessionIndicatorState(
  session: SessionView,
  context: Pick<SidebarPriorityContext, "viewedSessionId" | "visibleDoneAttentionKeys" | "activeCollaborationLeadSessionIds" | "awaitingSessionIds"> = {}
): SidebarRightStatus | undefined {
  const attention = visibleSidebarAttention(session, context);
  if (attention?.kind === "error") return "error";
  if (attention?.kind === "awaiting" || (!session.archived && context.awaitingSessionIds?.has(session.id) === true)) return "awaiting";
  // Right-slot status is intentionally independent from sort rank: a live
  // run outranks a delayed/stale completion on the same transient projection.
  if (session.state === "running" || session.state === "retrying"
    || !session.archived && context.activeCollaborationLeadSessionIds?.has(session.id)) return "running";
  if (attention?.kind === "done") return "done";
  return undefined;
}

export function sidebarGroupIndicatorState(
  sessions: readonly SessionView[],
  context: Pick<SidebarPriorityContext, "viewedSessionId" | "visibleDoneAttentionKeys" | "activeCollaborationLeadSessionIds" | "awaitingSessionIds"> = {}
): SidebarRightStatus | undefined {
  const rank: Readonly<Record<SidebarRightStatus, number>> = {
    error: 0,
    awaiting: 1,
    running: 2,
    done: 3
  };
  return sessions
    .map((session) => ({ status: sidebarSessionIndicatorState(session, context), updatedAt: session.updatedAt }))
    .filter((candidate): candidate is { readonly status: SidebarRightStatus; readonly updatedAt: number } => candidate.status !== undefined)
    .sort((left, right) => rank[left.status] - rank[right.status] || right.updatedAt - left.updatedAt)[0]?.status;
}

export function sameSidebarOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function normalizeIdentityList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value.slice(0, MAXIMUM_ORDERED_IDENTITIES)) {
    if (!validIdentity(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

function validIdentity(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAXIMUM_IDENTITY_LENGTH
    && !/[\u0000-\u001f\u007f]/u.test(value);
}
