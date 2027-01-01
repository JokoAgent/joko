/** A message sender identifies a source. It conveys no navigation or
 * execution authority. Paired sources are never local partner links. */
export interface TaskMessageSource {
  readonly senderSessionId: string;
  readonly senderSessionTitle?: string;
  readonly senderPartnerId?: string;
  readonly senderPartnerName?: string;
  readonly senderDeviceId?: string;
  readonly replyUnavailable?: boolean;
  readonly groupReplyUnavailable?: true;
  readonly groupReply?: {
    readonly hostServerId: string; readonly roomId: string; readonly joinId: string; readonly groupName: string;
    readonly speakerId: string; readonly speakerName: string; readonly messageId: string; readonly threadRootId: string;
  };
  readonly dispatchReceipt?: "received" | "done" | "failed" | "blocked";
}

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value);
const label = (value: unknown): value is string => typeof value === "string" && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);

export function readTaskMessageSource(input: unknown): TaskMessageSource | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const { senderSessionId, senderSessionTitle, senderPartnerId, senderPartnerName, senderDeviceId, replyUnavailable,
    groupReplyUnavailable, dispatchReceipt, groupReply, $typeName, $unknown, ...extra } = input as Record<string, unknown>;
  if (Object.keys(extra).length || $typeName !== undefined && $typeName !== "joko.v1.TaskMessageOrigin"
    || $unknown !== undefined && (!Array.isArray($unknown) || $unknown.length)) return;
  if (groupReply !== undefined) {
    if (senderSessionId !== "" || !groupReply || typeof groupReply !== "object" || Array.isArray(groupReply)
      || [senderSessionTitle, senderPartnerId, senderPartnerName, senderDeviceId, replyUnavailable, groupReplyUnavailable, dispatchReceipt]
        .some(value => value !== undefined)) return;
    const { hostServerId, roomId, joinId, groupName, speakerId, speakerName, messageId, threadRootId,
      $typeName: type, $unknown: unknown, ...other } = groupReply as Record<string, unknown>;
    if (Object.keys(other).length || type !== undefined && type !== "joko.v1.TaskGroupReplyOrigin"
      || unknown !== undefined && (!Array.isArray(unknown) || unknown.length)
      || !id(hostServerId) || !id(roomId) || joinId !== "" && !id(joinId) || !id(speakerId) || !id(messageId)
      || !id(threadRootId) || threadRootId === messageId || !label(groupName) || !groupName.trim()
      || !label(speakerName) || !speakerName.trim()) return;
    return { senderSessionId, groupReply: { hostServerId, roomId, joinId, groupName, speakerId, speakerName, messageId, threadRootId } };
  }
  if (!id(senderSessionId)) return;
  if (senderDeviceId !== undefined || replyUnavailable !== undefined || groupReplyUnavailable !== undefined) {
    if (!id(senderDeviceId) || senderDeviceId === "local" || senderDeviceId.includes("::") || senderSessionId.includes("::")
      || senderPartnerId !== undefined || senderPartnerName !== undefined || senderSessionTitle !== undefined || dispatchReceipt !== undefined
      || typeof replyUnavailable !== "boolean" || groupReplyUnavailable !== undefined && (!replyUnavailable || groupReplyUnavailable !== true)) return;
    return { senderSessionId, senderDeviceId, replyUnavailable,
      ...(groupReplyUnavailable === true && { groupReplyUnavailable: true as const }) };
  }
  if (senderSessionTitle !== undefined && !label(senderSessionTitle)
    || dispatchReceipt !== undefined && dispatchReceipt !== "received" && dispatchReceipt !== "done" && dispatchReceipt !== "failed" && dispatchReceipt !== "blocked"
    || senderPartnerId !== undefined && !id(senderPartnerId) || senderPartnerName !== undefined && !label(senderPartnerName)
    || (senderPartnerId === undefined) !== (senderPartnerName === undefined)) return;
  return { senderSessionId, ...(dispatchReceipt && { dispatchReceipt }), ...(senderSessionTitle !== undefined && { senderSessionTitle }),
    ...(senderPartnerId !== undefined && senderPartnerName !== undefined && { senderPartnerId, senderPartnerName }) };
}

export function pairedTaskMessageLabel(source: TaskMessageSource, zh: boolean): string | undefined {
  if (!source.senderDeviceId) return;
  if (!source.replyUnavailable) return zh ? "来自另一台电脑的任务" : "Task on another computer";
  if (source.groupReplyUnavailable) return zh ? "来自另一台电脑的群任务，无法回复原群" : "Group task on another computer · Replies to the group unavailable";
  return zh ? "来自另一台电脑的任务，未授权回传" : "Task on another computer · Reply access unavailable";
}

export function taskMessageSourceLabel(source: TaskMessageSource, zh: boolean): string {
  if (source.groupReply) {
    const { groupName, speakerName } = source.groupReply;
    return zh ? `来自群聊「${groupName}」 · ${speakerName}` : `From group ${groupName} · ${speakerName}`;
  }
  const paired = pairedTaskMessageLabel(source, zh);
  if (paired) return paired;
  const partner = source.senderPartnerName?.trim();
  const title = source.senderSessionTitle?.trim();
  const sender = partner ? zh ? `来自 Partner ${partner}` : `From Partner ${partner}`
    : title ? zh ? `来自任务${title}` : `From task ${title}` : zh ? "来自其他任务" : "From another task";
  if (!source.dispatchReceipt) return sender;
  const result = zh ? { received: "派单回执", done: "派单已完成", failed: "派单失败", blocked: "派单受阻" }
    : { received: "Task report", done: "Task completed", failed: "Task failed", blocked: "Task blocked" };
  return `${sender} · ${result[source.dispatchReceipt]}`;
}
