import { expect, it } from "vitest";
import { createPartnerMemberSearch } from "./partner-member-search.js";
import * as pinyinSearch from "pinyin-pro";
import { inspectPartnerGroupMentions } from "./partner-group-mentions.js";
import { inspectNetworkMentions, pickNetworkMention } from "./partner-network-mentions.js";

it("matches a Greek final sigma without changing displayed names or collapsing two members", () => {
  const people = [{ name: "ΝΙΚΟΣ" }, { name: "Νικοσ" }, { name: "Νίκη" }];
  const search = createPartnerMemberSearch(pinyinSearch, people);
  expect(search("νικοσ")).toEqual(people.slice(0, 2));
  expect(search("ΝΙΚΟΣ")).toEqual(people.slice(0, 2));
  expect(createPartnerMemberSearch(pinyinSearch, people, () => "Alias")("νικοσ")).toEqual(people.slice(0, 2));
});

it("ranks literal names ahead of phonetic matches and keeps namesakes in roster order", () => {
  const members = ["XM Labs", "axm", "小满", "ＸＭ", "小满", "吕明", "单明"].map((name, id) => ({ id, name }));
  const search = createPartnerMemberSearch(pinyinSearch, members);
  expect(search(" ｘｍ ").map(member => member.id)).toEqual([3, 0, 1, 2, 4]);
  expect(search("xiaom").map(member => member.id)).toEqual([2, 4]);
  expect(search("lüming")).toEqual([members[5]]);
  expect(search("shanming")).toEqual([members[6]]);
  expect(createPartnerMemberSearch(pinyinSearch, [members[5]!], () => "Nova")("吕")).toEqual([members[5]]);
});

it("keeps an explicit local pick when the roster changes and asks for a choice on a typed collision", () => {
  const members = [{ partnerId: "first", name: "小满" }, { partnerId: "second", name: "小满" }];
  expect(inspectPartnerGroupMentions("@小满", { members })).toEqual({
    ambiguousLabels: ["小满"], mentions: { all: false, partnerIds: [] }
  });
  const tracked = [{ start: 0, label: "小满", partnerId: "second" }];
  const changed = [members[0]!, { partnerId: "third", name: "小满帮" }];
  expect(inspectPartnerGroupMentions("@小满帮我", { members: changed, tracked }).mentions.partnerIds).toEqual(["second"]);
});

it("prefers a full network name over a short name and preserves other picked spans during insertion", () => {
  const members = [{ actorId: "first", name: "Nova" }, { actorId: "second", name: "Nova (Lee)", displayName: "Nova" }];
  const input = { members, allLabels: ["Everyone"], tracked: [{ actorId: "second", label: "Nova", start: 8 }] };
  expect(inspectNetworkMentions("@Nova", input).mentions.actorIds).toEqual(["first"]);
  const pick = pickNetworkMention("@nv and @Nova", { start: 0, end: 3 }, "Nova", "first", input);
  expect(pick.text).toBe("@Nova and @Nova");
  expect(inspectNetworkMentions(pick.text, { ...input, tracked: pick.tracked }).mentions.actorIds).toEqual(["first", "second"]);
});
