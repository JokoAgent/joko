import { toJson, type JsonValue } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { InteractionKind, InteractionService, InteractionState, PlanReviewRequestSchema, RunState, type Run } from "@joko/contracts";
import type { StandaloneTaskConnection } from "./standalone-task-connection.js";

export function assertStandalonePlanMode(backendId: string, enabled: boolean | undefined): void {
  if (enabled && backendId !== "codex" && backendId !== "claude-code") throw new Error("Standalone Plan mode requires the Codex or Claude Code Backend.");
}

export interface StandalonePlanReview {
  readonly interactionId: string;
  readonly generation: string;
  readonly runState: string;
  readonly request: JsonValue;
}

export async function readStandalonePlanReview(connection: Pick<StandaloneTaskConnection, "transport" | "options">,
  scope: { sessionId: string; backendId: string; targetId: string }, run: Run, signal: AbortSignal): Promise<StandalonePlanReview | undefined> {
  if (run.sessionId !== scope.sessionId || run.backendId !== scope.backendId || run.targetId !== scope.targetId || !run.activeAttemptId) return;
  const attempt = run.attempts.find(item => item.runId === run.runId && item.attemptId === run.activeAttemptId);
  if (!attempt?.generation) return;
  const { interactions } = await createClient(InteractionService, connection.transport).listInteractions({ sessionId: scope.sessionId, runId: run.runId,
    state: InteractionState.PENDING, kind: InteractionKind.PLAN_REVIEW }, { ...connection.options, signal });
  const review = interactions.find(item => item.sessionId === scope.sessionId && item.backendId === scope.backendId && item.targetId === scope.targetId
    && item.runId === run.runId && item.attemptId === attempt.attemptId && item.generation === attempt.generation
    && item.state === InteractionState.PENDING && item.kind === InteractionKind.PLAN_REVIEW && item.request.case === "planReview");
  if (!review?.interactionId || review.request.case !== "planReview") return;
  return { interactionId: review.interactionId, generation: review.generation.toString(), runState: RunState[run.state],
    request: toJson(PlanReviewRequestSchema, review.request.value) };
}
