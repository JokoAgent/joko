import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BookOpen, ChevronDown, ChevronRight } from "lucide-react";
import { memoryReadLabel, openSavedMemoryRead, partnerMemoryMessages, sameSavedMemoryRead, type SavedMemoryApi, type SavedMemoryRead } from "@joko/contracts";
import { SavedMemoryDialog } from "./SavedMemoryDialog.js";
import "./memory-reads.css";

type Loaded = { owner: string; api: SavedMemoryApi; reads: Map<string, SavedMemoryRead[]> };

export function useMemoryReads(apiForOwner: (() => SavedMemoryApi) | undefined, ownerKey: string, sessionId: string,
  runIds: readonly string[], active: boolean) {
  const [loaded, setLoaded] = useState<Loaded>();
  const owner = JSON.stringify([ownerKey, sessionId]);
  const query = JSON.stringify(runIds);
  const factory = useRef(apiForOwner);
  factory.current = apiForOwner;
  const available = !!apiForOwner && runIds.length > 0;
  useEffect(() => {
    if (!available) { setLoaded(undefined); return; }
    const abort = new AbortController();
    const read = async () => {
      const api = factory.current?.();
      const reads = await api?.reads?.(sessionId, JSON.parse(query) as string[], abort.signal);
      if (!abort.signal.aborted) setLoaded(api && reads ? { owner, api, reads } : undefined);
    };
    void read().catch(() => { if (!abort.signal.aborted) setLoaded(undefined); });
    return () => abort.abort();
  }, [available, owner, sessionId, query, active]);
  return available && loaded?.owner === owner ? loaded : undefined;
}

export function MemoryReadsFooter({ loaded, sessionId, runId, zh, readOnly }: {
  loaded: Loaded; sessionId: string; runId: string; zh: boolean; readOnly: boolean;
}) {
  const rows = loaded.reads.get(runId);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<SavedMemoryRead>();
  const [opened, setOpened] = useState<{ api: SavedMemoryApi; ownerDocument: Document; initial: Awaited<ReturnType<typeof openSavedMemoryRead>> }>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (!selected || (expanded && !readOnly && rows?.some(row => sameSavedMemoryRead(row, selected)))) return;
    request.current?.abort(); request.current = undefined;
    setSelected(undefined); setOpened(undefined); setFailed(false); setBusy(false);
  }, [expanded, readOnly, rows, selected]);
  const open = async (row: SavedMemoryRead, ownerDocument: Document) => {
    if (request.current || readOnly) return;
    const abort = new AbortController();
    request.current = abort; setSelected(row); setBusy(true); setFailed(false);
    try {
      const detail = await openSavedMemoryRead(loaded.api, sessionId, row, abort.signal);
      if (!abort.signal.aborted) setOpened({ api: loaded.api, initial: detail, ownerDocument });
    } catch { if (!abort.signal.aborted) setFailed(true); }
    finally { if (!abort.signal.aborted) { request.current = undefined; setBusy(false); } }
  };
  if (!rows?.length) return null;
  const Toggle = expanded ? ChevronDown : ChevronRight;
  return <div className="memory-reads">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <BookOpen size={14} aria-hidden />{memoryReadLabel(rows.length, zh)}<Toggle size={14} aria-hidden />
    </button>
    {expanded && <ul aria-busy={busy}>{rows.map(row => {
      const content = <><span dir="auto">{row.title}</span><small>{row.scope?.targetId
        ? zh ? "项目" : "Project" : zh ? "个人" : "Personal"}</small></>;
      return <li key={JSON.stringify([row.scope?.targetId, row.entryId])}>
        {readOnly ? <span>{content}</span> : <button type="button" disabled={busy} onClick={event => void open(row, event.currentTarget.ownerDocument)}>{content}</button>}
      </li>;
    })}</ul>}
    {failed && <span role="alert">{partnerMemoryMessages(zh ? "zh-CN" : "en").missing}</span>}
    {!readOnly && opened && <SavedMemoryDialog {...opened} zh={zh}
      onClose={() => { setSelected(undefined); setOpened(undefined); }} />}
  </div>;
}
