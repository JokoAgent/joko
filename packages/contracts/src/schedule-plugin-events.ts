import { create } from "@bufbuild/protobuf";
import { RoutineFilterOperator } from "./gen/joko/v1/partner_routine_pb.js";
import { SchedulePluginEventsSchema, type SchedulePluginEvents } from "./gen/joko/v1/runtime_pb.js";

export interface SchedulePluginFilter {
  readonly field: string;
  readonly operator: "equals" | "contains" | "not-equals";
  readonly value: string;
}
export interface SchedulePluginSource {
  readonly sourceId: string;
  /** An empty list subscribes to all declared events from this installation. */
  readonly events: readonly string[];
  readonly filters: readonly SchedulePluginFilter[];
}
const fieldName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const sourceId = /^extension:[a-zA-Z0-9][a-zA-Z0-9._:-]{0,190}$/u;
const operators = { equals: RoutineFilterOperator.EQUALS, contains: RoutineFilterOperator.CONTAINS, "not-equals": RoutineFilterOperator.NOT_EQUALS };
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function invalid(): never { throw new Error("Invalid Schedule plugin event selection."); }

export function normalizeSchedulePluginSources(value: unknown): SchedulePluginSource[] {
  if (!Array.isArray(value) || value.length > 16) return invalid();
  const ids = new Set<string>();
  return value.map(item => {
    if (!object(item) || Object.keys(item).some(key => !["sourceId", "events", "filters"].includes(key))
      || typeof item.sourceId !== "string" || !sourceId.test(item.sourceId) || ids.has(item.sourceId)) return invalid();
    ids.add(item.sourceId);
    const events: unknown = item.events === undefined ? [] : item.events;
    const filters: unknown = item.filters === undefined ? [] : item.filters;
    if (!Array.isArray(events) || events.length > 32 || !Array.isArray(filters) || filters.length > 16) return invalid();
    const types = [...new Set(events.map((event: unknown) => typeof event === "string" && fieldName.test(event) ? event : invalid()))].sort();
    const conditions = new Map<string, SchedulePluginFilter>();
    for (const raw of filters) {
      if (!object(raw) || Object.keys(raw).some(key => !["field", "operator", "value"].includes(key))
        || typeof raw.field !== "string" || !fieldName.test(raw.field)
        || (raw.operator !== "equals" && raw.operator !== "contains" && raw.operator !== "not-equals")
        || typeof raw.value !== "string" || raw.value.length > 500) return invalid();
      const condition = { field: raw.field, operator: raw.operator, value: raw.value } as SchedulePluginFilter;
      conditions.set(JSON.stringify(condition), condition);
    }
    return { sourceId: item.sourceId, events: types, filters: [...conditions.keys()].sort().map(key => conditions.get(key)!) };
  }).sort((a, b) => a.sourceId < b.sourceId ? -1 : 1);
}

export function schedulePluginSourcesFromProto(input: SchedulePluginEvents): SchedulePluginSource[] {
  return normalizeSchedulePluginSources(input.sources.map(source => ({
    sourceId: source.sourceId, events: source.events, filters: source.filters.map(filter => ({
      field: filter.field, value: filter.value, operator: Object.entries(operators).find(([, wire]) => wire === filter.operator)?.[0]
    }))
  })));
}

export function schedulePluginSourcesToProto(input: readonly SchedulePluginSource[]): SchedulePluginEvents {
  return create(SchedulePluginEventsSchema, { sources: normalizeSchedulePluginSources(input).map(source => ({
    sourceId: source.sourceId, events: [...source.events], filters: source.filters.map(filter => ({ ...filter, operator: operators[filter.operator] }))
  })) });
}
