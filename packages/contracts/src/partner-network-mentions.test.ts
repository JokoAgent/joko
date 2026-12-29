import { create } from "@bufbuild/protobuf";
import * as pinyin from "pinyin-pro";
import { PartnerNetworkActorSchema, PartnerNetworkRoomSchema, PartnerNetworkSnapshotSchema } from "./gen/joko/v1/partner_network_pb.js";
import { createNetworkMentionSearch, type NetworkMentionOption } from "./partner-member-search.js";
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

const audience = { everyone: "Everyone", allPartners: "All companions" };
const searchRoom = () => create(PartnerNetworkRoomSchema, {
  id: "room", selfId: "self", state: "active", assistantId: "assistant", allowMentionAllPartners: true,
  members: [
    { id: "self", name: "Me" }, { id: "other", name: "Other", kind: "partner", ownerId: "person" },
    { id: "own", name: "Mine", kind: "partner", ownerId: "self" }, { id: "person", name: "Person" },
    { id: "admin", role: "admin", name: "Ada" }, { id: "owner", role: "owner", name: "Owner" },
    { id: "spoke", name: "Speak" }, { id: "quoted", name: "Quoted" }, { id: "left", name: "Gone", state: "left" }
  ].map(actor => ({ state: "joined", kind: "human", ...actor }))
});
function ids(options: readonly NetworkMentionOption[]) {
  return options.map(option => option.kind === "member" ? option.actorId : option.kind);
}

it("finds a member by either sigma spelling and removes a disabled group assistant from the audience", () => {
  const room = searchRoom();
  room.members.push(create(PartnerNetworkActorSchema, { id: "original", name: "ΝΙΚΟΣ", kind: "human", state: "joined" }));
  room.assistantId = "";
  const search = createNetworkMentionSearch(pinyin, { room, thread: "", messages: [] }, audience);
  expect(ids(search("νικοσ"))).toEqual(["original"]);
  expect(ids(search(""))).not.toContain("assistant");
});

it("ranks the selected quote, current speakers and recent identities before scoped mention audiences", () => {
  const snapshot = create(PartnerNetworkSnapshotSchema, {
    executions: [{ roomId: "room", status: "running", actorId: "spoke" }, { roomId: "room", status: "failed", actorId: "own" },
      { roomId: "elsewhere", status: "queued", actorId: "other" }],
    messages: [
      { id: "original", authorId: "quoted" }, { id: "root", authorId: "person", mentions: ["admin", "self", "left"],
        threadPreview: { rootId: "root", authorId: "owner" } },
      { id: "sibling", authorId: "other", threadRootId: "second" },
      { id: "deleted", authorId: "other", deleted: true }, { id: "event", kind: "member-joined", authorId: "own" }
    ]
  });
  const room = searchRoom();
  const search = createNetworkMentionSearch(pinyin, { room, thread: "", messages: snapshot.messages, executions: snapshot.executions, quoteId: "original" }, audience);
  expect(ids(search(""))).toEqual(["quoted", "spoke", "person", "admin", "owner", "assistant", "own", "partners", "other", "everyone"]);
  expect(ids(search("All"))).toEqual(["partners"]);
  expect(ids(search("EVER"))).toEqual(["everyone"]);
  room.allowMemberMentionAll = false;
  room.allowMentionAllPartners = false;
  expect(ids(createNetworkMentionSearch(pinyin, { room, thread: "", messages: [] }, audience)("")))
    .toEqual(["assistant", "own", "other", "owner", "admin", "person", "spoke", "quoted"]);
});

it("uses the thread root and unique name boundaries without rolling in the main group or old label-only previews", () => {
  const room = searchRoom();
  room.name = "Speak and Ada";
  room.members.push(create(PartnerNetworkActorSchema, { id: "twin", name: "Quoted", state: "joined", kind: "human" }));
  const { messages } = create(PartnerNetworkSnapshotSchema, { messages: [
    { id: "main", authorId: "spoke" }, { id: "root", authorId: "owner", topicTitle: "Quoted / Person / Ada2", threadPreview: { rootId: "root", authorName: "Other" } },
    { id: "reply", threadRootId: "root", authorId: "self", mentions: ["own"] }
  ] });
  expect(ids(createNetworkMentionSearch(pinyin, { room, thread: "root", messages, quoteId: "main" }, audience)("")))
    .toEqual(["own", "owner", "person", "assistant", "partners", "other", "everyone", "admin", "spoke", "quoted", "twin"]);
  expect(ids(createNetworkMentionSearch(pinyin, { room, thread: "", messages }, audience)("")))
    .toEqual(["owner", "spoke", "admin", "person", "assistant", "own", "partners", "other", "everyone", "quoted", "twin"]);
});

it("caps context at six main or eight thread members and scans only the last twenty or fifty live posts", () => {
  const room = searchRoom();
  room.members.push(...Array.from({ length: 10 }, (_, n) =>
    create(PartnerNetworkActorSchema, { id: "id" + n, name: "User" + n, state: "joined", kind: "human" })));
  for (const [thread, limit, rows] of [["", 6, 20], ["root", 8, 50]] as const) {
    const { messages } = create(PartnerNetworkSnapshotSchema, { messages: Array.from({ length: rows + 1 }, (_, n) =>
      ({ id: String(n), threadRootId: thread, authorId: n ? "self" : "other" })) });
    const first = () => ids(createNetworkMentionSearch(pinyin, { room, thread, messages }, audience)(""));
    expect(first()[0]).toBe("assistant");
    messages.shift();
    messages[0]!.authorId = "other";
    expect(first()[0]).toBe("other");
    const mentions = room.members.slice(-10).map(actor => actor.id);
    messages.at(-1)!.mentions = mentions;
    expect(first().slice(0, limit + 1)).toEqual([...mentions.slice(0, limit), "assistant"]);
  }
});

it("prioritizes exact names, then owned and relevant phonetic matches, with owner-only hits last", () => {
  const room = searchRoom();
  room.members = create(PartnerNetworkRoomSchema, { members: [
    { id: "self", name: "小敏" }, { id: "owned", kind: "partner", name: "小满", ownerId: "self" },
    { id: "label", kind: "partner", name: "Beta", ownerId: "self" }, { id: "prefix", name: "XM labs" },
    { id: "exact", name: "ＸＭ" }, { id: "recent", name: "许明", nickname: "Nova" }
  ].map(actor => ({ state: "joined", kind: "human", ...actor })) }).members;
  const { messages } = create(PartnerNetworkSnapshotSchema, { messages: [{ authorId: "recent" }] });
  const search = createNetworkMentionSearch(pinyin, { room, thread: "", messages }, audience);
  expect(ids(search("xM"))).toEqual(["exact", "owned", "recent", "prefix", "label"]);
  expect(ids(search("小满"))).toEqual(["owned"]);
  expect(ids(search("ＯＶＡ"))).toEqual(["recent"]);
});
