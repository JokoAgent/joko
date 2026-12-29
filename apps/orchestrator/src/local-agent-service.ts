import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { fastifyConnectPlugin } from "@connectrpc/connect-fastify";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { BlobRef, PromptInput } from "@joko/core";
import type { LocalApplicationInput } from "./hosted-agent-run.js";
import type { ConnectionRecord, OperationalStore, StoredSession } from "@joko/store";
import type { FastifyInstance } from "fastify";
import { isLoopbackHost } from "./config.js";
import type { ConnectionManager } from "./connection-manager.js";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import type { HostedAgentPrincipal } from "./hosted-agent-host.js";
import type { HostedAgentRuntime } from "./hosted-agent-runtime.js";
import { decodeHostedAgentCall, decodeHostedAgentOpen, encodeHostedAgentValue, HOSTED_AGENT_WIRE_ENVELOPE_BYTES,
  HOSTED_AGENT_WIRE_FORMAT, HostedAgentWireError } from "./hosted-agent-wire.js";
import type { LocalAppToolPolicy } from "./session-host.js";
import type { LocalAgentDiscovery } from "./local-agent-discovery.js";
import { declareLocalAgentTools } from "./local-agent-tools.js";
import { readStandaloneCliIdentity } from "./standalone-installation.js";

const scope = "local-agent-applications";
const requestLifetimeMs = 120_000;
const denialLifetimeMs = 10_000;
const maximumRequests = 8;
const maximumTrackedRequests = 64;
const maximumGrants = 32;
const maximumSingleRunGrants = 16;
const unusedGrantLifetimeMs = 10 * 60_000;
const singleRunIdleMs = 3 * 60_000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/u;

interface ApplicationIdentity { readonly clientId: string; readonly displayName: string; readonly version?: string }
interface Grant {
  readonly version: 1;
  readonly id: string;
  readonly application: ApplicationIdentity;
  readonly owner: Pick<ConnectionRecord, "id" | "authKeyDigest" | "deviceId">;
  readonly digest: string;
  readonly grantedAt: number;
  readonly retired: boolean;
  readonly allowModelRoutes?: true;
  readonly createVisibleSessions?: boolean;
}
export interface LocalAgentVisibleSessionBridge {
  openLocalAgentVisibleSession(input: {
    readonly displayName: string;
    readonly backendId: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly effort?: string;
    readonly fastMode?: boolean | "ultrafast";
  }): StoredSession | undefined;
  registerLocalAgentVisibleRuntime(
    sessionId: string,
    toolPolicy: LocalAppToolPolicy,
    close: () => Promise<void>
  ): () => void;
  prepareLocalAgentVisibleInput(
    sessionId: string, input: PromptInput, traceId: string,
    read: (blob: BlobRef) => Promise<Uint8Array>, assertCurrent: () => void
  ): Promise<LocalApplicationInput>;
  appendLocalAgentVisibleMessage(
    sessionId: string,
    role: "assistant",
    text: string,
    traceId: string
  ): void;
}
interface VisibleRunBinding {
  readonly grantId: string;
  readonly runId: string;
  readonly visibleSessionId: string;
  readonly unregister: () => void;
  assistantMessages: number;
}
interface SingleRunGrant {
  grant: Grant;
  run?: { readonly id: string; lastActive: number };
}
interface AccessRequest {
  readonly requestModelRoutes: boolean;
  readonly id: string;
  readonly application: ApplicationIdentity;
  readonly digest: string;
  expiresAt: number;
  decision?: { readonly kind: "denied" } | { readonly kind: "approved"; readonly grantId: string; readonly token: string };
}
interface Options {
  readonly discovery?: LocalAgentDiscovery;
  readonly store: OperationalStore;
  readonly connections: ConnectionManager;
  readonly runtime: Pick<HostedAgentRuntime, "localApplicationOptions" | "retireLocalApplication">;
  readonly sessionHost?: LocalAgentVisibleSessionBridge;
  readonly now?: () => number;
}

/** Owns one managed node's application requests, grants and native cleanup. */
export class LocalAgentApplications {
  readonly #requests = new Map<string, AccessRequest>();
  readonly #singleRuns = new Map<string, SingleRunGrant>();
  readonly #principals = new Map<string, HostedAgentPrincipal>();
  readonly #retirements = new Map<string, Promise<void>>();
  readonly #visibleRuns = new Map<string, VisibleRunBinding>();
  readonly #maintenance: ReturnType<typeof setInterval>;
  #closed = false;
  #instance: string | undefined;

  constructor(private readonly options: Options) {
    this.#maintenance = setInterval(() => { this.#sweep(); }, 5_000);
    this.#maintenance.unref();
  }

  applicationService(): ServiceImpl<typeof contract.LocalAgentService> {
    const options = this.options.runtime.localApplicationOptions(context => this.#authenticate(context));
    const native = createHostedAgentConnectService(options);
    return {
      getLocalAgentCapabilities: async (_request, context) => {
        this.#assertOpen(context);
        const { version } = await readStandaloneCliIdentity();
        this.#assertOpen(context);
        return create(contract.GetLocalAgentCapabilitiesResponseSchema, {
          protocol: 1, version, instance: this.#instance ?? "", isolatedSessions: true,
          individualRevocation: true, modelRoutes: !!options.host.localApplicationRoutes, sessionInstructions: true,
          visibleInputBlobs: this.options.sessionHost !== undefined, singleRunAccess: true,
          toolPolicies: [contract.LocalAppToolPolicy.CLIENT_ONLY, contract.LocalAppToolPolicy.NATIVE], nativeReadOnly: false
        });
      },
      requestLocalAgentAccess: (request, context) => {
        this.#assertOpen(context);
        this.#pruneRequests();
        const application = applicationIdentity(request.application);
        const tracked = [...this.#requests.values()];
        if (tracked.filter(row => !row.decision).length >= maximumRequests) {
          throw new ConnectError("Too many local application requests.", Code.ResourceExhausted);
        }
        if (tracked.length >= maximumTrackedRequests) {
          const evicted = tracked.find(row => row.decision?.kind === "denied") ?? tracked.find(row => row.decision);
          if (evicted) this.#requests.delete(evicted.id);
        }
        const id = secret(), claim = secret(), expiresAt = this.#now() + requestLifetimeMs;
        this.#requests.set(id, { id, application, digest: hash(claim), expiresAt, requestModelRoutes: request.requestModelRoutes });
        return create(contract.RequestLocalAgentAccessResponseSchema, { requestId: id, claim, expiresAtUnixMs: BigInt(expiresAt) });
      },
      readLocalAgentAccess: (request, context) => {
        const pending = this.#claim(request.requestId, request.claim, context);
        if (pending.decision?.kind === "approved") {
          const grant = this.#assertGrant(pending.decision.grantId);
          return create(contract.ReadLocalAgentAccessResponseSchema, { state: contract.LocalAgentAccessState.APPROVED,
            singleRun: this.#singleRuns.has(grant.id), createVisibleSessions: grant.createVisibleSessions === true,
            grantId: pending.decision.grantId, token: pending.decision.token });
        }
        if (pending.decision?.kind === "denied") this.#requests.delete(pending.id);
        return create(contract.ReadLocalAgentAccessResponseSchema, { state: pending.decision?.kind === "denied"
          ? contract.LocalAgentAccessState.DENIED : contract.LocalAgentAccessState.PENDING });
      },
      cancelLocalAgentAccess: async (request, context) => {
        const pending = this.#claim(request.requestId, request.claim, context);
        this.#requests.delete(pending.id);
        if (pending.decision?.kind === "approved") {
          const grant = this.#getGrant(pending.decision.grantId);
          if (grant) await this.#revoke(grant);
        }
        return create(contract.CancelLocalAgentAccessResponseSchema);
      },
      revokeLocalAgentAccess: async (_request, context) => {
        const principal = this.#authenticate(context);
        await this.#revoke(this.#assertGrant(principal.id.slice("local-application:".length)));
        return create(contract.RevokeLocalAgentAccessResponseSchema);
      },
      listLocalAgentModels: async (_request, context) => {
        const principal = this.#authenticate(context);
        const single = this.#singleRuns.get(principal.id.slice("local-application:".length));
        if (single?.run) throw singleRunUsed();
        const catalog = await native.getHostedAgentCatalog(create(contract.GetHostedAgentCatalogRequestSchema, { format: HOSTED_AGENT_WIRE_FORMAT }), context);
        if (single?.run) throw singleRunUsed();
        const routes = principal.localApplicationController && options.host.localApplicationRoutes
          ? options.host.localApplicationRoutes(principal) : [];
        principal.assertCurrent();
        return create(contract.ListLocalAgentModelsResponseSchema, { backends: catalog.backends, routes: [...routes] });
      },
      openLocalAgent: async (request, context) => {
        const principal = this.#authenticate(context);
        const grantId = principal.id.slice("local-application:".length);
        const grant = this.#assertGrant(grantId);
        const single = this.#singleRuns.get(grantId);
        if (single?.run) throw singleRunUsed();
        if (request.open === undefined) throw invalid();
        const { encoded: input, parsed, tools } = decodeLocalOpen(request.open.openJson, request.clientTools);
        if (single && parsed.start !== "create") throw invalid();
        if (request.routeId !== undefined && (!tools || !principal.localApplicationController
          || !options.host.localApplicationRoutes || !/^[a-f0-9]{64}$/u.test(request.routeId))) throw invalid();
        const service = tools ? createHostedAgentConnectService({ ...options, localApplicationTools: tools,
          ...(request.routeId === undefined ? {} : { localApplicationRoute: request.routeId }) }) : native;
        // Reserve before the native await. Only a declined open may yield the
        // grant back to its caller. An interrupted handoff can own a live run.
        if (single) single.run = { id: parsed.runId, lastActive: this.#now() };
        let result;
        try {
          result = await service.openHostedAgent(create(contract.OpenHostedAgentRequestSchema, { ...request.open, openJson: input }), context);
          if (single && result.capacityRejection) delete single.run;
        } catch (error) {
          if (single) {
            if (context.signal.aborted) await this.#revoke(single.grant);
            else delete single.run;
          }
          throw error;
        }
        const runKey = `${grant.id}:${parsed.runId}`;
        if (!result.capacityRejection && this.#assertGrant(grant.id).createVisibleSessions === true && this.options.sessionHost !== undefined && !this.#visibleRuns.has(runKey)) {
          const visible = this.options.sessionHost.openLocalAgentVisibleSession({
            displayName: grant.application.displayName,
            backendId: parsed.backendId,
            providerId: parsed.providerId,
            modelId: parsed.modelId,
            ...(parsed.effort === undefined ? {} : { effort: parsed.effort }),
            fastMode: parsed.fastMode
          });
          if (visible !== undefined) {
            const toolPolicy: LocalAppToolPolicy = parsed.workspace.mcpEnabled === true ? "native" : "client-only";
            const visibleSessionId = visible.descriptor.id;
            const unregister = this.options.sessionHost.registerLocalAgentVisibleRuntime(
              visibleSessionId,
              toolPolicy,
              async () => {
                if (single) await this.#revoke(single.grant);
                else {
                  await options.host.close(principal, parsed.runId);
                  this.#releaseVisibleRun(runKey);
                }
              }
            );
            this.#visibleRuns.set(runKey, { grantId: grant.id, runId: parsed.runId, visibleSessionId, unregister,
              assistantMessages: 0 });
          }
        }
        return create(contract.OpenLocalAgentResponseSchema, { result });
      },
      setLocalAgentInstructions: async (request, context) => {
        this.#authorizeRuns(context, [request.runId]);
        const result = await native.callHostedAgent(create(contract.CallHostedAgentRequestSchema, {
          format: HOSTED_AGENT_WIRE_FORMAT, runId: request.runId, callId: request.callId,
          commandJson: encodeHostedAgentValue({ kind: "application_instructions", instructions: request.instructions })
        }), context);
        if (result.capacityRejection) throw new ConnectError("The original application run is unavailable.", Code.ResourceExhausted);
        return create(contract.SetLocalAgentInstructionsResponseSchema);
      },
      callLocalAgent: async (request, context) => {
        if (request.call === undefined) throw invalid();
        this.#authorizeRuns(context, [request.call.runId]);
        const command = decodeLocalCall(request.call.commandJson);
        const result = await native.callHostedAgent(create(contract.CallHostedAgentRequestSchema, { ...request.call, commandJson: command }), context);
        return create(contract.CallLocalAgentResponseSchema, { result });
      },
      pollLocalAgents: async (request, context) => {
        if (request.poll === undefined) throw invalid();
        this.#authorizeRuns(context, request.poll.cursors.map(cursor => cursor.runId));
        const result = await native.pollHostedAgents(request.poll, context);
        return create(contract.PollLocalAgentsResponseSchema, { result });
      },
      replyLocalAgent: async (request, context) => {
        if (request.reply === undefined) throw invalid();
        this.#authorizeRuns(context, [request.reply.runId]);
        const result = await native.replyHostedAgent(request.reply, context);
        return create(contract.ReplyLocalAgentResponseSchema, { result });
      },
      readLocalAgentArtifact: async (request, context) => {
        if (request.read === undefined) throw invalid();
        this.#authorizeRuns(context, [request.read.runId]);
        const result = await native.readHostedAgentArtifact(request.read, context);
        return create(contract.ReadLocalAgentArtifactResponseSchema, { result });
      },
      closeLocalAgent: async (request, context) => {
        if (request.close === undefined || request.close.format !== HOSTED_AGENT_WIRE_FORMAT) throw invalid();
        const grantId = this.#authorizeRuns(context, [request.close.runId]);
        const single = this.#singleRuns.get(grantId);
        if (single) {
          // Retire before native cleanup. Even a failed close must consume
          // this grant, and only its exact principal can retry the cleanup.
          await this.#revoke(single.grant);
          return create(contract.CloseLocalAgentResponseSchema, { result: { format: HOSTED_AGENT_WIRE_FORMAT } });
        }
        const result = await native.closeHostedAgent(request.close, context);
        this.#releaseVisibleRun(`${grantId}:${request.close.runId}`);
        return create(contract.CloseLocalAgentResponseSchema, { result });
      }
    };
  }

  desktopService(): ServiceImpl<typeof contract.DesktopLocalAgentService> {
    return {
      listDesktopLocalAgents: (_request, context) => {
        const owner = this.#desktop(context);
        this.#pruneRequests();
        const requests = [...this.#requests.values()].filter(request => request.decision === undefined);
        const grants = this.#grants().filter(grant => sameOwner(grant, owner));
        return create(contract.ListDesktopLocalAgentsResponseSchema, {
          requests: requests.map(request => ({ requestId: request.id, application: request.application,
            requestModelRoutes: request.requestModelRoutes, expiresAtUnixMs: BigInt(request.expiresAt) })),
          grants: grants.map(grant => toProtoDesktopLocalAgentGrant(grant))
        });
      },
      decideDesktopLocalAgentAccess: (request, context) => {
        const owner = this.#desktop(context);
        this.#pruneRequests();
        const pending = this.#requests.get(request.requestId);
        if (pending === undefined || pending.decision !== undefined) throw new ConnectError("The local application request has ended.", Code.NotFound);
        const single = request.decision === contract.LocalAgentAccessDecision.ONCE;
        const allow = single || request.decision === contract.LocalAgentAccessDecision.ALWAYS;
        if ((!allow && (request.decision !== contract.LocalAgentAccessDecision.DENY || request.createVisibleSessions))
          || request.allowModelRoutes !== (allow && pending.requestModelRoutes)) throw invalid();
        if (allow) {
          if (single ? this.#singleRuns.size >= maximumSingleRunGrants : this.#grants().length >= maximumGrants) {
            throw new ConnectError("Too many local application grants.", Code.ResourceExhausted);
          }
          const id = secret(), token = secret();
          const grant: Grant = { version: 1, id, application: pending.application, owner: {
            id: owner.id, deviceId: owner.deviceId, authKeyDigest: owner.authKeyDigest
          }, digest: hash(token), grantedAt: this.#now(), retired: false,
          ...(request.createVisibleSessions ? { createVisibleSessions: true } : {}),
          ...(pending.requestModelRoutes ? { allowModelRoutes: true } : {}) };
          if (single) this.#singleRuns.set(id, { grant });
          else this.options.store.setSetting("service", scope, id, grant);
          pending.decision = { kind: "approved", grantId: id, token };
        } else {
          pending.decision = { kind: "denied" };
          pending.expiresAt = Math.min(pending.expiresAt, this.#now() + denialLifetimeMs);
        }
        return create(contract.DecideDesktopLocalAgentAccessResponseSchema);
      },
      setDesktopLocalAgentVisibleSessions: (request, context) => {
        const owner = this.#desktop(context);
        const grant = this.#getGrant(request.grantId);
        if (grant === undefined || grant.retired || this.#singleRuns.has(grant.id) || !sameOwner(grant, owner)) {
          throw new ConnectError("The local application grant is unavailable.", Code.NotFound);
        }
        const { createVisibleSessions: _previous, ...original } = grant;
        const next: Grant = request.createVisibleSessions ? { ...original, createVisibleSessions: true } : original;
        this.options.store.setSetting("service", scope, grant.id, next);
        return create(contract.SetDesktopLocalAgentVisibleSessionsResponseSchema, {
          grant: toProtoDesktopLocalAgentGrant(next)
        });
      },
      revokeDesktopLocalAgentAccess: async (request, context) => {
        const owner = this.#desktop(context);
        const grant = this.#getGrant(request.grantId);
        if (grant !== undefined && !sameOwner(grant, owner)) throw new ConnectError("The local application grant is unavailable.", Code.NotFound);
        if (grant) await this.#revoke(grant);
        this.#desktop(context);
        return create(contract.RevokeDesktopLocalAgentAccessResponseSchema);
      }
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.options.discovery?.close();
    clearInterval(this.#maintenance);
    this.#requests.clear();
    for (const key of [...this.#visibleRuns.keys()]) this.#releaseVisibleRun(key);
    this.#retireSingleRuns();
    await Promise.allSettled(this.#retirements.values());
  }

  #releaseVisibleRun(runKey: string): void {
    const binding = this.#visibleRuns.get(runKey);
    if (binding === undefined) return;
    this.#visibleRuns.delete(runKey);
    binding.unregister();
  }

  #releaseVisibleRunsForGrant(grantId: string): void {
    for (const [key, binding] of [...this.#visibleRuns.entries()]) {
      if (binding.grantId === grantId) this.#releaseVisibleRun(key);
    }
  }

  #getGrant(id: string): Grant | undefined {
    if (!tokenPattern.test(id)) return undefined;
    return this.#singleRuns.get(id)?.grant ?? readGrant(id, this.options.store.findSetting<unknown>("service", scope, id)?.value);
  }

  #singleRunExpired(id: string): boolean {
    const single = this.#singleRuns.get(id);
    if (!single) return false;
    return this.#now() >= (single.run ? single.run.lastActive + singleRunIdleMs : single.grant.grantedAt + unusedGrantLifetimeMs);
  }

  #retireSingleRuns(): void {
    for (const { grant } of this.#singleRuns.values()) void this.#revoke(grant).catch(() => {});
  }

  #grants(): Grant[] {
    return this.options.store.listSettings("service", scope).flatMap(item => {
      const grant = readGrant(item.key, item.value);
      return grant === undefined ? [] : [grant];
    });
  }

  #assertGrant(id: string): Grant {
    this.#assertHost();
    const grant = this.#getGrant(id);
    if (this.#closed || grant === undefined || grant.retired || this.#singleRunExpired(id)
      || !this.options.connections.isLocalDesktopHostConnection(grant.owner)) {
      throw new ConnectError("The local application grant is unavailable.", Code.Unauthenticated);
    }
    return grant;
  }

  #principal(id: string): HostedAgentPrincipal {
    const existing = this.#principals.get(id);
    if (existing !== undefined) return existing;
    const identity = `local-application:${id}`;
    const grant = this.#getGrant(id);
    const controller = grant?.allowModelRoutes ? grant.owner.deviceId : undefined;
    const principal: HostedAgentPrincipal = {
      id: identity, deviceId: identity, trust: "guest", localApplication: true,
      ...(controller ? { localApplicationController: controller } : {}),
      localApplicationRetired: () => this.#getGrant(id)?.retired === true,
      localApplicationInput: async (runId, operationId, input, read, assertDispatch) => {
        const key = `${id}:${runId}`, binding = this.#visibleRuns.get(key);
        if (!binding || !this.options.sessionHost) return;
        const assertCurrent = () => {
          assertDispatch();
          this.#assertGrant(id);
          if (binding !== this.#visibleRuns.get(key)) throw new Error("The visible application session was released.");
        };
        return this.options.sessionHost.prepareLocalAgentVisibleInput(binding.visibleSessionId, input,
          `local-agent-visible:${binding.visibleSessionId}:input:${hash(operationId)}`, read, assertCurrent);
      },
      localApplicationMessage: (runId, event) => {
        const binding = this.#visibleRuns.get(`${id}:${runId}`);
        if (!binding) return;
        this.#assertGrant(id);
        if (event.role !== "assistant") return;
        const text = event.blocks.flatMap(block => block.kind === "text" ? [block.text] : []).join("");
        if (text.trim()) this.options.sessionHost?.appendLocalAgentVisibleMessage(binding.visibleSessionId, "assistant", text,
          `local-agent-visible:${binding.visibleSessionId}:answer:${++binding.assistantMessages}`);
      },
      assertCurrent: () => {
        const current = this.#assertGrant(id);
        if (controller && (!current.allowModelRoutes || controller !== current.owner.deviceId)) throw invalid();
      }
    };
    this.#principals.set(id, principal);
    return principal;
  }

  #authenticate(context: HandlerContext): HostedAgentPrincipal {
    this.#assertOpen(context);
    const credential = /^LocalAgent ([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/u.exec(context.requestHeader.get("authorization") ?? "");
    if (credential === null) throw new ConnectError("Local application authorization is required.", Code.Unauthenticated);
    const grant = this.#assertGrant(credential[1]!);
    if (!equalDigest(grant.digest, credential[2]!)) throw new ConnectError("Local application authorization is required.", Code.Unauthenticated);
    return this.#principal(grant.id);
  }

  #authorizeRuns(context: HandlerContext, runIds: readonly string[]): string {
    const id = this.#authenticate(context).id.slice("local-application:".length);
    const single = this.#singleRuns.get(id);
    if (single) {
      const { run } = single;
      if (!run || !runIds.length || runIds.some(runId => runId !== run.id)) throw singleRunUsed();
      run.lastActive = this.#now();
    }
    return id;
  }

  #desktop(context: HandlerContext): ConnectionRecord {
    this.#assertOpen(context);
    try {
      const connection = this.options.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      return this.options.connections.authenticateDesktopHost(connection, context.requestHeader.get(DESKTOP_HOST_AUTHORIZATION_HEADER) ?? undefined);
    } catch {
      throw new ConnectError("Managed Desktop approval is required.", Code.Unauthenticated);
    }
  }

  #claim(id: string, claim: string, context: HandlerContext): AccessRequest {
    this.#assertOpen(context);
    this.#pruneRequests();
    const pending = this.#requests.get(id);
    if (!pending || !tokenPattern.test(claim) || !equalDigest(pending.digest, claim)) {
      throw new ConnectError("The local application request is unavailable.", Code.NotFound);
    }
    return pending;
  }

  #pruneRequests(): void {
    const now = this.#now();
    for (const [id, request] of this.#requests) if (request.expiresAt <= now) this.#requests.delete(id);
  }

  #revoke(grant: Grant): Promise<void> {
    const running = this.#retirements.get(grant.id);
    if (running !== undefined) return running;
    // Fence in the original registry before waiting for native cleanup. A
    // late close after retirement cannot recreate a grant on disk.
    const current = this.#getGrant(grant.id);
    if (!current) return Promise.resolve();
    const single = this.#singleRuns.get(grant.id);
    if (single) single.grant = { ...current, retired: true };
    else if (!current.retired) this.options.store.setSetting("service", scope, grant.id, { ...current, retired: true });
    this.#releaseVisibleRunsForGrant(grant.id);
    for (const [id, request] of this.#requests) if (request.decision?.kind === "approved" && request.decision.grantId === grant.id) this.#requests.delete(id);
    const retirement = this.options.runtime.retireLocalApplication(this.#principal(grant.id)).then(() => {
      if (single) this.#singleRuns.delete(grant.id);
      else this.options.store.deleteSetting("service", scope, grant.id);
      this.#principals.delete(grant.id);
    }).catch(() => {
      throw new ConnectError("The local application has retired. Native cleanup is still pending.", Code.Unavailable);
    }).finally(() => { this.#retirements.delete(grant.id); });
    this.#retirements.set(grant.id, retirement);
    return retirement;
  }

  #sweep(): void {
    if (this.#closed) return;
    if (this.options.discovery && !this.options.discovery.instance) { this.#requests.clear(); this.#retireSingleRuns(); return; }
    this.#pruneRequests();
    for (const grant of [...this.#grants(), ...Array.from(this.#singleRuns.values(), single => single.grant)]) {
      if (grant.retired || this.#singleRunExpired(grant.id) || !this.options.connections.isLocalDesktopHostConnection(grant.owner)) {
        void this.#revoke(grant).catch(() => {});
      }
    }
  }

  #assertHost(): void {
    const instance = this.options.discovery?.instance;
    if (instance !== this.#instance) {
      this.#requests.clear();
      this.#retireSingleRuns();
      this.#instance = instance;
    }
    if (this.#closed || this.options.discovery && !instance) throw new ConnectError("Local application access is unavailable.", Code.Unavailable);
  }

  #assertOpen(context: HandlerContext): void {
    this.#assertHost();
    context.signal.throwIfAborted();
  }
  #now(): number { return this.options.now?.() ?? Date.now(); }
}

export async function registerLocalAgentServices(server: FastifyInstance, applications: LocalAgentApplications, managementOnly: boolean): Promise<void> {
  if (!managementOnly) server.addHook("preClose", () => applications.close());
  await server.register(async scope => {
    scope.addHook("onRequest", async (request, reply) => {
      const peer = request.raw.socket.remoteAddress, local = request.raw.socket.localAddress;
      if (!isLoopbackHost(socketHost(peer)) || !isLoopbackHost(socketHost(local)) || !isLoopbackHost(request.hostname)
        || request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined
        || request.headers.forwarded !== undefined || request.headers["x-forwarded-for"] !== undefined) {
        return reply.code(404).send({ error: "Local application access is unavailable." });
      }
    });
    await scope.register(fastifyConnectPlugin, {
      routes: router => {
        if (!managementOnly) router.service(contract.LocalAgentService, applications.applicationService());
        router.service(contract.DesktopLocalAgentService, applications.desktopService());
      },
      grpc: false, grpcWeb: false, connect: true,
      readMaxBytes: HOSTED_AGENT_WIRE_ENVELOPE_BYTES, writeMaxBytes: HOSTED_AGENT_WIRE_ENVELOPE_BYTES
    });
  });
}

function socketHost(address: string | undefined): string { return address?.replace(/^::ffff:/iu, "") ?? ""; }

function singleRunUsed(): ConnectError {
  return new ConnectError("Single-run access requires a new application approval.", Code.PermissionDenied);
}

function toProtoDesktopLocalAgentGrant(grant: Grant): contract.DesktopLocalAgentGrant {
  return create(contract.DesktopLocalAgentGrantSchema, {
    grantId: grant.id,
    application: grant.application,
    grantedAtUnixMs: BigInt(grant.grantedAt),
    retired: grant.retired,
    allowModelRoutes: grant.allowModelRoutes === true,
    createVisibleSessions: grant.createVisibleSessions === true
  });
}

function decodeLocalOpen(bytes: Uint8Array, catalog?: contract.LocalAgentToolCatalog) {
  try {
    const input = decodeHostedAgentOpen(bytes);
    if (input.groupSwitch !== undefined || input.groupMember !== undefined) throw new HostedAgentWireError();
    const platform = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
    const tools = catalog ? declareLocalAgentTools(catalog) : undefined;
    if (tools?.policy === "client-only" && input.workspace.mcpEnabled) throw new HostedAgentWireError();
    const { personalInstructions, memoryInstructions } = input.workspace;
    const mcpEnabled = tools?.policy === "native" ? true as const : input.workspace.mcpEnabled;
    const normalized = { ...input, permissionMode: "ask" as const, workspace: {
      platform, shell: platform === "win32" ? "PowerShell" : "sh", isGitRepository: false,
      personalInstructions, memoryInstructions, mcpEnabled
    } };
    return { encoded: encodeHostedAgentValue(normalized), parsed: normalized, tools };
  } catch { throw invalid(); }
}

function decodeLocalCall(bytes: Uint8Array): Uint8Array {
  try {
    const command = decodeHostedAgentCall(bytes);
    if (command.kind === "send" && command.newGroupRound !== true) {
      const { automaticContinuation: _recovery, objectiveContinuation: _objective, ...input } = command.input;
      // The native run owns the durable call receipt. There is no upstream Joko
      // task whose separate dispatch receipt would need to be committed.
      return encodeHostedAgentValue({ kind: "send", input, durableFence: false });
    }
    if (command.kind === "abort" || command.kind === "state" || command.kind === "history" || command.kind === "set_effort") return bytes;
  } catch { throw invalid(); }
  throw new ConnectError("This method is unavailable to local applications.", Code.PermissionDenied);
}

function applicationIdentity(value: Pick<contract.LocalAgentApplication, "clientId" | "displayName" | "version"> | undefined): ApplicationIdentity {
  const clientId = value?.clientId;
  const displayName = value?.displayName.trim();
  if (!clientId || !/^[a-zA-Z0-9._-]{3,128}$/u.test(clientId) || !displayName || displayName.length > 96
    || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(displayName)) throw invalid();
  const version = value?.version?.trim();
  if (version !== undefined && (!version || version.length > 64 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(version))) throw invalid();
  return { clientId, displayName, ...(version === undefined ? {} : { version }) };
}

function readGrant(id: string, value: unknown): Grant | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const grant = value as Grant;
  if (grant.version !== 1 || !tokenPattern.test(id) || grant.id !== id || !/^[a-f0-9]{64}$/u.test(grant.digest)
    || typeof grant.retired !== "boolean" || !Number.isSafeInteger(grant.grantedAt)
    || (grant.createVisibleSessions !== undefined && typeof grant.createVisibleSessions !== "boolean")
    || (grant.allowModelRoutes !== undefined && grant.allowModelRoutes !== true)
    || typeof grant.owner?.id !== "string" || typeof grant.owner.deviceId !== "string" || typeof grant.owner.authKeyDigest !== "string") return undefined;
  try { applicationIdentity(grant.application); } catch { return undefined; }
  return grant;
}

function sameOwner(grant: Grant, owner: ConnectionRecord): boolean {
  return grant.owner.id === owner.id && grant.owner.deviceId === owner.deviceId && grant.owner.authKeyDigest === owner.authKeyDigest;
}

function secret(): string { return randomBytes(32).toString("base64url"); }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function equalDigest(digest: string, value: string): boolean { return timingSafeEqual(Buffer.from(digest, "hex"), Buffer.from(hash(value), "hex")); }
function invalid(): ConnectError { return new ConnectError("The local application request is invalid.", Code.InvalidArgument); }
