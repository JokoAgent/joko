import { Code, ConnectError, type Client } from "@connectrpc/connect";
import type { PartnerNetworkRoom, PartnerNetworkService, ViewedPartnerGroup, ViewedPartnerGroupJournal,
  ViewedPartnerNetworkRoom } from "@joko/contracts";

type RoomReads = Pick<Client<typeof PartnerNetworkService>, "getPartnerNetwork" | "managePartnerNetwork">;

function assertRoomOwner(row: ViewedPartnerNetworkRoom, room: PartnerNetworkRoom | undefined): asserts room is PartnerNetworkRoom {
  if (room?.availability === "offline") throw new ConnectError("The original group host is offline.", Code.Unavailable);
  if (!room || room.id !== row.roomId || room.hostServerId !== row.hostServerId || room.joinId !== row.joinId
    || room.selfId !== row.readerId || room.state !== "active" || room.removedFromList || room.availability === "denied"
    || !room.members.some(member => member.id === row.readerId && member.state === "joined")) {
    throw new ConnectError("The original group membership changed.", Code.FailedPrecondition);
  }
}

export async function acknowledgeViewedPartnerRoom(api: RoomReads, row: ViewedPartnerNetworkRoom, signal: AbortSignal): Promise<void> {
  const route = { roomId: row.roomId, joinId: row.joinId, threadRootId: row.threadRootId };
  const throughSequence = BigInt(row.throughSequence);
  const read = async () => {
    const { snapshot } = await api.getPartnerNetwork(route, { signal });
    signal.throwIfAborted();
    const room = snapshot?.room;
    assertRoomOwner(row, room);
    if (throughSequence > room.latestSequence) throw new ConnectError("The original group view cursor is invalid.", Code.InvalidArgument);
    if (row.threadRootId !== "" && snapshot?.readerStateSupported !== true) {
      throw new ConnectError("The original group host cannot confirm this thread's read position.", Code.Unimplemented);
    }
    return row.threadRootId === "" ? room.readSequence : snapshot!.threadReadSequence;
  };
  if (await read() >= throughSequence) return;
  const { room } = await api.managePartnerNetwork({ ...route, action: "mark-read", operationId: row.operationId, throughSequence }, { signal });
  signal.throwIfAborted();
  assertRoomOwner(row, room);
  const accepted = row.threadRootId === "" ? room.readSequence : await read();
  if (accepted < throughSequence) throw new ConnectError("The original group read is still unconfirmed.", Code.Unavailable);
}

export async function replayViewedPartnerGroups(input: {
  journal: ViewedPartnerGroupJournal;
  current(): boolean;
  acknowledge(row: ViewedPartnerGroup): Promise<void>;
}): Promise<void> {
  for (const row of await input.journal.list()) {
    if (!input.current()) return;
    try { await input.acknowledge(row); }
    catch (error) {
      if (![Code.NotFound, Code.InvalidArgument, Code.FailedPrecondition, Code.PermissionDenied].includes(ConnectError.from(error).code)) continue;
    }
    if (input.current()) await input.journal.remove(row);
  }
}
