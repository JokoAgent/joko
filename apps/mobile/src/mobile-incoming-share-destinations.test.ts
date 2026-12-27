import { describe, expect, it } from "vitest";
import { CapabilitySupport, TargetState, capabilityNames, type Snapshot } from "@joko/contracts";
import type { SavedMobileConnection } from "./mobile-client";
import type { MobilePartnerRosterShard } from "./mobile-partner-roster";
import type { MobilePartnerGroupRosterShard } from "./mobile-partner-group-roster";
import {
  mobileIncomingShareConnectionDestinations,
  mobileIncomingShareGroupDestinations,
  mobileIncomingShareOrderedTasks,
  mobileIncomingSharePartnerDestinations,
  mobileIncomingShareTaskDestinations
} from "./mobile-incoming-share-destinations";

type DestinationOwner = Pick<Snapshot, "sessions" | "targets" | "backends">;

describe("mobile incoming-share task destinations", () => {
  it("offers only uniquely owned tasks on current text-capable targets", () => {
    const owner = {
      sessions: [
        { sessionId: "ready", targetId: "active", backendId: "text" },
        { sessionId: "archived", targetId: "active", backendId: "text", archived: true },
        { sessionId: "worker", targetId: "active", backendId: "text", collaborationWorker: {} },
        { sessionId: "incoming", targetId: "active", backendId: "text", pairedWorkerOrigin: { released: false } },
        { sessionId: "released", targetId: "active", backendId: "text", pairedWorkerOrigin: { released: true } },
        { sessionId: "hidden", targetId: "active", backendId: "text", hidden: true },
        { sessionId: "draft", targetId: "active", backendId: "text", provisionalDraftId: "pending" },
        { sessionId: "aside", targetId: "active", backendId: "text", derivationOrigin: { sideChat: true } },
        { sessionId: "duplicate", targetId: "active", backendId: "text" },
        { sessionId: "duplicate", targetId: "active", backendId: "text" },
        { sessionId: "inactive", targetId: "retired", backendId: "text" },
        { sessionId: "noText", targetId: "limited", backendId: "limitedBackend" },
        { sessionId: "wrongBackend", targetId: "active", backendId: "limitedBackend" }
      ],
      targets: [
        { targetId: "active", backendId: "text", state: TargetState.ACTIVE },
        { targetId: "retired", backendId: "text", state: TargetState.ARCHIVED },
        { targetId: "limited", backendId: "limitedBackend", state: TargetState.ACTIVE }
      ],
      backends: [
        { backendId: "text", capabilities: { capabilities: [{ name: capabilityNames.inputText,
          support: CapabilitySupport.SUPPORTED }] } },
        { backendId: "limitedBackend", capabilities: { capabilities: [{ name: capabilityNames.inputText,
          support: CapabilitySupport.NOT_IMPLEMENTED }] } }
      ]
    } as unknown as DestinationOwner;

    expect(mobileIncomingShareTaskDestinations(owner).map((session) => session.sessionId)).toEqual(["ready"]);
    expect(mobileIncomingShareTaskDestinations(undefined)).toEqual([]);
    expect(mobileIncomingShareOrderedTasks(owner).map(session => session.sessionId)).toEqual(["ready"]);
  });

  it("orders tasks pinned-first then by recent activity and excludes partner canonical tasks when requested", () => {
    const owner = {
      sessions: [
        { sessionId: "older", targetId: "active", backendId: "text", pinned: false, lastActivityAt: { seconds: 100n, nanos: 0 } },
        { sessionId: "partner-canon", targetId: "active", backendId: "text", pinned: true, lastActivityAt: { seconds: 500n, nanos: 0 } },
        { sessionId: "pinned-task", targetId: "active", backendId: "text", pinned: true, lastActivityAt: { seconds: 50n, nanos: 0 } },
        { sessionId: "newer", targetId: "active", backendId: "text", pinned: false, lastActivityAt: { seconds: 300n, nanos: 0 } }
      ],
      targets: [{ targetId: "active", backendId: "text", state: TargetState.ACTIVE }],
      backends: [{ backendId: "text", capabilities: { capabilities: [{ name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }] } }]
    } as unknown as DestinationOwner;

    expect(mobileIncomingShareOrderedTasks(owner, new Set(["partner-canon"])).map((s) => s.sessionId))
      .toEqual(["pinned-task", "newer", "older"]);
  });

  it("lists authorized saved paired computers with active first and fails closed on missing credentials", () => {
    const saved = [
      { profileId: "p-revoked", displayName: "Revoked Box", origin: "http://a", credentialState: "unavailable" },
      { profileId: "p-mac", displayName: "Mac Studio", origin: "http://b", credentialState: "available" },
      { profileId: "p-linux", displayName: "Linux Dev", origin: "http://c", credentialState: "available" }
    ] as unknown as SavedMobileConnection[];

    expect(mobileIncomingShareConnectionDestinations(saved, "p-linux")).toEqual([
      { profileId: "p-linux", displayName: "Linux Dev", origin: "http://c", active: true, eligible: true },
      { profileId: "p-mac", displayName: "Mac Studio", origin: "http://b", active: false, eligible: true },
      { profileId: "p-revoked", displayName: "Revoked Box", origin: "http://a", active: false, eligible: false, reason: "credential_unavailable" }
    ]);
    expect(mobileIncomingShareConnectionDestinations([...saved, { ...saved[1]!, origin: "http://other" }], "p-linux"))
      .toContainEqual({ profileId: "p-mac", displayName: "Mac Studio", origin: "http://b", active: false, eligible: false, reason: "ambiguous_profile" });
  });

  it("scopes partner destinations strictly to the bound computer and distinguishes online vs offline/paused partners", () => {
    const owner = {
      sessions: [{ sessionId: "sess-a", targetId: "t-a", backendId: "text" }],
      targets: [{ targetId: "t-a", backendId: "text", state: TargetState.ACTIVE }],
      backends: [{ backendId: "text", capabilities: { capabilities: [{ name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }] } }]
    } as unknown as DestinationOwner;
    const shards = [
      {
        source: { key: "other", profile: { profileId: "p-other" }, current: false },
        status: "online",
        refreshing: false,
        display: [],
        displayTotal: 0,
        catalog: {
          partners: [
            { partnerId: "leak", displayName: "Other Computer Partner", lifecycle: "active", initializationState: "ready", canonicalSessionId: "sess-a", updatedAt: 999 }
          ]
        }
      },
      {
        source: { key: "bound", profile: { profileId: "p-bound" }, current: true },
        status: "online",
        refreshing: false,
        display: [],
        displayTotal: 0,
        catalog: {
          partners: [
            { partnerId: "ready-1", displayName: "Ada", lifecycle: "active", initializationState: "ready", canonicalSessionId: "sess-a", updatedAt: 500 },
            { partnerId: "paused-1", displayName: "Paused Bot", lifecycle: "paused", initializationState: "ready", canonicalSessionId: "sess-a", updatedAt: 400 },
            { partnerId: "init-1", displayName: "New Bot", lifecycle: "active", initializationState: "pending", updatedAt: 300 },
            { partnerId: "archived-1", displayName: "Gone", lifecycle: "archived", initializationState: "ready", updatedAt: 200 }
          ]
        }
      }
    ] as unknown as MobilePartnerRosterShard[];

    const result = mobileIncomingSharePartnerDestinations(shards, owner, "p-bound", "bound");
    for (const released of [false, true]) {
      const changed = { ...owner, sessions: [{ ...owner.sessions[0], pairedWorkerOrigin: { released } }] } as DestinationOwner;
      expect(mobileIncomingSharePartnerDestinations(shards, changed, "p-bound", "bound")[0])
        .toEqual({ partnerId: "ready-1", displayName: "Ada", online: false, updatedAt: 500, reason: "unavailable" });
    }
    expect(mobileIncomingSharePartnerDestinations(shards, owner, "p-bound", "replacement")).toEqual([]);
    expect(mobileIncomingSharePartnerDestinations([shards[1]!, ...shards], owner, "p-bound", "bound")).toEqual([]);
    expect(mobileIncomingSharePartnerDestinations(shards, owner, "p-other", "other")).toEqual([]);
    expect(result).toEqual([
      { partnerId: "ready-1", displayName: "Ada", sessionId: "sess-a", targetId: "t-a", online: true, updatedAt: 500 },
      { partnerId: "paused-1", displayName: "Paused Bot", online: false, updatedAt: 400, reason: "paused" },
      { partnerId: "init-1", displayName: "New Bot", online: false, updatedAt: 300, reason: "initializing" }
    ]);
  });

  it("scopes partner group destinations strictly to the bound profile and live group API owner", () => {
    const shards = [
      {
        source: { key: "other", profile: { profileId: "p-other" }, current: false },
        status: "online",
        refreshing: false,
        display: [],
        displayTotal: 0,
        catalog: { groups: [{ id: "g-other", name: "Foreign Crew", deleting: false, members: [{}, {}], updatedAt: { seconds: 10n } }] }
      },
      {
        source: { key: "bound", profile: { profileId: "p-bound" }, current: true },
        status: "online",
        refreshing: false,
        display: [],
        displayTotal: 0,
        catalog: {
          groups: [
            { id: "g-1", name: "Design Crew", deleting: false, members: [{}, {}, {}], updatedAt: { seconds: 20n } },
            { id: "g-del", name: "Deleting Crew", deleting: true, members: [{}, {}], updatedAt: { seconds: 30n } }
          ]
        }
      }
    ] as unknown as MobilePartnerGroupRosterShard[];

    expect(mobileIncomingShareGroupDestinations(shards, "p-bound", "owner-live", "replacement")).toEqual([]);
    expect(mobileIncomingShareGroupDestinations(shards, "p-other", "owner-live", "other")).toEqual([]);
    expect(mobileIncomingShareGroupDestinations([shards[1]!, ...shards], "p-bound", "owner-live", "bound")).toEqual([]);
    expect(mobileIncomingShareGroupDestinations(shards, "p-bound", "owner-live", "bound")).toEqual([
      { groupId: "g-1", name: "Design Crew", memberCount: 3, online: true, updatedAt: 20_000 }
    ]);
    expect(mobileIncomingShareGroupDestinations(shards, "p-bound", undefined, "bound")).toEqual([
      { groupId: "g-1", name: "Design Crew", memberCount: 3, online: false, updatedAt: 20_000, reason: "unavailable" }
    ]);
  });
});
