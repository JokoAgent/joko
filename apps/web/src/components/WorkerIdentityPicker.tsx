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
  const device = deviceName ? t("collaboration.workerPartnerLocation", { device: deviceName }) : undefined;
  // Arrow navigation can move native focus before React commits the new selection.
  const choices = partners.map((partner, index) => ({
    partner, hint: [partner.description?.trim(), device].filter(Boolean).join(" · "), id: `${name}-hint-${index}`
  }));
  return <fieldset className="is-wide worker-identity-picker" disabled={disabled}>
    <legend>{t("collaboration.workerPartner")}</legend>
    <div>
      <label><input type="radio" name={name} checked={selected === undefined} onChange={() => onChange()} />
        <Bot aria-hidden="true" /><span>{t("collaboration.standardWorker")}</span></label>
      {stale && <label><input type="radio" name={name} checked disabled readOnly />
        <span>{selected.displayName} · {t("common.unavailable")}</span></label>}
      {choices.map(({ partner, hint, id }) => <label key={partner.id}>
        <input type="radio" name={name} checked={isSelected(partner)} onChange={() => onChange(partner)}
          aria-describedby={hint ? id : undefined} />
        <PartnerAvatar closeUp preset={partner.avatar} fallbackName={partner.displayName} partner={partner.avatar && partner.avatarRevision !== undefined
          ? { id: partner.id, avatar: partner.avatar, revision: partner.avatarRevision } : undefined} />
        <span>{partner.displayName}</span>
      </label>)}
    </div>
    {choices.map(({ partner, hint, id }) => !hint ? null : isSelected(partner)
      ? <p key={partner.id} id={id}>{hint}</p>
      : <span key={partner.id} id={id} hidden>{hint}</span>)}
  </fieldset>;
}
