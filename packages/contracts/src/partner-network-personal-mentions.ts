import type { PartnerNetworkMessage, PartnerNetworkMention, PartnerNetworkRoom, PartnerNetworkSnapshot } from "./gen/joko/v1/partner_network_pb.js";
import { partnerMutationWasRejected } from "./partner-autonomy.js";

export function partnerNetworkMentionPreview(text: string): string {
  const clean = text.split(/\r?\n/u).map(line => line.replace(/^\s*(?:(?:#{1,6}|>|[-+*]|\d+\.)\s+)+/u, "")
    .replace(/(`+)(.+?)\1|!?\[([^\]]*)\]\([^)]*\)|\*\*|__|~~/gu, (_match, _ticks, code, label) => code ?? label ?? ""))
    .join(" ").replace(/\s+/gu, " ").trim();
  const chars = Array.from(clean);
  return chars.length > 240 ? chars.slice(0, 239).join("").trimEnd() + "…" : clean;
}

export function readablePartnerMention(top: number, height: number, viewportHeight: number) {
  const visible = Math.min(top + height, viewportHeight) - Math.max(top, 0);
  return height > 0 && viewportHeight > 0 && visible >= .6 * Math.min(height, viewportHeight);
}

/** Signed movement within the timeline. A tall original only needs to cover
 * the viewport. Ignore sub-pixel jitter at either edge. */
export function partnerMentionRevealDelta(top: number, height: number, viewportHeight: number) {
  if (![top, height, viewportHeight].every(Number.isFinite) || height <= 0 || viewportHeight <= 0) return;
  const bottom = top + height - viewportHeight;
  if (top < -.5 && bottom < -.5) return Math.max(top, bottom);
  if (top > .5 && bottom > .5) return Math.min(top, bottom);
  return 0;
}

interface Pointer { messageId: string; revision: number }
type ReadRequest = { roomId: string; joinId: string; action: "mark-mentions-read"; operationId: string; seenMentions: Pointer[] };
interface MentionApi {
  getPartnerNetwork(request: { roomId: string; joinId: string; mentionQuery: { history: boolean; beforeSequence?: bigint } }
    | { roomId: string; joinId: string; threadRootId: string; afterSequence: bigint },
    options: { signal: AbortSignal }): Promise<{ snapshot?: PartnerNetworkSnapshot }>;
  managePartnerNetwork(request: ReadRequest, options: { signal: AbortSignal }): Promise<{ room?: PartnerNetworkRoom }>;
}
function sameMember(room: PartnerNetworkRoom, current?: PartnerNetworkRoom) {
  return current?.id === room.id && current.hostServerId === room.hostServerId && current.selfId === room.selfId
    && current.joinId === room.joinId && current.availability === "available" && current.state !== "dissolved"
    && current.members.some(member => member.id === room.selfId && member.kind === "human" && member.state === "joined");
}
const key = (pointer: Pointer) => pointer.messageId + ":" + pointer.revision;

interface HintVisit {
  scope: string;
  persistent: boolean;
  source?: string;
  batch: PartnerNetworkMention[];
  timer?: ReturnType<typeof setTimeout>;
}
const dismissed = new Map<string, Set<string>>();
function dismiss(scope: string, batch: PartnerNetworkMention[]) {
  const ids = dismissed.get(scope) ?? new Set<string>();
  for (const item of batch) ids.add(item.messageId);
  dismissed.delete(scope);
  dismissed.set(scope, ids);
  if (dismissed.size > 200) dismissed.delete(dismissed.keys().next().value!);
}

/** The list and the timeline share a queue scoped to one authenticated room visit. */
export class PartnerMentionInbox {
  #page = 0;
  #waiting = new Map<string, Pointer>();
  #confirmed = new Set<string>();
  #batch?: ReadRequest;
  #member?: PartnerNetworkRoom;
  open = false;
  history = false;
  loading = false;
  saving = false;
  loadFailed = false;
  readFailed = false;
  items: PartnerNetworkMention[] = [];
  original?: PartnerNetworkMessage | "loading" | "unavailable";
  before?: bigint;
  constructor(private readonly api: MentionApi, private readonly signal: AbortSignal, private readonly newId: () => string,
    private readonly update: () => void, private readonly refresh: () => void) {}

  #visit?: HintVisit;

  // Dismissing an attention hint affects this device's presentation alone.
  // The host still owns unread state. The list and the timeline stay usable.
  enterHints(scope: string, persistent: boolean) {
    const visit: HintVisit = { scope, persistent, batch: [] };
    this.#visit = visit;
    return () => {
      clearTimeout(visit.timer);
      if (this.#visit === visit) this.#visit = undefined;
      if (!persistent && visit.batch.length) queueMicrotask(() => {
        // React may immediately remount effects for the same visit.
        if (this.#visit?.scope !== scope) dismiss(scope, visit.batch);
      });
    };
  }
  hint(scope: string) {
    const visit = this.#visit;
    if (!visit || visit.scope !== scope || this.signal.aborted) return;
    const target = visit.batch.at(-1);
    if (target) return { count: visit.batch.length, target };
  }
  dismissHint() {
    const visit = this.#visit;
    if (visit?.batch.length) {
      dismiss(visit.scope, visit.batch);
      this.#setBatch(visit, []);
    }
  }
  #setBatch(visit: HintVisit, items: PartnerNetworkMention[]) {
    const seen = dismissed.get(visit.scope);
    const fresh = items.filter(item => item.unread && !this.#confirmed.has(key(item)) && !seen?.has(item.messageId));
    if (visit.batch.length === fresh.length && fresh.every((item, index) => key(item) === key(visit.batch[index]!))) return;
    clearTimeout(visit.timer);
    visit.batch = fresh;
    if (fresh.length && !visit.persistent) {
      visit.timer = setTimeout(() => {
        if (this.#visit === visit && visit.batch === fresh && !this.signal.aborted) this.dismissHint();
      }, 4000);
    }
    this.update();
  }
  async syncHints(room: PartnerNetworkRoom, page?: PartnerNetworkSnapshot["personalMentions"]) {
    const visit = this.#visit;
    if (!visit || this.signal.aborted) return;
    if (!page || !sameMember(room, room)) {
      visit.source = undefined;
      this.#setBatch(visit, []);
      return;
    }
    const source = JSON.stringify([page.unreadCount, page.nextBeforeSequence?.toString(), ...page.items.map(key)]);
    if (visit.source === source) return;
    visit.source = source;
    const current = () => this.#visit === visit && visit.source === source && !this.signal.aborted;
    try {
      const mentions = new Map<string, PartnerNetworkMention>();
      let cursor = this.#append(mentions, page, false);
      while (cursor !== undefined) {
        const { snapshot } = await this.api.getPartnerNetwork({ roomId: room.id, joinId: room.joinId,
          mentionQuery: { history: false, beforeSequence: cursor } }, { signal: this.signal });
        if (!current()) return;
        if (!sameMember(room, snapshot?.room) || !snapshot?.personalMentions) throw new Error();
        cursor = this.#append(mentions, snapshot.personalMentions, false, cursor);
      }
      this.#setBatch(visit, [...mentions.values()]);
    } catch {
      if (!current()) return;
      visit.source = undefined;
      this.#setBatch(visit, []);
    }
  }
  #append(items: Map<string, PartnerNetworkMention>, page: NonNullable<PartnerNetworkSnapshot["personalMentions"]>,
    history: boolean, cursor?: bigint) {
    if (page.items.length > 100) throw new Error();
    let sequence = cursor;
    for (const item of page.items) {
      if (!item.messageId || !item.revision || item.sequence <= 0n || sequence !== undefined && item.sequence >= sequence
        || !history && !item.unread || items.has(item.messageId)) throw new Error();
      sequence = item.sequence;
      if (!this.#confirmed.has(key(item))) items.set(item.messageId, item);
      else if (history) items.set(item.messageId, { ...item, unread: false });
    }
    if (page.nextBeforeSequence !== undefined && (!page.items.length || page.nextBeforeSequence !== sequence)) throw new Error();
    return page.nextBeforeSequence;
  }

  close() {
    this.#page++;
    this.open = false;
    this.original = undefined;
    this.items = [];
    this.loading = false;
    this.loadFailed = false;
    this.before = undefined;
    this.update();
  }
  async show(room: PartnerNetworkRoom, history = false, before?: bigint) {
    if (this.signal.aborted || !sameMember(this.#member ?? room, room)) return;
    this.#member = room;
    const generation = ++this.#page;
    this.open = true;
    this.original = undefined;
    this.history = history;
    this.loading = true;
    this.loadFailed = false;
    if (before === undefined) { this.items = []; this.before = undefined; }
    this.update();
    try {
      const items = new Map(this.items.map(item => [item.messageId, item]));
      let cursor = before;
      do {
        const { snapshot } = await this.api.getPartnerNetwork({ roomId: room.id, joinId: room.joinId,
          mentionQuery: { history, beforeSequence: cursor } }, { signal: this.signal });
        if (this.signal.aborted || generation !== this.#page) return;
        const page = snapshot?.personalMentions;
        if (!sameMember(room, snapshot?.room) || !page) throw new Error();
        cursor = this.#append(items, page, history, cursor);
      } while (!history && cursor !== undefined);
      this.items = [...items.values()];
      this.before = cursor;
    } catch {
      if (!this.signal.aborted && generation === this.#page) this.loadFailed = true;
    } finally {
      if (!this.signal.aborted && generation === this.#page) { this.loading = false; this.update(); }
    }
  }

  backToList() {
    this.#page++;
    this.original = undefined;
    this.update();
  }

  async loadOriginal(room: PartnerNetworkRoom, item: PartnerNetworkMention) {
    if (!this.history || !this.open || this.signal.aborted || !this.#member || !sameMember(this.#member, room)
      || !this.items.includes(item)) return;
    const generation = ++this.#page;
    this.loading = false;
    this.original = "loading";
    this.update();
    try {
      const afterSequence = item.sequence - 1n;
      const { snapshot } = await this.api.getPartnerNetwork({ roomId: room.id, joinId: room.joinId,
        threadRootId: item.threadRootId, afterSequence }, { signal: this.signal });
      if (this.signal.aborted || generation !== this.#page) return;
      const source = snapshot?.messages.find(row => row.id === item.messageId);
      this.original = sameMember(room, snapshot?.room) && snapshot?.readingAfterSequence === afterSequence
        && source?.threadRootId === item.threadRootId && source.sequence === item.sequence ? source : "unavailable";
    } catch {
      if (this.signal.aborted || generation !== this.#page) return;
      this.original = "unavailable";
    }
    this.update();
  }

  mark(room: PartnerNetworkRoom, seen: readonly Pointer[]) {
    if (this.signal.aborted || !sameMember(this.#member ?? room, room)) return;
    this.#member = room;
    for (const { messageId, revision } of seen) {
      const pointer = { messageId, revision };
      if (!this.#confirmed.has(key(pointer))) this.#waiting.set(key(pointer), pointer);
    }
    if (!this.readFailed) return this.flush();
  }

  async flush() {
    const room = this.#member;
    if (!room || this.saving || this.signal.aborted || !this.#waiting.size) return;
    this.saving = true;
    this.readFailed = false;
    this.update();
    try {
      while (this.#waiting.size && !this.signal.aborted) {
        const batch: ReadRequest = this.#batch ?? { roomId: room.id, joinId: room.joinId, action: "mark-mentions-read",
          operationId: this.newId(), seenMentions: [...this.#waiting.values()].slice(0, 100) };
        this.#batch = batch;
        const result = await this.api.managePartnerNetwork(batch, { signal: this.signal });
        if (this.signal.aborted) return;
        if (!sameMember(room, result.room)) throw new Error();
        for (const pointer of batch.seenMentions) {
          this.#waiting.delete(key(pointer));
          this.#confirmed.add(key(pointer));
        }
        if (this.#visit) this.#setBatch(this.#visit, this.#visit.batch);
        this.items = this.items.flatMap(item => !this.#confirmed.has(key(item)) ? [item] : this.history ? [{ ...item, unread: false }] : []);
        this.#batch = undefined;
      }
    } catch (error) {
      if (this.signal.aborted) return;
      if (partnerMutationWasRejected(error)) {
        for (const pointer of this.#batch?.seenMentions ?? []) this.#waiting.delete(key(pointer));
        this.#batch = undefined;
        if (this.open) void this.show(room, this.history);
      }
      this.readFailed = true;
    } finally {
      if (!this.signal.aborted) { this.saving = false; this.update(); this.refresh(); }
    }
  }

  retry(room: PartnerNetworkRoom) {
    if (!sameMember(this.#member ?? room, room)) return;
    if (this.#waiting.size) return this.flush();
    this.readFailed = false;
    return this.show(room, this.history);
  }
}

/** A read requires one uninterrupted interval on the same visible message revision. */
export class PartnerMentionExposure {
  #since = new Map<string, number>();
  sample(rows: readonly PartnerNetworkMessage[], visible: (message: PartnerNetworkMessage) => boolean, now: number) {
    const next = new Map<string, number>();
    const seen: Pointer[] = [];
    for (const message of rows) {
      if (message.deleted || !message.unreadMention || !visible(message)) continue;
      const pointer = { messageId: message.id, revision: message.revision };
      const start = this.#since.get(key(pointer)) ?? now;
      if (now - start >= 800) { seen.push(pointer); next.set(key(pointer), Infinity); }
      else next.set(key(pointer), start);
    }
    this.#since = next;
    return seen;
  }
  nextCheck(now: number) {
    let next = Infinity;
    for (const start of this.#since.values()) next = Math.min(next, start + 800);
    return Number.isFinite(next) ? Math.max(0, Math.ceil(next - now)) : undefined;
  }
  reset() { this.#since.clear(); }
}
