import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { RunUsageSummarySchema } from "@joko/contracts/gen/joko/v1/runtime_pb";

export function standaloneRunUsage(runs: readonly { usage?: JsonValue }[], status: string) {
  const observed = runs.flatMap(run => run.usage ? [fromJson(RunUsageSummarySchema, run.usage)] : []).filter(summary => summary.usage);
  const complete = observed.length > 0 && observed.length === runs.length && status === "completed";
  const completeTokens = complete && observed.every(summary => summary.tokensComplete);
  const completeDollars = complete && observed.every(summary => summary.costComplete && summary.usage!.currencyCode === "USD");
  const count = (value: bigint) => value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  const sum = (field: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costMicros") =>
    observed.reduce((total, summary) => total + summary.usage![field], 0n);
  const tokens = (value: bigint) => completeTokens || value > 0n ? count(value) : null;
  const micros = completeDollars ? count(sum("costMicros")) : null;
  const costEstimated = observed.some(summary => summary.estimated);
  const tokenTotals = { inputTokens: tokens(sum("inputTokens")), cacheTokens: tokens(sum("cacheReadTokens") + sum("cacheWriteTokens")),
    outputTokens: tokens(sum("outputTokens")) };
  const exact = completeTokens && micros !== null && !costEstimated && Object.values(tokenTotals).every(total => total !== null);
  // An earlier native Run can account for part of a trial whose final charge is still unknown.
  const observedUsd = (estimated: boolean) => {
    const records = observed.filter(summary => summary.estimated === estimated && summary.usage!.currencyCode === "USD"
      && (summary.costComplete || summary.usage!.costMicros > 0n));
    const amount = records.length ? count(records.reduce((total, summary) => total + summary.usage!.costMicros, 0n)) : null;
    return amount === null ? null : amount / 1_000_000;
  };
  const costEvidence = { reportedUsd: observedUsd(false), estimatedUsd: observedUsd(true) };
  return { ...tokenTotals, costUsd: micros === null ? null : micros / 1_000_000, costEstimated,
    ...(costEvidence.reportedUsd !== null || costEvidence.estimatedUsd !== null ? { costEvidence } : {}),
    usageStatus: !observed.length ? "MISSING" : exact ? "COMPLETE" : "PARTIAL" };
}
