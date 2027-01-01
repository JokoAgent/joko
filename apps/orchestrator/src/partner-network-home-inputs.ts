import { toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, networkHash, networkInputReceipt, networkReplyThread, type OperationalStore } from "@joko/store";

interface Membership {
  readonly id: string;
  readonly roomId: string;
  readonly serverId: string;
  readonly memberId: string;
}

interface OriginalInput {
  readonly requestHash: string;
  readonly content?: string;
  readonly fixed?: string;
  readonly body?: string;
  readonly rerun?: boolean;
  readonly revision?: number;
  readonly thread?: string;
  readonly messageId?: string;
  readonly assistant?: { revision: number; replyInThread: boolean; topic: boolean };
}

function contents(message: contract.PartnerNetworkMessage | contract.SendPartnerNetworkRequest) {
  return networkHash([message.text, message.quoteId, message.threadRootId, contract.partnerNetworkTopicTitle(message.topicTitle),
    message.attachments.map(item => [item.id, item.name, item.mediaType, item.sizeBytes.toString()])]);
}

function fixedParts(message: contract.PartnerNetworkMessage | contract.SendPartnerNetworkRequest) {
  const { quotes } = contract.parseGroupQuotes(message.text);
  return networkHash([quotes, message.quoteId, message.threadRootId, contract.partnerNetworkTopicTitle(message.topicTitle),
    message.attachments.map(item => [item.id, item.name, item.mediaType, item.sizeBytes.toString()])]);
}

function deny(): never { throw new ConnectError("The original Home request is unavailable or changed.", Code.PermissionDenied); }

// Owner tools and private memory require a matching local input even when the
// companion, lease, and claimed requester are all reported by the same peer.
export class HomeNetworkInputs {
  private readonly scope: string;
  constructor(private readonly store: OperationalStore, private readonly row: Membership) {
    this.scope = "partner-network-inputs.v1:" + networkHash([row.serverId, row.roomId, row.id, row.memberId]);
  }

  private original(key: string) { return this.store.findSetting<OriginalInput>("service", this.scope, key)?.value; }
  private save(key: string, value: OriginalInput) { this.store.setSetting("service", this.scope, key, value); }

  private editInput(request: contract.ManagePartnerNetworkRequest): OriginalInput {
    const target = request.messageTarget;
    if (!target?.edit || !target.messageId || !target.expectedRevision) deny();
    const key = this.store.findSetting<string>("service", this.scope, "message:" + networkHash(target.messageId))?.value;
    const source = key && this.original(key);
    if (!source || !source.fixed || source.messageId !== target.messageId) deny();
    return { requestHash: networkHash(toJsonString(contract.ManagePartnerNetworkRequestSchema, request)), messageId: target.messageId,
      fixed: source.fixed, revision: target.expectedRevision + 1, body: networkHash(target.edit.text.trim()), rerun: target.edit.rerunIfActive,
      ...(source.assistant && { assistant: source.assistant }) };
  }

  async submit<T>(request: contract.SendPartnerNetworkRequest | contract.ManagePartnerNetworkRequest,
    run: () => Promise<T>, accepted?: (result: T) => contract.PartnerNetworkMessage | undefined): Promise<T> {
    const key = networkInputReceipt(this.row.roomId, this.row.memberId, request.operationId);
    const previous = this.original(key);
    const input: OriginalInput = "text" in request
      ? { requestHash: networkHash(toJsonString(contract.SendPartnerNetworkRequestSchema, request)), content: contents(request), fixed: fixedParts(request), revision: 1,
        ...(request.assistantRevision && request.assistantReplyInThread !== undefined ? { assistant: {
          revision: request.assistantRevision, replyInThread: request.assistantReplyInThread, topic: request.topicPost === true } } : {}) }
      : request.action === "edit-message" ? this.editInput(request)
      : { requestHash: networkHash(toJsonString(contract.ManagePartnerNetworkRequestSchema, request)), thread: request.value };
    if (previous && previous.requestHash !== input.requestHash) {
      throw new ConnectError("This request already has a different group input.", Code.AlreadyExists);
    }
    // Record before dispatch so an accepted request with a lost ACK remains
    // verifiable after a restart. No message text, file bytes or secrets here.
    if (!previous) this.save(key, input);
    let result: T;
    try { result = await run(); }
    catch (error) {
      if (!previous && contract.partnerMutationWasRejected(error) && (input.body || !this.original(key)?.messageId)) {
        this.store.deleteSetting("service", this.scope, key);
      }
      throw error;
    }
    const message = accepted?.(result);
    if (message?.deleted) {
      // A deleted send may resolve an outstanding receipt but cannot authorize a new claim.
      if (!previous || !message.id || message.authorId !== this.row.memberId || previous.messageId && previous.messageId !== message.id
        || message.text || message.attachments.length || message.sharedReply || message.task || message.topicTitle) deny();
      this.withdraw(message.id);
    } else if (message && message.revision > 1) {
      // A replay of the original send may only acknowledge the current edited row.
      if (!previous || previous.messageId !== message.id || previous.fixed !== fixedParts(message) || message.authorId !== this.row.memberId) deny();
      this.observe(message);
    } else if (message) {
      this.bind(key, message);
    }
    return result;
  }

  observe(source: contract.PartnerNetworkMessage) {
    if (source.deleted) return this.withdraw(source.id);
    if (source.authorId === this.row.memberId || source.revision > 1) {
      this.advance(source.id, source.revision, contract.parseGroupQuotes(source.text).body);
    }
  }

  private latest(messageId: string) {
    return this.store.findSetting<{ revision: number; body: string }>("service", this.scope, "revision:" + networkHash(messageId))?.value;
  }
  advance(messageId: string, revision: number, body: string, acknowledgedEdit = false) {
    const current = this.latest(messageId);
    if (current && revision <= current.revision) return;
    const digest = networkHash(body);
    // A successful no-op leaves the current claim and its revision intact.
    if (acknowledgedEdit && current?.body === digest && revision === current.revision + 1) return;
    this.store.setSetting("service", this.scope, "revision:" + networkHash(messageId), { revision, body: digest });
  }

  withdraw(messageId: string) {
    const key = "withdrawn:" + networkHash(messageId);
    if (!this.store.findSetting("service", this.scope, key)) this.store.setSetting("service", this.scope, key, true);
  }

  private bind(key: string, source: contract.PartnerNetworkMessage) {
    const input = this.original(key);
    if (!input || !source.id || source.deleted || this.store.findSetting("service", this.scope, "withdrawn:" + networkHash(source.id))
      || source.kind && source.kind !== "message"
      || input.messageId && input.messageId !== source.id
      || input.revision !== undefined && source.revision !== input.revision
      || source.revision < (this.latest(source.id)?.revision ?? 1)
      || input.body && (!input.rerun || fixedParts(source) !== input.fixed || networkHash(contract.parseGroupQuotes(source.text).body) !== input.body)
      || input.content && contents(source) !== input.content) deny();
    if (input.thread !== undefined) {
      if (networkReplyThread(source) !== input.thread) deny();
    } else if (source.authorId !== this.row.memberId) deny();
    this.observe(source);
    if (!input.messageId) {
      this.save(key, { ...input, messageId: source.id, content: contents(source) });
      if (input.fixed) this.store.setSetting("service", this.scope, "message:" + networkHash(source.id), key);
    }
  }

  check(job: contract.PartnerNetworkExecution, snapshot: contract.PartnerNetworkSnapshot) {
    if (job.accessMode !== "owner") return;
    const source = snapshot.messages.filter(message => message.id === job.sourceMessageId);
    const key = job.homeRequestReceipt ?? this.store.findSetting<string>("service", this.scope, "message:" + networkHash(job.sourceMessageId))?.value;
    if (source.length !== 1 || !key || !/^[a-f0-9]{64}$/u.test(key)) deny();
    const input = this.original(key);
    if (input?.thread !== undefined && job.kind !== "reply") deny();
    if (job.actorId === NETWORK_ASSISTANT_ID && (!input?.assistant || job.homeRequestReceipt !== key
      || job.accessRevision !== BigInt(input.assistant.revision) || job.requesterId !== this.row.memberId
      || input.assistant.replyInThread !== source[0]!.replyInThread || input.assistant.topic !== source[0]!.topicRoot)) deny();
    this.bind(key, source[0]!);
  }
}
