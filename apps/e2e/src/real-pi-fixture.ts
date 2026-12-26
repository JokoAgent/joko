import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PiManagedProvider, PiManagedSettings } from "@joko/adapter-pi";
import type { DeviceKind } from "@joko/contracts";
import {
  createOrchestratorApplication,
  createInternalServer,
  createLinkspanIngress,
  createPublicServer,
  type OrchestratorApplication,
  type OrchestratorApplicationDependencies,
  type OrchestratorConfig
} from "@joko/orchestrator";

import {
  createE2eClients,
  type E2eClients,
  type PairedClient
} from "./connect-clients.js";

export const REAL_PI_PROVIDER_ID = "joko-e2e-local";
export const REAL_PI_MODEL_ID = "joko-e2e-model";
export const REAL_PI_RESPONSE_TEXT = "real npm Pi reached Orchestrator over binary Connect";

export interface CapturedProviderRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Readonly<Record<string, unknown>>;
}

export type RealPiProviderReply =
  | { readonly kind: "text"; readonly text: string; readonly reportedModel?: string; readonly outputLimited?: boolean; readonly thinking?: string; readonly holdAfterThinking?: Promise<void>;
      readonly textDeltas?: AsyncIterable<string> }
  | { readonly kind: "contextOverflow" }
  | { readonly kind: "requestBodyLimit" }
  | { readonly kind: "inputItemLimit" }
  | { readonly kind: "invalidRequest" }
  | { readonly kind: "rateLimit"; readonly resetAt: number }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly callId?: string;
      readonly thinking?: string;
      readonly holdAfterThinking?: Promise<void>;
    };

export type RealPiProviderResponder = (input: {
  readonly request: CapturedProviderRequest;
  readonly requestNumber: number;
}) => RealPiProviderReply | Promise<RealPiProviderReply>;

export interface RealPiSystemFixtureOptions {
  /** Reopen this fixture's saved Provider endpoint before the node starts its recovery workers. */
  readonly persistedProviderPort?: number;
  readonly agentImportSources?: OrchestratorApplicationDependencies["agentImportSources"];
  readonly codexExecutable?: string;
  readonly standaloneRuntime?: boolean;
  readonly standaloneRunSilenceTimeoutMs?: number;
  readonly workspaceTrusted?: boolean;
  readonly artifactClock?: () => number;
  readonly rootDirectory?: string;
  readonly keepRoot?: boolean;
  readonly webDirectory?: string;
  readonly corsOrigins?: readonly string[];
  readonly externalBrowserExecutable?: string;
  readonly port?: number;
  /** Give shared-task invitations the exact loopback server origin. */
  readonly taskSharing?: boolean;
  readonly internalPort?: number;
  readonly enableInternalServer?: boolean;
  readonly holdProviderResponses?: boolean;
  readonly piSettings?: PiManagedSettings;
  readonly overflowRequestNumbers?: readonly number[];
  readonly providerResponder?: RealPiProviderResponder;
  readonly providerSupportsImages?: boolean;
  readonly providerSupportsThinking?: boolean;
  readonly providerApi?: "openai-completions" | "anthropic-messages";
  readonly providerUsage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
  };
  /** Loopback-only endpoint used by the Messaging product-chain fixture. */
  readonly telegramApiBaseUrl?: string;
  /** Loopback-only endpoint used by the Discord Messaging product-chain fixture. */
  readonly discordApiBaseUrl?: string;
  /** Loopback-only endpoints used by the DingTalk Messaging product-chain fixture. */
  readonly dingTalkApiBaseUrl?: string;
  readonly dingTalkOapiBaseUrl?: string;
  readonly createFeishuTransport?: OrchestratorApplicationDependencies["messagingCreateFeishuTransport"];
  readonly createWeComTransport?: OrchestratorApplicationDependencies["messagingCreateWeComTransport"];
  readonly createWeChatTransport?: OrchestratorApplicationDependencies["messagingCreateWeChatTransport"];
  readonly createSlackTransport?: OrchestratorApplicationDependencies["messagingCreateSlackTransport"];
  readonly createWeChatAuthorization?: OrchestratorApplicationDependencies["messagingCreateWeChatAuthorization"];
  readonly messagingPollTimeoutSeconds?: number;
  readonly messagingRetryDelayMs?: number;
}

/**
 * Full production composition with the real Pi adapter and bundled npm CLI.
 * The only fake is the loopback, OpenAI-compatible model Provider at the
 * outer network boundary; no FakeBackendAdapter participates in this fixture.
 */
export class RealPiSystemFixture {
  readonly rootDirectory: string;
  readonly workspaceDirectory: string;
  readonly baseUrl: string;
  readonly application: OrchestratorApplication;
  readonly anonymous: E2eClients;
  readonly providerRequests: CapturedProviderRequest[];
  readonly providerPort: number;
  readonly #publicServer: Awaited<ReturnType<typeof createPublicServer>>;
  readonly #linkspan: ReturnType<typeof createLinkspanIngress>;
  readonly #internalServer: Awaited<ReturnType<typeof createInternalServer>> | undefined;
  readonly #providerServer: Server;
  readonly #pairingCodes: ReadonlyMap<string, string>;
  readonly #removePairingListener: () => void;
  readonly #providerResponseGate: ProviderResponseGate | undefined;
  readonly #removeRootOnClose: boolean;
  #closed = false;

  private constructor(input: {
    readonly rootDirectory: string;
    readonly workspaceDirectory: string;
    readonly baseUrl: string;
    readonly application: OrchestratorApplication;
    readonly publicServer: Awaited<ReturnType<typeof createPublicServer>>;
    readonly linkspan: ReturnType<typeof createLinkspanIngress>;
    readonly internalServer: Awaited<ReturnType<typeof createInternalServer>> | undefined;
    readonly providerServer: Server;
    readonly providerRequests: CapturedProviderRequest[];
    readonly pairingCodes: ReadonlyMap<string, string>;
    readonly removePairingListener: () => void;
    readonly providerResponseGate: ProviderResponseGate | undefined;
    readonly removeRootOnClose: boolean;
  }) {
    this.rootDirectory = input.rootDirectory;
    this.workspaceDirectory = input.workspaceDirectory;
    this.baseUrl = input.baseUrl;
    this.application = input.application;
    this.#publicServer = input.publicServer;
    this.#linkspan = input.linkspan;
    this.#internalServer = input.internalServer;
    this.#providerServer = input.providerServer;
    this.providerPort = (input.providerServer.address() as AddressInfo).port;
    this.providerRequests = input.providerRequests;
    this.#pairingCodes = input.pairingCodes;
    this.#removePairingListener = input.removePairingListener;
    this.#providerResponseGate = input.providerResponseGate;
    this.#removeRootOnClose = input.removeRootOnClose;
    this.anonymous = createE2eClients(input.baseUrl, undefined, 60_000);
  }

  static async start(options: RealPiSystemFixtureOptions = {}): Promise<RealPiSystemFixture> {
    const ownsRoot = options.rootDirectory === undefined;
    const requestedRoot = options.rootDirectory ?? await mkdtemp(join(tmpdir(), "joko-real-pi-system-e2e-"));
    await mkdir(requestedRoot, { recursive: true });
    const rootDirectory = process.env.GITHUB_ACTIONS === "true"
      ? await realpath(requestedRoot)
      : requestedRoot;
    const workspaceDirectory = join(rootDirectory, "workspace");
    const dataDirectory = join(rootDirectory, "data");
    const providerRequests: CapturedProviderRequest[] = [];
    let providerServer: Server | undefined;
    let application: OrchestratorApplication | undefined;
    let publicServer: Awaited<ReturnType<typeof createPublicServer>> | undefined;
    let linkspan: ReturnType<typeof createLinkspanIngress> | undefined;
    let internalServer: Awaited<ReturnType<typeof createInternalServer>> | undefined;
    let reservedPublic: LoopbackPortReservation | undefined;
    let reservedInternal: LoopbackPortReservation | undefined;
    let removePairingListener: (() => void) | undefined;
    const providerResponseGate = options.holdProviderResponses === true
      ? new ProviderResponseGate()
      : undefined;
    try {
      await mkdir(workspaceDirectory, { recursive: true });
      await writeFile(
        join(workspaceDirectory, "README.md"),
        "# Real Pi system E2E\n\nThis workspace is intentionally local and untrusted.\n"
      );
      const piSettingsFile = join(rootDirectory, "pi-settings.json");
      if (options.piSettings !== undefined) {
        await writeFile(piSettingsFile, `${JSON.stringify(options.piSettings)}\n`, { mode: 0o600 });
      }
      if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535
        || options.taskSharing === true && options.port === 0)) {
        throw new Error("The real Pi fixture requires a valid public loopback port.");
      }
      const startProvider = () => startLocalProvider(providerRequests, providerResponseGate, options.providerUsage,
        options.overflowRequestNumbers, options.providerResponder, options.providerApi, options.persistedProviderPort);
      // Claim the saved endpoint before asking the OS for any new ports on restart.
      if (options.persistedProviderPort !== undefined) providerServer = await startProvider();
      if ((options.port ?? 0) > 0 || options.taskSharing === true) reservedPublic = await reserveLoopbackPort(options.port ?? 0);
      if (options.enableInternalServer === true) reservedInternal = await reserveLoopbackPort(options.internalPort ?? 0);
      const publicPort = reservedPublic?.port ?? 0;
      const internalPort = reservedInternal?.port ?? options.internalPort ?? 4317;
      providerServer ??= await startProvider();
      const providerAddress = providerServer.address() as AddressInfo;
      const provider: PiManagedProvider = {
        id: REAL_PI_PROVIDER_ID,
        baseUrl: `http://127.0.0.1:${providerAddress.port}${options.providerApi === "anthropic-messages" ? "" : "/v1"}`,
        api: options.providerApi ?? "openai-completions",
        keyless: true,
        models: [{
          id: REAL_PI_MODEL_ID,
          name: "Joko real Pi E2E model",
          contextWindow: 16_384,
          maxTokens: options.providerSupportsThinking === true ? 4_096 : 1_024,
          ...(options.providerSupportsThinking === true ? { reasoning: true } : {}),
          ...(options.providerSupportsImages === true ? { input: ["text", "image"] as const } : {})
        }]
      };
      const config: OrchestratorConfig = {
        host: "127.0.0.1",
        port: options.taskSharing === true ? publicPort : 0,
        internalPort,
        publicOrigin: options.taskSharing === true ? `http://127.0.0.1:${publicPort}` : "http://127.0.0.1",
        internalOrigin: `http://127.0.0.1:${internalPort}`,
        dataDirectory,
        databasePath: join(dataDirectory, "orchestrator.db"),
        ...(options.codexExecutable === undefined ? {} : { codexExecutable: options.codexExecutable }),
        allowInsecureLoopback: true,
        allowInsecureLan: false,
        lanDiscoveryEnabled: false,
        piAgentHome: join(dataDirectory, "pi-agent-home"),
        ...(options.piSettings === undefined ? {} : { piSettingsFile }),
        workspace: {
          id: "workspace-real-pi",
          root: workspaceDirectory,
          displayName: "Real Pi E2E workspace",
          trusted: options.workspaceTrusted ?? false
        },
        artifactDirectory: join(dataDirectory, "artifacts"),
        webDirectory: options.webDirectory ?? join(rootDirectory, "web-not-used-by-connect-e2e"),
        ...(options.externalBrowserExecutable === undefined ? {} : {
          browser: { executablePath: options.externalBrowserExecutable, headless: false }
        }),
        corsOrigins: options.corsOrigins ?? []
      };
      const standaloneHome = options.standaloneRuntime ? join(dataDirectory, "runtime-home") : undefined;
      if (standaloneHome) await mkdir(join(standaloneHome, ".codex"), { recursive: true, mode: 0o700 });
      application = await createOrchestratorApplication(config, {
        ...(standaloneHome && { standaloneRuntimeHome: standaloneHome }),
        ...(options.standaloneRunSilenceTimeoutMs !== undefined && { standaloneRunSilenceTimeoutMs: options.standaloneRunSilenceTimeoutMs }),
        ...(options.agentImportSources === undefined ? {} : { agentImportSources: options.agentImportSources }),
        ...(options.artifactClock === undefined ? {} : { artifactClock: options.artifactClock }),
        ...(options.telegramApiBaseUrl === undefined
          ? {}
          : { messagingTelegramApiBaseUrl: options.telegramApiBaseUrl }),
        ...(options.discordApiBaseUrl === undefined
          ? {}
          : { messagingDiscordApiBaseUrl: options.discordApiBaseUrl }),
        ...(options.dingTalkApiBaseUrl === undefined
          ? {}
          : { messagingDingTalkApiBaseUrl: options.dingTalkApiBaseUrl }),
        ...(options.dingTalkOapiBaseUrl === undefined
          ? {}
          : { messagingDingTalkOapiBaseUrl: options.dingTalkOapiBaseUrl }),
        ...(options.createFeishuTransport === undefined
          ? {}
          : { messagingCreateFeishuTransport: options.createFeishuTransport }),
        ...(options.createWeComTransport === undefined
          ? {}
          : { messagingCreateWeComTransport: options.createWeComTransport }),
        ...(options.createWeChatTransport === undefined
          ? {}
          : { messagingCreateWeChatTransport: options.createWeChatTransport }),
        ...(options.createSlackTransport === undefined
          ? {}
          : { messagingCreateSlackTransport: options.createSlackTransport }),
        ...(options.createWeChatAuthorization === undefined
          ? {}
          : { messagingCreateWeChatAuthorization: options.createWeChatAuthorization }),
        ...(options.messagingPollTimeoutSeconds === undefined
          ? {}
          : { messagingPollTimeoutSeconds: options.messagingPollTimeoutSeconds }),
        ...(options.messagingRetryDelayMs === undefined
          ? {}
          : { messagingRetryDelayMs: options.messagingRetryDelayMs })
      });
      if (application.providers === undefined || application.refreshPiGeneration === undefined) {
        throw new Error("Production Orchestrator composition did not expose managed Pi Provider generation.");
      }
      if (options.persistedProviderPort === undefined) {
        await application.providers.upsert({
          backendId: "pi", credentialOrigin: "",
          provider,
          displayName: "Joko local E2E Provider",
          kind: "local_keyless",
          credentialBindings: {},
          enabled: true,
          supportsLogin: false,
          supportsLogout: false,
          supportsRefresh: false
        });
        await application.refreshPiGeneration();
      }

      if (options.enableInternalServer === true) {
        internalServer = await createInternalServer(application);
        internalServer.log.level = "silent";
        if (reservedInternal !== undefined) await closeHttpServer(reservedInternal.server);
        reservedInternal = undefined;
        await internalServer.listen({ host: "127.0.0.1", port: internalPort });
      }

      const pairingCodes = new Map<string, string>();
      removePairingListener = application.connections.onPairingIssued((challenge) => {
        pairingCodes.set(challenge.id, challenge.code);
      });
      application.connections.openPairingWindow();
      publicServer = await createPublicServer(application);
      publicServer.log.level = "silent";
      // Paired browser clients can open streams on any fixture node, including a node that serves no Web assets.
      const browserTransport = publicServer.server;
      publicServer.addHook("preClose", async () => { browserTransport.closeAllConnections(); });
      if (reservedPublic !== undefined) await closeHttpServer(reservedPublic.server);
      reservedPublic = undefined;
      await publicServer.listen({ host: "127.0.0.1", port: publicPort });
      const orchestratorAddress = publicServer.server.address();
      if (orchestratorAddress === null || typeof orchestratorAddress === "string") {
        throw new Error("Orchestrator did not expose an ephemeral TCP port.");
      }
      const baseUrl = `http://127.0.0.1:${orchestratorAddress.port}`;
      linkspan = createLinkspanIngress(application, { backendOrigin: baseUrl, server: publicServer.server });
      return new RealPiSystemFixture({
        rootDirectory,
        workspaceDirectory,
        baseUrl,
        application,
        publicServer,
        linkspan,
        internalServer,
        providerServer,
        providerRequests,
        pairingCodes,
        removePairingListener,
        providerResponseGate,
        removeRootOnClose: ownsRoot && options.keepRoot !== true
      });
    } catch (error) {
      removePairingListener?.();
      if (reservedPublic !== undefined) await closeHttpServer(reservedPublic.server).catch(() => undefined);
      if (reservedInternal !== undefined) await closeHttpServer(reservedInternal.server).catch(() => undefined);
      await linkspan?.close().catch(() => undefined);
      await publicServer?.close().catch(() => undefined);
      await internalServer?.close().catch(() => undefined);
      await application?.close().catch(() => undefined);
      if (providerServer !== undefined) await closeHttpServer(providerServer).catch(() => undefined);
      if (ownsRoot) {
        await rm(rootDirectory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      }
      throw error;
    }
  }

  async pair(displayName = "Real Pi binary Connect E2E", deviceKind?: DeviceKind, platform: string = process.platform): Promise<PairedClient> {
    const identity = deviceKind === undefined ? {} : { deviceKind, platform, deviceNameSource: { defaultDisplayName: displayName } };
    const begun = await this.anonymous.connection.beginPairing({ deviceDisplayName: displayName, ...identity });
    const challenge = begun.challenge;
    if (challenge === undefined) throw new Error("Orchestrator returned no pairing challenge.");
    const code = this.#pairingCodes.get(challenge.challengeId);
    if (code === undefined) throw new Error("The trusted pairing observer did not receive the out-of-band code.");
    const completed = await this.anonymous.connection.completePairing({
      challengeId: challenge.challengeId,
      humanCode: code,
      deviceDisplayName: displayName, ...identity
    });
    const authKey = completed.result?.authKey;
    const connectionId = completed.result?.connection?.connectionId;
    const deviceId = completed.result?.device?.deviceId;
    if (!authKey || !connectionId || !deviceId) throw new Error("Orchestrator returned no paired Connection credential and Device binding.");
    return {
      authKey,
      connectionId,
      deviceId,
      clients: createE2eClients(this.baseUrl, authKey, 60_000)
    };
  }

  clients(authKey: string): E2eClients {
    return createE2eClients(this.baseUrl, authKey, 60_000);
  }

  observePublicRequests(listener: (request: IncomingMessage, response: ServerResponse) => void): () => void {
    this.#publicServer.server.prependListener("request", listener);
    return () => this.#publicServer.server.removeListener("request", listener);
  }

  pairingCode(challengeId: string): string {
    const code = this.#pairingCodes.get(challengeId);
    if (code === undefined) throw new Error(`The trusted pairing observer did not receive challenge ${challengeId}.`);
    return code;
  }

  releaseProviderResponses(): void {
    this.#providerResponseGate?.release();
  }

  async close(options: { readonly removeRoot?: boolean; readonly onPhase?: (phase: string) => void } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#providerResponseGate?.release();
    this.#removePairingListener();
    const errors: unknown[] = [];
    const resources = [
      ["hosted Source transports", () => this.application.hostedAgentSources?.releaseTransportSessions()],
      ["Linkspan", () => this.#linkspan.close()],
      ["public HTTP listener", () => this.#publicServer.close()],
      ["internal HTTP listener", () => this.#internalServer?.close()],
      ["application", () => this.application.close()],
      ["fixture Provider", () => closeHttpServer(this.#providerServer)]
    ] as const;
    for (const [phase, release] of resources) {
      options.onPhase?.(phase);
      try { await release(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "The Pi service fixture could not confirm resource cleanup.");
    if (options.removeRoot ?? this.#removeRootOnClose) {
      options.onPhase?.("temporary directory");
      await rm(this.rootDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function startLocalProvider(
  requests: CapturedProviderRequest[],
  responseGate?: ProviderResponseGate,
  usage: RealPiSystemFixtureOptions["providerUsage"] = { promptTokens: 7, completionTokens: 3 },
  overflowRequestNumbers: readonly number[] = [],
  responder?: RealPiProviderResponder,
  api: "openai-completions" | "anthropic-messages" = "openai-completions",
  port = 0
): Promise<Server> {
  const overflowRequests = new Set(overflowRequestNumbers);
  const server = createServer((request, response) => {
    if (request.method === "POST" && api === "anthropic-messages" && request.url?.split("?")[0] === "/v1/messages/count_tokens") {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":7}');
      return;
    }
    if (request.method !== "POST" || (api === "anthropic-messages"
      ? request.url?.split("?")[0] !== "/v1/messages" : request.url !== "/v1/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let byteLength = 0;
    request.on("data", (chunk: Buffer) => {
      byteLength += chunk.byteLength;
      if (byteLength > 1024 * 1024) {
        request.destroy(new Error("Provider request exceeded the E2E limit."));
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", async () => {
      let body: Readonly<Record<string, unknown>>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Readonly<Record<string, unknown>>;
      } catch {
        response.writeHead(400).end();
        return;
      }
      const captured = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body };
      requests.push(captured);
      await responseGate?.wait();
      if (overflowRequests.has(requests.length)) {
        response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({
          error: {
            message: "Requested token count exceeds the model's maximum context length of 16384 tokens",
            type: "invalid_request_error",
            code: "context_length_exceeded"
          }
        }));
        return;
      }
      let reply: RealPiProviderReply;
      try {
        reply = responder === undefined
          ? { kind: "text", text: REAL_PI_RESPONSE_TEXT }
          : await responder({ request: captured, requestNumber: requests.length });
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : "Provider responder failed." } }));
        return;
      }
      if (reply.kind === "invalidRequest") {
        response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "The configured inference route rejected this request." } }));
        return;
      }
      if (reply.kind === "requestBodyLimit" || reply.kind === "inputItemLimit") {
        const body = reply.kind === "requestBodyLimit";
        response.writeHead(body ? 413 : 400, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: body
          ? { type: "request_too_large", message: "Payload Too Large" }
          : { type: "invalid_request_error", message: "Invalid input: Maximum of 1000 items allowed in input." } }));
        return;
      }
      if (reply.kind === "contextOverflow") {
        response.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({
          error: {
            message: "Requested token count exceeds the model's maximum context length of 16384 tokens",
            type: "invalid_request_error",
            code: "context_length_exceeded"
          }
        }));
        return;
      }
      if (reply.kind === "rateLimit") {
        response.writeHead(429, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ error: {
          message: `Rate limit exceeded; resets at ${Math.floor(reply.resetAt / 1_000)}`,
          type: "rate_limit_exceeded",
          code: "rate_limit_exceeded"
        } }));
        return;
      }
      const id = `joko-real-pi-${requests.length}`;
      const outputLimited = reply.kind === "text" && reply.outputLimited === true;
      if (api === "anthropic-messages") {
        response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
        const emit = (type: string, fields: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
        const model = (reply.kind === "text" ? reply.reportedModel : undefined) ?? (typeof body["model"] === "string" ? body["model"] : REAL_PI_MODEL_ID);
        emit("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null,
          stop_sequence: null, usage: { input_tokens: usage.promptTokens, output_tokens: 0 } } });
        let index = 0;
        if (reply.thinking !== undefined) {
          emit("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
          emit("content_block_delta", { index, delta: { type: "thinking_delta", thinking: reply.thinking } });
          emit("content_block_delta", { index, delta: { type: "signature_delta", signature: "controlled-pi-thinking-signature" } });
          emit("content_block_stop", { index });
          if (reply.holdAfterThinking !== undefined) await reply.holdAfterThinking;
          index += 1;
        }
        if (reply.kind === "tool") {
          emit("content_block_start", { index, content_block: { type: "tool_use", id: reply.callId ?? `call-${requests.length}`, name: reply.name, input: {} } });
          emit("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.arguments) } });
        } else {
          emit("content_block_start", { index, content_block: { type: "text", text: "" } });
          emit("content_block_delta", { index, delta: { type: "text_delta", text: reply.text } });
        }
        emit("content_block_stop", { index });
        emit("message_delta", { delta: { stop_reason: reply.kind === "tool" ? "tool_use" : outputLimited ? "max_tokens" : "end_turn", stop_sequence: null }, usage: { output_tokens: usage.completionTokens } });
        emit("message_stop", {}); response.end(); return;
      }
      const finishReason = reply.kind === "tool" ? "tool_calls" : outputLimited ? "length" : "stop";
      if (body["stream"] === false) {
        const message = reply.kind === "text" ? { role: "assistant", content: reply.text } : { role: "assistant", content: null,
          tool_calls: [{ id: reply.callId ?? `call-${requests.length}`, type: "function", function: { name: reply.name, arguments: JSON.stringify(reply.arguments) } }] };
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ id, object: "chat.completion", created: 1, model: REAL_PI_MODEL_ID,
          choices: [{ index: 0, message: { ...message, ...(reply.thinking === undefined ? {} : { reasoning_content: reply.thinking }) }, finish_reason: finishReason }],
          usage: { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens, total_tokens: usage.promptTokens + usage.completionTokens } }));
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      const delta = reply.kind === "text"
        ? { role: "assistant", content: reply.text }
        : {
            role: "assistant",
            tool_calls: [{
              index: 0,
              id: reply.callId ?? `call-${requests.length}`,
              type: "function",
              function: { name: reply.name, arguments: JSON.stringify(reply.arguments) }
            }]
          };
      if (reply.kind === "text" && reply.textDeltas) {
        for await (const content of reply.textDeltas) {
          if (response.destroyed) return;
          response.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: REAL_PI_MODEL_ID,
            choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
        }
      }
      if (reply.thinking !== undefined) response.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1,
        model: REAL_PI_MODEL_ID, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: reply.thinking }, finish_reason: null }]
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model: REAL_PI_MODEL_ID,
        choices: [{ index: 0, delta, finish_reason: null }]
      })}\n\n`);
      response.write(`data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model: REAL_PI_MODEL_ID,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.promptTokens + usage.completionTokens
        }
      })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  return server;
}

class ProviderResponseGate {
  #released = false;
  readonly #waiters = new Set<() => void>();

  wait(): Promise<void> {
    if (this.#released) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      this.#waiters.add(resolvePromise);
    });
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    for (const resolvePromise of this.#waiters) resolvePromise();
    this.#waiters.clear();
  }
}

async function closeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolvePromise, reject) => {
    server.close((error) => error === undefined ? resolvePromise() : reject(error));
    // The test provider can still own an unfinished response when the fixture stops.
    server.closeAllConnections();
  });
}

interface LoopbackPortReservation {
  readonly port: number;
  readonly server: Server;
}

async function reserveLoopbackPort(port: number): Promise<LoopbackPortReservation> {
  const server = createServer();
  server.on("connection", (socket) => socket.destroy());
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeHttpServer(server).catch(() => undefined);
    throw new Error("The real Pi fixture could not reserve its TCP port.");
  }
  return { port: address.port, server };
}
