import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { timestampDate } from "@bufbuild/protobuf/wkt";
import remarkGfm from "remark-gfm";
import { partnerMemoryMessages, savedMemoryDraftKey, SavedMemoryEditor, validMemoryDraft, type SavedMemoryEntry, type SavedMemoryScope } from "@joko/contracts";
import type { SavedMemoryApi } from "../saved-memory.js";
import { Button, Modal } from "./ui.js";
import { TimelineMarkdownDocument } from "./TimelineMarkdownDocument.js";

const memoryKinds = ["user", "feedback", "project", "reference"] as const;
const markdownPlugins = [remarkGfm];
const safeUrl = (url: string) => /^(?:https?:\/\/|mailto:|#)/iu.test(url) ? url : "";
const components = { img: ({ alt }: { alt?: string }) => <span>{alt}</span> };
const idle = () => undefined;
const unselected = () => idle;

interface SavedMemoryDialogProps {
  api: SavedMemoryApi; zh: boolean; enabled?: boolean; onClose(): void;
  ownerDocument?: Document;
  initial?: { scope: SavedMemoryScope; detail: SavedMemoryEntry };
}

export function SavedMemoryDialog(props: SavedMemoryDialogProps) {
  // Settings keys the modal by connection. A replaced API on that same connection
  // must also retire the whole editor, including its search text and pending reads.
  const [owner, setOwner] = useState(props.api);
  useLayoutEffect(() => setOwner(props.api), [props.api]);
  return owner === props.api ? <SavedMemoryBrowser {...props} /> : null;
}

function SavedMemoryBrowser({ api, zh, enabled, onClose, initial, ownerDocument }: SavedMemoryDialogProps) {
  const labels = partnerMemoryMessages(zh ? "zh-CN" : "en");
  const updated = (entry: SavedMemoryEntry) => {
    const when = entry.updatedAt && timestampDate(entry.updatedAt);
    return when && Number.isFinite(when.getTime()) ? <time dateTime={when.toISOString()}>{when.toLocaleString(zh ? "zh-CN" : "en")}</time> : null;
  };
  const [scopes, setScopes] = useState<readonly SavedMemoryScope[]>();
  const [targetId, setTargetId] = useState(initial?.scope.targetId ?? "");
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState<{
    scope: SavedMemoryScope; query: string; entries: readonly SavedMemoryEntry[];
  }>();
  const [selected, setSelected] = useState<SavedMemoryEntry | undefined>(initial?.detail);
  const [editor, setEditor] = useState<SavedMemoryEditor>(), [confirmDelete, setConfirmDelete] = useState(false);
  const editing = useSyncExternalStore<ReturnType<SavedMemoryEditor["snapshot"]> | undefined>(editor?.subscribe ?? unselected, editor?.snapshot ?? idle);
  useLayoutEffect(() => editor?.activate(), [editor]);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [refresh, setRefresh] = useState(0);
  const [contentVersion, setContentVersion] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const previous = useRef<SavedMemoryEntry | undefined>(undefined);
  // A directory can coalesce linked worktrees under another representative.
  // Keep the original revision for edits opened directly from a turn.
  const directoryScope = scopes?.find(item => (item.targetId ?? "") === targetId);
  const scope = refresh === 0 && initial && selected?.entryId === initial.detail.entryId
    ? initial.scope : directoryScope;
  const projectPath = scope?.projectPath ?? (scope && directoryScope && scope.targetId === directoryScope.targetId
    && scope.targetRevision === directoryScope.targetRevision ? directoryScope.projectPath : undefined);
  // Never show a previous project's rows or counts while the new query is pending.
  const entries = loaded && loaded.scope === scope && loaded.query === query ? loaded.entries : undefined;
  const groups = memoryKinds.map(kind => ({ kind, items: entries?.filter(entry => entry.kind === kind) ?? [] }))
    .filter(group => group.items.length > 0);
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
  }, [api, scope, query, contentVersion]);
  useLayoutEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (busy) return;
    const origin = previous.current;
    previous.current = selected;
    if (selected) {
      if (editor) field.current?.focus();
      else detailTitle.current?.focus();
      return;
    }
    if (!origin) return;
    const row = origin && rows.current.get(origin.entryId);
    (row ?? field.current)?.focus();
  }, [busy, selected, editor]);

  const reload = () => {
    setSelected(undefined); setEditor(undefined); setConfirmDelete(false); setLoaded(undefined); setScopes(undefined); setError(""); setRefresh(value => value + 1);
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
    if (api.drafts) await api.drafts.beforeOpen(savedMemoryDraftKey(current, id), signal);
    const [entry] = await api.browse(current, { case: "entryId", value: id }, signal);
    if (signal.aborted || !entry) return;
    setSelected(entry); setEditor(undefined); setConfirmDelete(false);
  });
  const remove = () => {
    if (!selected || !confirmDelete || editor) return;
    void act(async (current, signal) => {
      await api.change(current, selected, undefined, signal);
      api.drafts?.forget(savedMemoryDraftKey(current, selected.entryId));
      if (!signal.aborted) reload();
    });
  };
  const leave = async (close: boolean) => {
    if (busy || editing?.composing) return;
    if (editor) {
      const saved = await editor.save();
      if (!editor.active || editor.snapshot().composing || !saved && !window.confirm(labels.discardBody)) return;
      if (!saved) editor.discard();
      const next = editor.snapshot().latest ?? editor.snapshot().entry;
      if (next.revision !== selected?.revision) setContentVersion(version => version + 1);
      setSelected(next); setEditor(undefined); setError("");
    }
    if (close) onClose();
  };
  const composition = {
    onCompositionStart: () => editor?.compose(true),
    onCompositionEnd: () => editor?.compose(false)
  };
  return <Modal open showClose ownerDocument={ownerDocument} closeLabel={labels.close} title={zh ? "已保存的记忆" : "Saved memories"} onClose={() => { void leave(true); }}>
    <div className="partner-memory">
      {enabled === false && <p className="memory-settings__notice">{labels.disabled}</p>}
      {projectPath && <p className="saved-memory__path" dir="auto">{projectPath}</p>}
      {error && !editor && <div role="alert">{error} <Button disabled={busy} onClick={reload}>{zh ? "重新载入" : "Reload"}</Button></div>}
      {selected && !editing ? <>
        <h3 ref={detailTitle} tabIndex={-1}>{selected.title}</h3>
        <div className="saved-memory__meta">{memoryKinds.filter(kind => kind === selected.kind).map(kind => labels[kind])} {updated(selected)}</div>
        <div className="partner-memory__body markdown-body"><TimelineMarkdownDocument skipHtml remarkPlugins={markdownPlugins}
          components={components} urlTransform={safeUrl}>{selected.body}</TimelineMarkdownDocument></div>
        {confirmDelete ? <div role="group" aria-label={labels.remove}>
          <p>{zh ? `删除“${selected.title}”？` : `Delete “${selected.title}”?`}</p>
          <div className="partner-memory__actions">
            <Button autoFocus disabled={busy} onClick={() => setConfirmDelete(false)}>{labels.cancel}</Button>
            <Button tone="danger" disabled={busy} onClick={remove}>{labels.confirm}</Button>
          </div>
        </div> : <div className="partner-memory__actions">
          <Button disabled={busy || !scope} onClick={() => { if (scope) setEditor(new SavedMemoryEditor(api, scope, selected)); }}>{labels.edit}</Button>
          <Button disabled={busy} onClick={() => { setSelected(undefined); setError(""); }}>{labels.back}</Button>
          <Button disabled={busy} tone="danger" onClick={() => setConfirmDelete(true)}>{labels.remove}</Button>
        </div>}
      </> : editor && editing ? <>
        {editing.restored && <p role="status">{zh ? "已恢复未保存的记忆草稿。" : "Restored your unsaved memory draft."}</p>}
        {editing.latest && <div role="alert">
          <p>{labels.changed}</p>
          <strong>{editing.latest.title}</strong> {updated(editing.latest)}
          <pre className="partner-memory__body">{editing.latest.body}</pre>
          <div className="partner-memory__actions">
            <Button disabled={editing.saving || editing.composing} onClick={() => editor.useLatest()}>{labels.useLatest}</Button>
            <Button disabled={editing.saving || editing.composing || !validMemoryDraft(editing.draft)}
              onClick={() => void editor.keepMine()}>{labels.keepMine}</Button>
          </div>
        </div>}
        <label>{labels.titleField}<input ref={field} maxLength={100} {...composition}
          value={editing.draft.title} onChange={event => editor.change({ title: event.target.value })} /></label>
        <label>{labels.bodyField}<textarea rows={10} {...composition}
          value={editing.draft.body} onChange={event => editor.change({ body: event.target.value })} /></label>
        {!editing.composing && !validMemoryDraft(editing.draft) && <p role="alert">{labels.invalid}</p>}
        {editing.failure !== undefined && <p role="alert">{describe(editing.failure)}</p>}
        {editing.saving ? <p role="status">{zh ? "正在保存…" : "Saving…"}</p> : editing.saved && <p role="status">{labels.saved}</p>}
        <div className="partner-memory__actions">
          <Button disabled={editing.saving || editing.composing || !!editing.latest || !editor.dirty || !validMemoryDraft(editing.draft)}
            onClick={() => void editor.save()}>{zh ? "保存" : "Save"}</Button>
          <Button disabled={editing.composing || editing.saving} onClick={() => void leave(false)}>{labels.back}</Button>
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
              {updated(entry)}
            </button>
          </li>)}</ul>
        </section>)}
      </>}
    </div>
  </Modal>;
}
