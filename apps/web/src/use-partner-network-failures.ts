import { useEffect, useMemo, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { PartnerNetworkFailureProjection, type PartnerNetworkExecution, type PartnerNetworkMessage } from "@joko/contracts";
import type { PartnerNetworkApi } from "./partner-network-api.js";
import type { PartnerNetworkFailurePointer } from "@joko/contracts";

export function useVisiblePartnerFailures(list: { current: HTMLDivElement | null },
  alerts: readonly PartnerNetworkFailurePointer[], mark: (items: PartnerNetworkFailurePointer[]) => void) {
  const latest = useRef(mark); latest.current = mark;
  const key = JSON.stringify(alerts.map(row => [row.executionId, String(row.lease), row.sourceMessageId]));
  useEffect(() => {
    const root = list.current;
    if (!root || !alerts.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const visible = () => {
      if (!document.hasFocus() || document.visibilityState === "hidden" || !root.isConnected) return [];
      const bounds = root.getBoundingClientRect();
      const nodes = [...root.querySelectorAll<HTMLElement>("[data-network-execution-failure]")];
      return alerts.filter(row => {
        const node = nodes.find(item => item.dataset.networkExecutionFailure === row.executionId
          && item.dataset.failureLease === String(row.lease));
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return rect.height > 0 && rect.width > 0 && Math.min(bounds.right, window.innerWidth, rect.right) > Math.max(0, bounds.left, rect.left)
          && Math.min(bounds.bottom, window.innerHeight, rect.bottom) - Math.max(0, bounds.top, rect.top) >= rect.height * 0.65;
      });
    };
    const check = () => {
      clearTimeout(timer);
      const first = visible();
      if (first.length) timer = setTimeout(() => {
        const seen = visible().filter(row => first.includes(row));
        if (seen.length) latest.current(seen);
      }, 250);
    };
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(check);
    if (root.firstElementChild) resize?.observe(root.firstElementChild);
    root.addEventListener("scroll", check); window.addEventListener("focus", check); window.addEventListener("blur", check);
    document.addEventListener("visibilitychange", check); check();
    return () => {
      clearTimeout(timer); resize?.disconnect(); root.removeEventListener("scroll", check); window.removeEventListener("focus", check);
      window.removeEventListener("blur", check); document.removeEventListener("visibilitychange", check);
    };
  }, [key, list]);
}

export function usePartnerNetworkFailures(api: PartnerNetworkApi, target: { roomId: string; joinId: string }, messages: readonly PartnerNetworkMessage[], onDenied: () => void, paused = false) {
  const projection = useRef(new PartnerNetworkFailureProjection()), [rows, setRows] = useState<readonly PartnerNetworkExecution[]>([]), [error, setError] = useState(false), denied = useRef(onDenied); denied.current = onDenied;
  const sources = JSON.stringify(messages.map(message => [message.id, message.deleted]));
  useEffect(() => {
    if (paused) return;
    const scope = new AbortController(); let reading = false;
    const read = async () => { if (reading || document.visibilityState === "hidden") return; reading = true;
      try { const changed = await projection.current.refresh(messages, async (sourceMessageIds, signal) => (await api.readPartnerNetworkFailures({ ...target, sourceMessageIds: [...sourceMessageIds] }, { signal })).executions, scope.signal);
        if (!scope.signal.aborted && changed) { setRows(projection.current.rows); setError(false); } }
      catch (reason) { if (!scope.signal.aborted) { if (reason instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(reason.code)) { projection.current.clear(); denied.current(); }
        setRows(projection.current.rows); setError(true); } } finally { reading = false; } };
    void read(); const timer = setInterval(() => { void read(); }, 2_000); document.addEventListener("visibilitychange", read);
    return () => { scope.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [paused, sources]);
  const bySource = useMemo(() => { const value = new Map<string, PartnerNetworkExecution[]>(); for (const row of rows) value.set(row.sourceMessageId, [...value.get(row.sourceMessageId) ?? [], row]); return value; }, [rows]);
  return { bySource, error };
}
