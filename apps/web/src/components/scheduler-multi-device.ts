import type {
  AppSnapshot,
  BackendView,
  ConnectionProfile,
  ExtraDirectoryView,
  MachineCacheView,
  MachinePresenceView,
  MachineScheduleCacheView,
  ModelView,
  ScheduleDraft,
  ScheduleRunHistoryView,
  ScheduleView,
  SessionView,
  TargetView,
  WorkspaceView
} from "../model.js";
import type { AppRoute, RemoteMachineLiveSnapshot } from "../controller.js";
import { scheduleDraft } from "./SchedulesPage.js";

export const SCHEDULE_SCOPE_ALL = "all" as const;
export const SCHEDULE_SCOPE_KEY = "joko.scheduler.deviceScope";

export type ScheduleScope =
  | { readonly kind: "all" }
  | { readonly kind: "single"; readonly profileId: string; readonly serverId?: string };

export interface DeviceScheduleBucket {
  readonly profile: ConnectionProfile;
  readonly status: "online" | "offline" | "checking";
  readonly isActive: boolean;
  readonly schedules: readonly ScheduleView[];
  readonly sessions: readonly SessionView[];
  readonly targets: readonly TargetView[];
  readonly workspaces: readonly WorkspaceView[];
  readonly models: readonly ModelView[];
  readonly backends: readonly BackendView[];
  readonly extraDirectories: readonly ExtraDirectoryView[];
  readonly cachedAt?: number;
}

export interface ScheduleHealthBarItem {
  readonly id: string;
  readonly state: ScheduleRunHistoryView["state"];
  readonly triggeredAt: number;
}

export function compositeScheduleKey(profileId: string, serverId: string, scheduleId: string): string {
  return `${profileId}\u0000${serverId}\u0000${scheduleId}`;
}

export function isDisallowedSchedulePresence(presence: MachinePresenceView | undefined): boolean {
  return presence === "accessDenied" || presence === "identityMismatch";
}

export function readPersistedScheduleScope(): string | undefined {
  try {
    const value = window.localStorage.getItem(SCHEDULE_SCOPE_KEY);
    return value && value.trim().length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writePersistedScheduleScope(value: string): void {
  try {
    window.localStorage.setItem(SCHEDULE_SCOPE_KEY, value);
  } catch {
    // Client storage can be unavailable.
  }
}

export function resolveEffectiveScheduleScope(input: {
  readonly route: Extract<AppRoute, { readonly kind: "schedules" }>;
  readonly profiles: readonly ConnectionProfile[];
  readonly activeProfile?: ConnectionProfile;
  readonly presenceByProfile: Readonly<Record<string, MachinePresenceView>>;
  readonly persistedScope?: string;
}): ScheduleScope {
  const { route, profiles, activeProfile, presenceByProfile, persistedScope } = input;
  if (route.profileId !== undefined) {
    return {
      kind: "single",
      profileId: route.profileId,
      ...(route.serverId === undefined ? {} : { serverId: route.serverId })
    };
  }
  // Un-scoped ?focus= deep links target the active/local node rather than being
  // hijacked by a remembered "all" or remote device scope.
  if (route.scheduleId !== undefined) {
    return {
      kind: "single",
      profileId: activeProfile?.id ?? profiles[0]?.id ?? "",
      ...(activeProfile?.serverId === undefined ? {} : { serverId: activeProfile.serverId })
    };
  }
  const allowedProfiles = profiles.filter((profile) => !isDisallowedSchedulePresence(presenceByProfile[profile.id]));
  if (persistedScope === SCHEDULE_SCOPE_ALL && allowedProfiles.length > 1) {
    return { kind: "all" };
  }
  if (persistedScope !== undefined && persistedScope !== SCHEDULE_SCOPE_ALL) {
    const match = allowedProfiles.find((profile) => profile.id === persistedScope);
    if (match !== undefined) {
      return { kind: "single", profileId: match.id, serverId: match.serverId };
    }
  }
  const fallback = activeProfile ?? allowedProfiles[0] ?? profiles[0];
  return {
    kind: "single",
    profileId: fallback?.id ?? "",
    ...(fallback?.serverId === undefined ? {} : { serverId: fallback.serverId })
  };
}

export function scheduleFromCached(cached: MachineScheduleCacheView): ScheduleView {
  return {
    id: cached.id,
    name: cached.name,
    source: cached.source,
    backendId: cached.backendId,
    targetId: cached.targetId,
    sessionMode: cached.sessionMode,
    ...(cached.sessionId === undefined ? {} : { sessionId: cached.sessionId }),
    enabled: cached.enabled,
    kind: cached.kind,
    expression: cached.expression,
    timezone: cached.timezone,
    inputText: cached.inputText,
    executionMode: cached.executionMode,
    ...(cached.scriptCommand === undefined ? {} : { script: { command: cached.scriptCommand, capabilities: [] } }),
    permissionMode: cached.permissionMode,
    planMode: cached.planMode,
    useWorktree: false,
    refreshWorktreeRemote: false,
    extraDirectoryIds: [],
    silentWhenIdle: cached.silentWhenIdle,
    notifyDesktop: cached.notifyDesktop,
    ...(cached.expireAt === undefined ? {} : { expireAt: cached.expireAt }),
    overlapPolicy: cached.overlapPolicy,
    misfirePolicy: cached.misfirePolicy,
    ...(cached.nextRunAt === undefined ? {} : { nextRunAt: cached.nextRunAt }),
    ...(cached.lastRun === undefined ? {} : { lastRun: cached.lastRun }),
    unreadRunCount: cached.unreadRunCount,
    history: []
  };
}

function targetsFromCachedSchedules(schedules: readonly MachineScheduleCacheView[]): readonly TargetView[] {
  const seen = new Map<string, TargetView>();
  for (const schedule of schedules) {
    if (seen.has(schedule.targetId)) continue;
    const name = schedule.targetName || schedule.targetId;
    seen.set(schedule.targetId, {
      id: schedule.targetId,
      revision: 0n,
      backendId: schedule.backendId,
      name,
      workspaceId: schedule.targetId,
      workspaceName: name,
      trusted: true,
      pinned: false,
      archived: false
    });
  }
  return [...seen.values()];
}

export function selectAggregatedScheduleBuckets(input: {
  readonly profiles: readonly ConnectionProfile[];
  readonly activeProfile?: ConnectionProfile;
  readonly activeConnected: boolean;
  readonly activeSnapshot: AppSnapshot;
  readonly remoteSnapshots?: Readonly<Record<string, RemoteMachineLiveSnapshot>>;
  readonly machineCaches: readonly MachineCacheView[];
  readonly presenceByProfile: Readonly<Record<string, MachinePresenceView>>;
}): readonly DeviceScheduleBucket[] {
  const { profiles, activeProfile, activeConnected, activeSnapshot, remoteSnapshots, machineCaches, presenceByProfile } = input;
  const cacheByProfile = new Map(machineCaches.map((cache) => [cache.profileId, cache] as const));
  const buckets: DeviceScheduleBucket[] = [];
  for (const profile of profiles) {
    const presence = presenceByProfile[profile.id];
    if (isDisallowedSchedulePresence(presence)) continue;
    const isActive = activeProfile !== undefined && activeProfile.id === profile.id && activeProfile.serverId === profile.serverId;
    if (isActive && activeConnected) {
      buckets.push({
        profile,
        status: "online",
        isActive: true,
        schedules: activeSnapshot.schedules,
        sessions: activeSnapshot.sessions,
        targets: activeSnapshot.targets,
        workspaces: activeSnapshot.workspaces,
        models: activeSnapshot.models,
        backends: activeSnapshot.backends,
        extraDirectories: activeSnapshot.extraDirectories
      });
      continue;
    }
    const remoteLive = remoteSnapshots?.[profile.id];
    if (remoteLive !== undefined && remoteLive.profile.serverId === profile.serverId && presence !== "offline") {
      const snap = remoteLive.snapshot;
      buckets.push({
        profile,
        status: "online",
        isActive: false,
        schedules: snap.schedules,
        sessions: snap.sessions,
        targets: snap.targets,
        workspaces: snap.workspaces,
        models: snap.models,
        backends: snap.backends,
        extraDirectories: snap.extraDirectories
      });
      continue;
    }
    const cache = cacheByProfile.get(profile.id);
    const matchingCache = cache !== undefined && cache.serverId === profile.serverId ? cache : undefined;
    const cachedSchedules = matchingCache?.schedules ?? [];
    buckets.push({
      profile,
      status: presence === "checking" ? "checking" : "offline",
      isActive,
      schedules: cachedSchedules.map(scheduleFromCached),
      sessions: [],
      targets: targetsFromCachedSchedules(cachedSchedules),
      workspaces: [],
      models: [],
      backends: [],
      extraDirectories: [],
      ...(matchingCache === undefined ? {} : { cachedAt: matchingCache.updatedAt })
    });
  }
  return buckets.sort((left, right) => {
    if (left.isActive !== right.isActive) return left.isActive ? -1 : 1;
    const leftOnline = left.status === "online" ? 0 : left.status === "checking" ? 1 : 2;
    const rightOnline = right.status === "online" ? 0 : right.status === "checking" ? 1 : 2;
    if (leftOnline !== rightOnline) return leftOnline - rightOnline;
    return left.profile.name.localeCompare(right.profile.name, undefined, { sensitivity: "base" })
      || left.profile.id.localeCompare(right.profile.id);
  });
}

export function filterSchedulesBySearch(
  schedules: readonly ScheduleView[],
  query: string,
  targets: readonly TargetView[]
): readonly ScheduleView[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (normalized === "") return schedules;
  const targetNames = new Map(targets.map((target) => [target.id, `${target.workspaceName} ${target.name}`.toLocaleLowerCase()] as const));
  return schedules.filter((schedule) => {
    if (schedule.name.toLocaleLowerCase().includes(normalized)) return true;
    if (schedule.inputText.toLocaleLowerCase().includes(normalized)) return true;
    if (schedule.expression.toLocaleLowerCase().includes(normalized)) return true;
    if (schedule.script?.command.toLocaleLowerCase().includes(normalized)) return true;
    return targetNames.get(schedule.targetId)?.includes(normalized) === true;
  });
}

export function buildDuplicateScheduleDraft(input: {
  readonly source: ScheduleView;
  readonly targetTargets: readonly TargetView[];
  readonly targetSessions: readonly SessionView[];
  readonly targetModels: readonly ModelView[];
  readonly targetBackends: readonly BackendView[];
  readonly sameDevice: boolean;
  readonly copyName: string;
}): ScheduleDraft {
  const { source, targetTargets, targetSessions, targetModels, targetBackends, sameDevice, copyName } = input;
  const base = scheduleDraft(source, targetTargets, targetSessions, targetModels, targetBackends);
  const { original: _discarded, ...withoutOriginal } = base;
  if (sameDevice) {
    const boundMissing = source.sessionMode === "bound"
      && (source.sessionId === undefined || !targetSessions.some((session) => session.id === source.sessionId));
    return {
      ...withoutOriginal,
      name: copyName,
      ...(boundMissing ? { sessionMode: "fresh" as const, sessionId: "" } : {})
    };
  }
  const freshDefaults = scheduleDraft(undefined, targetTargets, targetSessions, targetModels, targetBackends);
  const matchingModel = targetModels.find((model) =>
    model.backendId === freshDefaults.backendId
    && model.providerId === withoutOriginal.providerId
    && model.modelId === withoutOriginal.modelId
    && model.available
  );
  return {
    ...withoutOriginal,
    name: copyName,
    targetId: freshDefaults.targetId,
    backendId: freshDefaults.backendId,
    sessionMode: source.sessionMode === "bound" ? "fresh" : source.sessionMode,
    sessionId: "",
    extraDirectoryIds: [],
    useWorktree: false,
    worktreeSourceRef: undefined,
    refreshWorktreeRemote: false,
    preRunHook: undefined,
    followPullRequest: undefined,
    taskModelGroupId: undefined,
    providerId: matchingModel?.providerId ?? "",
    modelId: matchingModel?.modelId ?? "",
    effort: matchingModel !== undefined && withoutOriginal.effort !== undefined && matchingModel.efforts.includes(withoutOriginal.effort)
      ? withoutOriginal.effort
      : undefined,
    fastMode: matchingModel !== undefined && matchingModel.supportsFast ? withoutOriginal.fastMode : false
  };
}

export function buildScheduleHealthSparkbar(
  history: readonly ScheduleRunHistoryView[],
  maxBars = 10
): readonly ScheduleHealthBarItem[] {
  if (history.length === 0 || maxBars <= 0) return [];
  return history
    .slice(0, maxBars)
    .reverse()
    .map((run) => ({
      id: run.id,
      state: run.state,
      triggeredAt: run.triggeredAt || run.scheduledAt
    }));
}
