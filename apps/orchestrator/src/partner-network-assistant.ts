import { lstatSync, realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { appDefaultModelRouteId, groupOwnWords, isJoinedPartnerNetworkGroup, PartnerNetworkLocalTaskSchema,
  type AppDefaultModelRouteValue, type PartnerNetworkRoom, type PartnerNetworkExecution, type PartnerNetworkMessage } from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, networkHash, networkReplyThread, type OperationalStore } from "@joko/store";
import type { NativeToolAuthorization } from "@joko/core";
import type { PartnerGroupSessionRuntime } from "./partner-group-runtime.js";
import type { PartnerNetworkPlanWorkspaces } from "./partner-network-plan-workspaces.js";
import type { EnqueueResult } from "./session-host.js";
import { isCollaborationWorkerSession } from "./paired-worker-binding.js";
import { sessionHandoffChildren } from "./session-handoff-links.js";

interface Task {
  readonly sessionId: string;
  readonly targetId: string;
  readonly directory: string;
  readonly identity: string;
}
interface History {
  readonly thread: string;
  readonly current: Task;
  readonly previous: Task[];
  readonly through: string;
}
interface Owner {
  readonly group: string;
  readonly sessionId: string;
  readonly revision: string;
  assertCurrent(): void;
  renew(): Promise<void>;
  readMessages(ids: readonly string[], signal?: AbortSignal): Promise<unknown>;
}
const scope = (room: PartnerNetworkRoom) => "group-assistant.v1:" + networkHash([room.hostServerId, room.id, room.joinId, room.selfId]);
const unavailable = () => new Error("The original group assistant task is unavailable.");
const runs = "group-assistant-runs.v1";
function identity(directory: string) {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) throw new Error("workdir-unavailable");
  return networkHash([directory, String(stat.dev), String(stat.ino)]);
}

/** Only the paired Home owns these ordinary visible sessions. Group peers see
 * their public answers, never a project path, session id or prior native turn. */
export class GroupAssistantSessions {
  readonly #active = new Map<string, Owner>();
  constructor(readonly lanes: PartnerGroupSessionRuntime, readonly root: string,
    readonly defaults: () => AppDefaultModelRouteValue | undefined, readonly projects?: PartnerNetworkPlanWorkspaces) {}
  private get store() { return this.lanes.store; }

  list(room: PartnerNetworkRoom) {
    if (!isJoinedPartnerNetworkGroup(room)) return [];
    const histories = this.store.listSettingsByKeyPrefix("service", scope(room), "task:").map(row => row.value as History);
    const seen = new Set<string>();
    const originals = new Map(histories.flatMap(history => [history.current, ...history.previous]
      .map(row => [row.sessionId, history.thread] as const)));
    const owned: { record: Omit<Task, "identity">; current: boolean; thread: string; depth: number }[] =
      histories.flatMap(history => [history.current, ...history.previous]
        .map((record, index) => ({ record, current: index === 0, thread: history.thread, depth: 0 })));
    for (const row of this.store.listSettingsByKeyPrefix("service", scope(room), "opened:")) {
      const record = row.value as Task & { opener: string };
      const thread = originals.get(record.opener);
      if (thread !== undefined) owned.push({ record, thread, current: true, depth: 1 });
    }
    const tasks = [];
    // The first hop must have been admitted by a live group assistant run.
    // Follow at most two further creation links through visible local tasks.
    for (const { record, current, thread, depth } of owned) {
      if (seen.has(record.sessionId)) continue;
      seen.add(record.sessionId);
      const session = this.store.findSession(record.sessionId)?.descriptor;
      const target = this.store.findTarget(record.targetId)?.descriptor;
      if (!session || session.hidden || session.deletedAt !== undefined || session.targetId !== record.targetId || !target?.trusted
        || isCollaborationWorkerSession(this.store, session.id) || this.lanes.profiles.getSessionLink(session.id)
        || target.remoteWorkspace || session.remoteWorkspace || session.derivationOrigin?.sideChat
        || target.workspaceRoot !== record.directory || this.store.hasAdmittedTaskGuestInput(session.id)) continue;
      tasks.push({ session, thread, current: current && !session.archived });
      if (depth > 0 && depth < 3) {
        for (const child of sessionHandoffChildren(this.store, session.id)) {
          owned.push({ record: child, current: true, thread, depth: depth + 1 });
        }
      }
    }
    return tasks.sort((a, b) => Number(b.current) - Number(a.current) || b.session.updatedAt - a.session.updatedAt)
      .slice(0, 200).map(({ session, current, thread }) => create(PartnerNetworkLocalTaskSchema,
        { sessionId: session.id, title: session.title, current, archived: session.archived, threadRootId: thread }));
  }

  private targetAllowed(id: string, directory: string, managed: boolean) {
    const target = this.store.findTarget(id);
    return !!target && target.descriptor.trusted && target.descriptor.managed === managed && !target.descriptor.remoteWorkspace
      && target.descriptor.workspaceRoot === directory && !(target.metadata && typeof target.metadata === "object"
        && ("deletedAt" in target.metadata || "kind" in target.metadata && String(target.metadata.kind).startsWith("partner_")));
  }

  private usable(task: Task, project: string) {
    const session = this.store.findSession(task.sessionId)?.descriptor;
    return session && !session.hidden && !session.archived && session.deletedAt === undefined && session.targetId === task.targetId
      && !session.worktree && !isCollaborationWorkerSession(this.store, session.id) && !this.store.hasAdmittedTaskGuestInput(session.id) && (!project || task.directory === project)
      && this.targetAllowed(task.targetId, task.directory, !project) && task.identity === identity(task.directory) ? session : undefined;
  }

  async prepare(room: PartnerNetworkRoom, job: PartnerNetworkExecution, source: PartnerNetworkMessage,
    assertCurrent: () => void, renew: () => Promise<void>, readMessages: Owner["readMessages"]) {
    assertCurrent();
    if (!isJoinedPartnerNetworkGroup(room) || room.assistantId !== NETWORK_ASSISTANT_ID || !room.assistantRevision
      || job.actorId !== room.assistantId || job.accessRevision !== BigInt(room.assistantRevision) || !job.homeRequestReceipt
      || job.kind !== "reply" || job.planId || job.accessMode !== "owner" || job.requesterId !== room.selfId
      || source.authorId !== room.selfId || source.id !== job.sourceMessageId || source.deleted || source.kind && source.kind !== "message") throw unavailable();
    const thread = networkReplyThread(source), group = scope(room), key = "task:" + networkHash(thread);
    const request = networkHash([group, job.homeRequestReceipt]);
    // The local send receipt, not a peer-supplied job id, is the one-use key.
    const checkUnused = () => {
      if (this.store.findSetting("service", group, "sent:" + request)) throw unavailable();
    };
    checkUnused();
    const project = this.projects?.project(room) ?? "";
    if (project && await this.projects!.validateProject(project, assertCurrent) !== project) throw new Error("workdir-unavailable");
    const check = () => {
      assertCurrent();
      if ((this.projects?.project(room) ?? "") !== project) throw new Error("workdir-unavailable");
    };
    const get = () => this.store.findSetting<History>("service", group, key)?.value;
    const before = get();
    if (!before || !this.usable(before.current, project)) {
      const targets = project ? this.store.listTargets().filter(row => this.targetAllowed(row.descriptor.id, project, false)) : [];
      if (project && !targets.length) throw new Error("workdir-unavailable");
      const choices = this.lanes.host.appDefaultModelChoices().filter(choice => !project || targets.some(row => row.descriptor.backendId === choice.backendId));
      const preferred = this.defaults();
      const match = preferred && choices.find(choice => choice.id === appDefaultModelRouteId(preferred));
      const route = match ?? choices.find(choice => choice.defaultVisible !== false) ?? choices[0];
      if (!route) throw new Error("model-unavailable");
      const fast = match && preferred ? preferred.fastMode : false;
      const fastMode = fast === "ultrafast" ? route.supportsUltrafastMode ? fast : false : fast && route.supportsFastMode;
      const effort = match && preferred && route.efforts.includes(preferred.effort) ? preferred.effort : route.effort;
      const title = ["Joko", room.name, source.topicTitle || (thread ? groupOwnWords(source.text) : "")].filter(Boolean).join(" · ").replace(/\s+/gu, " ").slice(0, 120);
      const targetKey = networkHash([group, key, request, route.backendId]);
      const targetId = targets.find(row => row.descriptor.backendId === route.backendId)?.descriptor.id ?? "group-assistant-" + targetKey;
      let directory = project;
      if (!directory) {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        directory = join(await realpath(this.root), targetKey);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        check(); identity(directory);
        if (!this.store.findTarget(targetId)) {
          await this.lanes.workspaces.register({ id: targetId, root: directory, displayName: title, trusted: true });
          check();
          await this.lanes.host.registerTarget({ id: targetId, backendId: route.backendId, workspaceRoot: directory, displayName: title, managed: true, trusted: true });
        }
      }
      const original = identity(directory);
      const authorize = () => {
        check(); checkUnused();
        if (get()?.current.sessionId !== before?.current.sessionId || original !== identity(directory)
          || !this.targetAllowed(targetId, directory, !project) || this.store.getTarget(targetId).descriptor.backendId !== route.backendId) throw unavailable();
      };
      authorize();
      await this.lanes.host.createServiceSession({ operationId: "group-assistant:" + request, serviceKind: "group_assistant",
        targetId, title, providerId: route.providerId, modelId: route.modelId, ...(effort ? { effort } : {}), fastMode, permissionMode: "ask", planMode: false,
        assertServiceScope: authorize, onAdmitted: (store, created) => {
          authorize();
          const current = { sessionId: created.descriptor.id, directory, targetId, identity: original };
          store.setSetting("service", group, key, { thread, current, previous: before ? [before.current, ...before.previous].slice(0, 50) : [], through: "0" });
        } });
    }
    check(); checkUnused();
    const history = get();
    if (!history || history.thread !== thread) throw unavailable();
    const session = this.usable(history.current, project);
    if (!session) throw unavailable();
    const sessionId = session.id;
    const guard = () => {
      check();
      if (get()?.current.sessionId !== sessionId || this.usable(history.current, project)?.binding.generation !== session.binding.generation) throw unavailable();
    };
    let admitted: EnqueueResult | undefined;
    const owner: Owner = { group, sessionId, revision: networkHash([request, sessionId, job.id, String(job.lease)]), assertCurrent: guard, renew, readMessages };
    const onAdmitted = (store: OperationalStore, result: EnqueueResult) => {
      guard(); checkUnused();
      store.setSetting("service", group, "sent:" + request, result.runId);
      store.setSetting("service", runs, result.runId, sessionId);
      store.setSetting("service", group, "source:" + networkHash(source.id), sessionId);
      this.#active.set(result.runId, owner); admitted = result;
    };
    const delivered = () => {
      guard();
      const latest = get();
      if (latest?.current.sessionId === sessionId && source.sequence > BigInt(latest.through)) {
        this.store.setSetting("service", group, key, { ...latest, through: String(source.sequence) });
      }
    };
    const close = async () => {
      if (!admitted) return;
      const { runId, queueItemId } = admitted;
      this.#active.delete(runId);
      const item = this.store.getQueueItem(queueItemId);
      if (item.state === "accepted") this.store.cancelQueueItem({ queueItemId, traceId: "group-assistant:" + request });
      else if (item.state === "dispatching" || item.state === "backend_accepted") await this.lanes.host.abort(sessionId, runId);
    };
    const answeredHere = (id: string) => this.store.findSetting<string>("service", group, "source:" + networkHash(id))?.value === sessionId;
    return { lane: { sessionId, assertCurrent: guard }, clientId: "assistant:" + request, through: BigInt(history.through),
      answeredHere, onAdmitted, delivered, close };
  }

  // Only a new task opened by this exact tool invocation qualifies. Sending
  // a message to an existing task must never associate that task with a room.
  captureHandoff(sessionId: string, runId: string) {
    const owner = this.#active.get(runId);
    if (!owner || owner.sessionId !== sessionId) return;
    const assertCurrent = () => {
      if (this.#active.get(runId) !== owner || this.foreground(sessionId) !== runId) throw unavailable();
      owner.assertCurrent();
    };
    assertCurrent();
    const readMessages = async (ids: readonly string[], signal?: AbortSignal) => {
      signal?.throwIfAborted(); assertCurrent();
      const result = await owner.readMessages(ids, signal);
      signal?.throwIfAborted(); assertCurrent();
      return result;
    };
    return { assertCurrent, readMessages, admitted: (store: OperationalStore, taskId: string) => {
      assertCurrent();
      const session = store.getSession(taskId).descriptor;
      const target = store.getTarget(session.targetId).descriptor;
      if (session.hidden || session.deletedAt !== undefined || !target.trusted || target.remoteWorkspace
        || isCollaborationWorkerSession(store, session.id)) throw unavailable();
      store.setSetting("service", owner.group, "opened:" + networkHash(taskId), {
        opener: sessionId, sessionId: taskId, targetId: target.id, directory: target.workspaceRoot, identity: identity(target.workspaceRoot)
      });
    } };
  }

  private foreground(sessionId: string) {
    return this.store.listQueueItems({ sessionId, states: ["dispatching", "backend_accepted"], limit: 1 })[0]?.runId;
  }
  ownsForeground(sessionId: string) {
    const runId = this.foreground(sessionId);
    return !!runId && this.#active.get(runId)?.sessionId === sessionId;
  }
  authorization(sessionId: string, runId?: string): NativeToolAuthorization | undefined {
    const id = runId ?? this.foreground(sessionId);
    if (!id || this.store.findSetting<string>("service", runs, id)?.value !== sessionId) return;
    const owner = this.#active.get(id);
    const get = () => {
      if (!owner || this.#active.get(id) !== owner || owner.sessionId !== sessionId) throw unavailable();
      owner.assertCurrent(); return owner;
    };
    return { required: true, capture: () => get().revision,
      assertCurrent: expected => { const current = get(); if (expected !== undefined && expected !== current.revision) throw unavailable(); },
      review: async request => {
        request.signal.throwIfAborted(); await get().renew(); request.signal.throwIfAborted();
        return { verdict: "default", authorizationRevision: get().revision };
      } };
  }
}
