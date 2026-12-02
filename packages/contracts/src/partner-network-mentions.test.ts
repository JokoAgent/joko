import { expect, it } from "vitest";
import { findNetworkMentionQuery, quoteNetworkAuthor, resolveNetworkMentions, retainNetworkTrackedMentions } from "./partner-network-mentions.js";

it("replaces only the quoted author's prefix and retains a hand-picked namesake in the body", () => {
  const first = { actorId: "one", name: "Nova" }, second = { actorId: "two", name: "Nova" };
  const manual = { actorId: first.actorId, label: "Nova", start: 4 };
  const quoted = quoteNetworkAuthor("ask @Nova", [manual], first)!;
  const changed = quoteNetworkAuthor(quoted.text, quoted.tracked, second)!;
  expect(changed.text).toBe("@Nova ask @Nova");
  expect(resolveNetworkMentions(changed.text, { members: [first, second], allLabels: [], tracked: changed.tracked }).actorIds)
    .toEqual(["two", "one"]);
  expect(quoteNetworkAuthor(changed.text, changed.tracked)).toEqual({ text: "ask @Nova", tracked: [manual], caret: 0 });
});

it("keeps a spaced name query open only while it can match a member", () => {
  const members = [{ name: "Ada Lovelace" }];
  expect(findNetworkMentionQuery("To @Ada L", 9, members)).toEqual({ start: 3, query: "Ada L" });
  expect(findNetworkMentionQuery("@Ada ", 5, members)).toBeNull();
  expect(findNetworkMentionQuery("@Ada X", 6, members)).toBeNull();
});

it("retains exact picked identities through edits and membership removal without retargeting namesakes", () => {
  const members = [{ actorId: "a", name: "Nova" }, { actorId: "b", name: "Nova" }], text = "@Nova please", tracked = [{ actorId: "b", label: "Nova", start: 0 }];
  expect(resolveNetworkMentions(text, { members, allLabels: ["Everyone"], tracked })).toEqual({ all: false, allPartners: false, actorIds: ["b"] });
  const next = "Hi @Nova please", moved = retainNetworkTrackedMentions(text, next, { members, allLabels: ["Everyone"], tracked });
  expect(moved).toEqual([{ actorId: "b", label: "Nova", start: 3 }]);
  expect(resolveNetworkMentions(next, { members: [members[0]!], allLabels: ["Everyone"], tracked: moved }).actorIds).toEqual(["b"]);
  expect(retainNetworkTrackedMentions(next, "Hi please", { members, allLabels: ["Everyone"], tracked: moved })).toEqual([]);
});
it("resolves typed targets in text order and distinguishes a picked namesake from everyone", () => {
  const members = [{ actorId: "a", name: "Nova" }, { actorId: "b", name: "Kai" }, { actorId: "c", name: "Everyone" }];
  expect(resolveNetworkMentions("@Kai @Nova", { members, allLabels: ["Everyone"] }).actorIds).toEqual(["b", "a"]);
  expect(resolveNetworkMentions("@Everyone", { members, allLabels: ["Everyone"] })).toEqual({ all: true, allPartners: false, actorIds: [] });
  expect(resolveNetworkMentions("@Everyone", { members, allLabels: ["Everyone"], tracked: [{ actorId: "c", label: "Everyone", start: 0 }] })).toEqual({ all: false, allPartners: false, actorIds: ["c"] });
  expect(resolveNetworkMentions("name@Nova.invalid", { members, allLabels: [] }).actorIds).toEqual([]);
});
it("keeps people, companions, and picked namesakes distinct", () => {
  const input = { members: [{ actorId: "partner", name: "All companions" }], allLabels: ["Everyone"], allPartnerLabels: ["All companions"] };
  expect(resolveNetworkMentions("@Everyone @All companions", input)).toEqual({ all: true, allPartners: true, actorIds: [] });
  expect(resolveNetworkMentions("@All companions", { ...input, tracked: [{ actorId: "partner", label: "All companions", start: 0 }] }))
    .toEqual({ all: false, allPartners: false, actorIds: ["partner"] });
});
