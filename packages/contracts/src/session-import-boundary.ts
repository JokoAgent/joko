import { MessageRole, type ExternalHistoryImportBoundaryEvent, type MessageStartedEvent } from "./gen/joko/v1/event_pb.js";
import type { InputContent } from "./gen/joko/v1/runtime_pb.js";

const REPLY_START = "<send_user_message_question_reply>\n";
const REPLY_END = "\n</send_user_message_question_reply>";
// Only this exact foreign wire suffix is metadata. Preserve any authored tail.
const DELAYED_REPLY_SUFFIX = "\n\n<cindy_question_context>\nThis is a delayed answer to an earlier question. Check the current task state and whether the question still applies before acting; do not repeat work already completed. This context is added by Cindy, not part of the user's answer or new authorization.\n</cindy_question_context>";

/** Project only the imported copy. Never replace the replayable event or grant input authority. */
export function sessionHistoryDisplayInput(message: MessageStartedEvent): InputContent | undefined {
  const input = message.userInput;
  if (!input || message.role !== MessageRole.USER || message.userInputAccepted || !message.externalCodexImport) return input;
  const textParts = input.parts.filter(part => part.content.case === "text");
  const text = textParts[0];
  if (textParts.length !== 1 || text?.content.case !== "text" || !text.content.value.startsWith(REPLY_START)) return input;
  const raw = text.content.value;
  const body = raw.endsWith(DELAYED_REPLY_SUFFIX) ? raw.slice(0, -DELAYED_REPLY_SUFFIX.length) : raw;
  if (!body.endsWith(REPLY_END)) return input;
  let replies: unknown;
  try { replies = JSON.parse(body.slice(REPLY_START.length, -REPLY_END.length)); }
  catch { return input; }
  if (!Array.isArray(replies) || replies.length === 0) return input;
  const paragraphs: string[] = [];
  for (const reply of replies) {
    if (typeof reply?.question !== "string" || typeof reply.answer !== "string") return input;
    const quote = "> " + reply.question.replaceAll("\n", "\n> ");
    paragraphs.push(reply.answer ? quote + "\n\n" + reply.answer : quote);
  }
  return { ...input, parts: input.parts.map(part => part === text
    ? { ...part, content: { case: "text" as const, value: paragraphs.join("\n\n") } } : part) };
}

export function sessionImportBoundaryCopy(locale: string, boundary: ExternalHistoryImportBoundaryEvent) {
  if (locale === "zh-CN") {
    if (!boundary.finished) return { title: `导入自 ${boundary.sourceLabel} 的对话记录` };
    return { title: "导入记录结束", detail: boundary.nativeSession ? "原生会话" : "通过上下文交接继续" };
  }
  if (!boundary.finished) return { title: `Conversation imported from ${boundary.sourceLabel}` };
  return { title: "End of imported history", detail: boundary.nativeSession ? "Native session" : "Continue with a context handoff" };
}
