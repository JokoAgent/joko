import { Bot } from "lucide-react";
import { useId, type JSX } from "react";
import type { CollaborationPartnerView } from "../model.js";
import { PartnerAvatar } from "./PartnerAvatar.js";
import type { Translator } from "./types.js";

export function WorkerIdentityPicker({ partners, selected, disabled, deviceName, t, onChange }: {
  readonly partners: readonly CollaborationPartnerView[];
  readonly selected?: CollaborationPartnerView;
  readonly disabled?: boolean;
  readonly deviceName?: string;
  readonly t: Translator;
  readonly onChange: (partner?: CollaborationPartnerView) => void;
}): JSX.Element | null {
  const name = useId();
  if (!partners.length && !selected) return null;
  const isSelected = (partner: CollaborationPartnerView) => selected?.id === partner.id && selected.profileVersion === partner.profileVersion;
  const stale = selected !== undefined && !partners.some(isSelected);
  const current = partners.find(isSelected);
  const hint = current?.description?.trim();
  const device = current && deviceName ? t("collaboration.workerPartnerLocation", { device: deviceName }) : undefined;
  return <fieldset className="is-wide worker-identity-picker" disabled={disabled}>
    <legend>{t("collaboration.workerPartner")}</legend>
    <div>
      <label><input type="radio" name={name} checked={selected === undefined} onChange={() => onChange()} />
        <Bot aria-hidden="true" /><span>{t("collaboration.standardWorker")}</span></label>
      {stale && <label><input type="radio" name={name} checked disabled readOnly />
        <span>{selected.displayName} · {t("common.unavailable")}</span></label>}
      {partners.map(partner => <label key={partner.id}>
        <input type="radio" name={name} checked={isSelected(partner)} onChange={() => onChange(partner)}
          aria-describedby={isSelected(partner) && (hint || device) ? `${name}-hint` : undefined} />
        <PartnerAvatar preset={partner.avatar ?? "orbit"} partner={partner.avatar && partner.avatarRevision !== undefined
          ? { id: partner.id, avatar: partner.avatar, revision: partner.avatarRevision } : undefined} />
        <span>{partner.displayName}</span>
      </label>)}
    </div>
    {(hint || device) && <p id={`${name}-hint`}>{[hint, device].filter(Boolean).join(" · ")}</p>}
  </fieldset>;
}
