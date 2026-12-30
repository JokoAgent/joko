import { describe, expect, it } from "vitest";

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { piProviderModel, type PiManagedModel } from "@joko/adapter-pi";
import { ErrorInfoSchema, ModelOutputModality, QueueInputDispatchOutcome } from "@joko/contracts";
import { CapabilitySupport, PermissionDecisionKind, PermissionMode, ProviderApiCompatibility, ProviderConfigurationField, WorkspaceLocationSchema, capabilityNames } from "@joko/contracts";
import { AuthenticationState, BackgroundTaskState, CompactionState, ContextRebuildReason, EventSchema, InlineTextRangeSchema, InputContentSchema, InputMentionRangeSchema, InstallationState, InteractionState, MessageInputDelivery, ModelPriceSource, QueueSourceKind, ResourceUsageActivity, ReviewFreshnessState, RetryState, RunState, ScheduleExecutionMode, ScheduleFireSource, ScheduleRunPhase, ScheduleSessionMode, ToolCallOutputMode } from "@joko/contracts";
import type { EventPayload, PiEventMetadata, PromptInput, ProviderModel, RunUsageSummary, SubagentRunDetail, SubagentTranscriptEntry } from "@joko/core";
import { OperationConflictError, type ArtifactRecord, type InteractionRecord, type PersistedEvent, type PersistedSessionEvent, type QueueItemRecord, type ScheduleRecord, type ScheduleRunRecord, type StoredAttempt, type StoredBackend, type StoredRun, type StoredSession } from "@joko/store";

import {
  ProtoMappingError,
  decodeCursorToken,
  fromProtoAttempt,
  fromProtoCapability,
  fromProtoErrorInfo,
  fromProtoEvent,
  fromProtoInputContent,
  fromProtoInteraction,
  fromProtoInteractionDecision,
  fromProtoQueueItem,
  fromProtoRun,
  fromProtoSchedule,
  fromProtoSession,
  fromProtoSubagentRunDetail,
  fromProtoSubagentTranscriptEntry,
  fromProtoTimestamp,
  fromProtoWorkspaceLocation,
  mapErrorToPublic,
  toProtoEvent,
  toProtoErrorInfo,
  toProtoBackend,
  toProtoCapability,
  toProtoAttempt,
  toProtoArtifact,
  toProtoEventCursor,
  toProtoInputContent,
  toProtoInteraction,
  toProtoModelDescriptor,
  toProtoQueueItem,
  toProtoRun,
  toProtoSchedule,
  toProtoSchedulerRuntime,
  toProtoSession,
  toProtoSubagentRunDetail,
  toProtoSubagentTranscriptEntry,
  toProtoTimestamp,
  toProtoWorkspaceLocation
} from "./proto-mapper.js";

describe("proto mapper", () => {
  it("carries explicit provider quota timing and HTTP status through the binary error receipt", () => {
    const error = { code: "ACP_MODEL_LIMITED", phase: "runtime", retryable: false, stateMayHaveChanged: true,
      message: "Model usage limit reached.", recovery: "Choose another model." };
    for (const original of [error, { ...error, errorStatus: 429, usageResetAt: 1_900_000_000_123 }]) {
      const binary = toBinary(ErrorInfoSchema, toProtoErrorInfo(original));
      expect(fromProtoErrorInfo(fromBinary(ErrorInfoSchema, binary))).toStrictEqual(original);
    }
  });

  it("reports the original failed queue dispatch outcome independently of retry permission", () => {
    const routing = { backendId: "backend", targetId: "target", source: "user" as const, generation: 1 };
    const original: QueueItemRecord = {
      id: "queue", sessionId: "session", runId: "run", operationId: "operation", disposition: "prompt", state: "failed",
      bodyHash: "a".repeat(64), body: { text: "original input", images: [], files: [], mentions: [], disposition: "prompt" },
      position: 0, createdAt: 1, updatedAt: 4, editLocked: false, revision: 1n,
      error: { code: "PREPARATION_DECLINED", phase: "dispatch", message: "Preparation failed", retryable: false,
        stateMayHaveChanged: false, recovery: "Review the original input before retrying." }
    };
    expect(toProtoQueueItem(original, routing)).toMatchObject({ dispatchOutcome: QueueInputDispatchOutcome.NOT_DISPATCHED,
      retryBeforeDispatch: false, queueItemId: original.id, sourceId: original.operationId, runId: original.runId });
    const failedModel = { providerId: "original-provider", modelId: "original-model" };
    const event = { id: "original-failure", backendId: "backend", targetId: "target", sessionId: original.sessionId,
      operationId: original.operationId, runId: original.runId, attemptId: "attempt", generation: 1, sequence: 2n,
      globalCursor: 2n, revision: 2n, emittedAt: 100, traceId: "exact-input",
      payload: { type: "error", terminal: true, error: original.error!, failedModel } } satisfies PersistedEvent;
    const queueItem = { ...original, attemptId: event.attemptId };
    const mapped = (owner: boolean, row: QueueItemRecord) => fromBinary(EventSchema, toBinary(EventSchema,
      toProtoEvent(event, { includeFailedModel: owner, queueItem: row })));
    const wire = mapped(true, queueItem);
    expect(wire.payload?.kind).toMatchObject({ case: "terminalError", value: { failedModel } });
    expect(fromProtoEvent(wire).payload).toMatchObject({ failedModel });
    for (const hidden of [mapped(false, queueItem), mapped(true, { ...queueItem, operationId: "another" }),
      mapped(true, { ...queueItem, attemptId: "replaced" }), mapped(true, { ...queueItem, runId: "other-run" })]) {
      expect(fromProtoEvent(hidden).payload).not.toHaveProperty("failedModel");
    }
    const claimed = { ...original, dispatchedAt: 2, backendInstanceGeneration: 1 };
    expect(toProtoQueueItem(claimed, routing).dispatchOutcome).toBe(QueueInputDispatchOutcome.UNSPECIFIED);
    expect(toProtoQueueItem({ ...claimed, backendAcceptedAt: 3 }, routing).dispatchOutcome).toBe(QueueInputDispatchOutcome.BACKEND_ACCEPTED);
    expect(toProtoQueueItem({ ...original, error: { ...original.error!, stateMayHaveChanged: true } }, routing).dispatchOutcome).toBe(QueueInputDispatchOutcome.UNSPECIFIED);
  });

  it("round-trips independent thinking completion and exact source-block adoption without changing message accounting identity", () => {
    const base = { id: "thinking-event", backendId: "pi", targetId: "target", sessionId: "task", runId: "run", attemptId: "attempt",
      generation: 7, sequence: 2n, globalCursor: 2n, revision: 2n, emittedAt: 100, traceId: "thinking" };
    const payload = { type: "thinking_delta", blockId: "original-block", contentIndex: 2, delta: "", final: true,
      finalText: "Final reasoning", durationMs: 250 } as const;
    const wire = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent({ ...base, payload })));
    expect(wire.payload?.kind).toMatchObject({ case: "thinkingDelta", value: { messageId: "original-block", final: true, finalText: "Final reasoning", durationMs: 250n } });
    expect(fromProtoEvent(wire).payload).toEqual(payload);
    const completion = { type: "message_complete", role: "assistant", blocks: [{ kind: "thinking", text: "Final reasoning", redacted: false,
      streamBlockId: "original-block", durationMs: 250 }] } as const;
    const completed = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent({ ...base, id: "completion-event", payload: completion })));
    expect(completed.payload?.kind).toMatchObject({ case: "messageCompleted", value: { messageId: "completion-event", blocks: [
      { content: { case: "thinking", value: { streamBlockId: "original-block", durationMs: 250n } } }
    ] } });
    expect(fromProtoEvent(completed).payload).toEqual(completion);
    const hidden = toProtoEvent({ ...base, payload: { ...payload, redacted: true, finalText: "PRIVATE REASONING" } });
    expect(JSON.stringify(hidden, (_key, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain("PRIVATE REASONING");
    expect(hidden.payload?.kind).toMatchObject({ case: "thinkingDelta", value: { hidden: true, delta: "", final: true } });
    for (const durationMs of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => toProtoEvent({ ...base, payload: { ...payload, durationMs } })).toThrow(ProtoMappingError);
    }
    expect(() => toProtoEvent({ ...base, payload: { ...payload, final: false } })).toThrow(ProtoMappingError);
    expect(() => toProtoEvent({ ...base, payload: { ...completion, blocks: [{ ...completion.blocks[0], streamBlockId: "\n" }] } })).toThrow(ProtoMappingError);
  });

  it("projects an exact sampling interruption through the existing terminal status without granting native history identity", () => {
    const event = { id: "sample-ended", backendId: "codex", targetId: "target", sessionId: "task", runId: "run", attemptId: "attempt",
      generation: 7, sequence: 2n, globalCursor: 2n, revision: 2n, emittedAt: 100, traceId: "sample-ended",
      payload: { type: "status", key: "codex_sampling_interrupted:native-item-A" } } satisfies PersistedEvent;
    const wire = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
    expect(wire.identity).toMatchObject({ sessionId: "task", runId: "run", attemptId: "attempt", generation: 7n });
    expect(wire.payload?.kind).toMatchObject({ case: "statusStream", value: {
      statusId: "codex_sampling_interrupted:native-item-A", label: "Response interrupted", detail: "", terminal: true
    } });
    expect(fromProtoEvent(wire).payload).not.toHaveProperty("nativeHistory");
    expect(toProtoEvent({ ...event, payload: { type: "status", key: "ordinary-status", text: "Ordinary progress" } }).payload?.kind)
      .toMatchObject({ case: "statusStream", value: { statusId: "ordinary-status", label: "ordinary-status", detail: "Ordinary progress", terminal: false } });
  });

  it("advances the original inherited-history stream cursor without publishing its child-visible body", () => {
    const inherited = { id: "inherited", backendId: "codex", targetId: "target", sessionId: "aside", generation: 1,
      sequence: 3n, globalCursor: 7n, revision: 4n, emittedAt: 100, traceId: "original-prefix",
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Inherited native context" }] } } satisfies PersistedEvent;
    const projected = toProtoEvent(inherited, { hideSideChatHistoryPrefix: true });
    expect(projected.eventId).toBe("inherited"); expect(projected.cursor?.sequence).toBe(7n);
    expect(projected.identity?.sessionId).toBe("aside"); expect(projected.payload).toBeUndefined(); expect(projected.pi).toBeUndefined();
    expect(toProtoEvent(inherited).payload?.kind.case).toBe("messageCompleted");
  });
  it('round trips a typed private reply quote without treating its display snapshot as input text', () => {
    const prompt: PromptInput = { text: 'Explain', disposition: 'prompt', images: [], files: [], mentions: [],
      replyQuote: { generation: 7, eventId: 'original-event', messageId: 'original-message', role: 'assistant', excerpt: 'Display snapshot' } };
    const wire = toProtoInputContent(prompt);
    expect(wire.replyQuote?.generation).toBe(7n);
    expect(fromProtoInputContent(wire, 'prompt')).toEqual(prompt);
    if (wire.replyQuote) wire.replyQuote.role = 'system';
    expect(() => fromProtoInputContent(wire, 'prompt')).toThrow('private reply quote');
  });

  it("marks only host-written Codex imports without promoting history to canonical user input", () => {
    const raw = '<send_user_message_question_reply>\n[{"question":"Q","answer":"A"}]\n</send_user_message_question_reply>';
    const event: PersistedEvent = { id: "imp-task-0", sequence: 2n, globalCursor: 2n, revision: 2n, emittedAt: 1_000,
      backendId: "pi", targetId: "target", sessionId: "task", generation: 1, traceId: "external-import:req:0",
      metadata: { namespace: "joko.external_import", fields: { source: "codex", sourceSessionId: "source", mode: "handoff", messageIndex: 0 } },
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: raw }] } };
    const wire = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
    if (wire.payload?.kind.case !== "messageStarted") throw new Error("Missing historical user message");
    expect(wire.payload.kind.value).toMatchObject({ externalCodexImport: true, userInputAccepted: false });
    expect(fromProtoEvent(wire).payload).toMatchObject(event.payload);
    for (const other of [{ ...event, id: "other" }, { ...event, traceId: "other" },
      { ...event, metadata: { namespace: "joko.external_import", fields: { source: "pi", messageIndex: 0 } } }]) {
      expect(toProtoEvent(other).payload?.kind).toMatchObject({ case: "messageStarted", value: { externalCodexImport: undefined } });
    }
    wire.payload.kind.value.userInputAccepted = true;
    expect(() => fromProtoEvent(wire)).toThrow(ProtoMappingError);
  });

  it("preserves unknown Run money and exact completion ownership through current-v1 wire data", () => {
    const summary: RunUsageSummary = { tokensComplete: true, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
      totalTokens: 15, costMicros: 0, estimated: true, costComplete: false, completionEventId: "reply", messageId: "native-reply" };
    const run: StoredRun = { descriptor: { id: "run", sessionId: "task", source: "user", state: "completed", createdAt: 1, usage: summary }, revision: 3n };
    const mapped = toProtoRun(run, { backendId: "backend", targetId: "target", attempts: [] });
    expect(mapped.usage?.usage?.currencyCode).toBe("");
    expect(fromProtoRun(mapped).usage).toEqual(summary);
    const event: PersistedEvent = { id: "reply", sequence: 2n, globalCursor: 2n, revision: 2n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "task", generation: 1, traceId: "reply", runId: "run",
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Done" }], nativeHistory: { identity: { entryId: "native-reply" } } } };
    const wire = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event, { run })));
    expect(fromProtoEvent(wire).payload).toMatchObject({ turnUsage: summary });
    expect(toProtoEvent({ ...event, id: "other-reply" }, { run }).payload?.kind).toMatchObject({ case: "messageCompleted", value: { turnUsage: undefined } });
    if (wire.payload?.kind.case !== "messageCompleted") throw new Error("Expected assistant completion");
    wire.payload.kind.value.turnUsage!.messageId = "other-message";
    expect(() => fromProtoEvent(wire)).toThrow(ProtoMappingError);
    for (const invalid of [{ ...summary, costMicros: 1 }, { ...summary, costComplete: true }, { ...summary, outputTokens: -1 }, { ...summary, messageId: undefined }]) {
      expect(() => toProtoRun({ ...run, descriptor: { ...run.descriptor, usage: invalid } }, { backendId: "backend", targetId: "target", attempts: [] })).toThrow(ProtoMappingError);
    }
  });
  it("replays Run accounting from its immutable event instead of a later materialized summary", () => {
    const summary: RunUsageSummary = { tokensComplete: true, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15,
      costMicros: 5, currencyCode: "CNY", estimated: true, costComplete: true };
    const run: StoredRun = { descriptor: { id: "run", sessionId: "task", source: "user", state: "completed", createdAt: 1,
      usage: { ...summary, totalTokens: 100 } }, revision: 30n };
    const event: PersistedEvent = { id: "usage-update", sequence: 3n, globalCursor: 3n, revision: 3n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "task", generation: 1, traceId: "usage-update", runId: "run",
      payload: { type: "run_state", state: "running", usage: summary } };
    const target = { descriptor: { id: "target", backendId: "backend", displayName: "Target", workspaceRoot: "D:/workspace", managed: true, trusted: true }, metadata: {}, createdAt: 1, updatedAt: 1, revision: 1n };
    const wire = toProtoEvent(event, { run, target });
    expect(wire.payload?.kind).toMatchObject({ case: "runChanged", value: { run: { state: RunState.RUNNING, version: { revision: { value: 3n } } } } });
    expect(fromProtoEvent(wire).payload).toEqual(event.payload);
    expect(fromProtoEvent(toProtoEvent({ ...event, payload: { type: "run_state", state: "running" } }, { run, target })).payload).toEqual({ type: "run_state", state: "running" });
  });
  it("round-trips native assistant model substitution and service money semantics on one completed message", () => {
    const payload: EventPayload = { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Done" }],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.02 },
      usageIsEstimate: true, modelSubstitution: { selectedModelId: "selected", actualModelId: "actual" } };
    const event: PersistedEvent = { id: "reply", sequence: 2n, globalCursor: 2n, revision: 2n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "task", generation: 1, traceId: "reply", runId: "run", payload };
    const proto = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
    expect(fromProtoEvent(proto).payload).toMatchObject(payload);
    if (proto.payload?.kind.case !== "messageCompleted") throw new Error("Expected assistant completion");
    proto.payload.kind.value.modelSubstitution!.actualModelId = "";
    expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
  });
  it("round-trips typed task senders while rejecting unaccepted or incomplete provenance", () => {
    const taskMessageOrigin = { senderSessionId: "source", senderSessionTitle: "Original title", senderPartnerId: "partner", senderPartnerName: "Partner name", dispatchReceipt: "done" as const };
    const event: PersistedEvent = { id: "handoff", sequence: 1n, globalCursor: 9n, revision: 1n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "recipient", generation: 1, traceId: "handoff", runId: "run",
      payload: { type: "message_complete", role: "user", blocks: [], acceptedInput: { text: "Literal user body", images: [], files: [], mentions: [], disposition: "prompt" }, taskMessageOrigin } };
    const proto = toProtoEvent(event);
    expect(fromProtoEvent(fromBinary(EventSchema, toBinary(EventSchema, proto))).payload).toMatchObject({ taskMessageOrigin, acceptedInput: { text: "Literal user body" } });
    if (proto.payload?.kind.case === "messageStarted") {
      proto.payload.kind.value.taskMessageOrigin!.dispatchReceipt = "invented";
      expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
      proto.payload.kind.value.taskMessageOrigin!.dispatchReceipt = "done";
      proto.payload.kind.value.userInputAccepted = false; expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
      proto.payload.kind.value.userInputAccepted = true; proto.payload.kind.value.taskMessageOrigin!.senderPartnerName = undefined;
      expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
    }
  });
  it("preserves paired task and group reply restrictions without accepting a forged local identity", () => {
    const taskMessageOrigin = { senderSessionId: "source", senderDeviceId: "paired", replyUnavailable: true as const, groupReplyUnavailable: true as const };
    const event: PersistedEvent = { id: "handoff", sequence: 1n, globalCursor: 9n, revision: 1n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "recipient", generation: 1, traceId: "handoff", runId: "run",
      payload: { type: "message_complete", role: "user", blocks: [], acceptedInput: { text: "Literal user body", images: [], files: [], mentions: [], disposition: "prompt" }, taskMessageOrigin } };
    const proto = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
    expect(fromProtoEvent(proto).payload).toMatchObject({ taskMessageOrigin, acceptedInput: { text: "Literal user body" } });
    if (proto.payload?.kind.case !== "messageStarted") throw new Error("Missing sender.");
    const source = proto.payload.kind.value.taskMessageOrigin!;
    const permitted = { senderSessionId: "source", senderDeviceId: "paired", replyUnavailable: false };
    proto.payload.kind.value.taskMessageOrigin = { ...source, ...permitted, groupReplyUnavailable: undefined };
    expect(fromProtoEvent(fromBinary(EventSchema, toBinary(EventSchema, proto))).payload).toMatchObject({ taskMessageOrigin: permitted });
    for (const extra of [{ dispatchReceipt: "done" }, { senderDeviceId: "local" }, { senderDeviceId: "peer::other" }, { senderSessionId: "other::task" },
      { senderPartnerId: "partner", senderPartnerName: "Local partner" }, { senderSessionTitle: "Local task" }, { replyUnavailable: false }]) {
      proto.payload.kind.value.taskMessageOrigin = { ...source, ...extra };
      expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
    }
  });
  it("round-trips canonical worker reports and rejects native echoes claiming report provenance", () => {
    const collaborationReportOrigin = { goalId: "goal", workerId: "worker", leadSessionId: "lead", workerSessionId: "worker-task", workerLabel: "Developer", body: "Done\nEvidence" };
    const event: PersistedEvent = { id: "report", sequence: 3n, globalCursor: 91n, revision: 3n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "lead", generation: 1, traceId: "report-test", runId: "run",
      payload: { type: "message_complete", role: "user", blocks: [], acceptedInput: { text: "[From Developer]\nDone\nEvidence", images: [], files: [], mentions: [], disposition: "prompt" }, collaborationReportOrigin } };
    const proto = toProtoEvent(event);
    expect(fromProtoEvent(fromBinary(EventSchema, toBinary(EventSchema, proto))).payload).toMatchObject({ collaborationReportOrigin });
    expect(() => toProtoEvent({ ...event, sessionId: "other" })).toThrow(ProtoMappingError);
    expect(() => toProtoEvent({ ...event, payload: { ...event.payload as Extract<EventPayload, { type: "message_complete" }>, acceptedInput: undefined } })).toThrow(ProtoMappingError);
    if (proto.payload?.kind.case === "messageStarted") {
      proto.payload.kind.value.userInputAccepted = false;
      expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
      proto.payload.kind.value.userInputAccepted = true;
      proto.payload.kind.value.collaborationReportOrigin!.workerSessionId = "lead";
      expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
    }
  });
  it("publishes effective conversation and speech outputs separately from the Provider declaration", () => {
    const provider = { id: "owner", api: "openai-completions" as const, baseUrl: "https://provider.example/v1", models: [] };
    const project = (model: PiManagedModel) => toProtoModelDescriptor("pi", piProviderModel(provider, model));
    const mixed = ["text", "audio", "image"];
    const chat = project({ id: "mixed", mode: "chat", declaredOutputModalities: mixed });
    expect(chat.outputModalities).toEqual([ModelOutputModality.TEXT]);
    expect(chat.declaredModalities?.output?.values).toEqual(mixed);
    const speech = project({ id: "synth", mode: "audio_speech", declaredOutputModalities: mixed });
    expect(speech.outputModalities).toEqual([ModelOutputModality.AUDIO]);
    expect(speech.declaredModalities?.output?.values).toEqual(mixed);
    expect(project({ id: "tts-1" }).outputModalities).toEqual([ModelOutputModality.AUDIO]);
    expect(project({ id: "custom/tts-1" }).outputModalities).toEqual([ModelOutputModality.TEXT]);
    expect(project({ id: "future", declaredOutputModalities: ["new-modality"] }).outputModalities).toEqual([ModelOutputModality.TEXT]);
    for (const declared of [[], ["image"], ["audio"], ["video"], ["embedding"]]) {
      const wire = project({ id: "explicit", declaredOutputModalities: declared });
      expect(wire.outputModalities).toEqual([]);
      expect(wire.declaredModalities?.output?.values).toEqual(declared);
    }
  });
  it("preserves declared model metadata presence, exact effort defaults and estimated capacities", () => {
    const model: ProviderModel = { providerId: "provider", modelId: "model", displayName: "Model", api: "openai-responses", contextWindow: 128000,
      maxOutputTokens: 16000, contextWindowMax: 1_000_000, contextWindowSource: "estimated", maxOutputTokensSource: "estimated", supportsImages: true, supportsFastMode: true,
      thinkingLevels: ["low", "high"], defaultEffort: "high", displayThinkingLevels: ["medium"], description: "Native description",
      declaredSupportsImages: false, declaredSupportsFastMode: false, declaredInputModalities: [], referenceApi: "anthropic-messages",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const value = toProtoModelDescriptor("backend", model);
    expect(value).toMatchObject({ description: "Native description", defaultEffort: "high", declaredSupportsImages: false, declaredSupportsFastMode: false,
      contextWindowSource: "estimated", contextWindowTokens: 128000n, contextWindowMaxTokens: 1_000_000n, maxOutputTokensSource: "estimated", api: "openai-responses", referenceApi: "anthropic-messages", protocolMode: "compatibility" });
    expect(value.declaredModalities?.input?.values).toEqual([]); expect(value.declaredModalities?.output).toBeUndefined();
    expect(value.effortLevels.map(level => level.defaultLevel)).toEqual([false, true]);
    expect(toProtoModelDescriptor("pi", { ...model, protocolMode: "matching" })).toMatchObject({
      api: "openai-responses", referenceApi: "anthropic-messages", protocolMode: "matching"
    });
    const unknown = toProtoModelDescriptor("backend", { ...model, defaultEffort: undefined, declaredInputModalities: undefined, declaredSupportsImages: undefined, declaredSupportsFastMode: undefined, referenceApi: undefined });
    expect(unknown.declaredModalities).toBeUndefined(); expect(unknown.declaredSupportsImages).toBeUndefined(); expect(unknown.declaredSupportsFastMode).toBeUndefined();
    expect(unknown.effortLevels.every(level => !level.defaultLevel)).toBe(true); expect(unknown.protocolMode).toBe("unknown");
    expect(unknown.defaultEffortUnknown).toBeUndefined();
    const unresolved = toProtoModelDescriptor("engine", { ...model, api: "acp", defaultEffortUnknown: true });
    expect(unresolved.defaultEffortUnknown).toBe(true);
    expect(unresolved.defaultEffort).toBeUndefined();
    expect(unresolved.effortLevels.map(level => level.defaultLevel)).toEqual([false, false]);
  });
  it.each(["user", "assistant"] as const)("round-trips Host-authored %s private provenance and independent global cursors", (role) => {
    const partnerPrivateOrigin = { messageId: "private", threadId: "thread", senderPartnerId: "sender", recipientPartnerId: "recipient", senderDisplayName: "Sender" };
    const event: PersistedEvent = { id: "private-event", sequence: 3n, globalCursor: 91n, revision: 3n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "session", generation: 1, traceId: "private-test", runId: "run",
      payload: { type: "message_complete", role, blocks: [{ kind: "text", text: "Useful content" }], partnerPrivateOrigin } };
    const proto = toProtoEvent(event);
    expect(proto.identity?.sequence).toBe(3n);
    expect(proto.cursor?.sequence).toBe(91n);
    expect(fromProtoEvent(fromBinary(EventSchema, toBinary(EventSchema, proto))).payload).toMatchObject({ role, partnerPrivateOrigin });
    if (proto.payload?.kind.case === "messageStarted" || proto.payload?.kind.case === "messageCompleted") {
      proto.payload.kind.value.partnerPrivateOrigin!.senderPartnerId = "recipient";
      expect(() => fromProtoEvent(proto)).toThrow(ProtoMappingError);
    }
  });
  it("maps every current workspace location explicitly and rejects an absent or unspecified kind", () => {
    expect(toProtoWorkspaceLocation(undefined).kind.case).toBe("serviceNode");
    expect(() => fromProtoWorkspaceLocation(undefined)).toThrow(/location and its kind are required/u);
    expect(() => fromProtoWorkspaceLocation(create(WorkspaceLocationSchema, {})))
      .toThrow(/location and its kind are required/u);

    const ssh = { kind: "ssh" as const, hostTargetId: "target-owner", hostId: "host-one", workspaceRoot: "/srv/project" };
    expect(fromProtoWorkspaceLocation(toProtoWorkspaceLocation(ssh))).toEqual(ssh);
    const peer = {
      kind: "device_peer" as const,
      controllerDeviceId: "controller-device",
      targetDeviceId: "target-device",
      workspaceRoot: "/srv/peer-project"
    };
    expect(fromProtoWorkspaceLocation(toProtoWorkspaceLocation(peer))).toEqual(peer);
    const windowsPeer = { ...peer, workspaceRoot: "C:\\Users\\Owner\\peer-project" };
    expect(fromProtoWorkspaceLocation(toProtoWorkspaceLocation(windowsPeer))).toEqual(windowsPeer);
    const uncPeer = { ...peer, workspaceRoot: "\\\\device\\share\\peer-project" };
    expect(fromProtoWorkspaceLocation(toProtoWorkspaceLocation(uncPeer))).toEqual(uncPeer);
    expect(() => fromProtoWorkspaceLocation(toProtoWorkspaceLocation({ ...peer, workspaceRoot: "\\peer-project" })))
      .toThrow(/absolute host-native path/u);
    expect(() => fromProtoWorkspaceLocation(toProtoWorkspaceLocation({ ...peer, workspaceRoot: "relative\\peer-project" })))
      .toThrow(/absolute host-native path/u);
  });

  it("projects Artifact expiration exactly and rejects malformed stored expiry", () => {
    const artifact: ArtifactRecord = {
      blob: {
        id: "artifact-expiring",
        sha256: "a".repeat(64),
        byteLength: 4,
        mimeType: "text/plain",
        fileName: "report.txt"
      },
      storageKey: "artifacts/a",
      sessionId: "session-artifact",
      metadata: { kind: "file", expiresAt: 12_345 },
      createdAt: 10_000,
      revision: 1n
    };

    expect(fromProtoTimestamp(toProtoArtifact(artifact).expiresAt)).toBe(12_345);
    expect(() => toProtoArtifact({ ...artifact, metadata: { expiresAt: Number.NaN } }))
      .toThrow(/Artifact expiration/u);
  });

  it("projects public Backend identity without exposing private Adapter kind", () => {
    const stored: StoredBackend = {
      descriptor: {
        id: "backend-primary",
        adapterKind: "thread-runtime",
        instanceGeneration: 9,
        displayName: "Primary",
        version: "1.2.3",
        health: "degraded",
        installationState: "update_available",
        authenticationState: "expired",
        error: {
          code: "AUTH_EXPIRED",
          message: "Authentication expired.",
          phase: "authentication",
          retryable: true,
          stateMayHaveChanged: false,
          recovery: "Authenticate again."
        },
        capabilities: new Map(),
        providerRuntimeSupport: {
          protocols: ["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"],
          fields: ["request_path", "models_endpoint", "headers", "keyless", "auth_header", "model_limits",
            "model_costs", "model_input_modalities", "model_thinking_levels", "model_sampling", "model_compatibility", "model_fast_mode"]
        },
        models: [],
        tools: [],
        diagnostics: []
      },
      createdAt: 1,
      updatedAt: 2,
      revision: 3n
    };

    const proto = toProtoBackend(stored);
    expect(proto).not.toHaveProperty("adapterKind");
    expect(proto.entityVersion?.generation).toBe(9n);
    expect(proto).toMatchObject({
      backendId: "backend-primary",
      installationState: InstallationState.UPDATE_AVAILABLE,
      authenticationState: AuthenticationState.EXPIRED,
      error: { code: "AUTH_EXPIRED" }
    });
    expect(proto.providerRuntimeSupport).toMatchObject({
      protocols: [ProviderApiCompatibility.ANTHROPIC_MESSAGES, ProviderApiCompatibility.OPENAI_RESPONSES,
        ProviderApiCompatibility.OPENAI_COMPLETIONS, ProviderApiCompatibility.GOOGLE_GENERATIVE_AI],
      fields: [ProviderConfigurationField.REQUEST_PATH, ProviderConfigurationField.MODELS_ENDPOINT,
        ProviderConfigurationField.HEADERS, ProviderConfigurationField.KEYLESS, ProviderConfigurationField.AUTH_HEADER,
        ProviderConfigurationField.MODEL_LIMITS, ProviderConfigurationField.MODEL_COSTS,
        ProviderConfigurationField.MODEL_INPUT_MODALITIES, ProviderConfigurationField.MODEL_THINKING_LEVELS,
        ProviderConfigurationField.MODEL_SAMPLING, ProviderConfigurationField.MODEL_COMPATIBILITY, ProviderConfigurationField.MODEL_FAST_MODE]
    });
    const { providerRuntimeSupport: _support, ...withoutProviderSupport } = stored.descriptor;
    expect(toProtoBackend({ ...stored, descriptor: withoutProviderSupport }).providerRuntimeSupport).toBeUndefined();
  });

  it("adds Host-owned Queue controls to the public capability manifest", () => {
    const stored: StoredBackend = {
      descriptor: {
        id: "backend-queue-controls",
        adapterKind: "queue-runtime",
        instanceGeneration: 1,
        displayName: "Queue runtime",
        version: "1.0.0",
        health: "healthy",
        installationState: "installed",
        authenticationState: "authenticated",
        capabilities: new Map([[capabilityNames.queueEdit, {
          key: capabilityNames.queueEdit,
          supported: false,
          reason: "not_implemented"
        }]]),
        models: [],
        tools: [],
        diagnostics: []
      },
      createdAt: 1,
      updatedAt: 2,
      revision: 3n
    };

    const capabilities = toProtoBackend(stored).capabilities?.capabilities;
    expect(capabilities).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: capabilityNames.queueCancel, support: CapabilitySupport.SUPPORTED }),
      expect.objectContaining({ name: capabilityNames.queueEdit, support: CapabilitySupport.SUPPORTED }),
      expect.objectContaining({ name: capabilityNames.queueReorder, support: CapabilitySupport.SUPPORTED })
    ]));
    expect(capabilities?.filter((capability) => capability.name === capabilityNames.queueEdit)).toHaveLength(1);
    expect(stored.descriptor.capabilities.get(capabilityNames.queueEdit)?.supported).toBe(false);
  });

  it.each([capabilityNames.inputFile, capabilityNames.inputImage])("publishes a typed input default for supported %s", (key) => {
    const legacy = { key, supported: true };
    const projected = toProtoCapability(legacy);
    expect(projected).toMatchObject({ support: CapabilitySupport.SUPPORTED, options: {
      kind: { case: "input", value: { mediaTypes: [], maximumBytes: 0n, maximumItems: 0 } }
    } });
    expect(fromProtoCapability(projected)).toEqual(legacy);
    expect(toProtoCapability({ ...legacy, options: [] })).toEqual(projected);
    expect(toProtoCapability({ key, supported: false, reason: "policy_denied" })).toMatchObject({
      support: CapabilitySupport.DISABLED_BY_POLICY, options: undefined
    });
    expect(toProtoCapability({ key: "input.text", supported: true }).options).toBeUndefined();
  });

  it.each([
    { options: undefined, supported: true, serviceNodeOnly: false },
    { options: [], supported: true, serviceNodeOnly: false },
    { options: ["service_node_only"], supported: true, serviceNodeOnly: true },
    { options: ["unknown"], supported: false, serviceNodeOnly: undefined },
    { options: ["service_node_only", "service_node_only"], supported: false, serviceNodeOnly: undefined }
  ])("preserves native start scope in the public Backend manifest and rejects invalid options: $options", ({ options, supported, serviceNodeOnly }) => {
    const stored: StoredBackend = {
      descriptor: {
        id: "start-runtime", adapterKind: "native-runtime", instanceGeneration: 1, displayName: "Start runtime",
        version: "1.0.0", health: "healthy", installationState: "installed", authenticationState: "authenticated", capabilities: new Map([["session.rewind_to_start", {
          key: "session.rewind_to_start", supported: true, ...(options === undefined ? {} : { options })
        }]]), models: [], tools: [], diagnostics: []
      }, createdAt: 1, updatedAt: 2, revision: 3n
    };
    const capability = toProtoBackend(stored).capabilities!.capabilities[0]!;
    expect(capability.support === CapabilitySupport.SUPPORTED).toBe(supported);
    if (supported) expect(capability.options?.kind).toMatchObject({ case: "session", value: { serviceNodeOnly } });
    else {
      expect(capability.options).toBeUndefined();
      expect(capability.reason).toMatch(/invalid Target scope/u);
    }
  });

  it("keeps service-node compaction scope in current v1 and preserves unscoped Backends", () => {
    const scoped = { key: "context.compact", supported: true, options: ["service_node_only"] };
    const publicCapability = toProtoCapability(scoped);
    expect(publicCapability.options?.kind).toMatchObject({ case: "session", value: { serviceNodeOnly: true } });
    expect(fromProtoCapability(publicCapability)).toEqual(scoped);
    const unscoped = { key: "context.compact", supported: true };
    const publicUnscoped = toProtoCapability(unscoped);
    expect(publicUnscoped.options?.kind).toMatchObject({ case: "context", value: { manual: true } });
    expect(fromProtoCapability(publicUnscoped)).toEqual(unscoped);
  });

  it("preserves exact runtime resource kinds in the public Backend capability manifest", () => {
    const stored: StoredBackend = {
      descriptor: {
        id: "backend-resources",
        adapterKind: "resource-runtime",
        instanceGeneration: 1,
        displayName: "Resource runtime",
        version: "1.0.0",
        health: "healthy",
        installationState: "installed",
        authenticationState: "authenticated",
        capabilities: new Map([["runtime.resources", {
          key: "runtime.resources",
          supported: true,
          options: ["extension", "skill", "prompt", "package"]
        }]]),
        models: [],
        tools: [],
        diagnostics: []
      },
      createdAt: 1,
      updatedAt: 2,
      revision: 3n
    };

    const capability = toProtoBackend(stored).capabilities?.capabilities[0];
    expect(capability?.options?.kind).toMatchObject({
      case: "runtime",
      value: {
        reportsResources: true,
        resourceKinds: ["extension", "skill", "prompt", "package"]
      }
    });
  });

  it("projects typed model, permission, and context control options without requiring unrelated string options", () => {
    const stored: StoredBackend = {
      descriptor: {
        id: "backend-runtime-controls",
        adapterKind: "runtime-controls",
        instanceGeneration: 1,
        displayName: "Runtime controls",
        version: "1.0.0",
        health: "healthy",
        installationState: "installed",
        authenticationState: "authenticated",
        capabilities: new Map([
          [capabilityNames.modelList, { key: capabilityNames.modelList, supported: true }],
          [capabilityNames.modelSwitch, { key: capabilityNames.modelSwitch, supported: true }],
          [capabilityNames.modelEffort, { key: capabilityNames.modelEffort, supported: true }],
          [capabilityNames.modelFastMode, { key: capabilityNames.modelFastMode, supported: true }],
          [capabilityNames.permissionModes, {
            key: capabilityNames.permissionModes,
            supported: true,
            options: ["ask", "acceptEdits", "auto", "bypassPermissions"]
          }],
          [capabilityNames.permissionChange, { key: capabilityNames.permissionChange, supported: true }],
          [capabilityNames.contextUsage, { key: capabilityNames.contextUsage, supported: true }],
          [capabilityNames.contextCompact, { key: capabilityNames.contextCompact, supported: true }]
        ]),
        models: [],
        tools: [],
        diagnostics: []
      },
      createdAt: 1,
      updatedAt: 2,
      revision: 3n
    };

    const capabilities = new Map((toProtoBackend(stored).capabilities?.capabilities ?? []).map((capability) => [
      capability.name,
      capability
    ]));
    expect(capabilities.get(capabilityNames.modelList)?.options?.kind).toMatchObject({
      case: "model",
      value: { providerAware: true, switchDuringSession: true, supportsEffort: false, supportsFastMode: false }
    });
    expect(capabilities.get(capabilityNames.modelEffort)?.options?.kind).toMatchObject({
      case: "model",
      value: { supportsEffort: true }
    });
    expect(capabilities.get(capabilityNames.modelFastMode)?.options?.kind).toMatchObject({
      case: "model",
      value: { supportsFastMode: true }
    });
    expect(capabilities.get(capabilityNames.permissionModes)?.options?.kind).toMatchObject({
      case: "permission",
      value: {
        modes: [PermissionMode.ASK, PermissionMode.ACCEPT_EDITS, PermissionMode.AUTO, PermissionMode.BYPASS_PERMISSIONS],
        mutableDuringSession: true
      }
    });
    expect(capabilities.get(capabilityNames.permissionChange)?.options?.kind).toMatchObject({
      case: "permission",
      value: { modes: [], mutableDuringSession: true }
    });
    expect(capabilities.get(capabilityNames.contextUsage)?.options?.kind).toMatchObject({
      case: "context",
      value: { reportsBoundary: true, manual: false, automatic: false }
    });
    expect(capabilities.get(capabilityNames.contextCompact)?.options?.kind).toMatchObject({
      case: "context",
      value: { reportsBoundary: false, manual: true, customInstructions: false }
    });
  });

  it("keeps product and Backend instance generations independent on Attempt and Queue projections", () => {
    const run: StoredRun = {
      descriptor: {
        id: "run-generation",
        sessionId: "session-generation",
        source: "user",
        state: "running",
        activeAttemptId: "attempt-generation",
        createdAt: 1,
        startedAt: 2
      },
      revision: 4n
    };
    const attempt: StoredAttempt = {
      descriptor: {
        id: "attempt-generation",
        runId: "run-generation",
        ordinal: 1,
        generation: 7,
        backendInstanceGeneration: 13,
        startedAt: 2
      },
      revision: 5n
    };
    const protoAttempt = toProtoAttempt(attempt, run);
    expect(protoAttempt.generation).toBe(7n);
    expect(protoAttempt.backendInstanceGeneration).toBe(13n);
    expect(fromProtoAttempt(protoAttempt)).toMatchObject({
      generation: 7,
      backendInstanceGeneration: 13
    });
    expect(() => fromProtoAttempt({
      ...protoAttempt,
      backendInstanceGeneration: BigInt(Number.MAX_SAFE_INTEGER) + 1n
    })).toThrow(ProtoMappingError);

    const queue: QueueItemRecord = {
      id: "queue-generation",
      sessionId: "session-generation",
      runId: "run-generation",
      attemptId: "attempt-generation",
      operationId: "operation-generation",
      disposition: "prompt",
      state: "dispatching",
      backendInstanceGeneration: 13,
      bodyHash: "a".repeat(64),
      body: { text: "hello", images: [], files: [], mentions: [], disposition: "prompt" },
      position: 0,
      createdAt: 1,
      updatedAt: 2,
      dispatchedAt: 2,
      editLocked: true,
      revision: 6n
    };
    const protoQueue = toProtoQueueItem(queue, {
      backendId: "backend-generation",
      targetId: "target-generation",
      source: "user",
      generation: 7
    });
    expect(protoQueue.version?.generation).toBe(7n);
    expect(protoQueue.backendInstanceGeneration).toBe(13n);
    expect(protoQueue.editLocked).toBe(true);
    expect(toProtoQueueItem(queue, {
      backendId: "backend-generation",
      targetId: "target-generation",
      source: "user",
      parentRunId: "run-parent",
      generation: 7
    }).sourceKind).toBe(QueueSourceKind.RETRY);

    const unboundAttempt = toProtoAttempt({
      ...attempt,
      descriptor: { ...attempt.descriptor, backendInstanceGeneration: undefined }
    }, run);
    expect(unboundAttempt.backendInstanceGeneration).toBeUndefined();
  });

  it("preserves an explicit default-hidden catalog model", () => {
    const model = {
      providerId: "provider",
      modelId: "discovered-model",
      displayName: "Discovered model",
      api: "openai-chat",
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      supportsImages: false,
      defaultVisible: false,
      thinkingLevels: [],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    } satisfies ProviderModel;

    expect(toProtoModelDescriptor("backend-models", model)).toMatchObject({
      backendId: "backend-models",
      defaultVisible: false,
      priceSource: ModelPriceSource.UNSPECIFIED
    });
    expect(toProtoModelDescriptor("backend-models", { ...model, defaultVisible: undefined }).defaultVisible).toBeUndefined();
    expect(toProtoModelDescriptor("backend-models", {
      ...model,
      cost: { ...model.cost, output: 3 }
    }).priceSource).toBe(ModelPriceSource.UPSTREAM);
    expect(toProtoModelDescriptor("backend-models", {
      ...model,
      pricing: { source: "providerReference", currencyCode: "USD" }
    }).priceSource).toBe(ModelPriceSource.PROVIDER_REFERENCE);
  });

  it("round-trips signed millisecond timestamps and validates opaque cursors", () => {
    for (const value of [-1_001, -1, 0, 1, 1_001, 9_007_199_254_740_000]) {
      expect(fromProtoTimestamp(toProtoTimestamp(value))).toBe(value);
    }

    const cursor = toProtoEventCursor(42n, 7, 1_000);
    expect(decodeCursorToken(cursor.opaqueToken)).toEqual({ sequence: 42n, generation: 7n });
    expect(() => decodeCursorToken("not-a-cursor")).toThrow(ProtoMappingError);
    expect(() => decodeCursorToken(`${cursor.opaqueToken}=`)).toThrow(ProtoMappingError);
  });

  it("keeps Pi's native identity behind the opaque product binding", () => {
    const stored: StoredSession = {
      revision: 11n,
      descriptor: {
        id: "session-1",
        backendId: "pi",
        targetId: "target-1",
        projectId: "project-navigation",
        automationOrigin: {
          kind: "scheduler",
          scheduleId: "schedule-1",
          scheduleName: "Nightly",
          runId: "run-1"
        },
        derivationOrigin: {
          kind: "fork",
          sourceSessionId: "source-session",
          sourceMessageId: "source-message",
          sourceEventId: "source-event"
        },
        title: "Opaque",
        binding: {
          opaqueRef: "opaque:pi:01JZZZ",
          nativeSessionId: "must-never-cross-the-contract",
          generation: 7
        },
        pinned: false,
        archived: false,
        permissionMode: "ask",
        planMode: false,
        fastMode: false,
        createdAt: 10,
        updatedAt: 20
      }
    };

    const proto = toProtoSession(stored, {
      runtimeAttached: true,
      lastUserInputAt: 18,
      derivationOriginAvailability: { sourceSessionAvailable: true, sourceMessageAvailable: true },
      contextState: { compacting: false, autoCompaction: true, autoRetry: false }
    });
    expect(proto.nativeBinding).toMatchObject({
      opaqueReference: "opaque:pi:01JZZZ",
      runtimeGeneration: 7n,
      runtimeAttached: true
    });
    expect(proto.nativeBinding).not.toHaveProperty("nativeSessionId");
    expect(proto).toMatchObject({
      targetId: "target-1",
      projectId: "project-navigation",
      automationOrigin: {
        scheduleId: "schedule-1",
        scheduleName: "Nightly",
        runId: "run-1"
      },
      derivationOrigin: {
        sourceSessionId: "source-session",
        sourceMessageId: "source-message",
        sourceEventId: "source-event",
        sourceSessionAvailable: true,
        sourceMessageAvailable: true
      },
      contextState: { compacting: false, autoCompaction: true, autoRetry: false }
    });
    expect(proto.lastUserInputAt).toMatchObject({ seconds: 0n, nanos: 18_000_000 });
    expect(fromProtoSession(proto).binding).toEqual({
      opaqueRef: "opaque:pi:01JZZZ",
      generation: 7
    });
    expect(fromProtoSession(proto)).toMatchObject({
      targetId: "target-1",
      projectId: "project-navigation",
      automationOrigin: {
        kind: "scheduler",
        scheduleId: "schedule-1",
        scheduleName: "Nightly",
        runId: "run-1"
      },
      derivationOrigin: {
        kind: "fork",
        sourceSessionId: "source-session",
        sourceMessageId: "source-message",
        sourceEventId: "source-event"
      }
    });
    expect(proto.context).toBeUndefined();

    const cumulativeWithoutCurrentContext = toProtoSession(stored, {
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        totalTokens: 35,
        contextWindow: 200_000,
        cost: 0.01
      },
      usageMeasuredAt: 21
    });
    expect(cumulativeWithoutCurrentContext.context).toBeUndefined();

    const changed = toProtoEvent({
      id: "session-changed-origin",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 22,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 7,
      traceId: "session-changed-origin",
      payload: { type: "session_changed" }
    }, { session: stored });
    expect(changed.payload?.kind.case).toBe("sessionChanged");
    if (changed.payload?.kind.case !== "sessionChanged") throw new Error("Expected Session change Event.");
    expect(changed.payload.kind.value.session?.automationOrigin).toMatchObject({
      scheduleId: "schedule-1",
      scheduleName: "Nightly",
      runId: "run-1"
    });
  });

  it("round-trips exact Session attention cursors and rejects cross-generation read receipts", () => {
    const stored: StoredSession = {
      revision: 12n,
      descriptor: {
        id: "session-attention",
        backendId: "pi",
        targetId: "target-1",
        title: "Attention",
        binding: { opaqueRef: "opaque:attention", generation: 7 },
        pinned: false,
        archived: false,
        permissionMode: "ask",
        planMode: false,
        fastMode: false,
        attention: {
          kind: "done",
          unread: false,
          subjectCursor: 42n,
          subjectGeneration: 7,
          attentionCursor: 42n,
          attentionGeneration: 7,
          readThroughCursor: 42n,
          readThroughGeneration: 7,
          updatedAt: 1_234
        },
        createdAt: 10,
        updatedAt: 20
      }
    };

    const proto = toProtoSession(stored);
    expect(fromProtoSession(proto).attention).toEqual(stored.descriptor.attention);
    const active = { ...stored.descriptor.attention!, kind: "error" as const, unread: true,
      readThroughCursor: 0n, readThroughGeneration: 0, errorExpiresAt: 14_400_010 };
    const error = toProtoSession({ ...stored, descriptor: { ...stored.descriptor, attention: active } });
    expect(fromProtoSession(error).attention).toEqual(active);
    const invalid = toProtoSession(stored);
    invalid.attention!.errorExpiresAt = toProtoTimestamp(14_400_010);
    expect(() => fromProtoSession(invalid)).toThrow(/Only an unread error/u);

    if (proto.attention === undefined) throw new Error("Expected Session attention");
    proto.attention.readThroughCursor = toProtoEventCursor(42n, 6, 1_234);
    expect(() => fromProtoSession(proto)).toThrow(/read cursor is inconsistent/u);

    proto.attention.unread = true;
    proto.attention.readThroughCursor = toProtoEventCursor(0n, 1, 1_234);
    expect(() => fromProtoSession(proto)).toThrow(/read cursor is inconsistent/u);

    proto.attention.readThroughCursor = toProtoEventCursor(42n, 7, 1_234);
    expect(() => fromProtoSession(proto)).toThrow(/read cursor is inconsistent/u);

    proto.attention.readThroughCursor = toProtoEventCursor(41n, 8, 1_234);
    expect(() => fromProtoSession(proto)).toThrow(/read cursor is inconsistent/u);

    proto.attention.unread = false;
    proto.attention.attentionCursor = toProtoEventCursor(0n, 0, 1_234);
    proto.attention.readThroughCursor = toProtoEventCursor(0n, 0, 1_234);
    expect(() => fromProtoSession(proto)).toThrow(/must reference a durable Event/u);

    const subjectProto = toProtoSession(stored);
    if (subjectProto.attention === undefined) throw new Error("Expected Session attention");
    subjectProto.attention.subjectCursor = toProtoEventCursor(43n, 7, 1_234);
    expect(() => fromProtoSession(subjectProto)).toThrow(/subject cursor is inconsistent/u);
    subjectProto.attention.subjectCursor = toProtoEventCursor(42n, 6, 1_234);
    expect(() => fromProtoSession(subjectProto)).toThrow(/subject cursor is inconsistent/u);
    subjectProto.attention.subjectCursor = toProtoEventCursor(41n, 8, 1_234);
    expect(() => fromProtoSession(subjectProto)).toThrow(/subject cursor is inconsistent/u);
  });

  it.each(["awaiting", "error"] as const)("uses the attention Event timestamp on replay without resetting the %s priority deadline", kind => {
    const payload: EventPayload = {
      type: "session_attention",
      kind,
      ...(kind === "error" ? { errorExpiresAt: 14_400_010 } : {}),
      unread: true,
      subjectCursor: "41",
      subjectGeneration: 3,
      attentionCursor: "41",
      attentionGeneration: 3,
      readThroughCursor: "0",
      readThroughGeneration: 0
    };
    const event: PersistedEvent = {
      id: "event-session-attention",
      sequence: 42n,
      globalCursor: 42n,
      revision: 42n,
      emittedAt: 12_345,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 3,
      traceId: "trace-session-attention",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind.case).toBe("sessionAttentionChanged");
    if (proto.payload?.kind.case !== "sessionAttentionChanged") throw new Error("Expected attention Event");
    expect(fromProtoTimestamp(proto.payload.kind.value.attention?.updatedAt)).toBe(event.emittedAt);
    expect(fromProtoEvent(proto)).toEqual({
      id: event.id,
      emittedAt: event.emittedAt,
      backendId: event.backendId,
      targetId: event.targetId,
      sessionId: event.sessionId,
      generation: event.generation,
      traceId: event.traceId,
      payload: event.payload
    });
  });

  it("round-trips present background-task metadata without inventing unknown progress", () => {
    const error = {
      code: "SUBAGENT_FAILED",
      message: "The delegated task failed safely.",
      phase: "background_task",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Retry the delegated task."
    } as const;
    const payload: EventPayload = {
      type: "background_task",
      taskId: "child-1",
      parentTaskId: "batch-1",
      title: "scout subagent",
      state: "failed",
      detail: "Child process exited.",
      progressRatio: 0.625,
      startedAt: 10_000,
      endedAt: 12_000,
      error
    };
    const event: PersistedEvent = {
      id: "event-background-task",
      sequence: 43n,
      globalCursor: 43n,
      revision: 43n,
      emittedAt: 12_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      generation: 3,
      traceId: "trace-background-task",
      payload
    };

    const proto = toProtoEvent(event);
    if (proto.payload?.kind.case !== "backgroundTaskChanged") throw new Error("Expected BackgroundTaskChangedEvent");
    expect(proto.payload.kind.value.backgroundTask).toMatchObject({
      backgroundTaskId: "child-1",
      parentTaskId: "batch-1",
      state: BackgroundTaskState.FAILED,
      progressRatio: 0.625,
      error: { code: "SUBAGENT_FAILED" }
    });
    expect(fromProtoTimestamp(proto.payload.kind.value.backgroundTask?.startedAt)).toBe(10_000);
    expect(fromProtoTimestamp(proto.payload.kind.value.backgroundTask?.endedAt)).toBe(12_000);
    expect(fromProtoTimestamp(proto.payload.kind.value.backgroundTask?.createdAt)).toBe(event.emittedAt);
    expect(fromProtoTimestamp(proto.payload.kind.value.backgroundTask?.updatedAt)).toBe(event.emittedAt);
    expect(fromProtoEvent(proto).payload).toEqual(payload);

    const withoutProgress = toProtoEvent({
      ...event,
      id: "event-background-task-unknown-progress",
      payload: { type: "background_task", taskId: "child-2", title: "planner subagent", state: "queued" }
    });
    if (withoutProgress.payload?.kind.case !== "backgroundTaskChanged") throw new Error("Expected BackgroundTaskChangedEvent");
    expect(withoutProgress.payload.kind.value.backgroundTask?.progressRatio).toBeUndefined();
    expect(fromProtoEvent(withoutProgress).payload).toEqual({
      type: "background_task",
      taskId: "child-2",
      title: "planner subagent",
      state: "queued"
    });
  });

  it("round-trips complete delegated-run detail and transcript lifecycle metadata", () => {
    const publicError = {
      code: "DELEGATED_FAILED",
      message: "The bounded assignment failed.",
      phase: "delegated_run",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Resume with corrected instructions."
    } as const;
    const run = {
      id: "delegated-1",
      sessionId: "session-1",
      parentRunId: "run-1",
      parentSubagentRunId: "delegated-parent",
      parentTaskId: "task-parent",
      parentToolCallId: "tool-parent",
      logicalAgentId: "logical-1",
      identityAliases: ["alias-1"],
      providerRunIds: ["provider-run-1"],
      state: "failed",
      title: "Verifier",
      description: "Checks a bounded surface",
      assignment: "Inspect every contract field",
      summary: "Found an error",
      route: { providerId: "provider", modelId: "model", thinkingLevel: "high" },
      readOnly: false,
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        totalTokens: 23,
        toolUses: 4,
        durationMs: 1_234,
        costUsd: 0.0123
      },
      capabilities: {
        viewActivity: true,
        viewReturnedResult: true,
        viewFullTranscript: true,
        stop: false,
        steer: false,
        followUp: false,
        resume: true,
        parentContext: "live"
      },
      startedAt: 1_000,
      updatedAt: 2_000,
      endedAt: 2_000,
      error: publicError,
      activity: [{
        sequence: 1,
        kind: "started",
        state: "running",
        summary: "Started",
        lastToolName: "read",
        occurredAt: 1_000
      }, {
        sequence: 2,
        kind: "failed",
        state: "failed",
        summary: "Failed",
        occurredAt: 2_000
      }],
      children: [{
        id: "child-1",
        parentChildId: "child-root",
        identityAliases: ["native-child-1"],
        role: "verifier",
        title: "Verifier child",
        assignment: "Inspect",
        state: "failed",
        readOnly: true,
        route: { providerId: "provider", modelId: "child-model", thinkingLevel: "medium" },
        usage: { totalTokens: 23, toolUses: 4, durationMs: 1_234, costUsd: 0.0123 },
        awaitingApproval: false,
        result: "partial result",
        resultTruncated: true,
        error: publicError,
        startedAt: 1_000,
        endedAt: 2_000
      }, {
        id: "child-root",
        identityAliases: [],
        role: "root",
        state: "completed",
        readOnly: false,
        awaitingApproval: true,
        resultTruncated: false
      }],
      returnedResult: "returned result",
      returnedResultTruncated: true
    } satisfies SubagentRunDetail;
    expect(fromProtoSubagentRunDetail(toProtoSubagentRunDetail(run, {
      revision: 9n,
      generation: 3,
      updatedAt: 2_000
    }))).toEqual(run);

    const transcript = {
      id: "entry-1",
      sequence: 8,
      role: "tool",
      content: "tool failed",
      occurredAt: 1_500,
      childId: "child-1",
      childTitle: "Verifier child",
      toolName: "read",
      toolCallId: "call-1",
      toolPhase: "end",
      toolInputJson: "{\"path\":\"safe.txt\"}",
      isError: true,
      controlAction: "follow_up",
      systemEvent: { kind: "tool_terminal", params: { outcome: "failed" } }
    } satisfies SubagentTranscriptEntry;
    expect(fromProtoSubagentTranscriptEntry(toProtoSubagentTranscriptEntry(transcript)))
      .toEqual(transcript);
    const eventBase = {
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 2_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 3,
      traceId: "delegated:event"
    } as const;
    const runEvent = {
      ...eventBase,
      id: "event-delegated-run",
      payload: { type: "subagent_run", run }
    } satisfies PersistedEvent;
    const transcriptEvent = {
      ...eventBase,
      id: "event-delegated-transcript",
      sequence: 2n,
      globalCursor: 2n,
      revision: 2n,
      payload: { type: "subagent_transcript", subagentRunId: run.id, entry: transcript }
    } satisfies PersistedEvent;
    expect(fromProtoEvent(toProtoEvent(runEvent)).payload).toEqual(runEvent.payload);
    expect(fromProtoEvent(toProtoEvent(transcriptEvent)).payload).toEqual(transcriptEvent.payload);
  });

  it("preserves unknown delegated child/result/error facts instead of materializing false values", () => {
    const run = {
      id: "delegated-sparse",
      sessionId: "session-1",
      logicalAgentId: "logical-sparse",
      identityAliases: [],
      providerRunIds: [],
      state: "running",
      capabilities: {
        viewActivity: false,
        viewReturnedResult: false,
        viewFullTranscript: false,
        stop: false,
        steer: false,
        followUp: false,
        resume: false,
        parentContext: "unknown"
      },
      startedAt: 1,
      updatedAt: 1,
      activity: []
    } satisfies SubagentRunDetail;
    const roundTrip = fromProtoSubagentRunDetail(toProtoSubagentRunDetail(run));
    expect(roundTrip).toEqual(run);
    expect(roundTrip).not.toHaveProperty("children");
    expect(roundTrip).not.toHaveProperty("returnedResultTruncated");

    const transcript = {
      id: "entry-sparse",
      sequence: 1,
      role: "system",
      content: "state changed",
      occurredAt: 2,
      systemEvent: { kind: "state_changed" }
    } satisfies SubagentTranscriptEntry;
    const transcriptRoundTrip = fromProtoSubagentTranscriptEntry(
      toProtoSubagentTranscriptEntry(transcript)
    );
    expect(transcriptRoundTrip).toEqual(transcript);
    expect(transcriptRoundTrip).not.toHaveProperty("isError");
    expect(transcriptRoundTrip.systemEvent).not.toHaveProperty("params");
  });

  it("round-trips text, images, files, and opaque mentions", () => {
    const input = {
      text: "Explain this",
      images: [{
        blob: {
          id: "image-1",
          sha256: "a".repeat(64),
          byteLength: 12,
          mimeType: "image/png",
          fileName: "image.png"
        },
        alt: "diagram"
      }],
      files: [{
        blob: {
          id: "file-1",
          sha256: "b".repeat(64),
          byteLength: 8,
          mimeType: "text/plain",
          fileName: "notes.txt"
        }
      }],
      mentions: [
        { kind: "workspace_file" as const, workspaceId: "workspace-1", label: "README", reference: "README.md" },
        { kind: "workspace_file" as const, workspaceId: "workspace-1", label: "selected lines", reference: "README.md", lineRange: { startLine: 2, endLine: 5 } },
        { kind: "workspace_directory" as const, workspaceId: "workspace-1", label: "sources", reference: "src" },
        { kind: "resource" as const, label: "Docs", reference: "resource-1", discoveredRevision: "revision-1", resourceVersion: "9", runtimeGeneration: 4 },
        {
          kind: "artifact" as const,
          label: "Report",
          reference: "artifact-1",
          sourceSessionId: "session-artifact-source"
        },
        { kind: "session" as const, label: "Earlier task", reference: "task/earlier" }
      ],
      disposition: "steer" as const,
      quotesEncoded: true,
      pastedTextRanges: [{ start: 0, end: 7, display: "Pasted text (1 line)" }]
    };

    const wire = toProtoInputContent(input);
    expect(wire.parts.at(-1)?.content).toMatchObject({
      case: "sessionMention", value: { sessionId: "task/earlier", displayText: "Earlier task" }
    });
    expect(wire.parts.find((part) => part.content.case === "resourceMention")?.content.value).toMatchObject({
      resourceId: "resource-1",
      discoveredRevision: "revision-1",
      resourceVersion: 9n,
      runtimeGeneration: 4n
    });
    expect(fromProtoInputContent(wire, "steer")).toEqual(input);
  });

  it("keeps Artifact source identity in public Queue projections without leaking its private grant", () => {
    const publicInput: PromptInput = {
      text: "@Report",
      images: [],
      files: [],
      mentions: [{
        kind: "artifact",
        label: "Report",
        reference: "artifact-public",
        sourceSessionId: "session-source"
      }],
      mentionRanges: [{ start: 0, end: 7, mentionIndex: 0 }],
      disposition: "prompt"
    };
    const durableInput: PromptInput = {
      ...publicInput,
      artifactReferenceSnapshots: [{
        mentionIndex: 0,
        sourceSessionId: "session-source",
        artifactId: "artifact-public",
        sourceAuthorityFingerprint: `sha256:${"a".repeat(64)}`,
        targetSessionId: "session-target",
        targetAuthorityFingerprint: `sha256:${"b".repeat(64)}`,
        artifactRevision: "3",
        artifactFingerprint: `sha256:${"c".repeat(64)}`
      }]
    };
    const queue: QueueItemRecord = {
      id: "queue-artifact-reference",
      sessionId: "session-target",
      runId: "run-artifact-reference",
      operationId: "operation-artifact-reference",
      disposition: "prompt",
      state: "accepted",
      bodyHash: "d".repeat(64),
      body: durableInput,
      position: 0,
      createdAt: 1,
      updatedAt: 1,
      editLocked: false,
      revision: 1n
    };

    const wire = toProtoQueueItem(queue, {
      backendId: "backend-target",
      targetId: "target-target",
      source: "user",
      generation: 2
    });
    expect(wire.input?.parts).toContainEqual(expect.objectContaining({
      content: {
        case: "artifactMention",
        value: expect.objectContaining({
          artifactId: "artifact-public",
          sourceSessionId: "session-source"
        })
      }
    }));
    const restored = fromProtoQueueItem(wire);
    expect(restored.body).toEqual(publicInput);
    expect(restored.body).not.toHaveProperty("artifactReferenceSnapshots");
    const internal = toProtoQueueItem({ ...queue, body: { ...queue.body, backgroundCommandContinuation: true } },
      { backendId: "backend-target", targetId: "target-target", source: "system", parentRunId: "parent", generation: 2 });
    expect(internal.input).toBeUndefined(); expect(internal.editLocked).toBe(true);
    expect(internal.sourceId).toBe(queue.operationId); expect(internal.queueItemId).toBe(queue.id);
  });

  it("rejects malformed task mention identity at the wire boundary", () => {
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: { case: "sessionMention", value: { sessionId: " task", displayText: "Earlier" } } }]
    }))).toThrow(ProtoMappingError);
  });

  it("rejects missing or malformed Artifact and source Session identities at the public boundary", () => {
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: { case: "artifactMention", value: { artifactId: "artifact-1" } } }]
    }))).toThrow(expect.objectContaining({ fieldPath: "input.parts.artifact_mention.source_session_id" }));
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: {
        case: "artifactMention",
        value: { artifactId: " artifact-1", sourceSessionId: "session-source" }
      } }]
    }))).toThrow(expect.objectContaining({ fieldPath: "input.parts.artifact_mention.artifact_id" }));
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: {
        case: "artifactMention",
        value: { artifactId: "artifact-1", sourceSessionId: "session-source\n" }
      } }]
    }))).toThrow(expect.objectContaining({ fieldPath: "input.parts.artifact_mention.source_session_id" }));
    expect(() => toProtoInputContent({
      text: "",
      images: [],
      files: [],
      mentions: [{
        kind: "artifact",
        label: "Report",
        reference: "artifact-1",
        sourceSessionId: ""
      }],
      disposition: "prompt"
    })).toThrow(expect.objectContaining({ fieldPath: "input.artifact_mention.source_session_id" }));
  });

  it("rejects the former ID-only resource mention wire shape", () => {
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: { case: "resourceMention", value: { resourceId: "resource-1", displayText: "Docs" } } }]
    }))).toThrow(ProtoMappingError);
  });

  it.each([
    { directory: true, lineRange: { startLine: 1, endLine: 2 } },
    { directory: false, lineRange: { startLine: 0, endLine: 2 } },
    { directory: false, lineRange: { startLine: 3, endLine: 2 } }
  ])("rejects invalid workspace mention ranges at the wire boundary: %j", (metadata) => {
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: { case: "workspaceMention", value: { workspaceId: "workspace-1", relativePath: "src/main.ts", ...metadata } } }]
    }))).toThrow("Line ranges require a file");
  });

  it("rejects malformed pasted-text UTF-16 ranges instead of repairing them", () => {
    const base = {
      text: "A😀pasteZ",
      images: [],
      files: [],
      mentions: [],
      disposition: "prompt" as const
    };
    expect(fromProtoInputContent(toProtoInputContent({
      ...base,
      pastedTextRanges: [{ start: 3, end: 8, display: "Pasted text (1 line)" }]
    }))).toMatchObject({ pastedTextRanges: [{ start: 3, end: 8, display: "Pasted text (1 line)" }] });
    expect(() => toProtoInputContent({
      ...base,
      pastedTextRanges: [{ start: 1, end: 2, display: "split surrogate" }]
    })).toThrow(ProtoMappingError);
    expect(() => toProtoInputContent({
      ...base,
      pastedTextRanges: [
        { start: 3, end: 8, display: "later" },
        { start: 0, end: 1, display: "out of order" }
      ]
    })).toThrow(ProtoMappingError);
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: { case: "text", value: "short" } }],
      pastedTextRanges: [create(InlineTextRangeSchema, { start: 0, end: 8, display: "outside" })]
    }))).toThrow(ProtoMappingError);
  });

  it("round-trips the durable quote gate on accepted user message events", () => {
    const payload: EventPayload = {
      type: "message_complete",
      role: "user",
      blocks: [{ kind: "text", text: "> <!-- joko-selection-quote -->\n> selected\n\nreply" }],
      acceptedInput: {
        text: "> <!-- joko-selection-quote -->\n> selected\n\nreply",
        images: [], files: [], mentions: [], disposition: "prompt",
        quotesEncoded: true,
        pastedTextRanges: [{ start: 44, end: 49, display: "Pasted text (1 line)" }]
      },
      automationOrigin: { kind: "scheduler", scheduleId: "schedule-1", scheduleName: "Nightly", runId: "run-1" },
      inputDelivery: "scheduler",
      nativeHistory: { identity: { entryId: "entry-user", rewindBefore: { kind: "session_start" } } }
    };
    const event: PersistedEvent = {
      id: "event-user-quote",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      generation: 1,
      traceId: "trace-user-quote",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "messageStarted",
      value: {
        userInputAccepted: true,
        userInput: { quotesEncoded: true },
        inputDelivery: MessageInputDelivery.SCHEDULER,
        automationOrigin: { scheduleId: "schedule-1", scheduleName: "Nightly", runId: "run-1" },
        nativeIdentity: { entryId: "entry-user", rewindBefore: { kind: { case: "sessionStart", value: {} } } }
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
  });

  it("preserves repeated inline identities through binary input independently of attachment parts", () => {
    const input = {
      text: "😀 @report.txt @report.txt @report.txt paste",
      images: [],
      files: [{ blob: { id: "attachment", sha256: "a".repeat(64), byteLength: 1, mimeType: "text/plain", fileName: "report.txt" } }],
      mentions: [
        {
          kind: "artifact" as const,
          label: "report.txt",
          reference: "artifact-one",
          sourceSessionId: "session-artifact-source"
        },
        { kind: "workspace_file" as const, workspaceId: "workspace-other", label: "report.txt", reference: "report.txt" },
        { kind: "resource" as const, label: "non-inline", reference: "resource-one", discoveredRevision: "revision-one", resourceVersion: "5", runtimeGeneration: 4 }
      ],
      mentionRanges: [
        { start: 3, end: 14, mentionIndex: 0 },
        { start: 15, end: 26, mentionIndex: 1 },
        { start: 27, end: 38, mentionIndex: 0 }
      ],
      pastedTextRanges: [{ start: 39, end: 44, display: "paste" }],
      disposition: "follow_up" as const
    };
    const wire = toProtoInputContent(input);
    const decoded = fromBinary(InputContentSchema, toBinary(InputContentSchema, wire));
    expect(decoded.parts.map((part) => part.content.case)).toEqual(["text", "file", "artifactMention", "workspaceMention", "resourceMention"]);
    expect(fromProtoInputContent(decoded, "follow_up")).toEqual(input);
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      ...wire,
      mentionRanges: [create(InputMentionRangeSchema, { start: 3, end: 14, mentionIndex: 3 })]
    }))).toThrow(/Mention ranges/u);
    expect(() => toProtoInputContent({ ...input, mentionRanges: [{ start: 38, end: 41, mentionIndex: 0 }] })).toThrow(/Mention ranges/u);
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      ...wire,
      mentionRanges: [create(InputMentionRangeSchema, { start: 1, end: 14, mentionIndex: 0 })]
    }))).toThrow(/Mention ranges/u);
    expect(() => fromProtoInputContent(create(InputContentSchema, {
      parts: [{ content: { case: "workspaceMention", value: { relativePath: "report.txt" } } }]
    }))).toThrow(/workspace_id/u);
    expect(() => toProtoInputContent({ ...input, mentions: [{ kind: "workspace_file", label: "report.txt", reference: "report.txt" }], mentionRanges: [] })).toThrow(/workspace_id/u);
  });

  it("projects accepted input separately from native echo and rejects authority without a receipt", () => {
    const acceptedInput = {
      text: "@report.txt",
      images: [], files: [],
      mentions: [{
        kind: "artifact" as const,
        label: "report.txt",
        reference: "artifact-exact",
        sourceSessionId: "session-artifact-source"
      }],
      mentionRanges: [{ start: 0, end: 11, mentionIndex: 0 }],
      disposition: "steer" as const
    };
    const payload: EventPayload = {
      type: "message_complete", role: "user",
      blocks: [{ kind: "text", text: "native expanded input" }],
      acceptedInput,
      inputDelivery: "steer",
      nativeHistory: { identity: { entryId: "native-user-entry", rewindBefore: { kind: "session_start" } } }
    };
    const event: PersistedEvent = {
      id: "event-user-reference", sequence: 1n, globalCursor: 1n, revision: 1n, emittedAt: 1_000,
      backendId: "backend-1", targetId: "target-1", sessionId: "session-1", runId: "run-1", generation: 1,
      traceId: "trace-user-reference", payload
    };
    const wire = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
    expect(wire.payload?.kind).toMatchObject({ case: "messageStarted", value: {
      userInputAccepted: true,
      userInput: { parts: [
        { content: { case: "text", value: "@report.txt" } },
        { content: {
          case: "artifactMention",
          value: { artifactId: "artifact-exact", sourceSessionId: "session-artifact-source" }
        } }
      ], mentionRanges: acceptedInput.mentionRanges },
      nativeIdentity: { entryId: "native-user-entry" }
    } });
    expect(fromProtoEvent(wire).payload).toMatchObject({ acceptedInput, nativeHistory: payload.nativeHistory });
    expect(payload.blocks).toEqual([{ kind: "text", text: "native expanded input" }]);
    if (wire.payload?.kind.case !== "messageStarted") throw new Error("Expected a user message.");
    wire.payload.kind.value.userInputAccepted = false;
    expect(() => fromProtoEvent(wire)).toThrow(/cannot claim/u);
    wire.payload.kind.value.userInput = create(InputContentSchema, {
      parts: [{ content: { case: "text", value: "@report.txt" } }]
    });
    expect(fromProtoEvent(wire).payload).not.toHaveProperty("acceptedInput");
    wire.payload.kind.value.userInput.quotesEncoded = true;
    expect(() => fromProtoEvent(wire)).toThrow(/cannot claim/u);
    expect(() => toProtoEvent({ ...event, payload: { ...payload, role: "assistant" } })).toThrow(/Only user messages/u);
  });

  it("round-trips service-owned continuation identity and its recovery lifecycle", () => {
    const message: PersistedEvent = {
      id: "event-runtime-continuation",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-continuation",
      generation: 1,
      traceId: "trace-runtime-continuation",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Continue" }],
        automaticContinuation: { recoveryId: "recovery-1" }
      }
    };
    const messageProto = toProtoEvent(message);
    expect(messageProto.payload?.kind).toMatchObject({
      case: "messageStarted",
      value: { automaticContinuation: true, runtimeRecoveryId: "recovery-1" }
    });
    expect(fromProtoEvent(messageProto).payload).toEqual(message.payload);

    const lifecycle: PersistedEvent = {
      ...message,
      id: "event-runtime-recovery",
      sequence: 2n,
      globalCursor: 2n,
      traceId: "trace-runtime-recovery",
      payload: {
        type: "runtime_recovery",
        recoveryId: "recovery-1",
        sourceRunId: "run-source",
        continuationRunId: "run-continuation",
        state: "running",
        attempt: 2,
        maximumAttempts: 5,
        sessionTotal: 4,
        delayMs: 6_000,
        routeChanged: true,
        error: {
          code: "UPSTREAM_OVERLOAD",
          message: "Stream disconnected.",
          phase: "stream",
          retryable: true,
          stateMayHaveChanged: true,
          recovery: "Wait for the bounded continuation."
        }
      }
    };
    expect(toProtoEvent(lifecycle).payload?.kind.case).toBe("runtimeRecoveryChanged");
    expect(fromProtoEvent(toProtoEvent(lifecycle)).payload).toEqual(lifecycle.payload);
  });

  it("round-trips authoritative per-message usage on assistant completion", () => {
    const payload: EventPayload = {
      type: "message_complete",
      role: "assistant",
      blocks: [
        { kind: "thinking", text: "Inspect the inputs", redacted: false },
        { kind: "text", text: "Final answer" },
        {
          kind: "image",
          blob: {
            id: "assistant-image",
            sha256: "a".repeat(64),
            byteLength: 42,
            mimeType: "image/png",
            fileName: "answer.png"
          },
          alt: "Rendered answer"
        },
        {
          kind: "artifact",
          blob: {
            id: "assistant-file",
            sha256: "b".repeat(64),
            byteLength: 64,
            mimeType: "text/plain",
            fileName: "answer.txt"
          },
          label: "Answer file"
        },
        { kind: "tool_call", callId: "call-1", name: "lookup", input: "query" },
        { kind: "tool_result", callId: "call-1", output: "result", isError: false }
      ],
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        totalTokens: 23,
        cost: 0.012345
      },
      generationDurationMs: 1_200,
      generationReliable: true,
      nativeHistory: { identity: { entryId: "entry-assistant", parentEntryId: "entry-user" } }
    };
    const event: PersistedEvent = {
      id: "event-assistant-usage",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_000,
      backendId: "backend",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      generation: 1,
      traceId: "trace-assistant-usage",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "messageCompleted",
      value: {
        usage: {
          inputTokens: 11n,
          outputTokens: 7n,
          cacheReadTokens: 3n,
          cacheWriteTokens: 2n,
          totalTokens: 23n,
          costMicros: 12_345n,
          currencyCode: "USD"
        },
        generationDurationMs: 1_200n,
        generationReliable: true,
        nativeIdentity: { entryId: "entry-assistant", parentEntryId: "entry-user" },
        blocks: [
          { content: { case: "thinking", value: { text: "Inspect the inputs", redacted: false } } },
          { content: { case: "text", value: "Final answer" } },
          { content: { case: "image", value: { altText: "Rendered answer", blob: { blobId: "assistant-image" } } } },
          { content: { case: "artifact", value: { label: "Answer file", blob: { blobId: "assistant-file" } } } },
          { content: { case: "toolCall", value: { callId: "call-1", name: "lookup", input: "query" } } },
          { content: { case: "toolResult", value: { callId: "call-1", output: "result", isError: false } } }
        ]
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);

    const missingDuration = toProtoEvent(event);
    if (missingDuration.payload?.kind.case !== "messageCompleted") throw new Error("Expected assistant completion.");
    missingDuration.payload.kind.value.generationDurationMs = undefined;
    expect(() => fromProtoEvent(missingDuration)).toThrow(ProtoMappingError);

    for (const [generationDurationMs, generationReliable] of [[0, true], [0.5, true], [100, false]] as const) {
      const historical = toProtoEvent({ ...event, payload: { ...payload, generationDurationMs, generationReliable } });
      if (historical.payload?.kind.case !== "messageCompleted") throw new Error("Missing historical assistant reply.");
      expect(historical.payload.kind.value.generationDurationMs).toBeUndefined();
      expect(historical.payload.kind.value.generationReliable).toBe(false);
      expect(historical.payload.kind.value.blocks).toEqual(missingDuration.payload.kind.value.blocks);
      historical.payload.kind.value.generationDurationMs = 0n;
      historical.payload.kind.value.generationReliable = true;
      expect(() => fromProtoEvent(historical)).toThrow(ProtoMappingError);
    }

    expect(() => toProtoEvent({
      ...event,
      payload: { ...payload, generationDurationMs: undefined, generationReliable: true }
    })).toThrow(ProtoMappingError);
    expect(() => toProtoEvent({
      ...event,
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [],
        generationDurationMs: 1_200,
        generationReliable: true
      }
    })).toThrow(ProtoMappingError);
  });

  it("round-trips a Backend-neutral extension UI effect without requiring namespaced metadata", () => {
    const event: PersistedEvent = {
      id: "extension-notification",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_000,
      backendId: "backend",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 1,
      traceId: "extension-notification",
      payload: {
        type: "extension_ui_effect",
        effect: "notification",
        text: "Done",
        notificationKind: "warning"
      }
    };

    expect(toProtoEvent(event).payload?.kind).toMatchObject({
      case: "extensionUiEffect",
      value: { text: "Done" }
    });
    expect(fromProtoEvent(toProtoEvent(event)).payload).toEqual(event.payload);
  });

  it("round-trips typed tool-result images without embedding binary data in text output", () => {
    const image = {
      id: "tool-image",
      sha256: "a".repeat(64),
      byteLength: 12,
      mimeType: "image/png",
      fileName: "preview.png"
    };
    const payload: EventPayload = {
      type: "tool_result",
      callId: "read-image",
      name: "read",
      output: "Image Size: 16x16.",
      parts: [
        { kind: "text", text: "Image Size: 16x16." },
        { kind: "image", blob: image, alt: "tool preview" }
      ],
      isError: false
    };
    const event: PersistedEvent = {
      id: "event-tool-image",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      generation: 1,
      traceId: "trace-tool-image",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "toolCallCompleted",
      value: {
        toolCall: {
          result: {
            parts: [
              { content: { case: "text", value: "Image Size: 16x16." } },
              { content: { case: "image", value: { blob: { blobId: "tool-image" }, altText: "tool preview" } } }
            ]
          }
        }
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
    expect(JSON.stringify(proto, (_key, value) => typeof value === "bigint" ? value.toString() : value)).not.toContain("base64");
  });

  it("preserves audio metadata and independent artwork through each binary event shape", () => {
    const blob = { id: "track", sha256: "a".repeat(64), byteLength: 204, mimeType: "audio/wav", fileName: "track.wav" };
    const audioMetadata = { kind: "music" as const, title: "A title", description: "Piano", durationSeconds: 12,
      artwork: { blob: { id: "cover", sha256: "b".repeat(64), byteLength: 99, mimeType: "image/png" }, width: 2, height: 2, alt: "Independent cover" } };
    const artifact = { kind: "artifact" as const, blob, label: "Track", audioMetadata };
    const payloads: PersistedSessionEvent["payload"][] = [
      { type: "artifact", artifact: blob, purpose: "audio", audioMetadata },
      { type: "message_complete", role: "assistant", blocks: [artifact] },
      { type: "tool_result", callId: "tracks", name: "tracks", output: "Published", parts: [{ kind: "text", text: "Published" }, artifact], isError: false }
    ];
    for (const payload of payloads) {
      const event: PersistedEvent = { id: "event", sequence: 1n, globalCursor: 1n, revision: 1n, emittedAt: 1000,
        backendId: "backend", targetId: "target", sessionId: "session", generation: 1, traceId: "trace", payload };
      const restored = fromProtoEvent(fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)))).payload;
      if (restored.type === "artifact") expect(restored).toMatchObject({ artifact: blob, audioMetadata });
      else expect(restored).toEqual(payload);
    }
  });

  it("round-trips append and replace semantics for live tool output", () => {
    const cases = [
      ["append", ToolCallOutputMode.APPEND],
      ["replace", ToolCallOutputMode.REPLACE],
      [undefined, ToolCallOutputMode.UNSPECIFIED]
    ] as const;

    for (const [outputMode, protoMode] of cases) {
      const payload: EventPayload = {
        type: "tool_update",
        callId: "streaming-tool",
        name: "shell",
        output: "chunk",
        parts: [{ kind: "text", text: "chunk" }],
        ...(outputMode === undefined ? {} : { outputMode })
      };
      const event: PersistedEvent = {
        id: `event-tool-update-${outputMode ?? "default"}`,
        sequence: 1n,
        globalCursor: 1n,
        revision: 1n,
        emittedAt: 1_000,
        backendId: "backend-1",
        targetId: "target-1",
        sessionId: "session-1",
        runId: "run-1",
        generation: 1,
        traceId: "trace-tool-update",
        payload
      };

      const proto = toProtoEvent(event);
      expect(proto.payload?.kind).toMatchObject({
        case: "toolCallUpdated",
        value: { outputMode: protoMode }
      });
      expect(fromProtoEvent(proto).payload).toEqual(payload);
    }
  });

  it("round-trips authoritative tool input replacement separately from omission and empty input", () => {
    for (const input of [undefined, "", '{"plan":[{"step":"Inspect","status":"pending"}]}']) {
      const payload: EventPayload = { type: "tool_update", callId: "plan-turn", name: "update_plan", output: "", parts: [{ kind: "text", text: "" }],
        ...(input === undefined ? {} : { input }) };
      const event: PersistedEvent = { id: "input-event", sequence: 1n, globalCursor: 1n, revision: 1n,
        emittedAt: 1000, backendId: "backend", targetId: "target", sessionId: "session", runId: "run",
        generation: 1, traceId: "trace", payload };
      const proto = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
      expect(proto.payload?.kind).toMatchObject({ case: "toolCallUpdated", value: {
        toolCall: { arguments: input === undefined ? [] : [{ fieldPath: "$", value: { case: "text", value: input } }] }
      } });
      expect(fromProtoEvent(proto).payload).toEqual(payload);
    }
  });

  it("round-trips Session-scoped runtime command change events", () => {
    const payload: EventPayload = {
      type: "runtime_commands_changed",
      commands: [
        { name: "review", description: "Review changes", source: "extension", inputMode: "text", loaded: true },
        { name: "release", description: "Release notes", source: "prompt", inputMode: "text", loaded: false },
        { name: "review", description: "Approved Skill", source: "skill", inputMode: "resource_mention", resourceId: "approved-review", loaded: true },
        { name: "review", description: "Independent Skill", source: "skill", inputMode: "resource_mention", resourceId: "other-approved-review", loaded: true }
      ]
    };
    const event: PersistedEvent = {
      id: "event-runtime-commands",
      sequence: 2n,
      globalCursor: 2n,
      revision: 2n,
      emittedAt: 2_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 3,
      traceId: "trace-runtime-commands",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "runtimeCommandsChanged",
      value: {
        commands: [
          expect.objectContaining({ sessionId: "session-1", name: "review", loaded: true }),
          expect.objectContaining({ sessionId: "session-1", name: "release", loaded: false, inputMode: 1 }),
          expect.objectContaining({ sessionId: "session-1", name: "review", resourceId: "approved-review", loaded: true, inputMode: 2 }),
          expect.objectContaining({ sessionId: "session-1", name: "review", resourceId: "other-approved-review", loaded: true, inputMode: 2 })
        ]
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);

    if (proto.payload?.kind.case === "runtimeCommandsChanged") {
      const skill = proto.payload.kind.value.commands[2]!;
      expect(skill.commandId).not.toBe(proto.payload.kind.value.commands[3]!.commandId);
      skill.inputMode = 0;
      expect(() => fromProtoEvent(proto)).toThrow(/input mode is invalid/u);
      skill.inputMode = 2;
      proto.payload.kind.value.commands[0]!.sessionId = "other-session";
    }
    expect(() => fromProtoEvent(proto)).toThrow(/does not match the event identity/u);
  });

  it("round-trips path-free exact Resource usage evidence and rejects unspecified identity", () => {
    const payload: EventPayload = {
      type: "resource_usage",
      occurrenceId: "run-1:resource-skill:command",
      resourceId: "resource-skill",
      entityRevision: "8",
      contentRevision: `sha256:${"a".repeat(64)}`,
      runtimeGeneration: 3,
      version: "2.0.0",
      market: {
        sourceId: "skill_market_source_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        sourceRevision: "7",
        entryId: "skill_market_entry_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        entryRevision: "9",
        entryContentRevision: `sha256:${"a".repeat(64)}`,
        installedContentRevision: `sha256:${"a".repeat(64)}`
      },
      source: "native_skill_command",
      activity: "strong_active",
      action: "command_succeeded"
    };
    const event: PersistedEvent = {
      id: "event-resource-usage",
      sequence: 3n,
      globalCursor: 3n,
      revision: 3n,
      emittedAt: 3_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      operationId: "operation-1",
      generation: 3,
      traceId: "trace-resource-usage",
      payload
    };
    const proto = fromBinary(EventSchema, toBinary(EventSchema, toProtoEvent(event)));
    expect(proto.payload?.kind).toMatchObject({
      case: "resourceUsageRecorded",
      value: {
        occurrenceId: payload.occurrenceId,
        resourceId: payload.resourceId,
        runtimeGeneration: 3n
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
    expect(JSON.stringify(proto, (_key, value) => typeof value === "bigint" ? value.toString() : value))
      .not.toMatch(/path|prompt|parameter/iu);
    if (proto.payload?.kind.case !== "resourceUsageRecorded") throw new Error("Expected ResourceUsageRecordedEvent");
    proto.payload.kind.value.activity = ResourceUsageActivity.UNSPECIFIED;
    expect(() => fromProtoEvent(proto)).toThrow(/activity is required/u);
  });

  it("round-trips typed message deletion events and fences their Session identity", () => {
    const payload: EventPayload = {
      type: "message_deleted",
      requestedEventId: "event-assistant-selected",
      deletedEventIds: ["event-assistant-selected", "event-tool-output"]
    };
    const event: PersistedEvent = {
      id: "event-message-deleted",
      sequence: 3n,
      globalCursor: 3n,
      revision: 3n,
      emittedAt: 3_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      operationId: "delete-operation",
      generation: 4,
      traceId: "trace-message-deleted",
      payload
    };
    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "messageDeleted",
      value: {
        productSessionId: "session-1",
        requestedEventId: "event-assistant-selected",
        deletedEventIds: ["event-assistant-selected", "event-tool-output"]
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
    if (proto.payload?.kind.case === "messageDeleted") {
      proto.payload.kind.value.productSessionId = "other-session";
    }
    expect(() => fromProtoEvent(proto)).toThrow(/does not match the event identity/u);
  });

  it("round-trips a redacted native context boundary and rejects an unscoped reason", () => {
    const payload: EventPayload = {
      type: "context_rebuild",
      reason: "context_overflow",
      handoff: "[JOKO SAFE CONTEXT HANDOFF]\nSurviving conversation.",
      sourceRunId: "source-run",
      replayScheduled: true
    };
    const event: PersistedEvent = {
      id: "event-context-rebuilt",
      sequence: 4n,
      globalCursor: 4n,
      revision: 4n,
      emittedAt: 4_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "source-run",
      operationId: "context-rebuild-operation",
      generation: 5,
      traceId: "trace-context-rebuilt",
      payload
    };
    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "contextRebuilt",
      value: {
        productSessionId: "session-1",
        reason: ContextRebuildReason.CONTEXT_OVERFLOW,
        handoff: payload.handoff,
        sourceRunId: "source-run",
        replayScheduled: true
      }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
    if (proto.payload?.kind.case !== "contextRebuilt") throw new Error("Expected ContextRebuiltEvent");
    proto.payload.kind.value.productSessionId = "other-session";
    expect(() => fromProtoEvent(proto)).toThrow(/does not match the event identity/u);
    proto.payload.kind.value.productSessionId = "session-1";
    proto.payload.kind.value.reason = ContextRebuildReason.UNSPECIFIED;
    expect(() => fromProtoEvent(proto)).toThrow(/reason is required/u);
  });

  it("round-trips the typed Session reset boundary and fences its Product Session identity", () => {
    const payload: EventPayload = { type: "session_reset" };
    const event: PersistedEvent = {
      id: "event-session-reset",
      sequence: 4n,
      globalCursor: 4n,
      revision: 4n,
      emittedAt: 4_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      operationId: "reset-operation",
      generation: 5,
      traceId: "trace-session-reset",
      payload
    };
    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "sessionReset",
      value: { productSessionId: "session-1" }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
    if (proto.payload?.kind.case === "sessionReset") {
      proto.payload.kind.value.productSessionId = "other-session";
    }
    expect(() => fromProtoEvent(proto)).toThrow(/does not match the event identity/u);
  });

  it("round-trips a task history pruning boundary and preserves the active-context reset flag", () => {
    const payload: EventPayload = { type: "history_pruned", activeContextReset: true };
    const event: PersistedEvent = {
      id: "event-history-pruned",
      sequence: 5n,
      globalCursor: 5n,
      revision: 5n,
      emittedAt: 5_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 6,
      traceId: "trace-history-pruned",
      payload
    };
    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "historyPruned",
      value: { productSessionId: "session-1", activeContextReset: true }
    });
    expect(fromProtoEvent(proto).payload).toEqual(payload);
    if (proto.payload?.kind.case === "historyPruned") {
      proto.payload.kind.value.productSessionId = "other-session";
    }
    expect(() => fromProtoEvent(proto)).toThrow(/does not match the event identity/u);
  });

  it("carries Pi retry budgets and absolute countdown deadlines through RetryChangedEvent", () => {
    const overloadNotice = {
      code: "UPSTREAM_OVERLOAD",
      message: "redacted capacity detail",
      phase: "retry",
      retryable: true,
      stateMayHaveChanged: false,
      recovery: "Wait for the bounded retry policy."
    } as const;
    const payload: EventPayload = {
      type: "retry",
      state: "waiting",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 2_500,
      error: overloadNotice
    };
    const event: PersistedEvent = {
      id: "event-retry-waiting",
      sequence: 3n,
      globalCursor: 3n,
      revision: 3n,
      emittedAt: 10_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-2",
      generation: 1,
      traceId: "trace-retry-waiting",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind).toMatchObject({
      case: "retryChanged",
      value: {
        runId: "run-1",
        attemptId: "attempt-2",
        attemptNumber: 2,
        maxAttempts: 5,
        error: { code: "UPSTREAM_OVERLOAD", retryable: true }
      }
    });
    if (proto.payload?.kind.case !== "retryChanged") throw new Error("Expected RetryChangedEvent");
    expect(proto.payload.kind.value.state).toBe(RetryState.WAITING);
    expect(fromProtoTimestamp(proto.payload.kind.value.retryAt)).toBe(12_500);
    expect(fromProtoEvent(proto).payload).toEqual(payload);

    proto.payload.kind.value.maxAttempts = undefined;
    expect(fromProtoEvent(proto).payload).toEqual({
      type: "retry",
      state: "waiting",
      attempt: 2,
      delayMs: 2_500,
      error: overloadNotice
    });

    const immediate = toProtoEvent({
      ...event,
      id: "event-retry-immediate",
      payload: { type: "retry", state: "waiting", attempt: 1 }
    });
    if (immediate.payload?.kind.case !== "retryChanged") throw new Error("Expected RetryChangedEvent");
    expect(fromProtoTimestamp(immediate.payload.kind.value.retryAt)).toBe(event.emittedAt);
    expect(immediate.payload.kind.value.error).toBeUndefined();
  });

  it("maps an explicit neutral retry state to UNSPECIFIED", () => {
    const event: PersistedEvent = {
      id: "event-retry-finished",
      sequence: 4n,
      globalCursor: 4n,
      revision: 4n,
      emittedAt: 20_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-3",
      generation: 1,
      traceId: "trace-retry-finished",
      payload: { type: "retry", state: "unknown", attempt: 3 }
    };

    const neutral = toProtoEvent(event);
    if (neutral.payload?.kind.case !== "retryChanged") throw new Error("Expected RetryChangedEvent");
    expect(neutral.payload.kind.value.state).toBe(RetryState.UNSPECIFIED);
    expect(fromProtoEvent(neutral).payload).toEqual(event.payload);
  });

  it("publishes exact compaction lifecycles", () => {
    const terminalError = {
      code: "PI_COMPACTION_FAILED",
      message: "summary provider failed",
      phase: "compaction",
      retryable: false,
      stateMayHaveChanged: false,
      recovery: "Retry the operation."
    } as const;
    const cases = [
      { state: "started", reason: "manual", automatic: false, willRetry: undefined, protoState: CompactionState.STARTED, error: undefined },
      { state: "completed", reason: "threshold", automatic: true, willRetry: false, protoState: CompactionState.COMPLETED, error: undefined },
      { state: "no_op", reason: "threshold", automatic: true, willRetry: false, protoState: CompactionState.NO_OP, error: undefined },
      { state: "aborted", reason: "overflow", automatic: true, willRetry: false, protoState: CompactionState.ABORTED, error: undefined },
      { state: "failed", reason: "manual", automatic: false, willRetry: true, protoState: CompactionState.FAILED, error: terminalError }
    ] as const;

    for (const [index, item] of cases.entries()) {
      const payload: EventPayload = {
        type: "compaction",
        reason: item.reason,
        compactionId: `compaction-${index}`,
        state: item.state,
        boundaryEntryId: "boundary-7",
        tokensBefore: 12_345,
        tokensAfter: 2_345,
        automatic: item.automatic,
        ...(item.willRetry === undefined ? {} : { willRetry: item.willRetry }),
        ...(item.error === undefined ? {} : { error: item.error })
      };
      const event: PersistedEvent = {
        id: `event-compaction-${index}`,
        sequence: BigInt(index + 1),
        globalCursor: BigInt(index + 1),
        revision: BigInt(index + 1),
        emittedAt: 20_000 + index,
        backendId: "pi",
        targetId: "target-1",
        sessionId: "session-1",
        generation: 1,
        traceId: `trace-compaction-${index}`,
        payload
      };

      const proto = toProtoEvent(event);
      expect(proto.payload?.kind).toMatchObject({
        case: "compactionChanged",
        value: {
          compactionId: `compaction-${index}`,
          state: item.protoState,
          boundaryId: "boundary-7",
          tokensBefore: 12_345n,
          tokensAfter: 2_345n,
          automatic: item.automatic,
          reason: item.reason,
          willRetry: item.willRetry,
          ...(item.error === undefined ? {} : { error: expect.objectContaining({ code: "PI_COMPACTION_FAILED" }) })
        }
      });
      expect(fromProtoEvent(proto).payload).toEqual(payload);
    }

  });

  it("round-trips typed schedule and interaction requests", () => {
    const schedule: ScheduleRecord = {
      id: "schedule-1",
      backendId: "pi",
      targetId: "target-1",
      sessionMode: "bound",
      sessionId: "session-1",
      name: "Every minute",
      kind: "interval",
      expression: "60000",
      anchorAt: 12_345,
      timezone: "Asia/Shanghai",
      enabled: true,
      prompt: { text: "status", images: [], files: [], mentions: [], disposition: "prompt" },
      executionSnapshot: {
        providerId: "anthropic",
        modelId: "claude-test",
        effort: "high",
        fastMode: true,
        permissionMode: "auto",
        planMode: true,
        extraDirectoryIds: ["extra-1"],
        useWorktree: false,
        refreshWorktreeRemote: false,
        scheduler: {
          format: 1,
          silentWhenIdle: true,
          notify: { desktop: false },
          executionMode: "agent",
          expireAt: 90_000,
          preRunHook: {
            command: "node .joko/hooks/nightly.mjs",
            filePath: "D:\\workspace\\.joko\\hooks\\nightly.mjs",
            timeoutMs: 30_000
          }
        }
      },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      nextRunAt: 70_000,
      createdAt: 10_000,
      updatedAt: 20_000,
      revision: 9n
    };
    const history: ScheduleRunRecord = {
      id: 12n,
      scheduleId: schedule.id,
      runId: "schedule-run-12",
      firedAt: 65_000,
      finishedAt: 66_000,
      status: "failed",
      detail: {
        script: {
          error: "Authorization: Bearer super-secret-schedule-history",
          resultText: "result Authorization: Bearer super-secret-schedule-history"
        },
        costAttribution: "zero"
      },
      revision: 1n
    };
    const protoSchedule = toProtoSchedule(schedule, [history]);
    expect(protoSchedule.execution).toMatchObject({
      executionMode: ScheduleExecutionMode.AGENT,
      silentWhenIdle: true,
      notify: { desktop: false },
      preRunHook: { command: "node .joko/hooks/nightly.mjs", timeout: { seconds: 30n } }
    });
    expect(protoSchedule.recentRuns[0]).toMatchObject({
      triggerId: "12",
      runId: "schedule-run-12",
      state: RunState.FAILED,
      zeroCost: true,
      error: { code: "SCHEDULE_EXECUTION_FAILED" }
    });
    expect(protoSchedule.recentRuns[0]?.finishedAt).toEqual(toProtoTimestamp(66_000));
    expect(protoSchedule.recentRuns[0]?.resultText).not.toContain("super-secret-schedule-history");
    expect(protoSchedule.recentRuns[0]?.error?.message).not.toContain("super-secret-schedule-history");

    const failedRun: StoredRun = {
      descriptor: { id: history.runId, sessionId: "session-1", source: "schedule", state: "failed",
        createdAt: history.firedAt, endedAt: 67_000 },
      revision: 1n
    };
    const runs = new Map([[history.runId, failedRun]]);
    const admissionFailure = toProtoSchedule(schedule, [{ ...history, finishedAt: undefined }], runs).recentRuns[0];
    expect(admissionFailure).toMatchObject({
      state: RunState.FAILED, finishedAt: toProtoTimestamp(67_000), duration: { seconds: 2n }
    });
    expect(toProtoSchedule(schedule, [history], runs).recentRuns[0]?.finishedAt).toEqual(toProtoTimestamp(66_000));

    const mappedSchedule = fromProtoSchedule(protoSchedule, 9n);
    expect(mappedSchedule).toMatchObject({
      id: "schedule-1",
      sessionMode: "bound",
      kind: "interval",
      expression: "60000",
      anchorAt: 12_345,
      expectedRevision: 9n,
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      executionSnapshot: {
        providerId: "anthropic",
        modelId: "claude-test",
        effort: "high",
        fastMode: true,
        permissionMode: "auto",
        planMode: true,
        extraDirectoryIds: ["extra-1"],
        useWorktree: false,
        refreshWorktreeRemote: false,
        scheduler: {
          format: 1,
          silentWhenIdle: true,
          notify: { desktop: false },
          executionMode: "agent",
          expireAt: 90_000,
          preRunHook: {
            command: "node .joko/hooks/nightly.mjs",
            filePath: "D:\\workspace\\.joko\\hooks\\nightly.mjs",
            timeoutMs: 30_000
          }
        }
      }
    });

    const interaction: InteractionRecord = {
      id: "interaction-1",
      sessionId: "session-1",
      runId: "run-1",
      generation: 7,
      kind: "permission",
      status: "open",
      payload: {
        id: "interaction-1",
        kind: "permission",
        title: "Run tool?",
        toolName: "bash",
        summary: "Writes a file",
        risk: "high",
        choices: ["allow_once", "deny_once"]
      },
      createdAt: 1_000,
      revision: 10n
    };
    const protoInteraction = toProtoInteraction(interaction, { backendId: "pi", targetId: "target-1" });
    expect(fromProtoInteraction(protoInteraction, "trace-1").payload).toEqual(interaction.payload);

    const resolved = toProtoInteraction({
      ...interaction,
      status: "resolved",
      decision: { kind: "selected", value: "allow_once" },
      resolvedAt: 2_000
    }, { backendId: "pi", targetId: "target-1" });
    expect(fromProtoInteractionDecision(resolved.resolution!)).toEqual({ kind: "decision", value: "allow_once" });
    expect(() => toProtoInteraction({
      ...interaction,
      status: "resolved",
      decision: { kind: "confirmed", confirmed: true },
      resolvedAt: 2_000
    }, { backendId: "pi", targetId: "target-1" })).toThrow(ProtoMappingError);
  });

  it("round-trips fresh Schedule isolation fields and rejects incompatible durable bindings", () => {
    const schedule: ScheduleRecord = {
      id: "schedule-isolated",
      backendId: "pi",
      targetId: "target-project",
      sessionMode: "fresh",
      name: "Isolated inspection",
      kind: "manual",
      timezone: "UTC",
      enabled: true,
      prompt: { text: "Inspect the project", images: [], files: [], mentions: [], disposition: "prompt" },
      executionSnapshot: {
        permissionMode: "ask",
        planMode: false,
        useWorktree: true,
        worktreeSourceRef: "refs/heads/feature/scheduler",
        refreshWorktreeRemote: true,
        scheduler: {
          format: 1,
          silentWhenIdle: false,
          notify: { desktop: true },
          executionMode: "agent"
        }
      },
      overlapPolicy: "queue",
      misfirePolicy: "run_once",
      createdAt: 10_000,
      updatedAt: 10_000,
      revision: 4n
    };

    const proto = toProtoSchedule(schedule);
    expect(proto.execution).toMatchObject({
      useWorktree: true,
      worktreeSourceRef: "refs/heads/feature/scheduler",
      refreshWorktreeRemote: true
    });
    expect(fromProtoSchedule(proto, 4n)).toMatchObject({
      sessionMode: "fresh",
      executionSnapshot: {
        useWorktree: true,
        worktreeSourceRef: "refs/heads/feature/scheduler",
        refreshWorktreeRemote: true,
        scheduler: {
          format: 1,
          silentWhenIdle: false,
          notify: { desktop: true },
          executionMode: "agent"
        }
      }
    });

    proto.sessionMode = ScheduleSessionMode.PERSISTENT;
    expect(() => fromProtoSchedule(proto, 4n)).toThrow(ProtoMappingError);
    proto.sessionMode = ScheduleSessionMode.FRESH;
    proto.execution!.useWorktree = false;
    expect(() => fromProtoSchedule(proto, 4n)).toThrow(ProtoMappingError);
  });

  it("projects the content-free Scheduler runtime snapshot exactly", () => {
    const snapshot = toProtoSchedulerRuntime({
      schedulerInstanceId: "scheduler-instance-1",
      processId: 42,
      inFlight: 3,
      slotsInUse: 1,
      maxConcurrentRuns: 8,
      prechecksInUse: 1,
      maxConcurrentPrechecks: 24,
      inFlightRuns: [{
        scheduleId: "schedule-1",
        scheduleName: "Nightly",
        runId: "run-1",
        source: "automatic",
        executionMode: "agent",
        startedAt: 10_000,
        slotWaitMs: 3_000,
        phase: "running",
        lastProgressAt: 12_000
      }, {
        scheduleId: "schedule-2",
        runId: "run-2",
        source: "run-now",
        executionMode: "script",
        startedAt: 11_000,
        phase: "queued",
        lastProgressAt: 11_500
      }, {
        scheduleId: "schedule-check", runId: "run-check", source: "automatic",
        phase: "precheck", startedAt: 11_000, lastProgressAt: 11_500
      }],
      waitingSchedules: [{ scheduleId: "schedule-3", scheduleName: "Waiting", waitingSince: 9_000, waitingForPrecheck: true }]
    });
    expect(snapshot).toMatchObject({
      schedulerInstanceId: "scheduler-instance-1",
      processId: 42,
      inFlight: 3,
      slotsInUse: 1,
      maxConcurrentRuns: 8,
      prechecksInUse: 1,
      maxConcurrentPrechecks: 24,
      inFlightRuns: [{
        source: ScheduleFireSource.AUTOMATIC,
        executionMode: ScheduleExecutionMode.AGENT,
        phase: ScheduleRunPhase.RUNNING,
        slotWait: { seconds: 3n }
      }, {
        source: ScheduleFireSource.RUN_NOW,
        executionMode: ScheduleExecutionMode.SCRIPT,
        phase: ScheduleRunPhase.QUEUED
      }, {
        phase: ScheduleRunPhase.CLAIMING,
        inPrecheck: true
      }],
      waitingTasks: [{ scheduleId: "schedule-3", scheduleName: "Waiting", waitingForPrecheck: true }]
    });
  });

  it("projects explicit stalled and recovering Scheduler phases", () => {
    const snapshot = toProtoSchedulerRuntime({
      schedulerInstanceId: "scheduler-recovery",
      inFlight: 2,
      slotsInUse: 1,
      maxConcurrentRuns: 8,
      prechecksInUse: 0,
      maxConcurrentPrechecks: 24,
      inFlightRuns: [{
        scheduleId: "schedule-stalled",
        runId: "run-stalled",
        source: "automatic",
        executionMode: "agent",
        startedAt: 8_000,
        phase: "stalled",
        lastProgressAt: 9_000
      }, {
        scheduleId: "schedule-recovering",
        runId: "run-recovering",
        source: "automatic",
        executionMode: "agent",
        startedAt: 8_000,
        phase: "recovering",
        lastProgressAt: 8_500
      }],
      waitingSchedules: []
    });

    expect(snapshot.inFlightRuns.map((run) => run.phase)).toEqual([
      ScheduleRunPhase.STALLED,
      ScheduleRunPhase.RECOVERING
    ]);
  });

  it("projects and round-trips the deadline of a timed extension interaction", () => {
    const interaction: InteractionRecord = {
      id: "timed-extension",
      sessionId: "session-1",
      generation: 7,
      kind: "extension_confirm",
      status: "dismissed",
      payload: {
        id: "timed-extension",
        kind: "extension_confirm",
        extensionId: "generic-extension",
        title: "Continue?",
        message: "Proceed",
        timeoutMs: 2_500
      },
      dismissalReason: "The Pi extension interaction expired.",
      createdAt: 1_000,
      resolvedAt: 3_500,
      revision: 11n
    };

    const proto = toProtoInteraction(interaction, { backendId: "pi", targetId: "target-1" });
    expect(proto.state).toBe(InteractionState.EXPIRED);
    expect(fromProtoTimestamp(proto.expiresAt)).toBe(3_500);
    expect(fromProtoInteraction(proto, "trace-timed").payload).toEqual(interaction.payload);
  });

  it("projects current typed Extension UI decision envelopes", () => {
    const base: Omit<InteractionRecord, "decision"> = {
      id: "extension-confirm",
      sessionId: "session-1",
      generation: 7,
      kind: "extension_confirm",
      status: "resolved",
      payload: {
        id: "extension-confirm",
        kind: "extension_confirm",
        extensionId: "generic-extension",
        title: "Continue?",
        message: "Proceed"
      },
      createdAt: 1_000,
      resolvedAt: 2_000,
      revision: 11n
    };
    const decisions = [
      [{ kind: "selected", value: "continue" }, "continue"],
      [{ kind: "confirmed", confirmed: true }, true],
      [{ kind: "cancelled" }, { cancelled: true }]
    ] as const;
    for (const [decision, expected] of decisions) {
      const proto = toProtoInteraction({ ...base, decision }, { backendId: "pi", targetId: "target-1" });
      expect(fromProtoInteractionDecision(proto.resolution!)).toEqual({ kind: "decision", value: expected });
    }
  });

  it("round-trips shared-provider credential trust metadata and TRUST_PROVIDER_SHARE decision", () => {
    const interaction: InteractionRecord = {
      id: "hosted-executor:2:trust-1",
      sessionId: "session-1",
      generation: 2,
      kind: "permission",
      status: "resolved",
      payload: {
        id: "hosted-executor:2:trust-1",
        kind: "permission",
        title: "Allow credential access",
        toolName: "read",
        summary: "Read .env",
        sharedProviderTrust: { ownerName: "Magi", providerName: "Anthropic" },
        risk: "high",
        choices: ["allow_once", "allow_for_session", "trust_provider_share", "deny_once"]
      },
      decision: { kind: "selected", value: "trust_provider_share" },
      createdAt: 1_000,
      resolvedAt: 2_000,
      revision: 3n
    };
    const proto = toProtoInteraction(interaction, { backendId: "shared-provider-1", targetId: "target-1" });
    expect(proto.request.case).toBe("permission");
    if (proto.request.case === "permission") {
      expect(proto.request.value.sharedProviderTrust).toMatchObject({ ownerName: "Magi", providerName: "Anthropic" });
      expect(proto.request.value.allowedDecisions).toContain(PermissionDecisionKind.TRUST_PROVIDER_SHARE);
    }
    expect(fromProtoInteraction(proto, "trace-trust").payload).toEqual(interaction.payload);
    expect(fromProtoInteractionDecision(proto.resolution!)).toEqual({ kind: "decision", value: "trust_provider_share" });
  });

  it("round-trips typed multi-field questions and all three Pi plan review decisions", () => {
    const question: InteractionRecord = {
      id: "question-1",
      sessionId: "session-1",
      generation: 7,
      kind: "question",
      status: "resolved",
      payload: {
        id: "question-1",
        kind: "question",
        title: "Input required",
        prompt: "Answer all fields",
        fields: [
          { id: "branch", label: "Branch", required: true, kind: "single", choices: [
            { id: "main", label: "main" },
            { id: "release", label: "release", description: "stable" }
          ], allowOther: true },
          { id: "checks", label: "Checks", required: true, kind: "multiple", choices: [
            { id: "unit", label: "unit" },
            { id: "e2e", label: "e2e" }
          ], defaultChoiceIds: [], minimumSelections: 1, maximumSelections: 3, allowOther: true },
          { id: "notes", label: "Notes", required: false, kind: "text", multiline: true }
        ]
      },
      decision: { kind: "question", answers: {
        branch: { kind: "single", selection: { kind: "choice", choiceId: "main" } },
        checks: { kind: "multiple", choiceIds: ["unit", "e2e"], otherText: "lint" },
        notes: { kind: "text", value: "keep API" }
      } },
      createdAt: 1_000,
      resolvedAt: 2_000,
      revision: 10n
    };
    const protoQuestion = toProtoInteraction(question, { backendId: "pi", targetId: "target-1" });
    expect(fromProtoInteraction(protoQuestion, "trace-question").payload).toEqual(question.payload);
    expect(fromProtoInteractionDecision(protoQuestion.resolution!)).toEqual({
      kind: "decision",
      value: {
        branch: { kind: "single", selection: { kind: "choice", choiceId: "main" } },
        checks: { kind: "multiple", choiceIds: ["unit", "e2e"], otherText: "lint" },
        notes: { kind: "text", value: "keep API" }
      }
    });

    for (const decision of ["execute", "stay", "refine"] as const) {
      const editedPlan = decision === "execute" ? "1. Inspect.\n2. Add a verification step.\n" : undefined;
      const plan: InteractionRecord = {
        id: `plan-${decision}`,
        sessionId: "session-1",
        generation: 7,
        kind: "plan_review",
        status: "resolved",
        payload: {
          id: `plan-${decision}`,
          kind: "plan_review",
          title: "Review Pi plan",
          markdown: "1. Inspect\n2. Change",
          choices: ["execute", "stay", "refine"],
          ...(editedPlan === undefined ? {} : { editable: true })
        },
        decision: { kind: "plan_review", decision, feedback: `feedback:${decision}`, ...(editedPlan === undefined ? {} : { editedPlan }) },
        createdAt: 1_000,
        resolvedAt: 2_000,
        revision: 10n
      };
      const protoPlan = toProtoInteraction(plan, { backendId: editedPlan === undefined ? "pi" : "codex", targetId: "target-1" });
      expect(fromProtoInteraction(protoPlan, "trace-plan").payload).toEqual(plan.payload);
      expect(fromProtoInteractionDecision(protoPlan.resolution!)).toEqual({
        kind: "decision",
        value: { decision, feedback: `feedback:${decision}`, ...(editedPlan === undefined ? {} : { editedPlan }) }
      });
    }
  });

  it("round-trips durable event identity and typed payloads", () => {
    const event: PersistedEvent = {
      id: "event-1",
      sequence: 3n,
      revision: 12n,
      globalCursor: 22n,
      emittedAt: 1_234,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-1",
      operationId: "operation-1",
      generation: 7,
      traceId: "trace-1",
      payload: { type: "text_delta", blockId: "message-1", delta: "hello" },
      pi: {
        rpcEventType: "message_update",
        entryId: "opaque-entry",
        parentEntryId: "opaque-parent",
        contentIndex: 2,
        payload: {
          case: "messageLifecycle",
          value: {
            kind: "message_update",
            nativeMessageId: "opaque-message",
            nativeEntryId: "opaque-entry",
            parentEntryId: "opaque-parent",
            role: "assistant",
            contentIndex: 2
          }
        }
      }
    };

    const mapped = fromProtoEvent(toProtoEvent(event));
    expect(mapped).toMatchObject({
      id: "event-1",
      emittedAt: 1_234,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      runId: "run-1",
      attemptId: "attempt-1",
      operationId: "operation-1",
      generation: 7,
      traceId: "trace-1",
      payload: event.payload,
      pi: event.pi
    });
  });

  it("round-trips a zero-line extension widget separately from its explicit clear", () => {
    const base: Omit<PersistedEvent, "id" | "payload"> = {
      sequence: 1n,
      revision: 1n,
      globalCursor: 1n,
      emittedAt: 1_234,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 1,
      traceId: "extension-widget"
    };
    const empty: PersistedEvent = {
      ...base,
      id: "extension-widget-empty",
      payload: {
        type: "extension_widget",
        key: "",
        lines: [],
        placement: "above_editor",
        removed: false
      }
    };
    const removed: PersistedEvent = {
      ...base,
      id: "extension-widget-removed",
      payload: {
        type: "extension_widget",
        key: "",
        lines: [],
        placement: "above_editor",
        removed: true
      }
    };

    expect(fromProtoEvent(toProtoEvent(empty)).payload).toEqual(empty.payload);
    expect(fromProtoEvent(toProtoEvent(removed)).payload).toEqual(removed.payload);
  });

  it("round-trips an explicit unknown current-context observation without fabricating cumulative tokens", () => {
    const event: PersistedEvent = {
      id: "context-cleared",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_234,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 1,
      traceId: "context-cleared",
      payload: { type: "context_cleared" }
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind.case).toBe("contextUsageChanged");
    if (proto.payload?.kind.case !== "contextUsageChanged") throw new Error("Expected context usage event.");
    expect(proto.payload.kind.value.context).toBeUndefined();
    expect(fromProtoEvent(proto).payload).toEqual({ type: "context_cleared" });
  });

  it("round-trips every declared Pi metadata oneof without an opaque JSON tunnel", () => {
    const extensionEffects: readonly Extract<
      PiEventMetadata["payload"],
      { readonly case: "extensionUiEffect" }
    >["value"]["effect"][] = [
      { case: "notify", value: { message: "Done", kind: "info" } },
      { case: "status", value: { statusKey: "lint", statusText: "Running" } },
      { case: "widget", value: { widgetKey: "checks", lines: ["1/2"], placement: "below_editor", removed: false } },
      { case: "title", value: { title: "New title" } },
      { case: "editorText", value: { text: "prefill" } }
    ];
    const metadataCases: readonly PiEventMetadata[] = [
      {
        rpcEventType: "rpc_acknowledgement",
        payload: { case: "rpcAcknowledgement", value: { requestId: "rpc-1", command: "follow_up", accepted: true, cancelled: false } }
      },
      {
        rpcEventType: "native_state",
        leafId: "leaf-1",
        payload: {
          case: "nativeState",
          value: {
            nativeSessionId: "native-1",
            nativeSessionName: "Session",
            nativeSessionFileDisplay: "session.jsonl",
            model: { providerId: "provider", modelId: "model" },
            thinkingLevel: "high",
            streaming: true,
            compacting: false,
            steeringMode: "all",
            followUpMode: "one_at_a_time",
            autoCompaction: true,
            autoRetry: false,
            messageCount: 12,
            pendingMessageCount: 2,
            activeLeafId: "leaf-1"
          }
        }
      },
      {
        rpcEventType: "message_update",
        entryId: "entry-1",
        parentEntryId: "parent-1",
        contentIndex: 3,
        payload: {
          case: "messageLifecycle",
          value: {
            kind: "message_update",
            nativeMessageId: "message-1",
            nativeEntryId: "entry-1",
            parentEntryId: "parent-1",
            role: "assistant",
            contentIndex: 3
          }
        }
      },
      {
        rpcEventType: "tool_execution_update",
        contentIndex: 4,
        nativeToolName: "read",
        payload: {
          case: "toolLifecycle",
          value: { nativeToolCallId: "tool-1", toolName: "read", builtInKind: "read", phase: "update", contentIndex: 4 }
        }
      },
      {
        rpcEventType: "bash_execution_update",
        payload: {
          case: "bashUpdate",
          value: {
            nativeBashId: "bash-1",
            commandDisplay: "pnpm test",
            stdoutDelta: "ok",
            stderrDelta: "",
            completed: true,
            exitCode: 0,
            excludedFromContext: false
          }
        }
      },
      {
        rpcEventType: "queue_update",
        payload: {
          case: "queueUpdate",
          value: {
            steering: [{ nativeQueueId: "queued-1", textPreview: "Fix tests", imageCount: 1, queuedAt: 1_234 }],
            followUp: [],
            steeringMode: "one_at_a_time",
            followUpMode: "all"
          }
        }
      },
      {
        rpcEventType: "compaction_update",
        parentEntryId: "boundary-1",
        payload: {
          case: "compactionUpdate",
          value: {
            compactionId: "compaction-1",
            trigger: "manual",
            reason: "manual",
            willRetry: false,
            state: "completed",
            boundaryEntryId: "boundary-1",
            tokensBefore: 10_000,
            tokensAfter: 2_000,
            summaryPreview: "summary"
          }
        }
      },
      {
        rpcEventType: "retry_update",
        payload: {
          case: "retryUpdate",
          value: { state: "waiting", attemptNumber: 2, retryAt: 2_345, reason: "rate limit" }
        }
      },
      {
        rpcEventType: "session_identity_update",
        leafId: "leaf-2",
        payload: {
          case: "sessionIdentityUpdate",
          value: {
            previousNativeSessionId: "native-1",
            nativeSessionId: "native-2",
            nativeSessionName: "Fork",
            nativeSessionFileDisplay: "fork.jsonl",
            activeLeafId: "leaf-2",
            change: "forked"
          }
        }
      },
      {
        rpcEventType: "session_tree_update",
        leafId: "child-1",
        payload: {
          case: "sessionTreeUpdate",
          value: {
            nativeSessionId: "native-2",
            activeLeafId: "child-1",
            roots: [{
              entryId: "root-1",
              parentId: "",
              kind: "message",
              role: "user",
              textPreview: "hello",
              branchSummary: "",
              createdAt: 3_456,
              active: false,
              children: [{
                entryId: "child-1",
                parentId: "root-1",
                kind: "message",
                role: "assistant",
                textPreview: "hi",
                branchSummary: "",
                active: true,
                children: []
              }]
            }]
          }
        }
      },
      {
        rpcEventType: "command_catalog_update",
        payload: {
          case: "commandCatalogUpdate",
          value: {
            commands: [{
              name: "review",
              description: "Review changes",
              source: "skill",
              sourceInfo: {
                resourceId: "skill-1",
                scope: "project",
                sourceDisplay: ".pi/skills/review",
                packageName: "review-package"
              }
            }]
          }
        }
      },
      ...extensionEffects.map((effect): PiEventMetadata => ({
        rpcEventType: "extension_ui_effect",
        payload: {
          case: "extensionUiEffect",
          value: { requestId: `request-${effect.case}`, extensionId: "extension-1", effect } as Extract<
            PiEventMetadata["payload"],
            { readonly case: "extensionUiEffect" }
          >["value"]
        }
      })),
      {
        rpcEventType: "resource_update",
        payload: {
          case: "resourceUpdate",
          value: {
            updateKind: "loaded",
            resource: {
              resourceId: "resource-1",
              backendId: "pi",
              targetId: "target-1",
              kind: "extension",
              name: "review",
              version: "1.0.0",
              source: {
                scope: "managed",
                sourceDisplay: "managed/review",
                canonicalPathFingerprint: "sha256:fingerprint",
                symbolicLinkDetected: false,
                specialFileDetected: false
              },
              state: "loaded",
              enabled: true,
              approvedAt: 4_567,
              approvedByConnectionId: "connection-1",
              revision: 7,
              generation: 2,
              updatedAt: 5_678,
              discoveredRevision: "sha256:revision"
            }
          }
        }
      },
      {
        rpcEventType: "model_update",
        payload: {
          case: "modelUpdate",
          value: {
            previousModel: { providerId: "provider", modelId: "old" },
            model: { providerId: "provider", modelId: "new" },
            thinkingLevel: "medium",
            scopedModel: true,
            contextWindowTokens: 200_000
          }
        }
      },
      {
        rpcEventType: "extension_error",
        payload: {
          case: "diagnostic",
          value: {
            command: "get_state",
            nativeEventType: "extension_error",
            processExitCode: 9,
            sanitizedStderrExcerpt: "safe excerpt",
            jsonlLineNumber: 42,
            parseError: "safe parse error"
          }
        }
      }
    ];

    for (const [index, pi] of metadataCases.entries()) {
      const event: PersistedEvent = {
        id: `pi-metadata-${index}`,
        sequence: BigInt(index + 1),
        globalCursor: BigInt(index + 1),
        revision: BigInt(index + 1),
        emittedAt: 10_000 + index,
        backendId: "pi",
        targetId: "target-1",
        sessionId: "session-1",
        generation: 1,
        traceId: `trace-${index}`,
        payload: { type: "status", key: "round-trip" },
        pi
      };
      const proto = toProtoEvent(event);
      expect(proto.pi?.payload.case).toBe(pi.payload.case);
      expect(fromProtoEvent(proto).pi).toEqual(pi);
    }
  });

  it("round-trips a 10001-node Pi Session tree through binary protobuf and rejects cycles", { timeout: 20_000 }, () => {
    type TreeNode = Extract<PiEventMetadata["payload"], { readonly case: "sessionTreeUpdate" }>["value"]["roots"][number];
    let root: TreeNode | undefined;
    for (let index = 10_000; index >= 0; index -= 1) {
      root = {
        entryId: `entry-${index}`,
        parentId: index === 0 ? "" : `entry-${index - 1}`,
        kind: "message",
        role: index % 2 === 0 ? "user" : "assistant",
        textPreview: `entry ${index}`,
        branchSummary: "",
        active: index === 10_000,
        children: root === undefined ? [] : [root]
      };
    }
    const event: PersistedEvent = {
      id: "deep-pi-tree",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 1,
      traceId: "deep-pi-tree",
      payload: { type: "status", key: "tree" },
      pi: {
        rpcEventType: "session_tree_update",
        payload: {
          case: "sessionTreeUpdate",
          value: { nativeSessionId: "native-1", activeLeafId: "entry-10000", roots: [root!] }
        }
      }
    };

    const proto = toProtoEvent(event);
    expect(proto.pi?.payload.case).toBe("sessionTreeUpdate");
    if (proto.pi?.payload.case !== "sessionTreeUpdate") throw new Error("Expected Pi Session tree update.");
    expect(proto.pi.payload.value.flatNodes).toHaveLength(10_001);
    expect(proto.pi.payload.value.rootCount).toBe(1);
    const binaryRoundTrip = fromBinary(EventSchema, toBinary(EventSchema, proto));
    const roundTrip = fromProtoEvent(binaryRoundTrip);
    expect(roundTrip.pi?.payload.case).toBe("sessionTreeUpdate");
    if (roundTrip.pi?.payload.case !== "sessionTreeUpdate") throw new Error("Expected round-tripped Pi Session tree update.");
    expect(piTreeDepth(roundTrip.pi.payload.value.roots[0])).toBe(10_001);

    const cycleChildren: TreeNode[] = [];
    const cycle: TreeNode = {
      entryId: "cycle",
      parentId: "",
      kind: "message",
      role: "user",
      textPreview: "cycle",
      branchSummary: "",
      active: false,
      children: cycleChildren
    };
    cycleChildren.push(cycle);
    const cyclicEvent = {
      ...event,
      pi: {
        rpcEventType: "session_tree_update",
        payload: {
          case: "sessionTreeUpdate",
          value: { nativeSessionId: "native-1", activeLeafId: "", roots: [cycle] }
        }
      }
    } as PersistedEvent;
    expect(() => toProtoEvent(cyclicEvent)).toThrow(/cycle or repeated/u);
  });

  it("rejects Pi metadata without a typed payload", () => {
    const untypedEvent: PersistedEvent = {
      id: "untyped-pi-metadata",
      sequence: 1n,
      globalCursor: 1n,
      revision: 1n,
      emittedAt: 1_000,
      backendId: "pi",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 1,
      traceId: "untyped-trace",
      payload: { type: "status", key: "untyped" },
      pi: { rpcEventType: "untyped", entryId: "untyped-entry" } as unknown as PiEventMetadata
    };
    expect(() => toProtoEvent(untypedEvent)).toThrow(/typed payload/u);
  });

  it("round-trips Review execution, stale evidence, and the preserved result independently", () => {
    const payload: EventPayload = {
      type: "review_run_changed",
      reviewRun: {
        id: "review-1",
        sourceSessionId: "session-1",
        reviewerSessionId: "reviewer-1",
        targetKind: "mixed",
        state: "completed",
        freshness: "stale",
        freshnessCheckedAt: 2_000,
        evidence: {
          sealSha256: "a".repeat(64),
          sourceRevision: {
            version: 1,
            conversationSha256: "b".repeat(64),
            workspaceSha256: "c".repeat(64),
            filesSha256: "d".repeat(64),
            artifactsSha256: "e".repeat(64)
          },
          targetKind: "mixed",
          capturedAt: 1_000
        },
        result: "## Preserved conclusion",
        createdAt: 1_000,
        updatedAt: 2_000,
        endedAt: 1_500,
        revision: "3"
      }
    };
    const event: PersistedEvent = {
      id: "review-event",
      sequence: 3n,
      globalCursor: 3n,
      revision: 3n,
      emittedAt: 2_000,
      backendId: "fixture",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 1,
      traceId: "review-trace",
      payload
    };

    const proto = toProtoEvent(event);
    expect(proto.payload?.kind.case).toBe("reviewRunChanged");
    if (proto.payload?.kind.case !== "reviewRunChanged") throw new Error("Expected Review run change.");
    expect(proto.payload.kind.value.reviewRun?.freshness?.state).toBe(ReviewFreshnessState.STALE);
    expect(proto.payload.kind.value.reviewRun?.resultMarkdown).toBe("## Preserved conclusion");
    const encoded = toBinary(EventSchema, proto);
    expect(fromProtoEvent(fromBinary(EventSchema, encoded)).payload).toEqual(payload);

    const withoutFreshness = fromBinary(EventSchema, encoded);
    if (withoutFreshness.payload?.kind.case !== "reviewRunChanged" || withoutFreshness.payload.kind.value.reviewRun === undefined) {
      throw new Error("Expected Review run change.");
    }
    withoutFreshness.payload.kind.value.reviewRun.freshness = undefined;
    expect(() => fromProtoEvent(withoutFreshness)).toThrow(/freshness is required/u);

    const unspecifiedFreshness = fromBinary(EventSchema, encoded);
    if (unspecifiedFreshness.payload?.kind.case !== "reviewRunChanged"
      || unspecifiedFreshness.payload.kind.value.reviewRun?.freshness === undefined) {
      throw new Error("Expected Review freshness.");
    }
    unspecifiedFreshness.payload.kind.value.reviewRun.freshness.state = ReviewFreshnessState.UNSPECIFIED;
    expect(() => fromProtoEvent(unspecifiedFreshness)).toThrow(/freshness state is required/u);

    const withoutEvidence = fromBinary(EventSchema, encoded);
    if (withoutEvidence.payload?.kind.case !== "reviewRunChanged" || withoutEvidence.payload.kind.value.reviewRun === undefined) {
      throw new Error("Expected Review run change.");
    }
    withoutEvidence.payload.kind.value.reviewRun.evidence = undefined;
    expect(() => fromProtoEvent(withoutEvidence)).toThrow(/evidence is required/u);
  });

  it("maps storage conflicts into stable public typed errors", () => {
    const error = mapErrorToPublic(new OperationConflictError("operation-1", "old", "new"));
    expect(error).toMatchObject({
      code: "operation_id_conflict",
      phase: "operation",
      retryable: false,
      stateMayHaveChanged: false
    });
  });
});

function piTreeDepth(root: { readonly children: readonly unknown[] } | undefined): number {
  let current: unknown = root;
  let depth = 0;
  while (current !== undefined) {
    if (typeof current !== "object" || current === null) throw new Error("Pi tree node is invalid.");
    const children = (current as { readonly children?: unknown }).children;
    if (!Array.isArray(children) || children.length > 1) throw new Error("Pi tree is not linear.");
    depth += 1;
    current = children[0];
  }
  return depth;
}
