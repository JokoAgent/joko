import { describe, expect, it, vi } from "vitest";

import { FeishuStreamClient } from "./stream.js";
import { normalizeFeishuUpdates } from "./normalize.js";

const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);

describe("FeishuStreamClient", () => {
  it("accepts private root callbacks only from their original owner and chat", async () => {
    let handlers: Readonly<Record<string, (value: unknown) => unknown>> = {};
    const client = new FeishuStreamClient({ appId: "cli_app", appSecret: "private-app-secret", service: "feishu",
      connectionId: "one", createDispatcher(value) { handlers = value; return value; },
      createClient: callbacks => ({ start: async () => { callbacks.onReady(); }, close: vi.fn() }) });
    await client.connect();
    const send = (actor: string, chat: string, id: string) => handlers["card.action.trigger"]!({
      operator: { open_id: actor }, context: { open_message_id: id, open_chat_id: chat },
      action: { value: { id: "allow", joko_address: { channel: "feishu", connection_id: "one",
        conversation_kind: "direct", conversation_id: "ou_owner", thread_id: "dm-root:om_root:oc_original" } } }
    });
    send("ou_guest", "oc_original", "om_foreign");
    send("ou_owner", "oc_other", "om_other");
    send("ou_owner", "oc_original", "om_card");
    const poll = await client.poll({ cursor: null, timeoutSeconds: 0 });
    expect(poll.updates).toMatchObject([{ kind: "card_action", action: { messageId: "om_card",
      address: { providerThreadId: "dm-root:om_root:oc_original" } } }]);
    await client.close();
  });

  it("keeps app form callbacks separate from approvals and requires a previously bound owner", async () => {
    let handlers: Readonly<Record<string, (value: unknown) => unknown>> = {};
    const client = new FeishuStreamClient({ appId: "cli_app", appSecret: "private-app-secret", service: "lark",
      connectionId: "one", createDispatcher(value) { handlers = value; return value; },
      createClient: callbacks => ({ start: async () => { callbacks.onReady(); }, close: vi.fn() }) });
    await client.connect();
    const cardId = "a".repeat(48);
    const raw = { operator: { open_id: "ou_owner" }, token: "never-expose-this-token",
      context: { open_message_id: "om_1", open_chat_id: "oc_1" },
      action: { name: "joko_form_" + cardId + "_1_0", form_value: { joko_field_0_0: "/reset" } } };
    handlers["card.action.trigger"]!(raw);
    handlers["card.action.trigger_v1"]!(raw);
    const poll = await client.poll({ cursor: null, timeoutSeconds: 0 });
    expect(JSON.stringify(poll)).not.toContain(raw.token);
    const normalize = (ownerUserId: string | null) => normalizeFeishuUpdates(poll.updates, {
      service: "lark", connectionId: "one", appId: "cli_app", botOpenId: "ou_bot", ownerUserId, groupActivation: {} });
    expect(normalize(null).taskSubmissions).toBeUndefined();
    expect(normalize("ou_other").taskSubmissions).toBeUndefined();
    expect(normalize("ou_owner")).toMatchObject({ events: [], ownerClaimProviderUserId: null,
      taskSubmissions: [{ cardId, revision: 1, form: true, button: 0, fields: { joko_field_0_0: "/reset" } }] });
    await client.close();
  });

  it("drains accepted Lark messages and card actions before reporting a terminal connection error", async () => {
    let handlers: Readonly<Record<string, (value: unknown) => unknown>> = {};
    let failConnection!: (error: Error) => void;
    const close = vi.fn();
    const client = new FeishuStreamClient({
      appId: "cli_app",
      appSecret: "private-app-secret",
      service: "lark",
      connectionId: "connection-one",
      now: () => NOW,
      createDispatcher: (value) => {
        handlers = value;
        return value;
      },
      createClient: (callbacks) => {
        failConnection = callbacks.onError;
        return { start: async () => { callbacks.onReady(); }, close };
      }
    });

    await client.connect();
    handlers["im.message.receive_v1"]!({
      sender: {
        sender_id: { open_id: "ou_owner" },
        sender_type: "user",
        sender_name: "Owner"
      },
      message: {
        message_id: "om_message",
        chat_id: "oc_group",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 hello" }),
        thread_id: "omt_topic",
        create_time: String(NOW),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Joko" }]
      }
    });
    const card = {
      operator: { open_id: "ou_owner" },
      context: { open_message_id: "om_card", open_chat_id: "oc_group" },
      action: {
        value: {
          id: "choice:allow",
          joko_address: {
            channel: "lark",
            connection_id: "connection-one",
            conversation_id: "oc_group",
            thread_id: "omt_topic",
            conversation_kind: "group"
          }
        }
      }
    };
    const toast = handlers["card.action.trigger"]!(card);

    failConnection(new Error("Disconnected after accepting callbacks."));
    expect(close).toHaveBeenCalledExactlyOnceWith({ force: true });
    expect(() => handlers["card.action.trigger"]!(card)).toThrow();
    const result = await client.poll({ cursor: null, timeoutSeconds: 0 });
    expect(result.updates).toEqual([
      expect.objectContaining({
        callbackId: "message:om_message",
        kind: "message",
        message: expect.objectContaining({
          chatId: "oc_group",
          threadId: "omt_topic",
          senderOpenId: "ou_owner"
        })
      }),
      expect.objectContaining({
        kind: "card_action",
        action: expect.objectContaining({
          actionValue: "choice:allow",
          address: expect.objectContaining({ providerThreadId: "omt_topic" })
        })
      })
    ]);
    expect(toast).toEqual({ toast: { type: "success", content: "Response received" } });
    expect(result.nextCursor).toBe("card:om_card:ou_owner:choice:allow");
    expect(JSON.stringify(result)).not.toContain("private-app-secret");
    await expect(client.poll({ cursor: result.nextCursor, timeoutSeconds: 0 })).rejects.toMatchObject({
      code: "network",
      options: { retryable: true, effect: "none" }
    });
    await client.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("classifies the provider connection limit as a terminal conflict", async () => {
    const client = new FeishuStreamClient({
      appId: "cli_app",
      appSecret: "private-app-secret",
      service: "feishu",
      connectionId: "connection-one",
      createDispatcher: (handlers) => handlers,
      createClient: (callbacks) => ({
        start: async () => {
          callbacks.logger.error("exceed_conn_limit");
        },
        close: vi.fn()
      })
    });

    await expect(client.connect()).rejects.toMatchObject({
      code: "conflict",
      options: { retryable: false, effect: "none" }
    });
    await client.close();
  });
});
