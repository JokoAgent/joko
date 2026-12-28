import { useCallback, useEffect, useId, useRef, useState } from "react";
import { MemoryTidyCadence, MemoryTidyFailureReason, MemoryTidyOutcome, MemoryTidyTrigger,
  type GlobalMemoryTidyResult, type GlobalMemoryTidyStatus } from "@joko/contracts";
import type { MemoryTidyApi } from "../memory-tidy.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

const cadences = [[MemoryTidyCadence.WEEKLY, "weekly"], [MemoryTidyCadence.BIWEEKLY, "biweekly"],
  [MemoryTidyCadence.MONTHLY, "monthly"], [MemoryTidyCadence.OFF, "off"]] as const;
function failureLabel(reason: MemoryTidyFailureReason) {
  switch (reason) {
    case MemoryTidyFailureReason.USAGE_LIMITED: return "settings.memoryTidy.limited";
    case MemoryTidyFailureReason.TIMEOUT: return "settings.memoryTidy.timeout";
    case MemoryTidyFailureReason.NOT_READY: return "settings.memoryTidy.notReady";
    case MemoryTidyFailureReason.NO_MODEL: return "settings.memoryTidy.noModel";
    default: return "settings.memoryTidy.failed";
  }
}
function time(stamp: GlobalMemoryTidyStatus["lastRunAt"]) {
  if (!stamp) return "";
  const date = new Date(Number(stamp.seconds) * 1000 + stamp.nanos / 1e6);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}
export function GlobalMemoryTidySettings({ api, initial, t }: { api: MemoryTidyApi; initial: GlobalMemoryTidyStatus; t: Translator }) {
  const [value, setValue] = useState(initial), [pending, setPending] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(), [result, setResult] = useState<GlobalMemoryTidyResult>();
  const lifetime = useRef<AbortController | undefined>(undefined), flight = useRef<AbortSignal | undefined>(undefined);
  const [expanded, setExpanded] = useState(false), [readFailed, setReadFailed] = useState(false);
  const listId = useId(), statusRead = useRef(0);
  useEffect(() => { statusRead.current++; setValue(initial); setResult(undefined); setReadFailed(false); }, [initial]);
  const refresh = useCallback(async (signal: AbortSignal, poll = false) => {
    const request = ++statusRead.current;
    try {
      const status = await api.status(signal);
      if (signal.aborted || request !== statusRead.current) return;
      setReadFailed(!status);
      if (!status) return;
      setValue(status);
      if (poll && !status.running) setResult(undefined);
    } catch { if (!signal.aborted && request === statusRead.current) setReadFailed(true); }
  }, [api]);
  useEffect(() => {
    const request = new AbortController(); lifetime.current = request;
    setBusy(false);
    void api.pending().then(saved => { if (!request.signal.aborted) setPending(Boolean(saved)); }).catch(e => {
      if (!request.signal.aborted) setError(e instanceof Error ? e.message : null);
    });
    return () => { request.abort(); };
  }, [api]);
  useEffect(() => {
    if (!value.running) return;
    const request = new AbortController();
    let reading = false;
    const poll = setInterval(() => {
      if (reading || flight.current) return;
      reading = true;
      void refresh(request.signal, true).finally(() => { reading = false; });
    }, 2000);
    return () => { clearInterval(poll); request.abort(); };
  }, [refresh, value.running]);
  const act = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || flight.current === signal) return;
    flight.current = signal; statusRead.current++; setBusy(true); setError(undefined);
    try { await action(signal); }
    catch (e) { if (!signal.aborted) setError(e instanceof Error ? e.message : t("settings.memoryTidy.error")); }
    finally {
      if (!signal.aborted) {
        await Promise.allSettled([api.pending().then(id => { if (!signal.aborted) setPending(Boolean(id)); }),
          refresh(signal)]);
        if (!signal.aborted) setBusy(false);
      }
      if (flight.current === signal) flight.current = undefined;
    }
  };
  const run = (check: boolean) => void act(async signal => {
    const next = await api.run(check, signal);
    if (signal.aborted) return;
    setResult(next.result);
    if (next.state === "missing") setError(t("settings.memoryTidy.missing"));
    if (next.state === "running") setValue(previous => ({ ...previous, running: true }));
  });
  const last = result ?? value.lastResult;
  const status = last?.outcome === MemoryTidyOutcome.UPDATED ? "updated" : last?.outcome === MemoryTidyOutcome.IDLE ? "idle"
    : last?.outcome === MemoryTidyOutcome.ERROR ? "error" : "skipped";
  const rows = value.recentRuns.filter(row => time(row.startedAt) && time(row.finishedAt)
    && (row.trigger === MemoryTidyTrigger.MANUAL || row.trigger === MemoryTidyTrigger.SCHEDULED)
    && [MemoryTidyOutcome.UPDATED, MemoryTidyOutcome.IDLE, MemoryTidyOutcome.ERROR].includes(row.outcome)).slice(0, 20);
  const summaryIndex = value.lastResult?.outcome === MemoryTidyOutcome.UPDATED && value.lastRunAt
    ? rows.findIndex(row => row.outcome === MemoryTidyOutcome.UPDATED && row.finishedAt?.seconds === value.lastRunAt?.seconds
      && row.finishedAt?.nanos === value.lastRunAt?.nanos) : -1;
  return <section className="settings-card" aria-labelledby="global-memory-tidy-heading">
    <h3 id="global-memory-tidy-heading">{t("settings.memoryTidy.title")}</h3>
    <p>{t("settings.memoryTidy.hint")}</p>
    <label>{t("settings.memoryTidy.frequency")} <select value={value.cadence} disabled={busy || value.running}
      onChange={event => { const cadence = Number(event.target.value) as MemoryTidyCadence; void act(() => api.set(cadence)); }}>
      {cadences.map(([cadence, label]) => <option key={cadence} value={cadence}>{t(`settings.memoryTidy.${label}`)}</option>)}
    </select></label>
    {value.customized && <Button disabled={busy || value.running} onClick={() => void act(() => api.set(undefined))}>{t("settings.defaults.restore")}</Button>}
    <Button disabled={busy || value.running} onClick={() => run(false)}>{t(pending ? "settings.memoryTidy.retry" : "settings.memoryTidy.run")}</Button>
    {pending && <Button disabled={busy} onClick={() => run(true)}>{t("settings.memoryTidy.check")}</Button>}
    {value.running && <p role="status">{t("settings.memoryTidy.running")}</p>}
    {last && <p role="status">{t(`settings.memoryTidy.${status}`)}{last.touchedPartners.length > 0 && ` · ${last.touchedPartners.join(", ")}`}
      {last.summary && last.outcome !== MemoryTidyOutcome.SKIPPED && ` · ${last.summary}`}</p>}
    {value.lastRunAt && <p>{t("settings.memoryTidy.last", { time: time(value.lastRunAt) })}</p>}
    {value.nextEligibleAt && <p>{t("settings.memoryTidy.next", { time: time(value.nextEligibleAt) })}</p>}
    <Button aria-expanded={expanded} aria-controls={listId} onClick={() => {
      const signal = lifetime.current?.signal;
      if (!expanded && signal && !signal.aborted) void refresh(signal);
      setExpanded(!expanded);
    }}>{t("settings.memoryTidy.history")}</Button>
    <div id={listId} hidden={!expanded}>
      {expanded && readFailed && <p role="alert">{t("settings.memoryTidy.readFailed")}</p>}
      {expanded && (rows.length === 0 ? !readFailed && <p>{t("settings.memoryTidy.empty")}</p> :
        <ul className="memory-tidy-history">{rows.map((row, index) =>
          <li key={index}>
            <span>{t(row.trigger === MemoryTidyTrigger.MANUAL ? "settings.memoryTidy.manual" : "settings.memoryTidy.scheduled")} · {" "}
              {t(row.outcome === MemoryTidyOutcome.UPDATED ? "settings.memoryTidy.updated"
                : row.outcome === MemoryTidyOutcome.IDLE ? "settings.memoryTidy.idle" : "settings.memoryTidy.error")}</span>
            <small>{t("settings.memoryTidy.period", { start: time(row.startedAt), end: time(row.finishedAt) })}</small>
            {summaryIndex === index && value.lastResult?.summary && <span className="memory-tidy-summary">{value.lastResult.summary}</span>}
            {row.outcome === MemoryTidyOutcome.ERROR && <small>{t(failureLabel(row.reason))}</small>}
          </li>)}</ul>)}
    </div>
    {error !== undefined && <p role="alert">{error ?? t("settings.memoryTidy.error")}</p>}
  </section>;
}
