import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { redactSecrets } from "@joko/core";
import { GlobalMemoryTidyResultSchema, GlobalMemoryTidyStatusSchema, MemoryTidyCadence, MemoryTidyOutcome, MemoryTidyFailureReason, MemoryTidyTrigger,
  type SetGlobalMemoryTidyCadenceMutation } from "@joko/contracts";
import type { GlobalMemoryTidy, TidyCadence, TidyFailureReason, TidyResult } from "./global-memory-tidy.js";

const cadences = { weekly: MemoryTidyCadence.WEEKLY, biweekly: MemoryTidyCadence.BIWEEKLY, monthly: MemoryTidyCadence.MONTHLY, off: MemoryTidyCadence.OFF };
const outcomes = { idle: MemoryTidyOutcome.IDLE, updated: MemoryTidyOutcome.UPDATED, skipped: MemoryTidyOutcome.SKIPPED, error: MemoryTidyOutcome.ERROR };
const reasons = { "usage-limited": MemoryTidyFailureReason.USAGE_LIMITED, timeout: MemoryTidyFailureReason.TIMEOUT,
  "not-ready": MemoryTidyFailureReason.NOT_READY, "no-model": MemoryTidyFailureReason.NO_MODEL, failed: MemoryTidyFailureReason.FAILED
} satisfies Record<TidyFailureReason, MemoryTidyFailureReason>;
export function readTidyCadence(input: SetGlobalMemoryTidyCadenceMutation): TidyCadence | undefined {
  if (input.choice.case === "restoreDefault" && input.choice.value) return undefined;
  for (const [name, value] of Object.entries(cadences)) if (input.choice.case === "cadence" && input.choice.value === value) return name as TidyCadence;
  throw new ConnectError("Choose a memory tidy cadence or restore the default.", Code.InvalidArgument);
}
export function tidyResult(value: TidyResult) {
  return create(GlobalMemoryTidyResultSchema, { ...value, summary: redactSecrets(value.summary), outcome: outcomes[value.outcome] });
}
export function restoreTidyResult(value: unknown): TidyResult | undefined {
  if (!value || typeof value !== "object") return;
  const result = value as Partial<TidyResult>;
  if (!result.outcome || !Object.hasOwn(outcomes, result.outcome) || typeof result.summary !== "string"
    || !Array.isArray(result.touchedPartners) || result.touchedPartners.some(name => typeof name !== "string")) return;
  return { outcome: result.outcome, summary: result.summary, touchedPartners: result.touchedPartners };
}
export function tidyStatus(owner: GlobalMemoryTidy) {
  const value = owner.status();
  return create(GlobalMemoryTidyStatusSchema, { cadence: cadences[value.cadence], customized: value.customized, running: value.running,
    recentRuns: value.recentRuns.map(run => ({ trigger: run.trigger === "manual" ? MemoryTidyTrigger.MANUAL : MemoryTidyTrigger.SCHEDULED,
      startedAt: timestampFromMs(run.startedAt), finishedAt: timestampFromMs(run.finishedAt), outcome: outcomes[run.outcome],
      reason: run.reason ? reasons[run.reason] : MemoryTidyFailureReason.UNSPECIFIED })),
    lastRunAt: value.lastRunAt === undefined ? undefined : timestampFromMs(value.lastRunAt), lastResult: value.lastResult && tidyResult(value.lastResult),
    nextEligibleAt: value.nextEligibleAt === undefined ? undefined : timestampFromMs(value.nextEligibleAt) });
}
