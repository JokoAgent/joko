import { useEffect, useRef, useState, type JSX } from "react";
import type { PendingTaskInput, TaskInputRecoveryApi } from "../task-input-admission.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function TaskInputDelivery({ recovery, sessionId, t }: { recovery: TaskInputRecoveryApi; sessionId: string; t: Translator }): JSX.Element | null {
  const [unconfirmed, setUnconfirmed] = useState<readonly PendingTaskInput[]>([]);
  const [checking, setChecking] = useState(false);
  const refresh = useRef<(explicit: boolean) => void>(() => undefined);
  useEffect(() => {
    let active = true, request: AbortController | undefined;
    const check = async (explicit: boolean) => {
      request?.abort();
      const current = new AbortController(); request = current;
      try {
        const records = await recovery.list(sessionId);
        if (!active || current.signal.aborted) return;
        setUnconfirmed(records);
        const eligible = records.filter(record => record.mutationDigest || explicit && !record.offline);
        if (!eligible.length) return;
        setChecking(true);
        for (const record of eligible) {
          if (!active || current.signal.aborted) return;
          const outcome = await recovery.check(record, current.signal, explicit).catch(() => "unconfirmed");
          if (active && !current.signal.aborted && outcome !== "unconfirmed") setUnconfirmed(rows => rows.filter(row => row.operationId !== record.operationId));
        }
      } catch { /* The original draft remains available for a later receipt check. */ }
      finally { if (active && !current.signal.aborted) setChecking(false); }
    };
    setChecking(false); setUnconfirmed([]);
    refresh.current = explicit => { void check(explicit); };
    void check(false);
    const unsub = recovery.subscribe(id => { if (id === sessionId) void check(false); });
    return () => { active = false; request?.abort(); unsub(); };
  }, [recovery, sessionId]);
  const records = unconfirmed.filter(record => record.sessionId === sessionId);
  const queued = records.filter(record => record.offline && !record.mutationDigest);
  if (!records.length) return null;
  return <div role="status">
    {queued.map(record => <div key={record.operationId}>
      <span>{t("composer.offlineInputQueued")}{record.offline!.preview && ` · ${record.offline!.preview}`}</span>
      {recovery.cancelQueued && <Button disabled={checking}
        onClick={() => void recovery.cancelQueued!(record).then(() => refresh.current(false), () => refresh.current(false))}>
        {t("composer.restoreQueuedInput")}
      </Button>}
    </div>)}
    {queued.length < records.length && <div><span>{t("composer.unconfirmedInput")}</span>
      <Button disabled={checking} onClick={() => refresh.current(true)}>{t("composer.checkInputDelivery")}</Button></div>}
  </div>;
}
