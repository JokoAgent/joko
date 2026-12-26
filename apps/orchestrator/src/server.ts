import { stat } from "node:fs/promises";
import type { Socket } from "node:net";
import { Readable } from "node:stream";

import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { fastifyConnectPlugin } from "@connectrpc/connect-fastify";
import Fastify, { type FastifyInstance, type FastifyServerFactory, type RawServerDefault } from "fastify";
import { OperationalStoreCorruptionError } from "@joko/store";

import type { OrchestratorApplication } from "./application.js";
import { isLoopbackHost, isPrivateLanHost, readTls } from "./config.js";
import { registerConnectServices } from "./connect-services.js";
import { registerHostedAgentDesktopService } from "./hosted-agent-desktop-service.js";
import { registerLocalAgentServices, type LocalAgentApplications } from "./local-agent-service.js";
import { registerInputHandoffNativeHost } from "./input-handoff/native-host.js";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { EXTENSION_MAIN_VIEW_KEEPALIVE_HEADER, PORTABLE_SESSION_LIMIT_BYTES_HEADER, PORTABLE_SESSION_MEDIA_BYTES_HEADER, SessionService } from "@joko/contracts";
import { ConnectionAuthenticationError } from "./connection-manager.js";
import { ExtensionMainViewError, surfaceHeaders } from "./extension-main-view-manager.js";
import { ISOLATED_EXTENSION_CSP } from "./extension-main-view-document.js";
import { bindResponseLifetime } from "./http-response-lifetime.js";
import { registerLinkspanWebRtcSignaling } from "./linkspan-webrtc-server.js";
import { PartnerHomeInferenceError } from "./partner-home-inference.js";
import type { NativeAuthRunnerProof, RemoteNativeAuthRunnerAttestation } from "./native-auth-recovery.js";

export const JOKO_DESKTOP_APP_ORIGIN = "joko://app";
const localCodeHostLoginRoutes = new Set([
  `/${SessionService.typeName}/${SessionService.method.getSessionCodeHostLogin.name}`,
  `/${SessionService.typeName}/${SessionService.method.startSessionCodeHostLogin.name}`
]);
export const ORCHESTRATOR_WEB_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  // The fixed, self-hosted diagram viewer evaluates its internal graph codec.
  // Inline and remote scripts remain forbidden.
  "script-src 'self' 'unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // The QR authorization flow accepts only validated HTTPS weixin.qq.com URLs.
  "img-src 'self' blob: data: https://weixin.qq.com https://*.weixin.qq.com",
  "media-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self' blob: https: http: ws: wss:"
].join("; ");

export async function createPublicServer(application: OrchestratorApplication, options: {
  /** An unadvertised, process-owned loopback bridge for verified Linkspan requests. */
  readonly secureBridge?: boolean;
  readonly localAgentApplications?: LocalAgentApplications;
} = {}): Promise<FastifyInstance> {
  const tls = options.secureBridge ? undefined : readTls(application.config);
  const server = Fastify({
    logger: {
      level: process.env.JOKO_LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie", "request.headers.authorization",
        `req.headers["${DESKTOP_HOST_AUTHORIZATION_HEADER}"]`, `request.headers["${DESKTOP_HOST_AUTHORIZATION_HEADER}"]`]
    },
    disableRequestLogging: true,
    trustProxy: false,
    bodyLimit: 16 * 1024 * 1024,
    ...(tls === undefined ? {} : { https: tls })
  });

  // HTTP's idle-connection drain does not own TCP preconnections with no bytes.
  // Retire only those; requests that have started keep their graceful drain.
  const unstartedConnections = new Set<Socket>();
  let closing = false;
  server.server.on("connection", (socket: Socket) => {
    if (closing) { socket.destroy(); return; }
    unstartedConnections.add(socket);
    const startedOrClosed = (): void => { unstartedConnections.delete(socket); };
    socket.once("data", startedOrClosed);
    socket.once("close", startedOrClosed);
  });
  server.server.on("request", (_request, response) => {
    // A request may finish after the initial idle sweep, leaving keep-alive open.
    response.once("finish", () => { if (closing) server.server.closeIdleConnections(); });
  });
  server.addHook("preClose", async () => {
    closing = true;
    for (const socket of unstartedConnections) socket.destroy();
    unstartedConnections.clear();
  });

  server.addContentTypeParser("application/octet-stream", (request, payload, done) => {
    done(null, payload);
  });
  server.addContentTypeParser("text/css", { parseAs: "string" }, (_request, body, done) => done(null, body));
  if (options.secureBridge) registerLinkspanWebRtcSignaling(server, application);
  server.addHook("onRequest", async (request, reply) => {
    const remote = normalizeSocketAddress(request.ip);
    if ((options.secureBridge || !isLoopbackHost(remote)) && localCodeHostLoginRoutes.has(request.routeOptions.url ?? "")) {
      return reply.code(404).send({ error: "GitHub sign-in is only available to the local Desktop host." });
    }
    const path = request.url.split("?", 1)[0] ?? "";
    const metadata = ["/healthz", "/joko.v1.ConnectionService/GetServerInfo", "/joko.v1.ConnectionService/ListDiscoveredNodes"].includes(path);
    const webAsset = ["GET", "HEAD"].includes(request.method) && (path === "/" || path.startsWith("/assets/")
      || ["/favicon.svg", "/favicon.ico", "/manifest.webmanifest", "/isolated-surface.html", "/isolated-surface.js"].includes(path));
    const restrictedLanHttp = tls === undefined && application.config.allowInsecureLan && isPrivateLanHost(remote);
    if (!options.secureBridge && !isLoopbackHost(remote) && !restrictedLanHttp && !metadata && !webAsset) {
      return reply.code(426).send({ error: "Use the pinned endpoint's encrypted Linkspan connection." });
    }
    if (tls !== undefined) return;
    // Fastify injection has no real local socket; production requests always do.
    const local = normalizeSocketAddress(request.raw.socket.localAddress ?? request.ip);
    const permitted = application.config.allowInsecureLan
      ? isPrivateLanHost(remote) && isPrivateLanHost(local)
      : isLoopbackHost(remote) && isLoopbackHost(local);
    if (!permitted) return reply.code(403).send({ error: "Insecure Orchestrator access is limited to the configured local network." });
  });
  server.addHook("onRequest", async (request, reply) => {
    if (options.secureBridge || request.headers.authorization === undefined) return;
    let connection;
    try { connection = application.connections.authenticate(request.headers.authorization); }
    catch (error) { if (error instanceof ConnectionAuthenticationError) return; throw error; }
    // Direct loopback and explicitly enabled LAN HTTP retain their existing
    // handlers, while revocation also retires their active transport owner.
    const stop = application.connections.onRevoked(connection.id, () => {
      reply.raw.destroy();
      request.raw.destroy();
    });
    const dispose = (): void => {
      stop();
      reply.raw.removeListener("finish", dispose);
      reply.raw.removeListener("close", dispose);
      request.raw.removeListener("aborted", dispose);
    };
    reply.raw.once("finish", dispose);
    reply.raw.once("close", dispose);
    request.raw.once("aborted", dispose);
    try { application.connections.authenticate(request.headers.authorization); }
    catch (error) { dispose(); throw error; }
  });
  server.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0];
    if (path === "/isolated-surface.html") {
      reply.header("content-security-policy", "sandbox allow-scripts; object-src 'none'; form-action 'none'; frame-ancestors 'self'");
      reply.header("cache-control", "no-store"); reply.header("x-content-type-options", "nosniff");
      if (tls !== undefined) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
      return;
    }
    if (path !== undefined && /^\/mcp-apps\/(?:proxy|resource|bridge)\/[a-f0-9]{64}$/u.test(path)) {
      reply.header("cross-origin-resource-policy", "cross-origin");
      reply.header("x-content-type-options", "nosniff");
      reply.header("referrer-policy", "no-referrer");
      reply.header("cache-control", "no-store");
      if (tls !== undefined) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
      return;
    }
    if (isExtensionMainViewRequest(request.url)) {
      for (const [name, value] of Object.entries(surfaceHeaders())) reply.header(name, value);
      if (["1", "script", "module", "style", "style-text"].includes(String(request.headers["x-joko-isolated-document"]))) {
        reply.header("content-security-policy", ISOLATED_EXTENSION_CSP);
        const origin = request.headers.origin;
        if (origin !== undefined && (origin === JOKO_DESKTOP_APP_ORIGIN || application.config.corsOrigins.includes(origin))) reply.header("access-control-allow-origin", origin);
      }
      if (tls !== undefined) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
      return;
    }
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("permissions-policy", "camera=(), microphone=(self), geolocation=()");
    // Opaque sandbox documents can load only these public bootstrap scripts.
    const isolatedScript = path === "/isolated-surface.js" || (path !== undefined
      && /^\/assets\/(?:viewer-static\.min|workspace-drawio-frame)-[A-Za-z0-9_-]{8}\.js$/u.test(path));
    reply.header("cross-origin-resource-policy", isolatedScript ? "cross-origin" : "same-site");
    reply.header(
      "content-security-policy",
      ORCHESTRATOR_WEB_CONTENT_SECURITY_POLICY
    );
    if (tls !== undefined) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    if (
      request.url.startsWith("/joko.v1.") ||
      request.url.startsWith("/v1/") ||
      request.url.startsWith("/internal/")
    ) reply.header("cache-control", "no-store");
  });
  server.setErrorHandler((error, _request, reply) => {
    if (error instanceof OperationalStoreCorruptionError) {
      return reply.code(503).send({ status: "unavailable", code: "operational_database_corruption" });
    }
    if (error instanceof ConnectionAuthenticationError) {
      return reply.code(401).send({ error: "Authentication is required or has been revoked." });
    }
    const statusCode = httpStatusCode(error);
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: "The request is invalid." });
    }
    server.log.error({ error }, "Orchestrator HTTP request failed");
    return reply.code(500).send({ error: "Orchestrator could not complete the request." });
  });

  await server.register(cors, {
    credentials: false,
    allowedHeaders: ["authorization", "content-type", "connect-protocol-version", "connect-timeout-ms", "traceparent", "x-joko-client-version", "x-joko-isolated-document", "if-match", EXTENSION_MAIN_VIEW_KEEPALIVE_HEADER],
    exposedHeaders: ["connect-content-encoding", "connect-accept-encoding", "grpc-status", "grpc-message", "content-security-policy", "etag",
      PORTABLE_SESSION_LIMIT_BYTES_HEADER, PORTABLE_SESSION_MEDIA_BYTES_HEADER],
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    origin(origin, callback) {
      const allowed = origin === undefined || origin === JOKO_DESKTOP_APP_ORIGIN ||
        application.config.corsOrigins.includes(origin);
      callback(null, allowed);
    }
  });

  server.get("/healthz", async () => ({
    status: "ok",
    version: "0.1.0",
    schemaVersion: application.store.health().schemaVersion
  }));

  server.route<{ Params: { surfaceId: string; token: string; "*": string } }>({
    method: ["DELETE", "GET", "HEAD", "PATCH", "POST", "PUT"],
    url: "/v1/extensions/main-views/:surfaceId/:token/*",
    handler: async (request, reply) => {
      if (!isExtensionMainViewRequest(request.url)) {
        return reply.code(404).send({ error: "Extension main view is unavailable." });
      }
      if (application.extensionMainViews === undefined) {
        return reply.code(404).send({ error: "Extension main view is unavailable." });
      }
      const abort = new AbortController();
      const cancel = () => abort.abort();
      request.raw.once("aborted", cancel);
      reply.raw.once("close", cancel);
      try {
        const kind = request.headers["x-joko-isolated-document"];
        const materializeAsset = kind === "script" || kind === "module" || kind === "style" ? kind : kind === "style-text" ? "style" : undefined;
        if (kind === "style-text" && (request.method !== "POST" || !request.headers["content-type"]?.startsWith("text/css") || typeof request.body !== "string")) return reply.code(400).send();
        const asset = await application.extensionMainViews.serve({
          surfaceId: request.params.surfaceId,
          token: request.params.token,
          assetPath: request.params["*"],
          method: request.method,
          rangeRequested: request.headers.range !== undefined,
          isolatedDocument: request.headers["x-joko-isolated-document"] === "1",
          ...(materializeAsset === undefined ? {} : { materializeAsset }),
          ...(kind === "style-text" ? { inlineStyle: request.body as string } : {}),
          signal: abort.signal
        });
        if (!bindResponseLifetime(reply, asset.lifetime)) return reply.code(410).send({ error: "Extension main view was revoked." });
        reply.type(asset.mimeType);
        reply.header("content-length", String(asset.contentLength));
        if (request.method === "HEAD") return reply.code(asset.status).send();
        return reply.code(asset.status).send(asset.body);
      } catch (error) {
        if (error instanceof ExtensionMainViewError) {
          if (error.statusCode === 405) reply.header("allow", "GET, HEAD");
          if (error.statusCode === 416) reply.header("content-range", "bytes */0");
          return reply.code(error.statusCode).send({ error: "Extension main-view asset is unavailable." });
        }
        throw error;
      } finally {
        request.raw.removeListener("aborted", cancel);
        reply.raw.removeListener("close", cancel);
      }
    }
  });

  application.mcpAppSurfaces?.register(server);

  server.put<{ Params: { ticketId: string } }>(
    "/v1/credentials/upload/:ticketId",
    { bodyLimit: 64 * 1024 },
    async (request, reply) => {
      const connection = application.connections.authenticate(request.headers.authorization);
      if (application.credentials === undefined) return reply.code(404).send({ error: "Credential channel is unavailable." });
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBody(request.body as Readable, 64 * 1024);
        application.credentials.uploadBytes(request.params.ticketId, bytes, connection.id);
      } catch {
        return reply.code(400).send({ error: "Credential upload ticket or payload is invalid." });
      }
      reply.header("cache-control", "no-store");
      return reply.code(204).send();
    }
  );

  server.put<{ Params: { ticketId: string; secret: string } }>(
    "/v1/blobs/upload/:ticketId/:secret",
    { bodyLimit: 256 * 1024 * 1024 },
    async (request, reply) => {
      authenticateBlobRequest(application, request.headers.authorization);
      const stream = request.body as Readable;
      let artifact: Awaited<ReturnType<OrchestratorApplication["blobTransfers"]["acceptUpload"]>>;
      try {
        artifact = await application.blobTransfers.acceptUpload(
          request.params.ticketId,
          request.params.secret,
          stream
        );
      } catch {
        return reply.code(400).send({ error: "Blob upload ticket or payload is invalid." });
      }
      reply.code(201);
      return { blobId: artifact.id, sha256: artifact.sha256, byteLength: artifact.byteLength };
    }
  );

  server.get<{ Params: { ticketId: string; secret: string } }>(
    "/v1/blobs/download/:ticketId/:secret",
    async (request, reply) => {
      authenticateBlobRequest(application, request.headers.authorization);
      let download: Awaited<ReturnType<OrchestratorApplication["blobTransfers"]["openDownload"]>>;
      try {
        download = await application.blobTransfers.openDownload(
          request.params.ticketId,
          request.params.secret
        );
      } catch {
        return reply.code(404).send({ error: "Blob download ticket is invalid or unavailable." });
      }
      const { artifact, stream } = download;
      reply.type(artifact.mimeType);
      reply.header("content-length", String(artifact.byteLength));
      reply.header("cache-control", "private, no-store");
      if (artifact.fileName !== undefined) {
        reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(artifact.fileName)}`);
      }
      return reply.send(stream);
    }
  );

  const projectionShutdown = new AbortController();
  if (application.hostedAgents) await registerHostedAgentDesktopService(server, {
    runtime: application.hostedAgents, connections: application.connections, serverId: application.serverId,
    ...(application.pairedWorkerExecution && application.pairedWorkers && { workers: { owner: application.pairedWorkerExecution, controller: application.pairedWorkers } }),
    ...(application.remoteDesktop === undefined ? {} : { media: application.remoteDesktop }),
    ...(application.executeRemoteHistoryQuery === undefined ? {} : { historyQuery: application.executeRemoteHistoryQuery }),
    ...(application.executeRemoteTaskChange && application.devicePeers && {
      taskControl: { execute: application.executeRemoteTaskChange, peers: application.devicePeers }
    }),
    ...(application.providerGroups ? { groupOptions: application.providerGroups.connectOptions(() => { throw new Error("A current Device route is required."); }) } : {})
  });
  if (application.nativeInputHandoff) await registerInputHandoffNativeHost(server, application.nativeInputHandoff);
  if (options.localAgentApplications) await registerLocalAgentServices(server, options.localAgentApplications, options.secureBridge === true);
  const requestShutdown = new AbortController();
  let requestDrainDeadline: NodeJS.Timeout | undefined;
  server.addHook("preClose", async () => {
    // End idle projections immediately. Other RPCs can finish while the listener drains.
    projectionShutdown.abort();
    requestDrainDeadline = setTimeout(() => requestShutdown.abort(), 10_000);
  });
  server.addHook("onClose", async () => { clearTimeout(requestDrainDeadline); });
  await server.register(fastifyConnectPlugin, {
    routes: (router) => registerConnectServices(router, application, projectionShutdown.signal),
    grpc: tls !== undefined,
    grpcWeb: true,
    connect: true,
    shutdownSignal: requestShutdown.signal
  });

  if (await isDirectory(application.config.webDirectory)) {
    await server.register(fastifyStatic, {
      root: application.config.webDirectory,
      prefix: "/",
      decorateReply: true,
      index: false,
      immutable: true,
      maxAge: "1y"
    });
    server.get("/", async (_request, reply) => {
      reply.header("cache-control", "no-cache");
      return reply.sendFile("index.html");
    });
    server.setNotFoundHandler(async (request, reply) => {
      if (request.method === "GET" && request.headers.accept?.includes("text/html")) {
        reply.header("cache-control", "no-cache");
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: "Not found" });
    });
  }

  return server;
}

export function isExtensionMainViewRequest(url: string): boolean {
  return /^\/v1\/extensions\/main-views\/extension_surface_[a-f0-9]{32}\/[a-f0-9]{64}\/[^?#]+$/u.test(url);
}

/**
 * Dedicated loopback-only listener for Pi's bearer-authenticated MCP bridge.
 * The public/LAN Fastify listener intentionally does not register this route.
 */
export async function createInternalServer(application: OrchestratorApplication, serverFactory?: FastifyServerFactory<RawServerDefault>): Promise<FastifyInstance> {
  const server = Fastify({
    ...(serverFactory === undefined ? {} : { serverFactory }),
    logger: {
      level: process.env.JOKO_LOG_LEVEL ?? "info",
      redact: [
        "req.headers.authorization",
        "request.headers.authorization",
        "req.headers['x-joko-pi-native-auth-reservation']",
        "request.headers['x-joko-pi-native-auth-reservation']"
      ]
    },
    disableRequestLogging: true,
    trustProxy: false,
    bodyLimit: 16 * 1024 * 1024
  });
  server.addHook("onRequest", async (request, reply) => {
    if (!isLoopbackAddress(request.ip)) return reply.code(403).send({ error: "Internal bridge is loopback-only." });
  });
  server.addHook("onSend", async (_request, reply, payload) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return payload;
  });
  server.post<{ Params: { sessionId: string; providerId: string; "*": string }; Body: unknown }>(
    "/internal/partner-home-inference/:sessionId/:providerId/*",
    { bodyLimit: 32 * 1024 * 1024 },
    async (request, reply) => {
      if (!application.partnerHomeInference) return reply.code(404).send({ error: "Partner inference is unavailable." });
      const generation = request.headers["x-joko-pi-generation"];
      if (typeof generation !== "string" || !/^(0|[1-9][0-9]{0,15})$/u.test(generation)) return reply.code(401).send({ error: "Invalid runtime generation." });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const cleanup = () => { request.raw.removeListener("aborted", cancel); reply.raw.removeListener("close", close); reply.raw.removeListener("finish", cleanup); };
      const close = () => { if (!reply.raw.writableFinished) cancel(); cleanup(); };
      request.raw.once("aborted", cancel); reply.raw.once("close", close); reply.raw.once("finish", cleanup);
      if (request.raw.aborted || reply.raw.destroyed) cancel();
      let streaming = false;
      try {
        const response = await application.partnerHomeInference.request({ authorization: request.headers.authorization,
          generation: Number(generation), sessionId: request.params.sessionId, providerId: request.params.providerId,
          path: `/${request.params["*"]}`, body: request.body, headers: request.headers, signal: controller.signal });
        reply.code(response.status); reply.header("cache-control", "no-store");
        reply.header("content-type", response.headers.get("content-type") ?? "application/json");
        if (!response.body) return reply.send();
        const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
        const result = reply.send(body);
        streaming = true;
        return result;
      } catch (error) {
        if (error instanceof PartnerHomeInferenceError) return reply.code(error.status).send({ error: error.message });
        return reply.code(502).send({ error: "The upstream model is unavailable." });
      } finally { if (!streaming) cleanup(); }
    }
  );
  server.post<{ Body: unknown }>(
    "/internal/mcp",
    { bodyLimit: 16 * 1024 * 1024 },
    async (request, reply) => {
      if (application.mcpRouter === undefined) return reply.code(404).send({ error: "MCP bridge is unavailable." });
      const body = request.body;
      if (!isRecord(body)) return reply.code(400).send({ error: "MCP bridge request must be a JSON object." });
      const requestId = body["requestId"];
      const generation = body["generation"];
      const sessionId = body["sessionId"];
      const targetId = body["targetId"];
      const serverId = body["serverId"];
      const toolName = body["toolName"];
      const argumentsValue = body["arguments"];
      const partnerLearningProof = body["partnerLearningProof"];
      const nativeRootProof = body["nativeRootProof"];
      const headerGeneration = request.headers["x-joko-pi-generation"];
      if (
        typeof requestId !== "string" || requestId.length < 1 || requestId.length > 1_024 ||
        requestId.includes("\u0000") || /[\r\n]/u.test(requestId) ||
        !Number.isSafeInteger(generation) || (generation as number) < 0 ||
        typeof sessionId !== "string" || sessionId === "" ||
        typeof targetId !== "string" || targetId === "" ||
        typeof serverId !== "string" || serverId === "" ||
        typeof toolName !== "string" || toolName === "" ||
        (argumentsValue !== undefined && argumentsValue !== null && !isRecord(argumentsValue)) ||
        (partnerLearningProof !== undefined && (typeof partnerLearningProof !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(partnerLearningProof))) ||
        (nativeRootProof !== undefined && (typeof nativeRootProof !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(nativeRootProof))) ||
        typeof headerGeneration !== "string" || Number(headerGeneration) !== generation
      ) return reply.code(400).send({ error: "MCP bridge request failed its generation or schema fence." });
      const cancellation = new AbortController();
      const cancel = (): void => { cancellation.abort(new Error("MCP bridge request was closed.")); };
      const close = (): void => { if (!reply.raw.writableFinished) cancel(); };
      request.raw.once("aborted", cancel);
      reply.raw.once("close", close);
      if (request.raw.aborted || reply.raw.destroyed) cancel();
      try {
        const result = await application.mcpRouter.executeBridgeCall({
          authorization: request.headers.authorization,
          requestId,
          generation: generation as number,
          sessionId,
          targetId,
          serverId,
          toolName,
          signal: cancellation.signal,
          ...(partnerLearningProof === undefined ? {} : { partnerLearningProof: partnerLearningProof as string }),
          ...(nativeRootProof === undefined ? {} : { nativeRootProof: nativeRootProof as string }),
          ...(argumentsValue === undefined ? {} : { arguments: isRecord(argumentsValue) ? argumentsValue : {} })
        });
        return result;
      } catch {
        return reply.code(401).send({ error: "MCP bridge authorization or generation is invalid." });
      } finally {
        request.raw.removeListener("aborted", cancel);
        reply.raw.removeListener("close", close);
      }
    }
  );
  server.post<{ Body: unknown }>(
    "/internal/pi-native-auth",
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      if (application.mcpRouter === undefined) return reply.code(404).send({ error: "Native auth lease is unavailable." });
      const body = request.body;
      if (!isRecord(body)) return reply.code(400).send({ error: "Native auth lease request must be a JSON object." });
      const action = body["action"];
      const generation = body["generation"];
      const currentRouteGeneration = body["currentRouteGeneration"];
      const runnerProductGeneration = body["runnerProductGeneration"];
      const sessionId = body["sessionId"];
      const targetId = body["targetId"];
      const providerId = body["providerId"];
      const catalogGeneration = body["catalogGeneration"];
      const runId = body["runId"];
      const runnerFence = body["runnerFence"];
      const credential = body["credential"];
      const recoveryProof = body["recoveryProof"];
      const recovery = body["recovery"];
      const runnerRegistration = body["runnerRegistration"];
      const runnerProof = body["runnerProof"];
      const remoteRunnerAttestation = body["remoteRunnerAttestation"];
      const headerGeneration = request.headers["x-joko-pi-generation"];
      const launchAuthorizationHeader = request.headers["x-joko-pi-native-auth-reservation"];
      const launchAuthorization = typeof launchAuthorizationHeader === "string" ? launchAuthorizationHeader : undefined;
      if (
        (action !== "reserve" && action !== "acquire" && action !== "validate" && action !== "release")
        || !Number.isSafeInteger(generation) || (generation as number) < 0
        || (currentRouteGeneration !== undefined && (action !== "reserve"
          || !Number.isSafeInteger(currentRouteGeneration) || Number(currentRouteGeneration) < 0))
        || !Number.isSafeInteger(runnerProductGeneration) || (runnerProductGeneration as number) < 0
        || !Number.isSafeInteger(catalogGeneration) || (catalogGeneration as number) < 0
        || typeof sessionId !== "string" || sessionId.length < 1 || sessionId.length > 512
        || typeof targetId !== "string" || targetId.length < 1 || targetId.length > 512
        || typeof providerId !== "string" || providerId.length < 1 || providerId.length > 128
        || typeof runId !== "string" || typeof runnerFence !== "string"
        || (credential !== undefined && action !== "release")
        || (action === "reserve"
          ? !isRecord(runnerRegistration) || runnerRegistration["format"] !== 1
            || typeof runnerRegistration["publicKey"] !== "string"
            || runnerRegistration["publicKey"].length < 40 || runnerRegistration["publicKey"].length > 128
            || credential !== undefined || recoveryProof !== undefined || recovery !== undefined
            || runnerProof !== undefined || remoteRunnerAttestation !== undefined
          : runnerRegistration !== undefined)
        || (recoveryProof !== undefined && (action === "acquire" || typeof recoveryProof !== "string"
          || !/^[A-Za-z0-9_-]{43}$/u.test(recoveryProof)))
        || (recovery !== undefined && (action !== "acquire" || !isRecord(recovery)
          || !Number.isSafeInteger(recovery["runnerPid"]) || Number(recovery["runnerPid"]) < 1))
        || (runnerProof !== undefined && !isNativeAuthRunnerProof(runnerProof))
        || (remoteRunnerAttestation !== undefined && !isRemoteNativeAuthRunnerAttestation(remoteRunnerAttestation))
        || typeof headerGeneration !== "string" || !Number.isSafeInteger(Number(headerGeneration))
        || Number(headerGeneration) < 0
        || (runnerProof === undefined && Number(headerGeneration) !== (currentRouteGeneration ?? generation))
        || (action === "reserve"
          ? typeof launchAuthorization !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(launchAuthorization)
          : launchAuthorizationHeader !== undefined)
      ) return reply.code(400).send({ error: "Native auth lease request failed its schema fence." });
      try {
        if (action === "reserve") {
          return await application.mcpRouter.reserveNativeAuthRunner({
            authorization: request.headers.authorization,
            launchAuthorization,
            generation: Number(currentRouteGeneration ?? generation),
            runnerProductGeneration: runnerProductGeneration as number,
            sessionId,
            targetId,
            providerId,
            catalogGeneration: catalogGeneration as number,
            runId,
            runnerFence,
            publicKey: String((runnerRegistration as Record<string, unknown>)["publicKey"])
          });
        }
        return await application.mcpRouter.executeNativeAuthLease({
          authorization: request.headers.authorization,
          action,
          generation: generation as number,
          runnerProductGeneration: runnerProductGeneration as number,
          sessionId,
          targetId,
          providerId,
          catalogGeneration: catalogGeneration as number,
          runId,
          runnerFence,
          ...(credential === undefined ? {} : { credential }),
          ...(recoveryProof === undefined ? {} : { recoveryProof }),
          ...(recovery === undefined ? {} : {
            recovery: {
              runnerPid: Number((recovery as Record<string, unknown>)["runnerPid"])
            }
          }),
          ...(runnerProof === undefined ? {} : { runnerProof }),
          ...(remoteRunnerAttestation === undefined ? {} : { remoteRunnerAttestation })
        });
      } catch {
        return reply.code(401).send({ error: "Native auth lease is invalid, expired, or revoked." });
      }
    }
  );
  return server;
}

function authenticateBlobRequest(application: OrchestratorApplication, authorization: string | undefined): void {
  application.connections.authenticate(authorization);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function readBoundedBody(stream: Readable, maximumBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let byteLength = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    byteLength += bytes.byteLength;
    if (byteLength > maximumBytes) throw new Error("Request body exceeds the credential upload limit.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, byteLength);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRemoteNativeAuthRunnerAttestation(value: unknown): value is RemoteNativeAuthRunnerAttestation {
  if (!isRecord(value)) return false;
  return value["format"] === 1
    && (value["action"] === "acquire" || value["action"] === "validate" || value["action"] === "release")
    && Number.isSafeInteger(value["issuedAt"]) && Number(value["issuedAt"]) >= 0
    && typeof value["nonce"] === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value["nonce"])
    && Number.isSafeInteger(value["runnerPid"]) && Number(value["runnerPid"]) > 0
    && ["bindingDigest", "processIdentity", "runRootDigest", "runnerScriptDigest", "configDigest",
      "statusDigest", "ownerDigest", "claimDigest"].every((name) =>
      typeof value[name] === "string" && /^[0-9a-f]{64}$/u.test(value[name]))
    && typeof value["mac"] === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value["mac"]);
}

function isNativeAuthRunnerProof(value: unknown): value is NativeAuthRunnerProof {
  if (!isRecord(value)) return false;
  return value["format"] === 1
    && typeof value["reservationId"] === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value["reservationId"])
    && Number.isSafeInteger(value["runnerPid"]) && Number(value["runnerPid"]) > 0
    && typeof value["nonce"] === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value["nonce"])
    && typeof value["signature"] === "string" && /^[A-Za-z0-9_-]{86}$/u.test(value["signature"]);
}

function isLoopbackAddress(address: string): boolean {
  const normalized = normalizeSocketAddress(address);
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost" ||
    normalized.startsWith("127.");
}

function normalizeSocketAddress(address: string): string {
  const normalized = address.toLocaleLowerCase();
  return normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
}

function httpStatusCode(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  const statusCode = value["statusCode"];
  return typeof statusCode === "number" && Number.isInteger(statusCode) ? statusCode : undefined;
}
