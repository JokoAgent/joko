import { useEffect, useState } from "react";
import { SetupSshEnrollmentState as State, type SetupSshEnrollment } from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { ReviewedSetupSshHost } from "../setup-migration.js";
import type { Translator } from "./types.js";
import { Button, ErrorBanner } from "./ui.js";

function stateText(state: State, t: Translator) {
  switch (state) {
    case State.RUNNING: return t("settings.setupSsh.running");
    case State.SUCCEEDED: return t("settings.setupSsh.authorized");
    case State.DENIED: return t("settings.setupSsh.denied");
    case State.FAILED: return t("settings.setupSsh.failed");
    case State.OUTCOME_UNKNOWN: return t("settings.setupSsh.unknown");
    case State.EXPIRED: return t("settings.setupSsh.expired");
    default: return t("settings.setupSsh.pending");
  }
}

export function ReceivingSshEnrollment({ selection, keyRef, disabled, signal, t }: {
  selection: ReviewedSetupSshHost;
  keyRef: { id: string; expectedFingerprint: string };
  disabled: boolean;
  signal: AbortSignal;
  t: Translator;
}) {
  const [receipt, setReceipt] = useState<SetupSshEnrollment>();
  const [failure, setFailure] = useState(false), [busy, setBusy] = useState(false);
  const check = (submit: boolean) => {
    if (busy || disabled || signal.aborted) return;
    setBusy(true); setFailure(false);
    void selection.enroll(keyRef, submit, signal).then(result => {
      if (!signal.aborted) setReceipt(result);
    }).catch(() => { if (!signal.aborted) setFailure(true); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
  };
  return <section aria-label={t("settings.setupSsh.enrollment")}>
    <p>{t("settings.setupSsh.receivingHelp")}</p>
    <Button disabled={busy || disabled || receipt !== undefined && receipt.state !== State.DENIED && receipt.state !== State.EXPIRED}
      onClick={() => check(true)}>{t("settings.setupSsh.request")}</Button>
    <Button disabled={busy || disabled} onClick={() => check(false)}>{t("settings.setupSsh.check")}</Button>
    {receipt && <p role="status">{stateText(receipt.state, t)}</p>}
    {failure && <p role="alert">{t("settings.setupSsh.requestFailed")}</p>}
  </section>;
}

export function SourceSshEnrollments({ targetId, api, signal, t }: {
  targetId: string;
  api: Required<Pick<AppController, "listSetupSshEnrollments" | "resolveSetupSshEnrollment">>;
  signal: AbortSignal;
  t: Translator;
}) {
  const [rows, setRows] = useState<readonly SetupSshEnrollment[]>([]), [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [results, setResults] = useState<ReadonlyMap<string, SetupSshEnrollment>>(new Map());
  const load = () => api.listSetupSshEnrollments(targetId, signal);
  useEffect(() => {
    let active = true;
    void api.listSetupSshEnrollments(targetId, signal).then(rows => {
      if (active && !signal.aborted) setRows(rows);
    }).catch(() => {});
    return () => { active = false; };
  }, [api.listSetupSshEnrollments, targetId, signal]);
  function run(action: () => Promise<void>) {
    if (busy || signal.aborted) return;
    setBusy(true); setError(false);
    void action().catch(() => { if (!signal.aborted) setError(true); }).finally(() => { if (!signal.aborted) setBusy(false); });
  }
  const records = [...new Map([...results, ...rows.map(row => [row.enrollmentId, row] as const)]).values()];
  return <details className="settings-card">
    <summary>{t("settings.setupSsh.sourceTitle")}</summary>
    <Button disabled={busy} onClick={() => run(async () => { const latest = await load(); if (!signal.aborted) setRows(latest); })}>{t("common.refresh")}</Button>
    {error && <ErrorBanner message={t("settings.setupSsh.requestFailed")} onClose={() => setError(false)} />}
    {!records.length && <p>{t("settings.setupSsh.noRequests")}</p>}
    {records.map(request => {
      const { state, enrollmentId: id } = request;
      const canResolve = state === State.PENDING || state === State.OUTCOME_UNKNOWN || state === State.FAILED;
      const resolve = (approve: boolean) => run(async () => {
        const receipt = await api.resolveSetupSshEnrollment(id, approve, signal);
        if (!signal.aborted) {
          setRows(previous => previous.filter(row => row.enrollmentId !== id));
          setResults(previous => new Map(previous).set(id, receipt));
        }
      });
      return <article key={id}>
        <p><strong>{request.requesterDeviceName}</strong> · {request.hostId} · <code>{request.user}@{request.hostname}</code> · {request.port}</p>
        <p>{t("settings.setupSsh.fingerprint")} <code>{request.hostFingerprint}</code></p>
        <p>{t("settings.setupSsh.keyFingerprint")} <code>{request.keyFingerprint}</code></p>
        <p role="status">{stateText(state, t)}</p>
        {canResolve && <><Button disabled={busy} onClick={() => resolve(false)}>{t("settings.setupSsh.deny")}</Button>
          <Button tone="primary" disabled={busy} onClick={() => resolve(true)}>{t(state === State.PENDING
            ? "settings.setupSsh.approve" : "settings.setupSsh.retry")}</Button></>}
      </article>;
    })}
  </details>;
}
