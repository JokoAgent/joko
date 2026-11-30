import { useEffect, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { RoutineSourceStatus, type RoutineSource, type SchedulePluginFilter, type SchedulePluginSource } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { Translator } from "./types.js";

function useScheduleEventSources(controller: AppController) {
  const api = useRef(controller); api.current = controller;
  const [sources, setSources] = useState<readonly RoutineSource[]>([]);
  const [error, setError] = useState<string>();
  const owner = controller.state.activeProfile?.id, generation = controller.state.connectionGeneration;
  useEffect(() => {
    const abort = new AbortController();
    setSources([]); setError(undefined);
    if (api.current.listScheduleEventSources) void api.current.listScheduleEventSources(abort.signal).then(result => {
      if (!abort.signal.aborted) setSources(result);
    }).catch((failure: unknown) => {
      if (!abort.signal.aborted && !(failure instanceof ConnectError && failure.code === Code.Unimplemented)) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    });
    return () => abort.abort();
  }, [owner, generation]);
  return { sources, error };
}

export function SchedulePluginEventSummary({ controller, value, t }: {
  controller: AppController; value: readonly SchedulePluginSource[]; t: Translator;
}) {
  const { sources, error } = useScheduleEventSources(controller);
  return <div><dt>{t("scheduler.eventSources")}</dt><dd>{value.map(rule => {
    const source = sources.find(item => item.id === rule.sourceId);
    return <div key={rule.sourceId}><strong>{source?.name ?? rule.sourceId}</strong>
      <small>{t(source?.status === RoutineSourceStatus.LISTENING ? "scheduler.eventStatusListening" : "scheduler.eventSourceUnavailable")}</small>
      {(rule.events.length ? rule.events : (source?.events ?? []).map(event => event.type)).map(type =>
        <small key={type}>{source?.events.find(event => event.type === type)?.name ?? type}</small>)}
      {rule.filters.map(filter => <small key={JSON.stringify(filter)}>{filter.field} {t(
        filter.operator === "equals" ? "scheduler.eventEquals" : filter.operator === "contains" ? "scheduler.eventContains" : "scheduler.eventNotEquals")} {filter.value}</small>)}
    </div>;
  })}{error && <small role="alert">{error}</small>}</dd></div>;
}

export function SchedulePluginEventFields({ controller, value, onChange, t }: {
  controller: AppController;
  value: readonly SchedulePluginSource[];
  onChange: (rules: SchedulePluginSource[]) => void;
  t: Translator;
}) {
  const { sources, error } = useScheduleEventSources(controller);
  if (!sources.length && !value.length && !error) return null;
  const update = (id: string, next?: SchedulePluginSource) => onChange(value.flatMap(item => item.sourceId !== id ? [item] : next ? [next] : []));
  return <fieldset className="schedule-editor__execution"><legend>{t("scheduler.eventSources")}</legend>
    {error && <small role="alert">{error}</small>}
    {value.map(rule => {
      const source = sources.find(item => item.id === rule.sourceId);
      const events = source?.events ?? [];
      const fields = [...new Set(["subject", ...events.filter(event => !rule.events.length || rule.events.includes(event.type)).flatMap(event => event.fields)])];
      const setFilters = (filters: SchedulePluginFilter[]) => update(rule.sourceId, { ...rule, filters });
      return <fieldset key={rule.sourceId}><legend>{source?.name ?? rule.sourceId}</legend>
        <span>{t(source?.status === RoutineSourceStatus.LISTENING ? "scheduler.eventStatusListening" : "scheduler.eventSourceUnavailable")}</span>
        <button type="button" onClick={() => update(rule.sourceId)}>{t("common.remove")}</button>
        {events.length > 0 && <fieldset><legend>{t("scheduler.eventTypes")}</legend>{events.map(event =>
          <label key={event.type}><input type="checkbox" checked={!rule.events.length || rule.events.includes(event.type)} onChange={e => {
            const selected = rule.events.length ? rule.events : events.map(item => item.type);
            const next = e.target.checked ? [...selected, event.type] : selected.filter(type => type !== event.type);
            update(rule.sourceId, next.length ? { ...rule, events: next.length === events.length ? [] : next } : undefined);
          }} />{event.name || event.type}</label>)}</fieldset>}
        {rule.filters.map((filter, index) => {
          const change = (patch: Partial<SchedulePluginFilter>) => setFilters(rule.filters.map((item, i) => i === index ? { ...item, ...patch } : item));
          return <div key={index} className="schedule-editor__grid">
            <label className="field">{t("scheduler.eventField")}<select value={filter.field} onChange={e => change({ field: e.target.value })}>
              {[...new Set([...fields, filter.field])].map(field => <option key={field}>{field}</option>)}</select></label>
            <label className="field">{t("scheduler.eventCondition")}<select value={filter.operator} onChange={e => change({ operator: e.target.value as SchedulePluginFilter["operator"] })}>
              <option value="equals">{t("scheduler.eventEquals")}</option><option value="contains">{t("scheduler.eventContains")}</option>
              <option value="not-equals">{t("scheduler.eventNotEquals")}</option></select></label>
            <label className="field">{t("scheduler.eventValue")}<input value={filter.value} maxLength={500} required onChange={e => change({ value: e.target.value })} /></label>
            <button type="button" onClick={() => setFilters(rule.filters.filter((_, i) => i !== index))}>{t("common.remove")}</button>
          </div>;
        })}
        {source && rule.filters.length < 16 && <button type="button" onClick={() => setFilters([...rule.filters, { field: fields[0]!, operator: "equals", value: "" }])}>{t("scheduler.eventFilterAdd")}</button>}
      </fieldset>;
    })}
    {value.length < 16 && sources.some(source => !value.some(item => item.sourceId === source.id)) &&
      <label className="field">{t("scheduler.eventSourceAdd")}<select value="" onChange={e => {
        if (e.target.value) onChange([...value, { sourceId: e.target.value, events: [], filters: [] }]);
      }}><option value="">—</option>{sources.filter(source => !value.some(item => item.sourceId === source.id)).map(source =>
        <option key={source.id} value={source.id}>{source.name}</option>)}</select></label>}
  </fieldset>;
}
