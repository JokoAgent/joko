import { useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import type { PendingTaskInput, TaskInputRecoveryApi } from "../task-input-admission.js";
import type { Translator } from "./types.js";
import { Button, Modal } from "./ui.js";

export function TaskInputDelivery({ recovery, sessionId, ordinary, t }: {
  recovery: TaskInputRecoveryApi; sessionId: string; ordinary: boolean; t: Translator;
}): JSX.Element | null {
  const [unconfirmed, setUnconfirmed] = useState<{ source: TaskInputRecoveryApi; rows: readonly PendingTaskInput[] }>();
  const [discard, setDiscard] = useState<PendingTaskInput>();
  const [checking, setChecking] = useState(false);
  const [changing, setChanging] = useState(false);
  const [failed, setFailed] = useState<string>();
  const action = useRef<symbol | undefined>(undefined);
  const refresh = useRef<(explicit: boolean) => void>(() => undefined);
  useLayoutEffect(() => {
    setDiscard(undefined);
    setFailed(undefined);
    setChanging(false);
    return () => { action.current = undefined; };
  }, [recovery, sessionId, ordinary]);

  const changeQueued = async (record: PendingTaskInput, apply: (original: PendingTaskInput) => Promise<void>) => {
    if (action.current || checking) return;
    const token = Symbol();
    action.current = token;
    setChanging(true);
    setFailed(undefined);
    setDiscard(undefined);
    try { await apply(record); }
    catch { if (action.current === token) setFailed(record.operationId); }
    finally {
      if (action.current === token) {
        action.current = undefined;
        setChanging(false);
        refresh.current(false);
      }
    }
  };
  useEffect(() => {
    let active = true, request: AbortController | undefined;
    const check = async (explicit: boolean) => {
      request?.abort();
      const current = new AbortController(); request = current;
      try {
        const records = await recovery.list(sessionId);
        if (!active || current.signal.aborted) return;
        setUnconfirmed({ source: recovery, rows: records });
        const eligible = records.filter(record => record.mutationDigest || explicit && !record.offline);
        if (!eligible.length) return;
        setChecking(true);
        for (const record of eligible) {
          if (!active || current.signal.aborted) return;
          const outcome = await recovery.check(record, current.signal, explicit).catch(() => "unconfirmed");
          if (active && !current.signal.aborted && outcome !== "unconfirmed") setUnconfirmed(value => value?.source === recovery
            ? { source: recovery, rows: value.rows.filter(row => row.operationId !== record.operationId) } : value);
        }
      } catch { /* The original draft remains available for a later receipt check. */ }
      finally { if (active && !current.signal.aborted) setChecking(false); }
    };
    setChecking(false); setUnconfirmed(undefined);
    refresh.current = explicit => { void check(explicit); };
    void check(false);
    const unsub = recovery.subscribe(id => { if (id === sessionId) void check(false); });
    return () => { active = false; request?.abort(); unsub(); };
  }, [recovery, sessionId]);
  const records = unconfirmed?.source === recovery ? unconfirmed.rows.filter(record => record.sessionId === sessionId) : [];
  const queued = records.filter(record => record.offline && !record.mutationDigest);
  if (!records.length) return null;
  return <div role="status">
    {queued.map(record => <div key={record.operationId}>
      <span>{ordinary ? t("composer.offlineInputQueued") : t("composer.offlineInputUnverified")}
        {ordinary && record.offline!.preview && ` · ${record.offline!.preview}`}</span>
      {ordinary && recovery.cancelQueued && <Button disabled={checking || changing}
        onClick={() => void changeQueued(record, original => recovery.cancelQueued!(original))}>
        {t("composer.restoreQueuedInput")}
      </Button>}
      {!ordinary && recovery.discardQueued && <Button disabled={checking || changing} onClick={() => setDiscard(record)}>
        {t("composer.discardQueuedInput")}
      </Button>}
      {failed === record.operationId && <span role="alert">{t("composer.queuedInputChangeFailed")}</span>}
    </div>)}
    {!ordinary && discard && queued.includes(discard) && recovery.discardQueued && <Modal open danger size="small"
      dialogRole="alertdialog" title={t("composer.discardQueuedInput")} description={t("composer.discardQueuedInputHint")}
      onClose={() => setDiscard(undefined)}>
      <div className="modal__actions">
        <Button onClick={() => setDiscard(undefined)}>{t("common.cancel")}</Button>
        <Button tone="danger" disabled={checking || changing}
          onClick={() => void changeQueued(discard, original => recovery.discardQueued!(original))}>{t("composer.discardQueuedInput")}</Button>
      </div>
    </Modal>}
    {queued.length < records.length && <div><span>{t("composer.unconfirmedInput")}</span>
      <Button disabled={checking} onClick={() => refresh.current(true)}>{t("composer.checkInputDelivery")}</Button></div>}
  </div>;
}
