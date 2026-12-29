import { Readable } from "node:stream";

import type * as Lark from "@larksuiteoapi/node-sdk";
import { describe, expect, it, vi } from "vitest";

import type { MessagingAddress } from "../types.js";
import { FeishuApi } from "./api.js";

const sdkOptions = vi.hoisted(() => vi.fn<(options: ConstructorParameters<typeof Lark.Client>[0]) => void>());
vi.mock("@larksuiteoapi/node-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@larksuiteoapi/node-sdk")>();
  return { ...sdk, Client: class extends sdk.Client {
    constructor(options: ConstructorParameters<typeof sdk.Client>[0]) {
      super(options);
      sdkOptions(options);
    }
  } };
});

const APP_SECRET = "private-feishu-app-secret";
const topicAddress: MessagingAddress = {
  channel: "feishu",
  connectionId: "connection-one",
  providerConversationId: "oc_group",
  providerThreadId: "omt_topic",
  conversationKind: "group"
};

describe("FeishuApi", () => {
  it.each(["feishu", "lark"] as const)("reads a %s channel name only for the original group and owner", async service => {
    const get = vi.fn().mockResolvedValue({ code: 0, data: { name: "Dock" } });
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service,
      client: { im: { v1: { chat: { get } } } } as unknown as Lark.Client });
    expect(await api.resolveChatName("oc_group")).toBe("Dock");
    expect(get).toHaveBeenCalledWith({ path: { chat_id: "oc_group" } });
    await expect(api.resolveChatName("oc_group", AbortSignal.abort())).rejects.toThrow();
    await expect(api.resolveChatName("oc_other/../../chat")).rejects.toThrow();
    expect(get).toHaveBeenCalledOnce();
    const owner = new AbortController();
    get.mockImplementationOnce(async () => { owner.abort(); return { code: 0, data: { name: "Late" } }; });
    await expect(api.resolveChatName("oc_group", owner.signal)).rejects.toThrow();
    get.mockResolvedValueOnce({ code: 99991672, msg: "denied" });
    await expect(api.resolveChatName("oc_group")).rejects.toMatchObject({ permission: "group" });
  });

  it.each(["feishu", "lark"] as const)("reads only the %s bot's paged chat directory and stops a repeated token", async service => {
    const list = vi.fn().mockResolvedValueOnce({ data: { items: [
      { chat_id: "oc_one", name: "One", avatar: "https://example.test/one" }, { chat_id: "ou_person" }
    ], has_more: true, page_token: "more" } }).mockResolvedValueOnce({ data: {
      items: [{ chat_id: "oc_one", name: "Other" }, { chat_id: "oc_two", name: "Two" }], has_more: true, page_token: "more"
    } });
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service,
      client: { im: { v1: { chat: { list } } } } as unknown as Lark.Client });
    expect(await api.listChatDirectory()).toEqual([{ id: "oc_one", name: "One", avatarUrl: "https://example.test/one" },
      { id: "oc_two", name: "Two" }]);
    expect(list.mock.calls).toEqual([[{ params: { page_size: 100 } }], [{ params: { page_size: 100, page_token: "more" } }]]);
    list.mockResolvedValueOnce({ code: 99991672, msg: "denied" });
    await expect(api.listChatDirectory()).rejects.toMatchObject({ permission: "group" });
    await expect(api.listChatDirectory(AbortSignal.abort())).rejects.toThrow();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it.each(["feishu", "lark"] as const)("limits %s topic videos to the exact readable parent, chat and thread", async service => {
    const get = vi.fn(), signal = new AbortController().signal;
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service,
      client: { im: { v1: { message: { get } } } } as unknown as Lark.Client });
    const item = { message_id: "om_video", chat_id: "oc_group", thread_id: "omt_topic", msg_type: "media",
      body: { content: JSON.stringify({ file_key: "file_clip", file_name: "sample.mp4", file_size: 42 }) } };
    const read = () => api.resolveTopicVideo("om_video", "oc_group", "omt_topic", signal);
    for (const change of [{ message_id: "om_other" }, { chat_id: "oc_elsewhere" }, { thread_id: "omt_another" },
      { deleted: true }, { protected_content: true }, { msg_type: "post" },
      { msg_type: "file", body: { content: JSON.stringify({ file_key: "file_clip", file_name: "readme.txt" }) } }]) {
      get.mockResolvedValueOnce({ code: 0, data: { items: [{ ...item, ...change }] } });
      expect(await read()).toBeNull();
    }
    for (const msg_type of ["media", "file"]) {
      get.mockResolvedValueOnce({ code: 0, data: { items: [{ ...item, message_id: "om_elsewhere" }, { ...item, msg_type }] } });
      expect(await read()).toMatchObject({ providerKey: "file_clip", fileName: "sample.mp4", byteLength: 42,
        replyContext: { providerMessageId: "om_video", attachmentCount: 1 } });
    }
    get.mockResolvedValueOnce({ code: 0, data: { items: [{ ...item, is_protected: true }] } });
    expect(await api.resolveReplyContext("om_video", "oc_group", signal)).toBeNull();
  });

  it.each(["feishu", "lark"] as const)("separates %s group and CardKit permissions without copying provider diagnostics", async service => {
    const refusal = { code: 99991672, msg: APP_SECRET, error: { permission_violations: [
      { subject: "im:chat" }, { subject: "im:chat:readonly" }, { subject: APP_SECRET }, { subject: "https://example.com" }
    ] } };
    const isInChat = vi.fn().mockResolvedValueOnce(refusal).mockResolvedValue({ code: 0, data: { is_in_chat: true } });
    const request = vi.fn().mockRejectedValueOnce({ response: { status: 403, data: { code: 99991672, msg: APP_SECRET } } })
      .mockResolvedValueOnce({ code: 300301, msg: "denied" });
    const api = new FeishuApi({ appId: "cli_1234567890abcdef", appSecret: APP_SECRET, service,
      client: { request, im: { v1: { chatMembers: { isInChat } } } } as unknown as Lark.Client });
    const start = () => api.applyTaskCard({ ...topicAddress, channel: service }, { op: "create", operationId: "a".repeat(32),
      revision: 1, text: "Working", streaming: false }, new AbortController().signal, () => undefined);
    const root = service === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
    const group = await start().catch((error: unknown) => error);
    expect(group).toMatchObject({ permission: "group", options: { effect: "none", retryable: false },
      guidance: expect.stringContaining(root + "/app/cli_1234567890abcdef/auth?q=im%3Achat%3Areadonly&") });
    expect(JSON.stringify(group)).not.toContain(APP_SECRET);
    expect(JSON.stringify(group)).not.toContain("example.com");
    expect(request).not.toHaveBeenCalled();
    await expect(start()).rejects.toMatchObject({ permission: "card", options: { effect: "none", retryable: false },
      guidance: expect.stringContaining(root + "/app/cli_1234567890abcdef/auth?q=cardkit%3Acard%3Awrite&") });
    await expect(start()).rejects.not.toHaveProperty("permission");
  });

  it("binds a direct Lark task card to the returned private chat and verifies a missing chat by the exact outgoing message", async () => {
    const request = vi.fn().mockResolvedValue({ code: 0, data: { card_id: "card_direct" } });
    const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_direct" } });
    const get = vi.fn().mockResolvedValueOnce({ code: 0, data: { items: [{ message_id: "om_direct", chat_id: "oc_private" }] } })
      .mockResolvedValueOnce({ code: 0, data: { items: [{ message_id: "om_other", chat_id: "oc_private" }] } });
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "lark",
      client: { request, im: { v1: { message: { create, get } } } } as unknown as Lark.Client });
    const start = (id: string) => api.applyTaskCard({ ...topicAddress, channel: "lark", providerThreadId: null,
      conversationKind: "direct", providerConversationId: "ou_owner" }, { op: "create", revision: 1, operationId: id.repeat(32),
      streaming: false, text: "", controls: { cardId: "a".repeat(48), used: [], value: { forms: [], links: [],
        actions: [{ name: "refresh", label: "Refresh", mode: "repeat" }] } } }, new AbortController().signal, () => {});
    await expect(start("a")).resolves.toEqual({ entityId: "card_direct", messageId: "om_direct", chatId: "oc_private" });
    expect(request.mock.calls[0]![0].data.data).toContain("joko:task");
    expect(create).toHaveBeenCalledWith({ params: { receive_id_type: "open_id" }, data: expect.objectContaining({ receive_id: "ou_owner" }) });
    await expect(start("b")).rejects.toMatchObject({ options: { effect: "unknown" } });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("creates a CardKit entity at the approved topic anchor and updates only that entity with monotonic sequences", async () => {
    const request = vi.fn().mockResolvedValueOnce({ code: 0, data: { card_id: "card_approved" } }).mockResolvedValue({ code: 0 });
    const isInChat = vi.fn().mockResolvedValue({ code: 0, data: { is_in_chat: true } });
    const list = vi.fn().mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_anchor", chat_id: "oc_group", thread_id: "omt_topic" }] } });
    const reply = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_card", chat_id: "oc_group", thread_id: "omt_topic" } });
    const create = vi.fn();
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu",
      client: { request, im: { v1: { chatMembers: { isInChat }, message: { list, reply, create } } } } as unknown as Lark.Client });
    const signal = new AbortController().signal, current = vi.fn();
    const start = { op: "create" as const, operationId: "a".repeat(32), revision: 1, title: "Report", text: "Working", streaming: true };
    const saved = await api.applyTaskCard(topicAddress, start, signal, current);
    expect(saved).toEqual({ entityId: "card_approved", messageId: "om_card" });
    const root = "/open-apis/cardkit/v1/cards";
    expect(request).toHaveBeenNthCalledWith(1, { method: "POST", url: root, data: { type: "card_json", data: expect.stringContaining("Working") } });
    expect(reply).toHaveBeenCalledWith({ path: { message_id: "om_anchor" }, data: { msg_type: "interactive",
      content: JSON.stringify({ type: "card", data: { card_id: "card_approved" } }), reply_in_thread: true, uuid: start.operationId } });
    expect(create).not.toHaveBeenCalled();
    const entity = { entityId: saved.entityId, text: "Complete", streaming: false };
    await api.applyTaskCard(topicAddress, { ...entity, op: "close", operationId: "b".repeat(32), revision: 2 }, signal, current);
    expect(request).toHaveBeenNthCalledWith(2, { method: "PUT", url: root + "/card_approved/elements/progress/content",
      data: { content: "Complete", sequence: 4, uuid: "b".repeat(32) } });
    expect(request).toHaveBeenNthCalledWith(3, { method: "PATCH", url: root + "/card_approved/settings",
      data: { settings: JSON.stringify({ config: { streaming_mode: false } }), sequence: 5, uuid: expect.stringMatching(/^[a-f0-9]{32}$/) } });
    await api.applyTaskCard(topicAddress, { ...entity, op: "update", operationId: "c".repeat(32), revision: 3 }, signal, current);
    expect(request).toHaveBeenNthCalledWith(4, { method: "PUT", url: root + "/card_approved",
      data: { card: expect.any(Object), sequence: 6, uuid: "c".repeat(32) } });
    isInChat.mockResolvedValueOnce({ code: 0, data: { is_in_chat: false } });
    await expect(api.applyTaskCard(topicAddress, { ...entity, op: "update", operationId: "d".repeat(32), revision: 4 }, signal, current))
      .rejects.toMatchObject({ options: { effect: "none" } });
    expect(request).toHaveBeenCalledTimes(4);
    expect(reply).toHaveBeenCalledOnce();
  });

  it("does not deliver to a changed topic after card allocation or infer success from a missing card receipt", async () => {
    const request = vi.fn().mockResolvedValueOnce({ code: 0, data: {} }).mockResolvedValueOnce({ code: 0, data: { card_id: "card_one" } });
    const isInChat = vi.fn().mockResolvedValue({ code: 0, data: { is_in_chat: true } });
    const list = vi.fn().mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_other", chat_id: "oc_other", thread_id: "omt_topic" }] } });
    const reply = vi.fn(), create = vi.fn();
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu",
      client: { request, im: { v1: { chatMembers: { isInChat }, message: { list, reply, create } } } } as unknown as Lark.Client });
    const start = (id: string) => api.applyTaskCard(topicAddress, { op: "create", operationId: id.repeat(32), revision: 1,
      text: "Working", streaming: false }, new AbortController().signal, () => undefined);
    await expect(start("a")).rejects.toMatchObject({ options: { effect: "unknown" } });
    await expect(start("b")).rejects.toMatchObject({ options: { effect: "none" } });
    expect(reply).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("rechecks consent after topic lookup and treats a missing send receipt as uncertain", async () => {
    let allowed = true;
    const list = vi.fn(async () => {
      allowed = false;
      return { code: 0, data: { items: [{ message_id: "om_anchor", chat_id: "oc_group", thread_id: "omt_topic" }] } };
    });
    const reply = vi.fn(async () => ({ code: 0, data: {} }));
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu",
      client: { im: { v1: { chatMembers: { isInChat: async () => ({ code: 0, data: { is_in_chat: true } }) },
        message: { list, reply } } } } as unknown as Lark.Client });
    await expect(api.sendText(topicAddress, "Scheduled result", undefined, undefined, () => {
      if (!allowed) throw new Error("Grant was revoked");
    })).rejects.toThrow("Grant was revoked");
    expect(reply).not.toHaveBeenCalled();
    await expect(api.sendText(topicAddress, "Scheduled result", undefined, undefined, () => undefined))
      .rejects.toMatchObject({ options: { effect: "unknown", retryable: false } });
    expect(reply).toHaveBeenCalledOnce();
  });

  it("requires current group membership and an exact topic anchor before sending a scheduled result", async () => {
    const isInChat = vi.fn().mockResolvedValueOnce({ code: 0, data: { is_in_chat: false } })
      .mockResolvedValue({ code: 0, data: { is_in_chat: true } });
    const list = vi.fn().mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_first", chat_id: "oc_group" }] } });
    const reply = vi.fn(), create = vi.fn();
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu",
      client: { im: { v1: { chatMembers: { isInChat }, message: { list, reply, create } } } } as unknown as Lark.Client });
    const send = () => api.sendText(topicAddress, "Scheduled result", undefined, undefined, () => undefined);
    await expect(send()).rejects.toMatchObject({ options: { effect: "none" } });
    expect(list).not.toHaveBeenCalled();
    await expect(send()).rejects.toMatchObject({ options: { effect: "none" } });
    expect(isInChat).toHaveBeenCalledWith({ path: { chat_id: "oc_group" } });
    expect(list).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps cancellation before dispatch separate from in-flight and confirmed delivery", async () => {
    const address: MessagingAddress = { ...topicAddress, providerConversationId: "ou_owner", providerThreadId: null, conversationKind: "direct" };
    const accepted = new AbortController();
    const create = vi.fn()
      .mockRejectedValueOnce(new DOMException("Request cancelled", "AbortError"))
      .mockImplementationOnce(async () => { accepted.abort(); return { code: 0, data: { message_id: "om_sent" } }; });
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu",
      client: { im: { v1: { message: { create } } } } as unknown as Lark.Client });
    await expect(api.sendText(address, "message", undefined, AbortSignal.abort())).rejects.toMatchObject({
      code: "cancelled", options: { effect: "none" }
    });
    expect(create).not.toHaveBeenCalled();
    await expect(api.sendText(address, "message")).rejects.toMatchObject({ code: "cancelled", options: { effect: "unknown" } });
    await expect(api.sendText(address, "message", undefined, accepted.signal)).resolves.toBe("om_sent");
  });

  it("keeps diagnostics from the default SDK client off the console", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu" });
      const options = sdkOptions.mock.lastCall?.[0];
      expect(options?.logger).toBeDefined();
      options!.logger!.error("Fixture SDK diagnostic");
      options!.logger!.warn("Fixture SDK warning");
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally { log.mockRestore(); error.mockRestore(); }
  });

  it("binds identity, topic history, replies, media, and reactions to the official client surface", async () => {
    const messageList = vi.fn(async (input: any) => input.params.page_size === 1
      ? { code: 0, data: { items: [{ message_id: "om_anchor", deleted: false }] } }
      : {
          code: 0,
          data: {
            items: [{
              message_id: "om_history",
              chat_id: "oc_group",
              thread_id: "omt_topic",
              msg_type: "text",
              body: { content: JSON.stringify({ text: "prior context" }) },
              sender: { id: "ou_guest", sender_name: "Guest", sender_type: "user" },
              create_time: "1790078400000",
              deleted: false
            }],
            has_more: false
          }
        });
    const messageCreate = vi.fn(async () => ({ code: 0, data: { message_id: "om_created" } }));
    const messageReply = vi.fn(async () => ({ code: 0, data: { message_id: "om_reply" } }));
    const fileCreate = vi.fn(async () => ({ file_key: "file_uploaded" }));
    const reactionCreate = vi.fn(async () => ({ code: 0 }));
    const resourceGet = vi.fn(async () => ({ getReadableStream: () => Readable.from([new Uint8Array([1, 2, 3])]),
      headers: { "content-type": "text/plain" } }));
    const client = {
      request: vi.fn(async () => ({
        code: 0,
        bot: { open_id: "ou_bot", app_name: "Joko Feishu bot" }
      })),
      im: { v1: {
        message: {
          list: messageList,
          create: messageCreate,
          reply: messageReply,
          get: vi.fn(async () => ({ code: 0, data: { items: [] } })),
          patch: vi.fn(async () => ({ code: 0 }))
        },
        messageResource: {
          get: resourceGet
        },
        image: { create: vi.fn(async () => ({ image_key: "image_uploaded" })) },
        file: { create: fileCreate },
        messageReaction: { create: reactionCreate }
      } }
    } as unknown as Lark.Client;
    const api = new FeishuApi({
      appId: "cli_app",
      appSecret: APP_SECRET,
      service: "feishu",
      client
    });

    await expect(api.probe()).resolves.toEqual({
      appId: "cli_app",
      botOpenId: "ou_bot",
      displayName: "Joko Feishu bot"
    });
    await expect(api.listHistory(topicAddress, 20)).resolves.toEqual([
      expect.objectContaining({ messageId: "om_history", threadId: "omt_topic", senderOpenId: "ou_guest" })
    ]);
    expect(messageList).toHaveBeenCalledWith({
      params: expect.objectContaining({
        container_id_type: "thread",
        container_id: "omt_topic",
        page_size: 20
      })
    });
    await expect(api.sendText(topicAddress, "topic reply")).resolves.toBe("om_reply");
    expect(messageReply).toHaveBeenCalledWith({
      path: { message_id: "om_anchor" },
      data: {
        msg_type: "text",
        content: JSON.stringify({ text: "topic reply" }),
        reply_in_thread: true
      }
    });

    const directAddress: MessagingAddress = {
      channel: "feishu",
      connectionId: "connection-one",
      providerConversationId: "ou_owner",
      providerThreadId: null,
      conversationKind: "direct"
    };
    await expect(api.sendText(directAddress, "direct reply")).resolves.toBe("om_created");
    expect(messageCreate).toHaveBeenCalledWith({
      params: { receive_id_type: "open_id" },
      data: {
        receive_id: "ou_owner",
        msg_type: "text",
        content: JSON.stringify({ text: "direct reply" })
      }
    });
    await expect(api.sendAttachment(directAddress, {
      kind: "file",
      bytes: new Uint8Array([4, 5]),
      fileName: "evidence.txt",
      mimeType: "text/plain"
    })).resolves.toBe("om_created");
    expect(fileCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ file_type: "stream", file_name: "evidence.txt" })
    });
    await expect(api.downloadAttachment({
      messageId: "om_source",
      providerKey: "file_provider",
      kind: "file",
      maximumBytes: 3
    })).resolves.toEqual({
      bytes: Buffer.from([1, 2, 3]),
      fileName: "file_provider",
      mimeType: "text/plain"
    });
    await expect(api.downloadAttachment({ messageId: "om_source", providerKey: "Evidence attachment", kind: "file", maximumBytes: 3 })).rejects.toBeDefined();
    expect(resourceGet).toHaveBeenCalledExactlyOnceWith({ path: { message_id: "om_source", file_key: "file_provider" }, params: { type: "file" } });
    await api.addReaction("om_source", "DONE");
    expect(reactionCreate).toHaveBeenCalledWith({
      path: { message_id: "om_source" },
      data: { reaction_type: { emoji_type: "DONE" } }
    });
  });

  it("keeps the original Feishu topic and successful uploads when individual images are unavailable", async () => {
    const upload = vi.fn().mockResolvedValueOnce({ image_key: "first" })
      .mockRejectedValueOnce({ status: 413, message: "private rejection" }).mockResolvedValueOnce({ image_key: "last" });
    const reply = vi.fn(async (_input: unknown) => ({ code: 0, data: { message_id: "om_answer" } }));
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu", client: {
      im: { v1: { image: { create: upload }, message: { reply } } }
    } as unknown as Lark.Client });
    const images = ["one", "lost", "three"].map(fileName => ({ kind: "image" as const, fileName, mimeType: "image/png", bytes: new Uint8Array([1]) }));
    await expect(api.sendRichReply(topicAddress, "Answer", images, "om_question", undefined, undefined, { omittedImages: 1 }))
      .resolves.toBe("om_answer");
    expect(upload).toHaveBeenCalledTimes(3);
    expect(reply).toHaveBeenCalledOnce();
    const sent = JSON.stringify(reply.mock.calls[0]![0]);
    for (const included of ["om_question", "Answer", "2 images were unavailable", "first", "last"]) expect(sent).toContain(included);
    expect(sent).not.toContain("private rejection");
    expect(sent).not.toContain("lost");
  });

  it.each([401, 429, 503, 413])("keeps Feishu image preparation failure %i out of new message effects", async status => {
    const reply = vi.fn(), patch = vi.fn();
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service: "feishu", client: {
      im: { v1: { image: { create: vi.fn().mockRejectedValue({ status }) }, message: { reply, patch } } }
    } as unknown as Lark.Client });
    const images = [{ kind: "image" as const, fileName: "one", mimeType: "image/png", bytes: new Uint8Array([1]) }];
    await expect(api.sendRichReply(topicAddress, status === 413 ? "" : "Answer", images, "om_question", undefined, "om_progress"))
      .rejects.toMatchObject({ options: { effect: "none", retryable: status === 429 || status === 503 } });
    expect(reply).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it('uses one original topic for mixed final delivery and only updates its known progress lease after a lost ACK', async () => {
    const reply = vi.fn(async (_input: unknown) => { throw new TypeError('Reply ACK lost'); }), patch = vi.fn(async (_input: unknown) => ({ code: 0 }));
    const api = new FeishuApi({ appId: 'cli_app', appSecret: APP_SECRET, service: 'feishu', client: {
      im: { v1: { image: { create: vi.fn(async () => ({ image_key: 'owned-image-key' })) }, message: { reply, patch } } }
    } as unknown as Lark.Client });
    await expect(api.sendRichReply(topicAddress, '**Actual answer**', [{ kind: 'image', bytes: new Uint8Array([1, 2]),
      fileName: 'actual.png', mimeType: 'image/png' }], 'om_original_source', undefined, 'om_known_progress')).rejects.toMatchObject({ options: { effect: 'unknown' } });
    expect(reply).toHaveBeenCalledOnce(); expect(reply.mock.calls[0]![0]).toMatchObject({ path: { message_id: 'om_original_source' }, data: { reply_in_thread: true, msg_type: 'interactive' } });
    expect(patch).toHaveBeenCalledOnce(); expect(patch.mock.calls[0]![0]).toMatchObject({ path: { message_id: 'om_known_progress' } });
    expect(JSON.stringify(patch.mock.calls[0]![0])).toContain('owned-image-key'); expect(JSON.stringify(patch.mock.calls[0]![0])).toContain('actual.png');
  });

  it("classifies credential and uncertain write failures without reflecting the App Secret", async () => {
    const rejected = new FeishuApi({
      appId: "cli_app",
      appSecret: APP_SECRET,
      service: "lark",
      client: {
        request: vi.fn(async () => ({ code: 99991663, msg: `invalid app secret ${APP_SECRET}` }))
      } as unknown as Lark.Client
    });
    const credentialFailure = await rejected.probe().catch((error: unknown) => error);
    expect(credentialFailure).toMatchObject({
      code: "invalid_credential",
      options: { retryable: false, effect: "none" }
    });
    expect(String(credentialFailure)).not.toContain(APP_SECRET);

    const uncertain = new FeishuApi({
      appId: "cli_app",
      appSecret: APP_SECRET,
      service: "feishu",
      client: {
        im: { v1: { message: {
          create: vi.fn(async () => { throw new TypeError("socket reset"); })
        } } }
      } as unknown as Lark.Client
    });
    await expect(uncertain.sendText({
      channel: "feishu",
      connectionId: "connection-one",
      providerConversationId: "ou_owner",
      providerThreadId: null,
      conversationKind: "direct"
    }, "hello")).rejects.toMatchObject({
      code: "provider_unavailable",
      options: { retryable: true, effect: "unknown" }
    });
  });

  it.each(["feishu", "lark"] as const)("replies to the original %s private root without treating it as a provider thread", async service => {
    const list = vi.fn(), create = vi.fn();
    const reply = vi.fn().mockResolvedValueOnce({ code: 0, data: { message_id: "om_first", thread_id: "omt_new", chat_id: "oc_original" } })
      .mockResolvedValueOnce({ code: 0, data: { message_id: "om_wrong", thread_id: "omt_new", chat_id: "oc_other" } });
    const api = new FeishuApi({ appId: "cli_app", appSecret: APP_SECRET, service,
      client: { im: { v1: { message: { reply, list, create } } } } as unknown as Lark.Client });
    const address: MessagingAddress = { channel: service, connectionId: "conn", providerConversationId: "ou_owner",
      providerThreadId: "dm-root:om_root:oc_original", conversationKind: "direct" };
    await expect(api.sendText(address, "first", "om_quote")).resolves.toBe("om_first");
    expect(reply).toHaveBeenCalledWith({ path: { message_id: "om_root" }, data: expect.objectContaining({ reply_in_thread: true }) });
    await expect(api.sendText(address, "second")).rejects.toMatchObject({ options: { effect: "unknown" } });
    await expect(api.sendText({ ...address, conversationKind: "group" }, "group")).rejects.toThrow();
    await expect(api.sendText({ ...address, providerThreadId: "dm-root:om_bad/other:oc_original" }, "bad")).rejects.toThrow();
    expect(reply).toHaveBeenCalledTimes(2);
    expect(list).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects topic replies whose returned thread_id mismatches the requested topic", async () => {
    const api = new FeishuApi({
      appId: "cli_app",
      appSecret: APP_SECRET,
      service: "feishu",
      client: {
        im: { v1: { message: {
          reply: vi.fn(async () => ({ code: 0, data: { message_id: "om_wrong", thread_id: "omt_other_topic", chat_id: "oc_group" } }))
        } } }
      } as unknown as Lark.Client
    });
    await expect(api.sendText(topicAddress, "topic reply", "om_anchor")).rejects.toMatchObject({
      code: "provider_rejected"
    });
  });
});
