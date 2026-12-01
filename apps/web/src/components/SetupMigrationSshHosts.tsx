import type { SetupSshHost } from "@joko/contracts";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function SetupMigrationSshHosts({ entries, openSettings, reviewHost, disabled, t }: {
  entries: readonly SetupSshHost[];
  openSettings?(): void;
  reviewHost?(host: SetupSshHost): void;
  disabled?: boolean;
  t: Translator;
}) {
  const title = t("settings.setupSsh.title");
  return <section aria-label={title}><h4>{title}</h4>
    <p>{t("settings.setupSsh.help")}</p>
    {entries.map(host => <details key={JSON.stringify([host.sourceTargetId, host.hostId])}>
      <summary>{host.hostId} · {host.sourceTargetName}</summary>
      <p>{host.backendId} · <code>{host.user}@{host.hostname}</code> · {host.port}</p>
      {host.hostKeyFingerprint ? <p>{t("settings.setupSsh.fingerprint")} <code>{host.hostKeyAlgorithm} · {host.hostKeyFingerprint}</code></p>
        : <p>{t("settings.setupSsh.unverified")}</p>}
      {host.hostKeyFingerprint && reviewHost && <Button disabled={disabled} onClick={() => reviewHost(host)}>{t("settings.setupSsh.review")}</Button>}
    </details>)}
    {openSettings && <Button onClick={openSettings}>{t("settings.setupSsh.open")}</Button>}
  </section>;
}
