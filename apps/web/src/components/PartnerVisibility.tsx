import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import { withLocalReceiptLock } from "../local-state.js";
import { partnerSourceKey, type PartnerSourceRow, type PartnerSourceView } from "../partner-sources.js";
import type { Translator } from "./types.js";
import { Button, Modal } from "./ui.js";

const changed = "joko-hidden-remote-partners";

function decode(raw: string | null) {
  try {
    const values: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(values)) return new Set<string>(values.filter(value => typeof value === "string" && value));
  } catch { /* An unreadable preference cannot remove a Partner from the roster. */ }
  return new Set<string>();
}

function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener(changed, refresh);
  return () => { window.removeEventListener("storage", refresh); window.removeEventListener(changed, refresh); };
}

export function usePartnerVisibility(controller?: AppController) {
  const profile = controller?.state.activeProfile;
  const owner = controller && authenticatedConnectionKey(controller.state);
  const home = profile && partnerSourceKey(profile);
  const key = home && "joko.hidden-remote-partners.v1:" + home;
  const raw = useSyncExternalStore(subscribe, () => {
    try { return key ? window.localStorage.getItem(key) : null; } catch { return null; }
  }, () => null);
  const ids = useMemo(() => decode(raw), [raw]);
  const latest = useRef(controller);
  useLayoutEffect(() => { latest.current = controller; });
  const lifetime = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    const active = new AbortController();
    lifetime.current = active;
    return () => active.abort();
  }, [owner]);

  // Remote visibility belongs to this Home on this device. A remote Home's
  // own roster preference never changes this device's remote list.
  const hidden = (source: PartnerSourceView, row: PartnerSourceRow) => source.key === home
    ? !!row.hiddenAt : ids.has(JSON.stringify([source.key, row.id]));
  const change = async (source: PartnerSourceView, row: PartnerSourceRow, hide: boolean) => {
    const signal = lifetime.current?.signal;
    if (!key || !owner || !signal || signal.aborted) return;
    const current = () => {
      const active = latest.current;
      const original = active?.state.partnerSources?.find(item => item.key === source.key && item.epoch === source.epoch);
      if (!active || signal.aborted || authenticatedConnectionKey(active.state) !== owner || original?.status !== "online"
        || !original.rows.some(item => item.id === row.id && item.revision === row.revision)) return undefined;
      return active;
    };
    const active = current();
    if (!active) return;
    if (source.key === home) {
      try { await active.setPartnerHidden(row.id, row.revision, hide, signal); }
      finally { if (!signal.aborted) await current()?.refreshPartnerSource?.(source.key); }
    } else {
      await withLocalReceiptLock(window, key, async () => {
        if (!current()) return;
        const values = decode(window.localStorage.getItem(key));
        const id = JSON.stringify([source.key, row.id]);
        if (hide) values.add(id); else values.delete(id);
        window.localStorage.setItem(key, JSON.stringify([...values]));
        window.dispatchEvent(new Event(changed));
      });
    }
    const next = current(), route = next?.state.route;
    if (!next || !hide || (route?.kind !== "session" && route?.kind !== "partners") || route.partnerId !== row.id
      || (route.kind === "partners" && route.profileId ? route.profileId !== source.profileId : home !== source.key)) return;
    const replacement = next.state.partnerSources?.find(item => item.key === home && item.status === "online")?.rows
      .find(item => !item.hiddenAt && item.id !== row.id && item.lifecycle === "active" && item.initializationState === "ready");
    if (home && replacement && next.openSourcePartner) await next.openSourcePartner(home, replacement.id, "session");
    else next.navigate({ kind: "partners" });
  };
  return { owner, hidden, change };
}

export function HiddenPartners({ entries, visibility, t }: {
  entries: readonly { source: PartnerSourceView; row: PartnerSourceRow }[];
  visibility: ReturnType<typeof usePartnerVisibility>;
  t: Translator;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!entries.length) return null;
  return <>
    <Button tone="ghost" onClick={() => { setOpen(true); setFailed(false); }}>{t("partners.hidden")}</Button>
    {open && <Modal open showClose closeLabel={t("common.close")} title={t("partners.hidden")} onClose={() => setOpen(false)}>
      <div className="partner-group-form">
        {entries.map(({ source, row }) => <div key={JSON.stringify([source.key, row.id])} className="partner-group-pin-row">
          <span>{row.displayName} · {source.name}</span>
          <Button disabled={pending || source.status !== "online"}
            aria-label={t("partners.showInSidebar", { name: row.displayName }) + " · " + source.name}
            onClick={() => {
              setPending(true); setFailed(false);
              void visibility.change(source, row, false).catch(() => setFailed(true)).finally(() => setPending(false));
            }}>{t("partners.show")}</Button>
        </div>)}
        {failed && <p role="alert">{t("partners.actionFailed")}</p>}
      </div>
    </Modal>}
  </>;
}
