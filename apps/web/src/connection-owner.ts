import type { AppSnapshot, ConnectionProfile } from "./model.js";

export function savedConnectionProfileKey(profile: ConnectionProfile): string {
  return JSON.stringify([profile.id, profile.serverId, profile.deviceId, profile.origin, profile.endpointPublicKey ?? "",
    profile.transportKind ?? "https", profile.entryId ?? ""]);
}

export function hasSavedConnectionOwner(state: { readonly profiles: readonly ConnectionProfile[] }, profile: ConnectionProfile): boolean {
  const saved = state.profiles.filter(candidate => candidate.id === profile.id);
  return saved.length === 1 && savedConnectionProfileKey(saved[0]!) === savedConnectionProfileKey(profile)
    && (saved[0]!.managedLocal === true) === (profile.managedLocal === true);
}

export function assertSavedConnectionOwner(expected: ConnectionProfile, current: ConnectionProfile | undefined): void {
  if (current && (savedConnectionProfileKey(current) !== savedConnectionProfileKey(expected)
    || (current.managedLocal === true) !== (expected.managedLocal === true))) {
    throw new Error("The selected saved connection has changed.");
  }
}

/** One authenticated connection occurrence, independent of ordinary Snapshot revisions. */
export function authenticatedConnectionKey(state: {
  readonly connectionState: string;
  readonly activeProfile?: ConnectionProfile;
  readonly connectionGeneration?: number;
  readonly snapshot: Pick<AppSnapshot, "generation">;
}): string | undefined {
  const profile = state.activeProfile;
  if (state.connectionState !== "connected" || !profile || state.connectionGeneration === undefined) return undefined;
  return JSON.stringify([profile.id, profile.serverId, profile.deviceId, profile.origin,
    state.connectionGeneration, state.snapshot.generation.toString()]);
}
