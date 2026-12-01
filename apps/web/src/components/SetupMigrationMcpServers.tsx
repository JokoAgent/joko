import { McpTransport } from "@joko/contracts";
import { mcpSetupEnablesServer, type SetupMcpOperation, type SetupMcpPreview } from "../setup-mcp-migration.js";
import type { SetupMarketOperations } from "../setup-market-operation.js";
import { SetupMigrationMarket } from "./SetupMigrationMarket.js";
import { ReceiveSetupCredentials } from "./SetupCredentialTransfer.js";
import type { Translator } from "./types.js";

export function SetupMigrationMcpServers({ owner, preview, operations, onReceivingResult, t }: {
  owner: string; preview?: SetupMcpPreview; operations: SetupMarketOperations<SetupMcpOperation>; onReceivingResult(): void; t: Translator;
}) {
  const items = (preview?.items ?? []).map(({ server, ready }) => ({
    key: server.mcpServerId, name: server.displayName, actionable: ready,
    detail: ready ? undefined : <p>{t("settings.setupMcp.existing")}</p>
  }));
  return <SetupMigrationMarket owner={owner} preview={preview} operations={operations} t={t} items={items}
    title={t("tools.mcp")} reviewLabel={t("settings.setupMcp.review")} retryLabel={t("settings.setupMcp.retry")}
    confirmedLabel={t("settings.setupMcp.confirmed")} reviewItem={async (item, signal) => {
      const { server, apply, close, transferCredentials } = await preview!.review(item.key, signal);
      return { item, detail: <>
        <p>{server.transport === McpTransport.HTTP_SSE ? "SSE" : "Streamable HTTP"} · <code>{server.endpoint}</code></p>
        {server.credentialsRequired ? <p>{t("settings.setupMcp.credentials")}</p>
          : <p>{t(mcpSetupEnablesServer(server) ? "settings.setupMcp.connect" : "settings.setupMcp.disabled")}</p>}
        {transferCredentials && <ReceiveSetupCredentials transfer={transferCredentials} onReceivingResult={onReceivingResult} section="settings.setupMcp" t={t} />}
      </>, confirmLabel: t("settings.setupMcp.add"), close,
        async apply(signal) { return [await apply(signal)]; }
      };
    }} />;
}
