import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { partnerMemoryMessages, type SavedMemoryEntry, type SavedMemoryScope } from "@joko/contracts";
import type { SavedMemoryApi } from "../saved-memory.js";
import { Button, Modal } from "./ui.js";

const memoryKinds = ["user", "feedback", "project", "reference"] as const;

interface SavedMemoryDialogProps { api: SavedMemoryApi; zh: boolean; onClose(): void }

export function SavedMemoryDialog(props: SavedMemoryDialogProps) {
  // Settings keys the modal by connection. A replaced API on that same connection
  // must also retire the whole editor, including its search text and pending reads.
  const [owner, setOwner] = useState(props.api);
  useLayoutEffect(() => setOwner(props.api), [props.api]);
  return owner === props.api ? <SavedMemoryBrowser {...props} /> : null;
}

function SavedMemoryBrowser({ api, zh, onClose }: SavedMemoryDialogProps) {
  const labels = partnerMemoryMessages(zh ? "zh-CN" : "en");
  const [scopes, setScopes] = useState<readonly SavedMemoryScope[]>();
  const [targetId, setTargetId] = useState("");
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState<{
    scope: SavedMemoryScope; query: string; entries: readonly SavedMemoryEntry[];
  }>();
  const [selected, setSelected] = useState<SavedMemoryEntry>();
  const [title, setTitle] = useState(""), [body, setBody] = useState("");
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [refresh, setRefresh] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const previous = useRef<SavedMemoryEntry | undefined>(undefined);
  const scope = scopes?.find(item => (item.targetId ?? "") === targetId);
  // Never show a previous project's rows or counts while the new query is pending.
  const entries = loaded && loaded.scope === scope && loaded.query === query ? loaded.entries : undefined;
  const groups = memoryKinds.map(kind => ({ kind, items: entries?.filter(entry => entry.kind === kind) ?? [] }))
    .filter(group => group.items.length > 0);
  const dirty = selected && (title !== selected.title || body !== selected.body);
  const discard = () => !dirty || window.confirm(zh ? "放弃未保存的编辑？" : "Discard unsaved edits?");
  const describe = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
  useEffect(() => {
    const abort = new AbortController();
    void api.scopes(abort.signal).then(result => {
      if (abort.signal.aborted) return;
      setScopes(result);
      setTargetId(id => result.some(item => (item.targetId ?? "") === id) ? id : result[0]?.targetId ?? "");
    }).catch(failure => { if (!abort.signal.aborted) setError(describe(failure)); });
    return () => abort.abort();
  }, [api, refresh]);
  useEffect(() => {
    const abort = new AbortController();
    setLoaded(undefined);
    if (scope) void api.browse(scope, { case: "query", value: query }, abort.signal).then(result => {
      if (!abort.signal.aborted) setLoaded({ scope, query, entries: result });
    }).catch(failure => { if (!abort.signal.aborted) setError(describe(failure)); });
    return () => abort.abort();
  }, [api, scope, query]);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (busy || selected === previous.current) return;
    const origin = previous.current;
    previous.current = selected;
    const row = origin && rows.current.get(origin.entryId);
    (row ?? field.current)?.focus();
  }, [busy, selected]);

  const reload = () => {
    setSelected(undefined); setLoaded(undefined); setScopes(undefined); setError(""); setRefresh(value => value + 1);
  };

  const act = async (effect: (scope: SavedMemoryScope, signal: AbortSignal) => Promise<void>) => {
    if (!scope || request.current) return;
    const abort = new AbortController();
    request.current = abort; setBusy(true); setError("");
    try { await effect(scope, abort.signal); }
    catch (failure) { if (!abort.signal.aborted) setError(describe(failure)); }
    finally { if (!abort.signal.aborted) { request.current = undefined; setBusy(false); } }
  };
  const open = (id: string) => void act(async (current, signal) => {
    const [entry] = await api.browse(current, { case: "entryId", value: id }, signal);
    if (signal.aborted || !entry) return;
    setSelected(entry); setTitle(entry.title); setBody(entry.body ?? "");
  });
  const change = (remove: boolean) => {
    if (!selected || (remove && !window.confirm(zh ? `删除“${selected.title}”？` : `Delete “${selected.title}”?`))) return;
    void act(async (current, signal) => {
      await api.change(current, selected, remove ? undefined : { title, body }, signal);
      if (!signal.aborted) reload();
    });
  };
  return <Modal open showClose closeLabel={labels.close} title={zh ? "已保存的记忆" : "Saved memories"} onClose={() => { if (!busy && discard()) onClose(); }}>
    <div className="partner-memory">
      {error && <div role="alert">{error} <Button disabled={busy} onClick={() => {
        if (!discard()) return;
        reload();
      }}>{zh ? "重新载入" : "Reload"}</Button></div>}
      {selected ? <>
        <label>{zh ? "标题" : "Title"}<input ref={field} maxLength={100} disabled={busy} value={title} onChange={event => setTitle(event.target.value)} /></label>
        <label>{zh ? "内容" : "Memory"}<textarea rows={10} disabled={busy} value={body} onChange={event => setBody(event.target.value)} /></label>
        <div className="partner-memory__actions">
          <Button disabled={busy || !dirty || !title.trim() || !body.trim()} onClick={() => change(false)}>{zh ? "保存" : "Save"}</Button>
          <Button disabled={busy} onClick={() => { if (discard()) { setSelected(undefined); setError(""); } }}>{zh ? "返回" : "Back"}</Button>
          <Button disabled={busy} tone="danger" onClick={() => change(true)}>{zh ? "删除" : "Delete"}</Button>
        </div>
      </> : scopes?.length === 0 ? <p role="status">{labels.empty}</p> : <>
        <label>{zh ? "记忆范围" : "Memory scope"}<select disabled={busy} value={targetId} onChange={event => {
          setTargetId(event.target.value); setQuery(""); setError("");
        }}>{scopes?.map(item => <option key={item.targetId ?? ""} value={item.targetId ?? ""}>
          {item.targetId ? item.displayName : zh ? "关于你" : "About you"} · {item.count}
        </option>)}</select></label>
        <label>{labels.search}<input ref={field} type="search" maxLength={200} disabled={busy} value={query} onChange={event => {
          setQuery(event.target.value); setError("");
        }} /></label>
        {!error && entries === undefined && <p role="status">{labels.loading}</p>}
        {entries && !groups.length && <p role="status">{query.trim() ? labels.noResults : labels.empty}</p>}
        {groups.map(({ kind, items }) => <section key={kind} aria-label={labels[kind]}>
          <h3>{labels[kind]} <span>{items.length}</span></h3>
          <ul className="partner-memory__list">{items.map(entry => <li key={entry.entryId}>
            <button type="button" disabled={busy} onClick={() => open(entry.entryId)}
              ref={node => { if (node) rows.current.set(entry.entryId, node); else rows.current.delete(entry.entryId); }}>
              <span><strong>{entry.title}</strong><span>{entry.description}</span></span>
            </button>
          </li>)}</ul>
        </section>)}
      </>}
    </div>
  </Modal>;
}
