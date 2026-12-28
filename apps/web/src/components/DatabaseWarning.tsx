import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { DatabaseWarningPolicy, DatabaseWarningPort, DatabaseWarningSnapshot } from "@joko/connection-transport";
import { useDesktopUpdateBannerDismiss, useDesktopUpdateStatus } from "../desktop-update.js";
import { randomUuid } from "../web-crypto.js";
import type { Translator } from "./types.js";
import { Button, SwitchControl, formatBytes } from "./ui.js";

interface WarningOwner {
  owner: string; port: DatabaseWarningPort; generation: bigint; state: DatabaseWarningSnapshot;
  chinese: boolean; open(): void;
}
export const DatabaseWarningContext = createContext<WarningOwner | undefined>(undefined);
export const useDatabaseWarningAvailable = () => useContext(DatabaseWarningContext) !== undefined;

const GiB = 1024 ** 3;
const failed = (zh: boolean) => zh ? "未能确认设置，请核对后重试。" : "Could not confirm settings. Review them and try again.";

export function DatabaseWarningBanner({ collapsed, t }: { collapsed: boolean; t: Translator }) {
  const scope = useContext(DatabaseWarningContext);
  if (!scope || collapsed || scope.state.disabled || scope.state.bytes === undefined
    || scope.state.bytes <= BigInt(Math.floor(scope.state.thresholdGiB * GiB))) return null;
  return <Reminder key={scope.owner} {...scope} title={t("settings.databaseWarning")} />;
}

function Reminder({ generation, state, port, open, chinese: zh, title }: WarningOwner & { title: string }) {
  const update = useDesktopUpdateStatus(), dismissal = useDesktopUpdateBannerDismiss();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const [hiddenThrough, setHiddenThrough] = useState(-1n);
  if (state.revision <= hiddenThrough || !dismissal.dismissed && (update?.status === "ready" || update?.status === "superseding")) return null;
  const disable = async () => {
    if (busy) return;
    setBusy(true); setError(false);
    try {
      const confirmed = await port.control(generation, state.revision, randomUuid(), { disabled: true });
      if (confirmed.state.disabled) setHiddenThrough(confirmed.state.revision);
      else setError(true);
    } catch { setError(true); }
    finally { setBusy(false); }
  };
  const size = formatBytes(Number(state.bytes));
  return <section className="database-warning-banner" role="status" aria-label={title}>
    <strong>{title}</strong>
    <span>{zh ? `这台电脑启动时的数据库大小为 ${size}，超过 ${state.thresholdGiB} GiB。`
      : `At startup, this computer’s database was ${size}, above the ${state.thresholdGiB} GiB threshold.`}</span>
    {error && <span role="alert">{failed(zh)}</span>}
    <div><Button tone="ghost" disabled={busy} onClick={() => void disable()}>{zh ? "关闭提醒" : "Disable warning"}</Button>
      <Button onClick={open}>{zh ? "存储管理" : "Manage storage"}</Button></div>
  </section>;
}

export function DatabaseWarningSettings({ t }: { t: Translator }) {
  const scope = useContext(DatabaseWarningContext);
  return scope ? <WarningForm key={scope.owner} {...scope} title={t("settings.databaseWarning")} /> : null;
}

function WarningForm({ generation, state, port, chinese: zh, title }: WarningOwner & { title: string }) {
  // The sidebar uses the startup reading. Only this form requests a current measurement.
  const [measured, setMeasured] = useState<DatabaseWarningSnapshot>();
  const current = measured && measured.revision >= state.revision ? measured : state;
  const latest = useRef(current); latest.current = current;
  const [draft, setDraft] = useState<{ text: string; base: bigint; version: number }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const [reading, setReading] = useState(false), [readFailed, setReadFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const reads = useRef(0), edits = useRef(0), scheduled = useRef(0);
  const pending = useRef(Promise.resolve()), lifetime = useRef<object | undefined>(undefined);
  const ownEdits = useRef<{ first: bigint; last: bigint } | undefined>(undefined);
  const accept = (snapshot: DatabaseWarningSnapshot) => {
    if (snapshot.revision < latest.current.revision) return;
    latest.current = snapshot;
    setMeasured(snapshot); setReadFailed(false);
  };
  useEffect(() => {
    lifetime.current = {};
    return () => { lifetime.current = undefined; };
  }, []);
  useEffect(() => {
    const stop = new AbortController(), ticket = ++reads.current;
    setReading(true); setReadFailed(false);
    void port.measure(generation, stop.signal).then(result => {
      if (!stop.signal.aborted && ticket === reads.current) accept(result);
    }).catch(() => {
      if (!stop.signal.aborted && ticket === reads.current) setReadFailed(true);
    }).finally(() => {
      if (!stop.signal.aborted && ticket === reads.current) setReading(false);
    });
    return () => stop.abort();
  }, [generation, port, refresh, state.revision]);

  const save = (patch?: Partial<DatabaseWarningPolicy>, base = current.revision) => {
    const owner = lifetime.current, edit = edits.current;
    const blockControls = patch?.thresholdGiB === undefined;
    if (!owner || busy) return;
    if (blockControls) setBusy(true);
    // A blur may queue immediately before the switch or reset. Advance only
    // through our own confirmed revisions, never through an edit by another device.
    pending.current = pending.current.then(async () => {
      if (lifetime.current !== owner) return;
      setError(false);
      const chain = ownEdits.current;
      const expected = chain && base >= chain.first && base <= chain.last ? chain.last : base;
      try {
        if (latest.current.revision !== expected) throw new Error("Settings changed.");
        const saved = await port.control(generation, expected, randomUuid(), patch);
        if (lifetime.current !== owner) return;
        accept(saved.state);
        if (saved.committedRevision !== latest.current.revision) throw new Error("Settings changed.");
        ownEdits.current = { first: chain?.last === expected ? chain.first : expected, last: saved.committedRevision };
      } catch {
        if (lifetime.current !== owner) return;
        setError(true); setRefresh(value => value + 1);
      } finally {
        if (lifetime.current === owner) {
          if (edits.current === edit && patch?.disabled === undefined) setDraft(undefined);
          if (blockControls) setBusy(false);
        }
      }
    });
  };

  const value = Number(draft?.text ?? current.thresholdGiB);
  const valid = Number.isFinite(value) && value >= 1 && value <= 1024;
  const commit = () => {
    if (!draft || !valid || scheduled.current === draft.version) return;
    scheduled.current = draft.version;
    save({ thresholdGiB: value }, draft.base);
  };
  const label = zh ? "提醒阈值（GiB）" : "Warning threshold (GiB)";
  const disable = zh ? "关闭数据库大小提醒" : "Disable database size warning";
  const size = !readFailed && measured?.bytes !== undefined ? formatBytes(Number(measured.bytes)) : undefined;
  return <section className="settings-card database-warning-settings" aria-label={title} aria-busy={busy} id="settings-database-warning">
    <div className="setting-row"><div><strong>{title}</strong>
      <span role="status">{reading ? (zh ? "正在测量…" : "Measuring…") : size
        ? (zh ? `当前数据库大小为 ${size}` : `Current database size is ${size}`)
        : (zh ? "无法测量当前数据库大小" : "Current database size unavailable")}</span></div>
      <Button disabled={reading || busy} onClick={() => setRefresh(count => count + 1)}>{zh ? "重新测量" : "Measure again"}</Button>
    </div>
    <div className="setting-row"><div><strong>{label}</strong>
      <span>{zh ? "这台电脑启动时，数据库超过阈值就会在侧栏提醒。默认 10 GiB。"
        : "Show a sidebar warning at startup when this computer’s database exceeds the threshold. The default is 10 GiB."}</span>
      {!valid && <span role="alert">{zh ? "请输入 1 至 1024 之间的数字。" : "Enter a number from 1 to 1024."}</span>}</div>
      <input type="number" className="database-warning-input" aria-label={label} aria-invalid={!valid} min={1} max={1024} step="any"
        disabled={busy} value={draft?.text ?? String(current.thresholdGiB)}
        onChange={event => {
          setError(false);
          setDraft({ text: event.target.value, base: draft?.base ?? current.revision, version: ++edits.current });
        }}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } }}
        onBlur={commit} />
    </div>
    <div className="setting-row"><div><strong>{disable}</strong>
      <span>{zh ? "此设置影响连接到这台电脑的所有窗口。" : "This setting applies to all windows connected to this computer."}</span></div>
      <SwitchControl aria-label={disable} checked={current.disabled} disabled={busy}
        onChange={event => save({ disabled: event.target.checked })} />
    </div>
    <div className="setting-row"><div><span>{zh ? "恢复默认阈值并开启提醒。" : "Restore the default threshold and enable warnings."}</span></div>
      <Button disabled={busy || !draft && !current.disabled && current.thresholdGiB === 10}
        onClick={() => save()}>{zh ? "恢复默认" : "Reset to defaults"}</Button></div>
    {error && <div role="alert" className="setting-row">{failed(zh)}</div>}
  </section>;
}
