import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ConnectionSchema,
  ConnectionState,
  DeviceKind,
  DeviceSchema,
  EventCursorSchema,
  EventSchema,
  MessageRole,
  OperationSchema,
  OwnerSnapshotScopeSchema,
  RunSchema,
  SessionAutomationOriginSchema,
  SessionSchema,
  SessionSnapshotScopeSchema,
  SnapshotSchema,
  SnapshotScopeSchema,
  type Snapshot
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import type { MobileConnectionProfile } from "./connection-storage";
import {
  MobileOfflineCache,
  mobileOfflineAgeLabel,
  type MobileOfflineCacheStorage
} from "./mobile-offline-cache";
import type { NodeIdentity } from "./network";
import { timelineRows } from "./timeline";

const profile: MobileConnectionProfile = {
  profileId: "profile-one",
  origin: "https://joko.example.test",
  serverId: "server-one",
  connectionId: "connection-one",
  deviceId: "device-one",
  displayName: "Phone"
};

const node: NodeIdentity = {
  serverId: profile.serverId,
  displayName: "Joko node",
  version: "1.0.0",
  apiVersion: "joko.v1",
  health: 1,
  pairingEnabled: true
};

function owner(sessions = [session("session-one")], generation = 42n): Snapshot {
  return create(SnapshotSchema, {
    snapshotId: `owner-${generation}`,
    scope: create(SnapshotScopeSchema, { kind: { case: "owner", value: create(OwnerSnapshotScopeSchema, {}) } }),
    generation,
    server: { ...node },
    connections: [create(ConnectionSchema, {
      connectionId: profile.connectionId,
      connectionProfileId: profile.profileId,
      deviceId: profile.deviceId,
      displayName: profile.displayName,
      state: ConnectionState.CONNECTED
    })],
    devices: [create(DeviceSchema, {
      deviceId: profile.deviceId,
      displayName: profile.displayName,
      kind: DeviceKind.MOBILE,
      platform: "ios",
      connectionIds: [profile.connectionId]
    })],
    sessions,
    operations: [create(OperationSchema, {
      operationId: "receipt-secret",
      requestSha256Hex: "credential-ticket-secret"
    })]
  });
}

function session(sessionId: string, automated = false, generation = 7n) {
  return create(SessionSchema, {
    sessionId,
    backendId: "backend-one",
    targetId: "target-one",
    displayName: sessionId,
    nativeBinding: { runtimeGeneration: generation },
    ...(automated ? {
      automationOrigin: create(SessionAutomationOriginSchema, {
        scheduleId: "schedule-one",
        scheduleName: "Morning",
        runId: "run-one"
      })
    } : {})
  });
}

function detail(sessionId = "session-one", generation = 7n, text = "saved message"): Snapshot {
  return create(SnapshotSchema, {
    snapshotId: `detail-${sessionId}-${generation}`,
    scope: create(SnapshotScopeSchema, {
      kind: { case: "session", value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 120 }) }
    }),
    generation: 42n,
    server: { ...node },
    sessions: [create(SessionSchema, { ...session(sessionId, false, generation), taskSummary: text })],
    operations: [create(OperationSchema, {
      operationId: "detail-receipt-secret",
      requestSha256Hex: "detail-credential-ticket-secret"
    })]
  });
}

function memoryStorage() {
  const values = new Map<string, string>();
  let blockDetail = false;
  let failDetailRead = false;
  let reachedDetail: (() => void) | undefined;
  let releaseDetail: (() => void) | undefined;
  const detailReached = new Promise<void>((resolve) => { reachedDetail = resolve; });
  const detailReleased = new Promise<void>((resolve) => { releaseDetail = resolve; });
  const storage: MobileOfflineCacheStorage = {
    async getItem(key) {
      if (failDetailRead && key.includes(".detail.")) {
        failDetailRead = false;
        throw new Error("storage temporarily unavailable");
      }
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      if (blockDetail && key.includes(".detail.")) {
        blockDetail = false;
        reachedDetail?.();
        await detailReleased;
      }
      values.set(key, value);
    },
    async removeItem(key) { values.delete(key); },
    async getAllKeys() { return [...values.keys()]; },
    async multiRemove(keys) { for (const key of keys) values.delete(key); }
  };
  return {
    storage,
    values,
    blockNextDetailWrite() { blockDetail = true; },
    failNextDetailRead() { failDetailRead = true; },
    detailReached,
    releaseDetail() { releaseDetail?.(); }
  };
}

function cacheFixture() {
  const memory = memoryStorage();
  let currentTime = 1_000;
  let sequence = 0;
  const cache = new MobileOfflineCache(memory.storage, () => currentTime, () => `write-${++sequence}`);
  return { memory, cache, tick(value = 1) { currentTime += value; } };
}

describe("current-v1 mobile offline content cache", () => {
  it("reuses a verified detail file for the same snapshot and rewrites an invalid copy", async () => {
    const { cache, memory, tick } = cacheFixture();
    const snapshot = detail();
    const cacheable = create(SnapshotSchema, { ...snapshot, operations: [] });
    const projection = owner([session("session-one")]);
    const detailKeys = () => [...memory.values.keys()].filter(key => key.includes(".detail."));
    await cache.save(profile, node, projection, snapshot);
    const [key] = detailKeys();
    const original = memory.values.get(key!)!;

    tick(50);
    expect(await cache.save(profile, node, projection, snapshot)).toEqual(snapshot);
    expect(detailKeys()).toEqual([key]);
    expect(memory.values.get(key!)).toBe(original);
    expect(await cache.load(profile, "session-one")).toMatchObject({
      detail: cacheable, cachedAt: 1_050, detailCachedAt: 1_000
    });

    memory.values.set(key!, original + " ");
    tick(50);
    expect(await cache.save(profile, node, projection, snapshot)).toEqual(snapshot);
    expect(detailKeys()).toHaveLength(1);
    expect(detailKeys()).not.toContain(key);
    expect(await cache.load(profile, "session-one")).toMatchObject({
      detail: cacheable, cachedAt: 1_100, detailCachedAt: 1_100
    });
  });

  it("retires the exact task timeline ahead of a reopen while an older write is still pending", async () => {
    const { cache, memory } = cacheFixture();
    const selected = "session-one", other = "session-two";
    const projection = owner([session(selected), session(other)]);
    const before = detail();
    const message = (eventId: string, text: string) => create(EventSchema, { eventId, identity: { sessionId: selected },
      payload: { kind: { case: "messageCompleted", value: { messageId: eventId, role: MessageRole.USER,
        blocks: [{ content: { case: "text", value: text } }] } } } });
    const removed = message("old", "removed message body"), retained = message("keep", "retained message body");
    before.timeline = [removed, retained];
    await cache.save(profile, node, projection, before);
    await cache.save(profile, node, projection, detail(other));
    memory.blockNextDetailWrite();
    const pendingWrite = cache.save(profile, node, projection, create(SnapshotSchema, { ...before, snapshotId: "newer-task-snapshot" }));
    await memory.detailReached;
    const retirement = cache.retireTaskTimeline(profile, selected, snapshot =>
      create(SnapshotSchema, { ...snapshot, timeline: snapshot.timeline.filter(item => item.eventId !== removed.eventId) }));
    const reopened = cache.load(profile, selected);
    memory.releaseDetail();
    await Promise.all([pendingWrite, retirement]);
    expect((await reopened)?.detail?.timeline.map(item => item.eventId)).toEqual([retained.eventId]);
    expect((await cache.load(profile, other))?.detail?.snapshotId).toBe(`detail-${other}-7`);
    expect([...memory.values.values()].join("\n")).not.toContain("removed message body");
  });

  it("keeps a known stale task out of offline history after storage removal fails", async () => {
    const { cache, memory } = cacheFixture();
    const selected = "session-one", other = "session-two";
    const projection = owner([session(selected), session(other)]);
    const before = detail();
    before.timeline = [create(EventSchema, { eventId: "deleted" }), create(EventSchema, { eventId: "survives" })];
    await cache.save(profile, node, projection, before);
    await cache.save(profile, node, projection, detail(other));
    const removal = vi.spyOn(memory.storage, "removeItem").mockRejectedValueOnce(new Error("storage unavailable"));
    const withoutDeleted = (snapshot: Snapshot) => create(SnapshotSchema, {
      ...snapshot, timeline: snapshot.timeline.filter((item) => item.eventId !== "deleted")
    });
    await expect(cache.retireTaskTimeline(profile, selected, withoutDeleted)).rejects.toThrow("storage unavailable");
    expect((await cache.load(profile, selected))?.detail).toBeUndefined();
    expect((await cache.load(profile, other))?.detail?.snapshotId).toBe(`detail-${other}-7`);
    removal.mockRestore();
    await cache.save(profile, node, projection, withoutDeleted(before));
    expect((await cache.load(profile, selected))?.detail?.timeline.map((item) => item.eventId)).toEqual(["survives"]);
  });

  it("keeps a cached history prefix through a freshly issued full page and replaces it with a complete short page", async () => {
    const fixture = cacheFixture();
    const event = (id: string, sequence: bigint) => create(EventSchema, { eventId: id, identity: { sessionId: "session-one" },
      cursor: { generation: 42n, sequence, opaqueToken: `previous-${sequence}`, issuedAt: { seconds: 10n } },
      payload: { kind: { case: "messageCompleted", value: { messageId: id,
        role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: id } }] } } } });
    const first = detail();
    if (first.scope?.kind.case !== "session") throw new Error("Missing task scope");
    first.scope.kind.value.recentTimelineItems = 3;
    first.timeline = [event("older", 1n), event("boundary", 2n), event("latest", 3n)];
    await fixture.cache.save(profile, node, owner(), first);
    const refresh = create(SnapshotSchema, { ...first, timeline: [first.timeline[1]!, first.timeline[2]!, event("new", 4n)]
      .map(item => create(EventSchema, { ...item,
        cursor: create(EventCursorSchema, { ...item.cursor!, opaqueToken: `current-${item.cursor!.sequence}`,
          issuedAt: create(TimestampSchema, { seconds: 20n }) }) })) });
    fixture.memory.failNextDetailRead(); await fixture.cache.save(profile, node, owner(), refresh);
    expect((await fixture.cache.load(profile, "session-one"))?.detail?.timeline.map(item => item.eventId)).toEqual(["older", "boundary", "latest"]);
    fixture.tick(); await fixture.cache.save(profile, node, owner(), refresh);
    const stored = (await fixture.cache.load(profile, "session-one"))?.detail?.timeline;
    expect(stored?.map(item => item.eventId)).toEqual(["older", "boundary", "latest", "new"]);
    expect(stored?.[1]?.cursor).toMatchObject({ sequence: 2n, generation: 42n, opaqueToken: "current-2", issuedAt: { seconds: 20n } });
    const complete = create(SnapshotSchema, { ...refresh, timeline: refresh.timeline.slice(1) });
    await fixture.cache.save(profile, node, owner(), complete);
    expect((await fixture.cache.load(profile, "session-one"))?.detail?.timeline.map(item => item.eventId)).toEqual(["latest", "new"]);
  });

  it("does not retain history across an event-generation or native-runtime change", async () => {
    const fixture = cacheFixture();
    const first = detail(); first.timeline = [create(EventSchema, { eventId: "older" }), create(EventSchema, { eventId: "boundary" })];
    await fixture.cache.save(profile, node, owner(), first);
    const refresh = create(SnapshotSchema, { ...first, generation: 43n, timeline: [first.timeline[1]!] });
    await fixture.cache.save(profile, node, owner([session("session-one")], 43n), refresh);
    expect((await fixture.cache.load(profile, "session-one"))?.detail?.timeline.map(item => item.eventId)).toEqual(["boundary"]);
    const restarted = detail("session-one", 8n); restarted.generation = 43n;
    restarted.timeline = [create(EventSchema, { eventId: "new-runtime" })];
    await fixture.cache.save(profile, node, owner([session("session-one", false, 8n)], 43n), restarted);
    expect((await fixture.cache.load(profile, "session-one"))?.detail?.timeline.map(item => item.eventId)).toEqual(["new-runtime"]);
  });

  it("rejects a mixed service generation before replacing the valid offline pair", async () => {
    const { cache, memory } = cacheFixture();
    const original = detail();
    await cache.save(profile, node, owner(), original);
    const records = [...memory.values];
    const fromRestart = create(SnapshotSchema, { ...original, generation: 43n });
    expect(() => cache.save(profile, node, owner(), fromRestart)).toThrow(/owner generation/u);
    expect([...memory.values]).toEqual(records);
    expect(await cache.load(profile, "session-one")).toMatchObject({ owner: { generation: 42n }, detail: { generation: 42n } });

    // Earlier v1 builds could write both snapshots independently with a valid native binding.
    const manifestKey = [...memory.values.keys()].find(key => key.endsWith(".manifest"))!;
    const manifest = JSON.parse(memory.values.get(manifestKey)!);
    manifest.owner.generation = "43";
    memory.values.set(manifestKey, JSON.stringify(manifest));
    expect(await cache.load(profile, "session-one")).toMatchObject({ owner: { generation: 43n }, warning: expect.stringContaining("damaged") });
    expect([...memory.values.keys()].filter(key => key.includes(".detail."))).toHaveLength(0);
  });

  it("round-trips a task by its native generation independently of the service event generation", async () => {
    const fixture = cacheFixture();
    const currentDetail = detail();
    currentDetail.timeline = [create(EventSchema, { eventId: "answer-complete", identity: { sessionId: "session-one", runId: "run-one", generation: 7n },
      cursor: { generation: 42n, sequence: 10n }, payload: { kind: { case: "messageCompleted", value: {
        messageId: "answer", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Done" } }],
        modelSubstitution: { selectedModelId: "selected", actualModelId: "actual" }
      } } } })];
    currentDetail.runs = [create(RunSchema, { runId: "run-one", sessionId: "session-one", version: { revision: { value: 2n } },
      usage: { usage: { totalTokens: 1234n }, estimated: true, costComplete: false, tokensComplete: false, completionEventId: "answer-complete", messageId: "answer" }
    })];
    await fixture.cache.save(profile, node, owner(), currentDetail);
    await fixture.cache.save(profile, node, owner());

    const restored = await fixture.cache.load(profile, "session-one");
    expect(restored).toMatchObject({ cachedAt: 1_000, detailCachedAt: 1_000 });
    expect(restored?.owner.snapshotId).toBe("owner-42");
    expect(restored?.detail?.sessions[0]?.taskSummary).toBe("saved message");
    expect(restored?.detail?.generation).toBe(42n);
    expect(restored?.detail?.sessions[0]?.nativeBinding?.runtimeGeneration).toBe(7n);
    expect(restored?.owner.operations).toEqual([]);
    expect(restored?.detail?.operations).toEqual([]);
    expect(timelineRows(restored!.detail!.timeline, false, restored!.detail!.runs)).toMatchObject([{
      id: "answer", usage: { totalTokens: 1234n, costMicros: 0n, currencyCode: "" }, usageIsEstimate: true, usageCostComplete: false, usageTokensComplete: false,
      modelSubstitution: { selectedModelId: "selected", actualModelId: "actual" }
    }]);
    const durable = [...fixture.memory.values.values()].join("\n");
    expect(durable).not.toContain("authKey");
    expect(durable).not.toContain("credential-secret");
    expect(durable).not.toContain("ticket");
  });

  it("does not retain Automation task detail and removes a prior regular copy", async () => {
    const fixture = cacheFixture();
    await fixture.cache.save(profile, node, owner(), detail());
    fixture.tick();
    const automatedOwner = owner([session("session-one", true)]);
    await fixture.cache.save(profile, node, automatedOwner, detail());

    const restored = await fixture.cache.load(profile, "session-one");
    expect(restored?.owner.sessions[0]?.automationOrigin?.scheduleId).toBe("schedule-one");
    expect(restored?.detail).toBeUndefined();
    expect([...fixture.memory.values.keys()].filter((key) => key.includes(".detail."))).toHaveLength(0);
  });

  it("rejects unsupported and cross-authority manifests and retires generation-drifted task detail", async () => {
    const fixture = cacheFixture();
    const manifestKey = "joko.mobile.offline-cache.v1.profile-one.manifest";
    fixture.memory.values.set(manifestKey, JSON.stringify({ version: 0, snapshot: {} }));
    await expect(fixture.cache.load(profile, "session-one")).rejects.toThrow(/current-v1|unsupported shape/u);
    expect(fixture.memory.values.size).toBe(0);

    await fixture.cache.save(profile, node, owner(), detail());
    const manifest = JSON.parse(fixture.memory.values.get(manifestKey)!);
    manifest.identity.connectionId = "connection-other";
    fixture.memory.values.set(manifestKey, JSON.stringify(manifest));
    await expect(fixture.cache.load(profile, "session-one")).rejects.toThrow(/different saved/u);
    expect(fixture.memory.values.size).toBe(0);

    await fixture.cache.save(profile, node, owner(), detail());
    const currentManifest = JSON.parse(fixture.memory.values.get(manifestKey)!);
    const currentDetailKey = currentManifest.details[0].key as string;
    const currentDetail = JSON.parse(fixture.memory.values.get(currentDetailKey)!);
    currentDetail.sessionGeneration = "8";
    const driftedRaw = JSON.stringify(currentDetail);
    fixture.memory.values.set(currentDetailKey, driftedRaw);
    currentManifest.details[0].sessionGeneration = "8";
    currentManifest.details[0].size = driftedRaw.length;
    fixture.memory.values.set(manifestKey, JSON.stringify(currentManifest));
    const restored = await fixture.cache.load(profile, "session-one");
    expect(restored?.detail).toBeUndefined();
    expect(restored?.warning).toMatch(/damaged/u);
  });

  it("retires a task copy when the owner reports a new native runtime generation", async () => {
    const fixture = cacheFixture();
    expect(() => fixture.cache.save(profile, node, owner(), detail("session-one", 8n))).toThrow(/matching task/u);
    await fixture.cache.save(profile, node, owner(), detail());
    fixture.tick();
    await fixture.cache.save(profile, node, owner([session("session-one", false, 8n)]));

    const restored = await fixture.cache.load(profile, "session-one");
    expect(restored?.owner.sessions[0]?.nativeBinding?.runtimeGeneration).toBe(8n);
    expect(restored?.detail).toBeUndefined();
    expect([...fixture.memory.values.keys()].filter((key) => key.includes(".detail."))).toHaveLength(0);
  });

  it("keeps the owner view while removing one damaged task record", async () => {
    const fixture = cacheFixture();
    await fixture.cache.save(profile, node, owner(), detail());
    const detailKey = [...fixture.memory.values.keys()].find((key) => key.includes(".detail."))!;
    fixture.memory.values.set(detailKey, "{damaged");

    const restored = await fixture.cache.load(profile, "session-one");
    expect(restored?.owner.snapshotId).toBe("owner-42");
    expect(restored?.detail).toBeUndefined();
    expect(restored?.warning).toMatch(/damaged/u);
    expect(fixture.memory.values.has(detailKey)).toBe(false);
  });

  it("does not delete valid content after a transient storage read failure", async () => {
    const fixture = cacheFixture();
    await fixture.cache.save(profile, node, owner(), detail());
    const before = new Map(fixture.memory.values);
    fixture.memory.failNextDetailRead();

    const transient = await fixture.cache.load(profile, "session-one");
    expect(transient).toMatchObject({
      owner: { snapshotId: "owner-42" },
      warning: expect.stringMatching(/could not read/u)
    });
    expect(transient?.detail).toBeUndefined();
    expect(fixture.memory.values).toEqual(before);
    await expect(fixture.cache.load(profile, "session-one")).resolves.toMatchObject({
      detail: { snapshotId: "detail-session-one-7" }
    });
  });

  it("retains seventeen short task histories across restart when they fit the disk budget", async () => {
    const fixture = cacheFixture();
    const sessions = Array.from({ length: 17 }, (_, index) => session(`session-${index + 1}`));
    for (let index = 0; index < sessions.length; index += 1) {
      await fixture.cache.save(profile, node, owner(sessions), detail(`session-${index + 1}`));
    }

    const restarted = new MobileOfflineCache(fixture.memory.storage, () => 2_000, () => "restart");
    expect((await restarted.load(profile, "session-1"))?.detail?.sessions[0]?.sessionId).toBe("session-1");
    expect((await restarted.load(profile, "session-17"))?.detail?.sessions[0]?.sessionId).toBe("session-17");
    expect([...fixture.memory.values.keys()].filter((key) => key.includes(".detail."))).toHaveLength(17);
  });

  it("keeps a recently opened task when a real byte-budget eviction is required", { timeout: 15_000 }, async () => {
    const fixture = cacheFixture();
    const sessions = [session("session-1"), session("session-2"), session("session-3")];
    const history = (sessionId: string) => detail(sessionId, 7n, "a".repeat(11 * 1024 * 1024));
    await fixture.cache.save(profile, node, owner(sessions), history("session-1"));
    await fixture.cache.save(profile, node, owner(sessions), history("session-2"));
    await expect(fixture.cache.load(profile, "session-1")).resolves.toMatchObject({
      detail: { snapshotId: "detail-session-1-7" }
    });
    await fixture.cache.save(profile, node, owner(sessions), history("session-3"));

    expect((await fixture.cache.load(profile, "session-1"))?.detail?.sessions[0]?.sessionId).toBe("session-1");
    expect((await fixture.cache.load(profile, "session-2"))?.detail).toBeUndefined();
    expect((await fixture.cache.load(profile, "session-3"))?.detail?.sessions[0]?.sessionId).toBe("session-3");
  });

  it("serializes clear behind an in-flight write so stale bytes cannot resurrect", async () => {
    const fixture = cacheFixture();
    fixture.memory.blockNextDetailWrite();
    const saving = fixture.cache.save(profile, node, owner(), detail());
    await fixture.memory.detailReached;
    const clearing = fixture.cache.clear(profile.profileId);
    fixture.memory.releaseDetail();
    await Promise.all([saving, clearing]);

    expect([...fixture.memory.values.keys()].filter((key) => key.startsWith("joko.mobile.offline-cache.v1.profile-one.")))
      .toEqual([]);
  });

  it("honors a durable retirement tombstone after process loss", async () => {
    const fixture = cacheFixture();
    await fixture.cache.save(profile, node, owner(), detail());
    fixture.memory.values.set("joko.mobile.offline-cache.v1.profile-one.retired", "1");

    await expect(fixture.cache.load(profile, "session-one")).resolves.toBeUndefined();
    expect([...fixture.memory.values.keys()].filter((key) => key.startsWith("joko.mobile.offline-cache.v1.profile-one.")))
      .toEqual([]);
  });

  it("formats a bounded, non-authoritative saved-content age", () => {
    expect(mobileOfflineAgeLabel(10_000, 10_500, "en")).toBe("Saved offline just now");
    expect(mobileOfflineAgeLabel(10_000, 130_000, "en")).toBe("Saved offline 2 min ago");
    expect(mobileOfflineAgeLabel(10_000, 7_210_000, "en")).toBe("Saved offline 2 hr ago");
    expect(mobileOfflineAgeLabel(10_000, 172_810_000, "en")).toBe("Saved offline 2 days ago");
    expect(mobileOfflineAgeLabel(Number.NaN, 10_000, "en")).toBe("Saved offline");
    expect(mobileOfflineAgeLabel(10_000, 130_000, "zh-CN")).toBe("2 分钟前保存离线副本");
  });

  it("reads a message link only from the same visible task revision and never changes the offline order", async () => {
    const { cache, memory, tick } = cacheFixture();
    const original = session("original"), other = session("other");
    const catalog = owner([original, other]);
    const saved = detail("original");
    saved.timeline = [create(EventSchema, {
      eventId: "completed", identity: { sessionId: "original" },
      payload: { kind: { case: "messageCompleted", value: { messageId: "m", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "**Previously** visited" } }] } } }
    })];
    await cache.save(profile, node, catalog, saved);
    tick();
    await cache.save(profile, node, catalog, detail("other"));
    tick();
    const contents = [...memory.values];
    const read = (owner: Snapshot, signal = new AbortController().signal) =>
      cache.readLinkedMessage(profile, owner, "original", "m", "completed", signal);
    await expect(read(catalog)).resolves.toBe("Previously visited");
    const hidden = session("original");
    hidden.hidden = true;
    const changed = create(SessionSchema, { ...original, activeNativeEntryId: "replacement" });
    const newer = session("original");
    newer.version = create(SessionSchema, { version: { generation: 1n, revision: { value: 3n } } }).version;
    for (const candidate of [owner([changed]), owner([hidden]), owner([original, original]), owner([newer]),
      owner([session("original", false, 8n)]), owner([original], 43n)]) {
      await expect(read(candidate)).resolves.toBeUndefined();
    }
    const aborted = new AbortController();
    aborted.abort();
    await expect(read(catalog, aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect([...memory.values]).toEqual(contents);
  });

  it("matches explicit phrases and single-preview conjunctions in offline searchPreviews", async () => {
    const fixture = cacheFixture();
    const sessions = [
      session("phrase"),
      session("split"),
      session("zh-phrase"),
      session("zh-split"),
      session("cpp")
    ];
    const catalog = owner(sessions);
    const savePreview = async (sessionId: string, text: string) => {
      const taskDetail = detail(sessionId);
      taskDetail.timeline = [create(EventSchema, {
        eventId: `${sessionId}-msg`,
        identity: { sessionId },
        payload: {
          kind: {
            case: "messageCompleted",
            value: {
              messageId: `${sessionId}-msg`,
              role: MessageRole.ASSISTANT,
              blocks: [{ content: { case: "text", value: text } }]
            }
          }
        }
      })];
      await fixture.cache.save(profile, node, catalog, taskDetail);
    };
    await savePreview("phrase", "Observed a Login\n  Error while starting");
    await savePreview("split", "Login retry error after clearing cache");
    await savePreview("zh-phrase", "客户端 登录 失败 请检查网络");
    await savePreview("zh-split", "客户端 登录 超时导致 失败");
    await savePreview("cpp", "Compiled C++ native bridge");

    const signal = new AbortController().signal;
    const search = (query: string) => fixture.cache.searchPreviews(profile, catalog, query, "active", signal);

    await expect(search('"login error"')).resolves.toEqual(["phrase"]);
    await expect(search("\u201c登录 失败\u201d")).resolves.toEqual(["zh-phrase"]);
    await expect(search("login + cache")).resolves.toEqual(["split"]);
    await expect(search("C++")).resolves.toEqual(["cpp"]);
    await expect(search('""')).resolves.toEqual([]);
    await expect(search("+")).resolves.toEqual([]);
    await expect(search("\u201c\u201d")).resolves.toEqual([]);
  });
});
