import { useEffect, useState, type JSX } from "react";
import type { GetHostedAgentCatalogResponse } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { readProviderSharingInvitation, clearProviderSharingInvitation } from "../provider-sharing-invitation.js";
import { ProviderSharingSettings } from "./ProviderSharingSettings.js";

export function ProviderSharingOwnerSettings({ controller }: { readonly controller: AppController }): JSX.Element | null {
  const profile = controller.state.activeProfile, api = controller.providerSharing, read = controller.readProviderSharingCatalog;
  const [initialLink] = useState(readProviderSharingInvitation);
  const nodeKey = JSON.stringify([profile?.id, profile?.serverId, profile?.origin, profile?.endpointPublicKey, controller.state.connectionGeneration]);
  const connected = Boolean(profile && controller.state.connectionState === "connected");
  const [result, setResult] = useState<{ api: typeof api; read: typeof read; nodeKey: string;
    catalog: GetHostedAgentCatalogResponse | undefined; refresh: () => Promise<void> }>();
  const directory = result && result.api === api && result.read === read && result.nodeKey === nodeKey ? result : undefined;
  useEffect(() => {
    if (initialLink && api && profile && controller.state.connectionState === "connected") clearProviderSharingInvitation(initialLink);
  }, [initialLink, api, profile, controller.state.connectionState]);
  useEffect(() => {
    setResult(undefined); if (!api || !read || !connected) return;
    const lifetime = new AbortController(); let reading = false;
    const refresh = async (): Promise<void> => {
      if (reading || lifetime.signal.aborted) return; reading = true;
      let value: GetHostedAgentCatalogResponse | undefined;
      try { value = await read(lifetime.signal); }
      catch { value = undefined; }
      finally { reading = false; }
      if (!lifetime.signal.aborted) setResult({ api, read, nodeKey, catalog: value?.format === 1 ? value : undefined, refresh });
    };
    void refresh(); const timer = window.setInterval(() => { void refresh(); }, 5_000);
    return () => { lifetime.abort(); window.clearInterval(timer); };
  }, [api, read, nodeKey, connected]);
  if (!api || !profile || controller.state.connectionState !== "connected") return null;
  const managed = controller.state.managedOrchestratorStatus;
  const localOwner = profile.managedLocal && managed?.state === "ready" && profile.id === managed.connection.profileId
    && profile.serverId === managed.connection.serverId ? { profileId: profile.id, serverId: profile.serverId } : undefined;
  return <ProviderSharingSettings api={api} nodeKey={nodeKey} readCatalog={read} endpointPublicKey={profile.endpointPublicKey}
    localOwner={localOwner}
    nodeName={profile.name} catalog={directory?.catalog} refreshCatalog={directory?.refresh} catalogFailed={!!directory && !directory.catalog}
    language={controller.state.effectiveLocale} {...(initialLink ? { initialLink } : {})} />;
}
