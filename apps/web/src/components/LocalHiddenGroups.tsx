import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AppController } from "../controller.js";
import { withLocalReceiptLock } from "../local-state.js";
import type { Translator } from "./types.js";
import { Button, Modal } from "./ui.js";

const changed = "joko-hidden-groups";

function decode(raw: string | null): Set<string> {
  try {
    const ids: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === "string" && id));
  } catch { /* Invalid device preferences never hide a conversation. */ }
  return new Set();
}

function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh);
  window.addEventListener(changed, refresh);
  return () => {
    window.removeEventListener("storage", refresh);
    window.removeEventListener(changed, refresh);
  };
}

export interface LocallyHiddenGroup {
  owner: string;
  id: string;
  name: string;
  kind: "local" | "network";
  restore?: () => Promise<void>;
}

export function useGroupVisibility(controller: AppController) {
  const { activeProfile: profile, connectionGeneration, connectionState } = controller.state;
  const key = profile && "joko.hidden-groups.v1:" + JSON.stringify([profile.serverId, profile.id, profile.origin, profile.deviceId]);
  const owner = JSON.stringify([key, connectionGeneration, connectionState]);
  const raw = useSyncExternalStore(subscribe, () => {
    try { return key ? window.localStorage.getItem(key) : null; } catch { return null; }
  }, () => null);
  const ids = useMemo(() => decode(raw), [raw]);
  const current = useRef<{ owner: string; controller: AppController } | undefined>(undefined);
  useLayoutEffect(() => {
    current.current = { owner, controller };
    return () => { current.current = undefined; };
  }, [owner, controller]);

  // Store only the original local ID or full host/room/join tuple. Names and
  // recovery actions always come from the current authorized directory.
  const change = async (id: string, hide: boolean, route?: string) => {
    if (!key || connectionState !== "connected") return;
    await withLocalReceiptLock(window, key, async () => {
      const active = current.current;
      if (active?.owner !== owner) return;
      const next = decode(window.localStorage.getItem(key));
      if (next.has(id) === hide) return;
      if (hide) next.add(id); else next.delete(id);
      if (next.size) window.localStorage.setItem(key, JSON.stringify([...next]));
      else window.localStorage.removeItem(key);
      window.dispatchEvent(new Event(changed));
      const selected = active.controller.state.route;
      if (hide && selected.kind === "partners" && selected.groupId === route) active.controller.navigate({ kind: "partners" });
    });
  };
  return {
    hide: (id: string, route: string) => change(id, true, route),
    hidden: (id: string, name: string, kind: LocallyHiddenGroup["kind"], available: boolean): LocallyHiddenGroup | undefined =>
      ids.has(id) ? { owner, id, name, kind, restore: available ? () => change(id, false) : undefined } : undefined
  };
}

export function LocalHiddenGroups({ groups, t }: { groups: readonly LocallyHiddenGroup[]; t: Translator }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState<string>();
  const owner = groups[0]?.owner;
  useLayoutEffect(() => { setOpen(false); setFailed(undefined); }, [owner]);
  if (!owner) return null;
  return <>
    <Button tone="ghost" onClick={() => setOpen(true)}>{t("partnerGroup.hiddenHere")}</Button>
    {open && <Modal open showClose closeLabel={t("common.close")} title={t("partnerGroup.hiddenHere")} onClose={() => setOpen(false)}>
      <div className="partner-group-form">
        {groups.map(group => <div key={group.id} className="partner-group-pin-row">
          <span>{group.name} · {t(group.kind === "network" ? "partnerGroup.shared" : "partnerGroup.local")}</span>
          <Button disabled={!group.restore} aria-label={t("partnerGroup.restoreHere", { name: group.name })} onClick={() => {
            setFailed(undefined);
            void group.restore?.().catch(() => setFailed(group.id));
          }}>{t("partnerGroup.restore")}</Button>
          {failed === group.id && <small role="alert">{t("partnerGroup.visibilityFailed")}</small>}
        </div>)}
      </div>
    </Modal>}
  </>;
}
