import { createHash, randomUUID } from "node:crypto";
import { validateHeaderValue } from "node:http";
import { create, equals, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import {
  decryptNodeSyncBytes, encryptNodeSyncBytes, generateNodeSyncIdentity, isValidNodeSyncPublicKey
} from "@joko/node-sync";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { CredentialManager } from "./credential-manager.js";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import { assertHeaderName, setupMcpCredentialEndpoint, type McpRouter, type SetupMcpHeaderValue } from "./mcp-router.js";
import { fromProtoTimestamp, toProtoTimestamp } from "./proto-mapper.js";

const OFFER = contract.SetupMcpCredentialOfferSchema, SEALED = contract.SetupMcpCredentialCiphertextSchema;
const State = contract.SetupMcpCredentialTransferState;
const SOURCE_SCOPE = "setup-mcp-credential-exports", DESTINATION_SCOPE = "setup-mcp-credential-imports";
const PURPOSE = "setup-mcp-credentials";
const LIFETIME_MS = 10 * 60_000, RECEIPT_MS = 24 * 60 * 60_000;
const MAX_ACTIVE = 16, MAX_SEALED_BYTES = 192 * 1024;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const NODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const SERVER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

interface TransferRecord {
  readonly offer: string;
  readonly connectionId: string;
  readonly connectionDigest: string;
  readonly expiresAt: number;
}
interface Offered extends TransferRecord {
  readonly requester: string;
  readonly witness: string;
  readonly state: contract.SetupMcpCredentialTransferState;
  readonly encryptedHeaders?: string;
}
interface Receiving extends TransferRecord {
  readonly receivingKey?: EncryptedCredential;
  readonly envelopeDigest?: string;
  readonly references?: readonly string[];
  readonly applied?: boolean;
}

interface TransferActor {
  readonly connection: ConnectionRecord;
  readonly localDesktop: boolean;
  assertCurrent(): void;
}

function digest(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function publicOffer(encoded: string) {
  return fromBinary(OFFER, Buffer.from(encoded, "base64"));
}

export function setupMcpCredentialConfirmationCode(offer: contract.SetupMcpCredentialOffer): string {
  return digest(toBinary(OFFER, offer, { writeUnknownFields: false })).slice(0, 8).toUpperCase();
}

function context(offer: contract.SetupMcpCredentialOffer) {
  return {
    sourceNodeId: offer.sourceServerId, destinationNodeId: offer.destinationServerId,
    transferId: digest(toBinary(OFFER, offer, { writeUnknownFields: false })), totalChunks: 1
  };
}

function transport(value: contract.McpTransport): "sse" | "streamable_http" {
  if (value === contract.McpTransport.HTTP_SSE) return "sse";
  if (value === contract.McpTransport.HTTPS_STREAMABLE_HTTP) return "streamable_http";
  throw new ConnectError("Choose a remote MCP transport.", Code.InvalidArgument);
}

function reviewedServer(value?: contract.SetupMcpServer): contract.SetupMcpServer {
  if (!value || !value.credentialTransferRevision || value.credentialTransferRevision.value <= 0n || !value.credentialsRequired
    || !SERVER.test(value.mcpServerId) || !value.displayName.trim() || value.displayName.length > 256
    || /[\0-\x1f\x7f]/u.test(value.displayName) || value.endpoint.length > 2048 || !setupMcpCredentialEndpoint(value.endpoint)) {
    throw new ConnectError("Choose a reviewed HTTPS MCP service with transferable credentials.", Code.InvalidArgument);
  }
  transport(value.transport);
  return value;
}

function rowsFromPlaintext(plaintext: Buffer, now: number): readonly SetupMcpHeaderValue[] {
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 8) throw new Error("Invalid sealed MCP headers.");
  const names = new Set<string>();
  return parsed.map((row: unknown) => {
    if (!row || typeof row !== "object" || Object.keys(row).some(key => key !== "name" && key !== "value" && key !== "expiresAt")) {
      throw new Error("Invalid sealed MCP header.");
    }
    const { name, value, expiresAt } = row as Record<string, unknown>;
    if (typeof name !== "string" || name.length > 128
      || typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 16 * 1024
      || expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now)
      || names.has(name.toLowerCase())) throw new Error("Invalid sealed MCP header.");
    assertHeaderName(name);
    validateHeaderValue(name, value);
    names.add(name.toLowerCase());
    return { name, value, expiresAt: expiresAt as number | undefined };
  });
}

export class SetupMcpCredentialTransferOwner {
  readonly #receiving = new Set<string>();

  constructor(private readonly options: {
    readonly serverId: string;
    readonly store: OperationalStore;
    readonly vault: CredentialVault;
    readonly credentials: CredentialManager;
    readonly router: McpRouter;
    readonly now?: () => number;
  }) {}

  async initialize(): Promise<void> {
    await this.#clean(this.#now());
  }

  async prepare(actor: TransferActor, request: contract.PrepareSetupMcpCredentialTransferRequest) {
    this.#assertDesktop(actor);
    const { transferId, sourceServerId } = request, destinationServerId = this.options.serverId;
    const server = reviewedServer(request.server);
    if (!ID.test(transferId) || !NODE.test(sourceServerId) || destinationServerId === sourceServerId) {
      throw new ConnectError("Select the original source and transfer identifier.", Code.InvalidArgument);
    }
    const now = this.#now();
    await this.#clean(now);
    this.#assertDesktop(actor);
    return this.options.store.transaction(store => {
      const previous = store.findSetting<Receiving>("service", DESTINATION_SCOPE, transferId)?.value;
      if (previous) {
        this.#assertRecordOwner(actor, previous);
        const offer = publicOffer(previous.offer);
        if (offer.sourceServerId !== sourceServerId || !offer.server || !equals(contract.SetupMcpServerSchema, offer.server, server)) {
          throw new ConnectError("The original receiving review changed.", Code.AlreadyExists);
        }
        if (previous.expiresAt <= now && !previous.applied) throw new ConnectError("The original receiving review expired.", Code.FailedPrecondition);
        return { offer, applied: previous.applied === true };
      }
      const active = store.listSettings("service", DESTINATION_SCOPE).map(item => item.value as Receiving)
        .filter(row => row.connectionId === actor.connection.id && row.connectionDigest === actor.connection.authKeyDigest && row.expiresAt > now)
        .map(row => ({ row, offer: publicOffer(row.offer) }))
        .find(item => item.offer.sourceServerId === sourceServerId && item.offer.server && equals(contract.SetupMcpServerSchema, item.offer.server, server));
      if (active) return { offer: active.offer, applied: active.row.applied === true };
      this.#assertMissing(server.mcpServerId);
      this.#capacity(DESTINATION_SCOPE, now);
      const identity = generateNodeSyncIdentity(), expiresAt = now + LIFETIME_MS;
      const offer = create(OFFER, { transferId, sourceServerId, destinationServerId, destinationPublicKey: identity.publicKey, server,
        expiresAt: toProtoTimestamp(expiresAt) });
      store.setSetting("service", DESTINATION_SCOPE, transferId, {
        ...this.#owner(actor), offer: this.#encode(offer), expiresAt, receivingKey: this.options.vault.seal(identity.privateKey, this.#keyScope(offer))
      } satisfies Receiving);
      return { offer, applied: false };
    });
  }

  request(actor: TransferActor, offerInput?: contract.SetupMcpCredentialOffer) {
    actor.assertCurrent();
    const now = this.#now(), expiry = fromProtoTimestamp(offerInput?.expiresAt);
    if (!offerInput || !ID.test(offerInput.transferId) || offerInput.sourceServerId !== this.options.serverId
      || !NODE.test(offerInput.destinationServerId) || offerInput.sourceServerId === offerInput.destinationServerId
      || !isValidNodeSyncPublicKey(offerInput.destinationPublicKey) || expiry === undefined || expiry > now + LIFETIME_MS + 30_000) {
      throw new ConnectError("The receiving device offer is invalid.", Code.InvalidArgument);
    }
    const requested = reviewedServer(offerInput.server);
    const encoded = this.#encode(offerInput);
    return this.options.store.transaction(store => {
      const previous = store.findSetting<Offered>("service", SOURCE_SCOPE, offerInput.transferId)?.value;
      if (previous) {
        this.#assertRecordOwner(actor, previous);
        if (encoded !== previous.offer) throw new ConnectError("The original receiving offer changed.", Code.AlreadyExists);
        const review = this.#review(previous, now);
        let sealed: contract.SetupMcpCredentialCiphertext | undefined;
        if (review.state === State.APPROVED && previous.encryptedHeaders) {
          this.#sourceAuthority(requested, previous.witness);
          sealed = fromBinary(SEALED, Buffer.from(previous.encryptedHeaders, "base64"));
        }
        return { review, sealed };
      }
      if (expiry <= now) throw new ConnectError("The receiving offer expired.", Code.FailedPrecondition);
      this.#capacity(SOURCE_SCOPE, now);
      const { witness } = this.#sourceAuthority(requested);
      const requester = store.getDevice(actor.connection.deviceId).name;
      const next = { ...this.#owner(actor), offer: encoded, requester, witness, expiresAt: expiry, state: State.PENDING } satisfies Offered;
      store.setSetting("service", SOURCE_SCOPE, offerInput.transferId, next);
      return { review: this.#review(next, now) };
    });
  }

  list(actor: TransferActor) {
    this.#assertDesktop(actor);
    const now = this.#now();
    return this.options.store.listSettings("service", SOURCE_SCOPE).map(row => row.value as Offered)
      .filter(row => row.expiresAt > now && row.state === State.PENDING).map(row => this.#review(row, now));
  }

  resolve(actor: TransferActor, id: string, approve: boolean) {
    this.#assertDesktop(actor);
    return this.options.store.transaction(store => {
      const row = store.findSetting<Offered>("service", SOURCE_SCOPE, id)?.value;
      if (!row) throw new ConnectError("The source review was not found.", Code.NotFound);
      const now = this.#now(), review = this.#review(row, now);
      if (review.state !== State.PENDING) return review;
      let next: Offered = { ...row, state: State.DECLINED };
      if (approve) {
        store.authorizeConnection(row.connectionId, row.connectionDigest);
        const offer = publicOffer(row.offer), authority = this.#sourceAuthority(review.server!, row.witness);
        const identity = generateNodeSyncIdentity();
        let data: Buffer | undefined;
        try {
          data = Buffer.from(JSON.stringify(authority.read()), "utf8");
          if (data.byteLength > MAX_SEALED_BYTES) throw new Error("Too many MCP header bytes.");
          const sealed = encryptNodeSyncBytes(PURPOSE, data, identity.privateKey, offer.destinationPublicKey, context(offer));
          const ciphertext = create(SEALED, { sourcePublicKey: identity.publicKey, iv: sealed.iv, authenticationTag: sealed.tag, ciphertext: sealed.ciphertext });
          next = { ...row, state: State.APPROVED, encryptedHeaders: Buffer.from(toBinary(SEALED, ciphertext)).toString("base64") };
        } catch { throw new ConnectError("The original MCP credentials are unavailable for transfer.", Code.FailedPrecondition); }
        finally { data?.fill(0); }
      }
      actor.assertCurrent();
      store.setSetting("service", SOURCE_SCOPE, id, next);
      return this.#review(next, now);
    });
  }

  async apply(actor: TransferActor, request: contract.ApplySetupMcpCredentialTransferRequest) {
    this.#assertDesktop(actor);
    const { transferId: id, sealed } = request;
    if (!ID.test(id) || !sealed || !isValidNodeSyncPublicKey(sealed.sourcePublicKey) || sealed.iv.length !== 16
      || sealed.authenticationTag.length !== 24 || !sealed.ciphertext.length || sealed.ciphertext.length > MAX_SEALED_BYTES) {
      throw new ConnectError("The sealed MCP credential reply is invalid.", Code.InvalidArgument);
    }
    const row = this.options.store.findSetting<Receiving>("service", DESTINATION_SCOPE, id)?.value;
    if (!row) throw new ConnectError("The receiving review was not found.", Code.NotFound);
    this.#assertRecordOwner(actor, row);
    const envelopeDigest = digest(toBinary(SEALED, sealed, { writeUnknownFields: false }));
    if (row.envelopeDigest && row.envelopeDigest !== envelopeDigest) throw new ConnectError("The original sealed reply changed.", Code.AlreadyExists);
    const offer = publicOffer(row.offer), server = reviewedServer(offer.server), receipt = { transferId: id, mcpServerId: server.mcpServerId };
    if (row.applied) return receipt;
    this.#assertMissing(server.mcpServerId);
    if (row.expiresAt <= this.#now() || !row.receivingKey) throw new ConnectError("The receiving review expired.", Code.FailedPrecondition);
    if (this.#receiving.has(id)) throw new ConnectError("The original credential import is running.", Code.Aborted);
    this.#receiving.add(id);
    let data: Buffer | undefined;
    try {
      let headers: readonly SetupMcpHeaderValue[];
      try {
        data = decryptNodeSyncBytes(PURPOSE, { iv: sealed.iv, tag: sealed.authenticationTag, ciphertext: Buffer.from(sealed.ciphertext) },
          this.options.vault.open(row.receivingKey, this.#keyScope(offer)), sealed.sourcePublicKey, context(offer));
        headers = rowsFromPlaintext(data, this.#now());
      } catch { throw new ConnectError("The sealed MCP credentials do not match this receiving review.", Code.FailedPrecondition); }
      const assertCurrent = () => {
        this.#assertDesktop(actor);
        this.#assertRecordOwner(actor, row);
        const now = this.#now();
        if (row.expiresAt <= now || headers.some(header => header.expiresAt !== undefined && header.expiresAt <= now)) {
          throw new ConnectError("The original MCP credentials or receiving review expired.", Code.FailedPrecondition);
        }
      };
      const references = row.references ?? headers.map(() => `cred_managed_${randomUUID()}`);
      const pending = { ...row, envelopeDigest, references } satisfies Receiving;
      assertCurrent();
      this.options.store.setSetting("service", DESTINATION_SCOPE, id, pending);
      const bindings = [];
      for (const [index, header] of headers.entries()) {
        const credentialReferenceId = references[index]!;
        this.options.credentials.reserveManagedSecret({ credentialReferenceId, kind: "header_secret" });
        const before = this.options.credentials.find(credentialReferenceId);
        assertCurrent();
        if (!before) {
          if (!await this.options.credentials.compareAndSetManagedSecret({ credentialReferenceId, expectedSecret: undefined, secret: header.value,
            displayName: `${server.displayName} · ${header.name}`, kind: "header_secret", expiresAt: header.expiresAt })) {
            throw new ConnectError("The reserved MCP credential changed.", Code.Aborted);
          }
        } else if (this.options.credentials.resolve(credentialReferenceId) !== header.value || before.expiresAt !== header.expiresAt) {
          throw new ConnectError("The original MCP credential reservation changed.", Code.Aborted);
        }
        bindings.push({ target: "header" as const, name: header.name, credentialReferenceId });
      }
      let committed = false;
      try {
        await this.options.router.upsert({ id: server.mcpServerId, displayName: server.displayName, enabled: false, endpoint: server.endpoint,
          transport: transport(server.transport), credentialBindings: bindings }, 0n, assertCurrent, persist => {
          this.options.store.transaction(store => {
            assertCurrent();
            persist();
            store.setSetting("service", DESTINATION_SCOPE, id, { ...pending, receivingKey: undefined, applied: true } satisfies Receiving);
          });
          committed = true;
        });
      } catch (error) {
        if (!committed) throw error;
      }
      for (const reference of references) this.options.credentials.releaseImportedMcpCredential(reference);
      actor.assertCurrent();
      return receipt;
    } finally { this.#receiving.delete(id); data?.fill(0); }
  }

  #sourceAuthority(requested: contract.SetupMcpServer, witness?: string) {
    const router = this.options.router;
    const actual = router.portableSetupServers().find(item => item.id === requested.mcpServerId);
    const authority = actual && router.setupMcpCredentialAuthority(actual.id);
    if (!authority || !actual || actual.credentialTransferRevision !== requested.credentialTransferRevision?.value
      || actual.displayName !== requested.displayName || actual.endpoint !== requested.endpoint || actual.enabled !== requested.enabled
      || actual.transport !== transport(requested.transport) || witness !== undefined && authority.witness !== witness) {
      throw new ConnectError("The reviewed source MCP binding changed.", Code.FailedPrecondition);
    }
    return authority;
  }

  #review(row: Offered, now: number) {
    const offer = publicOffer(row.offer);
    return create(contract.SetupMcpCredentialTransferReviewSchema, { transferId: offer.transferId, server: offer.server,
      requesterDeviceName: row.requester, confirmationCode: setupMcpCredentialConfirmationCode(offer),
      state: row.expiresAt <= now ? State.EXPIRED : row.state, expiresAt: offer.expiresAt });
  }

  #assertDesktop(actor: TransferActor): void {
    actor.assertCurrent();
    if (!actor.localDesktop) throw new ConnectError("Review the credentials on the local managed Desktop.", Code.PermissionDenied);
  }

  #owner(actor: TransferActor) {
    return { connectionId: actor.connection.id, connectionDigest: actor.connection.authKeyDigest };
  }

  #assertRecordOwner(actor: TransferActor, row: TransferRecord): void {
    if (row.connectionId !== actor.connection.id || row.connectionDigest !== actor.connection.authKeyDigest) {
      throw new ConnectError("This transfer belongs to another connection.", Code.PermissionDenied);
    }
  }

  #assertMissing(id: string): void {
    if (this.options.router.list().some(item => item.id === id)) throw new ConnectError("The receiving MCP service already exists.", Code.AlreadyExists);
  }

  #capacity(scope: string, now: number): void {
    const rows = this.options.store.listSettings("service", scope);
    const active = rows.filter(row => (row.value as TransferRecord).expiresAt > now).length;
    if (active >= MAX_ACTIVE) throw new ConnectError("Too many recent MCP credential transfers.", Code.ResourceExhausted);
  }

  async #clean(now: number): Promise<void> {
    const { store, credentials } = this.options;
    for (const item of store.listSettings("service", DESTINATION_SCOPE)) {
      const row = item.value as Receiving;
      if (this.#receiving.has(item.key)) continue;
      if (!row.applied) {
        for (const reference of row.references ?? []) {
          credentials.reserveManagedSecret({ credentialReferenceId: reference, kind: "header_secret" });
          if (row.expiresAt <= now) await credentials.retireManagedCredential(reference, credentials.find(reference)?.generation);
        }
        if (row.expiresAt <= now && (row.references || row.receivingKey)) {
          const { references: _references, receivingKey: _receivingKey, ...expired } = row;
          store.setSetting("service", DESTINATION_SCOPE, item.key, expired);
        }
      }
      if (row.expiresAt + RECEIPT_MS <= now) store.deleteSetting("service", DESTINATION_SCOPE, item.key);
    }
    for (const item of store.listSettings("service", SOURCE_SCOPE)) {
      const row = item.value as Offered;
      if (row.expiresAt + RECEIPT_MS <= now) store.deleteSetting("service", SOURCE_SCOPE, item.key);
      else if (row.expiresAt <= now && row.encryptedHeaders) {
        const { encryptedHeaders: _retired, ...expired } = row;
        store.setSetting("service", SOURCE_SCOPE, item.key, expired);
      }
    }
  }

  #now(): number { return this.options.now?.() ?? Date.now(); }
  #encode(offer: contract.SetupMcpCredentialOffer): string { return Buffer.from(toBinary(OFFER, offer, { writeUnknownFields: false })).toString("base64"); }
  #keyScope(offer: contract.SetupMcpCredentialOffer): string { return `joko:${PURPOSE}:receiving:${context(offer).transferId}`; }
}
