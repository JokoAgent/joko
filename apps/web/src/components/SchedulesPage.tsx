import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { resolveModelSpeed } from "../model-speed.js";
import { extraDirectoryAccessChoices } from "../extra-directory-access.js";
import type { JSX, KeyboardEvent, ReactNode } from "react";
import { schedulePullRequestChanges, schedulePullRequestUrl, timedPullRequestCheck } from "@joko/contracts";
import { ArrowUpToLine, CalendarClock, Check, CheckCircle2, ChevronDown, ChevronRight, CirclePlus, Clock3, Copy, FolderGit2, FolderMinus, GitBranch, History, Menu, MoreHorizontal, Pause, Pencil, Play, RefreshCw, Search, Trash2, TriangleAlert, X } from "lucide-react";
import type { AppController, AppRoute } from "../controller.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import { defaultModelEffort, modelPreferenceOwnerId } from "../model-picker-preferences.js";
import type { BackendView, ConnectionProfile, ExtraDirectoryView, ModelView, SchedulerRuntimeView, ScheduleDraft, ScheduleHistoryPageView, ScheduleRunHistoryView, ScheduleView, SessionView, TargetView, TargetWorktreeProbeView, WorktreeEligibilityView, WorktreeSourceView, WorkspaceView } from "../model.js";
import { clampScheduleListWidth, countActiveSchedules, filterSchedules, groupSchedulesByProject, normalizeScheduleStatusFilter, reconcileScheduleHistory, scheduleDisplayStatus, scheduleRuntimeStatus, selectVisibleScheduleId } from "./scheduler-list.js";
import type { ScheduleRuntimeStatus, ScheduleStatusFilter } from "./scheduler-list.js";
import { resolveNewSessionExecutionOptions } from "./new-session-options.js";
import { ModelPicker, type ModelPickerSelection } from "./ModelPicker.js";
import { isValidScheduleTimeZone, scheduleEpochFromLocalDateTime, scheduleLocalDateTimeFromEpoch } from "../schedule-time.js";
import {
  initialScheduleTemplateParameters,
  scheduleTemplateCatalog,
  scheduleTemplateCategories,
  scheduleTemplateDraftPatch,
  type ScheduleTemplateCapability,
  type ScheduleTemplateId
} from "../schedule-templates.js";
import type { RunAction, Translator } from "./types.js";
import { SavedModelGroupSelect } from "./SavedModelGroupSelect.js";
import { Button, EmptyState, IconButton, Modal, Pill, StatusDot, TipSummary, formatDateTime, formatRelativeTime, CheckboxControl, SelectControl } from "./ui.js";
import { CLIENT_LAYOUT_RESET_EVENT } from "../client-layout-reset.js";
import {
  buildUsageLimitScheduleDraft,
  consumeUsageLimitScheduleIntent
} from "../usage-limit-recovery.js";
import { deleteScheduleWithGeneratedSessions, prepareScheduleDeletion, type GeneratedSessionDisposition, type ScheduleDeletionPreview, type SessionRemovalPreparer } from "../schedule-deletion.js";
import { createScheduleRunNowDispatchTracker } from "../schedule-run-now-dispatch.js";
import { SchedulePluginEventFields, SchedulePluginEventSummary } from "./SchedulePluginEventFields.js";
import { ScheduleDeleteDialog } from "./ScheduleDeleteDialog.js";
import { ProjectAutomationReview, type ProjectReviewRequest } from "./ProjectAutomationReview.js";
import { ScheduleRunHistoryCard } from "./ScheduleRunHistoryCard.js";
import { filterScheduleHistoryRuns, foldSkippedHistoryEntries, groupScheduleHistoryRuns, type ScheduleHistoryStatusFilter } from "./schedule-history-grouping.js";
import { ScheduleHookEditor } from "./ScheduleHookEditor.js";
import {
  buildDuplicateScheduleDraft,
  buildScheduleHealthSparkbar,
  filterSchedulesBySearch,
  isDisallowedSchedulePresence,
  readPersistedScheduleScope,
  resolveEffectiveScheduleScope,
  SCHEDULE_SCOPE_ALL,
  selectAggregatedScheduleBuckets,
  writePersistedScheduleScope,
  type DeviceScheduleBucket
} from "./scheduler-multi-device.js";
import { MultiDeviceSchedulesPage } from "./MultiDeviceSchedulesPage.js";

const SCHEDULE_LIST_WIDTH_KEY = "joko.scheduler.listWidth";
const SCHEDULE_COLLAPSED_GROUPS_KEY = "joko.scheduler.collapsedProjects";
const SCHEDULE_STATUS_FILTER_KEY = "joko.scheduler.statusFilter";
const SCHEDULER_RUNTIME_POLL_MS = 1_500;
const PROJECT_AUTOMATION_NOTICE_MS = 2_000;

interface ProjectAutomationNotice {
  readonly id: number;
  readonly message: string;
  readonly tone: "success" | "warning";
}

export function SchedulesRoute({ controller, route, t, runAction, onOpenNavigation, prepareSessionRemoval }: {
  readonly controller: AppController;
  readonly route: Extract<AppRoute, { kind: "schedules" }>;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onOpenNavigation: () => void;
  readonly prepareSessionRemoval: SessionRemovalPreparer;
}): JSX.Element {
  const { activeProfile, connectionState, effectiveLocale, machineCaches = [], machinePresenceByProfile = {}, machineRouteHandoffPending, preferences, profiles, remoteMachineSnapshots, snapshot } = controller.state;
  const [persistedScope, setPersistedScope] = useState<string | undefined>(() => readPersistedScheduleScope());
  const effectiveScope = useMemo(
    () => resolveEffectiveScheduleScope({ route, profiles, activeProfile, presenceByProfile: machinePresenceByProfile, persistedScope }),
    [activeProfile, machinePresenceByProfile, persistedScope, profiles, route]
  );
  const allowedProfiles = useMemo(
    () => profiles.filter((profile) => !isDisallowedSchedulePresence(machinePresenceByProfile[profile.id])),
    [machinePresenceByProfile, profiles]
  );
  const selectedProfile = effectiveScope.kind === "single"
    ? profiles.find((profile) => profile.id === effectiveScope.profileId
      && (effectiveScope.serverId === undefined || profile.serverId === effectiveScope.serverId))
    : undefined;
  const openProfile = (profile: ConnectionProfile, scheduleId?: string): void => {
    writePersistedScheduleScope(profile.id);
    setPersistedScope(profile.id);
    runAction(`schedule-machine:${profile.id}`, () => controller.openMachineSchedules(profile.id, scheduleId, profile.serverId));
  };
  const openAllDevices = (): void => {
    writePersistedScheduleScope(SCHEDULE_SCOPE_ALL);
    setPersistedScope(SCHEDULE_SCOPE_ALL);
    if (route.profileId !== undefined || route.scheduleId !== undefined) {
      controller.navigate({ kind: "schedules" }, { replace: true });
    }
  };
  const machineSelector = (profiles.length > 1 || (effectiveScope.kind === "single" && selectedProfile === undefined && profiles.length > 0)) && <SelectControl
    aria-label={t("machine.title")}
    value={effectiveScope.kind === "all" ? SCHEDULE_SCOPE_ALL : selectedProfile?.id ?? ""}
    disabled={machineRouteHandoffPending === true}
    onChange={event => {
      if (event.target.value === SCHEDULE_SCOPE_ALL) {
        openAllDevices();
        return;
      }
      const profile = profiles.find(candidate => candidate.id === event.target.value);
      if (profile !== undefined) openProfile(profile);
    }}
  >
    {effectiveScope.kind === "single" && selectedProfile === undefined && <option value="" disabled>{t("connection.savedNodes")}</option>}
    {allowedProfiles.length > 1 && <option value={SCHEDULE_SCOPE_ALL}>{t("scheduler.allDevices")}</option>}
    {profiles.map(profile => {
      const presence = machinePresenceByProfile[profile.id];
      const suffix = presence === "offline" && profile.id !== activeProfile?.id ? ` · ${t("scheduler.deviceOffline")}` : "";
      return <option key={profile.id} value={profile.id}>{profile.name}{suffix}</option>;
    })}
  </SelectControl>;
  const aggregatedBuckets = useMemo(() => selectAggregatedScheduleBuckets({
    profiles,
    activeProfile,
    activeConnected: connectionState === "connected",
    activeSnapshot: snapshot,
    remoteSnapshots: remoteMachineSnapshots,
    machineCaches,
    presenceByProfile: machinePresenceByProfile
  }), [activeProfile, connectionState, machineCaches, machinePresenceByProfile, profiles, remoteMachineSnapshots, snapshot]);
  if (effectiveScope.kind === "all" && !machineRouteHandoffPending) {
    return <MultiDeviceSchedulesPage
      controller={controller}
      buckets={aggregatedBuckets}
      locale={effectiveLocale}
      t={t}
      runAction={runAction}
      onOpenNavigation={onOpenNavigation}
      prepareSessionRemoval={prepareSessionRemoval}
      machineSelector={machineSelector}
    />;
  }
  const connected = connectionState === "connected" && activeProfile !== undefined
    && (route.profileId === undefined || activeProfile.id === route.profileId)
    && (route.serverId === undefined || activeProfile.serverId === route.serverId)
    && (effectiveScope.kind !== "single" || effectiveScope.profileId === "" || activeProfile.id === effectiveScope.profileId);
  if (!connected || machineRouteHandoffPending) {
    const loading = connectionState === "connecting" || connectionState === "reconnecting" || machineRouteHandoffPending;
    return <main className="route-page scheduler-page">
      <SchedulePageHeader t={t} navigationOpen={preferences.navigationOpen} onOpenNavigation={onOpenNavigation}>
        {machineSelector}
      </SchedulePageHeader>
      <div className="schedule-detail schedule-detail--empty schedule-onboarding-empty">
        <EmptyState icon={<CalendarClock />} title={t(loading ? "connection.connecting" : "connection.failed")}
          body={loading ? selectedProfile?.name ?? "" : controller.state.error ?? t("connection.rememberedTargetUnavailable")}
          action={loading || selectedProfile === undefined ? undefined
            : <Button onClick={() => openProfile(selectedProfile, route.scheduleId)}>{t("connection.reconnect")}</Button>} />
      </div>
    </main>;
  }
  return <SchedulesPage key={authenticatedConnectionKey(controller.state)} controller={controller} schedules={snapshot.schedules}
    sessions={snapshot.sessions} targets={snapshot.targets} models={snapshot.models} backends={snapshot.backends}
    extraDirectories={snapshot.extraDirectories} focusScheduleId={route.scheduleId} locale={effectiveLocale} t={t}
    runAction={runAction} onOpenNavigation={onOpenNavigation} prepareSessionRemoval={prepareSessionRemoval} machineSelector={machineSelector} />;
}

export function SchedulePageHeader({ t, navigationOpen, onOpenNavigation, children }: {
  readonly t: Translator;
  readonly navigationOpen: boolean;
  readonly onOpenNavigation: () => void;
  readonly children: ReactNode;
}): JSX.Element {
  return <header className="route-header schedule-page-header">
    {!navigationOpen && <IconButton className="mobile-panel-toggle" label={t("a11y.openNavigation")} onClick={onOpenNavigation}><Menu aria-hidden="true" /></IconButton>}
    <div className="schedule-page-header__copy"><p className="eyebrow">{t("scheduler.eyebrow")}</p><h1>{t("scheduler.title")}</h1><p>{t("scheduler.subtitle")}</p></div>
    <div className="route-header__actions schedule-page-header__actions">{children}</div>
  </header>;
}

export function SchedulesPage({ controller, schedules, sessions, targets, models, backends, extraDirectories, focusScheduleId, locale, t, runAction, onOpenNavigation, prepareSessionRemoval, machineSelector }: {
  readonly controller: AppController;
  readonly schedules: readonly ScheduleView[];
  readonly sessions: readonly SessionView[];
  readonly targets: readonly TargetView[];
  readonly models: readonly ModelView[];
  readonly backends: readonly BackendView[];
  readonly extraDirectories: readonly ExtraDirectoryView[];
  readonly focusScheduleId?: string;
  readonly locale: string;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onOpenNavigation: () => void;
  readonly prepareSessionRemoval: SessionRemovalPreparer;
  readonly machineSelector?: ReactNode;
}): JSX.Element {
  const [deleteSchedule, setDeleteSchedule] = useState<ScheduleView>();
  const [deleteScheduleDisposition, setDeleteScheduleDisposition] = useState<GeneratedSessionDisposition>("keep");
  const [deleteSchedulePreview, setDeleteSchedulePreview] = useState<ScheduleDeletionPreview>();
  const [deleteSchedulePreviewError, setDeleteSchedulePreviewError] = useState<string>();
  const [deleteScheduleOperationError, setDeleteScheduleOperationError] = useState<string>();
  const [deleteSchedulePending, setDeleteSchedulePending] = useState(false);
  const deleteSchedulePreviewRequestRef = useRef(0);
  const [usageRecoveryDraft, setUsageRecoveryDraft] = useState<ScheduleDraft>();
  const [editor, setEditor] = useState<ScheduleView | "new">();
  const profile = controller.state.activeProfile;
  const connectionGeneration = controller.state.connectionGeneration;
  const connectionState = controller.state.connectionState;
  useLayoutEffect(() => {
    // A speculative render of the lazy schedules route can be abandoned.
    // Consume the one-shot intent only after the destination has committed.
    const intent = consumeUsageLimitScheduleIntent();
    if (intent === undefined) return;
    const session = sessions.find(candidate => candidate.id === intent.sessionId);
    if (intent.owner !== undefined && (connectionState !== "connected" || profile?.id !== intent.owner.profileId
      || profile.serverId !== intent.owner.serverId || connectionGeneration !== intent.owner.connectionGeneration
      || session === undefined || session.archived || session.state === "closed")) return;
    setUsageRecoveryDraft(buildUsageLimitScheduleDraft(scheduleDraft(undefined, targets, sessions, models, backends),
      intent, session, { name: t("scheduler.usageLimitRecoveryName"), prompt: t("scheduler.usageLimitRecoveryPrompt") }));
    setEditor("new");
  }, [backends, connectionGeneration, connectionState, models, profile?.id, profile?.serverId, sessions, t, targets]);
  const [selectedId, setSelectedId] = useState<string>();
  const syncedFocus = useRef<{ owner: string | undefined; id: string } | undefined>(undefined);
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>(() => readScheduleStatusFilter());
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => readCollapsedGroups());
  const [listWidth, setListWidth] = useState(() => readScheduleListWidth());
  const [resizeOrigin, setResizeOrigin] = useState<{ readonly clientX: number; readonly width: number }>();
  const [pendingRunNowIds, setPendingRunNowIds] = useState<ReadonlySet<string>>(() => new Set());
  const [runNowDispatchTracker] = useState(() => createScheduleRunNowDispatchTracker(setPendingRunNowIds));
  const connectionOwner = authenticatedConnectionKey(controller.state);
  const editorOwner = useRef(connectionOwner);
  useLayoutEffect(() => {
    if (editorOwner.current === connectionOwner) return;
    editorOwner.current = connectionOwner;
    setEditor(undefined);
    setUsageRecoveryDraft(undefined);
  }, [connectionOwner]);
  const [runtimeOwner, setRuntimeOwner] = useState<{
    readonly owner: string | undefined;
    readonly snapshot: SchedulerRuntimeView;
  }>();
  const runtime = runtimeOwner && runtimeOwner.owner === connectionOwner ? runtimeOwner.snapshot : undefined;
  const [projectNotice, setProjectNotice] = useState<ProjectAutomationNotice>();
  const projectNoticeSequenceRef = useRef(0);
  const [removeProjectSchedule, setRemoveProjectSchedule] = useState<ScheduleView>();
  const statusFilteredSchedules = useMemo(() => filterSchedules(schedules, statusFilter), [schedules, statusFilter]);
  const visibleSchedules = useMemo(() => filterSchedulesBySearch(statusFilteredSchedules, searchQuery, targets), [searchQuery, statusFilteredSchedules, targets]);
  const groups = useMemo(() => groupSchedulesByProject(visibleSchedules, targets, t("scheduler.otherProject")), [targets, t, visibleSchedules]);
  const orderedVisibleSchedules = useMemo(
    () => groups.flatMap((group) => collapsedGroups.has(group.key) ? [] : group.schedules),
    [collapsedGroups, groups]
  );
  const selectedSchedule = visibleSchedules.find((schedule) => schedule.id === selectedId);
  const allSchedulesEmpty = schedules.length === 0;
  const openNewSchedule = (): void => {
    setUsageRecoveryDraft(undefined);
    setEditor("new");
  };
  const duplicateSchedule = useCallback((source: ScheduleView): void => {
    setUsageRecoveryDraft(buildDuplicateScheduleDraft({
      source,
      targetTargets: targets,
      targetSessions: sessions,
      targetModels: models,
      targetBackends: backends,
      sameDevice: true,
      copyName: t("scheduler.duplicateName", { name: source.name })
    }));
    setEditor("new");
  }, [backends, models, sessions, t, targets]);

  useEffect(() => {
    const focused = visibleSchedules.find(schedule => schedule.id === focusScheduleId);
    setSelectedId((current) => focused?.id ?? selectVisibleScheduleId(visibleSchedules, current));
  }, [focusScheduleId, visibleSchedules]);
  useEffect(() => {
    if (syncedFocus.current && syncedFocus.current.id === focusScheduleId && syncedFocus.current.owner === connectionOwner) return;
    syncedFocus.current = undefined;
    if (focusScheduleId === undefined) return;
    const focused = schedules.find((schedule) => schedule.id === focusScheduleId);
    if (focused === undefined) return;
    syncedFocus.current = { owner: connectionOwner, id: focused.id };
    const focusedFilter = scheduleDisplayStatus(focused) === "paused" ? "paused" : "active";
    if (statusFilter !== "all" && statusFilter !== focusedFilter) setStatusFilter(focusedFilter);
  }, [connectionOwner, focusScheduleId, schedules, statusFilter]);
  useEffect(() => {
    try { window.localStorage.setItem(SCHEDULE_LIST_WIDTH_KEY, String(listWidth)); } catch { /* Client storage can be unavailable. */ }
  }, [listWidth]);
  useEffect(() => {
    const resetLayout = (): void => {
      setListWidth(300);
      setCollapsedGroups(new Set());
    };
    window.addEventListener(CLIENT_LAYOUT_RESET_EVENT, resetLayout);
    return () => window.removeEventListener(CLIENT_LAYOUT_RESET_EVENT, resetLayout);
  }, []);
  useLayoutEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let request: AbortController | undefined;
    const poll = (): void => {
      request = new AbortController();
      void controller.getSchedulerRuntime(request.signal).then((snapshot) => {
        if (!disposed) {
          runNowDispatchTracker.observe(snapshot);
          setRuntimeOwner({ owner: connectionOwner, snapshot });
        }
      }).catch(() => {
        // A transient poll failure must not erase the last authoritative
        // snapshot and make capacity or row status briefly look idle.
      }).finally(() => {
        if (!disposed) timer = window.setTimeout(poll, SCHEDULER_RUNTIME_POLL_MS);
      });
    };
    poll();
    return () => {
      disposed = true;
      request?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      runNowDispatchTracker.retire();
    };
  }, [connectionOwner, runNowDispatchTracker]);
  useEffect(() => {
    if (resizeOrigin === undefined) return;
    const move = (event: PointerEvent): void => setListWidth(clampScheduleListWidth(resizeOrigin.width + event.clientX - resizeOrigin.clientX));
    const stop = (): void => setResizeOrigin(undefined);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [resizeOrigin]);
  useEffect(() => {
    if (projectNotice === undefined) return;
    const timer = window.setTimeout(() => {
      setProjectNotice((current) => current?.id === projectNotice.id ? undefined : current);
    }, PROJECT_AUTOMATION_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [projectNotice]);

  const toggleGroup = (groupId: string): void => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
      try { window.localStorage.setItem(SCHEDULE_COLLAPSED_GROUPS_KEY, JSON.stringify([...next])); } catch { /* Client storage can be unavailable. */ }
      return next;
    });
  };

  const runScheduleOnce = useCallback((scheduleId: string): void => {
    const attempt = runNowDispatchTracker.begin(scheduleId, runtime);
    if (attempt === undefined) return;
    runAction(
      `schedule-run:${scheduleId}`,
      () => runNowDispatchTracker.attach(attempt, (operationId) => controller.runSchedule(scheduleId, operationId))
    );
  }, [controller, runAction, runNowDispatchTracker, runtime]);

  const selectSchedule = useCallback((schedule: ScheduleView): void => {
    setSelectedId(schedule.id);
    const profile = controller.state.activeProfile;
    controller.navigate({ kind: "schedules", scheduleId: schedule.id,
      ...(profile === undefined ? {} : { profileId: profile.id, serverId: profile.serverId }) }, { replace: true });
  }, [controller]);

  useEffect(() => {
    if (allSchedulesEmpty || editor !== undefined || deleteSchedule !== undefined || removeProjectSchedule !== undefined) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const inEditable = target !== null && (
        target.tagName === "INPUT"
        || target.tagName === "TEXTAREA"
        || target.tagName === "SELECT"
        || target.isContentEditable
      );
      if (event.key === "/" && !inEditable) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === "Escape" && target === searchInputRef.current && searchQuery !== "") {
        event.preventDefault();
        setSearchQuery("");
        return;
      }
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !inEditable && target?.closest('[role="menu"], [role="dialog"], [role="alertdialog"]') === null) {
        if (orderedVisibleSchedules.length === 0) return;
        event.preventDefault();
        const currentIndex = orderedVisibleSchedules.findIndex((candidate) => candidate.id === selectedId);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = currentIndex < 0
          ? (delta > 0 ? 0 : orderedVisibleSchedules.length - 1)
          : Math.min(orderedVisibleSchedules.length - 1, Math.max(0, currentIndex + delta));
        const next = orderedVisibleSchedules[nextIndex];
        if (next !== undefined) selectSchedule(next);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allSchedulesEmpty, deleteSchedule, editor, orderedVisibleSchedules, removeProjectSchedule, searchQuery, selectSchedule, selectedId]);

  const showProjectNotice = useCallback((message: string, tone: ProjectAutomationNotice["tone"] = "success"): void => {
    setProjectNotice({ id: ++projectNoticeSequenceRef.current, message, tone });
  }, []);
  const loadScheduleDeletionPreview = useCallback((schedule: ScheduleView): void => {
    const requestId = ++deleteSchedulePreviewRequestRef.current;
    setDeleteSchedulePreview(undefined);
    setDeleteSchedulePreviewError(undefined);
    void prepareScheduleDeletion(controller, schedule, sessions, prepareSessionRemoval).then((preview) => {
      if (deleteSchedulePreviewRequestRef.current === requestId) setDeleteSchedulePreview(preview);
    }).catch((error: unknown) => {
      if (deleteSchedulePreviewRequestRef.current === requestId) {
        setDeleteSchedulePreviewError(error instanceof Error ? error.message : t("scheduler.deletePreviewFailed"));
      }
    });
  }, [controller, prepareSessionRemoval, sessions, t]);
  const requestScheduleDeletion = useCallback((schedule: ScheduleView): void => {
    setDeleteScheduleDisposition("keep");
    setDeleteScheduleOperationError(undefined);
    setDeleteSchedule(schedule);
    loadScheduleDeletionPreview(schedule);
  }, [loadScheduleDeletionPreview]);
  const closeScheduleDeletion = useCallback((): void => {
    if (deleteSchedulePending) return;
    deleteSchedulePreviewRequestRef.current += 1;
    setDeleteSchedule(undefined);
  }, [deleteSchedulePending]);
  const confirmScheduleDeletion = useCallback(async (): Promise<void> => {
    const schedule = deleteSchedule;
    if (schedule === undefined || deleteSchedulePending || deleteSchedulePreview === undefined) return;
    setDeleteSchedulePending(true);
    setDeleteScheduleOperationError(undefined);
    try {
      if (deleteScheduleDisposition !== "keep") {
        const refreshed = await prepareScheduleDeletion(controller, schedule, sessions, prepareSessionRemoval);
        if (!sameScheduleDeletionPreview(deleteSchedulePreview, refreshed)) {
          setDeleteSchedulePreview(refreshed);
          return;
        }
      }
      const result = await deleteScheduleWithGeneratedSessions(controller, schedule, deleteScheduleDisposition, sessions);
      deleteSchedulePreviewRequestRef.current += 1;
      setDeleteSchedule(undefined);
      await controller.refresh();
      if (result.failures.length > 0) {
        showProjectNotice(t(
          deleteScheduleDisposition === "archive" ? "scheduler.deletePartialArchive" : "scheduler.deletePartialDelete",
          { failed: result.failures.length, total: result.generatedSessionIds.length }
        ), "warning");
      } else {
        showProjectNotice(t("scheduler.deleteSucceeded"));
      }
    } catch (error) {
      setDeleteScheduleOperationError(error instanceof Error ? error.message : t("error.unexpected"));
    } finally {
      setDeleteSchedulePending(false);
    }
  }, [controller, deleteSchedule, deleteScheduleDisposition, deleteSchedulePending, deleteSchedulePreview, prepareSessionRemoval, sessions, showProjectNotice, t]);
  const markAllScheduleHistoryRead = useCallback((): void => {
    runAction("schedule-history-mark-all-read", async () => {
      const attentionFailures: string[] = [];
      for (const session of sessions) {
        const attention = session.automationOrigin === undefined || session.attention?.unread !== true
          ? undefined
          : session.attention;
        if (attention === undefined) continue;
        try {
          if (attention.kind === "error") await controller.acknowledgeSessionError(session.id, attention.attentionCursor);
          else await controller.acknowledgeSessionAttention(session.id, attention.attentionCursor);
        } catch {
          attentionFailures.push(session.id);
        }
      }
      const count = await controller.markAllScheduleRunsRead();
      await controller.refresh();
      showProjectNotice(
        attentionFailures.length === 0
          ? t("scheduler.markedRunsRead", { count })
          : t("scheduler.markAllReadPartial", { count, failed: attentionFailures.length }),
        attentionFailures.length === 0 ? "success" : "warning"
      );
    });
  }, [controller, runAction, sessions, showProjectNotice, t]);
  const runProjectAction = useCallback((key: string, action: () => Promise<void>, successMessage: string): void => {
    setProjectNotice(undefined);
    runAction(key, async () => {
      await action();
      await controller.refresh();
      showProjectNotice(successMessage);
    });
  }, [controller, runAction, showProjectNotice]);
  const promoteSchedule = useCallback((schedule: ScheduleView): void => {
    const target = targets.find((candidate) => candidate.id === schedule.targetId);
    const workspace = controller.state.snapshot.workspaces.find((candidate) => candidate.id === target?.workspaceId);
    if (target === undefined || target.remoteWorkspace !== undefined || workspace?.kind !== "userProject") {
      showProjectNotice(t("scheduler.projectPromoteUnavailable"), "warning");
      return;
    }
    runProjectAction(
      `schedule-promote:${schedule.id}`,
      () => controller.promoteScheduleToProject(schedule.id),
      t("scheduler.projectPromoted")
    );
  }, [controller, runProjectAction, showProjectNotice, t, targets]);
  const cloneProjectSchedule = useCallback((schedule: ScheduleView): void => {
    runProjectAction(
      `schedule-clone-personal:${schedule.id}`,
      () => controller.cloneProjectScheduleToUser(schedule.id, t("scheduler.projectCloneName", { name: schedule.name })),
      t("scheduler.projectCloned")
    );
  }, [controller, runProjectAction, t]);
  const [reviewRequest, setReviewRequest] = useState<ProjectReviewRequest>();
  const confirmRemoveProjectSchedule = useCallback((keepPersonalCopy: boolean): void => {
    const schedule = removeProjectSchedule;
    if (schedule === undefined) return;
    setRemoveProjectSchedule(undefined);
    runProjectAction(
      `schedule-project-remove:${schedule.id}:${keepPersonalCopy ? "personal" : "project"}`,
      () => controller.removeProjectSchedule(schedule.id, keepPersonalCopy),
      t(keepPersonalCopy ? "scheduler.projectDemoted" : "scheduler.projectRemoved")
    );
  }, [controller, removeProjectSchedule, runProjectAction, t]);

  return (
    <main className="route-page scheduler-page">
      {projectNotice !== undefined && <div className={`schedule-project-notice is-${projectNotice.tone}`} role="status" aria-live="polite">
        {projectNotice.tone === "success" ? <CheckCircle2 aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
        <span>{projectNotice.message}</span>
      </div>}
      <SchedulePageHeader t={t} navigationOpen={controller.state.preferences.navigationOpen} onOpenNavigation={onOpenNavigation}>
        {machineSelector}
        {profile && <ProjectAutomationReview key={connectionGeneration} request={reviewRequest} t={t} onSuccess={showProjectNotice} devices={[{
          profileId: profile.id, serverId: profile.serverId, name: profile.name,
          targets, workspaces: controller.state.snapshot.workspaces,
          pending: signal => controller.listPendingProjectAutomations(signal),
          read: (id, signal) => controller.reviewProjectAutomations(id, signal),
          decide: (id, decision) => controller.reconcileProjectAutomations(id, decision),
          refresh: () => controller.refresh()
        }]} />}
        {runtime !== undefined && <Pill tone={runtime.waiting.length > 0 ? "warning" : runtime.inFlight > 0 ? "success" : "neutral"}>
          {t("scheduler.capacity", { used: runtime.slotsInUse, max: runtime.maxConcurrentRuns })}
          {runtime.prechecksInUse !== undefined && runtime.prechecksInUse > 0 && runtime.maxConcurrentPrechecks !== undefined &&
            <> · {t("scheduler.precheckCapacity", { used: runtime.prechecksInUse, max: runtime.maxConcurrentPrechecks })}</>}
        </Pill>}
        <Pill tone={countActiveSchedules(schedules) > 0 ? "success" : "neutral"}>{t("scheduler.activeCount", { count: countActiveSchedules(schedules) })}</Pill>
        {schedules.some((schedule) => schedule.unreadRunCount > 0) && <Button onClick={markAllScheduleHistoryRead}><Check aria-hidden="true" />{t("scheduler.markAllRunsRead")}</Button>}
        {!allSchedulesEmpty && <Button tone="primary" onClick={openNewSchedule}><CirclePlus aria-hidden="true" />{t("scheduler.new")}</Button>}
      </SchedulePageHeader>
      {allSchedulesEmpty ? <div className="schedule-detail schedule-detail--empty schedule-onboarding-empty"><EmptyState icon={<CalendarClock />} title={t("scheduler.empty")} body={t("scheduler.emptyBody")} action={<Button tone="primary" onClick={openNewSchedule}><CirclePlus aria-hidden="true" />{t("scheduler.new")}</Button>} /></div> : <div className="schedule-workbench">
        <aside className="schedule-master" style={{ width: listWidth }} aria-label={t("scheduler.taskList")}>
          <div className="schedule-master__toolbar">
            <label className="sr-only" htmlFor="schedule-status-filter">{t("scheduler.statusFilter")}</label>
            <SelectControl id="schedule-status-filter" value={statusFilter} onChange={(event) => {
              const next = normalizeScheduleStatusFilter(event.target.value);
              setStatusFilter(next);
              try { window.localStorage.setItem(SCHEDULE_STATUS_FILTER_KEY, next); } catch { /* Client storage can be unavailable. */ }
            }}>
              <option value="active">{t("scheduler.filterActive")}</option>
              <option value="paused">{t("scheduler.filterPaused")}</option>
              <option value="all">{t("scheduler.filterAll")}</option>
            </SelectControl>
            <span aria-label={t("scheduler.visibleCount", { count: visibleSchedules.length })}>{visibleSchedules.length}</span>
          </div>
          <div className="schedule-master__search">
            <Search aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label={t("scheduler.searchLabel")}
              placeholder={t("scheduler.searchPlaceholder")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery !== "" && <IconButton label={t("scheduler.clearSearch")} onClick={() => setSearchQuery("")}><X aria-hidden="true" /></IconButton>}
          </div>
          <div className="schedule-master__scroll" role="list" aria-label={t("scheduler.taskList")}>
            {groups.length === 0 && <p className="schedule-master__empty">{t("scheduler.filterEmpty")}</p>}
            {groups.map((group) => {
              const collapsed = collapsedGroups.has(group.key);
              const projectTargetIds = [...new Set(group.schedules
                .filter((schedule) => schedule.source === "project")
                .map((schedule) => schedule.targetId))];
              return <section className="schedule-group" key={group.key}>
                <div className="schedule-group__header">
                  <button type="button" className="schedule-group__toggle" aria-expanded={!collapsed} onClick={() => toggleGroup(group.key)}>
                    {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                    <span>{group.name}</span><small>{group.schedules.length}</small>
                  </button>
                  {!collapsed && projectTargetIds.length > 0 && <IconButton
                    label={`${t("scheduler.projectReconcile")} · ${group.name}`}
                    onClick={() => setReviewRequest({ profileId: profile?.id ?? "", targetIds: projectTargetIds })}
                  ><RefreshCw aria-hidden="true" /></IconButton>}
                </div>
                {!collapsed && <div className="schedule-group__rows">
                  {group.schedules.map((schedule) => {
                    const selected = schedule.id === selectedId;
                    const status = scheduleDisplayStatus(schedule);
                    const runPending = pendingRunNowIds.has(schedule.id);
                    const boundTaskUnavailable = schedule.sessionMode === "bound" && !sessions.some((session) => session.id === schedule.sessionId);
                    const runtimeStatus = scheduleRuntimeStatus(runtime, schedule.id);
                    return <div id={`schedule-row-${schedule.id}`} role="listitem" className={`schedule-master__row${selected ? " is-selected" : ""}${status === "paused" ? " is-paused" : ""}`} key={schedule.id}>
                      <button type="button" className="schedule-master__row-main" aria-current={selected ? "true" : undefined} onClick={() => selectSchedule(schedule)} onDoubleClick={() => setEditor(schedule)}>
                        <StatusDot state={runtimeStatus === undefined ? status === "paused" ? "paused" : schedule.lastRun?.state ?? "idle" : "running"} label={runtimeStatus === undefined ? status === "expired" ? t("scheduler.expired") : status === "active" ? t("common.enabled") : t("scheduler.filterPaused") : scheduleRuntimeLabel(runtimeStatus, runtime, t)} />
                        <span><span className="schedule-master__row-title"><strong>{schedule.name}</strong>{schedule.unreadRunCount > 0 && <span className="schedule-run-unread-count" aria-label={t("scheduler.unreadRunCount", { count: schedule.unreadRunCount })}>{schedule.unreadRunCount}</span>}{schedule.source === "project" && <span className="schedule-source-chip" title={t("scheduler.projectSourceTooltip", { path: schedule.projectConfigPath ?? ".joko/automations/schedules.json" })}><FolderGit2 aria-hidden="true" />{t("scheduler.projectSource")}</span>}</span><small>{runtimeStatus !== undefined ? scheduleRuntimeLabel(runtimeStatus, runtime, t) : runPending ? t("scheduler.runtimeLoading") : status === "expired" ? t("scheduler.once") : schedule.followPullRequest !== undefined ? t("scheduler.followPullRequest") : schedule.nextRunAt === undefined ? scheduleKind(schedule.kind, t) : t("scheduler.nextRunRelative", { time: formatRelativeTime(schedule.nextRunAt, locale) })}</small></span>
                      </button>
                      <div className="schedule-master__row-actions">
                        <IconButton disabled={runPending || boundTaskUnavailable} disabledReason={boundTaskUnavailable ? t("scheduler.runTaskUnavailable") : undefined} label={`${t("scheduler.runNow")} · ${schedule.name}`} onClick={() => runScheduleOnce(schedule.id)}><Play aria-hidden="true" /></IconButton>
                        <ScheduleRowMenu
                          schedule={schedule}
                          expired={status === "expired"}
                          t={t}
                          onEdit={() => setEditor(schedule)}
                          onToggle={() => runAction(`schedule-toggle:${schedule.id}`, () => controller.setScheduleEnabled(schedule.id, !schedule.enabled))}
                          onPromote={() => promoteSchedule(schedule)}
                          onClone={() => cloneProjectSchedule(schedule)}
                          onRemoveProject={() => setRemoveProjectSchedule(schedule)}
                          onDelete={() => requestScheduleDeletion(schedule)}
                        />
                      </div>
                    </div>;
                  })}
                </div>}
              </section>;
            })}
          </div>
          <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t("scheduler.resizeList")} className="schedule-master__resize" onPointerDown={(event) => { event.preventDefault(); setResizeOrigin({ clientX: event.clientX, width: listWidth }); }} onDoubleClick={() => setListWidth(300)} onKeyDown={(event) => {
            if (event.key === "ArrowLeft") { event.preventDefault(); setListWidth((current) => clampScheduleListWidth(current - 16)); }
            if (event.key === "ArrowRight") { event.preventDefault(); setListWidth((current) => clampScheduleListWidth(current + 16)); }
            if (event.key === "Home") { event.preventDefault(); setListWidth(300); }
          }} />
        </aside>
        {selectedSchedule === undefined ? <div className="schedule-detail schedule-detail--empty"><EmptyState icon={<CalendarClock />} title={t("scheduler.selectTask")} body={t("scheduler.selectTaskBody")} /></div> : <ScheduleDetail controller={controller} schedule={selectedSchedule} sessions={sessions} session={sessions.find((candidate) => candidate.id === selectedSchedule.sessionId)} target={targets.find((candidate) => candidate.id === selectedSchedule.targetId)} runtime={runtime} runtimeStatus={scheduleRuntimeStatus(runtime, selectedSchedule.id)} locale={locale} t={t} runPending={pendingRunNowIds.has(selectedSchedule.id)} onRun={() => runScheduleOnce(selectedSchedule.id)} onToggle={() => runAction(`schedule-toggle:${selectedSchedule.id}`, () => controller.setScheduleEnabled(selectedSchedule.id, !selectedSchedule.enabled))} onEdit={() => setEditor(selectedSchedule)} onDuplicate={() => duplicateSchedule(selectedSchedule)} onDelete={() => requestScheduleDeletion(selectedSchedule)} />}
      </div>}
      <ScheduleEditor key={connectionOwner} controller={controller} open={editor !== undefined} schedule={editor === "new" ? undefined : editor} initialDraft={editor === "new" ? usageRecoveryDraft : undefined} targets={targets} sessions={sessions} models={models} backends={backends} extraDirectories={extraDirectories} t={t} onClose={() => { setEditor(undefined); setUsageRecoveryDraft(undefined); }} onSave={(draft) => {
        const scheduleId = editor === "new" ? undefined : editor?.id;
        const projectOwned = editor !== "new" && editor?.source === "project";
        return runScheduleAction(runAction, scheduleId === undefined ? "schedule-create" : `schedule-update:${scheduleId}`, async () => {
          if (editorOwner.current !== connectionOwner) return;
          await controller.saveSchedule(scheduleId, draft);
          if (projectOwned && editorOwner.current === connectionOwner) await controller.refresh();
        }).then(() => {
          if (editorOwner.current !== connectionOwner) return;
          setEditor(undefined);
          setUsageRecoveryDraft(undefined);
          if (projectOwned) showProjectNotice(t("scheduler.projectUpdated"));
        });
      }} />
      <ScheduleDeleteDialog schedule={deleteSchedule} disposition={deleteScheduleDisposition} generatedCount={deleteSchedulePreview?.generatedSessionIds.length} inflightCount={deleteSchedulePreview?.inflightCount} worktreeRemoval={deleteSchedulePreview?.worktreeRemoval} previewError={deleteSchedulePreviewError} operationError={deleteScheduleOperationError} pending={deleteSchedulePending} t={t} onDispositionChange={setDeleteScheduleDisposition} onRetryPreview={() => { if (deleteSchedule !== undefined) loadScheduleDeletionPreview(deleteSchedule); }} onClose={closeScheduleDeletion} onConfirm={() => void confirmScheduleDeletion()} />
      <Modal
        danger
        open={removeProjectSchedule !== undefined}
        title={t("scheduler.projectRemoveTitle")}
        description={t("scheduler.projectRemoveBody", {
          name: removeProjectSchedule?.name ?? "",
          path: removeProjectSchedule?.projectConfigPath ?? ".joko/automations/schedules.json"
        })}
        size="small"
        onClose={() => setRemoveProjectSchedule(undefined)}
      >
        <div className="modal__actions schedule-project-remove-actions">
          <Button onClick={() => setRemoveProjectSchedule(undefined)}>{t("common.cancel")}</Button>
          <Button onClick={() => confirmRemoveProjectSchedule(true)}><Copy aria-hidden="true" />{t("scheduler.projectDemote")}</Button>
          <Button tone="danger" onClick={() => confirmRemoveProjectSchedule(false)}><FolderMinus aria-hidden="true" />{t("scheduler.projectRemoveConfirm")}</Button>
        </div>
      </Modal>
    </main>
  );
}

export function ScheduleRowMenu({ schedule, expired, t, onEdit, onToggle, onPromote, onClone, onRemoveProject, onDelete }: {
  readonly schedule: ScheduleView;
  readonly expired: boolean;
  readonly t: Translator;
  readonly onEdit: () => void;
  readonly onToggle: () => void;
  readonly onPromote: () => void;
  readonly onClone: () => void;
  readonly onRemoveProject: () => void;
  readonly onDelete: () => void;
}): JSX.Element {
  const triggerRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusEdgeRef = useRef<"first" | "last">("first");
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const items = useCallback((): HTMLButtonElement[] => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])], []);
  const close = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const openAndFocus = useCallback((edge: "first" | "last"): void => {
    focusEdgeRef.current = edge;
    setOpen(true);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const ownerWindow = triggerRef.current?.ownerDocument.defaultView;
    if (ownerWindow === null || ownerWindow === undefined) return;
    const frame = ownerWindow.requestAnimationFrame(() => {
      const available = items();
      (focusEdgeRef.current === "first" ? available[0] : available.at(-1))?.focus({ preventScroll: true });
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [items, open]);

  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const ownerDocument = trigger?.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (trigger === null || trigger === undefined || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return;
    const closeOutside = (event: globalThis.PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && (trigger.contains(target) || menuRef.current?.contains(target) === true)) return;
      setOpen(false);
    };
    const closeForViewportChange = (): void => setOpen(false);
    ownerDocument.addEventListener("pointerdown", closeOutside, true);
    ownerDocument.addEventListener("scroll", closeForViewportChange, true);
    ownerWindow.addEventListener("resize", closeForViewportChange);
    return () => {
      ownerDocument.removeEventListener("pointerdown", closeOutside, true);
      ownerDocument.removeEventListener("scroll", closeForViewportChange, true);
      ownerWindow.removeEventListener("resize", closeForViewportChange);
    };
  }, [open]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    const available = items();
    if (available.length === 0) return;
    const currentIndex = available.indexOf(event.target as HTMLButtonElement);
    let next: HTMLButtonElement | undefined;
    if (event.key === "ArrowDown") next = available[(currentIndex + 1 + available.length) % available.length];
    else if (event.key === "ArrowUp") next = available[(currentIndex - 1 + available.length) % available.length];
    else if (event.key === "Home") next = available[0];
    else if (event.key === "End") next = available.at(-1);
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const prefix = event.key.toLocaleLowerCase();
      for (let offset = 1; offset <= available.length; offset += 1) {
        const candidate = available[(currentIndex + offset + available.length) % available.length];
        if (candidate?.textContent?.trim().toLocaleLowerCase().startsWith(prefix) === true) {
          next = candidate;
          break;
        }
      }
    }
    if (next === undefined) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
  };
  const run = (action: () => void): void => {
    setOpen(false);
    action();
  };
  const projectOwned = schedule.source === "project";

  return <details className="schedule-row-menu" open={open}>
    <TipSummary
      summaryRef={triggerRef}
      label={`${t("common.more")} · ${schedule.name}`}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      onClick={(event) => {
        event.preventDefault();
        if (open) close(false); else openAndFocus("first");
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        openAndFocus(event.key === "ArrowDown" ? "first" : "last");
      }}
    ><MoreHorizontal aria-hidden="true" /></TipSummary>
    {open && <div ref={menuRef} id={menuId} role="menu" aria-label={`${t("common.more")} · ${schedule.name}`} onKeyDown={onMenuKeyDown}>
      {!projectOwned && <button type="button" role="menuitem" onClick={() => run(onEdit)}><Pencil aria-hidden="true" />{t("scheduler.edit")}</button>}
      <button type="button" role="menuitem" disabled={expired} onClick={() => run(onToggle)}>{schedule.enabled ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}{schedule.enabled ? t("common.disable") : t("common.enable")}</button>
      {!projectOwned && <>
        <hr role="separator" />
        <button type="button" role="menuitem" onClick={() => run(onPromote)}><ArrowUpToLine aria-hidden="true" />{t("scheduler.projectPromote")}</button>
        <hr role="separator" />
        <button type="button" role="menuitem" className="danger-text" onClick={() => run(onDelete)}><Trash2 aria-hidden="true" />{t("common.delete")}</button>
      </>}
      {projectOwned && <>
        <button type="button" role="menuitem" onClick={() => run(onEdit)}><Pencil aria-hidden="true" />{t("scheduler.projectEdit")}</button>
        <button type="button" role="menuitem" onClick={() => run(onClone)}><Copy aria-hidden="true" />{t("scheduler.projectClone")}</button>
        <hr role="separator" />
        <button type="button" role="menuitem" onClick={() => run(onRemoveProject)}><FolderMinus aria-hidden="true" />{t("scheduler.projectRemove")}</button>
      </>}
    </div>}
  </details>;
}

export interface ScheduleDetailHistoryApi {
  readonly ownerKey: string;
  readonly listScheduleRunHistory: (scheduleId: string, pageToken?: string, pageSize?: number) => Promise<ScheduleHistoryPageView>;
  readonly markScheduleRunRead: (scheduleId: string, triggerId: string, intent?: "viewed" | "explicit") => Promise<void>;
  readonly markScheduleRunsRead: (scheduleId: string) => Promise<number>;
  readonly restartScheduleRun: (scheduleId: string, triggerId: string) => Promise<void>;
  readonly deleteScheduleRun: (scheduleId: string, triggerId: string) => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly openSession: (sessionId: string) => void;
}

export function ScheduleDetail({ controller, schedule, sessions, session, target, runtime, runtimeStatus, locale, t, runPending, deviceName, readOnlyOffline, historyApi, onRun, onToggle, onEdit, onDuplicate, onDelete }: {
  readonly controller: AppController;
  readonly schedule: ScheduleView;
  readonly sessions: readonly SessionView[];
  readonly session?: SessionView;
  readonly target?: TargetView;
  readonly runtime?: SchedulerRuntimeView;
  readonly runtimeStatus?: ScheduleRuntimeStatus;
  readonly locale: string;
  readonly t: Translator;
  readonly runPending: boolean;
  readonly deviceName?: string;
  readonly readOnlyOffline?: { readonly cachedAt?: number; readonly onRetry: () => void };
  readonly historyApi?: ScheduleDetailHistoryApi;
  readonly onRun: () => void;
  readonly onToggle: () => void;
  readonly onEdit: () => void;
  readonly onDuplicate?: () => void;
  readonly onDelete: () => void;
}): JSX.Element {
  const [history, setHistory] = useState(schedule.history);
  const [nextPageToken, setNextPageToken] = useState<string>();
  const [totalSize, setTotalSize] = useState(schedule.history.length);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const [historyNotice, setHistoryNotice] = useState<string>();
  const [pendingHistoryRunId, setPendingHistoryRunId] = useState<string>();
  const [deleteHistoryRun, setDeleteHistoryRun] = useState<ScheduleView["history"][number]>();
  const [expandedHistorySessionIds, setExpandedHistorySessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedSkippedClusterKeys, setExpandedSkippedClusterKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [historyStatusFilter, setHistoryStatusFilter] = useState<ScheduleHistoryStatusFilter>("all");
  const historyRequestRef = useRef(0);
  const historyOwnerRef = useRef(0);
  const controllerRef = useRef(controller);
  const historyApiRef = useRef(historyApi);
  const recentHistoryRef = useRef(schedule.history);
  const connectionOwner = historyApi?.ownerKey ?? authenticatedConnectionKey(controller.state);
  const isOffline = readOnlyOffline !== undefined;
  useLayoutEffect(() => {
    controllerRef.current = controller;
    historyApiRef.current = historyApi;
    recentHistoryRef.current = schedule.history;
  }, [controller, historyApi, schedule.history]);
  const displayStatus = scheduleDisplayStatus(schedule);
  const boundTaskUnavailable = schedule.sessionMode === "bound" && session === undefined;
  const filteredHistory = useMemo(
    () => filterScheduleHistoryRuns(history, historyStatusFilter),
    [history, historyStatusFilter]
  );
  const historyEntries = useMemo(
    () => foldSkippedHistoryEntries(groupScheduleHistoryRuns(filteredHistory, schedule.sessionMode === "persistent" || schedule.sessionMode === "bound")),
    [filteredHistory, schedule.sessionMode]
  );
  const sparkbar = useMemo(() => buildScheduleHealthSparkbar(history, 10), [history]);
  const currentGroupedSessionId = historyEntries.find((entry) => entry.kind === "session")?.sessionId;
  const loadHistory = useCallback(async (pageToken = ""): Promise<void> => {
    if (isOffline) return;
    setHistoryLoading(true);
    setHistoryError(undefined);
    const requestId = ++historyRequestRef.current;
    try {
      const loader = historyApiRef.current?.listScheduleRunHistory ?? controllerRef.current.listScheduleRunHistory;
      const page = await loader(schedule.id, pageToken, 20);
      if (historyRequestRef.current !== requestId) return;
      const recent = recentHistoryRef.current;
      setHistory((current) => pageToken ? reconcileScheduleHistory(page.history, current) : reconcileScheduleHistory(page.history, recent));
      setNextPageToken(page.nextPageToken);
      setTotalSize(Math.max(page.totalSize, recent.length));
    } catch (cause) {
      if (historyRequestRef.current === requestId) setHistoryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (historyRequestRef.current === requestId) setHistoryLoading(false);
    }
  }, [isOffline, schedule.id]);
  useLayoutEffect(() => {
    setHistory(recentHistoryRef.current);
    setNextPageToken(undefined);
    setTotalSize(recentHistoryRef.current.length);
    setHistoryNotice(undefined);
    setHistoryError(undefined);
    setPendingHistoryRunId(undefined);
    setDeleteHistoryRun(undefined);
    setExpandedHistorySessionIds(new Set());
    setExpandedSkippedClusterKeys(new Set());
    setHistoryStatusFilter("all");
    void loadHistory();
    return () => { historyOwnerRef.current++; historyRequestRef.current++; };
  }, [connectionOwner, loadHistory]);
  useEffect(() => {
    setHistory((current) => reconcileScheduleHistory(current, schedule.history));
    setTotalSize((current) => Math.max(current, schedule.history.length));
  }, [schedule.history]);
  const applyHistoryReceipt = async <T,>(id: string, request: () => Promise<T>, apply: (value: T) => void): Promise<void> => {
    const owner = historyOwnerRef.current;
    setPendingHistoryRunId(id);
    setHistoryError(undefined);
    try {
      const value = await request();
      if (historyOwnerRef.current === owner) apply(value);
    } catch (error) {
      if (historyOwnerRef.current === owner) setHistoryError(error instanceof Error ? error.message : t("error.unexpected"));
    } finally {
      if (historyOwnerRef.current === owner) setPendingHistoryRunId(undefined);
    }
  };
  const markRunRead = (run: ScheduleView["history"][number], intent: "viewed" | "explicit" = "explicit"): void => {
    if (isOffline || run.state === "running" || run.state === "skipped" || run.readAt !== undefined || pendingHistoryRunId !== undefined) return;
    const api = historyApiRef.current;
    void applyHistoryReceipt(run.id, () => (api ? api.markScheduleRunRead(schedule.id, run.id, intent)
      : controller.markScheduleRunRead(schedule.id, run.id, intent)), () => {
      const readAt = Date.now();
      setHistory((current) => current.map((candidate) => candidate.id === run.id ? { ...candidate, readAt } : candidate));
    });
  };
  const markScheduleHistoryRead = (): void => {
    if (isOffline || pendingHistoryRunId !== undefined) return;
    const api = historyApiRef.current;
    const unreadIds = new Set(history.filter(run => run.state !== "running" && run.state !== "skipped" && run.readAt === undefined).map(run => run.id));
    void applyHistoryReceipt("*", () => (api ? api.markScheduleRunsRead(schedule.id) : controller.markScheduleRunsRead(schedule.id)), (count) => {
      const readAt = Date.now();
      setHistory((current) => current.map(run => unreadIds.has(run.id) && run.readAt === undefined ? { ...run, readAt } : run));
      setHistoryNotice(t("scheduler.markedRunsRead", { count }));
      void (api ? api.refresh() : controller.refresh());
    });
  };
  const restartHistoryRun = (run: ScheduleView["history"][number]): void => {
    if (isOffline || run.sessionId.length > 0 || (run.state !== "aborted" && run.state !== "interrupted") || pendingHistoryRunId !== undefined) return;
    const api = historyApiRef.current;
    void applyHistoryReceipt(run.id, () => (api ? api.restartScheduleRun(schedule.id, run.id) : controller.restartScheduleRun(schedule.id, run.id)), () => {
      setHistoryNotice(t("scheduler.runRestarted"));
      void loadHistory();
    });
  };
  const confirmDeleteHistoryRun = (): void => {
    const run = deleteHistoryRun;
    if (isOffline || run === undefined || run.state === "running" || pendingHistoryRunId !== undefined) return;
    const api = historyApiRef.current;
    void applyHistoryReceipt(run.id, () => (api ? api.deleteScheduleRun(schedule.id, run.id) : controller.deleteScheduleRun(schedule.id, run.id)), () => {
      setHistory((current) => current.filter((candidate) => candidate.id !== run.id));
      setTotalSize((current) => Math.max(0, current - 1));
      setDeleteHistoryRun(undefined);
      setHistoryNotice(t("scheduler.runDeleted"));
    });
  };
  const toggleHistorySession = (sessionId: string): void => {
    setExpandedHistorySessionIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId); else next.add(sessionId);
      return next;
    });
  };
  const toggleSkippedCluster = (key: string): void => {
    setExpandedSkippedClusterKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  const renderHistoryRun = (run: ScheduleRunHistoryView): JSX.Element => <ScheduleRunHistoryCard
    run={run}
    sessionAvailable={!isOffline && sessions.some((candidate) => candidate.id === (run.sessionId || run.preRunSourceSessionId))}
    locale={locale}
    t={t}
    pending={isOffline || pendingHistoryRunId === run.id || pendingHistoryRunId === "*"}
    onMarkRead={markRunRead}
    onOpenTask={(candidate) => {
      const sessionId = candidate.sessionId || candidate.preRunSourceSessionId;
      if (!sessionId) return;
      if (historyApiRef.current !== undefined) {
        if (!sessions.some((current) => current.id === sessionId)) {
          setHistoryError(t("scheduler.runTaskUnavailable"));
          return;
        }
        markRunRead(candidate, "viewed");
        historyApiRef.current.openSession(sessionId);
        return;
      }
      if (!controller.state.snapshot.sessions.some((current) => current.id === sessionId)) {
        setHistoryError(t("scheduler.runTaskUnavailable"));
        return;
      }
      markRunRead(candidate, "viewed");
      controller.navigate({ kind: "session", sessionId });
    }}
    onRestart={restartHistoryRun}
    onDelete={setDeleteHistoryRun}
  />;
  return (
    <article className="schedule-detail">
      {readOnlyOffline !== undefined && <div className="schedule-offline-banner" role="status">
        <span><TriangleAlert aria-hidden="true" />{readOnlyOffline.cachedAt !== undefined
          ? t("scheduler.offlineReadOnlyBanner", { time: formatRelativeTime(readOnlyOffline.cachedAt, locale) })
          : t("scheduler.offlineReadOnlyNoTimestamp")}</span>
        <Button tone="ghost" onClick={readOnlyOffline.onRetry}><RefreshCw aria-hidden="true" />{t("scheduler.deviceRetry")}</Button>
      </div>}
      <header className="schedule-detail__header">
        <div>
          <div className="schedule-detail__title-row">
            <h2>{schedule.name}</h2>
            {deviceName !== undefined && <Pill tone={isOffline ? "warning" : "neutral"}>{deviceName}</Pill>}
          </div>
          <p>{target?.workspaceName ?? target?.name ?? schedule.targetId} · {boundTaskUnavailable ? t("scheduler.runTaskUnavailable") : session?.name ?? scheduleSessionModeLabel(schedule.sessionMode, t)}</p>
        </div>
        <div className="schedule-detail__actions">
          <Button tone="primary" disabled={isOffline || runPending || boundTaskUnavailable} onClick={onRun}><Play aria-hidden="true" />{t("scheduler.runNow")}</Button>
          <Button disabled={isOffline} onClick={onEdit}><Pencil aria-hidden="true" />{t("scheduler.edit")}</Button>
          {onDuplicate !== undefined && <Button onClick={onDuplicate}><Copy aria-hidden="true" />{t("scheduler.duplicate")}</Button>}
          <Button disabled={isOffline || displayStatus === "expired"} onClick={onToggle}>{schedule.enabled ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}{schedule.enabled ? t("common.disable") : t("common.enable")}</Button>
          <Button tone="ghost" className="danger-text" disabled={isOffline} onClick={onDelete}><Trash2 aria-hidden="true" />{t("common.delete")}</Button>
        </div>
      </header>
      <dl className="schedule-facts">
        {runtimeStatus !== undefined && <div><dt>{t("scheduler.runtimeStatus")}</dt><dd><Pill tone={runtimeStatus.kind === "capacity" ? "warning" : "success"}>{scheduleRuntimeLabel(runtimeStatus, runtime, t)}</Pill></dd></div>}
        {runtimeStatus?.kind === "run" && <div><dt>{t("scheduler.fireSource")}</dt><dd>{runtimeStatus.run.source === "runNow" ? t("scheduler.sourceRunNow") : t("scheduler.sourceAutomatic")}</dd></div>}
        {runtimeStatus?.kind === "run" && <div><dt>{t("scheduler.lastProgress")}</dt><dd>{formatRelativeTime(runtimeStatus.run.lastProgressAt, locale)}</dd></div>}
        <div><dt>{t("scheduler.type")}</dt><dd><Pill>{scheduleKind(schedule.kind, t)}</Pill></dd></div>
        {schedule.pluginEventSources?.length ? <SchedulePluginEventSummary controller={controller} value={schedule.pluginEventSources} t={t} /> : null}
        {schedule.followPullRequest !== undefined && <div><dt>{t("scheduler.followPullRequest")}</dt><dd>
          <a href={schedule.followPullRequest.url} target="_blank" rel="noreferrer">{schedule.followPullRequest.url.replace("https://github.com/", "")}</a>
          <small>{t(`scheduler.pullRequest.${schedule.followPullRequest.change}`)}</small>
        </dd></div>}
        <div><dt>{t("scheduler.expression")}</dt><dd><code>{schedule.expression || t("scheduler.manual")}</code></dd></div>
        <div><dt>{t("scheduler.timezone")}</dt><dd>{schedule.timezone}</dd></div>
        <div><dt>{t("scheduler.executionMode")}</dt><dd>{schedule.executionMode === "script" ? t("scheduler.executionScript") : t("scheduler.executionAgent")}</dd></div>
        <div><dt>{t("scheduler.sessionMode")}</dt><dd>{scheduleSessionModeLabel(schedule.sessionMode, t)}</dd></div>
        <div><dt>{t("worktree.title")}</dt><dd>{schedule.useWorktree ? t("common.enabled") : t("common.disabled")}</dd></div>
        {schedule.useWorktree && <div><dt>{t("worktree.source")}</dt><dd><code>{schedule.worktreeSourceRef ?? t("worktree.defaultSource")}</code></dd></div>}
        {schedule.useWorktree && <div><dt>{t("worktree.refreshRemote")}</dt><dd>{schedule.refreshWorktreeRemote ? t("common.enabled") : t("common.disabled")}</dd></div>}
        <div><dt>{t(timedPullRequestCheck(schedule) ? "scheduler.nextPullRequestCheck" : "scheduler.nextRun")}</dt><dd>{schedule.nextRunAt === undefined ? displayStatus === "expired" ? t("scheduler.expired") : "—" : <><Clock3 aria-hidden="true" />{formatScheduleDateTime(schedule.nextRunAt, locale, schedule.timezone)} <small>({formatRelativeTime(schedule.nextRunAt, locale)})</small></>}</dd></div>
        <div><dt>{t("scheduler.permission")}</dt><dd>{schedule.permissionMode}</dd></div>
        <div><dt>{t("scheduler.overlap")}</dt><dd>{schedule.overlapPolicy}</dd></div>
        <div><dt>{t("scheduler.notification")}</dt><dd>{schedule.notifyDesktop ? t("common.enabled") : t("common.disabled")}</dd></div>
        {schedule.expireAt !== undefined && <div><dt>{t("scheduler.expiresAt")}</dt><dd>{formatScheduleDateTime(schedule.expireAt, locale, schedule.timezone)}</dd></div>}
      </dl>
      <section className="schedule-detail__input"><h3>{schedule.executionMode === "script" ? t("scheduler.scriptCommand") : t("scheduler.scheduledInput")}</h3>{schedule.executionMode === "script" ? <code>{schedule.script?.command ?? ""}</code> : <p>{schedule.inputText}</p>}</section>
      {schedule.preRunHook !== undefined && <section className="schedule-detail__input"><h3>{t("scheduler.managedPreRunHook")}</h3><code>{schedule.preRunHook.command}</code><small>{schedule.preRunHook.filePath}</small></section>}
      <section className="schedule-history">
        <header>
          <h3><History aria-hidden="true" />{t("scheduler.history")}</h3>
          <div>
            {history.length > 0 && <div className="schedule-history__filters" role="tablist" aria-label={t("scheduler.history")}>
              {(["all", "actionable", "failed"] as const).map((filter) => (
                <button
                  key={filter}
                  type="button"
                  role="tab"
                  aria-selected={historyStatusFilter === filter}
                  className={historyStatusFilter === filter ? "is-active" : undefined}
                  onClick={() => setHistoryStatusFilter(filter)}
                >
                  {t(filter === "all" ? "scheduler.historyFilterAll" : filter === "actionable" ? "scheduler.historyFilterActionable" : "scheduler.historyFilterFailed")}
                </button>
              ))}
            </div>}
            <span>{t("scheduler.historyCount", { shown: filteredHistory.length, total: totalSize })}</span>
            {!isOffline && schedule.unreadRunCount > 0 && <Button tone="ghost" disabled={pendingHistoryRunId !== undefined} onClick={markScheduleHistoryRead}><Check aria-hidden="true" />{t("scheduler.markScheduleRunsRead")}</Button>}
          </div>
        </header>
        {sparkbar.length > 0 && <div className="schedule-sparkbar" aria-label={t("scheduler.healthSparkbar", { count: sparkbar.length })}>
          <span className="schedule-sparkbar__label">{t("scheduler.healthSparkbar", { count: sparkbar.length })}</span>
          <div className="schedule-sparkbar__bars">
            {sparkbar.map((bar) => (
              <span
                key={bar.id}
                className={`schedule-sparkbar__bar is-${bar.state}`}
                title={`${bar.state} · ${formatDateTime(bar.triggeredAt, locale)}`}
              />
            ))}
          </div>
        </div>}
        {filteredHistory.length === 0 && !historyLoading && <div className="schedule-history__empty"><History aria-hidden="true" /><p>{t("scheduler.noRuns")}</p></div>}
        {filteredHistory.length > 0 && <ol>{historyEntries.map((entry) => {
          if (entry.kind === "run") return <li key={entry.key}>{renderHistoryRun(entry.run)}</li>;
          if (entry.kind === "skippedCluster") {
            const expanded = expandedSkippedClusterKeys.has(entry.key);
            return <li key={entry.key} className="schedule-history-skipped-cluster">
              <button
                type="button"
                className="schedule-history-skipped-cluster__toggle"
                aria-expanded={expanded}
                onClick={() => toggleSkippedCluster(entry.key)}
              >
                <span>{t("scheduler.skippedCluster", { count: entry.runs.length })}</span>
                <small>{expanded ? t("scheduler.collapseSkipped") : t("scheduler.expandSkipped")}</small>
              </button>
              {expanded && <ol>{entry.runs.map((run) => <li key={run.id}>{renderHistoryRun(run)}</li>)}</ol>}
            </li>;
          }
          const currentSession = entry.sessionId === currentGroupedSessionId;
          const expanded = expandedHistorySessionIds.has(entry.sessionId);
          const visibleRuns = expanded ? entry.runs : currentSession ? entry.runs.slice(0, 3) : [];
          const hiddenCount = entry.runs.length - visibleRuns.length;
          const canToggle = !currentSession || entry.runs.length > 3;
          return <li key={entry.key} className="schedule-history-session-group">
            <button type="button" className="schedule-history-session-group__toggle" disabled={!canToggle} aria-expanded={expanded || (currentSession && hiddenCount === 0)} onClick={() => toggleHistorySession(entry.sessionId)}>
              <span>{t("scheduler.persistentSessionRuns", { session: entry.sessionId.slice(0, 8), count: entry.runs.length })}</span>
              {canToggle && <><small>{expanded ? t("scheduler.collapseRuns") : currentSession ? t("scheduler.expandRemainingRuns", { count: hiddenCount }) : t("scheduler.expandSessionRuns", { count: entry.runs.length })}</small><ChevronDown className={expanded ? "is-expanded" : undefined} aria-hidden="true" /></>}
            </button>
            {visibleRuns.length > 0 && <ol>{visibleRuns.map((run) => <li key={run.id}>{renderHistoryRun(run)}</li>)}</ol>}
          </li>;
        })}</ol>}
        {historyNotice !== undefined && <p className="schedule-history__notice" role="status">{historyNotice}</p>}
        {historyError !== undefined && <p className="inline-error" role="alert">{historyError}</p>}
        {historyLoading && <p className="schedule-history__loading">{t("common.loading")}</p>}
        {nextPageToken !== undefined && <Button tone="ghost" disabled={historyLoading} onClick={() => loadHistory(nextPageToken)}>{historyLoading ? t("common.loading") : t("scheduler.loadMore")}</Button>}
      </section>
      <Modal danger open={deleteHistoryRun !== undefined} title={t("scheduler.deleteRunTitle")} description={t("scheduler.deleteRunBody")} size="small" dialogRole="alertdialog" dismissOnBackdrop={pendingHistoryRunId === undefined} onClose={() => { if (pendingHistoryRunId === undefined) setDeleteHistoryRun(undefined); }}>
        <div className="modal__actions"><Button disabled={pendingHistoryRunId !== undefined} onClick={() => setDeleteHistoryRun(undefined)}>{t("common.cancel")}</Button><Button tone="danger" disabled={pendingHistoryRunId !== undefined} onClick={confirmDeleteHistoryRun}><Trash2 aria-hidden="true" />{t("scheduler.deleteRun")}</Button></div>
      </Modal>
    </article>
  );
}

export function readScheduleListWidth(): number {
  try { return clampScheduleListWidth(Number(window.localStorage.getItem(SCHEDULE_LIST_WIDTH_KEY) ?? 300)); } catch { return 300; }
}

export function readScheduleStatusFilter(): ScheduleStatusFilter {
  try { return normalizeScheduleStatusFilter(window.localStorage.getItem(SCHEDULE_STATUS_FILTER_KEY)); } catch { return "all"; }
}

export function readCollapsedGroups(): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(SCHEDULE_COLLAPSED_GROUPS_KEY) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  } catch { return new Set(); }
}

export function ScheduleEditor({ controller, open, schedule, initialDraft, targets, sessions, models, backends, extraDirectories, workspaces: explicitWorkspaces, worktreeApi, deviceSelector, allowHooks = true, allowResultDelivery = true, t, onClose, onSave }: {
  readonly controller: AppController;
  readonly open: boolean;
  readonly schedule?: ScheduleView;
  readonly initialDraft?: ScheduleDraft;
  readonly targets: readonly TargetView[];
  readonly sessions: readonly SessionView[];
  readonly models: readonly ModelView[];
  readonly backends: readonly BackendView[];
  readonly extraDirectories: readonly ExtraDirectoryView[];
  readonly workspaces?: readonly WorkspaceView[];
  readonly worktreeApi?: {
    readonly probeTargetWorktree: (targetId: string, signal?: AbortSignal) => Promise<TargetWorktreeProbeView>;
    readonly listTargetWorktreeSources: (targetId: string, signal?: AbortSignal) => Promise<readonly WorktreeSourceView[]>;
  };
  readonly deviceSelector?: {
    readonly devices: readonly DeviceScheduleBucket[];
    readonly selectedProfileId: string;
    readonly onChangeDevice: (profileId: string) => void;
  };
  readonly allowHooks?: boolean;
  readonly allowResultDelivery?: boolean;
  readonly t: Translator;
  readonly onClose: () => void;
  readonly onSave: (draft: ScheduleDraft) => Promise<void>;
}): JSX.Element {
  const workspaces = explicitWorkspaces ?? controller.state.snapshot.workspaces;
  const controllerRef = useRef(controller);
  const worktreeApiRef = useRef(worktreeApi);
  controllerRef.current = controller;
  worktreeApiRef.current = worktreeApi;
  const templates = scheduleTemplateCatalog(t);
  const templateCategories = scheduleTemplateCategories(t);
  const [draft, setDraft] = useState<ScheduleDraft>(() => initialDraft ?? scheduleDraft(schedule, targets, sessions, models, backends));
  const [templateId, setTemplateId] = useState<ScheduleTemplateId | "">("");
  const [templateParameters, setTemplateParameters] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [hookBusy, setHookBusy] = useState(false);
  const [hookValid, setHookValid] = useState(true);
  const [worktreeProbe, setWorktreeProbe] = useState<TargetWorktreeProbeView>();
  const [worktreeSources, setWorktreeSources] = useState<readonly WorktreeSourceView[]>([]);
  const [worktreeLoading, setWorktreeLoading] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string>();
  const worktreeProbeSequenceRef = useRef(0);
  const projectOwned = schedule?.source === "project";
  const boundSessionId = draft.sessionMode === "bound" ? draft.sessionId : "";
  const deliveryOwner = open && allowResultDelivery && draft.executionMode === "agent" && draft.targetId
    && (draft.sessionMode !== "bound" || boundSessionId)
    ? JSON.stringify([authenticatedConnectionKey(controller.state), schedule?.id, draft.targetId, draft.sessionMode, boundSessionId]) : "";
  const [deliveryOptions, setDeliveryOptions] = useState<{
    owner: string; response: Awaited<ReturnType<AppController["listScheduleDeliveryTargets"]>>; groupKey: string; channelKey: string
  }>();
  const [deliveryError, setDeliveryError] = useState("");
  useEffect(() => {
    setDeliveryOptions(undefined);
    setDeliveryError("");
    if (!deliveryOwner || !controllerRef.current.listScheduleDeliveryTargets) return;
    const abort = new AbortController();
    void controllerRef.current.listScheduleDeliveryTargets(draft.targetId, boundSessionId, schedule?.id ?? "", abort.signal).then(response => {
      if (!abort.signal.aborted && response.selected) setDeliveryOptions({
        owner: deliveryOwner, response, groupKey: response.selected.groupKey, channelKey: response.selected.channelKey
      });
    }).catch(() => { if (!abort.signal.aborted) setDeliveryError(deliveryOwner); });
    return () => abort.abort();
  }, [deliveryOwner, draft.targetId, boundSessionId, schedule?.id]);
  const delivery = deliveryOptions?.owner === deliveryOwner ? deliveryOptions : undefined;
  const deliveryValid = !delivery || (
    (!delivery.groupKey || delivery.response.groups.some(item => item.key === delivery.groupKey))
    && (!delivery.channelKey || delivery.response.channels.some(item => item.key === delivery.channelKey))
  );
  const worktreeTarget = targets.find((candidate) => candidate.id === draft.targetId);
  const worktreeWorkspace = workspaces.find((candidate) => candidate.id === worktreeTarget?.workspaceId);
  const worktreeTargetId = open && worktreeWorkspace?.kind === "userProject" && draft.executionMode === "agent" && draft.sessionMode === "fresh"
    ? worktreeTarget?.id : undefined;
  const worktreeOwner = JSON.stringify([worktreeTargetId, worktreeTarget?.revision?.toString(), worktreeWorkspace?.id,
    worktreeWorkspace?.serverPath, worktreeWorkspace?.trusted, worktreeWorkspace?.branch, worktreeWorkspace?.head]);
  useEffect(() => {
    setDraft(initialDraft ?? scheduleDraft(schedule, targets, sessions, models, backends));
    setTemplateId("");
    setTemplateParameters({});
    setSaving(false);
    setSaveError(undefined);
  }, [initialDraft, open, schedule?.id]);
  useLayoutEffect(() => {
    const sequence = ++worktreeProbeSequenceRef.current;
    if (worktreeTargetId === undefined) {
      setWorktreeProbe(undefined);
      setWorktreeSources([]);
      setWorktreeLoading(false);
      setWorktreeError(undefined);
      return;
    }
    const abort = new AbortController();
    setWorktreeProbe(undefined);
    setWorktreeSources([]);
    setWorktreeLoading(true);
    setWorktreeError(undefined);
    const probeTarget = worktreeApiRef.current?.probeTargetWorktree ?? controllerRef.current.probeTargetWorktree;
    const listSources = worktreeApiRef.current?.listTargetWorktreeSources ?? controllerRef.current.listTargetWorktreeSources;
    void probeTarget(worktreeTargetId, abort.signal).then(async (probe) => {
      if (abort.signal.aborted || sequence !== worktreeProbeSequenceRef.current) return;
      setWorktreeProbe(probe);
      if (!probe.canRefreshRemote) {
        setDraft((current) => ({ ...current, refreshWorktreeRemote: false }));
      }
      if (probe.eligibility !== "eligible") return;
      const sources = await listSources(worktreeTargetId, abort.signal);
      if (abort.signal.aborted || sequence !== worktreeProbeSequenceRef.current) return;
      setWorktreeSources(sources);
      setDraft((current) => ({
        ...current,
        worktreeSourceRef: sources.some((source) => source.ref === current.worktreeSourceRef)
          ? current.worktreeSourceRef
          : sources.find((source) => source.current)?.ref ?? sources[0]?.ref
      }));
    }).catch((cause: unknown) => {
      if (abort.signal.aborted || sequence !== worktreeProbeSequenceRef.current) return;
      setWorktreeError(cause instanceof Error ? cause.message : "Could not inspect isolated workspace support.");
    }).finally(() => {
      if (!abort.signal.aborted && sequence === worktreeProbeSequenceRef.current) setWorktreeLoading(false);
    });
    return () => abort.abort();
  }, [worktreeOwner, worktreeTargetId]);
  const matchingSessions = useMemo(() => sessions.filter((session) => session.targetId === draft.targetId), [draft.targetId, sessions]);
  const selectedTemplate = templates.find((template) => template.id === templateId);
  const templateReady = selectedTemplate !== undefined && selectedTemplate.parameters.every((parameter) =>
    !parameter.required || (templateParameters[parameter.key]?.trim() ?? parameter.defaultValue?.trim() ?? "") !== ""
  );
  const backend = backends.find((candidate) => candidate.id === draft.backendId);
  const modelKey = `${draft.providerId}\u0000${draft.modelId}`;
  const execution = resolveNewSessionExecutionOptions(backend, models, modelKey);
  const pickerBackendDefaults = controller.state.snapshot.settings.backendSettings.find((settings) => settings.backendId === backend?.id);
  const pickerDefaultModel = pickerBackendDefaults?.model === undefined
    ? execution.availableModels[0]
    : execution.availableModels.find((model) =>
        model.providerId === pickerBackendDefaults.model?.providerId && model.modelId === pickerBackendDefaults.model.modelId);
  const pickerDefaultSelection: ModelPickerSelection | undefined = pickerDefaultModel === undefined ? undefined : {
    backendId: pickerDefaultModel.backendId,
    providerId: pickerDefaultModel.providerId,
    modelId: pickerDefaultModel.modelId,
    ...(pickerBackendDefaults?.model?.effort !== undefined && pickerDefaultModel.efforts.includes(pickerBackendDefaults.model.effort)
      ? { effort: pickerBackendDefaults.model.effort }
      : defaultModelEffort(pickerDefaultModel) === undefined ? {} : { effort: defaultModelEffort(pickerDefaultModel) }),
    fastMode: resolveModelSpeed(pickerDefaultModel, pickerBackendDefaults?.model?.fastMode, execution.fastModeSupported)
  };
  const targetOptions = targets.filter((target) => !target.archived && (target.id === draft.targetId || scheduleTargetAvailable(target, backends)));
  const selectedTarget = targets.find((target) => target.id === draft.targetId);
  const selectedWorkspace = workspaces.find((workspace) => workspace.id === selectedTarget?.workspaceId);
  const worktreeCompatible = draft.executionMode === "agent" && draft.sessionMode === "fresh"
    && selectedWorkspace?.kind === "userProject";
  const worktreeEligible = worktreeProbe?.eligibility === "eligible";
  const worktreeHardIneligible = worktreeProbe !== undefined
    && worktreeProbe.eligibility !== "eligible" && worktreeProbe.eligibility !== "unavailable";
  const worktreeValid = !draft.useWorktree || (
    worktreeCompatible && !worktreeHardIneligible && (
      !draft.enabled || (worktreeEligible && !worktreeLoading && worktreeError === undefined)
    )
  );
  const directoryAccess = extraDirectoryAccessChoices(backend);
  const editableExtraDirectories = extraDirectories.filter(directory => directory.workspaceId === selectedTarget?.workspaceId && directory.trusted
    && (directoryAccess.includes(directory.access) || draft.extraDirectoryIds.includes(directory.id)));
  const validScriptTimeout = draft.scriptTimeoutMs === undefined || (Number.isSafeInteger(draft.scriptTimeoutMs) && draft.scriptTimeoutMs > 0);
  const timezoneValid = isValidScheduleTimeZone(draft.timezone);
  const timezoneInvalid = draft.timezone.trim().length > 0 && !timezoneValid;
  const onceEpoch = draft.kind === "once" && timezoneValid
    ? scheduleEpochFromLocalDateTime(draft.expression, draft.timezone, draft.onceTriggerAt)
    : undefined;
  const onceInvalid = draft.kind === "once" && draft.expression.length > 0 && timezoneValid && onceEpoch === undefined;
  const oncePast = draft.kind === "once" && draft.enabled && onceEpoch !== undefined && onceEpoch <= Date.now();
  const canFollowPullRequest = !projectOwned && controller.state.snapshot.settings.schedulePullRequestFollowAvailable === true
    && draft.sessionMode === "bound" && draft.executionMode === "agent" && draft.kind !== "once";
  const followPullRequest = draft.followPullRequest;
  const validPullRequest = followPullRequest == null || canFollowPullRequest && schedulePullRequestUrl(followPullRequest.url) !== undefined;
  const valid = deliveryValid && draft.name.trim().length > 0 && draft.targetId.length > 0 &&
    (draft.sessionMode !== "bound" || draft.sessionId.length > 0) &&
    (draft.executionMode === "script" ? draft.scriptCommand.trim().length > 0 && validScriptTimeout : draft.inputText.trim().length > 0) &&
    worktreeValid && validPullRequest &&
    timezoneValid && validExpression(draft, onceEpoch, oncePast);
  const updateTarget = (targetId: string): void => {
    const target = targets.find((candidate) => candidate.id === targetId);
    const workspace = workspaces.find((candidate) => candidate.id === target?.workspaceId);
    const session = sessions.find((candidate) => candidate.targetId === targetId);
    const model = session?.model;
    setDraft((current) => ({
      ...current,
      targetId,
      backendId: target?.backendId ?? session?.backendId ?? "",
      ...(target?.trusted && target.remoteWorkspace === undefined ? {} : { taskModelGroupId: undefined }),
      sessionId: current.sessionMode === "bound" ? session?.id ?? "" : "",
      providerId: model?.providerId ?? "",
      modelId: model?.modelId ?? "",
      effort: model && defaultModelEffort(model),
      fastMode: false,
      extraDirectoryIds: [],
      preRunHook: undefined,
      ...(workspace?.kind === "userProject" ? {} : {
        useWorktree: false,
        worktreeSourceRef: undefined,
        refreshWorktreeRemote: false
      })
    }));
  };
  return <Modal open={open} title={schedule === undefined ? t("scheduler.editorNew") : `${t("scheduler.editorEdit")} · ${schedule.name}`} description={t("scheduler.editorBody")} size="large" onClose={() => { if (!saving && !hookBusy) onClose(); }}>
    <form className="schedule-editor" onSubmit={(event) => {
      event.preventDefault();
      if (!valid || saving || hookBusy || !hookValid) return;
      setSaving(true);
      setSaveError(undefined);
      const resultDelivery = delivery && (delivery.groupKey || delivery.channelKey || delivery.response.selected?.groupKey || delivery.response.selected?.channelKey)
        ? { groupKey: delivery.groupKey, channelKey: delivery.channelKey } : undefined;
      void onSave({ ...draft, resultDelivery }).catch((cause: unknown) => setSaveError(cause instanceof Error ? cause.message : String(cause))).finally(() => setSaving(false));
    }}>
      {schedule === undefined && <fieldset className="schedule-editor__execution"><legend>{t("scheduler.templateHeading")}</legend>
        <div className="schedule-editor__grid">
          <label className="field"><span>{t("scheduler.templateUseTemplate")}</span><SelectControl value={templateId} onChange={(event) => {
            const id = event.target.value as ScheduleTemplateId | "";
            const template = templates.find((candidate) => candidate.id === id);
            setTemplateId(id);
            setTemplateParameters(template === undefined ? {} : initialScheduleTemplateParameters(template));
          }}>
            <option value="">{t("scheduler.templateBlank")}</option>
            {templateCategories.map((category) => <optgroup label={category.name} key={category.id}>{templates.filter((template) => template.categoryId === category.id).map((template) => <option value={template.id} key={template.id}>{template.name}</option>)}</optgroup>)}
          </SelectControl></label>
          {selectedTemplate?.parameters.map((parameter) => <label className="field" key={parameter.key}><span>{parameter.label}</span><input required={parameter.required} value={templateParameters[parameter.key] ?? ""} placeholder={parameter.placeholder} onChange={(event) => setTemplateParameters((current) => ({ ...current, [parameter.key]: event.target.value }))} /></label>)}
        </div>
        {selectedTemplate !== undefined && <>
          <p className="muted">{selectedTemplate.description}</p>
          <div className="schedule-editor__toggles" aria-label={t("scheduler.templateParameters")}>{selectedTemplate.capabilities.map((capability) => <Pill key={capability}>{scheduleTemplateCapabilityLabel(capability, t)}</Pill>)}</div>
          <Button disabled={!templateReady || saving} onClick={() => {
            if (selectedTemplate === undefined || !templateReady) return;
            const patch = scheduleTemplateDraftPatch(selectedTemplate, templateParameters);
            setDraft((current) => ({ ...current, ...patch, onceTriggerAt: undefined }));
          }}>{t("scheduler.templateUseTemplate")}</Button>
        </>}
      </fieldset>}
      <div className="schedule-editor__grid">
        {schedule === undefined && deviceSelector !== undefined && deviceSelector.devices.length > 1 && <label className="field">
          <span>{t("scheduler.device")}</span>
          <SelectControl value={deviceSelector.selectedProfileId} disabled={saving} onChange={(event) => deviceSelector.onChangeDevice(event.target.value)}>
            {deviceSelector.devices.map((device) => <option key={device.profile.id} value={device.profile.id}>{device.profile.name}</option>)}
          </SelectControl>
        </label>}
        <label className="field"><span>{t("scheduler.name")}</span><input autoFocus required value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label>
        <label className="field"><span>{t("scheduler.target")}</span><SelectControl required disabled={projectOwned} value={draft.targetId} onChange={(event) => updateTarget(event.target.value)}><option value="">—</option>{targetOptions.map((target) => <option value={target.id} key={target.id}>{target.name}</option>)}</SelectControl></label>
        <label className="field"><span>{t("scheduler.executionMode")}</span><SelectControl value={draft.executionMode} onChange={(event) => setDraft((current) => {
          const executionMode = event.target.value as ScheduleDraft["executionMode"];
          return {
            ...current,
            executionMode,
            ...(executionMode === "script" ? {
              taskModelGroupId: undefined,
              sessionMode: current.sessionMode === "bound" ? "bound" as const : "fresh" as const,
              sessionId: current.sessionMode === "bound" ? current.sessionId : "",
              silentWhenIdle: false,
              ...(current.followPullRequest == null ? {} : { followPullRequest: null }),
              useWorktree: false,
              worktreeSourceRef: undefined,
              refreshWorktreeRemote: false
            } : {})
          };
        })}><option value="agent">{t("scheduler.executionAgent")}</option><option value="script">{t("scheduler.executionScript")}</option></SelectControl></label>
        <label className="field"><span>{t("scheduler.sessionMode")}</span><SelectControl value={draft.sessionMode} onChange={(event) => setDraft((current) => {
          const sessionMode = event.target.value as ScheduleDraft["sessionMode"];
          const detachingBound = current.sessionMode === "bound" && sessionMode !== "bound";
          const nextBackendId = detachingBound && selectedTarget !== undefined
            ? selectedTarget.backendId
            : current.backendId;
          const backendChanged = nextBackendId !== current.backendId;
          return {
            ...current,
            sessionMode,
            backendId: nextBackendId,
            ...(backendChanged ? { providerId: "", modelId: "", effort: undefined, fastMode: false } : {}),
            ...(sessionMode !== "bound" && current.followPullRequest != null ? { followPullRequest: null } : {}),
            sessionId: sessionMode === "fresh"
              ? ""
              : sessionMode === "bound"
                ? current.sessionId || matchingSessions[0]?.id || ""
                : detachingBound ? "" : current.sessionId,
            ...(sessionMode === "fresh" ? {} : {
              useWorktree: false,
              worktreeSourceRef: undefined,
              refreshWorktreeRemote: false
            })
          };
        })}><option value="fresh">{t("scheduler.sessionFresh")}</option>{draft.executionMode === "agent" && <option value="persistent">{t("scheduler.sessionPersistent")}</option>}{!projectOwned && <option value="bound">{t("scheduler.sessionBound")}</option>}</SelectControl></label>
        {draft.sessionMode === "bound" && <label className="field"><span>{t("scheduler.session")}</span><SelectControl required value={draft.sessionId} onChange={(event) => {
          const session = sessions.find((candidate) => candidate.id === event.target.value);
          if (savedBoundTaskDefault(schedule) && session && session.id === schedule.sessionId && session.backendId !== schedule.backendId) {
            setDraft((current) => ({ ...current, sessionId: session.id, backendId: schedule.backendId,
              providerId: "", modelId: "", effort: undefined, fastMode: false }));
            return;
          }
          setDraft((current) => ({ ...current, sessionId: event.target.value, backendId: session?.backendId ?? selectedTarget?.backendId ?? current.backendId, providerId: session?.model?.providerId ?? "", modelId: session?.model?.modelId ?? "", effort: session?.effort, fastMode: session?.fastMode ?? false, permissionMode: session?.permissionMode ?? current.permissionMode, planMode: session?.planMode ?? current.planMode }));
        }}><option value="">—</option>{matchingSessions.map((session) => <option value={session.id} key={session.id}>{session.name}</option>)}</SelectControl></label>}
        <label className="field"><span>{t("scheduler.recurrence")}</span><SelectControl value={draft.kind} onChange={(event) => {
          const kind = event.target.value as ScheduleDraft["kind"];
          setDraft((current) => ({
            ...current, ...defaultRecurrence(kind, current.timezone),
            ...(kind === "once" && current.followPullRequest != null ? { followPullRequest: null } : {}),
            ...(kind === "once" && current.pluginEventSources?.length ? { pluginEventSources: [] } : {})
          }));
        }}><option value="manual">{t("scheduler.manual")}</option><option value="once">{t("scheduler.once")}</option><option value="interval">{t("scheduler.interval")}</option><option value="cron">{t("scheduler.cron")}</option></SelectControl></label>
        {draft.kind !== "manual" && <label className="field"><span>{draft.kind === "once" ? t("scheduler.triggerAt") : draft.kind === "interval" ? t("scheduler.intervalSeconds") : t("scheduler.cronExpression")}</span><input required aria-invalid={onceInvalid || oncePast || undefined} type={draft.kind === "once" ? "datetime-local" : draft.kind === "interval" ? "number" : "text"} min={draft.kind === "interval" ? 1 : undefined} value={draft.expression} onChange={(event) => setDraft((current) => ({ ...current, expression: event.target.value, onceTriggerAt: undefined }))} placeholder={draft.kind === "cron" ? "0 9 * * 1-5" : undefined} />{onceInvalid && <small className="inline-error">{t("scheduler.invalidOneShot")}</small>}{oncePast && <small className="inline-error">{t("scheduler.oneShotPast")}</small>}</label>}
        <label className="field"><span>{t("scheduler.timezone")}</span><input required list="schedule-time-zone-options" aria-invalid={timezoneInvalid || undefined} value={draft.timezone} onChange={(event) => {
          const timezone = event.target.value;
          setDraft((current) => ({ ...current, timezone, onceTriggerAt: timezone.trim() === current.timezone.trim() ? current.onceTriggerAt : undefined }));
        }} />{timezoneInvalid && <small className="inline-error">{t("scheduler.invalidTimezone")}</small>}</label>
        <datalist id="schedule-time-zone-options">{scheduleTimeZoneOptions(draft.timezone).map((timezone) => <option value={timezone} key={timezone} />)}</datalist>
      </div>
      {open && !projectOwned && draft.kind !== "once" && !followPullRequest && selectedTarget?.trusted && !selectedTarget.remoteWorkspace
        && <SchedulePluginEventFields controller={controller} t={t} value={draft.pluginEventSources ?? []}
          onChange={pluginEventSources => setDraft(current => ({ ...current, pluginEventSources }))} />}
      {canFollowPullRequest && !draft.pluginEventSources?.length && <fieldset className="schedule-editor__execution">
        <legend>{t("scheduler.followPullRequest")}</legend>
        <div className="schedule-editor__toggles"><label>
          <CheckboxControl checked={followPullRequest != null} onChange={event => setDraft(current => ({
            ...current, followPullRequest: event.target.checked ? { url: "", change: "any" } : null
          }))} />{t("scheduler.enablePullRequest")}
        </label></div>
        {followPullRequest != null && <div className="schedule-editor__grid">
          <label className="field"><span>{t("scheduler.pullRequestUrl")}</span>
            <input type="url" required value={followPullRequest.url} aria-invalid={followPullRequest.url !== "" && !validPullRequest || undefined}
              onChange={event => setDraft(current => ({ ...current, followPullRequest: { ...followPullRequest, url: event.target.value } }))} />
            {followPullRequest.url !== "" && !validPullRequest && <small className="inline-error">{t("scheduler.invalidPullRequest")}</small>}
          </label>
          <label className="field"><span>{t("scheduler.pullRequestCondition")}</span>
            <SelectControl value={followPullRequest.change} onChange={event => {
              const change = schedulePullRequestChanges.find(candidate => candidate === event.target.value);
              if (change !== undefined) setDraft(current => ({ ...current, followPullRequest: { ...followPullRequest, change } }));
            }}>{schedulePullRequestChanges.map(change => <option key={change} value={change}>{t(`scheduler.pullRequest.${change}`)}</option>)}</SelectControl>
          </label>
        </div>}
      </fieldset>}
      {draft.executionMode === "agent" ? <label className="interaction-input"><span>{t("scheduler.scheduledInput")}</span><textarea required rows={5} value={draft.inputText} onChange={(event) => setDraft((current) => ({ ...current, inputText: event.target.value }))} placeholder={t("scheduler.inputPlaceholder")} /></label> : <label className="interaction-input"><span>{t("scheduler.scriptCommand")}</span><textarea required rows={5} spellCheck={false} value={draft.scriptCommand} onChange={(event) => setDraft((current) => ({ ...current, scriptCommand: event.target.value }))} placeholder={t("scheduler.scriptCommandPlaceholder")} /></label>}
      {draft.executionMode === "agent" && selectedTarget?.trusted && selectedTarget.remoteWorkspace === undefined && <SavedModelGroupSelect controller={controller} value={draft.taskModelGroupId}
        disabled={saving} t={t} onChange={taskModelGroupId => setDraft(current => ({ ...current, taskModelGroupId }))} />}
      {(worktreeCompatible || draft.useWorktree) && <section className="new-task-worktree" aria-label={t("worktree.title")}>
        <header>
          <span><GitBranch aria-hidden="true" /><strong>{t("worktree.title")}</strong></span>
          <label className="new-task-worktree__toggle"><CheckboxControl checked={draft.useWorktree} disabled={saving || worktreeLoading || (!worktreeEligible && !draft.useWorktree)} onChange={(event) => setDraft((current) => ({ ...current, useWorktree: event.target.checked }))} /><span>{t("worktree.enable")}</span></label>
        </header>
        {worktreeLoading && <p className="muted" role="status">{t("worktree.checking")}</p>}
        {!worktreeCompatible && <p className="muted">{t("worktree.ineligible.unavailable")}</p>}
        {worktreeError !== undefined && <p className="inline-error" role="alert">{worktreeError}</p>}
        {!worktreeLoading && worktreeError === undefined && worktreeProbe !== undefined && worktreeProbe.eligibility !== "eligible" && <p className="muted">{t(worktreeEligibilityMessage(worktreeProbe.eligibility))}</p>}
        {worktreeEligible && <div className="new-task-worktree__options">
          <label><span>{t("worktree.source")}</span><SelectControl value={draft.worktreeSourceRef ?? ""} disabled={saving || worktreeSources.length === 0} onChange={(event) => setDraft((current) => ({ ...current, worktreeSourceRef: event.target.value || undefined }))}>
            {worktreeSources.length === 0 && <option value="">{worktreeProbe?.currentBranch ?? t("worktree.defaultSource")}</option>}
            {worktreeSources.map((source) => <option value={source.ref} key={`${source.ref}\u0000${source.commit}`}>{source.name}{source.current ? ` · ${t("worktree.current")}` : ""}</option>)}
          </SelectControl></label>
          {worktreeProbe?.canRefreshRemote && <label className="new-task-worktree__refresh"><CheckboxControl checked={draft.refreshWorktreeRemote} disabled={saving} onChange={(event) => setDraft((current) => ({ ...current, refreshWorktreeRemote: event.target.checked }))} /><span>{t("worktree.refreshRemote")}</span></label>}
        </div>}
      </section>}
      <fieldset className="schedule-editor__execution"><legend>{t("scheduler.execution")}</legend><div className="schedule-editor__grid">
        {draft.executionMode === "agent" && <>
          <div className="field"><span>{t("scheduler.model")}</span><ModelPicker
            className="schedule-editor__model-picker"
            models={execution.modelSwitchSupported
              ? execution.availableModels
              : execution.selectedModel === undefined ? [] : [execution.selectedModel]}
            ownerId={modelPreferenceOwnerId(controller.state.activeProfile?.serverId)}
            favoriteSettings={controller.state.snapshot.settings.modelFavorites}
            providerOrder={controller.state.snapshot.settings.providerOrder?.keys}
            onMutateFavorite={controller.updateModelFavorites}
            value={draft.modelId.length === 0 ? undefined : {
              backendId: draft.backendId,
              providerId: draft.providerId,
              modelId: draft.modelId,
              ...(draft.effort === undefined ? {} : { effort: draft.effort }),
              fastMode: draft.fastMode
            }}
            allowDefault={execution.modelSwitchSupported}
            defaultLabel={t("scheduler.taskDefault")}
            seedDefault={pickerDefaultSelection}
            disabled={!execution.modelSelectable && !(draft.modelId.length > 0 && (execution.effortSupported || execution.fastModeSupported))}
            disabledReason={!execution.modelSelectable && !(draft.modelId.length > 0 && (execution.effortSupported || execution.fastModeSupported)) ? t("common.unavailable") : undefined}
            effortEnabled={execution.effortSupported}
            fastEnabled={execution.fastModeSupported}
            t={t}
            onOpen={() => backend === undefined ? undefined : controller.refreshProviderModels(backend.id, undefined, true).then(() => undefined, () => undefined)}
            onSelect={(selection) => {
              if (selection === undefined) {
                setDraft((current) => ({ ...current, taskModelGroupId: undefined, providerId: "", modelId: "", effort: undefined, fastMode: false }));
                return;
              }
              const model = execution.availableModels.find((candidate) =>
                candidate.providerId === selection.providerId && candidate.modelId === selection.modelId);
              if (model === undefined || !model.available) return;
              setDraft((current) => ({
                ...current,
                taskModelGroupId: undefined,
                providerId: model.providerId,
                modelId: model.modelId,
                effort: execution.effortSupported && selection.effort !== undefined && model.efforts.includes(selection.effort)
                  ? selection.effort
                  : undefined,
                fastMode: resolveModelSpeed(model, selection.fastMode, execution.fastModeSupported)
              }));
            }}
          /></div>
          <label className="field"><span>{t("scheduler.permission")}</span><SelectControl disabled={!execution.permissionSelectable} value={draft.permissionMode} onChange={(event) => setDraft((current) => ({ ...current, permissionMode: event.target.value as ScheduleDraft["permissionMode"] }))}>{!execution.permissionModes.includes(draft.permissionMode) && <option value={draft.permissionMode}>{permissionModeLabel(draft.permissionMode, t)}</option>}{execution.permissionModes.map((mode) => <option value={mode} key={mode}>{permissionModeLabel(mode, t)}</option>)}</SelectControl></label>
        </>}
        {draft.executionMode === "script" && <label className="field"><span>{t("scheduler.scriptTimeoutSeconds")}</span><input type="number" min={1} step={1} value={draft.scriptTimeoutMs === undefined ? "" : draft.scriptTimeoutMs / 1_000} onChange={(event) => setDraft((current) => ({ ...current, scriptTimeoutMs: event.target.value === "" ? undefined : Number(event.target.value) * 1_000 }))} placeholder={t("scheduler.defaultTimeout")} /></label>}
        <label className="field"><span>{t("scheduler.expiresAt")}</span><input type="datetime-local" value={draft.expireAtExpression} onChange={(event) => setDraft((current) => ({ ...current, expireAtExpression: event.target.value }))} /></label>
        <label className="field"><span>{t("scheduler.overlap")}</span><SelectControl value={draft.overlapPolicy} onChange={(event) => setDraft((current) => ({ ...current, overlapPolicy: event.target.value as ScheduleDraft["overlapPolicy"] }))}><option value="queue">{t("scheduler.queue")}</option><option value="skip">{t("scheduler.skip")}</option></SelectControl></label>
        <label className="field"><span>{t("scheduler.misfire")}</span><SelectControl value={draft.misfirePolicy} onChange={(event) => setDraft((current) => ({ ...current, misfirePolicy: event.target.value as ScheduleDraft["misfirePolicy"] }))}><option value="runOnce">{t("scheduler.runOnce")}</option><option value="skip">{t("scheduler.skip")}</option></SelectControl></label>
      </div>
      <div className="schedule-editor__toggles">
        <label><CheckboxControl checked={draft.enabled} onChange={(event) => setDraft((current) => ({ ...current, enabled: event.target.checked }))} />{t("common.enabled")}</label>
        <label><CheckboxControl checked={draft.notifyDesktop} onChange={(event) => setDraft((current) => ({ ...current, notifyDesktop: event.target.checked }))} />{t("scheduler.notifyDesktop")}</label>
        {draft.executionMode === "agent" && <label><CheckboxControl checked={draft.silentWhenIdle} onChange={(event) => setDraft((current) => ({ ...current, silentWhenIdle: event.target.checked }))} />{t("scheduler.silentWhenIdle")}</label>}
        {draft.executionMode === "script" && <label><CheckboxControl checked={draft.scriptDispatchSessions} onChange={(event) => setDraft((current) => ({ ...current, scriptDispatchSessions: event.target.checked }))} />{t("scheduler.scriptDispatchSessions")}</label>}
        {draft.executionMode === "script" && <label><CheckboxControl checked={draft.scriptReadUsage ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptReadUsage: event.target.checked }))} />{t("scheduler.scriptReadUsage")}</label>}
        {draft.executionMode === "script" && <label><CheckboxControl checked={draft.scriptReadSettings ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptReadSettings: event.target.checked }))} />{t("scheduler.scriptReadSettings")}</label>}
        {draft.executionMode === "script" && (draft.scriptReadSettings || draft.scriptReadUsage) && <label>
          <CheckboxControl checked={draft.scriptPairedProviderRead ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptPairedProviderRead: event.target.checked }))} />
          {t("scheduler.scriptPairedProviderRead")}
        </label>}
        {draft.executionMode === "script" && <label><CheckboxControl checked={draft.scriptReadGithub ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptReadGithub: event.target.checked }))} />{t("scheduler.scriptReadGithub")}</label>}
        {draft.executionMode === "script" && <label><CheckboxControl checked={draft.scriptReadJira ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptReadJira: event.target.checked }))} />{t("scheduler.scriptReadJira")}</label>}
        {draft.executionMode === "script" && <label><CheckboxControl checked={draft.scriptCommentJira ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptCommentJira: event.target.checked }))} />{t("scheduler.scriptCommentJira")}</label>}
        {draft.executionMode === "script" && draft.sessionMode === "bound" && <label><CheckboxControl checked={draft.scriptReadFeishu ?? false} onChange={(event) => setDraft((current) => ({ ...current, scriptReadFeishu: event.target.checked }))} />{t("scheduler.scriptReadFeishu")}</label>}
        {draft.executionMode === "agent" && <label><CheckboxControl disabled={!execution.planModeSupported} checked={draft.planMode} onChange={(event) => setDraft((current) => ({ ...current, planMode: event.target.checked }))} />{t("scheduler.planMode")}</label>}
      </div>
      {delivery && <div className="schedule-editor__grid">
        {(["group", "channel"] as const).map(kind => {
          const field = kind === "group" ? "groupKey" : "channelKey";
          const choices = kind === "group" ? delivery.response.groups : delivery.response.channels;
          const key = delivery[field];
          if (!choices.length && !key) return null;
          return <label className="field" key={kind}><span>{t(kind === "group" ? "scheduler.deliveryGroup" : "scheduler.deliveryChannel")}</span>
            <SelectControl value={key} disabled={saving} onChange={event => setDeliveryOptions({ ...delivery, [field]: event.target.value })}>
              <option value="">{t("scheduler.deliveryOff")}</option>
              {key && !choices.some(item => item.key === key) && <option value={key} disabled>{t("scheduler.deliveryStale")}</option>}
              {choices.map(item => <option key={item.key} value={item.key}>{t("scheduler.deliveryAs", { destination: item.destination, sender: item.sender })}</option>)}
            </SelectControl>
          </label>;
        })}
      </div>}
      {deliveryOwner && deliveryError === deliveryOwner && <p className="muted">{t("scheduler.deliveryUnavailable")}</p>}
      {allowHooks && <ScheduleHookEditor controller={controller} scheduleId={schedule?.targetId === draft.targetId && schedule.backendId === draft.backendId ? schedule.id : undefined} draft={draft} open={open} saving={saving} t={t}
        onChange={hook => setDraft(current => ({ ...current, preRunHook: hook }))} onBusyChange={setHookBusy} onValidityChange={setHookValid} />}
      {draft.executionMode === "agent" && editableExtraDirectories.length > 0 && <div className="schedule-editor__directories"><strong>{t("projects.extraDirectories")}</strong>{editableExtraDirectories.map((directory) => <label key={directory.id}><CheckboxControl checked={draft.extraDirectoryIds.includes(directory.id)} onChange={(event) => setDraft((current) => ({ ...current, extraDirectoryIds: event.target.checked ? [...new Set([...current.extraDirectoryIds, directory.id])] : current.extraDirectoryIds.filter((id) => id !== directory.id) }))} /><span>{directory.serverPath}<small>{directoryAccess.includes(directory.access) ? t(directory.access === "readWrite" ? "projects.readWrite" : "projects.readOnly") : t("projects.directoryAccessUnavailable")}</small></span></label>)}</div>}
      </fieldset>
      {saveError !== undefined && <p className="inline-error" role="alert">{saveError}</p>}
      <div className="modal__actions"><Button disabled={saving || hookBusy} onClick={onClose}>{t("common.cancel")}</Button><Button type="submit" tone="primary" disabled={!valid || saving || hookBusy || !hookValid}>{saving ? t("common.loading") : schedule === undefined ? t("scheduler.new") : t("scheduler.saveChanges")}</Button></div>
    </form>
  </Modal>;
}

function savedBoundTaskDefault(schedule: ScheduleView | undefined): schedule is ScheduleView & { readonly sessionId: string } {
  return schedule?.source === "user" && schedule.kind === "once" && schedule.sessionMode === "bound"
    && schedule.sessionId !== undefined && schedule.executionMode === "agent" && schedule.model === undefined
    && !schedule.useWorktree && schedule.preRunHook === undefined && schedule.extraDirectoryIds.length === 0;
}

export function scheduleDraft(schedule: ScheduleView | undefined, targets: readonly TargetView[], sessions: readonly SessionView[], models: readonly ModelView[], backends: readonly BackendView[] = []): ScheduleDraft {
  const availableTarget = targets.find((candidate) => !candidate.archived && (backends.length === 0 || scheduleTargetAvailable(candidate, backends)));
  const target = targets.find((candidate) => candidate.id === schedule?.targetId) ?? availableTarget;
  const session = sessions.find((candidate) => candidate.id === schedule?.sessionId) ?? sessions.find((candidate) => candidate.targetId === target?.id);
  const inheritModel = savedBoundTaskDefault(schedule) || (schedule?.taskModelGroupId !== undefined && schedule.model === undefined);
  const model = inheritModel ? undefined : schedule?.model ?? session?.model;
  const backendId = schedule?.backendId ?? target?.backendId ?? session?.backendId ?? "";
  const descriptor = models.find((candidate) => candidate.backendId === backendId && candidate.providerId === model?.providerId && candidate.modelId === model?.modelId);
  const timezone = schedule?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const onceTriggerAt = schedule?.kind === "once" ? Date.parse(schedule.expression) : undefined;
  return {
    ...(schedule === undefined ? {} : { original: schedule }),
    name: schedule?.name ?? "",
    backendId,
    targetId: schedule?.targetId ?? target?.id ?? "",
    sessionMode: schedule?.sessionMode ?? "fresh",
    sessionId: schedule?.sessionId ?? "",
    enabled: schedule?.enabled ?? true,
    kind: schedule?.kind ?? "manual",
    expression: onceTriggerAt !== undefined ? scheduleLocalDateTimeFromEpoch(onceTriggerAt, timezone)
      : schedule === undefined || schedule.kind === "manual" ? "" : schedule.expression.replace(/s$/, ""),
    onceTriggerAt: Number.isFinite(onceTriggerAt) ? onceTriggerAt : undefined,
    timezone,
    inputText: schedule?.inputText ?? "",
    executionMode: schedule?.executionMode ?? "agent",
    scriptCommand: schedule?.script?.command ?? "",
    scriptTimeoutMs: schedule?.script?.timeoutMs,
    scriptDispatchSessions: schedule?.script?.capabilities.includes("sessions.dispatch") ?? false,
    scriptReadUsage: schedule?.script?.capabilities.includes("usage.read") ?? false,
    scriptReadSettings: schedule?.script?.capabilities.includes("settings.read") ?? false,
    scriptPairedProviderRead: schedule?.script?.capabilities.includes("providers.paired.read") ?? false,
    scriptReadGithub: schedule?.script?.capabilities.includes("github.read") ?? false,
    scriptReadJira: schedule?.script?.capabilities.includes("jira.read") ?? false,
    scriptCommentJira: schedule?.script?.capabilities.includes("jira.comment") ?? false,
    scriptReadFeishu: schedule?.script?.capabilities.includes("feishu.read") ?? false,
    providerId: model?.providerId ?? "",
    modelId: model?.modelId ?? "",
    effort: inheritModel ? undefined : schedule?.model?.effort ?? session?.effort ?? (descriptor && defaultModelEffort(descriptor)),
    fastMode: inheritModel ? false : schedule?.model?.fastMode ?? session?.fastMode ?? false,
    permissionMode: schedule?.permissionMode ?? session?.permissionMode ?? "ask",
    planMode: schedule?.planMode ?? session?.planMode ?? false,
    useWorktree: schedule?.useWorktree ?? false,
    ...(schedule?.taskModelGroupId ? { taskModelGroupId: schedule.taskModelGroupId } : {}),
    ...(schedule?.worktreeSourceRef === undefined ? {} : { worktreeSourceRef: schedule.worktreeSourceRef }),
    refreshWorktreeRemote: schedule?.refreshWorktreeRemote ?? false,
    extraDirectoryIds: [...(schedule?.extraDirectoryIds ?? [])],
    silentWhenIdle: schedule?.silentWhenIdle ?? false,
    notifyDesktop: schedule?.notifyDesktop ?? true,
    expireAtExpression: schedule?.expireAt === undefined ? "" : scheduleLocalDateTimeFromEpoch(schedule.expireAt, timezone),
    ...(schedule?.preRunHook === undefined ? {} : { preRunHook: schedule.preRunHook }),
    ...(schedule?.followPullRequest === undefined ? {} : { followPullRequest: schedule.followPullRequest }),
    ...(schedule?.pluginEventSources === undefined ? {} : { pluginEventSources: schedule.pluginEventSources }),
    overlapPolicy: schedule?.overlapPolicy ?? "queue",
    misfirePolicy: schedule?.misfirePolicy ?? "runOnce"
  };
}

function validExpression(draft: ScheduleDraft, onceEpoch: number | undefined, oncePast: boolean): boolean {
  if (draft.kind === "manual") return true;
  if (draft.kind === "once") return onceEpoch !== undefined && !oncePast;
  if (draft.kind === "interval") return Number.isInteger(Number(draft.expression)) && Number(draft.expression) > 0;
  return draft.expression.trim().length > 0;
}

function defaultRecurrence(kind: ScheduleDraft["kind"], timezone: string): Pick<ScheduleDraft, "kind" | "expression" | "onceTriggerAt"> {
  if (kind === "once") {
    const onceTriggerAt = Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000;
    return { kind, expression: scheduleLocalDateTimeFromEpoch(onceTriggerAt, timezone), onceTriggerAt };
  }
  return { kind, expression: kind === "interval" ? "3600" : "", onceTriggerAt: undefined };
}

export function scheduleRuntimeLabel(status: ScheduleRuntimeStatus, runtime: SchedulerRuntimeView | undefined, t: Translator): string {
  if (status.kind === "capacity") {
    if (status.waiting.waitingForPrecheck) {
      return t("scheduler.waitingForPrecheck", { used: runtime?.prechecksInUse ?? 0, max: runtime?.maxConcurrentPrechecks ?? 0 });
    }
    return t("scheduler.waitingForCapacity", {
      used: runtime?.slotsInUse ?? 0,
      max: runtime?.maxConcurrentRuns ?? 0
    });
  }
  if (status.run.phase === "loading") return t("scheduler.phaseLoading");
  if (status.run.phase === "claiming") return t("scheduler.phaseClaiming");
  if (status.run.phase === "precheck") return t("scheduler.phasePrecheck");
  if (status.run.phase === "persisting") return t("scheduler.phasePersisting");
  if (status.run.phase === "queued") return t("scheduler.phaseQueued");
  if (status.run.phase === "cancelling") return t("scheduler.phaseCancelling");
  if (status.run.phase === "finalizing") return t("scheduler.phaseFinalizing");
  if (status.run.phase === "stalled") return t("scheduler.phaseStalled");
  if (status.run.phase === "recovering") return t("scheduler.phaseRecovering");
  return t("scheduler.phaseRunning");
}

export function scheduleKind(kind: ScheduleView["kind"], t: Translator): string {
  if (kind === "once") return t("scheduler.once");
  if (kind === "cron") return t("scheduler.cron");
  if (kind === "interval") return t("scheduler.interval");
  return t("scheduler.manual");
}

function scheduleSessionModeLabel(mode: ScheduleView["sessionMode"], t: Translator): string {
  if (mode === "persistent") return t("scheduler.sessionPersistent");
  if (mode === "bound") return t("scheduler.sessionBound");
  return t("scheduler.sessionFresh");
}

function worktreeEligibilityMessage(
  value: Exclude<WorktreeEligibilityView, "eligible">
): "worktree.ineligible.notGitRepository" | "worktree.ineligible.alreadyLinked" | "worktree.ineligible.gitNotFound" | "worktree.ineligible.unsafe" | "worktree.ineligible.unavailable" {
  if (value === "notGitRepository") return "worktree.ineligible.notGitRepository";
  if (value === "alreadyLinked") return "worktree.ineligible.alreadyLinked";
  if (value === "gitNotFound") return "worktree.ineligible.gitNotFound";
  if (value === "unsafe") return "worktree.ineligible.unsafe";
  return "worktree.ineligible.unavailable";
}

function scheduleTemplateCapabilityLabel(capability: ScheduleTemplateCapability, t: Translator): string {
  if (capability === "worktree") return t("scheduler.templateWorktree");
  if (capability === "pullRequest") return t("scheduler.templatePullRequest");
  if (capability === "web") return t("scheduler.templateWeb");
  return t("scheduler.templateCustomizable");
}

function permissionModeLabel(mode: ScheduleDraft["permissionMode"], t: Translator): string {
  if (mode === "acceptEdits") return t("permission.edits");
  if (mode === "auto") return t("permission.auto");
  if (mode === "bypassPermissions") return t("permission.full");
  return t("permission.ask");
}

function scheduleTargetAvailable(target: TargetView, backends: readonly BackendView[]): boolean {
  const backend = backends.find((candidate) => candidate.id === target.backendId);
  return backend !== undefined && backend.health !== "unavailable" && backend.capabilities.get("input.text")?.supported === true;
}

function scheduleTimeZoneOptions(current: string): readonly string[] {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [...new Set([current, local, "UTC", "Asia/Shanghai", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Tokyo"].filter(Boolean))];
}

function formatScheduleDateTime(value: number, locale: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: timezone }).format(value);
  } catch {
    return formatDateTime(value, locale);
  }
}

export function sameScheduleDeletionPreview(left: ScheduleDeletionPreview, right: ScheduleDeletionPreview): boolean {
  return left.inflightCount === right.inflightCount
    && left.generatedSessionIds.length === right.generatedSessionIds.length
    && left.generatedSessionIds.every((sessionId, index) => sessionId === right.generatedSessionIds[index])
    && left.worktreeRemoval.clean === right.worktreeRemoval.clean
    && left.worktreeRemoval.dirty === right.worktreeRemoval.dirty
    && left.worktreeRemoval.unknown === right.worktreeRemoval.unknown;
}

export function runScheduleAction(runAction: RunAction, key: string, action: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    try {
      runAction(key, async () => {
        try {
          await action();
          resolve();
        } catch (cause) {
          reject(cause);
          throw cause;
        }
      });
    } catch (cause) {
      reject(cause);
    }
  });
}
