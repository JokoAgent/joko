import { useEffect, useRef, useState } from "react";
import type { MemoryPreferencesDetail } from "@joko/contracts";
import type { AppController, PartnerTransferSelection } from "../controller.js";
import type { PartnerProfileView } from "../model.js";
import { assertReviewedContext, readTransferContext } from "../partner-capability-transfer.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

type Review = { source: MemoryPreferencesDetail; destination: MemoryPreferencesDetail };

export function PartnerContextTransferReview({ controller, selection, target, ownerKey, busy, onBusy, t }: {
  controller: AppController;
  selection: PartnerTransferSelection;
  target: PartnerProfileView;
  ownerKey: string;
  busy: boolean;
  onBusy(value: boolean): void;
  t: Translator;
}) {
  const [review, setReview] = useState<Review>();
  const [status, setStatus] = useState<"idle" | "changed" | "unknown" | "saved">("idle");
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const dismiss = () => {
      setReview(undefined);
      flight.current?.abort();
    };
    const visibility = () => { if (document.visibilityState === "hidden") dismiss(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", dismiss);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", dismiss);
      flight.current?.abort();
    };
  }, []);

  const actionLabel = (source: MemoryPreferencesDetail) => t(source.userContext.length
    ? "partners.transferContextApply" : "partners.transferContextRemove");
  const run = async (before?: Review) => {
    if (busy || flight.current) return;
    if (before && !window.confirm([actionLabel(before.source), target.displayName + " · " + target.id,
      t("partners.transferContextConfirm")].join("\n"))) return;
    const action = new AbortController();
    const { signal } = action;
    flight.current = action;
    onBusy(true);
    setStatus("idle");
    let writing = false;
    try {
      const source = await controller.readPartnerTransferContext!(selection, signal);
      controller.assertPartnerTransfer!(selection, signal);
      const destination = await readTransferContext(controller, target, ownerKey, signal);
      controller.assertPartnerTransfer!(selection, signal);
      if (!before) {
        setReview({ source, destination });
        return;
      }
      assertReviewedContext(before.source, source);
      assertReviewedContext(before.destination, destination);
      const api = controller.partnerMemoryApi(target.id, ownerKey);
      writing = true;
      const saved = await api.savePreferences(destination, { userContext: source.userContext }, signal);
      controller.assertPartnerTransfer!(selection, signal);
      if (saved.revision === undefined || saved.revision <= (destination.revision ?? 0n)) throw new Error("Missing user context receipt.");
      const expected = { ...destination, revision: saved.revision, userContext: source.userContext };
      assertReviewedContext(expected, saved);
      const current = await readTransferContext(controller, target, ownerKey, signal);
      controller.assertPartnerTransfer!(selection, signal);
      assertReviewedContext(expected, current);
      setStatus("saved");
      setReview(undefined);
    } catch {
      setReview(undefined);
      setStatus(writing ? "unknown" : "changed");
    } finally {
      flight.current = undefined;
      onBusy(false);
    }
  };
  return <>
    {status === "unknown" && <p role="alert">{t("partners.transferUnknown")}</p>}
    {status === "changed" && <p role="alert">{t("partners.transferChanged")}</p>}
    {status === "saved" && <p role="status">{t("partners.transferContextSaved")}</p>}
    {!review && status !== "saved" && <Button disabled={busy} onClick={() => void run()}>{t("partners.transferContextReview")}</Button>}
    {review && <>
      <strong>{t("partners.transferContextSource")}</strong>
      <pre className="partner-context-preview">{review.source.userContext || t("common.none")}</pre>
      <strong>{t("partners.transferContextTarget")}</strong>
      <pre className="partner-context-preview">{review.destination.userContext || t("common.none")}</pre>
      {review.source.userContext === review.destination.userContext
        ? <p role="status">{t("partners.transferNoChanges")}</p>
        : <Button disabled={busy} onClick={() => void run(review)}>{actionLabel(review.source)}</Button>}
      <Button disabled={busy} onClick={() => setReview(undefined)}>{t("common.cancel")}</Button>
    </>}
  </>;
}
