import type { GetPartnerNetworkResponse, PartnerNetworkMessage, PartnerNetworkReadingWindow, PartnerNetworkRoom, PartnerNetworkSnapshot } from "@joko/contracts";

export type MobileRoomPosition = {
  owner: string;
  id: string;
  offset: number;
  reading?: PartnerNetworkReadingWindow;
  pages: bigint[];
  unread?: string;
  opened?: bigint;
};

export function roomPositionOwner(owner: string, room: PartnerNetworkRoom): string {
  return JSON.stringify([owner, room.hostServerId, room.id, room.joinId, room.selfId]);
}

export const mobileGroupViewability = { itemVisiblePercentThreshold: 65, minimumViewTime: 250 } as const;

/** One mounted list only. A viewability callback alone does not establish
 * that the user reached the end of a long final message. */
export class MobileGroupViewport {
  readonly cells = new Map<string, { y: number; height: number }>();
  offset = 0;
  content = 0;
  height = 0;
  through?: bigint;

  get atEnd() {
    return this.height > 0 && this.content > 0 && this.content - this.offset - this.height < 48;
  }

  // An item taller than 100/65 of the viewport can never satisfy FlatList's
  // item percentage. Require its actual bottom and 65% of the viewport.
  oversized(id: string) {
    const height = this.cells.get(id)?.height;
    return !!height && this.height > 0 && height * mobileGroupViewability.itemVisiblePercentThreshold > this.height * 100;
  }

  exposesOversizedEnd(id: string) {
    const cell = this.cells.get(id);
    if (!cell || !this.atEnd || !this.oversized(id)) return false;
    const bottom = cell.y + cell.height;
    return bottom <= this.content && bottom <= this.offset + this.height
      && (bottom - this.offset) * 100 >= this.height * mobileGroupViewability.itemVisiblePercentThreshold;
  }
}

export class MobileNetworkViewport extends MobileGroupViewport {
  // An entry page can fit without scrolling. An explicit locate stays put
  // until a drag, except for a notification of the measured last message.
  held: false | "entry" | "locate" | { id: string; sequence: bigint } = false;
  firstVisible?: string;

  canFollow(tail: PartnerNetworkMessage) {
    if (!this.atEnd || this.held === "locate") return false;
    if (!this.held) return true;
    if (this.held === "entry") return this.content <= this.height;
    if (tail.id !== this.held.id || tail.sequence !== this.held.sequence || tail.unreadMention) return false;
    const cell = this.cells.get(tail.id);
    return !!cell && cell.height > 0 && cell.y >= this.offset && cell.y + cell.height <= this.offset + this.height;
  }

  anchor(fallback: string) {
    let first: { id: string; y: number } | undefined;
    for (const [id, cell] of this.cells) {
      if (cell.y + cell.height <= this.offset || cell.y >= this.offset + this.height) continue;
      if (!first || cell.y < first.y) first = { id, y: cell.y };
    }
    return { id: first?.id ?? this.firstVisible ?? fallback, offset: first ? first.y - this.offset : 0 };
  }
}

export function firstUnreadReply(rows: readonly PartnerNetworkMessage[], thread: string, self: string, through: bigint) {
  return rows.find(row => row.threadRootId === thread && row.sequence > through && row.authorId !== self
    && !row.deleted && (!row.kind || row.kind === "message" || row.kind === "capability-notice"));
}

/** Thread snapshots use beforeSequence, never a main-room forward cursor.
 * Keep intermediate pages off the screen until the original visit can commit. */
export async function readThreadEntry(
  first: PartnerNetworkSnapshot, thread: string, get: (before: bigint) => Promise<GetPartnerNetworkResponse>,
  current: () => boolean
) {
  const prior: GetPartnerNetworkResponse[] = [], cursors: bigint[] = [];
  const owner = first.room!, boundary = first.threadReadSequence;
  let page = first;
  if (boundary === undefined) return { prior, cursors };
  let stale = 0;
  while (page.hasMore && cursors.length < 4 && current()) {
    const floor = page.messages.find(row => row.threadRootId === thread)?.sequence;
    if (floor === undefined || floor <= boundary + 1n) break;
    const response = await get(floor);
    if (!current()) return;
    const next = response.snapshot;
    if (!next?.room || next.room.availability === "denied"
      || roomPositionOwner("", next.room) !== roomPositionOwner("", owner)) return { denied: true as const };
    const replies = next.messages.filter(row => row.id !== thread);
    if (replies.some(row => row.threadRootId !== thread)) return { denied: true as const };
    if (!replies.length || replies.some((row, i) => row.sequence >= floor || i > 0 && row.sequence <= replies[i - 1]!.sequence)) {
      if (++stale <= 2) continue;
      throw new Error("The topic history did not move to an earlier page.");
    }
    prior.push(response);
    cursors.push(floor);
    page = next;
  }
  return { prior, cursors };
}
