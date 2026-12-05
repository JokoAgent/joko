import {
  ContactStore,
  contactSyncPublicKeyFingerprint,
  createContactSyncDelta,
  type ContactSyncClock,
  type ContactSyncConfigurationRecord,
  type ContactSyncPeerRecord
} from "@joko/store";

import { type CredentialVault, type EncryptedCredential } from "./credential-vault.js";
import { ContactSyncWorkerCodec } from "./contact-sync-codec.js";
import {
  nodeSyncPublicKeyFromPrivate,
  generateNodeSyncIdentity,
  isValidNodeSyncPrivateKey,
  isValidNodeSyncPublicKey
} from "@joko/node-sync";
import {
  NodeSyncLanTransport,
  type NodeSyncCipherChunkFrame,
  type NodeSyncDeliveryContext,
  type NodeSyncLanCandidate,
  type NodeSyncLanLogger,
  type NodeSyncLanTransportOptions
} from "@joko/node-sync";
import {
  ContactSyncWireDecoder,
  type ContactSyncCodec
} from "./contact-sync-wire.js";

const PRIVATE_KEY_ASSOCIATION_PREFIX = "joko:contacts-device-sync:x25519-private-key:v1:";
const AUTOMATIC_SYNC_INTERVAL_MILLISECONDS = 30_000;
const FULL_SYNC_INTERVAL_MILLISECONDS = 30 * 60_000;
const RECEIVED_TRANSFER_TTL_MILLISECONDS = 5 * 60_000;
const MAXIMUM_RECEIVED_TRANSFERS = 1_024;

export type ContactSyncPhase = "off" | "waiting" | "syncing" | "up_to_date" | "error";
export type ContactSyncErrorCode = "identity_unavailable" | "peer_identity_changed" | "sync_failed";

export interface ContactSyncPeerView {
  readonly peerId: string;
  readonly revision: bigint;
  readonly displayName: string;
  readonly fingerprint: string;
  readonly online: boolean;
  readonly state: "pending" | "active";
  readonly grantedAt: number;
  readonly lastSyncAt?: number;
  readonly lastRoute?: "lan";
}

export interface ContactSyncCandidateView {
  readonly nodeId: string;
  readonly displayName: string;
  readonly fingerprint: string;
  readonly seenAt: number;
  readonly granted: boolean;
  readonly keyChanged: boolean;
}

export interface ContactSyncStatus {
  readonly available: boolean;
  readonly configurationRevision: bigint;
  readonly nodeId: string;
  readonly fingerprint: string;
  readonly enabled: boolean;
  readonly phase: ContactSyncPhase;
  readonly onlinePeerCount: number;
  readonly errorCode?: ContactSyncErrorCode;
  readonly lastSyncAt?: number;
  readonly lastSyncPeerId?: string;
  readonly lastSyncPeerName?: string;
  readonly lastRoute?: "lan";
  readonly peers: readonly ContactSyncPeerView[];
  readonly candidates: readonly ContactSyncCandidateView[];
}

export type ContactSyncManagerErrorCode = "UNAVAILABLE" | "DISABLED" | "NOT_FOUND" | "OFFLINE" | "CONFLICT";

export class ContactSyncManagerError extends Error {
  constructor(readonly code: ContactSyncManagerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ContactSyncManagerError";
  }
}

interface ContactSyncTransportPort {
  start(): Promise<void>;
  stop(): void;
  send(nodeId: string, frame: NodeSyncCipherChunkFrame, delivery: NodeSyncDeliveryContext): Promise<boolean>;
  candidates(now?: number): readonly NodeSyncLanCandidate[];
  onlinePeerIds(now?: number): readonly string[];
}

interface ManagedContactSyncCodec extends ContactSyncCodec {
  reset?(): void;
  close?(): void;
}

export interface ContactSyncManagerOptions {
  readonly store: ContactStore;
  readonly vault: CredentialVault;
  readonly nodeId: string;
  readonly displayName: string;
  readonly codec?: ManagedContactSyncCodec;
  readonly logger?: NodeSyncLanLogger;
  readonly transportFactory?: (options: NodeSyncLanTransportOptions) => ContactSyncTransportPort;
  readonly onChanged?: () => void;
  readonly now?: () => number;
}

export class ContactSyncManager {
  readonly #store: ContactStore;
  readonly #vault: CredentialVault;
  readonly #nodeId: string;
  readonly #displayName: string;
  readonly #codec: ManagedContactSyncCodec;
  readonly #wireDecoder: ContactSyncWireDecoder;
  readonly #logger: NodeSyncLanLogger;
  readonly #transportFactory: (options: NodeSyncLanTransportOptions) => ContactSyncTransportPort;
  readonly #onChanged: () => void;
  readonly #now: () => number;
  readonly #peerKnownClocks = new Map<string, readonly ContactSyncClock[]>();
  readonly #peerFullSyncAt = new Map<string, number>();
  #configuration?: ContactSyncConfigurationRecord;
  #privateKey?: string;
  #transport?: ContactSyncTransportPort;
  readonly #receivedTransfers = new Map<string, number>();
  #transportStart?: { readonly promise: Promise<void>; readonly cancel: () => void };
  #abortController = new AbortController();
  #generation = 0;
  #activeSyncs = 0;
  #automaticSyncTimer?: NodeJS.Timeout;
  #automaticSyncDueAt?: number;
  #automaticSyncRunning = false;
  #errorCode?: ContactSyncErrorCode;
  #initialized = false;
  #closed = false;

  constructor(options: ContactSyncManagerOptions) {
    this.#store = options.store;
    this.#vault = options.vault;
    this.#nodeId = nodeId(options.nodeId);
    this.#displayName = displayName(options.displayName);
    this.#codec = options.codec ?? new ContactSyncWorkerCodec();
    this.#wireDecoder = new ContactSyncWireDecoder(this.#codec);
    this.#logger = options.logger ?? { debug: () => undefined, warn: () => undefined };
    this.#transportFactory = options.transportFactory ?? ((transportOptions) => new NodeSyncLanTransport(transportOptions));
    this.#onChanged = options.onChanged ?? (() => undefined);
    this.#now = options.now ?? Date.now;
  }

  async initialize(): Promise<void> {
    if (this.#closed) throw new ContactSyncManagerError("UNAVAILABLE", "Contacts sync is closed.");
    if (this.#initialized) return;
    try {
      let configuration = this.#store.contactSyncConfiguration();
      let privateKey: string;
      if (configuration === undefined) {
        const identity = generateNodeSyncIdentity();
        const sealed = this.#vault.seal(identity.privateKey, this.#privateKeyAssociation());
        configuration = this.#store.initializeContactSyncConfiguration({
          nodeId: this.#nodeId,
          publicKey: identity.publicKey,
          sealedPrivateKey: JSON.stringify(sealed)
        });
        privateKey = identity.privateKey;
      } else {
        this.#configuration = configuration;
        if (configuration.nodeId !== this.#nodeId) {
          throw new Error("Contacts sync identity belongs to another node.");
        }
        privateKey = this.#vault.open(parseSealedCredential(configuration.sealedPrivateKey), this.#privateKeyAssociation());
      }
      this.#configuration = configuration;
      if (!isValidNodeSyncPrivateKey(privateKey) || !isValidNodeSyncPublicKey(configuration.publicKey) ||
        nodeSyncPublicKeyFromPrivate(privateKey) !== configuration.publicKey) {
        throw new Error("Contacts sync identity is invalid.");
      }
      this.#privateKey = privateKey;
      this.#initialized = true;
      this.#errorCode = undefined;
    } catch (error) {
      this.#initialized = this.#configuration !== undefined;
      this.#errorCode = "identity_unavailable";
      this.#logger.warn("Contacts sync identity is unavailable.", { code: "identity_unavailable" });
      this.#emitChanged();
      throw new ContactSyncManagerError("UNAVAILABLE", "Contacts sync identity is unavailable.", { cause: error });
    }
    const configuration = this.#requireConfiguration();
    if (configuration.enabled) await this.#startAutomaticSync(configuration, 500);
    this.#emitChanged();
  }

  status(): ContactSyncStatus {
    const configuration = this.#requireConfiguration();
    const peers = this.#store.listContactSyncPeers();
    const online = new Set(this.#transport?.onlinePeerIds(this.#now()) ?? []);
    const peerViews = peers.map((peer) => this.#peerView(peer, online.has(peer.peerId)));
    const latest = [...peers].filter((peer) => peer.lastSyncAt !== undefined)
      .sort((left, right) => (right.lastSyncAt ?? 0) - (left.lastSyncAt ?? 0))[0];
    const candidates = (this.#transport?.candidates(this.#now()) ?? []).map((candidate) => {
      const peer = peers.find((value) => value.peerId === candidate.nodeId);
      return {
        nodeId: candidate.nodeId,
        displayName: candidate.displayName,
        fingerprint: candidate.fingerprint,
        seenAt: candidate.seenAt,
        granted: peer?.fingerprint === candidate.fingerprint,
        keyChanged: peer !== undefined && peer.fingerprint !== candidate.fingerprint
      };
    });
    return {
      available: this.#initialized && this.#privateKey !== undefined,
      configurationRevision: configuration.revision,
      nodeId: configuration.nodeId,
      fingerprint: contactSyncPublicKeyFingerprint(configuration.publicKey),
      enabled: configuration.enabled,
      phase: this.#phase(configuration, online.size, latest !== undefined),
      onlinePeerCount: peerViews.filter((peer) => peer.online).length,
      ...(this.#errorCode === undefined ? {} : { errorCode: this.#errorCode }),
      ...(latest?.lastSyncAt === undefined ? {} : {
        lastSyncAt: latest.lastSyncAt,
        lastSyncPeerId: latest.peerId,
        lastSyncPeerName: latest.displayName,
        ...(latest.lastRoute === undefined ? {} : { lastRoute: latest.lastRoute })
      }),
      peers: peerViews,
      candidates
    };
  }

  async setEnabled(expectedRevision: bigint, enabled: boolean): Promise<ContactSyncStatus> {
    this.#assertReady();
    const configuration = this.#store.setContactSyncEnabled(expectedRevision, enabled);
    this.#configuration = configuration;
    if (!enabled) {
      this.#revokeRuntimeAuthority();
      this.#stopTransport();
      this.#errorCode = undefined;
    } else {
      await this.#startAutomaticSync(configuration, 250);
    }
    this.#emitChanged();
    return this.status();
  }

  async grantCandidate(candidateNodeIdValue: string, expectedFingerprintValue: string): Promise<ContactSyncStatus> {
    this.#assertReady();
    const candidateNodeId = nodeId(candidateNodeIdValue);
    const expectedFingerprint = fingerprint(expectedFingerprintValue);
    const candidate = this.#transport?.candidates(this.#now()).find((value) => value.nodeId === candidateNodeId);
    if (candidate === undefined) throw new ContactSyncManagerError("NOT_FOUND", "The Contacts sync candidate is no longer available.");
    if (candidate.fingerprint !== expectedFingerprint) {
      throw new ContactSyncManagerError("CONFLICT", "The Contacts sync candidate identity changed before it was granted.");
    }
    this.#store.grantContactSyncPeer({
      peerId: candidate.nodeId,
      displayName: candidate.displayName,
      publicKey: candidate.publicKey,
      fingerprint: candidate.fingerprint
    });
    this.#errorCode = undefined;
    this.#scheduleAutomaticSync(100);
    this.#emitChanged();
    return this.status();
  }

  revokePeer(peerIdValue: string, expectedRevision: bigint): ContactSyncStatus {
    this.#assertReady();
    const peerId = nodeId(peerIdValue);
    this.#store.revokeContactSyncPeer(peerId, expectedRevision);
    this.#revokeRuntimeAuthority();
    if (this.#configuration?.enabled === true) this.#scheduleAutomaticSync(500);
    this.#errorCode = undefined;
    this.#emitChanged();
    return this.status();
  }

  syncNow(peerIdValue?: string): Promise<ContactSyncStatus> {
    return this.#sync(peerIdValue, true);
  }

  async #sync(peerIdValue: string | undefined, calibrate: boolean): Promise<ContactSyncStatus> {
    this.#assertReady();
    const configuration = this.#requireConfiguration();
    if (!configuration.enabled) throw new ContactSyncManagerError("DISABLED", "Contacts sync is disabled.");
    const generation = this.#generation;
    if (this.#transport === undefined || this.#transportStart !== undefined) {
      try {
        await this.#startTransport();
      } catch (error) {
        if (generation !== this.#generation) throw error;
        this.#setError(error);
        this.#emitChanged();
        throw new ContactSyncManagerError("UNAVAILABLE", "Contacts sync transport is unavailable.", { cause: error });
      }
      this.#assertGeneration(generation);
      this.#errorCode = undefined;
      this.#scheduleAutomaticSync(250);
    }
    const online = new Set(this.#transport?.onlinePeerIds(this.#now()) ?? []);
    for (const peerId of this.#peerFullSyncAt.keys()) {
      if (!online.has(peerId)) this.#peerFullSyncAt.delete(peerId);
    }
    const peerIds = peerIdValue === undefined
      ? this.#store.listContactSyncPeers().map((peer) => peer.peerId).filter((peerId) => online.has(peerId))
      : [nodeId(peerIdValue)];
    if (peerIds.length === 0 && peerIdValue === undefined) {
      this.#errorCode = undefined;
      this.#emitChanged();
      return this.status();
    }
    if (peerIds.some((peerId) => !online.has(peerId))) {
      throw new ContactSyncManagerError("OFFLINE", "No granted Contacts sync peer is currently reachable.");
    }
    this.#activeSyncs += 1;
    this.#emitChanged();
    try {
      for (const peerId of peerIds) {
        const lastFullSyncAt = this.#peerFullSyncAt.get(peerId);
        const sendFullState = calibrate || lastFullSyncAt === undefined || this.#now() - lastFullSyncAt >= FULL_SYNC_INTERVAL_MILLISECONDS;
        await this.#sendState(peerId, true, generation, sendFullState);
      }
      this.#errorCode = undefined;
    } catch (error) {
      if (generation === this.#generation) this.#setError(error);
      throw error instanceof ContactSyncManagerError ? error
        : new ContactSyncManagerError("UNAVAILABLE", "Contacts sync failed.", { cause: error });
    } finally {
      this.#finishSync(generation);
    }
    return this.status();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#revokeRuntimeAuthority();
    this.#stopTransport();
    this.#codec.close?.();
    this.#receivedTransfers.clear();
    this.#privateKey = undefined;
  }

  async #startAutomaticSync(configuration: ContactSyncConfigurationRecord, delayMilliseconds: number): Promise<void> {
    const current = () => !this.#closed && this.#configuration?.revision === configuration.revision;
    try {
      await this.#startTransport();
      if (!current()) return;
      this.#errorCode = undefined;
      this.#scheduleAutomaticSync(delayMilliseconds);
    } catch (error) {
      if (!current()) return;
      this.#setError(error);
      this.#scheduleAutomaticSync(AUTOMATIC_SYNC_INTERVAL_MILLISECONDS);
    }
  }

  async #startTransport(): Promise<void> {
    if (this.#transportStart !== undefined) return this.#transportStart.promise;
    if (this.#transport !== undefined) return;
    this.#store.readContactSyncState(this.#requireConfiguration().nodeId);
    const presenceChanged = (): void => {
      if (this.#transport !== transport || this.#transportStart !== undefined) return;
      this.#emitChanged();
      this.#scheduleAutomaticSync(250);
    };
    const transport = this.#transportFactory({
      purpose: "contacts",
      getSelf: () => {
        const configuration = this.#configuration;
        const privateKey = this.#privateKey;
        return this.#transport === transport && configuration?.enabled === true && privateKey !== undefined ? {
          nodeId: configuration.nodeId,
          displayName: this.#displayName,
          publicKey: configuration.publicKey,
          privateKey
        } : undefined;
      },
      isPeerAllowed: (peerId, publicKey) => {
        const configuration = this.#configuration;
        const peer = this.#store.contactSyncPeer(peerId);
        return this.#transport === transport && configuration?.enabled === true && peer?.publicKey === publicKey;
      },
      onCandidate: presenceChanged,
      onPresenceChanged: presenceChanged,
      onStopped: () => {
        if (this.#transport !== transport) return;
        this.#revokeRuntimeAuthority();
        this.#stopTransport();
        this.#setError(new ContactSyncManagerError("UNAVAILABLE", "Contacts sync transport stopped."));
        this.#emitChanged();
        this.#scheduleAutomaticSync(1_000);
      },
      onFrame: (sourceNodeId, frame, delivery) => this.#receiveFrame(sourceNodeId, frame, delivery),
      logger: this.#logger
    });
    this.#transport = transport;
    let cancel!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new ContactSyncManagerError("CONFLICT", "Contacts sync transport was retired."));
    });
    const started = Promise.resolve().then(() => {
      if (this.#transportStart?.promise === promise) return transport.start();
    });
    const promise: Promise<void> = Promise.race([started, cancelled]).catch((error: unknown) => {
      if (this.#transportStart?.promise === promise) this.#stopTransport();
      throw error;
    }).finally(() => {
      if (this.#transportStart?.promise === promise) this.#transportStart = undefined;
    });
    this.#transportStart = { promise, cancel };
    return promise;
  }

  #stopTransport(): void {
    const transport = this.#transport;
    const starting = this.#transportStart;
    this.#transport = undefined;
    this.#transportStart = undefined;
    starting?.cancel();
    transport?.stop();
  }

  async #sendState(peerId: string, requestReply: boolean, generation: number, calibrate = false): Promise<void> {
    this.#assertGeneration(generation);
    const peer = this.#store.contactSyncPeer(peerId);
    if (peer === undefined) throw new ContactSyncManagerError("NOT_FOUND", "The Contacts sync peer is no longer granted.");
    const configuration = this.#requireConfiguration();
    const privateKey = this.#privateKey;
    const transport = this.#transport;
    if (!configuration.enabled || privateKey === undefined || transport === undefined) {
      throw new ContactSyncManagerError("DISABLED", "Contacts sync is not active.");
    }
    const delivery: NodeSyncDeliveryContext = {
      signal: this.#abortController.signal,
      isCurrent: () => generation === this.#generation && this.#store.contactSyncConfiguration()?.revision === configuration.revision
    };
    const local = this.#store.readContactSyncState(configuration.nodeId);
    if (local.materialized) this.#emitChanged();
    // An explicit sync repairs a restored peer even if we still remember its previous clocks.
    const state = calibrate ? local.state : createContactSyncDelta(local.state, this.#peerKnownClocks.get(peerId) ?? []);
    const frames = await this.#codec.encode({
      message: { version: 1, type: "state", state, ...(requestReply ? { requestReply: true } : {}) },
      ownPrivateKey: privateKey,
      ownPublicKey: configuration.publicKey,
      peerPublicKey: peer.publicKey,
      sourceNodeId: configuration.nodeId,
      destinationNodeId: peer.peerId
    }, delivery.signal);
    this.#assertGeneration(generation);
    for (const frame of frames) {
      if (!await transport.send(peer.peerId, frame, delivery)) {
        throw new ContactSyncManagerError("OFFLINE", "The Contacts sync peer could not be reached over the authenticated LAN route.");
      }
      this.#assertGeneration(generation);
    }
    this.#peerKnownClocks.set(peer.peerId, local.state.clocks.map((clock) => ({ ...clock })));
    const syncedAt = this.#now();
    if (calibrate) this.#peerFullSyncAt.set(peer.peerId, syncedAt);
    this.#store.recordContactSyncSuccess(peer.peerId, "lan", syncedAt);
    this.#emitChanged();
  }

  async #receiveFrame(sourceNodeId: string, frame: NodeSyncCipherChunkFrame, delivery: NodeSyncDeliveryContext): Promise<void> {
    const generation = this.#generation;
    const configuration = this.#requireConfiguration();
    const privateKey = this.#privateKey;
    const peer = this.#store.contactSyncPeer(sourceNodeId);
    if (!delivery.isCurrent() || !configuration.enabled || privateKey === undefined || peer === undefined || peer.publicKey !== frame.senderPublicKey) {
      throw new ContactSyncManagerError("NOT_FOUND", "The Contacts sync sender is not granted.");
    }
    const receiptKey = `${sourceNodeId}\0${peer.publicKey}\0${frame.transferId}`;
    const alreadyReceived = () => (this.#receivedTransfers.get(receiptKey) ?? 0) > this.#now();
    if (alreadyReceived()) return;
    this.#activeSyncs += 1;
    this.#emitChanged();
    try {
      const message = await this.#wireDecoder.accept({
        sourceNodeId,
        destinationNodeId: configuration.nodeId,
        frame,
        ownPrivateKey: privateKey,
        expectedPeerPublicKey: peer.publicKey,
        now: this.#now()
      });
      this.#assertGeneration(generation);
      if (!delivery.isCurrent()) throw new ContactSyncManagerError("UNAVAILABLE", "Contacts sync delivery authority was retired.");
      if (message === null || alreadyReceived()) return;
      const merged = this.#store.mergeContactSyncState(configuration.nodeId, message.state);
      const receivedAt = this.#now();
      this.#receivedTransfers.delete(receiptKey);
      this.#receivedTransfers.set(receiptKey, receivedAt + RECEIVED_TRANSFER_TTL_MILLISECONDS);
      if (this.#receivedTransfers.size > MAXIMUM_RECEIVED_TRANSFERS) {
        const oldest = this.#receivedTransfers.keys().next().value;
        if (oldest !== undefined) this.#receivedTransfers.delete(oldest);
      }
      this.#peerKnownClocks.set(peer.peerId, message.state.clocks.map((clock) => ({ ...clock })));
      this.#store.recordContactSyncSuccess(peer.peerId, "lan", receivedAt);
      this.#errorCode = undefined;
      if (merged.materialized) this.#emitChanged();
      if (message.requestReply === true) {
        // The authenticated incoming receipt covers its own merge. A reply uses a separate delivery.
        this.#activeSyncs += 1;
        void this.#sendState(peer.peerId, false, generation).catch((error: unknown) => {
          if (generation === this.#generation) this.#setError(error);
        }).finally(() => this.#finishSync(generation));
      }
    } catch (error) {
      if (generation === this.#generation) this.#setError(error);
      throw error;
    } finally {
      this.#finishSync(generation);
    }
  }

  #finishSync(generation: number): void {
    if (generation !== this.#generation) return;
    this.#activeSyncs = Math.max(0, this.#activeSyncs - 1);
    this.#emitChanged();
  }

  #peerView(peer: ContactSyncPeerRecord, online: boolean): ContactSyncPeerView {
    return {
      peerId: peer.peerId,
      revision: peer.revision,
      displayName: peer.displayName,
      fingerprint: peer.fingerprint,
      online,
      state: peer.lastSyncAt === undefined ? "pending" : "active",
      grantedAt: peer.grantedAt,
      ...(peer.lastSyncAt === undefined ? {} : { lastSyncAt: peer.lastSyncAt }),
      ...(peer.lastRoute === undefined ? {} : { lastRoute: peer.lastRoute })
    };
  }

  #phase(configuration: ContactSyncConfigurationRecord, onlineCount: number, hasSynced: boolean): ContactSyncPhase {
    if (!configuration.enabled) return "off";
    if (this.#activeSyncs > 0) return "syncing";
    if (this.#errorCode !== undefined) return "error";
    if (onlineCount === 0 || !hasSynced) return "waiting";
    return "up_to_date";
  }

  #assertReady(): void {
    if (this.#closed || !this.#initialized || this.#privateKey === undefined) {
      throw new ContactSyncManagerError("UNAVAILABLE", "Contacts sync is unavailable.");
    }
  }

  #requireConfiguration(): ContactSyncConfigurationRecord {
    if (this.#configuration === undefined) throw new ContactSyncManagerError("UNAVAILABLE", "Contacts sync is not initialized.");
    return this.#configuration;
  }

  #assertGeneration(expected: number): void {
    const configuration = this.#configuration;
    if (expected !== this.#generation || this.#abortController.signal.aborted || configuration?.enabled !== true ||
      this.#store.contactSyncConfiguration()?.revision !== configuration.revision) {
      throw new ContactSyncManagerError("CONFLICT", "Contacts sync authority changed while the operation was running.");
    }
  }

  #revokeRuntimeAuthority(): void {
    this.#generation += 1;
    this.#abortController.abort(new ContactSyncManagerError("CONFLICT", "Contacts sync authority was revoked."));
    this.#abortController = new AbortController();
    this.#wireDecoder.reset();
    this.#codec.reset?.();
    this.#peerKnownClocks.clear();
    this.#peerFullSyncAt.clear();
    this.#activeSyncs = 0;
    if (this.#automaticSyncTimer !== undefined) clearTimeout(this.#automaticSyncTimer);
    this.#automaticSyncTimer = undefined;
    this.#automaticSyncDueAt = undefined;
    this.#automaticSyncRunning = false;
  }

  #scheduleAutomaticSync(delayMilliseconds: number): void {
    if (this.#closed || this.#configuration?.enabled !== true || this.#privateKey === undefined || this.#automaticSyncRunning) return;
    const dueAt = this.#now() + delayMilliseconds;
    // Presence is refreshed for every beacon. It must not debounce an already
    // scheduled grant or sync forever when heartbeats arrive more frequently.
    if (this.#automaticSyncTimer !== undefined && this.#automaticSyncDueAt !== undefined && this.#automaticSyncDueAt <= dueAt) return;
    if (this.#automaticSyncTimer !== undefined) clearTimeout(this.#automaticSyncTimer);
    this.#automaticSyncDueAt = dueAt;
    this.#automaticSyncTimer = setTimeout(() => {
      this.#automaticSyncTimer = undefined;
      this.#automaticSyncDueAt = undefined;
      if (this.#closed || this.#configuration?.enabled !== true || this.#automaticSyncRunning) return;
      const generation = this.#generation;
      this.#automaticSyncRunning = true;
      void this.#sync(undefined, false).catch(() => undefined).finally(() => {
        if (generation !== this.#generation) return;
        this.#automaticSyncRunning = false;
        this.#scheduleAutomaticSync(AUTOMATIC_SYNC_INTERVAL_MILLISECONDS);
      });
    }, delayMilliseconds);
    this.#automaticSyncTimer.unref?.();
  }

  #setError(error: unknown): void {
    const message = error instanceof Error ? error.message : "";
    this.#errorCode = /identity|key changed|key mismatch/iu.test(message) ? "peer_identity_changed" : "sync_failed";
    this.#logger.warn("Contacts sync operation failed.", { code: this.#errorCode });
  }

  #privateKeyAssociation(): string {
    return `${PRIVATE_KEY_ASSOCIATION_PREFIX}${this.#nodeId}`;
  }

  #emitChanged(): void {
    try { this.#onChanged(); } catch {}
  }
}

function parseSealedCredential(value: string): EncryptedCredential {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error("Sealed Contacts sync private key is invalid."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Sealed Contacts sync private key is invalid.");
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length !== 4 || record["algorithm"] !== "aes-256-gcm" ||
    !isExactBase64(record["nonce"], 12) || !isBoundedBase64(record["ciphertext"], 1, 512) || !isExactBase64(record["tag"], 16)) {
    throw new Error("Sealed Contacts sync private key is invalid.");
  }
  return parsed as EncryptedCredential;
}

function isExactBase64(value: unknown, bytes: number): value is string {
  return isBoundedBase64(value, bytes, bytes);
}

function isBoundedBase64(value: unknown, minimumBytes: number, maximumBytes: number): value is string {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.byteLength >= minimumBytes && decoded.byteLength <= maximumBytes && decoded.toString("base64") === value;
}

function nodeId(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value)) {
    throw new ContactSyncManagerError("CONFLICT", "Contacts sync node identity is invalid.");
  }
  return value;
}

function displayName(value: string): string {
  if (typeof value !== "string" || value !== value.trim() || value.length < 1 || value.length > 100 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ContactSyncManagerError("CONFLICT", "Contacts sync display name is invalid.");
  }
  return value;
}

function fingerprint(value: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new ContactSyncManagerError("CONFLICT", "Contacts sync fingerprint is invalid.");
  }
  return value;
}
