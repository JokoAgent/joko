import { parseTaskSettingsLink } from "@joko/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppController } from "./controller.js";
import { translate } from "./i18n.js";
import { taskSettingsHash } from "./components/TaskSettingsLink.js";

type Offer = { id: string; revision: number; hash: string; panel: string; current(): boolean; finish(ok: boolean): void };

export function useRemoteSettingsNavigation(controller: AppController, enabled: boolean) {
  const api = enabled && typeof window !== "undefined" ? window.jokoDesktop?.remoteDesktop?.settingsNavigation : undefined;
  const live = useRef(controller);
  const pending = useRef<Offer | undefined>(undefined);
  const [delivery, setDelivery] = useState<Offer>();
  useLayoutEffect(() => { live.current = controller; }, [controller]);
  useEffect(() => {
    if (!api) return;
    let active = true;
    const stop = () => pending.current?.finish(false);
    const receive = (id: string, link?: string) => {
      if (!active) return;
      if (link === undefined) {
        if (pending.current?.id === id) stop();
        return;
      }
      const target = parseTaskSettingsLink(link);
      if (!target || pending.current) return;
      const { state } = live.current;
      const profile = state.activeProfile;
      const revision = state.navigationRevision ?? 0;
      const abort = new AbortController();
      const current = () => {
        const now = live.current.state;
        return active && !abort.signal.aborted && now.ready && now.connectionState === "connected" && !!profile?.managedLocal
          && profile.serverId === target.deviceId && !!now.activeProfile?.managedLocal && now.activeProfile.id === profile.id
          && now.activeProfile.serverId === profile.serverId && now.activeProfile.origin === profile.origin
          && now.activeProfile.deviceId === profile.deviceId && now.connectionGeneration === state.connectionGeneration
          && now.taskSource?.kind !== "joined" && now.sessionAccess?.role !== "guest";
      };
      const hash = taskSettingsHash(target, (key, values) => translate(state.effectiveLocale, key, values));
      const finish = (ok: boolean) => {
        if (pending.current !== offer) return;
        pending.current = undefined;
        abort.abort();
        void api.finish(id, ok).catch(() => undefined);
        if (active) setDelivery(undefined);
      };
      const offer: Offer = { id, revision, current, hash: hash ?? "", panel: "settings-panel-" + target.page, finish };
      pending.current = offer;
      const isCurrent = () => current() && (live.current.state.navigationRevision ?? 0) === revision;
      void api.claim(id).then(accepted => {
        if (!accepted || !hash || !isCurrent()) return finish(false);
        setDelivery(offer);
        live.current.navigate({ kind: "settings" }, {
          exactHash: hash, isCurrent, signal: abort.signal, onWorkspaceLeaveCancel: () => finish(false)
        });
      }).catch(() => finish(false));
    };
    const unsubscribe = api.subscribe(receive);
    window.addEventListener("pagehide", stop);
    return () => {
      active = false;
      stop();
      unsubscribe();
      window.removeEventListener("pagehide", stop);
    };
  }, [api]);

  const { state } = controller;
  useEffect(() => {
    if (!delivery || pending.current !== delivery) return;
    const revision = state.navigationRevision ?? 0;
    if (!delivery.current()) return delivery.finish(false);
    if (revision === delivery.revision) return;
    if (revision !== delivery.revision + 1 || state.route.kind !== "settings" || window.location.hash !== delivery.hash) {
      return delivery.finish(false);
    }
    const frame = requestAnimationFrame(() => {
      const now = live.current.state;
      const panel = document.getElementById(delivery.panel);
      delivery.finish(delivery.current() && now.navigationRevision === revision && now.route.kind === "settings"
        && window.location.hash === delivery.hash && panel?.getAttribute("role") === "tabpanel"
        && !!panel.closest(".settings-page") && panel.getClientRects().length > 0);
    });
    return () => cancelAnimationFrame(frame);
  }, [delivery, state.navigationRevision, state.route, state.connectionGeneration, state.activeProfile, state.connectionState]);
}
