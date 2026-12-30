import { inboxAutoRunHoldUntil, taskScheduleAttention } from "./task-inbox-auto-run.js";
import { isPartnerRoutineSchedule } from "./partner-routine-schedule.js";
import { taskInboxRetention } from "./task-inbox-completion.js";
import { classifyTaskInbox, taskSnoozeDeadline } from "@joko/contracts";
import { isInternalContinuation, redactSecrets } from "@joko/core";
import { TaskShareStore, type OperationalStore, type StoredSession } from "@joko/store";
import { z } from "zod";
import { incomingPairedWorker } from "./paired-worker-execution.js";
import { isCollaborationWorkerSession } from "./paired-worker-binding.js";
import { sessionHandoffChildren } from "./session-handoff-links.js";
import { taskInboxActivity } from "./session-task-activity.js";

const id = z.string().trim().min(1).max(256).regex(/^[^\0]+$/u);
const inputSchema = z.strictObject({
  device: id.optional().describe("local (default), all, or the exact deviceId from list_history_devices."),
  scope: z.enum(["mine", "all"]).optional().describe("Default all visible tasks. Use mine for my teammate's tasks or my own dispatched tasks."),
  teammate_id: id.optional().describe("Filter by teammate ID. Cannot be combined with scope=all."),
  origin_session_id: z.string().trim().min(1).max(512).regex(/^[^\0]+$/u).optional().describe("Exact dispatching task ID, qualified with deviceId:: for a cross-computer origin."),
  view: z.enum(["inbox", "working", "needs_attention", "snoozed", "archived", "all"]).optional().describe("Default all unarchived tasks."),
  phase: z.enum(["provisioning", "running", "waiting-permission", "waiting-answer", "waiting_interaction",
    "errored", "finished", "idle", "needs_attention"]).optional(),
  idle_at_least_minutes: z.int().min(1).max(525600).optional(),
  active_within_minutes: z.int().min(1).max(43200).optional(),
  query: z.string().max(200).optional().describe("Match the title, project, preview or current action."),
  cursor: z.string().min(1).max(128).optional(),
  limit: z.int().min(1).max(100).optional().describe("Up to 100 tasks per device, default 30. Each page is limited to 16 KiB.")
});
export const taskListSchema = z.toJSONSchema(inputSchema, { target: "draft-7" });
export const taskListInput = inputSchema.refine(args => args.scope !== "all" || !args.teammate_id)
  .refine(args => args.cursor === undefined || taskListOffset(args.cursor) !== undefined);
type TaskListInput = z.infer<typeof taskListInput>;

export interface TaskHistoryOwner {
  readonly partnerId: string;
  readonly parentSessionId?: string;
  readonly role: string;
}
interface DirectoryProfile {
  readonly id: string;
  readonly displayName: string;
  readonly lifecycle: "active" | "paused" | "archived" | "deleted";
}

export interface TaskHistoryContext {
  readonly hostedSource?: (backendId: string) => { adapterKind: string; kind: "device" | "share"; deviceId: string } | undefined;
  readonly profiles?: () => readonly DirectoryProfile[];
  readonly relationships?: (partnerId: string) => readonly (TaskHistoryOwner & { readonly sessionId: string })[];
  readonly partnerLink?: (sessionId: string) => TaskHistoryOwner | undefined;
  readonly serverId?: string;
}

export function visibleTeammates(context: TaskHistoryContext, remote: boolean) {
  return new Map((context.profiles?.() ?? [])
    .filter(profile => profile.lifecycle !== "deleted" && (!remote || profile.lifecycle !== "archived"))
    .map(profile => [profile.id, profile] as const));
}

export function historyVisibility(store: OperationalStore, context: TaskHistoryContext, remote: boolean, ownerId?: string) {
  const profiles = remote ? visibleTeammates(context, true) : undefined;
  return (sessionId: string) => {
    const link = context.partnerLink?.(sessionId);
    if (ownerId && link?.partnerId !== ownerId) return false;
    if (!remote) return true;
    if (link) return profiles!.has(link.partnerId);
    return store.sessionCreationServiceKind(sessionId) !== "partner";
  };
}

export function sharedTasks(store: OperationalStore): ReadonlySet<string> {
  return new Set(new TaskShareStore(store).list().filter(share => share.status === "active"
    && store.findSession(share.sessionId)?.descriptor.createdAt === share.sessionCreatedAt).map(share => share.sessionId));
}

export function historySource(store: OperationalStore, sessionId: string, link: TaskHistoryOwner | undefined): string {
  const createdBy = store.sessionCreationServiceKind(sessionId);
  // A later IM takeover never changes the task's creation source.
  if (createdBy === "messaging") {
    const lane = store.findMessagingConversationBySessionId(sessionId);
    return lane && store.findMessagingConnection(lane.connectionId)?.channel || "messaging";
  }
  return link || createdBy === "partner" ? "bot" : createdBy ?? "task";
}

export function taskListOffset(cursor: unknown): number | undefined {
  if (cursor === undefined) return 0;
  if (typeof cursor !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(cursor)) return undefined;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) return undefined;
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return z.strictObject({ o: z.int().min(0).max(100000) }).safeParse(value).data?.o;
  } catch { return undefined; }
}

export function matchesTaskQuery(haystack: string, query: string): boolean {
  const lower = haystack.toLowerCase();
  return query.toLowerCase().split(/[\s,，、;；:：/\\|()（）[\]【】_-]+/u).every(term => {
    if (lower.includes(term)) return true;
    const parts = term.match(/[\p{Script=Han}]+|[^\p{Script=Han}]+/gu) ?? [];
    return parts.every(part => {
      if (lower.includes(part)) return true;
      if (part.length < 3 || !/^\p{Script=Han}/u.test(part)) return false;
      const pairs = Array.from({ length: part.length - 1 }, (_, i) => lower.includes(part.slice(i, i + 2)));
      if (pairs.every((hit, i) => hit || (i % 2 !== 0 && i < pairs.length - 1))) return true;
      let start = 0;
      for (const char of part) {
        const index = lower.indexOf(char, start);
        if (index < 0) return false;
        start = index + char.length;
      }
      return pairs.filter(Boolean).length * 2 >= pairs.length;
    });
  });
}

function short(value: string, length = 256): string {
  return redactSecrets(value).replace(/\s+/gu, " ").trim().slice(0, length);
}

export function taskUrl(id: string, serverId: unknown): string | undefined {
  if (typeof serverId !== "string" || !serverId || serverId.length > 256 || /[\u0000-\u001f]/u.test(serverId)) return undefined;
  return "joko://task/" + encodeURIComponent(id) + "?server=" + encodeURIComponent(serverId);
}

type Item = Record<string, unknown>;

// Reapply the same budget after the peer ID, device name and links have been attached.
export function boundTaskPage(page: Item, offset: number): Item {
  const tasks = page["tasks"] as Item[];
  const recent = page["recentInView"] as Item[] | undefined;
  const fits = () => Buffer.byteLength(JSON.stringify(page)) <= 16_384;
  if (fits()) return page;
  for (const field of ["preview", "action", "sessionUrl"]) {
    for (const row of recent ?? tasks) delete row[field];
    if (fits()) return page;
  }
  while (recent?.length && !fits()) recent.pop();
  while (tasks.length > 1 && !fits()) {
    tasks.pop();
    page["hasMore"] = true;
    page["nextCursor"] = encodeOffset(offset + tasks.length);
  }
  return fits() ? page : { ok: false, errorCode: "TASK_PAGE_TOO_LARGE" };
}

function encodeOffset(o: number): string {
  return Buffer.from(JSON.stringify({ o })).toString("base64url");
}

export function qualifyTaskPage(page: Readonly<Item>, deviceId: string): Item {
  const { taskServerId, ...rest } = page;
  const qualify = (rows: Item[]) => rows.map(row => {
    const { sessionUrl: _url, isCurrent: _current, id, ...fields } = row;
    if (typeof id !== "string" || !id || id.includes("::")) throw new Error("Invalid remote task identity.");
    const url = taskUrl(id, taskServerId);
    return { ...fields, id: deviceId + "::" + id, ...(url ? { sessionUrl: url } : {}) };
  });
  return { ...rest, tasks: qualify(page["tasks"] as Item[]),
    ...(Array.isArray(page["recentInView"]) ? { recentInView: qualify(page["recentInView"]) } : {}) };
}

export function activeTurn(store: OperationalStore, sessionId: string): ReturnType<OperationalStore["listRuns"]>[number] | undefined {
  return store.listRuns({
    sessionId,
    states: ["running", "waiting", "retrying", "dispatch_unknown"],
    limit: 1
  })[0];
}

export function dispatchedBy(store: OperationalStore, context: TaskHistoryContext, origin: string) {
  const children = new Set(sessionHandoffChildren(store, origin).map(link => link.sessionId));
  return (sessionId: string) => {
    if (children.has(sessionId) || context.partnerLink?.(sessionId)?.parentSessionId === origin) return true;
    const incoming = incomingPairedWorker(store, sessionId);
    if (incoming) return incoming.controllerDeviceId + "::" + incoming.open.leadSessionId === origin;
    const worker = store.findCollaborationWorkerBySession(sessionId);
    if (!worker) return false;
    const parent = worker.parentWorkerId ? store.findCollaborationWorker(worker.parentWorkerId)?.sessionId
      : store.findCollaborationGoal(worker.goalId)?.leadSessionId;
    return parent === origin;
  };
}

type TaskListOrder = { id: string; rank: number; at: number; deadline: number };
const errorAttentionLifetime = 4 * 60 * 60 * 1000;

export function compareTaskList(view: TaskListInput["view"]) {
  return (a: TaskListOrder, b: TaskListOrder) => view === "snoozed"
    ? a.deadline - b.deadline || a.id.localeCompare(b.id)
    : a.rank - b.rank || b.at - a.at || b.id.localeCompare(a.id);
}

/** Callers perform their own visibility checks before projecting a task. */
export function createTaskListReader(store: OperationalStore, now: number) {
  const visible = store.listSchedules().filter(schedule => !isPartnerRoutineSchedule(schedule));
  const bindings = new Map(visible.map(schedule => [schedule.id, schedule.sessionId]));
  const notices = taskScheduleAttention(store.scheduleRunsForInbox([...bindings.keys()], now), bindings);
  const schedules = visible.filter(schedule => schedule.enabled);
  const followed = new Set(schedules.map(schedule => schedule.sessionId));
  const scheduleIds = new Set(schedules.map(schedule => schedule.id));
  return (stored: StoredSession, canonical: boolean, teammateFilter = false) => {
    const task = stored.descriptor, sessionId = task.id;
    const run = task.archived ? undefined : (activeTurn(store, sessionId) ?? store.findLatestTaskActivityRun(sessionId))?.descriptor;
    const open = task.archived ? [] : store.listInteractions({ sessionId, status: "open" })
      .filter(row => row.generation === task.binding.generation);
    const waiting = run?.state === "waiting" || open.length > 0;
    const waitingKind = waiting ? open.some(entry => entry.kind === "permission") ? "permission" : "answer" : undefined;
    const running = run?.state === "running" || run?.state === "retrying" || run?.state === "queued";
    const notice = notices.get(sessionId);
    const error = !task.archived && task.attention?.unread && task.attention.kind === "error" ? task.attention : undefined;
    const occurred = error && store.sessionAttentionSubjectTime(sessionId, error.subjectCursor, error.subjectGeneration);
    const errored = !task.archived && (notice === "error" || !!error && (occurred === undefined || now - occurred < errorAttentionLifetime));
    const unread = !task.archived && (task.attention?.unread === true && task.attention.kind === "done"
      || notice === "done");
    const attention = waiting || errored || unread;
    const following = !task.archived && (followed.has(sessionId) || !!task.automationOrigin && scheduleIds.has(task.automationOrigin.scheduleId));
    const completion = taskInboxRetention(store, task);
    const activity = taskInboxActivity(store, stored);
    const section = canonical && !task.archived ? attention ? "inbox" : running ? "working" : null
      : classifyTaskInbox({ ...task, ...activity, teammate: !teammateFilter && activity.teammate,
        inboxAutoRunHoldUntil: inboxAutoRunHoldUntil(store, task, now), inboxCompletion: completion,
        awaiting: waiting || errored, running, unread, subscribed: following }, now) ?? null;
    // A live task can be snoozed. A handled checkout can still be open.
    const working = running || section === "working";
    const matches = (view: NonNullable<TaskListInput["view"]>) => {
      switch (view) {
        case "all": return section !== "archived";
        case "working": return working;
        case "needs_attention": return attention;
        default: return section === view;
      }
    };
    const at = Math.max(task.createdAt, task.updatedAt, run?.createdAt ?? 0, run?.startedAt ?? 0, run?.endedAt ?? 0,
      section === "archived" ? completion.handledAt ?? 0 : 0, ...open.map(row => row.createdAt));
    const rank = section === "archived" ? 4 : waiting || errored ? 0 : running ? 2 : unread ? 1 : 3;
    const deadline = taskSnoozeDeadline(task.snooze);
    return { run, waiting, waitingKind, running, errored, unread, attention, following, section, working, matches,
      order: { id: sessionId, rank, at, deadline } };
  };
}

export function listHistoryTasks(
  store: OperationalStore, context: TaskHistoryContext, args: TaskListInput, now: number, callerId?: string
): Item {
  const view = args.view ?? "all";
  const limit = args.limit ?? 30;
  const offset = taskListOffset(args.cursor)!;
  const callerLink = callerId ? context.partnerLink?.(callerId) : undefined;
  const teammate = args.teammate_id ?? (args.scope === "mine" ? callerLink?.partnerId : undefined);
  const origin = args.origin_session_id ?? (args.scope === "mine" && !teammate ? callerId : undefined);
  const visible = historyVisibility(store, context, !callerId, callerLink?.partnerId);
  // A qualified dispatch belongs to the controller, even if a local task
  // happens to have the same ID. Only inspect origins owned by this node.
  const localOrigin = origin && !origin.includes("::") ? origin : undefined;
  const source = !callerId && localOrigin ? store.findSession(localOrigin)?.descriptor : undefined;
  const hiddenOrigin = localOrigin && (!visible(localOrigin) || source && (source.hidden || source.archived
    || source.deletedAt !== undefined || isCollaborationWorkerSession(store, localOrigin)));
  const dispatched = origin && !hiddenOrigin ? dispatchedBy(store, context, origin) : undefined;
  const read = createTaskListReader(store, now);
  const shared = sharedTasks(store);
  const counts = { inbox: 0, working: 0, needsAttention: 0, snoozed: 0, archived: 0 };
  const entries = [];
  for (const stored of store.listSessions({ includeArchived: true, excludeHidden: true })) {
    const task = stored.descriptor;
    const sessionId = task.id;
    const link = context.partnerLink?.(sessionId);
    if (hiddenOrigin || !visible(sessionId) || teammate && link?.partnerId !== teammate) continue;
    if (teammate && (link?.role === "canonical" || link?.role === "history")) continue;
    const incoming = incomingPairedWorker(store, sessionId);
    if (incoming && (incoming.state === "ready" || incoming.state === "opening")) continue;
    if (dispatched && !dispatched(sessionId)) continue;
    const status = read(stored, link?.role === "canonical", !!teammate);
    const { run, waiting, waitingKind, running, errored, unread, attention, following, section, order } = status;
    if (section && section !== "working") counts[section]++;
    if (status.working) counts.working++;
    if (attention) counts.needsAttention++;
    if (!status.matches(view)) continue;
    const phase = waiting ? "waiting_interaction" : running ? run?.state === "queued" ? "provisioning" : "running"
      : errored ? "error" : run?.state === "completed" ? "completed" : "idle";
    if (args.phase && !(args.phase === "needs_attention" ? attention : args.phase === "waiting-permission" ? waitingKind === "permission"
      : args.phase === "waiting-answer" ? waitingKind === "answer" : args.phase === "finished" ? phase === "completed"
      : args.phase === "errored" ? errored : args.phase === phase)) continue;

    const event = store.listEvents({ sessionId, messageCompleteOnly: true, order: "desc", limit: 1 })[0];
    const message = event?.payload.type === "message_complete" && !event.payload.partnerPrivateOrigin
      && !isInternalContinuation(event.payload) ? event : undefined;
    const at = Math.max(order.at, message?.emittedAt ?? 0);
    const idleMinutes = Math.max(0, Math.floor((now - at) / 60000));
    if (args.idle_at_least_minutes && idleMinutes < args.idle_at_least_minutes
      || args.active_within_minutes && at < now - args.active_within_minutes * 60000) continue;

    // Exclude shared content before matching, counting hits or suggesting recent tasks.
    const privateContent = shared.has(sessionId);
    const preview = !privateContent && message?.payload.type === "message_complete" && (message.payload.role === "assistant" || message.payload.role === "user")
      ? short(message.payload.blocks.filter(block => block.kind === "text").map(block => block.text).join(" "), 320) : "";
    const latest = !privateContent && running && run ? store.listEvents({ sessionId, runId: run.id, order: "desc", limit: 1 })[0]?.payload : undefined;
    const action = latest?.type === "tool_start" ? short(latest.name, 96) : undefined;
    const project = task.projectId ? short(store.findTarget(task.projectId)?.descriptor.displayName ?? "", 128) : "";
    const title = short(task.title);
    const queuedCount = !task.archived && store.countQueueItems({ sessionId, states: ["accepted", "dispatching", "backend_accepted", "dispatch_unknown"] });
    const { deadline } = order;
    const sessionUrl = callerId && taskUrl(sessionId, context.serverId);
    const item = {
      id: sessionId, title, kind: link?.role === "canonical" ? "companion" : "task", section, phase, attention, idleMinutes,
      lastActivityAt: new Date(at).toISOString(),
      ...(sessionUrl ? { sessionUrl } : {}), ...(project ? { project } : {}), ...(waiting ? { waiting, waitingKind } : {}),
      ...(errored ? { errored } : {}), ...(unread ? { unread } : {}), ...(following ? { following } : {}),
      ...(task.pinned ? { pinned: true } : {}), ...(task.archived ? { archived: true } : {}),
      ...(section === "snoozed" && Number.isFinite(deadline) ? { snoozedUntil: new Date(deadline).toISOString() } : {}),
      ...(link ? { ownerBotId: link.partnerId } : {}), ...(queuedCount ? { queuedCount } : {}),
      ...(callerId === sessionId ? { isCurrent: true } : {}), ...(action ? { action } : {}), ...(preview ? { preview } : {})
    };
    entries.push({ item, ...order, at, text: [title, project, preview, action].join(" ") });
  }

  entries.sort(compareTaskList("all"));
  const query = args.query?.trim();
  const matches = query ? entries.filter(entry => matchesTaskQuery(entry.text, query)) : entries;
  const recent = query && !matches.length && entries.length && !offset ? entries.slice(0, Math.min(5, limit)) : undefined;
  if (view === "snoozed") matches.sort(compareTaskList(view));
  const tasks = matches.slice(offset, offset + limit).map(entry => entry.item);
  const hasMore = offset + tasks.length < matches.length;
  return boundTaskPage({ ok: true, tasks, view, counts, totalMatching: matches.length, hasMore,
    nextCursor: hasMore ? encodeOffset(offset + tasks.length) : null,
    ...(!callerId && context.serverId ? { taskServerId: context.serverId } : {}),
    ...(recent ? { queryMatched: false, recentInView: recent.map(entry => entry.item) } : {}) }, offset);
}
