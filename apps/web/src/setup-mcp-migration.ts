import { create, equals } from "@bufbuild/protobuf";
import { McpTransport, OperationMutationSchema, SetupMcpServerSchema, type SetupMcpCredentialTransferReview, type SetupMcpServer } from "@joko/contracts";
import { createSetupMarketOperations, type SetupMarketJournal, type SetupMarketOperations } from "./setup-market-operation.js";
import { randomUuid } from "./web-crypto.js";

type PortableMcpServer = Pick<SetupMcpServer, "mcpServerId" | "displayName" | "transport" | "endpoint" | "enabled" | "credentialsRequired">;

export interface SetupMcpOperation {
  operationId: string;
  itemKey: string;
  name: string;
  server: PortableMcpServer;
  expiresAt: number;
}

function isLoopback(url: URL) {
  return /^127\./u.test(url.hostname) || ["localhost", "localhost.", "[::1]"].includes(url.hostname);
}

function validServer(value: unknown): value is PortableMcpServer {
  if (!value || typeof value !== "object") return false;
  const { mcpServerId, displayName, transport, endpoint, enabled, credentialsRequired } = value as Partial<PortableMcpServer>;
  if (typeof mcpServerId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(mcpServerId)
    || typeof displayName !== "string" || !displayName.trim() || displayName.length > 256 || /[\0-\x1f\x7f]/u.test(displayName)
    || transport !== McpTransport.HTTPS_STREAMABLE_HTTP && transport !== McpTransport.HTTP_SSE
    || typeof endpoint !== "string" || endpoint.length > 2_048 || typeof enabled !== "boolean" || typeof credentialsRequired !== "boolean") return false;
  try {
    const url = new URL(endpoint);
    return url.href === endpoint && !url.username && !url.password && !url.search && !url.hash
      && (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch {
    return false;
  }
}

export function validSetupMcpOperation(value: unknown): value is SetupMcpOperation {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<SetupMcpOperation>;
  return typeof row.operationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.operationId)
    && validServer(row.server) && row.itemKey === row.server.mcpServerId && row.name === row.server.displayName && Number.isSafeInteger(row.expiresAt);
}

export function setupMcpMutation({ server }: SetupMcpOperation) {
  const { transport, endpoint, displayName, mcpServerId } = server;
  const value = { endpoint };
  return create(OperationMutationSchema, { payload: { case: "upsertMcpServer", value: { mcpServerId, expectedRevision: { value: 0n },
    server: { transport, displayName, enabled: mcpSetupEnablesServer(server), credentialBindings: [],
      transportConfig: transport === McpTransport.HTTP_SSE ? { case: "sse", value } : { case: "streamableHttp", value } }
  } } });
}

export function createSetupMcpOperations(journal: SetupMarketJournal<SetupMcpOperation>) {
  return createSetupMarketOperations(journal, setupMcpMutation, (original, operation) => {
    const result = operation.result?.payload;
    const confirmed = result?.case === "mcpServer" ? result.value.mcpServerId === original.server.mcpServerId
      : result?.case === "acknowledgement" && result.value.accepted;
    if (!confirmed) {
      throw new Error("The node did not confirm the original MCP settings.");
    }
    return { state: "configured", operationId: original.operationId };
  }, original => Date.now() >= original.expiresAt);
}

export function mcpSetupEnablesServer(server: PortableMcpServer): boolean {
  return server.enabled && !server.credentialsRequired && !isLoopback(new URL(server.endpoint));
}

export interface SetupMcpPreview {
  items: readonly { server: SetupMcpServer; ready: boolean }[];
  review(id: string, signal: AbortSignal): Promise<{ server: PortableMcpServer;
    apply(signal: AbortSignal): ReturnType<SetupMarketOperations<SetupMcpOperation>["submit"]>;
    transferCredentials?(signal: AbortSignal): Promise<SetupMcpCredentialProgress>;
    close(): void }>;
}

export type SetupMcpCredentialProgress = { readonly state: "applied" }
  | { readonly state: "review"; readonly review: SetupMcpCredentialTransferReview };
export interface SetupMcpCredentialReviews {
  list(signal: AbortSignal): Promise<readonly SetupMcpCredentialTransferReview[] | undefined>;
  decide(id: string, approve: boolean, signal: AbortSignal): Promise<SetupMcpCredentialTransferReview | undefined>;
}

export function createSetupMcpPreview(
  entries: readonly SetupMcpServer[], destinationIds: ReadonlySet<string>,
  readSource: (signal: AbortSignal) => Promise<readonly SetupMcpServer[] | undefined>,
  readDestination: (signal: AbortSignal) => Promise<ReadonlySet<string>>,
  operations: SetupMarketOperations<SetupMcpOperation>, assertCurrent: () => void,
  transfer?: (server: SetupMcpServer, transferId: string, signal: AbortSignal) => Promise<SetupMcpCredentialProgress>
): SetupMcpPreview {
  const unique = new Set<string>();
  const items = entries.slice(0, 64).flatMap(entry => {
    if (!validServer(entry) || unique.has(entry.mcpServerId)) return [];
    unique.add(entry.mcpServerId);
    return [{ server: entry, ready: !destinationIds.has(entry.mcpServerId) }];
  });
  const expiresAt = Date.now() + 30 * 60_000;
  return { items, async review(id, signal) {
    const original = items.find(row => row.ready && row.server.mcpServerId === id)?.server;
    if (!original) throw new Error("The original MCP server is unavailable for setup.");
    let active = true;
    const current = (signal: AbortSignal) => {
      signal.throwIfAborted(); assertCurrent();
      if (!active || Date.now() >= expiresAt) throw new Error("The MCP server preview expired.");
    };
    const requireOriginal = async (signal: AbortSignal) => {
      current(signal);
      const [from, to] = await Promise.all([readSource(signal), readDestination(signal)]);
      current(signal);
      const still = from?.find(server => server.mcpServerId === id);
      if (!still || !equals(SetupMcpServerSchema, create(SetupMcpServerSchema, original), still) || to.has(id)) {
        throw new Error("The MCP server or its receiving configuration changed. Preview the source again.");
      }
    };
    await requireOriginal(signal);
    const { mcpServerId, displayName, transport, endpoint, enabled, credentialsRequired } = original;
    const server = { mcpServerId, displayName, transport, endpoint, enabled, credentialsRequired };
    const transferId = transfer && original.credentialTransferRevision ? randomUuid() : undefined;
    return { server, close: () => { active = false; },
      transferCredentials: transferId && transfer ? async signal => {
        current(signal);
        const progress = await transfer(original, transferId, signal);
        current(signal);
        return progress;
      } : undefined,
      async apply(signal) {
        await requireOriginal(signal);
        return operations.submit({ server, itemKey: mcpServerId, name: displayName, expiresAt, operationId: randomUuid() }, signal);
      }
    };
  } };
}
