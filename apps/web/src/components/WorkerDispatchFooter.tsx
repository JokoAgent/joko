import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DISPATCH_LABEL_LIMIT, dispatchLabel, workerDispatchCopy, workerDispatchRows,
  type WorkerDispatchApi, type WorkerDispatchMessage, type WorkerDispatchReceipt } from "@joko/contracts";
import type { TimelineItemView } from "../model.js";
import "./worker-dispatches.css";

export function useWorkerDispatches(api: WorkerDispatchApi | undefined, items: readonly TimelineItemView[],
  finalIds: ReadonlySet<string>, active: boolean) {
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof workerDispatchRows>>>();
  const owner = api?.ownerKey;
  const query = JSON.stringify(items.flatMap(item => item.kind === "assistant" && finalIds.has(item.id)
    && item.dispatchAttemptId && item.runId && item.text?.trim() ? [[item.id, item.runId, item.dispatchAttemptId]] : []));
  const current = useRef(api); current.current = api;
  useEffect(() => {
    const source = current.current;
    if (!source || query === "[]") { setLoaded(undefined); return; }
    const abort = new AbortController();
    void workerDispatchRows(source, JSON.parse(query) as WorkerDispatchMessage[], abort.signal).then(result => {
      if (!abort.signal.aborted) setLoaded(result);
    }).catch(() => { if (!abort.signal.aborted) setLoaded(undefined); });
    return () => abort.abort();
  }, [owner, query, active]);
  return owner && loaded?.owner === owner ? loaded : undefined;
}

export function WorkerDispatchFooter({ api, rows, zh, onOpen }: { api: WorkerDispatchApi; rows: readonly WorkerDispatchReceipt[];
  zh: boolean; onOpen: (sessionId: string) => void }) {
  const [expanded, setExpanded] = useState(false), [detail, setDetail] = useState<string>();
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), [api.ownerKey, rows]);
  const copy = workerDispatchCopy(zh);
  const open = async (receipt: WorkerDispatchReceipt) => {
    request.current?.abort();
    const abort = new AbortController(); request.current = abort; setDetail(undefined);
    try {
      const target = await api.resolveDispatch(receipt, abort.signal);
      if (abort.signal.aborted) return;
      if ("sessionId" in target) {
        if (!receipt.deviceId && target.sessionId === receipt.workerSessionId) onOpen(target.sessionId);
      } else setDetail([receipt.label, target.role, target.deviceName, target.reachable ? copy.online : copy.offline].join(" · "));
    } catch { if (!abort.signal.aborted) setDetail(copy.failed); }
  };
  return <div className="worker-dispatches">
    <span>{copy.assigned}</span>
    {(expanded ? rows : rows.slice(0, DISPATCH_LABEL_LIMIT)).map(row => <button key={row.workerId} type="button" dir="auto"
      title={row.label} aria-label={row.label} onClick={() => void open(row)}>{dispatchLabel(row.label)}</button>)}
    {rows.length > DISPATCH_LABEL_LIMIT && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? copy.less : copy.more + " (" + rows.length + ")"}</button>}
    {detail && <span role="status">{detail}</span>}
  </div>;
}
