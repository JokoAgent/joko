import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ManagePluginEngineAccountRequestSchema, PluginEngineAccountPool, PluginEngineAccountReceipt } from "./gen/joko/v1/plugin_engine_account_pb.js";

export type PluginEngineAccountAction = NonNullable<MessageInitShape<typeof ManagePluginEngineAccountRequestSchema>["action"]>;
export interface PluginEngineAccountsApi {
  readonly ownerKey: string;
  read(backendId: string, refresh: boolean, signal: AbortSignal, sessionId?: string, providerId?: string, refreshAccountId?: string): Promise<PluginEngineAccountPool>;
  refreshUsage?(backendId: string, accountId: string, signal: AbortSignal, sessionId?: string, providerId?: string): Promise<PluginEngineAccountPool>;
  watch?(backendId: string, signal: AbortSignal, sessionId?: string, providerId?: string): AsyncIterable<PluginEngineAccountPool>;
  receipt(backendId: string, operationId: string, signal: AbortSignal, providerId?: string): Promise<PluginEngineAccountReceipt | undefined>;
  manage(pool: PluginEngineAccountPool, action: PluginEngineAccountAction, operationId: string, signal: AbortSignal,
    beforeDispatch: () => void, secret?: string): Promise<PluginEngineAccountReceipt>;
}
