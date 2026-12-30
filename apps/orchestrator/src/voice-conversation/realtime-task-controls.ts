import { createHash, randomUUID } from "node:crypto";
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { EntityKind, OperationMutationSchema, QueueDeliveryMode, QueueEdge, type OperationMutation } from "@joko/contracts";
import { redactSecrets, type SessionDescriptor } from "@joko/core";
import type { OperationalStore, QueueItemRecord } from "@joko/store";
import { isCollaborationWorkerSession } from "../paired-worker-binding.js";
import { readProvisionalSession } from "../session-prewarm.js";
import { sessionReferenceMessage } from "../session-reference-text.js";
import { compareTaskList, createTaskListReader, matchesTaskQuery } from "../task-history-list.js";
import type { RealtimeTaskControlHandler } from "./realtime-handoff.js";

type Mutation = MessageInitShape<typeof OperationMutationSchema>;
export type SubmitVoiceTaskOperation = (operationId: string, mutation: OperationMutation) => Promise<boolean>;

export function isVisibleVoiceTask(store: OperationalStore, task: SessionDescriptor): boolean {
  return task.deletedAt === undefined && !task.archived && !task.hidden && !task.derivationOrigin?.sideChat
    && !readProvisionalSession(store, task.id) && !isCollaborationWorkerSession(store, task.id);
}

/** Reuse the ordinary operation service with the exact task and revisions last read in this call. */
export function createRealtimeTaskControls(options: {
  store: OperationalStore; sessionId: string; generation: number; callId: string; assertCurrent: () => void;
  submit: SubmitVoiceTaskOperation;
  isCanonical: (sessionId: string) => boolean;
  openTask: (sessionId: string, generation: number) => Promise<boolean>;
}): RealtimeTaskControlHandler {
  const { store, sessionId, generation } = options;
  const pending = (taskId = sessionId) => store.listQueueItems({ sessionId: taskId, states: ["accepted"], limit: 20 }).filter(item => {
    const run = store.getRun(item.runId).descriptor;
    return run.source === "user" && run.parentRunId === undefined && !item.body.messagingOrigin && !item.body.backgroundCommandContinuation
      && !item.body.automaticContinuation && !item.body.objectiveContinuation && !item.body.inputHandoffContinuation;
  });
  const active = (taskId = sessionId) => store.listRuns({ sessionId: taskId, activeOnly: true, source: "user", limit: 20 })
    .find(run => run.descriptor.parentRunId === undefined && run.descriptor.state !== "queued");
  let observedQueue: readonly QueueItemRecord[] = [];
  let observedRun: { id: string; revision: bigint } | undefined;
  let observedInputId: string | undefined;
  let directoryInputId: string | undefined;
  let listedTasks = new Map<string, number>();
  const listed = (task: SessionDescriptor, inputId: string) => directoryInputId === inputId
    && listedTasks.get(task.id) === task.binding.generation && isVisibleVoiceTask(store, task);
  const denied = { status: "not_accepted" } as const;
  const applied = { status: "accepted" } as const;
  const session: NonNullable<Mutation["preconditions"]>[number] = {
    entity: { kind: EntityKind.SESSION, id: sessionId }, expectedGeneration: BigInt(generation)
  };
  const currentItem = (item: QueueItemRecord) => ({ entity: { kind: EntityKind.QUEUE_ITEM, id: item.id },
    expectedRevision: { value: item.revision }, expectedGeneration: BigInt(generation) });
  const currentRun = (run: NonNullable<typeof observedRun>) => ({ entity: { kind: EntityKind.RUN, id: run.id },
    expectedRevision: { value: run.revision } });
  return async (request, inputId) => {
    options.assertCurrent();
    const submit = async (payload: Mutation["payload"], preconditions: Mutation["preconditions"]) => {
      const mutation = create(OperationMutationSchema, { payload, preconditions: [session, ...(preconditions ?? [])] });
      const digest = createHash("sha256").update(JSON.stringify([options.callId, inputId])).update(toBinary(OperationMutationSchema, mutation)).digest("hex");
      try { return await options.submit("voice-control:" + digest, mutation) ? applied : denied; }
      catch { return denied; }
    };
    if (request.name === "list_tasks") {
      directoryInputId = inputId;
      listedTasks = new Map();
      const read = createTaskListReader(store, Date.now());
      const entries = [];
      for (const stored of store.listSessions({ excludeHidden: true })) {
        const task = stored.descriptor;
        if (!isVisibleVoiceTask(store, task)) continue;
        const title = redactSecrets(task.title).slice(0, 256);
        if (request.query && !matchesTaskQuery(title, request.query)) continue;
        const status = read(stored, options.isCanonical(task.id));
        if (!status.matches(request.view)) continue;
        entries.push({ ...status.order, generation: task.binding.generation, item: { task_id: task.id, title,
          state: status.run?.state ?? "idle", section: status.section, awaiting: status.waiting || status.errored } });
      }
      const page = entries.sort(compareTaskList(request.view)).slice(0, request.limit);
      const tasks = page.map(entry => entry.item);
      for (const entry of page) listedTasks.set(entry.id, entry.generation);
      return { ...applied, state: { tasks } };
    }
    if (request.name === "open_task") {
      const task = store.findSession(request.sessionId)?.descriptor;
      return task && listed(task, inputId) && await options.openTask(task.id, task.binding.generation) ? applied : denied;
    }
    if (request.name === "get_chat_state") {
      const selectedId = request.sessionId ?? sessionId;
      const own = selectedId === sessionId;
      const task = store.findSession(selectedId)?.descriptor;
      if (!task || !own && !listed(task, inputId)) return denied;
      const queue = pending(selectedId);
      const run = active(selectedId);
      if (own) {
        observedInputId = inputId;
        observedQueue = queue;
        observedRun = run && { id: run.descriptor.id, revision: run.revision };
      }
      const messages = store.listVisibleSessionConversation(selectedId, { order: "desc", limit: Math.min(request.limit, own ? 20 : 15) })
        .reverse().flatMap(event => sessionReferenceMessage(event, 1000) ?? []);
      return { ...applied, state: {
        task_id: selectedId, title: redactSecrets(task.title), messages, controls_available: own,
        paused: store.getQueueControl(selectedId).paused,
        run: run && { run_id: run.descriptor.id, revision: run.revision.toString(), state: run.descriptor.state },
        queue: queue.map((item, position) => ({ message_id: item.id, revision: item.revision.toString(),
          position, text: redactSecrets(item.body.text).slice(0, 1000), locked: item.editLocked }))
      } };
    }
    if (observedInputId !== inputId) return denied;
    if (request.name === "stop_chat") {
      const current = active();
      if (!observedRun || observedRun.id !== request.id || observedRun.revision.toString() !== request.revision
        || current?.descriptor.id !== observedRun.id || current.revision !== observedRun.revision) return denied;
      return submit({ case: "abortRun", value: { runId: request.id } }, [currentRun(observedRun)]);
    }
    const item = observedQueue.find(entry => entry.id === request.id && entry.revision.toString() === request.revision);
    if (!item || item.editLocked) return denied;
    if (request.action === "cancel") {
      return submit({ case: "cancelQueueItem", value: { queueItemId: item.id } }, [currentItem(item)]);
    }
    if (request.action === "move") {
      const current = observedQueue.indexOf(item);
      const neighbor = observedQueue[request.position];
      if (!neighbor) return denied;
      if (current === request.position) return pending().findIndex(entry => entry.id === item.id && entry.revision === item.revision) === current ? applied : denied;
      return submit({ case: "reorderQueueItem", value: { queueItemId: item.id, placement: { anchor: current < request.position
        ? { case: "afterQueueItemId", value: neighbor.id } : { case: "beforeQueueItemId", value: neighbor.id } } } },
      [currentItem(item), currentItem(neighbor)]);
    }
    const run = active();
    if (request.action === "promote" && !run) {
      if (observedRun) return denied;
      return submit({ case: "reorderQueueItem", value: { queueItemId: item.id, placement: { anchor: {
        case: "edge", value: QueueEdge.FIRST
      } } } }, [currentItem(item)]);
    }
    const expectedRun = observedRun;
    if (request.action === "promote" && (!expectedRun || run?.descriptor.id !== expectedRun.id || run.revision !== expectedRun.revision)) return denied;
    const body = item.body;
    if (body.files.length || body.images.length || body.mentions.length || body.replyQuote || body.todoQuote || body.quotesEncoded
      || body.messageReferences?.length || body.pastedTextRanges?.length) return denied;
    const update = request.action === "update";
    const lockToken = randomUUID();
    const lock = { queueItemId: item.id, lockToken };
    const acquired = await submit({ case: "setQueueItemEditLock", value: { ...lock, locked: true } }, [currentItem(item)]);
    if (acquired.status !== "accepted") return denied;
    try {
      options.assertCurrent();
      const current = store.getQueueItem(item.id);
      if (current.state !== "accepted" || !current.editLocked) return denied;
      return await submit({ case: "editQueueItem", value: { ...lock,
        input: { parts: [{ content: { case: "text", value: update ? request.text : body.text } }], voiceDictation: body.voiceDictation },
        ...(update
          ? { textSplices: [{ start: 0, end: body.text.length, replacementText: request.text }] }
          : { deliveryMode: QueueDeliveryMode.STEER }) } },
      update ? [currentItem(current)] : [currentItem(current), currentRun(expectedRun!)]);
    } finally {
      await submit({ case: "setQueueItemEditLock", value: { ...lock, locked: false } }, []);
    }
  };
}
