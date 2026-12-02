import { create } from "@bufbuild/protobuf";
import { expect, it, vi } from "vitest";
import { PartnerNetworkActorSchema } from "./gen/joko/v1/partner_network_pb.js";
import { orderPartnerNetworkMembers } from "./partner-network.js";
import { PartnerNetworkReactions, PartnerReactionRecents } from "./partner-network-reactions.js";

it("orders joined members for the viewer while preserving the original order within each tier", () => {
  const rows = [["guest", "human"], ["theirs", "partner", "", "another"], ["own-b", "partner", "", "me"],
    ["admin", "human", "admin"], ["own-a", "partner", "admin", "me"], ["me", "human", "owner"]]
    .map(([id, kind, role, ownerId]) => create(PartnerNetworkActorSchema, { id, kind, role, ownerId }));
  expect(orderPartnerNetworkMembers(rows, "me").map(row => row.id)).toEqual(["me", "admin", "own-b", "own-a", "theirs", "guest"]);
  expect(rows[0]?.id).toBe("guest");
});

it("orders successful additions by tap across windows and ignores failures, removals and other accounts", async () => {
  const saved = new Map<string, string>();
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) };
  const recent = new PartnerReactionRecents(storage, "account", () => {}), otherWindow = new PartnerReactionRecents(storage, "account", () => {});
  const reactions = new PartnerNetworkReactions("self", () => crypto.randomUUID(), () => {}, recent);
  const row = { id: "message", reactions: [] };
  let release!: () => void;
  const first = reactions.toggle(row, "🚀", () => new Promise(resolve => { release = resolve; }));
  const later = otherWindow.reserve("🤝")!; later(); release(); await first;
  await vi.waitFor(async () => { await otherWindow.load(); expect(otherWindow.choices.slice(0, 2)).toEqual(["🤝", "🚀"]); });
  let ack!: () => void;
  const outgoing = reactions.toggle(row, "🤔", request => request.add ? new Promise(resolve => { ack = resolve; }) : Promise.resolve());
  await reactions.toggle(row, "🤔", async () => {}); ack(); await outgoing;
  expect(reactions.view(row).some(reaction => reaction.emoji === "🤔")).toBe(false);
  await expect(reactions.toggle(row, "🔥", async () => { throw Error("offline"); })).rejects.toThrow();
  await recent.load(); expect(recent.choices).not.toContain("🤔"); expect(recent.choices).not.toContain("🔥");
  const otherAccount = new PartnerReactionRecents(storage, "other-account", () => {});
  await otherAccount.load(); expect(otherAccount.choices).toHaveLength(6); expect(otherAccount.choices[0]).toBe("👍");
});
