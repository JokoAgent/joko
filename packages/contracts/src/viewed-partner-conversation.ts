import type { PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";

export interface ViewedLocalPartnerGroup {
  readonly kind: "local";
  readonly groupId: string;
  readonly throughSequence: string;
}

export interface ViewedPartnerNetworkRoom {
  readonly kind: "room";
  readonly operationId: string;
  readonly hostServerId: string;
  readonly roomId: string;
  readonly joinId: string;
  readonly readerId: string;
  readonly threadRootId: string;
  readonly throughSequence: string;
}

export interface ViewedPartnerPrivateThread {
  readonly kind: "private";
  readonly partnerId: string;
  readonly otherPartnerId: string;
  readonly threadId: string;
  readonly throughSequence: string;
}

export type ViewedPartnerConversation = ViewedLocalPartnerGroup | ViewedPartnerNetworkRoom | ViewedPartnerPrivateThread;

export function viewedPartnerRoom(room: PartnerNetworkRoom, threadRootId: string, through: bigint, operationId: string): ViewedPartnerNetworkRoom {
  return { kind: "room", operationId, roomId: room.id, hostServerId: room.hostServerId, joinId: room.joinId, readerId: room.selfId,
    threadRootId, throughSequence: through.toString() };
}

// Keep the installed journal key so that pending room receipts survive upgrading the client.
const prefix = "joko.viewed-partner-group.v1:";
const maximumEntries = 200;

export const viewedPartnerConversationProfilePrefix = (profileId: string) => `${prefix}[${JSON.stringify(profileId)},`;

type Driver = { getItem(key: string): string | null | Promise<string | null>; setItem(key: string, value: string): void | Promise<void> };
type Lock = (key: string, action: () => Promise<void>) => Promise<void>;

const id = (value: unknown) => typeof value === "string" && /^[^\u0000-\u001f\u007f]{1,512}$/u.test(value);
const sequence = (value: unknown) => typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value)
  && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
function target(row: ViewedPartnerConversation): string {
  switch (row.kind) {
    case "local": return JSON.stringify([row.kind, row.groupId]);
    case "room": return JSON.stringify([row.kind, row.hostServerId, row.roomId, row.joinId, row.readerId, row.threadRootId]);
    case "private": return JSON.stringify([row.kind, row.partnerId, row.otherPartnerId, row.threadId]);
  }
}

export function sameViewedPartnerConversation(left: ViewedPartnerConversation, right: ViewedPartnerConversation): boolean {
  return target(left) === target(right);
}

function sameRead(left: ViewedPartnerConversation, right: ViewedPartnerConversation): boolean {
  return sameViewedPartnerConversation(left, right) && left.throughSequence === right.throughSequence
    && (left.kind !== "room" || right.kind === "room" && right.operationId === left.operationId);
}

function valid(value: unknown): value is ViewedPartnerConversation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<ViewedPartnerConversation>;
  const fields = Object.keys(row).sort().join(",");
  if (!sequence(row.throughSequence)) return false;
  if (row.kind === "local") return fields === "groupId,kind,throughSequence" && id(row.groupId);
  if (row.kind === "private") return fields === "kind,otherPartnerId,partnerId,threadId,throughSequence"
    && id(row.partnerId) && id(row.otherPartnerId) && row.partnerId !== row.otherPartnerId && id(row.threadId);
  return row.kind === "room" && fields === "hostServerId,joinId,kind,operationId,readerId,roomId,threadRootId,throughSequence"
    && typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && id(row.hostServerId) && id(row.roomId) && id(row.readerId)
    && (row.joinId === "" || id(row.joinId)) && (row.threadRootId === "" || id(row.threadRootId));
}

export class ViewedPartnerConversationJournal {
  readonly key: string;

  constructor(private readonly driver: Driver, owner: readonly string[], private readonly lock: Lock) {
    this.key = prefix + JSON.stringify(owner);
  }

  async list(): Promise<ViewedPartnerConversation[]> {
    const raw = await this.driver.getItem(this.key);
    if (!raw) return [];
    if (raw.length > 1_100_000) throw new Error("The saved Partner read records are too large.");
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > maximumEntries || !rows.every(valid)
      || new Set(rows.map(target)).size !== rows.length) throw new Error("The saved Partner read records are invalid.");
    return rows;
  }

  async queue(row: ViewedPartnerConversation): Promise<ViewedPartnerConversation> {
    if (!valid(row)) throw new Error("The original Partner read is invalid.");
    let pending = row;
    await this.lock(this.key, async () => {
      const rows = await this.list(), key = target(row);
      const previous = rows.find(candidate => target(candidate) === key);
      if (previous && BigInt(previous.throughSequence) >= BigInt(row.throughSequence)) {
        pending = previous;
        return;
      }
      if (!previous && rows.length === maximumEntries) throw new Error("The Partner read journal is full.");
      await this.driver.setItem(this.key, JSON.stringify([...rows.filter(candidate => candidate !== previous), row]));
    });
    return pending;
  }

  async has(row: ViewedPartnerConversation): Promise<boolean> {
    return (await this.list()).some(candidate => sameRead(candidate, row));
  }

  async remove(row: ViewedPartnerConversation): Promise<void> {
    await this.lock(this.key, async () => {
      const rows = await this.list();
      const current = rows.find(candidate => sameRead(candidate, row));
      if (!current) return;
      await this.driver.setItem(this.key, JSON.stringify(rows.filter(candidate => candidate !== current)));
    });
  }
}
