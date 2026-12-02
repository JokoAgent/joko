import { partnerMutationWasRejected } from "./partner-autonomy.js";
import type { PartnerNetworkMessage } from "./gen/joko/v1/partner_network_pb.js";
import { serializeLocalReceipt } from "./local-receipt-lock.js";
import type { PartnerNetworkOutboxStorage } from "./partner-network-outbox.js";

export const partnerNetworkReactionChoices = [
  "👍", "❤️", "😂", "🎉", "👀", "🙏", "✅", "🤔", "🔥", "👏", "🚀", "💯",
  "😀", "😄", "😊", "😍", "🥰", "😎", "🤣", "😅", "🥹", "😭", "😮", "😱",
  "😢", "😡", "🤯", "😴", "🤦", "🤷", "👌", "🤝", "💪", "🙌", "👋", "✨"
] as const;
type Emoji = typeof partnerNetworkReactionChoices[number];
type Use = { emoji: Emoji; order: number };
function reactionUses(raw: string | null): Use[] {
  try {
    const data: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(data) ? data.filter(row => row && partnerNetworkReactionChoices.includes(row.emoji)
      && Number.isSafeInteger(row.order) && row.order > 0) : [];
  } catch { return []; }
}

/** Device-local six most recent acknowledged additions. Tap order survives reordered replies and windows. */
export class PartnerReactionRecents {
  readonly #key: string;
  #uses: Use[] = [];
  #clock = 0;
  choices: readonly Emoji[] = partnerNetworkReactionChoices.slice(0, 6);
  constructor(private readonly storage: PartnerNetworkOutboxStorage, scope: string, private readonly changed: () => void,
    private readonly lock = serializeLocalReceipt) { this.#key = "joko.group-reactions.v1:" + scope; }
  async load(): Promise<void> { await this.#update(); }
  reserve(emoji: string): (() => void) | undefined {
    const choice = partnerNetworkReactionChoices.find(value => value === emoji);
    if (!choice) return undefined;
    const tapped = Date.now(), cursor = this.#key + ":order";
    let order: number;
    const next = (previous: number) => this.#clock = Math.max(tapped, this.#clock + 1, (this.#uses[0]?.order ?? 0) + 1,
      Number.isSafeInteger(previous) && previous < Number.MAX_SAFE_INTEGER ? previous + 1 : 0);
    const reserved = this.lock(this.#key, async () => {
      order = next(Number(await this.storage.getItem(cursor))); await this.storage.setItem(cursor, String(order));
    }).catch(() => { order ??= next(0); });
    return () => { void reserved.then(() => this.#update({ emoji: choice, order })); };
  }
  async #update(use?: Use): Promise<void> {
    const merge = (rows: readonly Use[]) => {
      const sorted = [...this.#uses, ...rows, ...(use ? [use] : [])].sort((a, b) => b.order - a.order);
      this.#uses = sorted.filter((row, i) => sorted.findIndex(other => other.emoji === row.emoji) === i).slice(0, 6);
      const choices = [...new Set([...this.#uses.map(row => row.emoji), ...partnerNetworkReactionChoices])].slice(0, 6);
      if (choices.some((emoji, i) => emoji !== this.choices[i])) { this.choices = choices; this.changed(); }
    };
    await this.lock(this.#key, async () => {
      merge(reactionUses(await this.storage.getItem(this.#key)));
      if (use) await this.storage.setItem(this.#key, JSON.stringify(this.#uses));
    }).catch(() => merge([]));
  }
}

type Message = Pick<PartnerNetworkMessage, "id" | "reactions">;
type Request = { operationId: string; emoji: string; messageId: string; add: boolean };
type Pending = { request: Request; desired: boolean; state: "sending" | "unknown" | "accepted"; since: number; onAdded?: () => void };

/** One room membership. The caller supplies its connection and cancels writes when it retires. */
export class PartnerNetworkReactions {
  readonly #pending = new Map<string, Pending>();
  constructor(readonly selfId: string, private readonly newId: () => string, private readonly changed: () => void,
    private readonly recents?: PartnerReactionRecents) {}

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
    const onAdded = desired ? this.recents?.reserve(emoji) : undefined;
    let entry = this.#pending.get(key);
    if (entry?.state === "sending") { entry.desired = desired; entry.onAdded = onAdded; this.changed(); return false; }
    if (!entry || entry.state === "accepted") {
      entry = { request: { messageId: message.id, emoji, add: desired, operationId: this.newId() }, desired, state: "sending", since: Date.now() };
      this.#pending.set(key, entry);
    }
    entry.state = "sending"; entry.desired = desired; entry.onAdded = onAdded; this.changed();
    try {
      for (;;) {
        await send(entry.request);
        if (entry.desired === entry.request.add) break;
        entry.request = { ...entry.request, add: entry.desired, operationId: this.newId() };
      }
      entry.state = "accepted"; entry.since = Date.now();
      if (entry.request.add) entry.onAdded?.();
      return true;
    } catch (reason) {
      if (partnerMutationWasRejected(reason)) this.#pending.delete(key);
      else entry.state = "unknown";
      throw reason;
    } finally { this.changed(); }
  }
}
