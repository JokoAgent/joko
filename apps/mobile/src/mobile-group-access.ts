import type { PartnerNetworkActor, PartnerNetworkRoom } from "@joko/contracts";

/** Explain the current grant without inferring the owner's private member list or memory preference. */
export function mobileGroupAccessHint(room: PartnerNetworkRoom, actor: PartnerNetworkActor, locale: string) {
  if (actor.kind !== "partner" || actor.state !== "joined" || actor.id === room.assistantId) return undefined;
  const zh = locale === "zh-CN";
  const own = !!room.selfId && room.selfId === actor.ownerId;
  const name = actor.nickname || actor.name;
  if (actor.guestAccess === "none") {
    return own ? (zh ? "只有你可以让这位伙伴在群里回复。" : "Only you can ask this companion to reply here.")
      : (zh ? "只有所属成员可以让这位伙伴在群里回复。" : "Only its owner can ask this companion to reply here.");
  }
  const memory = !room.supportsGuestMemory ? "" : own
    ? actor.guestRequests?.allowGuestMemory === true
      ? (zh ? "你还允许访客使用只读记忆摘要。" : "You also share a read-only memory summary with guests.")
      : ""
    : (zh ? "所属成员可另行分享只读记忆摘要。" : "Its owner can separately share a read-only memory summary.");
  const access = (() => {
    switch (actor.guestAccess) {
      case "chat":
        return zh
          ? `其他成员提问时，${name}依据群聊内容回答，不能调用工具或查看${own ? "你" : "所属成员"}的私人资料。`
          : `When other members ask, ${name} answers from the group conversation without tools or access to ${own ? "your" : "its owner’s"} private files.`;
      case "read-only-project":
        return zh ? "获准成员还可以询问本群绑定项目的内容。伙伴不能改文件、执行命令或导出文件。"
          : "Members with access can ask about the linked project. The companion cannot edit files, run commands or export files.";
      case "auto":
        return zh ? "其他成员可请求使用工具，权限最高为自动审批，不继承完全免审批。结果对全群可见。"
          : "Other members can request tools up to Auto permission. Full bypass does not carry over. Everyone in the group can see the results.";
      case "tools":
        return zh
          ? `其他成员可以请求${name}使用现有工具和${own ? "你" : "所属成员"}的私人资料。原审批规则仍生效，结果对全群可见。${own ? "撤权无法撤销已完成的操作。" : ""}`
          : `Other members can ask ${name} to use its tools and ${own ? "your" : "its owner’s"} private information. Approval rules still apply. The group can see the results.${own ? " Revoking access cannot undo completed actions." : ""}`;
      default:
        return zh ? "请向所属成员确认访客权限。" : "Ask the owner about guest access.";
    }
  })();
  const restriction = !own && actor.canRequestReply === false
    ? (zh ? "你当前不能请求这位伙伴回复。" : "You cannot currently request a reply from this companion.") : "";
  return [restriction, access, memory].filter(Boolean).join(zh ? "" : " ");
}
