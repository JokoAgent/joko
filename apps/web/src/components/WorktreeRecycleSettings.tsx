import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { AppController } from "../controller.js";
import type { WorktreeRecycleRecordView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Pill, Spinner, cx } from "./ui.js";

export function isPassiveWorktreeRecycleRow(row: WorktreeRecycleRecordView): boolean {
  return row.state === "waiting" && row.reason === "inUse";
}

export function WorktreeRecycleSettings({ controller, t }: { readonly controller: AppController; readonly t: Translator }): JSX.Element {
  const owner = JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId, controller.state.activeProfile?.origin]);
  return <WorktreeRecycleOwned key={owner} controller={controller} t={t} />;
}

function WorktreeRecycleOwned({ controller, t }: { readonly controller: AppController; readonly t: Translator }): JSX.Element {
  const [rows, setRows] = useState<readonly WorktreeRecycleRecordView[]>(), [error, setError] = useState<"load" | "action">();
  const [busy, setBusy] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const connected = controller.state.ready && controller.state.connectionState === "connected";
  const scope = useRef<AbortController | undefined>(undefined), loading = useRef(false), refreshQueued = useRef(false), controlBusy = useRef(false);
  const port = useRef(controller); port.current = controller;
  const refresh = useCallback(async (): Promise<void> => {
    const signal = scope.current?.signal;
    if (signal === undefined || signal.aborted) return;
    if (loading.current) { refreshQueued.current = true; return; }
    loading.current = true;
    try { const result = await port.current.listWorktreeRecycleStatus(signal); if (!signal.aborted) { setRows(result); setError(undefined); } }
    catch { if (!signal.aborted) setError("load"); }
    finally { loading.current = false; if (refreshQueued.current) { refreshQueued.current = false; void refresh(); } }
  }, []);
  useLayoutEffect(() => {
    const next = new AbortController(); scope.current = next;
    setRows(undefined); setError(undefined); setBusy(false); setDetailsOpen(false);
    if (connected) void refresh();
    else next.abort();
    return () => { next.abort(); if (scope.current === next) scope.current = undefined; refreshQueued.current = false; };
  }, [connected, refresh]);
  useEffect(() => { const onFocus = (): void => { void refresh(); }; window.addEventListener("focus", onFocus); return () => window.removeEventListener("focus", onFocus); }, [refresh]);

  const actionableRows = useMemo(() => (rows ?? []).filter((row) => !isPassiveWorktreeRecycleRow(row)), [rows]);
  const passiveWaitCount = (rows?.length ?? 0) - actionableRows.length;
  const retryableRows = useMemo(() => actionableRows.filter((row) => row.state !== "kept"), [actionableRows]);
  const hasAttentionTone = actionableRows.some((row) => row.state === "paused" || row.reason === "failed" || row.reason === "integrity" || row.reason === "storage" || row.reason === "identity");
  useEffect(() => {
    if (actionableRows.length === 0) setDetailsOpen(false);
  }, [actionableRows.length]);

  const control = async (row: WorktreeRecycleRecordView, action: "retry" | "keep"): Promise<void> => {
    const signal = scope.current?.signal;
    if (signal === undefined || signal.aborted || controlBusy.current) return;
    controlBusy.current = true; setBusy(true); setError(undefined);
    try {
      const result = await port.current.controlWorktreeRecycle({ id: row.id, generation: row.generation }, action, signal);
      if (signal.aborted) return;
      setRows((current) => current?.flatMap((record) => record.id !== row.id ? [record] : result === undefined ? [] : [result]));
      await refresh();
    } catch { if (!signal.aborted) setError("action"); }
    finally { controlBusy.current = false; if (!signal.aborted) setBusy(false); }
  };

  const retryAll = async (): Promise<void> => {
    const signal = scope.current?.signal;
    if (signal === undefined || signal.aborted || controlBusy.current || retryableRows.length === 0) return;
    controlBusy.current = true; setBusy(true); setError(undefined);
    let anyFailed = false;
    try {
      for (const row of retryableRows) {
        if (signal.aborted) return;
        try {
          const result = await port.current.controlWorktreeRecycle({ id: row.id, generation: row.generation }, "retry", signal);
          if (signal.aborted) return;
          setRows((current) => current?.flatMap((record) => record.id !== row.id ? [record] : result === undefined ? [] : [result]));
        } catch {
          anyFailed = true;
        }
      }
      if (!signal.aborted) {
        await refresh();
        if (anyFailed) setError("action");
      }
    } finally {
      controlBusy.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  return <section className="settings-card worktree-recycle" aria-labelledby="worktree-recycle-title">
    <div className="setting-row worktree-recycle__header">
      <div>
        <div className="worktree-recycle__title-row">
          <h3 id="worktree-recycle-title">{t("worktreeRecycle.title")}</h3>
          {actionableRows.length > 0 && <Pill tone={hasAttentionTone ? "warning" : "neutral"}>{t("worktreeRecycle.pendingBadge", { count: actionableRows.length })}</Pill>}
        </div>
        <p>{t("worktreeRecycle.body")}</p>
      </div>
      <div className="worktree-recycle__toolbar">
        {retryableRows.length > 0 && <Button disabled={!connected || busy} onClick={() => { void retryAll(); }}>{t("worktreeRecycle.retryAll")}</Button>}
        <IconButton label={t("common.refresh")} disabled={!connected || busy} onClick={() => { void refresh(); }}><RefreshCw aria-hidden="true" /></IconButton>
      </div>
    </div>
    {!connected ? <p className="worktree-recycle__status" role="status">{t("help.connect")}</p>
      : error === "load" ? <p className="worktree-recycle__status danger-text" role="alert">{t("worktreeRecycle.loadFailed")}</p>
        : rows === undefined ? <p className="worktree-recycle__status" role="status"><Spinner />{t("common.loading")}</p>
          : rows.length === 0 ? <p className="worktree-recycle__status">{t("worktreeRecycle.empty")}</p>
            : <>
              <div className="setting-row worktree-recycle__disclosure">
                <div className="worktree-recycle__summary">
                  <strong>{actionableRows.length > 0
                    ? t("worktreeRecycle.attentionSummary", { count: actionableRows.length })
                    : t("worktreeRecycle.passiveOnlySummary", { count: passiveWaitCount })}</strong>
                  {actionableRows.length > 0 && passiveWaitCount > 0 && <span>{t("worktreeRecycle.passiveWaitNote", { count: passiveWaitCount })}</span>}
                </div>
                {actionableRows.length > 0 && <Button
                  tone="ghost"
                  aria-expanded={detailsOpen}
                  aria-controls={detailsId}
                  onClick={() => setDetailsOpen((current) => !current)}
                >
                  <span>{t(detailsOpen ? "worktreeRecycle.hideDetails" : "worktreeRecycle.showDetails")}</span>
                  <ChevronDown className={cx("worktree-recycle__chevron", detailsOpen && "is-open")} aria-hidden="true" />
                </Button>}
              </div>
              {detailsOpen && actionableRows.length > 0 && <ul id={detailsId} className="worktree-recycle-list">{actionableRows.map((row) => <li className="setting-row worktree-recycle-item" key={`${row.id}:${row.generation}`}>
                <div className="worktree-recycle-item__copy">
                  <div className="worktree-recycle-item__heading">
                    <strong>{row.displayName || row.sessionId}</strong>
                    <span className="worktree-recycle-item__meta">{t(`worktreeRecycle.state.${row.state}`)} · {t(`worktreeRecycle.reason.${row.reason}`)}</span>
                  </div>
                  <p className="worktree-recycle-path">{row.pathDisplay}</p>
                  {row.failures > 0 && <small className="worktree-recycle-item__failures">{t("worktreeRecycle.failures", { count: row.failures })}</small>}
                </div>
                <div className="worktree-recycle-actions">
                  <Button disabled={busy} onClick={() => { void control(row, "retry"); }}>{t("worktreeRecycle.retry")}</Button>
                  <Button tone="ghost" disabled={busy || row.state === "kept"} onClick={() => { void control(row, "keep"); }}>{t("worktreeRecycle.keep")}</Button>
                </div>
              </li>)}</ul>}
            </>}
    {error === "action" && <p className="worktree-recycle__status danger-text" role="alert">{t("worktreeRecycle.actionFailed")}</p>}
  </section>;
}
