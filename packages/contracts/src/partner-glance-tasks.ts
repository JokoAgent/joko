import { PartnerGlancePhase, type PartnerGlanceRow } from "./gen/joko/v1/partner_autonomy_pb.js";
import type { PartnerAutonomyApi } from "./partner-autonomy.js";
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

export async function confirmPartnerGlanceTask(api: PartnerAutonomyApi, partnerId: string, row: PartnerGlanceRow, signal: AbortSignal) {
  const page = await api.glance(partnerId, signal);
  signal.throwIfAborted();
  const tasks = page.rows.filter(task => task.sessionId === row.sessionId);
  const current = tasks[0];
  if (!row.online || !current?.online || tasks.length !== 1 || current.targetId !== row.targetId || current.generation !== row.generation
    || current.deviceId !== row.deviceId || current.creatorPartnerId !== row.creatorPartnerId || current.readOnly !== row.readOnly) {
    throw new Error("The observed task changed. Refresh the Partner activity.");
  }
  return current.sessionId;
}
