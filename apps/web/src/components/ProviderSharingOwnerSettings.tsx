import { useEffect, useState, type JSX } from "react";
import type { GetHostedAgentCatalogResponse } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { readProviderSharingInvitation, clearProviderSharingInvitation } from "../provider-sharing-invitation.js";
import { ProviderSharingSettings } from "./ProviderSharingSettings.js";

export function ProviderSharingOwnerSettings({ controller }: { readonly controller: AppController }): JSX.Element | null {
  const profile = controller.state.activeProfile, api = controller.providerSharing, read = controller.readProviderSharingCatalog;
  const [initialLink] = useState(readProviderSharingInvitation);
  const nodeKey = JSON.stringify([profile?.id, profile?.serverId, profile?.origin, profile?.endpointPublicKey, controller.state.connectionGeneration]);
  const [result, setResult] = useState<{ api: typeof api; read: typeof read; nodeKey: string; catalog: GetHostedAgentCatalogResponse }>();
  const catalog = result && result.api === api && result.read === read && result.nodeKey === nodeKey ? result.catalog : undefined;
  useEffect(() => {
    if (initialLink && api && profile && controller.state.connectionState === "connected") clearProviderSharingInvitation(initialLink);
  }, [initialLink, api, profile, controller.state.connectionState]);
  useEffect(() => {
    setResult(undefined); if (!api || !read) return;
    const lifetime = new AbortController(); let reading = false;
    const refresh = async () => {
      if (reading || lifetime.signal.aborted) return; reading = true;
      try { const value = await read(lifetime.signal); if (!lifetime.signal.aborted) setResult({ api, read, nodeKey, catalog: value }); }
      catch { if (!lifetime.signal.aborted) setResult(undefined); }
      finally { reading = false; }
    };
    void refresh(); const timer = window.setInterval(() => { void refresh(); }, 5_000);
    return () => { lifetime.abort(); window.clearInterval(timer); };
  }, [api, read, nodeKey]);
  if (!api || !profile || controller.state.connectionState !== "connected") return null;
  return <ProviderSharingSettings api={api} nodeKey={nodeKey} readCatalog={read} endpointPublicKey={profile.endpointPublicKey}
    nodeName={profile.name} catalog={catalog} language={controller.state.effectiveLocale} {...(initialLink ? { initialLink } : {})} />;
}
