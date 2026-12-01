import { useEffect, useRef, useState } from "react";
import { MemoryTidyCadence, MemoryTidyOutcome, type GlobalMemoryTidyResult, type GlobalMemoryTidyStatus } from "@joko/contracts";
import type { MemoryTidyApi } from "../memory-tidy.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

const cadences = [[MemoryTidyCadence.WEEKLY, "weekly"], [MemoryTidyCadence.BIWEEKLY, "biweekly"],
  [MemoryTidyCadence.MONTHLY, "monthly"], [MemoryTidyCadence.OFF, "off"]] as const;
export function GlobalMemoryTidySettings({ api, initial, t }: { api: MemoryTidyApi; initial: GlobalMemoryTidyStatus; t: Translator }) {
  const [value, setValue] = useState(initial), [pending, setPending] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(), [result, setResult] = useState<GlobalMemoryTidyResult>();
  const lifetime = useRef<AbortController | undefined>(undefined), flight = useRef<AbortSignal | undefined>(undefined);
  useEffect(() => { setValue(initial); setResult(undefined); }, [initial]);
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
    const poll = setInterval(() => { void api.status(request.signal).then(status => {
      if (status && !request.signal.aborted) { setValue(status); if (!status.running) setResult(undefined); }
    }).catch(() => undefined); }, 2000);
    return () => { clearInterval(poll); request.abort(); };
  }, [api, value.running]);
  const act = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || flight.current === signal) return;
    flight.current = signal; setBusy(true); setError(undefined);
    try { await action(signal); }
    catch (e) { if (!signal.aborted) setError(e instanceof Error ? e.message : t("settings.memoryTidy.error")); }
    finally {
      if (!signal.aborted) {
        await Promise.allSettled([api.pending().then(id => { if (!signal.aborted) setPending(Boolean(id)); }),
          api.status(signal).then(status => { if (status && !signal.aborted) setValue(status); })]);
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
  const time = (stamp: NonNullable<GlobalMemoryTidyStatus["lastRunAt"]>) => new Date(Number(stamp.seconds) * 1000).toLocaleString();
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
    {error !== undefined && <p role="alert">{error ?? t("settings.memoryTidy.error")}</p>}
  </section>;
}
