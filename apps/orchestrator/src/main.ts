#!/usr/bin/env node
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { dirname, join } from "node:path";

import { DesktopBootstrapGrant, DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT } from "@joko/contracts/desktop-bootstrap";
import { OperationalStoreCorruptionError } from "@joko/store";
import {
  MANAGED_OUTBOUND_PROXY_SNAPSHOT_ENV,
  createManagedOutboundProxyResolver
} from "@joko/contracts/managed-outbound-proxy";
import type { FastifyInstance } from "fastify";
import { formatTrustedNodeInvitation } from '@joko/connection-transport/trust';

import { createOrchestratorApplication } from "./application.js";
import { loadConfig } from "./config.js";
import {
  DESKTOP_BOOTSTRAP_REQUEST_FD,
  DESKTOP_BOOTSTRAP_RESPONSE_FD,
  exchangeDesktopBootstrapCommit,
  receiveDesktopBootstrapRequest,
  sendDesktopBootstrapCommitted,
  type ReceivedDesktopBootstrapRequest
} from "./desktop-bootstrap-pipe.js";
import { needsLocalPairingRecovery } from "./local-pairing-recovery.js";
import { createInternalServer, createPublicServer } from "./server.js";
import { createLinkspanIngress } from "./linkspan-server.js";
import { createServerAccessRuntime } from './server-access-runtime.js';
import { linkspanMediaUdpEntryId, readLinkspanDeployment } from "./linkspan-deployment.js";
import { manageLinkspanResource } from "./linkspan-resource-manager.js";
import { withOfflineLinkspanContext } from "./linkspan-offline-context.js";
import { issuePrivateIrohRelayInvitation } from "./linkspan-iroh-lease.js";
import { recoverOfflineEndpointIdentity } from "./linkspan-recovery.js";
import { LocalAgentApplications } from "./local-agent-service.js";
import { LocalAgentDiscovery } from "./local-agent-discovery.js";
import { OrchestratorServiceLifecycle, OrchestratorStartupInterruptedError } from "./service-lifecycle.js";
import { startServiceDevicePeerAgent } from "./service-device-peer-agent.js";

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "version" || command === "--version") {
    const { readStandaloneCliIdentity } = await import("./standalone-installation.js");
    const { standaloneTransports } = await import("./standalone-catalog.js");
    process.stdout.write(JSON.stringify({ ...await readStandaloneCliIdentity(), backends: Object.keys(standaloneTransports) }) + "\n");
    return;
  }
  if (command === "--help" || command === "-h") {
    process.stdout.write([
      "joko-orchestrator [command | service option]",
      "",
      "Start the node service by running joko-orchestrator without arguments.",
      "  version                Show the installed package version and supported standalone Backends.",
      "Standalone task commands on Linux x64 (use --help with a command for its arguments)",
      "  profile validate       Validate a v1 Provider configuration and optional chat model.",
      "  profile generate       Select a Backend and models from a v1 Provider configuration.",
      "  profile freeze         Record the profile and native runtime identities in a lock file.",
      "  capabilities           List supported task inputs, models and limits.",
      "  compatibility-report   Show the task contract and runtime requirements.",
      "  doctor, verify-agent   Verify the selected runtime, key environment and output location.",
      "  run-task               Run the supplied turns and write task results.",
      "  eval                   Plan trials, freeze tasks, verify oracle scores and report paired results.",
      "",
      "Service management options",
      "  --issue-pairing",
      "  --recover-endpoint-identity",
      "  --linkspan-resource <create|status|delete|adopt> --linkspan-entry <id>",
      "  --issue-iroh-relay-lease --linkspan-entry <id> --linkspan-client-key <public-key>",
      ""
    ].join("\n"));
    return;
  }
  if (command === "profile" || command === "doctor" || command === "verify-agent" || command === "capabilities" || command === "compatibility-report") {
    const { runStandaloneProfileCommand } = await import("./standalone-profile.js");
    await runStandaloneProfileCommand(command, process.argv.slice(3));
    return;
  }
  if (command === "eval") {
    const { runStandaloneEvaluation } = await import("./standalone-evaluation-cli.js");
    await runStandaloneEvaluation(process.argv.slice(3));
    return;
  }
  if (command === "run-task") {
    const { runStandaloneTask } = await import("./standalone-task.js");
    process.exitCode = await runStandaloneTask(process.argv.slice(3));
    return;
  }
  const desktopHostedPersistent = process.argv.includes("--desktop-hosted");
  const desktopHostedEphemeral = process.argv.includes("--desktop-hosted-ephemeral");
  if (desktopHostedPersistent && desktopHostedEphemeral) throw new Error("Desktop-hosted Orchestrator mode is ambiguous.");
  const desktopHosted = desktopHostedPersistent || desktopHostedEphemeral;
  const issuePairing = process.argv.includes("--issue-pairing");
  const resourceIndex = process.argv.indexOf("--linkspan-resource");
  const issueRelayLease = process.argv.includes("--issue-iroh-relay-lease");
  const resourceAction = resourceIndex < 0 ? undefined : process.argv[resourceIndex + 1];
  const mediaResource = process.argv.includes("--linkspan-media-udp");
  if (mediaResource && resourceIndex < 0) throw new Error("--linkspan-media-udp requires an explicit --linkspan-resource action.");
  if (resourceIndex >= 0 && (resourceAction === undefined || !["create", "status", "delete", "adopt"].includes(resourceAction))) throw new Error("--linkspan-resource requires create, status, delete or adopt.");
  if (resourceIndex >= 0 && (desktopHosted || issuePairing)) throw new Error("Linkspan resource management runs independently of Desktop bootstrap and pairing issuance.");
  if (issueRelayLease && (resourceIndex >= 0 || desktopHosted || issuePairing)) throw new Error("Relay invitation issuance runs independently of resource management, Desktop bootstrap and pairing issuance.");
  const recoverEndpoint = process.argv.includes("--recover-endpoint-identity");
  if (recoverEndpoint && (desktopHosted || issuePairing || resourceIndex >= 0 || issueRelayLease)) throw new Error("Endpoint recovery must run independently while the service is stopped.");
  if (recoverEndpoint) {
    const recovered = await recoverOfflineEndpointIdentity(loadConfig());
    process.stdout.write(`${JSON.stringify(recovered)}\n`);
    return;
  }
  if (desktopHosted && issuePairing) throw new Error("Desktop-hosted Orchestrator cannot issue a CLI pairing challenge.");
  let desktopBootstrap = desktopHosted ? await receiveDesktopBootstrap() : undefined;
  let config: ReturnType<typeof loadConfig>;
  let application: Awaited<ReturnType<typeof createOrchestratorApplication>>;
  try {
    config = loadConfig();
    if (resourceAction !== undefined || issueRelayLease) {
      await withOfflineLinkspanContext(config, async context => {
        const entryIndex = process.argv.indexOf("--linkspan-entry"), entryId = entryIndex < 0 ? undefined : process.argv[entryIndex + 1];
        if (config.linkspan?.deploymentPath === undefined || entryId === undefined) throw new Error("Resource management requires the private connectors file and --linkspan-entry <id>.");
        const entries = await readLinkspanDeployment(config.linkspan.deploymentPath, new AbortController().signal, { resolveRuntime: false });
        const entry = entries.find(value => value.id === entryId);
        if (issueRelayLease) {
          const keyIndex = process.argv.indexOf("--linkspan-client-key"), clientEndpointId = keyIndex < 0 ? undefined : process.argv[keyIndex + 1];
          if (entry?.connector?.provider !== "iroh" || clientEndpointId === undefined) throw new Error("Relay invitation issuance requires an explicitly configured iroh entrance and --linkspan-client-key <B-public-key>.");
          const result = await issuePrivateIrohRelayInvitation(context, { entryId, configuration: entry.connector, clientEndpointId });
          process.stdout.write(`${JSON.stringify(result)}\n`);
          return;
        }
        const management = mediaResource ? entry?.mediaUdpManagement : entry?.management;
        if (management === undefined) throw new Error("The selected entrance has no explicit resource management configuration for this purpose.");
        const resourceIdIndex = process.argv.indexOf("--linkspan-resource-id");
        const confirmResourceId = resourceIdIndex < 0 ? undefined : process.argv[resourceIdIndex + 1];
        const result = await manageLinkspanResource(context, { action: resourceAction as "create" | "status" | "delete" | "adopt", entryId: mediaResource ? linkspanMediaUdpEntryId(entryId) : entryId,
          configuration: management, ...(confirmResourceId === undefined ? {} : { confirmResourceId }) });
        process.stdout.write(`${JSON.stringify(result)}\n`);
      });
      return;
    }
    if (desktopHosted && config.devicePeerAgent !== undefined) {
      throw new Error("A Desktop-hosted Orchestrator cannot own a Service Device peer identity.");
    }
    const resolveOutboundProxy = createManagedOutboundProxyResolver(
      process.env[MANAGED_OUTBOUND_PROXY_SNAPSHOT_ENV]
    );
    application = await createOrchestratorApplication(config, {
      desktopManagedExtensionContext: desktopHostedEphemeral,
      computerDriverMaintenance: desktopHostedEphemeral && process.env["JOKO_DESKTOP_DRIVER_MAINTENANCE"] === "1",
      desktopExtensionForms: desktopHosted,
      resolveOutboundProxy: (upstreamUrl) => resolveOutboundProxy(upstreamUrl)
    });
  } catch (error) {
    disposeDesktopBootstrap(desktopBootstrap);
    throw error;
  }
  if (issuePairing) {
    try {
      const challenge = application.connections.issuePairing("Orchestrator local CLI");
      process.stdout.write(`${JSON.stringify({
        challengeId: challenge.id,
        humanCode: challenge.code,
        expiresAt: new Date(challenge.expiresAt).toISOString(),
        serverId: application.serverId,
        origin: application.advertisedOrigin?.() ?? config.publicOrigin,
        endpointPublicKey: application.linkspanIdentity?.publicKey
      })}\n`);
    } finally {
      await application.close();
    }
    return;
  }
  let bootstrapComplete = false;
  const lifecycle = new OrchestratorServiceLifecycle(application, () => disposeDesktopBootstrap(desktopBootstrap));
  const requestExternalShutdown = (signal: string): void => {
    void lifecycle.requestShutdown(signal).catch(() => {
      process.stderr.write("Orchestrator shutdown could not close all resources.\n");
      if (process.exitCode !== DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT) process.exitCode = 1;
    });
  };
  const stopObservingCorruption = application.store.onCorruption(() => {
    process.exitCode = DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT;
    process.stderr.write("The operational database requires recovery. Restore a verified copy and restart the service.\n");
    requestExternalShutdown("operational_database_corruption");
  });
  application.registerServiceCleanup?.(stopObservingCorruption);
  process.once("SIGINT", () => requestExternalShutdown("SIGINT"));
  process.once("SIGTERM", () => requestExternalShutdown("SIGTERM"));
  const desktopParentDisconnected = desktopBootstrap?.lease.parentDisconnected;
  if (desktopParentDisconnected !== undefined) {
    // The pipe owns only the short bootstrap. Once a normal durable
    // Connection has been returned, Desktop is no longer the workload owner
    // and closing it must not stop Session/Run/Queue/Schedule work.
    void desktopParentDisconnected.then(() => {
      if (!bootstrapComplete || desktopHostedEphemeral) {
        requestExternalShutdown("desktop_bootstrap_disconnected");
      }
    });
  }

  let startupError: unknown;
  try {
    // Managed Desktop puts the service data under <profile>/orchestrator.
    const discovery = desktopHostedPersistent && application.hostedAgents
      ? new LocalAgentDiscovery(join(dirname(config.dataDirectory), "local-agent")) : undefined;
    const localAgentApplications = discovery && application.hostedAgents
      ? new LocalAgentApplications({
          discovery,
          store: application.store,
          connections: application.connections,
          runtime: application.hostedAgents,
          sessionHost: application.sessionHost
        })
      : undefined;
    if (localAgentApplications) application.registerServiceCleanup?.(() => localAgentApplications.close());
    const server = lifecycle.registerPublicServer(await createPublicServer(application, { localAgentApplications }));
    lifecycle.assertStartupActive();
    const internalServer = lifecycle.registerInternalServer(await createInternalServer(application));
    lifecycle.assertStartupActive();
    lifecycle.registerPairingAnnouncements(application.connections.onPairingIssued((challenge) => {
      // Pairing codes are owner console output, never structured log fields.
      process.stdout.write(`Orchestrator pairing code: ${challenge.code} (expires ${new Date(challenge.expiresAt).toISOString()})\n`);
    }));
    lifecycle.assertStartupActive();
    await server.listen({ host: config.host, port: config.port });
    lifecycle.assertStartupActive();
    const bridge = lifecycle.registerTransport(await createPublicServer(application, { secureBridge: true, localAgentApplications }));
    const bridgeOrigin = await bridge.listen({ host: "127.0.0.1", port: 0 });
    lifecycle.assertStartupActive();
    lifecycle.registerTransport(createLinkspanIngress(application, { backendOrigin: bridgeOrigin, server: server.server }));
    if (application.serverAccess) {
      lifecycle.registerTransport(application.serverAccess);
      await application.serverAccess.attach(createServerAccessRuntime(application, bridgeOrigin, (record, publication) => {
        if (publication.invitationPath) process.stdout.write(`Joko private SDK invitation: ${JSON.stringify({ entryId: record.entryId, provider: record.provider, invitationPath: publication.invitationPath, limits: publication.limits })}\n`);
        else if (publication.publicOrigin) {
          const identity = { origin: publication.publicOrigin, serverId: application.serverId, endpointPublicKey: application.linkspanIdentity!.publicKey };
          process.stdout.write(`Joko public encrypted endpoint: ${JSON.stringify({ ...identity, entryId: record.entryId, provider: record.provider, mode: record.mode, limits: publication.limits,
            ...(publication.endpointTransport ? { endpointTransport: publication.endpointTransport } : {}) })}\n`);
          if (publication.endpointTransport) process.stdout.write(`Joko trusted node invitation: ${formatTrustedNodeInvitation({ ...identity, endpointTransport: publication.endpointTransport })}\n`);
        }
      }));
      lifecycle.assertStartupActive();
    }
    await internalServer.listen({ host: "127.0.0.1", port: config.internalPort });
    lifecycle.assertStartupActive();
    if (config.devicePeerAgent !== undefined) {
      await startServiceDevicePeerAgent(application, config.devicePeerAgent);
      lifecycle.assertStartupActive();
    }
    if (desktopBootstrap !== undefined) {
      const bootstrap = desktopBootstrap;
      const response = bootstrap.grant.exchange({
        serverId: application.serverId,
        origin: config.publicOrigin,
        endpointPublicKey: application.linkspanIdentity?.publicKey,
        issueConnection: (input) => application.connections.issueTrustedDesktopConnection(input)
      });
      const commit = await exchangeDesktopBootstrapCommit(bootstrap.lease, bootstrap.responsePipe, response);
      const committed = bootstrap.grant.confirmCommit(commit);
      application.connections.confirmTrustedDesktopConnection(response.connectionId, response.authKey);
      // Desktop has durably stored the normal Connection. A confirmation write
      // failure is still handled by startup cleanup; successful persistent
      // hosting then releases the short bootstrap lease without making the UI
      // process the workload owner.
      bootstrapComplete = true;
      await sendDesktopBootstrapCommitted(bootstrap.responsePipe, committed);
      lifecycle.assertStartupActive();
      discovery?.start(server.server.address());
      if (!desktopHostedEphemeral) {
        disposeDesktopBootstrap(bootstrap);
        desktopBootstrap = undefined;
      }
      lifecycle.assertStartupActive();
    }
    if (config.lanDiscoveryEnabled) {
      await application.lanDiscovery.start().catch(() => {
        server.log.warn("Orchestrator LAN discovery is unavailable; direct connections remain available.");
      });
      lifecycle.assertStartupActive();
    }
    if (!desktopHosted && needsLocalPairingRecovery(application.store)) {
      process.stdout.write(`Joko trusted endpoint: ${JSON.stringify({ origin: config.publicOrigin, serverId: application.serverId,
        endpointPublicKey: application.linkspanIdentity?.publicKey })}\n`);
      application.connections.openPairingWindow();
      application.connections.issuePairing("Orchestrator service console");
    }
  } catch (error) {
    startupError = error;
    void lifecycle.requestShutdown(error instanceof OrchestratorStartupInterruptedError ? "startup_interrupted" : "startup_failure");
  } finally {
    lifecycle.finishStartup();
    if (lifecycle.shutdownRequested) await lifecycle.requestShutdown("startup_failure");
  }
  if (startupError !== undefined && !(startupError instanceof OrchestratorStartupInterruptedError)) throw startupError;
}

interface DesktopBootstrapState {
  readonly lease: Omit<ReceivedDesktopBootstrapRequest, "request">;
  readonly responsePipe: WriteStream;
  readonly grant: DesktopBootstrapGrant;
}

async function receiveDesktopBootstrap(): Promise<DesktopBootstrapState> {
  const requestPipe = createReadStream("", {
    fd: DESKTOP_BOOTSTRAP_REQUEST_FD,
    autoClose: true
  });
  const responsePipe = createWriteStream("", {
    fd: DESKTOP_BOOTSTRAP_RESPONSE_FD,
    autoClose: true
  });
  try {
    const received = await receiveDesktopBootstrapRequest(requestPipe);
    const grant = DesktopBootstrapGrant.accept(received.request, { expectedParentPid: process.ppid });
    const lease = {
      parentDisconnected: received.parentDisconnected,
      receiveCommit: received.receiveCommit,
      close: received.close
    };
    return { lease, responsePipe, grant };
  } catch (error) {
    requestPipe.destroy();
    responsePipe.destroy();
    throw error;
  }
}

function disposeDesktopBootstrap(state: DesktopBootstrapState | undefined): void {
  state?.grant.dispose();
  state?.responsePipe.destroy();
  state?.lease.close();
}

void main().catch((error: unknown) => {
  if (error instanceof OperationalStoreCorruptionError || process.exitCode === DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT) {
    process.stderr.write("The operational database requires recovery. Restore a verified copy and restart the service.\n");
    process.exitCode = DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT;
    return;
  }
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
