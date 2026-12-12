import type { ControllerState } from "../controller.js";
import { authenticatedConnectionKey, savedConnectionProfileKey } from "../connection-owner.js";
import { selectedReachableRemoteProfileIds } from "../machine-federation.js";
import type { AppSnapshot, ConnectionProfile, SessionView } from "../model.js";

export type PaletteTaskScope = (profile: ConnectionProfile, snapshot: AppSnapshot) => readonly SessionView[];

export interface PaletteTask {
  readonly key: string;
  readonly profileId: string;
  readonly serverId: string;
  readonly remote: boolean;
  readonly sessionId: string;
  readonly generation: bigint;
  readonly label: string;
  readonly description: string;
  readonly tags: string;
  readonly updatedAt: number;
}

function savedOwner(state: ControllerState, profile: ConnectionProfile): boolean {
  const saved = state.profiles.filter(candidate => candidate.id === profile.id);
  return saved.length === 1 && savedConnectionProfileKey(saved[0]!) === savedConnectionProfileKey(profile)
    && (saved[0]!.managedLocal === true) === (profile.managedLocal === true);
}

/** No message search, cache hydration or profile activation. Only paired live snapshots can supply a jump. */
export function paletteTasks(state: ControllerState, scope: PaletteTaskScope): readonly PaletteTask[] {
  const owner = authenticatedConnectionKey(state);
  const primary = state.activeProfile;
  if (!state.ready || !primary || !owner || state.sessionAccess !== undefined || state.taskSource?.kind === "joined"
    || state.route.kind === "sharedTask" || state.machinePresenceByProfile[primary.id] !== "current" || !savedOwner(state, primary)) return [];
  const selection = state.preferences.machineSelection;
  const live = state.nativeTaskStatusLiveSources ?? [];
  const remoteIds = selectedReachableRemoteProfileIds(selection, state.profiles, primary.id, state.machinePresenceByProfile,
    new Set(live.map(source => source.profile.id)));
  const tasks: PaletteTask[] = [];
  const add = (profile: ConnectionProfile, snapshot: AppSnapshot, epoch?: number) => {
    if (snapshot.generation <= 0n) return;
    const projects = new Map(snapshot.targets.filter(target => !target.archived).map(target => [target.id, target.name]));
    const sourceKey = savedConnectionProfileKey(profile);
    const liveSessions = new Map(snapshot.sessions.map(session => [session.id, session]));
    for (const session of scope(profile, snapshot)) {
      const current = liveSessions.get(session.id);
      if (!current || current.hidden || current.derivationOrigin?.sideChat || current.generation <= 0n
        || current.generation !== session.generation || current.targetId !== session.targetId || current.backendId !== session.backendId) continue;
      const project = session.projectId === undefined ? undefined : projects.get(session.projectId);
      tasks.push({
        // This token stays in memory. Document IDs must not contain connection material or task identifiers.
        key: JSON.stringify([owner, sourceKey, epoch ?? null, snapshot.generation.toString(), session.id,
          session.generation.toString(), session.targetId, session.backendId]),
        profileId: profile.id, serverId: profile.serverId, remote: epoch !== undefined,
        sessionId: session.id, generation: session.generation, updatedAt: session.updatedAt,
        label: session.name, description: project ? profile.name + " · " + project : profile.name,
        tags: session.taskTags?.map(tag => tag.name).join(" ") ?? ""
      });
    }
  };
  if (selection === "all" || selection.includes(primary.id)) add(primary, state.snapshot);
  for (const id of new Set(remoteIds)) {
    const candidates = live.filter(source => source.profile.id === id);
    const source = candidates[0];
    if (candidates.length !== 1 || !source || !Number.isSafeInteger(source.epoch) || source.epoch <= 0
      || !savedOwner(state, source.profile)) continue;
    add(source.profile, source.snapshot, source.epoch);
  }
  return tasks.sort((left, right) => right.updatedAt - left.updatedAt || left.key.localeCompare(right.key));
}
