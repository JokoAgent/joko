import { useEffect, useRef, useState } from "react";
import type { SetupSkillOperation, SetupSkillOperations, SetupSkillReceipt, SetupSkillReview, SetupSkillsPreview } from "../setup-skill-migration.js";
import { SkillMarketInstallReview } from "./SkillMarketTools.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function SetupMigrationSkills({ owner, preview, operations, t }: {
  owner: string; preview?: SetupSkillsPreview; operations: SetupSkillOperations; t: Translator;
}) {
  const [pending, setPending] = useState<readonly SetupSkillOperation[]>([]), [review, setReview] = useState<SetupSkillReview>();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [receipts, setReceipts] = useState<readonly { name: string; receipt: SetupSkillReceipt }[]>([]);
  const request = useRef<AbortController>(undefined), currentReview = useRef<SetupSkillReview>(undefined);
  const activeOperations = useRef(operations); activeOperations.current = operations;
  useEffect(() => {
    let active = true;
    setReview(undefined); setBusy(false); setError(""); setReceipts([]);
    void activeOperations.current.pending().then(rows => { if (active) setPending(rows); }).catch(reason => { if (active) setError(String(reason)); });
    return () => { active = false; request.current?.abort(); request.current = undefined; currentReview.current?.close(); currentReview.current = undefined; };
  }, [owner, preview]);
  function close() { currentReview.current?.close(); currentReview.current = undefined; setReview(undefined); }
  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError("");
    try { await work(controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally {
      if (!controller.signal.aborted) {
        try { const rows = await operations.pending(); if (!controller.signal.aborted) setPending(rows); }
        catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
      }
      if (!controller.signal.aborted) { request.current = undefined; setBusy(false); }
    }
  }
  function record(name: string, rows: readonly SetupSkillReceipt[]) {
    setReceipts(previous => [...previous.filter(row => !rows.some(receipt => receipt.operationId === row.receipt.operationId)),
      ...rows.map(receipt => ({ name, receipt }))]);
  }
  if (!preview?.items.length && !preview?.unavailable && !pending.length && !receipts.length && !error) return null;
  return <section aria-label={t("settings.setupSkills.title")}><h4>{t("settings.setupSkills.title")}</h4>
    {preview?.unavailable && <p>{t("settings.setupSkills.unavailable")}</p>}
    {preview?.items.map(item => <article key={item.key}><strong>{item.source.name}</strong> · {item.source.backendId} · {
      t(item.source.enabled ? "common.on" : "common.off")}<p>{t(`settings.setupSkills.${item.status}`)}</p>
      {item.source.setupMarketOrigin?.installedVersion && <p>{t("settings.setupSkills.sourceVersion", { version: item.source.setupMarketOrigin.installedVersion })}</p>}
      {item.entry && <p>{t("settings.setupSkills.market", { source: item.entry.sourceName, version: item.entry.version })}</p>}
      {(item.status === "toggle" || item.status === "install") && <Button disabled={busy || review !== undefined
        || pending.some(row => row.backendId === item.source.backendId && row.name === item.source.name)}
        onClick={() => { void run(async signal => {
          const value = await preview.review(item.key, signal);
          if (signal.aborted) { value.close(); return; }
          currentReview.current = value; setReview(value);
        }); }}>{t("settings.setupSkills.review")}</Button>}
    </article>)}
    {review && <fieldset disabled={busy}><legend>{review.item.source.name} · {review.item.source.backendId}</legend>
      {review.installPlan && <SkillMarketInstallReview plan={review.installPlan} t={t} />}
      <p>{t("settings.setupSkills.choice", { value: t(review.item.source.enabled ? "common.on" : "common.off") })}</p>
      <Button onClick={close}>{t("common.cancel")}</Button>
      <Button onClick={() => { void run(async signal => {
        try { const rows = await review.apply(signal); signal.throwIfAborted(); record(review.item.source.name, rows); }
        finally { if (!signal.aborted) close(); }
      }); }}>{t(review.installPlan ? "skills.market.install.action.install" : "settings.setupSkills.apply")}</Button>
    </fieldset>}
    {pending.map(row => <div key={row.operationId}>{row.name} · {row.backendId} · {t("settings.setupMigration.pending")}
      <Button disabled={busy} onClick={() => { void run(async signal => {
        const receipt = await operations.check(row, signal); signal.throwIfAborted(); record(row.name, [receipt]);
      }); }}>{t("settings.setupMigration.check")}</Button>
      {receipts.some(result => result.receipt.operationId === row.operationId && result.receipt.state === "missing") && <Button disabled={busy}
        onClick={() => { void run(async signal => { const receipt = await operations.retry(row, signal); signal.throwIfAborted(); record(row.name, [receipt]); }); }}>
        {t("settings.setupSkills.retry")}</Button>}
    </div>)}
    <div aria-live="polite">{receipts.map(({ name, receipt }) => <p key={receipt.operationId}>{name} · {
      t(receipt.state === "configured" ? "settings.setupSkills.configured" : receipt.state === "installed" ? "settings.setupSkills.installed"
        : receipt.state === "failed" ? "settings.setupMigration.failed" : receipt.state === "missing" ? "settings.setupMigration.missing" : "settings.setupMigration.pending")
    }</p>)}</div>
    {error && <p role="alert">{error}</p>}
  </section>;
}
