import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import type { SessionDescriptor } from "@joko/core";
import { GetPartnerNetworkRequestSchema, isJoinedPartnerNetworkGroup, type PartnerNetworkLocalTask, type PartnerNetworkRoom,
  type PartnerTaskGroup } from "@joko/contracts";
import { NETWORK_ASSISTANT_ID, type OperationalStore, type PartnerStore } from "@joko/store";
import { isCollaborationWorkerSession } from "./paired-worker-binding.js";
import type { PartnerNetworkHome } from "./partner-network-home.js";
import type { PartnerManager } from "./partner-manager.js";
import type { PartnerSessionTaskManager } from "./partner-session-tasks.js";
import type { PartnerHomeRuntimeAdapter } from "./partner-home-runtime.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import { readChannelMessages, type PartnerChannelSource } from "./partner-glance-channel.js";

type GlancePhase = "running" | "waiting-permission" | "waiting-answer" | "errored" | "usage-limit" | "idle";
interface TaskGroup {
  readonly hostServerId: string; readonly roomId: string; readonly joinId: string; readonly name: string;
  readonly partnerId: string; readonly actorId: string; readonly accessRevision: string;
  readonly assistant?: boolean;
}
export interface PartnerObservedTask {
  readonly sessionId: string; readonly targetId: string; readonly generation: number; readonly title: string;
  readonly phase: GlancePhase; readonly phaseSince: number; readonly startedAt?: number; readonly question?: string;
  readonly creatorPartnerId?: string; readonly interactionId?: string; readonly readOnly: boolean;
  readonly online: boolean; readonly deviceId?: string; readonly deviceName?: string;
  readonly group?: TaskGroup;
  readonly channel?: Pick<PartnerChannelSource, "connectionKey" | "bindingKey" | "displayName"> & {
    readonly backendId: string; readonly projectId?: string; readonly installationId?: string;
    readonly pinned: boolean; readonly activityAt: number; readonly sessionRevision: string;
  };
}

interface ChannelSelection {
  partnerId: string; partnerRevision: bigint; sessionId: string; targetId: string; generation: bigint; bindingKey: string;
}

/** Glance reads the original tasks on demand. Opening it never schedules work. */
export class PartnerAutonomyManager {
  constructor(readonly options: { readonly store: OperationalStore; readonly profiles: PartnerStore; readonly partners: PartnerManager;
    readonly tasks: PartnerSessionTaskManager; readonly home?: () => PartnerHomeRuntimeAdapter | undefined;
    readonly channels?: (partnerId: string) => readonly PartnerChannelSource[];
    readonly network?: { readonly serverId: string; rooms(): readonly PartnerNetworkRoom[];
      readonly home?: Pick<PartnerNetworkHome, "snapshot">; localTasks?(room: PartnerNetworkRoom): readonly PartnerNetworkLocalTask[] };
    readonly peers?: Pick<DevicePeerOwner, "captureBinding">; readonly now?: () => number }) {}

  // Only an independent task admitted by the owner's original room lane can
  // claim that room. Message cards and names from other members are not proof.
  #groupTasks(partners: ReadonlySet<string>) {
    const { network, tasks, store } = this.options;
    const groups = new Map<string, TaskGroup>();
    if (!network || !partners.size) return groups;
    let rooms: readonly PartnerNetworkRoom[] | undefined;
    for (const [sessionId, { partnerId, targetId, origin }] of tasks.groupSessions()) {
      if (!partners.has(partnerId)) continue;
      const session = store.findSession(sessionId)?.descriptor;
      if (!session || session.hidden || session.archived || session.deletedAt !== undefined || session.targetId !== targetId
        || isCollaborationWorkerSession(store, sessionId)) continue;
      rooms ??= network.rooms();
      const matches = rooms.filter(room => room.hostServerId === origin.hostServerId && room.id === origin.roomId
        && room.joinId === origin.joinId);
      const room = matches[0];
      if (matches.length !== 1 || !room || room.removedFromList || room.state !== "active" || room.availability !== "available"
        || room.selfId !== origin.ownerId || !room.members.some(actor => actor.id === room.selfId && actor.kind === "human" && actor.state === "joined")) continue;
      const actor = room.members.find(member => member.id === origin.actorId);
      if (actor?.state !== "joined" || actor.kind !== "partner" || actor.partnerId !== partnerId || actor.ownerId !== room.selfId
        || actor.homeServerId !== network.serverId || actor.accessRevision.toString() !== origin.accessRevision) continue;
      groups.set(sessionId, { hostServerId: room.hostServerId, roomId: room.id, joinId: room.joinId, name: room.name,
        partnerId, actorId: actor.id, accessRevision: origin.accessRevision });
    }
    return groups;
  }

  #assistantGroup(room: PartnerNetworkRoom): TaskGroup | undefined {
    if (!isJoinedPartnerNetworkGroup(room) || room.removedFromList || room.assistantId !== NETWORK_ASSISTANT_ID || !room.assistantRevision) return;
    return { hostServerId: room.hostServerId, roomId: room.id, joinId: room.joinId, name: room.name,
      actorId: room.assistantId, accessRevision: String(room.assistantRevision), partnerId: "", assistant: true };
  }

  #assistantSessions(room: PartnerNetworkRoom) {
    const { network, store, tasks } = this.options;
    return (network?.localTasks?.(room) ?? []).flatMap(task => {
      if (task.archived || tasks.creatorForSession(task.sessionId)) return [];
      const session = store.findSession(task.sessionId)?.descriptor;
      return session && !session.archived && !session.hidden && session.deletedAt === undefined
        && !session.derivationOrigin?.sideChat && !isCollaborationWorkerSession(store, session.id) ? [session] : [];
    });
  }

  taskGroups(partners: ReadonlySet<string>, includeAssistants = true) {
    const unique = new Map<string, TaskGroup>();
    for (const group of this.#groupTasks(partners).values()) {
      unique.set(JSON.stringify([group.hostServerId, group.roomId, group.joinId, group.actorId]), group);
    }
    const network = this.options.network;
    if (includeAssistants && network?.localTasks) {
      for (const room of network.rooms()) {
        const group = this.#assistantGroup(room);
        if (group && this.#assistantSessions(room).length) {
          unique.set(JSON.stringify([group.hostServerId, group.roomId, group.joinId, group.actorId]), group);
        }
      }
    }
    return [...unique.values()];
  }

  async assistantGlance(request: PartnerTaskGroup, token: string, offset: number, signal: AbortSignal, assertCurrent: () => void) {
    const network = this.options.network;
    if (!network?.localTasks || !request.assistant || request.partnerId || request.actorId !== NETWORK_ASSISTANT_ID) {
      throw new Error("Missing assistant task source.");
    }
    const resolve = () => {
      assertCurrent();
      const rooms = network.rooms().filter(room => room.hostServerId === request.hostServerId
        && room.id === request.roomId && room.joinId === request.joinId);
      const room = rooms.length === 1 ? rooms[0] : undefined;
      const group = room && this.#assistantGroup(room);
      if (!room || !group || group.accessRevision !== String(request.accessRevision)) throw new Error("The group assistant changed.");
      return { room, group };
    };
    const original = resolve();
    if (request.joinId) {
      if (!network.home) throw new Error("The original group is unavailable.");
      await network.home.snapshot(create(GetPartnerNetworkRequestSchema, { roomId: request.roomId, joinId: request.joinId }), { signal, assertCurrent });
    }
    const { room, group } = resolve();
    if (room.selfId !== original.room.selfId) throw new Error("The group membership changed.");
    const rows = this.#assistantSessions(room).slice(0, 200).map(session => ({ ...this.#row(session, undefined), group }));
    return { ...this.#page(rows, [group, room.selfId], token, offset), partnerId: "", partnerRevision: undefined, assistantGroup: group };
  }

  #home(partnerId: string) {
    const { store, partners } = this.options;
    const partner = partners.getPartner(partnerId);
    if (partner.lifecycle === "deleted" || partner.lifecycle === "archived" || partner.initializationState !== "ready"
      || !partner.canonicalSessionId || partners.isHomeChanging(partnerId)) throw new Error("The Partner is unavailable.");
    const home = store.getSession(partner.canonicalSessionId).descriptor;
    if (home.archived || home.deletedAt !== undefined || home.targetId !== partner.homeTargetId) throw new Error("The Partner home changed.");
    if (home.remoteWorkspace) {
      const runtime = this.options.home?.();
      if (!runtime) throw new Error("The Partner's execution computer is unavailable.");
      runtime.assertDeviceHomeCurrent(partner, home, store.getTarget(home.targetId));
    }
    return { partner, home };
  }

  #channels(partnerId: string, revision: bigint, home: SessionDescriptor) {
    const { store, profiles } = this.options;
    const channels = new Map<string, { source: PartnerChannelSource; session: SessionDescriptor; revision: bigint }>();
    const seen = new Set<string>();
    for (const source of this.options.channels?.(partnerId) ?? []) {
      const id = source.sessionId;
      if (seen.has(id)) { channels.delete(id); continue; }
      seen.add(id);
      const stored = store.findSession(id), session = stored?.descriptor;
      if (id === home.id || !stored || !session?.hidden || source.partnerId !== partnerId || source.targetId !== session.targetId
        || source.generation !== session.binding.generation || session.archived || session.deletedAt !== undefined
        || profiles.isPartnerSessionRetiring(id) || profiles.isPartnerSessionRestarting(id) || store.findPendingSessionLifecycleCleanup(id)
        || isCollaborationWorkerSession(store, id)) continue;
      // Reusing a lane after a restart must not reopen an earlier selection.
      const bindingKey = hash(JSON.stringify([partnerId, String(revision), home.id, home.binding.generation,
        source.connectionKey, source.bindingKey, id, session.targetId, session.binding.generation]));
      channels.set(id, { source: { ...source, bindingKey }, session, revision: stored.revision });
    }
    return channels;
  }

  #selected(selection: ChannelSelection) {
    const { partner, home } = this.#home(selection.partnerId);
    const channel = this.#channels(partner.id, partner.revision, home).get(selection.sessionId);
    if (partner.revision !== selection.partnerRevision || !channel || channel.source.bindingKey !== selection.bindingKey
      || channel.source.targetId !== selection.targetId || BigInt(channel.source.generation) !== selection.generation) {
      throw new Error("The original channel changed.");
    }
    return channel;
  }

  readChannel(selection: ChannelSelection, beforeCursor?: bigint) {
    return readChannelMessages(this.options.store, this.#selected(selection).source, beforeCursor);
  }

  pinChannel(selection: ChannelSelection, operationId: string, connectionId: string, revision: bigint, pinned: boolean) {
    this.#selected(selection);
    this.options.store.runOperation({ id: operationId, connectionId, kind: "partner_channel_pin",
      body: { ...selection, partnerRevision: String(selection.partnerRevision), generation: String(selection.generation),
        revision: String(revision), pinned } }, store => {
      const channel = this.#selected(selection);
      store.updateSession(channel.session.id, { pinned }, revision);
      return { sessionId: channel.session.id, pinned };
    });
  }

  glance(partnerId: string, token = "", offset = 0) {
    const { store, profiles, tasks } = this.options;
    const { partner, home } = this.#home(partnerId);
    const ids = new Set<string>();
    const creators = new Map<string, string>();
    for (const { descriptor } of store.listSessions({ targetId: partner.homeTargetId, includeArchived: true, excludeHidden: true })) ids.add(descriptor.id);
    for (const id of tasks.ownedSessions(partnerId)) { ids.add(id); creators.set(id, partnerId); }
    for (const task of profiles.listDelegations(partnerId)) {
      if (task.childSessionId) { ids.add(task.childSessionId); creators.set(task.childSessionId, task.requesterPartnerId); }
    }
    for (const row of store.listSettings("service", "partner.workbench.background")) {
      const task = row.value as { version?: number; sessionId?: string; partnerId?: string; status?: string } | null;
      if (task?.version !== 1 || typeof task.sessionId !== "string" || typeof task.partnerId !== "string" || task.status === "failed") continue;
      if (task.partnerId === partnerId) ids.add(task.sessionId);
      if (!creators.has(task.sessionId)) creators.set(task.sessionId, task.partnerId);
    }
    const channels = this.#channels(partnerId, partner.revision, home);
    const sessions = [...ids].flatMap(id => {
      const session = store.findSession(id)?.descriptor;
      if (!session || id === home.id || session.deletedAt !== undefined || session.hidden || isCollaborationWorkerSession(store, id)) return [];
      const link = profiles.getSessionLink(id);
      if (link && link.role !== "delegation" && link.role !== "routine") return [];
      if (link?.delegationId) creators.set(id, profiles.getDelegation(link.delegationId).requesterPartnerId);
      return [session];
    });
    for (const { session } of channels.values()) sessions.push(session);
    sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const groups = this.#groupTasks(new Set([partnerId]));
    const rows = sessions.slice(0, 200).map(session => {
      const channel = channels.get(session.id);
      if (channel) {
        const { connectionKey, bindingKey, displayName, title } = channel.source;
        const last = store.listEvents({ sessionId: session.id, activeNativeTimeline: true, order: "desc", limit: 1 })[0];
        return { ...this.#row(session, partnerId), title, readOnly: true, interactionId: undefined, question: undefined,
          channel: { connectionKey, bindingKey, displayName, pinned: session.pinned, sessionRevision: String(channel.revision),
            backendId: session.backendId, projectId: session.projectId, installationId: channel.source.installationId,
            activityAt: last?.emittedAt ?? session.updatedAt } };
      }
      return { ...this.#row(session, tasks.creatorForSession(session.id) ?? creators.get(session.id)), group: groups.get(session.id) };
    });
    return { ...this.#page(rows, [partnerId, String(partner.revision)], token, offset), partnerId, partnerRevision: partner.revision, assistantGroup: undefined };
  }

  #page(rows: PartnerObservedTask[], scope: readonly unknown[], token: string, offset: number) {
    const snapshotToken = hash(JSON.stringify([...scope, rows]));
    if (token && token !== snapshotToken) throw new Error("The task observation page expired. Refresh the list.");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > rows.length || !token && offset !== 0) throw new Error("The task observation offset is invalid.");
    const end = offset + 50;
    return { snapshotToken, rows: rows.slice(offset, end),
      ...(end < rows.length ? { nextOffset: end } : {}), observedAt: (this.options.now ?? Date.now)(),
      workingCount: rows.filter(row => row.phase === "running" || row.phase === "usage-limit").length,
      waitingCount: rows.filter(row => row.phase === "waiting-permission" || row.phase === "waiting-answer").length };
  }

  #row(session: SessionDescriptor, creatorPartnerId: string | undefined): PartnerObservedTask {
    const { store } = this.options;
    const run = store.listRuns({ sessionId: session.id, limit: 1 })[0]?.descriptor;
    const interaction = run && store.listInteractions({ sessionId: session.id, status: "open", limit: 100 })
      .find(item => item.generation === session.binding.generation && item.runId === run.id);
    let phase: GlancePhase = "idle";
    if (interaction) phase = interaction.kind === "permission" ? "waiting-permission" : "waiting-answer";
    else if (run?.state === "failed" || run?.state === "dispatch_unknown") phase = "errored";
    else if (run?.state === "retrying" && /usage|quota|rate.limit/iu.test([run.error?.code, run.error?.message].join(" "))) phase = "usage-limit";
    else if (run && ["running", "queued", "waiting", "retrying"].includes(run.state)) phase = "running";
    const question = interaction?.payload.kind === "question" ? interaction.payload.prompt
      : interaction?.payload.kind === "permission" ? interaction.payload.title : undefined;
    const remote = session.remoteWorkspace;
    let online = true;
    if (remote?.kind === "device_peer") {
      try { online = !!this.options.peers?.captureBinding(remote.controllerDeviceId, remote.targetDeviceId); }
      catch { online = false; }
    }
    return { sessionId: session.id, generation: session.binding.generation, targetId: session.targetId, title: session.title,
      ...(creatorPartnerId === undefined ? {} : { creatorPartnerId }), phase, phaseSince: interaction?.createdAt ?? run?.endedAt ?? run?.startedAt ?? session.updatedAt,
      startedAt: run?.startedAt, interactionId: interaction?.id, question: question && Array.from(question).slice(0, 140).join(""),
      readOnly: !!remote, online, ...(remote?.kind === "device_peer" ? { deviceId: remote.targetDeviceId, deviceName: store.getTarget(session.targetId).descriptor.displayName } : {}) };
  }
}

export function followUpId(partnerId: string): string { return `builtin-follow-up-${hash(partnerId).slice(0, 40)}`; }

/** A service-owned follow-up Session can message only a child it delegated. */
export function canSendFollowUpTaskMessage(
  profiles: Pick<PartnerStore, "getSessionLink" | "getPartner" | "getDelegation">,
  caller: SessionDescriptor,
  targetSessionId: string | undefined
): boolean {
  const link = profiles.getSessionLink(caller.id);
  if (link?.role !== "routine") return true;
  const key = `routine:${followUpId(link.partnerId)}`;
  if (link.routineKey !== key && !link.routineKey?.startsWith(`${key}:`)) return true;
  const owner = profiles.getPartner(link.partnerId);
  if (!targetSessionId || owner.lifecycle !== "active" || owner.initializationState !== "ready" || owner.pauseCleanupPending
    || owner.profileVersion !== link.profileVersion || owner.homeTargetId !== caller.targetId) return false;

  const child = profiles.getSessionLink(targetSessionId);
  if (child?.role !== "delegation" || !child.delegationId) return false;
  const delegation = profiles.getDelegation(child.delegationId);
  return delegation.requesterPartnerId === owner.id && delegation.childSessionId === targetSessionId
    && delegation.targetPartnerId === child.partnerId && delegation.targetProfileVersion === child.profileVersion
    && delegation.status !== "cancelled";
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
