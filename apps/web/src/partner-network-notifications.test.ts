import { clone, create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as wire from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { observeGroupWindowMessages } from "./partner-window-navigation.js";
import { sha256HexSync } from "./web-crypto.js";
import { groupAlertTarget, networkNoticeMatches, PartnerNetworkNotices } from "./partner-network-notifications.js";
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
  return { room, api, output, send, response, scope, notices, poll: () => notices.poll(api, owner, scope.signal, output) };
}

function nativeSetup() {
  const f = setupPhoto();
  const native = { enabled: vi.fn(() => true), publish: vi.fn(async (_rows: readonly wire.NativeTaskStatusGroup[]) => true) };
  Object.assign(f.output, { native });
  const selected = (thread = "", mentioned = false) => {
    const message = f.send(thread);
    message.createdAtMs = 321n;
    if (mentioned) message.mentions.push("me");
    f.room.notifications!.mentioned = mentioned;
    const pointer = f.room.notifications!.alerts.at(-1)!;
    pointer.mentioned = mentioned;
    f.room.notifications!.attention = pointer;
    return message;
  };
  const last = () => native.publish.mock.calls.at(-1)![0];
  const focus = (group: wire.NativeTaskStatusGroup) => f.notices.focusGroup(f.api, group.id, wire.remoteEntryToken({
    sessionId: group.id, updatedAt: group.updatedAt, phase: "completed", completionIdentity: group.token }), f.scope.signal);
  return { ...f, native, selected, last, focus };
}

it("covers the gap between a group window's boot read and subscription without replay on remount", async () => {
  const binding = { kind: "group", profileId: "home", serverId: "server", conversationId: "network:join:room" } as const;
  const target = { ...binding, messageLink: "joko://partner-group/network%3Ajoin%3Aroom?server=server&message=one&sequence=1" };
  const activate = vi.fn(), stop = vi.fn();
  const windows = { getPartnerOwner: vi.fn(async () => target), onPartnerMessage: vi.fn(() => stop) };
  const dispose = observeGroupWindowMessages(windows, binding, activate);
  await Promise.resolve();
  expect(activate).toHaveBeenCalledExactlyOnceWith(target);
  dispose();
  const remount = observeGroupWindowMessages(windows, target, activate);
  await Promise.resolve();
  remount();
  observeGroupWindowMessages(windows, binding, activate)();
  await Promise.resolve();
  expect(activate).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(3);
});

it("keeps an existing unread selection passive outside the delivery batch and picks up a new reply only once", async () => {
  const { selected, room, output, api, poll, last, focus, actor } = nativeSetup();
  actor.nickname = "Alice";
  api.readPartnerNetworkAvatar.mockResolvedValue(create(wire.ReadPartnerNetworkAvatarResponseSchema, { jpeg }));
  selected("", true);
  room.notifications!.alerts = [];
  await poll();
  const first = last()[0]!;
  expect(first).toMatchObject({ title: "Team A", detail: "Alice: New message", updatedAt: 321, mentioned: true, reveal: false });
  expect(first.members[1]).toMatchObject({ name: "Alice", artwork: expect.stringMatching(/^data:image\/jpeg;base64,/u) });
  expect(JSON.stringify(first)).not.toContain("message-1");
  await poll();
  expect(api.getPartnerNetwork).toHaveBeenCalledTimes(1);
  output.focusedGroup.mockReturnValue("network:join:room");
  selected(); await poll();
  expect(last()[0]!.reveal).toBe(false);
  const reply = selected("thread", true); await poll();
  const group = last()[0]!;
  expect(group).toMatchObject({ id: first.id, detail: "Thread · Alice: New message", mentioned: true, reveal: true });
  expect(group.token).not.toBe(first.token);
  expect(api.getPartnerNetwork).toHaveBeenCalledTimes(3);
  await expect(focus(first)).resolves.toBeUndefined();
  const selectedReply = await focus(group);
  expect(groupAlertTarget(selectedReply!)).toEqual({ kind: "group", profileId: "home", serverId: "server",
    conversationId: "network:join:room", messageLink: "joko://partner-group/network%3Ajoin%3Aroom?server=server&message=message-3&sequence=3&thread=thread" });
  expect(selectedReply).toEqual({ kind: "groupMessage", ...owner, groupId: "network:join:room",
    messageId: reply.id, threadRootId: "thread", sequence: String(reply.sequence) });
  await poll();
  expect(last()[0]!.reveal).toBe(false);
  expect(api.getPartnerNetwork).toHaveBeenCalledTimes(4);
  expect(output.notify).not.toHaveBeenCalled();
  room.notifications!.mode = "none"; room.notifications!.revision++;
  await poll();
  expect(last()).toEqual([]);
  await expect(focus(group)).resolves.toBeUndefined();
});

it("uses the system notification only if the original status window cannot take the group alert", async () => {
  const { native, selected, output, poll, last, api } = nativeSetup();
  await poll();
  native.publish.mockResolvedValueOnce(false);
  selected(); await poll();
  expect(last()[0]?.reveal).toBe(true);
  expect(output.notify).toHaveBeenCalledTimes(1);
  output.enabled.mockReturnValue(false);
  selected(); await poll();
  expect(last()[0]?.reveal).toBe(false);
  expect(output.notify).toHaveBeenCalledTimes(1);
  api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("revoked", Code.PermissionDenied));
  await poll();
  expect(last()).toEqual([]);
});

it.each(["read", "muted", "replaced", "changed membership", "wrong root", "deleted", "edited", "retired"])(
  "rejects a %s group card on click and never navigates to another message", async reason => {
    const { selected, poll, focus, last, api, response, notices } = nativeSetup();
    selected("thread"); await poll();
    const row = last()[0]!;
    api.getPartnerNetwork.mockImplementationOnce(async () => {
      const result = clone(wire.GetPartnerNetworkResponseSchema, response()), { room, history } = result.snapshot!;
      if (reason === "read") room!.notifications!.attention = undefined;
      if (reason === "muted") room!.notifications!.mode = "none";
      if (reason === "replaced") room!.hostServerId = "other";
      if (reason === "changed membership") room!.members[0]!.accessRevision++;
      if (reason === "wrong root") history!.threadRoot!.id = "elsewhere";
      if (reason === "deleted") history!.entries[0]!.message!.deleted = true;
      if (reason === "edited") history!.entries[0]!.message!.revision++;
      if (reason === "retired") notices.resetGroups();
      return result;
    });
    await expect(focus(row)).resolves.toBeUndefined();
  });

it("resolves a read reply by its exact membership, root and position without using an alert as authority", async () => {
  const { api, room, send, response, scope } = setup();
  const reply = send("thread");
  room.notifications!.alerts = [];
  reply.authorId = room.selfId;
  const link = { serverId: "original", groupId: "network:join:room", position: {
    messageId: reply.id, threadRootId: reply.threadRootId, sequence: reply.sequence
  } };
  const open = () => wire.readNetworkMessageLink(api, "original", link, scope.signal);
  await expect(wire.readNetworkMessageLink(api, "other", link, scope.signal)).resolves.toBeUndefined();
  expect(api.listPartnerNetwork).not.toHaveBeenCalled();
  await expect(open()).resolves.toEqual(room);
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
    await expect(open()).resolves.toBeUndefined();
  }
  api.getPartnerNetwork.mockImplementationOnce(async () => { scope.abort(); return response(); });
  await expect(open()).resolves.toBeUndefined();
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
