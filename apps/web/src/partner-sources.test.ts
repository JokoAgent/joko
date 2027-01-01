// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EndpointTrustError } from "@joko/connection-transport/trust";
import type { AppController } from "./controller.js";
import { acceptsPartnerDrop, groupDrop, partnerSplitDrop, resolvePartnerDrop, takePartnerDrop, withPartnerSplitDrag } from "./partner-split-drag.js";
import type { GatewayCallbacks, OrchestratorGateway } from "./gateway.js";
import { emptySnapshot, type AppSnapshot, type ConnectionProfile, type PartnerProfileView, type PartnerSessionView } from "./model.js";
import { PartnerSourceDirectory, parsePartnerSourceCache, partnerSourceKey, partnerSourceRows, validatePartnerSourceSession } from "./partner-sources.js";

beforeEach(() => localStorage.clear());
const first: ConnectionProfile = { id: "connection-a", deviceId: "device-a", serverId: "node-a", name: "Node A", origin: "https://a.example" };
const second: ConnectionProfile = { id: "connection-b", deviceId: "device-b", serverId: "node-b", name: "Node B", origin: "https://b.example" };

describe("independent Partner source directory", () => {
  it("excludes archived remote profiles and rejects incompatible cached archived rows while keeping active and paused display rows", () => {
    const base = profile(first);
    const rows = partnerSourceRows({ directory: { revision: 1n, activeCount: 2, archivedCount: 1, errorCount: 0, updatedAt: 1, templates: [] },
      partners: [{ ...base, activity: { ...base.activity, latestReplyAt: 84 } }, { ...base, id: "paused", lifecycle: "paused" }, { ...base, id: "archived", lifecycle: "archived" }, { ...base, id: "deleted", lifecycle: "deleted" }] });
    expect(rows.map(row => row.id)).toEqual(["same-partner", "paused"]);
    const key = partnerSourceKey(first), cache = { version: 1, sourceKey: key, rows: rows.map(row => ({ ...row, revision: row.revision.toString() })) };
    expect(parsePartnerSourceCache(JSON.stringify(cache), key).map(row => row.id)).toEqual(["same-partner", "paused"]);
    expect(parsePartnerSourceCache(JSON.stringify(cache), key).map(row => row.activityAt)).toEqual([84, base.createdAt]);
    expect(parsePartnerSourceCache(JSON.stringify({ ...cache, rows: [{ ...cache.rows[0], activityAt: -1 }] }), key)).toEqual([]);
    cache.rows.push({ ...cache.rows[0]!, id: "archived", lifecycle: "archived" });
    expect(parsePartnerSourceCache(JSON.stringify(cache), key)).toEqual([]);
  });
  it("keeps same-ID Partners separate and proves anonymous identity before decrypting each credential", async () => {
    const view = fixture(); view.directory.sync([first, second]); await view.directory.refreshAll();
    expect(view.order).toEqual(["probe:node-a", "probe:node-b", "secret:node-a", "secret:node-b"]);
    expect(view.directory.getSources().map(source => [source.key, source.status, source.rows[0]?.displayName])).toEqual([
      [partnerSourceKey(first), "online", "Partner on Node A"], [partnerSourceKey(second), "online", "Partner on Node B"]
    ]);
    expect(view.connections).toEqual([{ profileId: first.id, options: { snapshotOnly: true } }, { profileId: second.id, options: { snapshotOnly: true } }]);
    const resolved = await view.directory.resolve(partnerSourceKey(second), "same-partner", new AbortController().signal);
    expect(resolved.session.id).toBe("session-node-b");
    view.directory.dispose();
  });
  it("limits the archived Partner list to a live authenticated directory and never persists it", async () => {
    const view = fixture();
    view.archived.add(first.id);
    view.names.set(first.id, "Private archive");
    view.directory.sync([first]);
    await view.directory.refreshAll();
    const [source] = view.directory.getSources();
    expect(source!.rows).toEqual([]);
    const row = profile(first);
    expect(source!.archived).toEqual([{ id: row.id, displayName: "Private archive", revision: row.revision, homeTargetId: row.homeTargetId }]);
    expect(JSON.stringify(localStorage)).not.toContain("Private archive");
    view.directory.setForeground(false);
    expect(view.directory.getSources()[0]!.archived).toBeUndefined();
    view.archived.delete(first.id);
    view.directory.setForeground(true);
    await view.directory.refreshAll();
    expect(view.directory.getSources()[0]!.archived).toBeUndefined();
    expect(view.directory.getSources()[0]!.rows).toHaveLength(1);
    view.directory.dispose();
  });
  it("pins and unpins only on the original paired computer, with no authority in cached or revoked cards", async () => {
    const view = fixture();
    view.directory.sync([first, second]); await view.directory.refreshAll();
    const source = () => view.directory.getSources().find(item => item.profileId === second.id)!;
    const original = source();
    const pin = (s = source()) => view.directory.pin(s.key, s.epoch, s.rows[0]!);
    await pin();
    expect(view.pins).toEqual(new Map([[second.id, 100]]));
    expect(source().rows[0]!.pinnedAt).toBe(100);
    const restored = fixture(); restored.directory.sync([second]);
    const cached = restored.directory.getSources()[0]!;
    expect(cached.rows[0]!.pinnedAt).toBe(100);
    await expect(restored.directory.pin(cached.key, cached.epoch, cached.rows[0]!)).rejects.toThrow();
    await expect(pin(original)).rejects.toThrow("source changed");
    await pin();
    expect(view.pins.size).toBe(0);
    expect(source().rows[0]!.pinnedAt).toBeUndefined();
    view.pins.set(second.id, 123);
    await expect(pin()).rejects.toThrow("changed");
    expect(source().rows[0]!.pinnedAt).toBe(123);
    view.revokedOwners.add(second.id);
    await expect(pin()).rejects.toThrow();
    expect(view.pinWrites.mock.calls).toEqual([[second.id, "same-partner", 1n, true], [second.id, "same-partner", 1n, false]]);
    expect(source().status).toBe("accessDenied");
    restored.directory.dispose(); view.directory.dispose();
  });
  it("isolates live canonical attention for same-ID Partners and drops it on owner retirement without caching task state", async () => {
    const view = fixture();
    view.states.set(first.id, "waiting"); view.states.set(second.id, "error");
    view.directory.sync([first, second]);
    await view.directory.refreshAll();
    const attention = () => view.directory.getSources().map(source => source.attention?.get("same-partner"));
    expect(attention()).toEqual(["waiting", "error"]);
    expect(localStorage.length).toBe(2);
    for (let i = 0; i < localStorage.length; i++) {
      expect(localStorage.getItem(localStorage.key(i)!)).not.toMatch(/waiting|error|session-node|attention/);
    }
    view.directory.invalidate(first.id);
    expect(attention()).toEqual([undefined, "error"]);
    view.states.clear();
    await view.directory.refreshAll();
    expect(attention()).toEqual([undefined, undefined]);
    view.directory.dispose();
  });
  it("clears a source's cached cards and leaves its credential unread when endpoint proof fails", async () => {
    const view = fixture();
    const saved = { ...first, origin: "http://192.168.10.2:3030", endpointPublicKey: `ed25519:${"a".repeat(64)}` };
    const key = partnerSourceKey(saved);
    view.directory.sync([saved]);
    await view.directory.refresh(key);
    expect(view.directory.getSources()[0]).toMatchObject({ status: "online", rows: [{ id: "same-partner" }] });
    view.probe.mockRejectedValueOnce(new EndpointTrustError());
    view.readAuthKey.mockClear();
    await view.directory.refresh(key);
    expect(view.readAuthKey).not.toHaveBeenCalled();
    expect(view.directory.getSources()[0]).toMatchObject({ status: "identityMismatch", rows: [] });
    expect(localStorage.getItem("joko.partner-source.v1." + key)).toBeNull();
    view.directory.dispose();
  });
  it("keeps only the failed source's display shard while the other source updates and clears revoked identities", async () => {
    const view = fixture(); view.directory.sync([first, second]); await view.directory.refreshAll();
    view.failedReads.add(first.id); view.names.set(second.id, "Updated B"); await view.directory.refreshAll();
    expect(view.directory.getSources().map(source => [source.status, source.rows[0]?.displayName])).toEqual([["readFailed", "Partner on Node A"], ["online", "Updated B"]]);
    view.revoked.add(first.id); await view.directory.refresh(partnerSourceKey(first));
    expect(view.directory.getSources()[0]).toMatchObject({ status: "accessDenied", rows: [] });
    expect(view.directory.getSources()[1]?.rows[0]?.displayName).toBe("Updated B");
    expect(localStorage.getItem("joko.partner-source.v1." + partnerSourceKey(first))).toBeNull();
    view.directory.dispose();
  });
  it("retires late responses on foreground loss and forget, and never reads a credential after node identity changes", async () => {
    const view = fixture(); view.directory.sync([first]); await view.directory.refreshAll();
    const late = deferred(); view.pendingReads.set(first.id, late.promise);
    const refresh = view.directory.refresh(partnerSourceKey(first)); await settle();
    view.directory.setForeground(false); late.resolve(); await refresh;
    expect(view.directory.getSources()[0]).toMatchObject({ status: "offline", rows: [{ displayName: "Partner on Node A" }] });
    view.pendingReads.delete(first.id); view.directory.setForeground(true); view.identityMismatch.add(first.id);
    view.readAuthKey.mockClear(); await view.directory.refresh(partnerSourceKey(first));
    expect(view.readAuthKey).not.toHaveBeenCalled();
    expect(view.directory.getSources()[0]).toMatchObject({ status: "identityMismatch", rows: [] });
    view.directory.sync([]); expect(view.directory.getSources()).toEqual([]); expect(localStorage.length).toBe(0);
    view.directory.dispose();
  });
  it("stores a strict display-only cache, restores offline cards and rejects foreign or expanded cache shapes", async () => {
    const view = fixture(); view.directory.sync([first]); await view.directory.refreshAll();
    const key = partnerSourceKey(first), raw = localStorage.getItem("joko.partner-source.v1." + key)!;
    expect(raw).not.toContain("canonicalSessionId"); expect(raw).not.toContain("identitySource"); expect(raw).not.toContain("modelChain");
    expect(parsePartnerSourceCache(raw, key)).toHaveLength(1); expect(parsePartnerSourceCache(raw, partnerSourceKey(second))).toEqual([]);
    const expanded = JSON.parse(raw); expanded.rows[0].canonicalSessionId = "injected";
    expect(parsePartnerSourceCache(JSON.stringify(expanded), key)).toEqual([]);
    view.directory.dispose(); const restored = fixture(); restored.directory.sync([first]);
    expect(restored.directory.getSources()[0]).toMatchObject({ status: "loading", rows: [{ displayName: "Partner on Node A" }] });
    restored.directory.dispose();
  });
  it("does not truncate a live directory to the display-cache bound", async () => {
    const view = fixture(); view.large.add(first.id); view.directory.sync([first]); await view.directory.refreshAll();
    expect(view.directory.getSources()[0]?.rows).toHaveLength(201);
    expect(localStorage.getItem("joko.partner-source.v1." + partnerSourceKey(first))).toBeNull(); view.directory.dispose();
  });
  it("fences source avatars by the exact source epoch and revision", async () => {
    const view = fixture(); view.images.add(second.id); view.directory.sync([first, second]); await view.directory.refreshAll();
    const image = { sha256: "a".repeat(64), mimeType: "image/png" as const, byteLength: 8 };
    await expect(view.directory.readAvatar(partnerSourceKey(second), "same-partner", 1n, image, new AbortController().signal)).resolves.toBe("data:node-b");
    expect(view.ownerReads).toEqual([second.id]);
    await expect(view.directory.readAvatar(partnerSourceKey(first), "same-partner", 1n, image, new AbortController().signal)).rejects.toThrow("unavailable");
    view.directory.dispose();
  });
  it.each(["avatar", "canonical", "preparation"] as const)("refreshes and rejects a revoked owner before the formal %s read", async operation => {
    const view = fixture(); view.images.add(first.id); view.directory.sync([first]); await view.directory.refreshAll();
    view.revokedOwners.add(first.id);
    const key = partnerSourceKey(first), signal = new AbortController().signal;
    const read = operation === "avatar" ? view.directory.readAvatar(key, "same-partner", 1n, { sha256: "a".repeat(64), mimeType: "image/png", byteLength: 8 }, signal)
      : operation === "canonical" ? view.directory.resolve(key, "same-partner", signal) : view.directory.resolvePreparationProfile(key, "same-partner", signal);
    await expect(read).rejects.toThrow("no longer authorized");
    expect(view.partnerReads).not.toHaveBeenCalled(); expect(view.avatarReads).not.toHaveBeenCalled();
    expect(view.directory.getSources()[0]).toMatchObject({ status: "accessDenied", rows: [] });
    expect(localStorage.getItem("joko.partner-source.v1." + key)).toBeNull(); view.directory.dispose();
  });
  it("does not dispatch an avatar read when its fresh snapshot fails or its source retires while reading", async () => {
    const view = fixture(); view.images.add(first.id); view.directory.sync([first]); await view.directory.refreshAll();
    const read = () => view.directory.readAvatar(partnerSourceKey(first), "same-partner", 1n, { sha256: "a".repeat(64), mimeType: "image/png", byteLength: 8 }, new AbortController().signal);
    view.failedSnapshots.add(first.id); await expect(read()).rejects.toThrow("snapshot failed");
    view.failedSnapshots.delete(first.id);
    const late = deferred(); view.pendingSnapshots.set(first.id, late.promise);
    const pending = read(), rejected = expect(pending).rejects.toThrow();
    await settle(); view.directory.setForeground(false); late.resolve(); await rejected;
    expect(view.avatarReads).not.toHaveBeenCalled(); expect(view.directory.getSources()[0]?.status).toBe("offline"); view.directory.dispose();
  });
});

it.each(["canonical", "preparation", "avatar"] as const)("lets an active %s read finish before a periodic source refresh", async operation => {
  const view = fixture(); view.images.add(first.id); view.directory.sync([first]); await view.directory.refreshAll();
  const key = partnerSourceKey(first), late = deferred(), signal = new AbortController().signal;
  view.pendingSnapshots.set(first.id, late.promise);
  const reading = operation === "canonical" ? view.directory.resolve(key, "same-partner", signal)
    : operation === "preparation" ? view.directory.resolvePreparationProfile(key, "same-partner", signal)
      : view.directory.readAvatar(key, "same-partner", 1n, { sha256: "a".repeat(64), mimeType: "image/png", byteLength: 8 }, signal);
  const outcome = reading.then(value => ({ value }), error => ({ error }));
  await vi.waitFor(() => expect(view.ownerReads).toEqual([first.id]));
  const refresh = view.directory.refresh(key);
  await settle();
  late.resolve();
  const result = await outcome;
  expect(result).not.toHaveProperty("error");
  expect(result).toMatchObject({ value: operation === "avatar" ? "data:node-a"
    : operation === "canonical" ? { session: { id: "session-node-a" } } : { id: "same-partner" } });
  await refresh;
  expect(view.directory.getSources()[0]?.status).toBe("online");
  view.directory.dispose();
});

it("keeps explicit source revocation immediate while a periodic refresh waits for a navigation read", async () => {
  const view = fixture(); view.directory.sync([first]); await view.directory.refreshAll();
  const key = partnerSourceKey(first), late = deferred(); view.pendingSnapshots.set(first.id, late.promise);
  const reading = view.directory.resolve(key, "same-partner", new AbortController().signal);
  const outcome = reading.then(value => ({ value }), error => ({ error }));
  await vi.waitFor(() => expect(view.ownerReads).toEqual([first.id]));
  const refresh = view.directory.refresh(key), credentialReads = view.readAuthKey.mock.calls.length;
  view.directory.invalidate(first.id); late.resolve();
  expect(await outcome).toHaveProperty("error");
  await refresh;
  expect(view.readAuthKey).toHaveBeenCalledTimes(credentialReads);
  expect(view.directory.getSources()[0]).toMatchObject({ status: "accessDenied", rows: [] });
  view.directory.dispose();
});

it("lets a foreground replacement resolve without waiting for a retired source read", async () => {
  const view = fixture(); view.directory.sync([first]); await view.directory.refreshAll();
  const key = partnerSourceKey(first), late = deferred(); view.pendingSnapshots.set(first.id, late.promise);
  const retired = view.directory.resolve(key, "same-partner", new AbortController().signal)
    .then(value => ({ value }), error => ({ error }));
  await vi.waitFor(() => expect(view.ownerReads).toEqual([first.id]));
  view.directory.setForeground(false); view.directory.setForeground(true);
  view.pendingSnapshots.delete(first.id);
  let replacement: Awaited<ReturnType<typeof view.directory.resolve>> | undefined;
  const current = view.directory.resolve(key, "same-partner", new AbortController().signal).then(value => { replacement = value; });
  try {
    await vi.waitFor(() => expect(replacement?.session.id).toBe("session-node-a"));
  } finally {
    late.resolve(); await current;
    expect(await retired).toHaveProperty("error");
    view.directory.dispose();
  }
});

describe("dragging a Partner into a split", () => {
  async function selectedPartner() {
    const { directory } = fixture();
    directory.sync([first, second]);
    await directory.refreshAll();
    const [local, remote] = directory.getSources();
    const state = { activeProfile: first, connectionGeneration: 1, connectionState: "connected", snapshot: ownerSnapshot(first),
      partnerSources: directory.getSources() };
    const getPartner = vi.fn(async () => profile(first));
    const controller = { state, getPartner, listPartnerSessions: async () => [link(first)],
      withPartnerRosterRead: (_key: string, _epoch: number, signal: AbortSignal, read: (signal: AbortSignal) => Promise<unknown>) => read(signal)
    } as unknown as AppController;
    expect(partnerSplitDrop(controller, remote!.key, remote!.rows[0]!)).toBeUndefined();
    const drop = partnerSplitDrop(controller, local!.key, local!.rows[0]!)!;
    expect(drop).toMatchObject({ id: "same-partner", source: partnerSourceKey(first) });
    directory.dispose();
    return { state, controller, getPartner, drop };
  }

  it("holds the original roster during a formal drop while letting explicit revocation interrupt it", async () => {
    const { directory } = fixture();
    directory.sync([first]);
    await directory.refreshAll();
    const source = () => directory.getSources()[0]!;
    const { key, epoch } = source();
    const gate = Promise.withResolvers<string>();
    const signal = new AbortController().signal;
    const pending = directory.withRosterRead(key, epoch, signal, async () => gate.promise);
    const refresh = directory.refreshAll();
    await Promise.resolve();
    expect(source()).toMatchObject({ epoch, status: "online" });
    gate.resolve("session-node-a");
    await expect(pending).resolves.toBe("session-node-a");
    await refresh;
    expect(source().epoch).not.toBe(epoch);
    const retired = directory.withRosterRead(key, source().epoch, signal, async current => {
      directory.invalidate(first.id);
      expect(current.aborted).toBe(true);
      return "late";
    });
    await expect(retired).rejects.toThrow();
    directory.dispose();
  });

  it("uses an opaque, same-document, single-use drag and clears cancelled gestures", async () => {
    const { controller, drop } = await selectedPartner();
    const row = document.body.appendChild(document.createElement("button"));
    const values = new Map<string, string>();
    const dataTransfer = { get types() { return [...values.keys()]; },
      setData: (key: string, value: string) => values.set(key, value), getData: (key: string) => values.get(key) ?? "" } as unknown as DataTransfer;
    const props = withPartnerSplitDrag({}, drop);
    const start = () => props.onDragStart!({ currentTarget: row, dataTransfer, stopPropagation: vi.fn() } as unknown as Parameters<NonNullable<typeof props.onDragStart>>[0]);
    try {
      start();
      expect(dataTransfer.types).toEqual(["application/x-joko-partner-split"]);
      expect([...values.values()][0]).toMatch(/^[a-f0-9-]{36}$/);
      expect(acceptsPartnerDrop(document.implementation.createHTMLDocument(), dataTransfer)).toBe(false);
      expect(takePartnerDrop(document, { ...dataTransfer, getData: () => "forged" } as DataTransfer)).toBeUndefined();
      expect(takePartnerDrop(document, dataTransfer)).toBe(drop);
      expect(takePartnerDrop(document, dataTransfer)).toBeUndefined();
      await expect(resolvePartnerDrop(() => controller, drop, new AbortController().signal)).resolves.toBe("session-node-a");
      start();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(takePartnerDrop(document, dataTransfer)).toBeUndefined();
      start();
      row.dispatchEvent(new Event("dragend"));
      expect(takePartnerDrop(document, dataTransfer)).toBeUndefined();
    } finally { row.remove(); }
  });

  it("isolates matching Partner ids across computers and fails closed on a late original stream", async () => {
    const { state, controller, getPartner } = await selectedPartner();
    const source = state.partnerSources.find(item => item.profileId === second.id)!;
    const remoteMachineSnapshots = { [second.id]: { profile: second, epoch: 5, snapshot: ownerSnapshot(second) } };
    const binding = { isCurrent: () => true, epoch: 5, profile: second, partnerId: "same-partner", revision: 1n };
    const bindRemotePartner = vi.fn(async () => binding);
    const home = { ...controller, state: { ...state, remoteMachineSnapshots }, bindRemotePartner } as unknown as AppController;
    const drop = partnerSplitDrop(home, source.key, source.rows[0]!)!;
    const signal = new AbortController().signal;
    expect(drop.remoteEpoch).toBe(5);
    const resolve = () => resolvePartnerDrop(() => home, drop, signal);
    await expect(resolve()).resolves.toEqual({ kind: "remote", id: "same-partner", source: source.key });
    expect(bindRemotePartner).toHaveBeenCalledWith(source.key, drop.id, signal);
    for (const change of [{ isCurrent: () => false }, { profile: first }, { revision: 2n }, { epoch: 6 }, { partnerId: "other" }]) {
      bindRemotePartner.mockResolvedValueOnce({ ...binding, ...change });
      await expect(resolve()).rejects.toThrow();
    }
    const late = resolve();
    remoteMachineSnapshots[second.id]!.epoch++;
    await expect(late).rejects.toThrow();
    expect(getPartner).not.toHaveBeenCalled();
  });

  it("checks the live group revision and connection before projecting either group type", async () => {
    const { state, controller } = await selectedPartner();
    const signal = new AbortController().signal;
    const room = { id: "room-1", joinId: "join-1", selfId: "self", revision: 3n,
      members: [{ id: "self", state: "joined" }], state: "active", availability: "available", removedFromList: false };
    const view = { ...controller, partnerGroupApi: () => ({ list: async () => ({ groups: [{ id: "same", revision: { value: 3n } }] }) }),
      partnerNetwork: { listPartnerNetwork: async () => ({ rooms: [room] }) } } as unknown as AppController;
    for (const id of ["same", "network:join-1:room-1"]) {
      const latest = groupDrop(view, id, 3n)!;
      await expect(resolvePartnerDrop(() => view, latest, signal)).resolves.toEqual({ kind: "group", source: partnerSourceKey(first), id });
      await expect(resolvePartnerDrop(() => view, { ...latest, revision: 2n }, signal)).rejects.toThrow();
      const pending = resolvePartnerDrop(() => view, latest, signal);
      state.connectionGeneration++;
      await expect(pending).rejects.toThrow();
    }
    const joined = groupDrop(view, "network:join-1:room-1", 3n)!;
    for (const change of [{ availability: "denied" }, { removedFromList: true }, { selfId: "different" }, { joinId: "join-2" }]) {
      const previous = { ...room };
      Object.assign(room, change);
      await expect(resolvePartnerDrop(() => view, joined, signal)).rejects.toThrow();
      Object.assign(room, previous);
    }
  });

  it.each(["device", "epoch", "connection", "partner", "home", "abort"])("discards a late reply after a change to %s", async change => {
    const { controller, state, drop, getPartner } = await selectedPartner();
    const request = new AbortController();
    if (change === "partner") getPartner.mockResolvedValueOnce({ ...profile(first), revision: 2n });
    const result = resolvePartnerDrop(() => controller, drop, request.signal);
    expect(getPartner).toHaveBeenCalledOnce();
    if (change === "connection") state.connectionGeneration++;
    if (change === "epoch") state.partnerSources = state.partnerSources.map(source => ({ ...source, epoch: source.epoch + 1 }));
    if (change === "device") state.snapshot = { ...state.snapshot, devices: state.snapshot.devices.map(device => ({ ...device, revoked: true })) };
    if (change === "home") state.snapshot = { ...state.snapshot, targets: ownerSnapshot(second).targets };
    if (change === "abort") request.abort();
    await expect(result).rejects.toThrow();
  });
});

describe("fresh Partner canonical navigation", () => {
  it.each(["duplicate", "unavailable", "zeroVersion", "futureVersion", "wrongHome", "wrongBackend", "remoteHome", "closed", "differentPartner", "missingBackend"])("fails closed for %s instead of producing an ordinary task", change => {
    const partner = profile(first), snapshot = ownerSnapshot(first), links = [link(first)];
    if (change === "duplicate") links.push(link(first));
    if (change === "unavailable") links[0] = { ...links[0]!, available: false };
    if (change === "zeroVersion") links[0] = { ...links[0]!, profileVersion: 0n };
    if (change === "futureVersion") links[0] = { ...links[0]!, profileVersion: 2n };
    if (change === "differentPartner") links[0] = { ...links[0]!, partnerId: "other" };
    const altered = change === "wrongHome" ? { ...snapshot, sessions: snapshot.sessions.map(session => ({ ...session, targetId: "wrong" })) }
      : change === "wrongBackend" ? { ...snapshot, targets: snapshot.targets.map(target => ({ ...target, backendId: "other" })) }
      : change === "remoteHome" ? { ...snapshot, targets: snapshot.targets.map(target => ({ ...target, remoteWorkspace: { kind: "ssh" as const, hostId: "h", hostTargetId: "t", workspaceRoot: "/home" } })) }
      : change === "closed" ? { ...snapshot, sessions: snapshot.sessions.map(session => ({ ...session, state: "closed" as const })) }
      : change === "missingBackend" ? { ...snapshot, backends: [] } : snapshot;
    expect(() => validatePartnerSourceSession(partner.id, partner, links, altered)).toThrow("canonical task or home changed");
  });
});

function fixture() {
  const archived = new Set<string>();
  const states = new Map<string, "waiting" | "error">();
  const pins = new Map<string, number>(), pinWrites = vi.fn();
  const order: string[] = [], names = new Map<string, string>(), failedReads = new Set<string>(), revoked = new Set<string>(), identityMismatch = new Set<string>(), large = new Set<string>(), images = new Set<string>(), pendingReads = new Map<string, Promise<void>>();
  const revokedOwners = new Set<string>(), failedSnapshots = new Set<string>(), pendingSnapshots = new Map<string, Promise<void>>(), ownerReads: string[] = [];
  const connections: { profileId: string; options: unknown }[] = [], partnerReads = vi.fn(), avatarReads = vi.fn();
  const readAuthKey = vi.fn(async (profile: ConnectionProfile) => { order.push("secret:" + profile.serverId); return "private-auth-key"; });
  const probe = vi.fn(async (owner: ConnectionProfile) => {
    order.push("probe:" + owner.serverId);
    return { serverId: identityMismatch.has(owner.id) ? "changed" : owner.serverId };
  });
  const directory = new PartnerSourceDirectory({ storage: localStorage, publish: vi.fn(), readAuthKey,
    probe,
    createGateway: (owner, _secret, callbacks: GatewayCallbacks) => {
      const base = ownerSnapshot(owner);
      const snapshot = { ...base, sessions: base.sessions.map(session => ({ ...session, state: states.get(owner.id) ?? session.state })) };
      const partner = () => ({ ...profile(owner), ...(archived.has(owner.id) && { lifecycle: "archived" as const }), pinnedAt: pins.get(owner.id), displayName: names.get(owner.id) ?? "Partner on " + owner.name,
        ...(images.has(owner.id) ? { avatar: { sha256: "a".repeat(64), mimeType: "image/png" as const, byteLength: 8 } } : {}) });
      return { connect: async (options: unknown) => { connections.push({ profileId: owner.id, options }); if (revoked.has(owner.id)) { await callbacks.onAuthenticationInvalidated?.(new Error("revoked") as never); throw new Error("revoked"); } callbacks.onSnapshot?.(snapshot); },
        disconnect: vi.fn(), refresh: async () => { ownerReads.push(owner.id); await pendingSnapshots.get(owner.id); if (failedSnapshots.has(owner.id)) throw new Error("snapshot failed"); callbacks.onSnapshot?.({ ...snapshot, devices: snapshot.devices.map(device => ({ ...device, revoked: revokedOwners.has(owner.id) })) }); },
        setPartnerPinned: async (id: string, revision: bigint, pinned: boolean) => {
          pinWrites(owner.id, id, revision, pinned);
          if (pinned) pins.set(owner.id, 100); else pins.delete(owner.id);
          return { partner: partner(), directory: {} };
        },
        getPartner: async () => { partnerReads(owner.id); return partner(); }, listPartnerSessions: async () => [link(owner)],
        readPartnerAvatar: async () => { avatarReads(owner.id); return "data:" + owner.serverId; },
        listPartners: async () => { await pendingReads.get(owner.id); if (failedReads.has(owner.id)) throw new Error("read failed");
          return { partners: large.has(owner.id) ? Array.from({ length: 201 }, (_, index) => ({ ...partner(), id: "partner-" + index })) : [partner()], directory: {} }; }
      } as unknown as OrchestratorGateway;
    } });
  return { directory, archived, pins, pinWrites, states, order, probe, readAuthKey, names, failedReads, revoked, identityMismatch, large, images, pendingReads, connections, ownerReads, revokedOwners, failedSnapshots, pendingSnapshots, partnerReads, avatarReads };
}
function profile(owner: ConnectionProfile): PartnerProfileView { return { id: "same-partner", revision: 1n, profileVersion: 1n, displayName: "Partner", description: "", avatar: "mint-crane", identitySource: "private identity", templateId: "general", lifecycle: "active", initializationState: "ready", invitationStage: "ready", homeTargetId: "home-" + owner.serverId, canonicalSessionId: "session-" + owner.serverId,
  capabilities: { permissionMode: "ask", planMode: false, modelChain: [] }, usesDirectoryDefaults: true, createdAt: 1, updatedAt: 1,
  activity: { partnerId: "same-partner", unreadReplyCount: 0, artifactCount: 0, activeDelegationCount: 0, readThroughCursor: 0n, readUpdatedAt: 1 } }; }
function link(owner: ConnectionProfile): PartnerSessionView { return { partnerId: "same-partner", sessionId: "session-" + owner.serverId, role: "canonical", profileVersion: 1n, available: true, readOnly: false, archived: false, deleted: false, createdAt: 1, displayName: "Task" }; }
function ownerSnapshot(owner: ConnectionProfile): AppSnapshot { return { ...emptySnapshot(), generation: 1n,
  remoteConnections: [{ id: owner.id, deviceId: owner.deviceId, name: owner.name, state: "connected" }],
  devices: [{ id: owner.deviceId, name: "Device", defaultDisplayName: "Device", revision: 1n, kind: "web", platform: "web", appVersion: "1", revoked: false, remoteControlEnabled: false, presence: "online" }],
  backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
  targets: [{ id: "home-" + owner.serverId, revision: 1n, backendId: "backend", name: "Home", workspaceId: "workspace", workspaceName: "Home", trusted: true, archived: false, pinned: false }],
  sessions: [{ id: "session-" + owner.serverId, targetId: "home-" + owner.serverId, backendId: "backend", name: "Task", state: "idle", pinned: false, archived: false, generation: 1n, fastMode: false, planMode: false, permissionMode: "ask", updatedAt: 1 }] }; }
function deferred() { let resolve!: () => void; return { promise: new Promise<void>(done => { resolve = done; }), resolve }; }
async function settle() { for (let index = 0; index < 12; index += 1) await Promise.resolve(); }
