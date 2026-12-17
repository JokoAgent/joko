import { createHash, randomUUID } from "node:crypto";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  decryptNodeSyncBytes, encryptNodeSyncBytes, generateNodeSyncIdentity, isValidNodeSyncPublicKey, type NodeSyncEncryptionPurpose
} from "@joko/node-sync";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { CredentialManager } from "./credential-manager.js";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import { fromProtoTimestamp, toProtoTimestamp } from "./proto-mapper.js";

const LIFETIME_MS = 10 * 60_000, RECEIPT_MS = 24 * 60 * 60_000;
const MAX_ACTIVE = 16, MAX_SEALED_BYTES = 192 * 1024;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const NODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

export const SetupCredentialReviewState = { PENDING: 1, APPROVED: 2, DECLINED: 3, EXPIRED: 4 } as const;
type ReviewState = typeof SetupCredentialReviewState[keyof typeof SetupCredentialReviewState];
const State = SetupCredentialReviewState;
const listeners = new WeakMap<OperationalStore, Set<() => void>>();

export function watchSetupCredentialReviews(store: OperationalStore, changed: () => void) {
  const active = listeners.get(store) ?? new Set<() => void>();
  listeners.set(store, active);
  active.add(changed);
  return () => { active.delete(changed); };
}

function reviewsChanged(store: OperationalStore) {
  for (const changed of listeners.get(store) ?? []) {
    try { changed(); } catch { /* A retired notice cannot change an approved or pending request. */ }
  }
}

interface TransferRecord {
  readonly offer: string;
  readonly connectionId: string;
  readonly connectionDigest: string;
  readonly expiresAt: number;
}
interface Offered extends TransferRecord {
  readonly requester: string;
  readonly witness: string;
  readonly state: ReviewState;
  readonly encryptedReply?: string;
  /** Read releases that persisted MCP replies under their original field. */
  readonly encryptedHeaders?: string;
}
interface ReservedCredential {
  readonly reference: string;
  readonly kind: SetupReceivingCredential["kind"];
  readonly providerId?: string;
}
interface Receiving extends TransferRecord {
  readonly receivingKey?: EncryptedCredential;
  readonly destinationWitness?: string;
  readonly envelopeDigest?: string;
  readonly receivedEnvelope?: string;
  readonly managedCredentialReference?: string;
  readonly reservations?: readonly ReservedCredential[];
  /** Read releases that reserved only MCP header references. */
  readonly references?: readonly string[];
  readonly applied?: boolean;
}

export interface SetupCredentialTransferActor {
  readonly connection: ConnectionRecord;
  readonly localDesktop: boolean;
  assertCurrent(): void;
}
export interface SetupCredentialOfferFields {
  readonly transferId: string;
  readonly sourceServerId: string;
  readonly destinationServerId: string;
  readonly destinationPublicKey: string;
  readonly expiresAt?: Timestamp;
}
export interface SetupCredentialCiphertext {
  readonly sourcePublicKey: string;
  readonly iv: string;
  readonly authenticationTag: string;
  readonly ciphertext: Uint8Array;
}
export interface SetupCredentialReview<Subject> {
  readonly transferId: string;
  readonly subject: Subject;
  readonly requesterDeviceName: string;
  readonly confirmationCode: string;
  readonly state: ReviewState;
  readonly expiresAt?: Timestamp;
}
export interface SetupReceivingCredential {
  readonly kind: "api_key" | "header_secret";
  readonly providerId?: string;
  readonly displayName: string;
  readonly value: string;
  readonly expiresAt?: number;
}
export interface SetupCredentialExchangeHost {
  readonly serverId: string;
  readonly store: OperationalStore;
  readonly vault: CredentialVault;
  readonly credentials: CredentialManager;
  readonly now?: () => number;
}

type SetupManagedCredential = Omit<Parameters<CredentialManager["compareAndSetManagedSecret"]>[0], "expectedSecret" | "setupTransfer">
  & { assertCurrent(): void };

interface SetupCredentialProtocol<Subject, Offer extends SetupCredentialOfferFields, Payload> {
  readonly purpose: NodeSyncEncryptionPurpose;
  readonly sourceScope: string;
  readonly destinationScope: string;
  readonly managedDestination?: true;
  createOffer(fields: SetupCredentialOfferFields, subject: Subject): Offer;
  subject(offer: Offer): Subject | undefined;
  validateSubject(value: Subject | undefined): Subject;
  sameSubject(original: Subject, current: Subject): boolean;
  subjectId(subject: Subject): string;
  subjectName(subject: Subject): string;
  encodeOffer(offer: Offer): Uint8Array;
  decodeOffer(bytes: Uint8Array): Offer;
  encodeSealed(sealed: SetupCredentialCiphertext): Uint8Array;
  decodeSealed(bytes: Uint8Array): SetupCredentialCiphertext;
  sourceAuthority(subject: Subject, witness?: string): { witness: string; read(): unknown };
  assertDestinationAvailable(subject: Subject, importDigest?: string): string | void;
  parse(plaintext: Buffer, subject: Subject, now: number): { payload: Payload; secrets: readonly SetupReceivingCredential[] };
  install(subject: Subject, payload: Payload, references: readonly string[], control: {
    readonly importDigest: string;
    assertCurrent(): void;
    stageManagedCredential(credential: SetupManagedCredential): Promise<boolean>;
    commitCatalog(persist: () => void): void;
  }): Promise<void>;
  afterCommit?(): Promise<void>;
}

function digest(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function setupCredentialRevision(witness: string): bigint {
  const revision = BigInt("0x" + witness.slice("sha256:".length, "sha256:".length + 16));
  return revision === 0n ? 1n : revision;
}

export function setupCredentialHttpsEndpoint(value: string): boolean {
  try {
    const url = new URL(value), name = url.hostname.replace(/\.$/u, "");
    return url.protocol === "https:" && !url.search && !url.hash && !url.username && !url.password
      && !["localhost", "0.0.0.0", "[::]", "[::1]"].includes(name) && !name.endsWith(".localhost")
      && !/^(?:127\.|\[::ffff:7f[\da-f]{2}:)/u.test(name);
  } catch { return false; }
}

function reservationsFor(row: Receiving): readonly ReservedCredential[] | undefined {
  return row.reservations ?? row.references?.map(reference => ({ reference, kind: "header_secret" }));
}

export async function cleanSetupCredentialJournal(host: SetupCredentialExchangeHost,
  { sourceScope, destinationScope, managedDestination }: { sourceScope: string; destinationScope: string; managedDestination?: true },
  now: number, active = new Set<string>()): Promise<void> {
  const { store, credentials } = host;
  for (const item of store.listSettings("service", destinationScope)) {
    const row = item.value as Receiving;
    if (active.has(item.key)) continue;
    active.add(item.key);
    try {
      if (managedDestination && row.envelopeDigest !== undefined) {
        await credentials.settleSetupTransferWrite(row.envelopeDigest, row.managedCredentialReference,
          row.applied ? "applied" : row.expiresAt <= now ? "expired" : "pending");
      }
      if (!row.applied) {
        for (const { reference, kind, providerId } of reservationsFor(row) ?? []) {
          credentials.reserveManagedSecret({ credentialReferenceId: reference, kind, providerId });
          if (row.expiresAt <= now) await credentials.retireManagedCredential(reference, credentials.find(reference)?.generation);
        }
        if (row.expiresAt <= now && (row.reservations || row.references || row.receivingKey || row.receivedEnvelope || row.managedCredentialReference)) {
          const { reservations: _staged, references: _old, receivingKey: _key, receivedEnvelope: _envelope,
            managedCredentialReference: _managed, ...expired } = row;
          store.setSetting("service", destinationScope, item.key, expired);
        }
      }
      if (row.expiresAt + RECEIPT_MS <= now) store.deleteSetting("service", destinationScope, item.key);
    } finally { active.delete(item.key); }
  }
  cleanSetupCredentialExports(store, sourceScope, now);
}

function cleanSetupCredentialExports(store: OperationalStore, sourceScope: string, now: number): void {
  for (const item of store.listSettings("service", sourceScope)) {
    const row = item.value as Offered;
    if (row.expiresAt + RECEIPT_MS <= now) store.deleteSetting("service", sourceScope, item.key);
    else if (row.expiresAt <= now && (row.encryptedReply || row.encryptedHeaders)) {
      const { encryptedReply: _sealed, encryptedHeaders: _old, ...expired } = row;
      store.setSetting("service", sourceScope, item.key, expired);
    }
  }
}

export class SetupCredentialExchange<Subject, Offer extends SetupCredentialOfferFields, Payload> {
  readonly #receiving = new Set<string>();

  constructor(private readonly host: SetupCredentialExchangeHost, private readonly protocol: SetupCredentialProtocol<Subject, Offer, Payload>) {}

  async initialize(): Promise<void> {
    await cleanSetupCredentialJournal(this.host, this.protocol, this.#now(), this.#receiving);
  }

  async prepare(actor: SetupCredentialTransferActor, transferId: string, sourceServerId: string, input?: Subject) {
    this.#assertDesktop(actor);
    const destinationServerId = this.host.serverId;
    const subject = this.protocol.validateSubject(input);
    if (!ID.test(transferId) || !NODE.test(sourceServerId) || destinationServerId === sourceServerId) {
      throw new ConnectError("Select the original source and transfer identifier.", Code.InvalidArgument);
    }
    const now = this.#now();
    await cleanSetupCredentialJournal(this.host, this.protocol, now, this.#receiving);
    this.#assertDesktop(actor);
    const scope = this.protocol.destinationScope;
    return this.host.store.transaction(store => {
      const previous = store.findSetting<Receiving>("service", scope, transferId)?.value;
      if (previous) {
        this.#assertOwner(actor, previous);
        const offer = this.#readOffer(previous);
        if (!this.#isSameOffer(offer, sourceServerId, subject)) throw new ConnectError("The original receiving review changed.", Code.AlreadyExists);
        if (previous.expiresAt <= now && !previous.applied) throw new ConnectError("The original receiving review expired.", Code.FailedPrecondition);
        return { offer, applied: previous.applied === true };
      }
      const active = store.listSettings("service", scope).map(item => item.value as Receiving)
        .filter(row => !row.applied && row.connectionId === actor.connection.id
          && row.connectionDigest === actor.connection.authKeyDigest && row.expiresAt > now)
        .sort((a, b) => b.expiresAt - a.expiresAt)
        .map(row => ({ row, offer: this.#readOffer(row) }))
        .find(item => this.#isSameOffer(item.offer, sourceServerId, subject));
      if (active && this.protocol.assertDestinationAvailable(subject, active.row.envelopeDigest) === active.row.destinationWitness) {
        return { offer: active.offer, applied: false };
      }
      const destinationWitness = this.protocol.assertDestinationAvailable(subject);
      this.#capacity(scope, now);
      const identity = generateNodeSyncIdentity(), expiresAt = now + LIFETIME_MS;
      const offer = this.protocol.createOffer({ transferId, sourceServerId, destinationServerId, destinationPublicKey: identity.publicKey,
        expiresAt: toProtoTimestamp(expiresAt) }, subject);
      store.setSetting("service", scope, transferId, {
        ...this.#owner(actor), offer: this.#encodeOffer(offer), expiresAt, receivingKey: this.host.vault.seal(identity.privateKey, this.#keyScope(offer)),
        ...(typeof destinationWitness === "string" ? { destinationWitness } : {})
      } satisfies Receiving);
      return { offer, applied: false };
    });
  }

  request(actor: SetupCredentialTransferActor, offer?: Offer) {
    actor.assertCurrent();
    const now = this.#now(), expiry = fromProtoTimestamp(offer?.expiresAt);
    if (!offer || !ID.test(offer.transferId) || offer.sourceServerId !== this.host.serverId
      || !NODE.test(offer.destinationServerId) || offer.sourceServerId === offer.destinationServerId
      || !isValidNodeSyncPublicKey(offer.destinationPublicKey) || expiry === undefined || expiry > now + LIFETIME_MS + 30_000) {
      throw new ConnectError("The receiving device offer is invalid.", Code.InvalidArgument);
    }
    const requested = this.protocol.validateSubject(this.protocol.subject(offer));
    const encoded = this.#encodeOffer(offer), scope = this.protocol.sourceScope;
    let created = false;
    const result = this.host.store.transaction(store => {
      cleanSetupCredentialExports(store, scope, now);
      const previous = store.findSetting<Offered>("service", scope, offer.transferId)?.value;
      if (previous) {
        this.#assertOwner(actor, previous);
        if (encoded !== previous.offer) throw new ConnectError("The original receiving offer changed.", Code.AlreadyExists);
        const review = this.#review(previous, now);
        const encrypted = previous.encryptedReply ?? previous.encryptedHeaders;
        let sealed: SetupCredentialCiphertext | undefined;
        if (review.state === State.APPROVED && encrypted) {
          this.protocol.sourceAuthority(requested, previous.witness);
          sealed = this.protocol.decodeSealed(Buffer.from(encrypted, "base64"));
        }
        return { review, sealed };
      }
      if (expiry <= now) throw new ConnectError("The receiving offer expired.", Code.FailedPrecondition);
      this.#capacity(scope, now);
      const { witness } = this.protocol.sourceAuthority(requested);
      const requester = store.getDevice(actor.connection.deviceId).name;
      const next = { ...this.#owner(actor), offer: encoded, requester, witness, expiresAt: expiry, state: State.PENDING } satisfies Offered;
      store.setSetting("service", scope, offer.transferId, next);
      created = true;
      return { review: this.#review(next, now) };
    });
    if (created) reviewsChanged(this.host.store);
    return result;
  }

  list(actor: SetupCredentialTransferActor) {
    this.#assertDesktop(actor);
    const now = this.#now();
    return this.host.store.listSettings("service", this.protocol.sourceScope).map(row => row.value as Offered)
      .filter(row => row.expiresAt > now && row.state === State.PENDING).map(row => this.#review(row, now));
  }

  receipts(actor: SetupCredentialTransferActor) {
    this.#assertDesktop(actor);
    const now = this.#now(), owner = this.#owner(actor);
    const rows = this.host.store.listSettings("service", this.protocol.destinationScope).map(item => item.value as Receiving)
      .filter(row => row.connectionId === owner.connectionId && row.connectionDigest === owner.connectionDigest)
      .sort((a, b) => b.expiresAt - a.expiresAt);
    return {
      received: rows.filter(row => row.applied && row.expiresAt + RECEIPT_MS > now).slice(0, 32).map(row => this.#importReceipt(row)),
      pending: rows.filter(row => !row.applied && row.expiresAt > now && row.receivedEnvelope).slice(0, MAX_ACTIVE).map(row => this.#importReceipt(row))
    };
  }

  async resume(actor: SetupCredentialTransferActor, id: string) {
    this.#assertDesktop(actor);
    if (!ID.test(id)) throw new ConnectError("Choose the original credential transfer identifier.", Code.InvalidArgument);
    const row = this.host.store.findSetting<Receiving>("service", this.protocol.destinationScope, id)?.value;
    if (!row) throw new ConnectError("The receiving review was not found.", Code.NotFound);
    this.#assertOwner(actor, row);
    if (row.applied) {
      if (row.expiresAt + RECEIPT_MS <= this.#now()) throw new ConnectError("The receiving receipt expired.", Code.NotFound);
      await this.#publishManagedCredential(row);
    } else {
      if (!row.receivedEnvelope || row.expiresAt <= this.#now()) {
        throw new ConnectError("The original receiving review has no usable sealed reply.", Code.FailedPrecondition);
      }
      await this.apply(actor, id, this.protocol.decodeSealed(Buffer.from(row.receivedEnvelope, "base64")));
    }
    actor.assertCurrent();
    return this.#importReceipt(row);
  }

  resolve(actor: SetupCredentialTransferActor, id: string, approve: boolean) {
    this.#assertDesktop(actor);
    const scope = this.protocol.sourceScope;
    const result = this.host.store.transaction(store => {
      const row = store.findSetting<Offered>("service", scope, id)?.value;
      if (!row) throw new ConnectError("The source review was not found.", Code.NotFound);
      const now = this.#now(), review = this.#review(row, now);
      if (review.state !== State.PENDING) return review;
      let next: Offered = { ...row, state: State.DECLINED };
      if (approve) {
        store.authorizeConnection(row.connectionId, row.connectionDigest);
        const offer = this.#readOffer(row), authority = this.protocol.sourceAuthority(review.subject, row.witness);
        const identity = generateNodeSyncIdentity();
        let data: Buffer | undefined;
        try {
          data = Buffer.from(JSON.stringify(authority.read()), "utf8");
          if (data.byteLength > MAX_SEALED_BYTES) throw new Error("Too many credential bytes.");
          const sealed = encryptNodeSyncBytes(this.protocol.purpose, data, identity.privateKey, offer.destinationPublicKey, this.#context(offer));
          const reply = this.protocol.encodeSealed({ sourcePublicKey: identity.publicKey, iv: sealed.iv, authenticationTag: sealed.tag, ciphertext: sealed.ciphertext });
          next = { ...row, state: State.APPROVED, encryptedReply: Buffer.from(reply).toString("base64") };
        } catch { throw new ConnectError("The original credentials are unavailable for transfer.", Code.FailedPrecondition); }
        finally { data?.fill(0); }
      }
      actor.assertCurrent();
      store.setSetting("service", scope, id, next);
      return this.#review(next, now);
    });
    reviewsChanged(this.host.store);
    return result;
  }

  async apply(actor: SetupCredentialTransferActor, id: string, sealed?: SetupCredentialCiphertext) {
    this.#assertDesktop(actor);
    if (!ID.test(id) || !sealed || !isValidNodeSyncPublicKey(sealed.sourcePublicKey) || sealed.iv.length !== 16
      || sealed.authenticationTag.length !== 24 || !sealed.ciphertext.length || sealed.ciphertext.length > MAX_SEALED_BYTES) {
      throw new ConnectError("The sealed credential reply is invalid.", Code.InvalidArgument);
    }
    const scope = this.protocol.destinationScope;
    const row = this.host.store.findSetting<Receiving>("service", scope, id)?.value;
    if (!row) throw new ConnectError("The receiving review was not found.", Code.NotFound);
    this.#assertOwner(actor, row);
    const envelope = this.protocol.encodeSealed(sealed);
    const envelopeDigest = digest(envelope);
    if (row.envelopeDigest && row.envelopeDigest !== envelopeDigest) throw new ConnectError("The original sealed reply changed.", Code.AlreadyExists);
    const offer = this.#readOffer(row), subject = this.protocol.validateSubject(this.protocol.subject(offer));
    const receipt = { transferId: id, subjectId: this.protocol.subjectId(subject) };
    if (row.applied) {
      await this.#publishManagedCredential(row);
      actor.assertCurrent();
      return receipt;
    }
    const destinationWitness = this.protocol.assertDestinationAvailable(subject, envelopeDigest);
    if (row.destinationWitness && destinationWitness !== row.destinationWitness) {
      throw new ConnectError("The reviewed receiving credential owner changed.", Code.FailedPrecondition);
    }
    if (row.expiresAt <= this.#now() || !row.receivingKey) throw new ConnectError("The receiving review expired.", Code.FailedPrecondition);
    if (this.#receiving.has(id)) throw new ConnectError("The original credential import is running.", Code.Aborted);
    this.#receiving.add(id);
    let data: Buffer | undefined;
    try {
      let decoded: ReturnType<typeof this.protocol.parse>;
      try {
        data = decryptNodeSyncBytes(this.protocol.purpose, { iv: sealed.iv, tag: sealed.authenticationTag, ciphertext: Buffer.from(sealed.ciphertext) },
          this.host.vault.open(row.receivingKey, this.#keyScope(offer)), sealed.sourcePublicKey, this.#context(offer));
        decoded = this.protocol.parse(data, subject, this.#now());
      } catch { throw new ConnectError("The sealed credentials do not match this receiving review.", Code.FailedPrecondition); }
      const assertCurrent = () => {
        this.#assertDesktop(actor);
        this.#assertOwner(actor, row);
        const now = this.#now();
        if (row.expiresAt <= now || decoded.secrets.some(secret => secret.expiresAt !== undefined && secret.expiresAt <= now)) {
          throw new ConnectError("The original credentials or receiving review expired.", Code.FailedPrecondition);
        }
      };
      const reservations = reservationsFor(row) ?? decoded.secrets.map(({ kind, providerId }) => ({
        reference: "cred_managed_" + randomUUID(), kind, ...(providerId === undefined ? {} : { providerId })
      }));
      if (reservations.length !== decoded.secrets.length) throw new ConnectError("The original credential reservation changed.", Code.Aborted);
      const { receivedEnvelope: _previousEnvelope, ...record } = row;
      let pending: Receiving = { ...record, envelopeDigest, reservations,
        ...(typeof destinationWitness === "string" ? { destinationWitness } : {}) } satisfies Receiving;
      assertCurrent();
      const receivedEnvelope = Buffer.from(envelope).toString("base64");
      const savePending = () => this.host.store.setSetting("service", scope, id, { ...pending, receivedEnvelope } satisfies Receiving);
      savePending();
      for (const [index, secret] of decoded.secrets.entries()) {
        const { reference, kind, providerId } = reservations[index]!;
        if (kind !== secret.kind || providerId !== secret.providerId) throw new ConnectError("The original credential reservation changed.", Code.Aborted);
        const credentials = this.host.credentials;
        credentials.reserveManagedSecret({ credentialReferenceId: reference, kind, providerId });
        const before = credentials.find(reference);
        assertCurrent();
        if (!before) {
          if (!await credentials.compareAndSetManagedSecret({ credentialReferenceId: reference, expectedSecret: undefined, secret: secret.value,
            displayName: secret.displayName, kind, providerId, expiresAt: secret.expiresAt })) {
            throw new ConnectError("The reserved credential changed.", Code.Aborted);
          }
        } else if (before.kind !== kind || before.providerId !== providerId || before.expiresAt !== secret.expiresAt
          || credentials.resolve(reference) !== secret.value) {
          throw new ConnectError("The original credential reservation changed.", Code.Aborted);
        }
      }
      let committed = false;
      try {
        await this.protocol.install(subject, decoded.payload, reservations.map(item => item.reference), {
          importDigest: envelopeDigest, assertCurrent,
          stageManagedCredential: async ({ assertCurrent: assertSlot, ...credential }) => {
            const reference = credential.credentialReferenceId;
            if (!this.protocol.managedDestination || committed
              || pending.managedCredentialReference !== undefined && pending.managedCredentialReference !== reference) {
              throw new ConnectError("The original receiving credential slot changed.", Code.Aborted);
            }
            assertSlot();
            if (pending.managedCredentialReference === undefined) {
              pending = { ...pending, managedCredentialReference: reference };
              savePending();
            }
            return this.host.credentials.compareAndSetManagedSecret({ ...credential, expectedSecret: undefined,
              setupTransfer: { digest: envelopeDigest, assertCurrent: assertSlot } });
          },
          commitCatalog: persist => {
            if (this.protocol.managedDestination && (pending.managedCredentialReference === undefined
              || this.host.credentials.setupTransferSlotStatus(pending.managedCredentialReference, envelopeDigest) !== "staged")) {
              throw new ConnectError("The receiving credential slot was not staged.", Code.Aborted);
            }
            this.host.store.transaction(store => {
              assertCurrent();
              persist();
              store.setSetting("service", scope, id, { ...pending, receivingKey: undefined, applied: true } satisfies Receiving);
            });
            committed = true;
          }
        });
      } catch (error) {
        if (!committed) throw error;
      }
      if (!committed) throw new ConnectError("The receiving catalog did not commit the transfer.", Code.Aborted);
      await this.#publishManagedCredential(pending);
      for (const { reference, kind, providerId } of reservations) this.host.credentials.releaseImportedSetupCredential(reference, kind, providerId);
      await this.protocol.afterCommit?.().catch(() => undefined);
      actor.assertCurrent();
      return receipt;
    } finally { this.#receiving.delete(id); data?.fill(0); }
  }

  async #publishManagedCredential(row: Receiving): Promise<void> {
    if (this.protocol.managedDestination && row.envelopeDigest !== undefined) {
      await this.host.credentials.settleSetupTransferWrite(row.envelopeDigest, row.managedCredentialReference, "applied");
    }
  }

  #assertDesktop(actor: SetupCredentialTransferActor): void {
    actor.assertCurrent();
    if (!actor.localDesktop) throw new ConnectError("Review the credentials on the local managed Desktop.", Code.PermissionDenied);
  }

  #owner(actor: SetupCredentialTransferActor) {
    return { connectionId: actor.connection.id, connectionDigest: actor.connection.authKeyDigest };
  }

  #assertOwner(actor: SetupCredentialTransferActor, row: TransferRecord): void {
    if (row.connectionId !== actor.connection.id || row.connectionDigest !== actor.connection.authKeyDigest) {
      throw new ConnectError("This transfer belongs to another connection.", Code.PermissionDenied);
    }
  }

  #capacity(scope: string, now: number): void {
    if (this.host.store.listSettings("service", scope).filter(row => (row.value as TransferRecord).expiresAt > now).length >= MAX_ACTIVE) {
      throw new ConnectError("Too many recent credential transfers.", Code.ResourceExhausted);
    }
  }

  #now(): number { return this.host.now?.() ?? Date.now(); }
  #encodeOffer(offer: Offer): string { return Buffer.from(this.protocol.encodeOffer(offer)).toString("base64"); }
  #readOffer(row: TransferRecord): Offer { return this.protocol.decodeOffer(Buffer.from(row.offer, "base64")); }
  #keyScope(offer: Offer): string { return "joko:" + this.protocol.purpose + ":receiving:" + this.#context(offer).transferId; }

  #importReceipt(row: Receiving) {
    const offer = this.#readOffer(row), subject = this.protocol.validateSubject(this.protocol.subject(offer));
    return { transferId: offer.transferId, itemId: this.protocol.subjectId(subject), displayName: this.protocol.subjectName(subject),
      sourceServerId: offer.sourceServerId };
  }

  #context(offer: Offer) {
    return { sourceNodeId: offer.sourceServerId, destinationNodeId: offer.destinationServerId,
      transferId: digest(this.protocol.encodeOffer(offer)), totalChunks: 1 };
  }

  #isSameOffer(offer: Offer, sourceServerId: string, subject: Subject): boolean {
    const current = this.protocol.subject(offer);
    return offer.sourceServerId === sourceServerId && current !== undefined && this.protocol.sameSubject(current, subject);
  }

  #review(row: Offered, now: number): SetupCredentialReview<Subject> {
    const offer = this.#readOffer(row);
    return { transferId: offer.transferId, subject: this.protocol.validateSubject(this.protocol.subject(offer)),
      requesterDeviceName: row.requester, confirmationCode: this.#context(offer).transferId.slice(0, 8).toUpperCase(),
      state: row.expiresAt <= now ? State.EXPIRED : row.state, expiresAt: offer.expiresAt };
  }
}
