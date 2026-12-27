import type { ControllerState } from "../controller.js";
import { matchesTaskListStatus } from "@joko/contracts";
import { currentAppInputTaskRoot } from "../app-input-owners.js";
import { authenticatedConnectionKey, savedConnectionProfileKey } from "../connection-owner.js";
import { selectedMachineProfileIds, selectedReachableRemoteProfileIds } from "../machine-federation.js";
import type { AppSnapshot, ConnectionProfile, SessionView } from "../model.js";
import { reviewRunForReviewerSession } from "./reviewer-session.js";

export type PaletteTaskScope = (profile: ConnectionProfile, snapshot: AppSnapshot) => readonly SessionView[];
export interface PaletteProjectNavigation {
  canReveal(targetId: string): boolean;
  reveal(targetId: string, stillVisible: () => boolean): void;
}

export interface PaletteDevice {
  readonly key: string;
  readonly name: string;
  readonly offline: boolean;
}

export interface PaletteTask {
  readonly archived?: boolean;
  readonly deviceKey?: string;
  readonly key: string;
  readonly projectKey?: string;
  readonly workspacePath?: string;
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

function projectKey(owner: string, source: string, epoch: number | undefined, generation: bigint, targetId: string): string {
  return JSON.stringify(["project", owner, source, epoch ?? null, generation.toString(), targetId]);
}

function savedOwner(state: ControllerState, profile: ConnectionProfile): boolean {
  const saved = state.profiles.filter(candidate => candidate.id === profile.id);
  return saved.length === 1 && savedConnectionProfileKey(saved[0]!) === savedConnectionProfileKey(profile)
    && (saved[0]!.managedLocal === true) === (profile.managedLocal === true);
}

/** Mirror saved ownership. An offline choice can narrow results but cannot supply live tasks. */
export function paletteDevices(state: ControllerState): readonly PaletteDevice[] {
  const primary = state.activeProfile;
  if (!state.ready || !primary || !authenticatedConnectionKey(state) || !savedOwner(state, primary)
    || state.machinePresenceByProfile[primary.id] !== "current" || state.sessionAccess || state.taskSource?.kind === "joined"
    || state.route.kind === "sharedTask") return [];
  const selected = new Set(selectedMachineProfileIds(state.preferences.machineSelection, state.profiles));
  return state.profiles.flatMap(profile => {
    const presence = state.machinePresenceByProfile[profile.id];
    if (!selected.has(profile.id) || !savedOwner(state, profile) || presence === "accessDenied" || presence === "identityMismatch") return [];
    return [{ key: savedConnectionProfileKey(profile), name: profile.name,
      offline: profile.id !== primary.id && presence !== "online" }];
  });
}

export interface TaskCommandFocus {
  readonly sessionId: string;
  readonly generation: string;
}

/** Freeze the focused pane before a command dialog takes focus. Never fall back to the route. */
export function captureTaskCommandFocus(doc: Document): TaskCommandFocus | undefined {
  const pane = currentAppInputTaskRoot(doc);
  const sessionId = pane?.dataset.inputSessionId;
  const generation = pane?.dataset.inputSessionGeneration;
  return sessionId && generation ? { sessionId, generation } : undefined;
}

/** Pane attributes select a candidate. Only the current authenticated snapshot can authorize it. */
export function focusedCommandTask(state: ControllerState, focus: TaskCommandFocus | undefined): SessionView | undefined {
  const primary = state.activeProfile;
  if (!focus || !state.ready || !primary || !authenticatedConnectionKey(state) || !savedOwner(state, primary)
    || state.route.kind !== "session" || state.route.backgroundExtensionId !== undefined || state.machineRouteHandoffPending
    || state.sessionAccess !== undefined || state.taskSource?.kind === "joined" || state.machinePresenceByProfile[primary.id] !== "current"
    || state.snapshot.generation <= 0n || state.snapshot.revision <= 0n) return;
  const session = state.snapshot.sessions.find(candidate => candidate.id === focus.sessionId);
  if (!session || session.hidden || session.archived || session.state === "closed" || session.provisionalDraftId !== undefined
    || session.generation <= 0n || session.generation.toString() !== focus.generation
    || reviewRunForReviewerSession(state.snapshot.reviewRuns, session.id) !== undefined) return;
  return session;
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
    const projects = new Map(snapshot.targets.filter(target => !target.archived).map(target => [target.id, target]));
    const paths = new Map(snapshot.workspaces.map(workspace => [workspace.targetId, workspace.serverPath]));
    const sourceKey = savedConnectionProfileKey(profile);
    const liveSessions = new Map(snapshot.sessions.map(session => [session.id, session]));
    for (const session of scope(profile, snapshot)) {
      const current = liveSessions.get(session.id);
      if (!current || current.hidden || current.derivationOrigin?.sideChat || current.generation <= 0n
        || !matchesTaskListStatus(current, "all", "list")
        || current.generation !== session.generation || current.targetId !== session.targetId || current.backendId !== session.backendId) continue;
      const project = projects.get(current.projectId ?? current.targetId);
      const archived = current.archived || state.preferences.sidebarDisplayPreferences.listMode === "inbox"
        && current.inboxCompletion?.showCompleted === true && !!current.inboxCompletion.handledAt;
      tasks.push({
        // This token stays in memory. Document IDs must not contain connection material or task identifiers.
        key: JSON.stringify([owner, sourceKey, epoch ?? null, snapshot.generation.toString(), session.id,
          session.generation.toString(), session.targetId, session.backendId, current.projectId ?? null, archived]),
        archived, deviceKey: sourceKey,
        ...(project ? { projectKey: projectKey(owner, sourceKey, epoch, snapshot.generation, project.id),
          workspacePath: paths.get(project.id) ?? project.workspaceName ?? "" } : {}),
        profileId: profile.id, serverId: profile.serverId, remote: epoch !== undefined,
        sessionId: session.id, generation: session.generation, updatedAt: session.updatedAt,
        label: session.name, description: project ? profile.name + " · " + project.name : profile.name,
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

export interface PaletteProject {
  readonly deviceKey?: string;
  readonly key: string;
  readonly profileId: string;
  readonly serverId: string;
  readonly remote: boolean;
  readonly targetId: string;
  readonly label: string;
  readonly description: string;
  readonly workspacePath: string;
  readonly latestSessionId?: string;
  readonly latestSessionGeneration?: bigint;
  readonly updatedAt: number;
}

/** Authorized non-archived projects across selected live nodes for `@` filtering and direct switching. */
export function paletteProjects(state: ControllerState, scope?: PaletteTaskScope): readonly PaletteProject[] {
  const owner = authenticatedConnectionKey(state);
  const primary = state.activeProfile;
  if (!state.ready || !primary || !owner || state.sessionAccess !== undefined || state.taskSource?.kind === "joined"
    || state.route.kind === "sharedTask" || state.machinePresenceByProfile[primary.id] !== "current" || !savedOwner(state, primary)) return [];
  const selection = state.preferences.machineSelection;
  const live = state.nativeTaskStatusLiveSources ?? [];
  const remoteIds = selectedReachableRemoteProfileIds(selection, state.profiles, primary.id, state.machinePresenceByProfile,
    new Set(live.map(source => source.profile.id)));
  const projects: PaletteProject[] = [];
  const add = (profile: ConnectionProfile, snapshot: AppSnapshot, epoch?: number) => {
    if (snapshot.generation <= 0n) return;
    const workspacesByTarget = new Map(snapshot.workspaces.map(ws => [ws.targetId, ws.serverPath]));
    const sourceKey = savedConnectionProfileKey(profile);
    const visible = scope && new Map(scope(profile, snapshot).map(task => [task.id, task.generation]));
    const latestByProject = new Map<string, SessionView>();
    for (const session of snapshot.sessions) {
      if (!matchesTaskListStatus(session, "active", "list") || session.hidden || session.derivationOrigin?.sideChat || session.generation <= 0n
        || visible && visible.get(session.id) !== session.generation) continue;
      const id = session.projectId ?? session.targetId;
      const previous = latestByProject.get(id);
      if (!previous || session.updatedAt > previous.updatedAt) latestByProject.set(id, session);
    }
    for (const target of snapshot.targets) {
      if (target.archived) continue;
      const latest = latestByProject.get(target.id);
      const workspacePath = workspacesByTarget.get(target.id) ?? target.workspaceName ?? "";
      projects.push({
        key: projectKey(owner, sourceKey, epoch, snapshot.generation, target.id), deviceKey: sourceKey,
        profileId: profile.id,
        serverId: profile.serverId,
        remote: epoch !== undefined,
        targetId: target.id,
        label: target.name,
        description: workspacePath ? `${profile.name} · ${workspacePath}` : profile.name,
        workspacePath,
        ...(latest !== undefined ? { latestSessionId: latest.id, latestSessionGeneration: latest.generation } : {}),
        updatedAt: latest?.updatedAt ?? 0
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
  return projects.sort((left, right) => right.updatedAt - left.updatedAt || left.label.localeCompare(right.label));
}
