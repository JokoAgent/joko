import { clone, create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as wire from "@joko/contracts";
import { expect, it, vi } from "vitest";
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
    room.unread = true;
    room.revision++;
    room.notifications!.alerts.push(create(wire.PartnerNetworkAlertSchema, { messageId: message.id, sequence, threadRootId }));
    return message;
  };
  const notices = new PartnerNetworkNotices(), scope = new AbortController();
  const response = () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
    room, messages, threads: [{ rootId: "thread", rootText: "The topic" }]
  } });
  const api = {
    listPartnerNetwork: vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [room] })),
    getPartnerNetwork: vi.fn(async () => response())
  };
  const output = {
    current: vi.fn(() => true), enabled: vi.fn(() => true), locale: () => "en", badge: vi.fn(),
    focusedGroup: vi.fn((): string | undefined => undefined), notify: vi.fn(async () => {})
  };
  return { room, api, output, send, response, scope, poll: () => notices.poll(api, owner, scope.signal, output) };
}

it("baselines existing messages, suppresses the visible main timeline and opens a followed original thread once", async () => {
  const { poll, send, api, output, room } = setup();
  send(); await poll();
  expect(api.getPartnerNetwork).not.toHaveBeenCalled();
  output.focusedGroup.mockReturnValue("network:join:room");
  send(); send("thread"); await poll(); await poll();
  expect(output.badge).toHaveBeenLastCalledWith(["network:join:room"]);
  expect(api.getPartnerNetwork).toHaveBeenCalledExactlyOnceWith(
    { roomId: "room", joinId: "join", threadRootId: "thread", afterSequence: 2n }, expect.anything());
  expect(output.notify).toHaveBeenCalledExactlyOnceWith({ title: "Joko · Team A · The topic", body: "Peer: New message",
    navigation: { kind: "groupMessage", ...owner, groupId: "network:join:room", messageId: "message-3", threadRootId: "thread", sequence: "3" } });
  room.notifications!.mode = "none"; room.notifications!.revision++; send(); await poll();
  expect(output.badge).toHaveBeenLastCalledWith([]);
  room.notifications!.mode = "all"; room.notifications!.revision++; await poll();
  expect(output.notify).toHaveBeenCalledTimes(1);
});

it.each(["revoked", "read", "deleted", "disabled", "hidden", "replaced", "aborted", "different room"])(
  "discards a %s notification while fetching the exact page", async reason => {
    const { poll, send, api, output, response, scope } = setup();
    await poll(); send();
    api.getPartnerNetwork.mockImplementationOnce(async () => {
      const result = clone(wire.GetPartnerNetworkResponseSchema, response()), snapshot = result.snapshot!;
      if (reason === "revoked") throw new ConnectError("denied", Code.PermissionDenied);
      if (reason === "read") snapshot.room!.unread = false;
      if (reason === "deleted") snapshot.messages[0]!.deleted = true;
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
