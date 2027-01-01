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
  readonly thread?: string;
  readonly messageId?: string;
  readonly assistant?: { revision: number; replyInThread: boolean; topic: boolean };
}

function contents(message: contract.PartnerNetworkMessage | contract.SendPartnerNetworkRequest) {
  return networkHash([message.text, message.quoteId, message.threadRootId, contract.partnerNetworkTopicTitle(message.topicTitle),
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

  async submit<T>(request: contract.SendPartnerNetworkRequest | contract.ManagePartnerNetworkRequest,
    run: () => Promise<T>, accepted?: (result: T) => contract.PartnerNetworkMessage | undefined): Promise<T> {
    const key = networkInputReceipt(this.row.roomId, this.row.memberId, request.operationId);
    const previous = this.original(key);
    const input: OriginalInput = "text" in request
      ? { requestHash: networkHash(toJsonString(contract.SendPartnerNetworkRequestSchema, request)), content: contents(request),
        ...(request.assistantRevision && request.assistantReplyInThread !== undefined ? { assistant: {
          revision: request.assistantRevision, replyInThread: request.assistantReplyInThread, topic: request.topicPost === true } } : {}) }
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
      if (!previous && contract.partnerMutationWasRejected(error) && !this.original(key)?.messageId) {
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
    } else if (message) {
      this.bind(key, message);
      this.store.setSetting("service", this.scope, "message:" + networkHash(message.id), key);
    }
    return result;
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
      || input.content && contents(source) !== input.content) deny();
    if (input.thread !== undefined) {
      if (networkReplyThread(source) !== input.thread) deny();
    } else if (source.authorId !== this.row.memberId) deny();
    if (!input.messageId) this.save(key, { ...input, messageId: source.id, content: contents(source) });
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
