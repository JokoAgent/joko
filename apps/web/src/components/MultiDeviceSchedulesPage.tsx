import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { CalendarClock, Check, CheckCircle2, ChevronDown, ChevronRight, CirclePlus, Copy, FolderGit2, FolderMinus, Play, RefreshCw, Search, TriangleAlert, X } from "lucide-react";

import type { AppController } from "../controller.js";
import type { SchedulerRuntimeView, ScheduleDraft, ScheduleView } from "../model.js";
import { CLIENT_LAYOUT_RESET_EVENT } from "../client-layout-reset.js";
import { remoteMachineProfileKey } from "../machine-federation.js";
import { beginScheduleDeletionReview, type ScheduleDeletionReview, type GeneratedSessionDisposition, type ScheduleDeletionPreview, type SessionRemovalPreparer } from "../schedule-deletion.js";
import { createScheduleRunNowDispatchTracker } from "../schedule-run-now-dispatch.js";
import { clampScheduleListWidth, countActiveSchedules, filterSchedules, groupSchedulesByProject, normalizeScheduleStatusFilter, scheduleDisplayStatus, scheduleRuntimeStatus, type ScheduleStatusFilter } from "./scheduler-list.js";
import {
  buildDuplicateScheduleDraft,
  compositeScheduleKey,
  filterSchedulesBySearch,
  type DeviceScheduleBucket
} from "./scheduler-multi-device.js";
import {
  readCollapsedGroups,
  readScheduleListWidth,
  readScheduleStatusFilter,
  runScheduleAction,
  sameScheduleDeletionPreview,
  ScheduleDetail,
  ScheduleEditor,
  scheduleKind,
  SchedulePageHeader,
  ScheduleRowMenu,
  scheduleRuntimeLabel,
  type ScheduleDetailHistoryApi
} from "./SchedulesPage.js";
import { ScheduleDeleteDialog } from "./ScheduleDeleteDialog.js";
import { ProjectAutomationReview, type ProjectReviewRequest } from "./ProjectAutomationReview.js";
import type { RunAction, Translator } from "./types.js";
import { Button, EmptyState, IconButton, Modal, Pill, SelectControl, StatusDot, formatRelativeTime } from "./ui.js";

const SCHEDULE_LIST_WIDTH_KEY = "joko.scheduler.listWidth";
const SCHEDULE_COLLAPSED_GROUPS_KEY = "joko.scheduler.collapsedProjects";
const SCHEDULE_STATUS_FILTER_KEY = "joko.scheduler.statusFilter";
const SCHEDULER_RUNTIME_POLL_MS = 2_000;
const NOTICE_MS = 2_500;

interface MultiDeviceNotice {
  readonly id: number;
  readonly message: string;
  readonly tone: "success" | "warning";
}

interface EditorModalState {
  readonly mode: "new" | "edit";
  readonly targetProfileId: string;
  readonly schedule?: ScheduleView;
  readonly duplicateSource?: { readonly sourceProfileId: string; readonly schedule: ScheduleView };
  readonly initialDraft?: ScheduleDraft;
}

interface DeleteModalState {
  readonly bucket: DeviceScheduleBucket;
  readonly schedule: ScheduleView;
}

export function MultiDeviceSchedulesPage({ controller, buckets, locale, t, runAction, onOpenNavigation, prepareSessionRemoval, machineSelector }: {
  readonly controller: AppController;
  readonly buckets: readonly DeviceScheduleBucket[];
  readonly locale: string;
  readonly t: Translator;
  readonly runAction: RunAction;
  readonly onOpenNavigation: () => void;
  readonly prepareSessionRemoval: SessionRemovalPreparer;
  readonly machineSelector?: ReactNode;
}): JSX.Element {
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>(() => readScheduleStatusFilter());
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [collapsedDevices, setCollapsedDevices] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => readCollapsedGroups());
  const [listWidth, setListWidth] = useState(() => readScheduleListWidth());
  const [resizeOrigin, setResizeOrigin] = useState<{ readonly clientX: number; readonly width: number }>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [runtimeByProfile, setRuntimeByProfile] = useState<Readonly<Record<string, SchedulerRuntimeView>>>({});
  const [pendingRunNowKeys, setPendingRunNowKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [runNowTracker] = useState(() => createScheduleRunNowDispatchTracker(setPendingRunNowKeys));
  const [editorState, setEditorState] = useState<EditorModalState>();
  const [deleteState, setDeleteState] = useState<DeleteModalState & { readonly review: ScheduleDeletionReview }>();
  const [deleteDisposition, setDeleteDisposition] = useState<GeneratedSessionDisposition>("keep");
  const [deletePreview, setDeletePreview] = useState<ScheduleDeletionPreview>();
  const [deletePreviewError, setDeletePreviewError] = useState<string>();
  const [deleteOperationError, setDeleteOperationError] = useState<string>();
  const [deletePending, setDeletePending] = useState(false);
  const deletePreviewSeqRef = useRef(0);
  const [removeProjectState, setRemoveProjectState] = useState<DeleteModalState>();
  const [notice, setNotice] = useState<MultiDeviceNotice>();
  const noticeSeqRef = useRef(0);

  const showNotice = useCallback((message: string, tone: MultiDeviceNotice["tone"] = "success"): void => {
    setNotice({ id: ++noticeSeqRef.current, message, tone });
  }, []);

  const onlineBuckets = useMemo(() => buckets.filter((bucket) => bucket.status === "online"), [buckets]);
  const bucketByProfileId = useMemo(() => new Map(buckets.map((bucket) => [bucket.profile.id, bucket] as const)), [buckets]);
  const totalScheduleCount = useMemo(() => buckets.reduce((sum, bucket) => sum + bucket.schedules.length, 0), [buckets]);
  const totalActiveCount = useMemo(() => buckets.reduce((sum, bucket) => sum + countActiveSchedules(bucket.schedules), 0), [buckets]);
  const hasUnread = useMemo(() => onlineBuckets.some((bucket) => bucket.schedules.some((schedule) => schedule.unreadRunCount > 0)), [onlineBuckets]);

  const deviceSections = useMemo(() => buckets.map((bucket) => {
    const filteredByStatus = filterSchedules(bucket.schedules, statusFilter);
    const visible = filterSchedulesBySearch(filteredByStatus, searchQuery, bucket.targets);
    const groups = groupSchedulesByProject(visible, bucket.targets, t("scheduler.otherProject"));
    return { bucket, visible, groups };
  }), [buckets, searchQuery, statusFilter, t]);

  const allVisibleEntries = useMemo(() => deviceSections.flatMap((section) =>
    section.groups.flatMap((group) => group.schedules.map((schedule) => ({
      key: compositeScheduleKey(section.bucket.profile.id, section.bucket.profile.serverId, schedule.id),
      bucket: section.bucket,
      schedule
    })))
  ), [deviceSections]);

  const orderedNavigableEntries = useMemo(() => deviceSections.flatMap((section) => {
    if (collapsedDevices.has(section.bucket.profile.id)) return [];
    return section.groups.flatMap((group) => {
      const groupKey = `${section.bucket.profile.id}\u0000${group.key}`;
      if (collapsedGroups.has(groupKey)) return [];
      return group.schedules.map((schedule) => ({
        key: compositeScheduleKey(section.bucket.profile.id, section.bucket.profile.serverId, schedule.id),
        bucket: section.bucket,
        schedule
      }));
    });
  }), [collapsedDevices, collapsedGroups, deviceSections]);

  useEffect(() => {
    setSelectedKey((current) => {
      if (current !== undefined && allVisibleEntries.some((entry) => entry.key === current)) return current;
      return allVisibleEntries[0]?.key;
    });
  }, [allVisibleEntries]);

  const selectedEntry = allVisibleEntries.find((entry) => entry.key === selectedKey);

  useEffect(() => {
    try { window.localStorage.setItem(SCHEDULE_LIST_WIDTH_KEY, String(listWidth)); } catch { /* ignore */ }
  }, [listWidth]);
  useEffect(() => {
    const resetLayout = (): void => {
      setListWidth(300);
      setCollapsedDevices(new Set());
      setCollapsedGroups(new Set());
    };
    window.addEventListener(CLIENT_LAYOUT_RESET_EVENT, resetLayout);
    return () => window.removeEventListener(CLIENT_LAYOUT_RESET_EVENT, resetLayout);
  }, []);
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
    if (notice === undefined) return;
    const timer = window.setTimeout(() => setNotice((current) => current?.id === notice.id ? undefined : current), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Poll scheduler runtime for online buckets (active + live remote gateways).
  const onlineKeys = onlineBuckets.map((bucket) => `${bucket.profile.id}:${bucket.profile.serverId}`).join("|");
  const onlineBucketsRef = useRef(onlineBuckets);
  onlineBucketsRef.current = onlineBuckets;
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useLayoutEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let abort: AbortController | undefined;
    const poll = (): void => {
      abort = new AbortController();
      const signal = abort.signal;
      const targets = onlineBucketsRef.current;
      void Promise.all(targets.map(async (bucket) => {
        try {
          const snapshot = bucket.isActive
            ? await controllerRef.current.getSchedulerRuntime(signal)
            : controllerRef.current.multiDeviceSchedules
              ? await controllerRef.current.multiDeviceSchedules.getSchedulerRuntime(bucket.profile.id, signal)
              : undefined;
          return snapshot === undefined ? undefined : [bucket.profile.id, snapshot] as const;
        } catch {
          return undefined;
        }
      })).then((entries) => {
        if (disposed) return;
        const activeIds = new Set(targets.map((bucket) => bucket.profile.id));
        setRuntimeByProfile((current) => {
          const next: Record<string, SchedulerRuntimeView> = {};
          for (const [id, value] of Object.entries(current)) {
            if (activeIds.has(id)) next[id] = value;
          }
          for (const entry of entries) {
            if (entry !== undefined) next[entry[0]] = entry[1];
          }
          return next;
        });
      }).finally(() => {
        if (!disposed) timer = window.setTimeout(poll, SCHEDULER_RUNTIME_POLL_MS);
      });
    };
    poll();
    return () => {
      disposed = true;
      abort?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      runNowTracker.retire();
    };
  }, [onlineKeys, runNowTracker]);

  useEffect(() => {
    if (totalScheduleCount === 0 || editorState !== undefined || deleteState !== undefined || removeProjectState !== undefined) return;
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
        if (orderedNavigableEntries.length === 0) return;
        event.preventDefault();
        const currentIndex = orderedNavigableEntries.findIndex((entry) => entry.key === selectedKey);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex = currentIndex < 0
          ? (delta > 0 ? 0 : orderedNavigableEntries.length - 1)
          : Math.min(orderedNavigableEntries.length - 1, Math.max(0, currentIndex + delta));
        const next = orderedNavigableEntries[nextIndex];
        if (next !== undefined) setSelectedKey(next.key);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteState, editorState, orderedNavigableEntries, removeProjectState, searchQuery, selectedKey, totalScheduleCount]);

  const toggleDevice = (profileId: string): void => {
    setCollapsedDevices((current) => {
      const next = new Set(current);
      if (next.has(profileId)) next.delete(profileId); else next.add(profileId);
      return next;
    });
  };
  const toggleGroup = (groupKey: string): void => {
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey); else next.add(groupKey);
      try { window.localStorage.setItem(SCHEDULE_COLLAPSED_GROUPS_KEY, JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };

  const refreshProfile = useCallback(async (profileId: string): Promise<void> => {
    const bucket = bucketByProfileId.get(profileId);
    if (bucket?.isActive) {
      await controller.refresh();
      return;
    }
    if (controller.multiDeviceSchedules !== undefined) {
      await controller.multiDeviceSchedules.refreshProfile(profileId);
      return;
    }
    await controller.refreshMachines();
  }, [bucketByProfileId, controller]);

  const runScheduleOnce = useCallback((bucket: DeviceScheduleBucket, scheduleId: string): void => {
    if (bucket.status !== "online") return;
    const key = compositeScheduleKey(bucket.profile.id, bucket.profile.serverId, scheduleId);
    const attempt = runNowTracker.begin(key, runtimeByProfile[bucket.profile.id]);
    if (attempt === undefined) return;
    runAction(`schedule-run:${key}`, () => runNowTracker.attach(attempt, (operationId) => (
      bucket.isActive
        ? controller.runSchedule(scheduleId, operationId)
        : controller.multiDeviceSchedules!.runSchedule(bucket.profile.id, scheduleId, operationId)
    )));
  }, [controller, runAction, runNowTracker, runtimeByProfile]);

  const toggleScheduleEnabled = useCallback((bucket: DeviceScheduleBucket, schedule: ScheduleView): void => {
    if (bucket.status !== "online") return;
    runAction(`schedule-toggle:${bucket.profile.id}:${schedule.id}`, async () => {
      if (bucket.isActive) await controller.setScheduleEnabled(schedule.id, !schedule.enabled);
      else await controller.multiDeviceSchedules!.setScheduleEnabled(bucket.profile.id, schedule.id, !schedule.enabled);
      await refreshProfile(bucket.profile.id);
    });
  }, [controller, refreshProfile, runAction]);

  const openNewSchedule = useCallback((): void => {
    const targetBucket = selectedEntry?.bucket.status === "online" ? selectedEntry.bucket : onlineBuckets[0];
    if (targetBucket === undefined) {
      showNotice(t("scheduler.remoteTargetUnavailable"), "warning");
      return;
    }
    setEditorState({ mode: "new", targetProfileId: targetBucket.profile.id });
  }, [onlineBuckets, selectedEntry, showNotice, t]);

  const openEditSchedule = useCallback((bucket: DeviceScheduleBucket, schedule: ScheduleView): void => {
    if (bucket.status !== "online") return;
    setEditorState({ mode: "edit", targetProfileId: bucket.profile.id, schedule });
  }, []);

  const openDuplicateSchedule = useCallback((sourceBucket: DeviceScheduleBucket, source: ScheduleView): void => {
    const targetBucket = sourceBucket.status === "online" ? sourceBucket : onlineBuckets[0];
    if (targetBucket === undefined) {
      showNotice(t("scheduler.remoteTargetUnavailable"), "warning");
      return;
    }
    const sameDevice = targetBucket.profile.id === sourceBucket.profile.id && targetBucket.profile.serverId === sourceBucket.profile.serverId;
    setEditorState({
      mode: "new",
      targetProfileId: targetBucket.profile.id,
      duplicateSource: { sourceProfileId: sourceBucket.profile.id, schedule: source },
      initialDraft: buildDuplicateScheduleDraft({
        source,
        targetTargets: targetBucket.targets,
        targetSessions: targetBucket.sessions,
        targetModels: targetBucket.models,
        targetBackends: targetBucket.backends,
        sameDevice,
        copyName: t("scheduler.duplicateName", { name: source.name })
      })
    });
  }, [onlineBuckets, showNotice, t]);

  const changeEditorTargetDevice = useCallback((profileId: string): void => {
    const targetBucket = onlineBuckets.find((candidate) => candidate.profile.id === profileId);
    if (targetBucket === undefined) return;
    setEditorState((current) => {
      if (current === undefined || current.mode !== "new") return current;
      if (current.duplicateSource !== undefined) {
        const sameDevice = current.duplicateSource.sourceProfileId === targetBucket.profile.id;
        return {
          ...current,
          targetProfileId: targetBucket.profile.id,
          initialDraft: buildDuplicateScheduleDraft({
            source: current.duplicateSource.schedule,
            targetTargets: targetBucket.targets,
            targetSessions: targetBucket.sessions,
            targetModels: targetBucket.models,
            targetBackends: targetBucket.backends,
            sameDevice,
            copyName: t("scheduler.duplicateName", { name: current.duplicateSource.schedule.name })
          })
        };
      }
      return { ...current, targetProfileId: targetBucket.profile.id, initialDraft: undefined };
    });
  }, [onlineBuckets, t]);

  useLayoutEffect(() => () => { deletePreviewSeqRef.current += 1; }, []);
  const loadDeletePreview = useCallback((review: ScheduleDeletionReview): void => {
    const requestId = ++deletePreviewSeqRef.current;
    setDeletePreview(undefined);
    setDeletePreviewError(undefined);
    void review.preview().then((preview) => {
      if (deletePreviewSeqRef.current === requestId) setDeletePreview(preview);
    }).catch((error: unknown) => {
      if (deletePreviewSeqRef.current === requestId) {
        setDeletePreviewError(error instanceof Error ? error.message : t("scheduler.deletePreviewFailed"));
      }
    });
  }, [t]);

  const requestDeletion = useCallback((bucket: DeviceScheduleBucket, schedule: ScheduleView): void => {
    if (bucket.status !== "online") return;
    const { state } = controller;
    let review: ScheduleDeletionReview;
    if (bucket.isActive) {
      const current = () => {
        const live = controllerRef.current.state;
        return live.connectionState === "connected" && live.connectionGeneration === state.connectionGeneration
          && live.activeProfile && remoteMachineProfileKey(live.activeProfile) === remoteMachineProfileKey(bucket.profile)
          && live.activeProfile.deviceId === bucket.profile.deviceId ? live.snapshot : undefined;
      };
      review = beginScheduleDeletionReview(schedule, controller, current, prepareSessionRemoval);
    } else {
      const source = state.remoteMachineSnapshots?.[bucket.profile.id];
      if (!source || !controller.multiDeviceSchedules || remoteMachineProfileKey(source.profile) !== remoteMachineProfileKey(bucket.profile)
        || source.profile.deviceId !== bucket.profile.deviceId) {
        showNotice(t("scheduler.deletePreviewFailed"), "warning");
        return;
      }
      try {
        review = controller.multiDeviceSchedules.beginRemoteDeletion(source, schedule);
      } catch (error) {
        showNotice(error instanceof Error ? error.message : t("scheduler.deletePreviewFailed"), "warning");
        return;
      }
    }
    setDeleteDisposition("keep");
    setDeleteOperationError(undefined);
    setDeleteState({ bucket, schedule, review });
    loadDeletePreview(review);
  }, [controller, loadDeletePreview, prepareSessionRemoval, showNotice, t]);

  const confirmDeletion = useCallback(async (): Promise<void> => {
    if (deleteState === undefined || deletePending || deletePreview === undefined) return;
    const { bucket, review } = deleteState;
    const requestId = ++deletePreviewSeqRef.current;
    setDeletePending(true);
    setDeleteOperationError(undefined);
    try {
      const refreshed = await review.preview();
      if (requestId !== deletePreviewSeqRef.current) return;
      if (deleteDisposition !== "keep" && !sameScheduleDeletionPreview(deletePreview, refreshed)) {
        setDeletePreview(refreshed);
        return;
      }
      const result = await review.remove(deleteDisposition);
      if (requestId !== deletePreviewSeqRef.current) return;
      deletePreviewSeqRef.current += 1;
      setDeleteState(undefined);
      await refreshProfile(bucket.profile.id);
      if (result.failures.length > 0) {
        showNotice(t(
          deleteDisposition === "archive" ? "scheduler.deletePartialArchive" : "scheduler.deletePartialDelete",
          { failed: result.failures.length, total: result.generatedSessionIds.length }
        ), "warning");
      } else {
        showNotice(t("scheduler.deleteSucceeded"));
      }
    } catch (error) {
      setDeleteOperationError(error instanceof Error ? error.message : t("error.unexpected"));
    } finally {
      setDeletePending(false);
    }
  }, [deleteDisposition, deletePending, deletePreview, deleteState, refreshProfile, showNotice, t]);

  const markAllDevicesRead = useCallback((): void => {
    runAction("schedule-history-mark-all-devices-read", async () => {
      let totalCount = 0;
      let failures = 0;
      for (const bucket of onlineBuckets) {
        const hasDeviceUnread = bucket.schedules.some((schedule) => schedule.unreadRunCount > 0)
          || bucket.sessions.some((session) => session.automationOrigin !== undefined && session.attention?.unread === true);
        if (!hasDeviceUnread) continue;
        for (const session of bucket.sessions) {
          const attention = session.automationOrigin === undefined || session.attention?.unread !== true ? undefined : session.attention;
          if (attention === undefined) continue;
          try {
            if (bucket.isActive) {
              if (attention.kind === "error") await controller.acknowledgeSessionError(session.id, attention.attentionCursor);
              else await controller.acknowledgeSessionAttention(session.id, attention.attentionCursor);
            } else {
              if (attention.kind === "error") await controller.multiDeviceSchedules!.acknowledgeSessionError(bucket.profile.id, session.id, attention.attentionCursor);
              else await controller.multiDeviceSchedules!.acknowledgeSessionAttention(bucket.profile.id, session.id, attention.attentionCursor);
            }
          } catch {
            failures += 1;
          }
        }
        try {
          const marked = bucket.isActive
            ? await controller.markAllScheduleRunsRead()
            : await controller.multiDeviceSchedules!.markAllScheduleRunsRead(bucket.profile.id);
          totalCount += marked;
          await refreshProfile(bucket.profile.id);
        } catch {
          failures += 1;
        }
      }
      showNotice(
        failures === 0
          ? t("scheduler.markedRunsRead", { count: totalCount })
          : t("scheduler.markAllDevicesReadPartial", { count: totalCount, failed: failures }),
        failures === 0 ? "success" : "warning"
      );
    });
  }, [controller, onlineBuckets, refreshProfile, runAction, showNotice, t]);

  const runDeviceProjectAction = useCallback((bucket: DeviceScheduleBucket, key: string, action: () => Promise<void>, successMessage: string): void => {
    if (bucket.status !== "online") return;
    setNotice(undefined);
    runAction(key, async () => {
      await action();
      await refreshProfile(bucket.profile.id);
      showNotice(successMessage);
    });
  }, [refreshProfile, runAction, showNotice]);

  const promoteSchedule = useCallback((bucket: DeviceScheduleBucket, schedule: ScheduleView): void => {
    const target = bucket.targets.find((candidate) => candidate.id === schedule.targetId);
    const workspace = bucket.workspaces.find((candidate) => candidate.id === target?.workspaceId);
    if (target === undefined || target.remoteWorkspace !== undefined || workspace?.kind !== "userProject") {
      showNotice(t("scheduler.projectPromoteUnavailable"), "warning");
      return;
    }
    runDeviceProjectAction(
      bucket,
      `schedule-promote:${bucket.profile.id}:${schedule.id}`,
      () => bucket.isActive
        ? controller.promoteScheduleToProject(schedule.id)
        : controller.multiDeviceSchedules!.promoteScheduleToProject(bucket.profile.id, schedule.id),
      t("scheduler.projectPromoted")
    );
  }, [controller, runDeviceProjectAction, showNotice, t]);

  const cloneProjectSchedule = useCallback((bucket: DeviceScheduleBucket, schedule: ScheduleView): void => {
    const copyName = t("scheduler.projectCloneName", { name: schedule.name });
    runDeviceProjectAction(
      bucket,
      `schedule-clone-personal:${bucket.profile.id}:${schedule.id}`,
      () => bucket.isActive
        ? controller.cloneProjectScheduleToUser(schedule.id, copyName)
        : controller.multiDeviceSchedules!.cloneProjectScheduleToUser(bucket.profile.id, schedule.id, copyName),
      t("scheduler.projectCloned")
    );
  }, [controller, runDeviceProjectAction, t]);

  const [reviewRequest, setReviewRequest] = useState<ProjectReviewRequest>();

  const confirmRemoveProject = useCallback((keepPersonalCopy: boolean): void => {
    if (removeProjectState === undefined) return;
    const { bucket, schedule } = removeProjectState;
    setRemoveProjectState(undefined);
    runDeviceProjectAction(
      bucket,
      `schedule-project-remove:${bucket.profile.id}:${schedule.id}:${keepPersonalCopy ? "personal" : "project"}`,
      () => bucket.isActive
        ? controller.removeProjectSchedule(schedule.id, keepPersonalCopy)
        : controller.multiDeviceSchedules!.removeProjectSchedule(bucket.profile.id, schedule.id, keepPersonalCopy),
      t(keepPersonalCopy ? "scheduler.projectDemoted" : "scheduler.projectRemoved")
    );
  }, [controller, removeProjectState, runDeviceProjectAction, t]);

  const selectedHistoryApi = useMemo<ScheduleDetailHistoryApi | undefined>(() => {
    if (selectedEntry === undefined) return undefined;
    const { bucket } = selectedEntry;
    const ownerKey = `${bucket.profile.id}\u0000${bucket.profile.serverId}\u0000${bucket.status}`;
    if (bucket.isActive) {
      return {
        ownerKey,
        listScheduleRunHistory: controller.listScheduleRunHistory,
        markScheduleRunRead: controller.markScheduleRunRead,
        markScheduleRunsRead: controller.markScheduleRunsRead,
        restartScheduleRun: controller.restartScheduleRun,
        deleteScheduleRun: controller.deleteScheduleRun,
        refresh: controller.refresh,
        openSession: (sessionId) => controller.navigate({ kind: "session", sessionId })
      };
    }
    const api = controller.multiDeviceSchedules;
    return {
      ownerKey,
      listScheduleRunHistory: (scheduleId, pageToken, pageSize) => api!.listScheduleRunHistory(bucket.profile.id, scheduleId, pageToken, pageSize),
      markScheduleRunRead: (scheduleId, triggerId, intent) => api!.markScheduleRunRead(bucket.profile.id, scheduleId, triggerId, intent),
      markScheduleRunsRead: (scheduleId) => api!.markScheduleRunsRead(bucket.profile.id, scheduleId),
      restartScheduleRun: (scheduleId, triggerId) => api!.restartScheduleRun(bucket.profile.id, scheduleId, triggerId),
      deleteScheduleRun: (scheduleId, triggerId) => api!.deleteScheduleRun(bucket.profile.id, scheduleId, triggerId),
      refresh: () => refreshProfile(bucket.profile.id),
      openSession: (sessionId) => {
        runAction(`open-remote-session:${bucket.profile.id}:${sessionId}`, () => controller.openMachineSession(bucket.profile.id, sessionId, { serverId: bucket.profile.serverId }));
      }
    };
  }, [controller, refreshProfile, runAction, selectedEntry]);

  const editorBucket = editorState === undefined ? undefined : onlineBuckets.find((bucket) => bucket.profile.id === editorState.targetProfileId);
  const editorWorktreeApi = useMemo(() => {
    if (editorBucket === undefined || editorBucket.isActive || controller.multiDeviceSchedules === undefined) return undefined;
    const api = controller.multiDeviceSchedules;
    return {
      probeTargetWorktree: (targetId: string, signal?: AbortSignal) => api.probeTargetWorktree(editorBucket.profile.id, targetId, signal),
      listTargetWorktreeSources: (targetId: string, signal?: AbortSignal) => api.listTargetWorktreeSources(editorBucket.profile.id, targetId, signal)
    };
  }, [controller.multiDeviceSchedules, editorBucket]);

  return (
    <main className="route-page scheduler-page">
      {notice !== undefined && <div className={`schedule-project-notice is-${notice.tone}`} role="status" aria-live="polite">
        {notice.tone === "success" ? <CheckCircle2 aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
        <span>{notice.message}</span>
      </div>}
      <SchedulePageHeader t={t} navigationOpen={controller.state.preferences.navigationOpen} onOpenNavigation={onOpenNavigation}>
        {machineSelector}
        <ProjectAutomationReview request={reviewRequest} t={t} onSuccess={showNotice} devices={onlineBuckets.map(bucket => ({
          profileId: bucket.profile.id, serverId: bucket.profile.serverId, name: bucket.profile.name,
          targets: bucket.targets, workspaces: bucket.workspaces,
          pending: signal => bucket.isActive ? controller.listPendingProjectAutomations(signal)
            : controller.multiDeviceSchedules!.listPendingProjectAutomations(bucket.profile.id, signal),
          read: (id, signal) => bucket.isActive ? controller.reviewProjectAutomations(id, signal)
            : controller.multiDeviceSchedules!.reviewProjectAutomations(bucket.profile.id, id, signal),
          decide: (id, decision) => bucket.isActive ? controller.reconcileProjectAutomations(id, decision)
            : controller.multiDeviceSchedules!.reconcileProjectAutomations(bucket.profile.id, id, decision),
          refresh: () => refreshProfile(bucket.profile.id)
        }))} />
        <Pill tone={totalActiveCount > 0 ? "success" : "neutral"}>{t("scheduler.activeCount", { count: totalActiveCount })}</Pill>
        {hasUnread && <Button onClick={markAllDevicesRead}><Check aria-hidden="true" />{t("scheduler.markAllRunsRead")}</Button>}
        {onlineBuckets.length > 0 && <Button tone="primary" onClick={openNewSchedule}><CirclePlus aria-hidden="true" />{t("scheduler.new")}</Button>}
      </SchedulePageHeader>
      {totalScheduleCount === 0 && buckets.every((bucket) => bucket.status === "online") ? (
        <div className="schedule-detail schedule-detail--empty schedule-onboarding-empty">
          <EmptyState icon={<CalendarClock />} title={t("scheduler.empty")} body={t("scheduler.emptyBody")} action={onlineBuckets.length > 0 ? <Button tone="primary" onClick={openNewSchedule}><CirclePlus aria-hidden="true" />{t("scheduler.new")}</Button> : undefined} />
        </div>
      ) : (
        <div className="schedule-workbench">
          <aside className="schedule-master" style={{ width: listWidth }} aria-label={t("scheduler.taskList")}>
            <div className="schedule-master__toolbar">
              <label className="sr-only" htmlFor="schedule-status-filter">{t("scheduler.statusFilter")}</label>
              <SelectControl id="schedule-status-filter" value={statusFilter} onChange={(event) => {
                const next = normalizeScheduleStatusFilter(event.target.value);
                setStatusFilter(next);
                try { window.localStorage.setItem(SCHEDULE_STATUS_FILTER_KEY, next); } catch { /* ignore */ }
              }}>
                <option value="active">{t("scheduler.filterActive")}</option>
                <option value="paused">{t("scheduler.filterPaused")}</option>
                <option value="all">{t("scheduler.filterAll")}</option>
              </SelectControl>
              <span aria-label={t("scheduler.visibleCount", { count: allVisibleEntries.length })}>{allVisibleEntries.length}</span>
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
              {allVisibleEntries.length === 0 && totalScheduleCount > 0 && <p className="schedule-master__empty">{t("scheduler.filterEmpty")}</p>}
              {deviceSections.map(({ bucket, visible, groups }) => {
                const deviceCollapsed = collapsedDevices.has(bucket.profile.id);
                const runtime = runtimeByProfile[bucket.profile.id];
                const isOffline = bucket.status !== "online";
                return <section className="schedule-device-section" key={bucket.profile.id} data-device-id={bucket.profile.id}>
                  <div className="schedule-device-section__header">
                    <button type="button" className="schedule-device-section__toggle" aria-expanded={!deviceCollapsed} onClick={() => toggleDevice(bucket.profile.id)}>
                      {deviceCollapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                      <StatusDot state={bucket.status === "online" ? "completed" : bucket.status === "checking" ? "running" : "paused"} label={t(bucket.status === "online" ? "scheduler.deviceOnline" : bucket.status === "checking" ? "scheduler.deviceChecking" : "scheduler.deviceOffline")} />
                      <span>{bucket.profile.name}</span>
                      <small>{visible.length}</small>
                    </button>
                    <span className={`schedule-device-section__badge ${bucket.status === "online" ? "is-online" : "is-offline"}`}>
                      {t(bucket.status === "online" ? "scheduler.deviceOnline" : bucket.status === "checking" ? "scheduler.deviceChecking" : "scheduler.deviceOffline")}
                    </span>
                    {isOffline && <IconButton label={`${t("scheduler.deviceRetry")} · ${bucket.profile.name}`} onClick={() => runAction(`schedule-retry-device:${bucket.profile.id}`, () => refreshProfile(bucket.profile.id))}><RefreshCw aria-hidden="true" /></IconButton>}
                  </div>
                  {!deviceCollapsed && groups.map((group) => {
                    const groupKey = `${bucket.profile.id}\u0000${group.key}`;
                    const collapsed = collapsedGroups.has(groupKey);
                    const projectTargetIds = [...new Set(group.schedules.filter((schedule) => schedule.source === "project").map((schedule) => schedule.targetId))];
                    return <section className="schedule-group" key={groupKey}>
                      <div className="schedule-group__header">
                        <button type="button" className="schedule-group__toggle" aria-expanded={!collapsed} onClick={() => toggleGroup(groupKey)}>
                          {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                          <span>{group.name}</span><small>{group.schedules.length}</small>
                        </button>
                        {!isOffline && !collapsed && projectTargetIds.length > 0 && <IconButton
                          label={`${t("scheduler.projectReconcile")} · ${group.name}`}
                          onClick={() => setReviewRequest({ profileId: bucket.profile.id, targetIds: projectTargetIds })}
                        ><RefreshCw aria-hidden="true" /></IconButton>}
                      </div>
                      {!collapsed && <div className="schedule-group__rows">
                        {group.schedules.map((schedule) => {
                          const rowKey = compositeScheduleKey(bucket.profile.id, bucket.profile.serverId, schedule.id);
                          const selected = rowKey === selectedKey;
                          const status = scheduleDisplayStatus(schedule);
                          const runPending = pendingRunNowKeys.has(rowKey);
                          const boundTaskUnavailable = schedule.sessionMode === "bound" && !bucket.sessions.some((session) => session.id === schedule.sessionId);
                          const runtimeStatus = scheduleRuntimeStatus(runtime, schedule.id);
                          return <div id={`schedule-row-${bucket.profile.id}-${schedule.id}`} role="listitem" className={`schedule-master__row${selected ? " is-selected" : ""}${status === "paused" ? " is-paused" : ""}`} key={rowKey}>
                            <button type="button" className="schedule-master__row-main" aria-current={selected ? "true" : undefined} onClick={() => setSelectedKey(rowKey)} onDoubleClick={() => openEditSchedule(bucket, schedule)}>
                              <StatusDot state={runtimeStatus === undefined ? status === "paused" ? "paused" : schedule.lastRun?.state ?? "idle" : "running"} label={runtimeStatus === undefined ? status === "expired" ? t("scheduler.expired") : status === "active" ? t("common.enabled") : t("scheduler.filterPaused") : scheduleRuntimeLabel(runtimeStatus, runtime, t)} />
                              <span><span className="schedule-master__row-title"><strong>{schedule.name}</strong>{schedule.unreadRunCount > 0 && <span className="schedule-run-unread-count" aria-label={t("scheduler.unreadRunCount", { count: schedule.unreadRunCount })}>{schedule.unreadRunCount}</span>}{schedule.source === "project" && <span className="schedule-source-chip" title={t("scheduler.projectSourceTooltip", { path: schedule.projectConfigPath ?? ".joko/automations/schedules.json" })}><FolderGit2 aria-hidden="true" />{t("scheduler.projectSource")}</span>}</span><small>{runtimeStatus !== undefined ? scheduleRuntimeLabel(runtimeStatus, runtime, t) : runPending ? t("scheduler.runtimeLoading") : status === "expired" ? t("scheduler.once") : schedule.followPullRequest !== undefined ? t("scheduler.followPullRequest") : schedule.nextRunAt === undefined ? scheduleKind(schedule.kind, t) : t("scheduler.nextRunRelative", { time: formatRelativeTime(schedule.nextRunAt, locale) })}</small></span>
                            </button>
                            {!isOffline && <div className="schedule-master__row-actions">
                              <IconButton disabled={runPending || boundTaskUnavailable} disabledReason={boundTaskUnavailable ? t("scheduler.runTaskUnavailable") : undefined} label={`${t("scheduler.runNow")} · ${schedule.name}`} onClick={() => runScheduleOnce(bucket, schedule.id)}><Play aria-hidden="true" /></IconButton>
                              <ScheduleRowMenu
                                schedule={schedule}
                                expired={status === "expired"}
                                t={t}
                                onEdit={() => openEditSchedule(bucket, schedule)}
                                onToggle={() => toggleScheduleEnabled(bucket, schedule)}
                                onPromote={() => promoteSchedule(bucket, schedule)}
                                onClone={() => cloneProjectSchedule(bucket, schedule)}
                                onRemoveProject={() => setRemoveProjectState({ bucket, schedule })}
                                onDelete={() => requestDeletion(bucket, schedule)}
                              />
                            </div>}
                          </div>;
                        })}
                      </div>}
                    </section>;
                  })}
                </section>;
              })}
            </div>
            <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t("scheduler.resizeList")} className="schedule-master__resize" onPointerDown={(event) => { event.preventDefault(); setResizeOrigin({ clientX: event.clientX, width: listWidth }); }} onDoubleClick={() => setListWidth(300)} onKeyDown={(event) => {
              if (event.key === "ArrowLeft") { event.preventDefault(); setListWidth((current) => clampScheduleListWidth(current - 16)); }
              if (event.key === "ArrowRight") { event.preventDefault(); setListWidth((current) => clampScheduleListWidth(current + 16)); }
              if (event.key === "Home") { event.preventDefault(); setListWidth(300); }
            }} />
          </aside>
          {selectedEntry === undefined ? (
            <div className="schedule-detail schedule-detail--empty">
              <EmptyState icon={<CalendarClock />} title={t("scheduler.selectTask")} body={t("scheduler.selectTaskBody")} />
            </div>
          ) : (
            <ScheduleDetail
              controller={controller}
              schedule={selectedEntry.schedule}
              sessions={selectedEntry.bucket.sessions}
              session={selectedEntry.bucket.sessions.find((candidate) => candidate.id === selectedEntry.schedule.sessionId)}
              target={selectedEntry.bucket.targets.find((candidate) => candidate.id === selectedEntry.schedule.targetId)}
              runtime={runtimeByProfile[selectedEntry.bucket.profile.id]}
              runtimeStatus={scheduleRuntimeStatus(runtimeByProfile[selectedEntry.bucket.profile.id], selectedEntry.schedule.id)}
              locale={locale}
              t={t}
              runPending={pendingRunNowKeys.has(selectedEntry.key)}
              deviceName={selectedEntry.bucket.profile.name}
              readOnlyOffline={selectedEntry.bucket.status !== "online" ? {
                cachedAt: selectedEntry.bucket.cachedAt,
                onRetry: () => runAction(`schedule-retry-device:${selectedEntry.bucket.profile.id}`, () => refreshProfile(selectedEntry.bucket.profile.id))
              } : undefined}
              historyApi={selectedHistoryApi}
              onRun={() => runScheduleOnce(selectedEntry.bucket, selectedEntry.schedule.id)}
              onToggle={() => toggleScheduleEnabled(selectedEntry.bucket, selectedEntry.schedule)}
              onEdit={() => openEditSchedule(selectedEntry.bucket, selectedEntry.schedule)}
              onDuplicate={onlineBuckets.length > 0 ? () => openDuplicateSchedule(selectedEntry.bucket, selectedEntry.schedule) : undefined}
              onDelete={() => requestDeletion(selectedEntry.bucket, selectedEntry.schedule)}
            />
          )}
        </div>
      )}
      {editorState !== undefined && editorBucket !== undefined && <ScheduleEditor
        key={`${editorBucket.profile.id}:${editorBucket.profile.serverId}:${editorState.mode}:${editorState.schedule?.id ?? "new"}`}
        controller={controller}
        open
        schedule={editorState.mode === "edit" ? editorState.schedule : undefined}
        initialDraft={editorState.mode === "new" ? editorState.initialDraft : undefined}
        targets={editorBucket.targets}
        sessions={editorBucket.sessions}
        models={editorBucket.models}
        backends={editorBucket.backends}
        extraDirectories={editorBucket.extraDirectories}
        workspaces={editorBucket.workspaces}
        worktreeApi={editorWorktreeApi}
        allowHooks={editorBucket.isActive}
        allowResultDelivery={editorBucket.isActive}
        deviceSelector={editorState.mode === "new" ? {
          devices: onlineBuckets,
          selectedProfileId: editorBucket.profile.id,
          onChangeDevice: changeEditorTargetDevice
        } : undefined}
        t={t}
        onClose={() => setEditorState(undefined)}
        onSave={(draft) => {
          const scheduleId = editorState.mode === "edit" ? editorState.schedule?.id : undefined;
          const projectOwned = editorState.mode === "edit" && editorState.schedule?.source === "project";
          return runScheduleAction(runAction, scheduleId === undefined ? `schedule-create:${editorBucket.profile.id}` : `schedule-update:${editorBucket.profile.id}:${scheduleId}`, async () => {
            if (editorBucket.isActive) await controller.saveSchedule(scheduleId, draft);
            else await controller.multiDeviceSchedules!.saveSchedule(editorBucket.profile.id, scheduleId, draft);
            await refreshProfile(editorBucket.profile.id);
          }).then(() => {
            setEditorState(undefined);
            if (projectOwned) showNotice(t("scheduler.projectUpdated"));
          });
        }}
      />}
      <ScheduleDeleteDialog
        schedule={deleteState?.schedule}
        disposition={deleteDisposition}
        generatedCount={deletePreview?.generatedSessionIds.length}
        inflightCount={deletePreview?.inflightCount}
        worktreeRemoval={deletePreview?.worktreeRemoval}
        previewError={deletePreviewError}
        operationError={deleteOperationError}
        pending={deletePending}
        t={t}
        onDispositionChange={setDeleteDisposition}
        onRetryPreview={() => { if (deleteState !== undefined) loadDeletePreview(deleteState.review); }}
        onClose={() => { if (!deletePending) { deletePreviewSeqRef.current += 1; setDeleteState(undefined); } }}
        onConfirm={() => void confirmDeletion()}
      />
      <Modal
        danger
        open={removeProjectState !== undefined}
        title={t("scheduler.projectRemoveTitle")}
        description={t("scheduler.projectRemoveBody", {
          name: removeProjectState?.schedule.name ?? "",
          path: removeProjectState?.schedule.projectConfigPath ?? ".joko/automations/schedules.json"
        })}
        size="small"
        onClose={() => setRemoveProjectState(undefined)}
      >
        <div className="modal__actions schedule-project-remove-actions">
          <Button onClick={() => setRemoveProjectState(undefined)}>{t("common.cancel")}</Button>
          <Button onClick={() => confirmRemoveProject(true)}><Copy aria-hidden="true" />{t("scheduler.projectDemote")}</Button>
          <Button tone="danger" onClick={() => confirmRemoveProject(false)}><FolderMinus aria-hidden="true" />{t("scheduler.projectRemoveConfirm")}</Button>
        </div>
      </Modal>
    </main>
  );
}
