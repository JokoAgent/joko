import { createHash } from "node:crypto";
import { validNativeResponseId } from "@joko/core";
import { z } from "zod";
import { standaloneRunUsage } from "./standalone-run-usage.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().min(1);
const usd = z.number().nonnegative().nullable();
const costEvidence = z.object({ reportedUsd: usd, estimatedUsd: usd });
export const standaloneConfiguredRouteSchema = z.object({
  providerProtocol: z.enum(["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"]),
  baseUrlSource: z.enum(["model", "provider"]), baseUrlSha256: digest, requestPathSha256: digest.optional()
});
const observation = z.string().refine(validNativeResponseId);
const observations = z.array(observation).max(128).refine(rows => new Set(rows).size === rows.length);
export const standaloneModelIdentitySchema = z.object({
  actualModelId: observation.nullable(), upstreamProvider: observation.nullable(), observedModels: observations, requestIds: observations,
  truncated: z.boolean(), gatewayAttested: z.literal(false), modelSource: z.enum(["native-event", "operator-asserted", "unknown"]),
  upstreamProviderSource: z.enum(["operator-asserted", "unknown"]), requestIdsSource: z.enum(["native-event", "unknown"])
}).refine(value => {
  if ((value.upstreamProvider === null) !== (value.upstreamProviderSource === "unknown")
    || (value.requestIds.length === 0) !== (value.requestIdsSource === "unknown")) return false;
  if (value.modelSource === "operator-asserted") return value.actualModelId !== null;
  const nativeModel = !value.truncated && value.observedModels.length === 1 ? value.observedModels[0] : undefined;
  return nativeModel ? value.modelSource === "native-event" && value.actualModelId === nativeModel : value.modelSource === "unknown" && value.actualModelId === null;
});
const workspace = z.object({ workspaceId: id, targetId: id, trusted: z.boolean(), treeSnapshot: z.literal("unobserved") });
const frozenTurn = z.object({ textSha256: digest, attachments: z.array(z.object({
  type: z.enum(["file", "image"]), path: id, mediaType: z.string(), sha256: digest
})) });
export type FrozenStandaloneTurn = z.infer<typeof frozenTurn>;
const runReceipt = z.object({ runId: id, queueItemId: id, attemptId: id.optional(),
  recoveredDispatch: z.object({ attemptId: id, operationId: id }).optional(), state: id, errorCode: id.optional(),
  usage: z.json().optional() });
const attemptSchema = z.object({
  version: z.literal(1), manifestDigest: digest, cellId: digest, variantId: id, modelId: id, taskId: id, repetition: z.int().positive(),
  trialAttemptId: id, sessionId: id, profileDigest: digest, trialInputDigest: digest, hostInstructionsDigest: digest.optional(), systemPromptDigest: digest.optional(),
  backendId: id, providerId: id,
  retryCount: z.union([z.literal(0), z.literal(1)]), replacesTrialAttemptId: id.optional(), replacesReceiptDigest: digest.optional(), status: id,
  terminationSignal: z.enum(["SIGINT", "SIGTERM"]).optional(),
  durationMs: z.number().nonnegative(), costUsd: z.number().nonnegative().nullable(),
  inputTokens: z.int().nonnegative().nullable(), outputTokens: z.int().nonnegative().nullable(), cacheTokens: z.int().nonnegative().nullable(),
  usageStatus: z.enum(["COMPLETE", "PARTIAL", "MISSING"]), costEstimated: z.boolean(), costEvidence: costEvidence.optional(),
  workspace: workspace.optional(), frozenTurns: z.array(frozenTurn).optional(), modelIdentity: standaloneModelIdentitySchema.optional(),
  configuredRoute: standaloneConfiguredRouteSchema.optional(),
  memory: z.object({ status: z.literal("configured"), makerEnabled: z.boolean(), requestedBackendMemory: z.boolean(), backendKind: z.enum(["compaction-digest", "native-auto-memory"]),
    effectiveBackendMemory: z.boolean() }).refine(value => value.effectiveBackendMemory ===
      ((value.backendKind === "compaction-digest" ? value.makerEnabled : !value.makerEnabled) && value.requestedBackendMemory)).optional(),
  mcpServers: z.array(z.object({ id, transport: z.literal("streamable-http"), endpointSha256: digest, startupTimeoutMs: z.int().positive().optional(),
    requestTimeoutMs: z.int().positive().optional(), runtimeGeneration: z.string().regex(/^[1-9][0-9]*$/u), toolCount: z.int().nonnegative(), catalogSha256: digest })).max(32).optional(),
  turns: z.array(runReceipt.extend({ text: z.string().optional(), sourceState: id.optional(), continuations: z.array(runReceipt).optional() }))
});
type TrialAttempt = z.infer<typeof attemptSchema>;

/** Old native receipts already carry the per-Run usage used by newer exports. Graded summaries without native Runs keep their supplied total. */
export function recordedStandaloneCost(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const declared = Object.hasOwn(value, "costEvidence");
  if (!declared && !("trialAttemptId" in value && "turns" in value)) return undefined;
  const parsed = attemptSchema.safeParse(value);
  if (!parsed.success || parsed.data.sessionId !== parsed.data.trialAttemptId) {
    if (declared) throw new Error("Native cost evidence requires the original trial and its Run usage.");
    return undefined;
  }
  return receiptCost(parsed.data);
}

function receiptCost(receipt: TrialAttempt) {
  const runs = receipt.turns.flatMap(turn => [turn, ...turn.continuations ?? []]);
  if (new Set(runs.map(run => run.runId)).size !== runs.length) throw new Error("A native Run may contribute to a trial receipt only once.");
  let usage: ReturnType<typeof standaloneRunUsage>;
  try { usage = standaloneRunUsage(runs, receipt.status); } catch { throw new Error("The trial contains invalid native Run usage."); }
  const declared = receipt.costEvidence;
  if (declared && (!usage.costEvidence || declared.reportedUsd !== usage.costEvidence.reportedUsd
    || declared.estimatedUsd !== usage.costEvidence.estimatedUsd || receipt.costUsd !== usage.costUsd || receipt.costEstimated !== usage.costEstimated)) {
    throw new Error("The trial cost evidence conflicts with its original native Run usage.");
  }
  return usage.costEvidence;
}

type Scope = Pick<TrialAttempt, "manifestDigest" | "cellId" | "variantId" | "modelId" | "taskId" | "repetition"
  | "profileDigest" | "trialInputDigest" | "hostInstructionsDigest" | "systemPromptDigest" | "backendId" | "providerId">;
const scopeKeys = ["manifestDigest", "cellId", "variantId", "modelId", "taskId", "repetition",
  "profileDigest", "trialInputDigest", "systemPromptDigest", "backendId", "providerId"] as const;

// Some native turn errors describe inference infrastructure without including the word "provider" in their public code.
const nativeInfrastructureErrors = new Set(["AUTH_REQUIRED", "BILLING_ERROR", "INVALID_REQUEST", "NETWORK_ERROR", "QUOTA_EXCEEDED", "RATE_LIMITED",
  "CODEX_MODEL_UNAVAILABLE", "CLAUDE_CODE_MODEL_UNAVAILABLE", "CLAUDE_CODE_BILLING_UNAVAILABLE", "PI_RETRY_EXHAUSTED"]);

/** Classify execution separately from the external grader's reward. */
export function standaloneExecutionClass(status: string, lastErrorCode?: string, terminationSignal?: unknown) {
  if (status === "interrupted" && (terminationSignal === "SIGINT" || terminationSignal === "SIGTERM")) return "ERRORED_INFRA";
  if (status === "timed-out") return "FAILED_AGENT";
  if (status !== "failed") return undefined;
  return lastErrorCode && (nativeInfrastructureErrors.has(lastErrorCode)
    || /(?:^|_)(?:UPSTREAM|PROVIDER|RATE_LIMIT|AUTHENTICATION|UNAUTHORIZED|CONNECTION_RESET|BACKEND_UNAVAILABLE)(?:_|$)/u.test(lastErrorCode))
    ? "ERRORED_INFRA" : "FAILED_AGENT";
}

function readAttempt(value: unknown): TrialAttempt {
  const parsed = attemptSchema.safeParse(value);
  if (!parsed.success || parsed.data.sessionId !== parsed.data.trialAttemptId
    || parsed.data.memory && ((parsed.data.backendId === "pi") !== (parsed.data.memory.backendKind === "compaction-digest")
      || parsed.data.memory.backendKind === "native-auto-memory" && parsed.data.memory.makerEnabled && parsed.data.memory.requestedBackendMemory)
    || parsed.data.turns.flatMap(turn => [turn, ...turn.continuations ?? []]).some(run => run.recoveredDispatch && (!run.attemptId || run.attemptId === run.recoveredDispatch.attemptId))
    || (parsed.data.retryCount === 1) !== (parsed.data.replacesTrialAttemptId !== undefined)
    || (parsed.data.retryCount === 1) !== (parsed.data.replacesReceiptDigest !== undefined)
    || parsed.data.trialAttemptId === parsed.data.replacesTrialAttemptId) {
    throw new Error("A replacement requires an original frozen native trial receipt with its Session and input digest.");
  }
  if (parsed.data.costEvidence) receiptCost(parsed.data);
  return parsed.data;
}

function receiptDigest(receipt: TrialAttempt): string {
  const json = JSON.stringify(receipt, (_key, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return createHash("sha256").update(json).digest("hex");
}

function checkReplacedAttempt(source: TrialAttempt, scope: Scope, allowed: number) {
  if (scopeKeys.some(key => source[key] !== scope[key])) throw new Error("The replacement differs from the original frozen cell, profile or task inputs.");
  if (source.hostInstructionsDigest !== undefined && source.hostInstructionsDigest !== scope.hostInstructionsDigest) {
    throw new Error("The replacement differs from the original host instructions.");
  }
  if (source.retryCount >= allowed) throw new Error("The frozen manifest's infrastructure retry allowance is exhausted.");
  const last = source.turns.at(-1);
  const error = last?.continuations?.length ? last.continuations.at(-1)?.errorCode : last?.errorCode;
  if (standaloneExecutionClass(source.status, error, source.terminationSignal) !== "ERRORED_INFRA") {
    throw new Error("Only a confirmed infrastructure failure can be replaced.");
  }
}

export function standaloneRetryLineage(previous: unknown | undefined, scope: Scope, allowed: number) {
  if (previous === undefined) return { retryCount: 0 };
  const source = readAttempt(previous);
  checkReplacedAttempt(source, scope, allowed);
  return { retryCount: source.retryCount + 1, replacesTrialAttemptId: source.trialAttemptId, replacesReceiptDigest: receiptDigest(source) };
}

/** Only a complete, unambiguous original/replacement pair may share a report cell. */
export function selectStandaloneReportAttempts(values: unknown[], allowed: number) {
  const groups = new Map<string, number[]>(), attempts = new Set<string>();
  const row = z.object({ variantId: id, taskId: id, modelId: id, repetition: z.int().positive(),
    trialAttemptId: id.optional(), replacesTrialAttemptId: id.optional(), replacesReceiptDigest: digest.optional(), retryCount: z.int().nonnegative().optional() });
  const replacements = new Set<number>();
  for (const [index, value] of values.entries()) {
    const parsed = row.safeParse(value);
    if (!parsed.success) throw new Error("Invalid evaluation result coordinates.");
    const item = parsed.data;
    if (item.replacesTrialAttemptId !== undefined || item.replacesReceiptDigest !== undefined || (item.retryCount ?? 0) > 0) readAttempt(value);
    if (item.trialAttemptId) {
      if (attempts.has(item.trialAttemptId)) throw new Error("Duplicate evaluation trial Attempt.");
      attempts.add(item.trialAttemptId);
    }
    if (item.replacesTrialAttemptId) replacements.add(index);
    const key = JSON.stringify([item.variantId, item.taskId, item.modelId, item.repetition]);
    const group = groups.get(key);
    if (group) group.push(index); else groups.set(key, [index]);
  }
  const superseded = new Set<number>();
  for (const indices of groups.values()) {
    const children = indices.filter(index => replacements.has(index));
    if (indices.length === 1 && !children.length) continue;
    if (indices.length !== 2 || children.length !== 1) throw new Error("Duplicate evaluation cell or missing original replacement receipt.");
    const sourceIndex = indices.find(index => index !== children[0])!;
    const source = readAttempt(values[sourceIndex]), child = readAttempt(values[children[0]!]);
    if (child.replacesTrialAttemptId !== source.trialAttemptId || child.retryCount !== source.retryCount + 1 || child.replacesReceiptDigest !== receiptDigest(source)) {
      throw new Error("The replacement does not identify this original trial Attempt.");
    }
    const nativeIds = (turns: TrialAttempt["turns"]) => turns.flatMap(turn => [turn, ...turn.continuations ?? []])
      .flatMap(run => [run.runId, run.queueItemId, run.attemptId, run.recoveredDispatch?.attemptId, run.recoveredDispatch?.operationId])
      .filter(id => id !== undefined);
    const originalIds = new Set(nativeIds(source.turns));
    if (nativeIds(child.turns).some(id => originalIds.has(id))) throw new Error("A replacement must own its new native Run, queue item and Attempt.");
    checkReplacedAttempt(source, child, allowed);
    superseded.add(sourceIndex);
  }
  return superseded;
}
