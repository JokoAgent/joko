import { createHash, type Hash } from "node:crypto";
import { z } from "zod";
import { recordedStandaloneCost, selectStandaloneReportAttempts, standaloneConfiguredRouteSchema, standaloneGradingSchema, standaloneReportGrade,
  standaloneModelIdentitySchema } from "./standalone-trial-retry.js";

const id = z.string().refine(value => value.trim().length > 0);
const ids = z.array(id).refine(values => new Set(values).size === values.length);
const positiveInt = z.int().positive();
const score = z.number().min(0).max(1);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  board: z.enum(["same-model-harness", "default-model-product"]),
  dataset: z.object({ name: id, revision: id, taskIds: ids.min(1) }),
  variants: z.array(z.object({ id, supportedModelIds: ids })).min(1),
  modelIds: ids.min(1),
  repetitions: positiveInt,
  seed: z.int(),
  agentOrder: ids.optional(),
  concurrency: positiveInt.optional(),
  retry: z.object({ agent: z.literal(0), infra: z.union([z.literal(0), z.literal(1)]) }).optional(),
  budget: z.object({ maxCostUsd: z.number().positive().optional(), stopAfterFailures: positiveInt.optional() }).optional(),
  throughputCap: z.object({ enabled: z.boolean(), outputTokensPerSecond: z.number().positive() }).optional()
});

const resultSchema = z.object({
  variantId: id, modelId: id, taskId: id, repetition: positiveInt,
  manifestDigest: sha256.nullish(), cellId: sha256.nullish(), pairId: id.nullish(),
  armIndex: z.int().nonnegative().optional(), reward: score,
  costUsd: z.number().nonnegative().nullish(), durationMs: z.number().nonnegative().nullish(),
  inputTokens: z.int().nonnegative().nullish(), cacheTokens: z.int().nonnegative().nullish(), outputTokens: z.int().nonnegative().nullish(),
  benchmark: z.string().nullish(), upstreamProvider: z.string().nullish(), modelIdentity: standaloneModelIdentitySchema.optional(),
  configuredRoute: standaloneConfiguredRouteSchema.optional(), grading: standaloneGradingSchema.optional(),
  resultClass: z.enum(["PASSED", "FAILED_AGENT", "ERRORED_INFRA", "INVALID_TASK"]).optional(),
  usageStatus: z.enum(["COMPLETE", "PARTIAL", "MISSING"]).optional(),
  usageCompleteness: z.enum(["exact", "lower-bound", "incomplete"]).optional()
});
type Trial = z.infer<typeof resultSchema>;
type Manifest = ReturnType<typeof readManifest>;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readManifest(input: unknown) {
  const parsed = manifestSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid evaluation manifest at " + parsed.error.issues[0]?.path.join("."));
  const manifest = parsed.data;
  const arms = new Map(manifest.variants.map((variant, index) => [variant.id, { index, models: new Set(variant.supportedModelIds) }]));
  if (arms.size !== manifest.variants.length || manifest.agentOrder?.some(agent => !arms.has(agent))) {
    throw new Error("Variants must have unique IDs and agentOrder must refer to declared variants.");
  }
  const combinations = arms.size * manifest.modelIds.length;
  if (combinations * manifest.dataset.taskIds.length * manifest.repetitions > 100_000) {
    throw new Error("The evaluation plan exceeds 100000 cells.");
  }
  const unsupported = [];
  for (const [variantId, arm] of arms) {
    for (const modelId of manifest.modelIds) {
      if (arm.models.has(modelId)) continue;
      if (manifest.board === "same-model-harness") throw new Error("Every variant must support every model on a same-model board.");
      unsupported.push({ variantId, modelId, reason: "variant does not declare support for exact model" });
    }
  }
  // Keep the experiment's serialized dataset in the cell hash, including its revision metadata.
  const datasetIdentity = JSON.stringify((input as { dataset: unknown }).dataset);
  return { ...manifest, arms, unsupported, datasetIdentity, manifestDigest: digest(input) };
}

function pairId(row: Pick<Trial, "taskId" | "modelId" | "repetition">): string {
  return JSON.stringify([row.taskId, row.modelId, row.repetition]);
}

interface Cell {
  taskId: string; modelId: string; variantId: string; repetition: number; cellId: string;
  pairId?: string; armIndex?: number;
}

export function evaluationPlan(input: unknown, order: "plain" | "paired" | "scheduled") {
  return expandPlan(readManifest(input), order);
}

function cellIdentity(datasetHash: Hash, row: Pick<Cell, "taskId" | "variantId" | "modelId" | "repetition">) {
  const fields = JSON.stringify({ taskId: row.taskId, variant: row.variantId, modelId: row.modelId, repetition: row.repetition });
  return datasetHash.copy().update("," + fields.slice(1)).digest("hex");
}

function expandPlan(manifest: Manifest, order: "plain" | "paired" | "scheduled") {
  if (order === "paired" && (manifest.arms.size !== 2 || manifest.board !== "same-model-harness")) {
    throw new Error("Paired plans require two variants on a same-model board.");
  }
  const preferred = new Set([...(manifest.agentOrder ?? []), ...manifest.arms.keys()]);
  const variants = order === "scheduled" ? [...preferred] : [...manifest.arms.keys()];
  const groups: Cell[][] = [];
  // Hash the frozen dataset once, then extend that identity with each trial.
  const datasetHash = createHash("sha256").update('{"dataset":' + manifest.datasetIdentity);
  let outputBytes = 0;
  for (const taskId of manifest.dataset.taskIds) {
    for (const modelId of manifest.modelIds) {
      for (let repetition = 1; repetition <= manifest.repetitions; repetition++) {
        const cells: Cell[] = [];
        for (const variantId of variants) {
          const arm = manifest.arms.get(variantId)!;
          if (!arm.models.has(modelId)) continue;
          const coordinates = { variantId, modelId, taskId, repetition };
          const cell: Cell = { cellId: cellIdentity(datasetHash, coordinates), ...coordinates };
          if (order === "paired") {
            cell.pairId = pairId(cell);
            cell.armIndex = arm.index;
          }
          outputBytes += Buffer.byteLength(JSON.stringify(cell));
          if (outputBytes > 32 * 1024 * 1024) throw new Error("The expanded evaluation plan exceeds 32 MiB.");
          cells.push(cell);
        }
        if (cells.length) groups.push(cells);
      }
    }
  }
  if (order === "scheduled") {
    let state = manifest.seed >>> 0;
    for (let i = groups.length - 1; i > 0; i--) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const j = state % (i + 1);
      [groups[i], groups[j]] = [groups[j]!, groups[i]!];
    }
  }
  return { schemaVersion: 1, manifestDigest: manifest.manifestDigest, cells: groups.flat() };
}

export function resolveEvaluationCell(input: unknown, requested: string) {
  return frozenTrialDefinition(input, requested).cell;
}

export function frozenTrialDefinition(input: unknown, requested: string) {
  const manifest = readManifest(input);
  const paired = manifest.arms.size === 2 && manifest.board === "same-model-harness";
  const plan = expandPlan(manifest, paired ? "paired" : "plain");
  const cell = plan.cells.find(candidate => candidate.cellId === requested);
  if (!cell) throw new Error("The requested trial cell does not belong to this evaluation manifest.");
  return { cell: { ...cell, manifestDigest: plan.manifestDigest, benchmark: manifest.dataset.name, benchmarkRevision: manifest.dataset.revision },
    infrastructureRetries: manifest.retry?.infra ?? 1 };
}

type Stats = { trials: number; passed: number; passRate: number };
function countTrial(stats: Record<string, Stats>, key: string, passed: boolean) {
  const group = stats[key] ??= { trials: 0, passed: 0, passRate: 0 };
  group.trials++;
  if (passed) group.passed++;
  group.passRate = group.passed / group.trials;
}

function wilson95(group: Stats) {
  const { trials, passed: successes, passRate: p } = group;
  const z = 1.96, denominator = 1 + z * z / trials;
  const center = p + z * z / (2 * trials);
  const spread = z * Math.sqrt((p * (1 - p) + z * z / (4 * trials)) / trials);
  return { trials, successes, lower95: Math.max(0, (center - spread) / denominator), upper95: Math.min(1, (center + spread) / denominator) };
}

function readTrials(input: unknown, manifest?: Manifest) {
  if (!Array.isArray(input)) throw new Error("Evaluation results must be an array.");
  const superseded = selectStandaloneReportAttempts(input, manifest?.retry?.infra ?? 1);
  // An ungraded infrastructure attempt still consumed its actual resources. It contributes no score.
  const parsed = z.array(resultSchema).safeParse(input.map((row, i) => superseded.has(i) ? { ...row, reward: row.reward ?? 0 } : row));
  if (!parsed.success) throw new Error("Invalid evaluation result at " + parsed.error.issues[0]?.path.join("."));
  const results = parsed.data.map((row, i) => row.grading || input[i].reward == null ? row : { ...row, ...standaloneReportGrade(input[i], row.reward) });
  const variants = new Set<string>();
  const assigned = new Map<string, number>(), armOwners = new Map<number, string>();
  const tasks = new Set(manifest?.dataset.taskIds), models = new Set(manifest?.modelIds);
  const datasetHash = manifest && createHash("sha256").update('{"dataset":' + manifest.datasetIdentity);
  let frozenDigest = manifest?.manifestDigest;
  for (const row of results) {
    variants.add(row.variantId);
    const arm = manifest?.arms.get(row.variantId);
    if (manifest && (!tasks.has(row.taskId) || !models.has(row.modelId) || !arm?.models.has(row.modelId)
      || row.repetition > manifest.repetitions || (row.armIndex !== undefined && arm.index !== row.armIndex))) {
      throw new Error("The result cell or arm does not belong to this manifest.");
    }
    if (row.manifestDigest != null) {
      frozenDigest ??= row.manifestDigest;
      if (row.manifestDigest !== frozenDigest) throw new Error("The trial was recorded for a different evaluation manifest.");
    }
    if ((row.pairId != null && row.pairId !== pairId(row))
      || (row.cellId != null && datasetHash && row.cellId !== cellIdentity(datasetHash, row))) {
      throw new Error("The frozen trial identity does not match the recorded result.");
    }
    const index = arm?.index ?? row.armIndex;
    if (index === undefined) continue;
    if ((!manifest && index > 1) || (assigned.has(row.variantId) && assigned.get(row.variantId) !== index)
      || (armOwners.has(index) && armOwners.get(index) !== row.variantId)) throw new Error("Conflicting evaluation arm assignments.");
    armOwners.set(index, row.variantId);
    assigned.set(row.variantId, index);
  }
  if (!manifest && variants.size > 2) throw new Error("Paired summaries accept at most two variants.");
  // The exact ID breaks collation ties, even when old rows arrive in the opposite order.
  const unassigned = [...variants].filter(variant => !assigned.has(variant)).sort();
  for (const variant of unassigned.sort((a, b) => a.localeCompare(b, "en"))) {
    const index = armOwners.has(0) ? 1 : 0;
    assigned.set(variant, index);
    armOwners.set(index, variant);
  }
  return { results, assigned, superseded, costs: input.map(recordedStandaloneCost) };
}

function summarize(input: unknown, manifest?: Manifest) {
  const { results, assigned, superseded, costs } = readTrials(input, manifest);
  const pairs = new Map<string, Map<number, boolean>>();
  const byBenchmark: Record<string, Stats> = Object.create(null), byAgent: Record<string, Stats> = Object.create(null);
  const upstreamProviders: Record<string, number> = Object.create(null);
  const resultClasses = { PASSED: 0, FAILED_AGENT: 0, ERRORED_INFRA: 0, INVALID_TASK: 0 };
  const usageCompleteness = { exact: 0, "lower-bound": 0, incomplete: 0 };
  let knownCostUsd = 0, costKnownCount = 0, totalDurationMs = 0;
  let reportedUsd: number | null = null, estimatedUsd: number | null = null, partialCostAttemptCount = 0;
  let totalInputTokens = 0, totalCacheTokens = 0, totalOutputTokens = 0;
  for (const [index, row] of results.entries()) {
    const passed = row.reward === 1 && (!row.grading || row.resultClass === "PASSED");
    if (!superseded.has(index) && (!manifest || manifest.arms.size === 2)) {
      const key = pairId(row), pair = pairs.get(key) ?? new Map<number, boolean>();
      pair.set(assigned.get(row.variantId)!, passed);
      pairs.set(key, pair);
    }
    if (!superseded.has(index)) {
      countTrial(byAgent, row.variantId, passed);
      countTrial(byBenchmark, row.benchmark ?? "unknown", passed);
      if (row.resultClass) resultClasses[row.resultClass]++;
    }
    const observedProvider = row.modelIdentity?.upstreamProvider;
    if (observedProvider && row.upstreamProvider && observedProvider !== row.upstreamProvider) {
      throw new Error("The graded result conflicts with the original trial's asserted upstream Provider.");
    }
    const upstream = observedProvider ?? row.upstreamProvider;
    if (upstream) upstreamProviders[upstream] = (upstreamProviders[upstream] ?? 0) + 1;
    const completeness = row.usageCompleteness ?? (row.usageStatus === "COMPLETE" ? "exact" : row.usageStatus === "PARTIAL" ? "lower-bound" : "incomplete");
    usageCompleteness[completeness]++;
    const observed = costs[index];
    if (observed?.reportedUsd != null) reportedUsd = (reportedUsd ?? 0) + observed.reportedUsd;
    if (observed?.estimatedUsd != null) estimatedUsd = (estimatedUsd ?? 0) + observed.estimatedUsd;
    if (row.costUsd != null) {
      costKnownCount++;
      knownCostUsd += row.costUsd;
    } else if (observed) {
      partialCostAttemptCount++;
      knownCostUsd += (observed.reportedUsd ?? 0) + (observed.estimatedUsd ?? 0);
    }
    totalDurationMs += row.durationMs ?? 0;
    totalInputTokens += row.inputTokens ?? 0;
    totalOutputTokens += row.outputTokens ?? 0;
    totalCacheTokens += row.cacheTokens ?? 0;
  }
  let completePairCount = 0, bothPass = 0, bothFail = 0, firstArmOnlyPass = 0, secondArmOnlyPass = 0;
  for (const pair of pairs.values()) {
    if (pair.size !== 2) continue;
    completePairCount++;
    if (pair.get(0) && pair.get(1)) bothPass++;
    else if (pair.get(0)) firstArmOnlyPass++;
    else if (pair.get(1)) secondArmOnlyPass++;
    else bothFail++;
  }
  const costMissingCount = results.length - costKnownCount;
  return {
    trialCount: results.length - superseded.size,
    ...(superseded.size ? { attemptCount: results.length, replacedAttemptCount: superseded.size } : {}),
    paired: { pairCount: pairs.size, completePairCount, incompletePairCount: pairs.size - completePairCount,
      bothPass, bothFail, firstArmOnlyPass, secondArmOnlyPass },
    totals: { costUsd: costMissingCount ? null : knownCostUsd, knownCostUsd, costKnownCount, costMissingCount,
      ...(reportedUsd !== null || estimatedUsd !== null ? { nativeCostEvidence: { reportedUsd, estimatedUsd, partialCostAttemptCount } } : {}),
      durationMs: totalDurationMs, inputTokens: totalInputTokens, cacheTokens: totalCacheTokens, outputTokens: totalOutputTokens },
    byAgent, byBenchmark, resultClasses, usageCompleteness, upstreamProviders,
    confidenceIntervals: Object.fromEntries(Object.entries(byAgent).map(([agent, stats]) => [agent, wilson95(stats)]))
  };
}

export type EvaluationBudgetStopReason = "cost-limit" | "cost-unknown" | "failure-limit";

export interface EvaluationStopDecision {
  readonly stop: boolean;
  readonly reason: EvaluationBudgetStopReason | null;
}

export function shouldStop(manifestOrResults: unknown, resultsOrManifest: unknown): EvaluationStopDecision {
  const [rawManifest, rawResults] = Array.isArray(manifestOrResults) && !Array.isArray(resultsOrManifest)
    ? [resultsOrManifest, manifestOrResults]
    : [manifestOrResults, resultsOrManifest];
  const manifest = readManifest(rawManifest);
  const { results, superseded, costs } = readTrials(rawResults, manifest);
  if (results.length === 0) return { stop: false, reason: null };

  let knownCostUsd = 0;
  let costKnownCount = 0;
  for (const [index, row] of results.entries()) {
    const observed = costs[index];
    if (row.costUsd != null && Number.isFinite(row.costUsd)) {
      costKnownCount += 1;
      knownCostUsd += row.costUsd;
    } else if (observed) {
      knownCostUsd += (observed.reportedUsd ?? 0) + (observed.estimatedUsd ?? 0);
    }
  }

  if (manifest.budget?.maxCostUsd !== undefined && knownCostUsd >= manifest.budget.maxCostUsd) {
    return { stop: true, reason: "cost-limit" };
  }
  if (manifest.budget?.maxCostUsd !== undefined && costKnownCount !== results.length) {
    return { stop: true, reason: "cost-unknown" };
  }

  const failures = results.filter((row, index) =>
    !superseded.has(index) && (row.resultClass === "FAILED_AGENT" || row.resultClass === "ERRORED_INFRA")
  ).length;
  if (manifest.budget?.stopAfterFailures !== undefined && failures >= manifest.budget.stopAfterFailures) {
    return { stop: true, reason: "failure-limit" };
  }

  return { stop: false, reason: null };
}

export function evaluationReport(manifestInput: unknown, results: unknown) {
  const manifest = readManifest(manifestInput);
  const stop = manifest.budget ? shouldStop(manifestInput, results) : undefined;
  return {
    schemaVersion: 1,
    manifestDigest: manifest.manifestDigest,
    unsupported: manifest.unsupported,
    ...(stop ? { budget: { ...manifest.budget, ...stop } } : {}),
    ...summarize(results, manifest)
  };
}

export function pairedSummary(results: unknown) {
  const { paired, totals, trialCount: _trialCount, ...stats } = summarize(results);
  return { ...paired, ...stats, totalCostUsd: totals.costUsd, knownCostUsd: totals.knownCostUsd, costKnownCount: totals.costKnownCount,
    ...(totals.nativeCostEvidence && { nativeCostEvidence: totals.nativeCostEvidence }),
    costMissingCount: totals.costMissingCount, totalDurationMs: totals.durationMs, totalInputTokens: totals.inputTokens,
    totalCacheTokens: totals.cacheTokens, totalOutputTokens: totals.outputTokens };
}

export function freezeHardTasks(input: unknown) {
  const parsed = z.array(z.object({ taskId: id, solveRate: score })).min(30).safeParse(input);
  if (!parsed.success || new Set(parsed.data.map(row => row.taskId)).size !== parsed.data.length) {
    throw new Error("Freezing a hard set requires at least 30 distinct historical tasks with solve rates.");
  }
  const ordered = parsed.data.sort((a, b) => a.solveRate - b.solveRate || a.taskId.localeCompare(b.taskId, "en"));
  const taskIds = ordered.slice(0, 30).map(row => row.taskId);
  return { schemaVersion: 1, source: "independent-historical-data", taskIds, taskListDigest: digest(taskIds) };
}

export function oracleGate(manifestInput: unknown, input: unknown) {
  const taskIds = [...readManifest(manifestInput).dataset.taskIds].sort().slice(0, 5);
  const parsed = z.array(z.object({ taskId: id, reward: score })).safeParse(input);
  if (!parsed.success || taskIds.length < 5) throw new Error("The oracle gate requires five frozen tasks and valid scores.");
  const scores = new Map(parsed.data.map(row => [row.taskId, row.reward]));
  if (scores.size !== parsed.data.length) throw new Error("Duplicate oracle task.");
  const failed = taskIds.filter(task => scores.get(task) !== 1);
  if (failed.length) throw new Error("Missing or failed oracle tasks: " + failed.join(", "));
  return { ok: true, taskIds };
}
