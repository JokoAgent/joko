import { afterEach, describe, expect, it } from "vitest";
import { OperationalStore } from "./operational-store.js";
import { NETWORK_ASSISTANT_ID, PartnerNetworkStore, networkHash, networkHumanId, networkPartnerId, type NetworkRoom } from "./partner-network-store.js";

const databases: OperationalStore[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
function fixture(singleSpeaker = false) {
  const database = new OperationalStore(":memory:"); databases.push(database); let now = 1_000_000;
  const store = new PartnerNetworkStore(database, () => now), ownerId = networkHumanId("home-a"), guestId = networkHumanId("home-b");
  const room = store.create({ operationId: "create", singleSpeaker, name: "Group", displayName: "Owner", serverId: "home-a", origin: "https://home-a.example", partners: [{ id: "helper", name: "Helper", description: "Public helper" }] });
  const current = () => store.get(room.id);
  const manage = (action: string, actorId = ownerId, targetId = "", value = "") => store.manage({ operationId: `${action}-${Math.random()}`, roomId: room.id, actorId,
    expectedRevision: current().revision, action, targetId, value, throughSequence: 0 });
  const invite = (name: string, reusable = false) => store.invite({ operationId: `invite-${name}`, roomId: room.id, actorId: ownerId, expectedRevision: current().revision,
    digest: networkHash(name), reusable, lifetimeMs: 60_000 });
  const accept = (name: string, operationId = "join", homeServerId = "home-b") => store.accept({ operationId, linkDigest: networkHash(name), homeServerId, displayName: "Guest", credentialDigest: networkHash("credential") });
  const send = (text: string, actorId = ownerId, id = `send-${Math.random()}`, mentions: string[] = [networkPartnerId("home-a", "helper")]) => store.send({ operationId: id, roomId: room.id, actorId, text, mentions, mentionAll: false,
    threadRootId: "", quoteId: "", attachments: [] });
  return { store, database, room, current, ownerId, guestId, manage, invite, accept, send, advance: (ms: number) => { now += ms; } };
}
describe("conversation authority and foreign membership", () => {
  it("leases the group assistant only to each sender and revokes both on disable without adding a partner", () => {
    const f = fixture(true), id = NETWORK_ASSISTANT_ID, roomId = f.room.id;
    f.invite("member"); f.accept("member");
    expect(() => f.manage("assistant", f.guestId, "", "true")).toThrow();
    const enabled = f.manage("assistant", f.ownerId, "", "true");
    expect(enabled.members.some(member => member.id === id)).toBe(false);
    const ask = (operationId: string, actorId: string, mentions: string[] = []) => f.store.send({ operationId, roomId, actorId,
      mentions, text: operationId, mentionAll: false, threadRootId: "", quoteId: "", attachments: [],
      assistantRevision: enabled.assistantRevision!, assistantReplyInThread: false });
    const first = ask("guest-ask", f.guestId);
    expect(ask("guest-ask", f.guestId).id).toBe(first.id);
    expect(f.store.claim(roomId, f.ownerId, id)).toBeUndefined();
    const mine = ask("owner-ask", f.ownerId);
    const guest = f.store.claim(roomId, f.guestId, id)!, owner = f.store.claim(roomId, f.ownerId, id)!;
    expect(guest).toMatchObject({ requesterId: f.guestId, sourceMessageId: first.id, accessMode: "owner", kind: "reply" });
    expect(owner).toMatchObject({ requesterId: f.ownerId, sourceMessageId: mine.id });
    expect(() => f.store.validateExecution(roomId, guest.id, guest.lease, f.ownerId)).toThrow();
    expect(f.store.executions(roomId).filter(job => job.sourceMessageId === mine.id)).toHaveLength(1);
    f.manage("reply-mode", f.ownerId, "", "mentioned");
    expect(() => ask("no-mention", f.ownerId)).toThrow();
    const next = ask("named", f.ownerId, [id]);
    expect(f.store.claim(roomId, f.ownerId, id)).toBeUndefined();
    f.store.settle({ roomId, ownerId: f.ownerId, executionId: owner.id, lease: owner.lease, action: "complete", text: "Owner answer", failureCode: "" });
    expect(f.store.messages(roomId).at(-1)).toMatchObject({ authorId: id, authorName: "Joko (Owner)", text: "Owner answer" });
    expect(f.store.claim(roomId, f.ownerId, id)?.sourceMessageId).toBe(next.id);
    f.manage("assistant", f.ownerId, "", "false");
    expect(f.store.executions(roomId).find(job => job.id === guest.id)?.status).toBe("cancelled");
    f.manage("assistant", f.ownerId, "", "true");
    expect(() => ask("old-grant", f.ownerId, [id])).toThrow();
    expect(() => f.store.settle({ roomId, ownerId: f.guestId, executionId: guest.id, lease: guest.lease,
      action: "complete", text: "Stale", failureCode: "" })).toThrow();
    f.send("Other member");
    expect(f.store.claim(roomId, f.ownerId, networkPartnerId("home-a", "helper"))).toBeDefined();
    expect(f.store.claim(roomId, f.ownerId, id)).toBeUndefined();
  });

  it("limits member stops to their own work and clears a departed organizer", () => {
    const f = fixture();
    f.invite("member"); f.accept("member");
    const original = f.send("Owner request", f.ownerId, "owner-request");
    f.manage("stop", f.guestId);
    expect(f.store.executions(f.room.id).find(job => job.sourceMessageId === original.id)?.status).toBe("queued");
    expect(() => f.manage("stop", f.guestId, "", "all")).toThrow();

    f.store.manage({ operationId: "add-guest-organizer", roomId: f.room.id, actorId: f.guestId,
      expectedRevision: f.current().revision, action: "add-partner", targetId: "", value: "", throughSequence: 0,
      partner: { id: "moderator", name: "Organizer", description: "Coordinates work" } });
    const organizer = networkPartnerId("home-b", "moderator");
    expect(f.manage("organizer", f.ownerId, "", organizer).organizerId).toBe(organizer);
    expect(f.manage("leave", f.guestId).organizerId).toBeUndefined();
    expect(f.current().organizerId).toBeUndefined();
  });

  it('allows one companion to work in separate topics concurrently while serializing each original topic', () => {
    const f = fixture(true), companion = networkPartnerId('home-a', 'helper');
    const rootA = f.send('Topic A', f.ownerId, 'root-a', []), rootB = f.send('Topic B', f.ownerId, 'root-b', []);
    const rootC = f.send('Topic C', f.ownerId, 'root-c', []);
    f.manage('stop');
    const topic = (operationId: string, root: string) => f.store.send({ operationId, roomId: f.room.id, actorId: f.ownerId,
      text: operationId, mentions: [companion], mentionAll: false, threadRootId: root, quoteId: '', attachments: [] });
    const a = topic('topic-a-one', rootA.id), same = topic('topic-a-two', rootA.id), b = topic('topic-b-one', rootB.id);
    const first = f.store.claim(f.room.id, f.ownerId, companion)!;
    const second = f.store.claim(f.room.id, f.ownerId, companion)!;
    expect([first.sourceMessageId, second.sourceMessageId]).toEqual([a.id, b.id]);
    expect(f.store.claim(f.room.id, f.ownerId, companion)).toBeUndefined();
    f.store.settle({ roomId: f.room.id, ownerId: f.ownerId, executionId: first.id, lease: first.lease, action: 'complete', text: 'Done A', failureCode: '' });
    const c = topic('topic-c-one', rootC.id);
    expect(f.store.claim(f.room.id, f.ownerId, companion, [first.id])?.sourceMessageId).toBe(c.id);
    expect(f.store.executions(f.room.id).find(job => job.sourceMessageId === same.id)).toMatchObject({ status: 'queued', lease: 0 });
    expect(f.store.claim(f.room.id, f.ownerId, companion)?.sourceMessageId).toBe(same.id);
    expect(f.store.validateExecution(f.room.id, second.id, second.lease, f.ownerId).job.sourceMessageId).toBe(b.id);
  });

  it("reserves the guest reply limit across threads and counts admission even when the turn fails", () => {
    const f = fixture(true), companion = networkPartnerId("home-a", "helper");
    const rootA = f.send("Topic A"), rootB = f.send("Topic B");
    f.invite("thread-guest"); f.accept("thread-guest");
    f.manage("stop");
    f.store.manage({ roomId: f.room.id, operationId: "limit", actorId: f.ownerId, expectedRevision: f.current().revision,
      targetId: companion, action: "set-guest-requests", value: "", throughSequence: 0,
      guestRequests: { trustedOnly: false, trustedMemberIds: [], idleReplyLimitEnabled: true, idleReplyLimit: 1 } });
    const topic = (operationId: string, threadRootId: string) => f.store.send({ operationId, roomId: f.room.id, actorId: f.guestId,
      text: operationId, mentions: [companion], mentionAll: false, threadRootId, quoteId: "", attachments: [] });
    const first = topic("first-guest-thread", rootA.id), second = topic("second-guest-thread", rootB.id);
    const claim = () => f.store.claim(f.room.id, f.ownerId, companion);
    const claimed = claim()!;
    expect(claimed.sourceMessageId).toBe(first.id);
    expect(claim()).toBeUndefined();
    expect(f.store.executions(f.room.id).find(job => job.sourceMessageId === second.id)?.status).toBe("queued");

    const admission = { roomId: f.room.id, ownerId: f.ownerId, executionId: claimed.id, lease: claimed.lease,
      action: "admit-guest-reply", text: "", failureCode: "" };
    expect(() => f.store.settle({ ...admission, ownerId: f.guestId })).toThrow();
    expect(f.store.settle(admission)).toMatchObject({ status: "running", guestReplyAdmitted: true });
    expect(f.store.settle(admission)).toMatchObject({ status: "running", guestReplyAdmitted: true });
    f.store.settle({ ...admission, action: "fail", failureCode: "runtime-unavailable" });
    const secondWriter = new PartnerNetworkStore(f.database);
    expect(secondWriter.get(f.room.id).members.find(actor => actor.id === companion)?.guestReplyCount).toBe(1);
    expect(claim()).toBeUndefined();
    expect(f.store.executions(f.room.id).find(job => job.sourceMessageId === second.id)).toMatchObject({ status: "completed", lease: 0 });
  });

  it("revokes foreign owner credentials and all old invitations without changing local history or roles", () => {
    const f = fixture(); f.invite("guest", true); f.accept("guest");
    f.send("Keep this original message", f.guestId);
    f.manage("set-role", f.ownerId, f.guestId, "owner");
    const localBefore = f.current().members.find(actor => actor.id === f.ownerId)!;
    const messages = f.store.messages(f.room.id);
    expect(f.store.authenticate(f.room.id, networkHash("credential")).id).toBe(f.guestId);
    f.store.revokeForeignAccess("home-a");
    expect(() => f.store.authenticate(f.room.id, networkHash("credential"))).toThrow();
    expect(() => f.store.link(networkHash("guest"))).toThrow();
    expect(() => f.accept("guest", "fresh-operation", "home-c")).toThrow();
    expect(f.current().members.find(actor => actor.id === f.ownerId)).toEqual(localBefore);
    expect(f.store.messages(f.room.id)).toEqual(messages);
    expect(f.store.executions(f.room.id).every(job => !["queued", "running"].includes(job.status))).toBe(true);
    expect(f.store.revokeForeignAccess("home-a")).toEqual({ members: 0, invitations: 0 });
  });
  it("keeps one stable companion identity and exactly one durable message/queue effect for a repeated send", () => {
    const f = fixture(), one = f.send("hello", f.ownerId, "same-send"), retry = f.send("hello", f.ownerId, "same-send");
    expect(retry).toEqual(one); expect(f.store.messages(f.room.id)).toHaveLength(1); expect(f.store.executions(f.room.id)).toHaveLength(1);
    expect(f.current().members.find(member => member.kind === "partner")!.id).toBe(networkPartnerId("home-a", "helper"));
    const restored = new PartnerNetworkStore(f.database); expect(restored.get(f.room.id).latestSequence).toBe(1);
    expect(() => f.send("changed", f.ownerId, "same-send")).toThrow();
  });
  it("binds single-use acceptance to the original request and revokes only the selected reusable link", () => {
    const f = fixture(); f.invite("single"); const accepted = f.accept("single"); expect(f.accept("single")).toEqual(accepted);
    expect(() => f.accept("single", "another", "home-c")).toThrow();
    const first = f.invite("reusable", true); f.invite("other", true); f.manage("revoke-link", f.ownerId, "", first.id);
    expect(() => f.store.link(networkHash("reusable"))).toThrow(); expect(f.store.link(networkHash("other")).state).toBe("active");
    f.advance(60_000); expect(() => f.store.link(networkHash("other"))).toThrow();
  });
  it("separates group administration from companion owner authorization", () => {
    const f = fixture(); f.invite("join"); f.accept("join"); f.manage("set-role", f.ownerId, f.guestId, "admin");
    const partnerId = networkPartnerId("home-a", "helper");
    expect(() => f.manage("set-access", f.guestId, partnerId, "tools")).toThrow();
    f.manage("set-access", f.ownerId, partnerId, "tools"); expect(f.current().members.find(member => member.id === partnerId)?.guestAccess).toBe("tools");
    const before = f.current(); expect(() => f.manage("leave")).toThrow(); expect(f.current()).toEqual(before);
    f.manage("set-role", f.ownerId, f.guestId, "owner"); f.manage("leave"); expect(f.current().members.find(member => member.id === partnerId)?.state).toBe("left");
    expect(() => f.send("removed owner cannot reuse receipt", f.ownerId)).toThrow();
  });
  it("rejects the entire original mention intent when one explicit member leaves", () => {
    const f = fixture(); f.invite("join"); f.accept("join"); f.manage("leave", f.guestId);
    expect(() => f.send("@Guest @Helper", f.ownerId, "mention", [f.guestId, networkPartnerId("home-a", "helper")])).toThrow();
    expect(f.store.messages(f.room.id).filter(message => message.kind !== "member-joined")).toEqual([]);
  });
  it("fences leases after authorization changes and never reclaims expired work under a new execution", () => {
    const f = fixture(); f.invite("join"); f.accept("join"); const companion = networkPartnerId("home-a", "helper");
    f.send("guest prompt", f.guestId); const job = f.store.claim(f.room.id, f.ownerId, companion)!; expect(job.accessMode).toBe("chat");
    const renewal = f.store.settle({ roomId: f.room.id, ownerId: f.ownerId, executionId: job.id, lease: job.lease, action: "renew", text: "", failureCode: "" }); expect(renewal.status).toBe("running");
    f.manage("set-access", f.ownerId, companion, "none"); expect(() => f.store.settle({ roomId: f.room.id, ownerId: f.ownerId, executionId: job.id, lease: job.lease, action: "complete", text: "late private answer", failureCode: "" })).toThrow();
    expect(f.store.messages(f.room.id).some(message => message.text === "late private answer")).toBe(false);
    f.send("owner prompt"); const ownerJob = f.store.claim(f.room.id, f.ownerId, companion)!; expect(ownerJob.accessMode).toBe("owner");
    f.advance(30_000); expect(f.store.claim(f.room.id, f.ownerId, companion)).toBeUndefined(); expect(f.store.executions(f.room.id).find(item => item.id === ownerJob.id)?.status).toBe("unknown");
  });
  it("accepts an immutable completion receipt once and refuses a changed completion", () => {
    const f = fixture(), companion = networkPartnerId("home-a", "helper"); f.send("hello"); const job = f.store.claim(f.room.id, f.ownerId, companion)!;
    const completion = { roomId: f.room.id, ownerId: f.ownerId, executionId: job.id, lease: job.lease, action: "complete", text: "answer", failureCode: "" };
    expect(f.store.settle(completion).status).toBe("completed"); expect(f.store.settle(completion).status).toBe("completed");
    expect(f.store.messages(f.room.id).filter(message => message.text === "answer")).toHaveLength(1);
    expect(() => f.store.settle({ ...completion, text: "changed" })).toThrow();
  });
  it("makes interrupted work unknown on restart and stops work when archived or dissolved", () => {
    const f = fixture(), companion = networkPartnerId("home-a", "helper"); f.send("first"); f.store.claim(f.room.id, f.ownerId, companion); f.store.recover();
    expect(f.store.executions(f.room.id)[0]?.status).toBe("unknown"); expect(f.store.claim(f.room.id, f.ownerId, companion)).toBeUndefined();
    f.send("second"); f.manage("archive"); expect(f.store.executions(f.room.id).find(job => job.status === "queued")).toBeUndefined(); expect(() => f.send("blocked")).toThrow();
    f.manage("restore"); f.send("third"); f.manage("dissolve"); expect(() => f.manage("restore")).toThrow(); expect(f.store.messages(f.room.id)).toHaveLength(3);
  });
  it("restores only the current hidden list entry and never replays over a later hide or departure", () => {
    const f = fixture();
    f.invite("restore"); f.accept("restore");
    const hidden = f.manage("remove-list", f.guestId);
    const input = { roomId: f.room.id, actorId: f.guestId, targetId: "", action: "restore-list",
      operationId: "restore-hidden", expectedRevision: hidden.revision, throughSequence: 0, value: "" };
    expect(() => f.store.manage({ ...input, targetId: f.ownerId })).toThrow();
    expect(() => f.store.manage({ ...input, expectedRevision: hidden.revision - 1 })).toThrow();
    expect(f.current()).toEqual(hidden);
    const restored = f.store.manage(input);
    expect(restored.members.find(actor => actor.id === f.guestId)).toEqual({
      ...hidden.members.find(actor => actor.id === f.guestId), removedFromList: false
    });
    expect(f.store.manage(input)).toEqual(restored);
    expect(() => f.store.manage({ ...input, operationId: "late-hide", action: "remove-list" })).toThrow();
    expect(() => f.store.manage({ ...input, operationId: "foreign-hide", action: "remove-list",
      targetId: f.ownerId, expectedRevision: restored.revision })).toThrow();
    expect(() => f.manage("restore-list", f.guestId)).toThrow();
    expect(f.current()).toEqual(restored);

    const hiddenAgain = f.manage("remove-list", f.guestId);
    expect(() => f.store.manage(input)).toThrow();
    expect(() => f.store.manage({ ...input, operationId: "stale-restore" })).toThrow();
    expect(f.current()).toEqual(hiddenAgain);
    f.manage("archive");
    expect(() => f.manage("restore-list", f.guestId)).toThrow();
    f.manage("restore"); f.manage("leave", f.guestId);
    const left = f.manage("remove-list", f.guestId);
    expect(() => f.manage("restore-list", f.guestId)).toThrow();
    expect(() => f.store.manage(input)).toThrow();
    expect(f.current()).toEqual(left);
  });

  it("selects the latest personal mention even outside the 100 delivery pointers", () => {
    const f = fixture();
    f.invite("join"); f.accept("join");
    const state = () => f.store.unreadState(f.room.id, f.ownerId);
    f.send("First", f.guestId, "first", [f.ownerId]);
    const second = f.send("Second", f.guestId, "second", [f.ownerId]);
    for (let i = 0; i < 101; i++) f.send("Ordinary " + i, f.guestId, "ordinary-" + i, []);
    const unread = state();
    expect(unread.unreadCount).toBe(103);
    expect(unread.alerts).toHaveLength(100);
    expect(unread.alerts.every(item => !item.mentioned && item.sequence > second.sequence)).toBe(true);
    expect(unread.attention).toEqual({ messageId: second.id, threadRootId: "", sequence: second.sequence,
      messageRevision: second.revision, mentioned: true });
    expect(f.store.unreadState(f.room.id, f.guestId).attention).toBeUndefined();
    f.manage("remove-list");
    expect(state().attention).toBeUndefined();
  });

  it("keeps self messages from adding unread and retains history for current members only", () => {
    const f = fixture(); f.send("my message");
    const count = () => f.store.unreadState(f.room.id, f.ownerId).unreadCount;
    expect(count()).toBe(0); f.invite("join"); f.accept("join");
    expect(count()).toBe(0); f.send("guest message", f.guestId);
    expect(count()).toBe(1);
    f.manage("leave", f.guestId); expect(() => f.store.assertJoined(f.room.id, f.guestId)).toThrow();
    const hidden = f.manage("remove-list", f.guestId); expect(hidden.members.find(member => member.id === f.guestId)?.removedFromList).toBe(true);
  });
  it("keeps permanent reusable invitations valid and rejects cached administrative receipts after leaving", () => {
    const f = fixture(), link = f.store.invite({ operationId: "permanent", roomId: f.room.id, actorId: f.ownerId, expectedRevision: f.current().revision, digest: networkHash("permanent"), reusable: true, lifetimeMs: 0 });
    expect(link.expiresAt).toBeNull(); f.advance(365 * 86400_000); expect(f.store.link(link.digest).state).toBe("active");
    f.accept("permanent"); const request = { operationId: "read-once", roomId: f.room.id, actorId: f.guestId, expectedRevision: 0, action: "mark-read", targetId: "", value: "", throughSequence: 0 };
    f.store.manage(request); f.manage("leave", f.guestId); expect(() => f.store.manage(request)).toThrow();
    f.manage("revoke-link", f.ownerId, "", link.id); expect(() => f.store.link(link.digest)).toThrow();
  });
  it("dispatches automatic circles against one snapshot, rotates sequentially, caps actual replies and continues original responders only", () => {
    const f = fixture(), room = f.store.create({ operationId: "four", singleSpeaker: false, serverId: "home-a", origin: "https://home-a.example", name: "Four", displayName: "Owner", partners: ["a", "b", "c", "d"].map(id => ({ id, name: id, description: "" })) }), ids = room.members.filter(actor => actor.kind === "partner").map(actor => actor.id);
    const send = (id: string, text: string, mentions: string[], threadRootId = "") => f.store.send({ operationId: id, roomId: room.id, actorId: f.ownerId, text, mentions, mentionAll: false, attachments: [], quoteId: "", threadRootId });
    const complete = (job: NonNullable<ReturnType<typeof f.store.claim>>) => f.store.settle({ roomId: room.id, ownerId: f.ownerId, executionId: job.id, lease: job.lease, action: "complete", text: `Reply ${job.id}`, failureCode: "" });
    const root = send("root", "Topic", [ids[0]!]); complete(f.store.claim(room.id, f.ownerId, ids[0]!)!);
    const source = send("thread", "Discuss", [], root.id), jobs = ids.map(id => f.store.claim(room.id, f.ownerId, id)!);
    expect(jobs.map(job => job.contextThroughSequence)).toEqual(ids.map(() => source.sequence)); expect(jobs.every(job => job.parallel)).toBe(true);
    expect(f.store.canContinue(room.id, root.id)).toBe(false); for (const job of jobs) complete(job);
    for (const circle of [1, 2]) { const ordered = [...ids.slice(circle), ...ids.slice(0, circle)].slice(0, circle === 2 ? 2 : 4);
      expect(f.store.claim(room.id, f.ownerId, ordered[1]!)).toBeUndefined(); for (const id of ordered) { const job = f.store.claim(room.id, f.ownerId, id)!; expect(job.circle).toBe(circle); expect(job.parallel).toBe(false); complete(job); } }
    expect(f.store.messages(room.id).filter(message => message.threadRootId === root.id && message.authorId.startsWith("partner:") && !message.deleted)).toHaveLength(10);
    expect(f.store.canContinue(room.id, root.id)).toBe(true);
    f.store.manage({ operationId: "new", roomId: room.id, actorId: f.ownerId, expectedRevision: f.store.get(room.id).revision, action: "add-partner", targetId: "new", value: "", throughSequence: 0, partner: { id: "new", name: "New", description: "" } });
    f.store.manage({ operationId: "continue", roomId: room.id, actorId: f.ownerId, expectedRevision: f.store.get(room.id).revision, action: "continue", targetId: "", value: root.id, throughSequence: 0 });
    expect(f.store.executions(room.id).filter(job => job.status === "queued").map(job => job.actorId).sort()).toEqual([...ids].sort());
    expect(f.store.executions(room.id).filter(job => job.status === "queued").every(job => !job.parallel)).toBe(true);
  });
  it("supports read-only-project guest access, fences revocation, and accepts READ_ONLY_ENGINE_UNSUPPORTED failures", () => {
    const f = fixture(); f.invite("ro-join"); f.accept("ro-join");
    const companion = networkPartnerId("home-a", "helper");
    expect(() => f.manage("set-access", f.guestId, companion, "read-only-project")).toThrow();
    f.manage("set-access", f.ownerId, companion, "read-only-project");
    expect(f.current().members.find(member => member.id === companion)?.guestAccess).toBe("read-only-project");

    f.send("inspect the project", f.guestId, "ro-prompt-1");
    const job = f.store.claim(f.room.id, f.ownerId, companion)!;
    expect(job.accessMode).toBe("read-only-project");
    const failed = f.store.settle({ roomId: f.room.id, ownerId: f.ownerId, executionId: job.id, lease: job.lease,
      action: "fail", text: "", failureCode: "READ_ONLY_ENGINE_UNSUPPORTED" });
    expect(failed).toMatchObject({ status: "failed", failureCode: "READ_ONLY_ENGINE_UNSUPPORTED" });

    f.send("inspect again", f.guestId, "ro-prompt-2");
    const active = f.store.claim(f.room.id, f.ownerId, companion)!;
    f.manage("set-access", f.ownerId, companion, "chat");
    expect(() => f.store.settle({ roomId: f.room.id, ownerId: f.ownerId, executionId: active.id, lease: active.lease,
      action: "complete", text: "late read-only answer", failureCode: "" })).toThrow();
  });
  it("supports auto guest access for ordinary replies and work plans while fencing access changes", () => {
    const f = fixture(); f.invite("auto-join"); f.accept("auto-join");
    const companion = networkPartnerId("home-a", "helper");
    expect(() => f.manage("set-access", f.guestId, companion, "auto")).toThrow();
    f.manage("set-access", f.ownerId, companion, "auto");
    expect(f.current().members.find(member => member.id === companion)?.guestAccess).toBe("auto");

    f.send("run scoped work", f.guestId, "auto-prompt-1");
    const replyJob = f.store.claim(f.room.id, f.ownerId, companion)!;
    expect(replyJob.accessMode).toBe("auto");
    const prevRevision = replyJob.accessRevision;
    f.manage("set-access", f.ownerId, companion, "tools");
    expect(f.current().members.find(member => member.id === companion)?.accessRevision).toBe(prevRevision + 1);
    expect(() => f.store.settle({ roomId: f.room.id, ownerId: f.ownerId, executionId: replyJob.id, lease: replyJob.lease,
      action: "complete", text: "stale auto reply", failureCode: "" })).toThrow();
  });
});
