import { MessagingChannel as Channel, MessagingConnectionRuntimeStatus as Status } from "./gen/joko/v1/messaging_pb.js";
import type { PartnerWorkspaceChannel } from "./gen/joko/v1/partner_workbench_pb.js";

export function partnerWorkspaceMessages(locale: string) {
  return locale === "zh-CN" ? {
    channels: "消息渠道", none: "这位伙伴还没有绑定消息渠道。", manageChannels: "管理渠道", manageMemory: "管理记忆"
  } : {
    channels: "Channels", none: "No messaging channels are linked to this partner.", manageChannels: "Manage channels", manageMemory: "Manage memories"
  };
}

export function partnerWorkspaceChannelLabel(entry: PartnerWorkspaceChannel, locale: string) {
  const zh = locale === "zh-CN";
  const platform = ({
    [Channel.TELEGRAM]: "Telegram", [Channel.DISCORD]: "Discord", [Channel.DINGTALK]: zh ? "钉钉" : "DingTalk",
    [Channel.FEISHU]: zh ? "飞书" : "Feishu", [Channel.LARK]: "Lark", [Channel.WECOM]: zh ? "企业微信" : "WeCom",
    [Channel.WECHAT]: zh ? "微信" : "WeChat", [Channel.SLACK]: "Slack", [Channel.IMESSAGE]: "iMessage",
    [Channel.UNSPECIFIED]: undefined
  })[entry.channel] ?? (zh ? "未知渠道" : "Unknown channel");
  const status = ({
    [Status.CONNECTING]: zh ? "正在连接" : "Connecting", [Status.CONNECTED]: zh ? "已连接" : "Connected",
    [Status.IDLE]: zh ? "空闲" : "Idle", [Status.OFFLINE]: zh ? "离线" : "Offline",
    [Status.CONFLICT]: zh ? "连接冲突" : "Connection conflict", [Status.AUTH_LOSS]: zh ? "需要重新授权" : "Authorization required",
    [Status.ERROR]: zh ? "连接失败" : "Connection failed", [Status.UNSPECIFIED]: undefined
  })[entry.runtimeStatus] ?? (zh ? "状态未知" : "Status unknown");
  return { name: entry.displayName ? platform + " · " + entry.displayName : platform, status };
}
