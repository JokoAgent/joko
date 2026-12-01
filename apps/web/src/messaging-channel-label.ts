import type { MessagingChannelView } from "./model.js";

const names = {
  telegram: "Telegram", discord: "Discord", dingtalk: "DingTalk", feishu: "Feishu", lark: "Lark",
  wecom: "WeCom", wechat: "WeChat", slack: "Slack", imessage: "iMessage"
} as const satisfies Record<MessagingChannelView, string>;

export function channelLabel(channel: MessagingChannelView): string {
  return names[channel];
}

export function setupMessagingChannelLabel(channel: string): string | undefined {
  return Object.hasOwn(names, channel) ? names[channel as MessagingChannelView] : undefined;
}
