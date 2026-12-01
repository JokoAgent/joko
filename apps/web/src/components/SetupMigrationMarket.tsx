import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SetupMarketOperations, SetupMarketReceipt } from "../setup-market-operation.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

interface Item {
  key: string;
  name: string;
  backendId?: string;
  enabled?: boolean;
  actionable: boolean;
  detail: ReactNode;
}
interface Review {
  item: Item;
  detail: ReactNode;
  confirmLabel: string;
  canApply?: boolean;
  apply(signal: AbortSignal): Promise<readonly DisplayReceipt[]>;
  close(): void;
}

type DisplayReceipt = SetupMarketReceipt & { note?: string };
export function SetupMigrationMarket<T extends { operationId: string; backendId?: string; name: string; itemKey?: string }>({
  owner, preview, items, operations, reviewItem, title, unavailable, reviewLabel, choice, retryLabel, confirmedLabel, t
}: {
  owner: string; preview?: object; items: readonly Item[]; operations: SetupMarketOperations<T>; reviewItem(item: Item, signal: AbortSignal): Promise<Review>;
  title: string; unavailable?: string; reviewLabel: string; choice?(enabled: boolean): string; retryLabel: string; confirmedLabel?: string; t: Translator;
}) {
  const [pending, setPending] = useState<readonly T[]>([]), [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [receipts, setReceipts] = useState<readonly { name: string; receipt: DisplayReceipt }[]>([]);
  const request = useRef<AbortController>(undefined), currentReview = useRef<Review>(undefined);
  const activeOperations = useRef(operations); activeOperations.current = operations;
  useEffect(() => {
    let active = true;
    setReview(undefined); setBusy(false); setError(""); setReceipts([]); setPending([]);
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
  function record(name: string, rows: readonly DisplayReceipt[]) {
    setReceipts(previous => [...previous.filter(row => !rows.some(receipt => receipt.operationId === row.receipt.operationId)),
      ...rows.map(receipt => ({ name, receipt }))]);
  }
  if (!items.length && !unavailable && !pending.length && !receipts.length && !error) return null;
  return <section aria-label={title}><h4>{title}</h4>
    {unavailable && <p>{unavailable}</p>}
    {items.map(item => <article key={item.key}><strong>{item.name}</strong>{item.backendId && " · " + item.backendId}{
      item.enabled !== undefined && " · " + t(item.enabled ? "common.on" : "common.off")}
      {item.detail}
      {item.actionable && <Button disabled={busy || review !== undefined || pending.some(row => row.itemKey === undefined
        ? row.backendId === item.backendId && row.name === item.name : row.itemKey === item.key)}
        onClick={() => { void run(async signal => {
          const value = await reviewItem(item, signal);
          if (signal.aborted) { value.close(); return; }
          currentReview.current = value; setReview(value);
        }); }}>{reviewLabel}</Button>}
    </article>)}
    {review && <fieldset disabled={busy}><legend>{review.item.name}{review.item.backendId && " · " + review.item.backendId}</legend>{review.detail}
      {choice && review.item.enabled !== undefined && <p>{choice(review.item.enabled)}</p>}<Button onClick={close}>{t("common.cancel")}</Button>
      <Button disabled={review.canApply === false} onClick={() => { void run(async signal => {
        try { const rows = await review.apply(signal); signal.throwIfAborted(); record(review.item.name, rows); }
        finally { if (!signal.aborted) close(); }
      }); }}>{review.confirmLabel}</Button>
    </fieldset>}
    {pending.map(row => <div key={row.operationId}>{row.name}{row.backendId && " · " + row.backendId} · {t("settings.setupMigration.pending")}
      <Button disabled={busy} onClick={() => { void run(async signal => {
        const receipt = await operations.check(row, signal); signal.throwIfAborted(); record(row.name, [receipt]);
      }); }}>{t("settings.setupMigration.check")}</Button>
      {receipts.some(result => result.receipt.operationId === row.operationId && result.receipt.state === "missing") && <Button disabled={busy}
        onClick={() => { void run(async signal => { const receipt = await operations.retry(row, signal); signal.throwIfAborted(); record(row.name, [receipt]); }); }}>{retryLabel}</Button>}
    </div>)}
    <div aria-live="polite">{receipts.map(({ name, receipt }) => <p key={receipt.operationId}>{name} · {
      receipt.note ?? (receipt.state === "configured" && confirmedLabel ? confirmedLabel : t(receipt.state === "configured" ? "settings.setupSkills.configured" : receipt.state === "installed" ? "settings.setupSkills.installed"
        : receipt.state === "failed" ? "settings.setupMigration.failed" : receipt.state === "missing" ? "settings.setupMigration.missing" : "settings.setupMigration.pending"))
    }</p>)}</div>
    {error && <p role="alert">{error}</p>}
  </section>;
}
