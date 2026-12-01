import { useEffect, useRef, useState } from "react";
import { SetupMcpCredentialTransferState as State, type SetupMcpCredentialTransferReview } from "@joko/contracts";
import type { SetupMcpCredentialProgress, SetupMcpCredentialReviews } from "../setup-mcp-migration.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function ReceiveSetupMcpCredentials({ transfer, t }: {
  transfer(signal: AbortSignal): Promise<SetupMcpCredentialProgress>;
  t: Translator;
}) {
  const [progress, setProgress] = useState<SetupMcpCredentialProgress>();
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  function check() {
    if (request.current) return;
    const active = new AbortController();
    request.current = active; setBusy(true); setError("");
    void transfer(active.signal).then(result => { if (!active.signal.aborted) setProgress(result); })
      .catch(reason => { if (!active.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (!active.signal.aborted) { request.current = undefined; setBusy(false); } });
  }
  const state = progress?.state === "review" ? progress.review.state : undefined;
  const canCheck = progress?.state !== "applied" && state !== State.DECLINED && state !== State.EXPIRED;
  return <div aria-live="polite">
    {canCheck && <Button disabled={busy} onClick={check}>{t(progress ? "settings.setupMcp.checkCredentials" : "settings.setupMcp.requestCredentials")}</Button>}
    {progress?.state === "applied" && <p>{t("settings.setupMcp.credentialsReceived")}</p>}
    {progress?.state === "review" && <>
      {state === State.PENDING && <p>{t("settings.setupMcp.awaitApproval", { code: progress.review.confirmationCode })}</p>}
      {state === State.DECLINED && <p>{t("settings.setupMcp.declined")}</p>}
      {state === State.EXPIRED && <p>{t("settings.setupMcp.expired")}</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function ReviewSetupMcpCredentials({ api, t }: { api: SetupMcpCredentialReviews; t: Translator }) {
  const latest = useRef(api); latest.current = api;
  const [reviews, setReviews] = useState<readonly SetupMcpCredentialTransferReview[]>();
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const request = useRef<AbortController>(undefined);
  function run(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const active = new AbortController();
    request.current = active; setBusy(true); setError("");
    void action(active.signal).catch(reason => { if (!active.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (!active.signal.aborted) { request.current = undefined; setBusy(false); } });
  }
  async function load(signal: AbortSignal) {
    const rows = await latest.current.list(signal);
    if (!signal.aborted) setReviews(rows);
  }
  useEffect(() => {
    const initial = new AbortController();
    request.current = initial;
    void latest.current.list(initial.signal).then(rows => { if (!initial.signal.aborted) setReviews(rows); })
      .catch(reason => { if (!initial.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (request.current === initial) request.current = undefined; });
    return () => request.current?.abort();
  }, []);
  if (!reviews && !error) return null;
  return <section className="settings-card" aria-label={t("settings.setupMcp.credentialRequests")}>
    <h3>{t("settings.setupMcp.credentialRequests")}</h3>
    <Button disabled={busy} onClick={() => run(load)}>{t("settings.setupMcp.refreshRequests")}</Button>
    {reviews?.map(review => <article key={review.transferId}>
      <strong>{review.server?.displayName}</strong> · <code>{review.server?.endpoint}</code>
      <p>{t("settings.setupMcp.sourceReview", { computer: review.requesterDeviceName, code: review.confirmationCode })}</p>
      <Button disabled={busy} onClick={() => run(async signal => {
        await latest.current.decide(review.transferId, false, signal); await load(signal);
      })}>{t("settings.setupMcp.declineTransfer")}</Button>
      <Button disabled={busy} onClick={() => run(async signal => {
        await latest.current.decide(review.transferId, true, signal); await load(signal);
      })}>{t("settings.setupMcp.approveTransfer")}</Button>
    </article>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
