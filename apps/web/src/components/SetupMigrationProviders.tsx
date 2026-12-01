import type { SetupMarketOperations } from "../setup-market-operation.js";
import type { SetupProviderOperation, SetupProviderPreview } from "../setup-provider-migration.js";
import { SetupMigrationMarket } from "./SetupMigrationMarket.js";
import { ReceiveSetupCredentials } from "./SetupCredentialTransfer.js";
import type { Translator } from "./types.js";

export function SetupMigrationProviders({ owner, preview, operations, onReceivingResult, t }: {
  owner: string; preview?: SetupProviderPreview; operations: SetupMarketOperations<SetupProviderOperation>; onReceivingResult(): void; t: Translator;
}) {
  const items = (preview?.items ?? []).map(({ id, name, status }) => ({
    key: id, name, actionable: status === "ready",
    detail: status === "ready" ? undefined : <p>{t(`settings.setupProviders.${status}`)}</p>
  }));
  return <SetupMigrationMarket owner={owner} preview={preview} operations={operations} t={t} items={items}
    title={t("settings.setupProviders.title")} reviewLabel={t("settings.setupProviders.review")}
    retryLabel={t("settings.setupProviders.retry")} confirmedLabel={t("settings.setupProviders.confirmed")}
    reviewItem={async (item, signal) => {
      const { provider, credentialsRequired, addressChanged, close, apply, transferCredentials } = await preview!.review(item.key, signal);
      return { item, detail: <>
        <p><code>{provider.providerId}</code></p>
        {provider.runtimes.map(runtime => <details key={runtime.backendId} open>
          <summary>{runtime.backendId} · <code>{runtime.endpoint}</code></summary>
          {runtime.requestPath && <p>{t("settings.setupProviders.requestPath")} <code>{runtime.requestPath}</code></p>}
          {runtime.modelsEndpoint && <p>{t("settings.setupProviders.catalog")} <code>{runtime.modelsEndpoint}</code></p>}
          <ul>{runtime.models.map(model => <li key={model.modelId}><code>{model.modelId}</code>{model.endpoint && <> · <code>{model.endpoint}</code></>}</li>)}</ul>
        </details>)}
        {addressChanged && <p>{t("settings.setupProviders.addressChanged")}</p>}
        {transferCredentials ? <ReceiveSetupCredentials transfer={transferCredentials} onReceivingResult={onReceivingResult} section="settings.setupProviders" t={t} />
          : <p>{t(credentialsRequired ? "settings.setupProviders.credentials" : provider.enabled
            ? "settings.setupProviders.enabled" : "settings.setupProviders.disabled")}</p>}
      </>, confirmLabel: t(transferCredentials ? "settings.setupProviders.addWithoutCredentials" : "settings.setupProviders.add"), close,
        async apply(signal) { return [await apply(signal)]; }
      };
    }} />;
}
