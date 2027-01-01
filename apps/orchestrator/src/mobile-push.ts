import { createHash } from "node:crypto";

import { PartnerNetworkAlertTracker, currentNetworkAlert, groupOwnWords, networkGroupRoute, partnerNetworkMentionPreview,
  type PartnerNetworkRoom, type PartnerNetworkSnapshot } from "@joko/contracts";
import { Code, ConnectError } from "@connectrpc/connect";
import { isInternalContinuation, redactSecrets } from "@joko/core";
import { mobilePushProviderForEnvironment, TaskShareStore } from "@joko/store";
import type {
  ClaimedMobilePushDelivery,
  MobilePushEnvironment,
  MobilePushLocale,
  NetworkPushTarget,
  MobilePushProvider,
  MobilePushRegistrationRecord,
  OperationalStore
} from "@joko/store";

import type { CredentialVault } from "./credential-vault.js";

const MOBILE_PUSH_REGISTRATION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MOBILE_PUSH_RETRY_LIMIT = 5;
const MOBILE_PUSH_RETRY_BASE_MS = 1_000;
const MOBILE_PUSH_TIMER_MAXIMUM_MS = 2_147_483_647;
const MOBILE_PUSH_TOKEN_MAXIMUM_CHARACTERS = 512;

export interface MobilePushDeliveryInput {
  readonly environment: MobilePushEnvironment;
  readonly token: string;
  readonly locale: MobilePushLocale;
  readonly kind: "done" | "awaiting" | "error" | "group-message";
  readonly intent: string;
  readonly title?: string;
  readonly body?: string;
  readonly collapseId?: string;
}

export type MobilePushDeliveryResult =
  | { readonly outcome: "delivered"; readonly code: string }
  | { readonly outcome: "retry"; readonly code: string; readonly retryAfterMs?: number }
  | { readonly outcome: "failed" | "unknown" | "invalid_registration"; readonly code: string };

/** Provider credentials stay inside this node-owned port. Neither callers nor
 * durable product data can inspect or select them. */
export interface MobilePushProviderPort {
  send(input: MobilePushDeliveryInput, signal: AbortSignal, isCurrent?: () => boolean): Promise<MobilePushDeliveryResult>;
}

export interface MobilePushCoordinatorOptions {
  readonly store: OperationalStore;
  readonly vault: CredentialVault;
  readonly serverId: string;
  readonly provider?: MobilePushProviderPort;
  readonly fcmProvider?: MobilePushProviderPort;
  readonly now?: () => number;
  readonly redactText?: (value: string) => string;
  readonly network?: {
    rooms(): readonly PartnerNetworkRoom[];
    read(target: NetworkPushTarget, signal: AbortSignal): Promise<PartnerNetworkSnapshot>;
    current(target: NetworkPushTarget): PartnerNetworkRoom | undefined;
  };
}

export interface RegisterMobilePushInput {
  readonly connectionId: string;
  readonly deviceId: string;
  readonly expectedDeviceRevision: bigint;
  readonly environment: MobilePushEnvironment;
  readonly locale: MobilePushLocale;
  readonly deviceToken: string;
  readonly registrationId: string;
  readonly revocationSecret: string;
  readonly previewEnabled?: boolean;
  readonly groupPreviewEnabled?: boolean;
}

export interface RegisteredMobilePush {
  readonly registration: MobilePushRegistrationRecord;
  readonly revocationSecret: string;
  readonly previewEnabled: boolean;
  readonly groupPreviewEnabled: boolean;
}

interface DirectNotification {
  deliveryId: string;
  intent: string;
  title: string;
  body: string;
}

export class MobilePushCoordinator {
  readonly #reading = new Set<string>();
  readonly #now: () => number;
  readonly #providers: Readonly<Partial<Record<MobilePushProvider, MobilePushProviderPort>>>;
  readonly #configuredProviders: readonly MobilePushProvider[];
  readonly #redactText: (value: string) => string;
  readonly #serverId: string;
  readonly #store: OperationalStore;
  readonly #network: MobilePushCoordinatorOptions["network"];
  readonly #networkAlerts = new Map<string, PartnerNetworkAlertTracker>();
  readonly #vault: CredentialVault;
  #abort: AbortController | undefined;
  #closed = false;
  #drain: Promise<void> | undefined;
  #running = false;
  #started = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(options: MobilePushCoordinatorOptions) {
    this.#store = options.store;
    this.#network = options.network;
    this.#vault = options.vault;
    this.#serverId = boundedIdentity(options.serverId, "Mobile push Server ID");
    this.#providers = {
      ...(options.provider === undefined ? {} : { apns: options.provider }),
      ...(options.fcmProvider === undefined ? {} : { fcm: options.fcmProvider })
    };
    this.#configuredProviders = Object.keys(this.#providers) as MobilePushProvider[];
    this.#redactText = value => redactSecrets(options.redactText?.(value) ?? value);
    this.#now = options.now ?? Date.now;
  }

  get serverId(): string { return this.#serverId; }

  capability(provider: MobilePushProvider = "apns"): { readonly supported: boolean; readonly unavailableReasonCode?: string } {
    return provider !== "android_direct" && this.#providers[provider] === undefined
      ? { supported: false, unavailableReasonCode: mobilePushUnconfiguredReason(provider) }
      : { supported: true };
  }

  register(input: RegisterMobilePushInput): RegisteredMobilePush {
    const provider = mobilePushProviderForEnvironment(input.environment);
    if (provider !== "android_direct" && this.#providers[provider] === undefined) throw new MobilePushUnavailableError(mobilePushUnconfiguredReason(provider));
    const token = normalizedDeviceToken(input.deviceToken);
    if (provider === "android_direct" && token.length < 32) throw new MobilePushInputError();
    const existing = this.#store.findMobilePushRegistrationForConnection(input.connectionId);
    const registrationId = boundedIdentity(input.registrationId, "Mobile push registration ID");
    const revocationSecret = normalizedRevocationSecret(input.revocationSecret);
    if (existing !== undefined && existing.id !== registrationId) {
      throw new MobilePushInputError();
    }
    const now = this.#now();
    const registration = this.#store.putMobilePushRegistration({
      id: registrationId,
      connectionId: input.connectionId,
      deviceId: input.deviceId,
      expectedDeviceRevision: input.expectedDeviceRevision,
      environment: input.environment,
      locale: input.locale,
      previewEnabled: provider !== "fcm" && input.previewEnabled === true,
      groupPreviewEnabled: input.groupPreviewEnabled === true,
      tokenDigest: privateDigest(token),
      sealedToken: this.#vault.seal(
        token,
        mobilePushCredentialReference(this.#serverId, registrationId, "token")
      ),
      revocationSecretDigest: privateDigest(revocationSecret),
      sealedRevocationSecret: this.#vault.seal(
        revocationSecret,
        mobilePushCredentialReference(this.#serverId, registrationId, "revocation")
      ),
      expiresAt: now + MOBILE_PUSH_REGISTRATION_TTL_MS,
      now
    });
    // A newly paired phone must not inherit another phone's pending interval.
    if (this.#network && !this.#networkAlerts.has(registration.id)) {
      const tracker = new PartnerNetworkAlertTracker();
      tracker.observe(this.#network.rooms());
      this.#networkAlerts.set(registration.id, tracker);
    }
    this.wake();
    return { registration, revocationSecret, previewEnabled: this.#store.mobilePushPreviewEnabled(registration),
      groupPreviewEnabled: this.#store.groupPushPreviewEnabled(registration) };
  }

  unregisterAuthenticated(registrationId: string, connectionId: string): void {
    this.#store.removeMobilePushRegistrationAuthorized({
      registrationId: boundedIdentity(registrationId, "Mobile push registration ID"),
      connectionId: boundedIdentity(connectionId, "Mobile push Connection ID")
    });
    this.#networkAlerts.delete(registrationId);
  }

  unregisterWithTicket(serverId: string, registrationId: string, secret: string): void {
    if (serverId !== this.#serverId) throw new MobilePushTicketError();
    const removed = this.#store.removeMobilePushRegistrationWithSecret({
      registrationId: boundedIdentity(registrationId, "Mobile push registration ID"),
      revocationSecretDigest: privateDigest(normalizedRevocationSecret(secret))
    });
    if (!removed && this.#store.findMobilePushRegistration(registrationId) !== undefined) {
      throw new MobilePushTicketError();
    }
    this.#networkAlerts.delete(registrationId);
  }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    if (this.#configuredProviders.length === 0) return;
    this.#store.recoverInterruptedMobilePushDeliveries(this.#now());
    this.#unsubscribe = this.#store.subscribe((event) => {
      if ((event.payload.type === "session_attention" && event.payload.unread)
        || (event.payload.type === "run_state" && event.payload.state === "completed" && event.runId !== undefined
          && this.#store.findRun(event.runId)?.descriptor.source === "schedule")) this.wake();
    });
    this.wake();
  }

  wake(): void {
    if (!this.#started || this.#closed || this.#configuredProviders.length === 0 || this.#running) return;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#running = true;
    this.#abort = new AbortController();
    this.#drain = Promise.resolve().then(() => this.drain(this.#abort!.signal)).finally(() => {
      this.#running = false;
      this.#abort = undefined;
      this.#drain = undefined;
      this.armNext();
    });
  }

  observeNetworkRooms(rooms: readonly PartnerNetworkRoom[]): void {
    if (this.#closed || !this.#network) return;
    const active = new Set(this.#store.listMobilePushRegistrations().filter(row => row.expiresAt > this.#now()
      && (row.provider === "android_direct" || this.#providers[row.provider])).map(row => row.id));
    for (const id of this.#networkAlerts.keys()) if (!active.has(id)) this.#networkAlerts.delete(id);
    let added = 0;
    for (const id of active) {
      const tracker = this.#networkAlerts.get(id) ?? new PartnerNetworkAlertTracker();
      this.#networkAlerts.set(id, tracker);
      for (const { room, position } of tracker.observe(rooms)) {
        added += this.#store.enqueueNetworkMessagePush(id, { roomId: room.id, joinId: room.joinId, memberId: room.selfId,
          hostServerId: room.hostServerId, preferenceRevision: room.notifications!.revision, messageId: position.messageId,
          threadRootId: position.threadRootId, sequence: position.sequence });
      }
    }
    if (added) this.wake();
  }

  notifyGroupStep(input: Parameters<OperationalStore["enqueuePartnerGroupStepPush"]>[0]): void {
    this.#store.enqueuePartnerGroupStepPush(input); this.wake();
  }
  notifyInputHandoff(input: Parameters<OperationalStore["enqueueInputHandoffPush"]>[0]): void {
    this.#store.enqueueInputHandoffPush(input); this.wake();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#abort?.abort();
    await this.#drain?.catch(() => undefined);
  }

  async readAndroidNotification(input: { connectionId: string; deviceId: string; registrationId: string;
    channelToken: string; acknowledgedDeliveryId: string }, signal: AbortSignal) {
    const id = boundedIdentity(input.registrationId, "Mobile notification registration ID");
    const digest = privateDigest(normalizedDeviceToken(input.channelToken));
    const verify = () => {
      const row = this.#store.findMobilePushRegistration(id);
      if (this.#closed || !row || row.provider !== "android_direct" || row.tokenDigest !== digest
        || row.connectionId !== input.connectionId || row.deviceId !== input.deviceId || row.expiresAt <= this.#now()) {
        throw new ConnectError("The Android notification listener is no longer authorized.", Code.PermissionDenied);
      }
    };
    verify();
    if (this.#reading.has(id)) throw new ConnectError("An Android notification read is already active.", Code.Aborted);
    this.#reading.add(id);
    try {
      let notification: DirectNotification | undefined;
      let receipt = input.acknowledgedDeliveryId;
      await this.drain(signal, {
        claim: () => {
          verify();
          const claimed = this.#store.claimAndroidNotification(id, receipt, this.#now());
          receipt = "";
          return claimed;
        },
        deliver: value => { notification = value; }
      });
      signal.throwIfAborted();
      verify();
      return notification;
    } finally { this.#reading.delete(id); }
  }

  private async drain(signal: AbortSignal, direct?: {
    claim(): ClaimedMobilePushDelivery | undefined;
    deliver(notification: DirectNotification): void;
  }): Promise<void> {
    for (;;) {
      if (signal.aborted || this.#closed) return;
      const claimed = direct ? direct.claim() : this.#store.claimNextMobilePushDelivery(this.#now(), this.#configuredProviders);
      if (claimed === undefined) return;
      const completion = {
        deliveryId: claimed.delivery.id,
        claimToken: claimed.delivery.claimToken!,
        registrationRevision: claimed.registration.revision
      };
      let result: MobilePushDeliveryResult;
      const target = claimed.delivery.network;
      let group: { title: string; body: string } | undefined;
      let messageRevision: number | undefined;
      if (target) {
        try {
          const snapshot = await this.#network?.read(target, signal);
          const room = snapshot?.room;
          const message = snapshot?.messages.find(row => row.id === target.messageId && row.threadRootId === target.threadRootId
            && row.sequence === target.sequence && !row.deleted && row.authorId !== target.memberId);
          if (!message || !room || !matchesGroupTarget(room, target) || signal.aborted) {
            this.#store.finishMobilePushDelivery({ ...completion, outcome: "failed", outcomeCode: "GROUP_NOTICE_RETIRED", now: this.#now() });
            continue;
          }
          messageRevision = message.revision;
          if (this.#store.groupPushPreviewEnabled(claimed.registration)) {
            const title = compactPreviewText(this.#redactText(room.name), 72);
            const text = partnerNetworkMentionPreview(groupOwnWords(message.text));
            const body = text && compactPreviewText(this.#redactText(message.authorName + ": " + text), 160);
            if (title && body) group = { title, body };
          }
        } catch (reason) {
          const denied = reason instanceof ConnectError && [Code.PermissionDenied, Code.NotFound, Code.Unauthenticated].includes(reason.code);
          const retry = !denied && claimed.delivery.attempts < MOBILE_PUSH_RETRY_LIMIT;
          const now = this.#now();
          this.#store.finishMobilePushDelivery({ ...completion, outcome: retry ? "retry" : "failed", now,
            outcomeCode: denied ? "GROUP_NOTICE_RETIRED" : "GROUP_READ_FAILED", ...(retry ? { retryAt: now + 5_000 } : {}) });
          if (signal.aborted) return;
          continue;
        }
      }
      if (direct && signal.aborted) return;
      const current = () => {
        if (this.#closed || signal.aborted || !this.#store.mobilePushDeliveryIsCurrent(claimed, this.#now())) return false;
        if (!target) return true;
        try {
          const latest = this.#network?.current(target);
          return !!latest && matchesGroupTarget(latest, target)
            && latest.notifications!.alerts.find(item => item.messageId === target.messageId)?.messageRevision === messageRevision;
        } catch { return false; }
      };
      if (!current()) {
        this.#store.finishMobilePushDelivery({ ...completion, outcome: "failed", outcomeCode: "PUSH_AUTHORITY_CHANGED", now: this.#now() });
        continue;
      }
      try {
        const token = this.#vault.open(
          claimed.registration.sealedToken,
          mobilePushCredentialReference(this.#serverId, claimed.registration.id, "token")
        );
        const collapseId = claimed.delivery.kind === "done" && claimed.delivery.groupId === undefined
          ? createHash("sha256").update(JSON.stringify([this.#serverId, claimed.delivery.sessionId]), "utf8").digest("hex").slice(0, 32) : undefined;
        const preview = group ?? this.completionPreview(claimed);
        const payload: MobilePushDeliveryInput = {
          environment: claimed.registration.environment,
          token,
          locale: claimed.registration.locale,
          kind: claimed.delivery.kind,
          ...(collapseId === undefined ? {} : { collapseId }),
          ...(claimed.delivery.groupTitle === undefined ? {} : { title: claimed.delivery.groupTitle }),
          ...preview,
          intent: claimed.delivery.kind === "group-message" ? networkPushIntent(this.#serverId, claimed.delivery.network)
            : claimed.delivery.groupId === undefined ? mobilePushIntent(
            this.#serverId,
            claimed.delivery.sessionId,
            claimed.delivery.messageId,
            claimed.delivery.messageEventId
          ) : `joko://partner-group/${encodeURIComponent(boundedIdentity(claimed.delivery.groupId, "Push group ID"))}?server=${encodeURIComponent(this.#serverId)}`
        };
        if (direct) {
          direct.deliver({ deliveryId: claimed.delivery.id, intent: payload.intent,
            title: payload.title ?? mobilePushAttentionTitle(payload), body: payload.body ?? "" });
          return;
        }
        result = await this.#providers[claimed.registration.provider]!.send(payload, signal, current);
      } catch (error) {
        result = signal.aborted || abortError(error)
          ? { outcome: "unknown", code: "DISPATCH_ABORTED_UNKNOWN" }
          : { outcome: "invalid_registration", code: "CREDENTIAL_UNAVAILABLE" };
      }
      if (result.outcome === "retry") {
        if (claimed.delivery.attempts >= MOBILE_PUSH_RETRY_LIMIT) {
          this.#store.finishMobilePushDelivery({
            ...completion,
            outcome: "failed",
            outcomeCode: "RETRY_LIMIT",
            now: this.#now()
          });
          continue;
        }
        const retryAfterMs = boundedRetryDelay(
          result.retryAfterMs,
          MOBILE_PUSH_RETRY_BASE_MS * (2 ** Math.max(0, claimed.delivery.attempts - 1))
        );
        const completedAt = this.#now();
        this.#store.finishMobilePushDelivery({
          ...completion,
          outcome: "retry",
          outcomeCode: result.code,
          retryAt: completedAt + retryAfterMs,
          now: completedAt
        });
        continue;
      }
      this.#store.finishMobilePushDelivery({
        ...completion,
        outcome: result.outcome,
        outcomeCode: result.code,
        now: this.#now()
      });
    }
  }

  private completionPreview({ delivery, registration }: ClaimedMobilePushDelivery): { title: string; body: string } | undefined {
    if (delivery.kind !== "done" || delivery.groupId !== undefined || delivery.messageEventId === undefined) return undefined;
    try {
      if (!this.#store.mobilePushPreviewEnabled(registration)) return undefined;
      const session = this.#store.findSession(delivery.sessionId)?.descriptor;
      const attention = this.#store.findSessionAttention(delivery.sessionId);
      if (!session || session.hidden || session.archived || session.deletedAt !== undefined || session.automationOrigin
        || session.binding.generation !== delivery.subjectGeneration || attention?.kind !== "done" || !attention.unread
        || attention.subjectCursor !== delivery.subjectCursor || attention.subjectGeneration !== delivery.subjectGeneration
        || this.#store.listRuns({ sessionId: session.id, states: ["running", "waiting", "retrying", "dispatch_unknown"], limit: 1 }).length > 0
        || new TaskShareStore(this.#store).list().some(share => share.sessionId === session.id && share.status === "active")) return undefined;
      const event = this.#store.findEvent(delivery.messageEventId);
      if (!event || event.sessionId !== session.id || event.generation !== delivery.subjectGeneration
        || event.globalCursor > delivery.subjectCursor || event.runId === undefined || event.attemptId === undefined) return undefined;
      const run = this.#store.findRun(event.runId)?.descriptor;
      const payload = event.payload;
      if (run?.sessionId !== session.id || run.source !== "user" || run.parentRunId !== undefined
        || run.state !== "completed" || run.activeAttemptId !== event.attemptId
        || payload.type !== "message_complete" || payload.role !== "assistant" || payload.automationOrigin
        || payload.partnerPrivateOrigin || payload.collaborationReportOrigin || payload.taskMessageOrigin
        || isInternalContinuation(payload)) return undefined;
      const title = compactPreviewText(this.#redactText(session.title), 72);
      const body = compactPreviewText(this.#redactText(payload.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join(" ")), 160);
      return title && body ? { title, body } : undefined;
    } catch {
      // A notification with an unavailable or unverified preview can still deliver its status.
      return undefined;
    }
  }

  private armNext(): void {
    if (this.#closed || this.#configuredProviders.length === 0 || this.#running) return;
    const next = this.#store.nextMobilePushDeliveryAt(this.#configuredProviders);
    if (next === undefined) return;
    const delay = Math.min(Math.max(0, next - this.#now()), MOBILE_PUSH_TIMER_MAXIMUM_MS);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.wake();
    }, delay);
    this.#timer.unref?.();
  }
}

export function mobilePushUnconfiguredReason(provider: MobilePushProvider): string {
  if (provider === "android_direct") return "ANDROID_DIRECT_UNAVAILABLE";
  return provider === "fcm" ? "FCM_NOT_CONFIGURED" : "APNS_NOT_CONFIGURED";
}

const attentionTitles = {
  en: { done: "Task finished", awaiting: "Task needs your reply", error: "Task needs attention" },
  "zh-CN": { done: "任务已完成", awaiting: "任务需要你的回复", error: "任务需要处理" },
  "zh-TW": { done: "任務已完成", awaiting: "任務需要你的回覆", error: "任務需要處理" },
  ja: { done: "タスクが完了しました", awaiting: "タスクに返信が必要です", error: "タスクの確認が必要です" },
  ko: { done: "작업이 완료되었습니다", awaiting: "작업에 답변이 필요합니다", error: "작업을 확인해야 합니다" }
} satisfies Readonly<Record<MobilePushLocale, Readonly<Record<Exclude<MobilePushDeliveryInput["kind"], "group-message">, string>>>>;

export function mobilePushAttentionTitle(input: Pick<MobilePushDeliveryInput, "locale" | "kind">): string {
  if (input.kind === "group-message") return input.locale === "zh-CN" ? "新群消息" : "New group message";
  return attentionTitles[input.locale][input.kind];
}

export class MobilePushUnavailableError extends Error {
  constructor(readonly reasonCode: string) {
    super("Mobile push is unavailable on this node.");
    this.name = "MobilePushUnavailableError";
  }
}

export class MobilePushTicketError extends Error {
  constructor() {
    super("The mobile push revocation ticket is invalid.");
    this.name = "MobilePushTicketError";
  }
}

export class MobilePushInputError extends Error {
  constructor() {
    super("The mobile push registration input is invalid.");
    this.name = "MobilePushInputError";
  }
}

function normalizedDeviceToken(value: string): string {
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > MOBILE_PUSH_TOKEN_MAXIMUM_CHARACTERS ||
    /[\p{Cc}\u2028\u2029]/u.test(normalized)
  ) {
    throw new MobilePushInputError();
  }
  return normalized;
}

function compactPreviewText(value: string, maximum: number): string {
  const plain = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (plain.length <= maximum) return plain;
  let preview = "";
  for (const character of plain) {
    if (preview.length + character.length >= maximum) return preview.trimEnd() + "…";
    preview += character;
  }
  return preview;
}

function normalizedRevocationSecret(value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9_-]{43}$/u.test(normalized)) throw new MobilePushTicketError();
  return normalized;
}

function privateDigest(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function mobilePushCredentialReference(
  serverId: string,
  registrationId: string,
  field: "token" | "revocation"
): string {
  return `mobile-push:${serverId}:${registrationId}:${field}`;
}

function boundedIdentity(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 256 || /[\p{Cc}\u2028\u2029]/u.test(normalized)) {
    throw new Error(`${label} is invalid.`);
  }
  return normalized;
}

function matchesGroupTarget(room: PartnerNetworkRoom, target: NetworkPushTarget) {
  return room.id === target.roomId && room.joinId === target.joinId && room.hostServerId === target.hostServerId
    && room.selfId === target.memberId && room.notifications?.revision === target.preferenceRevision && currentNetworkAlert(room, target);
}

function networkPushIntent(serverId: string, target: NetworkPushTarget): string {
  const group = networkGroupRoute({ id: target.roomId, joinId: target.joinId });
  const thread = target.threadRootId ? "&thread=" + encodeURIComponent(target.threadRootId) : "";
  return `joko://partner-group/${encodeURIComponent(group)}?server=${encodeURIComponent(serverId)}&message=${encodeURIComponent(target.messageId)}&sequence=${target.sequence}${thread}`;
}

function mobilePushIntent(serverId: string, sessionId: string, messageId?: string, messageEventId?: string): string {
  const task = boundedIdentity(sessionId, "Mobile push task ID");
  const message = messageId === undefined ? undefined : boundedIdentity(messageId, "Mobile push message ID");
  const event = messageEventId === undefined
    ? undefined
    : boundedIdentity(messageEventId, "Mobile push message Event ID");
  if (event !== undefined && message === undefined) throw new Error("Mobile push message identity is incomplete.");
  const source = `server=${encodeURIComponent(serverId)}`;
  const query = message === undefined ? source :
    `message=${encodeURIComponent(message)}${event === undefined ? "" : `&event=${encodeURIComponent(event)}`}&${source}`;
  return `joko://task/${encodeURIComponent(task)}?${query}`;
}

function boundedRetryDelay(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 1_000 || value > 60 * 60 * 1_000) {
    return Math.min(Math.max(fallback, 1_000), 60 * 60 * 1_000);
  }
  return value;
}

function abortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
