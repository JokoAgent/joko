import { CapabilitySupport, TargetState, capabilityNames, type Session, type Snapshot } from "@joko/contracts";
import type { SavedMobileConnection } from "./mobile-client";
import type { MobilePartnerRosterShard } from "./mobile-partner-roster";
import type { MobilePartnerGroupRosterShard } from "./mobile-partner-group-roster";

export interface MobileIncomingShareConnectionDestination {
  readonly profileId: string;
  readonly displayName: string;
  readonly origin: string;
  readonly active: boolean;
  readonly eligible: boolean;
  readonly reason?: "credential_unavailable" | "ambiguous_profile";
}

export interface MobileIncomingSharePartnerDestination {
  readonly partnerId: string;
  readonly displayName: string;
  readonly sessionId?: string;
  readonly targetId?: string;
  readonly online: boolean;
  readonly updatedAt: number;
  readonly reason?: "offline" | "paused" | "initializing" | "unavailable";
}

export interface MobileIncomingShareGroupDestination {
  readonly groupId: string;
  readonly name: string;
  readonly memberCount: number;
  readonly online: boolean;
  readonly updatedAt: number;
  readonly reason?: "offline" | "unavailable";
}

/**
 * Lists all saved paired computers with explicit authorization eligibility.
 * Profiles without an available credential remain visibly ineligible (fail closed).
 */
export function mobileIncomingShareConnectionDestinations(
  saved: readonly SavedMobileConnection[],
  activeProfileId: string | undefined
): readonly MobileIncomingShareConnectionDestination[] {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const profile of saved) {
    if (seen.has(profile.profileId)) ambiguous.add(profile.profileId);
    seen.add(profile.profileId);
  }
  seen.clear();
  const rows: MobileIncomingShareConnectionDestination[] = [];
  for (const profile of saved) {
    if (!profile.profileId || seen.has(profile.profileId)) continue;
    seen.add(profile.profileId);
    const reason = ambiguous.has(profile.profileId) ? "ambiguous_profile" as const
      : profile.credentialState === "available" ? undefined : "credential_unavailable" as const;
    rows.push({
      profileId: profile.profileId,
      displayName: profile.displayName || profile.origin,
      origin: profile.origin,
      active: profile.profileId === activeProfileId,
      eligible: reason === undefined,
      ...(reason === undefined ? {} : { reason })
    });
  }
  return rows.sort((left, right) =>
    Number(right.active) - Number(left.active)
    || Number(right.eligible) - Number(left.eligible)
    || left.displayName.localeCompare(right.displayName)
    || left.profileId.localeCompare(right.profileId)
  );
}

/** Only a uniquely owned, text-capable current task may be offered as a share destination. */
export function mobileIncomingShareTaskDestinations(
  owner: Pick<Snapshot, "sessions" | "targets" | "backends"> | undefined
): readonly Session[] {
  if (!owner) return [];
  const sessionCounts = new Map<string, number>();
  for (const session of owner.sessions) {
    sessionCounts.set(session.sessionId, (sessionCounts.get(session.sessionId) ?? 0) + 1);
  }
  return owner.sessions.filter((session) => {
    if (!session.sessionId || sessionCounts.get(session.sessionId) !== 1 || session.archived || session.hidden
      || session.provisionalDraftId || session.derivationOrigin?.sideChat || session.collaborationWorker || session.pairedWorkerOrigin) return false;
    const targets = owner.targets.filter((target) => target.targetId === session.targetId);
    const backends = owner.backends.filter((backend) => backend.backendId === session.backendId);
    if (targets.length !== 1 || backends.length !== 1) return false;
    const target = targets[0]!;
    const backend = backends[0]!;
    return target.state === TargetState.ACTIVE && target.backendId === session.backendId
      && backend.capabilities?.capabilities.some((capability) => capability.name === capabilityNames.inputText
        && capability.support === CapabilitySupport.SUPPORTED) === true;
  });
}

function sessionTimestampMs(session: Session): number {
  const stamp = session.lastActivityAt ?? session.createdAt;
  if (!stamp) return 0;
  return Number(stamp.seconds ?? 0n) * 1000 + Math.floor((stamp.nanos ?? 0) / 1_000_000);
}

/**
 * Orders valid shareable tasks with pinned tasks first, then most recently updated.
 * Optional excludedSessionIds lets callers omit Partner canonical tasks already shown in the Partners section.
 */
export function mobileIncomingShareOrderedTasks(
  owner: Pick<Snapshot, "sessions" | "targets" | "backends"> | undefined,
  excludedSessionIds?: ReadonlySet<string>
): readonly Session[] {
  const tasks = mobileIncomingShareTaskDestinations(owner)
    .filter((session) => !excludedSessionIds?.has(session.sessionId));
  return [...tasks].sort((left, right) => {
    const pinnedDiff = Number(Boolean(right.pinned)) - Number(Boolean(left.pinned));
    if (pinnedDiff !== 0) return pinnedDiff;
    const timeDiff = sessionTimestampMs(right) - sessionTimestampMs(left);
    if (timeDiff !== 0) return timeDiff;
    return left.sessionId.localeCompare(right.sessionId);
  });
}

/**
 * Lists Partner destinations strictly scoped to the bound computer profile.
 * Never promotes offline display cache or other profiles into sendable authority.
 */
export function mobileIncomingSharePartnerDestinations(
  shards: readonly MobilePartnerRosterShard[],
  owner: Pick<Snapshot, "sessions" | "targets" | "backends"> | undefined,
  boundProfileId: string | undefined,
  sourceKey: string
): readonly MobileIncomingSharePartnerDestination[] {
  const shard = currentShareRoster(shards, boundProfileId, sourceKey);
  if (!shard) return [];
  const validTasks = new Map(
    mobileIncomingShareTaskDestinations(owner).map((session) => [session.sessionId, session] as const)
  );
  if (shard.status === "online" && shard.catalog) {
    return [...shard.catalog.partners]
      .filter((partner) => partner.lifecycle !== "archived")
      .map((partner): MobileIncomingSharePartnerDestination => {
        if (partner.lifecycle === "paused") {
          return {
            partnerId: partner.partnerId,
            displayName: partner.displayName,
            online: false,
            updatedAt: partner.updatedAt,
            reason: "paused"
          };
        }
        if (partner.initializationState !== "ready" || !partner.canonicalSessionId) {
          return {
            partnerId: partner.partnerId,
            displayName: partner.displayName,
            online: false,
            updatedAt: partner.updatedAt,
            reason: "initializing"
          };
        }
        const session = validTasks.get(partner.canonicalSessionId);
        if (!session) {
          return {
            partnerId: partner.partnerId,
            displayName: partner.displayName,
            online: false,
            updatedAt: partner.updatedAt,
            reason: "unavailable"
          };
        }
        return {
          partnerId: partner.partnerId,
          displayName: partner.displayName,
          sessionId: session.sessionId,
          targetId: session.targetId,
          online: true,
          updatedAt: partner.updatedAt
        };
      })
      .sort((left, right) =>
        Number(right.online) - Number(left.online)
        || right.updatedAt - left.updatedAt
        || left.displayName.localeCompare(right.displayName)
      );
  }
  return shard.display
    .filter((partner) => partner.lifecycle !== "archived")
    .map((partner): MobileIncomingSharePartnerDestination => ({
      partnerId: partner.partnerId,
      displayName: partner.displayName,
      online: false,
      updatedAt: partner.updatedAt,
      reason: "offline"
    }));
}

/**
 * Lists Partner Group destinations strictly scoped to the bound computer profile.
 * Requires a live online catalog and matching group API owner authority.
 */
export function mobileIncomingShareGroupDestinations(
  shards: readonly MobilePartnerGroupRosterShard[],
  boundProfileId: string | undefined,
  groupApiOwnerKey: string | undefined,
  sourceKey: string
): readonly MobileIncomingShareGroupDestination[] {
  const shard = currentShareRoster(shards, boundProfileId, sourceKey);
  if (!shard) return [];
  if (shard.status === "online" && shard.catalog) {
    const liveReady = groupApiOwnerKey !== undefined;
    return shard.catalog.groups
      .filter((group) => !group.deleting)
      .map((group): MobileIncomingShareGroupDestination => ({
        groupId: group.id,
        name: group.name,
        memberCount: group.members.length,
        online: liveReady,
        updatedAt: Number((group.lastMessage?.createdAt ?? group.updatedAt)?.seconds ?? 0n) * 1000,
        ...(liveReady ? {} : { reason: "unavailable" as const })
      }))
      .sort((left, right) =>
        Number(right.online) - Number(left.online)
        || right.updatedAt - left.updatedAt
        || left.name.localeCompare(right.name)
      );
  }
  return shard.display.map((group): MobileIncomingShareGroupDestination => ({
    groupId: group.groupId,
    name: group.name,
    memberCount: group.members.length,
    online: false,
    updatedAt: group.updatedAt,
    reason: "offline"
  }));
}

function currentShareRoster<T extends MobilePartnerRosterShard | MobilePartnerGroupRosterShard>(
  shards: readonly T[], profileId: string | undefined, sourceKey: string
): T | undefined {
  if (!profileId) return;
  const matches = shards.filter(item => item.source.profile.profileId === profileId);
  const shard = matches.length === 1 ? matches[0] : undefined;
  return shard?.source.current && shard.source.key === sourceKey ? shard : undefined;
}
