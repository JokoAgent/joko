import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { TaskShareStore, operationBodyHash, type OperationalStore } from "@joko/store";
import { mapWithConcurrency } from "@joko/worktree";
import type { MakerMemoryController } from "./maker-memory.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { ordinaryMemoryTarget, projectMemoryPolicy } from "./memory-projects.js";

type ReadRef = { entryId: string; targetId?: string };
type TurnReads = { queueId: string; attemptId: string; entries: ReadRef[] };
const settingKey = (runId: string) => "maker-memory.reads.v1." + operationBodyHash(runId);

function ownerTurn(store: OperationalStore, sessionId: string, runId: string) {
  const queue = store.findQueueItemByRunId(sessionId, runId);
  if (!queue?.attemptId || queue.disposition !== "prompt" || queue.body.messagingOrigin) return;
  const run = store.getRun(runId).descriptor;
  if (run.sessionId !== sessionId || run.source !== "user" || run.parentRunId !== undefined) return;
  return queue;
}

/** Only opaque identities are durable. Titles are resolved through the current owner on each read. */
export function recordSavedMemoryRead(store: OperationalStore, context: BridgeToolCallContext, ref: ReadRef) {
  const input = context.inputQueueItem;
  if (!input || !context.memoryReadReceipt?.reader()) return;
  const { sessionId } = context;
  const queue = ownerTurn(store, sessionId, input.runId);
  if (!queue || queue.id !== input.id || queue.attemptId !== input.attemptId) return;
  const key = settingKey(input.runId);
  const prior = store.findSetting<TurnReads>("session", sessionId, key)?.value;
  const entries = prior?.queueId === input.id && prior.attemptId === input.attemptId ? prior.entries : [];
  if (entries.some(item => item.entryId === ref.entryId && item.targetId === ref.targetId)) return;
  store.setSetting("session", sessionId, key, {
    queueId: input.id, attemptId: input.attemptId, entries: [...entries, ref]
  } satisfies TurnReads);
}

export async function listSavedMemoryReads(store: OperationalStore, memory: MakerMemoryController,
  request: contract.ListSavedMemoryReadsRequest, assertOwner: () => void, signal: AbortSignal) {
  const { sessionId, runIds } = request;
  if (!sessionId || !runIds.length || runIds.length > 128 || runIds.some(id => !id || id.length > 512)) {
    throw new ConnectError("Choose the visible memory turns.", Code.InvalidArgument);
  }
  const empty = () => create(contract.ListSavedMemoryReadsResponseSchema, { sessionId });
  const readTurn = (runId: string) => {
    const saved = store.findSetting<TurnReads>("session", sessionId, settingKey(runId))?.value;
    if (!saved) return;
    const queue = ownerTurn(store, sessionId, runId);
    if (queue?.id === saved.queueId && queue.attemptId === saved.attemptId) return saved;
  };
  const turns = [...new Set(runIds)].flatMap(runId => {
    const saved = readTurn(runId);
    return saved ? [{ runId, saved }] : [];
  });
  if (!turns.length) return empty();
  const available = (id: string) => {
    const target = store.findTarget(id);
    if (!target || !ordinaryMemoryTarget(target)) return;
    const policy = projectMemoryPolicy(store, target.descriptor, "joko_memory", "memory_read");
    if (policy !== "deny") return target;
  };
  const audience = () => {
    signal.throwIfAborted(); assertOwner();
    const session = store.findSession(sessionId)?.descriptor;
    return session && !session.deletedAt && !session.remoteWorkspace && available(session.targetId)
      && !new TaskShareStore(store).list().some(share => share.sessionId === sessionId);
  };
  if (!audience()) return empty();
  const targets = new Set(turns.flatMap(({ saved }) => saved.entries.flatMap(ref => ref.targetId ? [ref.targetId] : [])));
  const projects = await mapWithConcurrency([...targets], 4, async id => {
    const target = available(id);
    if (!target) return;
    const scope = await memory.repositoryScope(id, "memory_read", false, signal);
    if (!scope) return;
    return { target, scope };
  });
  if (!audience()) return empty();
  const current = new Map<string, { scope: contract.SavedMemoryScope; titles: Map<string, string> }>();
  if (turns.some(({ saved }) => saved.entries.some(ref => ref.targetId === undefined))) {
    const personal = memory.personal.list();
    current.set("", { scope: create(contract.SavedMemoryScopeSchema, { count: personal.length }),
      titles: new Map(personal.map(entry => [entry.id, entry.title])) });
  }
  for (const project of projects) {
    if (!project) continue;
    const { descriptor, revision } = project.target;
    if (available(descriptor.id)?.revision !== revision) continue;
    const entries = memory.list(descriptor.id, undefined, project.scope).filter(entry => entry.kind !== "digest");
    current.set(descriptor.id, { scope: create(contract.SavedMemoryScopeSchema, { targetId: descriptor.id,
      targetRevision: revision, displayName: descriptor.displayName, count: entries.length }),
      titles: new Map(entries.map(entry => [entry.id, entry.title])) });
  }
  const result = empty();
  for (const { runId, saved } of turns) {
    const latest = readTurn(runId);
    if (!latest || saved.queueId !== latest.queueId || saved.attemptId !== latest.attemptId) continue;
    for (const ref of saved.entries) {
      const location = current.get(ref.targetId ?? ""), title = location?.titles.get(ref.entryId);
      if (title && location) result.reads.push(create(contract.SavedMemoryReadSchema, {
        runId, entryId: ref.entryId, title, scope: location.scope
      }));
    }
  }
  return result;
}
