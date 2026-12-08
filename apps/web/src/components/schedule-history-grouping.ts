import type { ScheduleRunHistoryView } from "../model.js";

export type ScheduleHistoryStatusFilter = "all" | "actionable" | "failed";

export type ScheduleHistoryDisplayEntry =
  | { readonly kind: "run"; readonly key: string; readonly run: ScheduleRunHistoryView }
  | { readonly kind: "session"; readonly key: string; readonly sessionId: string; readonly runs: readonly ScheduleRunHistoryView[] };

export type ScheduleHistoryFoldedEntry =
  | ScheduleHistoryDisplayEntry
  | { readonly kind: "skippedCluster"; readonly key: string; readonly runs: readonly ScheduleRunHistoryView[] };

export function filterScheduleHistoryRuns(
  runs: readonly ScheduleRunHistoryView[],
  filter: ScheduleHistoryStatusFilter
): readonly ScheduleRunHistoryView[] {
  if (filter === "all") return runs;
  if (filter === "actionable") return runs.filter((run) => run.state !== "skipped");
  return runs.filter((run) => run.state === "failed" || run.state === "aborted" || run.state === "interrupted");
}

/** Collapse >= 2 consecutive standalone skipped runs into a single expandable cluster. */
export function foldSkippedHistoryEntries(
  entries: readonly ScheduleHistoryDisplayEntry[]
): readonly ScheduleHistoryFoldedEntry[] {
  const result: ScheduleHistoryFoldedEntry[] = [];
  let pendingSkipped: ScheduleRunHistoryView[] = [];
  const flush = (): void => {
    if (pendingSkipped.length === 0) return;
    if (pendingSkipped.length === 1) {
      const only = pendingSkipped[0]!;
      result.push({ kind: "run", key: `run:${only.id}`, run: only });
    } else {
      result.push({
        kind: "skippedCluster",
        key: `skipped:${pendingSkipped[0]!.id}:${pendingSkipped.at(-1)!.id}`,
        runs: pendingSkipped
      });
    }
    pendingSkipped = [];
  };
  for (const entry of entries) {
    if (entry.kind === "run" && entry.run.state === "skipped") {
      pendingSkipped.push(entry.run);
    } else {
      flush();
      result.push(entry);
    }
  }
  flush();
  return result;
}

/** Group persistent or bound history by concrete Session without dropping pre-Session outcomes. */
export function groupScheduleHistoryRuns(
  runs: readonly ScheduleRunHistoryView[],
  groupBySession: boolean
): readonly ScheduleHistoryDisplayEntry[] {
  if (!groupBySession) return runs.map((run) => ({ kind: "run", key: `run:${run.id}`, run }));
  const entries: Array<
    | { kind: "run"; key: string; run: ScheduleRunHistoryView }
    | { kind: "session"; key: string; sessionId: string; runs: ScheduleRunHistoryView[] }
  > = [];
  const groups = new Map<string, Extract<(typeof entries)[number], { kind: "session" }>>();
  for (const run of runs) {
    if (run.sessionId.length === 0) {
      entries.push({ kind: "run", key: `run:${run.id}`, run });
      continue;
    }
    const group = groups.get(run.sessionId);
    if (group !== undefined) {
      group.runs.push(run);
      continue;
    }
    const next = { kind: "session" as const, key: `session:${run.sessionId}`, sessionId: run.sessionId, runs: [run] };
    groups.set(run.sessionId, next);
    entries.push(next);
  }
  return entries;
}
