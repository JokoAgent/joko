import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { validateHeaderValue } from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { subscriptionFingerprint, subscriptionPrincipal } from "@joko/core";
import { CODEX_APP_SERVER_VERSION } from "@joko/adapter-codex/cli-version";
import { codexModelEfforts } from "./codex-model-effort.js";

import {
  copilotClientHeaders,
  copilotModelsUrl,
  provisionManagedCatalog,
  isManagedChatModel,
  isManagedSpeechModel,
  supportedPiThinkingLevels,
  type PiManagedModel,
  type PiManagedProvider,
  type PiManagedSettings
} from "@joko/adapter-pi";
import { isGeminiChatEndpoint, isProviderLoopbackHost, preferredPublicProviderInterface, publicProviderCatalogId,
  publicProviderInterfaces, resolveProviderCatalogEndpoint, type PublicProviderInterface, TOKENHUB_MEDIA_CAPABILITY,
  TOKENHUB_MEDIA_ORIGIN, tokenHubMediaDirectory, type TokenHubMediaModel, type TokenHubMediaPurpose } from "@joko/contracts";
import { isSameOriginModelEndpoint, type BackendDescriptor, type ProviderRuntimeProtocol } from "@joko/core";
import { operationBodyHash, SESSION_MODEL_INTERFACES_SETTING_KEY, type OperationalStore } from "@joko/store";

import { CredentialVault, type EncryptedCredential } from "./credential-vault.js";
import { configuredPublicProviderFamily } from "./public-provider-family.js";
import { isOwnedGgufProvider } from "./managed-gguf-provider.js";
import { isOwnedProvider as isOwnedOllamaProvider } from "./local-model-runtime-coordinator.js";
import { setupCredentialHttpsEndpoint } from "./setup-credential-exchange.js";
import type { LocalModelCatalogSettings } from "./local-model-catalog-settings.js";
import { accountBalanceIntegration, PROVIDER_ACCOUNT_BALANCE_CAPABILITY, type AccountBalanceIdentity } from "./provider-account-balance.js";
import {
  ProviderModelDiscoveryError,
  safeDiscoveryBaseUrl,
  shouldAppendCodexClientVersion,
  type DiscoveredProviderModel,
  type ProviderModelDiscoverySpec
} from "./provider-model-discovery.js";
import {
  testProviderEndpointConnection,
  type ProviderConnectionTestResult
} from "./provider-connection-test.js";
import { clearProviderCredentialHold, currentProviderCredentialHold, providerCredentialHoldSettingKey, saveProviderCredentialHold, type ProviderCredentialHoldKind } from "./provider-rate-limit.js";
import { isOfficialOpenAiKeyModel, type LocalOpenAiAccountIdentity } from "./local-openai-pool.js";
import { materializeDiscoveredModel, publicDiscoveryDefaults, refreshDiscoveredModel, saveDiscoveredModelConfiguration, withPresetCapacity } from "./provider-model-metadata.js";
import { flashSelection, isFlashChoice } from "./provider-selection-alias.js";
import { videoGenerationBaseUrl } from "./video-generation-protocol.js";
import { GLM_API_BASE, GLM_REALTIME_MODEL, glmVoiceBase, realtimeModelAllowed } from "./voice-conversation/realtime-protocol.js";
import { discoverVoiceCatalog } from "./voice-conversation/glm-discovery.js";
import type { RealtimeDial } from "./voice-conversation/realtime-session.js";
import {
  PROVIDER_ACCOUNT_USAGE_CAPABILITY,
  type ProviderAccountUsageCredential,
  type ProviderAccountUsageCredentialIdentity
} from "./provider-account-usage.js";

export type CredentialKind = "api_key" | "oauth" | "subscription" | "local_keyless" | "header_secret" | "ssh_private_key";

export interface CredentialDescriptor {
  readonly credentialReferenceId: string;
  /** Service-only opaque ciphertext generation; changes on every durable replacement. */
  readonly generation: string;
  readonly displayName: string;
  readonly kind: CredentialKind;
  readonly providerId?: string;
  readonly configured: boolean;
  readonly expiresAt?: number;
  readonly lastRefreshedAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly error?: string;
}

interface StoredCredential extends Omit<CredentialDescriptor, "configured" | "generation" | "error"> {
  readonly sealed: EncryptedCredential;
  readonly setupTransferDigest?: string;
  readonly setupTransferPending?: true;
}

interface CredentialFile {
  readonly format: 1;
  readonly records: readonly StoredCredential[];
}

interface UploadTicket {
  readonly id: string;
  readonly expiresAt: number;
  readonly maximumBytes: number;
  readonly kind?: CredentialKind;
  readonly providerId?: string;
  readonly connectionId?: string;
  readonly credentialReferenceId?: string;
  /** Memory-only service surface fence. Tickets with this field can never be committed as user credentials. */
  readonly servicePurpose?: string;
  providerLoginInput?: {
    readonly flowId: string;
    readonly promptId: string;
  };
  sshKeyPassphrase?: {
    readonly purpose: "generate" | "agent_add";
    readonly keyId: string;
    readonly expectedFingerprint: string;
  };
  sealed?: EncryptedCredential;
  consumed: boolean;
}

interface ManagedCredentialReservation {
  readonly kind: CredentialKind;
  readonly providerId?: string;
  readonly nativePi?: true;
}

const NATIVE_PI_CREDENTIAL_PREFIX = "cred_pi_oauth_";

export interface CredentialManagerOptions {
  readonly vault: CredentialVault;
  readonly storagePath: string;
  readonly ticketTtlMs?: number;
  readonly maximumSecretBytes?: number;
  readonly now?: () => number;
}

/**
 * Owns the only durable secret-bearing file in Orchestrator. Upload tickets are
 * memory-only, short lived and single use; durable records contain AES-GCM
 * ciphertext bound to their opaque reference.
 */
export class CredentialManager {
  readonly #vault: CredentialVault;
  readonly #storagePath: string;
  readonly #ticketTtlMs: number;
  readonly #maximumSecretBytes: number;
  readonly #now: () => number;
  readonly #tickets = new Map<string, UploadTicket>();
  readonly #records = new Map<string, StoredCredential>();
  readonly #managedReferences = new Map<string, ManagedCredentialReservation>();
  #initialized = false;
  #writeTail: Promise<void> = Promise.resolve();

  constructor(options: CredentialManagerOptions) {
    if (!isAbsolute(options.storagePath) || resolve(options.storagePath) !== options.storagePath) {
      throw new Error("Credential storage path must be a normalized absolute path.");
    }
    this.#vault = options.vault;
    this.#storagePath = options.storagePath;
    this.#ticketTtlMs = options.ticketTtlMs ?? 5 * 60_000;
    this.#maximumSecretBytes = options.maximumSecretBytes ?? 64 * 1024;
    this.#now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.#ticketTtlMs) || this.#ticketTtlMs < 1_000) {
      throw new RangeError("Credential ticket lifetime must be at least one second.");
    }
    if (!Number.isSafeInteger(this.#maximumSecretBytes) || this.#maximumSecretBytes < 1) {
      throw new RangeError("Credential maximum size must be a positive integer.");
    }
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    const parent = dirname(this.#storagePath);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Credential storage directory must be a regular directory.");
    }
    const canonicalParent = await realpath(parent);
    if (!samePath(canonicalParent, parent)) {
      throw new Error("Credential storage directory contains a path alias or junction.");
    }
    let parsed: CredentialFile | undefined;
    try {
      parsed = JSON.parse(await readFile(this.#storagePath, "utf8")) as CredentialFile;
    } catch (error) {
      if (!isMissing(error)) throw new Error("Credential record file is unreadable.", { cause: error });
    }
    if (parsed !== undefined) {
      if (parsed.format !== 1 || !Array.isArray(parsed.records)) throw new Error("Credential record file has an unsupported format.");
      for (const candidate of parsed.records) {
        const record = validateStoredCredential(candidate);
        if (this.#records.has(record.credentialReferenceId)) throw new Error("Credential record file contains duplicate references.");
        // Verify authentication tags at startup without retaining plaintext.
        void this.#vault.open(record.sealed, record.credentialReferenceId);
        this.#records.set(record.credentialReferenceId, record);
      }
    }
    this.#initialized = true;
  }

  createUploadTicket(input: number | {
    readonly maximumBytes?: number;
    readonly kind?: CredentialKind;
    readonly providerId?: string;
    readonly connectionId?: string;
    readonly credentialReferenceId?: string;
    readonly servicePurpose?: string;
  } = {}): {
    readonly credentialUploadTicketId: string;
    readonly expiresAt: number;
    readonly maximumBytes: number;
  } {
    this.#assertInitialized();
    this.#purgeTickets();
    const options = typeof input === "number" ? { maximumBytes: input } : input;
    const maximumBytes = options.maximumBytes ?? this.#maximumSecretBytes;
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > this.#maximumSecretBytes) {
      throw new RangeError("Credential upload size is outside the configured limit.");
    }
    if (options.kind !== undefined) validateCredentialKind(options.kind);
    const id = randomBytes(24).toString("base64url");
    const expiresAt = this.#now() + this.#ticketTtlMs;
    this.#tickets.set(id, {
      id,
      expiresAt,
      maximumBytes,
      ...(options.kind === undefined ? {} : { kind: options.kind }),
      ...(options.providerId === undefined ? {} : { providerId: nonBlank(options.providerId, "Provider ID") }),
      ...(options.connectionId === undefined ? {} : { connectionId: nonBlank(options.connectionId, "Connection ID") }),
      ...(options.credentialReferenceId === undefined ? {} : { credentialReferenceId: normalizeReference(options.credentialReferenceId) }),
      ...(options.servicePurpose === undefined ? {} : { servicePurpose: nonBlank(options.servicePurpose, "Service purpose") }),
      consumed: false
    });
    return { credentialUploadTicketId: id, expiresAt, maximumBytes };
  }

  /**
   * Creates a short-lived, memory-only ticket for an OAuth prompt answer.
   * Its sealed value can only be consumed by the exact flow/prompt/connection
   * tuple and can never be committed as a durable CredentialDescriptor.
   */
  createProviderLoginInputTicket(input: {
    readonly flowId: string;
    readonly promptId: string;
    readonly connectionId: string;
    readonly maximumBytes?: number;
  }): {
    readonly credentialUploadTicketId: string;
    readonly expiresAt: number;
    readonly maximumBytes: number;
  } {
    const ticket = this.createUploadTicket({
      maximumBytes: input.maximumBytes ?? Math.min(16 * 1024, this.#maximumSecretBytes),
      connectionId: nonBlank(input.connectionId, "Connection ID")
    });
    const stored = this.#tickets.get(ticket.credentialUploadTicketId);
    if (stored === undefined) throw new Error("Credential upload ticket was not created.");
    stored.providerLoginInput = {
      flowId: nonBlank(input.flowId, "Provider login flow ID"),
      promptId: nonBlank(input.promptId, "Provider login prompt ID")
    };
    return ticket;
  }

  /** Called only by the credential upload endpoint; no secret is returned. */
  upload(credentialUploadTicketId: string, value: string, connectionId?: string): void {
    this.#assertInitialized();
    const ticket = this.#requireTicket(credentialUploadTicketId);
    if (ticket.connectionId !== undefined && ticket.connectionId !== connectionId) {
      throw new Error("Credential upload ticket belongs to a different connection.");
    }
    if (ticket.sealed !== undefined) throw new Error("Credential upload ticket has already received a value.");
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes === 0 || bytes > ticket.maximumBytes || value.includes("\0")) {
      throw new Error("Credential value is empty or exceeds the upload policy.");
    }
    ticket.sealed = this.#vault.seal(value, ticketReference(ticket.id));
  }

  createSshKeyPassphraseTicket(input: {
    readonly connectionId: string;
    readonly purpose: "generate" | "agent_add";
    readonly keyId: string;
    readonly expectedFingerprint: string;
  }): { readonly credentialUploadTicketId: string; readonly expiresAt: number; readonly maximumBytes: number } {
    const ticket = this.createUploadTicket({ connectionId: input.connectionId, maximumBytes: Math.min(4096, this.#maximumSecretBytes) });
    this.#tickets.get(ticket.credentialUploadTicketId)!.sshKeyPassphrase = {
      purpose: input.purpose, keyId: input.keyId, expectedFingerprint: input.expectedFingerprint
    };
    return ticket;
  }

  consumeSshKeyPassphrase(input: {
    readonly credentialUploadTicketId: string;
    readonly connectionId: string;
    readonly purpose: "generate" | "agent_add";
    readonly keyId: string;
    readonly expectedFingerprint: string;
  }): string {
    this.#assertInitialized();
    const ticket = this.#requireTicket(input.credentialUploadTicketId);
    const binding = ticket.sshKeyPassphrase;
    if (binding === undefined || ticket.connectionId !== input.connectionId || binding.purpose !== input.purpose
      || binding.keyId !== input.keyId || binding.expectedFingerprint !== input.expectedFingerprint || ticket.sealed === undefined) {
      throw new Error("SSH passphrase ticket does not match the current action.");
    }
    const value = this.#vault.open(ticket.sealed, ticketReference(ticket.id));
    ticket.consumed = true;
    this.#tickets.delete(ticket.id);
    return value;
  }

  /** Strict UTF-8 variant for an application/octet-stream credential route. */
  uploadBytes(credentialUploadTicketId: string, value: Uint8Array, connectionId?: string): void {
    let decoded: string;
    try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(value); }
    catch { throw new Error("Credential upload must be valid UTF-8."); }
    this.upload(credentialUploadTicketId, decoded, connectionId);
  }

  /** A service-purpose input is ephemeral and cannot become a user credential. */
  consumeServiceInput(input: { readonly credentialUploadTicketId: string; readonly connectionId: string; readonly servicePurpose: string; readonly kind: CredentialKind }): string {
    this.#assertInitialized();
    const ticket = this.#requireTicket(input.credentialUploadTicketId);
    if (ticket.providerLoginInput !== undefined || ticket.sshKeyPassphrase !== undefined || ticket.credentialReferenceId !== undefined
      || ticket.servicePurpose !== input.servicePurpose || ticket.connectionId !== input.connectionId || ticket.kind !== input.kind || !ticket.sealed) throw new Error("Service input does not match its original owner.");
    const value = this.#vault.open(ticket.sealed, ticketReference(ticket.id));
    ticket.consumed = true; this.#tickets.delete(ticket.id); return value;
  }

  retireServiceInput(input: { readonly credentialUploadTicketId: string; readonly connectionId: string; readonly servicePurpose: string }): boolean {
    this.#assertInitialized();
    const ticket = this.#tickets.get(input.credentialUploadTicketId);
    if (!ticket) return false;
    if (ticket.providerLoginInput !== undefined || ticket.sshKeyPassphrase !== undefined || ticket.credentialReferenceId !== undefined
      || ticket.servicePurpose !== input.servicePurpose || ticket.connectionId !== input.connectionId) throw new Error("Service input does not match its original owner.");
    return this.#tickets.delete(ticket.id);
  }

  /** Consumes an ephemeral OAuth prompt value without creating a durable record. */
  consumeProviderLoginInput(input: {
    readonly credentialUploadTicketId: string;
    readonly flowId: string;
    readonly promptId: string;
    readonly connectionId: string;
  }): string {
    this.#assertInitialized();
    const ticket = this.#requireTicket(input.credentialUploadTicketId);
    const binding = ticket.providerLoginInput;
    if (
      binding === undefined ||
      binding.flowId !== input.flowId ||
      binding.promptId !== input.promptId ||
      ticket.connectionId !== input.connectionId
    ) {
      throw new Error("Provider login input ticket does not match the active prompt.");
    }
    if (ticket.sealed === undefined) throw new Error("Provider login input ticket has no uploaded value.");
    const value = this.#vault.open(ticket.sealed, ticketReference(ticket.id));
    ticket.consumed = true;
    this.#tickets.delete(ticket.id);
    return value;
  }

  async commitUpload(input: {
    readonly credentialUploadTicketId: string;
    readonly credentialReferenceId?: string;
    readonly displayName: string;
    readonly kind: CredentialKind;
    readonly providerId?: string;
    readonly expiresAt?: number;
    readonly connectionId?: string;
  }): Promise<CredentialDescriptor> {
    this.#assertInitialized();
    const ticket = this.#requireTicket(input.credentialUploadTicketId);
    if (ticket.providerLoginInput !== undefined || ticket.sshKeyPassphrase !== undefined || ticket.servicePurpose !== undefined) {
      throw new Error("Ephemeral input tickets cannot be committed as credentials.");
    }
    if (ticket.credentialReferenceId !== undefined) {
      throw new Error("Managed credential surface tickets cannot be committed as user credentials.");
    }
    if (ticket.sealed === undefined) throw new Error("Credential upload ticket has no uploaded value.");
    if (ticket.kind !== undefined && ticket.kind !== input.kind) throw new Error("Credential upload ticket is bound to a different credential kind.");
    if (ticket.providerId !== undefined && ticket.providerId !== input.providerId) throw new Error("Credential upload ticket is bound to a different provider.");
    if (ticket.connectionId !== undefined && ticket.connectionId !== input.connectionId) throw new Error("Credential upload ticket is bound to a different connection.");
    const reference = normalizeReference(input.credentialReferenceId ?? `cred_${randomUUID()}`);
    this.#assertUserManagedReference(reference);
    const displayName = nonBlank(input.displayName, "Credential display name");
    validateCredentialKind(input.kind);
    const now = this.#now();
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) {
      throw new Error("Credential expiry must be in the future.");
    }
    const secret = this.#vault.open(ticket.sealed, ticketReference(ticket.id));
    this.#claimUploadTicket(ticket);
    try {
      const sealed = this.#vault.seal(secret, reference);
      const record = await this.#mutate(async () => {
        const previous = this.#records.get(reference);
        const next: StoredCredential = {
          credentialReferenceId: reference,
          displayName,
          kind: input.kind,
          ...(input.providerId === undefined ? {} : { providerId: nonBlank(input.providerId, "Provider ID") }),
          ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
          lastRefreshedAt: now,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          sealed
        };
        this.#records.set(reference, next);
        try {
          await this.#persist();
        } catch (error) {
          if (previous === undefined) this.#records.delete(reference);
          else this.#records.set(reference, previous);
          throw error;
        }
        return next;
      });
      return descriptor(record, now);
    } catch (error) {
      this.#restoreUploadTicket(ticket);
      throw error;
    }
  }

  async replaceSecret(
    credentialReferenceId: string,
    secret: string,
    input: { readonly expiresAt?: number; readonly refreshedAt?: number } = {}
  ): Promise<CredentialDescriptor> {
    this.#assertInitialized();
    const reference = normalizeReference(credentialReferenceId);
    this.#assertUserManagedReference(reference);
    if (Buffer.byteLength(secret, "utf8") === 0 || Buffer.byteLength(secret, "utf8") > this.#maximumSecretBytes) {
      throw new Error("Replacement credential value is outside the configured limit.");
    }
    const now = input.refreshedAt ?? this.#now();
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) {
      throw new Error("Replacement credential expiry must be in the future.");
    }
    const sealed = this.#vault.seal(secret, reference);
    const updated = await this.#mutate(async () => {
      const current = this.#requireRecord(reference);
      const { expiresAt: _previousExpiry, setupTransferDigest: _previousImport, ...withoutExpiry } = current;
      const next: StoredCredential = {
        ...withoutExpiry,
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
        lastRefreshedAt: now,
        updatedAt: now,
        sealed
      };
      this.#records.set(reference, next);
      try {
        await this.#persist();
      } catch (error) {
        this.#records.set(reference, current);
        throw error;
      }
      return next;
    });
    return descriptor(updated, this.#now());
  }

  /** Claims a connection-bound ticket for a new, private service credential. */
  async commitNewManagedUpload(input: {
    readonly credentialUploadTicketId: string;
    readonly displayName: string;
    readonly kind: CredentialKind;
    readonly connectionId: string;
    readonly servicePurpose?: string;
    /** The service journals this non-secret reservation before any credential I/O. */
    readonly onReserved: (credentialReferenceId: string) => void;
  }): Promise<CredentialDescriptor> {
    this.#assertInitialized();
    const ticket = this.#requireTicket(input.credentialUploadTicketId);
    const displayName = nonBlank(input.displayName, "Credential display name");
    const connectionId = nonBlank(input.connectionId, "Connection ID");
    const servicePurpose = input.servicePurpose === undefined
      ? undefined
      : nonBlank(input.servicePurpose, "Service purpose");
    validateCredentialKind(input.kind);
    if (ticket.providerLoginInput !== undefined || ticket.sshKeyPassphrase !== undefined
      || ticket.credentialReferenceId !== undefined || ticket.providerId !== undefined
      || ticket.kind !== input.kind || ticket.connectionId !== connectionId
      || ticket.servicePurpose !== servicePurpose || ticket.sealed === undefined) {
      throw new Error("Credential ticket does not authorize a new service credential.");
    }
    const reference = `cred_managed_${randomUUID()}`;
    const bound: UploadTicket = { ...ticket, credentialReferenceId: reference };
    this.reserveManagedSecret({ credentialReferenceId: reference, kind: input.kind });
    this.#tickets.set(ticket.id, bound);
    try {
      input.onReserved(reference);
      return await this.commitManagedUpload({ ...input, displayName, connectionId, credentialReferenceId: reference });
    } catch (error) {
      if (!bound.consumed && (this.#tickets.get(ticket.id) === bound || !this.#tickets.has(ticket.id))) this.#tickets.set(ticket.id, ticket);
      if (!this.#records.has(reference)) this.#managedReferences.delete(reference);
      throw error;
    }
  }

  /** Releases only a retired reservation whose exact durable generation was removed. */
  async retireManagedCredential(credentialReferenceId: string, expectedGeneration: string | undefined, assertCurrent?: () => void): Promise<boolean> {
    this.#assertInitialized();
    const reference = normalizeReference(credentialReferenceId);
    if (!this.#managedReferences.has(reference)) throw new Error("Service credential is not reserved.");
    return this.#mutate(async () => {
      assertCurrent?.();
      const current = this.#records.get(reference);
      if ((current === undefined ? undefined : credentialGeneration(current)) !== expectedGeneration) return false;
      if (current !== undefined) {
        this.#records.delete(reference);
        try { await this.#persist(); }
        catch (error) { this.#records.set(reference, current); throw error; }
      }
      this.#managedReferences.delete(reference);
      return true;
    });
  }

  /** Exposes an imported credential to its ordinary catalog owner after the receiving commit. */
  releaseImportedSetupCredential(credentialReferenceId: string, kind: "api_key" | "header_secret", providerId?: string): void {
    const reference = normalizeReference(credentialReferenceId);
    this.#assertManagedReservation(reference, kind, providerId);
    this.#requireRecord(reference);
    this.#managedReferences.delete(reference);
  }

  /** Commits a ticket into an exact service-owned credential reservation. */
  async commitManagedUpload(input: {
    readonly credentialUploadTicketId: string;
    readonly credentialReferenceId: string;
    readonly displayName: string;
    readonly kind: CredentialKind;
    readonly providerId?: string;
    readonly connectionId?: string;
    readonly servicePurpose?: string;
    readonly adoption?: { readonly assertCurrent: () => void; readonly commit: (credential: CredentialDescriptor) => void };
  }): Promise<CredentialDescriptor> {
    this.#assertInitialized();
    const ticket = this.#requireTicket(input.credentialUploadTicketId);
    if (ticket.providerLoginInput !== undefined || ticket.sshKeyPassphrase !== undefined) {
      throw new Error("Ephemeral input tickets cannot be committed as credentials.");
    }
    if (ticket.sealed === undefined) throw new Error("Credential upload ticket has no uploaded value.");
    if (ticket.kind !== undefined && ticket.kind !== input.kind) throw new Error("Credential upload ticket is bound to a different credential kind.");
    if (ticket.providerId !== undefined && ticket.providerId !== input.providerId) throw new Error("Credential upload ticket is bound to a different provider.");
    if (ticket.connectionId !== undefined && ticket.connectionId !== input.connectionId) throw new Error("Credential upload ticket is bound to a different connection.");
    if (ticket.servicePurpose !== input.servicePurpose) throw new Error("Credential upload ticket is bound to a different service purpose.");
    const reference = normalizeReference(input.credentialReferenceId);
    const providerId = input.providerId === undefined ? undefined : nonBlank(input.providerId, "Provider ID");
    if (ticket.credentialReferenceId !== reference) {
      throw new Error("Credential upload ticket is bound to a different managed credential surface.");
    }
    this.#assertManagedReservation(reference, input.kind, providerId);
    const displayName = nonBlank(input.displayName, "Credential display name");
    validateCredentialKind(input.kind);
    const now = this.#now();
    const secret = this.#vault.open(ticket.sealed, ticketReference(ticket.id));
    this.#claimUploadTicket(ticket);
    try {
      const sealed = this.#vault.seal(secret, reference);
      const record = await this.#mutate(async () => {
        input.adoption?.assertCurrent();
        this.#assertManagedReservation(reference, input.kind, providerId);
        const previous = this.#records.get(reference);
        const next: StoredCredential = {
          credentialReferenceId: reference,
          displayName,
          kind: input.kind,
          ...(providerId === undefined ? {} : { providerId }),
          lastRefreshedAt: now,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          sealed
        };
        const proposed = new Map(this.#records);
        proposed.set(reference, next);
        await this.#persist(proposed, input.adoption?.assertCurrent);
        try {
          input.adoption?.assertCurrent();
          this.#records.set(reference, next);
          input.adoption?.commit(descriptor(next, now));
        } catch (error) {
          if (previous === undefined) this.#records.delete(reference);
          else this.#records.set(reference, previous);
          try { await this.#persist(); }
          catch (rollback) { throw new AggregateError([error, rollback], "The previous credential could not be restored on disk."); }
          throw error;
        }
        return next;
      });
      return descriptor(record, now);
    } catch (error) {
      this.#restoreUploadTicket(ticket);
      throw error;
    }
  }

  retireManagedUpload(input: { readonly credentialUploadTicketId: string; readonly credentialReferenceId: string; readonly connectionId: string }): boolean {
    const ticket = this.#tickets.get(input.credentialUploadTicketId);
    if (!ticket || ticket.credentialReferenceId !== input.credentialReferenceId || ticket.connectionId !== input.connectionId) return false;
    return this.#tickets.delete(ticket.id);
  }

  /** Atomic adapter-owned rotation that never exposes plaintext outside Orchestrator memory. */
  async compareAndSetManagedSecret(input: {
    readonly credentialReferenceId: string;
    readonly expectedSecret: string | undefined;
    readonly secret: string;
    readonly displayName: string;
    readonly kind: CredentialKind;
    readonly providerId?: string;
    readonly expiresAt?: number;
    /** A setup import may fill an empty declared slot or recover its own write. */
    readonly setupTransfer?: { readonly digest: string; assertCurrent(): void };
  }): Promise<boolean> {
    this.#assertInitialized();
    const reference = normalizeReference(input.credentialReferenceId);
    const displayName = nonBlank(input.displayName, "Credential display name");
    validateCredentialKind(input.kind);
    const providerId = input.providerId === undefined ? undefined : nonBlank(input.providerId, "Provider ID");
    this.#assertManagedReservation(reference, input.kind, providerId);
    const byteLength = Buffer.byteLength(input.secret, "utf8");
    if (byteLength === 0 || byteLength > this.#maximumSecretBytes || input.secret.includes("\0")) {
      throw new Error("Managed credential value is outside the configured limit.");
    }
    const now = this.#now();
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)) {
      throw new Error("Managed credential expiry must be in the future.");
    }
    const transfer = input.setupTransfer;
    if (transfer && (input.expectedSecret !== undefined || !/^[a-f0-9]{64}$/u.test(transfer.digest))) {
      throw new Error("A setup credential import must identify an original write into an empty slot.");
    }
    return this.#mutate(async () => {
      transfer?.assertCurrent();
      const current = this.#records.get(reference);
      if (transfer && current?.setupTransferDigest === transfer.digest) return true;
      const matches = input.expectedSecret === undefined
        ? current === undefined
        : current !== undefined
          && constantTimeTextEqual(this.#vault.open(current.sealed, reference), input.expectedSecret);
      if (!matches) return false;
      const updated: StoredCredential = {
        credentialReferenceId: reference,
        displayName,
        kind: input.kind,
        ...(providerId === undefined ? {} : { providerId }),
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
        ...(transfer === undefined ? {} : { setupTransferDigest: transfer.digest, setupTransferPending: true as const }),
        lastRefreshedAt: now,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
        sealed: this.#vault.seal(input.secret, reference)
      };
      this.#records.set(reference, updated);
      try {
        await this.#persist(undefined, transfer?.assertCurrent);
      } catch (error) {
        if (current === undefined) this.#records.delete(reference);
        else this.#records.set(reference, current);
        throw error;
      }
      return true;
    });
  }

  setupTransferSlotStatus(credentialReferenceId: string, importDigest?: string): "empty" | "staged" | "occupied" {
    this.#assertInitialized();
    const record = this.#records.get(normalizeReference(credentialReferenceId));
    if (record === undefined) return "empty";
    return importDigest !== undefined && record.setupTransferDigest === importDigest ? "staged" : "occupied";
  }

  async settleSetupTransferWrite(digest: string, reference: string | undefined, state: "pending" | "applied" | "expired"): Promise<void> {
    this.#assertInitialized();
    await this.#mutate(async () => {
      // Older import journals recorded the envelope digest before the fixed slot.
      const current = reference === undefined
        ? [...this.#records.values()].find(record => record.setupTransferDigest === digest)
        : this.#records.get(normalizeReference(reference));
      if (current === undefined || current.setupTransferDigest !== digest) return;
      if (state !== "expired" && (current.setupTransferPending === true) === (state === "pending")) return;
      const records = new Map(this.#records);
      if (state === "expired") {
        records.delete(current.credentialReferenceId);
      } else {
        const { setupTransferPending: _pending, ...record } = current;
        records.set(current.credentialReferenceId, state === "pending" ? { ...record, setupTransferPending: true } : record);
      }
      await this.#persist(records);
      const updated = records.get(current.credentialReferenceId);
      if (updated === undefined) this.#records.delete(current.credentialReferenceId);
      else this.#records.set(current.credentialReferenceId, updated);
    });
  }

  async deleteManagedSecretIfCurrent(
    credentialReferenceId: string,
    expectedSecret: string
  ): Promise<boolean> {
    this.#assertInitialized();
    const reference = normalizeReference(credentialReferenceId);
    if (!this.#managedReferences.has(reference)) {
      throw new Error("Managed credential reference is not reserved by an adapter.");
    }
    return this.#mutate(async () => {
      const current = this.#records.get(reference);
      if (current === undefined
        || !constantTimeTextEqual(this.#vault.open(current.sealed, reference), expectedSecret)) return false;
      this.#records.delete(reference);
      try {
        await this.#persist();
      } catch (error) {
        this.#records.set(reference, current);
        throw error;
      }
      return true;
    });
  }

  async deleteManagedSecret(credentialReferenceId: string): Promise<boolean> {
    this.#assertInitialized();
    const reference = normalizeReference(credentialReferenceId);
    if (!this.#managedReferences.has(reference)) {
      throw new Error("Managed credential reference is not reserved by an adapter.");
    }
    return await this.#mutate(async () => {
      const current = this.#records.get(reference);
      if (current === undefined) return false;
      this.#records.delete(reference);
      try {
        await this.#persist();
      } catch (error) {
        this.#records.set(reference, current);
        throw error;
      }
      return true;
    });
  }

  /** Exact rollback for an adapter-owned record; an already-expired prior value remains expired. */
  async restoreManagedSecretExact(input: {
    readonly credentialReferenceId: string;
    readonly expectedSecret: string;
    readonly secret: string;
    readonly displayName: string;
    readonly kind: CredentialKind;
    readonly providerId?: string;
    readonly expiresAt?: number;
  }): Promise<boolean> {
    this.#assertInitialized();
    const reference = normalizeReference(input.credentialReferenceId);
    const displayName = nonBlank(input.displayName, "Credential display name");
    validateCredentialKind(input.kind);
    const providerId = input.providerId === undefined ? undefined : nonBlank(input.providerId, "Provider ID");
    this.#assertManagedReservation(reference, input.kind, providerId);
    const byteLength = Buffer.byteLength(input.secret, "utf8");
    if (byteLength === 0 || byteLength > this.#maximumSecretBytes || input.secret.includes("\0")) {
      throw new Error("Managed credential value is outside the configured limit.");
    }
    if (input.expiresAt !== undefined && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < 1)) {
      throw new Error("Managed credential rollback expiry is invalid.");
    }
    return this.#mutate(async () => {
      const current = this.#records.get(reference);
      if (current === undefined
        || !constantTimeTextEqual(this.#vault.open(current.sealed, reference), input.expectedSecret)) return false;
      const now = this.#now();
      const restored: StoredCredential = {
        credentialReferenceId: reference,
        displayName,
        kind: input.kind,
        ...(providerId === undefined ? {} : { providerId }),
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
        lastRefreshedAt: now,
        createdAt: current.createdAt,
        updatedAt: now,
        sealed: this.#vault.seal(input.secret, reference)
      };
      this.#records.set(reference, restored);
      try {
        await this.#persist();
      } catch (error) {
        this.#records.set(reference, current);
        throw error;
      }
      return true;
    });
  }

  resolve(credentialReferenceId: string): string {
    this.#assertInitialized();
    const reference = normalizeReference(credentialReferenceId);
    if (reference.startsWith(NATIVE_PI_CREDENTIAL_PREFIX) || this.#managedReferences.get(reference)?.nativePi) {
      throw new Error("Native Pi credentials require the original Provider account.");
    }
    const record = this.#requireRecord(reference);
    if (record.expiresAt !== undefined && record.expiresAt <= this.#now()) throw new Error("Credential is expired.");
    return this.#vault.open(record.sealed, record.credentialReferenceId);
  }

  /**
   * Reads an expired credential only for a provider-native refresh operation.
   * Request-serving code must continue to use resolve(), which enforces expiry.
   */
  resolveForRefresh(credentialReferenceId: string): string {
    this.#assertInitialized();
    const record = this.#requireRecord(normalizeReference(credentialReferenceId));
    return this.#vault.open(record.sealed, record.credentialReferenceId);
  }

  find(credentialReferenceId: string): CredentialDescriptor | undefined {
    this.#assertInitialized();
    const record = this.#records.get(credentialReferenceId);
    return record === undefined || record.setupTransferPending === true ? undefined : descriptor(record, this.#now());
  }

  findUserCredential(credentialReferenceId: string): CredentialDescriptor | undefined {
    return this.#isManagedReference(credentialReferenceId) ? undefined : this.find(credentialReferenceId);
  }

  list(filter: { readonly providerId?: string; readonly kind?: CredentialKind } = {}): readonly CredentialDescriptor[] {
    this.#assertInitialized();
    const now = this.#now();
    return [...this.#records.values()]
      .filter((record) => record.setupTransferPending !== true)
      .filter((record) => !this.#isManagedReference(record.credentialReferenceId))
      .filter((record) => filter.providerId === undefined || record.providerId === filter.providerId)
      .filter((record) => filter.kind === undefined || record.kind === filter.kind)
      .sort((left, right) => left.displayName.localeCompare(right.displayName, "en") || left.credentialReferenceId.localeCompare(right.credentialReferenceId, "en"))
      .map((record) => descriptor(record, now));
  }

  async delete(credentialReferenceId: string): Promise<boolean> {
    this.#assertInitialized();
    const reference = normalizeReference(credentialReferenceId);
    this.#assertUserManagedReference(reference);
    return await this.#mutate(async () => {
      const previous = this.#records.get(reference);
      if (previous === undefined) return false;
      this.#records.delete(reference);
      try {
        await this.#persist();
      } catch (error) {
        this.#records.set(reference, previous);
        throw error;
      }
      return true;
    });
  }

  reserveManagedSecret(input: {
    readonly credentialReferenceId: string;
    readonly kind: CredentialKind;
    readonly providerId?: string;
    readonly nativePi?: true;
  }): void {
    this.#assertInitialized();
    const reference = normalizeReference(input.credentialReferenceId);
    validateCredentialKind(input.kind);
    const providerId = input.providerId === undefined ? undefined : nonBlank(input.providerId, "Provider ID");
    const existingReservation = this.#managedReferences.get(reference);
    if (existingReservation !== undefined) {
      this.#assertManagedReservation(reference, input.kind, providerId);
      if (existingReservation.nativePi !== input.nativePi) throw new Error("Managed credential reference has an unexpected owner.");
      return;
    }
    const record = this.#records.get(reference);
    if (record !== undefined && (record.kind !== input.kind || record.providerId !== providerId)) {
      throw new Error("Managed credential reference has an unexpected persisted owner.");
    }
    this.#managedReferences.set(reference, {
      kind: input.kind,
      ...(providerId === undefined ? {} : { providerId }),
      ...(input.nativePi === undefined ? {} : { nativePi: input.nativePi })
    });
  }

  redactText(text: string): string {
    this.#assertInitialized();
    let result = text;
    for (const record of this.#records.values()) {
      const secret = this.#vault.open(record.sealed, record.credentialReferenceId);
      for (const fragment of secretFragments(secret)) {
        result = result.split(fragment).join("[REDACTED]");
      }
    }
    return result;
  }

  containsCredentialText(texts: readonly string[]): boolean {
    this.#assertInitialized();
    for (const record of this.#records.values()) {
      const fragments = secretFragments(this.#vault.open(record.sealed, record.credentialReferenceId));
      if (fragments.some(fragment => texts.some(text => text.includes(fragment)))) return true;
    }
    return false;
  }

  #requireTicket(id: string): UploadTicket {
    this.#purgeTickets();
    const ticket = this.#tickets.get(id);
    if (ticket === undefined || ticket.consumed || ticket.expiresAt <= this.#now()) {
      throw new Error("Credential upload ticket is invalid, expired, or already consumed.");
    }
    return ticket;
  }

  #requireRecord(reference: string): StoredCredential {
    const record = this.#records.get(reference);
    if (record === undefined || record.setupTransferPending === true) throw new Error("Credential reference does not exist.");
    return record;
  }

  #claimUploadTicket(ticket: UploadTicket): void {
    if (this.#requireTicket(ticket.id) !== ticket) {
      throw new Error("Credential upload ticket is no longer current.");
    }
    // The capability is removed synchronously before persistence can yield.
    ticket.consumed = true;
    this.#tickets.delete(ticket.id);
  }

  #restoreUploadTicket(ticket: UploadTicket): void {
    // Persistence errors roll back the record. A still-live ticket may be
    // explicitly retried by its original owner with the same purpose binding.
    if (ticket.expiresAt <= this.#now() || this.#tickets.has(ticket.id)) return;
    ticket.consumed = false;
    this.#tickets.set(ticket.id, ticket);
  }

  #assertUserManagedReference(reference: string): void {
    if (this.#isManagedReference(reference)) {
      throw new Error("Adapter-owned credentials must be changed through their Provider account operation.");
    }
  }

  #isManagedReference(reference: string): boolean {
    return reference.startsWith(NATIVE_PI_CREDENTIAL_PREFIX) || this.#managedReferences.has(reference);
  }

  #assertManagedReservation(reference: string, kind: CredentialKind, providerId: string | undefined): void {
    const reservation = this.#managedReferences.get(reference);
    if (reservation === undefined || reservation.kind !== kind || reservation.providerId !== providerId) {
      throw new Error("Managed credential reference is not reserved for this adapter account.");
    }
  }

  #purgeTickets(): void {
    const now = this.#now();
    for (const [id, ticket] of this.#tickets) if (ticket.expiresAt <= now || ticket.consumed) this.#tickets.delete(id);
  }

  async #persist(records = this.#records, assertCurrent?: () => void): Promise<void> {
    const body = JSON.stringify({
      format: 1,
      records: [...records.values()].sort((left, right) => left.credentialReferenceId.localeCompare(right.credentialReferenceId, "en"))
    } satisfies CredentialFile, null, 2) + "\n";
    const temporary = join(dirname(this.#storagePath), `.${randomUUID()}.credential.tmp`);
    const persistenceError = (cause: unknown): never => { throw new Error("Credential record persistence failed.", { cause }); };
    try {
      await writeFile(temporary, body, { flag: "wx", mode: 0o600 }).catch(persistenceError);
      await chmod(temporary, 0o600).catch(() => undefined);
      assertCurrent?.();
      await rename(temporary, this.#storagePath).catch(persistenceError);
      await chmod(this.#storagePath, 0o600).catch(() => undefined);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  #mutate<T>(callback: () => Promise<T>): Promise<T> {
    const operation = this.#writeTail.then(callback, callback);
    this.#writeTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #assertInitialized(): void {
    if (!this.#initialized) throw new Error("Credential manager is not initialized.");
  }
}

export type ProviderKind = "managed" | "api_key" | "oauth" | "subscription" | "local_keyless" | "custom_endpoint";
export type ProviderAuthenticationState = "not_required" | "signed_out" | "pending" | "authenticated" | "expired" | "refreshing" | "error";
export type ProviderLoginMethod = "api_key" | "oauth_browser" | "device_code" | "subscription";

function nativeProviderLoginMethods(
  advertised: readonly ProviderLoginMethod[] | undefined,
  kind: ProviderKind
): readonly ProviderLoginMethod[] {
  const methods = advertised ?? (kind === "api_key"
    ? ["api_key" as const]
    : kind === "oauth"
      ? ["oauth_browser" as const, "device_code" as const]
      : kind === "subscription" ? ["subscription" as const] : []);
  const supported = new Set<ProviderLoginMethod>(["api_key", "oauth_browser", "device_code", "subscription"]);
  if (methods.some((method) => !supported.has(method)) || new Set(methods).size !== methods.length) {
    throw new Error("Pi native Provider login methods are invalid.");
  }
  return [...methods];
}

export interface ManagedProviderEntry {
  readonly backendId: string;
  readonly provider: PiManagedProvider;
  readonly supportsDeferredTools?: boolean;
  readonly supportsImageGeneration?: boolean;
  readonly requestPath?: string;
  readonly modelsEndpoint?: string;
  readonly upstreamListing?: { readonly source: string; readonly modelIds: readonly string[] };
  readonly glmRealtimeSource?: string;
  readonly credentialOrigin: string;
  readonly displayName: string;
  readonly kind: ProviderKind;
  /** Environment variable name -> opaque credential reference. */
  readonly credentialBindings: Readonly<Record<string, string>>;
  /** OAuth/subscription credential consumed by Pi's native ModelRuntime. */
  readonly nativeCredentialReferenceId?: string;
  readonly enabled: boolean;
  readonly supportsLogin: boolean;
  readonly supportsLogout: boolean;
  readonly supportsRefresh: boolean;
  readonly version: bigint;
  readonly updatedAt: number;
  readonly error?: string;
}

interface StoredProviderEntry extends Omit<ManagedProviderEntry, "version" | "provider" | "credentialBindings"> {
  readonly version: string;
  readonly provider: Omit<PiManagedProvider, "headers"> & {
    readonly headerEnvironmentReferences?: readonly { readonly headerName: string; readonly environmentName: string }[];
  };
  readonly credentialEnvironmentReferences: readonly {
    readonly environmentName: string;
    readonly credentialReferenceId: string;
  }[];
}

interface StoredProviderCatalog {
  readonly format: 1;
  readonly generation: number;
  readonly configurations: readonly StoredProviderConfiguration[];
  readonly credentialOrigins?: readonly (readonly [string, string])[];
  /** Null retires the selected source. An absent value keeps the standalone image credential. */
  readonly geminiImageConnection?: GeminiImageConnection | null;
}

interface GeminiImageConnection {
  readonly providerId: string;
  readonly backendId: string;
  readonly credentialReferenceId: string;
  readonly credentialGeneration: string;
}

interface StoredProviderConfiguration {
  readonly providerId: string;
  readonly displayName: string;
  readonly kind: ProviderKind;
  readonly enabled: boolean;
  readonly version: string;
  readonly updatedAt: number;
  readonly runtimes: readonly Omit<StoredProviderEntry, "displayName" | "kind" | "enabled" | "version" | "updatedAt">[];
}

interface StoredNativeProviderAuthEntry {
  readonly providerId: string;
  readonly displayName: string;
  readonly kind: "api_key" | "oauth" | "subscription" | "local_keyless";
  readonly credentialReferenceId?: string;
  readonly version: string;
  readonly updatedAt: number;
}

interface StoredNativeProviderAuthCatalog {
  readonly format: 1;
  readonly entries: readonly StoredNativeProviderAuthEntry[];
}

interface NativeProviderAuthEntry {
  readonly providerId: string;
  readonly displayName: string;
  readonly kind: "api_key" | "oauth" | "subscription" | "local_keyless";
  readonly credentialReferenceId?: string;
  readonly version: bigint;
  readonly updatedAt: number;
  /** Authoritative runtime metadata is intentionally not persisted. */
  readonly runtimeProvider?: PiManagedProvider;
  /** Runtime-only native catalog capability; never inferred from a Provider ID. */
  readonly modelRefreshAvailable?: boolean;
  /** Runtime-only Provider/account capability declared by the native auth catalog. */
  readonly accountUsageAvailable?: boolean;
  /** Runtime-only native login methods; never inferred from a Provider ID. */
  readonly loginMethods?: readonly ProviderLoginMethod[];
}

export interface NativeProviderAuthRegistration {
  readonly provider: PiManagedProvider;
  readonly displayName: string;
  /** Runtime-native catalog entry. Native credentials never enter models.json. */
  readonly kind: "api_key" | "oauth" | "subscription" | "local_keyless";
  readonly modelRefreshAvailable?: boolean;
  readonly accountUsageAvailable?: boolean;
  readonly loginMethods?: readonly ProviderLoginMethod[];
}

export interface NativePiOAuthCredential {
  readonly type: "oauth";
  readonly access: string;
  readonly refresh: string;
  readonly expires: number;
  readonly [key: string]: unknown;
}

export interface NativePiApiKeyCredential {
  readonly type: "api_key";
  readonly key?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export type NativePiCredential = NativePiOAuthCredential | NativePiApiKeyCredential;

export interface NativePiAuthLoadResult {
  readonly catalogGeneration: number;
  readonly credentials: Readonly<Record<string, NativePiCredential>>;
}

export interface NativePiAuthPersistResult {
  readonly catalogGeneration: number;
  readonly credentialReferenceId: string;
  readonly expiresAt?: number;
}

export class ProviderAuthGenerationConflictError extends Error {
  readonly code = "STALE_PROVIDER_AUTH_GENERATION";

  constructor(readonly expectedGeneration: number, readonly actualGeneration: number) {
    super("Pi native Provider credential generation is stale.");
    this.name = "ProviderAuthGenerationConflictError";
  }
}

export interface ProviderDescriptor extends Omit<ManagedProviderEntry, "credentialBindings" | "upstreamListing" | "glmRealtimeSource"> {
  readonly credentialReferenceIds: readonly string[];
  readonly authenticationState: ProviderAuthenticationState;
  readonly credentialExpiresAt?: number;
  readonly supportsModelRefresh?: boolean;
  readonly unavailableCatalogModels?: ReadonlySet<string>;
  readonly capabilities?: ReadonlySet<string>;
  readonly accountBalanceRevision?: string;
  readonly loginMethods?: readonly ProviderLoginMethod[];
}

export interface ProviderModelDiscoveryResult {
  readonly providerId: string;
  readonly addedModelIds: readonly string[];
  readonly updatedModelIds: readonly string[];
  readonly modelCount: number;
  readonly withdrawalReview?: ProviderModelWithdrawalReview;
}

export interface ProviderModelWithdrawalReview {
  readonly reviewId: string;
  readonly backendId: string;
  readonly providerId: string;
  readonly providerName: string;
  readonly suspicious: boolean;
  readonly models: readonly { readonly modelId: string; readonly displayName: string }[];
}

interface HeldProviderModelReview {
  readonly owner: string;
  readonly source: string;
  readonly version: bigint;
  readonly review: ProviderModelWithdrawalReview;
}

type PreviewOwner = { readonly id: string; readonly authKeyDigest: string };
type PreviewSelection = { readonly backendId: string; readonly modelId: string; readonly previewId: string };
interface DraftCatalogSource {
  readonly backendId: string;
  readonly instanceGeneration: number;
  readonly endpoint: string;
  readonly modelsEndpoint?: string;
  readonly api: PiManagedProvider["api"];
  readonly keyless: boolean;
  readonly savedHeaders?: {
    readonly providerId: string;
    readonly revision: bigint;
    readonly bindings: readonly { name: string; reference: string; generation: string }[];
  };
}
interface DraftCatalogPreview extends DraftCatalogSource, PreviewOwner {
  readonly models: ReadonlyMap<string, NonNullable<PiManagedModel["discoveredMetadata"]>>;
}

export interface ProviderLoginFlow {
  readonly providerId: string;
  readonly method: ProviderLoginMethod;
  readonly verificationUri?: string;
  readonly userCode?: string;
  readonly expiresAt?: number;
  readonly opaqueFlowId: string;
}

/** Native auth orchestration is injected after the catalog has initialized. */
export interface ProviderNativeAuthSupervisor {
  canHandle(providerId: string): boolean;
  beginLogin(providerId: string, method: ProviderLoginFlow["method"]): Promise<ProviderLoginFlow>;
  refreshCredential(providerId: string): Promise<void>;
  logout(providerId: string): Promise<void>;
}

/** A stable, non-secret signal that a native Pi auth surface cannot be represented safely. */
export class ProviderAuthUnsupportedError extends Error {
  readonly code = "UNSUPPORTED_CAPABILITY";

  constructor(message: string) {
    super(message);
    this.name = "ProviderAuthUnsupportedError";
  }
}

export interface ProviderCatalogManagerOptions {
  readonly realtimeDial?: RealtimeDial;
  readonly store: OperationalStore;
  readonly credentials: CredentialManager;
  /** Explicit composition owner of the native Provider authentication registry. */
  readonly nativeBackendId: string;
  readonly scopeId?: string;
  readonly now?: () => number;
  readonly loginHandlers?: Readonly<Record<string, (method: ProviderLoginFlow["method"]) => Promise<ProviderLoginFlow>>>;
  readonly nativeAuth?: ProviderNativeAuthSupervisor;
  readonly providerEnabled?: (backendId: string, providerId: string) => boolean;
  readonly modelEnabled?: (backendId: string, providerId: string, modelId: string) => boolean;
  readonly clearModelCompaction?: (providerId: string) => void;
  readonly modelImageInputOverride?: (backendId: string, providerId: string, modelId: string) => boolean | undefined;
}

export interface ProviderConfigurationDescriptor {
  readonly providerId: string;
  readonly displayName: string;
  readonly kind: ProviderKind;
  readonly enabled: boolean;
  readonly version: bigint;
  readonly updatedAt: number;
  readonly runtimes: readonly ProviderDescriptor[];
  readonly geminiImageBackendId?: string;
}

export interface ManagedProviderRuntimeInput {
  readonly backendId: string;
  readonly provider: PiManagedProvider;
  readonly supportsDeferredTools?: boolean;
  readonly supportsImageGeneration?: boolean;
  readonly credentialBindings: Readonly<Record<string, string>>;
  readonly credentialOrigin: string;
  readonly requestPath?: string;
  readonly modelsEndpoint?: string;
}

export interface PiProviderGenerationSnapshot {
  readonly catalogGeneration: number;
  readonly agentHome: string;
  readonly providers: readonly PiManagedProvider[];
  /** Authoritative Pi built-ins eligible for native credential injection; never written to models.json. */
  readonly nativeAuthProviderIds: readonly string[];
  /** Non-secret subset whose current public authentication state is authenticated. */
  readonly nativeAuthenticatedProviderIds: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly secretEnvironmentNames: readonly string[];
}

/** In-process only. This secret-bearing route must never cross Connect or Store. */
export interface OpenAiEmbeddingRoute {
  readonly backendId: string;
  readonly providerId: string;
  /**
   * Non-secret identity of the exact Provider configuration generation used
   * to produce vectors. A Provider ID/model pair is not sufficient because
   * credentials, endpoints, and declared model metadata can change in place.
   */
  readonly generationId: string;
  readonly modelId: string;
  readonly endpoint: string;
  readonly authorization?: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** In-process only route used by Vision Bridge and ephemeral prompt
 * prediction. Plaintext authorization is resolved at the final Orchestrator
 * boundary and must never be persisted, projected, or logged. */
export interface ProviderInferenceRoute {
  readonly backendId: string;
  readonly providerId: string;
  readonly generationId: string;
  readonly modelId: string;
  readonly api: "anthropic-messages" | "openai-responses" | "openai-completions";
  readonly baseUrl: string;
  readonly requestPath?: string;
  readonly authorization?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly supportsImages: boolean;
  readonly supportsPromptAudio?: true;
}

/** Service-only identity. Never project this credential generation into public state. */
export interface ProviderInferenceIdentity {
  readonly generationId: string;
}

/** Service-only. In particular a media credential is never a chat inference route. */
export interface TokenHubMediaIdentity extends ProviderInferenceIdentity {
  readonly backendId: string;
  readonly providerId: string;
  readonly model: TokenHubMediaModel;
}

interface StoredSessionModelInterfacePin {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly catalogPresetId: string;
  readonly profileId: string;
  readonly api: ProviderRuntimeProtocol;
  readonly baseUrl: string;
}

interface StoredSessionModelInterfaces {
  readonly format: 1;
  readonly pins: Readonly<Record<string, StoredSessionModelInterfacePin>>;
}

interface ResolvedSessionModel {
  readonly model: PiManagedModel;
  readonly catalogProfileId?: string;
}

const SESSION_MODEL_INTERFACE_MAX_BYTES = 65_536;
const SESSION_MODEL_INTERFACE_MAX_PINS = 64;

interface ProviderInferenceOptions {
  readonly requireImages?: boolean;
  readonly purpose?: "audio_speech" | "audio_realtime" | "xai_video";
  readonly sessionId?: string;
  readonly pinSessionInterface?: boolean;
}

/** Public provider catalog plus an in-memory credential join for Pi spawning. */
export class ProviderCatalogManager {
  readonly #clearModelCompaction: ProviderCatalogManagerOptions["clearModelCompaction"];
  readonly #modelImageInputOverride: ProviderCatalogManagerOptions["modelImageInputOverride"];
  readonly #realtimeDial?: RealtimeDial;
  readonly #store: OperationalStore;
  readonly #credentials: CredentialManager;
  readonly #nativeBackendId: string;
  readonly #scopeId: string;
  readonly #now: () => number;
  readonly #loginHandlers: Readonly<Record<string, (method: ProviderLoginFlow["method"]) => Promise<ProviderLoginFlow>>>;
  readonly #providerEnabled: (backendId: string, providerId: string) => boolean;
  readonly #modelEnabled: (backendId: string, providerId: string, modelId: string) => boolean;
  readonly #entries = new Map<string, ManagedProviderEntry>();
  // Temporary pressure is shared across models using the same account, never across key replacement.
  readonly #keyCooldowns = new Map<string, { credential: string; until: number }>();
  #credentialOrigins = new Map<string, ReadonlySet<string>>();
  readonly #modelDiscoveries = new Map<string, { review?: HeldProviderModelReview }>();
  readonly #draftCatalogs = new Map<string, DraftCatalogPreview>();
  readonly #nativeEntries = new Map<string, NativeProviderAuthEntry>();
  readonly #authentication = new Map<string, { readonly state: ProviderAuthenticationState; readonly error?: string }>();
  #geminiImageConnection: GeminiImageConnection | null | undefined;
  #generation = 0;
  #initialized = false;
  #nativeAuth: ProviderNativeAuthSupervisor | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: ProviderCatalogManagerOptions) {
    this.#clearModelCompaction = options.clearModelCompaction;
    this.#modelImageInputOverride = options.modelImageInputOverride;
    this.#realtimeDial = options.realtimeDial;
    this.#store = options.store;
    this.#credentials = options.credentials;
    this.#nativeBackendId = nonBlank(options.nativeBackendId, "Native authentication Backend ID");
    this.#scopeId = options.scopeId ?? "orchestrator";
    this.#now = options.now ?? Date.now;
    this.#loginHandlers = options.loginHandlers ?? {};
    this.#nativeAuth = options.nativeAuth;
    this.#providerEnabled = options.providerEnabled ?? (() => true);
    this.#modelEnabled = options.modelEnabled ?? (() => true);
  }

  attachNativeAuth(supervisor: ProviderNativeAuthSupervisor): void {
    this.#assertInitialized();
    if (this.#nativeAuth !== undefined && this.#nativeAuth !== supervisor) {
      throw new Error("A native Provider auth supervisor is already attached.");
    }
    this.#nativeAuth = supervisor;
  }

  /** Seeds only public runtime Provider metadata; native Providers never enter models.json. */
  async registerNativeAuthProviders(registrations: readonly NativeProviderAuthRegistration[]): Promise<void> {
    this.#assertInitialized();
    const authoritative = new Map<string, NativeProviderAuthRegistration>();
    for (const registration of registrations) {
      const providerId = nonBlank(registration.provider.id, "Native Provider ID");
      if (authoritative.has(providerId)) throw new Error("Pi native auth registry contains duplicate Provider IDs.");
      if (!["api_key", "oauth", "subscription", "local_keyless"].includes(registration.kind)) {
        throw new Error("Pi native Provider registry kind is invalid.");
      }
      if (!Array.isArray(registration.provider.models)) throw new Error("Pi native auth registry Provider models are malformed.");
      authoritative.set(providerId, registration);
    }

    await this.#mutate(async () => {
      let durableChanged = false;
      for (const [providerId, current] of this.#nativeEntries) {
        const registration = authoritative.get(providerId);
        if (registration === undefined) {
          if (current.runtimeProvider !== undefined) {
            const {
              runtimeProvider: _runtimeProvider,
              modelRefreshAvailable: _modelRefreshAvailable,
              accountUsageAvailable: _accountUsageAvailable,
              loginMethods: _loginMethods,
              ...durable
            } = current;
            this.#nativeEntries.set(providerId, durable);
          }
          continue;
        }
        const displayName = nonBlank(registration.displayName, "Native Provider display name");
        const accountUsageAvailable = registration.accountUsageAvailable === true;
        const loginMethods = nativeProviderLoginMethods(registration.loginMethods, registration.kind);
        const metadataChanged = current.displayName !== displayName || current.kind !== registration.kind
          || current.accountUsageAvailable === true !== accountUsageAvailable;
        this.#nativeEntries.set(providerId, {
          ...current,
          displayName,
          kind: registration.kind,
          runtimeProvider: registration.provider,
          modelRefreshAvailable: registration.modelRefreshAvailable === true,
          accountUsageAvailable,
          loginMethods,
          ...(metadataChanged ? { version: current.version + 1n, updatedAt: this.#now() } : {})
        });
        durableChanged ||= metadataChanged;
        authoritative.delete(providerId);
      }
      for (const [providerId, registration] of authoritative) {
        this.#nativeEntries.set(providerId, {
          providerId,
          displayName: nonBlank(registration.displayName, "Native Provider display name"),
          kind: registration.kind,
          version: 1n,
          updatedAt: this.#now(),
          runtimeProvider: registration.provider,
          modelRefreshAvailable: registration.modelRefreshAvailable === true,
          accountUsageAvailable: registration.accountUsageAvailable === true,
          loginMethods: nativeProviderLoginMethods(registration.loginMethods, registration.kind)
        });
        durableChanged = true;
      }
      if (durableChanged) await this.#bumpAndPersistNative();
    });
  }

  initialize(): void {
    if (this.#initialized) return;
    const stored = this.#store.findSetting<StoredProviderCatalog>("service", this.#scopeId, "provider_catalog");
    if (stored !== undefined) {
      if (stored.value.format !== 1 || !Array.isArray(stored.value.configurations) || !Number.isSafeInteger(stored.value.generation)) {
        throw new Error("Provider catalog setting has an unsupported format.");
      }
      this.#generation = stored.value.generation;
      this.#geminiImageConnection = geminiImageConnectionFromStorage(stored.value.geminiImageConnection);
      for (const [reference, origin] of stored.value.credentialOrigins ?? []) {
        validateEndpoint(origin);
        if (new URL(origin).origin !== origin) throw new Error("Stored Provider credential origin is invalid.");
        rememberCredentialOrigin(this.#credentialOrigins, normalizeReference(reference), origin);
      }
      for (const item of stored.value.configurations.flatMap(providerConfigurationFromStorage)) {
        const entry = providerFromStorage(item);
        validateProviderEntry(entry, this.#catalogBackendKind(entry.backendId));
        const key = managedProviderKey(entry.backendId, entry.provider.id);
        if (this.#entries.has(key)) throw new Error("Provider catalog contains duplicate runtime identities.");
        this.#entries.set(key, entry);
        for (const reference of Object.values(entry.credentialBindings)) {
          rememberCredentialOrigin(this.#credentialOrigins, normalizeReference(reference), entry.credentialOrigin);
        }
      }
    }
    const storedNative = this.#store.findSetting<StoredNativeProviderAuthCatalog>("service", this.#scopeId, "native_provider_auth_catalog");
    if (storedNative !== undefined) {
      if (storedNative.value.format !== 1 || !Array.isArray(storedNative.value.entries)) {
        throw new Error("Native Provider auth catalog setting has an unsupported format.");
      }
      for (const item of storedNative.value.entries) {
        const entry = nativeProviderAuthFromStorage(item);
        if (this.#nativeEntries.has(entry.providerId)) throw new Error("Native Provider auth catalog contains duplicate Provider IDs.");
        if (entry.credentialReferenceId !== undefined) this.#credentials.reserveManagedSecret({
          credentialReferenceId: entry.credentialReferenceId, kind: entry.kind, providerId: entry.providerId, nativePi: true
        });
        this.#nativeEntries.set(entry.providerId, entry);
      }
    }
    this.#initialized = true;
  }

  get generation(): number {
    this.#assertInitialized();
    return this.#generation;
  }

  get nativeAuthenticationBackendId(): string { return this.#nativeBackendId; }

  hasPersistedNativeAuthProvider(providerId: string): boolean {
    this.#assertInitialized();
    return this.#nativeEntries.has(providerId);
  }

  hasManagedProvider(backendId: string, providerId: string): boolean {
    this.#assertInitialized();
    return this.#entries.has(managedProviderKey(backendId, providerId));
  }

  publicProviderFamily(backendId: string, providerId: string): string | undefined {
    this.#assertInitialized();
    const managed = this.#entries.get(managedProviderKey(backendId, providerId));
    if (managed) return configuredPublicProviderFamily(managed.provider);
    const native = backendId === this.#nativeBackendId ? this.#nativeEntries.get(providerId) : undefined;
    if (native?.kind === "subscription" && providerId === "openai-codex") return "openai";
    return native?.runtimeProvider && configuredPublicProviderFamily(native.runtimeProvider);
  }

  localPiOpenAiSubscriptionGeneration(backendId: string, providerId: string, modelId: string): string | undefined {
    if (backendId !== this.#nativeBackendId || providerId !== "openai-codex" || this.hasManagedProvider(backendId, providerId)
      || !this.#providerEnabled(backendId, providerId) || !this.#modelEnabled(backendId, providerId, modelId)) return undefined;
    const native = this.#nativeEntries.get(providerId);
    if (native?.kind !== "subscription" || !native.accountUsageAvailable || !native.credentialReferenceId
      || !native.runtimeProvider?.models.some(model => model.id === modelId)) return undefined;
    const credential = this.#credentials.find(native.credentialReferenceId);
    return credential?.configured && this.#nativeDescriptor(native).authenticationState === "authenticated"
      ? [native.version, credential.generation].join("/") : undefined;
  }

  async capturePiSubscriptionFingerprint(backendId: string, providerId: string, audience: string, signal?: AbortSignal) {
    if (backendId !== this.#nativeBackendId || providerId !== "openai-codex" || this.hasManagedProvider(backendId, providerId)
      || !this.#providerEnabled(backendId, providerId)) return undefined;
    const identity = this.describeProviderAccountUsage(providerId);
    const reference = this.#nativeEntries.get(providerId)?.credentialReferenceId;
    const generation = reference && this.#credentials.find(reference)?.generation;
    if (!identity || !reference || !generation) return undefined;
    const assertCurrent = () => {
      if (!this.#providerEnabled(backendId, providerId) || this.hasManagedProvider(backendId, providerId)
        || this.#nativeEntries.get(providerId)?.credentialReferenceId !== reference || this.#credentials.find(reference)?.generation !== generation
        || !sameProviderAccountUsageIdentity(this.describeProviderAccountUsage(providerId), identity)) throw new Error("The native subscription changed.");
    };
    signal?.throwIfAborted(); assertCurrent();
    const principal = await this.useProviderAccountUsageCredential(identity, async ({ accessToken, accountId }) => {
      if (!accountId || accessToken.length > 64 * 1024) return undefined;
      const parts = accessToken.split(".");
      if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/u.test(part))) return undefined;
      let claims: unknown;
      try { claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")); } catch { return undefined; }
      if (!isRecord(claims) || claims.iss !== "https://auth.openai.com") return undefined;
      const auth = claims["https://api.openai.com/auth"];
      return isRecord(auth) && auth["chatgpt_account_id"] === accountId ? subscriptionPrincipal(claims.sub, accountId) : undefined;
    }).catch(() => { assertCurrent(); return undefined; });
    signal?.throwIfAborted(); assertCurrent();
    return principal ? { fingerprint: subscriptionFingerprint(audience, "openai-chatgpt", principal), assertCurrent } : undefined;
  }

  listManaged(backendId: string): readonly ProviderDescriptor[] {
    this.#assertInitialized();
    return [...this.#entries.values()].filter((entry) => entry.backendId === backendId).map((entry) => this.#descriptor(entry, undefined));
  }

  /** Present existing routes with the local owner's display metadata while retaining the actual Provider configuration. */
  modelCatalogDisplay(owner: LocalModelCatalogSettings, backendId: string, backend: string | undefined, providerId: string, modelId: string) {
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    if (!entry) {
      const native = backendId === this.#nativeBackendId ? this.#nativeEntries.get(providerId) : undefined;
      const publicProviderId = native?.runtimeProvider && providerId === "openai-codex" && (native.kind === "oauth" || native.kind === "subscription") ? "openai" : providerId;
      return owner.modelDisplay(backend, modelId, { publicProviderId });
    }
    const descriptor = { ...entry, credentialReferenceIds: [...Object.values(entry.credentialBindings),
      ...(entry.nativeCredentialReferenceId ? [entry.nativeCredentialReferenceId] : [])] };
    if (entry.kind === "managed" || isOwnedGgufProvider(descriptor)) return undefined;
    const managedOllama = isOwnedOllamaProvider(descriptor, entry.provider.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions");
    const model = entry.provider.models.find(row => row.id === modelId);
    const endpoint = model?.baseUrl ?? entry.provider.baseUrl;
    const explicit = managedOllama || !model ? undefined : {
      name: !model.discoveredMetadata || model.metadataOverrides?.includes("name") ? model.name : undefined,
      description: !model.discoveredMetadata || model.metadataOverrides?.includes("description") ? model.description : undefined
    };
    return owner.modelDisplay(backend, modelId, { publicProviderId: endpoint && publicProviderCatalogId(endpoint), managedOllama, explicit });
  }

  hasUserProviderConfiguration(): boolean {
    this.#assertInitialized();
    return [...this.#entries.values()].some(entry => entry.kind !== "managed");
  }

  hasConfiguredNativeApiKey(): boolean {
    this.#assertInitialized();
    return [...this.#nativeEntries.values()].some(entry => entry.kind === "api_key" && entry.credentialReferenceId !== undefined
      && this.#credentials.find(entry.credentialReferenceId)?.configured === true);
  }

  portableNativeCredentials() {
    this.#assertInitialized();
    return [...this.#nativeEntries.values()].filter(entry => entry.credentialReferenceId !== undefined
      && this.#credentials.find(entry.credentialReferenceId)?.configured === true)
      .sort((a, b) => a.providerId.localeCompare(b.providerId, "en")).slice(0, 64)
      .map(({ providerId, displayName, kind }) => ({ backendId: this.#nativeBackendId, providerId, displayName, kind }));
  }

  list(backendId?: string): readonly ProviderDescriptor[] {
    this.#assertInitialized();
    const managed = [...this.#entries.values()]
      .filter((entry) => backendId === undefined || entry.backendId === backendId)
      .map((entry) => this.#descriptor(entry, entry.backendId === this.#nativeBackendId ? this.#nativeEntries.get(entry.provider.id) : undefined));
    const native = [...this.#nativeEntries.values()]
      .filter((entry) => (backendId === undefined || backendId === this.#nativeBackendId)
        && entry.runtimeProvider !== undefined && !this.#entries.has(managedProviderKey(this.#nativeBackendId, entry.providerId)))
      .map((entry) => this.#nativeDescriptor(entry));
    return [...managed, ...native]
      .sort((left, right) => left.displayName.localeCompare(right.displayName, "en") || left.provider.id.localeCompare(right.provider.id, "en"))
      ;
  }

  get(backendId: string, providerId: string): ProviderDescriptor {
    this.#assertInitialized();
    const normalized = nonBlank(providerId, "Provider ID");
    const managed = this.#entries.get(managedProviderKey(backendId, normalized));
    const native = backendId === this.#nativeBackendId ? this.#nativeEntries.get(normalized) : undefined;
    if (managed !== undefined) return this.#descriptor(managed, native);
    if (native?.runtimeProvider !== undefined) return this.#nativeDescriptor(native);
    throw new Error("Provider does not exist.");
  }

  listConfigurations(): readonly ProviderConfigurationDescriptor[] {
    return this.#configurations(this.list());
  }

  canPreviewWithSavedApiKey(reference: string, origin: string): boolean {
    this.#assertInitialized();
    return this.#credentialOrigins.get(reference)?.has(origin) === true;
  }

  /** Resolve header values only for the original runtime and its saved catalog. */
  captureDraftHeaders(input: { backendId: string; providerId: string; revision: bigint;
    endpoint: string; modelsEndpoint?: string }) {
    this.#assertInitialized();
    const key = managedProviderKey(input.backendId, input.providerId);
    const entry = this.#entries.get(key);
    const currentRevision = () => {
      let revision = 0n;
      for (const runtime of this.#entries.values()) {
        if (runtime.provider.id === input.providerId && runtime.version > revision) revision = runtime.version;
      }
      return revision;
    };
    const invalid = () => new Error("The original Provider headers are unavailable.");
    if (!entry || entry.kind === "managed" || entry.provider.keyless || entry.nativeCredentialReferenceId
      || !entry.provider.headers || !Object.keys(entry.provider.headers).length
      || entry.provider.baseUrl?.trim() !== input.endpoint.trim()
      || (entry.modelsEndpoint?.trim() ?? "") !== (input.modelsEndpoint?.trim() ?? "")
      || entry.credentialOrigin !== new URL(input.endpoint).origin || currentRevision() !== input.revision) throw invalid();
    const bindings = Object.entries(entry.provider.headers).map(([name, source]) => {
      const reference = entry.credentialBindings[source.env];
      const credential = reference && this.#credentials.find(reference);
      if (!reference || !credential || !credential.configured
        || credential.kind !== "header_secret" && credential.kind !== "api_key") throw invalid();
      return { name, reference, generation: credential.generation };
    });
    const assertCurrent = () => {
      if (this.#entries.get(key) !== entry || currentRevision() !== input.revision || bindings.some(binding => {
        const credential = this.#credentials.find(binding.reference);
        return !credential?.configured || credential.generation !== binding.generation;
      })) throw invalid();
    };
    return {
      bindings, assertCurrent,
      headersOnly: entry.provider.apiKeyEnv === undefined,
      resolve: () => {
        assertCurrent();
        return Object.fromEntries(bindings.map(({ name, reference }) => [name, this.#credentials.resolve(reference)]));
      }
    };
  }

  listPortableConfigurations(): readonly ProviderConfigurationDescriptor[] {
    this.#assertInitialized();
    return this.#configurations([...this.#entries.values()].filter(entry => entry.kind !== "managed"
      && !this.#nativeEntries.has(entry.provider.id)).map(entry => this.#descriptor(entry)));
  }

  /** Captures only credentials owned by the exact custom runtime routes under review. */
  setupProviderCredentialAuthority(providerId: string) {
    this.#assertInitialized();
    const capture = () => {
      if (this.#nativeEntries.has(providerId)) return undefined;
      const entries = [...this.#entries.values()].filter(entry => entry.provider.id === providerId)
        .sort((a, b) => a.backendId.localeCompare(b.backendId, "en"));
      if (!entries.length || entries.length > 8) return undefined;
      const runtimes = [];
      let total = 0;
      for (const entry of entries) {
        const { provider, credentialBindings, credentialOrigin, modelsEndpoint, kind, backendId, version } = entry;
        if (kind !== "api_key" && kind !== "custom_endpoint" || entry.nativeCredentialReferenceId !== undefined || !provider.baseUrl
          || [provider.baseUrl, modelsEndpoint, ...provider.models.map(model => model.baseUrl)]
            .some(url => url !== undefined && !setupCredentialHttpsEndpoint(url))) return undefined;
        const apiKeyEnvironment = provider.apiKeyEnv;
        const headers = Object.entries(provider.headers ?? {}).map(([headerName, { env: environmentName }]) => ({ headerName, environmentName }))
          .sort((a, b) => a.headerName.localeCompare(b.headerName, "en"));
        const names = [...providerEnvironmentNames(provider)].sort((a, b) => a.localeCompare(b, "en"));
        total += names.length;
        if (total > 24 || names.length > 8 || headers.length > 8 || Object.keys(credentialBindings).length !== names.length
          || (provider.keyless ? names.length !== 0 || provider.authHeader === true : !names.length || credentialOrigin !== new URL(provider.baseUrl).origin)) {
          return undefined;
        }
        const slots = [];
        for (const environmentName of names) {
          const reference = credentialBindings[environmentName];
          const credential = reference && this.#credentials.find(reference);
          if (!reference || !credential || !credential.configured || credential.providerId !== undefined && credential.providerId !== providerId
            || (credential.kind !== "api_key" && credential.kind !== "header_secret")
            || (environmentName === apiKeyEnvironment && credential.kind !== "api_key")) return undefined;
          slots.push({ environmentName, reference, generation: credential.generation, kind: credential.kind,
            expiresAt: credential.expiresAt });
        }
        runtimes.push({ backendId, version, credentialOrigin, apiKeyEnvironment, headers, slots });
      }
      return total > 0 ? runtimes : undefined;
    };
    const selected = capture();
    if (!selected) return undefined;
    const witness = operationBodyHash(selected);
    const assertCurrent = () => {
      if (operationBodyHash(capture()) !== witness) throw new Error("The original Provider credential binding changed.");
    };
    return { witness, read: () => {
      assertCurrent();
      const result = selected.map(({ backendId, apiKeyEnvironment, headers, slots }) => ({
        backendId, apiKeyEnvironment, headers,
        secrets: slots.map(({ environmentName, reference, kind, expiresAt }) => {
          const value = this.#credentials.resolve(reference);
          if (!value || Buffer.byteLength(value, "utf8") > 16 * 1024) throw new Error("The Provider credential is outside the transfer limit.");
          validateHeaderValue("Authorization", value);
          return { environmentName, kind, value, expiresAt };
        })
      }));
      assertCurrent();
      return result;
    } };
  }

  #configurations(descriptors: readonly ProviderDescriptor[]): readonly ProviderConfigurationDescriptor[] {
    const grouped = new Map<string, ProviderDescriptor[]>();
    for (const runtime of descriptors) {
      const entries = grouped.get(runtime.provider.id) ?? [];
      entries.push(runtime);
      grouped.set(runtime.provider.id, entries);
    }
    return [...grouped].map(([providerId, runtimes]) => {
      const metadata = [...runtimes].sort((a, b) => a.version > b.version ? -1 : a.version < b.version ? 1 : 0)[0]!;
      return { providerId, displayName: metadata.displayName, kind: metadata.kind,
        enabled: metadata.enabled, version: metadata.version, updatedAt: metadata.updatedAt, runtimes,
        ...(this.#geminiImageConnection?.providerId === providerId ? { geminiImageBackendId: this.#geminiImageConnection.backendId } : {}) };
    });
  }

  /** Undefined uses the separate image key. Null means a selected chat key has been retired. */
  geminiImageChatCredential(): { readonly backendId: string; readonly providerId: string; readonly credential: CredentialDescriptor } | null | undefined {
    this.#assertInitialized();
    const connection = this.#geminiImageConnection;
    if (connection == null) return connection;
    const entry = this.#entries.get(managedProviderKey(connection.backendId, connection.providerId));
    if (entry?.enabled !== true || !this.#providerEnabled(connection.backendId, connection.providerId)
      || geminiChatCredentialReference(entry, entry.kind) !== connection.credentialReferenceId) return null;
    const credential = this.#credentials.find(connection.credentialReferenceId);
    if (credential?.configured !== true || credential.kind !== "api_key" || credential.generation !== connection.credentialGeneration) return null;
    return { backendId: connection.backendId, providerId: connection.providerId, credential };
  }

  async useStandaloneGeminiImageCredential(assertCurrent: () => void): Promise<void> {
    this.#assertInitialized();
    await this.#mutate(async () => {
      assertCurrent();
      const previous = this.#geminiImageConnection;
      if (previous === undefined) return;
      this.#geminiImageConnection = undefined;
      await this.#bumpAndPersist(() => { this.#geminiImageConnection = previous; });
    });
  }

  /** Keep original facts, never the draft's credentials, submitted values or projected defaults. */
  holdDraftCatalog(owner: PreviewOwner, source: DraftCatalogSource, models: readonly PiManagedModel[]): string {
    this.#assertInitialized();
    const facts = new Map(models.map(model => [model.id, model.discoveredMetadata!] as const));
    if (!facts.size) return "";
    let total = facts.size;
    for (const preview of this.#draftCatalogs.values()) total += preview.models.size;
    for (const [id, preview] of this.#draftCatalogs) {
      if (this.#draftCatalogs.size < 32 && total <= 40_000) break;
      this.#draftCatalogs.delete(id);
      total -= preview.models.size;
    }
    const id = randomUUID();
    this.#draftCatalogs.set(id, { ...source, id: owner.id, authKeyDigest: owner.authKeyDigest, models: facts });
    return id;
  }

  #selectedDraftModels(runtimes: readonly ManagedProviderRuntimeInput[], revision: bigint, owner: PreviewOwner, selections: readonly PreviewSelection[]) {
    const selected = new Map<PiManagedModel, PiManagedModel>();
    const invalid = () => new Error("The Provider preview changed. List available models again.");
    const byBackend = new Map(runtimes.map(runtime => [runtime.backendId, { runtime,
      models: new Map(runtime.provider.models.map(model => [model.id, model])) }]));
    const checked = new Set<string>();
    for (const { previewId, backendId, modelId } of selections) {
      const preview = this.#draftCatalogs.get(previewId);
      const target = byBackend.get(backendId);
      const model = target?.models.get(modelId);
      const discoveredMetadata = preview?.models.get(modelId);
      if (!preview || !target || !model || !discoveredMetadata || selected.has(model) || preview.backendId !== backendId) throw invalid();
      if (!checked.has(previewId)) {
        const { runtime } = target;
        const { provider } = runtime;
        const endpoint = provider.baseUrl && safeDiscoveryBaseUrl(provider.baseUrl);
        if (preview.id !== owner.id || preview.authKeyDigest !== owner.authKeyDigest
          || preview.instanceGeneration !== this.#store.getBackend(backendId).descriptor.instanceGeneration
          || preview.api !== provider.api || preview.keyless !== (provider.keyless === true) || !endpoint
          || comparableCatalogEndpoint(preview.endpoint) !== comparableCatalogEndpoint(endpoint.href)
          || preview.modelsEndpoint !== runtime.modelsEndpoint) throw invalid();
        const headers = preview.savedHeaders;
        if ((headers?.bindings.length ?? 0) !== Object.keys(provider.headers ?? {}).length
          || headers && (headers.providerId !== provider.id || headers.revision !== revision || headers.bindings.some(({ name, reference, generation }) => {
            const binding = provider.headers?.[name];
            const credential = this.#credentials.find(reference);
            return !binding || runtime.credentialBindings[binding.env] !== reference || !credential?.configured || credential.generation !== generation;
          }))) throw invalid();
        checked.add(previewId);
      }
      selected.set(model, materializeDiscoveredModel({ id: model.id, discoveredMetadata, metadataOverrides: [] }));
    }
    return selected;
  }

  async upsertConfiguration(input: {
    readonly providerId: string;
    readonly displayName: string;
    readonly kind: ProviderKind;
    readonly enabled: boolean;
    readonly expectedVersion: bigint;
    readonly runtimes: readonly ManagedProviderRuntimeInput[];
    readonly geminiImageBackendId?: string;
  }, options: { readonly stillActive?: () => boolean; readonly createOnly?: boolean; readonly commitCatalog?: (persist: () => void) => void;
    readonly preview?: { readonly owner: PreviewOwner; readonly selections: readonly PreviewSelection[] };
    /** After route, credential and revision checks, before publishing any catalog change. */
    readonly prepareRouteChange?: () => Promise<() => void> | undefined;
    readonly importedCredentialReferences?: readonly string[] } = {}): Promise<void> {
    this.#assertInitialized();
    validateProviderConfiguration(input, this.#now(), id => this.#catalogBackendKind(id));
    await this.#mutate(async () => {
      if (options.stillActive?.() === false) throw new Error("Provider mutation owner changed.");
      const existing = [...this.#entries].filter(([, entry]) => entry.provider.id === input.providerId);
      const revision = existing.reduce((maximum, [, entry]) => entry.version > maximum ? entry.version : maximum, 0n);
      if (options.createOnly && (input.expectedVersion !== 0n || existing.length || this.#nativeEntries.has(input.providerId))) {
        throw new Error("The receiving Provider identity is already configured or reserved.");
      }
      if (revision !== input.expectedVersion) throw new Error("Provider configuration changed concurrently.");
      const preview = options.preview;
      const selected = preview && this.#selectedDraftModels(input.runtimes, revision, preview.owner, preview.selections);
      this.#assertBindingOrigins(input.runtimes);
      for (const runtime of input.runtimes) {
        const previous = this.#entries.get(managedProviderKey(runtime.backendId, input.providerId));
        for (const [name, rawReference] of Object.entries(runtime.credentialBindings)) {
          const reference = normalizeReference(rawReference);
          if (previous?.credentialOrigin === runtime.credentialOrigin && previous.credentialBindings[name] === rawReference
            && (previous.provider.apiKeyEnv === name) === (runtime.provider.apiKeyEnv === name)) continue;
          const credential = options.importedCredentialReferences?.includes(reference)
            ? this.#credentials.find(reference) : this.#credentials.findUserCredential(reference);
          if (!credential?.configured || credential.providerId !== undefined && credential.providerId !== input.providerId
            || credential.kind !== "api_key" && (name === runtime.provider.apiKeyEnv || credential.kind !== "header_secret")) {
            throw new Error("The Provider credential does not match the authorized slot.");
          }
        }
      }
      const previousImageConnection = this.#geminiImageConnection;
      const requestedImageBackend = input.geminiImageBackendId;
      let imageConnection = previousImageConnection;
      if (requestedImageBackend === "") {
        if (imageConnection?.providerId === input.providerId) imageConnection = undefined;
      } else if (requestedImageBackend !== undefined) {
        const runtime = input.runtimes.find(item => item.backendId === requestedImageBackend);
        const reference = runtime === undefined ? undefined : geminiChatCredentialReference(runtime, input.kind);
        const credential = this.#credentials.list({ kind: "api_key" }).find(item => item.credentialReferenceId === reference);
        if (!input.enabled || credential?.configured !== true || (credential.providerId && credential.providerId !== input.providerId)) {
          throw new Error("Gemini image reuse requires the selected chat route's active Google AI Studio API key.");
        }
        imageConnection = { providerId: input.providerId, backendId: requestedImageBackend,
          credentialReferenceId: credential.credentialReferenceId, credentialGeneration: credential.generation };
      } else if (imageConnection?.providerId === input.providerId) {
        const selected = input.runtimes.find(runtime => runtime.backendId === previousImageConnection?.backendId);
        if (selected === undefined || geminiChatCredentialReference(selected, input.kind) !== imageConnection.credentialReferenceId) imageConnection = null;
      }
      const updatedAt = this.#now();
      const runtimes = input.runtimes.map(runtime => {
        const previous = existing.find(([, entry]) => entry.backendId === runtime.backendId)?.[1];
        const sameEndpoint = previous?.provider.baseUrl === runtime.provider.baseUrl && previous?.provider.api === runtime.provider.api;
        const sameSource = sameEndpoint && previous?.modelsEndpoint === runtime.modelsEndpoint;
        const sameRoute = sameEndpoint && previous?.requestPath === runtime.requestPath;
        const catalogPresetId = runtime.provider.catalogPresetId
          ?? (sameRoute ? previous?.provider.catalogPresetId : undefined);
        const previousModels = new Map(previous?.provider.models.map(model => [model.id, model] as const));
        const backend = runtime.provider.models.some(model => model.catalogInterfaceId || sameRoute && previousModels.get(model.id)?.catalogInterfaceId)
          ? this.#store.getBackend(runtime.backendId).descriptor : undefined;
        const nativeKind = backend === undefined ? runtime.backendId : this.#catalogBackendKind(runtime.backendId);
        const backendKind = isClaudeProviderBackend(nativeKind) ? "claude-code" : nativeKind;
        const declaredProvider = { ...runtime.provider, ...(catalogPresetId === undefined ? {} : { catalogPresetId }) };
        const declaredRuntime = { ...runtime, provider: declaredProvider };
        const provider = { ...declaredProvider, models: declaredProvider.models.map(model => {
          const prior = previousModels.get(model.id);
          const saved = saveDiscoveredModelConfiguration(selected?.get(model) ?? (sameSource ? prior : undefined), model);
          const base = declaredProvider.baseUrl ?? "";
          const priorEffective = sameRoute && previous && prior?.catalogInterfaceId
            ? resolveCatalogInterface(previous, prior, prior.catalogInterfaceId, backend, backendKind) : undefined;
          const legacySelection = sameRoute && catalogPresetId === previous?.provider.catalogPresetId
            && [prior, priorEffective].some(candidate => candidate !== undefined
              && comparableCatalogEndpoint(saved.baseUrl ?? base) === comparableCatalogEndpoint(candidate.baseUrl ?? base)
              && (saved.api ?? declaredProvider.api) === (candidate.api ?? declaredProvider.api)) ? prior?.catalogInterfaceId : undefined;
          const selection = model.catalogInterfaceId ?? legacySelection;
          if (!selection) {
            const { catalogInterfaceId: _cleared, ...manual } = saved;
            return manual;
          }
          const effective = resolveCatalogInterface(declaredRuntime, saved, selection, backend, backendKind);
          if (effective) return effective;
          if (selection === legacySelection) return { ...saved, catalogInterfaceId: selection };
          throw new Error("The requested model interface is unavailable on this Provider route.");
        }) };
        return { ...runtime, provider, supportsDeferredTools: this.#savedDeferredTools({ ...runtime, provider }, previous),
          upstreamListing: sameSource ? previous?.upstreamListing : undefined,
          glmRealtimeSource: sameSource && previous?.provider.catalogPresetId === catalogPresetId ? previous?.glmRealtimeSource : undefined };
      });
      if (selected) validateProviderConfiguration({ ...input, runtimes }, updatedAt, id => this.#catalogBackendKind(id));
      const preparing = options.prepareRouteChange?.();
      if (preparing) {
        const assertPrepared = await preparing;
        if (options.stillActive?.() === false) throw new Error("Provider mutation owner changed.");
        if (preview) this.#selectedDraftModels(input.runtimes, revision, preview.owner, preview.selections);
        assertPrepared();
      }
      for (const [key] of existing) { this.#entries.delete(key); this.#modelDiscoveries.delete(key); }
      for (const runtime of runtimes) {
        this.#entries.set(managedProviderKey(runtime.backendId, input.providerId), {
          ...structuredClone(runtime), displayName: input.displayName, kind: input.kind, enabled: input.enabled,
          version: revision === 0n ? BigInt(this.#generation) + 1n : revision + 1n, updatedAt, supportsLogin: false, supportsLogout: false, supportsRefresh: false
        });
      }
      this.#geminiImageConnection = imageConnection;
      await this.#bumpAndPersist(() => {
        for (const [key, entry] of this.#entries) if (entry.provider.id === input.providerId) this.#entries.delete(key);
        for (const [key, entry] of existing) this.#entries.set(key, entry);
        this.#geminiImageConnection = previousImageConnection;
      }, undefined, options.commitCatalog);
      for (const selection of preview?.selections ?? []) this.#draftCatalogs.delete(selection.previewId);
    });
  }

  /**
   * Resolve an explicitly catalogued model onto an OpenAI-compatible
   * `/embeddings` route. No endpoint is inferred from a Provider that did not
   * declare the model, and plaintext credentials remain inside Orchestrator.
   */
  resolveOpenAiEmbeddingRoute(modelId: string, selection?: Pick<OpenAiEmbeddingRoute, "backendId" | "providerId">): OpenAiEmbeddingRoute | undefined {
    this.#assertInitialized();
    const normalizedModelId = nonBlank(modelId, "Embedding model ID");
    const normalizedProviderId = selection === undefined ? undefined : nonBlank(selection.providerId, "Embedding Provider ID");
    const normalizedBackendId = selection === undefined ? undefined : nonBlank(selection.backendId, "Embedding Backend ID");
    const candidates = [...this.#entries.values()]
      .filter((entry) => entry.enabled)
      .filter((entry) => this.#providerEnabled(entry.backendId, entry.provider.id))
      .filter((entry) => this.#modelEnabled(entry.backendId, entry.provider.id, normalizedModelId))
      .filter((entry) => entry.provider.baseUrl !== undefined)
      .filter((entry) => entry.provider.models.some((model) => model.id === normalizedModelId))
      .filter((entry) => normalizedProviderId === undefined || entry.provider.id === normalizedProviderId)
      .filter((entry) => normalizedBackendId === undefined || entry.backendId === normalizedBackendId)
      .filter((entry) => safeEmbeddingBaseUrl(entry.provider.baseUrl!))
      .sort((left, right) => left.provider.id.localeCompare(right.provider.id, "en"));
    // The first selection requires one complete route. Later selections retain
    // both Backend and Provider; another runtime cannot take over its index.
    const eligible: OpenAiEmbeddingRoute[] = [];
    for (const entry of candidates) {
      const baseUrl = entry.provider.baseUrl;
      if (baseUrl === undefined) continue;
      const apiKeyEnvironment = entry.provider.apiKeyEnv;
      const generations = new Map<string, string>();
      let authorization: string | undefined;
      if (apiKeyEnvironment !== undefined) {
        const reference = entry.credentialBindings[apiKeyEnvironment];
        if (reference === undefined) continue;
        try {
          authorization = `Bearer ${this.#credentials.resolve(reference)}`;
          generations.set(reference, this.#credentials.find(reference)!.generation);
        } catch {
          continue;
        }
      } else if (entry.provider.keyless !== true && Object.keys(entry.provider.headers ?? {}).length === 0) {
        continue;
      }
      const headers: Record<string, string> = {};
      let complete = true;
      for (const [headerName, source] of Object.entries(entry.provider.headers ?? {})) {
        const reference = entry.credentialBindings[source.env];
        if (reference === undefined) {
          complete = false;
          break;
        }
        try {
          headers[headerName] = this.#credentials.resolve(reference);
          generations.set(reference, this.#credentials.find(reference)!.generation);
        } catch {
          complete = false;
          break;
        }
      }
      if (!complete) continue;
      const endpointBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
      const endpoint = new URL("embeddings", endpointBase).toString();
      const generationId = createHash("sha256")
        .update(JSON.stringify([entry.backendId, entry.provider.id, entry.version.toString(10), normalizedModelId, endpoint,
          [...generations].sort(([left], [right]) => left.localeCompare(right, "en"))]))
        .digest("hex");
      eligible.push({
        backendId: entry.backendId,
        providerId: entry.provider.id,
        generationId,
        modelId: normalizedModelId,
        endpoint,
        ...(authorization === undefined ? {} : { authorization }),
        headers
      });
    }
    return eligible.length === 1 ? eligible[0] : undefined;
  }

  /** Includes disabled models for access settings. Do not merge this directory
   * into the saved Provider, the Pi chat registry or the general speech list. */
  tokenHubMediaModels(backendId: string, providerId: string): readonly TokenHubMediaModel[] {
    this.#assertInitialized();
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    if (!entry || backendId !== this.#nativeBackendId || this.#nativeEntries.has(providerId)
      || (entry.kind !== "api_key" && entry.kind !== "custom_endpoint") || entry.nativeCredentialReferenceId
      || entry.provider.catalogPresetId !== "tencent-tokenhub" || entry.provider.api !== "openai-completions"
      || entry.provider.baseUrl?.replace(/\/+$/u, "") !== TOKENHUB_MEDIA_ORIGIN + "/v1"
      || entry.requestPath || entry.credentialOrigin !== TOKENHUB_MEDIA_ORIGIN || entry.provider.keyless
      || !entry.provider.apiKeyEnv || !entry.credentialBindings[entry.provider.apiKeyEnv]) return [];
    return tokenHubMediaDirectory(entry.provider.models.map(model => model.id));
  }

  /** Tool snapshots and dispatch guards need no chat descriptors, native
   * account metadata or unrelated provider credentials. */
  listTokenHubMediaRoutes(): readonly TokenHubMediaIdentity[] {
    this.#assertInitialized();
    const routes: TokenHubMediaIdentity[] = [];
    for (const { backendId, provider } of this.#entries.values()) {
      if (backendId !== this.#nativeBackendId || provider.catalogPresetId !== "tencent-tokenhub") continue;
      for (const model of this.tokenHubMediaModels(backendId, provider.id)) {
        const route = this.describeTokenHubMediaRoute(backendId, provider.id, model.id, model.purpose);
        if (route) routes.push(route);
      }
    }
    return routes;
  }

  describeTokenHubMediaRoute(backendId: string, providerId: string, modelId: string, purpose: TokenHubMediaPurpose): TokenHubMediaIdentity | undefined {
    const model = this.tokenHubMediaModels(backendId, providerId).find(item => item.id === modelId && item.purpose === purpose);
    if (!model || !this.#providerEnabled(backendId, providerId) || !this.#modelEnabled(backendId, providerId, modelId)) return;
    const entry = this.#entries.get(managedProviderKey(backendId, providerId))!;
    if (!entry.enabled || entry.error) return;
    const credential = this.#credentials.find(entry.credentialBindings[entry.provider.apiKeyEnv!]!);
    if (!credential?.configured || credential.kind !== "api_key") return;
    const supportsImages = model.supportsImages && this.#modelImageInputOverride?.(backendId, providerId, modelId) !== false;
    const generationId = createHash("sha256").update(JSON.stringify([
      TOKENHUB_MEDIA_CAPABILITY, backendId, providerId, modelId, purpose, entry.version.toString(), credential.generation, supportsImages
    ])).digest("hex");
    return { backendId, providerId, model: { ...model, supportsImages }, generationId };
  }

  /** Resolve only the original API key at dispatch. Never forward chat headers,
   * model-specific endpoints or native account credentials to media requests. */
  resolveTokenHubMediaAuthorization(route: TokenHubMediaIdentity): string | undefined {
    const { backendId, providerId, model, generationId } = route;
    const current = this.describeTokenHubMediaRoute(backendId, providerId, model.id, model.purpose);
    if (!current || current.generationId !== generationId) return;
    const entry = this.#entries.get(managedProviderKey(backendId, providerId))!;
    try {
      return "Bearer " + this.#credentials.resolve(entry.credentialBindings[entry.provider.apiKeyEnv!]!);
    } catch { return; }
  }

  /** Resolve one exact, catalogued inference route. Unlike embedding routing,
   * this never guesses among Providers: both IDs are an explicit owner or
   * Session selection. Native OAuth routes stay inside Pi and are therefore
   * intentionally unavailable to this independent Orchestrator one-shot channel. */
  hasInferenceModel(
    backendId: string,
    providerId: string,
    modelId: string,
    options: ProviderInferenceOptions = {}
  ): boolean {
    this.#assertInitialized();
    const normalizedProviderId = nonBlank(providerId, "Inference Provider ID");
    const normalizedModelId = nonBlank(modelId, "Inference model ID");
    const entry = this.#entries.get(managedProviderKey(backendId, normalizedProviderId));
    if (
      entry === undefined
      || !entry.enabled
      || !this.#providerEnabled(backendId, normalizedProviderId)
      || !this.#modelEnabled(backendId, normalizedProviderId, normalizedModelId)
      || entry.provider.baseUrl === undefined
    ) return false;
    const configured = entry.provider.models.find((candidate) => candidate.id === normalizedModelId);
    if (configured === undefined) return false;
    const resolved = this.#resolveSessionModel(entry, configured, options);
    const model = resolved?.model;
    if (!model || !inferenceModelMatchesPurpose(model, options.purpose)) return false;
    const api = model.api ?? entry.provider.api;
    if (api !== "anthropic-messages" && api !== "openai-responses" && api !== "openai-completions") return false;
    if (options.requireImages === true && !(this.#modelImageInputOverride?.(backendId, normalizedProviderId, normalizedModelId) ?? model.input?.includes("image"))) return false;
    if (options.purpose === "audio_realtime") return (entry.kind === "custom_endpoint" || entry.kind === "api_key")
      && !!entry.provider.apiKeyEnv && !entry.provider.keyless && !entry.nativeCredentialReferenceId
      && realtimeModelAllowed(model, entry.provider.baseUrl, entry.credentialOrigin, {
        preset: entry.provider.catalogPresetId, verified: model.id === GLM_REALTIME_MODEL && !!entry.glmRealtimeSource && entry.glmRealtimeSource === this.#withdrawalSource(entry)
      });
    if (options.purpose === "xai_video") {
      if (entry.kind !== "api_key" && entry.kind !== "custom_endpoint" && entry.kind !== "local_keyless") return false;
      const base = videoGenerationBaseUrl(entry.provider.baseUrl);
      if (base === undefined) return false;
      if (entry.provider.apiKeyEnv !== undefined) return new URL(base).origin === entry.credentialOrigin;
      return entry.provider.keyless === true && Object.keys(entry.provider.headers ?? {}).length === 0
        && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname);
    }
    return safeEmbeddingBaseUrl(entry.provider.baseUrl);
  }

  /** Keep dispatch fenced to its model while a billing/auth hold covers all models on the same key. */
  openAiKeyAccount(backendId: string, providerId: string, modelId: string): LocalOpenAiAccountIdentity | undefined {
    if (!this.hasManagedProvider(backendId, providerId)) return undefined;
    const descriptor = this.get(backendId, providerId);
    if (!isOfficialOpenAiKeyModel(descriptor, modelId)) return undefined;
    const generation = this.describeInferenceRoute(backendId, providerId, modelId)?.generationId;
    if (!generation) return undefined;
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    const key = entry?.credentialBindings[descriptor.provider.apiKeyEnv!];
    if (!entry || !key) return undefined;
    const bindings = [key, ...Object.values(entry.provider.headers ?? {}).map(item => entry.credentialBindings[item.env]!)];
    const credentials = bindings.map(ref => this.#credentials.find(ref)?.generation);
    if (credentials.some(value => !value)) return undefined;
    const holdGeneration = credentials.length === 1 ? credentials[0]!
      : createHash("sha256").update(JSON.stringify(credentials)).digest("hex");
    const stored = this.#store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey(backendId, providerId));
    // Older holds used the failing route's generation. Only honor them while that exact route still exists.
    if (stored && !currentProviderCredentialHold(stored.value, holdGeneration)) {
      for (const candidate of descriptor.provider.models) {
        if (!isOfficialOpenAiKeyModel(descriptor, candidate.id)) continue;
        const previous = this.describeInferenceRoute(backendId, providerId, candidate.id)?.generationId;
        if (previous && currentProviderCredentialHold(stored.value, previous)) return { kind: "key", generation, holdGeneration: previous };
      }
    }
    const cooldown = this.#keyCooldowns.get(managedProviderKey(backendId, providerId));
    return { kind: "key", generation, holdGeneration,
      ...(cooldown && cooldown.credential === holdGeneration && cooldown.until > Date.now() ? { retryAt: cooldown.until } : {}) };
  }

  /** Only the service's own official, credential-bound Responses route may report this observation. */
  observeKeyRejection(route: ProviderInferenceRoute, cause: ProviderCredentialHoldKind | "RATE_LIMITED", delayMs?: number): void {
    const { backendId, providerId, modelId } = route;
    const account = this.openAiKeyAccount(backendId, providerId, modelId);
    if (!account?.holdGeneration || account.generation !== route.generationId) return;
    if (cause !== "RATE_LIMITED") {
      saveProviderCredentialHold(this.#store, backendId, providerId, account.holdGeneration, cause, Date.now());
      return;
    }
    this.#coolKey(backendId, providerId, account, delayMs);
  }

  #coolKey(backendId: string, providerId: string, account: LocalOpenAiAccountIdentity, delayMs?: number): void {
    const key = managedProviderKey(backendId, providerId);
    const now = Date.now();
    const until = delayMs === undefined ? account.retryAt ?? now + 30 * 60_000 : now + delayMs;
    this.#keyCooldowns.delete(key);
    if (this.#keyCooldowns.size >= 2048) this.#keyCooldowns.delete(this.#keyCooldowns.keys().next().value!);
    this.#keyCooldowns.set(key, { credential: account.holdGeneration ?? account.generation, until });
  }

  /** Describe readiness and all credential replacements without opening any secret. */
  describeInferenceRoute(backendId: string, providerId: string, modelId: string,
    options: ProviderInferenceOptions = {}): ProviderInferenceIdentity | undefined {
    const normalizedProviderId = nonBlank(providerId, "Inference Provider ID");
    const normalizedModelId = nonBlank(modelId, "Inference model ID");
    if (!this.hasInferenceModel(backendId, normalizedProviderId, normalizedModelId, options)) return undefined;
    const entry = this.#entries.get(managedProviderKey(backendId, normalizedProviderId))!;
    const saved = entry.provider.models.find(model => model.id === normalizedModelId)!;
    const resolved = this.#resolveSessionModel(entry, saved, options);
    if (resolved === undefined) return undefined;
    const projected = resolved.catalogProfileId !== undefined ? resolved.model : undefined;
    const references = new Set<string>();
    if (entry.provider.apiKeyEnv !== undefined) {
      const reference = entry.credentialBindings[entry.provider.apiKeyEnv];
      if (reference === undefined) return undefined;
      references.add(reference);
    } else if (entry.provider.keyless !== true && Object.keys(entry.provider.headers ?? {}).length === 0) {
      return undefined;
    }
    for (const source of Object.values(entry.provider.headers ?? {})) {
      const reference = entry.credentialBindings[source.env];
      if (reference === undefined) return undefined;
      references.add(reference);
    }
    const generations: string[] = [];
    for (const reference of [...references].sort()) {
      const credential = this.#credentials.find(reference);
      if (credential?.configured !== true) return undefined;
      generations.push(credential.generation);
    }
    const imageInput = this.#modelImageInputOverride?.(backendId, normalizedProviderId, normalizedModelId);
    return {
      generationId: createHash("sha256").update(JSON.stringify([
        backendId, entry.version.toString(), normalizedProviderId, normalizedModelId, generations,
        ...(imageInput === undefined ? [] : [imageInput]),
        ...(projected === undefined ? [] : [resolved.catalogProfileId, projected.api ?? entry.provider.api, projected.baseUrl ?? entry.provider.baseUrl])
      ])).digest("hex")
    };
  }

  /** Resolve a managed model for a session, honoring or persisting its pinned catalog interface. */
  resolveSessionModel(
    backendId: string,
    providerId: string,
    modelId: string,
    options: Pick<ProviderInferenceOptions, "sessionId" | "pinSessionInterface"> = {}
  ): PiManagedModel | undefined {
    this.#assertInitialized();
    const entry = this.#entries.get(managedProviderKey(backendId, nonBlank(providerId, "Inference Provider ID")));
    if (entry === undefined) return undefined;
    const configured = entry.provider.models.find((candidate) => candidate.id === nonBlank(modelId, "Inference model ID"));
    if (configured === undefined) return undefined;
    return this.#resolveSessionModel(entry, configured, options)?.model;
  }

  /** Clear all pinned catalog model interfaces owned by a deleted or reset session. */
  clearSessionModelInterfaces(sessionId: string): void {
    const id = sessionId.trim();
    if (!id) return;
    this.#store.deleteSetting("session", id, SESSION_MODEL_INTERFACES_SETTING_KEY);
  }

  resolveInferenceRoute(
    backendId: string,
    providerId: string,
    modelId: string,
    options: ProviderInferenceOptions = {}
  ): ProviderInferenceRoute | undefined {
    this.#assertInitialized();
    const normalizedProviderId = nonBlank(providerId, "Inference Provider ID");
    const normalizedModelId = nonBlank(modelId, "Inference model ID");
    const entry = this.#entries.get(managedProviderKey(backendId, normalizedProviderId));
    if (
      entry === undefined
      || !entry.enabled
      || !this.#providerEnabled(backendId, normalizedProviderId)
      || !this.#modelEnabled(backendId, normalizedProviderId, normalizedModelId)
      || entry.provider.baseUrl === undefined
    ) return undefined;
    const configured = entry.provider.models.find((candidate) => candidate.id === normalizedModelId);
    if (configured === undefined) return undefined;
    const resolved = this.#resolveSessionModel(entry, configured, options);
    const model = resolved?.model;
    if (!model || !inferenceModelMatchesPurpose(model, options.purpose)
      || options.purpose === "audio_realtime" && !this.hasInferenceModel(backendId, providerId, modelId, options)) return undefined;
    const api = model.api ?? entry.provider.api;
    if (api !== "anthropic-messages" && api !== "openai-responses" && api !== "openai-completions") return undefined;
    const supportsImages = this.#modelImageInputOverride?.(backendId, normalizedProviderId, normalizedModelId) ?? (model.input?.includes("image") === true);
    if (options.requireImages === true && !supportsImages) return undefined;
    const video = options.purpose === "xai_video";
    const glm = options.purpose === "audio_realtime" && modelId === GLM_REALTIME_MODEL && glmVoiceBase(entry.provider.baseUrl, entry.provider.catalogPresetId);
    const baseUrl = glm ? GLM_API_BASE : video ? videoGenerationBaseUrl(entry.provider.baseUrl) : model.baseUrl ?? entry.provider.baseUrl;
    if (baseUrl === undefined || !safeEmbeddingBaseUrl(baseUrl)) return undefined;

    let secret: string | undefined;
    if (entry.provider.apiKeyEnv !== undefined) {
      const reference = entry.credentialBindings[entry.provider.apiKeyEnv];
      if (reference === undefined) return undefined;
      try {
        secret = this.#credentials.resolve(reference);
      } catch {
        return undefined;
      }
    } else if (entry.provider.keyless !== true && Object.keys(entry.provider.headers ?? {}).length === 0) {
      return undefined;
    }
    const headers: Record<string, string> = {};
    for (const [headerName, source] of Object.entries(entry.provider.headers ?? {})) {
      if (video && VIDEO_CONNECTION_OMITTED_HEADERS.has(headerName.toLowerCase())) continue;
      if (glm && entry.provider.catalogPresetId === "zhipu-glm-cn") continue;
      const reference = entry.credentialBindings[source.env];
      if (reference === undefined) return undefined;
      try {
        headers[headerName] = this.#credentials.resolve(reference);
      } catch {
        return undefined;
      }
    }
    if (entry.requestPath === undefined && copilotModelsUrl(baseUrl)) Object.assign(headers, copilotClientHeaders(headers));
    let authorization: string | undefined;
    if (secret !== undefined) {
      // Older Zen wizard entries saved the Chat authorization flag on the whole provider.
      const zenMessagesKey = entry.provider.catalogPresetId === "opencode" && entry.requestPath === undefined
        && /^https:\/\/opencode\.ai\/zen(?:\/v1)?\/?$/u.test(baseUrl);
      if (!video && api === "anthropic-messages" && (entry.provider.authHeader !== true || zenMessagesKey)) {
        headers["x-api-key"] = secret;
        if (!Object.keys(headers).some((name) => name.toLowerCase() === "anthropic-version")) {
          headers["anthropic-version"] = "2023-06-01";
        }
      } else {
        authorization = `Bearer ${secret}`;
      }
    }
    const identity = this.describeInferenceRoute(backendId, providerId, modelId,
      options.pinSessionInterface ? { ...options, pinSessionInterface: false } : options);
    if (identity === undefined) return undefined;
    const generationId = identity.generationId;
    return {
      backendId,
      providerId: normalizedProviderId,
      generationId,
      modelId: normalizedModelId,
      api,
      baseUrl,
      ...(video || entry.requestPath === undefined ? {} : { requestPath: entry.requestPath }),
      ...(authorization === undefined ? {} : { authorization }),
      headers,
      supportsImages,
      ...(api === "openai-responses" && model.declaredInputModalities?.includes("audio") ? { supportsPromptAudio: true } : {})
    };
  }

  /** A running operation retains its admitted configuration while the exact
   * credentials it captured remain valid. Catalog visibility/admission is a
   * separate check and must not terminate an already accepted response. */
  captureInferenceCredentialAuthority(route: ProviderInferenceRoute): () => void {
    const entry = this.#require(route.backendId, route.providerId);
    if (this.describeInferenceRoute(route.backendId, route.providerId, route.modelId)?.generationId !== route.generationId) {
      throw new Error("The inference route is unavailable.");
    }
    const references = new Set<string>();
    if (entry.provider.apiKeyEnv !== undefined) references.add(entry.credentialBindings[entry.provider.apiKeyEnv]!);
    for (const source of Object.values(entry.provider.headers ?? {})) references.add(entry.credentialBindings[source.env]!);
    const credentials = [...references].map(reference => {
      const credential = this.#credentials.find(reference);
      if (!credential?.configured) throw new Error("The inference credential is unavailable.");
      return { reference, generation: credential.generation };
    });
    return () => {
      this.#assertInitialized();
      for (const original of credentials) {
        const current = this.#credentials.find(original.reference);
        if (!current?.configured || current.generation !== original.generation) throw new Error("The original inference credential was revoked or replaced.");
      }
    };
  }

  /** Content-free capability check used by Settings projection. */
  hasInferenceRoute(options: { readonly requireImages?: boolean } = {}): boolean {
    this.#assertInitialized();
    for (const entry of this.#entries.values()) {
      for (const model of entry.provider.models) {
        if (this.resolveInferenceRoute(entry.backendId, entry.provider.id, model.id, options) !== undefined) return true;
      }
    }
    return false;
  }

  async upsert(
    input: Omit<ManagedProviderEntry, "version" | "updatedAt" | "nativeCredentialReferenceId"> & { readonly expectedVersion?: bigint },
    options: { readonly stillActive?: () => boolean } = {}
  ): Promise<ProviderDescriptor> {
    this.#assertInitialized();
    validateProviderEntry({ ...input, version: 1n, updatedAt: this.#now() }, this.#catalogBackendKind(input.backendId));
    return this.#mutate(async () => {
      if (options.stillActive?.() === false) throw new Error("Provider mutation owner changed.");
      const key = managedProviderKey(input.backendId, input.provider.id);
      const existing = this.#entries.get(key);
      if (input.expectedVersion !== undefined && (existing?.version ?? 0n) !== input.expectedVersion) {
        throw new Error("Provider catalog entry changed concurrently.");
      }
      this.#assertBindingOrigins([input]);
      const next: ManagedProviderEntry = {
        ...input,
        supportsDeferredTools: this.#savedDeferredTools(input, existing),
        credentialBindings: { ...input.credentialBindings },
        upstreamListing: existing?.upstreamListing,
        glmRealtimeSource: existing?.provider.catalogPresetId === input.provider.catalogPresetId
          && existing?.credentialOrigin === input.credentialOrigin ? existing?.glmRealtimeSource : undefined,
        ...(existing?.nativeCredentialReferenceId === undefined
          ? {}
          : { nativeCredentialReferenceId: existing.nativeCredentialReferenceId }),
        version: existing === undefined ? BigInt(this.#generation) + 1n : existing.version + 1n,
        updatedAt: this.#now()
      };
      this.#modelDiscoveries.delete(key);
      this.#entries.set(key, next);
      await this.#bumpAndPersist(existing === undefined
        ? () => this.#entries.delete(key)
        : () => this.#entries.set(key, existing));
      return this.#descriptor(next);
    });
  }

  canDiscoverProviderModels(backendId: string, providerId: string): boolean {
    this.#assertInitialized();
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    return entry?.enabled === true && entry.provider.baseUrl !== undefined;
  }

  async discoverProviderModels(
    backendId: string,
    providerId: string,
    fetchImpl: typeof fetch = fetch,
    assertAuthorityCurrent?: () => void,
    reviewOwner?: string
  ): Promise<ProviderModelDiscoveryResult> {
    this.#assertInitialized();
    const normalized = managedProviderKey(backendId, providerId);
    const captured = this.#entries.get(normalized);
    if (captured?.enabled !== true || captured.provider.baseUrl === undefined) {
      throw new ProviderModelDiscoveryError("unsafe_endpoint");
    }
    assertAuthorityCurrent?.();
    const discovery: { review?: HeldProviderModelReview } = {};
    this.#modelDiscoveries.set(normalized, discovery);
    const credentialGenerations = [...new Set(Object.values(captured.credentialBindings))]
      .map(reference => ({ reference, generation: this.#credentials.find(reference)?.generation }));
    const source = this.#withdrawalSource(captured);
    try {
      const spec = this.#modelDiscoverySpec(captured);
      const assertCurrent = () => {
        assertAuthorityCurrent?.();
        const current = this.#entries.get(normalized);
        if (current?.enabled !== true || current.version !== captured.version || this.#modelDiscoveries.get(normalized) !== discovery
          || (captured.provider.keyless && source !== this.#withdrawalSource(current)))
          throw new Error("Provider configuration changed during model catalog refresh.");
        if (credentialGenerations.some(({ reference, generation }) => {
          const credential = this.#credentials.find(reference);
          return credential?.configured !== true || credential.generation !== generation;
        })) throw new Error("Provider credentials changed during model catalog refresh.");
      };
      const { models: discovered, listedIds, complete, protocolFiltered, emptyAllowed, glmAccess, directoryFailure } = await discoverVoiceCatalog({ ...spec, includeNonChat: true }, fetchImpl,
        captured.provider.catalogPresetId, source && captured.credentialOrigin === new URL(GLM_API_BASE).origin ? this.#realtimeDial : undefined, assertCurrent);
      const result = await this.#mutate(async () => {
        assertCurrent();
        const current = this.#entries.get(normalized)!;
        const glmRealtimeSource = glmAccess === "available" ? source : glmAccess === "unavailable" ? undefined : current.glmRealtimeSource;
        const customPiApi = current.backendId === this.#nativeBackendId && current.kind === "custom_endpoint"
          ? current.provider.api
          : undefined;
        const updates = new Map(discovered.map(model => [model.id, model]));
        const known = new Set(current.provider.models.map(model => model.id));
        const managedTokenPrices = current.kind === "api_key"
          && (current.provider.api === "openai-responses" || current.provider.api === "openai-completions" || current.provider.api === "anthropic-messages")
          && current.nativeCredentialReferenceId === undefined && Object.keys(current.credentialBindings).length > 0
          && this.#store.listBackends().some(({ descriptor }) => descriptor.id === current.backendId
            && (descriptor.adapterKind === "codex" || descriptor.adapterKind === "claude-code" || descriptor.adapterKind === "claude-agent-sdk-stdio"));
        const magpieBaseUrl = current.backendId === this.#nativeBackendId ? spec.baseUrl : undefined;
        const additions = discovered.filter(model => !known.has(model.id))
          .map(model => discoveredManagedModel(model, customPiApi, managedTokenPrices ? model.tokenQuote : undefined, magpieBaseUrl))
          .filter(model => isManagedChatModel(model) || isManagedSpeechModel(model) || realtimeModelAllowed(model, spec.baseUrl, current.credentialOrigin,
          { preset: current.provider.catalogPresetId, verified: glmAccess === "available" }));
        const updatedModelIds: string[] = [];
        const retained = current.provider.models.map(model => {
          const update = updates.get(model.id);
          if (!update && !(complete && model.discoveredMetadata?.magpieBaseUrl)) return model;
          const next = refreshDiscoveredModel(model, { ...update?.metadata,
            magpieBaseUrl: update?.magpie ? magpieBaseUrl : undefined,
            ...(managedTokenPrices && update && (complete || update.tokenQuote) ? { tokenQuote: update.tokenQuote } : {}),
            ...(update?.contextWindow === undefined ? {} : { contextWindow: update.contextWindow }) });
          if (JSON.stringify(next) !== JSON.stringify(model)) updatedModelIds.push(model.id);
          return next;
        });
        const models = [...additions, ...retained];
        const prior = new Set(source !== undefined && current.upstreamListing?.source === source ? current.upstreamListing.modelIds : []);
        const tracked = source === undefined ? [] : models.filter(model => eligibleForWithdrawal(current, model)
          && (prior.has(model.id) || listedIds.has(model.id)));
        const candidates = complete && reviewOwner !== undefined && source !== undefined
          ? tracked.filter(model => !listedIds.has(model.id))
          : [];
        if (discovered.length === 0 && !protocolFiltered && !emptyAllowed && glmAccess !== "unavailable" && (listedIds.size > 0 || candidates.length === 0)) throw new ProviderModelDiscoveryError("invalid_response");
        const upstreamListing = tracked.length > 0 ? { source: source!, modelIds: tracked.map(model => model.id).sort() } : undefined;
        const changed = additions.length > 0 || updatedModelIds.length > 0
          || JSON.stringify(upstreamListing) !== JSON.stringify(current.upstreamListing) || glmRealtimeSource !== current.glmRealtimeSource;
        assertAuthorityCurrent?.();
        if (changed) {
          const next: ManagedProviderEntry = { ...current, provider: { ...current.provider, models },
            upstreamListing, glmRealtimeSource, version: current.version + 1n, updatedAt: this.#now() };
          validateProviderEntry(next, this.#catalogBackendKind(next.backendId));
          this.#entries.set(normalized, next);
          await this.#bumpAndPersist(() => this.#entries.set(normalized, current));
        }
        if (candidates.length > 0 && this.#modelDiscoveries.get(normalized) === discovery) {
          discovery.review = { owner: reviewOwner!, source: source!, version: this.#entries.get(normalized)!.version,
            review: { reviewId: randomUUID(), backendId, providerId, providerName: current.displayName,
              suspicious: listedIds.size === 0 || candidates.length * 2 >= tracked.length,
              models: candidates.map(model => ({ modelId: model.id, displayName: model.name || model.id })) } };
        }
        return {
          providerId,
          addedModelIds: additions.map((model) => model.id),
          updatedModelIds,
          modelCount: models.length,
          ...(discovery.review ? { withdrawalReview: discovery.review.review } : {})
        };
      });
      if (directoryFailure) throw directoryFailure.error;
      return result;
    } finally {
      if (discovery.review === undefined && this.#modelDiscoveries.get(normalized) === discovery) this.#modelDiscoveries.delete(normalized);
    }
  }

  async confirmModelWithdrawals(input: {
    readonly backendId: string; readonly providerId: string; readonly reviewId: string; readonly modelIds: readonly string[];
  }, owner: string, assertAuthorityCurrent: () => void): Promise<void> {
    this.#assertInitialized();
    const key = managedProviderKey(input.backendId, input.providerId);
    await this.#mutate(async () => {
      assertAuthorityCurrent();
      const held = this.#modelDiscoveries.get(key)?.review;
      const current = this.#entries.get(key);
      if (!held || !current || held.owner !== owner || held.review.reviewId !== input.reviewId || held.version !== current.version
        || held.source !== this.#withdrawalSource(current)) throw new Error("The provider catalog changed. Refresh it and review the missing models again.");
      const selected = new Set(input.modelIds);
      const reviewed = new Set(held.review.models.map(model => model.modelId));
      if (selected.size === 0 || selected.size !== input.modelIds.length || [...selected].some(id => !reviewed.has(id))) {
        throw new Error("Select models from the current withdrawal review.");
      }
      const models = current.provider.models.filter(model => !selected.has(model.id));
      const modelIds = current.upstreamListing!.modelIds.filter(id => !selected.has(id));
      const next: ManagedProviderEntry = { ...current,
        upstreamListing: modelIds.length ? { source: held.source, modelIds } : undefined,
        provider: { ...current.provider, models }, version: current.version + 1n, updatedAt: this.#now() };
      validateProviderEntry(next, this.#catalogBackendKind(next.backendId));
      this.#entries.set(key, next);
      await this.#bumpAndPersist(() => this.#entries.set(key, current));
      if (this.#modelDiscoveries.get(key)?.review === held) this.#modelDiscoveries.delete(key);
    });
  }

  #withdrawalSource(entry: ManagedProviderEntry): string | undefined {
    if (entry.nativeCredentialReferenceId !== undefined || entry.provider.baseUrl === undefined) return undefined;
    if (entry.provider.keyless) {
      // A review belongs to one Backend. A mixed or changed route set cannot vouch for a local catalog.
      const routes = [...this.#entries.values()].filter(item => item.provider.id === entry.provider.id)
        .sort((a, b) => a.backendId.localeCompare(b.backendId, "en"));
      if (!routes.length || !routes.every(isKeylessLoopbackCatalog)) return undefined;
      return createHash("sha256").update(JSON.stringify([
        "local_keyless", entry.provider.id, entry.backendId, routes.map(route => [
          route.backendId, route.kind, route.provider.baseUrl, route.provider.api, route.modelsEndpoint, route.requestPath
        ])
      ])).digest("hex");
    }
    if (entry.kind !== "api_key" && entry.kind !== "custom_endpoint") return undefined;
    const bindings = Object.entries(entry.credentialBindings).sort(([a], [b]) => a.localeCompare(b, "en"));
    if (bindings.length === 0) return undefined;
    const generations = bindings.map(([name, reference]) => {
      const credential = this.#credentials.find(reference);
      return [name, reference, credential?.configured === true ? credential.generation : undefined];
    });
    if (generations.some(([, , generation]) => generation === undefined)) return undefined;
    return createHash("sha256").update(JSON.stringify([
      entry.kind, entry.provider.baseUrl, entry.provider.api, entry.modelsEndpoint, entry.requestPath, entry.provider.apiKeyEnv,
      entry.provider.authHeader, Object.entries(entry.provider.headers ?? {}).sort(([a], [b]) => a.localeCompare(b, "en")), generations
    ])).digest("hex");
  }

  async delete(providerId: string, options: { readonly stillActive?: () => boolean; readonly expectedVersion?: bigint;
    readonly prepareRouteChange?: () => Promise<() => void> | undefined } = {}): Promise<boolean> {
    this.#assertInitialized();
    return this.#mutate(async () => {
      if (options.stillActive?.() === false) throw new Error("Provider mutation owner changed.");
      const existing = [...this.#entries].filter(([, entry]) => entry.provider.id === providerId);
      const revision = existing.reduce((maximum, [, entry]) => entry.version > maximum ? entry.version : maximum, 0n);
      if (options.expectedVersion !== undefined && revision !== options.expectedVersion) throw new Error("Provider configuration changed concurrently.");
      if (existing.length === 0) return false;
      const preparing = options.prepareRouteChange?.();
      if (preparing) {
        const assertPrepared = await preparing;
        if (options.stillActive?.() === false) throw new Error("Provider mutation owner changed.");
        assertPrepared();
      }
      const previousImageConnection = this.#geminiImageConnection;
      if (previousImageConnection?.providerId === providerId) this.#geminiImageConnection = null;
      for (const [key] of existing) this.#entries.delete(key);
      await this.#bumpAndPersist(() => {
        for (const [key, entry] of existing) this.#entries.set(key, entry);
        this.#geminiImageConnection = previousImageConnection;
      }, () => this.#clearModelCompaction?.(providerId));
      for (const [key] of existing) this.#modelDiscoveries.delete(key);
      return true;
    });
  }


  /**
   * Supervisor-only write path for Pi's complete, type-tagged OAuth object.
   * The serialized value is sealed by CredentialManager and never enters the
   * OperationalStore provider catalog.
   */
  async writeNativeCredential(input: {
    readonly providerId: string;
    readonly serializedCredential: string;
    readonly expiresAt?: number;
    readonly expectedCatalogGeneration?: number;
  }): Promise<NativePiAuthPersistResult & { readonly descriptor: CredentialDescriptor }> {
    this.#assertInitialized();
    const parsed = parseNativePiCredential(input.serializedCredential);
    const credentialExpiry = parsed.type === "oauth" ? parsed.expires : undefined;
    if (credentialExpiry !== input.expiresAt) throw new Error("Native Provider credential expiry is inconsistent.");
    return this.#mutate(async () => {
      if (input.expectedCatalogGeneration !== undefined && input.expectedCatalogGeneration !== this.#generation) {
        throw new ProviderAuthGenerationConflictError(input.expectedCatalogGeneration, this.#generation);
      }
      const entry = this.#requireNative(input.providerId);
      if (entry.runtimeProvider === undefined) throw new ProviderAuthUnsupportedError("Pi native Provider auth is unavailable in this runtime.");
      if (parsed.type === "oauth" ? entry.kind !== "oauth" && entry.kind !== "subscription" : entry.kind !== "api_key") {
        throw new ProviderAuthUnsupportedError("The native credential type does not match this Pi Provider.");
      }
      if (input.expiresAt !== undefined && input.expiresAt <= this.#now()) throw new Error("Native Provider credential expiry must be in the future.");
      const reference = entry.credentialReferenceId ?? nativeCredentialReference(input.providerId);
      const existing = this.#credentials.find(reference);
      const kind: CredentialKind = parsed.type === "api_key"
        ? "api_key"
        : entry.kind === "subscription" ? "subscription" : "oauth";
      this.#credentials.reserveManagedSecret({ credentialReferenceId: reference, kind, providerId: input.providerId, nativePi: true });
      const previousSecret = existing && this.#credentials.resolveForRefresh(reference);
      const written = await this.#credentials.compareAndSetManagedSecret({
        credentialReferenceId: reference,
        expectedSecret: previousSecret,
        secret: input.serializedCredential,
        displayName: existing?.displayName ?? `${entry.displayName} native sign-in`,
        kind,
        providerId: input.providerId,
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt })
      });
      if (!written) throw new Error("Native Provider credential changed while sign-in was pending.");
      const credential = this.#credentials.find(reference)!;
      const updated: NativeProviderAuthEntry = {
        ...entry,
        credentialReferenceId: reference,
        version: entry.version + 1n,
        updatedAt: this.#now()
      };
      this.#nativeEntries.set(input.providerId, updated);
      try {
        await this.#bumpAndPersistNative(() => this.#nativeEntries.set(input.providerId, entry));
      } catch (error) {
        if (existing === undefined) {
          await this.#credentials.deleteManagedSecretIfCurrent(reference, input.serializedCredential).catch(() => undefined);
        } else {
          await this.#credentials.restoreManagedSecretExact({ credentialReferenceId: reference,
            expectedSecret: input.serializedCredential, secret: previousSecret!, displayName: existing.displayName,
            kind, providerId: input.providerId, expiresAt: existing.expiresAt }).catch(() => undefined);
        }
        throw error;
      }
      this.#authentication.delete(input.providerId);
      return {
        descriptor: credential,
        catalogGeneration: this.#generation,
        credentialReferenceId: credential.credentialReferenceId,
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt })
      };
    });
  }

  /** Returns sealed-vault plaintext only to the in-process Pi CredentialStore. */
  readNativeCredential(providerId: string): { readonly serializedCredential: string; readonly descriptor: CredentialDescriptor } | undefined {
    this.#assertInitialized();
    const normalizedProviderId = nonBlank(providerId, "Provider ID");
    const entry = this.#nativeEntries.get(normalizedProviderId);
    if (entry === undefined) return undefined;
    const reference = entry.credentialReferenceId;
    if (reference === undefined) return undefined;
    const credential = this.#credentials.find(reference);
    if (credential === undefined) return undefined;
    return {
      serializedCredential: this.#credentials.resolveForRefresh(reference),
      descriptor: credential
    };
  }

  async deleteNativeCredential(providerId: string): Promise<boolean> {
    this.#assertInitialized();
    return this.#mutate(async () => {
      const entry = this.#requireNative(providerId);
      const reference = entry.credentialReferenceId;
      if (reference === undefined) return false;
      const { credentialReferenceId: _removed, ...withoutCredential } = entry;
      const updated: NativeProviderAuthEntry = {
        ...withoutCredential,
        version: entry.version + 1n,
        updatedAt: this.#now()
      };
      this.#nativeEntries.set(providerId, updated);
      await this.#bumpAndPersistNative(() => this.#nativeEntries.set(providerId, entry));
      await this.#credentials.deleteManagedSecret(reference);
      this.#authentication.delete(providerId);
      return true;
    });
  }

  loadNativeAuth(input: {
    readonly providerIds: readonly string[];
    readonly expectedCatalogGeneration: number;
  }): NativePiAuthLoadResult {
    this.#assertInitialized();
    this.#assertCatalogGeneration(input.expectedCatalogGeneration);
    const credentials: Record<string, NativePiCredential> = {};
    const seen = new Set<string>();
    for (const rawProviderId of input.providerIds) {
      const providerId = nonBlank(rawProviderId, "Native Provider allowlist entry");
      if (seen.has(providerId)) throw new Error("Native Provider auth allowlist contains duplicates.");
      seen.add(providerId);
      const entry = this.#requireNative(providerId);
      if (entry.runtimeProvider === undefined) throw new ProviderAuthUnsupportedError("Pi native Provider auth is unavailable in this runtime.");
      if (entry.kind !== "api_key" && entry.kind !== "oauth" && entry.kind !== "subscription") {
        throw new ProviderAuthUnsupportedError("This Pi Provider is not eligible for native credential injection.");
      }
      const stored = this.readNativeCredential(providerId);
      if (stored !== undefined) credentials[providerId] = parseNativePiCredential(stored.serializedCredential);
    }
    this.#assertCatalogGeneration(input.expectedCatalogGeneration);
    return { catalogGeneration: this.#generation, credentials };
  }

  async persistNativeAuth(input: {
    readonly providerId: string;
    readonly credential: unknown;
    readonly expectedCatalogGeneration: number;
    /** In-process lease identity; never persisted or exposed through Connect. */
    readonly expectedAccountId?: string;
  }): Promise<NativePiAuthPersistResult> {
    const credential = validateNativePiCredential(input.credential);
    if (input.expectedAccountId !== undefined) {
      const identity = this.describeNativeAuthLease(input.providerId);
      if (!identity.authenticated || identity.accountId !== input.expectedAccountId) {
        throw new Error("Pi native Provider account identity changed before credential persistence.");
      }
      const current = this.readNativeCredential(input.providerId);
      if (current === undefined) throw new Error("Pi native Provider credential is unavailable.");
      assertLeasedNativeCredentialAccount(parseNativePiCredential(current.serializedCredential), credential);
    }
    const expiresAt = credential.type === "oauth" ? credential.expires : undefined;
    const result = await this.writeNativeCredential({
      providerId: input.providerId,
      serializedCredential: JSON.stringify(credential),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      expectedCatalogGeneration: input.expectedCatalogGeneration
    });
    return {
      catalogGeneration: result.catalogGeneration,
      credentialReferenceId: result.credentialReferenceId,
      ...(result.expiresAt === undefined ? {} : { expiresAt: result.expiresAt })
    };
  }

  /** Creates an input ticket bound to a single native OAuth flow prompt. */
  createNativeAuthInputTicket(input: {
    readonly flowId: string;
    readonly promptId: string;
    readonly connectionId: string;
    readonly maximumBytes?: number;
  }): {
    readonly credentialUploadTicketId: string;
    readonly expiresAt: number;
    readonly maximumBytes: number;
  } {
    this.#assertInitialized();
    return this.#credentials.createProviderLoginInputTicket(input);
  }

  /** Returns a prompt answer once, directly from the sealed in-memory upload ticket. */
  consumeNativeAuthInput(input: {
    readonly credentialUploadTicketId: string;
    readonly flowId: string;
    readonly promptId: string;
    readonly connectionId: string;
  }): string {
    this.#assertInitialized();
    return this.#credentials.consumeProviderLoginInput(input);
  }

  /** Accepts only pre-redacted, user-safe status text from the supervisor. */
  setNativeAuthenticationState(providerId: string, state: ProviderAuthenticationState, publicError?: string): void {
    this.#assertInitialized();
    this.get(this.#nativeBackendId, providerId);
    if (state === "authenticated") {
      this.#authentication.delete(providerId);
      return;
    }
    this.#authentication.set(providerId, {
      state,
      ...(publicError === undefined ? {} : { error: nonBlank(publicError, "Provider authentication error") })
    });
  }

  /** Captures the exact disabled managed entry a login is allowed to activate. */
  captureAuthenticatedProviderActivation(providerId: string): bigint | undefined {
    this.#assertInitialized();
    const current = this.#entries.get(managedProviderKey(this.#nativeBackendId, providerId));
    return current === undefined || current.enabled ? undefined : current.version;
  }

  /** Enables only the unchanged managed entry whose native credential was confirmed. */
  async activateAuthenticatedProvider(providerId: string, expectedVersion?: bigint): Promise<boolean> {
    this.#assertInitialized();
    const normalizedProviderId = nonBlank(providerId, "Provider ID");
    return this.#mutate(async () => {
      const native = this.#requireNative(normalizedProviderId);
      const reference = native.credentialReferenceId;
      if (reference === undefined || this.#credentials.find(reference) === undefined) {
        throw new Error("Native Provider credential was not persisted before activation.");
      }
      const key = managedProviderKey(this.#nativeBackendId, normalizedProviderId);
      const current = this.#entries.get(key);
      if (current === undefined || current.enabled || expectedVersion === undefined) return false;
      if (current.version !== expectedVersion) {
        throw new Error("Provider configuration changed while authentication was pending.");
      }
      const updated: ManagedProviderEntry = {
        ...current,
        enabled: true,
        version: current.version + 1n,
        updatedAt: this.#now()
      };
      this.#entries.set(key, updated);
      await this.#bumpAndPersist(() => this.#entries.set(key, current));
      return true;
    });
  }

  /** Remove only the runtime owned by the caller, retaining the other routes. */
  async deleteRuntime(backendId: string, providerId: string, options: {
    readonly expectedVersion: bigint; readonly stillActive?: () => boolean;
  }): Promise<boolean> {
    this.#assertInitialized();
    return this.#mutate(async () => {
      if (options.stillActive?.() === false) throw new Error("Provider mutation owner changed.");
      const key = managedProviderKey(backendId, providerId);
      const entry = this.#entries.get(key);
      if (entry === undefined) return false;
      if (entry.version !== options.expectedVersion) throw new Error("Provider configuration changed concurrently.");
      const previous = [...this.#entries].filter(([, runtime]) => runtime.provider.id === providerId);
      this.#entries.delete(key);
      const updatedAt = this.#now();
      for (const [runtimeKey, runtime] of previous) {
        if (runtimeKey !== key) this.#entries.set(runtimeKey, { ...runtime, version: entry.version + 1n, updatedAt });
      }
      await this.#bumpAndPersist(() => { for (const [runtimeKey, runtime] of previous) this.#entries.set(runtimeKey, runtime); });
      return true;
    });
  }

  async beginLogin(providerId: string, method: ProviderLoginFlow["method"]): Promise<ProviderLoginFlow> {
    this.#assertInitialized();
    const provider = this.get(this.#nativeBackendId, providerId);
    if (!provider.supportsLogin) throw new Error("Provider does not support login.");
    const handler = this.#loginHandlers[providerId];
    const native = handler === undefined && this.#nativeAuth?.canHandle(providerId) === true ? this.#nativeAuth : undefined;
    if (handler === undefined && native === undefined) throw new ProviderAuthUnsupportedError("Provider login is not implemented by the active Pi runtime.");
    this.#authentication.set(providerId, { state: "pending" });
    try {
      const flow = handler === undefined ? await native!.beginLogin(providerId, method) : await handler(method);
      if (flow.providerId !== providerId) throw new Error("Provider login handler returned a mismatched provider.");
      return flow;
    } catch (error) {
      this.#authentication.set(providerId, { state: "error", error: "Provider login could not be started." });
      if (error instanceof ProviderAuthUnsupportedError) throw error;
      throw new Error("Provider login could not be started.", { cause: safeError(error) });
    }
  }

  async refreshCredential(providerId: string): Promise<CredentialDescriptor> {
    this.#assertInitialized();
    const entry = this.get(this.#nativeBackendId, providerId);
    if (!entry.supportsRefresh) throw new Error("Provider does not support credential refresh.");
    const native = this.#nativeAuth?.canHandle(providerId) === true ? this.#nativeAuth : undefined;
    if (native === undefined) throw new ProviderAuthUnsupportedError("Provider refresh is not implemented by the active Pi runtime.");
    this.#authentication.set(providerId, { state: "refreshing" });
    try {
      await native.refreshCredential(providerId);
      this.#authentication.delete(providerId);
      const refreshedReference = this.#requireNative(providerId).credentialReferenceId;
      if (refreshedReference === undefined) throw new Error("Native Provider refresh did not retain a credential.");
      const refreshed = this.#credentials.find(refreshedReference);
      if (refreshed === undefined) throw new Error("Native Provider refresh credential is unavailable.");
      return refreshed;
    } catch (error) {
      this.#authentication.set(providerId, { state: "error", error: "Provider credential refresh failed." });
      if (error instanceof ProviderAuthUnsupportedError) throw error;
      throw new Error("Provider credential refresh failed.", { cause: safeError(error) });
    }
  }

  currentCatalogGeneration(): number {
    return this.generation;
  }

  describeAccountBalance(backendId: string, providerId: string): AccountBalanceIdentity | undefined {
    this.#assertInitialized();
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    const native = backendId === this.#nativeBackendId ? this.#nativeEntries.get(providerId) : undefined;
    const provider = entry?.provider ?? native?.runtimeProvider;
    if (!provider || provider.keyless || native && native.kind !== "api_key" || !native && entry?.kind !== "api_key" && entry?.kind !== "custom_endpoint") return undefined;
    const integration = accountBalanceIntegration(provider.baseUrl);
    if (!integration) return undefined;
    const nativeKey = native?.credentialReferenceId;
    const reference = nativeKey ?? (entry && provider.apiKeyEnv ? entry.credentialBindings[provider.apiKeyEnv] : undefined);
    const credential = reference ? this.#credentials.find(reference) : undefined;
    const usable = credential?.configured === true && credential.kind === "api_key";
    return { backendId, providerId, integration, native: nativeKey !== undefined,
      ...(usable ? { reference } : {}),
      key: JSON.stringify([backendId, providerId, this.#generation, entry?.version.toString(), native?.version.toString(), integration.endpoint, reference, credential?.generation, usable]) };
  }

  async useAccountBalanceCredential<T>(identity: AccountBalanceIdentity, operation: (key: string) => Promise<T>): Promise<T> {
    const assertCurrent = () => {
      if (!identity.reference || this.describeAccountBalance(identity.backendId, identity.providerId)?.key !== identity.key) throw new Error("The original Provider credential changed.");
    };
    assertCurrent();
    let key: string;
    if (identity.native) {
      const stored = this.readNativeCredential(identity.providerId);
      if (!stored) throw new Error("The Provider API key is unavailable.");
      const credential = parseNativePiCredential(stored.serializedCredential);
      if (credential.type !== "api_key" || !credential.key) throw new Error("The Provider API key is unavailable.");
      key = credential.key;
    } else key = this.#credentials.resolve(identity.reference!);
    assertCurrent(); const result = await operation(key); assertCurrent(); return result;
  }

  /** Non-secret, process-local identity used to fence native-auth leases. */
  describeNativeAuthLease(providerId: string): {
    readonly accountId: string;
    readonly authGeneration: string;
    readonly catalogGeneration: number;
    readonly authenticated: boolean;
  } {
    const normalizedProviderId = nonBlank(providerId, "Provider ID");
    const descriptor = this.get(this.#nativeBackendId, normalizedProviderId);
    const reference = this.#nativeEntries.get(normalizedProviderId)?.credentialReferenceId;
    const stored = reference === undefined ? undefined : this.readNativeCredential(normalizedProviderId);
    if (reference === undefined || stored === undefined || descriptor.authenticationState !== "authenticated") {
      return {
        accountId: "",
        authGeneration: descriptor.version.toString(10),
        catalogGeneration: this.#generation,
        authenticated: false
      };
    }
    const credential = parseNativePiCredential(stored.serializedCredential);
    const stableAccount = credential.type === "oauth" ? nativeOAuthAccountId(credential) : undefined;
    return {
      accountId: createHash("sha256")
        .update(normalizedProviderId, "utf8")
        .update("\u0000", "utf8")
        .update(stableAccount ?? reference, "utf8")
        .digest("hex"),
      authGeneration: descriptor.version.toString(10),
      catalogGeneration: this.#generation,
      authenticated: true
    };
  }

  /** Returns only non-secret fencing identity for the account-usage capability. */
  describeProviderAccountUsage(providerId: string): ProviderAccountUsageCredentialIdentity | undefined {
    this.#assertInitialized();
    const normalizedProviderId = nonBlank(providerId, "Provider ID");
    const native = this.#nativeEntries.get(normalizedProviderId);
    if (native?.accountUsageAvailable !== true || native.kind !== "subscription" || native.runtimeProvider === undefined) return undefined;
    const descriptor = this.get(this.#nativeBackendId, normalizedProviderId);
    if (descriptor.authenticationState !== "authenticated") return undefined;
    const reference = native.credentialReferenceId;
    if (reference === undefined) return undefined;
    const credential = this.#credentials.find(reference);
    if (credential === undefined || credential.kind !== "subscription" && credential.kind !== "oauth") return undefined;
    return {
      providerId: normalizedProviderId,
      catalogGeneration: this.#generation,
      providerGeneration: descriptor.version,
      authGeneration: `${reference}:${credential.updatedAt}`
    };
  }

  /**
   * Opens the sealed credential only inside the capability owner. Refresh data
   * is never passed to the caller, and a generation change discards the result.
   */
  async useProviderAccountUsageCredential<T>(
    identity: ProviderAccountUsageCredentialIdentity,
    operation: (credential: ProviderAccountUsageCredential) => Promise<T>
  ): Promise<T> {
    const before = this.describeProviderAccountUsage(identity.providerId);
    if (!sameProviderAccountUsageIdentity(before, identity)) throw new Error("Provider account usage credential generation is stale.");
    const stored = this.readNativeCredential(identity.providerId);
    if (stored === undefined) throw new Error("Provider account usage credential is unavailable.");
    const credential = parseNativePiCredential(stored.serializedCredential);
    if (credential.type !== "oauth") throw new Error("Provider account usage requires an OAuth credential.");
    const accountId = identity.providerId === "xai" ? undefined : credential["accountId"];
    if (identity.providerId !== "xai" && (typeof accountId !== "string" || accountId.length < 1 || accountId.length > 256
        || /[\u0000-\u001f\u007f]/u.test(accountId))) {
      throw new Error("Provider account usage identity is unavailable.");
    }
    const result = await operation({ accessToken: credential.access, ...(typeof accountId === "string" ? { accountId } : {}) });
    if (!sameProviderAccountUsageIdentity(this.describeProviderAccountUsage(identity.providerId), identity)) {
      throw new Error("Provider account usage credential generation changed during the request.");
    }
    return result;
  }

  async recoverProviderAccountUsageAuthorization(identity: ProviderAccountUsageCredentialIdentity): Promise<void> {
    if (!sameProviderAccountUsageIdentity(this.describeProviderAccountUsage(identity.providerId), identity)) return;
    await this.refreshCredential(identity.providerId);
  }

  async logout(providerId: string): Promise<ProviderDescriptor> {
    this.#assertInitialized();
    const entry = this.get(this.#nativeBackendId, providerId);
    if (!entry.supportsLogout) throw new Error("Provider does not support logout.");
    const nativeReference = this.#nativeEntries.get(providerId)?.credentialReferenceId;
    if (nativeReference !== undefined && this.#nativeAuth?.canHandle(providerId) === true) {
      try {
        await this.#nativeAuth.logout(providerId);
      } catch (error) {
        // Upstream Pi logout has no remote revoke hook. If its CredentialStore
        // already deleted the local token, local logout is nevertheless final.
        if (this.#nativeEntries.get(providerId)?.credentialReferenceId !== undefined) {
          throw new Error("Provider logout failed.", { cause: safeError(error) });
        }
      }
    } else if (nativeReference !== undefined) {
      await this.deleteNativeCredential(providerId);
    }
    const key = managedProviderKey(this.#nativeBackendId, providerId);
    const currentEntry = this.#entries.get(key);
    if (currentEntry !== undefined && Object.keys(currentEntry.credentialBindings).length > 0) {
      await this.#mutate(async () => {
        const current = this.#require(this.#nativeBackendId, providerId);
        const updated: ManagedProviderEntry = {
          ...current,
          credentialBindings: {},
          version: current.version + 1n,
          updatedAt: this.#now()
        };
        this.#entries.set(key, updated);
        await this.#bumpAndPersist(() => this.#entries.set(key, current));
      });
    }
    this.#authentication.delete(providerId);
    return this.get(this.#nativeBackendId, providerId);
  }

  /**
   * Disconnects credential bindings for a managed/custom provider on any
   * backend while retaining its endpoint, headers, and model configuration.
   */
  async logoutManaged(backendId: string, providerId: string, options: {
    readonly prepareRouteChange?: () => Promise<() => void> | undefined;
  } = {}): Promise<ProviderDescriptor> {
    this.#assertInitialized();
    const key = managedProviderKey(backendId, providerId);
    const currentEntry = this.#entries.get(key);
    if (currentEntry === undefined) throw new Error("Provider does not exist.");
    if (Object.keys(currentEntry.credentialBindings).length > 0) {
      await this.#mutate(async () => {
        const current = this.#require(backendId, providerId);
        const preparing = options.prepareRouteChange?.();
        if (preparing) (await preparing)();
        const updated: ManagedProviderEntry = {
          ...current,
          credentialBindings: {},
          version: current.version + 1n,
          updatedAt: this.#now()
        };
        this.#entries.set(key, updated);
        await this.#bumpAndPersist(() => this.#entries.set(key, current));
      });
    }
    if (backendId === this.#nativeBackendId) {
      this.#authentication.delete(providerId);
    }
    clearProviderCredentialHold(this.#store, backendId, providerId);
    return this.get(backendId, providerId);
  }

  /**
   * Runs a bounded live connectivity probe against a saved managed provider
   * using its stored credentials without exposing secret values to callers.
   */
  async testProviderConnection(
    backendId: string,
    providerId: string,
    modelId?: string,
    fetchImpl: typeof fetch = fetch,
    signal?: AbortSignal,
    assertCurrent?: () => void
  ): Promise<ProviderConnectionTestResult> {
    this.#assertInitialized();
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    if (entry === undefined) throw new Error("Provider does not exist.");
    if (entry.provider.baseUrl === undefined) {
      return {
        ok: false,
        code: "unsafe_endpoint",
        httpStatus: 0,
        latencyMs: 0,
        detail: "Provider has no configured HTTP base URL to test.",
        modelId: modelId?.trim() ?? ""
      };
    }
    const requestedModel = modelId?.trim() ?? "";
    const descriptor = this.get(backendId, providerId);
    const canProbeAccount = ["pi", "codex"].includes(this.#catalogBackendKind(backendId));
    const probeChoices = canProbeAccount && !requestedModel ? descriptor.provider.models.flatMap(model => {
      if (!isOfficialOpenAiKeyModel(descriptor, model.id) || !this.hasInferenceModel(backendId, providerId, model.id)) return [];
      const avoidsReasoning = model.reasoning === false || model.thinkingLevelMap?.off === "none";
      return [{ id: model.id, avoidsReasoning, cost: model.cost ? model.cost.input * 8 + model.cost.output * 16 : Infinity }];
    }).sort((a, b) => Number(b.avoidsReasoning) - Number(a.avoidsReasoning) || a.cost - b.cost) : [];
    const configuredModel = requestedModel.length > 0
      ? entry.provider.models.find(model => model.id === requestedModel)
      : entry.provider.models.find(model => model.id === probeChoices[0]?.id)
        ?? entry.provider.models.find(model => this.#modelEnabled(entry.backendId, entry.provider.id, model.id) !== false)
        ?? entry.provider.models[0];
    const selectedModel = configuredModel && this.#publicModelDefaults(entry, configuredModel);
    if (configuredModel && !selectedModel) return {
      ok: false, code: "invalid_request", httpStatus: 0, latencyMs: 0, detail: "The selected catalog interface is unavailable on this Backend.", modelId: configuredModel.id
    };
    const headers: Record<string, string> = {};
    for (const [headerName, source] of Object.entries(entry.provider.headers ?? {})) {
      const reference = entry.credentialBindings[source.env];
      if (reference === undefined) {
        return {
          ok: false,
          code: "unauthorized",
          httpStatus: 0,
          latencyMs: 0,
          detail: "Required header credential is not configured.",
          modelId: modelId?.trim() ?? ""
        };
      }
      try {
        headers[headerName] = this.#credentials.resolve(reference);
      } catch {
        return {
          ok: false,
          code: "unauthorized",
          httpStatus: 0,
          latencyMs: 0,
          detail: "Required header credential could not be resolved.",
          modelId: modelId?.trim() ?? ""
        };
      }
    }
    let apiKey: string | undefined;
    if (entry.provider.apiKeyEnv !== undefined && !entry.provider.keyless) {
      const reference = entry.credentialBindings[entry.provider.apiKeyEnv];
      if (reference === undefined) {
        return {
          ok: false,
          code: "unauthorized",
          httpStatus: 0,
          latencyMs: 0,
          detail: "Provider API key is not configured.",
          modelId: modelId?.trim() ?? ""
        };
      }
      try {
        apiKey = this.#credentials.resolve(reference);
      } catch {
        return {
          ok: false,
          code: "unauthorized",
          httpStatus: 0,
          latencyMs: 0,
          detail: "Provider API key could not be resolved.",
          modelId: modelId?.trim() ?? ""
        };
      }
    }
    const probeBaseUrl = selectedModel?.baseUrl ?? entry.provider.baseUrl;
    const probeApi = selectedModel?.api ?? entry.provider.api;
    const account = canProbeAccount && selectedModel ? this.openAiKeyAccount(backendId, providerId, selectedModel.id) : undefined;
    const readHold = () => this.#store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey(backendId, providerId));
    const hold = readHold();
    const currentHold = currentProviderCredentialHold(hold?.value, account?.holdGeneration);
    const cooldownKey = managedProviderKey(backendId, providerId);
    const cooldown = this.#keyCooldowns.get(cooldownKey);
    const bindings = Object.values(entry.credentialBindings).map(reference => ({ reference, generation: this.#credentials.find(reference)?.generation }));
    signal?.throwIfAborted();
    assertCurrent?.();
    const result = await testProviderEndpointConnection({
      baseUrl: probeBaseUrl,
      requireGeneration: !!account,
      disableReasoning: !!account && selectedModel?.reasoning !== false && selectedModel?.thinkingLevelMap?.off === "none",
      ...(probeApi === undefined ? {} : { api: probeApi }),
      modelId: requestedModel.length > 0 ? requestedModel : (selectedModel?.id ?? ""),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(entry.requestPath === undefined ? {} : { requestPath: entry.requestPath }),
      ...(entry.modelsEndpoint === undefined ? {} : { modelsEndpoint: entry.modelsEndpoint }),
      ...(signal === undefined ? {} : { signal })
    }, fetchImpl);
    signal?.throwIfAborted();
    assertCurrent?.();
    const latest = readHold();
    if (entry !== this.#entries.get(managedProviderKey(backendId, providerId))
      || bindings.some(item => this.#credentials.find(item.reference)?.generation !== item.generation)
      || hold?.revision !== latest?.revision || hold?.updatedAt !== latest?.updatedAt
      || account && this.#keyCooldowns.get(cooldownKey) !== cooldown
      || (account && this.openAiKeyAccount(backendId, providerId, selectedModel!.id)?.generation !== account.generation)) {
      return { ...result, ok: false, code: "stale_probe", detail: "The provider or its credential status changed. Test again." };
    }
    if (result.ok && currentHold) clearProviderCredentialHold(this.#store, backendId, providerId);
    if (account && result.ok) this.#keyCooldowns.delete(cooldownKey);
    if (account?.holdGeneration && (result.httpStatus === 401 || result.httpStatus === 402
      || result.httpStatus === 429 && result.code === "quota_exceeded")) {
      saveProviderCredentialHold(this.#store, backendId, providerId, account.holdGeneration,
        result.httpStatus === 401 ? "AUTH_INVALID" : "QUOTA_EXCEEDED", Date.now());
    }
    if (account && result.code === "rate_limited") this.#coolKey(backendId, providerId, account,
      result.retryAfterMs ?? (result.httpStatus === 529 ? 120_000 : undefined));
    return result;
  }

  async createPiGenerationSnapshot(input: {
    readonly snapshotsRoot: string;
    readonly settings?: PiManagedSettings;
    readonly hosted?: boolean;
    readonly providerEnabled?: (providerId: string) => boolean;
    readonly modelEnabled?: (providerId: string, modelId: string) => boolean;
  }): Promise<PiProviderGenerationSnapshot> {
    this.#assertInitialized();
    if (!isAbsolute(input.snapshotsRoot) || resolve(input.snapshotsRoot) !== input.snapshotsRoot) {
      throw new Error("Provider snapshot root must be a normalized absolute path.");
    }
    return this.#mutate(async () => {
      const generation = this.#generation;
      const environment: Record<string, string> = {};
      const entries = [...this.#entries.values()].flatMap((entry): ManagedProviderEntry[] => {
        if (
          entry.backendId !== this.#nativeBackendId || !entry.enabled
          || !this.#providerEnabled(entry.backendId, entry.provider.id)
          || input.providerEnabled?.(entry.provider.id) === false
        ) return [];
        const responsesModel = input.hosted === true || this.#nativeEntries.has(entry.provider.id)
          ? undefined : automaticOpenCodeGoResponsesModel(entry);
        // Check the whole configured route before narrowing the snapshot to a
        // task's grants. Hiding an unverified model must not establish identity.
        const baseUrl = comparableCatalogEndpoint(entry.provider.baseUrl ?? "");
        const magpie = baseUrl !== "" && entry.provider.models.every(model =>
          comparableCatalogEndpoint(model.discoveredMetadata?.magpieBaseUrl ?? "") === baseUrl
          && comparableCatalogEndpoint(model.baseUrl ?? baseUrl) === baseUrl
          && entry.provider.modelOverrides?.[model.id]?.["baseUrl"] === undefined
          && entry.provider.modelOverrides?.[model.id]?.["api"] === undefined);
        const models = entry.provider.models.filter((model) => this.#modelEnabled(entry.backendId, entry.provider.id, model.id)
          && input.modelEnabled?.(entry.provider.id, model.id) !== false).flatMap((model): PiManagedModel[] => {
            const projected = this.#publicModelDefaults(entry, model, "pi");
            if (!projected || !isManagedChatModel(projected)) return [];
            if (model === responsesModel) return [{ ...projected, api: "openai-responses" }];
            const api = projected.api ?? entry.provider.api ?? "openai-completions";
            if (magpie && comparableCatalogEndpoint(projected.baseUrl ?? baseUrl) === baseUrl
              && (api === "openai-completions" || api === "anthropic-messages")) {
              return [{ ...projected, compat: { sendSessionAffinityHeaders: true, ...entry.provider.compat, ...projected.compat } }];
            }
            return [projected];
          });
        if (models.length === 0) return [];
        let routeEnvironment: [string, string][];
        try {
          routeEnvironment = Object.entries(entry.credentialBindings).map(([name, reference]) => [name, this.#credentials.resolve(reference)]);
        } catch {
          return [];
        }
        for (const [name, value] of routeEnvironment) {
          if (environment[name] !== undefined && !constantTimeTextEqual(environment[name] ?? "", value)) {
            throw new Error("Two provider credentials target the same environment name.");
          }
          environment[name] = value;
        }
        return [{ ...entry, provider: { ...entry.provider, requestPath: entry.requestPath, models } }];
      });
      try {
        await mkdir(input.snapshotsRoot, { recursive: true, mode: 0o700 });
        const temporary = join(input.snapshotsRoot, `.generation-${generation}-${randomUUID()}.tmp`);
        let finalPath: string;
        try {
          await provisionManagedCatalog(temporary, entries.map((entry) => entry.provider), input.settings ?? {});
          // One catalog generation can serve different model grants and native settings.
          const digest = await piSnapshotDigest(temporary);
          finalPath = join(input.snapshotsRoot, `generation-${generation}-${digest}`);
          await writeFile(join(temporary, "joko-generation.json"), JSON.stringify({
            format: 1,
            generation,
            providerIds: entries.map((entry) => entry.provider.id).sort(),
            createdAt: this.#now()
          }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
          try {
            await rename(temporary, finalPath);
          } catch (error) {
            if (!(await pathExists(finalPath))) throw error;
            await rm(temporary, { recursive: true, force: true });
          }
          await assertProviderSnapshot(finalPath, generation);
          if (await piSnapshotDigest(finalPath) !== digest) throw new Error("Stored Pi snapshot contents have changed.");
        } catch (error) {
          await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
        const nativeAuthProviderIds = [...this.#nativeEntries.values()]
          .filter((entry) => entry.runtimeProvider !== undefined
            && entry.kind !== "local_keyless"
            && this.#providerEnabled(this.#nativeBackendId, entry.providerId)
            && input.providerEnabled?.(entry.providerId) !== false)
          .map((entry) => entry.providerId)
          .sort();
        return {
          catalogGeneration: generation,
          agentHome: finalPath,
          providers: entries.map((entry) => entry.provider),
          nativeAuthProviderIds,
          nativeAuthenticatedProviderIds: nativeAuthProviderIds.filter((providerId) =>
            this.get(this.#nativeBackendId, providerId).authenticationState === "authenticated"
          ),
          environment,
          secretEnvironmentNames: Object.keys(environment).sort()
        };
      } catch (error) {
        throw error;
      }
    });
  }

  #catalogBackendKind(backendId: string): string {
    return backendId === this.#nativeBackendId ? "pi"
      : this.#store.listBackends().find(({ descriptor }) => descriptor.id === backendId)?.descriptor.adapterKind ?? backendId;
  }

  #savedDeferredTools(runtime: ManagedProviderRuntimeInput, previous?: ManagedProviderEntry): true | undefined {
    const enabled = runtime.supportsDeferredTools ?? (previous?.supportsDeferredTools === true
      && previous.backendId === runtime.backendId && previous.provider.baseUrl === runtime.provider.baseUrl
      && previous.requestPath === runtime.requestPath
      && usesSingleMessagesRoute(previous.provider) && usesSingleMessagesRoute(runtime.provider));
    if (!enabled) return undefined;
    if (isClaudeProviderBackend(this.#catalogBackendKind(runtime.backendId))) return true;
    if (runtime.supportsDeferredTools === true) throw new Error("Deferred tools require a Claude Code Backend.");
    return undefined;
  }

  #readSessionModelInterfacePins(sessionId: string): Record<string, StoredSessionModelInterfacePin> {
    const record = this.#store.findSetting<unknown>("session", sessionId, SESSION_MODEL_INTERFACES_SETTING_KEY);
    if (record === undefined) return {};
    const serialized = JSON.stringify(record.value);
    if (serialized.length > SESSION_MODEL_INTERFACE_MAX_BYTES) throw new Error("MODEL_INTERFACE_SNAPSHOT_INVALID");
    if (!isRecord(record.value) || record.value["format"] !== 1 || !isRecord(record.value["pins"])) {
      throw new Error("MODEL_INTERFACE_SNAPSHOT_INVALID");
    }
    const entries = Object.entries(record.value["pins"]);
    if (entries.length > SESSION_MODEL_INTERFACE_MAX_PINS) throw new Error("MODEL_INTERFACE_SNAPSHOT_INVALID");
    const result: Record<string, StoredSessionModelInterfacePin> = {};
    for (const [key, raw] of entries) {
      if (!isRecord(raw) || typeof raw["backendId"] !== "string" || typeof raw["providerId"] !== "string"
        || typeof raw["modelId"] !== "string" || typeof raw["catalogPresetId"] !== "string"
        || typeof raw["profileId"] !== "string" || typeof raw["baseUrl"] !== "string"
        || !["anthropic-messages", "openai-responses", "openai-completions", "google-generative-ai"].includes(String(raw["api"]))) {
        throw new Error("MODEL_INTERFACE_SNAPSHOT_INVALID");
      }
      result[key] = {
        backendId: raw["backendId"],
        providerId: raw["providerId"],
        modelId: raw["modelId"],
        catalogPresetId: raw["catalogPresetId"],
        profileId: raw["profileId"],
        api: raw["api"] as ProviderRuntimeProtocol,
        baseUrl: raw["baseUrl"]
      };
    }
    return result;
  }

  #resolveSessionModel(
    entry: ManagedProviderEntry,
    model: PiManagedModel,
    options: Pick<ProviderInferenceOptions, "sessionId" | "pinSessionInterface"> = {},
    kind?: string
  ): ResolvedSessionModel | undefined {
    const backend = this.#store.listBackends().find(({ descriptor }) => descriptor.id === entry.backendId)?.descriptor;
    const backendKind = kind ?? backend?.adapterKind ?? this.#catalogBackendKind(entry.backendId);
    const normalizedKind = isClaudeProviderBackend(backendKind) ? "claude-code" : backendKind;
    const sessionId = options.sessionId?.trim();
    const liveSession = sessionId ? this.#store.findSession(sessionId) : undefined;
    const activeSessionId = liveSession !== undefined && liveSession.descriptor.deletedAt === undefined ? sessionId : undefined;
    const pinKey = activeSessionId ? JSON.stringify([entry.backendId, entry.provider.id, model.id]) : undefined;
    const pins = activeSessionId ? this.#readSessionModelInterfacePins(activeSessionId) : undefined;
    const previous = pinKey && pins ? pins[pinKey] : undefined;
    if (previous !== undefined
      && previous.backendId === entry.backendId
      && previous.providerId === entry.provider.id
      && previous.modelId === model.id) {
      const pinned = resolvePinnedCatalogInterface(entry, model, previous, backend);
      if (pinned === undefined) return undefined;
      const effective = pinned.discoveredMetadata === undefined
        ? pinned
        : publicDiscoveryDefaults(pinned, pinned.baseUrl ?? entry.provider.baseUrl, backendKind, pinned.api ?? entry.provider.api);
      return { model: effective, catalogProfileId: previous.profileId };
    }
    const selection = model.catalogInterfaceId;
    if (!selection) {
      return { model: this.#publicModelDefaults(entry, model, backendKind) ?? model };
    }
    const resolved = resolveCatalogInterfaceProfile(entry, model, selection, backend, normalizedKind);
    if (resolved === undefined) return undefined;
    if (options.pinSessionInterface === true && activeSessionId && pinKey && pins && resolved.profile !== undefined) {
      const api = resolved.effective.api ?? entry.provider.api;
      const baseUrl = resolved.profile.baseUrl;
      if (api === "anthropic-messages" || api === "openai-responses" || api === "openai-completions" || api === "google-generative-ai") {
        const nextPins: Record<string, StoredSessionModelInterfacePin> = {
          ...pins,
          [pinKey]: {
            backendId: entry.backendId,
            providerId: entry.provider.id,
            modelId: model.id,
            catalogPresetId: resolved.catalogPresetId,
            profileId: resolved.profile.id,
            api,
            baseUrl
          }
        };
        const keys = Object.keys(nextPins);
        if (keys.length > SESSION_MODEL_INTERFACE_MAX_PINS) {
          for (const stale of keys.slice(0, keys.length - SESSION_MODEL_INTERFACE_MAX_PINS)) delete nextPins[stale];
        }
        const storedValue: StoredSessionModelInterfaces = { format: 1, pins: nextPins };
        if (JSON.stringify(storedValue).length <= SESSION_MODEL_INTERFACE_MAX_BYTES) {
          this.#store.setSetting("session", activeSessionId, SESSION_MODEL_INTERFACES_SETTING_KEY, storedValue, this.#now());
        }
      }
    }
    const effective = resolved.effective.discoveredMetadata === undefined
      ? resolved.effective
      : publicDiscoveryDefaults(resolved.effective, resolved.effective.baseUrl ?? entry.provider.baseUrl, backendKind, resolved.effective.api ?? entry.provider.api);
    return { model: effective, catalogProfileId: resolved.profile?.id ?? selection };
  }

  #flashSelection(providerId: string) {
    return flashSelection([...this.#entries.values()].flatMap(entry => {
      if (entry.provider.id !== providerId || !entry.provider.models.some(model => isFlashChoice(model.id))) return [];
      const kind = this.#catalogBackendKind(entry.backendId);
      return [{ entry, adapter: isClaudeProviderBackend(kind) ? "claude-code" : kind }];
    }));
  }

  selectionAliasKey(backendId: string, providerId: string, modelId: string): string | undefined {
    if (!isFlashChoice(modelId)) return undefined;
    const selection = this.#flashSelection(providerId);
    return selection?.byBackend.get(backendId)?.has(modelId) ? selection.key : undefined;
  }

  #publicModelDefaults(entry: ManagedProviderEntry, model: PiManagedModel, kind?: string): PiManagedModel | undefined {
    const selection = model.catalogInterfaceId;
    if (isFlashChoice(model.id)) {
      const member = this.#flashSelection(entry.provider.id)?.byBackend.get(entry.backendId)?.get(model.id);
      if (member) return member;
    }
    const withCapacity = (value: PiManagedModel) => entry.requestPath !== undefined ? value
      : withPresetCapacity(value, entry.provider.catalogPresetId, value.baseUrl ?? entry.provider.baseUrl, value.api ?? entry.provider.api);
    if (!selection && model.discoveredMetadata === undefined) return withCapacity(model);
    const backend = selection ? this.#store.listBackends().find(({ descriptor }) => descriptor.id === entry.backendId)?.descriptor : undefined;
    const backendKind = kind ?? backend?.adapterKind ?? this.#catalogBackendKind(entry.backendId);
    const effective = selection ? resolveCatalogInterface(entry, model, selection, backend,
      isClaudeProviderBackend(backendKind) ? "claude-code" : backendKind) : model;
    if (!effective) return undefined;
    if (effective.discoveredMetadata === undefined) return withCapacity(effective);
    return publicDiscoveryDefaults(effective, effective.baseUrl ?? entry.provider.baseUrl, backendKind, effective.api ?? entry.provider.api);
  }

  #descriptor(entry: ManagedProviderEntry, native = entry.backendId === this.#nativeBackendId ? this.#nativeEntries.get(entry.provider.id) : undefined): ProviderDescriptor {
    const balance = this.describeAccountBalance(entry.backendId, entry.provider.id);
    const nativeReference = native?.credentialReferenceId ?? entry.nativeCredentialReferenceId;
    const credentials = [...new Set([
      ...Object.values(entry.credentialBindings),
      ...(nativeReference === undefined ? [] : [nativeReference])
    ])]
      .map((reference) => this.#credentials.find(reference));
    const existing = credentials.filter((value): value is CredentialDescriptor => value !== undefined);
    const expires = existing.map((item) => item.expiresAt).filter((value): value is number => value !== undefined);
    const override = entry.backendId === this.#nativeBackendId ? this.#authentication.get(entry.provider.id) : undefined;
    let authenticationState: ProviderAuthenticationState;
    if (override !== undefined) authenticationState = override.state;
    else if (entry.provider.keyless) authenticationState = "not_required";
    else if (entry.error !== undefined) authenticationState = "error";
    else if (existing.some((item) => !item.configured)) authenticationState = "expired";
    else if ((native !== undefined || entry.kind === "oauth" || entry.kind === "subscription") && (nativeReference === undefined || existing.length === 0)) authenticationState = "signed_out";
    else if (providerEnvironmentNames(entry.provider).size > 0 && existing.length === 0) authenticationState = "signed_out";
    else authenticationState = "authenticated";
    const { upstreamListing: _listing, glmRealtimeSource: _voice, supportsDeferredTools, ...descriptor } = entry;
    const kind = this.#catalogBackendKind(entry.backendId);
    const unavailableCatalogModels = new Set<string>();
    const models = entry.provider.models.map(model => {
      const effective = this.#publicModelDefaults(entry, model, kind);
      if (effective) return effective;
      unavailableCatalogModels.add(model.id);
      return model;
    });
    return {
      ...descriptor,
      ...(supportsDeferredTools === true && isClaudeProviderBackend(kind) && usesSingleMessagesRoute(entry.provider) ? { supportsDeferredTools } : {}),
      provider: { ...entry.provider, requestPath: entry.requestPath, models },
      ...(unavailableCatalogModels.size ? { unavailableCatalogModels } : {}),
      ...(native === undefined ? {
        supportsLogout: Object.keys(entry.credentialBindings).length > 0
      } : {
        kind: native.kind,
        supportsLogin: native.kind === "api_key" || native.kind === "oauth" || native.kind === "subscription",
        supportsLogout: native.kind === "api_key" || native.kind === "oauth" || native.kind === "subscription",
        supportsRefresh: native.kind === "oauth" || native.kind === "subscription",
        version: native.version > entry.version ? native.version : entry.version,
        updatedAt: Math.max(native.updatedAt, entry.updatedAt)
      }),
      ...(nativeReference === undefined ? {} : { nativeCredentialReferenceId: nativeReference }),
      credentialReferenceIds: existing.map((item) => item.credentialReferenceId).sort(),
      ...(balance ? { accountBalanceRevision: createHash("sha256").update(balance.key).digest("hex") } : {}),
      authenticationState,
      supportsModelRefresh: entry.provider.baseUrl !== undefined || native?.modelRefreshAvailable === true,
      loginMethods: entry.supportsLogin
        ? native?.loginMethods ?? nativeProviderLoginMethods(undefined, entry.kind)
        : [],
      capabilities: new Set([
        ...(this.tokenHubMediaModels(entry.backendId, entry.provider.id).length > 0 ? [TOKENHUB_MEDIA_CAPABILITY] : []),
        ...(native?.accountUsageAvailable === true && native.kind === "subscription" ? [PROVIDER_ACCOUNT_USAGE_CAPABILITY] : []),
        ...((native?.kind ?? entry.kind) === "api_key" || !native && entry.kind === "custom_endpoint"
          ? !entry.provider.keyless && accountBalanceIntegration(entry.provider.baseUrl) ? [PROVIDER_ACCOUNT_BALANCE_CAPABILITY] : [] : [])
      ]),
      ...(expires.length === 0 ? {} : { credentialExpiresAt: Math.min(...expires) }),
      ...(override?.error === undefined ? {} : { error: override.error })
    };
  }

  #nativeDescriptor(entry: NativeProviderAuthEntry): ProviderDescriptor {
    if (entry.runtimeProvider === undefined) throw new Error("Pi native Provider metadata is unavailable.");
    return this.#descriptor({
      backendId: this.#nativeBackendId,
      credentialOrigin: "",
      provider: entry.runtimeProvider,
      displayName: entry.displayName,
      kind: entry.kind,
      credentialBindings: {},
      ...(entry.credentialReferenceId === undefined ? {} : { nativeCredentialReferenceId: entry.credentialReferenceId }),
      enabled: entry.kind === "local_keyless" || entry.credentialReferenceId !== undefined,
      supportsLogin: entry.kind === "api_key" || entry.kind === "oauth" || entry.kind === "subscription",
      supportsLogout: entry.kind === "api_key" || entry.kind === "oauth" || entry.kind === "subscription",
      supportsRefresh: entry.kind === "oauth" || entry.kind === "subscription",
      version: entry.version,
      updatedAt: entry.updatedAt
    }, entry);
  }

  #modelDiscoverySpec(entry: ManagedProviderEntry): ProviderModelDiscoverySpec {
    const headers: Record<string, string> = {};
    for (const [headerName, source] of Object.entries(entry.provider.headers ?? {})) {
      const reference = entry.credentialBindings[source.env];
      if (reference === undefined) throw new ProviderModelDiscoveryError("unauthorized");
      try {
        headers[headerName] = this.#credentials.resolve(reference);
      } catch {
        throw new ProviderModelDiscoveryError("unauthorized");
      }
    }
    let apiKey: string | undefined;
    if (entry.provider.apiKeyEnv !== undefined) {
      const reference = entry.credentialBindings[entry.provider.apiKeyEnv];
      if (reference === undefined) throw new ProviderModelDiscoveryError("unauthorized");
      try {
        apiKey = this.#credentials.resolve(reference);
      } catch {
        throw new ProviderModelDiscoveryError("unauthorized");
      }
    }
    const backendKind = this.#catalogBackendKind(entry.backendId);
    const useCodexClientVersion = entry.provider.catalogPresetId === "sub2api"
      || (entry.modelsEndpoint === undefined
        && backendKind === "codex"
        && (entry.provider.api ?? "openai-responses") === "openai-responses"
        && shouldAppendCodexClientVersion(entry.provider.baseUrl!, entry.provider.api));
    return {
      baseUrl: entry.provider.baseUrl!,
      ...(entry.modelsEndpoint === undefined ? {} : { modelsEndpoint: entry.modelsEndpoint }),
      ...(useCodexClientVersion ? { sub2apiClientVersion: CODEX_APP_SERVER_VERSION } : {}),
      ...(entry.provider.api === undefined ? {} : { api: entry.provider.api }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(Object.keys(headers).length === 0 ? {} : { headers })
    };
  }

  #require(backendId: string, providerId: string): ManagedProviderEntry {
    const entry = this.#entries.get(managedProviderKey(backendId, providerId));
    if (entry === undefined) throw new Error("Provider does not exist.");
    return entry;
  }

  #requireNative(providerId: string): NativeProviderAuthEntry {
    const entry = this.#nativeEntries.get(nonBlank(providerId, "Provider ID"));
    if (entry === undefined) throw new Error("Pi native Provider does not exist.");
    return entry;
  }

  #synchronizeConfigurationMetadata(): void {
    const metadata = new Map<string, ManagedProviderEntry>();
    for (const entry of this.#entries.values()) {
      const current = metadata.get(entry.provider.id);
      if (current === undefined || entry.version > current.version) metadata.set(entry.provider.id, entry);
    }
    for (const [key, entry] of this.#entries) {
      const current = metadata.get(entry.provider.id)!;
      if (entry === current) continue;
      this.#entries.set(key, { ...entry, displayName: current.displayName, kind: current.kind,
        enabled: current.enabled, version: current.version, updatedAt: current.updatedAt });
    }
  }

  #assertCatalogGeneration(expected: number): void {
    if (!Number.isSafeInteger(expected) || expected < 0) throw new RangeError("Provider auth generation is invalid.");
    if (expected !== this.#generation) throw new ProviderAuthGenerationConflictError(expected, this.#generation);
  }

  #assertBindingOrigins(runtimes: readonly ManagedProviderRuntimeInput[]): void {
    const newOrigins = new Map<string, string>();
    for (const runtime of runtimes) {
      for (const rawReference of Object.values(runtime.credentialBindings)) {
        const reference = normalizeReference(rawReference);
        const origin = runtime.credentialOrigin;
        const saved = this.#credentialOrigins.get(reference);
        if (saved !== undefined ? !saved.has(origin) : newOrigins.has(reference) && newOrigins.get(reference) !== origin) {
          throw new Error("Provider credentials require a new authorization for the configured origin.");
        }
        if (saved === undefined) newOrigins.set(reference, origin);
      }
    }
  }

  async #bumpAndPersist(rollback?: () => void, persistWithCatalog?: () => void, commitCatalog?: (persist: () => void) => void): Promise<void> {
    const previousGeneration = this.#generation;
    const previousEntries = new Map(this.#entries);
    this.#generation += 1;
    try {
      this.#synchronizeConfigurationMetadata();
      const credentialOrigins = new Map(this.#credentialOrigins);
      for (const entry of this.#entries.values()) {
        for (const reference of Object.values(entry.credentialBindings)) {
          rememberCredentialOrigin(credentialOrigins, normalizeReference(reference), entry.credentialOrigin);
        }
      }
      const persist = () => {
        this.#store.setSetting("service", this.#scopeId, "provider_catalog", {
          format: 1,
          generation: this.#generation,
          configurations: providerConfigurationsForStorage([...this.#entries.values()]),
          credentialOrigins: [...credentialOrigins].flatMap(([reference, origins]) =>
            [...origins].map((origin) => [reference, origin] as const)),
          ...(this.#geminiImageConnection === undefined ? {} : { geminiImageConnection: this.#geminiImageConnection })
        } satisfies StoredProviderCatalog);
        persistWithCatalog?.();
      };
      if (commitCatalog) {
        let persisted = false;
        commitCatalog(() => { persist(); persisted = true; });
        if (!persisted) throw new Error("The Provider catalog transaction did not apply the change.");
      } else this.#store.transaction(persist);
      this.#credentialOrigins = credentialOrigins;
    } catch (error) {
      this.#generation = previousGeneration;
      this.#entries.clear();
      for (const [key, entry] of previousEntries) this.#entries.set(key, entry);
      rollback?.();
      throw error;
    }
  }

  #bumpAndPersistNative(rollback?: () => void): Promise<void> {
    return this.#bumpAndPersist(rollback, () => {
      this.#store.setSetting("service", this.#scopeId, "native_provider_auth_catalog", {
        format: 1,
        entries: [...this.#nativeEntries.values()].map(nativeProviderAuthForStorage)
      } satisfies StoredNativeProviderAuthCatalog);
    });
  }

  #mutate<T>(callback: () => Promise<T>): Promise<T> {
    const operation = this.#tail.then(callback, callback);
    this.#tail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #assertInitialized(): void {
    if (!this.#initialized) throw new Error("Provider catalog manager is not initialized.");
  }
}

function geminiChatCredentialReference(runtime: ManagedProviderRuntimeInput, kind: ProviderKind): string | undefined {
  const { provider, credentialBindings } = runtime;
  if ((kind !== "custom_endpoint" && kind !== "api_key") || provider.api !== "openai-completions" || provider.keyless === true
    || !isGeminiChatEndpoint(provider.baseUrl) || provider.apiKeyEnv === undefined || Object.keys(credentialBindings).length !== 1) return undefined;
  return credentialBindings[provider.apiKeyEnv];
}

function geminiImageConnectionFromStorage(value: unknown): GeminiImageConnection | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value["providerId"] !== "string" || typeof value["backendId"] !== "string"
    || typeof value["credentialReferenceId"] !== "string" || typeof value["credentialGeneration"] !== "string"
    || !/^[a-f0-9]{64}$/u.test(value["credentialGeneration"])) return null;
  return { providerId: value["providerId"], backendId: value["backendId"],
    credentialReferenceId: value["credentialReferenceId"], credentialGeneration: value["credentialGeneration"] };
}

function descriptor(record: StoredCredential, now: number): CredentialDescriptor {
  return {
    credentialReferenceId: record.credentialReferenceId,
    generation: credentialGeneration(record),
    displayName: record.displayName,
    kind: record.kind,
    ...(record.providerId === undefined ? {} : { providerId: record.providerId }),
    configured: record.expiresAt === undefined || record.expiresAt > now,
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    ...(record.lastRefreshedAt === undefined ? {} : { lastRefreshedAt: record.lastRefreshedAt }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.expiresAt !== undefined && record.expiresAt <= now ? { error: "Credential has expired." } : {})
  };
}

function credentialGeneration(record: StoredCredential): string {
  return createHash("sha256")
    .update(record.credentialReferenceId)
    .update("\0")
    .update(record.sealed.algorithm)
    .update("\0")
    .update(record.sealed.nonce)
    .update("\0")
    .update(record.sealed.ciphertext)
    .update("\0")
    .update(record.sealed.tag)
    .digest("hex");
}

function validateStoredCredential(value: unknown): StoredCredential {
  if (!isRecord(value)) throw new Error("Credential record is malformed.");
  const reference = normalizeReference(stringProperty(value, "credentialReferenceId"));
  const kind = stringProperty(value, "kind") as CredentialKind;
  validateCredentialKind(kind);
  const sealed = value["sealed"];
  const setupTransferDigest = value["setupTransferDigest"];
  const setupTransferPending = value["setupTransferPending"];
  if (setupTransferDigest !== undefined && (typeof setupTransferDigest !== "string" || !/^[a-f0-9]{64}$/u.test(setupTransferDigest))) {
    throw new Error("Credential transfer receipt is malformed.");
  }
  if (setupTransferPending !== undefined && (setupTransferPending !== true || setupTransferDigest === undefined)) {
    throw new Error("Pending credential transfer is malformed.");
  }
  if (!isRecord(sealed) || sealed["algorithm"] !== "aes-256-gcm") throw new Error("Credential ciphertext is malformed.");
  for (const key of ["nonce", "ciphertext", "tag"] as const) if (typeof sealed[key] !== "string") throw new Error("Credential ciphertext is malformed.");
  return {
    credentialReferenceId: reference,
    displayName: nonBlank(stringProperty(value, "displayName"), "Credential display name"),
    kind,
    ...(typeof value["providerId"] === "string" ? { providerId: nonBlank(value["providerId"], "Provider ID") } : {}),
    ...(typeof value["expiresAt"] === "number" ? { expiresAt: safeInteger(value["expiresAt"], "Credential expiry") } : {}),
    ...(typeof value["lastRefreshedAt"] === "number" ? { lastRefreshedAt: safeInteger(value["lastRefreshedAt"], "Credential refresh time") } : {}),
    ...(setupTransferDigest === undefined ? {} : { setupTransferDigest }),
    ...(setupTransferPending === true ? { setupTransferPending } : {}),
    createdAt: safeInteger(numberProperty(value, "createdAt"), "Credential creation time"),
    updatedAt: safeInteger(numberProperty(value, "updatedAt"), "Credential update time"),
    sealed: sealed as unknown as EncryptedCredential
  };
}

function providerForStorage(entry: ManagedProviderEntry): StoredProviderEntry {
  const {
    provider: sourceProvider,
    credentialBindings: sourceBindings,
    version: sourceVersion,
    supportsDeferredTools,
    upstreamListing,
    glmRealtimeSource,
    ...metadata
  } = entry;
  const { headers: _headers, models: sourceModels, ...provider } = sourceProvider;
  return {
    ...metadata,
    ...(supportsDeferredTools === true ? { supportsDeferredTools } : {}),
    ...(upstreamListing === undefined ? {} : { upstreamListing }),
    ...(glmRealtimeSource === undefined ? {} : { glmRealtimeSource }),
    provider: {
      ...provider,
      models: sourceModels.map(({ api, baseUrl, ...model }) => ({ ...model,
        ...(api === undefined ? {} : { api }),
        ...(baseUrl === undefined ? {} : { baseUrl })
      })),
      ...(sourceProvider.headers === undefined
        ? {}
        : {
          headerEnvironmentReferences: Object.entries(sourceProvider.headers)
            .sort(([left], [right]) => left.localeCompare(right, "en"))
            .map(([headerName, reference]) => ({ headerName, environmentName: reference.env }))
        })
    },
    credentialEnvironmentReferences: Object.entries(sourceBindings)
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([environmentName, credentialReferenceId]) => ({ environmentName, credentialReferenceId })),
    version: sourceVersion.toString(10)
  };
}

function managedProviderKey(backendId: string, providerId: string): string {
  return JSON.stringify([nonBlank(backendId, "Backend ID"), nonBlank(providerId, "Provider ID")]);
}

function providerConfigurationsForStorage(entries: readonly ManagedProviderEntry[]): readonly StoredProviderConfiguration[] {
  const grouped = new Map<string, ManagedProviderEntry[]>();
  for (const entry of entries) {
    const group = grouped.get(entry.provider.id) ?? [];
    group.push(entry);
    grouped.set(entry.provider.id, group);
  }
  return [...grouped].sort(([a], [b]) => a.localeCompare(b, "en")).map(([providerId, runtimes]) => {
    const metadata = [...runtimes].sort((a, b) => a.version > b.version ? -1 : a.version < b.version ? 1 : 0)[0]!;
    return {
      providerId, displayName: metadata.displayName, kind: metadata.kind, enabled: metadata.enabled,
      version: metadata.version.toString(), updatedAt: metadata.updatedAt,
      runtimes: runtimes.sort((a, b) => a.backendId.localeCompare(b.backendId, "en")).map((runtime) => {
        const { displayName: _name, kind: _kind, enabled: _enabled, version: _version, updatedAt: _updatedAt, ...stored } = providerForStorage(runtime);
        return stored;
      })
    };
  });
}

function providerConfigurationFromStorage(configuration: StoredProviderConfiguration): readonly StoredProviderEntry[] {
  if (!isRecord(configuration) || !Array.isArray(configuration.runtimes) || configuration.runtimes.length === 0
    || Object.keys(configuration).some((key) => !["providerId", "displayName", "kind", "enabled", "version", "updatedAt", "runtimes"].includes(key))) {
    throw new Error("Provider runtime configuration is malformed.");
  }
  const { runtimes, providerId, ...metadata } = configuration;
  return runtimes.map((runtime) => {
    if (!isRecord(runtime) || !isRecord(runtime.provider) || runtime.provider.id !== providerId) {
      throw new Error("Provider runtime identity does not match its configuration.");
    }
    return { ...runtime, ...metadata } as unknown as StoredProviderEntry;
  });
}

function providerFromStorage(entry: StoredProviderEntry): ManagedProviderEntry {
  if (!/^\d+$/u.test(entry.version)) throw new Error("Provider version is malformed.");
  const {
    provider: storedProvider,
    credentialEnvironmentReferences,
    version,
    upstreamListing,
    glmRealtimeSource,
    ...metadata
  } = entry;
  const { headerEnvironmentReferences, ...provider } = storedProvider;
  if (headerEnvironmentReferences !== undefined && !Array.isArray(headerEnvironmentReferences)) throw new Error("Provider header references are malformed.");
  if (!Array.isArray(credentialEnvironmentReferences)) throw new Error("Provider credential references are malformed.");
  const headers = headerEnvironmentReferences === undefined
    ? undefined
    : Object.fromEntries(headerEnvironmentReferences.map((item) => [item.headerName, { env: item.environmentName }]));
  const credentialBindings = Object.fromEntries(credentialEnvironmentReferences.map((item) => [item.environmentName, item.credentialReferenceId]));
  return {
    ...metadata,
    ...(upstreamListing == null ? {} : { upstreamListing }),
    ...(glmRealtimeSource == null ? {} : { glmRealtimeSource }),
    provider: { ...provider, ...(headers === undefined ? {} : { headers }),
      models: Array.isArray(provider.models) ? provider.models.map(({ api, baseUrl, ...model }) => ({ ...model,
        ...(api == null ? {} : { api }),
        ...(baseUrl == null ? {} : { baseUrl })
      })) : provider.models
    },
    credentialBindings,
    version: BigInt(version)
  };
}

function nativeProviderAuthForStorage(entry: NativeProviderAuthEntry): StoredNativeProviderAuthEntry {
  return {
    providerId: entry.providerId,
    displayName: entry.displayName,
    kind: entry.kind,
    ...(entry.credentialReferenceId === undefined ? {} : { credentialReferenceId: entry.credentialReferenceId }),
    version: entry.version.toString(10),
    updatedAt: entry.updatedAt
  };
}

function nativeProviderAuthFromStorage(entry: StoredNativeProviderAuthEntry): NativeProviderAuthEntry {
  if (!isRecord(entry)) throw new Error("Native Provider auth entry is malformed.");
  const providerId = nonBlank(stringProperty(entry, "providerId"), "Native Provider ID");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(providerId)) throw new Error("Native Provider ID is invalid.");
  const kind = stringProperty(entry, "kind");
  if (kind !== "api_key" && kind !== "oauth" && kind !== "subscription" && kind !== "local_keyless") {
    throw new Error("Native Provider kind is invalid.");
  }
  const version = stringProperty(entry, "version");
  if (!/^\d+$/u.test(version)) throw new Error("Native Provider auth version is malformed.");
  const credentialReferenceId = typeof entry.credentialReferenceId === "string"
    ? normalizeReference(entry.credentialReferenceId)
    : undefined;
  if (credentialReferenceId !== undefined && kind !== "api_key" && kind !== "oauth" && kind !== "subscription") {
    throw new Error("Only authenticated native Providers may reference a credential.");
  }
  return {
    providerId,
    displayName: nonBlank(stringProperty(entry, "displayName"), "Native Provider display name"),
    kind,
    ...(credentialReferenceId === undefined ? {} : { credentialReferenceId }),
    version: BigInt(version),
    updatedAt: safeInteger(numberProperty(entry, "updatedAt"), "Native Provider auth update time")
  };
}

function parseNativePiCredential(serialized: string): NativePiCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error("Stored native Provider credential is malformed.");
  }
  return validateNativePiCredential(parsed);
}

function sameProviderAccountUsageIdentity(
  left: ProviderAccountUsageCredentialIdentity | undefined,
  right: ProviderAccountUsageCredentialIdentity
): boolean {
  return left !== undefined
    && left.providerId === right.providerId
    && left.catalogGeneration === right.catalogGeneration
    && left.providerGeneration === right.providerGeneration
    && left.authGeneration === right.authGeneration;
}

function validateNativePiCredential(value: unknown): NativePiCredential {
  if (!isRecord(value)) throw new Error("Native Provider credential is malformed.");
  if (value["type"] === "oauth") {
    if (typeof value["access"] !== "string" || value["access"].length === 0) throw new Error("Native Provider access credential is malformed.");
    if (typeof value["refresh"] !== "string" || value["refresh"].length === 0) throw new Error("Native Provider refresh credential is malformed.");
    if (!Number.isSafeInteger(value["expires"]) || (value["expires"] as number) <= 0) throw new Error("Native Provider credential expiry is malformed.");
  } else if (value["type"] === "api_key") {
    if (value["key"] !== undefined && (typeof value["key"] !== "string" || value["key"].length === 0)) {
      throw new Error("Native Provider API key is malformed.");
    }
    const env = value["env"];
    if (env !== undefined) {
      if (!isRecord(env) || Object.keys(env).length > 64) throw new Error("Native Provider credential environment is malformed.");
      for (const [name, environmentValue] of Object.entries(env)) {
        assertEnvironmentName(name);
        if (typeof environmentValue !== "string" || environmentValue.length === 0 || Buffer.byteLength(environmentValue, "utf8") > 8 * 1024) {
          throw new Error("Native Provider credential environment is malformed.");
        }
      }
    }
  } else {
    throw new Error("Native Provider credential type is unsupported.");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error("Native Provider credential is not serializable.");
  }
  if (Buffer.byteLength(serialized, "utf8") > 64 * 1024) throw new Error("Native Provider credential is oversized.");
  return JSON.parse(serialized) as NativePiCredential;
}

function nativeOAuthAccountId(credential: NativePiOAuthCredential): string | undefined {
  const values = [credential["accountId"], credential["account_id"]].filter((value) => value !== undefined);
  if (values.length === 0) return undefined;
  for (const value of values) {
    if (typeof value !== "string" || value.length < 1 || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new Error("Native Provider OAuth account identity is malformed.");
    }
  }
  if (values.length > 1 && values[0] !== values[1]) throw new Error("Native Provider OAuth account identity is ambiguous.");
  return values[0] as string;
}

function assertLeasedNativeCredentialAccount(current: NativePiCredential, next: NativePiCredential): void {
  if (current.type !== next.type) throw new Error("Pi native Provider credential type changed during a lease.");
  if (current.type !== "oauth" || next.type !== "oauth") return;
  const currentAccount = nativeOAuthAccountId(current);
  const nextAccount = nativeOAuthAccountId(next);
  if (currentAccount !== undefined && nextAccount !== currentAccount) {
    throw new Error("Pi native Provider account identity changed during credential refresh.");
  }
}

export function discoveredManagedModel(model: DiscoveredProviderModel, customPiApi: PiManagedProvider["api"],
  tokenQuote?: DiscoveredProviderModel["tokenQuote"], magpieBaseUrl?: string): PiManagedModel {
  const metadata = model.metadata;
  const defaultVisible = customPiApi !== undefined
    && isManagedChatModel({ id: model.id, discoveredMetadata: metadata })
    && (metadata?.nativeApi === undefined || metadata.nativeApi === customPiApi)
    && (metadata?.inputModalities?.includes("text") ?? true)
    && (metadata?.outputModalities?.includes("text") ?? true);
  return materializeDiscoveredModel({ id: model.id, defaultVisible, metadataOverrides: [], discoveredMetadata: {
    ...metadata, ...(tokenQuote && { tokenQuote }), ...(model.magpie && magpieBaseUrl ? { magpieBaseUrl } : {}),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow })
  } });
}

function isKeylessLoopbackCatalog(entry: ManagedProviderEntry): boolean {
  const provider = entry.provider;
  if ((entry.kind !== "local_keyless" && entry.kind !== "custom_endpoint") || entry.nativeCredentialReferenceId !== undefined
    || provider.keyless !== true || provider.apiKeyEnv !== undefined || provider.authHeader === true
    || Object.keys(entry.credentialBindings).length || Object.keys(provider.headers ?? {}).length) return false;
  const base = provider.baseUrl && safeDiscoveryBaseUrl(provider.baseUrl);
  return !!base && isProviderLoopbackHost(base.hostname)
    && (entry.modelsEndpoint === undefined || resolveProviderCatalogEndpoint(base, entry.modelsEndpoint) !== undefined);
}

function eligibleForWithdrawal(entry: ManagedProviderEntry, model: PiManagedModel): boolean {
  return model.discoveredMetadata !== undefined && model.metadataOverrides?.includes("name") !== true
    && model.api === undefined && model.baseUrl === undefined && entry.provider.modelOverrides?.[model.id] === undefined && isManagedChatModel(model);
}

function automaticOpenCodeGoResponsesModel(entry: ManagedProviderEntry): PiManagedModel | undefined {
  const { provider } = entry;
  if (provider.baseUrl !== "https://opencode.ai/zen/go/v1" || provider.api !== "openai-completions" ||
    entry.requestPath !== undefined || provider.id === "opencode-go" || provider.id === "opencode" ||
    provider.modelOverrides?.["gpt-5.6-luna"] !== undefined ||
    !provider.models.some(model => model.id === "deepseek-v4-flash" && (model.api === undefined || model.api === "openai-completions"))) return undefined;
  return provider.models.find(model => model.id === "gpt-5.6-luna" && model.api === undefined);
}

export function validateProviderConfiguration(input: Parameters<ProviderCatalogManager["upsertConfiguration"]>[0], updatedAt = Date.now(),
  backendKind: (backendId: string) => string = id => id): void {
  if (input.runtimes.length === 0 || new Set(input.runtimes.map((runtime) => runtime.backendId)).size !== input.runtimes.length) {
    throw new Error("Provider configuration requires unique runtime identities.");
  }
  for (const runtime of input.runtimes) {
    if (runtime.provider.id !== input.providerId) throw new Error("Provider runtime identity differs from its configuration.");
    validateProviderEntry({ ...runtime, displayName: input.displayName, kind: input.kind, enabled: input.enabled,
      version: 1n, updatedAt, supportsLogin: false, supportsLogout: false, supportsRefresh: false }, backendKind(runtime.backendId));
  }
}

function isClaudeProviderBackend(kind: string): boolean {
  return kind === "claude-code" || kind === "claude-agent-sdk-stdio";
}

function resolveCatalogInterfaceProfile(runtime: ManagedProviderRuntimeInput, model: PiManagedModel, selection: string,
  backend: BackendDescriptor | undefined, backendKind: string): {
    readonly effective: PiManagedModel;
    readonly catalogPresetId: string;
    readonly profile?: PublicProviderInterface;
  } | undefined {
  const { baseUrl, api, catalogPresetId } = runtime.provider;
  const support = backend?.providerRuntimeSupport;
  const catalog = catalogPresetId ?? (baseUrl === undefined ? undefined : publicProviderCatalogId(baseUrl));
  if (!baseUrl || !catalog || runtime.requestPath !== undefined) return undefined;
  const endpoint = comparableCatalogEndpoint(baseUrl);
  const sameOrigin = publicProviderInterfaces(catalog, baseUrl, model.id).filter(profile => isSameOriginModelEndpoint(baseUrl, profile.baseUrl));
  if (backend === undefined) {
    // Pi assembles its startup snapshot before a new instance can publish its runtime support.
    const savedEndpoint = comparableCatalogEndpoint(model.baseUrl ?? baseUrl);
    const matched = sameOrigin.find(profile => (selection === "auto" || profile.id === selection) && profile.api === (model.api ?? api)
      && comparableCatalogEndpoint(profile.baseUrl) === savedEndpoint);
    return matched ? { effective: model, catalogPresetId: catalog, profile: matched } : undefined;
  }
  if (!support) return undefined;
  const candidates = sameOrigin.filter(profile => support.protocols.some(protocol => protocol === profile.api)
    && (endpoint === comparableCatalogEndpoint(profile.baseUrl) || support.fields.includes("model_endpoint")));
  const profile = selection === "auto" ? preferredPublicProviderInterface(candidates, baseUrl, backendKind, model.id)
    ?? candidates.find(item => item.api === api && comparableCatalogEndpoint(item.baseUrl) === endpoint)
    : candidates.find(item => item.id === selection);
  if (!profile) return undefined;
  return {
    catalogPresetId: catalog,
    profile,
    effective: {
      ...model,
      catalogInterfaceId: selection,
      api: profile.api === api ? undefined : support.protocols.find(protocol => protocol === profile.api),
      baseUrl: comparableCatalogEndpoint(profile.baseUrl) === endpoint ? undefined : profile.baseUrl
    }
  };
}

function resolvePinnedCatalogInterface(
  runtime: ManagedProviderRuntimeInput,
  model: PiManagedModel,
  pin: StoredSessionModelInterfacePin,
  backend: BackendDescriptor | undefined
): PiManagedModel | undefined {
  const { baseUrl, api, catalogPresetId } = runtime.provider;
  const catalog = catalogPresetId ?? (baseUrl === undefined ? undefined : publicProviderCatalogId(baseUrl));
  if (!baseUrl || !catalog || catalog !== pin.catalogPresetId || runtime.requestPath !== undefined) return undefined;
  if (!isSameOriginModelEndpoint(baseUrl, pin.baseUrl)) return undefined;
  const endpoint = comparableCatalogEndpoint(baseUrl);
  const pinEndpoint = comparableCatalogEndpoint(pin.baseUrl);
  const profile = publicProviderInterfaces(catalog, baseUrl, model.id).find(candidate =>
    candidate.id === pin.profileId
    && candidate.api === pin.api
    && comparableCatalogEndpoint(candidate.baseUrl) === pinEndpoint
    && isSameOriginModelEndpoint(baseUrl, candidate.baseUrl)
  );
  if (!profile) return undefined;
  if (backend !== undefined) {
    const support = backend.providerRuntimeSupport;
    if (!support || !support.protocols.includes(pin.api)) return undefined;
    if (endpoint !== pinEndpoint && !support.fields.includes("model_endpoint")) return undefined;
  }
  return {
    ...model,
    catalogInterfaceId: pin.profileId,
    api: pin.api === api ? undefined : pin.api,
    baseUrl: pinEndpoint === endpoint ? undefined : profile.baseUrl
  };
}

function resolveCatalogInterface(runtime: ManagedProviderRuntimeInput, model: PiManagedModel, selection: string,
  backend: BackendDescriptor | undefined, backendKind: string): PiManagedModel | undefined {
  return resolveCatalogInterfaceProfile(runtime, model, selection, backend, backendKind)?.effective;
}

const comparableCatalogEndpoint = (url: string): string => url.replace(/\/+$/u, "");

// Claude's tool search setting also applies to models selected by subtasks.
function usesSingleMessagesRoute(provider: PiManagedProvider): boolean {
  return provider.api === "anthropic-messages" && provider.baseUrl !== undefined && provider.models.every(model => {
    const override = provider.modelOverrides?.[model.id];
    return (model.api === undefined || model.api === provider.api)
      && (model.baseUrl === undefined || model.baseUrl === provider.baseUrl)
      && (override?.["api"] === undefined || override["api"] === provider.api)
      && (override?.["baseUrl"] === undefined || override["baseUrl"] === provider.baseUrl);
  });
}

function validateProviderEntry(entry: ManagedProviderEntry, backendKind: string): void {
  nonBlank(entry.backendId, "Provider Backend ID");
  if (typeof entry.enabled !== "boolean" || typeof entry.version !== "bigint" || entry.version < 1n
    || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 0) throw new Error("Provider configuration metadata is malformed.");
  if (!isRecord(entry.provider)) throw new Error("Provider configuration must be an object.");
  if (entry.supportsImageGeneration !== undefined && typeof entry.supportsImageGeneration !== "boolean") {
    throw new Error("Provider supportsImageGeneration must be a boolean.");
  }
  if (entry.supportsImageGeneration && (backendKind !== "codex" || entry.kind === "managed" || !entry.provider.baseUrl
    || !entry.provider.models.some(model => (model.api ?? entry.provider.api) === "openai-responses" && isManagedChatModel(model)))) {
    throw new Error("Native image generation requires a custom Codex Responses route.");
  }
  if (entry.supportsDeferredTools !== undefined && typeof entry.supportsDeferredTools !== "boolean") {
    throw new Error("Provider supportsDeferredTools must be a boolean.");
  }
  if (entry.supportsDeferredTools === true && (entry.provider.api !== "anthropic-messages" || !entry.provider.baseUrl)) {
    throw new Error("Deferred tools require an Anthropic Messages endpoint.");
  }
  if (entry.glmRealtimeSource !== undefined && (typeof entry.glmRealtimeSource !== "string" || !/^[a-f0-9]{64}$/u.test(entry.glmRealtimeSource)))
    throw new Error("Invalid realtime discovery source.");
  if (entry.upstreamListing !== undefined && (!isRecord(entry.upstreamListing) || !/^[a-f0-9]{64}$/u.test(entry.upstreamListing.source)
    || !Array.isArray(entry.upstreamListing.modelIds) || entry.upstreamListing.modelIds.length > 10_000
    || new Set(entry.upstreamListing.modelIds).size !== entry.upstreamListing.modelIds.length
    || entry.upstreamListing.modelIds.some(id => typeof id !== "string" || id.trim() === ""))) {
    throw new Error("Provider model listing is malformed.");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(entry.provider.id)) throw new Error("Provider ID is invalid.");
  if (entry.provider.catalogPresetId !== undefined && (typeof entry.provider.catalogPresetId !== "string"
    || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(entry.provider.catalogPresetId))) throw new Error("Public Provider preset ID is invalid.");
  nonBlank(entry.displayName, "Provider display name");
  if (!(["managed", "api_key", "oauth", "subscription", "local_keyless", "custom_endpoint"] as const).includes(entry.kind)) {
    throw new Error("Provider kind is invalid.");
  }
  if (entry.provider.baseUrl !== undefined) validateEndpoint(entry.provider.baseUrl);
  for (const model of entry.provider.models ?? []) {
    if (model.catalogInterfaceId !== undefined && (typeof model.catalogInterfaceId !== "string"
      || model.catalogInterfaceId !== "" && !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(model.catalogInterfaceId))) {
      throw new Error("Provider model catalog interface is invalid.");
    }
    if (model.baseUrl !== undefined && !isSameOriginModelEndpoint(entry.provider.baseUrl, model.baseUrl)) throw new Error("Provider model endpoint must use the configured origin.");
    if (model.defaultEffort !== undefined) {
      const levels = supportedPiThinkingLevels(model.reasoning, model.thinkingLevelMap);
      const offered = backendKind === "codex" ? codexModelEfforts(model, entry.provider.api, levels) : levels;
      if (!offered.includes(model.defaultEffort)) {
        throw new Error("Provider model default effort is unavailable for its reasoning configuration.");
      }
    }
  }
  if (typeof entry.credentialOrigin !== "string") throw new Error("Provider credential origin is required.");
  const origin = entry.provider.baseUrl === undefined ? undefined : new URL(entry.provider.baseUrl).origin;
  if (Object.keys(entry.credentialBindings).length > 0 && (origin === undefined || entry.credentialOrigin !== origin)) {
    throw new Error("Provider credentials are not authorized for the configured origin.");
  }
  if (entry.provider.keyless === true && Object.keys(entry.credentialBindings).length > 0) {
    throw new Error("A keyless runtime cannot retain credentials.");
  }
  if (entry.requestPath !== undefined && (!/^\/(?!\/)[^?#\s]*$/u.test(entry.requestPath)
    || origin === undefined || new URL(entry.requestPath, origin).origin !== origin)) {
    throw new Error("Provider request path must be relative to its configured origin.");
  }
  if (entry.modelsEndpoint !== undefined) {
    validateEndpoint(entry.modelsEndpoint);
    if (origin === undefined || new URL(entry.modelsEndpoint).origin !== origin) throw new Error("Provider model catalog must use the configured origin.");
  }
  const allowed = providerEnvironmentNames(entry.provider);
  if (new Set([...allowed].map((name) => name.toUpperCase())).size !== allowed.size) {
    throw new Error("Provider environment names must not differ only by case.");
  }
  for (const name of Object.keys(entry.provider.headers ?? {})) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)
      || ["host", "connection", "content-length", "transfer-encoding", "upgrade", "trailer", "te", "proxy-authorization"].includes(name.toLowerCase())) {
      throw new Error("Provider header cannot replace HTTP transport authority.");
    }
  }
  for (const [name, reference] of Object.entries(entry.credentialBindings)) {
    assertEnvironmentName(name);
    if (!allowed.has(name)) throw new Error("Provider credential binding targets an undeclared environment name.");
    normalizeReference(reference);
  }
  if (entry.nativeCredentialReferenceId !== undefined) {
    if (entry.kind !== "api_key" && entry.kind !== "oauth" && entry.kind !== "subscription") {
      throw new Error("Only authenticated native Providers may bind a native credential.");
    }
    normalizeReference(entry.nativeCredentialReferenceId);
  }
  if (!Array.isArray(entry.provider.models) || entry.provider.models.length === 0
    && !isOwnedGgufProvider({ provider: entry.provider, kind: entry.kind, credentialReferenceIds: Object.values(entry.credentialBindings) })) {
    throw new Error("Provider must declare at least one model.");
  }
  assertProviderContainsNoSecret(entry.provider);
}

function assertProviderContainsNoSecret(value: unknown, path = "$provider", parentKey?: string, seen = new Set<object>()): void {
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return;
  if (typeof value === "string") {
    if (/\bsk-[A-Za-z0-9_-]{12,}\b/u.test(value) || /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/iu.test(value)) {
      throw new Error("Provider configuration contains embedded secret material; use a credential reference.");
    }
    return;
  }
  if (typeof value !== "object") throw new Error(`Provider configuration contains an unsupported value at ${path}.`);
  if (seen.has(value)) throw new Error("Provider configuration contains a cycle.");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      value.forEach((item, index) => assertProviderContainsNoSecret(item, `${path}[${index}]`, parentKey, seen));
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      const sensitive = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret|cookie)$/iu.test(key);
      const headerName = parentKey === "headers";
      const environmentReference = typeof item === "string" && /^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(item);
      if (sensitive && !headerName && !environmentReference) {
        throw new Error("Provider configuration contains an inline secret field; use a credential reference.");
      }
      assertProviderContainsNoSecret(item, `${path}.${key}`, key, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function validateEndpoint(raw: string): void {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Provider endpoint is invalid."); }
  if (!(["http:", "https:"] as const).includes(url.protocol as "http:" | "https:") || url.username || url.password || url.hash) {
    throw new Error("Provider endpoint contains an unsafe URL component.");
  }
  for (const key of url.searchParams.keys()) {
    if (/(?:token|secret|key|password|auth|credential)/iu.test(key)) throw new Error("Provider endpoint contains a secret-like query parameter.");
  }
}

const VIDEO_CONNECTION_OMITTED_HEADERS = new Set(["authorization", "x-api-key", "api-key", "cookie", "host", "content-type",
  "content-length", "connection", "proxy-authorization", "anthropic-beta", "openai-beta", "chatgpt-account-id", "openai-account-id", "session_id"]);

function inferenceModelMatchesPurpose(model: PiManagedModel, purpose: ProviderInferenceOptions["purpose"]): boolean {
  if (purpose === "audio_realtime") return ["realtime", "audio_realtime"].includes(model.mode ?? model.discoveredMetadata?.mode ?? "");
  if (purpose === "xai_video") return model.mode === "xai_video"
    && (model.discoveredMetadata === undefined || model.metadataOverrides?.includes("mode") === true);
  return purpose === "audio_speech" ? isManagedSpeechModel(model) : isManagedChatModel(model);
}

function safeEmbeddingBaseUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.toLocaleLowerCase("en-US");
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

function providerEnvironmentNames(provider: PiManagedProvider): Set<string> {
  const names = new Set<string>();
  if (provider.apiKeyEnv !== undefined) names.add(provider.apiKeyEnv);
  for (const value of Object.values(provider.headers ?? {})) names.add(value.env);
  return names;
}

function inferPrimaryCredentialEnvironment(provider: PiManagedProvider): string | undefined {
  if (provider.apiKeyEnv !== undefined) return provider.apiKeyEnv;
  const names = [...providerEnvironmentNames(provider)];
  return names.length === 1 ? names[0] : undefined;
}

function primaryBoundReference(entry: ManagedProviderEntry): string | undefined {
  const environment = inferPrimaryCredentialEnvironment(entry.provider);
  return environment === undefined ? undefined : entry.credentialBindings[environment];
}

function validateCredentialKind(kind: CredentialKind): void {
  if (!(["api_key", "oauth", "subscription", "local_keyless", "header_secret", "ssh_private_key"] as const).includes(kind)) {
    throw new Error("Credential kind is invalid.");
  }
}

function normalizeReference(value: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,255}$/u.test(normalized)) throw new Error("Credential reference is invalid.");
  return normalized;
}

function nativeCredentialReference(providerId: string): string {
  return `${NATIVE_PI_CREDENTIAL_PREFIX}${createHash("sha256").update(providerId).digest("hex").slice(0, 32)}`;
}

function rememberCredentialOrigin(bindings: Map<string, ReadonlySet<string>>, reference: string, origin: string): void {
  const existing = bindings.get(reference);
  if (!existing?.has(origin)) bindings.set(reference, new Set([...(existing ?? []), origin]));
}

function secretFragments(secret: string): readonly string[] {
  const fragments = new Set<string>();
  if (secret.length > 0) fragments.add(secret);
  try {
    const parsed: unknown = JSON.parse(secret);
    if (isRecord(parsed) && parsed.type === "api_key" && typeof parsed.key === "string" && parsed.key !== "") {
      fragments.add(parsed.key);
    }
    const visit = (value: unknown, key?: string, parentKey?: string): void => {
      if (typeof value === "string") {
        if (value.length >= 8 && key !== undefined && (
          parentKey === "env"
          || /^(?:access|refresh|token|(?:access|refresh|id)[_-]?token|authorization|password|secret|client[_-]?secret|api[_-]?key)$/iu.test(key)
        )) {
          fragments.add(value);
        }
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) visit(item, key, parentKey);
        return;
      }
      if (!isRecord(value)) return;
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey, key);
    };
    visit(parsed);
  } catch {
    // Ordinary API keys and opaque strings are already covered as a whole.
  }
  const bearer = /^Bearer ([^\s]+)$/iu.exec(secret);
  if (bearer) fragments.add(bearer[1]!);
  return [...fragments].sort((left, right) => right.length - left.length);
}

function assertEnvironmentName(value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) throw new Error("Credential environment name is invalid.");
}

function ticketReference(id: string): string { return `ticket:${id}`; }

function safeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} is invalid.`);
  return value;
}

function nonBlank(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "" || normalized.includes("\0")) throw new Error(`${label} must not be blank.`);
  return normalized;
}

function stringProperty(value: Readonly<Record<string, unknown>>, key: string): string {
  const property = value[key];
  if (typeof property !== "string") throw new Error("Credential record is malformed.");
  return property;
}

function numberProperty(value: Readonly<Record<string, unknown>>, key: string): number {
  const property = value[key];
  if (typeof property !== "number") throw new Error("Credential record is malformed.");
  return property;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if (isMissing(error)) return false; throw error; }
}

async function piSnapshotDigest(path: string): Promise<string> {
  const [models, settings] = await Promise.all([readFile(join(path, "models.json")), readFile(join(path, "settings.json"))]);
  return createHash("sha256").update(models).update("\0").update(settings).digest("hex");
}

async function assertProviderSnapshot(path: string, generation: number): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Provider generation snapshot is not a regular directory.");
  const canonical = await realpath(path);
  if (!samePath(canonical, path)) throw new Error("Provider generation snapshot contains a path alias or junction.");
  let manifest: unknown;
  try { manifest = JSON.parse(await readFile(join(path, "joko-generation.json"), "utf8")); }
  catch (error) { throw new Error("Provider generation snapshot manifest is unreadable.", { cause: error }); }
  if (!isRecord(manifest) || manifest["format"] !== 1 || manifest["generation"] !== generation) {
    throw new Error("Provider generation snapshot manifest does not match its generation.");
  }
}

function constantTimeTextEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function safeError(error: unknown): Error {
  return new Error(error instanceof Error ? error.name : "ProviderError");
}
