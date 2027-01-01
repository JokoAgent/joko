import { create } from "@bufbuild/protobuf";
import { PartnerNetworkSnapshotSchema, type GetPartnerNetworkResponse, type PartnerNetworkSnapshot } from "./gen/joko/v1/partner_network_pb.js";
import { mergePartnerNetworkPlans } from "./partner-network.js";

export type PartnerNetworkReadingMove = "refresh" | "next" | "latest";
export type PartnerNetworkReadingWindow = { readonly after: readonly bigint[]; readonly next?: bigint };
type Page = { fromUnread?: boolean; afterSequence?: bigint; beforeSequence?: bigint };

/** A forward window never silently falls back to the tail. Keep its original
 * cursors when polling so deletions, changed plans and failures refresh too. */
export async function readPartnerNetworkWindow(
  get: (page: Page) => Promise<GetPartnerNetworkResponse>,
  previous: PartnerNetworkReadingWindow | undefined, move: PartnerNetworkReadingMove, resume: boolean, before?: bigint, threadRootId = ""
) {
  if (before !== undefined) {
    const page = await get({ beforeSequence: before });
    return { snapshot: page.snapshot, localTasks: page.localTasks, window: previous };
  }
  const after = move === "latest" ? [] : [...previous?.after ?? []];
  if (move === "next" && previous?.next !== undefined) after.push(previous.next);
  const responses = after.length ? await Promise.all(after.map(afterSequence => get({ afterSequence })))
    : [await get(!previous && move !== "latest" && resume ? { fromUnread: true } : {})];
  const denied = responses.find(page => page.snapshot?.room?.availability === "denied");
  if (denied) return { snapshot: denied.snapshot, localTasks: [], window: undefined };
  const localTasks = responses.at(-1)?.localTasks ?? [];
  const first = responses[0]?.snapshot, last = responses.at(-1)?.snapshot;
  if (!first?.room || !last?.room) throw new Error("Missing conversation page.");
  if (!after.length && first.readingAfterSequence !== undefined) after.push(first.readingAfterSequence);
  if (!after.length) return { snapshot: first, localTasks, window: { after } };
  const original = first.room;
  for (const [index, response] of responses.entries()) {
    const page = response.snapshot, cursor = after[index]!;
    if (!page?.room || page.room.id !== original.id || page.room.joinId !== original.joinId || page.room.hostServerId !== original.hostServerId
      || page.room.selfId !== original.selfId || page.readingAfterSequence !== cursor
      || index > 0 && responses[index - 1]!.snapshot?.nextAfterSequence !== cursor
      || threadRootId && (page.messages[0]?.id !== threadRootId || page.messages[0].threadRootId || page.messages[0].sequence > cursor)
      || page.messages.slice(threadRootId ? 1 : 0).some((message, i, rows) =>
        message.threadRootId !== threadRootId || message.sequence <= (rows[i - 1]?.sequence ?? cursor))
      || page.nextAfterSequence !== undefined && page.nextAfterSequence !== page.messages.at(-1)?.sequence) {
      throw new Error("Inconsistent conversation page.");
    }
  }
  const pages = responses.map(response => response.snapshot!);
  const snapshot = create(PartnerNetworkSnapshotSchema, { ...last, hasMore: first.hasMore, readingAfterSequence: first.readingAfterSequence,
    messages: pages.flatMap((page, index) => threadRootId && index ? page.messages.slice(1) : page.messages), plans: mergePartnerNetworkPlans(pages.flatMap(page => page.plans)) });
  return { snapshot, localTasks, window: { after, next: last.nextAfterSequence } };
}

/** Freeze the divider at entry, before a later poll or read receipt changes the cursor. */
export function partnerNetworkUnreadEntry(snapshot: PartnerNetworkSnapshot) {
  const room = snapshot.room;
  if (!room?.unreadCount) return;
  let earlier = snapshot.hasMore && room.readSequence > 0n;
  for (const message of snapshot.messages) {
    if (message.threadRootId || message.deleted) continue;
    if (message.kind !== "member-joined" && message.authorId !== room.selfId && message.sequence > room.readSequence) {
      return earlier ? message.id : undefined;
    }
    earlier = true;
  }
}
