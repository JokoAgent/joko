import { richAnswerText } from "@joko/contracts";
import type { NativeSessionTreeNodeView, OperationApi, TimelineItemView } from "./model.js";
import { stripObjectiveVerdict } from "./objective-verdict.js";
import { isInternalContinuationTimelineItem } from "./runtime-recovery.js";
import { visibleSelectionQuoteMessageText } from "./selection-quote.js";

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
      return referencedNativeMessageText(tree.roots, target.messageId, mode);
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
  const text = item.text ?? "";
  if (mode === "body") return text.trim() || null;
  if (item.kind === "assistant") return assistantLabel(text);
  return visibleSelectionQuoteMessageText(text, item.quotesEncoded === true).trim()
    || item.attachments?.map(file => file.fileName || file.title).filter(Boolean).join(" · ") || null;
}

function assistantLabel(text: string): string | null {
  return richAnswerText(stripObjectiveVerdict(text)).trim() || null;
}

function referencedNativeMessageText(
  roots: readonly NativeSessionTreeNodeView[],
  messageId: string,
  mode: "body" | "label"
): string | null {
  const queue = [...roots];
  let found: NativeSessionTreeNodeView | undefined;
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.id === messageId && node.kind === "message" && (node.role === "user" || node.role === "assistant")) {
      if (found !== undefined) return null;
      found = node;
    }
    queue.unshift(...node.children);
  }
  if (mode === "label" && found?.role === "assistant") return assistantLabel(found.text);
  return found?.text.trim() || null;
}
