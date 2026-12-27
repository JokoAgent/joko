import { describe, expect, it } from "vitest";

import { routeFromHash, sessionRouteHash } from "./controller.js";
import {
  collectNavigationMessageMatches,
  machineCacheCanReplace,
  machineCacheFromSnapshot,
  normalizeMachineCache,
  normalizeMachineSelection,
  selectedReachableRemoteProfileIds,
  selectedMachineProfileIds,
  selectedRemoteMachineCaches,
  toggleMachineProfile
} from "./machine-federation.js";
import { emptySnapshot, type AppSnapshot, type ConnectionProfile, type MachineCacheView, type TargetView } from "./model.js";
import { sessionTaskLink } from "./session-window-navigation.js";

const profiles: readonly ConnectionProfile[] = [
  connection("local", "Local", "http://127.0.0.1:4319"),
  connection("remote-a", "Alpha", "https://alpha.example.test"),
  connection("remote-b", "Beta", "https://beta.example.test")
];

describe("machine federation selection", () => {
  it("restarts all pinned-project batches when the node revision changes between them", async () => {
    const members = Array.from({ length: 1_001 }, (_, index) => String(index));
    const batches: (readonly string[] | undefined)[] = [];
    const collected = await collectNavigationMessageMatches({ async searchAllSessionMessages(_query, options) {
      const ids = options.filters?.sessionIds;
      batches.push(ids);
      const revision = batches.length === 1 ? 1n : 2n;
      return { revision, totalSize: 1, poolCapped: batches.length === 4, vectorUsed: false,
        matches: [{ sessionId: ids![0]!, eventId: String(revision), timelineItemId: "item", role: "user", kind: "textMessage", snippet: "needle", createdAt: 1, score: 1 }] };
    } }, "needle", { filters: { sessionIds: members } });
    expect(batches.map(batch => batch!.length)).toEqual([1_000, 1, 1_000, 1]);
    expect(collected.poolCapped).toBe(true);
    expect(collected.matches.map(match => [match.sessionId, match.eventId])).toEqual([["0", "2"], ["1000", "2"]]);
  });

  it("normalizes invalid input to the default all-machines scope and bounds explicit identities", () => {
    expect(normalizeMachineSelection(undefined)).toBe("all");
    expect(normalizeMachineSelection([])).toBe("all");
    expect(normalizeMachineSelection(["remote-a", "remote-a", "bad\nidentity", "x".repeat(257), 42])).toEqual(["remote-a"]);

    const oversized = Array.from({ length: 80 }, (_, index) => `machine-${index}`);
    const normalized = normalizeMachineSelection(oversized);
    expect(normalized).not.toBe("all");
    expect(normalized).toHaveLength(64);
    expect(normalized).toEqual(oversized.slice(0, 64));
  });

  it("treats all as the default scope and toggles explicit membership in stable profile order", () => {
    expect(selectedMachineProfileIds("all", profiles)).toEqual(["local", "remote-a", "remote-b"]);
    expect(selectedMachineProfileIds(["missing", "remote-b", "local"], profiles)).toEqual(["remote-b", "local"]);

    expect(toggleMachineProfile("all", "remote-a", profiles)).toEqual(["remote-a"]);
    expect(toggleMachineProfile(["remote-b"], "local", profiles)).toEqual(["local", "remote-b"]);
    expect(toggleMachineProfile(["local", "remote-a"], "remote-b", profiles)).toBe("all");
    expect(toggleMachineProfile(["remote-b"], "remote-b", profiles)).toBe("all");
  });

  it("selects only authenticated live remote profiles for content operations", () => {
    expect(selectedReachableRemoteProfileIds(
      "all",
      profiles,
      "local",
      { local: "current", "remote-a": "online", "remote-b": "offline" },
      new Set(["remote-a", "remote-b"])
    )).toEqual(["remote-a"]);
    expect(selectedReachableRemoteProfileIds(
      ["remote-a", "remote-b"],
      profiles,
      "local",
      { "remote-a": "accessDenied", "remote-b": "identityMismatch" },
      new Set(["remote-a", "remote-b"])
    )).toEqual([]);
    expect(selectedReachableRemoteProfileIds(
      ["remote-a"],
      profiles,
      "local",
      { "remote-a": "online" },
      new Set()
    )).toEqual([]);
  });
});

describe("machine federation cache", () => {
  it("does not persist hidden tasks into another machine's ordinary task cache", () => {
    const snapshot = { ...emptySnapshot(), sessions: [{ ...session("background", 10), hidden: true },
      { ...session("aside", 10), derivationOrigin: { kind: "fork" as const, sideChat: true as const, sourceSessionId: "visible", sourceSessionAvailable: true, sourceMessageAvailable: true } }, session("visible", 9)] };
    expect(machineCacheFromSnapshot(profiles[1]!, snapshot, 42).sessions.map(task => task.id)).toEqual(["visible"]);
  });

  it("keeps navigation project identities separate from execution names and accepts older caches", () => {
    const target = (id: string, name: string, archived = false): TargetView => ({ id, name, archived, revision: 1n,
      backendId: "backend-1", workspaceId: `workspace-${id}`, workspaceName: name, trusted: true, pinned: false });
    const snapshot: AppSnapshot = {
      ...emptySnapshot(),
      targets: [
        target("target-1", "Execution workspace"),
        target("project-east", "Same name"),
        target("project-west", "Same name"),
        target("hidden-project", "Hidden", true)
      ],
      sessions: [
        { ...session("east", 4), projectId: "project-east" },
        { ...session("west", 3), projectId: "project-west" },
        { ...session("hidden", 2), projectId: "hidden-project" },
        session("dialogue", 1)
      ]
    };
    const cache = machineCacheFromSnapshot(profiles[1]!, snapshot, 42);
    expect(cache.sessions.map(({ id, backendId, targetName, project }) => ({ id, backendId, targetName, project }))).toEqual([
      { id: "east", backendId: "backend-1", targetName: "Execution workspace", project: { id: "project-east", name: "Same name" } },
      { id: "west", backendId: "backend-1", targetName: "Execution workspace", project: { id: "project-west", name: "Same name" } },
      { id: "hidden", backendId: "backend-1", targetName: "Execution workspace", project: null },
      { id: "dialogue", backendId: "backend-1", targetName: "Execution workspace", project: null }
    ]);
    expect(normalizeMachineCache(cache)).toEqual(cache);
    const { backendId: _backend, project: _project, ...legacy } = cache.sessions[0]!;
    expect(normalizeMachineCache({ ...cache, sessions: [legacy] })?.sessions).toEqual([legacy]);
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...legacy, backendId: "invalid\nidentity" }] })).toBeUndefined();
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...legacy, project: { id: "east", name: "Same name", path: "/private" } }] })).toBeUndefined();
  });

  it("creates a content-light, newest-first cache with stable ties and a 500-task bound", () => {
    const sessions = Array.from({ length: 505 }, (_, index) => session(`task-${String(index).padStart(3, "0")}`, index));
    sessions.push(session("tie-z", 1_000), session("tie-a", 1_000));
    const snapshot: AppSnapshot = {
      ...emptySnapshot(),
      server: { name: "Authoritative node", version: "1", health: "healthy" },
      targets: [{ id: "target-1", name: "Workspace A" } as AppSnapshot["targets"][number]],
      sessions: sessions.map((candidate) => candidate.id === "tie-a" ? {
        ...candidate,
        taskTags: [{
          id: "preset:work", name: "Work", color: "indigo", presetKey: "work", nameCustomized: false,
          sortOrder: 8, revision: 1n, associationRevision: 1n, createdAt: 1, updatedAt: 1
        }],
        attention: {
          kind: "awaiting",
          unread: true,
          subjectCursor: { opaqueToken: "subject", sequence: 1n, generation: 1n },
          attentionCursor: { opaqueToken: "attention", sequence: 2n, generation: 1n },
          readThroughCursor: { opaqueToken: "read", sequence: 0n, generation: 1n },
          updatedAt: 2
        }
      } : candidate),
      interactions: [{
        id: "interaction-1",
        sessionId: "tie-a",
        generation: 1n,
        kind: "permission",
        title: "Permission",
        message: "",
        options: [],
        fields: [],
        planSteps: [],
        createdAt: 2
      }]
    };

    const cache = machineCacheFromSnapshot(
      { ...profiles[1]!, name: `  ${"n".repeat(600)}  ` },
      snapshot,
      42
    );

    expect(cache.updatedAt).toBe(42);
    expect(cache.name).toHaveLength(512);
    expect(cache.sessions).toHaveLength(500);
    expect(cache.sessions.slice(0, 2).map((candidate) => candidate.id)).toEqual(["tie-a", "tie-z"]);
    expect(cache.sessions.at(-1)?.id).toBe("task-007");
    expect(cache.sessions[0]).toMatchObject({ targetName: "Workspace A", pinned: false, archived: false });
    expect(cache.sessions.find((candidate) => candidate.id === "tie-a")).toMatchObject({
      attentionKind: "awaiting",
      attentionUnread: true,
      interactionKind: "permission",
      taskTags: [{ id: "preset:work", name: "Work", color: "indigo", presetKey: "work", nameCustomized: false }]
    });
  });

  it("caches only the release bit for released paired Worker history and rejects forged labels", () => {
    const origin = { deviceName: "Private device", leadTitle: "Private Lead", released: true };
    const cache = machineCacheFromSnapshot(profiles[1]!, { ...emptySnapshot(), sessions: [
      { ...session("finished", 2), collaborationWorker: true, pairedWorkerOrigin: origin },
      { ...session("working", 3), collaborationWorker: true, pairedWorkerOrigin: { ...origin, released: false } }
    ] }, 42);
    expect(cache.sessions).toMatchObject([{ id: "finished", collaborationWorker: true }]);
    expect(cache.sessions[0]?.pairedWorkerOrigin).toEqual({ released: true });
    expect(normalizeMachineCache(cache)).toEqual(cache);
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...cache.sessions[0], pairedWorkerOrigin: origin }] })).toBeUndefined();
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...cache.sessions[0], collaborationWorker: false }] })).toBeUndefined();
  });

  it("caches bounded schedule summaries and validates them on normalization", () => {
    const snapshot: AppSnapshot = {
      ...emptySnapshot(),
      targets: [{ id: "target-1", name: "Repo", workspaceName: "Repo Workspace" } as AppSnapshot["targets"][number]],
      schedules: [{
        id: "sched-1", name: "Nightly", source: "user", backendId: "backend-1", targetId: "target-1",
        sessionMode: "fresh", enabled: true, kind: "cron", expression: "0 2 * * *", timezone: "UTC",
        inputText: "Run tests", executionMode: "agent", permissionMode: "ask", planMode: false,
        useWorktree: false, refreshWorktreeRemote: false, extraDirectoryIds: [], silentWhenIdle: false,
        notifyDesktop: true, overlapPolicy: "queue", misfirePolicy: "runOnce", unreadRunCount: 2,
        lastRun: { state: "completed", at: 1_234 }, history: []
      }]
    };
    const cache = machineCacheFromSnapshot(profiles[1]!, snapshot, 50);
    expect(cache.schedules).toEqual([expect.objectContaining({
      id: "sched-1",
      name: "Nightly",
      targetName: "Repo Workspace",
      unreadRunCount: 2,
      lastRun: { state: "completed", at: 1_234 }
    })]);
    expect(normalizeMachineCache(cache)).toEqual(cache);
    expect(normalizeMachineCache({ ...cache, schedules: [{ ...cache.schedules![0]!, id: "bad\nid" }] })).toBeUndefined();
  });

  it("accepts only complete current cache records", () => {
    const rawSessions = Array.from({ length: 500 }, (_, index) => ({
        id: `cached-${index}`,
        name: `Task ${index}`,
        state: "closed",
        pinned: false,
        archived: index % 2 === 0,
        lastActivityAt: index,
        taskTags: index === 0 ? [{ id: "work", name: "Work", color: "blue", presetKey: "work", nameCustomized: false }] : []
      } as const));

    const cache = normalizeMachineCache({
      profileId: "remote-a",
      serverId: "server-a",
      name: "Remote A",
      origin: "https://alpha.example.test",
      updatedAt: 123,
      sessions: rawSessions
    });

    expect(cache).toBeDefined();
    expect(cache?.name).toBe("Remote A");
    expect(cache?.sessions).toHaveLength(500);
    expect(cache?.sessions[0]?.taskTags).toEqual([{ id: "work", name: "Work", color: "blue", presetKey: "work", nameCustomized: false }]);
    expect(normalizeMachineCache({ ...cache, name: " Remote A " })).toBeUndefined();
    expect(normalizeMachineCache({ ...cache, sessions: [...rawSessions, rawSessions[0]] })).toBeUndefined();
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...rawSessions[0], state: "unknown" }] })).toBeUndefined();
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...rawSessions[0], lastActivityAt: undefined }] })).toBeUndefined();
    expect(normalizeMachineCache({ ...cache, sessions: [{ ...rawSessions[0], taskTags: [{ id: "work", name: "Work", color: "unknown", nameCustomized: false }] }] })).toBeUndefined();
    expect(normalizeMachineCache({ profileId: "bad\nid", origin: "https://example.test", updatedAt: 0, sessions: [] })).toBeUndefined();
  });

  it("keeps a newer Owner directory when another window persists a late archive snapshot", () => {
    const profile = profiles[1]!;
    const base = machineCacheFromSnapshot(profile, { ...emptySnapshot(), generation: 100n, cursor: 42n }, 60);
    const stale = {
      ...base, updatedAt: 100,
      cursor: { generation: "100", sequence: "41" },
      sessions: [{ id: "deleted-after-archive", name: "Archived task", state: "idle" as const,
        pinned: false, archived: true, lastActivityAt: 40, taskTags: [] }]
    };
    expect(normalizeMachineCache(base)).toEqual(base);
    expect(base.cursor).toEqual({ generation: "100", sequence: "42" });
    expect(machineCacheCanReplace(base, stale)).toBe(false);
    expect(machineCacheCanReplace(stale, base)).toBe(true);
    const { cursor: _cursor, ...existingWithoutCursor } = stale;
    expect(normalizeMachineCache(existingWithoutCursor)).toEqual(existingWithoutCursor);
    expect(machineCacheCanReplace(base, existingWithoutCursor)).toBe(false);
    expect(machineCacheCanReplace(existingWithoutCursor, base)).toBe(true);
    expect(machineCacheCanReplace(base, { ...stale, cursor: { generation: "101", sequence: "1" } })).toBe(true);
    expect(normalizeMachineCache({ ...base, cursor: { generation: "100", sequence: "042" } })).toBeUndefined();
  });

  it("sorts selected remote shards stably while retaining an offline cache", () => {
    const caches: readonly MachineCacheView[] = [
      cache("remote-b", "alpha"),
      cache("local", "Local"),
      cache("remote-a", "Alpha")
    ];

    expect(selectedRemoteMachineCaches(caches, "local", "all", profiles).map((candidate) => candidate.profileId))
      .toEqual(["remote-a", "remote-b"]);
    expect(selectedRemoteMachineCaches(caches, "local", ["remote-b"], profiles).map((candidate) => candidate.profileId))
      .toEqual(["remote-b"]);
  });
});

describe("machine-aware task routes", () => {
  it("keeps the selected machine on the task home route across refresh", () => {
    const route = { kind: "session" as const, profileId: "remote-a" };
    const hash = sessionRouteHash(route);

    expect(hash).toBe("#/tasks/?profile=remote-a");
    expect(routeFromHash(hash)).toEqual(route);
  });

  it("round-trips the profile and task tuple through the hash and a sanitized task link", () => {
    const route = {
      kind: "session" as const,
      profileId: "machine east/1",
      sessionId: "task /?#% 1"
    };
    const hash = sessionRouteHash(route);
    expect(routeFromHash(hash)).toEqual(route);

    const link = sessionTaskLink(
      { href: "https://user:password@example.test/app/index.html?credential=secret#/settings" },
      route.sessionId,
      route.profileId
    );
    const parsed = new URL(link);
    expect(parsed.username).toBe("");
    expect(parsed.password).toBe("");
    expect(parsed.search).toBe("");
    expect(parsed.pathname).toBe("/app/index.html");
    expect(routeFromHash(parsed.hash)).toEqual(route);
  });
});

function connection(id: string, name: string, origin: string): ConnectionProfile {
  return { id, deviceId: `device-${id}`, name, origin, serverId: `server-${id}` };
}

function session(id: string, updatedAt: number): AppSnapshot["sessions"][number] {
  return {
    id,
    backendId: "backend-1",
    targetId: "target-1",
    name: `Task ${id}`,
    state: "idle",
    pinned: false,
    archived: false,
    generation: 1n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    taskTags: [],
    updatedAt
  };
}

function cache(profileId: string, name: string): MachineCacheView {
  return {
    profileId,
    serverId: `server-${profileId}`,
    name,
    origin: `https://${profileId}.example.test`,
    updatedAt: 1,
    sessions: []
  };
}
