import { create } from "@bufbuild/protobuf";
import * as wire from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { loadNetworkNotice, reconcileNetworkNotices } from "./mobile-network-alerts";

function setup() {
  const pos = { threadRootId: "thread", sequence: 301n, messageId: "reply" };
  const room = create(wire.PartnerNetworkRoomSchema, { id: "room", joinId: "join", selfId: "me", hostServerId: "other",
    state: "active", availability: "available", notifications: { mode: "all", alerts: [pos] }, unreadCount: 1n, latestSequence: 301n,
    members: [{ id: "me", kind: "human", state: "joined" }] });
  const api = {
    ownerKey: "profile",
    listPartnerNetwork: vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [room] })),
    getPartnerNetwork: vi.fn(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room, readingAfterSequence: 300n, messages: [{ id: "reply", sequence: 301n, threadRootId: "thread", authorId: "other" }]
    } }))
  };
  const source = { authority: () => ({ key: "key", serverId: "server-1" }), api: () => api, enabled: true };
  const entry = (identifier: string, intent: string) => ({ request: { identifier, content: { data: { intent } } } });
  const url = "joko://partner-group/network%3Ajoin%3Aroom?server=server-1&message=reply&sequence=301&thread=thread";
  const native = {
    list: async () => [entry("keep", url), entry("old", url.replace("reply", "old")), entry("foreign", url.replace("server-1", "server-2")),
      entry("task", "joko://task/one?server=server-1"), entry("step", "joko://partner-group/local?server=server-1")],
    dismiss: vi.fn(async (_id: string) => {})
  };
  const scope = new AbortController();
  return { room, api, pos, source, native, scope, sync: () => reconcileNetworkNotices(native, source, scope.signal) };
}

it("binds a notification to the exact visible message, original group and owner", async () => {
  const { room, api, pos } = setup();
  const open = () => loadNetworkNotice(api, "network:join:room", pos);
  await expect(open()).resolves.toMatchObject({ room, ownerKey: "profile", position: pos });
  expect(api.getPartnerNetwork).toHaveBeenCalledWith({ roomId: "room", joinId: "join", threadRootId: "thread", afterSequence: 300n });
  await expect(loadNetworkNotice(api, "network:host:room", pos)).rejects.toThrow();
  for (const change of [{ deleted: true }, { sequence: 302n }, { authorId: "me" }, { threadRootId: "" }]) {
    const original = await api.getPartnerNetwork();
    Object.assign(original.snapshot!.messages[0]!, change);
    api.getPartnerNetwork.mockResolvedValueOnce(original);
    await expect(open()).rejects.toThrow();
  }
  room.availability = "denied";
  await expect(open()).rejects.toThrow();
});

it("retires read, revoked and muted network banners while preserving unrelated task and group-step notifications", async () => {
  const { room, native, sync, source } = setup();
  expect(await sync()).toBe(true);
  expect(native.dismiss.mock.calls.flat()).toEqual(["old", "foreign"]);
  for (const change of [{ unreadCount: 0n }, { removedFromList: true }, { availability: "denied" }]) {
    Object.assign(room, { unreadCount: 1n, removedFromList: false, availability: "available" }, change);
    native.dismiss.mockClear();
    expect(await sync()).toBe(false);
    expect(native.dismiss.mock.calls.flat()).toEqual(["keep", "old", "foreign"]);
  }
  room.availability = "available";
  room.notifications!.mode = "none";
  expect(await sync()).toBe(false);
  source.enabled = false;
  room.notifications!.mode = "all";
  expect(await sync()).toBe(false);
});

it("leaves a transiently unavailable source alone and cancels native dismissal when the reading owner changes", async () => {
  const { room, api, native, scope, sync } = setup();
  room.availability = "unavailable";
  expect(await sync()).toBe(true);
  expect(native.dismiss.mock.calls.flat()).toEqual(["foreign"]);
  native.dismiss.mockClear();
  api.listPartnerNetwork.mockRejectedValueOnce(new Error("offline"));
  expect(await sync()).toBe(true);
  api.listPartnerNetwork.mockImplementationOnce(async () => { scope.abort(); return create(wire.ListPartnerNetworkResponseSchema, {}); });
  await sync();
  expect(native.dismiss).not.toHaveBeenCalled();
});
