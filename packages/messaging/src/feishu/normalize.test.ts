import { describe, expect, it } from "vitest";

import {
  feishuHistoryObservation,
  normalizeFeishuUpdates,
  type FeishuNormalizationOptions
} from "./normalize.js";
import type { FeishuCallbackUpdate, FeishuMessageEnvelope } from "./model.js";

const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);

describe("normalizeFeishuUpdates", () => {
  it("uses only the owner's original chat and message to identify private roots, without accepting synthetic provider threads", () => {
    const root = message({ messageId: "om_start", chatId: "oc_private", senderOpenId: "ou_owner", text: "start" });
    const result = normalizeFeishuUpdates([
      update(root),
      update({ ...root, messageId: "om_next", rootId: root.messageId, parentId: "om_reply", threadId: "omt_thread" }),
      update({ ...root, messageId: "om_quote", parentId: "om_other" }),
      update({ ...root, messageId: "om_forged", threadId: "dm-root:om_start:oc_private" }),
      update({ ...root, messageId: "om_guest", senderOpenId: "ou_guest" })
    ], options());
    expect(result.ownerClaimProviderUserId).toBe("ou_owner");
    expect(result.events).toMatchObject([
      { messageId: "om_start", feishuDirectRoot: "dm-root:om_start:oc_private", address: { providerThreadId: null } },
      { messageId: "om_next", feishuDirectRoot: "dm-root:om_start:oc_private", address: { providerThreadId: "omt_thread" } },
      { messageId: "om_quote", address: { providerThreadId: null } }
    ]);
    expect(result.events[2]).not.toHaveProperty("feishuDirectRoot");
  });

  it("lets the first direct sender claim ownership and rejects later strangers without retaining their text", () => {
    const result = normalizeFeishuUpdates([
      update(message({ messageId: "m-owner", senderOpenId: "ou_owner", text: "hello" })),
      update(message({ messageId: "m-stranger", senderOpenId: "ou_stranger", text: "private instruction" }))
    ], options());

    expect(result.ownerClaimProviderUserId).toBe("ou_owner");
    expect(result.events).toEqual([
      expect.objectContaining({
        kind: "message",
        text: "hello",
        address: expect.objectContaining({
          channel: "feishu",
          providerConversationId: "ou_owner",
          conversationKind: "direct"
        }),
        speaker: expect.objectContaining({ providerUserId: "ou_owner", isOwner: true })
      })
    ]);
    expect(result.ignored).toContainEqual(expect.objectContaining({
      providerRequestId: "message:m-stranger",
      reason: "unauthorized",
      providerUserId: "ou_stranger"
    }));
    expect(JSON.stringify(result.ignored)).not.toContain("private instruction");
  });

  it("requires an explicit group rule, only lets the owner trigger, and preserves topic-scoped observations", () => {
    const result = normalizeFeishuUpdates([
      update(message({
        messageId: "m-guest",
        chatId: "oc_allowed",
        chatType: "group",
        senderOpenId: "ou_guest",
        threadId: "omt_topic",
        text: "context from guest"
      })),
      update(message({
        messageId: "m-owner-unmentioned",
        chatId: "oc_allowed",
        chatType: "group",
        senderOpenId: "ou_owner",
        threadId: "omt_topic",
        text: "not addressed"
      })),
      update(message({
        messageId: "m-owner-mentioned",
        chatId: "oc_allowed",
        chatType: "group",
        senderOpenId: "ou_owner",
        threadId: "omt_topic",
        text: "@_user_1 do it",
        mentions: [{ key: "@_user_1", openId: "ou_bot", name: "Joko" }]
      })),
      update(message({
        messageId: "m-unlisted",
        chatId: "oc_unlisted",
        chatType: "group",
        senderOpenId: "ou_owner",
        text: "ignored"
      }))
    ], options({ ownerUserId: "ou_owner", groupActivation: { oc_allowed: "mention" } }));

    expect(result.events).toEqual([
      expect.objectContaining({
        messageId: "m-owner-mentioned",
        text: "do it",
        ambient: false,
        address: expect.objectContaining({
          providerConversationId: "oc_allowed",
          providerThreadId: "omt_topic",
          conversationKind: "group"
        })
      })
    ]);
    expect(result.groupObservations.map(observation => observation.messageId))
      .toEqual(["m-guest", "m-owner-unmentioned", "m-owner-mentioned"]);
    expect(result.groupObservations[0]).toMatchObject({
      messageId: "m-guest",
      text: "context from guest",
      address: { providerThreadId: "omt_topic" }
    });
    expect(result.ignored).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerRequestId: "message:m-guest", reason: "unauthorized" }),
      expect.objectContaining({ providerRequestId: "message:m-owner-unmentioned", reason: "unaddressed" }),
      expect.objectContaining({ providerRequestId: "message:m-unlisted", reason: "unauthorized" })
    ]));
  });

  it("admits a guest only in an opted-in addressed group without owner or direct-message authority", () => {
    const incoming = ["oc_allowed", "oc_other", "oc_direct"].map(chatId => update(message({
      messageId: chatId, chatId, chatType: chatId === "oc_direct" ? "p2p" : "group",
      senderOpenId: "ou_member", threadId: "omt_topic", text: "@_user_1 hello",
      mentions: [{ key: "@_user_1", openId: "ou_bot", name: "Joko" }]
    })));
    const config = options({ ownerUserId: "ou_owner", groupActivation: { oc_allowed: "mention", oc_other: "mention" },
      allowGroupMembers: chatId => chatId !== "oc_other" });
    expect(normalizeFeishuUpdates(incoming, config).events).toMatchObject([{
      messageId: "oc_allowed", speaker: { isOwner: false }, address: { providerThreadId: "omt_topic" }
    }]);
    expect(normalizeFeishuUpdates(incoming, { ...config, allowGroupMembers: () => false }).events).toEqual([]);
    expect(normalizeFeishuUpdates(incoming.slice(0, 1), { ...config, ownerUserId: null }).events).toEqual([]);
  });

  it("admits only owner card actions and keeps the embedded topic address", () => {
    const address = {
      channel: "lark" as const,
      connectionId: "connection-one",
      providerConversationId: "oc_group",
      providerThreadId: "omt_topic",
      conversationKind: "group" as const
    };
    const result = normalizeFeishuUpdates([
      {
        callbackId: "card:allowed",
        kind: "card_action",
        action: {
          callbackId: "card:allowed",
          messageId: "om_card",
          chatId: "oc_group",
          operatorOpenId: "ou_owner",
          actionValue: "choice:allow",
          address,
          occurredAt: NOW
        }
      },
      {
        callbackId: "card:denied",
        kind: "card_action",
        action: {
          callbackId: "card:denied",
          messageId: "om_card",
          chatId: "oc_group",
          operatorOpenId: "ou_guest",
          actionValue: "choice:deny",
          address,
          occurredAt: NOW
        }
      }
    ], options({ service: "lark", ownerUserId: "ou_owner" }));

    expect(result.events).toEqual([
      expect.objectContaining({ kind: "interaction", actionValue: "choice:allow", address })
    ]);
    expect(result.ignored).toContainEqual(expect.objectContaining({
      providerRequestId: "card:denied",
      reason: "unauthorized"
    }));
  });
});

describe("feishuHistoryObservation", () => {
  it("normalizes exact topic history without leaking attachment resource keys into the observation", () => {
    const observation = feishuHistoryObservation({
      service: "feishu",
      connectionId: "connection-one",
      ownerUserId: "ou_owner",
      message: {
        messageId: "om_history",
        chatId: "oc_group",
        threadId: "omt_topic",
        senderOpenId: "ou_guest",
        senderName: "Guest",
        senderIsBot: false,
        messageType: "file",
        content: JSON.stringify({ file_key: "private-resource-key", file_name: "context.txt" }),
        occurredAt: NOW
      }
    });

    expect(observation).toMatchObject({
      address: { providerConversationId: "oc_group", providerThreadId: "omt_topic" },
      attachmentNames: ["context.txt"]
    });
    expect(JSON.stringify(observation)).not.toContain("private-resource-key");
  });

  it("retains Feishu thread identity on direct P2P topic messages", () => {
    const result = normalizeFeishuUpdates([
      update(message({
        messageId: "m-dm-topic",
        chatType: "p2p",
        senderOpenId: "ou_owner",
        threadId: "omt_dm_topic",
        text: "follow up inside DM topic"
      }))
    ], options({ ownerUserId: "ou_owner" }));
    expect(result.events).toEqual([
      expect.objectContaining({
        messageId: "m-dm-topic",
        address: expect.objectContaining({
          conversationKind: "direct",
          providerConversationId: "ou_owner",
          providerThreadId: "omt_dm_topic"
        })
      })
    ]);
  });
});

function options(overrides: Partial<FeishuNormalizationOptions> = {}): FeishuNormalizationOptions {
  return {
    service: "feishu",
    connectionId: "connection-one",
    appId: "cli_app",
    botOpenId: "ou_bot",
    ownerUserId: null,
    groupActivation: {},
    now: () => NOW,
    ...overrides
  };
}

function update(value: FeishuMessageEnvelope): FeishuCallbackUpdate {
  return { callbackId: `message:${value.messageId}`, kind: "message", message: value };
}

function message(input: {
  readonly messageId: string;
  readonly chatId?: string;
  readonly chatType?: "p2p" | "group";
  readonly senderOpenId: string;
  readonly threadId?: string | null;
  readonly text: string;
  readonly mentions?: FeishuMessageEnvelope["mentions"];
}): FeishuMessageEnvelope {
  return {
    messageId: input.messageId,
    chatId: input.chatId ?? `oc_${input.senderOpenId}`,
    chatType: input.chatType ?? "p2p",
    messageType: "text",
    content: JSON.stringify({ text: input.text }),
    senderOpenId: input.senderOpenId,
    senderName: input.senderOpenId,
    senderIsBot: false,
    threadId: input.threadId ?? null,
    parentId: null,
    rootId: null,
    mentions: input.mentions ?? [],
    occurredAt: NOW
  };
}
