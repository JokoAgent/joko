import { createContext, useContext, useEffect, useRef, useState } from "react";
import { create } from "@bufbuild/protobuf";
import { TaskArchiveSettingsSchema, type TaskArchiveState, type GetTaskArchivePreviewResponse } from "@joko/contracts";
import type { TaskArchivePort } from "@joko/connection-transport";
import { randomUuid } from "../web-crypto.js";
import type { Translator } from "./types.js";
import { Button, SelectControl, SwitchControl } from "./ui.js";

export interface TaskArchiveOwner {
  owner: string; port: TaskArchivePort; generation: bigint; state: TaskArchiveState; chinese: boolean;
}
export const TaskArchiveContext = createContext<TaskArchiveOwner | undefined>(undefined);

export function TaskArchiveSettings({ t }: { t: Translator }) {
  const scope = useContext(TaskArchiveContext);
  if (!scope?.state.settings) return null;
  return <ArchiveForm key={scope.owner} {...scope} title={t("settings.taskArchiveTitle")} />;
}

function ArchiveForm({ port, generation, state, chinese: zh, title }: TaskArchiveOwner & { title: string }) {
  const { enabled, days } = state.settings!;
  const presets = [7, 14, 30];
  const [custom, setCustom] = useState(!presets.includes(days));
  const [text, setText] = useState(String(days));
  const value = Number(text);
  const valid = /^[0-9]{1,3}$/u.test(text) && Number.isInteger(value) && value >= 1 && value <= 365;
  const [preview, setPreview] = useState<GetTaskArchivePreviewResponse>();
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => { setCustom(![7, 14, 30].includes(days)); setText(String(days)); }, [days, state.revision]);
  useEffect(() => {
    setPreview(undefined); setUnavailable(false);
    if (!enabled || !valid) return;
    const abort = new AbortController();
    let failures = 0;
    const refresh = async () => {
      try {
        const result = await port.preview(generation, value, abort.signal);
        if (abort.signal.aborted || result.state?.revision !== state.revision) return;
        setPreview(result); setUnavailable(false); failures = 0;
        if (!result.protectionReady) timer = setTimeout(refresh, 3000);
      } catch {
        if (abort.signal.aborted) return;
        if (++failures < 3) timer = setTimeout(refresh, 800);
        else setUnavailable(true);
      }
    };
    let timer = setTimeout(refresh, 200);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [generation, port, value, valid, enabled, state.revision, state.lastCheckAtMs, state.notice?.batchId]);
  const save = async (next?: { enabled: boolean; days: number }) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(false);
    try {
      const result = await port.control(generation, state.revision, randomUuid(), next
        ? { case: "update", value: create(TaskArchiveSettingsSchema, next) } : { case: "reset", value: true });
      if (!result.state?.settings) throw new Error("Missing archive receipt.");
      const applied = result.state.settings.days;
      setCustom(!presets.includes(applied)); setText(String(applied));
    } catch { setError(true); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const last = state.lastCheckAtMs === undefined ? undefined : new Date(Number(state.lastCheckAtMs)).toLocaleString(zh ? "zh-CN" : "en");
  const count = !enabled ? (zh ? "自动归档已关闭" : "Automatic archiving is off")
    : !valid ? (zh ? "请输入 1 至 365 之间的整数" : "Enter a whole number from 1 to 365")
    : unavailable ? (zh ? "无法预览，请重新打开设置。" : "Reopen settings to retry the preview.")
    : !preview ? (zh ? "正在计算…" : "Checking…")
    : !preview.protectionReady ? (zh ? "等待各端确认查看中和有草稿的任务，暂不归档。" : "Paused while devices confirm open tasks and drafts.")
    : zh ? `可归档 ${preview.candidateCount} 个，保留 ${preview.keptCount} 个`
      : `${preview.candidateCount} eligible · ${preview.keptCount} kept`;
  const label = zh ? "闲置天数" : "Days idle";
  return <section className="settings-card task-archive-settings" aria-label={title} aria-busy={busy} data-testid="task-archive-settings">
    <div className="setting-row"><div><strong>{title}</strong><span>{zh
      ? "每天检查一次。置顶、查看中、有草稿或仍有工作的任务会保留。伙伴新建且你未接手的任务最多闲置 2 天。"
      : "Checked daily. Pinned, open and busy tasks and those with drafts stay active. Tasks created by a Partner use up to 2 days until you take over."}</span></div>
      <SwitchControl aria-label={title} checked={enabled} disabled={busy || !enabled && !valid}
        onChange={event => void save({ enabled: event.target.checked, days: valid ? value : days })} />
    </div>
    <div className="setting-row"><div><strong>{label}</strong><span role="status">{count}</span>
      {last && <span>{zh ? "上次检查 " : "Last checked "}{last}</span>}</div>
      <SelectControl aria-label={label} disabled={busy} value={custom ? "custom" : String(days)} onChange={event => {
        const next = event.target.value;
        if (next === "custom") { setCustom(true); return; }
        void save({ enabled, days: Number(next) });
      }}>
        {presets.map(day => <option key={day} value={day}>{zh ? day + " 天" : day + " days"}</option>)}
        <option value="custom">{zh ? "自定义" : "Custom"}</option>
      </SelectControl>
    </div>
    {custom && <form className="setting-row" onSubmit={event => {
      event.preventDefault(); if (valid && value !== days) void save({ enabled, days: value });
    }}>
      <label>{zh ? "自定义天数" : "Custom days"} <input className="task-archive-days" inputMode="numeric"
        value={text} onChange={event => setText(event.target.value)} aria-invalid={!valid} maxLength={3} disabled={busy} /></label>
      <Button type="submit" disabled={!valid || value === days || busy}>{zh ? "保存" : "Save"}</Button>
    </form>}
    <div className="setting-row"><div><span>{zh ? "恢复任务后，完整保留期会重新开始。" : "Restoring a task restarts its full idle period."}</span></div>
      <Button disabled={busy || enabled && days === 7 && !custom} onClick={() => void save()}>{zh ? "恢复默认" : "Reset to defaults"}</Button>
    </div>
    {error && <div role="alert" className="setting-row">{zh ? "未能确认设置，请核对后重试。" : "Could not confirm settings. Review them and try again."}</div>}
  </section>;
}

export function TaskArchiveNotice() {
  const scope = useContext(TaskArchiveContext);
  if (!scope?.state.notice) return null;
  return <UndoNotice key={scope.owner + scope.state.notice.batchId} {...scope} />;
}

function UndoNotice({ state, port, generation, chinese: zh }: TaskArchiveOwner) {
  const { batchId, count, remainingMs } = state.notice!;
  const [dismissed, setDismissed] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const request = useRef<string | undefined>(undefined), flight = useRef(false);
  useEffect(() => {
    const timeout = setTimeout(() => setDismissed(true), remainingMs);
    return () => clearTimeout(timeout);
  }, [remainingMs]);
  if (dismissed || !remainingMs) return null;
  const undo = async () => {
    if (flight.current) return;
    flight.current = true; setBusy(true); setError(false);
    try {
      await port.control(generation, state.revision, request.current ??= randomUuid(), { case: "undoBatchId", value: batchId });
      setDismissed(true);
    } catch { setError(true); }
    finally { setBusy(false); flight.current = false; }
  };
  return <div className="task-archive-notice" role="status">
    <span>{error ? (zh ? "无法确认撤回，请重试。" : "Could not confirm undo. Try again.")
      : zh ? `已自动归档 ${count} 个闲置任务` : `Archived ${count} idle ${count === 1 ? "task" : "tasks"}`}</span>
    <Button disabled={busy} onClick={() => void undo()}>{zh ? "撤回" : "Undo"}</Button>
    <Button disabled={busy} onClick={() => setDismissed(true)}>{zh ? "关闭" : "Dismiss"}</Button>
  </div>;
}
