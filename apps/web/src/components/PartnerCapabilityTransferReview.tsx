import { useEffect, useRef, useState } from "react";
import { partnerConnectionsMessages, type ConnectionKind, type ConnectionsDraft } from "@joko/contracts";
import type { PartnerSettingsSource } from "../partner-capability-transfer.js";
import type { AppController } from "../controller.js";
import type { PartnerMutationView, PartnerProfileView } from "../model.js";
import { applyTransferCapabilities, readTransferCapabilities, reviewTransferCapabilities } from "../partner-capability-transfer.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

type Review = ReturnType<typeof reviewTransferCapabilities>;
export function PartnerCapabilityTransferReview({ controller, original, target, ownerKey, busy, onBusy, onUpdated, t }: {
  controller: AppController;
  original: PartnerSettingsSource;
  target: PartnerProfileView;
  ownerKey: string;
  busy: boolean;
  onBusy(value: boolean): void;
  onUpdated(result: PartnerMutationView): void;
  t: Translator;
}) {
  const [review, setReview] = useState<Review>();
  const [status, setStatus] = useState<"idle" | "changed" | "unknown" | "saved">("idle");
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);
  const labels = partnerConnectionsMessages(controller.state.effectiveLocale);
  const changes = (proposal: Review) => {
    const format = (kind: ConnectionKind, value: ConnectionsDraft) => value[kind].mode === "inherit" ? labels.inherit
      : value[kind].ids.map(id => proposal.target.connections.entries.find(item => item.kind === kind && item.id === id)?.name ?? id)
        .join(", ") || t("common.none");
    const toggle = (enabled: boolean) => t(enabled ? "common.on" : "common.off");
    const lines = proposal.changes.map(kind => [labels[kind], format(kind, proposal.target.connections)
      + " → " + format(kind, proposal.draft)].join(" · "));
    if (proposal.memory) lines.push(t("partners.transferMemory") + " · " + toggle(proposal.source.memory.enabled));
    if (proposal.follow) lines.push(t("partners.schedulerFollow") + " · " + toggle(proposal.source.allowSchedulerFollow));
    if (proposal.handoff) {
      lines.push(t("partners.inputHandoffTitle") + " · " + toggle(proposal.source.inputHandoff));
      if (target.usesDirectoryDefaults) lines.push(t("partners.transferOverride"));
    }
    return lines;
  };
  const run = async (proposal?: Review) => {
    if (busy || flight.current) return;
    if (proposal && !window.confirm([t("partners.transferApply"), target.displayName + " · " + target.id,
      ...changes(proposal)].join("\n"))) return;
    const action = new AbortController();
    const { signal } = action;
    flight.current = action;
    onBusy(true);
    setStatus("idle");
    let writing = false;
    try {
      const readSource = () => original.readCapabilities(signal);
      if (proposal) {
        const saved = await applyTransferCapabilities(controller, target, ownerKey, proposal, readSource, signal, () => {
          original.assertCurrent(signal);
          writing = true;
        });
        if (!signal.aborted) {
          if (saved) onUpdated(saved);
          setStatus("saved");
          setReview(undefined);
        }
      } else {
        const source = await readSource();
        const destination = await readTransferCapabilities(controller, target, ownerKey, signal);
        if (!signal.aborted) setReview(reviewTransferCapabilities(source, destination));
      }
    } catch {
      if (!signal.aborted) {
        setReview(undefined);
        setStatus(writing ? "unknown" : "changed");
      }
    } finally {
      if (!signal.aborted) {
        flight.current = undefined;
        onBusy(false);
      }
    }
  };
  const lines = review ? changes(review) : [];
  return <>
    {status === "unknown" && <p role="alert">{t("partners.transferUnknown")}</p>}
    {status === "changed" && <p role="alert">{labels.changed}</p>}
    {status === "saved" && <p role="status">{t("partners.transferApplied")}</p>}
    {!review && status !== "saved" && <Button disabled={busy} onClick={() => void run()}>{t("partners.transferCapabilities")}</Button>}
    {review && <>
      <p>{t("partners.transferCapabilitiesScope")}</p>
      {review.missing.length > 0 && <p role="alert">{labels.unavailable} · {review.missing.map(item => labels[item.kind] + " · " + item.name).join(", ")}</p>}
      {lines.length ? <>
        <ul>{lines.map(line => <li key={line}>{line}</li>)}</ul>
        <Button disabled={busy} onClick={() => void run(review)}>{t("partners.transferApply")}</Button>
      </> : <p role="status">{t("partners.transferNoChanges")}</p>}
    </>}
  </>;
}
