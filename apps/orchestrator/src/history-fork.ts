import { createHash } from "node:crypto";
import { redactSecrets, type MessageBlock, type SessionDescriptor } from "@joko/core";
import { StoreError, type OperationalStore } from "@joko/store";
import { visitActiveSessionTimelineEvents } from "./operational-pagination.js";
import { buildSessionHandoffText } from "./session-handoff-text.js";

export interface HistoryForkSource {
  readonly sessionId: string;
  readonly generation: number;
  readonly messageId: string;
  readonly eventId: string;
}

export interface HistoryForkMessage {
  readonly id: string;
  readonly at: number;
  readonly role: "user" | "assistant";
  readonly blocks: readonly MessageBlock[];
}

export function historyForkSourceScope(session: SessionDescriptor): string {
  return createHash("sha256").update(JSON.stringify([session.backendId, session.targetId, session.projectId, session.binding,
    session.permissionMode, session.planMode, session.worktree])).digest("hex");
}

export function readHistoryForkPrefix(store: OperationalStore, source: HistoryForkSource, busy: boolean) {
  const anchor = store.findVisibleSessionMessageOrigin({ sessionId: source.sessionId, eventId: source.eventId });
  if (anchor?.messageId !== source.messageId) throw new StoreError("The history fork message is no longer visible.");
  const messages: HistoryForkMessage[] = [];
  let selected: "user" | "assistant" | undefined, finished = false;
  const hash = createHash("sha256");
  visitActiveSessionTimelineEvents(store, source.sessionId, event => {
    if (finished) return;
    const row = event.payload;
    if (row.type !== "message_complete" || row.partnerPrivateOrigin || row.automaticContinuation || row.objectiveContinuation
      || row.inputHandoffContinuation || row.acceptedInput?.automaticContinuation || row.acceptedInput?.objectiveContinuation
      || row.acceptedInput?.inputHandoffContinuation) return;
    if (row.role === "user" && selected !== undefined) { finished = true; return; }
    if (event.id === source.eventId) selected = row.role;
    const blocks: MessageBlock[] = row.blocks.flatMap((block): MessageBlock[] => {
      if (block.kind === "text") return [{ kind: "text", text: redactSecrets(block.text) }];
      if (block.kind === "image") return [{ kind: "image", blob: block.blob, ...(block.alt ? { alt: redactSecrets(block.alt) } : {}) }];
      if (block.kind === "artifact") return [{ kind: "artifact", blob: block.blob, label: redactSecrets(block.label), ...(block.audioMetadata ? { audioMetadata: block.audioMetadata } : {}) }];
      return [];
    });
    const message = { id: event.id, at: event.emittedAt, role: row.role, blocks };
    hash.update(JSON.stringify(message)).update("\n");
    if (event.id === source.eventId && row.role === "user") { finished = true; return; }
    if (blocks.length) messages.push(message);
  });
  if (!selected || selected === "assistant" && !finished && busy) throw new StoreError("The history fork requires a settled visible message.");
  return { messages, digest: hash.digest("hex") };
}

export function historyForkHandoff(messages: readonly HistoryForkMessage[], sessionId: string, fromLabel: string, toLabel: string): string | undefined {
  if (!messages.length) return undefined;
  const rows = messages.map(message => ({ createdAt: message.at, role: message.role,
    content: message.blocks.map(block => block.kind === "text" ? block.text : block.kind === "image" ? "[Image attachment]" : block.kind === "artifact" ? `[Artifact: ${block.label}]` : "").join("\n") }));
  return buildSessionHandoffText(rows, { sessionId, fromLabel, toLabel, mode: "full" });
}
