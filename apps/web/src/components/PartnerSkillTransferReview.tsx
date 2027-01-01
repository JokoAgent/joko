import { useEffect, useRef, useState } from "react";
import type { AppController, PartnerTransferSelection } from "../controller.js";
import type { PartnerProfileView } from "../model.js";
import { applyTransferSkills, readTransferSkills, reviewTransferSkills } from "../partner-skill-transfer.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl, Spinner } from "./ui.js";

type Review = ReturnType<typeof reviewTransferSkills>;

export function PartnerSkillTransferReview({ controller, selection, target, ownerKey, updating, busy, onBusy, t }: {
  controller: AppController;
  selection: PartnerTransferSelection;
  target: PartnerProfileView;
  ownerKey: string;
  updating: boolean;
  busy: boolean;
  onBusy(value: boolean): void;
  t: Translator;
}) {
  const [review, setReview] = useState<Review>();
  const [remove, setRemove] = useState(false);
  const [status, setStatus] = useState<"idle" | "changed" | "unconfirmed" | "saved">("idle");
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState<readonly string[]>();
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);

  const run = async (proposal?: Review) => {
    if (busy || flight.current) return;
    const prune = updating && remove && !!proposal?.removable.length;
    if (proposal && !window.confirm([
      t("partners.skillTransferConfirm", { name: target.displayName }), target.id,
      ...proposal.writes.map(item => item.source.summary.slug),
      ...(prune ? [t("partners.skillTransferRemove"), ...proposal.removable.map(item => item.summary.slug)] : [])
    ].join("\n"))) return;
    const action = new AbortController();
    const { signal } = action;
    flight.current = action;
    onBusy(true);
    setStatus("idle");
    setConfirmed([]);
    let writing = false;
    try {
      const api = controller.partnerSkillsApi(target.id, ownerKey);
      const readTarget = () => readTransferSkills(api, target, signal);
      const readSource = () => controller.readPartnerTransferSkills!(selection, signal);
      if (proposal) {
        await applyTransferSkills(proposal, api, readSource, readTarget, prune, signal, slug => {
          if (!signal.aborted) setConfirmed(previous => [...previous, slug]);
        }, () => {
          controller.assertPartnerTransfer!(selection, signal);
          writing = true;
        });
        if (!signal.aborted) setStatus("saved");
      } else {
        const source = await readSource();
        const destination = await readTarget();
        if (!signal.aborted) {
          const next = reviewTransferSkills(source, destination);
          setReview(next);
          setUnavailable(next.incomplete ? next.skipped : undefined);
        }
      }
    } catch {
      if (!signal.aborted) setStatus(writing ? "unconfirmed" : "changed");
    } finally {
      if (!signal.aborted) {
        flight.current = undefined;
        if (proposal) setReview(undefined);
        setRemove(false);
        onBusy(false);
      }
    }
  };
  const removable = updating ? review?.removable : undefined;
  return <>
    {status === "changed" && <p role="alert">{t("partners.skillTransferChanged")}</p>}
    {status === "unconfirmed" && <p role="alert">{t("partners.skillTransferUnknown")}</p>}
    {unavailable && <p role="alert">{t("partners.skillTransferIncomplete")} {unavailable.join(", ")}</p>}
    {!!confirmed.length && <p role="status">{t("partners.skillTransferConfirmed")} {confirmed.join(", ")}</p>}
    {busy && <Spinner />}
    {!review && status !== "saved" && <Button disabled={busy} onClick={() => void run()}>{t("partners.skillTransferReview")}</Button>}
    {review && <>
      <p>{t("partners.skillTransferScope")}</p>
      {review.writes.map(({ source, existing }) => <details key={source.summary.slug}>
        <summary>{t(existing ? "partners.skillTransferReplace" : "common.add")} · {source.name} ({source.summary.slug}) · {t(source.summary.enabled ? "common.on" : "common.off")}</summary>
        <p>{source.description}</p><pre>{source.body}</pre>
      </details>)}
      {!!removable?.length && <label>
        <CheckboxControl checked={remove} disabled={busy} onChange={event => setRemove(event.currentTarget.checked)} />
        {t("partners.skillTransferRemove")} {removable.map(item => item.summary.slug).join(", ")}
      </label>}
      {!review.writes.length && !removable?.length
        ? !review.incomplete && <p role="status">{t("partners.skillTransferSame")}</p>
        : <Button tone="primary" disabled={busy || !review.writes.length && !remove}
          onClick={() => void run(review)}>{t("partners.skillTransferApply")}</Button>}
    </>}
  </>;
}
