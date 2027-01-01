import { create } from "@bufbuild/protobuf";
import { expect, it, vi } from "vitest";
import { confirmedPartnerNetworkRemoval, partnerNetworkDraftRemoved } from "./partner-network-hidden.js";
import { readPartnerNetworkWindow } from "./partner-network-reading.js";
import { partnerNetworkFailureViews, partnerNetworkFailureDetails } from "./partner-network-failure-projection.js";
import { PartnerNetworkActorSchema, PartnerNetworkMessageSchema, PartnerNetworkRoomSchema, GetPartnerNetworkResponseSchema, ReadPartnerNetworkFailuresResponseSchema } from "./gen/joko/v1/partner_network_pb.js";
import { canChangePartnerMemberPhoto, currentPartnerNetworkTopicRename, editPartnerNetworkTopicTitle, orderPartnerNetworkMembers, readPartnerMemberPhoto, startPartnerNetworkTopicRename } from "./partner-network.js";
import { PartnerNetworkReactions, PartnerReactionRecents } from "./partner-network-reactions.js";

it("preserves the unedited suffix of a topic title and counts whole code points", () => {
  const start = "汉".repeat(77), text = start + "旧字🐈";
  expect(editPartnerNetworkTopicTitle(text, start + "🐞".repeat(4000) + "🐈")).toBe(start + "🐞🐞🐈");
  expect(editPartnerNetworkTopicTitle(text, start + "新旧字🐈", 78)).toBe(text);
  expect(editPartnerNetworkTopicTitle(text, start + "旧🚀结束", 82)).toBe(start + "旧🚀结");
  expect(editPartnerNetworkTopicTitle("", "🐈".repeat(81))).toBe("🐈".repeat(80));
  expect(editPartnerNetworkTopicTitle("", "  \udc00x \ud800y  ")).toBe("  x y  ");
});

it("retires the topic editor with its title, root, permission or original membership", () => {
  const room = create(PartnerNetworkRoomSchema, { id: "room", joinId: "first", state: "active", revision: 3n,
    selfId: "me", members: [{ id: "me", kind: "human", state: "joined" }] });
  const root = create(PartnerNetworkMessageSchema, { id: "root", canRenameTopic: true, topicTitle: "Original" });
  const edit = startPartnerNetworkTopicRename(room, root, "operation");
  expect(currentPartnerNetworkTopicRename(edit, { ...room, revision: 4n }, [root])).toMatchObject({ expectedRevision: 3n });
  expect(currentPartnerNetworkTopicRename(edit, { ...room, joinId: "replacement" }, [root])).toBeUndefined();
  for (const change of [{ id: "other" }, { topicTitle: "Changed" }, { deleted: true }, { canRenameTopic: false }]) {
    expect(currentPartnerNetworkTopicRename(edit, room, [{ ...root, ...change }])).toBeUndefined();
  }
});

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

it("shares only a live room member photo and retires the last reader without crossing actors, joins or connections", async () => {
  const digest = "d".repeat(64);
  const room = create(PartnerNetworkRoomSchema, { id: "room", hostServerId: "node", joinId: "one", selfId: "me", revision: 1n,
    availability: "available", state: "active", supportsMemberAvatar: true,
    members: ["me", "other"].map(id => ({ id, kind: "human", role: "member", name: "Alex", state: "joined", avatarSha256: digest })) });
  const actor = room.members[0]!, other = room.members[1]!;
  expect(canChangePartnerMemberPhoto(room, actor)).toBe(true);
  expect(canChangePartnerMemberPhoto(room, other)).toBe(false);
  expect(canChangePartnerMemberPhoto({ ...room, supportsMemberAvatar: false }, actor)).toBe(false);
  const owner = {}, reads: AbortSignal[] = [];
  const load = vi.fn(async (_input: unknown, signal: AbortSignal) => { reads.push(signal); return Uint8Array.of(1); });
  const first = new AbortController(), second = new AbortController();
  await readPartnerMemberPhoto(owner, room, actor, first.signal, load);
  await readPartnerMemberPhoto(owner, room, actor, second.signal, load);
  expect(load).toHaveBeenCalledOnce();
  await readPartnerMemberPhoto(owner, room, other, second.signal, load);
  await readPartnerMemberPhoto(owner, { ...room, joinId: "two" }, actor, second.signal, load);
  await readPartnerMemberPhoto({}, room, actor, second.signal, load);
  await readPartnerMemberPhoto(owner, room, { ...actor, avatarSha256: "e".repeat(64) }, second.signal, load);
  expect(load).toHaveBeenCalledTimes(5);
  first.abort();
  expect(reads.every(signal => !signal.aborted)).toBe(true);
  second.abort();
  expect(reads.every(signal => signal.aborted)).toBe(true);
  const latest = new AbortController();
  await readPartnerMemberPhoto(owner, room, actor, latest.signal, load);
  expect(load).toHaveBeenCalledTimes(6);
  latest.abort();
});

it("ties local failure details to the source, actor, lease and current owner authorization", () => {
  const room = create(PartnerNetworkRoomSchema, { id: "room", selfId: "owner", state: "active", availability: "available", members: [
    { id: "owner", kind: "human", state: "joined" },
    { id: "partner", kind: "partner", state: "joined", ownerId: "owner", accessRevision: 7n }
  ] });
  const execution = { id: "execution", roomId: "room", actorId: "partner", lease: 9n, sourceMessageId: "source", status: "failed", accessRevision: 7n, failureCode: "RUNTIME_ERROR" };
  const detail = { executionId: "execution", actorId: "partner", lease: 9n, sourceMessageId: "source", stage: "runtime", errorCode: "MODEL_EFFORT_UNSUPPORTED" };
  const view = (patch: Partial<typeof detail>, status = "failed") => partnerNetworkFailureViews(create(ReadPartnerNetworkFailuresResponseSchema,
    { executions: [{ ...execution, status }], localDiagnostics: [{ ...detail, ...patch }] }))[0]!;
  for (const patch of [{ executionId: "other" }, { actorId: "other" }, { lease: 8n }, { sourceMessageId: "other" }]) expect(view(patch).diagnostic).toBeUndefined();
  expect(view({}, "unknown").diagnostic).toBeUndefined();
  const details = () => partnerNetworkFailureDetails(view({}), room, "zh-CN");
  expect(details()?.text).toContain("推理强度");
  room.availability = "denied"; expect(details()).toBeUndefined();
  room.availability = "available"; room.members[1]!.accessRevision = 8n; expect(details()).toBeUndefined();
  room.members[1]!.accessRevision = 7n; room.members[1]!.ownerId = "other"; expect(details()).toBeUndefined();
  room.members[1]!.ownerId = "owner"; room.members[0]!.state = "left"; expect(details()).toBeUndefined();
});

it("keeps a zero unread origin across polls and rejects forward gaps, swapped owners and stale pages", async () => {
  const page = (after?: bigint, selfId = "me", availability = "available") => create(GetPartnerNetworkResponseSchema, { snapshot: {
    room: { id: "room", selfId, availability }, readingAfterSequence: after, nextAfterSequence: after === undefined ? undefined : after + 1n,
    messages: [{ id: String(after), sequence: (after ?? 99n) + 1n }]
  } });
  const first = await readPartnerNetworkWindow(async query => page(query.fromUnread ? 0n : undefined), undefined, "refresh", true);
  expect(first.window).toEqual({ after: [0n], next: 1n });
  const forward = await readPartnerNetworkWindow(async query => page(query.afterSequence), first.window, "next", true);
  expect(forward.snapshot?.messages.map(row => row.sequence)).toEqual([1n, 2n]);
  await expect(readPartnerNetworkWindow(async () => page(), forward.window, "refresh", true)).rejects.toThrow();
  await expect(readPartnerNetworkWindow(async query => page(query.afterSequence, query.afterSequence ? "other" : "me"), first.window, "next", true)).rejects.toThrow();
  const invalid = page(0n); invalid.snapshot!.nextAfterSequence = 0n;
  await expect(readPartnerNetworkWindow(async () => invalid, undefined, "refresh", true)).rejects.toThrow();
  const denied = await readPartnerNetworkWindow(async query => page(query.afterSequence, "me", query.afterSequence ? "denied" : "available"), first.window, "next", true);
  expect(denied.snapshot?.room?.availability).toBe("denied");
  expect(denied.window).toBeUndefined();
  const olderHost = await readPartnerNetworkWindow(async () => page(), undefined, "refresh", true);
  expect(olderHost.snapshot?.messages.map(row => row.sequence)).toEqual([100n]);
});

it("retires room drafts only for a matching confirmed removal, dissolution or departure", () => {
  const room = create(PartnerNetworkRoomSchema, { id: "room", hostServerId: "host", joinId: "join", selfId: "me",
    revision: 4n, state: "active", availability: "available", members: [{ id: "me", kind: "human", state: "joined" }] });
  const result = create(PartnerNetworkRoomSchema, { ...room, revision: 5n, removedFromList: true });
  expect(confirmedPartnerNetworkRemoval(room, "remove-list", result)).toBe(true);
  expect(partnerNetworkDraftRemoved(result)).toBe(true);
  expect(partnerNetworkDraftRemoved({ ...result, availability: "denied" })).toBe(false);
  expect(partnerNetworkDraftRemoved({ ...result, members: [] })).toBe(false);
  expect(partnerNetworkDraftRemoved({ ...room, state: "archived" })).toBe(false);
  expect(partnerNetworkDraftRemoved({ ...room, state: "dissolved" })).toBe(true);
  for (const patch of [{ id: "other" }, { joinId: "other" }, { selfId: "other" }, { hostServerId: "elsewhere" },
    { revision: 4n }, { revision: 6n }, { removedFromList: false }, { availability: "denied" }, { state: "archived" }]) {
    expect(confirmedPartnerNetworkRemoval(room, "remove-list", { ...result, ...patch })).toBe(false);
  }
  expect(confirmedPartnerNetworkRemoval(room, "archive", { ...result, state: "archived" })).toBe(false);
  expect(confirmedPartnerNetworkRemoval(room, "dissolve", { ...result, state: "dissolved" })).toBe(true);
  expect(confirmedPartnerNetworkRemoval(room, "leave", { ...result, availability: "denied" })).toBe(false);
  expect(confirmedPartnerNetworkRemoval(room, "leave", create(PartnerNetworkRoomSchema, { ...result, availability: "denied",
    members: [create(PartnerNetworkActorSchema, { id: "me", kind: "human", state: "left" })] }))).toBe(true);
});
