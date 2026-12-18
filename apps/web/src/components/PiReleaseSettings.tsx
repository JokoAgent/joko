import { useEffect, useRef, useState } from "react";
import { Code, ConnectError } from "@connectrpc/connect";
import { PiReleasePhase, type PiReleaseState } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { Button, Modal, Pill } from "./ui.js";

export function PiReleaseSettings({ api, chinese }: {
  readonly api: NonNullable<AppController["piReleases"]>;
  readonly chinese: boolean;
}) {
  const [state, setState] = useState<PiReleaseState>();
  const [open, setOpen] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState("");
  const [published, setPublished] = useState<readonly string[]>([]);
  const [confirmed, setConfirmed] = useState<{ version: string; revision: bigint }>();
  const lifetime = useRef<AbortController | undefined>(undefined);
  const pending = useRef(false);
  const text = (en: string, zh: string) => chinese ? zh : en;

  useEffect(() => {
    const owner = new AbortController();
    lifetime.current = owner;
    const refresh = async () => {
      try {
        const next = await api.state(owner.signal);
        if (!owner.signal.aborted && !pending.current) setState(next);
      } catch (reason) {
        if (owner.signal.aborted) return;
        if (ConnectError.from(reason).code === Code.Unimplemented) setUnsupported(true);
      }
    };
    void refresh();
    const timer = window.setInterval(() => { if (!pending.current) void refresh(); }, 4_000);
    window.addEventListener("focus", refresh);
    return () => { owner.abort(); window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [api]);

  const run = async (label: string, effect: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await effect(signal); }
    catch { if (!signal.aborted) setError(label); }
    finally { pending.current = false; if (!signal.aborted) setBusy(false); }
  };

  const check = () => run(text("Could not check published Pi versions.", "无法检查已发布的 Pi 版本。"), async signal => {
    const [releases, live] = await Promise.all([api.check(signal), api.state(signal)]);
    if (signal.aborted) return;
    setPublished(releases.publishedVersions);
    setState(live);
    setVersion(value => value || releases.latestVersion || live.bundledVersion);
  });

  const select = (choice: { version: string; revision: bigint }) => run(
    text("The Pi version could not be confirmed. Refresh this node before trying again.", "无法确认 Pi 版本。请刷新此节点后重试。"), async signal => {
      try {
        const result = await api.select(choice.version, choice.revision, signal);
        if (!signal.aborted) { setState(result); setConfirmed(undefined); }
      } catch (reason) {
        if (signal.aborted) return;
        const live = await api.state(signal).catch(() => undefined);
        if (signal.aborted) return;
        if (live) setState(live);
        setConfirmed(undefined);
        if (live?.selectedVersion !== choice.version || live.selectionInvalid) throw reason;
      }
    });

  if (unsupported) return null;
  const choices = [...new Set([...(state?.installedVersions ?? []), ...published])];
  const running = state?.phase === PiReleasePhase.DOWNLOADING || state?.phase === PiReleasePhase.VERIFYING;
  const selectable = Boolean(state && !state.managedExternally && !running && !busy && /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u.test(version));
  return <>
    <div className="setting-row"><div><strong>{text("Pi runtime", "Pi 运行时")}</strong>
      <span>{state?.restartRequired ? text(`Restart to use ${state.selectedVersion}.`, `重启后使用 ${state.selectedVersion}。`)
        : state?.managedExternally ? text("Managed by the service configuration.", "由服务配置管理。") : state?.currentVersion}</span></div>
      <Button onClick={() => {
        setOpen(true);
        void run(text("Could not read the node’s Pi version.", "无法读取此节点的 Pi 版本。"), async signal => {
          const live = await api.state(signal); if (!signal.aborted) setState(live);
        });
      }}>{text("Manage versions", "管理版本")}</Button></div>
    <Modal open={open} title={text("Pi versions", "Pi 版本")} closeLabel={text("Close", "关闭")} onClose={() => { setOpen(false); setConfirmed(undefined); }}>
      {state?.currentVersion && <p>{text("Running", "当前运行")} <Pill tone="neutral">{state.currentVersion}</Pill></p>}
      {state?.managedExternally && <p>{text("This node uses an externally configured Pi executable.", "此节点使用外部配置的 Pi 可执行文件。")}</p>}
      {state?.restartRequired && <p>{text(`Restart the Joko service to use ${state.selectedVersion}.`, `重启 Joko 服务后使用 ${state.selectedVersion}。`)}</p>}
      {state?.selectionInvalid && <p>{text("The selected release is unavailable. Choose a published or bundled version.", "所选版本已不可用，请选择发布版或内置版。")}</p>}
      {running && <p role="status">{text(`Installing Pi ${state?.installingVersion ?? ""}…`, `正在安装 Pi ${state?.installingVersion ?? ""}…`)}</p>}
      {error && <p role="alert">{error}</p>}
      {confirmed ? <>
        <p>{text(`Select Pi ${confirmed.version} for the next service restart?`, `下次服务重启时使用 Pi ${confirmed.version}？`)}</p>
        <Button onClick={() => setConfirmed(undefined)} disabled={busy}>{text("Cancel", "取消")}</Button>
        <Button onClick={() => void select(confirmed)} disabled={busy} tone="primary">{text("Install or switch", "安装或切换")}</Button>
      </> : <>
        <Button disabled={busy} onClick={() => void check()}>{text("Check published versions", "检查发布版本")}</Button>
        {state && !state.managedExternally && <>
          <label>{text("Version", "版本")} <input value={version} list="pi-published-versions" onChange={event => setVersion(event.target.value)} disabled={busy || running} /></label>
          <datalist id="pi-published-versions">{choices.map(choice => <option key={choice} value={choice}>{choice === state.bundledVersion ? text("Bundled", "内置") : undefined}</option>)}</datalist>
          <Button disabled={!selectable} onClick={() => setConfirmed({ version, revision: state.selectionRevision })}>{text("Select version", "选择版本")}</Button>
          <Button disabled={busy || running || state.bundledVersion === state.selectedVersion} onClick={() =>
            setConfirmed({ version: state.bundledVersion, revision: state.selectionRevision })}>{text("Restore bundled version", "恢复内置版本")}</Button>
        </>}
      </>}
    </Modal>
  </>;
}
