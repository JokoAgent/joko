import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";

import * as Lark from "@larksuiteoapi/node-sdk";

import {
  MessagingTransportError,
  omittedImageNotice,
  type MessagingAddress,
  type MessagingDownloadedAttachment,
  type MessagingReplyContext
} from "../types.js";
import { feishuContentProtected, parseFeishuContent } from "./content.js";
import { taskCardElements, type FeishuTaskControls } from "./task-card.js";
import { FEISHU_DIRECT_ROOT_PREFIX, feishuDirectRoot, feishuPathSegment, requiredFeishuIdentifier } from "./codec.js";
import type { FeishuHistoryMessage, FeishuService } from "./model.js";
import { buildFeishuMarkdownCard, FEISHU_CARD_REQUEST_MAXIMUM_BYTES } from './cards.js';

export const FEISHU_MAXIMUM_FILE_BYTES = 30 * 1024 * 1024;
export const FEISHU_MAXIMUM_IMAGE_BYTES = 10 * 1024 * 1024;
const quietSdkLog = () => undefined;
const quietSdkLogger: Lark.Logger = { error: quietSdkLog, warn: quietSdkLog, info: quietSdkLog, debug: quietSdkLog, trace: quietSdkLog };

export interface FeishuApiOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly service: FeishuService;
  readonly client?: Lark.Client;
}

export interface FeishuProbeResult {
  readonly appId: string;
  readonly botOpenId: string;
  readonly displayName: string;
}

export interface FeishuTopicVideo {
  readonly replyContext: MessagingReplyContext;
  readonly providerKey: string;
  readonly fileName: string;
  readonly byteLength: number | null;
}

export interface FeishuOutboundAttachment {
  readonly kind: "image" | "file";
  readonly bytes: Uint8Array;
  readonly fileName: string;
  readonly mimeType: string;
}

export interface FeishuTaskCardChange {
  readonly controls?: { readonly cardId: string; readonly value: FeishuTaskControls; readonly used: readonly string[] };
  readonly operationId: string;
  readonly revision: number;
  readonly entityId?: string;
  readonly op: "create" | "update" | "stream" | "close";
  readonly title?: string;
  readonly text: string;
  readonly streaming: boolean;
}

export interface FeishuApiPort {
  resolveChatName?(chatId: string, signal?: AbortSignal): Promise<string | undefined>;
  listChatDirectory?(signal?: AbortSignal): Promise<readonly { id: string; name?: string; avatarUrl?: string }[]>;
  applyTaskCard?(address: MessagingAddress, change: FeishuTaskCardChange, signal: AbortSignal,
    assertCurrent: () => void): Promise<{ readonly entityId: string; readonly messageId?: string; readonly chatId?: string }>;
  probe(signal?: AbortSignal): Promise<FeishuProbeResult>;
  downloadAttachment(input: {
    readonly messageId: string;
    readonly providerKey: string;
    readonly kind: "image" | "file";
    readonly maximumBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<MessagingDownloadedAttachment>;
  resolveReplyContext(messageId: string, expectedChatId: string, signal?: AbortSignal): Promise<MessagingReplyContext | null>;
  resolveTopicVideo?(messageId: string, chatId: string, threadId: string, signal?: AbortSignal): Promise<FeishuTopicVideo | null>;
  listHistory(address: MessagingAddress, limit: number, signal?: AbortSignal): Promise<readonly FeishuHistoryMessage[]>;
  sendText(address: MessagingAddress, text: string, replyToMessageId?: string, signal?: AbortSignal, assertCurrent?: () => void): Promise<string>;
  sendAttachment(address: MessagingAddress, attachment: FeishuOutboundAttachment, replyToMessageId?: string, signal?: AbortSignal): Promise<string>;
  sendCard(address: MessagingAddress, card: unknown, signal?: AbortSignal, replyToMessageId?: string): Promise<string>;
  sendRichReply(address: MessagingAddress, text: string, images: readonly FeishuOutboundAttachment[], replyToMessageId?: string, signal?: AbortSignal,
    fallbackProgressMessageId?: string, preparation?: { readonly omittedImages?: number; readonly assertCurrent?: () => void }): Promise<string>;
  recallMessage(messageId: string, signal?: AbortSignal): Promise<void>;
  patchCard(messageId: string, card: unknown, signal?: AbortSignal): Promise<void>;
  addReaction(messageId: string, emojiType: string, signal?: AbortSignal): Promise<void>;
}

const membershipScopes = ["im:chat:readonly", "im:chat.group_info:readonly", "im:chat.members:read", "im:chat"] as const;

/** A confirmed permission denial, with no arbitrary strings from the provider. */
export class FeishuTaskPermissionError extends MessagingTransportError {
  readonly guidance: string;

  constructor(readonly permission: "card" | "group", service: FeishuService, appId: string, scopes: readonly unknown[]) {
    super("provider_rejected", "Feishu application permission missing.", { retryable: false, effect: "none" });
    const scope = permission === "card" ? "cardkit:card:write" : membershipScopes.find(item => scopes.includes(item));
    const origin = service === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
    const url = /^cli_[0-9a-f]{16}$/iu.test(appId) && scope
      ? `${origin}/app/${appId}/auth?q=${encodeURIComponent(scope)}&op_from=openapi&token_type=tenant` : undefined;
    const permissionName = scope ?? "group membership lookup";
    const zh = scope ?? "群成员查询";
    const link = url ? ` [App permissions / 应用权限](${url})` : "";
    this.guidance = `Ask the app owner to enable ${permissionName} and publish a new version if prompted. 请应用管理员开通${zh}权限，按提示发布新版本。${link}`;
  }
}

export class FeishuApi implements FeishuApiPort {
  readonly #appId: string;
  readonly #service: FeishuService;
  readonly #client: Lark.Client;

  constructor(options: FeishuApiOptions) {
    this.#service = options.service;
    this.#appId = requiredFeishuIdentifier(options.appId, "app", 256);
    this.#client = options.client ?? new Lark.Client({
      appId: this.#appId,
      appSecret: requiredSecret(options.appSecret),
      domain: options.service === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu,
      // SDK diagnostics can include raw HTTP request bodies. The adapter reports sanitized failures.
      logger: quietSdkLogger,
      loggerLevel: Lark.LoggerLevel.fatal
    });
  }

  async probe(signal?: AbortSignal): Promise<FeishuProbeResult> {
    return this.#read(async () => {
      signal?.throwIfAborted();
      const response = await this.#client.request<unknown>({ method: "GET", url: "/open-apis/bot/v3/info" });
      signal?.throwIfAborted();
      const record = requiredRecord(response, "bot identity response");
      assertBusinessSuccess(record, "bot identity");
      const bot = requiredRecord(record["bot"], "bot identity");
      const botOpenId = requiredFeishuIdentifier(stringValue(bot["open_id"]), "bot open ID");
      const displayName = boundedDisplayName(stringValue(bot["app_name"]) || stringValue(bot["name"]) || "Bot");
      return { appId: this.#appId, botOpenId, displayName };
    });
  }

  async downloadAttachment(input: {
    readonly messageId: string;
    readonly providerKey: string;
    readonly kind: "image" | "file";
    readonly maximumBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<MessagingDownloadedAttachment> {
    return this.#read(async () => {
      input.signal?.throwIfAborted();
      const response = await this.#client.im.v1.messageResource.get({
        path: {
          message_id: feishuPathSegment(input.messageId, "message"),
          file_key: feishuPathSegment(input.providerKey, "resource")
        },
        params: { type: input.kind }
      });
      const bytes = await readBounded(response.getReadableStream(), input.maximumBytes, input.signal);
      return {
        bytes,
        fileName: input.providerKey,
        mimeType: mimeFromHeaders(response.headers)
      };
    });
  }

  async resolveReplyContext(
    messageId: string,
    expectedChatId: string,
    signal?: AbortSignal
  ): Promise<MessagingReplyContext | null> {
    return this.#read(async () => {
      signal?.throwIfAborted();
      const response = await this.#client.im.v1.message.get({
        path: { message_id: feishuPathSegment(messageId, "message") },
        params: { user_id_type: "open_id", with_sender_name: true }
      });
      assertBusinessSuccess(response, "message lookup");
      const item = response.data?.items?.find(row => row.message_id === messageId);
      if (!item || item.deleted || item.chat_id !== expectedChatId || !item.body || feishuContentProtected(item)) return null;
      const parsed = parseFeishuContent(item.msg_type ?? "", item.body.content);
      if (parsed.text === "" && parsed.attachments.length === 0) return null;
      return {
        providerMessageId: requiredFeishuIdentifier(item.message_id ?? messageId, "message"),
        author: boundedDisplayName(item.sender?.sender_name ?? item.sender?.id ?? "Unknown"),
        text: parsed.text,
        isBot: item.sender?.sender_type === "app",
        attachmentCount: parsed.attachments.length
      };
    });
  }

  async resolveTopicVideo(messageId: string, chatId: string, threadId: string, signal?: AbortSignal): Promise<FeishuTopicVideo | null> {
    if (!/^om_[a-zA-Z0-9_-]{1,509}$/u.test(messageId) || !/^omt_[a-zA-Z0-9_-]{1,508}$/u.test(threadId)) return null;
    return this.#read(async () => {
      signal?.throwIfAborted();
      const response = await this.#client.im.v1.message.get({
        path: { message_id: feishuPathSegment(messageId, "message") },
        params: { user_id_type: "open_id", with_sender_name: true }
      });
      signal?.throwIfAborted();
      assertBusinessSuccess(response, "topic video lookup");
      const item = response.data?.items?.find(row => row.message_id === messageId);
      if (!item || item.deleted || feishuContentProtected(item) || item.chat_id !== chatId || item.thread_id !== threadId
        || !item.body || (item.msg_type !== "media" && item.msg_type !== "file")) return null;
      const part = parseFeishuContent("file", item.body.content).attachments[0];
      if (!part || item.msg_type === "file" && !/\.(?:mp4|mov|m4v|webm|mkv|avi|mpeg|mpg|3gp)$/iu.test(part.fileName)) return null;
      const fileName = part.fileName === part.providerKey ? "video.mp4" : part.fileName.replace(/[\p{Cc}\p{Cf}\\/]/gu, "_").slice(0, 160);
      return { fileName, providerKey: part.providerKey, byteLength: part.byteLength, replyContext: {
        providerMessageId: messageId, author: boundedDisplayName(item.sender?.sender_name ?? item.sender?.id ?? "Unknown"),
        text: `Video: ${fileName}`, isBot: item.sender?.sender_type === "app", attachmentCount: 1
      } };
    });
  }

  async resolveChatName(chatId: string, signal?: AbortSignal) {
    return this.#read(async () => {
      signal?.throwIfAborted();
      const result = await this.#checkPermission("group", this.#client.im.v1.chat.get({
        path: { chat_id: feishuPathSegment(chatId, "chat") }
      }));
      signal?.throwIfAborted();
      assertBusinessSuccess(result, "chat name");
      return result.data?.name?.trim() || undefined;
    });
  }

  async listChatDirectory(signal?: AbortSignal) {
    return this.#read(async () => {
      const groups = new Map<string, { id: string; name?: string; avatarUrl?: string }>();
      const tokens = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < 10; page++) {
        signal?.throwIfAborted();
        const result = await this.#checkPermission("group", this.#client.im.v1.chat.list({
          params: { page_size: 100, ...(token ? { page_token: token } : {}) }
        }));
        signal?.throwIfAborted();
        assertBusinessSuccess(result, "chat list");
        for (const item of (result.data?.items ?? []).slice(0, 100)) {
          const id = item.chat_id;
          if (!id || !/^oc_[A-Za-z0-9_-]{1,253}$/u.test(id) || groups.has(id)) continue;
          groups.set(id, { id, name: item.name, avatarUrl: item.avatar });
        }
        token = result.data?.page_token;
        if (!result.data?.has_more || !token || tokens.has(token)) break;
        tokens.add(token);
      }
      return [...groups.values()];
    });
  }

  async listHistory(
    address: MessagingAddress,
    limit: number,
    signal?: AbortSignal
  ): Promise<readonly FeishuHistoryMessage[]> {
    return this.#read(async () => {
      const maximum = Math.min(Math.max(limit, 1), 250);
      const items: FeishuHistoryMessage[] = [];
      let pageToken: string | undefined;
      while (items.length < maximum) {
        signal?.throwIfAborted();
        const response = await this.#client.im.v1.message.list({
          params: {
            container_id_type: address.providerThreadId === null ? "chat" : "thread",
            container_id: address.providerThreadId ?? address.providerConversationId,
            sort_type: "ByCreateTimeDesc",
            page_size: Math.min(50, maximum - items.length),
            with_sender_name: true,
            ...(pageToken === undefined ? {} : { page_token: pageToken })
          }
        });
        assertBusinessSuccess(response, "message history");
        for (const item of response.data?.items ?? []) {
          if (item.deleted === true || feishuContentProtected(item) || item.message_id === undefined || item.chat_id !== address.providerConversationId
            || item.body === undefined || item.sender?.id === undefined) continue;
          const threadId = item.thread_id?.trim() || null;
          if (address.providerThreadId === null ? threadId !== null : threadId !== address.providerThreadId) continue;
          items.push({
            messageId: requiredFeishuIdentifier(item.message_id, "message"),
            chatId: address.providerConversationId,
            threadId,
            senderOpenId: requiredFeishuIdentifier(item.sender.id, "sender"),
            senderName: boundedDisplayName(item.sender.sender_name ?? item.sender.id),
            senderIsBot: item.sender.sender_type === "app",
            messageType: item.msg_type ?? "",
            content: item.body.content,
            occurredAt: providerTime(item.create_time)
          });
          if (items.length >= maximum) break;
        }
        pageToken = response.data?.has_more === true && response.data.page_token ? response.data.page_token : undefined;
        if (pageToken === undefined) break;
      }
      return items;
    });
  }

  async sendText(
    address: MessagingAddress,
    text: string,
    replyToMessageId?: string,
    signal?: AbortSignal,
    assertCurrent?: () => void
  ): Promise<string> {
    return this.#sendMessage(address, "text", JSON.stringify({ text }), replyToMessageId, signal, assertCurrent);
  }

  async sendAttachment(
    address: MessagingAddress,
    attachment: FeishuOutboundAttachment,
    replyToMessageId?: string,
    signal?: AbortSignal
  ): Promise<string> {
    return this.#read(async () => {
      signal?.throwIfAborted();
      if (attachment.bytes.byteLength < 1) throw invalidInput("Feishu attachment is empty.");
      let messageType: "image" | "file";
      let content: string;
      if (attachment.kind === "image") {
        if (attachment.bytes.byteLength > FEISHU_MAXIMUM_IMAGE_BYTES) throw payloadTooLarge("Feishu image exceeds 10 MiB.");
        const uploaded = await this.#client.im.v1.image.create({
          data: { image_type: "message", image: Buffer.from(attachment.bytes) }
        });
        const key = uploaded?.image_key;
        if (key === undefined || key === "") throw providerRejected("Feishu image upload returned no resource identity.");
        messageType = "image";
        content = JSON.stringify({ image_key: key });
      } else {
        if (attachment.bytes.byteLength > FEISHU_MAXIMUM_FILE_BYTES) throw payloadTooLarge("Feishu file exceeds 30 MiB.");
        const uploaded = await this.#client.im.v1.file.create({
          data: {
            file_type: feishuFileType(attachment.fileName),
            file_name: requiredFileName(attachment.fileName),
            file: Buffer.from(attachment.bytes)
          }
        });
        const key = uploaded?.file_key;
        if (key === undefined || key === "") throw providerRejected("Feishu file upload returned no resource identity.");
        messageType = "file";
        content = JSON.stringify({ file_key: key });
      }
      return this.#sendMessage(address, messageType, content, replyToMessageId, signal);
    });
  }

  async sendCard(address: MessagingAddress, card: unknown, signal?: AbortSignal, replyToMessageId?: string): Promise<string> {
    return this.#sendMessage(address, "interactive", JSON.stringify(card), replyToMessageId, signal);
  }

  async sendRichReply(address: MessagingAddress, text: string, images: readonly FeishuOutboundAttachment[], replyToMessageId?: string, signal?: AbortSignal,
    fallbackProgressMessageId?: string, preparation?: { readonly omittedImages?: number; readonly assertCurrent?: () => void }): Promise<string> {
    return this.#read(async () => {
      const prepared: Array<{ key: string; alt: string }> = [];
      let omitted = preparation?.omittedImages ?? 0;
      const current = () => { signal?.throwIfAborted(); preparation?.assertCurrent?.(); };
      for (const image of images) {
        current();
        try {
          if (image.kind !== 'image' || image.bytes.byteLength < 1 || image.bytes.byteLength > FEISHU_MAXIMUM_IMAGE_BYTES) throw payloadTooLarge('Feishu reply image exceeds its limit.');
          const result = await this.#client.im.v1.image.create({ data: { image_type: 'message', image: Buffer.from(image.bytes) } });
          assertBusinessSuccess(result, 'image upload');
          if (!result?.image_key) throw providerRejected('Feishu image upload returned no resource identity.');
          prepared.push({ key: result.image_key, alt: image.fileName });
        } catch (error) {
          current();
          const failure = mapProviderError(error, false);
          if (failure.options.retryable || failure.options.effect !== "none"
            || !["payload_too_large", "malformed_response", "provider_rejected", "invalid_input"].includes(failure.code)) throw failure;
          omitted++;
        }
      }
      current();
      if (!text.trim() && !prepared.length) throw providerRejected('No Feishu reply images were available.');
      const card = buildFeishuMarkdownCard(omitted ? [text, omittedImageNotice(omitted)].filter(Boolean).join("\n\n") : text, prepared);
      try { return await this.#sendMessage(address, 'interactive', JSON.stringify(card), replyToMessageId, signal, undefined, current); }
      catch (error) {
        // Updating the known progress lease is idempotent and does not replay
        // the uncertain new-message effect or select a different recipient.
        if (fallbackProgressMessageId && !signal?.aborted) {
          try { current(); await this.patchCard(fallbackProgressMessageId, card, signal); }
          catch { /* Preserve the original send outcome. */ }
        }
        throw error;
      }
    });
  }

  async recallMessage(messageId: string, signal?: AbortSignal): Promise<void> {
    await this.#effect(async () => {
      const result = await this.#client.im.v1.message.delete({ path: { message_id: feishuPathSegment(messageId, 'message') } });
      assertBusinessSuccess(result, 'progress recall');
    }, signal);
  }

  async patchCard(messageId: string, card: unknown, signal?: AbortSignal): Promise<void> {
    await this.#effect(async () => {
      const response = await this.#client.im.v1.message.patch({
        path: { message_id: feishuPathSegment(messageId, "message") },
        data: { content: JSON.stringify(card) }
      });
      assertBusinessSuccess(response, "card update");
    }, signal);
  }

  async addReaction(messageId: string, emojiType: string, signal?: AbortSignal): Promise<void> {
    await this.#effect(async () => {
      const response = await this.#client.im.v1.messageReaction.create({
        path: { message_id: feishuPathSegment(messageId, "message") },
        data: { reaction_type: { emoji_type: requiredFeishuIdentifier(emojiType, "reaction", 64) } }
      });
      assertBusinessSuccess(response, "reaction");
    }, signal);
  }

  async #checkPermission<T>(permission: "group" | "card", request: Promise<T>): Promise<T> {
    const check = (body: unknown) => {
      if (!isRecord(body) || body["code"] !== 99991672) return;
      const violations = recordValue(body["error"])?.["permission_violations"];
      const scopes = Array.isArray(violations) ? violations.slice(0, 64).map(item => recordValue(item)?.["subject"]) : [];
      throw new FeishuTaskPermissionError(permission, this.#service, this.#appId, scopes);
    };
    const result = await request.catch((error: unknown) => {
      check(recordValue(recordValue(error)?.["response"])?.["data"]);
      throw error;
    });
    check(result);
    return result;
  }

  async #verifyMembership(address: MessagingAddress, signal: AbortSignal | undefined, assertCurrent: () => void) {
    assertCurrent();
    if (signal?.aborted) throw cancelledFeishu(false);
    if (address.conversationKind !== "group") return;
    await this.#read(async () => {
      const membership = await this.#checkPermission("group", this.#client.im.v1.chatMembers.isInChat({
        path: { chat_id: feishuPathSegment(address.providerConversationId, "chat") }
      }));
      assertBusinessSuccess(membership, "group membership");
      if (membership.data?.is_in_chat !== true) throw providerRejected("Feishu could not verify membership in the selected group.");
    });
    assertCurrent();
    if (signal?.aborted) throw cancelledFeishu(false);
  }

  async applyTaskCard(address: MessagingAddress, change: FeishuTaskCardChange, signal: AbortSignal, assertCurrent: () => void) {
    const root = "/open-apis/cardkit/v1/cards";
    const { operationId: uuid, op, revision, text } = change;
    if (!/^[a-f0-9]{32}$/.test(uuid) || !Number.isSafeInteger(revision) || revision < 1 || revision > 10_000 ||
      (op === "create") !== (change.entityId === undefined) || (op === "create") !== (revision === 1)) {
      throw providerRejected("Invalid task card operation.");
    }
    const write = async (method: "POST" | "PUT" | "PATCH", url: string, data: Record<string, unknown>) => {
      if (Buffer.byteLength(JSON.stringify(data)) > FEISHU_CARD_REQUEST_MAXIMUM_BYTES) throw providerRejected("Task card is too large.");
      assertCurrent();
      return this.#effect(async () => {
        const response = await this.#checkPermission("card", this.#client.request<unknown>({ method, url, data }));
        if (!isRecord(response) || typeof response["code"] !== "number") throw unconfirmedDelivery("Missing task card receipt.");
        assertBusinessSuccess(response, "task card");
        return response["data"];
      }, signal);
    };
    const card = { type: "card_json", data: JSON.stringify({
      schema: "2.0", config: { update_multi: true, streaming_mode: change.streaming },
      ...(change.title ? { header: { title: { tag: "plain_text", content: change.title } } } : {}),
      body: { elements: [
        ...(text || change.streaming || !change.controls ? [{ tag: "markdown", element_id: "progress", content: text }] : []),
        ...(change.controls ? taskCardElements(change.controls.value, change.controls.cardId, revision, change.controls.used) : [])
      ] }
    }) };
    await this.#verifyMembership(address, signal, assertCurrent);
    if (op === "create") {
      const entity = await write("POST", root, card);
      if (!isRecord(entity) || typeof entity["card_id"] !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(entity["card_id"])) {
        throw unconfirmedDelivery("Missing task card identity.");
      }
      const entityId = entity["card_id"];
      let chatId: string | undefined;
      const messageId = await this.#sendMessage(address, "interactive", JSON.stringify({ type: "card", data: { card_id: entityId } }),
        undefined, signal, assertCurrent, undefined, uuid, id => { chatId = id; });
      if (address.conversationKind === "direct" && !chatId) {
        try {
          assertCurrent();
          const response = await this.#client.im.v1.message.get({ path: { message_id: feishuPathSegment(messageId, "message") } });
          assertBusinessSuccess(response, "task card lookup");
          const sent = response.data?.items?.[0];
          if (sent?.message_id === messageId && !sent.deleted) chatId = sent.chat_id;
        } catch { /* The send has already happened. Never resubmit it. */ }
        if (!chatId) throw unconfirmedDelivery("Missing the private task card conversation receipt.");
      }
      return { entityId, messageId, ...(address.conversationKind === "direct" && chatId ? { chatId } : {}) };
    }
    const entityId = change.entityId!;
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(entityId)) throw providerRejected("Invalid task card identity.");
    const url = `${root}/${entityId}`, sequence = 2 * revision;
    if (op === "update") await write("PUT", url, { card, sequence, uuid });
    else {
      await write("PUT", `${url}/elements/progress/content`, { content: text, sequence, uuid });
      if (op === "close") {
        try {
          await write("PATCH", `${url}/settings`, { sequence: sequence + 1, uuid: createHash("sha256").update(uuid + "/end").digest("hex").slice(0, 32),
            settings: JSON.stringify({ config: { streaming_mode: false } }) });
        } catch { throw unconfirmedDelivery("The final task card text was accepted but closing the stream could not be confirmed."); }
      }
    }
    return { entityId };
  }

  async #sendMessage(
    address: MessagingAddress,
    messageType: string,
    content: string,
    replyToMessageId: string | undefined,
    signal: AbortSignal | undefined,
    assertCurrent?: () => void,
    assertReplyCurrent?: () => void,
    uuid?: string,
    observeChat?: (chatId: string) => void
  ): Promise<string> {
    if (signal?.aborted) throw cancelledFeishu(false);
    const root = feishuDirectRoot(address.providerThreadId);
    if (address.providerThreadId?.startsWith(FEISHU_DIRECT_ROOT_PREFIX) && (!root || address.conversationKind !== "direct")) {
      throw providerRejected("Invalid Feishu private topic.");
    }
    if (assertCurrent && address.conversationKind === "group") await this.#verifyMembership(address, signal, assertCurrent);
    const replyTarget = root?.messageId ?? replyToMessageId ?? (address.providerThreadId === null
      ? undefined
      : await this.#read(() => this.#resolveThreadAnchor(address, signal, assertCurrent !== undefined)));
    assertCurrent?.();
    assertReplyCurrent?.();
    return this.#effect(async () => {
      const response = replyTarget === undefined
        ? await this.#client.im.v1.message.create({
          params: { receive_id_type: address.conversationKind === "direct" ? "open_id" : "chat_id" },
          data: { receive_id: requiredFeishuIdentifier(address.providerConversationId, "conversation"), msg_type: messageType, content, ...(uuid ? { uuid } : {}) }
        })
        : await this.#client.im.v1.message.reply({
          path: { message_id: feishuPathSegment(replyTarget, "reply message") },
          data: { msg_type: messageType, content, reply_in_thread: address.providerThreadId !== null, ...(uuid ? { uuid } : {}) }
        });
      assertBusinessSuccess(response, "message delivery");
      const messageId = response.data?.message_id;
      if (typeof messageId !== "string" || !messageId.trim()) throw unconfirmedDelivery("Feishu delivery returned no message identity.");
      const returnedThreadId = response.data?.thread_id?.trim();
      if (!root && address.providerThreadId !== null && returnedThreadId && returnedThreadId !== address.providerThreadId) {
        throw unconfirmedDelivery("Feishu topic delivery landed in a different topic.");
      }
      const returnedChatId = response.data?.chat_id?.trim();
      if (returnedChatId) observeChat?.(returnedChatId);
      if (returnedChatId && (root ? returnedChatId !== root.chatId : address.conversationKind === "group" && returnedChatId !== address.providerConversationId)) {
        throw unconfirmedDelivery("Feishu delivery landed in a different conversation.");
      }
      return requiredFeishuIdentifier(messageId, "message");
    }, signal);
  }

  async #resolveThreadAnchor(address: MessagingAddress, signal?: AbortSignal, verifyChat = false): Promise<string> {
    signal?.throwIfAborted();
    const response = await this.#client.im.v1.message.list({
      params: {
        container_id_type: "thread",
        container_id: requiredFeishuIdentifier(address.providerThreadId ?? "", "thread"),
        sort_type: "ByCreateTimeDesc",
        page_size: 1
      }
    });
    assertBusinessSuccess(response, "thread lookup");
    const anchor = response.data?.items?.find((item) => item.deleted !== true);
    if (verifyChat && (anchor?.chat_id !== address.providerConversationId || anchor.thread_id !== address.providerThreadId)) {
      throw providerRejected("Feishu could not verify the conversation for this topic.");
    }
    const messageId = anchor?.message_id;
    if (messageId === undefined || messageId === "") throw providerRejected("Feishu topic has no reply anchor.");
    return requiredFeishuIdentifier(messageId, "thread message");
  }

  async #read<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw mapProviderError(error, false);
    }
  }

  async #effect<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw cancelledFeishu(false);
    try {
      return await action();
    } catch (error) {
      throw mapProviderError(error, true);
    }
  }
}

function assertBusinessSuccess(value: unknown, operation: string): void {
  if (!isRecord(value)) return;
  const code = value["code"];
  if (code === undefined || code === 0) return;
  const message = stringValue(value["msg"]);
  if (credentialFailure(code, message)) {
    throw new MessagingTransportError("invalid_credential", `Feishu ${operation} rejected the credential.`, {
      retryable: false,
      effect: "none"
    });
  }
  throw providerRejected(`Feishu ${operation} was rejected${message === "" ? "." : `: ${boundedProviderMessage(message)}`}`);
}

function mapProviderError(error: unknown, effectful: boolean): MessagingTransportError {
  if (error instanceof MessagingTransportError) return error;
  if (isAbortError(error)) return cancelledFeishu(effectful);
  const status = providerStatus(error);
  const message = providerMessage(error);
  if (status === 401 || status === 403 || credentialFailure(undefined, message)) {
    return new MessagingTransportError("invalid_credential", "Feishu rejected the application credential.", {
      retryable: false,
      effect: "none",
      ...(status === undefined ? {} : { providerStatus: status })
    });
  }
  if (conflictFailure(message)) {
    return new MessagingTransportError("conflict", "Another Feishu/Lark WebSocket client is using this application.", {
      retryable: false,
      effect: "none",
      ...(status === undefined ? {} : { providerStatus: status })
    });
  }
  if (status === 429) {
    return new MessagingTransportError("rate_limited", "Feishu rate limited the operation.", {
      retryable: true,
      effect: effectful ? "unknown" : "none",
      providerStatus: status
    });
  }
  const retryable = status === undefined || status >= 500;
  return new MessagingTransportError(
    retryable ? "provider_unavailable" : "provider_rejected",
    retryable ? "Feishu is temporarily unavailable." : "Feishu rejected the operation.",
    {
      retryable,
      effect: effectful ? "unknown" : "none",
      ...(status === undefined ? {} : { providerStatus: status })
    }
  );
}

function providerRejected(message: string): MessagingTransportError {
  return new MessagingTransportError("provider_rejected", message, { retryable: false, effect: "none" });
}

function unconfirmedDelivery(message: string): MessagingTransportError {
  return new MessagingTransportError("provider_rejected", message, { retryable: false, effect: "unknown" });
}

function cancelledFeishu(dispatched: boolean): MessagingTransportError {
  return new MessagingTransportError("cancelled", "Feishu operation was cancelled.", { retryable: false, effect: dispatched ? "unknown" : "none" });
}

function invalidInput(message: string): MessagingTransportError {
  return new MessagingTransportError("invalid_input", message, { retryable: false, effect: "none" });
}

function payloadTooLarge(message: string): MessagingTransportError {
  return new MessagingTransportError("payload_too_large", message, { retryable: false, effect: "none" });
}

async function readBounded(stream: Readable, maximumBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const maximum = Math.min(Math.max(maximumBytes, 1), FEISHU_MAXIMUM_FILE_BYTES);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of stream) {
    signal?.throwIfAborted();
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
    size += chunk.byteLength;
    if (size > maximum) {
      stream.destroy();
      throw payloadTooLarge("Feishu attachment exceeds the admitted size.");
    }
    chunks.push(chunk);
  }
  if (size === 0) throw providerRejected("Feishu attachment is empty.");
  return Buffer.concat(chunks);
}

function mimeFromHeaders(headers: unknown): string {
  if (!isRecord(headers)) return "application/octet-stream";
  const raw = headers["content-type"] ?? headers["Content-Type"];
  if (typeof raw !== "string") return "application/octet-stream";
  const mime = raw.split(";", 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mime) ? mime : "application/octet-stream";
}

function feishuFileType(fileName: string): "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream" {
  const extension = /\.([^.]+)$/u.exec(fileName.trim())?.[1]?.toLowerCase();
  if (extension === "opus") return "opus";
  if (extension === "mp4") return "mp4";
  if (extension === "pdf") return "pdf";
  if (["doc", "docx"].includes(extension ?? "")) return "doc";
  if (["xls", "xlsx", "csv"].includes(extension ?? "")) return "xls";
  if (["ppt", "pptx"].includes(extension ?? "")) return "ppt";
  return "stream";
}

function requiredFileName(value: string): string {
  const normalized = value.replace(/[\\/\u0000-\u001f\u007f]/gu, "_").trim().slice(0, 250);
  if (normalized === "") throw invalidInput("Feishu file name is invalid.");
  return normalized;
}

function requiredSecret(value: string): string {
  const normalized = value.trim();
  if (normalized.length < 1 || normalized.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw invalidInput("Feishu application secret is invalid.");
  }
  return normalized;
}

function providerTime(value: string | undefined): number {
  if (value === undefined || !/^[0-9]{1,16}$/u.test(value)) return Date.now();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return Date.now();
  return parsed < 10_000_000_000 ? parsed * 1_000 : parsed;
}

function providerStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const response = recordValue(error["response"]);
  const status = response?.["status"] ?? error["status"];
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

function providerMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error)) return stringValue(error["message"]);
  return "";
}

function credentialFailure(code: unknown, message: string): boolean {
  return [99991663, 99991664, 10012, 10013, 10014].includes(typeof code === "number" ? code : -1)
    || /(?:invalid|expired).{0,20}(?:app|credential|secret|token)|(?:app|secret|token).{0,20}(?:invalid|expired)/iu.test(message);
}

function conflictFailure(message: string): boolean {
  return /exceed[_\s-]*conn[_\s-]*limit|connection.{0,16}(?:limit|conflict)/iu.test(message);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "CanceledError" || /aborted|cancelled/iu.test(error.message));
}

function boundedProviderMessage(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 200);
}

function boundedDisplayName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 128) || "Unknown";
}

function requiredRecord(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw providerRejected(`Feishu ${label} is malformed.`);
  return value;
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
