import { useEffect, useRef, useState } from "react";
import type { SetupExtensionFollowup, SetupExtensionOperation, SetupExtensionsPreview } from "../setup-extension-migration.js";
import type { SetupMarketOperations } from "../setup-market-operation.js";
import { ExtensionPackagePreview } from "./ExtensionPackageDialogs.js";
import { SetupMigrationMarket } from "./SetupMigrationMarket.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function SetupMigrationExtensions({ owner, preview, operations, openSetup, t }: {
  owner: string; preview?: SetupExtensionsPreview; operations: SetupMarketOperations<SetupExtensionOperation>; t: Translator;
  openSetup?(extensionId: string): void;
}) {
  const [updates, setUpdates] = useState<ReadonlyMap<string, readonly SetupExtensionFollowup[]>>(new Map());
  const [setupError, setSetupError] = useState(""), [opening, setOpening] = useState(false);
  const request = useRef<AbortController>(undefined);
  useEffect(() => {
    setUpdates(new Map()); setSetupError(""); setOpening(false);
    return () => { request.current?.abort(); request.current = undefined; };
  }, [owner, preview]);
  function record(key: string, rows: readonly SetupExtensionFollowup[]) {
    setUpdates(previous => new Map(previous).set(key, rows));
  }
  async function configure(key: string, binding: SetupExtensionFollowup) {
    if (!preview?.inspectSetup || !openSetup || request.current) return;
    const active = new AbortController();
    request.current = active; setSetupError(""); setOpening(true);
    try {
      const current = await preview.inspectSetup(key, active.signal);
      if (active.signal.aborted) return;
      record(key, current);
      if (current.some(row => row.id === binding.id && row.name === binding.name)) openSetup(binding.id);
    } catch (reason) { if (!active.signal.aborted) setSetupError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (!active.signal.aborted) { request.current = undefined; setOpening(false); } }
  }
  const items = (preview?.items ?? []).map(item => ({ key: item.key, name: item.source.packageName ?? item.source.bindings[0]!.name, backendId: item.source.backendId,
    enabled: item.source.enabled, actionable: item.status === "toggle" || item.status === "install", detail: <>
      <p>{t(`settings.setupPlugins.${item.status}`)}</p>
      <p>{t("settings.setupPlugins.bindingsLabel", { names: item.source.bindings.map(binding => binding.name).join(", ") })}</p>
      {item.source.version && <p>{t("settings.setupSkills.sourceVersion", { version: item.source.version })}</p>}
      {item.target?.version && <p>{t("settings.setupPlugins.targetVersion", { version: item.target.version })}</p>}
      {item.source.gitMarketName && <p>{t("settings.setupPlugins.market", { name: item.source.gitMarketName })}</p>}
      {openSetup && (updates.get(item.key) ?? item.pendingSetup ?? []).map(binding => <Button key={binding.id} disabled={opening}
        onClick={() => { void configure(item.key, binding); }}>{t("settings.setupPlugins.configure", { name: binding.name })}</Button>)}
    </> }));
  return <><SetupMigrationMarket owner={owner} preview={preview} operations={operations} t={t} items={items}
    title={t("settings.setupPlugins.title")} unavailable={preview?.unavailable ? t("settings.setupPlugins.unavailable") : undefined}
    reviewLabel={t("settings.setupPlugins.review")} retryLabel={t("settings.setupPlugins.retry")}
    choice={enabled => t("settings.setupPlugins.choice", { value: t(enabled ? "common.on" : "common.off") })}
    reviewItem={async (item, signal) => {
      const review = await preview!.review(item.key, signal);
      return { item, detail: <>
        {review.installation && <ExtensionPackagePreview preview={review.installation} t={t} />}
        {review.bindings.map(binding => <div key={binding.id}><strong>{binding.bindingName}</strong>
          {binding.permissions.length > 0 && <><p>{t("extensions.permissions")}</p><ul>{binding.permissions.map(permission =>
            <li key={permission.id}>{permission.label} · {t(permission.granted ? "settings.setupPlugins.granted" : "settings.setupPlugins.ungranted")} · {
              t(permission.required ? "settings.setupPlugins.required" : "settings.setupPlugins.optional")}<br />{permission.description}</li>)}</ul></>}
          {binding.requirements.length > 0 && <><p>{t("extensions.setup.required")}</p><ul>{binding.requirements.map(field =>
            <li key={field.id}>{field.label} · {t(field.required ? "settings.setupPlugins.required" : "settings.setupPlugins.optional")}<br />{field.description}</li>)}</ul></>}
        </div>)}
      </>, confirmLabel: t(review.installation ? "extensions.package.install" : "settings.setupPlugins.apply"), close: review.close,
      async apply(signal) {
        const receipts = await review.apply(signal);
        if (preview?.inspectSetup && receipts.some(receipt => receipt.state === "installed" || receipt.state === "configured")) {
          try { record(item.key, await preview.inspectSetup(item.key, signal)); }
          catch { /* The receiving package receipt already settled. */ }
        }
        return receipts;
      } };
    }} />
    {setupError && <p role="alert">{setupError}</p>}
  </>;
}
