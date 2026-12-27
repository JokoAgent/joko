import { setTimeout as delay } from "node:timers/promises";
import { RemoteAgentProxyManager, wrapRemoteProcessesWithProxyEnv } from "./remote-agent-proxy.js";
import { refreshPairedSshName } from "./device-ssh-identity.js";
import type { ObserveSleepDecision, ReadHostWake } from "./sleep-aware.js";

import {
  AgentAuthConnectorFailure,
  RemoteSshConnectionController,
  RemoteSshError,
  SshKeyError,
  TofuSshHostKeyVerifier,
  sshHostKeyEndpointId,
  sshHostKeyPinId,
  type AgentAuthConnection,
  type AgentAuthConnectorPort,
  type AgentAuthConnectorRequest,
  type ResolvedAgentAuthConnectorPort,
  type RemoteSshErrorCode,
  type RemoteSshExecutionOptions,
  type RemoteSshExecutionResult,
  type RemoteSshConfigHost,
  type RemoteSshSnapshot,
  type RemoteSshTransportLease,
  type SshConfigFilePort,
  type SshHostKeyPinRequest,
  type SshHostKeyPinStorePort
} from "@joko/remote-ssh";
import {
  NotFoundError,
  isTargetDeleted,
  RevisionConflictError,
  StoreError,
  type CreateRemoteHostInput,
  type DeleteRemoteHostInput,
  type OperationalStore,
  type RemoteHostFailureCode,
  type RemoteHostRecord,
  type RemoteHostStatus,
  type SetRemoteHostAutoConnectInput,
  type UpdateRemoteHostInput
} from "@joko/store";

const MAXIMUM_RUNTIME_CREDENTIAL_BYTES = 1024 * 1024;
const SSH_RECONNECT_MAX_ATTEMPTS = 5;

export interface RemoteHostCredentialResolverPort {
  resolve(credentialReferenceId: string): string;
}

export interface RemoteHostNodeKeyResolverPort {
  readPublic(id: string, expectedFingerprint: string, signal: AbortSignal): Promise<string>;
}

export type { ResolvedAgentAuthConnectorPort, ResolvedAgentAuthConnectorRequest } from "@joko/remote-ssh";

export interface RemoteHostRegistryOptions {
  readonly store: OperationalStore;
  readonly ownerId: string;
  readonly credentials?: RemoteHostCredentialResolverPort;
  readonly nodeKeys?: RemoteHostNodeKeyResolverPort;
  readonly connector?: ResolvedAgentAuthConnectorPort;
  readonly pairedConnector?: (host: RemoteHostRecord, ordinary: AgentAuthConnectorPort) => AgentAuthConnectorPort;
  /** Optional service-owned OpenSSH catalog. No request may select its path. */
  readonly sshConfig?: SshConfigFilePort;
  readonly defaultSshUser?: string;
  readonly now?: () => number;
  readonly observeSleepDecision?: ObserveSleepDecision;
  readonly readHostWake?: ReadHostWake;
}

export type RemoteHostCreate = Omit<CreateRemoteHostInput, "ownerId">;
export type RemoteHostUpdate = Omit<UpdateRemoteHostInput, "ownerId">;
export type RemoteHostDelete = Omit<DeleteRemoteHostInput, "ownerId">;
interface RemoteHostKeyIdentity {
  readonly algorithm: string;
  readonly fingerprint: string;
}
type TrustedRemoteHost = RemoteHostRecord & { readonly trust: NonNullable<RemoteHostRecord["trust"]> };
export type RemoteHostAutoConnectSet = Omit<SetRemoteHostAutoConnectInput, "ownerId">;

export interface RemoteHostConnectionOutcome {
  readonly ok: boolean;
  readonly host: RemoteHostRecord;
  readonly failure?: {
    readonly code: RemoteHostFailureCode;
    readonly retryable: boolean;
  };
  readonly observedHostKey?: RemoteHostKeyIdentity;
}

export interface RemoteHostCommandOutcome {
  readonly host: RemoteHostRecord;
  readonly result: RemoteSshExecutionResult;
}

export type RemoteHostRegistryChange =
  | { readonly kind: "upserted"; readonly host: RemoteHostRecord }
  | { readonly kind: "deleted"; readonly host: RemoteHostRecord };

export type RemoteHostRegistryListener = (change: RemoteHostRegistryChange) => void;

interface ManagedController {
  readonly controller: RemoteSshConnectionController;
  readonly scope: { readonly ownerId: string; readonly targetId: string };
  readonly unsubscribe: () => void;
  readonly pinStore: OperationalHostKeyPinStore;
}

/**
 * Owner-private Remote Host authority. This class never accepts an owner ID
 * from a public request; its scope is fixed by the authenticated Orchestrator node.
 */
export class RemoteHostRegistry {
  readonly #store: OperationalStore;
  readonly #ownerId: string;
  readonly #now: () => number;
  readonly #connector: AgentAuthConnectorPort;
  readonly #pairedConnector: RemoteHostRegistryOptions["pairedConnector"];
  readonly #connectionTestSupported: boolean;
  readonly #commandExecutionSupported: boolean;
  readonly #processStreamingSupported: boolean;
  readonly #fileTransferSupported: boolean;
  readonly #tcpForwardingSupported: boolean;
  readonly #interactiveTerminalSupported: boolean;
  readonly #sshConfig: SshConfigFilePort | undefined;
  readonly #defaultSshUser: string | undefined;
  readonly #controllers = new Map<string, ManagedController>();
  readonly #agentProxy = new RemoteAgentProxyManager();
  readonly #observeSleepDecision: ObserveSleepDecision | undefined;
  readonly #readHostWake?: ReadHostWake;
  #reconnects: Map<string, AbortController> | undefined = new Map();
  readonly #trustReviews = new Map<string, {
    readonly connectionId: string;
    readonly revision: bigint;
    readonly replacement: RemoteHostKeyIdentity;
  }>();
  readonly #listeners = new Map<string, Set<RemoteHostRegistryListener>>();
  readonly #refreshes = new Map<string, Promise<RemoteHostRecord[]>>();
  #autoConnectFlight: Promise<void> | undefined;
  #closing: Promise<void> | undefined;

  constructor(options: RemoteHostRegistryOptions) {
    this.#store = options.store;
    this.#ownerId = boundedIdentity(options.ownerId, "owner ID", 256);
    this.#now = options.now ?? Date.now;
    this.#observeSleepDecision = options.observeSleepDecision;
    this.#readHostWake = options.readHostWake;
    this.#connectionTestSupported = options.connector !== undefined;
    this.#commandExecutionSupported = this.#connectionTestSupported &&
      options.connector?.capabilities.commandExecution === true;
    this.#processStreamingSupported = this.#connectionTestSupported &&
      options.connector?.capabilities.processStreaming === true;
    this.#fileTransferSupported = this.#connectionTestSupported &&
      options.connector?.capabilities.fileTransfer === true;
    this.#tcpForwardingSupported = this.#connectionTestSupported &&
      options.connector?.capabilities.tcpForwarding === true;
    this.#interactiveTerminalSupported = this.#connectionTestSupported &&
      options.connector?.capabilities.interactiveTerminal === true;
    this.#sshConfig = options.sshConfig;
    this.#defaultSshUser = options.sshConfig === undefined
      ? undefined
      : boundedIdentity(options.defaultSshUser ?? "", "default SSH user", 256);
    this.#pairedConnector = options.pairedConnector;
    this.#connector = this.#connectionTestSupported
      ? new RuntimeCredentialAgentAuthConnector(options.credentials, options.nodeKeys, options.connector!)
      : new UnavailableAgentAuthConnector();
    this.reconcileStartup();
  }

  get ownerId(): string {
    return this.#ownerId;
  }

  capabilities(): Readonly<{
    catalog: true;
    connectionTest: boolean;
    connectionLifecycle: boolean;
    commandExecution: boolean;
    processStreaming: boolean;
    fileTransfer: boolean;
    tcpForwarding: boolean;
    interactiveTerminal: boolean;
  }> {
    return Object.freeze({
      catalog: true,
      connectionTest: this.#connectionTestSupported,
      connectionLifecycle: this.#connectionTestSupported,
      commandExecution: this.#commandExecutionSupported,
      processStreaming: this.#processStreamingSupported,
      fileTransfer: this.#fileTransferSupported,
      tcpForwarding: this.#tcpForwardingSupported,
      interactiveTerminal: this.#interactiveTerminalSupported
    });
  }

  list(targetId: string): RemoteHostRecord[] {
    this.assertOpen();
    return this.#store.listRemoteHosts(this.#ownerId, targetId);
  }

  hasConfiguredHosts(): boolean {
    this.assertOpen();
    return this.#store.listRemoteHosts(this.#ownerId).length > 0;
  }

  portableSetupHosts() {
    this.assertOpen();
    return this.#store.listRemoteHosts(this.#ownerId).flatMap(host => {
      try {
        const address = host.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
        const literal = address.includes(":") ? `[${address}]` : address;
        const url = new URL(`https://${literal}`);
        if (url.pathname !== "/" || url.search || url.hash || url.port || url.username || url.password) return [];
        const canonical = url.hostname;
        if (canonical === "localhost" || canonical.endsWith(".localhost") || canonical === "0.0.0.0"
          || /^127\./u.test(canonical) || /^\[(?:::1?|::ffff:7f[\da-f]{2}:)/u.test(canonical)) return [];
        const target = this.#store.getTarget(host.targetId);
        const metadata = target.metadata;
        if (isTargetDeleted(target) || typeof metadata === "object" && metadata !== null && "state" in metadata && metadata.state === "archived") return [];
        return [{ sourceTargetId: target.descriptor.id, backendId: target.descriptor.backendId, sourceTargetName: target.descriptor.displayName,
          hostId: host.id, hostname: host.hostname, port: host.port, user: host.user,
          hostKeyAlgorithm: host.trust?.algorithm ?? "", hostKeyFingerprint: host.trust?.fingerprint ?? "",
          sourceHostRevision: { value: host.revision } }];
      } catch {
        return [];
      }
    }).slice(0, 64);
  }

  get(targetId: string, id: string): RemoteHostRecord {
    this.assertOpen();
    return this.#store.getRemoteHost(this.#ownerId, targetId, id);
  }

  /** Resolves the one Host named by a Target's remote binding, without copying its authority. */
  boundHost(targetId: string): RemoteHostRecord | undefined {
    this.assertOpen();
    const binding = this.#store.getTarget(targetId).descriptor.remoteWorkspace;
    return binding?.kind !== "ssh" ? undefined : this.get(binding.hostTargetId, binding.hostId);
  }

  targetRevision(targetId: string): bigint {
    this.assertOpen();
    return this.#store.getTarget(targetId).revision;
  }

  async refresh(targetId: string, assertCurrent?: () => void): Promise<RemoteHostRecord[]> {
    this.assertOpen();
    assertCurrent?.();
    const target = boundedIdentity(targetId, "target ID", 256);
    // Validate the exact target before touching the service-owned file port.
    this.#store.getTarget(target);
    if (this.#sshConfig === undefined || this.#defaultSshUser === undefined) {
      return this.list(target);
    }
    const previous = this.#refreshes.get(target);
    const operation = (previous ?? Promise.resolve([]))
      .catch(() => [])
      .then(async () => {
        this.assertOpen();
        assertCurrent?.();
        const imported = await this.#sshConfig!.importHosts({
          ownerId: this.#ownerId,
          targetId: target,
          defaultUser: this.#defaultSshUser!
        });
        this.assertOpen();
        assertCurrent?.();
        return this.reconcileSshConfig(target, imported, assertCurrent);
      });
    this.#refreshes.set(target, operation);
    try {
      return await operation;
    } finally {
      if (this.#refreshes.get(target) === operation) this.#refreshes.delete(target);
    }
  }

  create(input: RemoteHostCreate): RemoteHostRecord {
    this.assertOpen();
    const host = this.#store.createRemoteHost({ ...input, ownerId: this.#ownerId });
    this.publish({ kind: "upserted", host });
    return host;
  }

  createWithReviewedTrust(input: RemoteHostCreate & { readonly authenticationMode: "node_key" }, expectedTargetRevision: bigint,
    trust: RemoteHostKeyIdentity, receipt: { readonly requestId: string; readonly connectionId: string; readonly authKeyDigest: string }): RemoteHostRecord {
    this.assertOpen();
    const execution = this.#store.runAuthorizedOperation(receipt.connectionId, receipt.authKeyDigest,
      { id: receipt.requestId, kind: "createReviewedRemoteHost", body: { input: { ...input, createdAt: undefined }, expectedTargetRevision, trust } }, store => {
        const target = store.getTarget(input.targetId);
        if (target.revision !== expectedTargetRevision) throw new RevisionConflictError("Target", input.targetId, expectedTargetRevision, target.revision);
        const meta = target.metadata;
        if (isTargetDeleted(target) || typeof meta === "object" && meta !== null && "state" in meta && meta.state === "archived") {
          throw new StoreError("Choose an active project for this Remote Host.");
        }
        const host = store.createRemoteHost({ ...input, ownerId: this.#ownerId });
        if (trustedEndpointHosts(store, host).some(candidate => !sameHostKey(trust, candidate.trust))) {
          throw new RemoteSshError("HOST_KEY_CHANGED", "The receiving node already trusts a different fingerprint for this endpoint.", false);
        }
        return store.pinRemoteHostTrust({ ownerId: this.#ownerId, targetId: host.targetId, id: host.id,
          expectedRevision: host.revision, algorithm: trust.algorithm, fingerprint: trust.fingerprint });
      });
    if (!execution.replayed) this.publish({ kind: "upserted", host: execution.value });
    return execution.value;
  }

  // Private Desktop admission has already checked the original binding.
  // Never publish an unpinned intermediate host, even on a conflicting alias.
  relocatePaired(original: RemoteHostRecord, hostname: string, port: number, expectedProjectRevision: bigint,
    bind: (updated: RemoteHostRecord) => void): RemoteHostRecord {
    this.assertOpen();
    const scope = { ownerId: this.#ownerId, targetId: original.targetId, id: original.id };
    const host = this.#store.transaction(store => {
      const project = store.getTarget(scope.targetId);
      const meta = project.metadata;
      if (project.revision !== expectedProjectRevision || isTargetDeleted(project) ||
        typeof meta === "object" && meta !== null && "state" in meta && meta.state === "archived") {
        throw new StoreError("Refresh the original project for this Remote Host.");
      }
      const current = this.get(scope.targetId, scope.id);
      assertRevision(current, original.revision);
      const pin = current.trust;
      if (isActiveStatus(current.status.state) || !pin || !sameHostKey(pin, original.trust)
        || current.authenticationMode !== "node_key" || !current.nodeKey?.id.startsWith("joko-device-")) {
        throw new StoreError("Disconnect the original paired computer before changing its address.");
      }
      const cleared = store.clearRemoteHostTrust({ ...scope, expectedRevision: current.revision });
      const moved = store.updateRemoteHost({ ...scope, expectedRevision: cleared.revision, hostname, port });
      if (trustedEndpointHosts(store, moved).some(alias => !sameHostKey(alias.trust, pin))) {
        throw new RemoteSshError("HOST_KEY_CHANGED", "The receiving node already trusts a different fingerprint for this endpoint.", false);
      }
      const verified = store.pinRemoteHostTrust({ ...scope, expectedRevision: moved.revision,
        algorithm: pin.algorithm, fingerprint: pin.fingerprint });
      bind(verified);
      return verified;
    });
    this.retireController(host.targetId, host.id);
    this.publish({ kind: "upserted", host });
    return host;
  }

  update(input: RemoteHostUpdate): RemoteHostRecord {
    this.assertOpen();
    const host = this.#store.updateRemoteHost({ ...input, ownerId: this.#ownerId });
    this.retireController(host.targetId, host.id);
    this.publish({ kind: "upserted", host });
    return host;
  }

  setAutoConnect(input: RemoteHostAutoConnectSet): RemoteHostRecord {
    this.assertOpen();
    const host = this.#store.setRemoteHostAutoConnect({ ...input, ownerId: this.#ownerId });
    this.publish({ kind: "upserted", host });
    return host;
  }

  replaceTrust(input: {
    readonly targetId: string;
    readonly id: string;
    readonly expectedRevision: bigint;
    readonly connectionId: string;
    readonly replacement: RemoteHostKeyIdentity;
  }): RemoteHostRecord {
    this.assertOpen();
    const review = this.#trustReviews.get(controllerKey(input.targetId, input.id));
    const changed = this.#store.transaction((store) => {
      const host = this.get(input.targetId, input.id);
      assertRevision(host, input.expectedRevision);
      const original = host.trust;
      if (review === undefined || review.connectionId !== input.connectionId || review.revision !== host.revision || original === undefined
        || !sameHostKey(review.replacement, input.replacement)) throw new StoreError("An exact SSH host key review is required.");
      const aliases = trustedEndpointHosts(store, host);
      if (aliases.some(alias => isActiveStatus(alias.status.state) || !sameHostKey(alias.trust, original))) {
        throw new StoreError("Disconnect matching aliases and resolve conflicting SSH pins before replacing the key.");
      }
      return aliases.map(alias => {
        const scope = { ownerId: alias.ownerId, targetId: alias.targetId, id: alias.id };
        const cleared = store.clearRemoteHostTrust({ ...scope, expectedRevision: alias.revision });
        return store.pinRemoteHostTrust({ ...scope, ...review.replacement, expectedRevision: cleared.revision });
      });
    });
    for (const host of changed) {
      this.retireController(host.targetId, host.id);
      this.publish({ kind: "upserted", host });
    }
    return this.get(input.targetId, input.id);
  }

  delete(input: RemoteHostDelete): RemoteHostRecord {
    this.assertOpen();
    const host = this.#store.deleteRemoteHost({ ...input, ownerId: this.#ownerId });
    this.retireController(host.targetId, host.id);
    this.publish({ kind: "deleted", host });
    return host;
  }

  subscribe(targetId: string, listener: RemoteHostRegistryListener): () => void {
    this.assertOpen();
    const target = boundedIdentity(targetId, "target ID", 256);
    this.#store.getTarget(target);
    let listeners = this.#listeners.get(target);
    if (listeners === undefined) {
      listeners = new Set();
      this.#listeners.set(target, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.#listeners.delete(target);
    };
  }

  async connect(
    targetId: string,
    id: string,
    expectedRevision: bigint,
    signal?: AbortSignal,
    assertCurrent?: () => void
  ): Promise<RemoteHostConnectionOutcome> {
    return this.runConnectionTest(targetId, id, expectedRevision, false, signal, assertCurrent);
  }

  async test(
    targetId: string,
    id: string,
    expectedRevision: bigint,
    signal?: AbortSignal,
    assertCurrent?: () => void,
    connectionId?: string
  ): Promise<RemoteHostConnectionOutcome> {
    const result = await this.runConnectionTest(targetId, id, expectedRevision, true, signal, assertCurrent);
    assertCurrent?.();
    if (connectionId === undefined || result.failure?.code !== "host_key_changed") return result;
    const key = controllerKey(targetId, id);
    const replacement = this.#controllers.get(key)?.pinStore.observedMismatch;
    const current = this.get(targetId, id);
    if (replacement === undefined || current.revision !== result.host.revision || !sameHostKey(replacement.original, current.trust)) return result;
    this.#trustReviews.set(key, { connectionId, revision: current.revision, replacement: replacement.presented });
    return { ...result, observedHostKey: replacement.presented };
  }

  startAutoConnect(): Promise<void> {
    this.assertOpen();
    if (this.#autoConnectFlight !== undefined) return this.#autoConnectFlight;
    const attempts = this.#store.listRemoteHosts(this.#ownerId)
      // Earlier builds could clear the pin while retaining this failure.
      .filter((host) => host.autoConnect && (host.trust !== undefined || host.status.failure?.code !== "host_key_changed"))
      .map((host) => host.authenticationMode === "node_key" && host.nodeKey === undefined
        ? Promise.resolve().then(() => {
            this.persistConnectionAdmissionFailure(host, "node_key_unavailable");
          })
        : this.connect(host.targetId, host.id, host.revision));
    this.#autoConnectFlight = Promise.allSettled(attempts).then(() => undefined);
    return this.#autoConnectFlight;
  }

  async execute(
    targetId: string,
    id: string,
    options: RemoteSshExecutionOptions,
    assertCallerCurrent: () => void = () => undefined
  ): Promise<RemoteHostCommandOutcome> {
    this.assertOpen();
    assertCallerCurrent();
    if (!this.#commandExecutionSupported) {
      throw new RemoteSshError(
        "EXECUTION_UNAVAILABLE",
        "Remote Host command execution is unavailable.",
        false
      );
    }
    const current = this.get(targetId, id);
    if (current.authenticationMode === "node_key" && current.nodeKey === undefined) {
      throw new RemoteSshError(
        "NODE_KEY_UNAVAILABLE",
        "The selected node key is unavailable.",
        false
      );
    }
    if (authenticationIsIncomplete(current)) {
      throw new RemoteSshError(
        "AUTHENTICATION_FAILED",
        "Remote Host authentication is not configured.",
        false
      );
    }
    const managed = this.controllerFor(current);
    const connected = await this.connect(targetId, id, current.revision, options.signal);
    if (!connected.ok) throw connectionOutcomeError(connected);
    if (this.#controllers.get(controllerKey(targetId, id)) !== managed) {
      throw new RemoteSshError("EXECUTION_UNAVAILABLE", "Remote Host command execution is unavailable.", false);
    }
    // A successful delayed handshake cannot renew the product caller's grant.
    this.assertOpen();
    assertCallerCurrent();
    const result = await managed.controller.execute(managed.scope, options);
    assertCallerCurrent();
    if (this.#controllers.get(controllerKey(targetId, id)) !== managed) {
      throw new RemoteSshError("EXECUTION_UNAVAILABLE", "Remote Host command authority changed.", false);
    }
    return Object.freeze({ host: this.get(targetId, id), result });
  }

  /** Returns a non-owning authenticated transport view for capability-neutral consumers. */
  async transports(
    targetId: string,
    id: string,
    signal?: AbortSignal
  ): Promise<{ readonly host: RemoteHostRecord; readonly lease: RemoteSshTransportLease }> {
    this.assertOpen();
    const current = this.get(targetId, id);
    if (authenticationIsIncomplete(current)) {
      throw new RemoteSshError("AUTHENTICATION_FAILED", "Remote Host authentication is not configured.", false);
    }
    const connected = await this.connect(targetId, id, current.revision, signal);
    if (!connected.ok) throw connectionOutcomeError(connected);
    const managed = this.#controllers.get(controllerKey(targetId, id));
    if (managed === undefined) {
      throw new RemoteSshError("CONNECTION_FAILED", "The SSH connection is not ready.", true);
    }
    return Object.freeze({
      host: this.get(targetId, id),
      lease: managed.controller.transports(managed.scope)
    });
  }

  /** Captures one ephemeral file-read lease; subsequent checks never reconnect. */
  async captureTransportAuthority(targetId: string, id: string, signal?: AbortSignal): Promise<{
    readonly hostRevision: bigint;
    readonly leaseGeneration: number;
    readonly lease: RemoteSshTransportLease;
    readonly assertCurrent: () => void;
  }> {
    const { host, lease } = await this.transports(targetId, id, signal);
    const managed = this.#controllers.get(controllerKey(targetId, id));
    if (managed === undefined) throw new RemoteSshError("CONNECTION_FAILED", "The SSH read authority is unavailable.", false);
    const leaseGeneration = managed.controller.transportGeneration(managed.scope);
    const assertCurrent = (): void => {
      this.assertOpen();
      if (this.get(targetId, id).revision !== host.revision || this.#controllers.get(controllerKey(targetId, id)) !== managed
        || managed.controller.transportGeneration(managed.scope) !== leaseGeneration) {
        throw new RemoteSshError("CONNECTION_FAILED", "The SSH read authority changed. Open the source again.", false);
      }
      const current = managed.controller.transports(managed.scope);
      if (!current.capabilities.fileTransfer || current.files === undefined || current.files !== lease.files) {
        throw new RemoteSshError("CONNECTION_FAILED", "The SSH file-read capability is no longer active.", false);
      }
    };
    assertCurrent();
    return Object.freeze({ hostRevision: host.revision, leaseGeneration, lease, assertCurrent });
  }

  /** Captures one ephemeral process-stream lease; subsequent checks never reconnect. */
  async captureProcessAuthority(targetId: string, id: string, signal?: AbortSignal): Promise<{
    readonly host: RemoteHostRecord;
    readonly hostRevision: bigint;
    readonly leaseGeneration: number;
    readonly lease: RemoteSshTransportLease;
    readonly agentProxyEnv?: Readonly<Record<string, string>>;
    readonly assertCurrent: () => void;
    readonly assertFilesCurrent: () => void;
    readonly assertForwardingCurrent: () => void;
  }> {
    const { host, lease: rawLease } = await this.transports(targetId, id, signal);
    const managed = this.#controllers.get(controllerKey(targetId, id));
    if (managed === undefined) throw new RemoteSshError("CONNECTION_FAILED", "The SSH process authority is unavailable.", false);
    const leaseGeneration = managed.controller.transportGeneration(managed.scope);
    const rawProcesses = rawLease.processes;
    const assertCurrent = (): void => {
      this.assertOpen();
      if (this.get(targetId, id).revision !== host.revision || this.#controllers.get(controllerKey(targetId, id)) !== managed
        || managed.controller.transportGeneration(managed.scope) !== leaseGeneration) {
        throw new RemoteSshError("CONNECTION_FAILED", "The SSH process authority changed. Reopen the remote runtime.", false);
      }
      const current = managed.controller.transports(managed.scope);
      if (!current.capabilities.processStreaming || current.processes === undefined || current.processes !== rawProcesses) {
        throw new RemoteSshError("CONNECTION_FAILED", "The SSH process-stream capability is no longer active.", false);
      }
    };
    const assertFilesCurrent = (): void => {
      assertCurrent();
      const current = managed.controller.transports(managed.scope);
      if (!current.capabilities.fileTransfer || current.files === undefined || current.files !== rawLease.files) {
        throw new RemoteSshError("CONNECTION_FAILED", "The SSH file capability is no longer active.", false);
      }
    };
    const assertForwardingCurrent = (): void => {
      assertCurrent();
      const current = managed.controller.transports(managed.scope);
      if (!current.capabilities.tcpForwarding || current.forwarding === undefined || current.forwarding !== rawLease.forwarding) {
        throw new RemoteSshError("CONNECTION_FAILED", "The SSH reverse-forwarding capability is no longer active.", false);
      }
    };
    assertCurrent();
    const agentProxyEnv = await this.#agentProxy.ensureProxyEnv(host, rawLease, leaseGeneration, signal);
    assertCurrent();
    const lease: RemoteSshTransportLease = agentProxyEnv !== undefined && rawProcesses !== undefined
      ? Object.freeze({
          ...rawLease,
          processes: wrapRemoteProcessesWithProxyEnv(rawProcesses, agentProxyEnv)
        })
      : rawLease;
    return Object.freeze({
      host,
      hostRevision: host.revision,
      leaseGeneration,
      lease,
      ...(agentProxyEnv === undefined ? {} : { agentProxyEnv }),
      assertCurrent,
      assertFilesCurrent,
      assertForwardingCurrent
    });
  }

  async disconnect(targetId: string, id: string, expectedRevision: bigint): Promise<RemoteHostRecord> {
    this.assertOpen();
    const current = this.get(targetId, id);
    assertRevision(current, expectedRevision);
    const key = controllerKey(targetId, id);
    this.#reconnects?.get(key)?.abort();
    await this.#agentProxy.closeHost(targetId, id);
    const managed = this.#controllers.get(key);
    if (managed !== undefined) {
      await managed.controller.disconnect(scopeOf(current));
      return this.get(targetId, id);
    }
    if (current.status.state === "disconnected") return current;
    const host = this.persistStatus(current, "disconnected", this.#now());
    this.publish({ kind: "upserted", host });
    return host;
  }

  close(): Promise<void> {
    return this.#closing ??= Promise.resolve().then(() => this.closeControllers());
  }

  private async closeControllers(): Promise<void> {
    const reconnects = this.#reconnects;
    this.#reconnects = undefined;
    for (const recovery of reconnects?.values() ?? []) recovery.abort();
    const autoConnectFlight = this.#autoConnectFlight;
    await this.#agentProxy.closeAll();
    const controllers = [...this.#controllers.values()];
    this.#controllers.clear();
    await Promise.all(controllers.map(async managed => {
      try {
        await managed.controller.disconnect(managed.scope);
      } catch {
        // Closing a connector cannot disclose its error or prevent other hosts from closing.
      }
      managed.unsubscribe();
    }));
    if (autoConnectFlight !== undefined) await autoConnectFlight;
    this.#trustReviews.clear();
    this.#listeners.clear();
  }

  private reconcileStartup(): void {
    for (const host of this.#store.listRemoteHosts(this.#ownerId)) {
      if (!isActiveStatus(host.status.state)) continue;
      this.#store.updateRemoteHostStatus({
        ownerId: host.ownerId,
        targetId: host.targetId,
        id: host.id,
        expectedRevision: host.revision,
        state: "disconnected",
        changedAt: Math.max(host.status.changedAt, this.#now())
      });
    }
  }

  private reconcileSshConfig(
    targetId: string,
    imported: readonly RemoteSshConfigHost[],
    assertCurrent?: () => void
  ): RemoteHostRecord[] {
    const accepted = validateImportedCatalog(imported, this.#ownerId, targetId);
    const existing = this.list(targetId);
    const currentById = new Map(existing.map((host) => [host.id, host]));
    const importedById = new Map(accepted.map((host) => [host.id, host]));

    // Preflight the complete source snapshot before the first durable write.
    // Concurrent writers remain fenced by each Store revision CAS.
    for (const host of accepted) {
      const current = currentById.get(host.id);
      if (current === undefined || current.source === "manual") continue;
      if (host.nodeKey && current.authenticationMode !== "system_agent"
        && (current.nodeKey?.id !== host.nodeKey.id || current.nodeKey.expectedFingerprint !== host.nodeKey.expectedFingerprint)) {
        throw new StoreError("Review the changed SSH identity before replacing the saved host authentication.");
      }
      if (isActiveStatus(current.status.state) && routingChanged(current, host)) {
        throw new StoreError("An active Remote Host cannot be changed by SSH config refresh.");
      }
    }
    for (const current of existing) {
      if (
        current.source === "ssh_config" && !importedById.has(current.id) &&
        isActiveStatus(current.status.state)
      ) {
        throw new StoreError("An active Remote Host cannot be removed by SSH config refresh.");
      }
    }

    for (const current of existing) {
      if (current.source !== "ssh_config" || importedById.has(current.id)) continue;
      assertCurrent?.();
      const deleted = this.#store.deleteRemoteHost({
        ownerId: current.ownerId,
        targetId: current.targetId,
        id: current.id,
        expectedRevision: current.revision
      });
      this.retireController(current.targetId, current.id);
      this.publish({ kind: "deleted", host: deleted });
    }

    for (const importedHost of accepted) {
      let current = currentById.get(importedHost.id);
      if (current?.source === "manual") continue;
      if (current === undefined) {
        assertCurrent?.();
        const created = this.#store.createRemoteHost({
          ownerId: this.#ownerId,
          targetId,
          id: importedHost.id,
          hostname: importedHost.hostname,
          port: importedHost.port,
          user: importedHost.user,
          ...(importedHost.nodeKey && { authenticationMode: "node_key", nodeKey: importedHost.nodeKey }),
          source: "ssh_config",
          createdAt: this.#now()
        });
        this.publish({ kind: "upserted", host: created });
        continue;
      }
      if (!routingChanged(current, importedHost)) continue;
      assertCurrent?.();
      this.retireController(current.targetId, current.id);
      if (
        current.trust !== undefined &&
        (current.hostname !== importedHost.hostname || current.port !== importedHost.port)
      ) {
        current = this.#store.clearRemoteHostTrust({
          ownerId: current.ownerId,
          targetId: current.targetId,
          id: current.id,
          expectedRevision: current.revision,
          clearedAt: Math.max(current.updatedAt, this.#now())
        });
        this.publish({ kind: "upserted", host: current });
      }
      assertCurrent?.();
      const updated = this.#store.updateRemoteHost({
        ownerId: current.ownerId,
        targetId: current.targetId,
        id: current.id,
        expectedRevision: current.revision,
        hostname: importedHost.hostname,
        port: importedHost.port,
        user: importedHost.user,
        ...(importedHost.nodeKey && { authenticationMode: "node_key", nodeKey: importedHost.nodeKey }),
        source: "ssh_config",
        updatedAt: Math.max(current.updatedAt, this.#now())
      });
      this.publish({ kind: "upserted", host: updated });
    }
    return this.list(targetId);
  }

  private async runConnectionTest(
    targetId: string,
    id: string,
    expectedRevision: bigint,
    fresh: boolean,
    signal?: AbortSignal,
    assertCurrent?: () => void
  ): Promise<RemoteHostConnectionOutcome> {
    this.assertOpen();
    assertCurrent?.();
    let host = this.get(targetId, id);
    assertRevision(host, expectedRevision);
    if (host.authenticationMode === "node_key" && host.nodeKey === undefined) {
      host = this.persistConnectionAdmissionFailure(host, "node_key_unavailable");
      return Object.freeze({ ok: false, host, failure: host.status.failure! });
    }
    if (authenticationIsIncomplete(host)) {
      host = this.persistMissingCredentialFailure(host);
      return Object.freeze({ ok: false, host, failure: host.status.failure! });
    }
    const managed = this.controllerFor(host);
    const assertConnectionCurrent = () => {
      this.assertOpen(); assertCurrent?.();
      if (this.#controllers.get(controllerKey(targetId, id)) !== managed) {
        throw new StoreError("The Remote Host connection test was superseded.");
      }
    };
    if (fresh && host.status.state === "ready") {
      await managed.controller.disconnect(scopeOf(host));
      assertConnectionCurrent();
      host = this.get(targetId, id);
    }
    const result = await managed.controller.test(scopeOf(host), {
      ...(signal === undefined ? {} : { signal }),
      assertCurrent: assertConnectionCurrent
    });
    assertConnectionCurrent();
    const snapshot = managed.controller.snapshot(managed.scope);
    this.persistSnapshot(snapshot);
    const authoritative = this.get(targetId, id);
    return Object.freeze({
      ok: result.ok && snapshot.status === "ready" && authoritative.status.state === "ready",
      host: authoritative,
      ...(authoritative.status.failure === undefined ? {} : { failure: authoritative.status.failure })
    });
  }

  private controllerFor(host: RemoteHostRecord): ManagedController {
    const key = controllerKey(host.targetId, host.id);
    const existing = this.#controllers.get(key);
    if (existing !== undefined) return existing;
    if (host.authenticationMode === "node_key" && host.nodeKey === undefined) {
      throw new StoreError("Remote Host node key is not configured.");
    }
    if (authenticationIsIncomplete(host)) throw new StoreError("Remote Host authentication is incomplete.");
    const pinStore = new OperationalHostKeyPinStore({
      store: this.#store,
      ownerId: this.#ownerId,
      targetId: host.targetId,
      hostId: host.id,
      initialTrust: host.trust,
      now: this.#now,
      onChange: (changed) => this.publish({ kind: "upserted", host: changed })
    });
    const controller = new RemoteSshConnectionController({
      ownerId: host.ownerId,
      targetId: host.targetId,
      id: host.id,
      hostname: host.hostname,
      port: host.port,
      user: host.user,
      ...(host.nodeKey === undefined ? {} : { nodeKey: host.nodeKey }),
      ...(host.credentialReferenceId === undefined
        ? {}
        : { credentialRef: { id: host.credentialReferenceId } })
    }, {
      connector: this.#pairedConnector?.(host, this.#connector) ?? this.#connector,
      hostKeyVerifier: new TofuSshHostKeyVerifier(pinStore),
      now: this.#now
    });
    const unsubscribe = controller.onStatus(scopeOf(host), (snapshot, cause) => {
      if (snapshot.status === "connecting") {
        pinStore.observedMismatch = undefined;
        this.#trustReviews.delete(key);
      }
      const current = this.persistSnapshot(snapshot);
      if (cause === "transport-closed") void this.reconnectClosedTransport(key, controller, current).catch(() => undefined);
    });
    const managed = { controller, scope: scopeOf(host), unsubscribe, pinStore };
    this.#controllers.set(key, managed);
    return managed;
  }

  private async reconnectClosedTransport(
    key: string,
    controller: RemoteSshConnectionController,
    original: RemoteHostRecord
  ): Promise<void> {
    const reconnects = this.#reconnects;
    const trust = original.trust;
    if (reconnects === undefined || trust === undefined || original.status.state !== "disconnected"
      || this.#controllers.get(key)?.controller !== controller) return;
    reconnects.get(key)?.abort();
    const recovery = new AbortController();
    reconnects.set(key, recovery);
    const { targetId, id } = original;
    const assertCurrent = (): void => {
      recovery.signal.throwIfAborted();
      if (this.#controllers.get(key)?.controller !== controller || !sameHostKey(trust, this.get(targetId, id).trust)) {
        throw new RemoteSshError("ABORTED", "The original SSH Host no longer owns this recovery.", false);
      }
    };
    let revision = original.revision;
    this.#observeSleepDecision?.("would-keep-holding", { targetId, hostId: id });
    try {
      for (let attempt = 0; attempt < SSH_RECONNECT_MAX_ATTEMPTS; attempt += 1) {
        await delay(1_000 * 2 ** attempt, undefined, { signal: recovery.signal, ref: false });
        assertCurrent();
        if (this.get(targetId, id).revision !== revision) return;
        while (this.#readHostWake?.()?.remoteHeld) {
          await delay(500, undefined, { signal: recovery.signal, ref: false });
          assertCurrent();
          if (this.get(targetId, id).revision !== revision) return;
        }
        this.#observeSleepDecision?.("would-defer", { targetId, hostId: id, attempt: attempt + 1 });
        const outcome = await this.runConnectionTest(targetId, id, revision, false, recovery.signal, assertCurrent);
        if (outcome.ok || (outcome.failure?.code !== "connection_failed" && outcome.failure?.code !== "connection_timeout")) return;
        revision = outcome.host.revision;
      }
    } finally {
      if (reconnects.get(key) === recovery) reconnects.delete(key);
    }
  }

  private persistSnapshot(snapshot: RemoteSshSnapshot): RemoteHostRecord {
    let current = this.#store.getRemoteHost(this.#ownerId, snapshot.host.targetId, snapshot.host.id);
    const changedAt = Math.max(current.status.changedAt, snapshot.statusChangedAt);
    const route = statusCatchUpRoute(current.status.state, snapshot.status);
    for (const state of route) {
      current = this.persistStatus(
        current,
        state,
        changedAt,
        state === "failed" ? storedFailureCode(snapshot.error?.code) : undefined
      );
      this.publish({ kind: "upserted", host: current });
    }
    if (route.length === 0 && snapshot.status === "failed") {
      const code = storedFailureCode(snapshot.error?.code);
      if (current.status.failure?.code !== code) {
        current = this.persistStatus(current, "failed", changedAt, code);
        this.publish({ kind: "upserted", host: current });
      }
    }
    return current;
  }

  private persistMissingCredentialFailure(host: RemoteHostRecord): RemoteHostRecord {
    return this.persistConnectionAdmissionFailure(host, "authentication_failed");
  }

  private persistConnectionAdmissionFailure(
    host: RemoteHostRecord,
    failureCode: "authentication_failed" | "node_key_unavailable"
  ): RemoteHostRecord {
    let current = host;
    if (current.status.state === "ready" || current.status.state === "authenticating") {
      current = this.persistStatus(current, "disconnected", this.#now());
      this.publish({ kind: "upserted", host: current });
    }
    if (current.status.state !== "connecting") {
      current = this.persistStatus(current, "connecting", this.#now());
      this.publish({ kind: "upserted", host: current });
    }
    current = this.persistStatus(current, "failed", this.#now(), failureCode);
    this.publish({ kind: "upserted", host: current });
    return current;
  }

  private persistStatus(
    current: RemoteHostRecord,
    state: RemoteHostStatus,
    changedAt: number,
    failureCode?: RemoteHostFailureCode
  ): RemoteHostRecord {
    const timestamp = Math.max(current.status.changedAt, changedAt);
    if (state === "connecting") current = refreshPairedSshName(this.#store, current);
    const updated = state === "failed"
      ? this.#store.updateRemoteHostStatus({
          ownerId: current.ownerId,
          targetId: current.targetId,
          id: current.id,
          expectedRevision: current.revision,
          state,
          failureCode: failureCode ?? "connector_protocol",
          changedAt: timestamp
        })
      : this.#store.updateRemoteHostStatus({
          ownerId: current.ownerId,
          targetId: current.targetId,
          id: current.id,
          expectedRevision: current.revision,
          state,
          changedAt: timestamp
        });
    return refreshPairedSshName(this.#store, updated);
  }

  private retireController(targetId: string, id: string): void {
    const key = controllerKey(targetId, id);
    this.#reconnects?.get(key)?.abort();
    void this.#agentProxy.closeHost(targetId, id);
    const managed = this.#controllers.get(key);
    managed?.unsubscribe();
    this.#controllers.delete(key);
    this.#trustReviews.delete(key);
  }

  private publish(change: RemoteHostRegistryChange): void {
    const listeners = this.#listeners.get(change.host.targetId);
    if (listeners === undefined) return;
    for (const listener of listeners) {
      try {
        listener(change);
      } catch {
        // Presentation listeners cannot change the host authority.
      }
    }
  }

  private assertOpen(): void {
    if (this.#closing !== undefined) throw new StoreError("Remote Host registry is closed.");
  }
}

class RuntimeCredentialAgentAuthConnector implements AgentAuthConnectorPort {
  readonly #credentials: RemoteHostCredentialResolverPort | undefined;
  readonly #nodeKeys: RemoteHostNodeKeyResolverPort | undefined;
  readonly #connector: ResolvedAgentAuthConnectorPort;

  constructor(credentials: RemoteHostCredentialResolverPort | undefined, nodeKeys: RemoteHostNodeKeyResolverPort | undefined, connector: ResolvedAgentAuthConnectorPort) {
    this.#credentials = credentials;
    this.#nodeKeys = nodeKeys;
    this.#connector = connector;
  }

  async connect(request: AgentAuthConnectorRequest): Promise<AgentAuthConnection> {
    const { credentialRef: _credentialReference, nodeKey: _nodeKey, ...safeRequest } = request;
    if (request.nodeKey !== undefined) {
      let publicKey: string;
      try {
        if (!this.#nodeKeys) throw new Error("Node key service unavailable.");
        publicKey = await this.#nodeKeys.readPublic(request.nodeKey.id, request.nodeKey.expectedFingerprint, request.signal);
      } catch (error) {
        if (request.signal.aborted) throw new RemoteSshError("ABORTED", "SSH authentication was canceled.", true);
        const changed = error instanceof SshKeyError && (error.code === "key_changed" || error.code === "not_found" || error.code === "invalid_key" || error.code === "invalid_name");
        throw new RemoteSshError(changed ? "NODE_KEY_CHANGED" : "NODE_KEY_UNAVAILABLE", "The selected node key cannot authenticate.", false);
      }
      if (request.signal.aborted) throw new RemoteSshError("ABORTED", "SSH authentication was canceled.", true);
      return this.#connector.connect({ ...safeRequest, authentication: { kind: "agent_key", publicKey: Buffer.from(publicKey) } });
    }
    if (request.credentialRef === undefined) {
      return this.#connector.connect({
        ...safeRequest,
        authentication: { kind: "system_agent" }
      });
    }
    let credential: Buffer;
    try {
      const value = this.#credentials?.resolve(request.credentialRef.id);
      if (value === undefined) throw new Error("credential resolver unavailable");
      credential = Buffer.from(value, "utf8");
      if (credential.byteLength === 0 || credential.byteLength > MAXIMUM_RUNTIME_CREDENTIAL_BYTES) {
        credential.fill(0);
        throw new Error("credential size");
      }
    } catch {
      throw new AgentAuthConnectorFailure("AUTHENTICATION_FAILED");
    }
    try {
      return await this.#connector.connect({
        ...safeRequest,
        authentication: { kind: "private_key", privateKey: credential }
      });
    } finally {
      credential.fill(0);
    }
  }
}

class UnavailableAgentAuthConnector implements AgentAuthConnectorPort {
  async connect(_request: AgentAuthConnectorRequest): Promise<AgentAuthConnection> {
    throw new AgentAuthConnectorFailure("CONNECTOR_UNAVAILABLE");
  }
}

interface OperationalHostKeyPinStoreOptions {
  readonly store: OperationalStore;
  readonly ownerId: string;
  readonly targetId: string;
  readonly hostId: string;
  readonly initialTrust: RemoteHostRecord["trust"];
  readonly now: () => number;
  readonly onChange: (host: RemoteHostRecord) => void;
}

class OperationalHostKeyPinStore implements SshHostKeyPinStorePort {
  readonly #options: OperationalHostKeyPinStoreOptions;
  #acceptedPin: RemoteHostKeyIdentity | undefined;
  observedMismatch: { readonly original: RemoteHostKeyIdentity; readonly presented: RemoteHostKeyIdentity } | undefined;

  constructor(options: OperationalHostKeyPinStoreOptions) {
    this.#options = options;
  }

  async compareAndPin(request: SshHostKeyPinRequest): Promise<"matched" | "pinned"> {
    const separator = request.id.lastIndexOf("|");
    const algorithm = separator < 1 ? "" : request.id.slice(separator + 1);
    let current: RemoteHostRecord;
    try {
      current = this.#options.store.getRemoteHost(
        this.#options.ownerId,
        this.#options.targetId,
        this.#options.hostId
      );
    } catch (error) {
      throw hostKeyStoreFailure(error);
    }
    let expectedId: string;
    try {
      expectedId = sshHostKeyPinId(current.hostname, current.port, algorithm);
    } catch {
      throw new RemoteSshError("HOST_KEY_INVALID", "The SSH host key pin is invalid.", false);
    }
    if (request.id !== expectedId) {
      throw new RemoteSshError("HOST_KEY_INVALID", "The SSH host key pin is invalid.", false);
    }
    if (current.trust !== undefined) {
      if (current.trust.algorithm === algorithm && current.trust.fingerprint === request.fingerprint) {
        this.assertEndpointTrust(current, algorithm, request.fingerprint);
        const initiallyTrusted = this.#options.initialTrust?.algorithm === algorithm &&
          this.#options.initialTrust.fingerprint === request.fingerprint;
        const pinnedByThisConnection = this.#acceptedPin?.algorithm === algorithm &&
          this.#acceptedPin.fingerprint === request.fingerprint;
        if (!initiallyTrusted && !pinnedByThisConnection) {
          throw new RemoteSshError(
            "HOST_KEY_CONFLICT",
            "Concurrent host key trust could not be established safely.",
            false
          );
        }
        return "matched";
      }
      this.observedMismatch = { original: current.trust, presented: { algorithm, fingerprint: request.fingerprint } };
      throw new RemoteSshError("HOST_KEY_CHANGED", "The remote host key changed. Connection was refused.", false);
    }
    try {
      const pinned = this.#options.store.transaction((store) => {
        this.assertEndpointTrust(current, algorithm, request.fingerprint);
        return store.pinRemoteHostTrust({
          ownerId: current.ownerId,
          targetId: current.targetId,
          id: current.id,
          expectedRevision: current.revision,
          algorithm,
          fingerprint: request.fingerprint,
          pinnedAt: Math.max(current.createdAt, this.#options.now())
        });
      });
      this.#acceptedPin = Object.freeze({ algorithm, fingerprint: request.fingerprint });
      this.#options.onChange(pinned);
      return "pinned";
    } catch (error) {
      throw hostKeyStoreFailure(error);
    }
  }

  private assertEndpointTrust(current: RemoteHostRecord, algorithm: string, fingerprint: string): void {
    if (trustedEndpointHosts(this.#options.store, current).some(candidate => !sameHostKey(candidate.trust, { algorithm, fingerprint }))) {
      throw new RemoteSshError("HOST_KEY_CHANGED", "The remote host key changed. Connection was refused.", false);
    }
  }
}

function trustedEndpointHosts(store: OperationalStore, current: RemoteHostRecord): TrustedRemoteHost[] {
  const endpoint = sshHostKeyEndpointId(current.hostname, current.port);
  return store.listRemoteHosts(current.ownerId).filter((candidate): candidate is TrustedRemoteHost => {
    if (candidate.trust === undefined || candidate.port !== current.port) return false;
    try { return sshHostKeyEndpointId(candidate.hostname, candidate.port) === endpoint; }
    catch (error) {
      if (error instanceof RemoteSshError && error.code === "HOST_KEY_INVALID") return false;
      throw error;
    }
  });
}

function sameHostKey(left: RemoteHostKeyIdentity, right: RemoteHostKeyIdentity | undefined): boolean {
  return right !== undefined && left.algorithm === right.algorithm && left.fingerprint === right.fingerprint;
}

function hostKeyStoreFailure(error: unknown): RemoteSshError {
  if (error instanceof RemoteSshError) return error;
  if (error instanceof RevisionConflictError) {
    return new RemoteSshError("HOST_KEY_CONFLICT", "Concurrent host key trust could not be established safely.", false);
  }
  if (error instanceof NotFoundError) {
    return new RemoteSshError("HOST_KEY_STORE_MISSING", "The trusted host key store is missing.", false);
  }
  if (error instanceof StoreError) {
    return new RemoteSshError("HOST_KEY_STORE_WRITE_FAILED", "The trusted host key store could not be written safely.", false);
  }
  return new RemoteSshError("HOST_KEY_STORE_UNREADABLE", "The trusted host key store could not be read.", false);
}

function storedFailureCode(code: RemoteSshErrorCode | undefined): RemoteHostFailureCode {
  switch (code) {
    case "ABORTED": return "aborted";
    case "AUTHENTICATION_FAILED": return "authentication_failed";
    case "NODE_KEY_CHANGED": return "node_key_changed";
    case "NODE_KEY_UNAVAILABLE": return "node_key_unavailable";
    case "CONNECTION_FAILED": return "connection_failed";
    case "CONNECTION_TIMEOUT": return "connection_timeout";
    case "CONNECTOR_PROTOCOL": return "connector_protocol";
    case "CONNECTOR_UNAVAILABLE": return "connector_unavailable";
    case "HOST_KEY_CHANGED": return "host_key_changed";
    case "HOST_KEY_CONFLICT": return "host_key_conflict";
    case "HOST_KEY_INVALID": return "host_key_invalid";
    case "HOST_KEY_MISSING": return "host_key_missing";
    case "HOST_KEY_STORE_CORRUPT": return "host_key_store_corrupt";
    case "HOST_KEY_STORE_MISSING": return "host_key_store_missing";
    case "HOST_KEY_STORE_UNREADABLE": return "host_key_store_unreadable";
    case "HOST_KEY_STORE_WRITE_FAILED": return "host_key_store_write_failed";
    default: return "connector_protocol";
  }
}

function connectionOutcomeError(outcome: RemoteHostConnectionOutcome): RemoteSshError {
  const code = remoteFailureCode(outcome.failure?.code ?? "connector_protocol");
  return new RemoteSshError(code, "Remote Host could not establish a safe connection.", false);
}

function remoteFailureCode(code: RemoteHostFailureCode): RemoteSshErrorCode {
  switch (code) {
    case "aborted": return "ABORTED";
    case "authentication_failed": return "AUTHENTICATION_FAILED";
    case "node_key_changed": return "NODE_KEY_CHANGED";
    case "node_key_unavailable": return "NODE_KEY_UNAVAILABLE";
    case "connection_failed": return "CONNECTION_FAILED";
    case "connection_timeout": return "CONNECTION_TIMEOUT";
    case "connector_protocol": return "CONNECTOR_PROTOCOL";
    case "connector_unavailable": return "CONNECTOR_UNAVAILABLE";
    case "host_key_changed": return "HOST_KEY_CHANGED";
    case "host_key_conflict": return "HOST_KEY_CONFLICT";
    case "host_key_invalid": return "HOST_KEY_INVALID";
    case "host_key_missing": return "HOST_KEY_MISSING";
    case "host_key_store_corrupt": return "HOST_KEY_STORE_CORRUPT";
    case "host_key_store_missing": return "HOST_KEY_STORE_MISSING";
    case "host_key_store_unreadable": return "HOST_KEY_STORE_UNREADABLE";
    case "host_key_store_write_failed": return "HOST_KEY_STORE_WRITE_FAILED";
  }
}

function statusCatchUpRoute(from: RemoteHostStatus, to: RemoteHostStatus): RemoteHostStatus[] {
  if (from === to) return [];
  if (to === "disconnected") return ["disconnected"];
  if (to === "connecting") return from === "ready" || from === "authenticating"
    ? ["disconnected", "connecting"]
    : ["connecting"];
  if (to === "authenticating") {
    if (from === "disconnected" || from === "failed") return ["connecting", "authenticating"];
    if (from === "ready") return ["disconnected", "connecting", "authenticating"];
    return ["authenticating"];
  }
  if (to === "ready") {
    if (from === "disconnected" || from === "failed") return ["connecting", "authenticating", "ready"];
    if (from === "connecting") return ["authenticating", "ready"];
    return ["ready"];
  }
  if (from === "disconnected") return ["connecting", "failed"];
  return ["failed"];
}

function controllerKey(targetId: string, id: string): string {
  return `${targetId.length}:${targetId}${id}`;
}

function scopeOf(host: RemoteHostRecord): { readonly ownerId: string; readonly targetId: string } {
  return { ownerId: host.ownerId, targetId: host.targetId };
}

function validateImportedCatalog(
  imported: readonly RemoteSshConfigHost[],
  ownerId: string,
  targetId: string
): readonly RemoteSshConfigHost[] {
  if (!Array.isArray(imported)) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config catalog is invalid.", false);
  }
  const ids = new Set<string>();
  const accepted: RemoteSshConfigHost[] = [];
  for (const candidate of imported) {
    if (candidate === null || typeof candidate !== "object") {
      throw new RemoteSshError("CONFIG_INVALID", "The SSH config catalog is invalid.", false);
    }
    if (candidate.ownerId !== ownerId || candidate.targetId !== targetId || candidate.source !== "ssh_config") {
      throw new RemoteSshError("CONFIG_INVALID", "The SSH config catalog scope is invalid.", false);
    }
    const id = importedAlias(candidate.id);
    if (ids.has(id)) {
      throw new RemoteSshError("CONFIG_INVALID", "The SSH config contains a duplicate concrete Host alias.", false);
    }
    ids.add(id);
    const hostname = importedHostname(candidate.hostname);
    const user = importedUser(candidate.user);
    if (!Number.isSafeInteger(candidate.port) || candidate.port < 1 || candidate.port > 65_535) {
      throw new RemoteSshError("CONFIG_INVALID", "The SSH config contains an invalid port.", false);
    }
    const key = candidate.nodeKey;
    if (key !== undefined && (!key || typeof key.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/u.test(key.id)
      || typeof key.expectedFingerprint !== "string" || !/^SHA256:[a-zA-Z0-9+/]{43}$/u.test(key.expectedFingerprint))) {
      throw new RemoteSshError("CONFIG_INVALID", "The SSH config contains an invalid node identity.", false);
    }
    accepted.push(Object.freeze({ ownerId, targetId, id, hostname, port: candidate.port, user, source: "ssh_config",
      ...(key && { nodeKey: Object.freeze({ id: key.id, expectedFingerprint: key.expectedFingerprint }) }) }));
  }
  return Object.freeze(accepted);
}

function importedAlias(value: string): string {
  const accepted = importedIdentity(value, "Host alias", 256);
  if (accepted.startsWith("!") || /[*?\s'"\\#]/u.test(accepted)) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config contains an invalid concrete Host alias.", false);
  }
  return accepted;
}

function importedHostname(value: string): string {
  const accepted = importedIdentity(value, "hostname", 1_024);
  if (/[\s\/@'"\\#]/u.test(accepted)) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config contains an invalid hostname.", false);
  }
  return accepted;
}

function importedUser(value: string): string {
  const accepted = importedIdentity(value, "user", 256);
  if (/[\s@'"\\#]/u.test(accepted)) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config contains an invalid user.", false);
  }
  return accepted;
}

function importedIdentity(value: string, label: string, maximum: number): string {
  if (
    typeof value !== "string" || value === "" || value !== value.trim() || value.length > maximum ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new RemoteSshError("CONFIG_INVALID", `The SSH config contains an invalid ${label}.`, false);
  }
  return value;
}

function routingChanged(current: RemoteHostRecord, imported: RemoteSshConfigHost): boolean {
  return current.hostname !== imported.hostname || current.port !== imported.port || current.user !== imported.user
    || (imported.nodeKey !== undefined && current.nodeKey === undefined);
}

function boundedIdentity(value: string, label: string, maximum: number): string {
  if (
    typeof value !== "string" || value === "" || value !== value.trim() ||
    value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)
  ) throw new StoreError(`Remote Host ${label} is invalid.`);
  return value;
}

function isActiveStatus(status: RemoteHostStatus): boolean {
  return status === "connecting" || status === "authenticating" || status === "ready";
}

function authenticationIsIncomplete(host: RemoteHostRecord): boolean {
  return host.authenticationMode === "private_key" && host.credentialReferenceId === undefined;
}

function assertRevision(host: RemoteHostRecord, expectedRevision: bigint): void {
  if (host.revision !== expectedRevision) {
    throw new RevisionConflictError("Remote Host", host.id, expectedRevision, host.revision);
  }
}
