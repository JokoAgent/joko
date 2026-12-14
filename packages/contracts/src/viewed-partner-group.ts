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

export type ViewedPartnerGroup = ViewedLocalPartnerGroup | ViewedPartnerNetworkRoom;

export function viewedPartnerRoom(room: PartnerNetworkRoom, threadRootId: string, through: bigint, operationId: string): ViewedPartnerNetworkRoom {
  return { kind: "room", operationId, roomId: room.id, hostServerId: room.hostServerId, joinId: room.joinId, readerId: room.selfId,
    threadRootId, throughSequence: through.toString() };
}

const prefix = "joko.viewed-partner-group.v1:";
const maximumEntries = 200;

export const viewedPartnerGroupProfilePrefix = (profileId: string) => `${prefix}[${JSON.stringify(profileId)},`;

type Driver = { getItem(key: string): string | null | Promise<string | null>; setItem(key: string, value: string): void | Promise<void> };
type Lock = (key: string, action: () => Promise<void>) => Promise<void>;

const id = (value: unknown) => typeof value === "string" && /^[^\u0000-\u001f\u007f]{1,512}$/u.test(value);
const sequence = (value: unknown) => typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value)
  && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER);
const target = (row: ViewedPartnerGroup) => JSON.stringify(row.kind === "local"
  ? [row.kind, row.groupId] : [row.kind, row.hostServerId, row.roomId, row.joinId, row.readerId, row.threadRootId]);

function valid(value: unknown): value is ViewedPartnerGroup {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<ViewedPartnerGroup>;
  const fields = Object.keys(row).sort().join(",");
  if (!sequence(row.throughSequence)) return false;
  if (row.kind === "local") return fields === "groupId,kind,throughSequence" && id(row.groupId);
  return row.kind === "room" && fields === "hostServerId,joinId,kind,operationId,readerId,roomId,threadRootId,throughSequence"
    && typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && id(row.hostServerId) && id(row.roomId) && id(row.readerId)
    && (row.joinId === "" || id(row.joinId)) && (row.threadRootId === "" || id(row.threadRootId));
}

export class ViewedPartnerGroupJournal {
  readonly key: string;

  constructor(private readonly driver: Driver, owner: readonly string[], private readonly lock: Lock) {
    this.key = prefix + JSON.stringify(owner);
  }

  async list(): Promise<ViewedPartnerGroup[]> {
    const raw = await this.driver.getItem(this.key);
    if (!raw) return [];
    if (raw.length > 1_100_000) throw new Error("The saved group read records are too large.");
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > maximumEntries || !rows.every(valid)
      || new Set(rows.map(target)).size !== rows.length) throw new Error("The saved group read records are invalid.");
    return rows;
  }

  async queue(row: ViewedPartnerGroup): Promise<ViewedPartnerGroup> {
    if (!valid(row)) throw new Error("The original group read is invalid.");
    let pending = row;
    await this.lock(this.key, async () => {
      const rows = await this.list(), key = target(row);
      const previous = rows.find(candidate => target(candidate) === key);
      if (previous && BigInt(previous.throughSequence) >= BigInt(row.throughSequence)) {
        pending = previous;
        return;
      }
      if (!previous && rows.length === maximumEntries) throw new Error("The group read journal is full.");
      await this.driver.setItem(this.key, JSON.stringify([...rows.filter(candidate => candidate !== previous), row]));
    });
    return pending;
  }

  async remove(row: ViewedPartnerGroup): Promise<void> {
    await this.lock(this.key, async () => {
      const rows = await this.list(), key = target(row);
      const current = rows.find(candidate => target(candidate) === key);
      if (current?.throughSequence !== row.throughSequence
        || row.kind === "room" && (current.kind !== "room" || current.operationId !== row.operationId)) return;
      await this.driver.setItem(this.key, JSON.stringify(rows.filter(candidate => candidate !== current)));
    });
  }
}
