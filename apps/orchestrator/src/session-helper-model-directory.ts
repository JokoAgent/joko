import { createHash } from "node:crypto";
import type { AppDefaultModelRouteValue } from "@joko/contracts";
import type { ProviderAccountUsageSnapshot, ProviderAccountUsageWindow, SessionDescriptor } from "@joko/core";
import { TaskShareStore, type OperationalStore, type RunModelRoute, type StoredSession } from "@joko/store";
import { helperModelLabel, usableModelKey, type HelperModelCatalog, type HelperModelChoice } from "./session-helper-models.js";
import { boundTaskModelGroupId } from "./task-model-groups.js";

export interface HelperModelFacts {
  readonly defaultModel: () => AppDefaultModelRouteValue | undefined;
  readonly peekUsage: (backendId: string, providerId: string) => ProviderAccountUsageSnapshot | undefined;
}

interface ModelRequest {
  readonly compact: boolean;
  readonly query: string;
  readonly agent?: string;
  readonly offset: number;
  readonly days: 7 | 30;
  readonly scenario: "all" | "project";
}

interface Context {
  readonly store: OperationalStore;
  readonly ownerId: string;
  readonly now: number;
  readonly isOwnerTask: (task: StoredSession) => boolean;
  readonly caller: SessionDescriptor;
  readonly facts: HelperModelFacts | undefined;
  readonly pairedLocations?: ReadonlyMap<string, string>;
}

function publicRoute(route: RunModelRoute) {
  return usableModelKey(route.backendId) && usableModelKey(route.providerId) && usableModelKey(route.modelId, true);
}

export function modelDirectoryRef(...values: string[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 20);
}

function quota(snapshot: ProviderAccountUsageSnapshot | undefined, route: RunModelRoute, now: number) {
  if (!snapshot || snapshot.providerId !== route.providerId || snapshot.observedAt > now || now - snapshot.observedAt > 300_000) return;
  const project = (window: ProviderAccountUsageWindow | undefined) => {
    if (!window || !Number.isFinite(window.usedPercent) || window.resetAt !== undefined && window.resetAt <= now) return;
    return { used_percent: window.usedPercent, window_minutes: window.windowMinutes, reset_at: window.resetAt };
  };
  const primary = project(snapshot.primaryWindow), secondary = project(snapshot.secondaryWindow);
  const model = project(snapshot.modelWindows?.find(row => row.modelId === route.modelId)?.window);
  if (!primary && !secondary && !model && snapshot.limitReached === undefined) return;
  return { updated_at: snapshot.observedAt, primary, secondary, model, limit_reached: snapshot.limitReached };
}

/** Counts describe measured replies. Neither model selections nor the
 * current task's mutable profile can substitute for usage receipts. */
function activity(context: Context, request: ModelRequest) {
  const { store, now, ownerId } = context;
  const from = Math.max(0, now - request.days * 86_400_000);
  const rows = store.listRunModelActivity(ownerId, from, now);
  const shared = new Set(new TaskShareStore(store).list().map(row => row.sessionId));
  const visible = new Map<string, boolean>();
  const counts = new Map<string, { evidence: string; origin: string; agent_kind: string; model: string;
    provider_id: string; model_group?: string; count: number; last_at: number }>();
  let samples = 0, incomplete = rows.length > 600;
  for (const row of rows.slice(0, 600)) {
    if (shared.has(row.sessionId)) continue;
    if (!visible.has(row.sessionId)) {
      const task = store.findSession(row.sessionId);
      visible.set(row.sessionId, !!task && context.isOwnerTask(task)
        && (request.scenario !== "project" || !store.getTarget(task.descriptor.targetId).descriptor.managed));
    }
    if (!visible.get(row.sessionId)) continue;
    incomplete ||= row.incomplete;
    let counted = false;
    for (const route of row.routes) {
      if (!publicRoute(route)) { incomplete = true; continue; }
      const facts = { evidence: "metered", origin: row.automated ? "automation" : "unknown",
        agent_kind: route.backendId, provider_id: route.providerId, model: route.modelId,
        ...(route.modelGroupId && usableModelKey(route.modelGroupId) ? { model_group: route.modelGroupId } : {}) };
      const key = JSON.stringify(facts);
      const item = counts.get(key) ?? { ...facts, count: 0, last_at: row.at };
      item.count++;
      counts.set(key, item);
      counted = true;
    }
    if (counted) ++samples;
  }
  const entries = Array.from(counts.values()).sort((a, b) => b.count - a.count || b.last_at - a.last_at);
  const recent = entries.reduce<typeof entries[number] | undefined>((latest, item) =>
    !latest || item.last_at > latest.last_at ? item : latest, undefined);
  return { from, to: now, scenario: request.scenario, days: request.days, samples, scope: "local_unshared_owner_tasks_and_schedules",
    evidence: "metered_reply_routes_only", sparse: samples < 5, incomplete: incomplete || entries.length > 10,
    frequent: recent ? [...new Set([recent, ...entries])].slice(0, 10) : [] };
}

function defaults(context: Context, catalog: HelperModelCatalog) {
  const exact = (profile?: Pick<SessionDescriptor, "backendId" | "providerId" | "modelId">) =>
    catalog.choices.find(({ select }) => "model" in select && select.agent_kind === profile?.backendId
      && select.provider_id === profile.providerId && select.model === profile.modelId)?.select ?? null;
  const group = boundTaskModelGroupId(context.store, context.caller.id, context.caller);
  const task = group ? catalog.choices.find(({ select }) => "model_group" in select && select.model_group === group)?.select
    : exact(context.caller);
  return { app: exact(context.facts?.defaultModel()), task: task ?? null };
}

export function modelEngine(kind: string | undefined) {
  return kind === "claude-agent-sdk-stdio" ? "claude-code" : kind === "plugin-acp" ? "acp" : kind;
}

export function modelDirectoryIndex() {
  const direct = new Map<string, { agent: string | undefined; id: string; label: string; providers: { id: string; name: string }[] }>();
  const plugins = new Map<string, { provider_id: string; name: string; available: true; models: { id: string; label: string }[] }>();
  const custom: object[] = [], merged: object[] = [];
  const withAgent = (agent: string) => [...direct.values()].filter(model => model.agent === agent);
  return {
    group(kind: string, id: string, item: object) {
      (kind === "custom" ? custom : merged).push({ id, ...item });
    },
    model(agent: string | undefined, id: string, label: string, providerId: string, source: string) {
      if (agent === "acp") {
        const plugin = plugins.get(providerId) ?? { provider_id: providerId, name: source, available: true, models: [] };
        plugin.models.push({ id, label });
        plugins.set(providerId, plugin);
      } else {
        const key = JSON.stringify([agent, id]);
        const model = direct.get(key) ?? { agent, id, label, providers: [] };
        model.providers.push({ id: providerId, name: source });
        direct.set(key, model);
      }
    },
    result: () => ({ codex: withAgent("codex"), claude_code: withAgent("claude-code"), pi: withAgent("pi"),
      plugin_engines: [...plugins.values()], custom_routes: custom, merged_provider_routes: merged })
  };
}

export function helperModelDirectory(catalog: HelperModelCatalog, request: ModelRequest, context: Context) {
  const { store, facts } = context;
  const backends = new Map(store.listBackends().map(({ descriptor }) => [descriptor.id, descriptor]));
  const providerDevice = catalog.paired?.deviceId ?? "local";
  const locations = new Map([["local", "Local"], ...(context.pairedLocations ?? [])]);
  const family = (id: string) => modelEngine(catalog.paired?.sources.get(id)?.engine ?? backends.get(id)?.adapterKind);
  const sourceName = (route: RunModelRoute) => helperModelLabel(backends.get(route.backendId)?.providers
    ?.find(provider => provider.providerId === route.providerId)?.displayName ?? route.providerId);
  const needle = request.query.toLowerCase();
  const matches = (...values: string[]) => values.some(value => value.toLowerCase().includes(needle));
  const applies = (route: RunModelRoute) => !request.agent || family(route.backendId) === request.agent;
  const eligible = (choice: HelperModelChoice) => {
    const { select } = choice;
    if ("model" in select) {
      if (request.agent && family(select.agent_kind) !== request.agent) return;
      if (!matches(choice.name, choice.source, select.model, select.provider_id, select.agent_kind)) return;
      return { choice, routes: [{ backendId: select.agent_kind, modelId: select.model, providerId: select.provider_id }], group: undefined };
    }
    const group = catalog.groups?.get(select.model_group);
    if (!group || !group.routes.some(applies)) return;
    const hits = group.routes.filter(route => applies(route) && publicRoute(route)
      && matches(route.modelId, route.providerId, sourceName(route)));
    if (!hits.length && !matches(choice.name, select.model_group)) return;
    return { choice, routes: [...new Set([...hits, ...group.routes])], group };
  };
  const entries = catalog.choices.map(eligible).filter(entry => entry !== undefined);
  const members = new Map<string, object>(), sources = new Map<string, object>(), pools = new Map<string, object>();
  const usage = new Map<string, ProviderAccountUsageSnapshot | undefined>();
  const member = (route: RunModelRoute) => {
    const source = modelDirectoryRef(providerDevice, route.backendId, route.providerId), id = modelDirectoryRef(source, route.modelId);
    if (members.has(id)) return id;
    sources.set(source, { provider_id: route.providerId, provider_device_id: providerDevice,
      name: sourceName(route), origin: !catalog.paired ? "local" : providerDevice.startsWith("share:") ? "share" : "device" });
    if (!catalog.paired && !usage.has(source)) usage.set(source, facts?.peekUsage(route.backendId, route.providerId));
    const data = quota(usage.get(source), route, context.now);
    const pool = data?.model ? id : source;
    if (data) pools.set(pool, data);
    members.set(id, { source, agent_kind: route.backendId, agent: family(route.backendId), model: route.modelId,
      available: true, pools: data ? [pool] : [], ...(!data ? { quota_unknown: "no_current_snapshot" } : {}) });
    return id;
  };
  const choices: object[] = [];
  const index = modelDirectoryIndex();
  for (const { choice, group, routes } of entries.slice(request.offset, request.offset + (request.compact ? 16 : 96))) {
    const { select } = choice;
    if ("model_group" in select && group) {
      const safe = routes.filter(publicRoute).slice(0, 48);
      const rows = request.compact ? safe.map(route => ({ member: member(route) })) : [];
      const item = { name: choice.name, models: [...new Set(safe.map(route => route.modelId))], strategy: group.strategy,
        sources: choice.sources, available: true, incomplete: routes.length > safe.length };
      choices.push({ kind: group.kind, select, ...item, members: rows });
      index.group(group.kind, select.model_group, item);
    } else if ("model" in select) {
      const agent = family(select.agent_kind);
      choices.push({ kind: "direct", label: choice.name, source_pinned: true, select,
        ...(request.compact ? { member: member(routes[0]!) } : {}) });
      index.model(agent, select.model, choice.name, select.provider_id, choice.source);
    }
    if (choices.length >= 3 && (members.size >= 40 || pools.size >= 48)) break;
  }
  const next = request.offset + choices.length;
  const page = { device: "local", provider_device_id: providerDevice, choices, total: entries.length,
    ...(next < entries.length ? { next_offset: next } : {}) };
  if (!request.compact) return { ...page, agent_device_id: providerDevice,
    locations: [...locations].map(([id, name]) => ({ provider_device_id: id, agent_device_id: id, name })),
    ...index.result() };
  return { ...page, query: request.query, locations: [...locations.keys()], members: Object.fromEntries(members),
    sources: Object.fromEntries(sources), pools: Object.fromEntries(pools), defaults: defaults(context, catalog),
    activity: catalog.paired ? { scope: "unavailable", incomplete: true } : activity(context, request) };
}
