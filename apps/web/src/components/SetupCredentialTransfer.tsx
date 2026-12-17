import { useEffect, useRef, useState, type ReactNode } from "react";
import { SetupMcpCredentialTransferState as State } from "@joko/contracts";
import type { SetupBuiltinCredentialReviews, SetupCredentialProgress, SetupCredentialReviews, SetupPluginCredentialReviews } from "../setup-credential-migration.js";
import type { SetupMcpCredentialReviews } from "../setup-mcp-migration.js";
import type { SetupProviderCredentialReviews } from "../setup-provider-migration.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

type Section = "settings.setupMcp" | "settings.setupProviders" | "settings.setupBuiltinCredentials" | "settings.setupPluginCredentials";
type ReviewStatus = { state: number; confirmationCode: string };
type ReviewRow = ReviewStatus & { transferId: string; requesterDeviceName: string };

export function ReceiveSetupCredentials({ transfer, onReceivingResult, section, t }: {
  transfer(signal: AbortSignal): Promise<SetupCredentialProgress<ReviewStatus>>;
  onReceivingResult(): void;
  section: Section;
  t: Translator;
}) {
  const [progress, setProgress] = useState<SetupCredentialProgress<ReviewStatus>>();
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  function check() {
    if (request.current) return;
    const active = new AbortController();
    request.current = active; setBusy(true); setError("");
    void transfer(active.signal).then(result => {
      if (active.signal.aborted) return;
      setProgress(result);
      if (result.state === "applied") onReceivingResult();
    }).catch(reason => {
      if (active.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      onReceivingResult();
    })
      .finally(() => { if (!active.signal.aborted) { request.current = undefined; setBusy(false); } });
  }
  const state = progress?.state === "review" ? progress.review.state : undefined;
  const canCheck = progress?.state !== "applied" && state !== State.DECLINED && state !== State.EXPIRED;
  return <div aria-live="polite">
    {canCheck && <Button disabled={busy} onClick={check}>{t(progress ? `${section}.checkCredentials` : `${section}.requestCredentials`)}</Button>}
    {progress?.state === "applied" && <p>{t(`${section}.credentialsReceived`)}</p>}
    {progress?.state === "review" && <>
      {state === State.PENDING && <p>{t(`${section}.awaitApproval`, { code: progress.review.confirmationCode })}</p>}
      {state === State.DECLINED && <p>{t("settings.setupMcp.declined")}</p>}
      {state === State.EXPIRED && <p>{t("settings.setupMcp.expired")}</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function ReviewSetupMcpCredentials({ api, t }: { api: SetupMcpCredentialReviews; t: Translator }) {
  return <ReviewSetupCredentials api={api} section="settings.setupMcp" t={t}
    describe={row => <><strong>{row.server?.displayName}</strong> · <code>{row.server?.endpoint}</code></>} />;
}

export function ReviewSetupProviderCredentials({ api, t }: { api: SetupProviderCredentialReviews; t: Translator }) {
  return <ReviewSetupCredentials api={api} section="settings.setupProviders" t={t}
    describe={row => <><strong>{row.provider?.configuration?.displayName}</strong>
      <ul>{row.provider?.configuration?.runtimes.map(runtime =>
        <li key={runtime.backendId}>{runtime.backendId} · <code>{runtime.endpoint}</code></li>)}</ul>
    </>} />;
}

export function ReviewSetupBuiltinCredentials({ api, t }: { api: SetupBuiltinCredentialReviews; t: Translator }) {
  return <ReviewSetupCredentials api={api} section="settings.setupBuiltinCredentials" t={t}
    describe={row => <><strong>{row.credential?.displayName}</strong> · <code>{row.credential?.backendId}</code></>} />;
}

export function ReviewSetupPluginCredentials({ api, t }: { api: SetupPluginCredentialReviews; t: Translator }) {
  return <ReviewSetupCredentials api={api} section="settings.setupPluginCredentials" t={t}
    describe={row => <><strong>{row.credential?.displayName}</strong> · <code>{row.credential?.backendId}</code>
      {row.credential?.marketName && <small>{row.credential.marketName}</small>}</>} />;
}

function ReviewSetupCredentials<Review extends ReviewRow>({ api, section, describe, t }: {
  api: SetupCredentialReviews<Review>; section: Section; describe(review: Review): ReactNode; t: Translator;
}) {
  const latest = useRef(api); latest.current = api;
  const [reviews, setReviews] = useState<readonly Review[]>();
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
    const refresh = () => run(load);
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("focus", refresh); request.current?.abort(); };
  }, []);
  if (!reviews && !error) return null;
  return <section className="settings-card" aria-label={t(`${section}.credentialRequests`)}>
    <h3>{t(`${section}.credentialRequests`)}</h3>
    <Button disabled={busy} onClick={() => run(load)}>{t("settings.setupMcp.refreshRequests")}</Button>
    {reviews?.map(review => <article key={review.transferId}>
      {describe(review)}
      <p>{t(`${section}.sourceReview`, { computer: review.requesterDeviceName, code: review.confirmationCode })}</p>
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
