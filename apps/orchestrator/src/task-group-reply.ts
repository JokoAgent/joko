import { create } from "@bufbuild/protobuf";
import { PublishPartnerNetworkActorRequestSchema, type PublishPartnerNetworkActorRequest, type PartnerNetworkMessage } from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { networkHash, TaskShareStore, type OperationalStore, type PartnerStore } from "@joko/store";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { taskServiceInputOrigin } from "./task-message-origin.js";

export interface TaskGroupThread {
  readonly roomId: string;
  readonly hostServerId: string;
  readonly joinId: string;
  readonly ownerId: string;
  readonly threadRootId: string;
  readonly speakerId: string;
  readonly actorId: string;
  readonly actorAccessRevision: string;
  readonly executionId: string;
  readonly executionLease: string;
}

interface BoundThread extends TaskGroupThread {
  readonly senderId: string;
  readonly senderPartnerId: string;
  readonly senderVersion: number;
  readonly partnerId: string;
  readonly version: number;
}
interface Delivery {
  readonly senderId: string;
  readonly thread?: BoundThread;
}
interface Room {
  captureTaskThread(senderId: string, partnerId: string): TaskGroupThread | undefined;
  publishTaskThread(thread: TaskGroupThread, request: PublishPartnerNetworkActorRequest): Promise<PartnerNetworkMessage>;
}
const setting = (itemId: string) => "task-thread:" + networkHash(itemId);
const denied = () => new Error("The originating group thread is unavailable.");

/** The grant stays on the task owner. Neither the queued text nor an address
 * reconstructed from the visible sender can authorize a group publication. */
export class TaskGroupReplies {
  constructor(readonly store: OperationalStore, readonly profiles: Pick<PartnerStore, "getSessionLink" | "getPartner">,
    readonly network: () => Room | undefined,
    readonly boundGroup: (id: string) => Pick<TaskGroupThread, "hostServerId" | "roomId" | "joinId"> | undefined) {}

  #active(id: string) {
    const link = this.profiles.getSessionLink(id);
    if (!link || link.role === "history") return;
    const profile = this.profiles.getPartner(link.partnerId);
    if (profile.lifecycle === "active" && profile.initializationState === "ready" && !profile.pauseCleanupPending
      && link.profileVersion === profile.profileVersion) return link;
  }
  #sameGroup(id: string, thread: TaskGroupThread) {
    const bound = this.boundGroup(id);
    return !bound || bound.roomId === thread.roomId && bound.hostServerId === thread.hostServerId && bound.joinId === thread.joinId;
  }
  fromGroup(id: string) { return this.profiles.getSessionLink(id)?.role === "group"; }

  privateConversation(id: string) {
    const link = this.profiles.getSessionLink(id);
    if (link?.role !== "canonical" && link?.role !== "topic") return;
    let profile;
    try { profile = this.profiles.getPartner(link.partnerId); } catch { return; }
    if (profile.lifecycle !== "active" || profile.initializationState !== "ready" || profile.pauseCleanupPending
      || profile.homeTargetId !== this.store.getSession(id).descriptor.targetId) return;
    if (link.role === "canonical" ? profile.canonicalSessionId !== id || link.profileVersion > profile.profileVersion
      : link.profileVersion !== profile.profileVersion || link.parentSessionId !== profile.canonicalSessionId) return;
    return { id: profile.id, version: profile.profileVersion };
  }

  privateCompanion(id: string) {
    const companion = this.privateConversation(id);
    if (!companion) return;
    const task = this.store.getSession(id).descriptor;
    const target = this.store.getTarget(task.targetId).descriptor;
    if (task.archived || task.deletedAt !== undefined || task.remoteWorkspace || task.worktree?.remote
      || target.remoteWorkspace || !target.trusted || this.store.hasAdmittedTaskGuestInput(id)
      || this.store.findPendingSessionLifecycleCleanup(id) || this.store.findCollaborationWorkerBySession(id)
      || this.store.getBackend(task.backendId).descriptor.capabilities.get("model.remote_execution")?.supported
      || new TaskShareStore(this.store).list().some(row => row.sessionId === id && row.sessionCreatedAt === task.createdAt
        && row.status === "active")) return;
    return companion;
  }

  admit(senderId: string, item: { sessionId: string; queueItemId: string }) {
    if (!this.fromGroup(senderId)) return;
    const sender = this.#active(senderId), target = this.#active(item.sessionId);
    const route = sender && target && this.network()?.captureTaskThread(senderId, target.partnerId);
    const thread: BoundThread | undefined = route && sender && target && this.#sameGroup(item.sessionId, route)
      ? { ...route, senderId, senderPartnerId: sender.partnerId, senderVersion: sender.profileVersion,
        partnerId: target.partnerId, version: target.profileVersion } : undefined;
    this.store.setSetting("session", item.sessionId, setting(item.queueItemId), { senderId, ...(thread && { thread }) });
  }

  #current(id: string, thread: BoundThread) {
    const sender = this.#active(thread.senderId), target = this.#active(id);
    return sender?.role === "group" && sender.partnerId === thread.senderPartnerId && sender.profileVersion === thread.senderVersion
      && target?.partnerId === thread.partnerId && target.profileVersion === thread.version
      && this.#sameGroup(id, thread) && !this.store.hasAdmittedTaskGuestInput(id);
  }
  hint(sessionId: string, itemId: string, senderId: string, zh: boolean): string | undefined {
    const delivery = this.store.findSetting<Delivery>("session", sessionId, setting(itemId))?.value;
    if (!delivery || delivery.senderId !== senderId) return;
    const thread = delivery.thread;
    if (!thread || !this.#current(sessionId, thread)) return zh
      ? "消息来自群内任务。无法回复原话题，请将结果留在当前任务中。"
      : "This group message has no authorized thread reply. Leave the result in this task.";
    const fields = JSON.stringify({ group_id: thread.roomId, target_message_id: thread.threadRootId, as_teammate: true,
      mention_actor_ids: [thread.speakerId], text: zh ? "<回复内容>" : "<reply>" });
    return zh ? `仅在需要回复时，使用 call_tool 的 reply_group_thread，以当前伙伴身份点名发送方并回复原群话题。参数 ${fields}。不要只回复收到，也不要自动重试。`
      : `If a reply is needed, use reply_group_thread via call_tool as this companion, mentioning the sender in the original group thread. Arguments ${fields}. Do not send acknowledgements or automatically retry.`;
  }
  capture(context: BridgeToolCallContext) {
    const { inputQueueItem: input, sessionId, assertCurrent } = context;
    if (!input || !assertCurrent) return;
    const thread = this.store.findSetting<Delivery>("session", sessionId, setting(input.id))?.value.thread;
    if (!thread) return;
    const check = () => {
      assertCurrent();
      const item = this.store.getQueueItem(input.id);
      if (item.sessionId !== sessionId || item.runId !== input.runId || !input.attemptId || item.attemptId !== input.attemptId
        || !["dispatching", "backend_accepted"].includes(item.state)
        || taskServiceInputOrigin(this.store, sessionId, item.operationId)?.senderSessionId !== thread.senderId
        || !this.#current(sessionId, thread)) throw denied();
    };
    check();
    return async (args: Readonly<Record<string, unknown>>, signal?: AbortSignal) => {
      const mentions = args["mention_actor_ids"], text = args["text"];
      if (args["group_id"] !== thread.roomId || args["target_message_id"] !== thread.threadRootId
        || args["as_teammate"] !== true || !Array.isArray(mentions) || mentions.length !== 1 || mentions[0] !== thread.speakerId
        || typeof text !== "string" || !text.trim() || text.length > 24_000 || !context.assertNativeRoot) throw denied();
      signal?.throwIfAborted(); context.assertNativeRoot(); check();
      const room = this.network();
      if (!room) throw denied();
      const message = await room.publishTaskThread(thread, create(PublishPartnerNetworkActorRequestSchema, {
        roomId: thread.roomId, actorId: thread.actorId, operationId: "thread-reply:" + networkHash([sessionId, input.id]),
        text: redactSecrets(text), threadReply: { threadRootId: thread.threadRootId, mentionActorId: thread.speakerId,
          actorAccessRevision: BigInt(thread.actorAccessRevision), executionId: thread.executionId, executionLease: BigInt(thread.executionLease) }
      }));
      signal?.throwIfAborted(); check();
      if (!message.id || message.authorId !== thread.actorId || message.threadRootId !== thread.threadRootId
        || message.mentions.length !== 1 || message.mentions[0] !== thread.speakerId) throw denied();
      return { message_id: message.id, thread_root_id: thread.threadRootId };
    };
  }
}
