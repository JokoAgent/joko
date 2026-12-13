export interface MobileIncomingSharePartIdentity {
  readonly batchKey: string;
  readonly ordinal: number;
}

const incomingSharePartPattern = /^share_([0-9a-f]{32})_([0-9]{2})_[0-9a-f]{32}$/u;
const incomingShareUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function mobileIncomingShareStorageId(batchId: string, itemId: string, ordinal: number): string {
  assertIncomingShareUuid(batchId, "incoming share");
  assertIncomingShareUuid(itemId, "incoming-share item");
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 19) {
    throw new Error("The incoming-share item ordinal is invalid.");
  }
  return `share_${batchId.replaceAll("-", "")}_${ordinal.toString(10).padStart(2, "0")}_${itemId.replaceAll("-", "")}`;
}

export function parseMobileIncomingSharePartIdentity(value: string): MobileIncomingSharePartIdentity | undefined {
  if (typeof value !== "string") return undefined;
  const match = incomingSharePartPattern.exec(value);
  if (!match) return undefined;
  const ordinal = Number(match[2]);
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 19) return undefined;
  return { batchKey: match[1]!, ordinal };
}

/** A private file copy keeps its position among text and files from one share. */
export function copiedMobileIncomingShareStorageId(sourceId: string, itemId: string): string {
  const identity = parseMobileIncomingSharePartIdentity(sourceId);
  if (!identity) return itemId;
  assertIncomingShareUuid(itemId, "copied incoming-share item");
  return `share_${identity.batchKey}_${identity.ordinal.toString(10).padStart(2, "0")}_${itemId.replaceAll("-", "")}`;
}

function assertIncomingShareUuid(value: string, name: string): void {
  if (!incomingShareUuidPattern.test(value)) throw new Error(`The ${name} identity is invalid.`);
}

const PARTNER_GROUP_DRAFT_PREFIX = "partner_group__";

export function mobilePartnerGroupDraftSessionId(groupId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(groupId)) {
    throw new Error("The Joko connection profile identity is invalid.");
  }
  const key = `${PARTNER_GROUP_DRAFT_PREFIX}${groupId}`;
  if (key.length > 128) throw new Error("The Partner group draft identity is invalid.");
  return key;
}
