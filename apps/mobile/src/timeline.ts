import { InteractionKind, InteractionState, MessageRole, readDocumentOutput, readPiGeneratedImages, RetryState, RunState, ToolCallState, type Event, type PartnerPrivateMessageOrigin, type PlanReviewDecisionKind,
  type Run, type RunUsageSummary, type TaskMessageOrigin, type ToolCall } from "@joko/contracts";
import { projectPartnerLearningFeedback, type PartnerLearningFeedbackView } from "@joko/contracts";
import { projectPartnerSessionTaskReceipt, type PartnerSessionTaskReceiptView } from "@joko/contracts";
import { assistantStreamAttempt, codexSamplingInterruptedMessageId, isAssistantStreamBlock } from "@joko/contracts";
import { codexRetryProgressKind, type RetryChangedEvent } from "@joko/contracts";
import { mobileInputSummary, mobileVisibleSelectionQuoteText } from "./mobile-composer-document";
import { readTaskMessageSource, sessionHistoryDisplayInput, taskParticipantDisplayName } from "@joko/contracts";
import { normalizeMobileReplyQuote, type MobilePartnerReplyQuote, normalizeMobileTodoQuote, type MobilePartnerTodoQuote } from './mobile-composer-document';
import { mobileTimelineContent, mobileTimelineContentSourceKey, mobileTimelineToolMediaEvents } from "./mobile-timeline-content";
import { projectMobileToolCall, mobileToolCallScopeKey, mobileToolCallCompleted, type MobileToolCallView } from "./mobile-tool-call";
import {
  mobileImageGalleryPageSummary,
  mobileTimelineGalleryPages,
  type MobileImageGalleryPageSummary
} from "./mobile-image-gallery";
import {
  mobileTimelineArtifacts,
  type MobileTimelineArtifact
} from "./mobile-timeline-artifacts";
import { mobileEventTimestamp, mobileMessageEventScope, mobileMessageScope, mobileThinkingViews,
  type MobileThinkingView } from "./mobile-thinking-projection";
import type { MobileInlinePlan } from "./mobile-plan-projection";
import { mobileObjectiveDisplayText, projectMobileObjectiveLifecycle, type MobileObjectiveLifecycle } from "./mobile-objective";
import { mobileCollaborationDispatch, mobileCollaborationReport, type MobileCollaborationMessage } from "./mobile-collaboration-timeline";

export type MobileTimelineMessagePart =
  | { readonly kind: "text"; readonly contentIndex: number; readonly text: string }
  | { readonly kind: "thinking"; readonly contentIndex: number; readonly thinking: MobileThinkingView }
  | { readonly kind: "image"; readonly contentIndex: number; readonly image: MobileImageGalleryPageSummary }
  | { readonly kind: "artifact"; readonly contentIndex: number; readonly artifact: MobileTimelineArtifact };

/** A display and navigation hint. The Partner service must authorize every open. */
export interface MobilePartnerPrivatePreviewCandidate {
  readonly threadId: string;
  readonly targetPartnerId: string;
  readonly targetName: string;
  readonly preview?: string;
}

export interface TimelineRow {
  readonly replyQuote?: MobilePartnerReplyQuote;
  readonly todoQuote?: MobilePartnerTodoQuote;
  readonly mcpApp?: import("@joko/contracts").McpAppCard;
  readonly extensionCard?: import("@joko/contracts").ExtensionCard;
  readonly assistantPresentationCard?: import("@joko/contracts").ExtensionCard;
  readonly partnerTaskReceipt?: PartnerSessionTaskReceiptView;
  readonly learning?: PartnerLearningFeedbackView;
  readonly assistantBodyPresent?: boolean;
  readonly runtimeHandoff?: Omit<import("@joko/contracts").RuntimeHandoffEvent, "$typeName">;
  readonly externalHistoryImportBoundary?: import("@joko/contracts").ExternalHistoryImportBoundaryEvent;
  readonly id: string;
  readonly label: string;
  readonly text: string;
  readonly sequence: bigint;
  readonly eventId: string;
  readonly kind: "user" | "assistant" | "system" | "tool" | "status" | "error" | "activity";
  readonly completed: boolean;
  readonly samplingInterrupted?: boolean;
  /** Exact durable send identity; present only on canonical accepted user input. */
  readonly operationId?: string;
  readonly queueItemId?: string;
  /** Page-local presentation only; never sourced from or written to durable events. */
  readonly optimistic?: boolean;
  readonly pendingSend?: import("./mobile-pending-send").MobilePendingSendProgress;
  readonly quoteSource?: {
    readonly sourceMessageId: string;
    readonly sourceEventId: string;
    readonly text: string;
  };
  readonly images?: readonly MobileImageGalleryPageSummary[];
  readonly artifacts?: readonly MobileTimelineArtifact[];
  readonly partnerPrivatePreview?: MobilePartnerPrivatePreviewCandidate;
  readonly tool?: MobileToolCallView;
  /** Ordered presentation remains inside this canonical message and keeps its actions. */
  readonly messageParts?: readonly MobileTimelineMessagePart[];
  readonly ownerScope?: string;
  readonly runScope?: string;
  readonly startedAtMs?: number;
  readonly lastActivityAtMs?: number;
  readonly turnFinal?: boolean;
  readonly memoryRunId?: string;
  readonly dispatchAttemptId?: string;
  readonly compactBoundary?: boolean;
  readonly workActivity?: boolean;
  readonly workStreaming?: boolean;
  readonly persistentTask?: boolean;
  readonly answerSequence?: bigint;
  readonly completionCursor?: bigint;
  readonly internalInput?: boolean;
  /** Original public input for copy/share; visual folding and pasted-text previews do not rewrite it. */
  readonly sourceText?: string;
  /** Public copy projection; attachment names retain image-then-file ordering. */
  readonly copySource?: { readonly body: string; readonly secondaryBody?: string; readonly attachmentNames: readonly string[] };
  readonly messageLinkBody?: string;
  readonly automationOrigin?: { readonly scheduleId: string; readonly scheduleName?: string; readonly runId?: string };
  readonly partnerPrivateOrigin?: PartnerPrivateMessageOrigin;
  /** A durable Run outcome, distinct from a completed message segment. */
  readonly runOutcome?: "completed" | "failed" | "stopped";
  /** Retain an owned collaboration delivery even when its technical tool is hidden. */
  readonly partnerDelivery?: boolean;
  readonly runStopped?: boolean;
  /** The exact latest plan edge places its structural card without changing this row's raw cursor. */
  readonly planSequence?: bigint;
  readonly plan?: MobileInlinePlan;
  readonly planReview?: { readonly decision: PlanReviewDecisionKind; readonly summary: string; readonly feedback: string };
  readonly objectiveLifecycle?: MobileObjectiveLifecycle;
  readonly collaboration?: MobileCollaborationMessage;
  readonly taskMessageOrigin?: TaskMessageOrigin;
  readonly modelSubstitution?: { readonly selectedModelId: string; readonly actualModelId: string };
  readonly usage?: import("@joko/contracts").Usage;
  readonly usageIsEstimate?: boolean;
  readonly usageCostComplete?: boolean;
  readonly usageTokensComplete?: boolean;
}

const PARTNER_PRIVATE_TOOL_NAMES = new Set([
  "mcp__joko_partners__send_private_message",
  "mcp__joko_28e1bfbb33986d6789e0c720__send_private_message"
]);
const PARTNER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const PARTNER_AVATAR = /^[a-z][a-z0-9-]{0,31}$/u;
const FORBIDDEN_INLINE = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const FORBIDDEN_MULTILINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

export function mobileCodexReconnect(events: readonly Event[], sessionId: string | undefined, nativeGeneration: bigint | undefined,
  cursorGeneration: bigint | undefined, runs: readonly Run[]): { attempt: number; maxAttempts: number; backoff?: "capacity" | "rate-limit" } | undefined {
  if (!sessionId || nativeGeneration === undefined || cursorGeneration === undefined) return undefined;
  const currentRuns = new Map(runs.filter(run => run.sessionId === sessionId).map(run => [run.runId, run]));
  const latestRetry = new Map<string, { retry: RetryChangedEvent; sequence: bigint }>();
  const terminal = new Map<string, bigint>();
  for (const event of events) {
    const { identity, cursor } = event;
    if (identity?.sessionId !== sessionId || identity.generation !== nativeGeneration || cursor?.generation !== cursorGeneration) continue;
    const kind = event.payload?.kind;
    if (kind?.case === "runChanged") {
      const run = kind.value.run;
      if (run?.sessionId === sessionId && run.runId === identity.runId
        && (run.version?.revision?.value ?? 0n) > (currentRuns.get(run.runId)?.version?.revision?.value ?? -1n)) {
        currentRuns.set(run.runId, run);
      }
      continue;
    }
    if (kind?.case !== "retryChanged" && kind?.case !== "runDone" && kind?.case !== "runAborted" && kind?.case !== "terminalError") continue;
    const scope = assistantStreamAttempt(event);
    if (!scope) continue;
    if (kind.case === "retryChanged") {
      if (codexRetryProgressKind(kind.value.error?.code) && kind.value.runId === identity.runId
        && kind.value.attemptId === identity.attemptId && cursor.sequence > (latestRetry.get(scope)?.sequence ?? -1n)) {
        latestRetry.set(scope, { retry: kind.value, sequence: cursor.sequence });
      }
    } else if (cursor.sequence > (terminal.get(scope) ?? -1n)) terminal.set(scope, cursor.sequence);
  }
  let newest = -1n;
  let progress: ReturnType<typeof mobileCodexReconnect>;
  for (const [scope, { retry, sequence }] of latestRetry) {
    if (sequence <= newest || sequence <= (terminal.get(scope) ?? -1n)) continue;
    const { runId, attemptId, state, attemptNumber, maxAttempts } = retry;
    const run = currentRuns.get(runId);
    if (state === RetryState.WAITING && attemptNumber > 0 && maxAttempts !== undefined && maxAttempts >= attemptNumber
      && run?.activeAttemptId === attemptId && [RunState.RUNNING, RunState.WAITING, RunState.RETRYING].includes(run.state)) {
      newest = sequence;
      const kind = codexRetryProgressKind(retry.error?.code);
      progress = { attempt: attemptNumber, maxAttempts, ...(kind === "capacity" || kind === "rate-limit" ? { backoff: kind } : {}) };
    }
  }
  return progress;
}

export function timelineRows(events: readonly Event[], sessionStreaming = false, runs: readonly Run[] = [],
  sharedParticipantLabel = "Shared participant"): TimelineRow[] {
  const byId = new Map<string, TimelineRow>();
  const toolStarts = new Map<string, Event[]>();
  const acceptedUserInputs = new Set<string>();
  const assistantStreams = new Map<string, Set<string>>();
  const unique = new Map(events.map((event) => [event.eventId, event]));
  const ordered = [...unique.values()].sort((a, b) => (a.cursor?.sequence ?? 0n) < (b.cursor?.sequence ?? 0n) ? -1
    : (a.cursor?.sequence ?? 0n) > (b.cursor?.sequence ?? 0n) ? 1 : 0);
  for (const event of ordered) {
    const kind = event.payload?.kind;
    const sequence = event.cursor?.sequence ?? 0n;
    if (!kind?.case) continue;
    if (kind.case === "retryChanged" && codexRetryProgressKind(kind.value.error?.code)) continue;
    switch (kind.case) {
      case "partnerSessionTaskReceipt": {
        const receipt = projectPartnerSessionTaskReceipt(kind.value);
        const owner = event.identity?.sessionId;
        if (!owner || receipt === undefined || receipt.taskSessionId === owner) break;
        byId.set(event.eventId, { id: event.eventId, label: receipt.title, text: receipt.result || receipt.error || "",
          kind: "status", completed: true, sequence, eventId: event.eventId, partnerTaskReceipt: receipt });
        break;
      }
      case "extensionCardChanged": {
        const card = kind.value.card;
        if (!card || !card.cardId || card.sessionId !== event.identity?.sessionId) break;
        const previous = byId.get(card.cardId);
        byId.set(card.cardId, { id: card.cardId, label: card.extensionName, text: card.text, kind: "system", completed: true,
          sequence: previous?.sequence ?? sequence, eventId: previous?.eventId ?? event.eventId, extensionCard: card });
        break;
      }
      case "mcpAppChanged": {
        const card = kind.value.card;
        if (!card || !card.cardId || card.sessionId !== event.identity?.sessionId) break;
        const previous = byId.get(card.cardId);
        byId.set(card.cardId, { id: card.cardId, label: card.title, text: card.text, kind: "system", completed: !card.pending,
          sequence: previous?.sequence ?? sequence, eventId: previous?.eventId ?? event.eventId, mcpApp: card });
        break;
      }
      case "sessionChanged":
      case "sessionAttentionChanged":
      case "runtimeCommandsChanged":
      case "runChanged":
      case "queueItemChanged":
      case "thinkingDelta":
        break;
      case "messageStarted": {
        const message = kind.value;
        const collaboration = mobileCollaborationReport(event);
        const origin = taskMessageOrigin(event);
        const automation = automationOrigin(event);
        const internalInput = message.automaticContinuation || message.objectiveContinuation !== undefined
          || message.inputHandoffContinuation !== undefined || message.backgroundCommandContinuation;
        const inputText = message.role === MessageRole.USER && message.userInputAccepted
          && !internalInput && message.partnerPrivateOrigin === undefined
          ? message.userInput?.parts.flatMap(part => part.content.case === "text" ? [part.content.value] : []).join("")
          : undefined;
        if (message.role === MessageRole.USER && message.userInputAccepted) acceptedUserInputs.add(message.messageId);
        const images = mobileTimelineGalleryPages(event).map(mobileImageGalleryPageSummary);
        const copyBody = inputText === undefined ? undefined : message.userInput?.quotesEncoded
          ? mobileVisibleSelectionQuoteText(inputText, []) ?? inputText : inputText;
        byId.set(message.messageId, { id: message.messageId, label: message.role === MessageRole.USER && message.sharedTaskAuthor
          ? taskParticipantDisplayName(message.sharedTaskAuthor, event.identity?.sessionId) ?? sharedParticipantLabel : roleLabel(message.role),
          text: collaboration?.body || mobileInputSummary(sessionHistoryDisplayInput(message), message.userInputAccepted) || "…", sequence, eventId: event.eventId,
          kind: roleKind(message.role), completed: message.role === MessageRole.USER && message.userInputAccepted,
          ...(message.role !== MessageRole.USER ? {} : { internalInput }),
          ...(copyBody === undefined ? {} : { sourceText: copyBody }),
          ...(inputText !== undefined && message.userInput?.quotesEncoded ? {
            messageLinkBody: mobileVisibleSelectionQuoteText(inputText, message.userInput.pastedTextRanges, "message-link") ?? ""
          } : {}),
          ...(copyBody === undefined ? {} : { copySource: { body: copyBody, attachmentNames: [
            ...(message.userInput?.parts.flatMap(part => part.content.case === "image" ? [part.content.value.blob?.fileName] : []) ?? []),
            ...(message.userInput?.parts.flatMap(part => part.content.case === "file" ? [part.content.value.fileName] : []) ?? [])
          ].filter((name): name is string => !!name) } }),
          ...(automation === undefined ? {} : { automationOrigin: automation }),
          ...(message.partnerPrivateOrigin === undefined ? {} : { partnerPrivateOrigin: message.partnerPrivateOrigin }),
          ...(collaboration === undefined ? {} : { collaboration }),
          ...(origin === undefined ? {} : { taskMessageOrigin: origin }),
          ...(message.role === MessageRole.USER && message.userInputAccepted && event.identity?.operationId
            ? { operationId: event.identity.operationId }
            : {}),
          ...(message.role === MessageRole.USER && message.userInputAccepted && event.identity?.queueItemId
            ? { queueItemId: event.identity.queueItemId } : {}),
          ...(message.role === MessageRole.USER && message.userInputAccepted && message.userInput?.replyQuote ? {
            replyQuote: normalizeMobileReplyQuote({ ...message.userInput.replyQuote, generation: message.userInput.replyQuote.generation.toString() })
          } : {}),
          ...(message.role === MessageRole.USER && message.userInputAccepted && message.userInput?.todoQuote ? {
            todoQuote: normalizeMobileTodoQuote({ ...message.userInput.todoQuote, revision: message.userInput.todoQuote.revision.toString() })
          } : {}),
          ...(images.length === 0 ? {} : { images }) });
        break;
      }
      case "textDelta": {
        const { messageId, delta } = kind.value;
        if (!messageId || !delta) break;
        const previous = byId.get(messageId);
        if (previous?.completed || (previous !== undefined && previous.kind !== "assistant")) break;
        byId.set(messageId, previous === undefined
          ? { id: messageId, label: "Assistant", kind: "assistant", text: delta, sequence, eventId: event.eventId, completed: false }
          : { ...previous, text: previous.text === "…" ? delta : previous.text + delta });
        const attempt = isAssistantStreamBlock(messageId) ? assistantStreamAttempt(event) : undefined;
        if (attempt !== undefined) {
          const blocks = assistantStreams.get(attempt) ?? new Set<string>();
          blocks.add(messageId);
          assistantStreams.set(attempt, blocks);
        }
        break;
      }
      case "messageCompleted": {
        const message = kind.value;
        const nativeTool = message.role === MessageRole.ASSISTANT && message.nativeIdentity !== undefined
          && message.blocks.length === 1 && message.blocks[0]?.content.case === "toolCall" ? message.blocks[0].content.value : undefined;
        if (nativeTool !== undefined && /^mcp__joko_[a-f0-9]{24}__/u.test(nativeTool.name)
          && (toolStarts.get(nativeTool.callId) ?? []).some(start => {
            const startPayload = start.payload?.kind;
            const startIdentity = start.identity;
            return startPayload?.case === "toolCallStarted" && startPayload.value.toolCall?.toolId === nativeTool.name
              && startIdentity?.sessionId === event.identity?.sessionId && startIdentity?.backendId === event.identity?.backendId
              && startIdentity?.targetId === event.identity?.targetId && startIdentity?.generation === event.identity?.generation
              && startIdentity?.runId === event.identity?.runId && startIdentity?.attemptId === event.identity?.attemptId
              && start.cursor?.generation === event.cursor?.generation && byId.has(mobileToolCallScopeKey(start) ?? "");
          })) break;
        const previous = byId.get(message.messageId);
        const attempt = message.role === MessageRole.ASSISTANT && message.nativeIdentity === undefined
          && message.blocks.some(block => block.content.case === "text") ? assistantStreamAttempt(event) : undefined;
        if (attempt !== undefined) {
          for (const blockId of assistantStreams.get(attempt) ?? []) {
            if (!byId.get(blockId)?.completed) byId.delete(blockId);
          }
          assistantStreams.delete(attempt);
        }
        const completedGalleryPages = mobileTimelineGalleryPages(event);
        const completedImages = completedGalleryPages.map(mobileImageGalleryPageSummary);
        const artifacts = mobileTimelineArtifacts(event).filter((artifact) => !completedGalleryPages.some((page) =>
          "eventId" in page.source && page.source.kind !== "diagram"
          && mobileTimelineContentSourceKey(page.source) === mobileTimelineContentSourceKey(artifact.source)));
        const images = message.role === MessageRole.USER && acceptedUserInputs.has(message.messageId)
          && previous?.images && previous.images.length > 0
          ? previous.images
          : completedImages;
        const blocks = message.blocks.flatMap((block) => block.content.case === "text" ? [message.role === MessageRole.ASSISTANT ? mobileObjectiveDisplayText(block.content.value) : block.content.value]
          : block.content.case === "image" ? ["[Image]"] : block.content.case === "artifact" ? ["[Artifact]"]
            : block.content.case === "toolCall" ? ["[Tool call]"] : []);
        const acceptedInput = message.role === MessageRole.USER && acceptedUserInputs.has(message.messageId)
          ? previous?.text
          : undefined;
        const copySource = previous?.copySource ?? (message.role === MessageRole.USER ? {
          body: message.blocks.flatMap(block => block.content.case === "text" ? [block.content.value] : []).join("\n"),
          attachmentNames: [
            ...message.blocks.flatMap(block => block.content.case === "image" ? [block.content.value.blob?.fileName] : []),
            ...message.blocks.flatMap(block => block.content.case === "artifact" ? [block.content.value.blob?.fileName] : [])
          ].filter((name): name is string => !!name)
        } : undefined);
        const quoteText = message.role === MessageRole.ASSISTANT && message.blocks.length > 0
          && message.blocks.every((block) => block.content.case === "text")
          ? mobileObjectiveDisplayText(message.blocks.map((block) => block.content.case === "text" ? block.content.value : "").join("\n"))
          : undefined;
        const messageLinkBody = message.role === MessageRole.ASSISTANT && quoteText === undefined
          ? message.blocks.flatMap(block => block.content.case === "text" ? [mobileObjectiveDisplayText(block.content.value)] : []).join("\n")
          : previous?.messageLinkBody;
        byId.set(message.messageId, { id: message.messageId, label: message.role === MessageRole.USER && message.sharedTaskAuthor
          ? taskParticipantDisplayName(message.sharedTaskAuthor, event.identity?.sessionId) ?? sharedParticipantLabel : previous?.label || roleLabel(message.role),
          text: acceptedInput || blocks.join("\n") || previous?.text || "Completed", sequence: previous?.sequence ?? sequence,
          eventId: event.eventId, kind: roleKind(message.role), completed: true,
          completionCursor: sequence,
          ...(message.role !== MessageRole.ASSISTANT ? {} : { assistantBodyPresent: message.blocks.some(block => block.content.case === "text" && !!block.content.value.trim()) }),
          ...messageTurnUsage(event, message.turnUsage),
          ...(message.role !== MessageRole.ASSISTANT || message.modelSubstitution === undefined
            || message.modelSubstitution.selectedModelId === message.modelSubstitution.actualModelId
            || [message.modelSubstitution.selectedModelId, message.modelSubstitution.actualModelId].some(value => !value || value.length > 256 || FORBIDDEN_INLINE.test(value))
            ? {} : { modelSubstitution: message.modelSubstitution }),
          ...(message.role !== MessageRole.ASSISTANT || message.learning === undefined ? {} : { learning: projectPartnerLearningFeedback(message.learning) }),
          ...(previous?.internalInput === undefined ? {} : { internalInput: previous.internalInput }),
          ...(previous?.sourceText === undefined ? {} : { sourceText: previous.sourceText }),
          ...(copySource === undefined ? {} : { copySource }),
          ...(messageLinkBody === undefined ? {} : { messageLinkBody }),
          ...(previous?.automationOrigin === undefined ? {} : { automationOrigin: previous.automationOrigin }),
          ...(previous?.collaboration === undefined ? {} : { collaboration: previous.collaboration }),
          ...(previous?.taskMessageOrigin === undefined ? {} : { taskMessageOrigin: previous.taskMessageOrigin }),
          ...((message.partnerPrivateOrigin ?? previous?.partnerPrivateOrigin) === undefined ? {}
            : { partnerPrivateOrigin: message.partnerPrivateOrigin ?? previous?.partnerPrivateOrigin }),
          ...(previous?.operationId === undefined ? {} : { operationId: previous.operationId }),
          ...(previous?.queueItemId === undefined ? {} : { queueItemId: previous.queueItemId }),
          ...(quoteText?.trim() ? { quoteSource: {
            sourceMessageId: message.messageId,
            sourceEventId: event.eventId,
            text: quoteText
          } } : {}),
          ...(images.length === 0 ? {} : { images }),
          ...(artifacts.length === 0 ? {} : { artifacts }) });
        break;
      }
      case "partnerLearningChanged": {
        const changed = kind.value;
        const previous = byId.get(changed.messageId);
        if (!previous || previous.kind !== "assistant" || !previous.completed || previous.eventId !== changed.completionEventId) break;
        const completion = unique.get(changed.completionEventId);
        if (!completion || completion.identity?.sessionId !== event.identity?.sessionId
          || completion.cursor?.generation !== event.cursor?.generation) break;
        const learning = projectPartnerLearningFeedback(changed.feedback);
        if (learning && (previous.learning?.revision ?? 0n) >= learning.revision) break;
        byId.set(previous.id, { ...previous, learning });
        break;
      }
      case "assistantMessagePresentationChanged": {
        const update = kind.value, previous = byId.get(update.messageId);
        if (!previous || previous.kind !== "assistant" || !previous.completed || previous.eventId !== update.completionEventId
          || !update.text.trim() || update.card !== undefined && update.card.sessionId !== event.identity?.sessionId) break;
        const completion = unique.get(update.completionEventId);
        if (!completion || completion.identity?.sessionId !== event.identity?.sessionId
          || completion.cursor?.generation !== event.cursor?.generation) break;
        let replaceText = update.card === undefined;
        const parts = previous.messageParts?.flatMap<MobileTimelineMessagePart>(part => {
          if (part.kind !== "text") return [part];
          if (!replaceText) return [];
          replaceText = false;
          return [{ ...part, text: update.text }];
        });
        byId.set(previous.id, { ...previous, text: update.text,
          ...(update.card === undefined ? {} : { assistantPresentationCard: update.card }),
          ...(parts === undefined && update.card === undefined ? {} : { messageParts: parts ?? [] }) });
        break;
      }
      case "runtimeHandoff":
        if (kind.value.fromBackendId && kind.value.toBackendId && kind.value.modelId) byId.set(event.eventId, {
          id: event.eventId, label: "Execution changed", text: `${kind.value.fromBackendId} → ${kind.value.toBackendId} · ${kind.value.modelId}`,
          sequence, eventId: event.eventId, kind: "system", completed: true, runtimeHandoff: kind.value });
        break;
      case "externalHistoryImportBoundary":
        if (kind.value.sourceLabel.trim()) byId.set(event.eventId, {
          id: event.eventId, label: kind.value.sourceLabel, text: "", sequence, eventId: event.eventId,
          kind: "system", completed: true, externalHistoryImportBoundary: kind.value });
        break;
      case "statusStream": {
        const interruptedId = codexSamplingInterruptedMessageId(kind.value);
        if (interruptedId !== undefined) {
          const previous = byId.get(interruptedId);
          const origin = previous === undefined ? undefined : unique.get(previous.eventId);
          const attempt = assistantStreamAttempt(event);
          if (previous?.kind === "assistant" && !previous.completed && origin !== undefined
            && attempt !== undefined && assistantStreamAttempt(origin) === attempt) {
            byId.set(interruptedId, { ...previous, samplingInterrupted: true });
          }
          break;
        }
        byId.set(event.eventId, { id: event.eventId, label: "Status", text: kind.value.label + (kind.value.detail ? ` · ${kind.value.detail}` : ""), sequence, eventId: event.eventId, kind: "status", completed: false });
        break;
      }
      case "objectiveLifecycle": {
        const lifecycle = projectMobileObjectiveLifecycle(kind.value);
        if (lifecycle) byId.set(event.eventId, { id: event.eventId, label: "Objective", text: [lifecycle.text, lifecycle.reason].filter(Boolean).join("\n"),
          sequence, eventId: event.eventId, kind: "system", completed: true, objectiveLifecycle: lifecycle });
        break;
      }
      case "recoverableError":
      case "terminalError":
        byId.set(event.eventId, { id: event.eventId, label: "Error", text: kind.value.error?.message || "The task reported an error.", sequence, eventId: event.eventId, kind: "error", completed: false });
        break;
      case "toolCallStarted":
      case "toolCallUpdated":
      case "toolCallCompleted": {
        if (readDocumentOutput(event) !== undefined) break;
        const callId = kind.value.toolCall?.toolCallId ?? "";
        if (kind.case === "toolCallStarted" && callId) toolStarts.set(callId, [...(toolStarts.get(callId) ?? []), event]);
        const scopeKey = mobileToolCallScopeKey(event);
        if (scopeKey === undefined) {
          byId.set(event.eventId, { id: event.eventId, label: "Tool", text: "Tool call unavailable",
            sequence, eventId: event.eventId, kind: "tool", completed: false });
          break;
        }
        const previous = byId.get(scopeKey);
        const tool = projectMobileToolCall(event, previous?.tool)!;
        if (previous?.tool === tool) break;
        const candidate = kind.case === "toolCallCompleted" ? partnerPrivatePreview(event, toolStarts.get(callId) ?? []) : undefined;
        const collaboration = mobileCollaborationDispatch(tool);
        byId.set(tool.scopeKey, { id: tool.scopeKey, label: "Tool", text: tool.name,
          sequence: previous?.sequence ?? sequence, eventId: event.eventId, kind: "tool", completed: mobileToolCallCompleted(tool), tool,
          ...(candidate === undefined ? {} : { partnerPrivatePreview: candidate }) });
        if (collaboration) byId.set(tool.scopeKey, { ...byId.get(tool.scopeKey)!, collaboration, persistentTask: true });
        break;
      }
      case "runDone":
        byId.set(event.eventId, { id: event.eventId, label: "Run", text: "Run finished", sequence, eventId: event.eventId, kind: "activity", completed: false });
        break;
      case "runAborted":
        byId.set(event.eventId, { id: event.eventId, label: "Run", text: "Run stopped", sequence, eventId: event.eventId,
          kind: "activity", completed: true, runStopped: true });
        break;
      case "interactionChanged": {
        const interaction = kind.value.interaction;
        const resolution = interaction?.resolution;
        if (interaction?.backendId === "claude-code" && interaction.request.case === "planReview"
          && interaction.kind === InteractionKind.PLAN_REVIEW && interaction.state === InteractionState.RESOLVED
          && interaction.interactionId && event.identity?.sessionId && interaction.sessionId === event.identity.sessionId
          && interaction.backendId === event.identity.backendId && interaction.targetId === event.identity.targetId
          && interaction.runId === event.identity.runId && interaction.attemptId === event.identity.attemptId
          && interaction.generation === event.identity.generation && resolution?.decision.case === "planReview"
          && interaction.request.value.allowedDecisions.includes(resolution.decision.value.decision)) {
          const { decision, feedback } = resolution.decision.value;
          const lines = interaction.request.value.markdown.split("\n").map(line => line.trim()).filter(Boolean);
          const summary = lines.slice(0, 3).join("\n") + (lines.length > 3 ? "\n…" : "");
          const text = feedback || summary;
          const id = JSON.stringify(["plan-review", interaction.sessionId, interaction.generation.toString(), interaction.interactionId]);
          const previous = byId.get(id);
          byId.set(id, { id, label: interaction.request.value.title, text, sequence: previous?.sequence ?? sequence, eventId: previous?.eventId ?? event.eventId,
            kind: "activity", completed: true, planReview: { decision, feedback, summary } });
          break;
        }
        byId.set(event.eventId, { id: event.eventId, label: "Activity", text: "interaction Changed", sequence, eventId: event.eventId, kind: "activity", completed: false });
        break;
      }
      case "artifactProduced":
      case "imageProduced": {
        if (kind.case === "artifactProduced" && kind.value.embeddedInExtensionCard) break;
        const media = timelineMedia([event]);
        if (media.images?.length || media.artifacts?.length) byId.set(event.eventId, {
          id: event.eventId, label: kind.case === "imageProduced" ? "Image" : "File", text: "",
          sequence, eventId: event.eventId, kind: "activity", completed: true, ...media
        });
        break;
      }
      default:
        byId.set(event.eventId, { id: event.eventId, label: "Activity", text: kind.case.replace(/([A-Z])/g, " $1").trim(), sequence, eventId: event.eventId, kind: "activity", completed: false });
    }
  }
  const toolMediaEvents = mobileTimelineToolMediaEvents(ordered);
  const assistantImageKeys = new Set<string>();
  for (const row of byId.values()) {
    if (row.kind !== "assistant" || !row.images?.length) continue;
    const source = unique.get(row.eventId);
    const scope = source && assistantStreamAttempt(source);
    if (!source || !scope) continue;
    for (const page of mobileTimelineGalleryPages(source)) {
      if (row.images.some(image => image.pageId === page.pageId)) {
        assistantImageKeys.add(JSON.stringify([scope, page.blob.blobId, page.sha256Hex]));
      }
    }
  }
  const toolBlobs = new Set<string>();
  for (const [scopeKey, mediaEvents] of toolMediaEvents) {
    const row = byId.get(scopeKey);
    if (row?.tool) {
      const media = timelineMedia(mediaEvents);
      // A terminal result replaces the earlier tool media in this tool's projection.
      const terminal = mediaEvents.length === 1 ? mediaEvents[0] : undefined;
      const generated = terminal ? readPiGeneratedImages(terminal) : [];
      if (terminal && generated.length > 0) {
        const generatedIds = new Set(generated.map(blob => blob.blobId));
        const pages = mobileTimelineGalleryPages(terminal).filter(page => generatedIds.has(page.blob.blobId));
        const moved = new Set(pages.map(page => page.pageId));
        byId.set(scopeKey, { ...row, ...media, images: media.images?.filter(image => !moved.has(image.pageId)) });
        const scope = assistantStreamAttempt(terminal);
        const visible = pages.filter(page => !assistantImageKeys.has(JSON.stringify([scope, page.blob.blobId, page.sha256Hex])));
        if (visible.length > 0) byId.set(terminal.eventId, {
          id: terminal.eventId, label: "Image", text: "", sequence: terminal.cursor!.sequence,
          eventId: terminal.eventId, kind: "activity", completed: true, images: visible.map(mobileImageGalleryPageSummary)
        });
      } else byId.set(scopeKey, { ...row, ...media });
    }
    for (const mediaEvent of mediaEvents) for (const content of mobileTimelineContent(mediaEvent)) {
      const call = mediaEvent.payload?.kind;
      const runId = call?.case === "toolCallStarted" || call?.case === "toolCallUpdated" || call?.case === "toolCallCompleted"
        ? call.value.toolCall?.runId ?? "" : "";
      toolBlobs.add(JSON.stringify([mediaEvent.identity?.sessionId, runId, content.blob.blobId, content.blob.sha256Hex]));
    }
  }
  for (const event of ordered) if (event.payload?.kind.case === "artifactProduced") {
    const artifact = event.payload.kind.value.artifact;
    if (artifact?.blob && toolBlobs.has(JSON.stringify([artifact.sessionId, artifact.runId, artifact.blob.blobId, artifact.blob.sha256Hex]))) {
      byId.delete(event.eventId);
    }
  }
  const usageRuns = new Map<string, { run: Run; event?: Event }>();
  for (const run of runs) if (run.runId && run.sessionId && (run.version?.revision?.value ?? 0n) > 0n) {
    const key = JSON.stringify([run.sessionId, run.runId]);
    if ((usageRuns.get(key)?.run.version?.revision?.value ?? 0n) <= run.version!.revision!.value) usageRuns.set(key, { run });
  }
  for (const event of ordered) {
    if (event.payload?.kind.case !== "runChanged") continue;
    const run = event.payload.kind.value.run;
    if (!run?.runId || !run.sessionId || run.runId !== event.identity?.runId || run.sessionId !== event.identity.sessionId
      || (run.version?.revision?.value ?? 0n) <= 0n) continue;
    const source = unique.get(run.usage?.completionEventId ?? "") ?? ordered.find(candidate =>
      candidate.payload?.kind.case === "messageCompleted" && candidate.identity?.runId === run.runId && candidate.identity.sessionId === run.sessionId
      && candidate.cursor?.generation === event.cursor?.generation && candidate.identity.generation === event.identity?.generation);
    if (!source || source.identity?.runId !== run.runId || source.identity.sessionId !== run.sessionId
      || source.payload?.kind.case !== "messageCompleted"
      || source.eventId === run.usage?.completionEventId && source.payload.kind.value.messageId !== run.usage.messageId
      || event.cursor?.generation !== source.cursor?.generation || event.identity.generation !== source.identity.generation) continue;
    const key = JSON.stringify([run.sessionId, run.runId]);
    const previous = usageRuns.get(key);
    const priorRevision = previous?.run.version?.revision?.value ?? 0n;
    if (priorRevision > run.version!.revision!.value || previous !== undefined && previous.event === undefined
      && priorRevision === run.version!.revision!.value) continue;
    usageRuns.set(key, { run, event });
  }
  for (const { run, event } of usageRuns.values()) {
    const summary = run.usage;
    if (!summary?.messageId || !summary.completionEventId) continue;
    for (const row of byId.values()) {
      const source = unique.get(row.eventId);
      if (row.kind !== "assistant" || !row.completed || source?.identity?.runId !== run.runId || source.identity.sessionId !== run.sessionId
        || event && (event.cursor?.generation !== source.cursor?.generation || event.identity?.generation !== source.identity.generation)) continue;
      if (row.eventId !== summary.completionEventId || row.id !== summary.messageId) byId.set(row.id,
        { ...row, usage: undefined, usageIsEstimate: undefined, usageCostComplete: undefined, usageTokensComplete: undefined });
    }
    const row = byId.get(summary.messageId);
    const source = row && unique.get(row.eventId);
    if (row?.kind !== "assistant" || !row.completed || row.eventId !== summary.completionEventId
      || source?.identity?.runId !== run.runId || source?.identity?.sessionId !== run.sessionId
      || event && (event.cursor?.generation !== source.cursor?.generation || event.identity?.generation !== source.identity.generation)) continue;
    byId.set(row.id, { ...row, ...messageTurnUsage(source, summary) });
  }
  attachThinkingParts(byId, ordered, sessionStreaming);
  return [...byId.values()].sort((a, b) => a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : a.id.localeCompare(b.id));
}

function messageTurnUsage(event: Event, summary: RunUsageSummary | undefined): Pick<TimelineRow, "usage" | "usageIsEstimate" | "usageCostComplete" | "usageTokensComplete"> {
  const message = event.payload?.kind;
  const usage = summary?.usage;
  if (message?.case !== "messageCompleted" || message.value.role !== MessageRole.ASSISTANT
    || !event.identity?.sessionId || !event.identity.runId || !event.eventId || !message.value.messageId
    || !summary || summary.messageId !== message.value.messageId || summary.completionEventId !== event.eventId
    || typeof summary.estimated !== "boolean" || typeof summary.costComplete !== "boolean" || typeof summary.tokensComplete !== "boolean" || !usage
    || [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.totalTokens]
      .some(value => typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn)
    || typeof usage.costMicros !== "bigint" || usage.costMicros < 0n || usage.costMicros > 0x7fffffffffffffffn
    || typeof usage.currencyCode !== "string" || usage.currencyCode !== "" && !/^[A-Z]{3}$/u.test(usage.currencyCode)
    || usage.currencyCode === "" && (usage.costMicros !== 0n || summary.costComplete)) return {};
  return { usage, usageIsEstimate: summary.estimated, usageCostComplete: summary.costComplete, usageTokensComplete: summary.tokensComplete };
}

function attachThinkingParts(rows: Map<string, TimelineRow>, ordered: readonly Event[], sessionStreaming: boolean): void {
  const events = new Map(ordered.map((event) => [event.eventId, event]));
  const views = mobileThinkingViews(ordered, sessionStreaming);
  const byMessage = new Map<string, MobileThinkingView[]>();
  const textParts = new Map<string, Map<number, string>>();
  const starts = new Map<string, number>();
  const stoppedRuns = new Set<string>();
  const outcomes = new Map<string, NonNullable<TimelineRow["runOutcome"]>>();
  const sealedMessages = new Set<string>();
  for (const view of views) byMessage.set(view.messageScope, [...(byMessage.get(view.messageScope) ?? []), view]);
  for (const event of ordered) {
    const scope = mobileMessageEventScope(event);
    const kind = event.payload?.kind;
    if (!scope || !kind?.case) continue;
    if (kind.case === "runDone" || kind.case === "runAborted" || kind.case === "terminalError") {
      if (event.identity?.runId) {
        stoppedRuns.add(scope.runScope);
        outcomes.set(scope.runScope, kind.case === "runDone" ? "completed" : kind.case === "runAborted" ? "stopped" : "failed");
      }
    }
    if (kind.case === "messageStarted") {
      const at = mobileEventTimestamp(event);
      if (at !== undefined) starts.set(mobileMessageScope(scope, kind.value.messageId), at);
    }
    if (kind.case === "messageCompleted") sealedMessages.add(mobileMessageScope(scope, kind.value.messageId));
    if (kind.case !== "textDelta" || !Number.isSafeInteger(kind.value.contentIndex) || kind.value.contentIndex < 0) continue;
    const key = mobileMessageScope(scope, kind.value.messageId);
    if (sealedMessages.has(key) || stoppedRuns.has(scope.runScope)) continue;
    const parts = textParts.get(key) ?? new Map<number, string>();
    parts.set(kind.value.contentIndex, (parts.get(kind.value.contentIndex) ?? "") + kind.value.delta);
    textParts.set(key, parts);
  }
  // A window can start inside a message. Thinking deltas still own the real message ID.
  for (const view of views) if (!view.completed && !rows.has(view.messageId)) rows.set(view.messageId, {
    id: view.messageId, label: "Assistant", text: "", kind: "assistant", eventId: view.eventId,
    sequence: view.sequence, completed: false
  });
  for (const [id, row] of rows) {
    const event = events.get(row.eventId);
    const scope = event && mobileMessageEventScope(event);
    if (!event || !scope) continue;
    const messageKey = mobileMessageScope(scope, id);
    const thinking = byMessage.get(messageKey) ?? [];
    const parts: MobileTimelineMessagePart[] = [];
    const payload = event.payload?.kind;
    if (row.kind === "assistant" && payload?.case === "messageCompleted" && payload.value.blocks.length > 0
      && payload.value.blocks.every((block) => block.content.case === "thinking") && thinking.length === 0) {
      rows.delete(id);
      continue;
    }
    if (row.kind === "assistant" && thinking.length) {
      if (payload?.case === "messageCompleted") {
        const pages = mobileTimelineGalleryPages(event);
        for (let contentIndex = 0; contentIndex < payload.value.blocks.length; contentIndex++) {
          const block = payload.value.blocks[contentIndex]!;
          if (block.content.case === "thinking") {
            const view = thinking.find((item) => item.contentIndex === contentIndex);
            if (view) parts.push({ kind: "thinking", contentIndex, thinking: view });
          } else if (block.content.case === "text") parts.push({ kind: "text", contentIndex,
            text: mobileObjectiveDisplayText(block.content.value) });
          else if (block.content.case === "image" || block.content.case === "artifact") {
            const page = pages.find((item) => item.source.kind === "timeline" && item.source.contentIndex === contentIndex);
            const artifact = row.artifacts?.find((item) => item.source.kind === "timeline" && item.source.contentIndex === contentIndex);
            if (page) parts.push({ kind: "image", contentIndex, image: mobileImageGalleryPageSummary(page) });
            else if (artifact) parts.push({ kind: "artifact", contentIndex, artifact });
            else parts.push({ kind: "text", contentIndex, text: block.content.case === "image" ? "[Image]" : "[Artifact]" });
          } else if (block.content.case === "toolCall") parts.push({ kind: "text", contentIndex, text: "[Tool call]" });
        }
      } else {
        parts.push(...thinking.map((view): MobileTimelineMessagePart => ({ kind: "thinking", contentIndex: view.contentIndex, thinking: view })));
        for (const [contentIndex, text] of textParts.get(messageKey) ?? []) parts.push({ kind: "text", contentIndex, text });
        parts.sort((a, b) => a.contentIndex - b.contentIndex);
      }
    }
    const startedAtMs = starts.get(messageKey) ?? row.tool?.startedAtMs ?? mobileEventTimestamp(event);
    const thoughtOnly = parts.length > 0 && parts.every((part) => part.kind === "thinking" || part.kind === "text" && part.text.trim() === "");
    rows.set(id, { ...row, ownerScope: scope.ownerScope, runScope: scope.runScope,
      ...(row.kind === "assistant" && event.identity?.runId && { memoryRunId: event.identity.runId }),
      ...(row.kind === "assistant" && row.completed && event.payload?.kind.case === "messageCompleted"
        && event.identity?.attemptId && { dispatchAttemptId: event.identity.attemptId }),
      ...(outcomes.has(scope.runScope) ? { runOutcome: outcomes.get(scope.runScope)! } : {}),
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
      ...(mobileEventTimestamp(event) === undefined ? {} : { lastActivityAtMs: mobileEventTimestamp(event) }),
      ...(row.kind === "assistant" && row.completed && stoppedRuns.has(scope.runScope) ? { turnFinal: true } : {}),
      ...(row.kind === "assistant" && row.completed && !thoughtOnly ? { answerSequence: event.cursor!.sequence } : {}),
      ...(payload?.case === "compactionChanged" ? { compactBoundary: true } : {}),
      ...(parts.length ? { messageParts: parts, workActivity: thoughtOnly, workStreaming: thinking.some((view) => view.streaming) } : {})
    });
  }
}

function automationOrigin(event: Event): TimelineRow["automationOrigin"] {
  const payload = event.payload?.kind;
  if (payload?.case !== "messageStarted" || payload.value.role !== MessageRole.USER || !payload.value.userInputAccepted) return undefined;
  const origin = payload.value.automationOrigin;
  if (!origin || !PARTNER_ID.test(origin.scheduleId) || origin.runId !== "" && !PARTNER_ID.test(origin.runId)
    || origin.scheduleName.length > 256 || FORBIDDEN_INLINE.test(origin.scheduleName)) return undefined;
  return { scheduleId: origin.scheduleId, ...(origin.scheduleName ? { scheduleName: origin.scheduleName } : {}),
    ...(origin.runId ? { runId: origin.runId } : {}) };
}

function taskMessageOrigin(event: Event): TaskMessageOrigin | undefined {
  const payload = event.payload?.kind;
  if (payload?.case !== "messageStarted" || payload.value.role !== MessageRole.USER || !payload.value.userInputAccepted) return undefined;
  const origin = payload.value.taskMessageOrigin;
  if (!origin || !readTaskMessageSource(origin)
    || [origin.senderSessionTitle, origin.senderPartnerName].some(text => text !== undefined && (text.length > 256 || FORBIDDEN_INLINE.test(text)))) return undefined;
  return origin;
}

function timelineMedia(events: readonly Event[]): Pick<TimelineRow, "images" | "artifacts"> {
  const pages = events.flatMap(mobileTimelineGalleryPages);
  const imageSources = new Set(pages.flatMap(({ source }) =>
    "eventId" in source && source.kind !== "diagram" ? [mobileTimelineContentSourceKey(source)] : []));
  const seen = new Set<string>();
  const images = pages.filter((page) => {
    const key = JSON.stringify([page.blob.blobId, page.sha256Hex]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(mobileImageGalleryPageSummary);
  const artifacts = events.flatMap(mobileTimelineArtifacts).filter((artifact) => !imageSources.has(mobileTimelineContentSourceKey(artifact.source)));
  return { ...(images.length ? { images } : {}), ...(artifacts.length ? { artifacts } : {}) };
}

function partnerPrivatePreview(event: Event, starts: readonly Event[]): MobilePartnerPrivatePreviewCandidate | undefined {
  const payload = event.payload?.kind;
  if (payload?.case !== "toolCallCompleted") return undefined;
  const call = payload.value.toolCall;
  // Current event projection puts the provider identity in toolId and leaves toolProviderId empty.
  if (!call || !PARTNER_PRIVATE_TOOL_NAMES.has(call.toolId) || call.toolProviderId !== ""
    || call.state !== ToolCallState.SUCCEEDED
    || !event.identity?.sessionId || call.sessionId !== event.identity.sessionId
    || call.result?.truncated || call.result?.completeOutput !== undefined || call.result?.parts.length !== 1) {
    return undefined;
  }
  const content = call.result.parts[0]?.content;
  if (content?.case !== "text" || content.value.length > 4_096) return undefined;
  const result = jsonRecord(content.value);
  const target = asRecord(result?.["target_partner"]);
  const threadId = selectedId(result?.["thread_id"]);
  const messageId = selectedId(result?.["message_id"]);
  const targetPartnerId = selectedId(target?.["id"]);
  const targetName = selectedInlineText(target?.["display_name"], 100);
  const remaining = result?.["remaining_messages"];
  if (!hasOnlyKeys(result, ["thread_id", "message_id", "target_partner", "delivery_status",
    "remaining_messages", "conversation_ended"])
    || !hasOnlyKeys(target, ["id", "display_name", "avatar", "status", "ready"])
    || threadId === undefined || messageId === undefined || targetPartnerId === undefined
    || targetName === undefined || typeof target?.["avatar"] !== "string"
    || !PARTNER_AVATAR.test(target["avatar"])
    || !["active", "archived", "deleted"].includes(String(target["status"]))
    || typeof target["ready"] !== "boolean" || result?.["delivery_status"] !== "delivered"
    || typeof remaining !== "number" || !Number.isInteger(remaining) || remaining < 0 || remaining > 12
    || typeof result["conversation_ended"] !== "boolean") return undefined;
  const preview = matchingMessagePreview(event, call, targetPartnerId, starts);
  return { threadId, targetPartnerId, targetName, ...(preview === undefined ? {} : { preview }) };
}

function matchingMessagePreview(event: Event, completed: ToolCall, targetPartnerId: string,
  starts: readonly Event[]): string | undefined {
  const matching = starts.filter((start) => {
    const payload = start.payload?.kind;
    const call = payload?.case === "toolCallStarted" ? payload.value.toolCall : undefined;
    return call !== undefined && call.toolCallId === completed.toolCallId && call.toolId === completed.toolId
      && call.sessionId === completed.sessionId && call.runId === completed.runId
      && call.attemptId === completed.attemptId && start.identity?.sessionId === event.identity?.sessionId
      && start.cursor?.generation === event.cursor?.generation
      && start.cursor !== undefined && event.cursor !== undefined
      && start.cursor.sequence < event.cursor.sequence;
  });
  if (matching.length !== 1) return undefined;
  const call = matching[0]?.payload?.kind;
  const args = call?.case === "toolCallStarted" ? call.value.toolCall?.arguments : undefined;
  if (args?.length !== 1 || args[0]?.fieldPath !== "$" || args[0].redacted
    || args[0].value.case !== "text" || args[0].value.value.length > 17_000) return undefined;
  const input = jsonRecord(args[0].value.value);
  const message = selectedMultilineText(input?.["message"], 16_000);
  if (!hasOnlyKeys(input, ["target_partner_id", "message"])
    || selectedId(input?.["target_partner_id"]) !== targetPartnerId || message === undefined) return undefined;
  return message.slice(0, 180);
}

function jsonRecord(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>> : undefined;
}

function hasOnlyKeys(value: Readonly<Record<string, unknown>> | undefined, allowed: readonly string[]): boolean {
  return value !== undefined && Object.keys(value).every((key) => allowed.includes(key));
}

function selectedId(value: unknown): string | undefined {
  return typeof value === "string" && PARTNER_ID.test(value) ? value : undefined;
}

function selectedInlineText(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maximum
    && value.trim() === value && !FORBIDDEN_INLINE.test(value) ? value : undefined;
}

function selectedMultilineText(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\r\n?/gu, "\n").trim();
  return normalized.length > 0 && normalized.length <= maximum && !FORBIDDEN_MULTILINE.test(normalized)
    ? normalized : undefined;
}

function roleLabel(role: MessageRole): string {
  if (role === MessageRole.USER) return "You";
  if (role === MessageRole.ASSISTANT) return "Assistant";
  if (role === MessageRole.SYSTEM) return "System";
  if (role === MessageRole.TOOL) return "Tool";
  return "Message";
}

function roleKind(role: MessageRole): TimelineRow["kind"] {
  if (role === MessageRole.USER) return "user";
  if (role === MessageRole.ASSISTANT) return "assistant";
  if (role === MessageRole.SYSTEM) return "system";
  if (role === MessageRole.TOOL) return "tool";
  return "activity";
}
