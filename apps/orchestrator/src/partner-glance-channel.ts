import { isInternalContinuation } from "@joko/core";
import type { OperationalStore } from "@joko/store";

export interface PartnerChannelSource {
  readonly partnerId: string; readonly sessionId: string; readonly targetId: string; readonly generation: number;
  readonly connectionKey: string; readonly bindingKey: string; readonly displayName: string; readonly title: string;
  readonly installationId?: string;
  // Never infer user text from a wrapped provider prompt or a native echo.
  readonly userText: (runId: string) => string | undefined;
}

export function readChannelMessages(store: OperationalStore, source: PartnerChannelSource, beforeCursor?: bigint) {
  if (beforeCursor !== undefined && (beforeCursor < 1n || beforeCursor > 0x7fff_ffff_ffff_ffffn)) throw new Error("Invalid channel cursor.");
  const events = store.listEvents({ sessionId: source.sessionId, activeNativeTimeline: true, messageCompleteOnly: true,
    order: "desc", beforeCursor, limit: 51 });
  const messages: { cursor: bigint; sentAt: number; assistant: boolean; text: string; truncated: boolean }[] = [];
  for (const event of events.slice(0, 50)) {
    const message = event.payload;
    if (event.generation !== source.generation || event.targetId !== source.targetId || message.type !== "message_complete"
      || isInternalContinuation(message) || message.partnerPrivateOrigin || message.taskMessageOrigin || message.collaborationReportOrigin
      || message.partnerPackageOpening || message.automationOrigin || message.inputDelivery === "scheduler") continue;
    const assistant = message.role === "assistant";
    const text = (assistant ? message.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("\n")
      : event.runId && source.userText(event.runId))?.trim();
    if (!text) continue;
    const excerpt = text.slice(0, 4096).replace(/[\uD800-\uDBFF]$/u, "");
    messages.push({ cursor: event.globalCursor, sentAt: event.emittedAt, assistant, text: excerpt, truncated: excerpt.length < text.length });
  }
  return { messages: messages.reverse(), nextBeforeCursor: events.length > 50 ? events[49]!.globalCursor : undefined };
}
