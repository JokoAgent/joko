import type { NetworkMessagePosition } from "./partner-network-alerts.js";

/** A public address identifies a position. It carries no device credentials or membership. */
export interface NetworkMessageLink {
  readonly serverId: string;
  readonly groupId: string;
  readonly position: NetworkMessagePosition;
}

function identity(value: string | null): value is string {
  return !!value && value.length <= 256 && value.trim() === value
    && !/[\p{Cc}\u2028\u2029\uFFFD]/u.test(value);
}

function valid({ serverId, groupId, position }: NetworkMessageLink) {
  return identity(serverId) && identity(groupId) && /^network:[A-Za-z0-9-]+:[A-Za-z0-9-]+$/u.test(groupId)
    && identity(position.messageId) && (position.threadRootId === "" || identity(position.threadRootId))
    && position.threadRootId !== position.messageId
    && position.sequence > 0n && position.sequence <= BigInt(Number.MAX_SAFE_INTEGER);
}

export function buildNetworkMessageLink(link: NetworkMessageLink): string {
  if (!valid(link)) throw new Error("Invalid group message position.");
  const { groupId, serverId, position } = link;
  const thread = position.threadRootId ? "&thread=" + encodeURIComponent(position.threadRootId) : "";
  const result = "joko://partner-group/" + encodeURIComponent(groupId) + "?server=" + encodeURIComponent(serverId)
    + "&message=" + encodeURIComponent(position.messageId) + "&sequence=" + position.sequence + thread;
  if (result.length > 4096) throw new Error("Group message link too long.");
  return result;
}

export function parseNetworkMessageLink(value: unknown): NetworkMessageLink | undefined {
  if (typeof value !== "string" || value.length > 4096 || value.trim() !== value
    || !/^joko:\/\/partner-group\/[^/?#\\]+\?[^#]+$/u.test(value) || /[\p{Cc}]|%(?![\da-f]{2})/iu.test(value)) return;
  let groupId: string, query: URLSearchParams;
  try {
    const url = new URL(value);
    groupId = decodeURIComponent(url.pathname.slice(1));
    query = url.searchParams;
  } catch { return; }
  const keys = new Set(["server", "message", "sequence", "thread"]);
  for (const [key] of query) if (!keys.delete(key)) return;
  const serverId = query.get("server"), messageId = query.get("message"), sequence = query.get("sequence");
  const thread = query.get("thread");
  if (!serverId || !messageId || thread === "" || !sequence || !/^[1-9][0-9]{0,15}$/u.test(sequence)) return;
  const link = { serverId, groupId, position: Object.freeze({ messageId, sequence: BigInt(sequence), threadRootId: thread ?? "" }) };
  if (valid(link)) return Object.freeze(link);
}
