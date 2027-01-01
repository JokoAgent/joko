import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalStore, PartnerGroupStore, PartnerStore } from "@joko/store";
import { formatGroupQuotes } from "@joko/contracts";
import { ScheduleResultDelivery } from "./schedule-result-delivery.js";
import { PartnerGroupManager, type PartnerGroupRuntime } from "./partner-group-manager.js";
import type { PlanDecision } from "./partner-group-division.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(withPlan = false) {
  const root = await mkdtemp(join(tmpdir(), "joko-group-manager-"));
  const profiles = new PartnerStore(join(root, "profiles.db")), storage = new PartnerGroupStore(join(root, "groups.db"));
  const members = ["Writer", "Reviewer"].map(name => {
    const created = profiles.createPartner({ requestId: `group-profile-${name}`, expectedDirectoryRevision: profiles.directoryState().revision,
      displayName: name, avatar: "mint-crane", templateId: "general", identitySource: `You are ${name}.`, usesDirectoryDefaults: false,
      capabilities: { modelChain: [{ backendId: "agent", providerId: "local", modelId: "text", fastMode: false }], permissionMode: "ask", planMode: false } });
    const linked = profiles.bindCanonicalSession({ partnerId: created.id, expectedRevision: created.revision, expectedProfileVersion: created.profileVersion, sessionId: `${name}-canonical` });
    return profiles.markReady(linked.id, linked.revision);
  });
  const calls: Array<{ partnerId: string; prompt: string }> = [];
  const runtime: PartnerGroupRuntime = {
    recover: async () => undefined,
    ensureLane: async input => { input.assertCurrent(); return { sessionId: input.partner.id, assertCurrent: input.assertCurrent }; },
    execute: async input => { input.onAccepted(); calls.push({ partnerId: input.lane.sessionId, prompt: input.prompt }); return { status: "completed", text: "NO_REPLY" }; },
    stop: async () => true, archive: async () => undefined, hasPendingInteraction: () => false
  };
  const notifyStep = vi.fn(async (): Promise<void> => undefined);
  const decidePlan = vi.fn(async (): Promise<PlanDecision> => withPlan
    ? { needsPlan: true, steps: members.map((member, index) => ({ partnerId: member.id, task: index ? "Review result" : "Write result" })) }
    : { needsPlan: false });
  const manager = new PartnerGroupManager({ storage, partners: { getPartner: id => profiles.getPartner(id), listPartners: () => profiles.listPartners() },
    runtime, work: { validateProject: async path => path, prepare: async (_group, plan) => ({ path: plan.workDir ?? "/owned/group-plan", branch: null }),
      snapshot: async () => new Map(), changedFiles: async () => ["result.txt"], trashGroup: async () => undefined },
    attachments: { prepare: async input => ({ attachments: input.attachments, commit: async () => undefined, discard: async () => undefined }) },
    decidePlan, changed: () => undefined, notifyStep });
  await manager.start();
  cleanups.push(async () => { await manager.close(); profiles.close(); storage.close(); await rm(root, { recursive: true, force: true }); });
  const group = manager.create({ requestId: "group-original-create", expectedDirectoryRevision: storage.directoryRevision(), name: "Project", memberIds: members.map(member => member.id) });
  const send = (text: string, clientId: string, division = false) => manager.send({ groupId: group.id, expectedRevision: storage.get(group.id).revision, clientId,
    text, mentions: null, division, attachments: [], deviceId: "viewer", assertRequest: () => undefined });
  return { manager, profiles, storage, group, members, runtime, calls, send, notifyStep, decidePlan };
}

describe("Partner group execution owner", () => {
  it("only identifies the active group speaker as a Schedule delivery owner for that exact input", async () => {
    const f = await fixture();
    const writer = f.members[0]!;
    const lane = f.storage.claimLane({ groupId: f.group.id, partnerId: writer.id, profileVersion: writer.profileVersion,
      planId: null, operationId: "writer-lane" });
    const ready = f.storage.updateLane(lane, { phase: "ready", sessionId: writer.id, profileVersion: writer.profileVersion });
    let active = "";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.runtime.execute = async input => {
      input.onAccepted();
      active = `group-input:${input.clientId}`;
      await gate;
      return { status: "completed", text: "NO_REPLY" };
    };
    await f.send("@Writer prepare a schedule", "owner-schedule-turn");
    await vi.waitFor(() => expect(active).not.toBe(""));
    try {
      const route = f.manager.scheduleResultOwner(writer.id, active)!;
      expect(route).toMatchObject({ id: f.group.id, senderId: writer.id });
      expect(f.manager.scheduleResultOwner(f.members[1]!.id, active)).toBeUndefined();
      expect(f.manager.scheduleResultOwner(writer.id, active + "-stale")).toBeUndefined();
      expect(f.manager.scheduleResultLane(writer.id, route)).toBeTruthy();
      f.storage.updateLane(ready, { phase: "archived", sessionId: null, profileVersion: writer.profileVersion });
      expect(f.manager.scheduleResultLane(writer.id, route)).toBeUndefined();
    } finally { release(); }
    await vi.waitFor(() => expect(f.manager.scheduleResultOwner(writer.id, active)).toBeUndefined());
  });

  it("delivers the admitted run once across a lost group receipt and fences grants, senders and silent results", async () => {
    const f = await fixture();
    const store = new OperationalStore(":memory:");
    cleanups.push(async () => store.close());
    store.upsertBackend({ id: "agent", adapterKind: "fixture", displayName: "Agent", version: "1", instanceGeneration: 0,
      health: "healthy", installationState: "installed", authenticationState: "not_required", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
    store.upsertTarget({ id: "target", backendId: "agent", displayName: "Target", workspaceRoot: "/project", managed: false, trusted: true });
    store.createSession({ id: "task", backendId: "agent", targetId: "target", binding: { opaqueRef: "native-task", generation: 1 },
      title: "Task", fastMode: false, permissionMode: "ask", planMode: false, archived: false, pinned: false, createdAt: 1, updatedAt: 1 });
    const schedule = store.upsertSchedule({ id: "schedule", name: "Daily report", backendId: "agent", targetId: "target",
      sessionId: "task", sessionMode: "bound", kind: "one_shot", nextRunAt: 100, timezone: "UTC", enabled: true,
      prompt: { text: "Report", images: [], files: [], mentions: [], disposition: "prompt" }, overlapPolicy: "queue", misfirePolicy: "skip",
      executionSnapshot: { scheduler: { format: 1, silentWhenIdle: false, notify: { desktop: false }, executionMode: "agent" } } });
    let now = 100, ownerActive = true;
    const service = () => new ScheduleResultDelivery(store, () => f.manager, undefined, id => ownerActive && id === "desktop"
      ? { id, deviceId: "device", name: "Desktop", authKeyDigest: "fixture-digest", state: "active", pairedAt: 1, revision: 1n } : undefined, () => now);
    let delivery = service();
    const options = () => delivery.options("desktop", "target", "task", schedule.id);
    const choice = { groupKey: options().groups.find(item => item.sender === "Writer")!.key, channelKey: "" };
    expect(delivery.options("peer", "target", "task", schedule.id).groups).toEqual([]);
    expect(() => delivery.configure("peer", schedule, choice)).toThrow(/owner/i);
    expect(() => delivery.configure("desktop", schedule, { ...choice, groupKey: "guessed" })).toThrow(/destination|sender/i);
    delivery.configure("desktop", schedule, choice);
    const admit = (id: string, consume = false) => {
      const current = store.getSchedule(schedule.id), capture = delivery.capture(current, id);
      store.transaction(() => {
        store.createRun({ id, sessionId: "task", source: "schedule", state: "running", createdAt: now });
        if (consume) {
          const { nextRunAt: _consumedTime, ...rest } = current;
          store.upsertSchedule({ ...rest, enabled: false, lastRunAt: now }, "consume_one_shot");
        }
        store.recordScheduleRun(schedule.id, id, "running", undefined, now);
        capture?.("task");
      });
    };
    const complete = (id: string, text: string, silent = false) => {
      store.appendEvent({ id: `event-${id}`, backendId: "agent", targetId: "target", sessionId: "task", runId: id,
        generation: 1, traceId: id, emittedAt: ++now,
        payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] } });
      store.updateRunState({ runId: id, state: "completed", endedAt: now, traceId: id, ...(silent ? { markScheduleRunRead: true } : {}) });
    };
    const receipt = (id: string, state: string) => expect(store.findScheduleRunByRunId(id)?.detail).toMatchObject({ resultDelivery: { group: { state } } });
    admit("once", true);
    complete("once", "The first report");
    const realPost = f.manager.postScheduleResult.bind(f.manager);
    vi.spyOn(f.manager, "postScheduleResult").mockImplementationOnce((...args) => {
      realPost(...args);
      throw new Error("Lost acknowledgement after commit");
    });
    delivery.drain();
    receipt("once", "unknown");
    now += 10_000;
    delivery = service();
    delivery.drain();
    receipt("once", "sent");
    expect(f.storage.messages(f.group.id).messages).toMatchObject([{ authorKind: "partner", authorPartnerId: f.members[0]!.id, content: "The first report" }]);
    expect(f.calls).toEqual([]);

    const recurring = store.upsertSchedule({ ...store.getSchedule(schedule.id), kind: "manual", enabled: true });
    delivery.configure("desktop", recurring, choice);
    admit("silent"); complete("silent", "Private report", true);
    admit("sentinel"); complete("sentinel", "  NO_REPLY  ");
    admit("read"); complete("read", "User already opened this run");
    store.markScheduleRunRead(schedule.id, store.findScheduleRunByRunId("read")!.id);
    delivery.drain();
    receipt("silent", "skipped"); receipt("sentinel", "skipped"); receipt("read", "sent");
    admit("owner"); complete("owner", "Revoked");
    ownerActive = false;
    delivery.drain();
    receipt("owner", "blocked");
    ownerActive = true;
    admit("edit"); complete("edit", "Obsolete prompt");
    store.upsertSchedule({ ...store.getSchedule(schedule.id), name: "Changed" });
    store.upsertSchedule({ ...store.getSchedule(schedule.id), name: recurring.name });
    delivery.configure("desktop", store.getSchedule(schedule.id), choice);
    delivery.drain();
    receipt("edit", "blocked");
    admit("sender"); complete("sender", "Retired sender");
    const writer = f.profiles.getPartner(f.members[0]!.id);
    f.profiles.updatePartner(writer.id, writer.revision, { displayName: "New writer" });
    delivery.drain();
    receipt("sender", "blocked");
    expect(() => delivery.configure("desktop", store.getSchedule(schedule.id), choice)).toThrow();
    expect(f.storage.messages(f.group.id).messages).toHaveLength(2);
  });

  it("keeps group selections out of local summaries and automatic mentions while retaining the original receipt", async () => {
    const f = await fixture(true);
    await f.manager.update(f.group.id, f.group.revision, { replyMode: "mentioned" }, () => undefined);
    const text = formatGroupQuotes([{ author: "@Reviewer", text: "@all @Writer" }], "A note");
    const result = await f.send(text, "excerpt");
    expect(await f.send(text, "excerpt")).toEqual(result);
    expect(f.storage.messages(f.group.id).messages).toMatchObject([{ content: text, mentions: { all: false, partnerIds: [] } }]);
    expect(f.manager.detail(f.group.id, "viewer", true).lastMessage?.content).toBe("A note");
    expect(f.calls).toEqual([]);
  });

  it.each(["auto", "sequential"] as const)("keeps unaddressed messages quiet in a mention-only group with %s speaking", async speakingMode => {
    const f = await fixture(true);
    await f.manager.update(f.group.id, f.group.revision, { replyMode: "mentioned", speakingMode }, () => undefined);
    const quiet = await f.send("A note for the chat", "local-quiet");
    expect(await f.send("A note for the chat", "local-quiet")).toEqual(quiet);
    expect(f.storage.messages(f.group.id).messages.map(message => message.id)).toEqual([quiet.id]);
    expect(f.decidePlan).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);

    await f.send("@all @Reviewer Please respond", "local-named");
    await vi.waitFor(() => expect(f.calls.map(call => call.partnerId)).toEqual([f.members[1]!.id]));
    expect(f.decidePlan).not.toHaveBeenCalled();

    await f.send("Arrange the work", "local-division", true);
    await vi.waitFor(() => expect(f.storage.openPlan(f.group.id)?.status).toBe("proposed"));
    expect(f.decidePlan).toHaveBeenCalledOnce();
    await f.send("A note outside the plan", "local-quiet-during-plan");
    expect(f.decidePlan).toHaveBeenCalledOnce();
  });

  it.each([
    ["Alex", "Alex"], ["all", "all"], ["all", "Editor"]
  ])("dispatches a picked @%s only to its selected owner, now named %s", async (name, currentName) => {
    const f = await fixture();
    const [first, second] = f.members;
    const original = f.profiles.updatePartner(first!.id, first!.revision, { displayName: name });
    const writer = f.profiles.updatePartner(original.id, original.revision, { displayName: "Writer" });
    let selected = f.profiles.updatePartner(second!.id, second!.revision, { displayName: name });
    if (currentName !== name) selected = f.profiles.updatePartner(selected.id, selected.revision, { displayName: currentName });
    f.profiles.markReady(writer.id, writer.revision);
    f.profiles.markReady(selected.id, selected.revision);
    const mentions = { all: false, partnerIds: [second!.id] };
    const result = await f.manager.send({ groupId: f.group.id, expectedRevision: f.storage.get(f.group.id).revision,
      clientId: "selected-new-partner", text: `draft @${name} `, mentions, division: false, attachments: [],
      deviceId: "viewer", assertRequest: () => undefined });
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    expect(f.calls[0]).toMatchObject({ partnerId: second!.id, prompt: expect.stringContaining("mentioned you") });
    expect(f.storage.findMessage(f.group.id, result.id)?.mentions).toEqual(mentions);
    expect(f.decidePlan).not.toHaveBeenCalled();
  });

  it("records a human broadcast without waking the organizer in a reply-all group", async () => {
    const f = await fixture();
    await f.send("@all A note for people", "local-human-broadcast");
    expect(f.storage.messages(f.group.id).messages).toMatchObject([{ mentions: { all: true, partnerIds: [] } }]);
    expect(f.decidePlan).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it("rejects a departed picked recipient before publishing or starting work for the remaining namesake", async () => {
    const f = await fixture();
    await expect(f.manager.send({ groupId: f.group.id, expectedRevision: f.storage.get(f.group.id).revision,
      clientId: "removed-recipient", text: "@Writer ", mentions: { all: false, partnerIds: ["retired-partner"] },
      division: false, attachments: [], deviceId: "viewer", assertRequest: () => undefined })).rejects.toMatchObject({ code: "invalid" });
    expect(f.storage.messages(f.group.id).messages).toHaveLength(0);
    expect(f.calls).toEqual([]);
    expect(f.decidePlan).not.toHaveBeenCalled();
  });

  it("keeps a separately typed broadcast from an older composer that only supplies the named ID", async () => {
    const f = await fixture(), reviewer = f.members[1]!;
    const result = await f.manager.send({ groupId: f.group.id, expectedRevision: f.storage.get(f.group.id).revision,
      clientId: "legacy-typed-broadcast", text: "@Everyone @Reviewer", mentions: { all: false, partnerIds: [reviewer.id] },
      division: false, attachments: [], deviceId: "viewer", assertRequest: () => undefined });
    expect(f.storage.findMessage(f.group.id, result.id)?.mentions).toEqual({ all: true, partnerIds: [reviewer.id] });
    await vi.waitFor(() => expect(f.calls.map(call => call.partnerId)).toEqual([reviewer.id]));
  });

  it("accepts a new note after the handoff commits while its outbox notification is still settling", async () => {
    const f = await fixture(true); let release!: () => void;
    f.notifyStep.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await f.send("Prepare a shared result", "handoff-note-original", true);
    await vi.waitFor(() => expect(f.storage.openPlan(f.group.id)?.status).toBe("proposed"));
    const proposed = f.storage.openPlan(f.group.id)!; await f.manager.planAction(f.group.id, proposed.id, proposed.revision, "start", () => undefined);
    await vi.waitFor(() => expect(f.storage.openPlan(f.group.id)?.status).toBe("waiting"));
    await expect(f.send("Add the missing conclusion", "handoff-follow-up")).resolves.toMatchObject({ content: "Add the missing conclusion" });
    await vi.waitFor(() => expect(f.calls.some(call => call.prompt.includes("Add the missing conclusion"))).toBe(true)); release();
  });
  it("fixes the broadcast high-water mark, enforces reply circles and preserves unread replies beyond the latest page", async () => {
    const f = await fixture(); let call = 0;
    f.runtime.execute = async input => {
      input.onAccepted(); f.calls.push({ partnerId: input.lane.sessionId, prompt: input.prompt });
      call++; return { status: "completed", text: call <= 4 ? `Reply ${call}` : "NO_REPLY" };
    };
    f.runtime.ensureLane = async input => {
      if (input.partner.id === f.members[1]!.id) await new Promise(resolve => setTimeout(resolve, 35));
      input.assertCurrent(); return { sessionId: input.partner.id, assertCurrent: input.assertCurrent };
    };
    const original = await f.send("Discuss the result", "group-user-original");
    await vi.waitFor(() => expect(f.manager.detail(f.group.id, "viewer").round.canContinue).toBe(true));
    expect(f.calls).toHaveLength(6);
    expect(f.calls[1]?.prompt).not.toContain("Reply 1");
    expect(f.calls[2]?.prompt).toContain("Reply 1");
    const replies = f.storage.messages(f.group.id).messages.filter(message => message.authorKind === "partner");
    expect(replies).toHaveLength(4);
    expect(await f.send("Discuss the result", "group-user-original")).toEqual(original); expect(f.calls).toHaveLength(6);
    await expect(f.send("A different request", "group-user-original")).rejects.toMatchObject({ code: "changed" }); expect(f.calls).toHaveLength(6);
    for (let i = 0; i < 102; i++) f.storage.appendMessage(f.group.id, { clientId: `quiet-user-${i}`, kind: "message", authorKind: "user", authorPartnerId: null,
      authorName: "", content: "Follow up", mentions: { all: false, partnerIds: [] }, noticeCode: null, planId: null, files: [], attachments: [] });
    const count = (device: string) => f.manager.list(device).groups[0]!.unreadCount;
    expect(count("viewer")).toBe(4);
    f.manager.markRead(f.group.id, "viewer", replies[1]!.sequence);
    expect(count("viewer")).toBe(2);
    expect(count("another-device")).toBe(4);
    f.manager.markRead(f.group.id, "viewer", f.storage.latestSequence(f.group.id));
    expect(count("viewer")).toBe(0);
    expect(count("another-device")).toBe(4);
  });
  it("persists approved step handoffs atomically and waits for explicit continuation between members", async () => {
    const f = await fixture(true);
    f.runtime.execute = async input => { input.onAccepted(); f.calls.push({ partnerId: input.lane.sessionId, prompt: input.prompt }); return { status: "completed", text: "Finished this step." }; };
    await f.send("Create the result", "group-user-plan", true);
    await vi.waitFor(() => expect(f.storage.openPlan(f.group.id)?.status).toBe("proposed"));
    const first = f.storage.openPlan(f.group.id)!;
    await f.manager.planAction(f.group.id, first.id, first.revision, "start", () => undefined);
    await vi.waitFor(() => expect(f.storage.openPlan(f.group.id)?.status).toBe("waiting"));
    const waiting = f.storage.openPlan(f.group.id)!; expect(waiting.steps.map(step => step.status)).toEqual(["done", "pending"]); expect(f.calls).toHaveLength(1);
    const handoff = f.storage.findMessage(f.group.id, waiting.steps[0]!.resultMessageId!)!; expect(handoff.files).toEqual(["result.txt"]);
    await f.manager.planAction(f.group.id, waiting.id, waiting.revision, "continue", () => undefined);
    await vi.waitFor(() => expect(f.storage.getPlan(first.id).status).toBe("done"));
    expect(f.calls).toHaveLength(2); expect(f.calls[1]?.prompt).toContain("Finished this step.");
    expect(f.notifyStep).toHaveBeenCalledTimes(2);
    expect(f.storage.messages(f.group.id).messages.at(-1)?.kind).toBe("plan-end");
  });
});
