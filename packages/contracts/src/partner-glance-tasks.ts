import { create } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { PartnerGlancePhase, type PartnerGlanceRow, type GetPartnerGlanceResponse } from "./gen/joko/v1/partner_autonomy_pb.js";
import type { PartnerTaskGroup } from "./gen/joko/v1/partner_pb.js";
import { RoutineDefinitionSchema } from "./gen/joko/v1/partner_routine_pb.js";
import { PartnerWorkbenchTaskState, type PartnerWorkbenchOwner } from "./gen/joko/v1/partner_workbench_pb.js";
import { partnerAutonomyMessages, validPartnerChannel, type PartnerAutonomyApi } from "./partner-autonomy.js";
import { classifyTaskInbox, taskInboxWakeAt, taskSnoozeDeadline } from "./task-inbox.js";
import { matchesTaskCreator, type TaskCreatorFilter, type TaskPluginFilter } from "./task-list-filters.js";

export const partnerGlanceSections = ["inbox", "working", "silent", "channels", "snoozed", "archived", "recent"] as const;
export type PartnerGlanceSection = typeof partnerGlanceSections[number];
export function matchesPartnerChannelFilters(row: PartnerGlanceRow, filters: {
  hideMessagingTasks?: boolean; creators?: TaskCreatorFilter; taskSource?: TaskPluginFilter;
}, creatorScope?: string, pluginScope = creatorScope) {
  if (!row.channel || filters.hideMessagingTasks || !matchesTaskCreator(filters.creators, creatorScope, { partnerId: row.creatorPartnerId })) return false;
  const { installationId } = row.channel, source = filters.taskSource;
  if (source === undefined) return true;
  if (source === "ordinary") return !installationId;
  return !!installationId && (source === "plugins" || source.some(item => item.profileScope === pluginScope && item.installationId === installationId));
}
interface GlanceTask {
  readonly row: PartnerGlanceRow;
  readonly deadline: number;
  readonly unread: boolean;
  readonly canOpen: boolean;
}
type InboxFacts = Parameters<typeof classifyTaskInbox>[0] & {
  readonly targetId: string;
  readonly attention?: { readonly errorExpiresAt?: number };
  readonly generation?: bigint;
  readonly unreadDone: boolean;
  readonly activityAt: number;
};

// Only the Partner observation can add a task. A unique current session may
// contribute inbox facts and links, never a replacement title or destination.
// A null result explicitly excludes a known non-task even from recent history.
export function partnerGlanceTasks<T>(rows: readonly PartnerGlanceRow[], sessions: readonly T[], id: (task: T) => string,
  facts: (task: T) => InboxFacts | null | undefined, now: number) {
  const grouped: Record<PartnerGlanceSection, GlanceTask[]> = { inbox: [], working: [], silent: [], channels: [], snoozed: [], archived: [], recent: [] };
  const active: { row: PartnerGlanceRow; rank: number; activityAt: number }[] = [];
  const byId = new Map<string, T | undefined>(), matched = new Map<PartnerGlanceRow, T>();
  for (const task of sessions) byId.set(id(task), byId.has(id(task)) ? undefined : task);
  let nextWake = Infinity;
  for (const row of rows) {
    if (row.channel) {
      if (byId.has(row.sessionId) || !validPartnerChannel(row, row.creatorPartnerId ?? "")) continue;
      const awaiting = row.phase === PartnerGlancePhase.WAITING_PERMISSION || row.phase === PartnerGlancePhase.WAITING_ANSWER
        || row.phase === PartnerGlancePhase.ERRORED;
      const running = row.phase === PartnerGlancePhase.RUNNING || row.phase === PartnerGlancePhase.USAGE_LIMIT;
      const section = awaiting ? "inbox" : running ? "working" : row.channel.pinned ? "inbox" : "channels";
      grouped[section].push({ row, unread: false, deadline: 0, canOpen: row.online });
      if (row.online && section !== "channels") active.push({ row, rank: awaiting ? 0 : running ? 1 : 3, activityAt: timestampMs(row.channel.activityAt!) });
      continue;
    }
    const task = byId.get(row.sessionId), local = task === undefined ? undefined : facts(task);
    if (local === null) continue;
    if (!row.sessionId || !row.targetId || row.generation < 1n || !local || task === undefined
      || local.targetId !== row.targetId || local.generation !== row.generation) {
      grouped.recent.push({ row, unread: false, deadline: 0, canOpen: row.online && !!row.sessionId && !!row.targetId
        && row.generation > 0n && !byId.has(row.sessionId) });
      continue;
    }
    matched.set(row, task);
    nextWake = Math.min(nextWake, taskInboxWakeAt(local, now));
    const awaiting = local.awaiting || row.phase === PartnerGlancePhase.WAITING_PERMISSION
      || row.phase === PartnerGlancePhase.WAITING_ANSWER || row.phase === PartnerGlancePhase.ERRORED;
    const running = row.online && (local.running || row.phase === PartnerGlancePhase.RUNNING || row.phase === PartnerGlancePhase.USAGE_LIMIT);
    const teammate = !row.group && local.teammate;
    const section = classifyTaskInbox({ ...local, awaiting, running, teammate }, now)
      ?? (local.inboxPolicy === "silent" && !teammate && !local.projectMuted && !(local.pinned && local.inboxCompletion?.handledAt)
        ? "silent" : "recent");
    const unread = section === "inbox" && !awaiting && !running && local.unreadDone;
    grouped[section].push({ row, deadline: taskSnoozeDeadline(local.snooze), canOpen: row.online, unread });
    if (row.online && (section === "inbox" || section === "working")) {
      active.push({ row, rank: awaiting ? 0 : section === "working" ? 1 : unread ? 2 : 3,
        activityAt: Number.isFinite(local.activityAt) ? local.activityAt : 0 });
    }
  }
  grouped.snoozed.sort((a, b) => a.deadline - b.deadline);
  const channelActivity = (a: GlanceTask, b: GlanceTask) => timestampMs(b.row.channel!.activityAt!) - timestampMs(a.row.channel!.activityAt!);
  const channelTasks = [...grouped.inbox, ...grouped.working, ...grouped.channels].filter(task => task.row.channel).sort(channelActivity);
  grouped.channels.sort(channelActivity);
  // A room may combine multiple owners' pages. Rank before truncating the sidebar preview.
  const sidebar = active.sort((a, b) => a.rank - b.rank || b.activityAt - a.activityAt).map(item => item.row);
  return { grouped, channelTasks, matched, sidebar, nextWake: Number.isFinite(nextWake) ? nextWake : undefined };
}

export function partnerGlanceTaskGroups(section: PartnerGlanceSection, tasks: readonly GlanceTask[]) {
  if (section !== "channels") return [{ key: section, title: "", tasks }];
  const connections = new Map<string, { key: string; title: string; tasks: GlanceTask[] }>();
  for (const task of tasks) {
    const channel = task.row.channel!;
    const group = connections.get(channel.connectionKey) ?? { key: channel.connectionKey, title: channel.displayName, tasks: [] };
    group.tasks.push(task);
    connections.set(channel.connectionKey, group);
  }
  return [...connections.values()];
}

// A stale continuation must invalidate the entire observation. Mixing pages
// would let an old owner's task survive a change of profile or home device.
export async function readPartnerGlance(api: PartnerAutonomyApi, partnerId: string, signal: AbortSignal, includeWorkspace = true,
  assistantGroup?: PartnerTaskGroup) {
  if (assistantGroup && (partnerId || includeWorkspace || !assistantGroup.assistant || assistantGroup.partnerId)) {
    throw new Error("Invalid group assistant task source.");
  }
  const readPage = async (page?: { token: string; offset: number }) => {
    const result = assistantGroup ? await api.glance("", signal, page, false, assistantGroup)
      : page ? await api.glance(partnerId, signal, page) : await api.glance(partnerId, signal, undefined, includeWorkspace);
    if (result.rows.some(row => row.channel && (!validPartnerChannel(row, partnerId) || result.partnerId !== partnerId || !result.partnerRevision?.value))
      || !samePartnerTaskGroup(assistantGroup, result.assistantGroup) || assistantGroup && (result.partnerId || result.partnerRevision
      || result.workspace || result.rows.some(row => row.creatorPartnerId !== undefined || !samePartnerTaskGroup(row.group, assistantGroup)))) {
      throw new Error("The group assistant task source changed.");
    }
    return result;
  };
  const first = await readPage();
  signal.throwIfAborted();
  const rows = [...first.rows];
  let next = first.nextOffset;
  while (next !== undefined) {
    if (!first.snapshotToken || next !== rows.length || next < 1 || next >= 200) throw new Error("Invalid task observation offset.");
    const page = await readPage({ token: first.snapshotToken, offset: next });
    signal.throwIfAborted();
    if (page.partnerId !== partnerId || page.snapshotToken !== first.snapshotToken || page.partnerRevision?.value !== first.partnerRevision?.value
      || !page.rows.length) throw new Error("The task observation changed.");
    rows.push(...page.rows);
    next = page.nextOffset;
  }
  if (rows.length > 200 || new Set(rows.map(row => row.sessionId)).size !== rows.length) throw new Error("Invalid task observation.");
  return { ...first, rows, nextOffset: undefined };
}

export async function confirmPartnerGlanceTask(api: PartnerAutonomyApi, partnerId: string, row: PartnerGlanceRow, signal: AbortSignal,
  expectedPartnerRevision?: bigint) {
  if (row.channel) throw new Error("Open this channel in Partner activity.");
  const group = row.group?.assistant ? row.group : undefined;
  const page = await readPartnerGlance(api, partnerId, signal, false, group);
  const tasks = page.rows.filter(task => task.sessionId === row.sessionId);
  const current = tasks[0];
  if (expectedPartnerRevision !== undefined && (page.partnerId !== partnerId
      || (page.assistantGroup?.accessRevision ?? page.partnerRevision?.value) !== expectedPartnerRevision)
    || tasks.length !== 1 || !current || !samePartnerGlanceTask(row, current)) {
    throw new Error("The observed task changed. Refresh the Partner activity.");
  }
  return current.sessionId;
}

export function samePartnerGlanceTask(left: PartnerGlanceRow, right: PartnerGlanceRow): boolean {
  return left.online && right.online && left.sessionId === right.sessionId && left.targetId === right.targetId
    && left.generation === right.generation && left.deviceId === right.deviceId
    && left.channel?.connectionKey === right.channel?.connectionKey && left.channel?.bindingKey === right.channel?.bindingKey
    && samePartnerTaskGroup(left.group, right.group)
    && left.creatorPartnerId === right.creatorPartnerId && left.readOnly === right.readOnly;
}

export function samePartnerTaskGroup(left: PartnerTaskGroup | undefined, right: PartnerTaskGroup | undefined): boolean {
  if (!left || !right) return left === right;
  return left.roomId === right.roomId && left.hostServerId === right.hostServerId && left.joinId === right.joinId
    && left.assistant === right.assistant && left.partnerId === right.partnerId && left.actorId === right.actorId && left.accessRevision === right.accessRevision;
}

export function partnerTaskGroups(groups: readonly PartnerTaskGroup[] | undefined) {
  const rooms = new Map<string, { key: string; name: string; members: PartnerTaskGroup[] }>();
  const ambiguous = new Set<string>();
  for (const group of groups ?? []) {
    if (!group.hostServerId || !group.roomId || (group.assistant ? !!group.partnerId : !group.partnerId)
      || !group.actorId || !group.name.trim() || group.accessRevision < 1n) continue;
    const key = JSON.stringify([group.hostServerId, group.roomId, group.joinId]);
    const room = rooms.get(key);
    if (!room) rooms.set(key, { key, name: group.name, members: [group] });
    else if (room.name !== group.name || room.members.some(member => member.partnerId === group.partnerId || member.actorId === group.actorId)) {
      ambiguous.add(key);
    } else room.members.push(group);
  }
  return [...rooms.values()].filter(room => !ambiguous.has(room.key));
}

export interface PartnerTaskMember {
  readonly partnerId: string;
  readonly revision: bigint;
  readonly group?: PartnerTaskGroup;
}

/** Re-read each owning profile. A room can include several Partners on this
 * source, and each Partner can also have independent private tasks. */
export async function readPartnerTaskRows<T extends PartnerTaskMember>(members: readonly T[], signal: AbortSignal,
  read: (member: T) => Promise<readonly PartnerGlanceRow[]>) {
  const rows = new Map<string, PartnerGlanceRow>();
  for (const member of members) {
    signal.throwIfAborted();
    const observed = await read(member);
    signal.throwIfAborted();
    for (const row of observed) {
      if (!row.online || row.creatorPartnerId !== (member.group?.assistant ? undefined : member.partnerId)
        || !samePartnerTaskGroup(row.group, member.group)) continue;
      if (rows.has(row.sessionId)) throw new Error("Ambiguous Partner task owner.");
      rows.set(row.sessionId, row);
    }
  }
  return [...rows.values()];
}

export type PartnerGlanceOwner = Pick<PartnerWorkbenchOwner, "partnerId" | "profileVersion" | "sessionId" | "sessionGeneration" | "targetId">;

export interface PartnerGlanceRoutine {
  readonly id: string;
  readonly revision: bigint;
  readonly enabled: boolean;
}

export function partnerGlanceWorkspace(page: GetPartnerGlanceResponse | undefined, expected: PartnerGlanceOwner | undefined, locale?: string) {
  const view = page?.workspace, owner = view?.owner;
  if (!page || !expected || !view || !owner || page.workspaceUnavailable || expected.partnerId !== page.partnerId
    || owner.partnerId !== expected.partnerId || owner.profileVersion !== expected.profileVersion
    || owner.sessionId !== expected.sessionId || owner.sessionGeneration !== expected.sessionGeneration || owner.targetId !== expected.targetId
    || !owner.sessionId || !owner.targetId || owner.sessionGeneration < 1n || owner.profileVersion < 1n) return;
  const m = partnerAutonomyMessages(locale);
  const automations = view.automations.flatMap(item => {
    if (!item.source.case || !item.source.value || !item.title) return [];
    const status = item.state === PartnerWorkbenchTaskState.RUNNING ? m.running
      : item.state === PartnerWorkbenchTaskState.QUEUED ? m.queued : item.enabled ? m.enabled : m.disabled;
    const next = item.enabled && item.nextRunAt ? new Date(timestampMs(item.nextRunAt)) : undefined;
    const time = next && Number.isFinite(next.getTime()) ? next.toLocaleString(locale === "zh-CN" ? "zh-CN" : "en") : undefined;
    const revision = item.writableRoutineRevision?.value;
    const routine = item.source.case === "routineId" && revision && revision > 0n
      ? { id: item.source.value, revision, enabled: item.enabled } : undefined;
    return [{ key: `${item.source.case}:${item.source.value}`, title: item.title, status: time ? `${status} · ${time}` : status, routine }];
  });
  return { projects: view.projectNames, automations, channels: view.channels };
}

export async function setPartnerGlanceRoutineEnabled(api: PartnerAutonomyApi, owner: PartnerGlanceOwner, partnerRevision: bigint,
  observed: PartnerGlanceRoutine, enabled: boolean, signal: AbortSignal): Promise<void> {
  const writer = api.routines?.(owner.partnerId);
  if (!writer || writer.ownerKey !== api.ownerKey) throw new Error("The Partner routine owner changed.");
  const [page, catalog] = await Promise.all([api.glance(owner.partnerId, signal, undefined, true), writer.list(signal)]);
  signal.throwIfAborted();
  const entries = partnerGlanceWorkspace(page, owner)?.automations.filter(item => item.routine?.id === observed.id);
  const current = entries?.length === 1 ? entries[0]?.routine : undefined;
  const selected = catalog.routines.find(routine => routine.id === observed.id);
  if (page.partnerRevision?.value !== partnerRevision || catalog.partnerId !== owner.partnerId
    || catalog.partnerRevision?.value !== partnerRevision || !catalog.writable
    || !current || current.revision !== observed.revision || current.enabled !== observed.enabled
    || !selected?.definition || selected.partnerId !== owner.partnerId || selected.revision?.value !== observed.revision
    || selected.definition.enabled !== observed.enabled) {
    throw new Error("The observed routine changed.");
  }
  if (enabled === observed.enabled) return;
  const saved = await writer.save(partnerRevision, create(RoutineDefinitionSchema, { ...selected.definition, enabled }), { routine: selected }, signal);
  signal.throwIfAborted();
  if (saved.id !== observed.id || saved.partnerId !== owner.partnerId || !saved.revision || saved.revision.value <= observed.revision
    || saved.definition?.enabled !== enabled) {
    throw new Error("The routine update could not be confirmed.");
  }
}
