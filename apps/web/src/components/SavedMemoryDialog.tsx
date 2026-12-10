import { useEffect, useRef, useState } from "react";
import type { SavedMemoryEntry, SavedMemoryScope } from "@joko/contracts";
import type { SavedMemoryApi } from "../saved-memory.js";
import { Button, Modal } from "./ui.js";

export function SavedMemoryDialog({ api, zh, onClose }: { api: SavedMemoryApi; zh: boolean; onClose(): void }) {
  const [scopes, setScopes] = useState<readonly SavedMemoryScope[]>([]);
  const [targetId, setTargetId] = useState("");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<readonly SavedMemoryEntry[]>([]);
  const [selected, setSelected] = useState<SavedMemoryEntry>();
  const [title, setTitle] = useState(""), [body, setBody] = useState("");
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [refresh, setRefresh] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const scope = scopes.find(item => (item.targetId ?? "") === targetId);
  const dirty = selected && (title !== selected.title || body !== selected.body);
  const discard = () => !dirty || window.confirm(zh ? "放弃未保存的编辑？" : "Discard unsaved edits?");
  const describe = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);
  useEffect(() => {
    const abort = new AbortController();
    void api.scopes(abort.signal).then(result => {
      if (abort.signal.aborted) return;
      setScopes(result);
      setTargetId(id => result.some(item => (item.targetId ?? "") === id) ? id : "");
    }).catch(failure => { if (!abort.signal.aborted) setError(describe(failure)); });
    return () => abort.abort();
  }, [api, refresh]);
  useEffect(() => {
    const abort = new AbortController();
    setEntries([]);
    if (scope) void api.browse(scope, { case: "query", value: query }, abort.signal).then(result => {
      if (!abort.signal.aborted) setEntries(result);
    }).catch(failure => { if (!abort.signal.aborted) setError(describe(failure)); });
    return () => abort.abort();
  }, [api, scope, query]);
  useEffect(() => () => request.current?.abort(), []);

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
      if (!signal.aborted) { setSelected(undefined); setRefresh(value => value + 1); }
    });
  };
  return <Modal open showClose title={zh ? "已保存的记忆" : "Saved memories"} onClose={() => { if (!busy && discard()) onClose(); }}>
    <div className="partner-memory">
      {error && <div role="alert">{error} <Button disabled={busy} onClick={() => {
        if (!discard()) return;
        setSelected(undefined); setError(""); setRefresh(value => value + 1);
      }}>{zh ? "重新载入" : "Reload"}</Button></div>}
      {selected ? <>
        <label>{zh ? "标题" : "Title"}<input maxLength={100} disabled={busy} value={title} onChange={event => setTitle(event.target.value)} /></label>
        <label>{zh ? "内容" : "Memory"}<textarea rows={10} disabled={busy} value={body} onChange={event => setBody(event.target.value)} /></label>
        <div className="partner-memory__actions">
          <Button disabled={busy || !dirty || !title.trim() || !body.trim()} onClick={() => change(false)}>{zh ? "保存" : "Save"}</Button>
          <Button disabled={busy} onClick={() => { if (discard()) { setSelected(undefined); setError(""); } }}>{zh ? "返回" : "Back"}</Button>
          <Button disabled={busy} tone="danger" onClick={() => change(true)}>{zh ? "删除" : "Delete"}</Button>
        </div>
      </> : <>
        <label>{zh ? "记忆范围" : "Memory scope"}<select disabled={busy} value={targetId} onChange={event => {
          setTargetId(event.target.value); setQuery(""); setError("");
        }}>{scopes.map(item => <option key={item.targetId ?? ""} value={item.targetId ?? ""}>
          {item.targetId ? item.displayName : zh ? "关于你" : "About you"} · {item.count}
        </option>)}</select></label>
        <label>{zh ? "搜索记忆" : "Search memories"}<input type="search" maxLength={200} disabled={busy} value={query} onChange={event => setQuery(event.target.value)} /></label>
        {scope && !entries.length && <p>{zh ? "没有匹配的记忆" : "No matching memories"}</p>}
        <ul className="partner-memory__list">{entries.map(entry => <li key={entry.entryId}><button disabled={busy} onClick={() => open(entry.entryId)}>
          <span><strong>{entry.title}</strong><span>{entry.description}</span></span>
        </button></li>)}</ul>
      </>}
    </div>
  </Modal>;
}
