import { timestampMs } from "@bufbuild/protobuf/wkt";
import { PartnerGlancePhase, type PartnerGlanceRow, type GetPartnerGlanceResponse } from "./gen/joko/v1/partner_autonomy_pb.js";
import { PartnerWorkbenchTaskState, type PartnerWorkbenchOwner } from "./gen/joko/v1/partner_workbench_pb.js";
import { partnerAutonomyMessages, type PartnerAutonomyApi } from "./partner-autonomy.js";
import { classifyTaskInbox, taskInboxSections, taskSnoozeDeadline } from "./task-inbox.js";

export const partnerGlanceSections = [...taskInboxSections, "recent"] as const;
export type PartnerGlanceSection = typeof partnerGlanceSections[number];
interface GlanceTask {
  readonly row: PartnerGlanceRow;
  readonly deadline: number;
  readonly unread: boolean;
  readonly canOpen: boolean;
}
type InboxFacts = Parameters<typeof classifyTaskInbox>[0] & {
  readonly targetId: string;
  readonly generation?: bigint;
  readonly unreadDone: boolean;
};

// Only the Partner observation can add a task. A unique current session may
// contribute inbox facts and links, never a replacement title or destination.
export function partnerGlanceTasks<T>(rows: readonly PartnerGlanceRow[], sessions: readonly T[], id: (task: T) => string,
  facts: (task: T) => InboxFacts | undefined, now: number) {
  const grouped: Record<PartnerGlanceSection, GlanceTask[]> = { inbox: [], working: [], snoozed: [], archived: [], recent: [] };
  const byId = new Map<string, T | undefined>(), matched = new Map<PartnerGlanceRow, T>();
  for (const task of sessions) byId.set(id(task), byId.has(id(task)) ? undefined : task);
  for (const row of rows) {
    const task = byId.get(row.sessionId), local = task === undefined ? undefined : facts(task);
    if (!row.sessionId || !row.targetId || row.generation < 1n || !local || task === undefined
      || local.targetId !== row.targetId || local.generation !== row.generation) {
      grouped.recent.push({ row, unread: false, deadline: 0, canOpen: row.online && !!row.sessionId && !!row.targetId
        && row.generation > 0n && !byId.has(row.sessionId) });
      continue;
    }
    matched.set(row, task);
    const awaiting = local.awaiting || row.phase === PartnerGlancePhase.WAITING_PERMISSION
      || row.phase === PartnerGlancePhase.WAITING_ANSWER || row.phase === PartnerGlancePhase.ERRORED;
    const running = row.online && (local.running || row.phase === PartnerGlancePhase.RUNNING || row.phase === PartnerGlancePhase.USAGE_LIMIT);
    const section = classifyTaskInbox({ ...local, awaiting, running }, now) ?? "recent";
    grouped[section].push({ row, deadline: taskSnoozeDeadline(local.snooze), canOpen: row.online,
      unread: section === "inbox" && !awaiting && !running && local.unreadDone });
  }
  grouped.snoozed.sort((a, b) => a.deadline - b.deadline);
  return { grouped, matched };
}

// A stale continuation must invalidate the entire observation. Mixing pages
// would let an old owner's task survive a change of profile or home device.
export async function readPartnerGlance(api: PartnerAutonomyApi, partnerId: string, signal: AbortSignal, includeWorkspace = true) {
  const first = await api.glance(partnerId, signal, undefined, includeWorkspace);
  signal.throwIfAborted();
  const rows = [...first.rows];
  let next = first.nextOffset;
  while (next !== undefined) {
    if (!first.snapshotToken || next !== rows.length || next < 1 || next >= 200) throw new Error("Invalid task observation offset.");
    const page = await api.glance(partnerId, signal, { token: first.snapshotToken, offset: next });
    signal.throwIfAborted();
    if (page.partnerId !== partnerId || page.snapshotToken !== first.snapshotToken || page.partnerRevision?.value !== first.partnerRevision?.value
      || !page.rows.length) throw new Error("The task observation changed.");
    rows.push(...page.rows);
    next = page.nextOffset;
  }
  if (rows.length > 200 || new Set(rows.map(row => row.sessionId)).size !== rows.length) throw new Error("Invalid task observation.");
  return { ...first, rows, nextOffset: undefined };
}

export async function confirmPartnerGlanceTask(api: PartnerAutonomyApi, partnerId: string, row: PartnerGlanceRow, signal: AbortSignal) {
  const page = await readPartnerGlance(api, partnerId, signal, false);
  const tasks = page.rows.filter(task => task.sessionId === row.sessionId);
  const current = tasks[0];
  if (!row.online || !current?.online || tasks.length !== 1 || current.targetId !== row.targetId || current.generation !== row.generation
    || current.deviceId !== row.deviceId || current.creatorPartnerId !== row.creatorPartnerId || current.readOnly !== row.readOnly) {
    throw new Error("The observed task changed. Refresh the Partner activity.");
  }
  return current.sessionId;
}

export type PartnerGlanceOwner = Pick<PartnerWorkbenchOwner, "partnerId" | "profileVersion" | "sessionId" | "sessionGeneration" | "targetId">;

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
    return [{ key: `${item.source.case}:${item.source.value}`, title: item.title, status: time ? `${status} · ${time}` : status }];
  });
  return { projects: view.projectNames, automations };
}
