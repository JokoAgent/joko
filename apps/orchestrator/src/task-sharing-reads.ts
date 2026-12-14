import { create, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { isInternalContinuation } from "@joko/core";
import * as contract from "@joko/contracts";
import { NotFoundError, TaskShareStore, type OperationalStore, type PersistedEvent, type StoredSubagentRunProjection } from "@joko/store";
import { eventWithServiceCursor, mapSession, mapRun, mapQueueItem, mapQueueControl, mapInteraction, sessionStatistics,
  toProtoOperation, mutationFromRecord, outcomeFromRecord, serverInfo, paginate,
  nativeSessionMessageSearchFilters, type ConnectServiceDependencies } from "./connect-services.js";
import { fromProtoEventCursor, toProtoEventCursor, toProtoArtifact, toProtoBackend, toProtoModelDescriptor,
  toProtoProviderDescriptor, toProtoSubagentRun, toProtoSubagentRunDetail, toProtoSubagentTranscriptEntry,
  toProtoTimestamp, toProtoRevision, toProtoRuntimeProfile } from "./proto-mapper.js";
import { projectBackgroundTaskHistory } from "./background-task-history.js";
import { readTaskBackgroundOutput } from "./background-task-output.js";
import type { TaskShareLease } from "./task-sharing-host-types.js";
import { isSharedInteractionVisible, isSharedQueueItemVisible, isSharedRunVisible } from "./task-sharing-visibility.js";
import { minimizeSharedTaskSession, minimizeSharedTaskOperation, sharedTaskInput, sharedTaskQueueControl,
  sharedTaskQueueItem, sharedTaskOperationReceipt } from "./task-sharing-projection.js";

/** Exact task reads over the original Store. This does not authenticate a
 * guest as a node owner or call ordinary RPC implementations with fake context. */
export class TaskSharingReads {
  constructor(readonly dependencies: ConnectServiceDependencies, readonly generation: () => bigint) {}
  async snapshot(lease: TaskShareLease, signal: AbortSignal): Promise<contract.Snapshot> {
    lease.assertCurrent(); signal.throwIfAborted();
    const snapshot = this.dependencies.store.readConsistent(store => {
      lease.assertCurrent();
      const { sessionId } = lease.scope;
      const base = store.getSessionSnapshot(sessionId);
      const session = store.getSession(sessionId), backend = store.getBackend(session.descriptor.backendId);
      const events = store.listEvents({ sessionId, order: "desc", activeNativeTimeline: true, limit: 200 }).reverse();
      return create(contract.SnapshotSchema, { snapshotId: `shared:${lease.scope.shareId}:${base.revision}`, revision: toProtoRevision(base.revision),
        scope: { kind: { case: "session", value: { sessionId: lease.scope.sessionId, recentTimelineItems: 200 } } },
        generation: this.generation(), server: { ...serverInfo(this.dependencies, Date.now()), pairingEnabled: false }, createdAt: toProtoTimestamp(Date.now()),
        resumeCursor: toProtoEventCursor(base.globalCursor, this.generation(), Date.now()),
        sessions: [this.session(lease)], runs: base.runs.filter(row => isSharedRunVisible(store, sessionId, row.descriptor.id)).map(row => mapRun(store, row)),
        queueItems: base.queueItems.filter(row => isSharedQueueItemVisible(store, row)).map((row, index) => sharedTaskQueueItem(mapQueueItem(store, row, BigInt(index), this.dependencies.taskShares))),
        queueControls: [sharedTaskQueueControl(mapQueueControl(store, sessionId, true))],
        interactions: base.interactions.filter(row => isSharedInteractionVisible(store, lease.author, row)).map(row => mapInteraction(store, row)),
        artifacts: base.artifacts.filter(row => isSharedRunVisible(store, sessionId, row.runId)).map(toProtoArtifact),
        timeline: events.flatMap(event => { const projected = this.projectEvent(lease, event); return projected ? [projected] : []; }),
        backends: [{ ...toProtoBackend(backend), error: undefined }],
        models: this.dependencies.sessionHost.sharedTaskModelOptions(session).map(model => toProtoModelDescriptor(backend.descriptor.id, model)) });
    });
    lease.assertCurrent(); signal.throwIfAborted(); return snapshot;
  }
  projectEvent(lease: TaskShareLease, event: PersistedEvent): contract.Event | undefined {
    lease.assertCurrent();
    if (event.sessionId !== lease.scope.sessionId || !VISIBLE_EVENTS.has(event.payload.type)) return undefined;
    if (event.payload.type === "message_complete" && (event.payload.partnerPrivateOrigin !== undefined || isInternalContinuation(event.payload))) return undefined;
    const store = this.dependencies.store;
    if (!isSharedRunVisible(store, event.sessionId, event.runId)) return undefined;
    const payload = event.payload;
    if (payload.type === "subagent_run" && !isSharedRunVisible(store, event.sessionId, payload.run.parentRunId)) return undefined;
    if (payload.type === "subagent_transcript" && !isVisibleSubagent(store, event.sessionId,
      store.getSessionSubagentRun(event.sessionId, payload.subagentRunId))) return undefined;
    const interactionId = payload.type === "interaction_opened" ? payload.interaction.id
      : payload.type === "interaction_resolved" || payload.type === "interaction_dismissed" ? payload.interactionId : undefined;
    if (interactionId !== undefined) {
      const interaction = store.findInteraction(interactionId);
      if (!interaction || !isSharedInteractionVisible(store, lease.author, interaction)) return undefined;
    }
    const projected = eventWithServiceCursor(event, this.dependencies, this.generation(), "sharedTask");
    projected.pi = undefined;
    const kind = projected.payload?.kind;
    if (kind?.case === "queueItemChanged") {
      if (!kind.value.queueItem?.input) return undefined;
      kind.value.queueItem = sharedTaskQueueItem(kind.value.queueItem);
    }
    if (kind?.case === "queueControlChanged" && kind.value.queueControl) kind.value.queueControl = sharedTaskQueueControl(kind.value.queueControl);
    if (kind?.case === "runtimeHandoff") kind.value.metrics = undefined;
    if (kind?.case === "messageStarted") {
      if (kind.value.userInput) kind.value.userInput = sharedTaskInput(kind.value.userInput);
      kind.value.automationOrigin = undefined; kind.value.taskMessageOrigin = undefined; kind.value.collaborationReportOrigin = undefined;
    }
    if (kind?.case === "sessionChanged" && kind.value.session) kind.value.session = minimizeSharedTaskSession(kind.value.session, lease);
    return projected;
  }
  async read(lease: TaskShareLease, method: contract.TaskShareMethod, bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    lease.assertCurrent(); signal.throwIfAborted();
    const request = contract.decodeTaskShareRequest(method, bytes) as unknown as Record<string, unknown>;
    const descriptor = contract.taskShareMethodDescriptor(method), store = this.dependencies.store, sessionId = lease.scope.sessionId;
    const exactSession = () => { if (request["sessionId"] !== sessionId) throw denied(); };
    const catalogSession = () => {
      const session = store.getSession(sessionId), requested = request["backendId"];
      if (requested && requested !== session.descriptor.backendId) throw denied();
      return session;
    };
    const page = request["page"] as contract.PageRequest | undefined;
    let output: object;
    switch (method) {
      case contract.TaskShareMethod.GET_SESSION: exactSession(); output = { session: this.session(lease) }; break;
      case contract.TaskShareMethod.LIST_SESSION_TIMELINE: {
        exactSession(); const before = request["beforeCursor"] as contract.EventCursor | undefined;
        const cursor = before === undefined ? undefined : fromProtoEventCursor(before);
        if (cursor !== undefined && cursor.generation !== this.generation()) throw new ConnectError("Fetch the current shared-task snapshot.", Code.FailedPrecondition);
        const around = String(request["aroundEventId"] ?? ""), limit = Math.min(Math.max(Number(request["limit"]) || 100, 1), 500);
        if (around && before) throw new ConnectError("Around and before cursors cannot be combined.", Code.InvalidArgument);
        let events: PersistedEvent[];
        if (around) {
          const center = store.findEvent(around);
          if (!center || !this.projectEvent(lease, center)) throw denied();
          try { events = store.listEventsAround(sessionId, around, limit); }
          catch (error) { if (error instanceof NotFoundError) throw denied(); throw error; }
        } else {
          events = store.listEvents({ sessionId, ...(cursor ? { beforeCursor: cursor.sequence } : {}), order: "desc", activeNativeTimeline: true, limit: limit + 1 });
        }
        const hasMore = !around && events.length > limit, chosen = around ? events : events.slice(0, limit).reverse();
        output = { events: chosen.flatMap(event => { const projected = this.projectEvent(lease, event); return projected ? [projected] : []; }),
          ...(hasMore && chosen[0] ? { nextBeforeCursor: toProtoEventCursor(chosen[0].globalCursor, this.generation(), Date.now()) } : {}) }; break;
      }
      case contract.TaskShareMethod.SEARCH_SESSION_MESSAGES: {
        const scope = request["scope"] as { case: string; value: string };
        if (scope?.case !== "sessionId" || scope.value !== sessionId) throw denied();
        const query = String(request["query"] ?? ""), filters = nativeSessionMessageSearchFilters(request["filters"] as contract.SessionMessageSearchFilters | undefined);
        // The minimized guest Session does not disclose the host's plugin installation.
        if (filters?.taskSource !== undefined) throw denied();
        const result = store.searchSessionMessages({ scope: { sessionId }, query, publicTaskMessagesOnly: true, ...(filters ? { filters } : {}),
          limit: Math.min(Math.max(page?.pageSize || 24, 1), 100), ...(page?.pageToken ? { pageToken: page.pageToken } : {}),
          semanticSkipReason: "Shared-task search uses the original durable keyword index." });
        output = { matches: result.matches.map(match => create(contract.SessionMessageSearchMatchSchema, { sessionId: match.sessionId,
          eventId: match.eventId, timelineItemId: match.timelineItemId, role: match.role === "user" ? contract.SessionMessageSearchRole.USER : contract.SessionMessageSearchRole.ASSISTANT,
          kind: contract.SessionMessageSearchKind.TEXT_MESSAGE, snippet: match.snippet, createdAt: toProtoTimestamp(match.createdAt), score: match.score })),
          page: { nextPageToken: result.nextPageToken ?? "", totalSize: BigInt(result.totalSize) }, revision: toProtoRevision(result.revision),
          vectorUsed: result.vectorUsed, vectorSkipReason: result.vectorSkipReason ?? "", poolCapped: result.poolCapped,
          querySyntaxVersion: result.querySyntaxVersion ?? contract.CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION }; break;
      }
      case contract.TaskShareMethod.LIST_RUNS: {
        exactSession(); output = paged(store.listRuns({ sessionId }).filter(row => isSharedRunVisible(store, sessionId, row.descriptor.id))
          .map(row => mapRun(store, row)), page, "runs"); break;
      }
      case contract.TaskShareMethod.GET_RUN: {
        const run = store.findRun(String(request["runId"]));
        if (!run || run.descriptor.sessionId !== sessionId || !isSharedRunVisible(store, sessionId, run.descriptor.id)) throw denied();
        output = { run: mapRun(store, run) }; break;
      }
      case contract.TaskShareMethod.LIST_QUEUE_ITEMS: {
        exactSession(); const rows = store.getSessionSnapshot(sessionId).queueItems.filter(row => isSharedQueueItemVisible(store, row));
        output = paged(rows.map((row, index) => sharedTaskQueueItem(mapQueueItem(store, row, BigInt(index), this.dependencies.taskShares))).filter(row => request["state"] === undefined || row.state === request["state"]), page, "queueItems"); break;
      }
      case contract.TaskShareMethod.GET_QUEUE_CONTROL: exactSession(); output = { queueControl: sharedTaskQueueControl(mapQueueControl(store, sessionId, true)) }; break;
      case contract.TaskShareMethod.LIST_INTERACTIONS: {
        exactSession(); const rows = store.getSessionSnapshot(sessionId).interactions.filter(row => isSharedInteractionVisible(store, lease.author, row));
        output = paged(rows.map(row => mapInteraction(store, row)), page, "interactions"); break;
      }
      case contract.TaskShareMethod.GET_INTERACTION: {
        const item = store.findInteraction(String(request["interactionId"])); if (!item || !isSharedInteractionVisible(store, lease.author, item)) throw denied();
        output = { interaction: mapInteraction(store, item) }; break;
      }
      case contract.TaskShareMethod.GET_SESSION_STATISTICS:
        exactSession(); output = { statistics: await sessionStatistics(this.dependencies, sessionId, event =>
          isSharedRunVisible(store, sessionId, event.runId) && (event.payload.type !== "message_complete"
            || event.payload.partnerPrivateOrigin === undefined && !isInternalContinuation(event.payload))) }; break;
      case contract.TaskShareMethod.LIST_BACKGROUND_TASKS: {
        exactSession(); const rows = projectBackgroundTaskHistory(store.listSessionBackgroundTaskEvents(sessionId)
          .filter(event => isSharedRunVisible(store, sessionId, event.runId)));
        output = paged(rows.filter(row => request["state"] === undefined || row.state === request["state"]), page, "backgroundTasks"); break;
      }
      case contract.TaskShareMethod.LIST_SUBAGENT_RUNS: {
        exactSession(); const result = store.listSubagentRuns({ sessionId, limit: Math.min(page?.pageSize || 50, 100),
          ...(page?.pageToken ? { pageToken: page.pageToken } : {}), visibleRun: run => isVisibleSubagent(store, sessionId, run) });
        output = { runs: result.runs.map(run => toProtoSubagentRun(run)), page: { nextPageToken: result.nextPageToken ?? "", totalSize: BigInt(result.totalSize) } }; break;
      }
      case contract.TaskShareMethod.GET_SUBAGENT_RUN: {
        exactSession(); const result = store.getSessionSubagentRun(sessionId, String(request["subagentRunId"]));
        if (!isVisibleSubagent(store, sessionId, result)) throw denied();
        output = { run: toProtoSubagentRunDetail(result.run, { revision: result.event.revision, generation: result.event.generation, updatedAt: result.event.emittedAt }) }; break;
      }
      case contract.TaskShareMethod.LIST_SUBAGENT_TRANSCRIPT: {
        exactSession(); const run = store.getSessionSubagentRun(sessionId, String(request["subagentRunId"]));
        if (!isVisibleSubagent(store, sessionId, run) || !run.run.capabilities.viewFullTranscript) throw denied();
        const result = store.listSubagentTranscript({ sessionId, subagentRunId: run.run.id, ...(request["childId"] ? { childId: String(request["childId"]) } : {}),
          limit: Math.min(page?.pageSize || 50, 200), ...(page?.pageToken ? { pageToken: page.pageToken } : {}) });
        output = { entries: result.entries.map(toProtoSubagentTranscriptEntry), page: { nextPageToken: result.nextPageToken ?? "", totalSize: BigInt(result.totalSize) }, tailPageToken: result.tailPageToken }; break;
      }
      case contract.TaskShareMethod.LIST_MODELS: {
        const session = catalogSession(), backendId = session.descriptor.backendId;
        const models = this.dependencies.sessionHost.sharedTaskModelOptions(session).filter(model => !request["providerId"] || model.providerId === request["providerId"]);
        output = paged(models.map(model => toProtoModelDescriptor(backendId, model)), page, "models"); break;
      }
      case contract.TaskShareMethod.LIST_PROVIDERS: {
        const session = catalogSession(), backendId = session.descriptor.backendId, record = store.getBackend(backendId), backend = record.descriptor;
        const models = this.dependencies.sessionHost.sharedTaskModelOptions(session), providerIds = [...new Set(models.map(model => model.providerId))];
        output = paged(providerIds.map(providerId => toProtoProviderDescriptor(backendId, providerId, models.find(model => model.providerId === providerId)!.api,
          backend.authenticationState === "authenticated" || backend.authenticationState === "not_required", record.revision, record.updatedAt)), page, "providers"); break;
      }
      case contract.TaskShareMethod.GET_BACKEND: {
        if (!request["backendId"]) throw denied();
        const backend = toProtoBackend(store.getBackend(catalogSession().descriptor.backendId)); output = { backend: { ...backend, error: undefined } }; break;
      }
      case contract.TaskShareMethod.LIST_BACKENDS:
        output = paged([{ ...toProtoBackend(store.getBackend(catalogSession().descriptor.backendId)), error: undefined }], page, "backends"); break;
      case contract.TaskShareMethod.GET_RUNTIME_CONTROL: {
        exactSession(); const control = this.dependencies.sessionHost.getSessionRuntimeControl(sessionId);
        const session = store.getSession(sessionId);
        const pending = control.pending?.profile;
        const showPending = pending && pending.backendId === session.descriptor.backendId
          && this.dependencies.sessionHost.sharedTaskModelOptions(session).some(model => model.providerId === pending.providerId && model.modelId === pending.modelId);
        output = { control: { generation: BigInt(control.generation), baseline: toProtoRuntimeProfile(control.baseline), effective: toProtoRuntimeProfile(control.effective),
          ...(control.pending && showPending ? { pending: toProtoRuntimeProfile(pending), pendingGeneration: BigInt(control.pending.generation), handoffState: control.handoffState ?? "" } : {}) } }; break;
      }
      case contract.TaskShareMethod.GET_BACKGROUND_TASK_OUTPUT: {
        exactSession();
        const id = String(request["backgroundTaskId"] ?? "");
        const visible = () => {
          const observed = store.findSessionBackgroundTaskEvent(sessionId, id);
          return observed !== undefined && isSharedRunVisible(store, sessionId, observed.runId);
        };
        output = { output: await readTaskBackgroundOutput(this.dependencies.sessionHost, sessionId,
          id, Number(request["maximumBytes"] || 16_384), () => lease.assertCurrent(), signal, visible) };
        break;
      }
      case contract.TaskShareMethod.GET_OPERATION: {
        const operationId = String(request["operationId"]), authors = new TaskShareStore(store), author = authors.getAuthorForOperation(operationId);
        if (author?.shareId !== lease.proof.shareId || author.shareGeneration !== lease.proof.shareGeneration
          || author.sessionId !== sessionId || author.memberId !== lease.proof.memberId || author.memberGeneration !== lease.proof.memberGeneration)
          throw new ConnectError("No shared-task operation was admitted with this identity.", Code.NotFound);
        const operation = store.findOperation(operationId);
        if (!operation) throw new ConnectError("The original shared-task admission is still awaiting confirmation.", Code.FailedPrecondition);
        const receipt = authors.receiptForMember(lease.proof, operationId);
        if (receipt?.status === "completed" && receipt.responseHex !== undefined) {
          output = { operation: sharedTaskOperationReceipt(Buffer.from(receipt.responseHex, "hex"), operationId, lease, receipt.scopedQueueCount).operation };
          break;
        }
        output = { operation: minimizeSharedTaskOperation(toProtoOperation(this.dependencies, operation, mutationFromRecord(store, operation), outcomeFromRecord(operation), Date.now()), lease,
          () => BigInt(store.countQueueItems({ sessionId, states: ["accepted"], publicTaskOnly: true }))) }; break;
      }
      case contract.TaskShareMethod.LIST_ARTIFACTS: {
        exactSession(); if (request["referenceTargetSessionId"] || request["referenceTargetGeneration"] !== undefined) throw denied();
        const runId = String(request["runId"] ?? "");
        if (runId && (store.findRun(runId)?.descriptor.sessionId !== sessionId || !isSharedRunVisible(store, sessionId, runId))) throw denied();
        const rows = store.getSessionSnapshot(sessionId).artifacts.filter(row => (!runId || row.runId === runId)
          && isSharedRunVisible(store, sessionId, row.runId));
        output = { ...paged(rows.map(toProtoArtifact), page, "artifacts"), revision: toProtoRevision(store.health().revision) }; break;
      }
      case contract.TaskShareMethod.GET_ARTIFACT: {
        const artifact = store.findArtifact(String(request["artifactId"]));
        if (!artifact || artifact.sessionId !== sessionId || !isSharedRunVisible(store, sessionId, artifact.runId)) throw denied();
        output = { artifact: toProtoArtifact(artifact) }; break;
      }
      default: throw denied();
    }
    lease.assertCurrent(); signal.throwIfAborted();
    return toBinary(descriptor.output, create(descriptor.output, output as never));
  }
  private session(lease: TaskShareLease): contract.Session {
    const session = mapSession(this.dependencies, this.dependencies.store.getSession(lease.scope.sessionId));
    return minimizeSharedTaskSession(session, lease);
  }
}
function isVisibleSubagent(store: OperationalStore, sessionId: string,
  projection: StoredSubagentRunProjection | undefined): projection is StoredSubagentRunProjection {
  return projection !== undefined && isSharedRunVisible(store, sessionId, projection.event.runId)
    && isSharedRunVisible(store, sessionId, projection.run.parentRunId);
}

const VISIBLE_EVENTS = new Set([
  "session_changed", "run_state", "queue_update", "queue_control", "text_delta", "thinking_delta", "status",
  "message_complete", "tool_start", "tool_update", "tool_result", "artifact", "interaction_opened", "interaction_resolved", "interaction_dismissed",
  "background_task", "retry", "compaction", "usage", "resource_usage", "context_cleared", "context_rebuild", "message_deleted", "session_reset", "done", "error",
  "subagent_run", "subagent_transcript", "runtime_recovery", "history_pruned", "runtime_handoff", "mcp_app_changed", "extension_card_changed"
]);
function denied(): ConnectError { return new ConnectError("The requested data is outside this shared task.", Code.PermissionDenied); }
function paged<T>(values: readonly T[], page: contract.PageRequest | undefined, key: string): object {
  const result = paginate(values, page); return { [key]: result.values, page: result.page };
}
