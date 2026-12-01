import { ProviderKind, type SetupCredentialHints } from "@joko/contracts";
import { setupMessagingChannelLabel } from "../messaging-channel-label.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function SetupMigrationCredentialChecklist({ checklist, openSettings, t }: {
  checklist: SetupCredentialHints;
  openSettings?(section: "providers" | "messaging"): void;
  t: Translator;
}) {
  const { nativeProviders } = checklist;
  const channels = checklist.messagingChannels.flatMap(channel => setupMessagingChannelLabel(channel) ?? []);
  if (!nativeProviders.length && !channels.length) return null;
  const title = t("settings.setupCredentials.title");
  return <section aria-label={title}><h4>{title}</h4>
    <ul>{nativeProviders.map(provider => <li key={JSON.stringify([provider.backendId, provider.providerId, provider.kind])}>
      {provider.displayName} · {provider.backendId} · {t(provider.kind === ProviderKind.API_KEY ? "settings.setupCredentials.addKey" : "settings.setupCredentials.signIn")}
    </li>)}
      {channels.map(channel => <li key={channel}>{channel} · {t("settings.setupCredentials.connectChannel")}</li>)}</ul>
    {openSettings && nativeProviders.length > 0 && <Button onClick={() => openSettings("providers")}>{t("settings.setupCredentials.openProviders")}</Button>}
    {openSettings && channels.length > 0 && <Button onClick={() => openSettings("messaging")}>{t("settings.setupCredentials.openMessaging")}</Button>}
  </section>;
}
