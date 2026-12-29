import { Buffer } from "node:buffer";

import type { MessagingAddress } from "../types.js";
import type { FeishuService } from "./model.js";

const ATTACHMENT_PREFIX = "feishu-attachment:";
export const FEISHU_DIRECT_ROOT_PREFIX = "dm-root:";

/** Before the first reply there is no provider thread ID. Keep the immutable
 * root and chat together for the entire lifetime of the direct conversation. */
export function feishuDirectRoot(value: string | null): { messageId: string; chatId: string } | undefined {
  if (!value || value.length > 512) return;
  const match = /^dm-root:(om_[A-Za-z0-9_-]+):(oc_[A-Za-z0-9_-]+)$/u.exec(value);
  return match ? { messageId: match[1]!, chatId: match[2]! } : undefined;
}

export function feishuAddress(input: {
  readonly service: FeishuService;
  readonly connectionId: string;
  readonly providerConversationId: string;
  readonly providerThreadId?: string | null;
  readonly group: boolean;
}): MessagingAddress {
  return {
    channel: input.service,
    connectionId: requiredFeishuIdentifier(input.connectionId, "connection", 256),
    providerConversationId: requiredFeishuIdentifier(input.providerConversationId, "conversation", 512),
    providerThreadId: input.providerThreadId === undefined || input.providerThreadId === null
      ? null
      : requiredFeishuIdentifier(input.providerThreadId, "thread", 512),
    conversationKind: input.group ? "group" : "direct"
  };
}

export function feishuAttachmentCoordinate(messageId: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0 || index > 100) throw new Error("Feishu attachment index is invalid.");
  const encoded = Buffer.from(requiredFeishuIdentifier(messageId, "message", 512), "utf8").toString("base64url");
  return `${ATTACHMENT_PREFIX}${encoded}:${index}`;
}

export function requiredFeishuIdentifier(value: string, label: string, maximum = 512): string {
  const normalized = value.trim();
  if (normalized.length < 1 || normalized.length > maximum || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw new Error(`Feishu ${label} identifier is invalid.`);
  }
  return normalized;
}

export function isFeishuPathSegment(value: string): boolean {
  return value.length <= 512 && /^[A-Za-z0-9._-]+$/u.test(value) && value !== "." && value !== "..";
}

/** The SDK substitutes Path values into the URL template. Keep them to one segment. */
export function feishuPathSegment(value: string, label: string): string {
  const identifier = requiredFeishuIdentifier(value, label);
  if (!isFeishuPathSegment(identifier)) throw new Error(`Feishu ${label} identifier is invalid.`);
  return encodeURIComponent(identifier);
}
