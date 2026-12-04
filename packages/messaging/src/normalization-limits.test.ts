import type { BaseMessage } from "@wecom/aibot-node-sdk";
import { expect, it } from "vitest";
import { parseDingTalkContent, parseDingTalkEnvelope } from "./dingtalk/normalize.js";
import { parseFeishuContent } from "./feishu/content.js";
import { parseWeComContent } from "./wecom/normalize.js";

it("keeps coordinates bounded without losing the text from long attachment lists", () => {
  const indexes = Array.from({ length: 110 }, (_, index) => index);
  const feishu = parseFeishuContent("post", JSON.stringify({ content: [[
    ...indexes.map(index => ({ tag: "img", image_key: `image-${index}` })), { tag: "text", text: "after images" }
  ]] }));
  const wecom = parseWeComContent({
    msgid: "mixed", msgtype: "mixed", aibotid: "bot", chattype: "single", from: { userid: "sender" },
    mixed: { msg_item: [...indexes.map(index => ({ msgtype: "image", image: { url: `https://example.test/${index}` } })),
      { msgtype: "text", text: { content: "after images" } }] }
  } as BaseMessage);
  for (const result of [feishu, wecom]) {
    expect(result.attachments).toHaveLength(100);
    expect(result.text).toBe("after images");
    expect(result.unsupported).toEqual([expect.objectContaining({ code: "attachment_limit" })]);
  }
});

it("bounds nested DingTalk rich text and keeps its ordinary siblings", () => {
  let deep: unknown = { text: "nested content" };
  for (let depth = 0; depth < 128; depth++) deep = { children: [deep] };
  const images = Array.from({ length: 110 }, (_, index) => ({ type: "picture", downloadCode: `download-${index}` }));
  const envelope = parseDingTalkEnvelope({ conversationId: "group", conversationType: "2", msgId: "rich", msgtype: "richText",
    robotCode: "bot", senderId: "sender", content: { richText: [...images, deep, { text: "useful text" }] } });
  expect(envelope).not.toBeNull();
  const content = parseDingTalkContent(envelope!);
  expect(content.attachments).toHaveLength(100);
  expect(content.text).toBe("useful text");
  expect(content.unsupported).toEqual([expect.objectContaining({ code: "content_limit" })]);
});
