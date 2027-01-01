import { expect, it } from "vitest";
import { buildNetworkMessageLink, parseNetworkMessageLink } from "./partner-network-link.js";

const groupId = "network:join:room";
const link = { serverId: "server-1", groupId, position: { messageId: "reply", sequence: 301n, threadRootId: "thread" } };
const address = "joko://partner-group/network%3Ajoin%3Aroom?server=server-1&message=reply&sequence=301&thread=thread";

it("keeps the original node, local membership and exact thread position without exposing push data", () => {
  const position = { ...link.position, memberId: "secret", preferenceRevision: 4n };
  expect(buildNetworkMessageLink({ ...link, position })).toBe(address);
  expect(parseNetworkMessageLink(address)).toEqual(link);
  const original = { serverId: "node:东", groupId: "network:host:room", position: { messageId: "A&B", sequence: 1n, threadRootId: "" } };
  expect(parseNetworkMessageLink(buildNetworkMessageLink(original))).toEqual(original);
});

it("rejects ambiguous positions, impostor origins, unsafe sequences and non-network groups", () => {
  for (const invalid of ["#fragment", "#", "&profile=elsewhere", "&server=x", "&message=x", "&sequence=1", "&thread=x", "&thread=%00"]) {
    expect(parseNetworkMessageLink(address + invalid)).toBeUndefined();
  }
  for (const [part, invalid] of [["301", "0"], ["301", "9007199254740992"], ["301", "01"], ["301", "-1"],
    ["thread=thread", "thread=reply"], ["thread=thread", "thread="], ["thread=thread", "thread=%FF"],
    ["reply", "%0A"], ["reply", "x".repeat(257)], ["server-1", ""], ["partner-group", "x@partner-group"],
    ["partner-group", "partner-group/foo/.."], ["network%3Ajoin%3Aroom", "local"] ] as const) {
    expect(parseNetworkMessageLink(address.replace(part, invalid))).toBeUndefined();
  }
  expect(() => buildNetworkMessageLink({ ...link, position: { ...link.position, sequence: 0n } })).toThrow();
  expect(() => buildNetworkMessageLink({ ...link, position: { ...link.position, threadRootId: "reply" } })).toThrow();
});
