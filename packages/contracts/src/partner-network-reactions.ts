import { partnerMutationWasRejected } from "./partner-autonomy.js";
import type { PartnerNetworkMessage } from "./gen/joko/v1/partner_network_pb.js";

export const partnerNetworkReactionChoices = [
  "👍", "❤️", "😂", "🎉", "👀", "🙏", "✅", "🤔", "🔥", "👏", "🚀", "💯",
  "😀", "😄", "😊", "😍", "🥰", "😎", "🤣", "😅", "🥹", "😭", "😮", "😱",
  "😢", "😡", "🤯", "😴", "🤦", "🤷", "👌", "🤝", "💪", "🙌", "👋", "✨"
] as const;
type Message = Pick<PartnerNetworkMessage, "id" | "reactions">;
type Request = { operationId: string; emoji: string; messageId: string; add: boolean };
type Pending = { request: Request; desired: boolean; state: "sending" | "unknown" | "accepted"; since: number };

/** One room membership. The caller supplies its connection and cancels writes when it retires. */
export class PartnerNetworkReactions {
  readonly #pending = new Map<string, Pending>();
  constructor(readonly selfId: string, private readonly newId: () => string, private readonly changed: () => void) {}

  view(message: Message): { emoji: string; actorIds: string[] }[] {
    let rows = message.reactions.map(({ emoji, actorIds }) => ({ emoji, actorIds }));
    for (const { request, desired, state } of this.#pending.values()) {
      if (request.messageId !== message.id || state === "unknown") continue;
      const current = rows.find(row => row.emoji === request.emoji);
      if ((current?.actorIds.includes(this.selfId) ?? false) === desired) continue;
      const others = current?.actorIds.filter(id => id !== this.selfId) ?? [];
      const actorIds = desired ? [...others, this.selfId] : others;
      rows = current ? rows.map(row => row === current ? { ...row, actorIds } : row).filter(row => row.actorIds.length)
        : [...rows, { emoji: request.emoji, actorIds }];
    }
    return rows;
  }

  reconcile(messages: readonly Message[]): void {
    let updated = false;
    for (const [key, pending] of this.#pending) {
      if (pending.state === "sending") continue;
      const { messageId, emoji, add } = pending.request;
      const message = messages.find(row => row.id === messageId);
      const observed = message?.reactions.some(row => row.emoji === emoji && row.actorIds.includes(this.selfId));
      if (observed === add || (pending.state === "accepted" && Date.now() - pending.since >= 15_000)) {
        this.#pending.delete(key); updated = true;
      }
    }
    if (updated) this.changed();
  }

  async toggle(message: Message, emoji: string, send: (request: Request) => Promise<void>): Promise<boolean> {
    const key = JSON.stringify([message.id, emoji]);
    const desired = !this.view(message).some(row => row.emoji === emoji && row.actorIds.includes(this.selfId));
    let entry = this.#pending.get(key);
    if (entry?.state === "sending") { entry.desired = desired; this.changed(); return false; }
    if (!entry || entry.state === "accepted") {
      entry = { request: { messageId: message.id, emoji, add: desired, operationId: this.newId() }, desired, state: "sending", since: Date.now() };
      this.#pending.set(key, entry);
    }
    entry.state = "sending"; entry.desired = desired; this.changed();
    try {
      for (;;) {
        await send(entry.request);
        if (entry.desired === entry.request.add) break;
        entry.request = { ...entry.request, add: entry.desired, operationId: this.newId() };
      }
      entry.state = "accepted"; entry.since = Date.now(); return true;
    } catch (reason) {
      if (partnerMutationWasRejected(reason)) this.#pending.delete(key);
      else entry.state = "unknown";
      throw reason;
    } finally { this.changed(); }
  }
}
