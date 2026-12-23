import { isPartnerGroupNoReplyText, redactSecrets } from "@joko/core";
import { FeishuTaskPermissionError, MessagingTransportError, taskSubmissionAnswers, type FeishuTaskControls, type FeishuTaskSubmission } from "@joko/messaging";
import {
  AuthorizationError, isTargetDeleted, operationBodyHash, scheduleDeliveryDefinition, scheduleDeliveryGrantKey,
  scheduleDeliveryKinds, StoreError, type ConnectionRecord, type MessagingDeliveryRecord, type OperationalStore,
  type ScheduleDeliveryKind, type ScheduleDeliveryState, type ScheduleRecord, type ScheduleRunRecord
} from "@joko/store";
import type { MessagingManager } from "./messaging-manager.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import type { PartnerGroupManager } from "./partner-group-manager.js";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";
import { isProjectScheduleTargetTrusted } from "./project-automation-config.js";
import { scheduleExtensionSnapshot } from "./schedule-extensions.js";
import { prepareScheduleCard, ScheduleCardError, type ScheduleCardInput, type ScheduleCardRecord } from "./schedule-task-card.js";

export const scheduleResultDedupePrefix = "schedule-result:";
const pendingScope = "schedule.result-delivery.pending.v1";
const callbackScope = "schedule.result-delivery.cards.v1";

interface CardBinding {
  readonly scheduleId: string;
  readonly grantRevision: string;
  readonly revision: number;
  readonly messageId: string;
  readonly chatId: string;
  readonly expiresAt: number;
  readonly controls: FeishuTaskControls;
  readonly used: readonly string[];
  readonly submissions: number;
  readonly pending: boolean;
}

// Keep validation rules only. Card content, link targets, labels and form
// responses do not belong in the routing index.
function callbackRules(controls: FeishuTaskControls): FeishuTaskControls {
  return {
    links: [], actions: controls.actions.map(action => ({ ...action, label: "" })),
    forms: controls.forms.map(form => ({ name: form.name, fields: form.fields.map(field => ({
      ...field, label: "", ...(field.options ? { options: field.options.map(option => ({ value: option.value, label: "" })) } : {})
    })) }))
  };
}

export interface ScheduleResultRoute {
  readonly id: string;
  readonly senderId: string;
  readonly key: string;
  readonly destination: string;
  readonly sender: string;
  /** The approved conversation's task when the automation runs in a separate task. */
  readonly recipientSessionId?: string;
}

interface Selection { readonly groupKey: string; readonly channelKey: string }
interface Grant {
  /** For in-conversation consent, ownerId identifies the original task. */
  readonly fromTurn?: true;
  readonly ownerId: string;
  readonly ownerStamp: string;
  readonly scope: string;
  readonly definition: string;
  readonly choice: string;
  readonly route: ScheduleResultRoute;
  readonly pinnedBinding?: string;
}
interface Job {
  /** Existing pending jobs may have been admitted with just one card. */
  readonly card?: ScheduleCardRecord;
  readonly cards?: readonly ScheduleCardRecord[];
  readonly scheduleId: string;
  readonly runId: string;
  readonly kind: ScheduleDeliveryKind;
  readonly route: ScheduleResultRoute;
  readonly grantRevision: string;
  readonly sessionId: string;
  readonly sessionBinding: string;
  readonly attempts: number;
  readonly retryAt?: number;
  readonly textHash?: string;
  readonly part?: { readonly id: string; readonly count: number; readonly index: number; readonly hash: string };
}
type Groups = Pick<PartnerGroupManager, "scheduleResultTargets" | "scheduleResultReceipt" | "postScheduleResult" | "scheduleResultOwner" | "scheduleResultLane">;
type Channels = Pick<MessagingManager, "scheduleResultTargets" | "enqueueScheduleResultPart" | "wakeDeliveries" | "scheduleResultOwner" | "applyScheduleCard">;

function jobKey(kind: ScheduleDeliveryKind, runId: string) { return `${kind}:${runId}`; }
function field(kind: ScheduleDeliveryKind) { return kind === "group" ? "groupKey" : "channelKey"; }
function scopedChoice(route: ScheduleResultRoute, scope: string, ownerStamp: string) {
  return operationBodyHash([route.key, scope, ownerStamp]);
}
function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function receipts(history: ScheduleRunRecord) { return object(object(history.detail)["resultDelivery"]); }
function taskCards(job: Job): readonly ScheduleCardRecord[] {
  return job.cards ?? (job.card ? [job.card] : []);
}

/** Consent and pending work are node-private. Each occurrence joins the index
 * in its admission transaction. Recovery never infers consent from old runs. */
export class ScheduleResultDelivery {
  readonly #cardCalls = new Set<string>();
  readonly #permissionReminders = new Map<string, number>();
  #pruneAt = 0;
  constructor(
    private readonly store: OperationalStore,
    private readonly groups: () => Groups | undefined,
    private readonly channels: Channels | undefined,
    private readonly desktopOwner: (id: string) => ConnectionRecord | undefined,
    private readonly now = Date.now
  ) {}

  #ownerStamp(id: string) {
    try {
      const owner = this.desktopOwner(id);
      return owner?.id === id && owner.state === "active"
        ? operationBodyHash([owner.id, owner.deviceId, owner.pairedAt, owner.authKeyDigest]) : undefined;
    } catch { return undefined; }
  }

  #binding(sessionId: string) {
    const session = this.store.findSession(sessionId)?.descriptor;
    if (!session || session.deletedAt !== undefined || session.archived || this.store.findPendingSessionLifecycleCleanup(sessionId)
      || this.store.findPendingScheduleDeletionCleanupForSession(sessionId)) return undefined;
    return operationBodyHash([session.id, session.targetId, session.backendId, session.binding.opaqueRef, session.binding.generation]);
  }

  #scope(targetId: string, boundSessionId: string) {
    const target = this.store.findTarget(targetId);
    if (!target || !target.descriptor.trusted || isTargetDeleted(target)) return undefined;
    const binding = boundSessionId ? this.#binding(boundSessionId) : null;
    if (boundSessionId && (!binding || this.store.getSession(boundSessionId).descriptor.targetId !== targetId)) return undefined;
    return operationBodyHash([targetId, target.descriptor.backendId, target.descriptor.workspaceRoot,
      target.descriptor.trusted, target.descriptor.remoteWorkspace, binding]);
  }

  #grant(scheduleId: string, kind: ScheduleDeliveryKind) {
    return this.store.findSetting<Grant>("service", scheduleId, scheduleDeliveryGrantKey(kind));
  }

  #turnStamp(kind: ScheduleDeliveryKind, sessionId: string, route: ScheduleResultRoute) {
    const binding = this.#binding(sessionId);
    if (!binding) return undefined;
    const authority = kind === "group" ? this.groups()?.scheduleResultLane(sessionId, route)
      : this.channels?.scheduleResultTargets(sessionId, route.id).find(item => item.key === route.key && item.senderId === route.senderId)?.key;
    return authority && operationBodyHash(["schedule-turn", kind, sessionId, binding, route.key, authority]);
  }

  #routes(kind: ScheduleDeliveryKind, targetId: string, boundSessionId: string, id?: string): ScheduleResultRoute[] {
    if (kind === "group") return this.groups()?.scheduleResultTargets(id) ?? [];
    const channels = this.channels;
    if (!channels) return [];
    if (boundSessionId) return channels.scheduleResultTargets(boundSessionId, id);

    // Fresh and persistent executions do not inherit channel authority. The
    // local owner may select a separate, active conversation in this project.
    const target = this.store.getTarget(targetId).descriptor;
    const conversations = id === undefined ? this.store.listMessagingConversations({ targetId, statuses: ["active"] })
      : [this.store.findMessagingConversation(id)];
    return conversations.flatMap(conversation => {
      if (!conversation?.sessionId || conversation.status !== "active" || conversation.partnerId !== undefined
        || conversation.targetId !== targetId || conversation.backendId !== target.backendId
        || !this.#binding(conversation.sessionId)) return [];
      const recipientSessionId = conversation.sessionId;
      return channels.scheduleResultTargets(recipientSessionId, conversation.id).map(route => ({ ...route, recipientSessionId }));
    });
  }

  options(ownerId: string, targetId: string, boundSessionId: string, scheduleId: string) {
    const owner = this.#ownerStamp(ownerId);
    if (!owner) return { groups: [], channels: [] };
    const scope = this.#scope(targetId, boundSessionId);
    const targets = (kind: ScheduleDeliveryKind) => scope === undefined ? [] : this.#routes(kind, targetId, boundSessionId).map(route => ({
      key: scopedChoice(route, scope, owner), destination: route.destination, sender: route.sender
    }));
    const selected = (kind: ScheduleDeliveryKind) => {
      const grant = scheduleId ? this.#grant(scheduleId, kind)?.value : undefined;
      return grant?.fromTurn ? scopedChoice(grant.route, grant.scope, owner) : grant?.choice ?? "";
    };
    return {
      groups: targets("group"), channels: targets("channel"),
      selected: {
        groupKey: selected("group"),
        channelKey: selected("channel")
      }
    };
  }

  configure(ownerId: string, schedule: ScheduleRecord, selection: Selection): void {
    this.store.transaction(store => {
      const ownerStamp = this.#ownerStamp(ownerId);
      if (!ownerStamp) throw new AuthorizationError("Only the local desktop owner can authorize Schedule result delivery.");
      const bound = schedule.sessionMode === "bound" ? schedule.sessionId ?? "" : "";
      const scope = this.#scope(schedule.targetId, bound);
      const pinnedBinding = schedule.sessionId ? this.#binding(schedule.sessionId) : undefined;
      for (const kind of scheduleDeliveryKinds) {
        const choice = selection[field(kind)], key = scheduleDeliveryGrantKey(kind);
        if (!choice) {
          store.deleteSetting("service", schedule.id, key);
          continue;
        }
        if (!scope || schedule.sessionId && !pinnedBinding || isPartnerRoutineSchedule(schedule)
          || scheduleExtensionSnapshot(schedule.executionSnapshot).executionMode !== "agent"
          || !isProjectScheduleTargetTrusted(store, schedule.executionSnapshot, schedule.targetId)) {
          throw new StoreError("Schedule result delivery requires an available agent automation.");
        }
        const route = this.#routes(kind, schedule.targetId, bound).find(candidate => scopedChoice(candidate, scope, ownerStamp) === choice);
        if (!route) throw new StoreError("The Schedule destination or sender changed. Select it again.");
        const grant: Grant = { ownerId, ownerStamp, scope, choice, route, definition: scheduleDeliveryDefinition(schedule),
          ...(pinnedBinding === undefined ? {} : { pinnedBinding }) };
        const previous = this.#grant(schedule.id, kind);
        if (!previous || operationBodyHash(previous.value) !== operationBodyHash(grant)) store.setSetting("service", schedule.id, key, grant);
      }
    });
  }

  /** Only called in the creating transaction. Never infer the requester from a
   * prompt, a previous turn, the task's title, or a tool-supplied recipient. */
  authorizeCreation(schedule: ScheduleRecord, context: BridgeToolCallContext): ScheduleDeliveryKind | undefined {
    const input = context.inputQueueItem, sessionId = context.sessionId;
    if (!input || !context.assertCurrent || !context.assertNativeRoot || context.targetId !== schedule.targetId
      || context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== input.id
      || schedule.sessionId !== undefined && schedule.sessionId !== sessionId || isPartnerRoutineSchedule(schedule)
      || scheduleExtensionSnapshot(schedule.executionSnapshot).executionMode !== "agent") return undefined;
    context.assertCurrent();
    context.assertNativeRoot();
    context.nativeRootQueueInput?.assertCurrent();
    const queue = this.store.findQueueItemByRunId(sessionId, input.runId), run = this.store.findRun(input.runId)?.descriptor;
    if (queue?.id !== input.id || queue.attemptId !== input.attemptId || !["dispatching", "backend_accepted"].includes(queue.state)
      || run?.source !== "system" || run.sessionId !== sessionId || run.activeAttemptId !== input.attemptId) return undefined;
    const attempt = this.store.getAttempt(input.attemptId).descriptor, caller = this.store.getSession(sessionId).descriptor;
    if (caller.targetId !== schedule.targetId || caller.backendId !== schedule.backendId || caller.binding.generation !== context.generation
      || attempt.runId !== run.id || attempt.endedAt !== undefined || attempt.generation !== caller.binding.generation
      || attempt.backendInstanceGeneration !== this.store.getBackend(caller.backendId).descriptor.instanceGeneration) return undefined;
    const operation = this.store.findOperation(queue.operationId);
    if (operation?.kind !== "service_send_input" || operation.connectionId || operation.status !== "completed") return undefined;
    const kind = operation.id.startsWith("group-input:") ? "group" : operation.id.startsWith("messaging-input-") ? "channel" : undefined;
    if (!kind || this.#grant(schedule.id, kind)) return undefined;
    const source = kind === "group" ? this.groups()?.scheduleResultOwner(sessionId, operation.id)
      : this.channels?.scheduleResultOwner(sessionId, operation.id, input);
    if (!source) return undefined;
    const bound = schedule.sessionMode === "bound" ? sessionId : "";
    const scope = this.#scope(schedule.targetId, bound);
    const route = this.#routes(kind, schedule.targetId, bound, source.id).find(item =>
      item.key === source.key && item.senderId === source.senderId);
    if (!route || !scope) return undefined;
    const ownerStamp = this.#turnStamp(kind, sessionId, route);
    if (!ownerStamp) return undefined;
    const grant: Grant = { fromTurn: true, ownerId: sessionId, ownerStamp, scope, route,
      choice: scopedChoice(route, scope, ownerStamp), definition: scheduleDeliveryDefinition(schedule),
      ...(bound ? { pinnedBinding: this.#binding(sessionId)! } : {}) };
    this.store.setSetting("service", schedule.id, scheduleDeliveryGrantKey(kind), grant);
    return kind;
  }

  #current(scheduleId: string, kind: ScheduleDeliveryKind, revision: string, allowConsumed: boolean): boolean {
    try {
      const saved = this.#grant(scheduleId, kind), schedule = this.store.findSchedule(scheduleId);
      if (!saved || saved.revision.toString() !== revision || !schedule || this.store.findPendingScheduleDeletionCleanupForSchedule(scheduleId)
        || !schedule.enabled && !(allowConsumed && schedule.kind === "one_shot" && schedule.nextRunAt === undefined)) return false;
      const grant = saved.value, bound = schedule.sessionMode === "bound" ? schedule.sessionId ?? "" : "";
      const ownerStamp = grant.fromTurn ? this.#turnStamp(kind, grant.ownerId, grant.route) : this.#ownerStamp(grant.ownerId);
      if (!ownerStamp || ownerStamp !== grant.ownerStamp || grant.definition !== scheduleDeliveryDefinition(schedule)
        || this.#scope(schedule.targetId, bound) !== grant.scope
        || grant.pinnedBinding !== undefined && (!schedule.sessionId || this.#binding(schedule.sessionId) !== grant.pinnedBinding)
        || !isProjectScheduleTargetTrusted(this.store, schedule.executionSnapshot, schedule.targetId)) return false;
      return this.#routes(kind, schedule.targetId, bound, grant.route.id).some(route =>
        route.key === grant.route.key && route.senderId === grant.route.senderId && route.recipientSessionId === grant.route.recipientSessionId);
    } catch { return false; }
  }

  capture(schedule: ScheduleRecord, runId: string): ((sessionId: string) => void) | undefined {
    const captured = scheduleDeliveryKinds.flatMap(kind => {
      const saved = this.#grant(schedule.id, kind);
      if (!saved) return [];
      const revision = saved.revision.toString();
      return [{ kind, grant: saved.value, revision, eligible: saved.value.definition === scheduleDeliveryDefinition(schedule)
        && this.#current(schedule.id, kind, revision, false) }];
    });
    if (!captured.length) return undefined;
    return sessionId => {
      const history = this.store.findScheduleRunByRunId(runId);
      if (history?.scheduleId !== schedule.id || history.sessionId !== sessionId) return;
      const session = this.store.getSession(sessionId).descriptor, binding = this.#binding(sessionId);
      for (const { kind, grant, revision, eligible } of captured) {
        if (receipts(history)[kind] !== undefined) continue;
        let job: Job = { scheduleId: schedule.id, runId, kind, route: grant.route, grantRevision: revision,
          sessionId, sessionBinding: binding ?? "", attempts: 0 };
        const originalTask = schedule.sessionId !== undefined ? session.id === schedule.sessionId
          : session.automationOrigin?.scheduleId === schedule.id && session.automationOrigin.runId === runId;
        if (!eligible || !binding || !originalTask || !this.#current(schedule.id, kind, revision, true)) {
          this.#receipt(job, "blocked");
          continue;
        }
        if (schedule.sessionMode === "persistent" && grant.pinnedBinding === undefined) {
          const pinned = this.store.setSetting<Grant>("service", schedule.id, scheduleDeliveryGrantKey(kind), { ...grant, pinnedBinding: binding });
          job = { ...job, grantRevision: pinned.revision.toString() };
        }
        this.#save(job);
        this.#receipt(job, "pending");
      }
    };
  }

  #save(job: Job) {
    this.store.setSetting("service", pendingScope, jobKey(job.kind, job.runId), job);
  }

  #receipt(job: Job, state: ScheduleDeliveryState, messageId?: string) {
    this.store.setScheduleDeliveryReceipt(job.runId, job.kind, {
      state, grantRevision: job.grantRevision, destinationId: job.route.id, senderId: job.route.senderId,
      ...(job.part ? { deliveryId: job.part.id } : {}), ...(messageId === undefined ? {} : { messageId })
    });
  }

  #finish(job: Job, state: ScheduleDeliveryState, messageId?: string) {
    this.store.transaction(store => {
      const partlySent = job.part && (job.part.index > 0 || store.findMessagingDelivery(job.part.id)?.status === "sent");
      this.#receipt(job, partlySent && (state === "blocked" || state === "failed" || state === "skipped") ? "partial" : state, messageId);
      store.deleteSetting("service", pendingScope, jobKey(job.kind, job.runId));
    });
  }

  #authorized(job: Job): boolean {
    return this.#binding(job.sessionId) === job.sessionBinding && this.#current(job.scheduleId, job.kind, job.grantRevision, true);
  }

  async taskCard(sessionId: string, runId: string, input: ScheduleCardInput, signal: AbortSignal, assertCurrent: () => void) {
    assertCurrent();
    const job = this.store.findSetting<Job>("service", pendingScope, jobKey("channel", runId))?.value;
    if (!job || job.sessionId !== sessionId || job.part || !this.#authorized(job)) {
      throw new ScheduleCardError("CARD_SCHEDULE_NEEDS_CONFIRMATION", "The desktop owner must approve Feishu delivery for this schedule.");
    }
    return this.#applyCard(job, input, signal, assertCurrent, false);
  }

  taskSubmission(connectionId: string, input: FeishuTaskSubmission) {
    const saved = this.store.findSetting<CardBinding>("service", callbackScope, input.cardId);
    if (!saved) return;
    const binding = saved.value;
    if (binding.pending || input.revision !== binding.revision || input.messageId !== binding.messageId
      || input.chatId !== binding.chatId || binding.expiresAt <= this.now() || binding.submissions >= 2048) return;
    const grant = this.#grant(binding.scheduleId, "channel");
    const connection = this.store.findMessagingConnection(connectionId);
    if (!grant || grant.value.route.senderId !== connectionId || connection?.runtimeStatus !== "connected"
      || connection.ownerProviderUserId !== input.actor || !this.#current(binding.scheduleId, "channel", binding.grantRevision, true)) return;
    const answer = taskSubmissionAnswers(binding.controls, input);
    if (!answer || answer.once && binding.used.includes(answer.action)) return;
    const text = JSON.stringify({ type: "feishu.card.submit", cardId: input.cardId, revision: input.revision,
      submissionId: input.id, action: answer.action, fields: answer.fields });
    if (redactSecrets(text) !== text) return;
    return {
      conversationId: grant.value.route.id, text,
      // Consuming a one-use action and binding the inbound request must be
      // atomic with Queue admission. A rollback leaves the button available.
      admitted: () => {
        if (this.store.findSetting("service", callbackScope, input.cardId)?.revision !== saved.revision
          || binding.expiresAt <= this.now() || !this.#current(binding.scheduleId, "channel", binding.grantRevision, true)) {
          throw new AuthorizationError("The scheduled card changed before admission.");
        }
        this.store.setSetting<CardBinding>("service", callbackScope, input.cardId, { ...binding,
          submissions: binding.submissions + 1, used: answer.once ? [...binding.used, answer.action] : binding.used });
      }
    };
  }

  #saveCard(job: Job, card: ScheduleCardRecord, expected = taskCards(job), controls?: FeishuTaskControls) {
    return this.store.transaction(store => {
      const current = store.findSetting<Job>("service", pendingScope, jobKey("channel", job.runId))?.value;
      if (!current || current.grantRevision !== job.grantRevision || current.sessionBinding !== job.sessionBinding ||
        current.part || operationBodyHash(taskCards(current)) !== operationBodyHash(expected)) {
        throw new ScheduleCardError("CARD_ROUTE_CHANGED", "The card delivery is no longer active.");
      }
      const cards = [...expected.filter(item => item.id !== card.id), card];
      const { card: _legacy, ...rest } = current;
      this.#save({ ...rest, cards });
      const previous = store.findSetting<CardBinding>("service", callbackScope, card.id)?.value;
      const outcome = card.operations.at(-1)?.state;
      if (card.terminal) {
        if (previous) store.deleteSetting("service", callbackScope, card.id);
      } else if (outcome === "sent" && (previous || controls?.actions.length)) {
        const conversation = store.getMessagingConversation(job.route.id);
        const chatId = conversation.conversationKind === "group" ? conversation.providerConversationId : card.chatId;
        if (chatId && card.messageId) {
          store.setSetting<CardBinding>("service", callbackScope, card.id, {
            scheduleId: job.scheduleId, grantRevision: job.grantRevision, revision: card.revision, expiresAt: card.expiresAt,
            messageId: card.messageId, chatId, controls: callbackRules(controls ?? { actions: [], forms: [], links: [] }),
            used: previous?.used ?? [], submissions: previous?.submissions ?? 0, pending: false
          });
        }
      } else if (previous) {
        store.setSetting<CardBinding>("service", callbackScope, card.id, { ...previous, pending: outcome === "unknown" });
      }
      const states = cards.map(item => item.operations.at(-1)?.state);
      const state = states.includes("unknown") ? "unknown" : states.every(value => value === "sent") ? "sent"
        : states.includes("sent") ? "partial" : states.includes("failed") ? "failed" : "blocked";
      store.setScheduleDeliveryReceipt(job.runId, "card", { state, grantRevision: job.grantRevision,
        destinationId: job.route.id, senderId: job.route.senderId, ...(card.messageId ? { messageId: card.messageId } : {}) });
      return cards;
    });
  }

  #permissionReminder(route: ScheduleResultRoute, error: FeishuTaskPermissionError): ScheduleCardError {
    const now = this.now();
    for (const [key, until] of this.#permissionReminders) {
      if (until <= now) this.#permissionReminders.delete(key);
    }
    // The route key binds the original conversation, credential generation,
    // sender and task. One permission must not suppress guidance for another.
    const key = route.key + ":" + error.permission;
    const repeat = this.#permissionReminders.has(key);
    if (!repeat) this.#permissionReminders.set(key, now + 86_400_000);
    const fallback = "The card operation was refused. Finish the reply in text. 卡片操作被拒绝，请用文字回复。";
    return new ScheduleCardError(error.permission === "group" ? "CARD_GROUP_PERMISSION_MISSING" : "CARD_PERMISSION_MISSING",
      repeat ? fallback : `${error.guidance} ${fallback}`);
  }

  async #applyCard(job: Job, input: ScheduleCardInput, signal: AbortSignal, assertCurrent: () => void, terminal: boolean) {
    if (this.#cardCalls.has(job.runId)) throw new ScheduleCardError("CARD_OPERATION_PENDING", "A task card operation is already in progress.");
    if (!this.channels) throw new ScheduleCardError("CARD_SCOPE_UNAVAILABLE", "Messaging is unavailable.");
    const binding = input.cardId && this.store.findSetting<CardBinding>("service", callbackScope, input.cardId);
    const request = prepareScheduleCard(job.runId, taskCards(job), input, this.now(), terminal, binding ? binding.value.used : []);
    if (request.replay) return request.replay;
    const pending = request.record("unknown");
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const current = () => {
      const history = this.store.findScheduleRunByRunId(job.runId);
      if (lifetime.aborted || pending.expiresAt <= this.now() || history?.scheduleId !== job.scheduleId || history.sessionId !== job.sessionId
        || terminal !== (history.finishedAt !== undefined) || !this.#authorized(job)) {
        throw new ScheduleCardError("CARD_ROUTE_CHANGED", "The original task or its delivery permission changed.");
      }
      assertCurrent();
    };
    try { current(); }
    catch (error) {
      if (terminal) this.#saveCard(job, request.record("blocked"));
      throw error;
    }
    // Persist uncertainty before crossing into CardKit. A process restart or
    // lost HTTP response must never produce a second card or a stale edit.
    const expected = this.#saveCard(job, pending);
    this.#cardCalls.add(job.runId);
    try {
      const response = await this.channels.applyScheduleCard(job.route, job.route.recipientSessionId ?? job.sessionId,
        request.change, lifetime, current);
      // The write may have landed. A retired grant cannot adopt this receipt
      // or install callbacks, nor can a later run safely repeat the write.
      try { current(); }
      catch { throw new MessagingTransportError("cancelled", "Task card route changed.", { effect: "unknown", retryable: false }); }
      const card = request.record("sent", response);
      this.#saveCard(job, card, expected, input.controls);
      if (input.op === "create") {
        this.#permissionReminders.delete(job.route.key + ":card");
        this.#permissionReminders.delete(job.route.key + ":group");
      }
      return { cardId: card.id, revision: card.revision };
    } catch (error) {
      if (error instanceof MessagingTransportError && error.options.effect === "none" || error instanceof ScheduleCardError) {
        const state = error instanceof ScheduleCardError || error.code === "cancelled" ? "blocked" : "failed";
        this.#saveCard(job, request.record(state), expected);
        if (error instanceof FeishuTaskPermissionError && !terminal) {
          current();
          throw this.#permissionReminder(job.route, error);
        }
        throw new ScheduleCardError("CARD_UPDATE_REFUSED", "The task card was refused. Check the original conversation and card write permission.");
      }
      throw new ScheduleCardError("CARD_DELIVERY_UNKNOWN", "The task card may have changed. Do not retry this operation.");
    } finally { this.#cardCalls.delete(job.runId); }
  }

  #settleCard(job: Job, history: ScheduleRunRecord) {
    const failed = history.status === "failed";
    const card = taskCards(job).find(item => !item.terminal && item.entityId && item.expiresAt > this.now()
      && !item.operations.some(operation => operation.state === "unknown")
      && (failed || history.status === "success" && item.streaming));
    if (!card) return false;
    const text = failed ? "Schedule failed. Open the task in Joko for details.\n计划执行失败，请在 Joko 中查看任务详情。"
      : "Schedule completed.\n计划已完成。";
    void this.#applyCard(job, { op: card.streaming ? "close" : "update", operationId: "terminal",
      cardId: card.id, revision: card.revision + 1, streaming: false, text }, AbortSignal.timeout(30_000), () => {}, true)
      .catch(() => { /* The card receipt records refusal or uncertainty independently of text delivery. */ });
    return true;
  }

  #text(job: Job, history: ScheduleRunRecord): string {
    const delivery = receipts(history);
    if (history.status !== "success" || history.scheduleId !== job.scheduleId || history.sessionId !== job.sessionId || delivery["silent"] === true) return "";
    const run = this.store.findRun(job.runId)?.descriptor;
    if (!run || run.source !== "schedule" || run.state !== "completed" || run.sessionId !== job.sessionId) return "";
    const event = this.store.findLatestAssistantReplyForRuns(job.sessionId, [job.runId]);
    if (!event || event.payload.type !== "message_complete" || event.payload.role !== "assistant" || event.payload.partnerPrivateOrigin !== undefined
      || event.generation !== this.store.getSession(job.sessionId).descriptor.binding.generation
      || run.activeAttemptId !== undefined && event.attemptId !== run.activeAttemptId
      || !this.store.findVisibleSessionMessageOrigin({ sessionId: job.sessionId, eventId: event.id, role: "assistant" })) return "";
    const text = redactSecrets(event.payload.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n\n")).trim();
    return delivery["group"] !== undefined && isPartnerGroupNoReplyText(text) ? "" : text;
  }

  canSend(delivery: MessagingDeliveryRecord): boolean {
    try {
      if (!delivery.dedupeKey.startsWith(scheduleResultDedupePrefix)) return false;
      const runId = delivery.dedupeKey.slice(scheduleResultDedupePrefix.length);
      const job = this.store.findSetting<Job>("service", pendingScope, jobKey("channel", runId))?.value;
      const claim = this.store.findMessagingDelivery(delivery.id);
      if (!job?.part || job.part.id !== delivery.id || job.part.hash !== delivery.payloadHash || job.part.index !== delivery.partIndex
        || job.part.count !== delivery.partCount || job.route.id !== delivery.conversationId || job.route.senderId !== delivery.connectionId
        || claim?.status !== "dispatching" || claim.claimToken !== delivery.claimToken || !this.#authorized(job)) return false;
      const history = this.store.findScheduleRunByRunId(runId);
      return !!history && operationBodyHash(this.#text(job, history)) === job.textHash;
    } catch { return false; }
  }

  drain(): void {
    if (this.now() >= this.#pruneAt) {
      this.#pruneAt = this.now() + 60_000;
      for (const { key, value } of this.store.listSettings("service", callbackScope)) {
        const card = value as CardBinding;
        if (card.expiresAt <= this.now() || this.#grant(card.scheduleId, "channel")?.revision.toString() !== card.grantRevision) {
          this.store.deleteSetting("service", callbackScope, key);
        }
      }
    }
    for (const { key } of this.store.listSettings("service", pendingScope)) {
      const job = this.store.getSetting<Job>("service", pendingScope, key).value;
      if (job.retryAt !== undefined && job.retryAt > this.now()) continue;
      try {
        this.#advance(job);
      } catch {
        // Re-read after an interrupted receipt write. The group DB or the
        // messaging outbox may already own the effect.
        const current = this.store.findSetting<Job>("service", pendingScope, key)?.value;
        if (!current) continue;
        const attempts = current.attempts + 1;
        if (attempts >= 5) {
          const uncertain = current.kind === "group" && current.textHash !== undefined || current.part !== undefined
            && this.store.findMessagingDelivery(current.part.id)?.status === "dispatching";
          this.#finish(current, uncertain ? "unknown" : "failed");
        } else this.#save({ ...current, attempts, retryAt: this.now() + 1_000 * 2 ** attempts });
      }
    }
  }

  #advance(job: Job) {
    if (job.kind === "channel" && this.#cardCalls.has(job.runId)) return;
    const history = this.store.findScheduleRunByRunId(job.runId);
    if (!history || history.scheduleId !== job.scheduleId) {
      this.#finish(job, "blocked");
      return;
    }
    if (job.kind === "group" && job.textHash !== undefined) {
      const groups = this.groups();
      if (!groups) throw new Error("Partner groups are unavailable.");
      const messageId = groups.scheduleResultReceipt(job.route, job.runId, this.#fingerprint(job));
      if (messageId) { this.#finish(job, "sent", messageId); return; }
    }
    let index = 0;
    if (job.part) {
      const part = this.store.findMessagingDelivery(job.part.id);
      if (!part || part.status === "unknown") { this.#finish(job, "unknown"); return; }
      if (part.status === "dispatching") return;
      if (part.status === "failed" || part.status === "cancelled") {
        this.#finish(job, part.errorCode === "cancelled" || part.status === "cancelled" ? "blocked" : "failed");
        return;
      }
      if (part.status === "sent") {
        index = job.part.index + 1;
        if (index === job.part.count) { this.#finish(job, "sent", part.providerMessageId); return; }
      } else {
        if (!this.#authorized(job)) this.#finish(job, "blocked");
        return;
      }
    }
    if (history.finishedAt === undefined && history.status !== "success") return;
    if (job.kind === "channel" && history.finishedAt !== undefined && this.#settleCard(job, history)) return;
    if (history.status !== "success") { this.#finish(job, "skipped"); return; }
    if (!this.#authorized(job)) {
      this.#finish(job, job.kind === "group" && job.textHash !== undefined ? "unknown" : "blocked");
      return;
    }
    const text = this.#text(job, history);
    if (!text) { this.#finish(job, "skipped"); return; }
    const textHash = operationBodyHash(text);
    if (job.textHash !== undefined && job.textHash !== textHash) { this.#finish(job, "blocked"); return; }
    const prepared = { ...job, textHash };
    if (job.kind === "group") {
      const groups = this.groups();
      if (!groups) throw new Error("Partner groups are unavailable.");
      // Separate SQLite owners. Commit uncertainty before crossing into the
      // group DB. Its message and change notice share one idempotent commit.
      this.store.transaction(() => { this.#save(prepared); this.#receipt(prepared, "unknown"); });
      const id = groups.postScheduleResult(job.route, job.runId, this.#fingerprint(prepared), text, () => {
        if (!this.#authorized(prepared)) throw new AuthorizationError("Schedule delivery authority changed.");
      });
      this.#finish(prepared, "sent", id);
    } else {
      const channels = this.channels;
      if (!channels) { this.#finish(job, "blocked"); return; }
      const queued = this.store.transaction(() => {
        const recipient = job.route.recipientSessionId ?? job.sessionId;
        const part = channels.enqueueScheduleResultPart(job.route, recipient, job.runId, text, index);
        if (!part) { this.#finish(job, "skipped"); return false; }
        const next = { ...prepared, part, attempts: 0 };
        this.#save(next);
        this.#receipt(next, "pending");
        return true;
      });
      if (queued) channels.wakeDeliveries(job.route.senderId);
    }
  }

  #fingerprint(job: Job) {
    return operationBodyHash([job.scheduleId, job.runId, job.route.key, job.grantRevision, job.sessionBinding, job.textHash]).slice("sha256:".length);
  }
}
