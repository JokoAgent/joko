import { isInternalContinuation, redactSecrets, type SessionDescriptor } from "@joko/core";
import { TaskShareStore, type OperationalStore } from "@joko/store";
import { isActiveIncomingPairedWorker } from "./paired-worker-execution.js";
import { readSessionCodeHostReferences } from "./session-code-host-context.js";
import type { SessionRuntimeControlSnapshot, SessionRuntimeProfile } from "./session-runtime-control.js";
import { lastAppliedRoute } from "./session-route-change.js";
import { activeTurn, dispatchedBy, historyVisibility, taskUrl, type TaskHistoryContext } from "./task-history-list.js";
import { helperQueueStates as queueStates, queueBlockPayload, queueHeadBlock } from "./task-control-runtime.js";

type Row = Record<string, unknown>;
const byteLength = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
const age = (now: number, at: number) => Math.max(0, Math.floor((now - at) / 60000));

function clip(text: string, maximum: number): string {
  const chars = Array.from(redactSecrets(text).replace(/\s+/gu, " ").trim());
  return chars.length <= maximum ? chars.join("") : chars.slice(0, maximum - 1).join("") + "…";
}

function sharedTasks(store: OperationalStore): ReadonlySet<string> {
  return new Set(new TaskShareStore(store).list().filter(share => share.status === "active"
    && store.findSession(share.sessionId)?.descriptor.createdAt === share.sessionCreatedAt).map(share => share.sessionId));
}

function lastExchange(store: OperationalStore, sessionId: string) {
  let user: string | null = null, assistant: string | null = null;
  let latest: { role: string; text: string } | undefined;
  let at = 0;
  let beforeCursor: bigint | undefined;
  for (;;) {
    const page = store.listEvents({ sessionId, messageCompleteOnly: true, order: "desc", beforeCursor, limit: 32 });
    for (const { payload, emittedAt } of page) {
      if (payload.type !== "message_complete" || isInternalContinuation(payload) || payload.partnerPrivateOrigin
        || payload.role !== "user" && payload.role !== "assistant") continue;
      const text = clip(payload.blocks.filter(block => block.kind === "text").map(block => block.text).join(" "), 300);
      if (!text) continue;
      if (!latest) { latest = { role: payload.role, text }; at = emittedAt; }
      if (payload.role === "user") user ??= text;
      else assistant ??= text;
      if (user && assistant) break;
    }
    if (user && assistant || page.length < 32) break;
    beforeCursor = page.at(-1)!.globalCursor;
  }
  return { user, assistant, latest, at };
}

function toolState(store: OperationalStore, sessionId: string, runId: string) {
  const closed = new Set<string>();
  let beforeCursor: bigint | undefined;
  for (;;) {
    const page = store.listEvents({ sessionId, runId, beforeCursor, order: "desc", limit: 100 });
    for (const event of page) {
      const payload = event.payload;
      if (payload.type === "tool_result") closed.add(payload.callId);
      if ((payload.type === "tool_start" || payload.type === "tool_update") && !closed.has(payload.callId)) {
        return { name: clip(payload.name, 96), at: event.emittedAt };
      }
    }
    if (page.length < 100) return undefined;
    beforeCursor = page.at(-1)!.globalCursor;
  }
}

function taskFacts(store: OperationalStore, session: SessionDescriptor, shared: boolean) {
  const sessionId = session.id;
  const run = (activeTurn(store, sessionId) ?? store.listRuns({ sessionId, limit: 1 })[0])?.descriptor;
  const open = session.archived ? [] : store.listInteractions({ sessionId, status: "open" })
    .filter(interaction => interaction.generation === session.binding.generation);
  const permission = open.find(interaction => interaction.kind === "permission");
  const prompt = permission ?? open[0];
  const head = store.listQueueItems({ sessionId, states: queueStates, limit: 1 })[0];
  const quota = head?.error?.code === "PROVIDER_GROUP_UNAVAILABLE" && head.error.retryAt !== undefined;
  const phase = permission ? "waiting-permission" : prompt || run?.state === "waiting" ? "waiting-answer"
    : run?.state === "running" || run?.state === "retrying" ? "running"
    : quota || run?.state === "failed" && ["USAGE_LIMIT", "QUOTA_EXCEEDED"].includes(run.error?.code ?? "") ? "usage-limit"
    : run?.state === "failed" || run?.state === "dispatch_unknown" ? "errored"
    : run?.state === "queued" ? "provisioning"
    : run?.state === "completed" || run?.state === "aborted" ? "finished" : "idle";
  const exchange = shared ? undefined : lastExchange(store, sessionId);
  const tool = !shared && run && phase === "running" ? toolState(store, sessionId, run.id) : undefined;
  const since = prompt?.createdAt ?? run?.endedAt ?? run?.startedAt ?? run?.createdAt ?? session.updatedAt;
  const at = Math.max(since, session.createdAt, session.updatedAt, exchange?.at ?? 0, tool?.at ?? 0,
    head?.createdAt ?? 0, run ? store.listEvents({ sessionId, runId: run.id, order: "desc", limit: 1 })[0]?.emittedAt ?? 0 : 0);
  const pr = readSessionCodeHostReferences(store, sessionId).find(item => item.projection);
  const prStatus = pr?.projection ? clip(pr.reference.webUrl + " (" + pr.projection.state + ")", 160) : null;
  return { phase, exchange, at, since, prStatus, tool, prompt, error: run?.error ?? head?.error, head };
}

function routeSource(store: OperationalStore, context: TaskHistoryContext, backendId: string) {
  const hosted = context.hostedSource?.(backendId);
  let kind = hosted?.adapterKind;
  if (!kind) {
    try {
      const backend = store.getBackend(backendId).descriptor;
      if (backend.adapterKind === "hosted" || backend.capabilities.get("model.remote_execution")?.supported) return;
      kind = backend.adapterKind;
    } catch { return; }
  }
  const harness = kind === "pi-stdio" ? "pi" : kind === "claude-agent-sdk-stdio" ? "claude-code"
    : kind === "plugin-acp" ? "acp" : kind === "codex" ? "codex" : backendId;
  return { harness, provider_device_id: hosted?.deviceId ?? "local", source_kind: hosted?.kind ?? "local" };
}

export function digestRoute(profile: SessionRuntimeProfile): Row {
  return { harness: profile.backendId, model: profile.modelId, provider_id: profile.providerId,
    effort: profile.effort ?? null, fast: profile.fastMode };
}

export function readTaskDigest(store: OperationalStore, context: TaskHistoryContext, session: SessionDescriptor,
  runtime: SessionRuntimeControlSnapshot | undefined, now: number): Row {
  const sessionId = session.id;
  const shared = sharedTasks(store).has(sessionId);
  const facts = taskFacts(store, session, shared);
  const payload = facts.prompt?.payload;
  const question = payload?.kind === "question" ? payload.prompt : payload?.kind === "permission" ? payload.title : undefined;
  const link = context.partnerLink?.(sessionId);
  const route = runtime?.effective ?? (session.providerId && session.modelId ? { backendId: session.backendId, modelId: session.modelId,
    providerId: session.providerId, fastMode: session.fastMode, effort: session.effort } : undefined);
  const lastChange = !shared && route ? lastAppliedRoute(store, session, route) : undefined;
  const previous = lastChange && routeSource(store, context, lastChange.from.harness);
  const current = route && routeSource(store, context, route.backendId);
  const pending = !shared && runtime?.pending?.profile;
  const paused = store.getQueueControl(sessionId).paused;
  const queueCount = store.countQueueItems({ sessionId, states: queueStates });
  const block = !shared && queueHeadBlock(store, facts.head);
  return {
    session_id: sessionId, title: clip(session.title, 300), pinned: session.pinned,
    phase: facts.phase, elapsed_minutes: age(now, facts.since), idle_minutes: age(now, facts.at),
    last_user_ask: facts.exchange?.user ?? null, last_assistant_line: facts.exchange?.assistant ?? null,
    pending_question: !shared && question ? clip(question, 300) : null,
    error: !shared && facts.error ? clip(facts.error.message, 300) : null,
    current_route: route ? { ...digestRoute(route), ...current } : null,
    ...(lastChange && previous && current ? { last_route_change: { ...lastChange,
      from: { ...lastChange.from, harness: previous.harness, provider_device_id: previous.provider_device_id },
      to: { ...lastChange.to, harness: current.harness, provider_device_id: current.provider_device_id }
    } } : {}),
    runtime_generation: runtime?.generation ?? null,
    suggested_route: pending ? { ...digestRoute(pending), ...routeSource(store, context, pending.backendId) } : null,
    pr_status: facts.prStatus, queued_count: queueCount,
    follower_bot_id: link?.role === "routine" ? link.partnerId : null,
    creator_bot_id: link?.parentSessionId ? context.partnerLink?.(link.parentSessionId)?.partnerId ?? null : null,
    ...(shared ? { shared_task: true } : {
      tool_in_flight: !!facts.tool, ...(facts.tool ? { current_action_summary: facts.tool.name } : {}),
      queue_paused: paused, ...(block && { queue_block: queueBlockPayload(block) })
    })
  };
}

export function boundDigest(value: Readonly<Row>, sessionId: string, device: string, serverId: unknown): Row | undefined {
  const { sessionUrl: _url, ...rest } = value;
  const url = taskUrl(sessionId.includes("::") ? sessionId.slice(sessionId.indexOf("::") + 2) : sessionId, serverId);
  const result: Row = { ...rest, session_id: sessionId, device, ...(url ? { sessionUrl: url } : {}) };
  for (const max of [150, 75, 36, 20]) {
    if (byteLength(result) <= 2048) return result;
    for (const key of ["last_user_ask", "last_assistant_line", "title", "pending_question", "error", "pr_status", "current_action_summary"]) {
      if (typeof result[key] === "string") result[key] = clip(result[key], max);
    }
  }
  for (const key of ["last_user_ask", "last_assistant_line", "error", "pending_question", "pr_status", "suggested_route"]) {
    if (byteLength(result) <= 2048) return result;
    result[key] = null;
  }
  for (const key of ["last_route_change", "current_action_summary", "queue_block", "queue_paused", "sessionUrl"]) {
    if (byteLength(result) <= 2048) return result;
    delete result[key];
  }
  return byteLength(result) <= 2048 ? result : undefined;
}

export function dispatchedTasks(store: OperationalStore, context: TaskHistoryContext, caller: SessionDescriptor, now: number,
  includeArchived: boolean, within?: number, cursor?: string): Row | undefined {
  let after: { id: string; at: number } | undefined;
  if (cursor) {
    try {
      const bytes = Buffer.from(cursor, "base64url");
      if (bytes.toString("base64url") !== cursor) return undefined;
      const parsed = JSON.parse(bytes.toString("utf8")) as { id: string; at: number };
      if (typeof parsed.id !== "string" || !parsed.id || !Number.isSafeInteger(parsed.at) || parsed.at < 0) return undefined;
      after = parsed;
    } catch { return undefined; }
  }
  const created = dispatchedBy(store, context, caller.id);
  const visible = historyVisibility(store, context, false, context.partnerLink?.(caller.id)?.partnerId);
  const shared = sharedTasks(store);
  const entries = store.listSessions({ includeArchived, excludeHidden: true }).flatMap(({ descriptor }) => {
    const id = descriptor.id;
    if (!created(id) || !visible(id) || isActiveIncomingPairedWorker(store, id)) return [];
    const facts = taskFacts(store, descriptor, shared.has(id));
    if (within && facts.at < now - within * 60000) return [];
    const latest = facts.exchange?.latest;
    const url = taskUrl(id, context.serverId);
    const row: Row = {
      session_id: id, title: clip(descriptor.title, 80), phase: facts.phase, idle_minutes: age(now, facts.at),
      ...(descriptor.archived ? { archived: true } : {}), ...(url ? { sessionUrl: url } : {}),
      ...(facts.prStatus ? { pr: facts.prStatus } : {}),
      ...(latest ? { last_line: latest.role + ": " + clip(latest.text, 100) } : {})
    };
    return [{ id, at: facts.at, row }];
  }).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const pending = after ? entries.filter(entry => entry.at < after.at || entry.at === after.at && entry.id.localeCompare(after.id) < 0) : entries;
  const rows = pending.slice(0, 30);
  function page() {
    const last = rows.at(-1);
    const more = last && pending.length > rows.length;
    return {
      total: entries.length, tasks: rows.map(entry => entry.row),
      scope_note: "Only tasks dispatched on this computer are included.",
      ...(more ? { truncated: true, next_cursor: Buffer.from(JSON.stringify({ at: last.at, id: last.id })).toString("base64url"),
        hint: "Use cursor to continue through the remaining " + (pending.length - rows.length) + " tasks." } : {})
    };
  }
  for (const field of ["sessionUrl", "last_line"]) {
    if (byteLength(page()) <= 12288) return page();
    for (const { row } of rows) delete row[field];
  }
  while (rows.length > 1 && byteLength(page()) > 12288) rows.pop();
  return page();
}
