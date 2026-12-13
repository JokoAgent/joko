import { operationBodyHash } from "./serialization.js";
import type { ScheduleRecord } from "./types.js";

export const scheduleDeliveryKinds = ["group", "channel"] as const;
export const scheduleGithubJournalPrefix = "schedule.script.github-journal.v1.";
export type ScheduleDeliveryKind = typeof scheduleDeliveryKinds[number];
export type ScheduleDeliveryState = "pending" | "sent" | "unknown" | "blocked" | "skipped" | "failed" | "partial";

export function scheduleDeliveryGrantKey(kind: ScheduleDeliveryKind): string {
  return `schedule.result-delivery.${kind}.v1`;
}

/** Cadence advancement, history, and first allocation of a persistent task are
 * runtime state. Explicit rebinding and edits to a one-shot's time are fenced
 * separately by the Schedule writer. */
export function scheduleDeliveryDefinition(schedule: ScheduleRecord): string {
  return operationBodyHash([
    schedule.id, schedule.createdAt, schedule.name, schedule.backendId, schedule.targetId,
    schedule.sessionMode, schedule.sessionMode === "bound" ? schedule.sessionId : null,
    schedule.kind, schedule.expression, schedule.anchorAt, schedule.timezone,
    schedule.prompt, schedule.executionSnapshot, schedule.overlapPolicy, schedule.misfirePolicy
  ]);
}
