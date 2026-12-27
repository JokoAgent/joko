import { create } from "@bufbuild/protobuf";
import { CapabilitySupport, ProviderAccountUsageSnapshotSchema, ProviderDescriptorSchema, SessionAttentionKind, SessionAttentionSchema, SessionSchema, SessionState, SnapshotSchema, UsageHistorySchema } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { MobileState, SavedMobileConnection } from "./mobile-client";
import { readWidgetComputers, usageWidgetScope, widgetComputer } from "./mobile-widget-usage";
import { homeSurfaceActivity, homeSurfaceOwner, readHomeSurfaceUsage, type HomeSurfaceUsageSource } from "./mobile-home-surfaces";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));
afterEach(() => vi.useRealTimers());

const paired: SavedMobileConnection = {
  profileId: "personal-connection", serverId: "paired-node", deviceId: "trusted-phone", connectionId: "paired-connection",
  origin: "https://paired.test", displayName: "Paired computer", automatic: true, credentialState: "available", pendingOperations: []
};

const state = (overrides: Partial<MobileState> = {}): MobileState => ({
  status: "connected", activeProfileId: paired.profileId, saved: [paired], ...overrides
} as MobileState);

it("retains the same cold WidgetKit owner during reconnect and clears revoked or missing credentials", () => {
  const owner = homeSurfaceOwner(state());
  expect(owner).toMatch(/^[a-f0-9]{64}$/u);
  expect(homeSurfaceOwner(state({ status: "connecting" }))).toBe(owner);
  expect(homeSurfaceOwner(state({ status: "connecting", activeProfileId: undefined, automaticProfileId: paired.profileId }))).toBe(owner);
  expect(homeSurfaceOwner(state({ status: "unpaired", activeProfileId: undefined, automaticProfileId: paired.profileId }))).toBeUndefined();
  expect(homeSurfaceOwner(state({ status: "offline" }))).toBe(owner);
  expect(homeSurfaceOwner(state({ status: "revoked" }))).toBeUndefined();
  expect(homeSurfaceOwner(state({ saved: [{ ...paired, credentialState: "missing" }] }))).toBeUndefined();
  expect(homeSurfaceOwner(state({ saved: [{ ...paired, deviceId: "another-device" }] }))).not.toBe(owner);
});

it("links the pending live activity to its exact owner and skips hidden, side chat or detached tasks", () => {
  const live = { nativeBinding: { runtimeGeneration: 1n, runtimeAttached: true } };
  const history = create(SnapshotSchema, { server: { serverId: paired.serverId },
    backends: [{ backendId: "pi", capabilities: { capabilities: [{ name: "session.attention", support: CapabilitySupport.SUPPORTED }] } }], sessions: [
    create(SessionSchema, { sessionId: "running", state: SessionState.RUNNING, ...live }),
    create(SessionSchema, { sessionId: "running-two", state: SessionState.RUNNING, ...live }),
    create(SessionSchema, { sessionId: "approval", displayName: "Approve files", state: SessionState.WAITING, ...live }),
    create(SessionSchema, { sessionId: "done", backendId: "pi", state: SessionState.IDLE,
      attention: { kind: SessionAttentionKind.DONE, unread: true, attentionCursor: { sequence: 2n, opaqueToken: "done" } } }),
    create(SessionSchema, { sessionId: "hidden", hidden: true, state: SessionState.WAITING, ...live }),
    create(SessionSchema, { sessionId: "side", derivationOrigin: { sideChat: true }, state: SessionState.WAITING, ...live }),
    create(SessionSchema, { sessionId: "detached", state: SessionState.WAITING })
  ] });
  expect(homeSurfaceActivity(state({ owner: history }), "en", 10)).toEqual({
    title: "Approve files", phase: "waiting", locale: "en", expiresAt: 240_010, runningCount: 2, attentionCount: 2,
    link: "joko://task/approval?profile=personal-connection&server=paired-node"
  });
  const read = { ...history, sessions: history.sessions.map(session => session.sessionId !== "done" ? session
    : create(SessionSchema, { ...session, attention: create(SessionAttentionSchema, { ...session.attention!, unread: false }) })) };
  expect(homeSurfaceActivity(state({ owner: read }), "en", 25)).toMatchObject({
    title: "Approve files", phase: "waiting", runningCount: 2, attentionCount: 1
  });
  expect(homeSurfaceActivity(state({ owner: history, status: "offline" }), "en", 10)).toBeUndefined();
  expect(homeSurfaceActivity(state({ owner: { ...history, server: { ...history.server!, serverId: "another-node" } } }), "en", 10)).toBeUndefined();
});

it.each([
  { kind: SessionAttentionKind.DONE, terminal: SessionState.IDLE, phase: "completed" },
  { kind: SessionAttentionKind.ERROR, terminal: SessionState.ERROR, phase: "failed" }
])("retains an unread $phase task until its attention receipt is acknowledged", ({ kind, terminal, phase }) => {
  const session = create(SessionSchema, { sessionId: "original", backendId: "pi", displayName: "Original task",
    state: SessionState.RUNNING, nativeBinding: { runtimeAttached: true } });
  const owner = create(SnapshotSchema, { server: { serverId: paired.serverId }, sessions: [session],
    backends: [{ backendId: "pi", capabilities: { capabilities: [{ name: "session.attention", support: CapabilitySupport.SUPPORTED }] } }] });
  expect(homeSurfaceActivity(state({ owner }), "en", 10)?.phase).toBe("running");
  const unread = create(SessionSchema, { ...session, state: terminal, nativeBinding: undefined,
    attention: create(SessionAttentionSchema, { kind, unread: true, attentionCursor: { sequence: 2n, opaqueToken: "original-receipt" } }) });
  const running = create(SessionSchema, { ...session, sessionId: "another-run" });
  const resumed = create(SessionSchema, { ...session, attention: unread.attention! });
  expect(homeSurfaceActivity(state({ owner: { ...owner, sessions: [resumed] } }), "en", 15))
    .toMatchObject({ phase: "running", title: "Original task", runningCount: 1 });
  expect(resumed.attention).toMatchObject({ kind, unread: true, attentionCursor: { opaqueToken: "original-receipt" } });
  expect(homeSurfaceActivity(state({ owner: { ...owner, sessions: [running, unread] } }), "en", 20)).toMatchObject({
    phase, title: "Original task", link: "joko://task/original?profile=personal-connection&server=paired-node"
  });
  const read = create(SessionSchema, { ...unread, attention: { ...unread.attention!, unread: false } });
  expect(homeSurfaceActivity(state({ owner: { ...owner, sessions: [read] } }), "en", 30)).toBeUndefined();
});

it("limits widget usage to approved exact profiles and serializes equal origins with stable ordering", async () => {
  const office = { ...paired, profileId: "office" };
  const away = { ...paired, profileId: "away", origin: "https://away.example" };
  const unseen = { ...paired, profileId: "addition" };
  const widgetUsage = { mode: "automatic" as const, owner: widgetComputer(paired), computers: [paired, office, away].map(widgetComputer) };
  const current = state({ saved: [unseen, away, paired, office], widgetUsage });
  const scope = usageWidgetScope(current)!;
  expect(scope.profiles).toEqual([paired, office, away]);
  expect(usageWidgetScope({ ...current, activeProfileId: away.profileId })).toBeUndefined();
  expect(usageWidgetScope({ ...current, saved: [paired, { ...office, entryId: "different" }] })?.profiles).toEqual([paired]);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const reads: string[] = [];
  const completed = readWidgetComputers(scope.profiles, new AbortController().signal, async profile => {
    reads.push(profile.profileId);
    if (profile === paired) await waiting;
    if (profile === office) throw new Error("Offline");
    return profile.profileId;
  });
  expect(reads).toEqual([paired.profileId, away.profileId]);
  release();
  expect(await completed).toEqual([paired.profileId, undefined, away.profileId]);
  expect(reads).toEqual([paired.profileId, away.profileId, office.profileId]);
});

it("uses the chosen widget usage receipt only until its own deadline and never exports pairing metadata", async () => {
  const now = Date.parse("2026-03-16T13:00:00Z");
  vi.useFakeTimers({ now });
  const readUsage = vi.fn(async () => undefined);
  const local: HomeSurfaceUsageSource = { key: "secret-route", catalog: "raw-provider", providers: [],
    readUsage, readQuota: async () => undefined };
  let valid = true;
  const source: HomeSurfaceUsageSource = { ...local, select: async () => ({ ...local, deviceName: "Studio\nPC", temporary: true,
    expiresAt: now + 2500, isCurrent: () => valid,
    readUsage: async () => create(UsageHistorySchema, { days: [{ day: "2026-03-16", usage: { totalTokens: 321n } }] }) }) };
  const signal = new AbortController().signal;
  expect(await readHomeSurfaceUsage(source, "a".repeat(64), "zh-CN", signal)).toEqual({
    owner: "a".repeat(64), locale: "zh-CN", computer: "Studio PC", temporary: true,
    expiresAt: now + 2500, usage: { day: "2026-03-16", totalTokens: "321" }, quotas: [] });
  expect(readUsage).not.toHaveBeenCalled();
  valid = false;
  await expect(readHomeSurfaceUsage(source, "a".repeat(64), "en", signal)).rejects.toThrow();
  valid = true;
  vi.advanceTimersByTime(2500);
  await expect(readHomeSurfaceUsage(source, "a".repeat(64), "en", signal)).rejects.toThrow();
});

it("projects fresh account quota and the current UTC ledger day without estimating unknown cost", async () => {
  const now = new Date("2026-11-21T13:00:00.000Z");
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const fresh = create(ProviderDescriptorSchema, { providerId: "quota", displayName: "Quota account" });
  const stale = create(ProviderDescriptorSchema, { providerId: "stale", displayName: "Stale account" });
  const signal = new AbortController();
  const history = create(UsageHistorySchema, { days: [
    { day: "2026-11-20", usage: { totalTokens: 500n } },
    { day: "2026-11-21", usage: { totalTokens: 321n, costMicros: 2_500n }, costComplete: false }
  ] });
  const source: HomeSurfaceUsageSource = {
    key: "owning-connection", catalog: "providers", providers: [fresh, stale],
    readUsage: async () => history,
    readQuota: async provider => create(ProviderAccountUsageSnapshotSchema, {
      providerId: provider.providerId, observedAt: { seconds: BigInt(now.getTime() / 1_000 - (provider === stale ? 1_000 : 0)) },
      primaryWindow: { usedPercent: 25, windowMinutes: 60 },
      secondaryWindow: { usedPercent: 5, windowMinutes: 10, resetAt: { seconds: BigInt(now.getTime() / 1_000 - 10) } }
    })
  };
  expect(await readHomeSurfaceUsage(source, "a".repeat(64), "en", signal.signal)).toEqual({
    owner: "a".repeat(64), locale: "en", expiresAt: now.getTime() + 900_000,
    usage: { day: "2026-11-21", totalTokens: "321" },
    quotas: [{ title: "Quota account · 1h", remaining: 75, resetsAt: undefined }]
  });
  history.days.push(...history.days);
  const ambiguous = await readHomeSurfaceUsage(source, "a".repeat(64), "en", signal.signal);
  expect(ambiguous.usage).toBeUndefined();
  expect(ambiguous.quotas).toEqual([{ title: "Quota account · 1h", remaining: 75, resetsAt: undefined }]);
  signal.abort();
  await expect(readHomeSurfaceUsage(source, "a".repeat(64), "en", signal.signal)).rejects.toMatchObject({ name: "AbortError" });
});
