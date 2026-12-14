import { Code, ConnectError, type Client } from "@connectrpc/connect";
import type { PartnerNetworkRoom, PartnerNetworkService, PartnerPrivateThreadReadState, PartnerService, ViewedPartnerConversation,
  ViewedPartnerConversationJournal, ViewedPartnerNetworkRoom, ViewedPartnerPrivateThread } from "@joko/contracts";

type RoomReads = Pick<Client<typeof PartnerNetworkService>, "getPartnerNetwork" | "managePartnerNetwork">;
type PrivateReads = Pick<Client<typeof PartnerService>, "getPartnerPrivateThread" | "markPartnerPrivateThreadRead">;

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

export async function acknowledgeViewedPartnerPrivateThread(api: PrivateReads, row: ViewedPartnerPrivateThread,
  signal: AbortSignal): Promise<PartnerPrivateThreadReadState> {
  const { partnerId, threadId, otherPartnerId } = row;
  const throughSequence = BigInt(row.throughSequence);
  const { thread, messages, readState } = await api.getPartnerPrivateThread({ partnerId, threadId }, { signal });
  signal.throwIfAborted();
  if (thread?.threadId !== threadId || !(thread.firstPartnerId === partnerId && thread.secondPartnerId === otherPartnerId
    || thread.secondPartnerId === partnerId && thread.firstPartnerId === otherPartnerId)) {
    throw new ConnectError("The original private thread participants changed.", Code.FailedPrecondition);
  }
  if (!messages.some(message => message.threadId === threadId && message.sequence === throughSequence
    && (message.senderPartnerId === partnerId && message.recipientPartnerId === otherPartnerId
      || message.recipientPartnerId === partnerId && message.senderPartnerId === otherPartnerId))) {
    throw new ConnectError("The original private message is no longer available.", Code.NotFound);
  }
  const matches = (receipt: PartnerPrivateThreadReadState | undefined): receipt is PartnerPrivateThreadReadState =>
    receipt !== undefined && receipt.threadId === threadId && receipt.partnerId === partnerId
    && receipt.throughSequence >= 0n && receipt.throughSequence <= BigInt(Number.MAX_SAFE_INTEGER);
  if (readState && !matches(readState)) throw new ConnectError("The private read state belongs to another thread.", Code.FailedPrecondition);
  if (readState && readState.throughSequence >= throughSequence) return readState;
  const response = await api.markPartnerPrivateThreadRead({ partnerId, threadId, throughSequence }, { signal });
  signal.throwIfAborted();
  if (!matches(response.readState) || response.readState.throughSequence < throughSequence) {
    throw new ConnectError("The original private read is still unconfirmed.", Code.Unavailable);
  }
  return response.readState;
}

export async function replayViewedPartnerConversations(input: {
  journal: ViewedPartnerConversationJournal;
  current(): boolean;
  acknowledge(row: ViewedPartnerConversation): Promise<void>;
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
