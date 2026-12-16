import { createHash, randomUUID } from "node:crypto";
import { toJson } from "@bufbuild/protobuf";
import { claudeMcpServerName } from "@joko/adapter-claude-code";
import * as contract from "@joko/contracts";
import type { OrchestratorApplication } from "./application.js";
import { SdkMcpClientFactory, type McpClientFactory } from "./mcp-router.js";
import { standaloneMcpProfileEvidence, type standaloneMcpBindings, type StandaloneMcpServer } from "./standalone-mcp-config.js";
import type { StandaloneTaskConnection } from "./standalone-task-connection.js";

export function standaloneMcpToolName(backendId: string, serverId: string, toolName: string) {
  const serverName = backendId === "claude-code" ? claudeMcpServerName(serverId) : serverId;
  return "mcp__" + serverName + "__" + toolName;
}

export function standaloneMcpFactory(backendId: string, servers: readonly StandaloneMcpServer[]): McpClientFactory | undefined {
  if (!servers.length) return undefined;
  const defaultStartup = backendId === "codex" ? 600_000 : 10_000;
  const defaultRequest = 600_000;
  const clients = new Map(servers.map(server => [server.id, new SdkMcpClientFactory(
    server.startupTimeoutMs ?? defaultStartup,
    server.requestTimeoutMs ?? defaultRequest
  )]));
  const fallback = new SdkMcpClientFactory();
  return { connect: input => (clients.get(input.config.id) ?? fallback).connect(input) };
}

export function standaloneCodexMcpTimeouts(
  backendId: string,
  servers: readonly StandaloneMcpServer[]
): ((serverId: string) => { readonly startupTimeoutMs?: number; readonly requestTimeoutMs?: number } | undefined) | undefined {
  if (backendId !== "codex" || !servers.length) return undefined;
  const byId = new Map(servers.map(server => [server.id, Object.freeze({
    startupTimeoutMs: server.startupTimeoutMs ?? 600_000,
    requestTimeoutMs: server.requestTimeoutMs ?? 600_000
  })]));
  return (serverId: string) => byId.get(serverId);
}

export async function provisionStandaloneMcp(connection: StandaloneTaskConnection, bindings: ReturnType<typeof standaloneMcpBindings>, backendId: string) {
  const servers: string[] = [], references: string[] = [];
  const receipts = [];
  const tools = new Map<string, { serverId: string; toolName: string }>();
  const close = async () => {
    const failures: unknown[] = [];
    for (const id of servers.toReversed()) {
      try { await connection.submit({ payload: { case: "deleteMcpServer", value: { mcpServerId: id } } }, AbortSignal.timeout(5_000)); }
      catch (error) { failures.push(error); }
    }
    for (const id of references.toReversed()) {
      try { await connection.submit({ payload: { case: "deleteCredential", value: { credentialReferenceId: id } } }, AbortSignal.timeout(5_000)); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "The private MCP configuration could not be fully retired.");
  };
  try {
    for (const { server, headers } of bindings) {
      const credentialBindings = [];
      for (const binding of headers) {
        const reference = "cred_" + randomUUID();
        await connection.installCredential(server.id, reference, "Standalone MCP header", contract.CredentialKind.HEADER_SECRET, binding.value);
        references.push(reference);
        credentialBindings.push({ target: contract.McpCredentialTarget.HEADER, targetName: binding.header, credentialReferenceId: reference });
      }
      const result = await connection.submit({ payload: { case: "upsertMcpServer", value: { mcpServerId: server.id, expectedRevision: { value: 0n },
        server: { displayName: server.id, enabled: true, transport: contract.McpTransport.HTTPS_STREAMABLE_HTTP, credentialBindings,
          transportConfig: { case: "streamableHttp", value: { endpoint: server.url } } } } } });
      if (result?.case !== "mcpServer" || result.value.mcpServerId !== server.id) throw new Error("The private MCP server registration could not be confirmed.");
      servers.push(server.id);
      if (result.value.state !== contract.McpServerState.CONNECTED || !result.value.runtimeGeneration || !result.value.enabled
        || result.value.transport !== contract.McpTransport.HTTPS_STREAMABLE_HTTP || result.value.credentialBindings.some(item => !item.configured)) {
        throw new Error("The private MCP server did not confirm a connected tool catalog.");
      }
      const catalog = result.value.tools.toSorted((a, b) => a.toolId.localeCompare(b.toolId, "en"));
      for (const tool of catalog) {
        if (tool.toolProviderId !== "mcp:" + server.id) throw new Error("The confirmed tool belongs to a different MCP service.");
        const name = standaloneMcpToolName(backendId, server.id, tool.name);
        if (tools.has(name)) throw new Error("Two declared MCP tools have the same native name.");
        tools.set(name, { serverId: server.id, toolName: tool.name });
      }
      const catalogSha256 = createHash("sha256").update(JSON.stringify(catalog.map(tool => toJson(contract.ToolDescriptorSchema, tool)))).digest("hex");
      receipts.push({ ...standaloneMcpProfileEvidence([server])[0]!, runtimeGeneration: result.value.runtimeGeneration.toString(), toolCount: catalog.length, catalogSha256 });
    }
    return { receipts, tools, close };
  } catch (error) { await close(); throw error; }
}

/** The standalone process owns a private Router. Only its admitted Session can use these external services. */
export function bindStandaloneMcp(application: OrchestratorApplication, owner: StandaloneTaskConnection,
  scope: { sessionId: string; backendId: string; targetId: string; generation: () => bigint | undefined }, mcp: Awaited<ReturnType<typeof provisionStandaloneMcp>>) {
  const declared = new Map(mcp.receipts.map(server => [server.id, Number(server.runtimeGeneration)]));
  const connection = application.store.getConnection(owner.connectionId);
  const router = application.mcpRouter!;
  const ownsTool = (serverId: string, toolName: string) => declared.has(serverId) && router.get(serverId).runtimeGeneration === declared.get(serverId)
    && mcp.tools.get(standaloneMcpToolName(scope.backendId, serverId, toolName))?.serverId === serverId;
  router.setNativeToolAdmission(async (sessionId, serverId, toolName, args, signal) => {
    if (!declared.has(serverId)) return application.sessionHost.authorizeNativeBridgeTool(sessionId, serverId, toolName, args, signal);
    const assertSession = () => {
      signal.throwIfAborted();
      application.store.authorizeConnection(connection.id, connection.authKeyDigest);
      const { descriptor } = application.store.getSession(sessionId);
      if (sessionId !== scope.sessionId || descriptor.backendId !== scope.backendId || descriptor.targetId !== scope.targetId
        || BigInt(descriptor.binding.generation) !== scope.generation() || !ownsTool(serverId, toolName) || descriptor.archived || descriptor.deletedAt !== undefined) {
        throw new Error("The external MCP service belongs to a different standalone Session.");
      }
    };
    assertSession();
    const admission = await application.sessionHost.authorizeNativeBridgeTool(sessionId, serverId, toolName, args, signal);
    const item = admission.inputQueueItem;
    const queue = item && application.store.getQueueItem(item.id);
    if (!item || !queue?.attemptId || queue.sessionId !== sessionId || queue.backendInstanceGeneration === undefined
      || queue.attemptId !== item.attemptId || queue.runId !== item.runId) throw new Error("The external MCP call has no original native turn.");
    let root = queue;
    const seen = new Set([root.id]);
    while (root.body.automaticContinuation) {
      const parent = root.body.automaticContinuation.sourceRunId;
      const source = application.store.findQueueItemByRunId(sessionId, parent, { includeCleared: true });
      if (!source || seen.has(source.id) || application.sessionHost.readAutomaticRunContinuation(sessionId, parent).child?.id !== root.id) {
        throw new Error("The original standalone MCP input could not be confirmed.");
      }
      seen.add(source.id);
      root = source;
    }
    if (application.store.findOperation(root.operationId)?.connectionId !== owner.connectionId) throw new Error("A different Connection owns this MCP input.");
    const assertCurrent = () => {
      assertSession(); admission.assertCurrent();
      const current = application.store.getQueueItem(queue.id), run = application.store.getRun(queue.runId).descriptor;
      if (!["dispatching", "backend_accepted"].includes(current.state) || !["queued", "running", "waiting", "retrying"].includes(run.state)
        || current.attemptId !== queue.attemptId || run.activeAttemptId !== queue.attemptId || current.operationId !== queue.operationId) {
        throw new Error("The original standalone MCP turn is no longer active.");
      }
    };
    assertCurrent();
    if (scope.backendId !== "codex") return { ...admission, assertCurrent };
    // Codex can send a native MCP call without an Adapter permission card. Ask the original queue owner before its HTTP effect.
    const approved = await application.sessionHost.requestOwnerToolApproval({ id: "standalone-mcp-" + randomUUID(), queueId: queue.id,
      connectionId: owner.connectionId, generation: Number(scope.generation()), title: "Allow this external MCP tool call?",
      tool: "mcp__" + serverId + "__" + toolName, summary: application.credentials!.redactText(JSON.stringify(args)), assertCurrent }, signal);
    assertCurrent();
    if (!approved) throw new Error("The external MCP call was not approved.");
    return { ...admission, assertCurrent };
  }, (sessionId, targetId, serverId, toolName) => scope.backendId === "codex" && scope.sessionId === sessionId && scope.targetId === targetId && ownsTool(serverId, toolName));
}
