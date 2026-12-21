import { useRef, useState, type JSX } from "react";
import { MAX_PROVIDER_SHARE_NOTE_LENGTH, normalizeProviderShareNote } from "@joko/contracts";
import { Button, Modal } from "./ui.js";

export function ProviderShareNoteEditor({ name, note, disabled, language, onSave }: {
  readonly name: string;
  readonly note: string;
  readonly disabled: boolean;
  readonly language?: string | undefined;
  readonly onSave: (note: string) => Promise<boolean>;
}): JSX.Element {
  const zh = language?.startsWith("zh");
  const [draft, setDraft] = useState<string>(), [failed, setFailed] = useState(false), [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const label = note ? (zh ? "编辑备注" : "Edit note") : (zh ? "添加备注" : "Add note");
  const cancel = zh ? "取消" : "Cancel";
  const close = () => { if (!saving) setDraft(undefined); };
  const save = async () => {
    if (draft === undefined || disabled || saving) return;
    const text = normalizeProviderShareNote(draft);
    if (text === note) { close(); return; }
    setSaving(true); setFailed(false);
    try {
      if (await onSave(text)) setDraft(undefined);
      else setFailed(true);
    } catch { setFailed(true); }
    finally { setSaving(false); }
  };
  return <>
    <Button disabled={disabled} onClick={() => { setFailed(false); setDraft(note); }}>{label}</Button>
    <Modal open={draft !== undefined} title={label} description={name} onClose={close} size="small"
      initialFocus={() => input.current} closeLabel={cancel}>
      <form className="provider-share-note" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>{zh ? "私有备注" : "Private note"}
          <input ref={input} value={draft ?? ""} maxLength={MAX_PROVIDER_SHARE_NOTE_LENGTH} autoComplete="off" disabled={saving}
            onChange={event => { setDraft(event.currentTarget.value); setFailed(false); }} />
        </label>
        <small>{zh ? "仅自己可见，最多 80 个字符。留空保存可清除备注。" : "Private to this account. Up to 80 characters. Save a blank note to clear it."}</small>
        {failed && <p role="alert">{zh ? "未能确认保存结果，请刷新后重试。" : "Could not confirm the saved note. Refresh and try again."}</p>}
        <div><Button disabled={saving} onClick={close}>{cancel}</Button>
          <Button type="submit" tone="primary" disabled={disabled || saving}>{zh ? "保存备注" : "Save note"}</Button></div>
      </form>
    </Modal>
  </>;
}
