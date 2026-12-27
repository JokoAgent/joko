import type { PartnerNetworkMessage as Message, PartnerNetworkSnapshot } from "@joko/contracts";
import { networkReplyThread } from "@joko/store";

const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 16_000;
const MAX_TOTAL_CHARS = 32_000;

function body(message: Message) {
  if (message.kind === "thread-share") return "Thread reply reference: " + message.threadShareId;
  return message.text.replace(/\r\n?/gu, "\n").trim() || message.task?.title || message.attachments.map(item => item.name).join(", ");
}

function excerpt(message: Message, limit: number) {
  const text = body(message);
  const end = (text.codePointAt(limit - 1) ?? 0) > 0xffff ? limit - 1 : limit;
  const prefix = text.slice(0, end);
  const truncated = text.length > prefix.length;
  const hint = truncated ? "\n…[truncated, use read_group_messages with message_ids: " + JSON.stringify([message.id]) + "]" : "";
  return { length: prefix.length, row: { id: message.id, authorId: message.authorId, authorName: message.authorName,
    topicTitle: message.topicTitle, text: prefix + hint, truncated } };
}

/** Only the first turn sees the root. Give it space before filling the remaining budget newest first. */
export function groupAssistantContext(snapshot: PartnerNetworkSnapshot, source: Message, through: bigint,
  answeredHere: (originalId: string) => boolean) {
  const thread = networkReplyThread(source);
  const earlier = snapshot.messages.filter(row => row.id !== source.id && !row.deleted && row.sequence < source.sequence
    && (!row.kind || ["message", "task", "thread-share"].includes(row.kind)));
  const quote = earlier.find(row => row.id === source.quoteId &&
    (row.threadRootId === source.threadRootId || row.id === source.threadRootId && !row.threadRootId));
  const root = through === 0n && thread && thread !== source.id
    ? earlier.find(row => row.id === thread && !row.threadRootId) : undefined;
  const recent = thread === source.id ? [] : earlier.filter(row => {
    if (row.threadRootId !== thread || row.sequence <= through) return false;
    const original = snapshot.assistantReplySources[row.id];
    return !original || row.authorId !== snapshot.room?.assistantId || !answeredHere(original);
  }).sort((a, b) => Number(a.sequence - b.sequence));

  type Row = ReturnType<typeof excerpt>["row"];
  const messages: Row[] = [];
  let remaining = MAX_TOTAL_CHARS;
  const include = (message: Message) => {
    const clipped = excerpt(message, Math.min(remaining, MAX_MESSAGE_CHARS));
    if (!clipped.length) return;
    remaining -= clipped.length;
    return clipped.row;
  };
  const first = root && include(root);
  const window = recent.slice(-(MAX_MESSAGES - (first ? 1 : 0)));
  let earlierOmitted = window.length < recent.length;
  for (const message of [...window].reverse()) {
    if (!remaining) { earlierOmitted = true; break; }
    const row = include(message);
    if (row) messages.push(row);
    else if (body(message)) earlierOmitted = true;
  }
  if (first) messages.push(first);
  messages.reverse();
  const quoted = quote && !messages.some(row => row.id === quote.id && !row.truncated)
    ? excerpt(quote, MAX_MESSAGE_CHARS).row : undefined;

  // Explicit files take precedence. Attachment selection is bounded by the visible rows,
  // independently of the character budget. It never follows a shared thread pointer.
  const background = [...(root ? [root] : []), ...window].filter(row => row !== quote);
  const inputs = [source, ...(quote ? [quote] : []), ...background];
  const originals = new Map(inputs.map(row => [row.id, row]));
  if (originals.size !== inputs.length) throw new Error("Ambiguous group message identity.");
  return {
    inputs, originals,
    data: { threadRootId: thread, firstTurn: through === 0n, earlierOmitted, quoted, messages }
  };
}

/** Recheck both the frozen page and the current authority. Never consult another room or a newer page. */
export function readAssistantMessages(source: Message, originals: ReadonlyMap<string, Message>,
  snapshot: PartnerNetworkSnapshot, ids: readonly string[]) {
  const current = (id: string) => {
    const before = originals.get(id);
    const matches = snapshot.messages.filter(message => message.id === id);
    const row = matches[0];
    if (!before || matches.length !== 1 || !row || row.deleted || row.sequence !== before.sequence ||
      row.authorId !== before.authorId || row.threadRootId !== before.threadRootId || row.kind !== before.kind ||
      row.topicRoot !== before.topicRoot || row.replyInThread !== before.replyInThread || row.quoteId !== before.quoteId ||
      row.authorName !== before.authorName || row.topicTitle !== before.topicTitle || row.threadShareId !== before.threadShareId ||
      row.text !== before.text || body(row) !== body(before)) {
      throw new Error("The requested group message is unavailable.");
    }
    return row;
  };
  current(source.id);
  return { messages: ids.map(id => {
    const row = current(id);
    return { id, authorId: row.authorId, authorName: row.authorName, topicTitle: row.topicTitle, text: body(row) };
  }) };
}
