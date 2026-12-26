import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import { AlertTriangle, X } from "lucide-react";
import { schedulePrecheckSummary } from "@joko/contracts";
import type { ScheduleRunHistoryView, ScheduleView, SessionView, TimelineItemView } from "../model.js";
import {
  compareScheduleFailureDismissals,
  dismissScheduleFailure,
  readLatestDismissedScheduleFailure,
  scheduleFailureDismissalPrefix,
  type ScheduleFailureDismissal
} from "../schedule-failure-dismissal.js";
import type { Translator } from "./types.js";
import { Button, IconButton } from "./ui.js";
import { isUnreadScheduleHistoryRun } from "./ScheduleRunHistoryCard.js";
import { precheckFailureRecovered } from "../schedule-notifications.js";

export type SessionScheduleTurnTimelineItem = Pick<
  TimelineItemView,
  "kind" | "runId" | "runTerminal" | "createdAt" | "streaming" | "samplingInterrupted"
>;

export function SessionScheduleNotice({
  ownerId,
  profileId,
  serverId,
  sessionId,
  schedules,
  session,
  timeline,
  hasErrorTail = false,
  latestCleanTurnAt,
  markRead,
  t
}: {
  readonly ownerId: string;
  readonly profileId?: string;
  readonly serverId?: string;
  readonly sessionId: string;
  readonly schedules: readonly ScheduleView[];
  readonly session?: Pick<SessionView, "state" | "activeRunId" | "activeRunStartedAt" | "lastUserInputAt">;
  readonly timeline?: readonly SessionScheduleTurnTimelineItem[];
  readonly hasErrorTail?: boolean;
  readonly latestCleanTurnAt?: number;
  readonly markRead: (scheduleId: string, triggerId: string, intent: "viewed" | "explicit") => Promise<void>;
  readonly t: Translator;
}): JSX.Element | null {
  const rootRef = useRef<HTMLElement>(null);
  const receiptRef = useRef(new Set<string>());
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  const [revision, setRevision] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const [dismissal, setDismissal] = useState<{ key: string; state: "pending" | "failed" }>();
  const [foreground, setForeground] = useState(false);
  const [ownerWindow, setOwnerWindow] = useState<Window | null>(null);
  const [dismissed, setDismissed] = useState<{
    readonly prefix: string;
    readonly failure: ScheduleFailureDismissal | null;
  } | null>(null);
  const dismissalPrefix = scheduleFailureDismissalPrefix(ownerId, sessionId);
  const records = useMemo(() => schedules.flatMap((schedule) => schedule.history
    .filter((run) => (run.sessionId || run.preRunSourceSessionId) === sessionId && run.state !== "running" && run.state !== "skipped")
    .map((run) => ({ schedule, run, key: JSON.stringify([ownerId, sessionId, schedule.id, run.id, run.finishedAt]) }))), [ownerId, schedules, sessionId]);
  const latest = useMemo(() => records.reduce<(typeof records)[number] | undefined>((current, candidate) => {
    if (candidate.run.state !== "failed" && candidate.run.state !== "interrupted") return current;
    if (isScheduleFailureAutoRetired(candidate, { session, timeline, hasErrorTail, latestCleanTurnAt })) return current;
    if (current === undefined) return candidate;
    return compareScheduleFailureDismissals(failureIdentity(candidate), failureIdentity(current)) > 0
      ? candidate
      : current;
  }, undefined), [hasErrorTail, latestCleanTurnAt, records, session, timeline]);
  const latestFailure = latest === undefined ? undefined : failureIdentity(latest);
  const dismissedFailure = dismissed?.prefix === dismissalPrefix ? dismissed.failure : null;
  const visible = latestFailure !== undefined
    && latest?.run.failureDismissedAt === undefined
    && (dismissedFailure === null || compareScheduleFailureDismissals(dismissedFailure, latestFailure) < 0);
  const captureRoot = useCallback((element: HTMLElement | null): void => {
    rootRef.current = element;
    const nextWindow = element?.ownerDocument.defaultView ?? null;
    if (nextWindow !== null) setOwnerWindow((current) => current === nextWindow ? current : nextWindow);
  }, []);

  useLayoutEffect(() => {
    if (ownerWindow === null) return;
    let storage: Storage;
    try {
      storage = ownerWindow.localStorage;
    } catch {
      setDismissed({ prefix: dismissalPrefix, failure: null });
      return;
    }
    setDismissed({ prefix: dismissalPrefix, failure: readLatestDismissedScheduleFailure(storage, dismissalPrefix) });
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== null && !event.key.startsWith(dismissalPrefix)) return;
      try {
        if (event.storageArea !== null && event.storageArea !== storage) return;
      } catch {
        return;
      }
      const stored = readLatestDismissedScheduleFailure(storage, dismissalPrefix);
      setDismissed((current) => {
        const previous = current?.prefix === dismissalPrefix ? current.failure : null;
        const failure = event.key === null || previous === null
          ? stored
          : stored === null || compareScheduleFailureDismissals(previous, stored) > 0
            ? previous
            : stored;
        return { prefix: dismissalPrefix, failure };
      });
    };
    ownerWindow.addEventListener("storage", onStorage);
    return () => ownerWindow.removeEventListener("storage", onStorage);
  }, [dismissalPrefix, ownerWindow]);

  useEffect(() => {
    const ownerDocument = rootRef.current?.ownerDocument;
    if (ownerDocument === undefined) return;
    const ownerWindow = ownerDocument.defaultView;
    const update = (): void => setForeground(ownerDocument.visibilityState === "visible" && ownerDocument.hasFocus());
    update();
    ownerDocument.addEventListener("visibilitychange", update);
    ownerWindow?.addEventListener("focus", update);
    ownerWindow?.addEventListener("blur", update);
    return () => {
      ownerDocument.removeEventListener("visibilitychange", update);
      ownerWindow?.removeEventListener("focus", update);
      ownerWindow?.removeEventListener("blur", update);
    };
  }, []);

  useEffect(() => {
    receiptRef.current.clear();
    setReadFailed(false);
  }, [ownerId, sessionId]);

  useEffect(() => {
    if (!foreground) return;
    let current = true;
    setReadFailed(false);
    for (const { schedule, run, key } of records) {
      if (!isUnreadScheduleHistoryRun(run) || receiptRef.current.has(key)) continue;
      receiptRef.current.add(key);
      void markReadRef.current(schedule.id, run.id, "viewed").catch(() => {
        receiptRef.current.delete(key);
        if (current) setReadFailed(true);
      });
    }
    return () => { current = false; };
  }, [foreground, ownerId, records, revision, sessionId]);

  if (!visible && !readFailed) return <span ref={captureRoot} hidden aria-hidden="true" />;
  const precheck = schedulePrecheckSummary(latest?.run.preRun, count => t("scheduler.check.streak", { count }));
  return <div ref={captureRoot} className="error-tail-banner" role="status">
    {visible && latest !== undefined && latestFailure !== undefined && <>
      <AlertTriangle aria-hidden="true" />
      <div><strong>{latest.schedule.name} · {t("scheduler.runFailed")}</strong>
        {precheck && <p>{precheck}</p>}
        {latest.run.preRun?.checkDiagnosis
          ? <p>{t(`scheduler.check.${latest.run.preRun.checkDiagnosis}`, { plugin: latest.run.preRun.checkPluginName ?? "" })}</p>
          : latest.run.error !== undefined && <p>{latest.run.error}</p>}
      </div>
      <Button onClick={() => {
        const targetWindow = rootRef.current?.ownerDocument.defaultView;
        if (targetWindow !== null && targetWindow !== undefined) {
          const suffix = profileId !== undefined && serverId !== undefined
            ? `&profile=${encodeURIComponent(profileId)}&server=${encodeURIComponent(serverId)}`
            : "";
          targetWindow.location.hash = `#/schedules?focus=${encodeURIComponent(latest.schedule.id)}${suffix}`;
        }
      }}>{t("scheduler.history")}</Button>
      <IconButton key={latest.key} label={t("common.dismiss")}
        disabled={dismissal?.key === latest.key && dismissal.state === "pending"}
        onClick={async () => {
          const targetWindow = rootRef.current?.ownerDocument.defaultView;
          const key = latest.key;
          setDismissal({ key, state: "pending" });
          try {
            await markReadRef.current(latest.schedule.id, latest.run.id, "explicit");
          } catch {
            setDismissal(current => current?.key === key ? { key, state: "failed" } : current);
            return;
          }
          setDismissal(current => current?.key === key ? undefined : current);
          // Keep the original same-origin preference for windows on older hosts.
          try {
            if (targetWindow !== null && targetWindow !== undefined) {
              dismissScheduleFailure(targetWindow.localStorage, dismissalPrefix, latestFailure);
            }
          } catch {
            // A client preference failure must not prevent hiding this instance.
          }
          setDismissed((current) => {
            if (current !== null && current.prefix !== dismissalPrefix) return current;
            const previous = current?.prefix === dismissalPrefix ? current.failure : null;
            return {
              prefix: dismissalPrefix,
              failure: previous !== null && compareScheduleFailureDismissals(previous, latestFailure) > 0
                ? previous
                : latestFailure
            };
          });
        }}><X aria-hidden="true" /></IconButton>
      {dismissal?.key === latest.key && dismissal.state === "failed" && <span role="alert">{t("scheduler.dismissFailed")}</span>}
    </>}
    {readFailed && <Button onClick={() => setRevision((value) => value + 1)}>{t("scheduler.markRunRead")}</Button>}
  </div>;
}

function finishedAt(run: ScheduleRunHistoryView): number {
  return run.finishedAt ?? run.triggeredAt;
}

function failureIdentity(record: {
  readonly schedule: ScheduleView;
  readonly run: ScheduleRunHistoryView;
}): ScheduleFailureDismissal {
  return {
    completedAt: finishedAt(record.run),
    scheduleId: record.schedule.id,
    runId: record.run.runId,
    triggerId: record.run.id
  };
}

function isScheduleFailureAutoRetired(
  record: { readonly schedule: ScheduleView; readonly run: ScheduleRunHistoryView },
  context: {
    readonly session?: Pick<SessionView, "state" | "activeRunId" | "activeRunStartedAt" | "lastUserInputAt">;
    readonly timeline?: readonly SessionScheduleTurnTimelineItem[];
    readonly hasErrorTail: boolean;
    readonly latestCleanTurnAt?: number;
  }
): boolean {
  const candidateIdentity = failureIdentity(record);
  if (record.run.state === "failed" && record.run.readAt !== undefined && record.run.preRun?.transientQuiet) return true;
  if (precheckFailureRecovered(record.run, record.schedule.history)) return true;
  const newerCompletedOccurrence = record.schedule.history.some((other) =>
    other.state === "completed"
    && compareScheduleFailureDismissals(failureIdentity({ schedule: record.schedule, run: other }), candidateIdentity) > 0);
  if (newerCompletedOccurrence) return true;

  if (context.hasErrorTail || context.session?.state === "error") return false;
  const failureEnd = finishedAt(record.run);
  if (context.latestCleanTurnAt !== undefined && context.latestCleanTurnAt > failureEnd) return true;
  if (!context.timeline || context.timeline.length === 0) return false;
  return hasNewerCleanTurnAfter(context.timeline, record.run.runId, failureEnd, context.session?.activeRunId);
}

function hasNewerCleanTurnAfter(
  timeline: readonly SessionScheduleTurnTimelineItem[],
  failedRunId: string,
  failureEnd: number,
  activeRunId: string | undefined
): boolean {
  const runStarts = new Map<string, number>();
  for (const item of timeline) {
    if (!item.runId) continue;
    const previous = runStarts.get(item.runId);
    if (previous === undefined || item.createdAt < previous) runStarts.set(item.runId, item.createdAt);
  }
  for (let index = 0; index < timeline.length; index += 1) {
    const item = timeline[index]!;
    if (item.runId === failedRunId || (activeRunId !== undefined && item.runId === activeRunId)) continue;
    const isCompletedRunTerminal = item.runTerminal === "completed";
    const isCompletedAssistantReply = item.kind === "assistant" && !item.streaming && !item.samplingInterrupted;
    if (!isCompletedRunTerminal && !isCompletedAssistantReply) continue;
    if (item.createdAt <= failureEnd) continue;
    if (item.runId !== undefined) {
      const startedAt = runStarts.get(item.runId) ?? item.createdAt;
      if (startedAt <= failureEnd) continue;
    }
    const followedByFailure = timeline.slice(index).some((later) =>
      later.kind === "error"
      || later.runTerminal === "failed"
      || later.runTerminal === "aborted"
      || (item.runId !== undefined && later.runId === item.runId && (later.streaming || later.samplingInterrupted)));
    if (!followedByFailure) return true;
  }
  return false;
}
