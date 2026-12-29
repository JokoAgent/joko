import { create } from "@bufbuild/protobuf";
import { EventSchema, RunState, SessionAttentionKind, SessionState, SnapshotSchema, TaskCompletionNotification, TaskInboxPolicy } from "@joko/contracts";
import { expect, it } from "vitest";
import { mapSnapshot, projectSnapshotEvent } from "./gateway.js";
import { composeNativeTaskStatusProjection } from "./native-task-status-projection.js";
import { emptySnapshot, type ConnectionProfile, type PartnerProfileView, type SessionView } from "./model.js";
import type { NativeTaskStatusLiveSource } from "./native-task-status-sources.js";

const profile: ConnectionProfile = { id: "profile", serverId: "node", deviceId: "controller", origin: "https://node.example", name: "Computer" };
function session(id = "same"): SessionView { return { id, backendId: "backend", targetId: "target", name: "Task", state: "running", pinned: false,
  archived: false, generation: 1n, fastMode: false, permissionMode: "ask", planMode: false, updatedAt: 1 }; }
function partner(): PartnerProfileView { return { id: "partner", revision: 1n, profileVersion: 1n, displayName: "Companion", description: "", avatar: "nightfall", lifecycle: "active",
  initializationState: "ready", invitationStage: "ready", homeTargetId: "home", canonicalSessionId: "same", templateId: "general", identitySource: "private",
  capabilities: { modelChain: [], permissionMode: "ask", planMode: false }, usesDirectoryDefaults: true, createdAt: 1, updatedAt: 1,
  activity: { partnerId: "partner", unreadReplyCount: 1, latestReplyPreview: "Old reply", artifactCount: 0, activeDelegationCount: 0, readThroughCursor: 0n, readUpdatedAt: 1 } }; }
function source(sessions = [session()]): NativeTaskStatusLiveSource { return { profile, epoch: 2, snapshot: { ...emptySnapshot(), generation: 3n, sessions }, partners: [] }; }
function project(remotes: readonly NativeTaskStatusLiveSource[], selectedProfileIds = new Set([profile.id])) {
  return composeNativeTaskStatusProjection({ ownerId: "renderer", revision: 1n, locale: "en", remotes, selectedProfileIds });
}
it("uses the current run while the list still reports idle without borrowing an older completion or permission", () => {
  const identity = { sessionId: "same", backendId: "backend", targetId: "target" };
  const cursor = { opaqueToken: "original-unread", sequence: 17n, generation: 3n };
  const current = { ...identity, runId: "running", activeAttemptId: "live", state: RunState.RUNNING,
    version: { generation: 4n, revision: { value: 30n } }, startedAt: { seconds: 123n } };
  const queued = { ...identity, runId: "queued", state: RunState.QUEUED, version: { revision: { value: 31n } } };
  const previous = { ...current, runId: "old", activeAttemptId: "retired", state: RunState.WAITING,
    version: { generation: 3n, revision: { value: 32n } } };
  const wire = create(SnapshotSchema, { generation: 3n, sessions: [{ ...identity, state: SessionState.IDLE,
    location: { kind: { case: "serviceNode", value: {} } }, nativeBinding: { runtimeGeneration: 4n },
    attention: { kind: SessionAttentionKind.DONE, unread: true, subjectCursor: cursor, attentionCursor: cursor },
    taskActivity: { runId: "older-finished", completedReplySummary: "Old summary", inboxPolicy: TaskInboxPolicy.SILENT, completionNotification: TaskCompletionNotification.PENDING }
  }], runs: [current, queued, previous] });
  const first = mapSnapshot(wire);
  const event = create(EventSchema, { eventId: "replayed-stale-run", cursor: { generation: 3n, sequence: 40n },
    payload: { kind: { case: "runChanged", value: { run: { ...current, runId: "foreign", backendId: "other",
      version: { generation: 4n, revision: { value: 33n } } } } } } });
  const replay = projectSnapshotEvent(wire, first, event);
  for (const snapshot of [first, replay.snapshot, mapSnapshot({ ...wire, runs: [...wire.runs].reverse() })]) {
    expect(snapshot.sessions[0]).toMatchObject({ state: "running", activeRunId: "running", activeAttemptId: "live",
      activeRunStartedAt: 123000, attention: { unread: true, subjectCursor: cursor, attentionCursor: cursor } });
    const result = project([{ ...source(), snapshot }]);
    expect(result.snapshot.sessions).toMatchObject([{ phase: "running",
      remote: { runId: "running", silent: false, completionNotification: "none" } }]);
    expect(result.snapshot.sessions[0]).not.toHaveProperty("completionIdentity");
    expect(JSON.stringify(result.snapshot)).not.toContain("Old summary");
    expect(project([{ ...source(), snapshot }], new Set()).snapshot.sessions).toEqual([]);
  }
  const interaction = { id: "permission", sessionId: "same", generation: 4n, kind: "permission" as const, title: "Approve?",
    message: "", options: [{ id: "1", label: "Allow" }], fields: [], planSteps: [], createdAt: 2 };
  const decision = { ...first, interactions: [interaction] };
  const mirrored = project([{ ...source(), snapshot: decision }]);
  expect(mirrored.snapshot.sessions[0]).toMatchObject({ phase: "interaction" });
  expect(mirrored.snapshot.sessions[0]).not.toHaveProperty("permission");
  const owner = composeNativeTaskStatusProjection({ ownerId: "owner", revision: 1n, locale: "en", remotes: [],
    primary: { profile, snapshot: decision }, selectedProfileIds: new Set() });
  expect(owner.snapshot.sessions[0]?.permission?.interactionId).toBe("permission");
  wire.runs = [wire.runs[2]!, { ...wire.runs[0]!, targetId: "wrong-target" }];
  const restored = mapSnapshot(wire);
  expect(restored.sessions[0]?.activeRunId).toBeUndefined();
  expect(restored.sessions[0]?.activeRunStartedAt).toBeUndefined();
  expect(restored.sessions[0]?.attention?.attentionCursor).toEqual(cursor);
  expect(project([{ ...source(), snapshot: restored }]).snapshot.sessions[0]?.phase).toBe("completed");
});

it("keeps a remote private input marker on its exact source route without local permission actions", () => {
  const original = source([{ ...session(), state: "idle" }]);
  const result = project([{ ...original, snapshot: { ...original.snapshot, inputHandoffs: [{ sessionId: "same", requestId: "request", generation: 1, stepNumber: 2 }] } }]);
  expect(result.snapshot.sessions[0]).toMatchObject({ phase: "interaction", inputHandoff: true, detail: "Private input is needed. Open the original task to continue." });
  expect(result.snapshot.sessions[0]).not.toHaveProperty("permission");
  expect([...result.routes.values()][0]).toMatchObject({ profileId: profile.id, epoch: 2, sessionId: "same", generation: 1n });
});
it("keeps identical session IDs on different nodes independently routed and never projects remote permission buttons", () => {
  const first = source(), second = { ...source(), profile: { ...profile, id: "other-profile", serverId: "other-node" } };
  const withPermission = { ...first, snapshot: { ...first.snapshot, interactions: [{ id: "permission", sessionId: "same", generation: 1n, kind: "permission" as const,
    title: "Execute?", message: "", options: [{ id: "1", label: "Allow" }], fields: [], planSteps: [], createdAt: 2 }] } };
  const result = project([withPermission, second], new Set([profile.id, second.profile.id]));
  expect(new Set(result.snapshot.sessions.map(item => item.sessionId)).size).toBe(2);
  expect([...result.routes.values()].map(route => [route.profileId, route.serverId, route.sessionId, route.epoch, route.sourceGeneration]))
    .toEqual([[profile.id, "node", "same", 2, 3n], ["other-profile", "other-node", "same", 2, 3n]]);
  expect(result.snapshot.sessions.every(item => item.permission === undefined)).toBe(true);
});
it("projects canonical companion activity outside task scope, hides private tasks, and never invents a canonical Session", () => {
  const original = source([session(), session("ordinary"), { ...session("hidden"), hidden: true }]);
  const withPartner = { ...original, partners: [partner(), { ...partner(), id: "preparing", canonicalSessionId: undefined }] };
  const result = project([withPartner], new Set());
  expect(result.snapshot.sessions).toHaveLength(1);
  expect(result.snapshot.sessions[0]).toMatchObject({ title: "Companion", remote: { companion: { glyph: "❧", tint: "#197451" } } });
  expect([...result.routes.values()][0]).toMatchObject({ profileId: profile.id, partnerId: "partner", sessionId: "same" });
  expect(project([original], new Set()).snapshot.sessions).toEqual([]);
});
it("uses only the current completed reply and mirrors it as status without reviving an older preview", () => {
  const task = { ...session(), state: "idle" as const, taskActivity: { runId: "current-run", completedReplySummary: "Current answer", completionNotification: "pending" as const, inboxPolicy: "silent" as const } };
  const remote = { ...source([task]), partners: [partner()] };
  const result = project([remote]).snapshot.sessions[0]!;
  expect(result).toMatchObject({ phase: "completed", detail: "Current answer", activityLines: [{ kind: "status", text: "Current answer" }], remote: { silent: true, completionNotification: "pending" } });
  const empty = project([{ ...remote, snapshot: { ...remote.snapshot, sessions: [{ ...task, taskActivity: { ...task.taskActivity, completedReplySummary: "" } }] } }]).snapshot.sessions[0]!;
  expect(empty.activityLines).toEqual([]); expect(empty.detail).toBe("");
});
it("truncates the complete mirror at the shared 500 bound with companions ahead of ordinary tasks", () => {
  const original = source([...Array.from({ length: 501 }, (_, index) => session(`task-${index}`)), session()]);
  const result = project([{ ...original, partners: [partner()] }]);
  expect(result.snapshot.sessions).toHaveLength(500); expect(result.routes.size).toBe(500);
  expect(result.snapshot.sessions[0]!.remote?.companion?.name).toBe("Companion");
});
