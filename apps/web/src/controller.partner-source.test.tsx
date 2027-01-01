// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { GetPartnerGlanceResponseSchema, PartnerGlanceRowSchema, PartnerTaskGroupSchema, partnerChannelSelection,
  ReadPartnerChannelResponseSchema, type PartnerChannelSelection } from "@joko/contracts";
import { rememberEndpointTransport, trustedEndpointPublicKey, trustedEndpointTransport } from "@joko/connection-transport/trust";
import { watchTaskDeletions, type PendingTaskDeletion, type TaskDeletionReceipt } from "./task-deletion-receipt.js";
import { useAppController, type AppController } from "./controller.js";
import { createOrchestratorGateway, probeOrchestratorOrigin, type OrchestratorGateway } from "./gateway.js";
import { DEFAULT_UI_PREFERENCES, LocalState } from "./local-state.js";
import { emptyTaskTeams } from "./task-teams.test-support.js";
import { emptySnapshot, type AppSnapshot, type ConnectionProfile, type PartnerProfileView } from "./model.js";
import { partnerSourceKey } from "./partner-sources.js";

vi.mock("./gateway.js", async importOriginal => ({ ...await importOriginal<typeof import("./gateway.js")>(), createOrchestratorGateway: vi.fn(), probeOrchestratorOrigin: vi.fn() }));
let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  localStorage.clear(); window.history.replaceState(null, "", "/#/partners"); });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const first: ConnectionProfile = { id: "connection-a", serverId: "node-a", deviceId: "device-a", origin: "https://a.example", name: "A" };
const second: ConnectionProfile = { id: "connection-b", serverId: "node-b", deviceId: "device-b", origin: "https://b.example", name: "B" };

it("opens public task and message links only on the confirmed saved machine", async () => {
  const view = await mount();
  const link = "joko://task/same-independent?server=node-b&message=original&event=sent";
  for (const invalid of [link + "&profile=connection-a", link.replace("node-b", "unknown"),
    link.replace("same-independent", "missing"), link + "&message=other"]) {
    await act(async () => { await expect(view.app()!.openConversationLink!(invalid, false)).rejects.toThrow(); await settle(); });
    expect(view.app()!.state.activeProfile?.id).toBe(first.id);
    expect(window.location.hash).toBe("#/partners");
  }
  await act(async () => { await view.app()!.openConversationLink!(link, false); await settle(); });
  expect(view.app()!.state.activeProfile?.id).toBe(second.id);
  expect(view.app()!.state.route).toMatchObject({ kind: "session", sessionId: "same-independent", profileId: second.id,
    serverId: second.serverId, messageId: "original", messageEventId: "sent" });
});

it("carries the clipboard profile and exact anchor into a separate task window without changing the parent", async () => {
  const view = await mount(), open = vi.fn(async () => ({ opened: true }));
  vi.stubGlobal("jokoDesktop", { capabilities: ["session.windows"], sessionWindows: { open } });
  const link = "joko://task/same-independent?profile=connection-b&message=m&event=e";
  await act(async () => {
    await expect(view.app()!.openConversationLink!(link.replace("same-independent", "session-node-a"), true)).rejects.toThrow();
    await view.app()!.openConversationLink!(link, true);
    await settle();
  });
  expect(open).toHaveBeenCalledExactlyOnceWith({ sessionId: "same-independent", profileId: second.id, messageId: "m", messageEventId: "e" });
  expect(view.app()!.state.activeProfile?.id).toBe(first.id);
  expect(window.location.hash).toBe("#/partners");
});

const replyLink = "joko://partner-group/network%3Ajoin%3Aroom?server=node-b&message=reply&sequence=17&thread=root";
function roomApi(allowed: boolean) {
  const room = { id: "room", joinId: "join", selfId: "me", hostServerId: "host", state: "active", revision: 3n,
    availability: "available", members: [{ id: "me", kind: "human", state: allowed ? "joined" : "left" }] };
  return {
    listPartnerNetwork: async () => ({ rooms: [room] }),
    getPartnerNetwork: async () => ({ snapshot: { room, history: { anchorSequence: 17n, threadRoot: { id: "root" },
      entries: [{ message: { id: "reply", threadRootId: "root", sequence: 17n } }] } } })
  };
}

it("revalidates status replies in the original group window, ignores stale owners and keeps its boot address", async () => {
  const owner = { kind: "group", profileId: first.id, serverId: first.serverId, conversationId: "network:join:room" } as const;
  const target = { ...owner, messageLink: replyLink.replace("node-b", first.serverId) };
  const getPartnerOwner = vi.fn<() => Promise<JokoDesktopPartnerWindowOwner>>().mockResolvedValue(owner);
  let wake!: () => void;
  const stop = vi.fn();
  vi.stubGlobal("jokoDesktop", { window: {}, capabilities: ["session.windows"], sessionWindows: { getPartnerOwner,
    onPartnerMessage: (listener: () => void) => { wake = listener; return stop; } } });
  window.history.replaceState(null, "", "/?partnerWindow=group&bootPartner=network%3Ajoin%3Aroom&profile=connection-a&server=node-a");
  const original = window.location.href;
  const view = await mount();
  const app = () => view.app()!.state;
  expect(app().partnerWindowOwner).toEqual(owner);
  const initial = app().navigationRevision;
  view.network.mockReturnValue(roomApi(true));
  let finish!: (value: JokoDesktopPartnerWindowOwner) => void;
  getPartnerOwner.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...target, profileId: second.id });
  await act(async () => { wake(); wake(); await settle(); finish(target); await settle(); });
  expect(app().navigationRevision).toBe(initial);
  getPartnerOwner.mockResolvedValue(target);
  view.network.mockReturnValue(roomApi(false));
  await act(async () => { wake(); await settle(); });
  expect(app().navigationRevision).toBe(initial);
  expect(app().error).toBeTruthy();
  view.network.mockReturnValue(roomApi(true));
  await act(async () => { wake(); await settle(); });
  expect(app().route).toMatchObject({ kind: "partners", groupId: owner.conversationId, profileId: first.id,
    groupMessage: { messageId: "reply", threadRootId: "root", serverId: first.serverId, sequence: "17",
      connectionGeneration: app().connectionGeneration } });
  expect(app().error).toBeUndefined();
  expect(window.location.href).toBe(original);
  expect(stop).toHaveBeenCalled();
});

it("proves a linked reply on its paired node before adoption and again on the active generation", async () => {
  const view = await mount();
  const calls: string[] = [];
  let allowed = false;
  view.network.mockImplementation((profile, active) => {
    const api = roomApi(allowed);
    return { ...api, listPartnerNetwork: async () => {
      calls.push(profile.id + (active ? ":active" : ":source"));
      return api.listPartnerNetwork();
    } };
  });
  const follow = () => view.app()!.openConversationLink!(replyLink, false);
  await act(async () => { await expect(follow()).rejects.toThrow(); await settle(); });
  expect(view.app()!.state.activeProfile?.id).toBe(first.id);
  expect(window.location.hash).toBe("#/partners");
  allowed = true;
  await act(async () => { await follow(); await settle(); });
  expect(calls).toEqual(["connection-b:source", "connection-b:source", "connection-b:active"]);
  expect(view.app()!.state.activeProfile?.id).toBe(second.id);
  expect(view.app()!.state.route).toMatchObject({ kind: "partners", profileId: second.id, groupId: "network:join:room",
    groupMessage: { messageId: "reply", threadRootId: "root", serverId: second.serverId, sequence: "17",
      connectionGeneration: view.app()!.state.connectionGeneration } });
  expect(window.location.hash).not.toContain("reply");
});

it("drops a revoked or superseded room link without handing a delayed result to the next page", async () => {
  const view = await mount();
  view.network.mockImplementation((_, active) => roomApi(!active));
  await act(async () => { await expect(view.app()!.openConversationLink!(replyLink, false)).rejects.toThrow(); await settle(); });
  expect(view.app()!.state.activeProfile?.id).toBe(second.id);
  expect(window.location.hash).toBe("#/partners");
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const api = roomApi(true);
  view.network.mockReturnValue({ ...api, getPartnerNetwork: async () => {
    started.resolve(); await finish.promise; return api.getPartnerNetwork();
  } });
  await act(async () => {
    const opening = view.app()!.openConversationLink!(replyLink, false);
    await started.promise;
    const navigation = Promise.withResolvers<void>();
    view.app()!.navigate({ kind: "partners", groupId: "elsewhere" }, { onSettled: navigation.resolve });
    // Let the obsolete lookup race the actual hash change, then require both receipts.
    finish.resolve();
    await expect(opening).rejects.toThrow();
    await navigation.promise;
  });
  expect(window.location.hash).toBe("#/partners/groups/elsewhere");
  expect(view.app()!.state.route).toMatchObject({ kind: "partners", groupId: "elsewhere" });
  expect(view.app()!.state.machineRouteHandoffPending).toBeFalsy();
});

it("adopts the original node, revalidates its Partner and commits an explicit Partner task route through the real hash handoff", async () => {
  const view = await mount();
  await act(async () => { await view.app()!.openSourcePartner!(partnerSourceKey(second), "same-partner", "session"); await settle(); });
  await vi.waitFor(() => expect(view.app()!.state.route).toMatchObject({ kind: "session", profileId: second.id, partnerId: "same-partner", sessionId: "session-node-b" }));
  expect(window.location.hash).toContain("partner=same-partner"); expect(view.app()!.state.activeProfile?.id).toBe(second.id);
  expect(view.reads.filter(value => value === "active:node-b")).toHaveLength(1);
});
it("binds search deletion and archive confirmations to the reviewed task and its original live stream", async () => {
  const view = await mount(false, undefined, second, undefined, false, true);
  await vi.waitFor(() => expect(view.app()!.state.machinePresenceByProfile[second.id]).toBe("online"));
  const app = view.app()!, source = app.state.remoteMachineSnapshots![second.id]!;
  const task = source.snapshot.sessions.at(-1)!;
  const begin = app.beginRemoteSessionRemoval!;
  expect(() => begin({ ...source, epoch: source.epoch + 1 }, task, "delete")).toThrow("connection changed");
  expect(() => begin({ ...source, profile: { ...second, deviceId: "other" } }, task, "delete")).toThrow("connection changed");
  await expect(begin(source, { ...task, generation: 19n }, "delete")()).rejects.toThrow("task changed");
  const outside = { ...task, id: "outside", activeCollaborationLead: true };
  const reread = begin(source, outside, "delete");
  view.remoteLookup.mockResolvedValueOnce(outside);
  expect((await reread()).preflight.activeLeadSessionIds).toEqual(["outside"]);
  expect(view.remoteLookup).toHaveBeenCalledWith(second.id, "outside");
  view.remoteLookup.mockResolvedValueOnce({ ...outside, generation: 7n });
  await expect(reread()).rejects.toThrow("task changed");
  const unavailable = await begin(source, task, "archive")();
  expect(unavailable.preflight.archiveUnavailable).toBe(true);
  await expect(unavailable.apply(false)).rejects.toThrow();
  expect(view.archiveRemote).not.toHaveBeenCalled();
  const confirmation = "d".repeat(64);
  view.removal.mockResolvedValueOnce({ hasWorktree: true, dirty: true, gitOperation: true, activeBoundScheduleCount: 1,
    activeBoundScheduleNames: ["Nightly"], archiveConfirmation: confirmation });
  const archived = await begin(source, task, "archive")();
  expect(archived.preflight).toMatchObject({ activeBoundScheduleNames: ["Nightly"], gitOperationCount: 1 });
  await act(async () => { await archived.apply(false); });
  expect(view.archiveRemote).toHaveBeenCalledExactlyOnceWith(second.id, task.id, true, confirmation);
  const publish = view.remoteStreams.get(second.id)!;
  const next = { ...source.snapshot, sessions: [{ ...task, activeCollaborationLead: true }] };
  await act(async () => { publish(next); await settle(); });
  const review = begin(source, task, "delete");
  const old = await review(), checked = await review();
  expect(checked.preflight).toMatchObject({ activeLeadSessionIds: [task.id], gitOperationCount: 1 });
  await expect(old.apply(false)).rejects.toThrow();
  await act(async () => { publish(undefined); publish(next); await settle(); });
  await expect(checked.apply(false)).rejects.toThrow();
  expect(view.deleteRemote).not.toHaveBeenCalled();
  const fresh = view.app()!.state.remoteMachineSnapshots![second.id]!;
  const final = await begin(fresh, task, "delete")();
  await act(async () => { await final.apply(false); });
  await expect(final.apply(false)).rejects.toThrow();
  const [owner, record] = view.claimDeletion.mock.calls[0]!;
  expect(owner.id).toBe(second.id);
  expect(record).toMatchObject({ kind: "session", id: task.id, deleteNative: false });
  expect(view.deleteRemote).toHaveBeenCalledExactlyOnceWith(second.id, task.id, false, record.operationId);
  expect(view.finishDeletion).toHaveBeenCalledExactlyOnceWith(owner, record, [task.id]);
});

it("rechecks the original task after claiming a deletion and before sending it", async () => {
  const view = await mount(false, undefined, second, undefined, false, true);
  await vi.waitFor(() => expect(view.app()!.state.machinePresenceByProfile[second.id]).toBe("online"));
  const app = view.app()!, source = app.state.remoteMachineSnapshots![second.id]!;
  const task = source.snapshot.sessions.at(-1)!;
  const reviewed = await app.beginRemoteSessionRemoval!(source, task, "delete")();
  view.claimDeletion.mockImplementationOnce(async (_, record) => {
    await act(async () => {
      view.remoteStreams.get(second.id)!({ ...source.snapshot, sessions: [{ ...task, generation: task.generation + 1n }] });
      await settle();
    });
    return record;
  });
  await expect(reviewed.apply(false)).rejects.toThrow("task changed");
  expect(view.deleteRemote).not.toHaveBeenCalled();
  expect(view.finishDeletion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: second.id }),
    view.claimDeletion.mock.calls[0]![1], []);
});

it("checks again when a new uncertain receipt arrives during the pairing startup read", async () => {
  let complete!: (pending: boolean) => void;
  const recover = vi.fn(async (_signal: AbortSignal) => false)
    .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const pending = new EventTarget();
  const stop = watchTaskDeletions({ pending, recover, remove: vi.fn() });
  try {
    pending.dispatchEvent(new Event("pending"));
    window.dispatchEvent(new Event("focus"));
    expect(recover).toHaveBeenCalledTimes(1);
    complete(false);
    await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2));
  } finally { stop(); }
  window.dispatchEvent(new Event("online"));
  expect(recover).toHaveBeenCalledTimes(2);
  expect(recover.mock.calls[1]![0].aborted).toBe(true);
});

it("resumes a lost removal reply on the same paired computer without deleting twice or clearing local drafts", async () => {
  const view = await mount(false, undefined, second, undefined, false, true);
  await vi.waitFor(() => expect(view.app()!.state.machinePresenceByProfile[second.id]).toBe("online"));
  const app = view.app()!, source = app.state.remoteMachineSnapshots![second.id]!;
  const task = source.snapshot.sessions.at(-1)!;
  const review = app.beginRemoteSessionRemoval!(source, task, "delete");
  view.deleteRemote.mockRejectedValueOnce(new Error("reply lost"));
  await expect((await review()).apply(true)).rejects.toThrow("reply lost");
  const [owner, record] = view.claimDeletion.mock.calls[0]!;
  expect(owner.id).toBe(second.id);
  expect(record).toMatchObject({ kind: "session", id: task.id, deleteNative: true });
  expect(view.readDeletion).toHaveBeenCalledWith(second.id, record);
  expect(view.finishDeletion).not.toHaveBeenCalled();
  await expect((await app.beginRemoteSessionRemoval!(source, task, "delete")()).apply(true)).rejects.toThrow("original task deletion");
  expect(view.deleteRemote).toHaveBeenCalledExactlyOnceWith(second.id, task.id, true, record.operationId);
  const publish = view.remoteStreams.get(second.id)!;
  await act(async () => { publish(undefined); await settle(); });
  view.readDeletion.mockResolvedValue({ state: "succeeded" });
  window.dispatchEvent(new Event("focus"));
  await settle();
  expect(view.finishDeletion).not.toHaveBeenCalled();
  await act(async () => { publish(source.snapshot); await settle(); });
  await vi.waitFor(() => expect(view.finishDeletion).toHaveBeenCalledExactlyOnceWith(owner, record, [task.id]));
  expect(view.deleteRemote).toHaveBeenCalledTimes(1);
});

it("reviews generated checkouts on the original schedule computer and drops a replaced stream before deletion", async () => {
  const view = await mount(false, undefined, second, undefined, false, true);
  await vi.waitFor(() => expect(view.app()!.state.machinePresenceByProfile[second.id]).toBe("online"));
  const snapshot = ownerSnapshot(second);
  const schedule = { id: "sync", name: "Sync", targetId: snapshot.targets[0]!.id, backendId: "backend", revision: 1n,
    source: "user", sessionMode: "fresh", enabled: true, kind: "manual", expression: "", timezone: "UTC", inputText: "Sync",
    executionMode: "agent", permissionMode: "ask", planMode: false, useWorktree: false, refreshWorktreeRemote: false,
    extraDirectoryIds: [], silentWhenIdle: false, notifyDesktop: true, overlapPolicy: "queue", misfirePolicy: "runOnce",
    unreadRunCount: 0, history: [] } satisfies AppSnapshot["schedules"][number];
  const next = { ...snapshot, schedules: [schedule], sessions: snapshot.sessions.map(task =>
    task.id !== "same-independent" ? task : { ...task, activeCollaborationLead: true,
      automationOrigin: { kind: "scheduler" as const, scheduleId: schedule.id } }) };
  const publish = view.remoteStreams.get(second.id)!;
  await act(async () => { publish(next); await settle(); });
  const app = view.app()!, original = app.state.remoteMachineSnapshots![second.id]!;
  const begin = () => app.multiDeviceSchedules!.beginRemoteDeletion(original, schedule);
  expect(() => app.multiDeviceSchedules!.beginRemoteDeletion(original, { ...schedule })).toThrow("connection changed");
  expect(() => app.multiDeviceSchedules!.beginRemoteDeletion({ ...original, epoch: original.epoch + 1 }, schedule)).toThrow("connection changed");
  const review = begin();
  expect(await review.preview()).toMatchObject({ generatedSessionIds: ["same-independent"],
    worktreeRemoval: { dirty: 1, gitOperationCount: 1, activeLeadSessionIds: ["same-independent"] } });
  expect(view.removal).toHaveBeenCalledExactlyOnceWith(second.id, "same-independent");
  expect(view.deleteSchedule).not.toHaveBeenCalled();
  await review.remove("delete");
  const [owner, record] = view.claimDeletion.mock.calls[0]!;
  expect(owner.id).toBe(second.id);
  expect(record).toMatchObject({ kind: "schedule", id: "sync" });
  expect(view.deleteSchedule).toHaveBeenCalledExactlyOnceWith(second.id, "sync", "delete", record.operationId);
  expect(view.finishDeletion).toHaveBeenCalledExactlyOnceWith(owner, record, ["same-independent"]);
  await expect(review.remove("delete")).rejects.toThrow("Review");
  const changed = begin();
  await changed.preview();
  await act(async () => { publish({ ...next, sessions: next.sessions.map(task => ({ ...task, generation: 7n })) }); await settle(); });
  await expect(changed.preview()).rejects.toThrow("generated task changed");
  await expect(changed.remove("delete")).rejects.toThrow();
  await act(async () => { publish(next); await settle(); });
  const retired = begin();
  await retired.preview();
  const changing = begin();
  let release!: () => void;
  view.removal.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ hasWorktree: true, dirty: false, gitOperation: false });
  }));
  const late = changing.preview();
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  await act(async () => { publish(undefined); publish(next); await settle(); });
  release();
  await expect(late).rejects.toThrow();
  await expect(retired.remove("archive")).rejects.toThrow();
  expect(begin).toThrow();
  expect(view.deleteSchedule).toHaveBeenCalledOnce();
  expect(view.app()!.state.activeProfile?.id).toBe(first.id);
});

it("reads a message caption from the live node only and rejects a replaced stream before and after the read", async () => {
  const view = await mount(false, undefined, second, undefined, false, true);
  await vi.waitFor(() => expect(view.app()!.state.machinePresenceByProfile[second.id]).toBe("online"));
  const initial = view.app()!, epoch = initial.state.remoteMachineSnapshots![second.id]!.epoch;
  const target = { sessionId: "same-independent", messageId: "reply", eventId: "sent" };
  const row = { id: "reply", kind: "assistant", sourceEventId: "sent", text: "On the second computer" };
  view.around.mockResolvedValue([row]);
  const read = () => initial.readRemoteMessageLabel!(second.id, epoch, target);
  await expect(read()).resolves.toBe(row.text);
  expect(view.around).toHaveBeenCalledExactlyOnceWith(second.id, "same-independent", "sent", 160);
  await expect(initial.readRemoteMessageLabel!(second.id, epoch, { ...target, eventId: "other" })).resolves.toBeNull();
  let release!: () => void;
  view.around.mockReturnValueOnce(new Promise(resolve => { release = () => resolve([row]); }));
  const late = read();
  await act(async () => {
    view.remoteStreams.get(second.id)!(undefined);
    view.remoteStreams.get(second.id)!(ownerSnapshot(second));
    await settle();
  });
  release();
  await expect(late).resolves.toBeNull();
  await expect(read()).resolves.toBeNull();
  expect(view.around).toHaveBeenCalledTimes(3);
  expect(view.app()!.state.activeProfile?.id).toBe(first.id);
});

it("keeps a split Partner on its live machine and draft partition and retires it on stream replacement", async () => {
  const view = await mount(false, undefined, second, undefined, false, true);
  await vi.waitFor(() => expect(view.app()!.state.remoteMachineSnapshots?.[second.id]).toBeDefined());
  const home = view.app()!, hash = window.location.hash;
  const signal = new AbortController().signal;
  await expect(home.bindRemotePartner!(partnerSourceKey(first), "same-partner", signal)).rejects.toThrow();
  const binding = await home.bindRemotePartner!(partnerSourceKey(second), "same-partner", signal);
  expect(binding.isCurrent()).toBe(true);
  expect(binding.sessionId).toBe("session-node-b");
  const input = { binding, snapshot: home.state.remoteMachineSnapshots![second.id]!.snapshot, preferences: home.state.preferences, navigate: vi.fn() };
  const host = createRoot(document.body.appendChild(document.createElement("div")));
  let pane: AppController | undefined;
  function Probe() { pane = useAppController(input); return null; }
  try {
    await act(async () => { host.render(<Probe />); await settle(); });
    expect(pane!.state.activeProfile).toEqual(second);
    expect(pane!.state.route).toMatchObject({ kind: "session", sessionId: "session-node-b", partnerId: "same-partner" });
    await pane!.readDraft(binding.sessionId);
    expect(view.readDraft).toHaveBeenCalledWith(second.serverId, second.id, binding.sessionId, "application");
    expect((await pane!.getPartner("same-partner")).canonicalSessionId).toBe("session-node-b");
    expect(home.state.activeProfile).toMatchObject(first);
    expect(view.app()!.state.activeProfile).toEqual(home.state.activeProfile);
    expect(window.location.hash).toBe(hash);
    await act(async () => {
      view.remoteStreams.get(second.id)!(undefined);
      view.remoteStreams.get(second.id)!(ownerSnapshot(second));
      await settle();
    });
    expect(binding.isCurrent()).toBe(false);
    await expect(async () => pane!.getPartner("same-partner")).rejects.toThrow();
    await expect(pane!.readDraft(binding.sessionId)).rejects.toThrow();
    expect(view.readDraft).toHaveBeenCalledOnce();
    pane!.navigate({ kind: "session", sessionId: "session-node-b" });
    expect(input.navigate).not.toHaveBeenCalled();
    const rebound = await view.app()!.bindRemotePartner!(partnerSourceKey(second), "same-partner", signal);
    expect(rebound.epoch).not.toBe(binding.epoch);
    expect(rebound.isCurrent()).toBe(true);
    const started = ownerSnapshot(second);
    await act(async () => {
      view.remoteStreams.get(second.id)!({ ...started, sessions: started.sessions.map(session =>
        session.id === rebound.sessionId ? { ...session, generation: session.generation + 1n } : session) });
      await settle();
    });
    expect(rebound.isCurrent()).toBe(false);
    const ready = await view.app()!.bindRemotePartner!(partnerSourceKey(second), "same-partner", signal);
    expect(ready.epoch).toBe(rebound.epoch);
    expect(ready.sessionGeneration).toBe(rebound.sessionGeneration + 1n);
    expect(ready.isCurrent()).toBe(true);
  } finally { await act(async () => host.unmount()); }
  expect(window.location.hash).toBe(hash);
});

it("carries a deletion review only from the displayed paired source into its authenticated connection", async () => {
  const view = await mount();
  await act(async () => { view.app()!.navigate({ kind: "projects" }); await settle(); });
  await vi.waitFor(() => expect(window.location.hash).toBe("#/projects"));
  const key = partnerSourceKey(second);
  await act(async () => { await view.app()!.refreshPartnerSource!(key); });
  const source = view.app()!.state.partnerSources!.find(item => item.key === key)!;
  const review = { kind: "delete", epoch: source.epoch, revision: 1n, name: "Partner" } as const;
  await act(async () => {
    await expect(view.app()!.openSourcePartner!(key, "same-partner", { ...review, epoch: source.epoch + 1 })).rejects.toThrow();
    await expect(view.app()!.openSourcePartner!(key, "same-partner", { ...review, revision: 2n })).rejects.toThrow();
    await expect(view.app()!.openSourcePartner!(key, "same-partner", { ...review, kind: "duplicate" })).rejects.toThrow("original computer");
    await view.app()!.openSourcePartner!(key, "same-partner", review);
    await settle();
  });
  await vi.waitFor(() => expect(view.app()!.state.route.kind).toBe("partners"));
  const state = view.app()!.state;
  expect(state.activeProfile?.id).toBe(second.id);
  expect(state.route).toEqual({ kind: "partners", rosterSelection: { kind: "delete", partnerId: "same-partner", sourceKey: key,
    connectionGeneration: state.connectionGeneration, serviceGeneration: String(state.snapshot.generation), revision: "1", name: "Partner" } });
  expect(window.location.hash).toBe("#/partners");
});
it.each([false, true])("adopts only the selected destination and rechecks the other computer's original profile (remote source %s)", async remote => {
  const view = await mount();
  const origin = remote ? second : first, target = remote ? first : second;
  const sourceKey = partnerSourceKey(origin), targetKey = partnerSourceKey(target);
  await act(async () => { await Promise.all([sourceKey, targetKey].map(key => view.app()!.refreshPartnerSource!(key))); });
  const source = view.app()!.state.partnerSources!.find(item => item.key === sourceKey)!;
  const review = { kind: "transfer", epoch: source.epoch, revision: 1n, name: "Partner", targetKey } as const;
  await act(async () => {
    await expect(view.app()!.openSourcePartner!(sourceKey, "same-partner", { ...review, targetKey: sourceKey })).rejects.toThrow("unavailable");
    await view.app()!.openSourcePartner!(sourceKey, "same-partner", review);
    await settle();
  });
  const app = view.app()!, route = app.state.route;
  expect(app.state.activeProfile?.id).toBe(target.id);
  if (route.kind !== "partners" || route.rosterSelection?.kind !== "transfer") throw new Error("Missing transfer review");
  const intent = route.rosterSelection;
  expect(intent).toMatchObject({ sourceKey, targetKey, revision: "1", sessionId: "session-" + origin.serverId });
  expect(window.location.hash).toBe("#/partners");
  const signal = new AbortController().signal;
  await act(async () => {
    app.assertPartnerTransfer!(intent, signal);
    expect(() => app.assertPartnerTransfer!({ ...intent, connectionGeneration: intent.connectionGeneration + 1 }, signal)).toThrow("changed");
    expect(() => app.assertPartnerTransfer!({ ...intent, targetKey: sourceKey }, signal)).toThrow("changed");
    await expect(app.readPartnerTransfer!(intent, signal)).resolves.toMatchObject({ homeTargetId: "home-" + origin.serverId });
    await expect(app.readPartnerTransferContext!(intent, signal)).resolves.toMatchObject({
      userContext: "From " + origin.serverId, owner: { homeTargetId: intent.homeTargetId, canonicalSessionId: intent.sessionId } });
    await expect(app.readPartnerTransferContext!({ ...intent, sessionId: "other" }, signal)).rejects.toThrow("changed");
    await expect(app.readPartnerTransferContext!({ ...intent, targetKey: sourceKey }, signal)).rejects.toThrow("changed");
    await expect(app.readPartnerTransferSkills!(intent, signal)).resolves.toMatchObject({
      owner: { homeTargetId: "home-" + origin.serverId, canonicalSessionId: intent.sessionId }, items: [] });
    await expect(app.readPartnerTransferSkills!({ ...intent, sessionId: "changed" }, signal)).rejects.toThrow("changed");
    await expect(app.readPartnerTransferSkills!({ ...intent, targetKey: sourceKey }, signal)).rejects.toThrow("changed");
    await expect(app.readPartnerTransfer!({ ...intent, revision: "2" }, signal)).rejects.toThrow("changed");
    await expect(app.readPartnerTransfer!({ ...intent, targetKey: sourceKey }, signal)).rejects.toThrow("changed");
  });
});
it("rejects a canonical relationship that changes after node adoption without routing to the ordinary task", async () => {
  const view = await mount(true);
  await act(async () => { await expect(view.app()!.openSourcePartner!(partnerSourceKey(second), "same-partner", "session")).rejects.toThrow("canonical task or home changed"); });
  expect(view.app()!.state.route.kind).toBe("partners"); expect(window.location.hash).toBe("#/partners");
});
it("keeps a channel read on the paired source and retires it when the source is refreshed", async () => {
  const view = await mount(false, undefined, second, undefined, true);
  const source = partnerSourceKey(second), signal = new AbortController().signal;
  const page = await view.app()!.readSourcePartnerTasks!(source, "same-partner", 1n, signal);
  const task = page.rows.find(row => row.channel)!;
  const selection = partnerChannelSelection("same-partner", 1n, task);
  await expect(page.channels!.readChannel({ ...selection, bindingKey: "another" }, signal)).rejects.toThrow("original channel");
  expect((await page.channels!.readChannel(selection, signal)).messages[0]?.text).toBe(second.serverId);
  await act(async () => { await view.app()!.refreshPartnerSource!(source); });
  await expect(page.channels!.readChannel(selection, signal)).rejects.toThrow("source changed");
  expect(view.app()!.state.activeProfile?.id).toBe(first.id);
  expect(view.app()!.state.route.kind).toBe("partners");
});
it("opens an independent Partner task only on its original paired source after adopting the node", async () => {
  const view = await mount();
  const row = independentTask(second);
  const signal = new AbortController().signal;
  await act(async () => {
    const observed = await view.app()!.readSourcePartnerTasks!(partnerSourceKey(second), "same-partner", 1n, signal);
    expect(observed.rows).toEqual([row]);
    await view.app()!.openSourcePartnerTask!(partnerSourceKey(second), "same-partner", 1n, row, signal);
    await settle();
  });
  await vi.waitFor(() => expect(view.app()!.state.route).toMatchObject({ kind: "session", profileId: second.id, sessionId: row.sessionId }));
  expect(view.app()!.state.activeProfile?.id).toBe(second.id);
  expect(view.taskReads).toEqual(["source:node-b", "source:node-b", "active:node-b"]);
});
it("rejects a Partner task whose original Partner revision advances during remote adoption", async () => {
  const view = await mount(true);
  const signal = new AbortController().signal;
  await act(async () => {
    await expect(view.app()!.openSourcePartnerTask!(partnerSourceKey(second), "same-partner", 1n, independentTask(second), signal))
      .rejects.toThrow("observed task changed");
  });
  expect(view.app()!.state.route.kind).toBe("partners");
  expect(view.taskReads).toEqual(["source:node-b", "active:node-b"]);
});
it.each([false, true])("rechecks a group assistant task on the adopted node, with changed authority %s", async drift => {
  const view = await mount(drift);
  const row = assistantTask(second), signal = new AbortController().signal;
  await act(async () => {
    const source = partnerSourceKey(second);
    const observed = await view.app()!.readSourcePartnerTasks!(source, "", 1n, signal, row.group);
    expect(observed.rows).toEqual([row]);
    const opened = view.app()!.openSourcePartnerTask!(source, "", 1n, row, signal);
    if (drift) await expect(opened).rejects.toThrow("group assistant task source changed");
    else await opened;
    await settle();
  });
  if (drift) expect(view.app()!.state.route.kind).toBe("partners");
  else await vi.waitFor(() => expect(view.app()!.state.route).toMatchObject({ kind: "session", profileId: second.id, sessionId: row.sessionId }));
  expect(view.taskReads).toEqual(["source:node-b", "source:node-b", "active:node-b"]);
  expect(view.reads).toEqual([]);
});
it.each(["pending", "error"] as const)("adopts an original %s Partner without a canonical task and opens only its initialization card", async state => {
  const view = await mount(false, state);
  await act(async () => { await view.app()!.openSourcePartner!(partnerSourceKey(second), "same-partner", "preparation"); await settle(); });
  await vi.waitFor(() => expect(view.app()!.state.route).toEqual({ kind: "partners", profileId: second.id, partnerId: "same-partner", preparation: true }));
  expect(window.location.hash).toContain("prepare=1"); expect(view.app()!.state.activeProfile?.id).toBe(second.id);
  expect(view.reads).toEqual(["source:node-b", "active:node-b"]); expect(view.linkReads).not.toHaveBeenCalled();
});
it("rejects a preparing profile whose original home changes after node adoption", async () => {
  const view = await mount(true, "error");
  await act(async () => { await expect(view.app()!.openSourcePartner!(partnerSourceKey(second), "same-partner", "preparation")).rejects.toThrow("relationship changed while connecting"); });
  expect(view.app()!.state.route.kind).toBe("partners"); expect(window.location.hash).toBe("#/partners");
});
it("rejects a Partner directory read from a retained view after disconnect", async () => {
  const view = await mount();
  const retained = view.app()!;
  expect((await retained.listPartners()).partners[0]?.canonicalSessionId).toBe("session-node-a");
  await act(async () => retained.disconnect());
  expect(view.app()!.state.connectionState).toBe("disconnected");
  await expect(retained.listPartners()).rejects.toThrow("Connect to Joko before performing this action.");
});
it("rejects Partner panel reads from a retained view after disconnect", async () => {
  const view = await mount();
  const retained = view.app()!;
  const owner = { partnerId: "same-partner", profileVersion: 1n, sessionId: "session-node-a", sessionGeneration: 1n, targetId: "home-node-a" };
  await act(async () => retained.disconnect());
  const reads = [
    () => retained.getPartnerWorkbench(owner.partnerId),
    () => retained.getPartnerWorkbenchDetail(owner, "task"),
    () => retained.getPartnerPrivateThread(owner.partnerId, "private-thread"),
    () => retained.readPartnerAvatar(owner.partnerId, 1n, { sha256: "a".repeat(64), mimeType: "image/png", byteLength: 4 }),
    () => retained.readPartnerWorkingStatus(owner.partnerId, { sessionId: owner.sessionId, targetId: owner.targetId,
      generation: owner.sessionGeneration, backendId: "backend", runId: "run", attemptId: "attempt", phase: "reading-file" }, "en")
  ];
  for (const read of reads) await expect(read()).rejects.toThrow("Connect to Joko before performing this action.");
});

it.each(["https", "tailcat"] as const)("loads saved %s trust before probing a Partner source", async kind => {
  const remote: ConnectionProfile = { ...second, origin: `https://partner-${kind}.example`, transportKind: kind,
    endpointPublicKey: `ed25519:${"f".repeat(64)}` };
  const locator = { kind: "tailcat", address: "tcFixture-private-locator", endpointId: `nodekey:${"8".repeat(64)}`, port: 4318 } as const;
  const order: string[] = [];
  const view = await mount(false, undefined, remote, {
    load: async profile => {
      if (profile.id !== remote.id) return;
      order.push("locator");
      if (kind === "tailcat") rememberEndpointTransport(profile.origin, profile.endpointPublicKey!, locator);
    },
    probe: () => {
      order.push("probe");
      expect(trustedEndpointPublicKey(remote.origin)).toBe(remote.endpointPublicKey);
      if (kind === "tailcat") expect(trustedEndpointTransport(remote.origin, remote.endpointPublicKey!, kind)).toEqual(locator);
    },
    read: profile => { if (profile.id === remote.id) order.push("credential"); }
  });
  await act(async () => { await view.app()!.refreshPartnerSource!(partnerSourceKey(remote)); });
  expect(order.slice(-3)).toEqual(["locator", "probe", "credential"]);
  expect(view.app()!.state.partnerSources?.find(source => source.profileId === remote.id)?.status).toBe("online");
});

async function mount(drift = false, initializationState?: "pending" | "error", remote = second, observe?: {
  load(profile: ConnectionProfile): Promise<void>;
  probe(): void;
  read(profile: ConnectionProfile): void;
}, withChannel = false, withRemoteStream = false) {
  const reads: string[] = [];
  const taskReads: string[] = [];
  const network = vi.fn<(owner: ConnectionProfile, active: boolean) => unknown>();
  const linkReads = vi.fn();
  const around = vi.fn();
  const tracked = new Map<string, PendingTaskDeletion>();
  const claimDeletion = vi.fn(async (profile: ConnectionProfile, record: PendingTaskDeletion) => {
    const key = JSON.stringify([profile.id, record.kind, record.id]);
    if (!tracked.has(key)) tracked.set(key, record);
    return tracked.get(key)!;
  });
  const finishDeletion = vi.fn(async (profile: ConnectionProfile, record: PendingTaskDeletion, _removed: readonly string[]) => {
    tracked.delete(JSON.stringify([profile.id, record.kind, record.id]));
  });
  const readDeletion = vi.fn(async (_profile: string, _record: PendingTaskDeletion): Promise<TaskDeletionReceipt> => ({ state: "pending" }));
  const remoteLookup = vi.fn(async (_profile: string, _task: string): Promise<AppSnapshot["sessions"][number] | undefined> => undefined);
  const deleteRemote = vi.fn(async (_profile: string, _id: string, _native: boolean, _operationId: string) => undefined);
  const archiveRemote = vi.fn(async (_profile: string, _id: string, _archived: boolean, _confirmation?: string) => undefined);
  const removal = vi.fn(async (_profile: string, _task: string): Promise<{ hasWorktree: boolean; dirty: boolean; gitOperation: boolean;
    activeBoundScheduleCount?: number; activeBoundScheduleNames?: string[]; archiveConfirmation?: string }> => ({ hasWorktree: true, dirty: true, gitOperation: true }));
  const deleteSchedule = vi.fn(async (_profile: string, scheduleId: string, disposition: string, _operationId?: string) =>
    ({ scheduleId, disposition, generatedSessionIds: ["same-independent"], completedSessionIds: ["same-independent"], failures: [], inflightCount: 0 }));
  const readDraft = vi.fn(async () => undefined);
  const remoteStreams = new Map<string, (snapshot: AppSnapshot | undefined) => void>();
  vi.mocked(probeOrchestratorOrigin).mockImplementation(async origin => {
    if (origin === remote.origin) observe?.probe();
    return { serverId: origin === first.origin ? first.serverId : remote.serverId, displayName: "Node", version: "1", apiVersion: "1", pairingEnabled: true };
  });
  vi.spyOn(LocalState, "open").mockResolvedValue({ taskTeams: emptyTaskTeams, readDraft, listProfiles: async () => [first, remote], listMachineCaches: async () => [], readPreferences: async () => DEFAULT_UI_PREFERENCES,
    readAuthKey: async (profile: ConnectionProfile) => { observe?.read(profile); return "private"; }, saveProfile: async () => undefined, saveMachineCache: async () => undefined,
    claimTaskDeletion: claimDeletion, finishTaskDeletion: finishDeletion,
    listTaskDeletions: async (owner: ConnectionProfile) => [...tracked].filter(([key]) => JSON.parse(key)[0] === owner.id).map(([, item]) => item),
    loadEndpointTransport: observe?.load ?? LocalState.prototype.loadEndpointTransport,
    mutatePreferences: async (update: (value: typeof DEFAULT_UI_PREFERENCES) => typeof DEFAULT_UI_PREFERENCES) => update(DEFAULT_UI_PREFERENCES)
  } as unknown as LocalState);
  vi.mocked(createOrchestratorGateway).mockImplementation((owner, _key, callbacks) => {
    const active = callbacks.onExtensionUiEffect !== undefined, value = owner!;
    const preparing = value.id === second.id && initializationState !== undefined;
    const snapshot = preparing ? { ...ownerSnapshot(value), sessions: [] } : ownerSnapshot(value);
    const currentProfile = (): PartnerProfileView => preparing ? { ...partner(value), initializationState, invitationStage: initializationState === "error" ? "failed" : "session", canonicalSessionId: undefined } : partner(value);
    return { connect: async () => {
      callbacks.onSnapshot?.(snapshot);
      callbacks.onState?.("connected");
      if (withRemoteStream && !active && callbacks.onLiveSnapshot) {
        remoteStreams.set(value.id, callbacks.onLiveSnapshot);
        callbacks.onLiveSnapshot(snapshot);
      }
    }, disconnect: () => undefined,
      getSession: (id: string) => remoteLookup(value.id, id),
      archiveSession: (id: string, archived: boolean, confirmation?: string) => archiveRemote(value.id, id, archived, confirmation),
      deleteSession: (id: string, native: boolean, operationId: string) => deleteRemote(value.id, id, native, operationId),
      readTaskDeletion: (record: PendingTaskDeletion) => readDeletion(value.id, record),
      getSessionWorktreeRemovalPreview: (id: string) => removal(value.id, id),
      getSchedulerRuntime: async () => ({ runs: [] }),
      deleteSchedule: (scheduleId: string, disposition: string, operationId?: string) => deleteSchedule(value.id, scheduleId, disposition, operationId),
      loadSessionTimelineAround: (sessionId: string, eventId: string, limit: number) => around(value.id, sessionId, eventId, limit),
      taskSharingApi: () => undefined,
      inputHandoffApi: () => undefined, providerSharingApi: () => undefined, partnerNetworkApi: () => network(value, active), partnerIdentityApi: () => undefined, providerGroupSettingsApi: () => undefined,
      partnerAutonomyApi: (ownerKey: string) => ({ readChannel: async (selection: PartnerChannelSelection) =>
        create(ReadPartnerChannelResponseSchema, { selection, messages: [{ cursor: 9n, text: value.serverId }] }),
        pinChannel: vi.fn(), ownerKey, glance: async (id: string) => {
        taskReads.push((active ? "active:" : "source:") + value.serverId);
        const revision = drift && active && value.id === second.id ? 2n : 1n;
        if (id === "") {
          const task = assistantTask(value, revision);
          return create(GetPartnerGlanceResponseSchema, { assistantGroup: task.group, rows: [task] });
        }
        const rows = [independentTask(value)];
        if (withChannel) rows.push(create(PartnerGlanceRowSchema, { sessionId: "hidden", targetId: "guest", generation: 1n,
          creatorPartnerId: "same-partner", online: true, readOnly: true, channel: { bindingKey: "room", connectionKey: "chat",
            displayName: "IM", backendId: "pi", pinned: true, activityAt: { seconds: 1n }, sessionRevision: { value: 1n } } }));
        return create(GetPartnerGlanceResponseSchema, { partnerId: "same-partner", partnerRevision: { value: revision }, rows });
      } }),
      partnerMemoryApi: (partnerId: string) => ({
        preferences: async () => ({ userContext: "From " + value.serverId, enabled: true, revision: 3n,
          owner: { partnerId, revision: 1n, readOnly: false, memoryEnabled: true,
            homeTargetId: "home-" + value.serverId, canonicalSessionId: "session-" + value.serverId } })
      }),
      partnerSkillsApi: (partnerId: string) => ({
        list: async () => ({ skills: [], total: 0, owner: { partnerId, revision: 1n, readOnly: false,
          homeTargetId: "home-" + value.serverId, canonicalSessionId: "session-" + value.serverId } })
      }),
      refresh: async () => callbacks.onSnapshot?.(snapshot), listPartners: async () => ({ partners: [currentProfile()], taskGroups: [assistantTask(value).group],
        directory: { revision: 1n, templates: [], activeCount: 1, archivedCount: 0, errorCount: 0, updatedAt: 1 } }),
      getPartner: async () => { reads.push((active ? "active:" : "source:") + value.serverId); return { ...currentProfile(), ...(drift && active && value.id === second.id ? preparing ? { homeTargetId: "changed-home" } : { canonicalSessionId: "changed" } : {}) }; },
      listPartnerSessions: async () => { linkReads(); return [{ partnerId: "same-partner", sessionId: "session-" + value.serverId, role: "canonical", profileVersion: 1n, available: true, readOnly: false, archived: false, deleted: false, displayName: "Task", createdAt: 1 }]; }
    } as unknown as OrchestratorGateway;
  });
  let app: AppController | undefined; function Probe() { app = useAppController(); return null; }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(<Probe />); await settle(); });
  await vi.waitFor(() => expect(app?.state.ready).toBe(true));
  await act(async () => { await app!.connect(first); await settle(); });
  await vi.waitFor(() => expect(app?.state.connectionState).toBe("connected"));
  return { app: () => app, reads, network, linkReads, taskReads, readDraft, remoteStreams, around, removal, deleteSchedule, archiveRemote, deleteRemote, remoteLookup, claimDeletion, finishDeletion, readDeletion };
}
function partner(owner: ConnectionProfile): PartnerProfileView { return { id: "same-partner", revision: 1n, profileVersion: 1n, displayName: "Partner", description: "", avatar: "mint-crane", identitySource: "private identity", templateId: "general", lifecycle: "active", initializationState: "ready", invitationStage: "ready", homeTargetId: "home-" + owner.serverId, canonicalSessionId: "session-" + owner.serverId,
  capabilities: { permissionMode: "ask", planMode: false, modelChain: [] }, usesDirectoryDefaults: true, createdAt: 1, updatedAt: 1,
  activity: { partnerId: "same-partner", unreadReplyCount: 0, artifactCount: 0, activeDelegationCount: 0, readThroughCursor: 0n, readUpdatedAt: 1 } }; }
function ownerSnapshot(owner: ConnectionProfile): AppSnapshot { return { ...emptySnapshot(), generation: 1n,
  remoteConnections: [{ id: owner.id, deviceId: owner.deviceId, name: owner.name, state: "connected" }],
  devices: [{ id: owner.deviceId, name: "Device", defaultDisplayName: "Device", revision: 1n, kind: "web", platform: "web", appVersion: "1", revoked: false, remoteControlEnabled: false, presence: "online" }],
  backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
  targets: [{ id: "home-" + owner.serverId, revision: 1n, backendId: "backend", name: "Home", workspaceId: "workspace", workspaceName: "Home", trusted: true, archived: false, pinned: false }],
  sessions: ["session-" + owner.serverId, "same-independent"].map(id => ({ id, targetId: "home-" + owner.serverId, backendId: "backend", name: "Task", state: "idle", pinned: false, archived: false, generation: 1n, fastMode: false, planMode: false, permissionMode: "ask", updatedAt: 1 })) }; }
function assistantTask(owner: ConnectionProfile, revision = 1n) {
  const group = create(PartnerTaskGroupSchema, { assistant: true, hostServerId: owner.serverId, roomId: "room",
    actorId: "assistant", name: "Team", accessRevision: revision });
  return create(PartnerGlanceRowSchema, { sessionId: "same-independent", targetId: "home-" + owner.serverId, generation: 1n,
    title: "Assistant task", group, online: true });
}
function independentTask(owner: ConnectionProfile) {
  return create(PartnerGlanceRowSchema, { sessionId: "same-independent", targetId: "home-" + owner.serverId, generation: 1n,
    creatorPartnerId: "same-partner", title: "Independent task", online: true });
}
async function settle() { for (let index = 0; index < 16; index += 1) await Promise.resolve(); }
