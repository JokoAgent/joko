import { clone, create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as wire from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { sha256HexSync } from "./web-crypto.js";
import { verifyNetworkMessageLink } from "./network-message-link.js";
import { networkNoticeMatches, PartnerNetworkNotices } from "./partner-network-notifications.js";
import type { ControllerState } from "./controller.js";

const owner = { profileId: "home", deviceId: "desktop", serverId: "server", connectionGeneration: 7 };
function setup() {
  const room = create(wire.PartnerNetworkRoomSchema, {
    id: "room", name: "Team\nA", joinId: "join", hostServerId: "peer", state: "active", availability: "available", selfId: "me",
    members: [{ id: "me", state: "joined", kind: "human" }], notifications: { mode: "all" }, revision: 1n
  });
  const messages: wire.PartnerNetworkMessage[] = [];
  const send = (threadRootId = "") => {
    const sequence = ++room.latestSequence;
    const message = create(wire.PartnerNetworkMessageSchema, { id: "message-" + sequence, sequence, threadRootId,
      authorId: "peer", authorName: "Peer", text: "**New**\nmessage" });
    messages.push(message);
    room.unreadCount = 1n;
    room.revision++;
    room.notifications!.alerts.push(create(wire.PartnerNetworkAlertSchema, { messageId: message.id, sequence, threadRootId }));
    return message;
  };
  const notices = new PartnerNetworkNotices(), scope = new AbortController();
  const response = () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
    room, history: { entries: [{ message: messages.at(-1)! }], anchorSequence: messages.at(-1)!.sequence,
      threadRoot: messages.at(-1)!.threadRootId ? { id: "thread", text: "The topic" } : undefined }
  } });
  const api = {
    listPartnerNetwork: vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [room] })),
    getPartnerNetwork: vi.fn(async () => response()),
    readPartnerNetworkAvatar: vi.fn(async () => create(wire.ReadPartnerNetworkAvatarResponseSchema))
  };
  const output = {
    current: vi.fn(() => true), enabled: vi.fn(() => true), locale: () => "en", badge: vi.fn(),
    focusedGroup: vi.fn((): string | undefined => undefined), notify: vi.fn(async (_value: { title: string; body: string; iconJpeg?: Uint8Array }) => {})
  };
  return { room, api, output, send, response, scope, poll: () => notices.poll(api, owner, scope.signal, output) };
}

it("resolves a read reply by its exact membership, root and position without using an alert as authority", async () => {
  const { api, room, send, response, scope } = setup();
  const reply = send("thread");
  room.notifications!.alerts = [];
  reply.authorId = room.selfId;
  const link = { serverId: "original", groupId: "network:join:room", position: {
    messageId: reply.id, threadRootId: reply.threadRootId, sequence: reply.sequence
  } };
  const open = () => verifyNetworkMessageLink(api, "original", link, scope.signal);
  await expect(verifyNetworkMessageLink(api, "other", link, scope.signal)).resolves.toBe(false);
  expect(api.listPartnerNetwork).not.toHaveBeenCalled();
  await expect(open()).resolves.toBe(true);
  expect(api.getPartnerNetwork).toHaveBeenCalledWith({ roomId: "room", joinId: "join", history: { selection: {
    case: "window", value: { threadRootId: "thread", aroundMessageId: reply.id, limit: 1 }
  } } }, { signal: scope.signal });
  for (const change of ["host", "root", "sequence", "authorRemoved", "reply", "deleted", "reader"]) {
    const next = clone(wire.GetPartnerNetworkResponseSchema, response()), page = next.snapshot!.history!;
    if (change === "host") next.snapshot!.room!.hostServerId = "other";
    if (change === "root") page.threadRoot!.id = "elsewhere";
    if (change === "sequence") page.entries[0]!.message!.sequence++;
    if (change === "authorRemoved") next.snapshot!.room!.members[0]!.state = "left";
    if (change === "reply") page.entries[0]!.message!.id = "other";
    if (change === "deleted") page.entries[0]!.message!.deleted = true;
    if (change === "reader") next.snapshot!.room!.selfId = "elsewhere";
    api.getPartnerNetwork.mockResolvedValueOnce(next);
    await expect(open()).resolves.toBe(false);
  }
  api.getPartnerNetwork.mockImplementationOnce(async () => { scope.abort(); return response(); });
  await expect(open()).resolves.toBe(false);
});

it("baselines existing messages, suppresses the visible main timeline and opens a followed original thread once", async () => {
  const { poll, send, api, output, room } = setup();
  send(); await poll();
  expect(api.getPartnerNetwork).not.toHaveBeenCalled();
  output.focusedGroup.mockReturnValue("network:join:room");
  send(); send("thread"); await poll(); await poll();
  expect(output.badge).toHaveBeenLastCalledWith(["network:join:room"]);
  expect(api.getPartnerNetwork).toHaveBeenCalledExactlyOnceWith(
    { roomId: "room", joinId: "join", history: { selection: { case: "window",
      value: { threadRootId: "thread", aroundMessageId: "message-3", limit: 1 } } } }, expect.anything());
  expect(output.notify).toHaveBeenCalledExactlyOnceWith({ title: "Joko · Team A · The topic", body: "Peer: Thread reply: New message",
    navigation: { kind: "groupMessage", ...owner, groupId: "network:join:room", messageId: "message-3", threadRootId: "thread", sequence: "3" } });
  room.notifications!.mode = "none"; room.notifications!.revision++; send(); await poll();
  expect(output.badge).toHaveBeenLastCalledWith([]);
  room.notifications!.mode = "all"; room.notifications!.revision++; await poll();
  expect(output.notify).toHaveBeenCalledTimes(1);
});

it("uses the current original quote, mention priority, companion name and media labels without leaking deleted words", async () => {
  const { poll, send, output, room, response, api } = setup();
  room.members.push(create(wire.PartnerNetworkActorSchema, { id: "peer", state: "joined", kind: "partner", nickname: "Nova" }));
  await poll();
  for (const [i, reason] of ["Mentioned you", "Replied to you", "Thread reply"].entries()) {
    const message = send("thread");
    message.text = "Ready";
    message.quoteId = "quote";
    if (!i) message.mentions.push("me");
    message.attachments = ["image/jpeg", "audio/mp3", "video/mp4", "application/pdf"].map(mediaType =>
      create(wire.PartnerNetworkAttachmentSchema, { mediaType, name: "notes.pdf" }));
    api.getPartnerNetwork.mockImplementationOnce(async () => {
      const result = response(), page = result.snapshot!.history!;
      page.threadRoot!.text = "**" + "甲".repeat(52) + "**";
      page.entries[0]!.quote = create(wire.PartnerNetworkMessageSchema, { id: "quote", threadRootId: "thread",
        authorId: "me", deleted: i === 2, text: "private original" });
      return result;
    });
    await poll();
    expect(output.notify).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "Joko · Team A · " + "甲".repeat(47) + "…",
      body: "Nova (Companion): " + reason + ": Ready Image Audio Video File: notes.pdf"
    }));
  }
  expect(output.notify).toHaveBeenCalledTimes(3);
});

const jpeg = new Uint8Array([255, 216, 255, 192, 0, 11, 8, 0, 2, 0, 2, 1, 1, 17, 0, 255, 217]);
function setupPhoto() {
  const fixture = setup();
  const actor = create(wire.PartnerNetworkActorSchema, { id: "peer", state: "joined", kind: "human",
    accessRevision: 7n, avatarSha256: sha256HexSync(jpeg) });
  fixture.room.members.push(actor);
  fixture.room.supportsMemberAvatar = true;
  return { ...fixture, actor };
}

it.each(["ok", "mismatch", "replaced photo", "denied", "already read", "aborted", "different thread", "changed membership"])(
  "revalidates the page after the scoped photo read (%s)", async mode => {
    const { api, output, poll, send, actor, room, scope, response } = setupPhoto();
    await poll(); send("thread");
    api.readPartnerNetworkAvatar.mockImplementationOnce(async () => {
      if (mode === "replaced photo") actor.avatarSha256 = "a".repeat(64);
      if (mode === "denied") api.getPartnerNetwork.mockRejectedValueOnce(new ConnectError("revoked", Code.PermissionDenied));
      if (mode === "already read") room.notifications!.alerts = [];
      if (mode === "aborted") scope.abort();
      if (mode === "changed membership") room.selfId = "other";
      if (mode === "different thread") api.getPartnerNetwork.mockImplementationOnce(async () => {
        const result = response();
        result.snapshot!.history!.threadRoot!.id = "elsewhere";
        return result;
      });
      return create(wire.ReadPartnerNetworkAvatarResponseSchema, { jpeg: mode === "mismatch" ? jpeg.slice(0, -2) : jpeg });
    });
    await poll(); await poll();
    expect(api.readPartnerNetworkAvatar).toHaveBeenCalledExactlyOnceWith({
      roomId: "room", joinId: "join", actorId: "peer", sha256: sha256HexSync(jpeg)
    }, expect.anything());
    if (mode === "ok") expect(output.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ iconJpeg: jpeg }));
    else if (mode === "mismatch" || mode === "replaced photo") {
      expect(output.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "Peer: Thread reply: New message" }));
      expect(output.notify.mock.calls[0]![0]).not.toHaveProperty("iconJpeg");
    } else expect(output.notify).not.toHaveBeenCalled();
  });

it("stops a hanging portrait at 600 ms, rechecks the exact location and keeps the text notification", async () => {
  vi.useFakeTimers();
  try {
    const { api, output, poll, send } = setupPhoto();
    await poll(); send();
    api.readPartnerNetworkAvatar.mockImplementationOnce(() => new Promise(() => {}));
    const pending = poll();
    await vi.advanceTimersByTimeAsync(599);
    expect(output.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(api.getPartnerNetwork).toHaveBeenCalledTimes(2);
    expect(output.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: "Peer: New message" }));
    expect(output.notify.mock.calls[0]![0]).not.toHaveProperty("iconJpeg");
  } finally { vi.useRealTimers(); }
});

it.each(["revoked", "read", "deleted", "disabled", "hidden", "replaced", "aborted", "different room"])(
  "discards a %s notification while fetching the exact page", async reason => {
    const { poll, send, api, output, response, scope } = setup();
    await poll(); send();
    api.getPartnerNetwork.mockImplementationOnce(async () => {
      const result = clone(wire.GetPartnerNetworkResponseSchema, response()), snapshot = result.snapshot!;
      if (reason === "revoked") throw new ConnectError("denied", Code.PermissionDenied);
      if (reason === "read") snapshot.room!.unreadCount = 0n;
      if (reason === "deleted") snapshot.history!.entries[0]!.message!.deleted = true;
      if (reason === "disabled") output.enabled.mockReturnValue(false);
      if (reason === "hidden") snapshot.room!.removedFromList = true;
      if (reason === "replaced") output.current.mockReturnValue(false);
      if (reason === "aborted") scope.abort();
      if (reason === "different room") snapshot.room!.id = "elsewhere";
      return result;
    });
    await poll(); await poll();
    expect(api.getPartnerNetwork).toHaveBeenCalledTimes(1);
    expect(output.notify).not.toHaveBeenCalled();
  });

it("bounds retries, forgets denied membership and drops the subsequent backlog", async () => {
  const { poll, send, api, output } = setup();
  await poll(); send();
  api.getPartnerNetwork.mockRejectedValue(new Error("offline"));
  for (let i = 0; i < 7; i++) await poll();
  expect(api.getPartnerNetwork).toHaveBeenCalledTimes(4);
  api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
  await poll();
  expect(output.badge).toHaveBeenLastCalledWith([]);
  send(); await poll();
  expect(api.getPartnerNetwork).toHaveBeenCalledTimes(4);
});

it("rejects a stale click after the Home, device or connection changed", () => {
  const state = { activeProfile: { id: "home", serverId: "server", deviceId: "desktop" }, connectionState: "connected",
    connectionGeneration: 7 } as ControllerState;
  expect(networkNoticeMatches(state, owner)).toBe(true);
  for (const change of [{ serverId: "other" }, { profileId: "other" }, { deviceId: "other" }, { connectionGeneration: 8 }]) {
    expect(networkNoticeMatches(state, { ...owner, ...change })).toBe(false);
  }
  expect(networkNoticeMatches({ ...state, connectionState: "connecting" }, owner)).toBe(false);
});
