import { richAnswerText } from "@joko/contracts";
import type { NativeSessionTreeNodeView, OperationApi, TimelineItemView } from "./model.js";
import { isInternalContinuationTimelineItem } from "./runtime-recovery.js";

export interface ReferencedMessage {
  readonly sessionId: string;
  readonly messageId?: string;
  readonly eventId?: string;
}

/** Never substitute native text for a link to a specific durable event. */
export async function readReferencedMessage(
  reader: Pick<OperationApi, "loadSessionTimelineAround" | "getSessionTree">,
  target: ReferencedMessage,
  mode: "body" | "label"
): Promise<string | null> {
  try {
    if (target.eventId !== undefined) {
      const around = await reader.loadSessionTimelineAround(target.sessionId, target.eventId, 160);
      return referencedTimelineText(around, target, mode);
    }
    if (target.messageId !== undefined) {
      const tree = await reader.getSessionTree(target.sessionId);
      return referencedNativeMessageText(tree.roots, target.messageId);
    }
  } catch {
    // The address stays usable when a historical message cannot be read.
  }
  return null;
}

export function referencedTimelineText(
  items: readonly TimelineItemView[],
  target: ReferencedMessage,
  mode: "body" | "label"
): string | null {
  if (target.messageId === undefined && target.eventId === undefined) return null;
  const matches = items.filter(item => (item.kind === "user" || item.kind === "assistant")
    && !isInternalContinuationTimelineItem(item) && !item.streaming
    && (target.messageId === undefined || item.id === target.messageId || (target.eventId === undefined && item.nativeEntryId === target.messageId))
    && (target.eventId === undefined || item.sourceEventId === target.eventId));
  if (matches.length !== 1) return null;
  const item = matches[0]!;
  const text = item.text?.trim() ?? "";
  if (mode === "body") return text || null;
  if (item.kind === "assistant") return richAnswerText(text).trim() || null;
  return text || item.attachments?.map(file => file.fileName || file.title).filter(Boolean).join(" · ") || null;
}

function referencedNativeMessageText(
  roots: readonly NativeSessionTreeNodeView[],
  messageId: string
): string | null {
  const queue = [...roots];
  let found: string | undefined;
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.id === messageId && node.kind === "message" && (node.role === "user" || node.role === "assistant")) {
      if (found !== undefined) return null;
      found = node.text.trim();
    }
    queue.unshift(...node.children);
  }
  return found || null;
}
