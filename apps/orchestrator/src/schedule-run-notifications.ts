import { randomUUID } from "node:crypto";
import { isTargetDeleted, type OperationalStore, type ScheduleRecord } from "@joko/store";

import type { BridgeToolCallContext } from "./mcp-router.js";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";
import { scheduleExtensionSnapshot } from "./schedule-extensions.js";
import { persistSessionTaskActivity } from "./session-task-activity.js";

export type ScheduleRunTerminalState = "completed" | "aborted" | "failed";

const NOTIFY_SCOPE = "schedule-run-notifications-v1";
interface NotificationOverride {
  readonly sessionId: string;
  readonly scheduleId: string;
  readonly notice: "notify" | "silent";
  readonly lifetime?: string;
}
interface NotificationRequest {
  readonly sessionId: string;
  readonly targetId: string;
  readonly generation: number;
  readonly runId?: string;
  readonly inputQueueItem: BridgeToolCallContext["inputQueueItem"];
  readonly partnerRoutine?: true;
}

/**
 * Explicit notification requests survive restart. Silence stays with the
 * current process so a restarted service does not silently finish uncertain work.
 */
export class ScheduleRunNotificationController {
  readonly #store: OperationalStore;
  readonly #canNotifyMobile: (sessionId: string) => boolean;
  readonly #lifetime = randomUUID();

  constructor(store: OperationalStore, canNotifyMobile: (sessionId: string) => boolean = () => true) {
    this.#store = store;
    this.#canNotifyMobile = canNotifyMobile;
    const saved = store.listSettings("service", NOTIFY_SCOPE);
    if (saved.length) store.transaction(() => {
      for (const row of saved) {
        const run = store.findRun(row.key)?.descriptor, linked = store.findScheduleRunByRunId(row.key);
        if (!run || run.endedAt !== undefined || ["completed", "aborted", "failed"].includes(run.state) || !linked
          || this.#notice(row.value, run.sessionId, linked.scheduleId) !== "notify") {
          store.deleteSetting("service", NOTIFY_SCOPE, row.key);
        }
      }
    });
    store.setScheduleRunAttentionPolicy((runId, state) => {
      const { suppressAttention, markHistoryRead, notifyMobile } = this.#settle(runId, state);
      return { ...(suppressAttention && { suppressTerminalAttention: true }), ...(markHistoryRead && { markScheduleRunRead: true }),
        ...(notifyMobile && { notifyScheduleRunMobile: true }) };
    });
  }

  silence(input: NotificationRequest): { readonly runId: string; readonly scheduleId: string } {
    return this.#save(input, "silent");
  }

  notify(input: NotificationRequest): { readonly runId: string; readonly scheduleId: string } {
    return this.#save(input, "notify");
  }

  #save(input: NotificationRequest, notice: NotificationOverride["notice"]) {
    return this.#store.transaction(store => {
      const resolved = this.#resolveActiveScheduleRun(input);
      store.setSetting<NotificationOverride>("service", NOTIFY_SCOPE, resolved.runId, {
        sessionId: input.sessionId, scheduleId: resolved.scheduleId, notice, ...(notice === "silent" && { lifetime: this.#lifetime }) });
      return resolved;
    });
  }

  /** Consume the one-run marker exactly once at the terminal transition. */
  #settle(runId: string, state: ScheduleRunTerminalState): {
    readonly suppressAttention: boolean;
    readonly markHistoryRead: boolean;
    readonly notifyMobile?: true;
  } {
    const saved = this.#store.findSetting("service", NOTIFY_SCOPE, runId);
    const run = this.#store.findRun(runId)?.descriptor;
    const schedule = this.#findScheduleForRun(runId, undefined, run?.sessionId);
    const notice = run && schedule ? this.#notice(saved?.value, run.sessionId, schedule.id) : undefined;
    if (saved) this.#store.deleteSetting("service", NOTIFY_SCOPE, runId);
    const finish = (suppressAttention: boolean, markHistoryRead: boolean, notifyMobile = false) => {
      if (run && this.#store.listRuns({ sessionId: run.sessionId, limit: 1 })[0]?.descriptor.id === runId) {
        persistSessionTaskActivity(this.#store, run.sessionId, { runId, silent: state === "completed" && markHistoryRead });
      }
      return { suppressAttention, markHistoryRead, ...(notifyMobile && run && this.#canNotifyMobile(run.sessionId) ? { notifyMobile: true as const } : {}) };
    };
    if (state !== "completed") return finish(false, false);
    if (notice === "silent") return finish(true, true);
    if (notice === "notify") {
      let notifyMobile = false;
      if (schedule && schedule.sessionMode !== "fresh" && !isPartnerRoutineSchedule(schedule)) {
        try { notifyMobile = scheduleExtensionSnapshot(schedule.executionSnapshot).notify.desktop; }
        catch { /* An unread history occurrence still records the explicit request. */ }
      }
      return finish(true, false, notifyMobile);
    }
    if (schedule === undefined) return finish(false, false);
    try {
      return finish(true, scheduleExtensionSnapshot(schedule.executionSnapshot).silentWhenIdle);
    } catch {
      return finish(false, false);
    }
  }

  hasOverride(runId: string): boolean {
    return this.#store.findSetting("service", NOTIFY_SCOPE, runId) !== undefined;
  }

  #resolveActiveScheduleRun(input: NotificationRequest): { readonly runId: string; readonly scheduleId: string } {
    const proof = input.inputQueueItem;
    const missing = () => new Error("The caller does not own this in-flight Schedule run.");
    if (!proof || (input.runId !== undefined && input.runId !== proof.runId)) throw missing();
    const session = this.#store.getSession(input.sessionId).descriptor;
    const target = this.#store.getTarget(session.targetId);
    const run = this.#store.findRun(proof.runId)?.descriptor;
    const queue = this.#store.findQueueItemByRunId(input.sessionId, proof.runId);
    const attempt = this.#store.getAttempt(proof.attemptId).descriptor;
    const schedule = this.#findScheduleForRun(proof.runId, input.targetId, session.id);
    const sending = run?.state === "queued" && run.activeAttemptId === undefined && queue?.state === "dispatching";
    if (session.targetId !== input.targetId || session.binding.generation !== input.generation || session.archived || session.deletedAt !== undefined
      || !target.descriptor.trusted || isTargetDeleted(target) || run?.sessionId !== session.id || run.source !== "schedule"
      || (!sending && (!["running", "waiting", "retrying"].includes(run.state) || run.activeAttemptId !== proof.attemptId))
      || queue?.id !== proof.id || queue.attemptId !== proof.attemptId || !["dispatching", "backend_accepted"].includes(queue.state)
      || attempt.runId !== proof.runId || attempt.generation !== input.generation || attempt.endedAt !== undefined
      || attempt.backendInstanceGeneration !== this.#store.getBackend(session.backendId).descriptor.instanceGeneration
      || queue.backendInstanceGeneration !== attempt.backendInstanceGeneration || !schedule
      || isPartnerRoutineSchedule(schedule) !== (input.partnerRoutine === true)) {
      throw missing();
    }
    return { runId: proof.runId, scheduleId: schedule.id };
  }

  #notice(value: unknown, sessionId: string, scheduleId: string): NotificationOverride["notice"] | undefined {
    if (typeof value !== "object" || value === null || !("sessionId" in value) || value.sessionId !== sessionId
      || !("scheduleId" in value) || value.scheduleId !== scheduleId || !("notice" in value)) return undefined;
    if (value.notice === "notify") return "notify";
    if (value.notice === "silent" && "lifetime" in value && value.lifetime === this.#lifetime) return "silent";
    return undefined;
  }

  #findScheduleForRun(runId: string, targetId?: string, sessionId?: string): ScheduleRecord | undefined {
    const linked = this.#store.findScheduleRunByRunId(runId);
    if (linked === undefined || (sessionId !== undefined && linked.sessionId !== sessionId)) return undefined;
    const schedule = this.#store.findSchedule(linked.scheduleId);
    if (schedule === undefined || (targetId !== undefined && schedule.targetId !== targetId)) return undefined;
    return schedule;
  }

}
