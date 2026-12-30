import { matchesTaskListStatus } from "@joko/contracts";
import type { AppSnapshot, ConnectionProfile, MachineCacheView, MachinePresenceView, MachineScheduleCacheView, MachineSessionCacheView, PermissionMode, ScheduleRunHistoryView, ScheduleView, SessionMessageSearchCollectionOptions, SessionMessageSearchMatchView, SessionMessageSearchResultView, TaskTagColorView, TaskTagDisplayView } from "./model.js";
import { hasPartnerTaskIdentity, liveInboxSources } from "./task-inbox-sources.js";

export type MachineSelection = "all" | readonly string[];

const MAX_SELECTED_MACHINES = 64;
const MAX_CACHED_SESSIONS = 500;
const MAX_CACHED_SCHEDULES = 250;
const MAX_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 512;
const MAX_SCHEDULE_TEXT_LENGTH = 4_096;
const SESSION_STATES = new Set<MachineSessionCacheView["state"]>(["idle", "running", "waiting", "retrying", "error", "closed"]);
const SCHEDULE_RUN_STATES = new Set<ScheduleRunHistoryView["state"]>(["completed", "failed", "skipped", "aborted", "interrupted", "running"]);
const PERMISSION_MODES = new Set<PermissionMode>(["ask", "acceptEdits", "auto", "bypassPermissions"]);
const TASK_TAG_COLORS = new Set<TaskTagColorView>([
  "red", "orange", "yellow", "green", "blue", "purple",
  "gray", "pink", "coral", "teal", "indigo", "white"
]);

export function normalizeMachineSelection(value: unknown): MachineSelection {
  if (value === "all") return "all";
  if (!Array.isArray(value)) return "all";
  const selected: string[] = [];
  for (const candidate of value) {
    if (!safeIdentifier(candidate) || selected.includes(candidate)) continue;
    selected.push(candidate);
    if (selected.length >= MAX_SELECTED_MACHINES) break;
  }
  return selected.length === 0 ? "all" : selected;
}

export function selectedMachineProfileIds(
  selection: MachineSelection,
  profiles: readonly ConnectionProfile[]
): readonly string[] {
  if (selection === "all") return profiles.map((profile) => profile.id);
  const available = new Set(profiles.map((profile) => profile.id));
  return selection.filter((id) => available.has(id));
}

export function remoteMachineProfileKey(profile: ConnectionProfile): string {
  return `${profile.id}\u0000${profile.origin}\u0000${profile.serverId}\u0000${profile.endpointPublicKey ?? ""}\u0000${profile.transportKind ?? "https"}`;
}

/** A Target may also have task checkouts. Only its registered root identifies the project. */
export function registeredProjectWorkspaces({ targets, workspaces }: Pick<AppSnapshot, "targets" | "workspaces">) {
  const roots = new Map(targets.map(target => [target.id, target.workspaceId]));
  return workspaces.filter(row => row.id && row.id === roots.get(row.targetId));
}

export function projectWorkspacePaths(snapshot: Pick<AppSnapshot, "targets" | "workspaces">) {
  return new Map(registeredProjectWorkspaces(snapshot).map(row => [row.targetId, row.serverPath]));
}

/** Navigation projects are independent of the execution target sent to a Backend. */
export function navigationProjectSessionIds(snapshot: Pick<AppSnapshot, "targets" | "workspaces" | "sessions">): ReadonlyMap<string, readonly string[]> {
  const workspaces = new Set(registeredProjectWorkspaces(snapshot).filter(workspace => workspace.kind === "userProject").map(workspace => workspace.targetId));
  const projects = new Map<string, string[]>(snapshot.targets.filter(target => !target.archived && workspaces.has(target.id))
    .map(target => [target.id, []]));
  for (const session of snapshot.sessions) {
    if (session.projectId === undefined || session.hidden || session.derivationOrigin?.sideChat) continue;
    projects.get(session.projectId)?.push(session.id);
  }
  return projects;
}

export function pinnedNavigationSessionIds(snapshot: Pick<AppSnapshot, "targets" | "workspaces" | "sessions">): ReadonlySet<string> {
  const projects = navigationProjectSessionIds(snapshot);
  const pinned = new Set(snapshot.targets.filter(target => target.pinned).flatMap(target => projects.get(target.id) ?? []));
  for (const session of snapshot.sessions) {
    if (session.pinned && !session.hidden && !session.derivationOrigin?.sideChat) pinned.add(session.id);
  }
  return pinned;
}

export interface CollectedNavigationMessageMatches {
  readonly matches: readonly SessionMessageSearchMatchView[];
  readonly poolCapped: boolean;
}

/** Search disjoint navigation members within the v1 limit of 1,000 identifiers per filter. */
export async function collectNavigationMessageMatches(
  client: { searchAllSessionMessages(query: string, options: SessionMessageSearchCollectionOptions): Promise<SessionMessageSearchResultView> },
  query: string,
  options: SessionMessageSearchCollectionOptions
): Promise<CollectedNavigationMessageMatches> {
  const limit = 1_000;
  const ids = options.filters?.sessionIds;
  if (!ids || ids.length <= limit) {
    const result = await client.searchAllSessionMessages(query, options);
    return { matches: result.matches, poolCapped: result.poolCapped };
  }
  const members = [...new Set(ids)];
  for (let attempt = 0; attempt < 2; attempt++) {
    let revision: bigint | undefined;
    let poolCapped = false;
    const matches: SessionMessageSearchMatchView[] = [];
    for (let offset = 0; offset < members.length; offset += limit) {
      options.signal?.throwIfAborted();
      const batch = await client.searchAllSessionMessages(query, {
        ...options, filters: { ...options.filters, sessionIds: members.slice(offset, offset + limit) }
      });
      if (revision !== undefined && revision !== batch.revision) break;
      revision = batch.revision;
      poolCapped ||= batch.poolCapped;
      matches.push(...batch.matches);
      if (offset + limit >= members.length) return { matches, poolCapped };
    }
  }
  throw new Error("Message-search results changed while the navigation selection was loading.");
}

export function toggleMachineProfile(
  selection: MachineSelection,
  profileId: string,
  profiles: readonly ConnectionProfile[]
): MachineSelection {
  const allIds = profiles.map((profile) => profile.id);
  if (!allIds.includes(profileId)) return selection;
  if (selection === "all") return [profileId];
  const selected = new Set(selection);
  if (selected.has(profileId)) selected.delete(profileId);
  else selected.add(profileId);
  if (selected.size === 0) return "all";
  if (selected.size === allIds.length && allIds.every((id) => selected.has(id))) return "all";
  return allIds.filter((id) => selected.has(id));
}

export function machineCacheFromSnapshot(profile: ConnectionProfile, snapshot: AppSnapshot, now = Date.now()): MachineCacheView {
  const targets = new Map(snapshot.targets.map((target) => [target.id, target] as const));
  const backends = new Map(snapshot.backends.map(backend => [backend.id, backend.name] as const));
  const schedulesBySession = new Map(snapshot.schedules.flatMap(schedule => schedule.sessionId === undefined ? [] : [[schedule.sessionId, schedule.name] as const]));
  const navigationTargets = new Set(registeredProjectWorkspaces(snapshot).filter(workspace => workspace.kind === "userProject").map(workspace => workspace.targetId));
  const interactions = new Map(snapshot.interactions.map((interaction) => [interaction.sessionId, interaction.kind] as const));
  const cursor = snapshot.generation > 0n && snapshot.cursor >= 0n
    ? { generation: snapshot.generation.toString(), sequence: snapshot.cursor.toString() }
    : undefined;
  const deviceId = cursor && snapshot.revision > 0n && safeIdentifier(profile.deviceId) ? profile.deviceId : undefined;
  const inboxSources = new Map((deviceId ? liveInboxSources(snapshot) : []).map(source => [source.session.id, source]));
  const schedules = [...snapshot.schedules]
    .filter((schedule) => safeIdentifier(schedule.id) && safeIdentifier(schedule.targetId) && safeIdentifier(schedule.backendId))
    .sort((left, right) => (right.lastRun?.at ?? 0) - (left.lastRun?.at ?? 0) || left.id.localeCompare(right.id))
    .slice(0, MAX_CACHED_SCHEDULES)
    .map((schedule): MachineScheduleCacheView => {
      const target = targets.get(schedule.targetId);
      const targetName = boundedText(target?.workspaceName || target?.name, MAX_NAME_LENGTH);
      const scriptCommand = schedule.script?.command === undefined ? undefined : schedule.script.command.slice(0, 2_048);
      return {
        id: schedule.id,
        name: boundedText(schedule.name, MAX_NAME_LENGTH) || schedule.id,
        targetId: schedule.targetId,
        ...(targetName === "" ? {} : { targetName }),
        source: schedule.source,
        backendId: schedule.backendId,
        sessionMode: schedule.sessionMode,
        ...(schedule.sessionId !== undefined && safeIdentifier(schedule.sessionId) ? { sessionId: schedule.sessionId } : {}),
        enabled: schedule.enabled,
        kind: schedule.kind,
        expression: schedule.expression.slice(0, MAX_ID_LENGTH),
        timezone: schedule.timezone.slice(0, 128) || "UTC",
        inputText: schedule.inputText.slice(0, MAX_SCHEDULE_TEXT_LENGTH),
        executionMode: schedule.executionMode,
        ...(scriptCommand === undefined ? {} : { scriptCommand }),
        permissionMode: schedule.permissionMode,
        planMode: schedule.planMode,
        silentWhenIdle: schedule.silentWhenIdle,
        notifyDesktop: schedule.notifyDesktop,
        overlapPolicy: schedule.overlapPolicy,
        misfirePolicy: schedule.misfirePolicy,
        ...(schedule.expireAt !== undefined && Number.isSafeInteger(schedule.expireAt) && schedule.expireAt >= 0 ? { expireAt: schedule.expireAt } : {}),
        ...(schedule.nextRunAt !== undefined && Number.isSafeInteger(schedule.nextRunAt) && schedule.nextRunAt >= 0 ? { nextRunAt: schedule.nextRunAt } : {}),
        ...(schedule.lastRun !== undefined && Number.isSafeInteger(schedule.lastRun.at) && schedule.lastRun.at >= 0 ? { lastRun: { state: schedule.lastRun.state, at: schedule.lastRun.at } } : {}),
        unreadRunCount: Math.max(0, Math.trunc(schedule.unreadRunCount))
      };
    });
  return {
    profileId: profile.id,
    serverId: profile.serverId,
    ...(deviceId ? { deviceId } : {}),
    name: boundedText(profile.name, MAX_NAME_LENGTH) || boundedText(snapshot.server.name, MAX_NAME_LENGTH) || profile.id,
    origin: profile.origin,
    updatedAt: now,
    ...(cursor === undefined ? {} : { cursor }),
    ...(schedules.length === 0 ? {} : { schedules }),
    sessions: [...snapshot.sessions]
      .filter((session) => !session.hidden && !session.derivationOrigin?.sideChat && matchesTaskListStatus(session, "all", "search") && safeIdentifier(session.id))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
      .slice(0, MAX_CACHED_SESSIONS)
      .map((session) => {
        const targetName = boundedText(targets.get(session.targetId)?.name, MAX_NAME_LENGTH);
        const project = session.projectId === undefined ? undefined : targets.get(session.projectId);
        const projectName = boundedText(project?.name, MAX_NAME_LENGTH);
        const source = inboxSources.get(session.id);
        const backendName = boundedText(backends.get(session.backendId), MAX_NAME_LENGTH);
        const automationLabel = boundedText(session.automationOrigin?.scheduleName ?? schedulesBySession.get(session.id), MAX_NAME_LENGTH);
        return {
          id: session.id,
          name: boundedText(session.name, MAX_NAME_LENGTH) || session.id,
          state: session.state,
          ...(targetName === "" ? {} : { targetName }),
          ...(safeIdentifier(session.backendId) ? { backendId: session.backendId } : {}),
          ...(safeIdentifier(session.backendId) && backendName ? { backendName } : {}),
          ...(automationLabel ? { automationLabel } : {}),
          ...(hasPartnerTaskIdentity(session) ? { teammateTask: true as const } : {}),
          project: project !== undefined && !project.archived && safeIdentifier(project.id) && projectName !== ""
            ? { id: project.id, name: projectName, ...(project.pinned && navigationTargets.has(project.id) ? { pinned: true as const } : {}) } : null,
          pinned: session.pinned,
          archived: session.archived,
          ...(session.collaborationWorker || session.pairedWorkerOrigin ? { collaborationWorker: true } : {}),
          ...(session.pairedWorkerOrigin?.released ? { pairedWorkerOrigin: { released: true as const } } : {}),
          lastActivityAt: session.updatedAt,
          ...(source && typeof session.inboxSnoozeAllowed === "boolean" && safeIdentifier(session.backendId)
            && safeIdentifier(session.targetId) && cacheTime(session.updatedAt) && session.generation > 0n ? {
            inbox: { targetId: session.targetId, generation: session.generation.toString(), allowed: session.inboxSnoozeAllowed,
              subscribed: source.subscribed, teammate: source.teammate,
              ...(source.inboxPolicy && { inboxPolicy: source.inboxPolicy }),
              ...(source.projectMuted && { projectMuted: true as const }),
              ...(session.inboxCompletion ? { completion: session.inboxCompletion } : {}),
              ...(session.inboxAutoRunHoldUntil === undefined ? {} : { inboxAutoRunHoldUntil: session.inboxAutoRunHoldUntil }),
              ...(session.completionBlocked ? { completionBlocked: true as const } : {}),
              ...(cacheTime(source.unreadActivityAt) ? { unreadActivityAt: source.unreadActivityAt } : {}),
              ...(source.scheduleNotice && { scheduleNotice: source.scheduleNotice }),
              ...(session.lastUserInputAt === undefined ? {} : { lastUserInputAt: session.lastUserInputAt }),
              ...(session.snooze ? { snooze: { setAt: session.snooze.setAt, ...(session.snooze.until === undefined ? {} : { until: session.snooze.until }) } } : {})
            }
          } : {}),
          ...(session.attention === undefined ? {} : {
            attentionKind: session.attention.kind,
            ...(session.attention.errorExpiresAt !== undefined && { errorExpiresAt: session.attention.errorExpiresAt }),
            attentionUnread: session.attention.unread
          }),
          ...(interactions.get(session.id) === undefined ? {} : { interactionKind: interactions.get(session.id) }),
          taskTags: (session.taskTags ?? []).map(({ id, name, color, presetKey, nameCustomized }) => ({
            id,
            name,
            color,
            ...(presetKey === undefined ? {} : { presetKey }),
            nameCustomized
          }))
        };
      })
  };
}

export function normalizeMachineCache(value: unknown): MachineCacheView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["name", "origin", "profileId", "serverId", "deviceId", "sessions", "schedules", "updatedAt", "cursor"].includes(key)) ||
    (record["deviceId"] !== undefined && !safeIdentifier(record["deviceId"])) ||
    !safeIdentifier(record["profileId"]) || !safeIdentifier(record["serverId"]) ||
    typeof record["origin"] !== "string" || record["origin"].length > 2_048 || !Array.isArray(record["sessions"])) return undefined;
  if (typeof record["updatedAt"] !== "number" || !Number.isSafeInteger(record["updatedAt"]) || record["updatedAt"] < 0) return undefined;
  const name = boundedText(record["name"], MAX_NAME_LENGTH);
  if (name === "" || name !== record["name"]) return undefined;
  const cursor = normalizeMachineCacheCursor(record["cursor"]);
  if (record["cursor"] !== undefined && cursor === undefined) return undefined;
  const rawSessions = record["sessions"];
  if (rawSessions.length > MAX_CACHED_SESSIONS) return undefined;
  const sessions: MachineSessionCacheView[] = [];
  for (const raw of rawSessions) {
    const session = normalizeCachedSession(raw);
    if (session === undefined || sessions.some((candidate) => candidate.id === session.id)) return undefined;
    sessions.push(session);
  }
  let schedules: MachineScheduleCacheView[] | undefined;
  if (record["schedules"] !== undefined) {
    if (!Array.isArray(record["schedules"]) || record["schedules"].length > MAX_CACHED_SCHEDULES) return undefined;
    schedules = [];
    for (const raw of record["schedules"]) {
      const schedule = normalizeCachedSchedule(raw);
      if (schedule === undefined || schedules.some((candidate) => candidate.id === schedule.id)) return undefined;
      schedules.push(schedule);
    }
  }
  return {
    profileId: record["profileId"],
    serverId: record["serverId"],
    ...(safeIdentifier(record["deviceId"]) ? { deviceId: record["deviceId"] } : {}),
    name,
    origin: record["origin"],
    updatedAt: record["updatedAt"],
    ...(cursor === undefined ? {} : { cursor }),
    ...(schedules === undefined ? {} : { schedules }),
    sessions
  };
}

function normalizeMachineCacheCursor(value: unknown): MachineCacheView["cursor"] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { generation, sequence } = record;
  const unsigned = /^(?:0|[1-9][0-9]{0,19})$/u;
  if (Object.keys(record).sort().join(",") !== "generation,sequence" || typeof generation !== "string"
    || !unsigned.test(generation) || generation === "0" || typeof sequence !== "string" || !unsigned.test(sequence)
    || BigInt(generation) > 0xffff_ffff_ffff_ffffn || BigInt(sequence) > 0xffff_ffff_ffff_ffffn) return undefined;
  return { generation, sequence };
}

export function machineCacheCanReplace(current: MachineCacheView | undefined, incoming: MachineCacheView): boolean {
  if (current?.cursor === undefined || current.profileId !== incoming.profileId
    || current.serverId !== incoming.serverId || current.origin !== incoming.origin
    || current.deviceId !== undefined && incoming.deviceId !== undefined && current.deviceId !== incoming.deviceId) return true;
  if (incoming.cursor === undefined) return false;
  return current.cursor.generation !== incoming.cursor.generation || BigInt(incoming.cursor.sequence) >= BigInt(current.cursor.sequence);
}

export function selectedRemoteMachineCaches(
  caches: readonly MachineCacheView[],
  activeProfileId: string,
  selection: MachineSelection,
  profiles: readonly ConnectionProfile[]
): readonly MachineCacheView[] {
  const selected = new Set(selectedMachineProfileIds(selection, profiles));
  return caches
    .filter((cache) => cache.profileId !== activeProfileId && selected.has(cache.profileId))
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }) || left.profileId.localeCompare(right.profileId));
}

/**
 * Selects only authenticated live gateways for remote content operations.
 * Offline caches remain a navigation aid, but never grant authority to search
 * message content. Identity-mismatched and revoked profiles therefore fail
 * closed even if untrusted caller input claims a connected transport.
 */
export function selectedReachableRemoteProfileIds(
  selection: MachineSelection,
  profiles: readonly ConnectionProfile[],
  activeProfileId: string | undefined,
  presenceByProfile: Readonly<Record<string, MachinePresenceView>>,
  connectedProfileIds: ReadonlySet<string>
): readonly string[] {
  return selectedMachineProfileIds(selection, profiles).filter((profileId) =>
    profileId !== activeProfileId
    && presenceByProfile[profileId] === "online"
    && connectedProfileIds.has(profileId)
  );
}

function normalizeCachedSession(value: unknown): MachineSessionCacheView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const required = ["archived", "id", "lastActivityAt", "name", "pinned", "state", "taskTags"];
  const allowed = new Set([...required, "attentionKind", "attentionUnread", "errorExpiresAt", "interactionKind", "targetName", "backendId", "backendName",
    "automationLabel", "teammateTask", "project", "inbox", "collaborationWorker", "pairedWorkerOrigin"]);
  const origin = record["pairedWorkerOrigin"];
  if (Object.hasOwn(record, "pairedWorkerOrigin") && (record["collaborationWorker"] !== true
    || !origin || typeof origin !== "object" || Array.isArray(origin) || Object.keys(origin).length !== 1
    || !("released" in origin) || origin.released !== true)) return undefined;
  if (required.some((key) => !Object.hasOwn(record, key)) || Object.keys(record).some((key) => !allowed.has(key)) ||
    !safeIdentifier(record["id"]) || !SESSION_STATES.has(record["state"] as MachineSessionCacheView["state"]) ||
    boundedText(record["name"], MAX_NAME_LENGTH) === "" || boundedText(record["name"], MAX_NAME_LENGTH) !== record["name"] || typeof record["pinned"] !== "boolean" ||
    typeof record["archived"] !== "boolean" || !Array.isArray(record["taskTags"]) || record["taskTags"].length > 32) return undefined;
  const lastActivityAt = record["lastActivityAt"];
  if (typeof lastActivityAt !== "number" || !Number.isSafeInteger(lastActivityAt) || lastActivityAt < 0) return undefined;
  const attentionKind = record["attentionKind"];
  const errorExpiresAt = record["errorExpiresAt"];
  const interactionKind = record["interactionKind"];
  const hasTargetName = Object.hasOwn(record, "targetName");
  const targetName = boundedText(record["targetName"], MAX_NAME_LENGTH);
  const backendId = record["backendId"];
  const backendName = boundedText(record["backendName"], MAX_NAME_LENGTH);
  const automationLabel = boundedText(record["automationLabel"], MAX_NAME_LENGTH);
  const project = normalizeCachedProject(record["project"]);
  const inbox = normalizeCachedInbox(record["inbox"]);
  if (record["inbox"] !== undefined && (!inbox || !safeIdentifier(backendId) || !cacheTime(lastActivityAt))) return undefined;
  const hasAttentionKind = Object.hasOwn(record, "attentionKind");
  const hasAttentionUnread = Object.hasOwn(record, "attentionUnread");
  const hasInteractionKind = Object.hasOwn(record, "interactionKind");
  if (
    (hasTargetName && (targetName === "" || targetName !== record["targetName"]))
    || (Object.hasOwn(record, "backendId") && !safeIdentifier(backendId))
    || (Object.hasOwn(record, "backendName") && (!safeIdentifier(backendId) || !backendName || backendName !== record["backendName"]))
    || (Object.hasOwn(record, "automationLabel") && (!automationLabel || automationLabel !== record["automationLabel"]))
    || (Object.hasOwn(record, "teammateTask") && record["teammateTask"] !== true)
    || (Object.hasOwn(record, "project") && project === undefined)
    || hasAttentionKind !== hasAttentionUnread
    || (hasAttentionKind && attentionKind !== "done" && attentionKind !== "awaiting" && attentionKind !== "error")
    || (hasAttentionUnread && typeof record["attentionUnread"] !== "boolean")
    || errorExpiresAt !== undefined && (attentionKind !== "error" || record["attentionUnread"] !== true || !cacheTime(errorExpiresAt))
    || (hasInteractionKind && interactionKind !== "permission" && interactionKind !== "question" && interactionKind !== "plan" && interactionKind !== "select" && interactionKind !== "confirm" && interactionKind !== "input" && interactionKind !== "editor")
    || (Object.hasOwn(record, "collaborationWorker") && typeof record["collaborationWorker"] !== "boolean")
  ) return undefined;
  const taskTags: TaskTagDisplayView[] = [];
  for (const rawTag of record["taskTags"]) {
    const taskTag = normalizeCachedTaskTag(rawTag);
    if (taskTag === undefined || taskTags.some((candidate) => candidate.id === taskTag.id)) return undefined;
    taskTags.push(taskTag);
  }
  return {
    id: record["id"],
    name: boundedText(record["name"], MAX_NAME_LENGTH),
    state: record["state"] as MachineSessionCacheView["state"],
    ...(hasTargetName ? { targetName } : {}),
    ...(safeIdentifier(backendId) ? { backendId } : {}),
    ...(backendName ? { backendName } : {}),
    ...(automationLabel ? { automationLabel } : {}),
    ...(record["teammateTask"] === true ? { teammateTask: true } : {}),
    ...(project === undefined ? {} : { project }),
    ...(inbox ? { inbox } : {}),
    pinned: record["pinned"],
    archived: record["archived"],
    ...(record["collaborationWorker"] === true ? { collaborationWorker: true } : {}),
    ...(origin ? { pairedWorkerOrigin: { released: true as const } } : {}),
    lastActivityAt,
    ...(errorExpiresAt === undefined ? {} : { errorExpiresAt }),
    ...(hasAttentionKind
      ? { attentionKind: attentionKind as NonNullable<MachineSessionCacheView["attentionKind"]>, attentionUnread: record["attentionUnread"] as boolean }
      : {}),
    ...(hasInteractionKind
      ? { interactionKind: interactionKind as NonNullable<MachineSessionCacheView["interactionKind"]> }
      : {}),
    taskTags
  };
}

function normalizeCachedInbox(value: unknown): MachineSessionCacheView["inbox"] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const { targetId, generation, allowed, subscribed, teammate, lastUserInputAt, unreadActivityAt, inboxAutoRunHoldUntil } = data;
  const { inboxPolicy, projectMuted, scheduleNotice } = data;
  if (Object.keys(data).some(key => !["targetId", "generation", "allowed", "subscribed", "teammate", "inboxPolicy", "projectMuted", "lastUserInputAt", "unreadActivityAt", "scheduleNotice", "snooze", "completion", "completionBlocked", "inboxAutoRunHoldUntil"].includes(key))
    || scheduleNotice !== undefined && (unreadActivityAt === undefined || scheduleNotice !== "done" && scheduleNotice !== "error")
    || inboxPolicy !== undefined && inboxPolicy !== "default" && inboxPolicy !== "silent" && inboxPolicy !== "notify"
    || projectMuted !== undefined && projectMuted !== true
    || data["completionBlocked"] !== undefined && (data["completionBlocked"] !== true || data["completion"] !== undefined)
    || !safeIdentifier(targetId) || typeof generation !== "string" || !/^[1-9][0-9]{0,19}$/u.test(generation)
    || BigInt(generation) > 0xffff_ffff_ffff_ffffn || typeof allowed !== "boolean" || typeof subscribed !== "boolean"
    || typeof teammate !== "boolean" || lastUserInputAt !== undefined && !cacheTime(lastUserInputAt)
    || inboxAutoRunHoldUntil !== undefined && !cacheTime(inboxAutoRunHoldUntil)
    || unreadActivityAt !== undefined && !cacheTime(unreadActivityAt)) return undefined;
  let completion: import("@joko/contracts").InboxCompletionView | undefined;
  if (data["completion"] !== undefined) {
    const raw = data["completion"];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)
      || Object.keys(raw).some(key => !["keepOpen", "showCompleted", "handledAt", "retentionKey"].includes(key))) return;
    const { keepOpen, showCompleted, handledAt, retentionKey } = raw as Record<string, unknown>;
    if (typeof keepOpen !== "boolean" || typeof showCompleted !== "boolean" || typeof retentionKey !== "string"
      || !/^[a-f0-9]{64}$/u.test(retentionKey) || handledAt !== undefined && !cacheTime(handledAt)
      || showCompleted && (!keepOpen || !handledAt)) return;
    completion = { keepOpen, showCompleted, retentionKey, ...(handledAt === undefined ? {} : { handledAt }) };
  }
  let snooze: { setAt: number; until?: number } | undefined;
  if (data["snooze"] !== undefined) {
    if (data["snooze"] === null || typeof data["snooze"] !== "object" || Array.isArray(data["snooze"])) return undefined;
    const raw = data["snooze"] as Record<string, unknown>;
    if (Object.keys(raw).some(key => key !== "setAt" && key !== "until")
      || !cacheTime(raw["setAt"]) || raw["until"] !== undefined && !cacheTime(raw["until"])) return undefined;
    snooze = { setAt: raw["setAt"], ...(raw["until"] === undefined ? {} : { until: raw["until"] }) };
  }
  return { targetId, generation, allowed, subscribed, teammate, ...(completion ? { completion } : {}),
    ...(inboxPolicy && { inboxPolicy }), ...(projectMuted && { projectMuted }), ...(scheduleNotice && { scheduleNotice }),
    ...(inboxAutoRunHoldUntil === undefined ? {} : { inboxAutoRunHoldUntil }),
    ...(data["completionBlocked"] === true ? { completionBlocked: true } : {}), ...(lastUserInputAt === undefined ? {} : { lastUserInputAt }),
    ...(unreadActivityAt === undefined ? {} : { unreadActivityAt }), ...(snooze ? { snooze } : {}) };
}

function cacheTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
}

function normalizeCachedProject(value: unknown): MachineSessionCacheView["project"] {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = boundedText(record["name"], MAX_NAME_LENGTH);
  if (Object.keys(record).some(key => !["id", "name", "pinned"].includes(key)) || !safeIdentifier(record["id"])
    || (record["pinned"] !== undefined && record["pinned"] !== true)
    || name === "" || name !== record["name"]) return undefined;
  return { id: record["id"], name, ...(record["pinned"] === true ? { pinned: true } : {}) };
}

function normalizeCachedTaskTag(value: unknown): TaskTagDisplayView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const required = ["color", "id", "name", "nameCustomized"];
  const allowed = new Set([...required, "presetKey"]);
  if (required.some((key) => !Object.hasOwn(record, key)) || Object.keys(record).some((key) => !allowed.has(key))
    || !safeIdentifier(record["id"]) || typeof record["name"] !== "string" || record["name"].trim() !== record["name"]
    || record["name"].length === 0 || record["name"].length > 80 || !TASK_TAG_COLORS.has(record["color"] as TaskTagColorView)
    || typeof record["nameCustomized"] !== "boolean") return undefined;
  const presetKey = record["presetKey"];
  if (presetKey !== undefined && !safeIdentifier(presetKey)) return undefined;
  return {
    id: record["id"],
    name: record["name"],
    color: record["color"] as TaskTagColorView,
    ...(presetKey === undefined ? {} : { presetKey }),
    nameCustomized: record["nameCustomized"]
  };
}

function normalizeCachedSchedule(value: unknown): MachineScheduleCacheView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const required = [
    "id", "name", "targetId", "source", "backendId", "sessionMode", "enabled",
    "kind", "expression", "timezone", "inputText", "executionMode", "permissionMode",
    "planMode", "silentWhenIdle", "notifyDesktop", "overlapPolicy", "misfirePolicy", "unreadRunCount"
  ];
  const allowed = new Set([...required, "targetName", "sessionId", "scriptCommand", "expireAt", "nextRunAt", "lastRun"]);
  if (required.some((key) => !Object.hasOwn(record, key)) || Object.keys(record).some((key) => !allowed.has(key))) return undefined;
  if (
    !safeIdentifier(record["id"])
    || !safeIdentifier(record["targetId"])
    || !safeIdentifier(record["backendId"])
    || boundedText(record["name"], MAX_NAME_LENGTH) === ""
    || boundedText(record["name"], MAX_NAME_LENGTH) !== record["name"]
    || (record["source"] !== "user" && record["source"] !== "project")
    || (record["sessionMode"] !== "fresh" && record["sessionMode"] !== "persistent" && record["sessionMode"] !== "bound")
    || typeof record["enabled"] !== "boolean"
    || (record["kind"] !== "once" && record["kind"] !== "cron" && record["kind"] !== "interval" && record["kind"] !== "manual")
    || typeof record["expression"] !== "string" || record["expression"].length > MAX_ID_LENGTH
    || typeof record["timezone"] !== "string" || record["timezone"].length === 0 || record["timezone"].length > 128
    || typeof record["inputText"] !== "string" || record["inputText"].length > MAX_SCHEDULE_TEXT_LENGTH
    || (record["executionMode"] !== "agent" && record["executionMode"] !== "script")
    || !PERMISSION_MODES.has(record["permissionMode"] as PermissionMode)
    || typeof record["planMode"] !== "boolean"
    || typeof record["silentWhenIdle"] !== "boolean"
    || typeof record["notifyDesktop"] !== "boolean"
    || (record["overlapPolicy"] !== "queue" && record["overlapPolicy"] !== "skip")
    || (record["misfirePolicy"] !== "runOnce" && record["misfirePolicy"] !== "skip")
    || typeof record["unreadRunCount"] !== "number" || !Number.isSafeInteger(record["unreadRunCount"]) || record["unreadRunCount"] < 0
  ) return undefined;
  const hasTargetName = Object.hasOwn(record, "targetName");
  const targetName = boundedText(record["targetName"], MAX_NAME_LENGTH);
  if (hasTargetName && (targetName === "" || targetName !== record["targetName"])) return undefined;
  if (Object.hasOwn(record, "sessionId") && !safeIdentifier(record["sessionId"])) return undefined;
  if (Object.hasOwn(record, "scriptCommand") && (typeof record["scriptCommand"] !== "string" || record["scriptCommand"].length > 2_048)) return undefined;
  for (const field of ["expireAt", "nextRunAt"] as const) {
    if (Object.hasOwn(record, field) && (typeof record[field] !== "number" || !Number.isSafeInteger(record[field]) || (record[field] as number) < 0)) return undefined;
  }
  let lastRun: MachineScheduleCacheView["lastRun"];
  if (Object.hasOwn(record, "lastRun")) {
    const rawLastRun = record["lastRun"];
    if (rawLastRun === null || typeof rawLastRun !== "object" || Array.isArray(rawLastRun)) return undefined;
    const lr = rawLastRun as Record<string, unknown>;
    if (Object.keys(lr).sort().join(",") !== "at,state"
      || !SCHEDULE_RUN_STATES.has(lr["state"] as ScheduleRunHistoryView["state"])
      || typeof lr["at"] !== "number" || !Number.isSafeInteger(lr["at"]) || lr["at"] < 0) return undefined;
    lastRun = { state: lr["state"] as ScheduleRunHistoryView["state"], at: lr["at"] };
  }
  return {
    id: record["id"],
    name: record["name"] as string,
    targetId: record["targetId"],
    ...(hasTargetName ? { targetName } : {}),
    source: record["source"] as ScheduleView["source"],
    backendId: record["backendId"],
    sessionMode: record["sessionMode"] as ScheduleView["sessionMode"],
    ...(Object.hasOwn(record, "sessionId") ? { sessionId: record["sessionId"] as string } : {}),
    enabled: record["enabled"],
    kind: record["kind"] as ScheduleView["kind"],
    expression: record["expression"],
    timezone: record["timezone"],
    inputText: record["inputText"],
    executionMode: record["executionMode"] as ScheduleView["executionMode"],
    ...(Object.hasOwn(record, "scriptCommand") ? { scriptCommand: record["scriptCommand"] as string } : {}),
    permissionMode: record["permissionMode"] as PermissionMode,
    planMode: record["planMode"],
    silentWhenIdle: record["silentWhenIdle"],
    notifyDesktop: record["notifyDesktop"],
    overlapPolicy: record["overlapPolicy"] as ScheduleView["overlapPolicy"],
    misfirePolicy: record["misfirePolicy"] as ScheduleView["misfirePolicy"],
    ...(Object.hasOwn(record, "expireAt") ? { expireAt: record["expireAt"] as number } : {}),
    ...(Object.hasOwn(record, "nextRunAt") ? { nextRunAt: record["nextRunAt"] as number } : {}),
    ...(lastRun === undefined ? {} : { lastRun }),
    unreadRunCount: record["unreadRunCount"]
  };
}

function safeIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH && !/[\u0000-\u001f\u007f]/u.test(value);
}

function boundedText(value: unknown, maximum: number): string {
  return typeof value === "string" ? value.trim().slice(0, maximum) : "";
}
