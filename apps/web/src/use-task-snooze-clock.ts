import { taskInboxWakeAt } from "@joko/contracts";
import { useEffect, useState } from "react";

/** Recompute the nearest finite wake-up after sleep, tab suspension or
 * a clock change. A manual snooze has no deadline and needs no timer. */
export function useTaskSnoozeClock(tasks: readonly Parameters<typeof taskInboxWakeAt>[0][], owner?: Document): number {
  const [now, setNow] = useState(Date.now);
  const next = tasks.reduce((earliest, task) => Math.min(earliest, taskInboxWakeAt(task, now)), Infinity);
  useEffect(() => {
    const doc = owner ?? document, view = doc.defaultView;
    if (!view) return;
    const refresh = () => setNow(Date.now());
    const timer = Number.isFinite(next) ? view.setTimeout(refresh, Math.max(1, Math.min(2_147_483_647, next - Date.now()))) : undefined;
    view.addEventListener("focus", refresh);
    doc.addEventListener("visibilitychange", refresh);
    return () => {
      if (timer !== undefined) view.clearTimeout(timer);
      view.removeEventListener("focus", refresh);
      doc.removeEventListener("visibilitychange", refresh);
    };
  }, [next, now, owner]);
  return now;
}
