import { ScheduleResultDeliveryState } from "./gen/joko/v1/runtime_pb.js";

export type ScheduleDeliveryStatus = "pending" | "sent" | "unknown" | "blocked" | "skipped" | "failed" | "partial";

export function scheduleDeliveryState(value: ScheduleResultDeliveryState | undefined): ScheduleDeliveryStatus | undefined {
  switch (value) {
    case ScheduleResultDeliveryState.PENDING: return "pending";
    case ScheduleResultDeliveryState.SENT: return "sent";
    case ScheduleResultDeliveryState.UNKNOWN: return "unknown";
    case ScheduleResultDeliveryState.BLOCKED: return "blocked";
    case ScheduleResultDeliveryState.SKIPPED: return "skipped";
    case ScheduleResultDeliveryState.FAILED: return "failed";
    case ScheduleResultDeliveryState.PARTIAL: return "partial";
    default: return undefined;
  }
}
