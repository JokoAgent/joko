import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fromProtoModelTokenPrices, fromProtoModelReferenceTariff } from "./model-pricing-projection.js";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@joko/connection-transport/node";
import * as contract from "@joko/contracts";
import type { ProviderModel } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import { PROVIDER_SHARING_RECIPIENT_HEADER, PROVIDER_SHARING_SOURCE_DEVICE_HEADER } from "./provider-sharing-host.js";
import { isTransientProviderShareRefreshError, PROVIDER_SHARE_AUTHORITY_GRACE_MS, ProviderShareAuthorityContinuity,
  type ProviderShareClock } from "./provider-sharing-continuity.js";
import { providerSharingBackendId, providerSharingReshareKey, type ProviderSharingDirectoryPort, type ProviderSharingReceivedIdentity,
  type ProviderSharingReceivedEntry, type ProviderSharingRecipient } from "./provider-sharing-ports.js";

export interface ProviderSharingHomeAuthority { readonly deviceId: string; readonly signal: AbortSignal; assertCurrent(): void; }
export interface ProviderSharingRemote {
  readonly guest: Client<typeof contract.ProviderSharingGuestService>; readonly native: Client<typeof contract.HostedAgentService>;
  verify(expected: string | undefined, signal: AbortSignal): Promise<string>;
}
export interface ProviderSharingRemoteOptions {
  readonly origin: string; readonly serverId?: string; readonly authorization?: () => string; readonly sourceDeviceId?: string;
  readonly endpointPublicKey: string;
  readonly recipientKey?: string; readonly assertCurrent: () => void;
}
interface StoredIntent {
  readonly id: string; readonly joinId: string; readonly requestId: string; readonly bodyHash: string; readonly deviceId: string;
  readonly endpointPublicKey: string;
  readonly preview: string; readonly person: { readonly name: string; readonly avatarUrl?: string };
  readonly requestCredential: EncryptedCredential; memberCredential?: EncryptedCredential;
  request?: string; status: string; errorCode: string;
}
interface StoredJoin { value: string; readonly endpointPublicKey: string; credential?: EncryptedCredential; }
interface ShutdownWatch {
  readonly controller: AbortController;
  readonly generation: bigint;
  readonly credential: EncryptedCredential;
  restarting: boolean;
}
const RECEIVED_NOTES = "provider-sharing.received-notes.v1";
interface LocalNote { readonly hostServerId: string; readonly memberId: string; readonly shareId: string; readonly revision: number; readonly text: string; }
interface HomeDisk { readonly format: 1; readonly serverId: string; readonly intents: readonly StoredIntent[]; readonly joined: readonly [string, StoredJoin][];
  readonly actions: readonly { readonly id: string; readonly kind: string; readonly bodyHash: string; readonly joinId: string; readonly status: string }[]; }
export class ProviderSharingHome implements ProviderSharingDirectoryPort {
  readonly localSourceDeviceId: string;
  readonly #intents = new Map<string, StoredIntent>(); readonly #joins = new Map<string, StoredJoin>();
  readonly #actions = new Map<string, HomeDisk["actions"][number]>(); readonly #listeners = new Set<() => void>();
  readonly #flights = new Map<string, Promise<unknown>>();
  readonly #reshareStates = new Map<string, ReadonlyMap<string, symbol>>();
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #continuity: ProviderShareAuthorityContinuity;
  readonly #shutdownWatches = new Map<string, ShutdownWatch>();
  #saveFlight = Promise.resolve(); #closed = false;
  constructor(readonly options: { readonly directory: string; readonly serverId: string; readonly vault: CredentialVault; readonly store: OperationalStore;
    readonly connect?: (options: ProviderSharingRemoteOptions) => ProviderSharingRemote;
    readonly clock?: ProviderShareClock; readonly authorityGraceMs?: number }) {
    this.localSourceDeviceId = options.serverId;
    this.#continuity = new ProviderShareAuthorityContinuity(
      () => { this.reconcileExpired(true); },
      options.clock,
      options.authorityGraceMs ?? PROVIDER_SHARE_AUTHORITY_GRACE_MS,
    );
  }
  async initialize(): Promise<void> {
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 }); let text: string;
    try { text = await readFile(join(this.options.directory, "home.json"), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw invalid(); const value = JSON.parse(text) as HomeDisk;
    if (!value || value.format !== 1 || value.serverId !== this.options.serverId || !Array.isArray(value.intents) || !Array.isArray(value.joined) || !Array.isArray(value.actions)) throw invalid();
    for (const intent of value.intents) { id(intent.id); id(intent.joinId); id(intent.requestId); if (!/^[a-f0-9]{64}$/u.test(intent.bodyHash) || this.#intents.has(intent.id)) throw invalid();
      contract.taskShareEndpointPublicKey(intent.endpointPublicKey);
      this.checkPreview(fromJsonString(contract.ProviderSharingPreviewSchema, intent.preview));
      this.#intents.set(intent.id, { ...intent, status: ["prepared", "sent"].includes(intent.status) ? "unknown" : intent.status }); }
    for (const [joinId, stored] of value.joined) { const received = this.parseReceived(stored.value); if (received.joinId !== joinId || this.#joins.has(joinId)) throw invalid();
      contract.taskShareEndpointPublicKey(stored.endpointPublicKey);
      if (received.state === "active") stored.value = toJsonString(contract.ProviderSharingReceivedSchema, { ...received, state: "unavailable" });
      this.#joins.set(joinId, stored); }
    for (const action of value.actions) { id(action.id); id(action.joinId); if (!["leave", "withdraw"].includes(action.kind) || !["prepared", "unknown", "complete"].includes(action.status)
      || !/^[a-f0-9]{64}$/u.test(action.bodyHash) || this.#actions.has(action.id)) throw invalid(); this.#actions.set(action.id, { ...action, status: action.status === "prepared" ? "unknown" : action.status }); }
  }
  subscribe(listener: () => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  received(): readonly contract.ProviderSharingReceived[] { this.reconcileExpired(false); return [...this.#joins.values()].map(row => this.parseReceived(row.value)); }
  intents(): readonly contract.ProviderSharingIntent[] { return [...this.#intents.values()].map(row => this.publicIntent(row)); }
  listReceived(): readonly ProviderSharingReceivedEntry[] {
    return this.received().map(row => ({ joinId: row.joinId, shareId: row.shareId, memberId: row.memberId, generation: integer(row.generation),
      hostServerId: row.hostServerId, nativeBackendId: row.nativeBackendId, backendId: row.backendId, providerId: row.providerId,
      displayName: row.providerName, ownerName: row.owner?.name ?? "", models: row.models.map(fromModel), sourceNodeId: row.hostServerId,
      state: row.state as ProviderSharingReceivedEntry["state"], trustedForCredentials: row.trustedForCredentials === true }));
  }
  async preview(link: string, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingPreview> {
    this.check(auth); const parsed = contract.parseProviderSharingLink(link), remote = this.remote({ origin: parsed.origin, endpointPublicKey: parsed.endpointPublicKey, assertCurrent: () => this.check(auth) });
    const serverId = await remote.verify(undefined, auth.signal); this.check(auth);
    const result = await remote.guest.inspectProviderShare({ invitation: parsed.secret }, { signal: auth.signal }); this.check(auth);
    const preview = this.checkPreview(result.preview); if (preview.hostServerId !== serverId) throw denied();
    if (serverId === this.options.serverId) throw new ConnectError("This Provider already belongs to your Home.", Code.FailedPrecondition);
    return create(contract.ProviderSharingPreviewSchema, { ...preview, hostOrigin: parsed.origin });
  }
  apply(input: contract.ApplyProviderShareRequest, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingIntent> {
    return this.single(`apply:${id(input.operationId)}`, async () => {
      this.check(auth); const parsed = contract.parseProviderSharingLink(input.link), person = safePerson(input.person);
      const bodyHash = hash(JSON.stringify([parsed.origin, parsed.endpointPublicKey, hash(parsed.secret), person])); let intent = this.#intents.get(input.operationId);
      if (intent) { if (intent.bodyHash !== bodyHash) throw denied(); return this.recover(intent, auth); }
      const preview = await this.preview(input.link, auth); this.check(auth);
      if (preview.state !== "unused" || Number(preview.expiresAtMs) <= Date.now()) throw new ConnectError("This invitation is used or expired.", Code.FailedPrecondition);
      const joinId = `received-${randomUUID()}`, requestId = `request-${randomUUID()}`, requestSecret = randomBytes(32).toString("base64url"), memberSecret = randomBytes(32).toString("base64url");
      const reference = this.reference(joinId, preview, parsed.endpointPublicKey);
      intent = { id: input.operationId, joinId, requestId, bodyHash, deviceId: auth.deviceId, preview: toJsonString(contract.ProviderSharingPreviewSchema, preview), person,
        endpointPublicKey: parsed.endpointPublicKey,
        requestCredential: this.options.vault.seal(requestSecret, reference + ":request"), memberCredential: this.options.vault.seal(memberSecret, reference + ":member"), status: "prepared", errorCode: "" };
      this.#intents.set(input.operationId, intent); await this.save(); this.check(auth);
      try {
        intent.status = "sent"; await this.save(); this.check(auth);
        const remote = this.remote({ origin: parsed.origin, endpointPublicKey: intent.endpointPublicKey, serverId: preview.hostServerId, assertCurrent: () => this.check(auth) });
        const response = await remote.guest.submitProviderShareRequest({ requestId, invitation: parsed.secret, homeServerId: this.options.serverId, deviceId: auth.deviceId,
          person, requestSha256Hex: hash(requestSecret), credentialSha256Hex: hash(memberSecret) }, { signal: auth.signal });
        this.check(auth); await this.accept(intent, response); this.check(auth);
      } catch (error) { intent.status = "unknown"; intent.errorCode = safeCode(error); await this.save(); this.check(auth); }
      this.changed(); return this.publicIntent(intent);
    });
  }
  async refresh(auth: ProviderSharingHomeAuthority): Promise<void> {
    this.check(auth);
    await Promise.all([...this.#intents.values()].filter(row => ["pending", "prepared", "sent", "unknown"].includes(row.status)).map(row => this.single(`recover:${row.id}`, () => this.recover(row, auth))));
    // A prior read may predate a membership or model change acknowledged to the caller.
    await Promise.all([...this.#joins.keys()].map(joinId => this.enqueue(`refresh:${joinId}`, () => this.refreshJoin(joinId, auth))));
    for (const action of this.#actions.values()) if (action.status === "unknown" && action.kind === "leave") await this.leave(action.id, action.joinId, auth);
    this.check(auth);
  }
  withdraw(operationId: string, applicationId: string, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingIntent> {
    return this.single(`withdraw:${id(operationId)}`, async () => {
      this.check(auth); const intent = this.#intents.get(id(applicationId)); if (!intent) throw invalid(); const preview = this.intentPreview(intent);
      const secret = this.options.vault.open(intent.requestCredential, this.reference(intent.joinId, preview) + ":request");
      const bodyHash = hash(JSON.stringify([applicationId])); this.action(operationId, "withdraw", bodyHash, intent.joinId); await this.save(); this.check(auth);
      try { const remote = this.remote({ origin: preview.hostOrigin, endpointPublicKey: intent.endpointPublicKey, serverId: preview.hostServerId, authorization: () => `ProviderShareRequest ${secret}`, assertCurrent: () => this.check(auth) });
        const response = await remote.guest.withdrawProviderShareRequest({ operationId, requestId: intent.requestId }, { signal: auth.signal }); this.check(auth); await this.accept(intent, response);
        this.#actions.set(operationId, { ...this.#actions.get(operationId)!, status: "complete" });
      } catch (error) { intent.errorCode = safeCode(error); this.#actions.set(operationId, { ...this.#actions.get(operationId)!, status: "unknown" }); }
      await this.save(); this.check(auth); this.changed(); return this.publicIntent(intent);
    });
  }
  leave(operationId: string, joinId: string, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingReceived> {
    return this.single(`leave:${id(operationId)}`, () => this.leaveOnce(operationId, joinId, auth));
  }
  private async leaveOnce(operationId: string, joinId: string, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingReceived> {
    this.check(auth); const stored = this.#joins.get(id(joinId)); if (!stored) throw invalid(); const original = this.parseReceived(stored.value);
    const bodyHash = hash(JSON.stringify([joinId])); const previous = this.#actions.get(id(operationId)); this.action(operationId, "leave", bodyHash, joinId);
    if (original.state === "removed") { this.#actions.set(operationId, { ...this.#actions.get(operationId)!, status: "complete" }); await this.save(); return original; }
    if (!stored.credential) throw denied(); const secret = this.options.vault.open(stored.credential, this.reference(joinId, original));
    await this.save(); this.check(auth);
    const remote = this.remote({ origin: original.hostOrigin, endpointPublicKey: stored.endpointPublicKey, serverId: original.hostServerId, authorization: () => `ProviderShareGuest ${secret}`, assertCurrent: () => this.check(auth) });
    try {
      if (previous?.status === "unknown") {
        try { const receipt = await remote.guest.getProviderShareLeaveReceipt({ operationId, shareId: original.shareId }, { signal: auth.signal }); this.check(auth); if (receipt.member?.status !== "left") throw denied(); }
        catch (error) { if (!(error instanceof ConnectError && error.code === Code.NotFound)) throw error;
          const receipt = await remote.guest.leaveProviderShare({ operationId, shareId: original.shareId }, { signal: auth.signal }); this.check(auth); if (receipt.member?.status !== "left") throw denied(); }
      } else { const receipt = await remote.guest.leaveProviderShare({ operationId, shareId: original.shareId }, { signal: auth.signal }); this.check(auth); if (receipt.member?.status !== "left") throw denied(); }
      stored.value = toJsonString(contract.ProviderSharingReceivedSchema, { ...original, state: "removed", models: [], trustedForCredentials: false }); this.eraseMemberCredential(joinId);
      this.#actions.set(operationId, { ...this.#actions.get(operationId)!, status: "complete" }); this.#reshareStates.delete(joinId); this.#continuity.clear(joinId);
    } catch { this.#actions.set(operationId, { ...this.#actions.get(operationId)!, status: "unknown" }); throw unavailable(); }
    finally { await this.save(); this.changed(); }
    return this.parseReceived(stored.value);
  }
  assertReceived(identity: ProviderSharingReceivedIdentity): void {
    if (this.#closed) throw unavailable(); this.reconcileExpired(false); const row = this.get(identity.joinId);
    if (row.state !== "active" || row.shareId !== identity.shareId || row.memberId !== identity.memberId || Number(row.generation) !== identity.generation
      || row.hostServerId !== identity.hostServerId || row.nativeBackendId !== identity.nativeBackendId || row.providerId !== identity.providerId) throw denied();
  }
  providerRestarting(identity: ProviderSharingReceivedIdentity): boolean {
    try { this.assertReceived(identity); } catch { return false; }
    const watch = this.#shutdownWatches.get(identity.joinId);
    return watch?.restarting === true && watch.generation === BigInt(identity.generation)
      && this.#joins.get(identity.joinId)?.credential === watch.credential && this.#continuity.remainingMs(identity.joinId) > 0;
  }
  isTrustedForCredentials(identity: ProviderSharingReceivedIdentity): boolean {
    if (this.#closed) return false;
    this.reconcileExpired(false);
    const stored = this.#joins.get(identity.joinId);
    if (!stored) return false;
    const row = this.parseReceived(stored.value);
    return row.state === "active" && row.trustedForCredentials === true
      && row.shareId === identity.shareId && row.memberId === identity.memberId && Number(row.generation) === identity.generation
      && row.hostServerId === identity.hostServerId && row.nativeBackendId === identity.nativeBackendId && row.providerId === identity.providerId;
  }
  manageReceivedNotes(request: contract.ManageReceivedProviderShareNotesRequest, auth: ProviderSharingHomeAuthority) {
    const store = this.options.store;
    const read = (row: contract.ProviderSharingReceived) => {
      const saved = store.findSetting<LocalNote>("service", RECEIVED_NOTES, row.joinId)?.value;
      if (saved !== undefined && (!saved || saved.hostServerId !== row.hostServerId || saved.shareId !== row.shareId || saved.memberId !== row.memberId
        || !Number.isSafeInteger(saved.revision) || saved.revision < 1 || typeof saved.text !== "string"
        || saved.text.length > contract.MAX_PROVIDER_SHARE_NOTE_LENGTH || contract.normalizeProviderShareNote(saved.text) !== saved.text)) throw invalid();
      return { joinId: row.joinId, shareId: row.shareId, memberId: row.memberId, memberGeneration: row.generation,
        revision: BigInt(saved?.revision ?? 0), text: saved?.text ?? "" };
    };
    this.check(auth);
    return store.transaction(() => {
      const input = request.change;
      if (input) {
        const row = this.get(input.joinId);
        if (row.state === "removed" || row.shareId !== input.shareId || row.memberId !== input.memberId || row.generation !== input.memberGeneration) throw denied();
        if (input.note.length > contract.MAX_PROVIDER_SHARE_NOTE_LENGTH) throw invalid();
        const body = { joinId: row.joinId, memberId: row.memberId, shareId: row.shareId, hostServerId: row.hostServerId,
          generation: integer(row.generation), expected: input.expectedNoteRevision.toString(), text: contract.normalizeProviderShareNote(input.note) };
        store.runOperation({ id: id(input.operationId), kind: "provider_share_received_note", body }, () => {
          const current = read(row);
          if (current.revision !== input.expectedNoteRevision) throw new ConnectError("The local note changed.", Code.FailedPrecondition);
          this.check(auth);
          if (body.text !== current.text) store.setSetting("service", RECEIVED_NOTES, row.joinId, {
            hostServerId: row.hostServerId, memberId: row.memberId, shareId: row.shareId, text: body.text, revision: integer(current.revision + 1n)
          } satisfies LocalNote);
          return row.joinId;
        });
      }
      const notes = this.received().filter(row => row.state !== "removed").map(read);
      this.check(auth);
      return create(contract.ManageReceivedProviderShareNotesResponseSchema, { notes });
    });
  }
  setTrustedForCredentials(operationId: string, joinId: string, trusted: boolean, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingReceived> {
    id(operationId);
    const targetJoinId = id(joinId);
    if (typeof trusted !== "boolean") throw invalid();
    return this.enqueue(`trust:${targetJoinId}`, async () => {
      this.check(auth);
      this.reconcileExpired(false);
      const stored = this.#joins.get(targetJoinId);
      if (!stored) throw denied();
      const current = this.parseReceived(stored.value);
      if (current.state === "removed") throw denied();
      if (trusted && current.state !== "active") throw denied();
      const updated = create(contract.ProviderSharingReceivedSchema, { ...current, trustedForCredentials: trusted });
      stored.value = toJsonString(contract.ProviderSharingReceivedSchema, updated);
      await this.save();
      this.check(auth);
      this.changed();
      return this.parseReceived(stored.value);
    });
  }
  trustForCredentials(identity: ProviderSharingReceivedIdentity, signal?: AbortSignal): Promise<void> {
    const targetJoinId = id(identity.joinId);
    return this.enqueue(`trust:${targetJoinId}`, async () => {
      if (this.#closed) throw unavailable();
      signal?.throwIfAborted();
      this.assertReceived(identity);
      const stored = this.#joins.get(targetJoinId);
      if (!stored) throw denied();
      const current = this.parseReceived(stored.value);
      if (current.trustedForCredentials === true) return;
      const updated = create(contract.ProviderSharingReceivedSchema, { ...current, trustedForCredentials: true });
      stored.value = toJsonString(contract.ProviderSharingReceivedSchema, updated);
      await this.save();
      signal?.throwIfAborted();
      this.changed();
    });
  }
  canRelayToRecipient(identity: ProviderSharingReceivedIdentity, recipient: ProviderSharingRecipient) {
    const opaqueReshareKey = providerSharingReshareKey(recipient), approval = this.#reshareStates.get(identity.joinId)?.get(opaqueReshareKey);
    return { approved: approval !== undefined, opaqueReshareKey, assertCurrent: () => {
      this.assertReceived(identity); if (!approval || this.#reshareStates.get(identity.joinId)?.get(opaqueReshareKey) !== approval) throw denied();
    } };
  }
  async syncReshares(identity: ProviderSharingReceivedIdentity, recipients: readonly ProviderSharingRecipient[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted(); this.assertReceived(identity); const row = this.get(identity.joinId), stored = this.#joins.get(identity.joinId)!;
    if (!stored.credential) throw denied(); const secret = this.options.vault.open(stored.credential, this.reference(row.joinId, row));
    const assertCurrent = () => { signal.throwIfAborted(); this.assertReceived(identity); };
    const remote = this.remote({ origin: row.hostOrigin, endpointPublicKey: stored.endpointPublicKey, serverId: row.hostServerId, authorization: () => `ProviderShareGuest ${secret}`, sourceDeviceId: this.localSourceDeviceId, assertCurrent });
    const entries = recipients.map(recipient => ({ key: providerSharingReshareKey(recipient), person: { name: recipient.name, ...(recipient.avatarUrl ? { avatarUrl: recipient.avatarUrl } : {}) } }));
    const approved = new Set<string>(), count = Math.max(1, Math.ceil(entries.length / 256)), batchId = randomBytes(16).toString("base64url");
    for (let index = 0; index < count; index++) {
      assertCurrent(); const chunk = entries.slice(index * 256, (index + 1) * 256), result = await remote.guest.syncProviderReshares({ entries: chunk,
        ...(count > 1 ? { batch: { id: batchId, index, count } } : {}) }, { signal }); assertCurrent();
      if (result.entries.length !== chunk.length || new Set(result.entries.map(entry => entry.key)).size !== chunk.length
        || result.entries.some(entry => !chunk.some(input => input.key === entry.key) || !["pending", "approved", "rejected"].includes(entry.state))
        || result.complete !== (index === count - 1)) throw invalid();
      for (const entry of result.entries) if (entry.state === "approved") approved.add(entry.key);
    }
    assertCurrent();
    // Keep an existing relay live only across uninterrupted approval.
    const previous = this.#reshareStates.get(identity.joinId);
    this.#reshareStates.set(identity.joinId, new Map([...approved].map(key => [key, previous?.get(key) ?? Symbol()])));
    this.changed();
  }
  captureNative(identity: ProviderSharingReceivedIdentity, sourceDeviceId: string, recipient?: ProviderSharingRecipient) {
    this.assertReceived(identity); const row = this.get(identity.joinId), stored = this.#joins.get(identity.joinId)!; if (!stored.credential) throw denied();
    const secret = this.options.vault.open(stored.credential, this.reference(row.joinId, row));
    const consent = recipient ? this.canRelayToRecipient(identity, recipient) : undefined;
    const assertCurrent = () => { this.assertReceived(identity); consent?.assertCurrent(); };
    assertCurrent();
    const remote = this.remote({ origin: row.hostOrigin, endpointPublicKey: stored.endpointPublicKey, serverId: row.hostServerId, authorization: () => `ProviderShareGuest ${secret}`,
      sourceDeviceId: id(sourceDeviceId), ...(consent ? { recipientKey: consent.opaqueReshareKey } : {}), assertCurrent });
    const terminal = this.remote({ origin: row.hostOrigin, endpointPublicKey: stored.endpointPublicKey, serverId: row.hostServerId, authorization: () => `ProviderShareGuest ${secret}`, assertCurrent: () => { if (this.#closed) throw unavailable(); } });
    return { client: new HostedAgentConnectClient(remote.native, assertCurrent), assertCurrent,
      close: async (runId: string, signal: AbortSignal) => { await terminal.guest.closeProviderShareRun({ runId }, { signal }); } };
  }
  async insights(joinId: string, includeUsage: boolean, auth: ProviderSharingHomeAuthority,
    options: { readonly singleAccountOnly?: boolean; readonly cachedQuotaOnly?: boolean; readonly quotaModelId?: string } = {}): Promise<contract.ProviderSharingInsights> {
    this.check(auth); const row = this.get(id(joinId)), stored = this.#joins.get(joinId)!;
    if (!stored.credential || ["paused", "removed"].includes(row.state)) throw denied();
    const generation = row.generation, revision = row.accessRevision, credential = stored.credential;
    const assertCurrent = () => {
      this.check(auth); const current = this.get(joinId);
      if (this.#joins.get(joinId) !== stored || stored.credential !== credential || current.generation !== generation
        || current.accessRevision !== revision || ["paused", "removed"].includes(current.state)) throw denied();
    };
    assertCurrent(); const secret = this.options.vault.open(credential, this.reference(joinId, row));
    const remote = this.remote({ origin: row.hostOrigin, endpointPublicKey: stored.endpointPublicKey, serverId: row.hostServerId,
      authorization: () => `ProviderShareGuest ${secret}`, assertCurrent });
    const response = await remote.guest.readProviderShareInsights({ shareId: row.shareId, includeUsage,
      singleAccountOnly: options.singleAccountOnly === true, cachedQuotaOnly: options.cachedQuotaOnly === true,
      quotaModelId: options.quotaModelId }, { signal: auth.signal }); assertCurrent();
    if (!response.insights) throw invalid();
    return contract.projectProviderSharingInsights(response.insights);
  }
  close(): Promise<void> {
    this.#closed = true;
    for (const joinId of this.#shutdownWatches.keys()) this.stopShutdownWatch(joinId);
    this.#continuity.stop(); this.#listeners.clear(); this.#reshareStates.clear(); return this.#saveFlight;
  }
  private async recover(intent: StoredIntent, auth: ProviderSharingHomeAuthority): Promise<contract.ProviderSharingIntent> {
    this.check(auth); if (!["pending", "unknown", "prepared", "sent"].includes(intent.status)) return this.publicIntent(intent);
    const preview = this.intentPreview(intent), secret = this.options.vault.open(intent.requestCredential, this.reference(intent.joinId, preview) + ":request");
    try { const remote = this.remote({ origin: preview.hostOrigin, endpointPublicKey: intent.endpointPublicKey, serverId: preview.hostServerId, authorization: () => `ProviderShareRequest ${secret}`, assertCurrent: () => this.check(auth) });
      const response = await remote.guest.getProviderShareRequest({ requestId: intent.requestId }, { signal: auth.signal }); this.check(auth); await this.accept(intent, response); this.check(auth);
    } catch (error) { intent.errorCode = safeCode(error); intent.status = "unknown"; await this.save(); this.check(auth); }
    this.changed(); return this.publicIntent(intent);
  }
  private async accept(intent: StoredIntent, result: Pick<contract.SubmitProviderShareRequestResponse, "request" | "member" | "preview">): Promise<void> {
    const preview = this.intentPreview(intent), request = result.request;
    if (!request || request.requestId !== intent.requestId || request.shareId !== preview.shareId || !/^\d{4}$/u.test(request.pairingCode)
      || !["pending", "approved", "rejected", "withdrawn", "expired"].includes(request.status)) throw invalid();
    intent.request = toJsonString(contract.ProviderSharingRequestSchema, request); intent.status = request.status; intent.errorCode = "";
    if (request.status === "approved") {
      const member = result.member; if (!member || !["active", "paused"].includes(member.status) || member.homeServerId !== this.options.serverId || !intent.memberCredential) throw denied();
      const secret = this.options.vault.open(intent.memberCredential, this.reference(intent.joinId, preview) + ":member");
      const received = create(contract.ProviderSharingReceivedSchema, { joinId: intent.joinId, hostOrigin: preview.hostOrigin, hostServerId: preview.hostServerId, shareId: preview.shareId,
        memberId: member.memberId, generation: member.generation, nativeBackendId: preview.backendId, backendId: providerSharingBackendId(intent.joinId, preview.backendId),
        providerId: preview.providerId, providerName: preview.providerName, owner: preview.owner, state: "unavailable", models: [] });
      this.#joins.set(intent.joinId, { value: toJsonString(contract.ProviderSharingReceivedSchema, received), endpointPublicKey: intent.endpointPublicKey, credential: this.options.vault.seal(secret, this.reference(intent.joinId, received)) });
    } else if (["rejected", "withdrawn", "expired"].includes(request.status)) delete intent.memberCredential;
    await this.save();
  }
  private async refreshJoin(joinId: string, auth: ProviderSharingHomeAuthority): Promise<void> {
    this.check(auth); this.reconcileExpired(false); const stored = this.#joins.get(joinId)!; const before = this.parseReceived(stored.value); if (before.state === "removed" || !stored.credential) return;
    const credentialBefore = stored.credential;
    const restarting = this.#shutdownWatches.get(joinId)?.restarting;
    const current = () => this.#joins.get(joinId) === stored && stored.credential === credentialBefore && this.parseReceived(stored.value).state !== "removed";
    const secret = this.options.vault.open(stored.credential, this.reference(joinId, before));
    const confirmedAt = this.#continuity.now();
    try {
      const remote = this.remote({ origin: before.hostOrigin, endpointPublicKey: stored.endpointPublicKey, serverId: before.hostServerId, authorization: () => `ProviderShareGuest ${secret}`, assertCurrent: () => this.check(auth) });
      const result = await remote.guest.readProviderShare({ shareId: before.shareId }, { signal: auth.signal }); this.check(auth);
      if (!current()) return;
      const share = this.checkPreview(result.share), member = result.member;
      if (share.shareId !== before.shareId || share.hostServerId !== before.hostServerId || share.backendId !== before.nativeBackendId || share.providerId !== before.providerId
        || !member || member.memberId !== before.memberId || member.homeServerId !== this.options.serverId || !["active", "paused"].includes(member.status)) throw invalid();
      const catalog = result.catalog, provider = catalog?.backends.find(backend => backend.backendId === before.nativeBackendId)?.providers.find(provider => provider.providerId === before.providerId);
      if (catalog?.backends.some(backend => backend.backendId !== before.nativeBackendId || backend.providers.some(provider => provider.providerId !== before.providerId))) throw invalid();
      const rawState = member.status === "paused" ? "paused" : provider?.connected && provider.remoteInvocationEnabled && provider.models.length ? "active" : "unavailable";
      let state = rawState;
      if (rawState === "active") {
        const remaining = this.#continuity.confirm(joinId, confirmedAt);
        if (remaining <= 0) state = "unavailable";
      } else {
        this.#continuity.clear(joinId);
      }
      const latest = this.parseReceived(stored.value);
      const trustedForCredentials = latest.generation === member.generation && state !== "removed"
        ? latest.trustedForCredentials === true
        : false;
      const value = create(contract.ProviderSharingReceivedSchema, { ...latest, generation: member.generation, providerName: share.providerName, owner: share.owner,
        state, models: provider?.models ?? [], visibility: share.visibility, accessRevision: share.accessRevision, trustedForCredentials });
      stored.value = toJsonString(contract.ProviderSharingReceivedSchema, value);
      if (value.generation !== before.generation || state !== "active") this.#reshareStates.delete(joinId);
      if (value.generation !== before.generation || state !== "active" || restarting || !result.supportsShutdownNotice) {
        this.stopShutdownWatch(joinId);
      }
      if (state === "active" && result.supportsShutdownNotice) this.startShutdownWatch(stored, value, credentialBefore);
    } catch (error) {
      this.check(auth);
      if (!current()) return;
      const latest = this.parseReceived(stored.value);
      if (error instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(error.code)) {
        this.#continuity.clear(joinId);
        stored.value = toJsonString(contract.ProviderSharingReceivedSchema, { ...latest, state: "removed", models: [], trustedForCredentials: false }); this.eraseMemberCredential(joinId); this.#reshareStates.delete(joinId);
      } else if (before.state === "active" && isTransientProviderShareRefreshError(error) && this.#continuity.remainingMs(joinId) > 0) {
        return;
      } else {
        this.#continuity.clear(joinId);
        this.stopShutdownWatch(joinId);
        stored.value = toJsonString(contract.ProviderSharingReceivedSchema, { ...latest, state: "unavailable" });
        this.#reshareStates.delete(joinId);
      }
    }
    await this.save(); this.changed();
  }
  private stopShutdownWatch(joinId: string): void {
    const watch = this.#shutdownWatches.get(joinId);
    this.#shutdownWatches.delete(joinId);
    watch?.controller.abort();
  }
  private startShutdownWatch(stored: StoredJoin, row: contract.ProviderSharingReceived, credential: EncryptedCredential): void {
    const { joinId, generation } = row;
    if (this.#closed || this.#shutdownWatches.has(joinId)) return;
    const watch: ShutdownWatch = { controller: new AbortController(), generation, credential, restarting: false };
    const { signal } = watch.controller;
    this.#shutdownWatches.set(joinId, watch);
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (this.#closed || this.#shutdownWatches.get(joinId) !== watch || this.#joins.get(joinId) !== stored
        || stored.credential !== credential || this.#continuity.remainingMs(joinId) <= 0) throw denied();
      const current = this.parseReceived(stored.value);
      if (current.state !== "active" || current.generation !== generation || current.memberId !== row.memberId
        || current.hostServerId !== row.hostServerId || current.shareId !== row.shareId) throw denied();
    };
    // The pinned Home transport rechecks server identity before each request.
    // A watch cannot refresh the grant, catalog, or credential trust deadline.
    void (async () => {
      const remote = this.remote({ origin: row.hostOrigin, endpointPublicKey: stored.endpointPublicKey,
        serverId: row.hostServerId, assertCurrent,
        authorization: () => { assertCurrent(); return `ProviderShareGuest ${this.options.vault.open(credential, this.reference(joinId, row))}`; } });
      while (!signal.aborted) {
        const startedAt = performance.now();
        const result = await remote.guest.readProviderShare({ shareId: row.shareId, watchShutdownGeneration: generation },
          { signal, timeoutMs: 32_000 });
        assertCurrent();
        if (!result.supportsShutdownNotice || result.share || result.member || result.catalog) return;
        if (result.providerShutdownGeneration !== undefined) {
          watch.restarting = result.providerShutdownGeneration === generation;
          if (watch.restarting && result.shutdownReceipt && result.shutdownReceipt.length <= 64) {
            await remote.guest.readProviderShare({ shareId: row.shareId, watchShutdownGeneration: generation,
              shutdownReceipt: result.shutdownReceipt }, { signal, timeoutMs: 750 });
          }
          return;
        }
        if (performance.now() - startedAt < 20_000) return;
      }
    })().catch(() => { /* An interrupted watch carries no shutdown signal. */ }).finally(() => {
      if (!watch.restarting && this.#shutdownWatches.get(joinId) === watch) this.stopShutdownWatch(joinId);
    });
  }
  private reconcileExpired(notifySynchronously: boolean): void {
    if (this.#closed) return;
    const expired = this.#continuity.expiredIds();
    if (expired.size === 0) return;
    let changed = false;
    for (const joinId of expired) {
      this.stopShutdownWatch(joinId);
      const stored = this.#joins.get(joinId);
      if (!stored) { this.#continuity.clear(joinId); continue; }
      const row = this.parseReceived(stored.value);
      if (row.state === "active") {
        stored.value = toJsonString(contract.ProviderSharingReceivedSchema, { ...row, state: "unavailable" });
        this.#reshareStates.delete(joinId);
        changed = true;
      }
    }
    if (changed) {
      void this.save();
      if (notifySynchronously) this.changed();
      else queueMicrotask(() => { if (!this.#closed) this.changed(); });
    }
  }
  private get(joinId: string): contract.ProviderSharingReceived { const row = this.#joins.get(id(joinId)); if (!row) throw denied(); return this.parseReceived(row.value); }
  private eraseMemberCredential(joinId: string): void {
    this.stopShutdownWatch(joinId);
    this.options.store.deleteSetting("service", RECEIVED_NOTES, joinId);
    const join = this.#joins.get(joinId); if (join) delete join.credential;
    for (const intent of this.#intents.values()) if (intent.joinId === joinId) delete intent.memberCredential;
  }
  private parseReceived(text: string): contract.ProviderSharingReceived {
    const row = fromJsonString(contract.ProviderSharingReceivedSchema, text); id(row.joinId); id(row.shareId); id(row.memberId); id(row.hostServerId); id(row.nativeBackendId); id(row.providerId);
    contract.taskShareOrigin(row.hostOrigin); integer(row.generation);
    if (row.backendId !== providerSharingBackendId(row.joinId, row.nativeBackendId) || !["active", "paused", "removed", "unavailable"].includes(row.state)) throw invalid(); return row;
  }
  private intentPreview(intent: StoredIntent): contract.ProviderSharingPreview { return this.checkPreview(fromJsonString(contract.ProviderSharingPreviewSchema, intent.preview)); }
  private checkPreview(row: contract.ProviderSharingPreview | undefined): contract.ProviderSharingPreview {
    if (!row) throw invalid(); id(row.hostServerId); id(row.shareId); id(row.backendId); id(row.providerId); contract.taskShareOrigin(row.hostOrigin); safePerson(row.owner); return row;
  }
  private publicIntent(intent: StoredIntent): contract.ProviderSharingIntent { return create(contract.ProviderSharingIntentSchema, { operationId: intent.id, joinId: intent.joinId,
    status: intent.status, errorCode: intent.errorCode, preview: this.intentPreview(intent), ...(intent.request ? { request: fromJsonString(contract.ProviderSharingRequestSchema, intent.request) } : {}) }); }
  private reference(joinId: string, row: Pick<contract.ProviderSharingPreview, "hostServerId" | "hostOrigin" | "shareId">, endpointPublicKey?: string): string {
    const pin = contract.taskShareEndpointPublicKey(endpointPublicKey ?? this.#joins.get(joinId)?.endpointPublicKey ?? [...this.#intents.values()].find(intent => intent.joinId === joinId)?.endpointPublicKey ?? "");
    return `provider-sharing:${this.options.serverId}:${joinId}:${row.hostServerId}:${row.shareId}:${row.hostOrigin}:${pin}`;
  }
  private action(id: string, kind: string, bodyHash: string, joinId: string): void { const previous = this.#actions.get(id);
    if (previous && (previous.kind !== kind || previous.bodyHash !== bodyHash || previous.joinId !== joinId)) throw denied();
    if (!previous) this.#actions.set(id, { id, kind, bodyHash, joinId, status: "prepared" }); }
  private remote(options: ProviderSharingRemoteOptions): ProviderSharingRemote { return (this.options.connect ?? createProviderSharingRemote)(options); }
  private check(auth: ProviderSharingHomeAuthority): void { if (this.#closed) throw unavailable(); auth.signal.throwIfAborted(); auth.assertCurrent(); }
  private single<T>(key: string, task: () => Promise<T>): Promise<T> { const old = this.#flights.get(key); if (old) return old as Promise<T>;
    const promise = task().finally(() => { if (this.#flights.get(key) === promise) this.#flights.delete(key); }); this.#flights.set(key, promise); return promise; }
  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(() => undefined, () => undefined).finally(() => {
      if (this.#queues.get(key) === tail) this.#queues.delete(key);
    });
    this.#queues.set(key, tail);
    return run;
  }
  private save(): Promise<void> {
    const value: HomeDisk = { format: 1, serverId: this.options.serverId, intents: [...this.#intents.values()].map(row => ({ ...row })), joined: [...this.#joins].map(([id, row]) => [id, { ...row }]), actions: [...this.#actions.values()].map(row => ({ ...row })) };
    const text = JSON.stringify(value); if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw invalid();
    const promise = this.#saveFlight.then(async () => { const temporary = join(this.options.directory, `.home-${randomUUID()}.tmp`);
      try { const file = await open(temporary, "wx", 0o600); try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
        await rename(temporary, join(this.options.directory, "home.json")); } finally { await unlink(temporary).catch(() => {}); } });
    this.#saveFlight = promise.catch(() => {}); return promise;
  }
  private changed(): void { for (const listener of this.#listeners) listener(); }
}
/** No redirect following and no credentials in server-identity discovery. */
export function createProviderSharingRemote(options: ProviderSharingRemoteOptions): ProviderSharingRemote {
  const baseUrl = contract.taskShareOrigin(options.origin), endpointPublicKey = contract.taskShareEndpointPublicKey(options.endpointPublicKey), plain = createConnectTransport({ baseUrl, endpointPublicKey, httpVersion: "1.1", useBinaryFormat: true, defaultTimeoutMs: 15_000 });
  const identity = createClient(contract.ConnectionService, plain);
  const verify = async (expected: string | undefined, signal: AbortSignal) => { options.assertCurrent(); signal.throwIfAborted();
    const result = await identity.getServerInfo({}, { signal }); options.assertCurrent(); signal.throwIfAborted(); const actual = id(result.server?.serverId ?? "");
    if (expected !== undefined && actual !== expected) throw denied(); return actual; };
  const authorization: Interceptor = next => async request => {
    options.assertCurrent(); if (options.serverId) await verify(options.serverId, request.signal);
    options.assertCurrent(); const secret = options.authorization?.(); if (secret) request.header.set("authorization", secret);
    if (options.sourceDeviceId) request.header.set(PROVIDER_SHARING_SOURCE_DEVICE_HEADER, options.sourceDeviceId);
    if (options.recipientKey) request.header.set(PROVIDER_SHARING_RECIPIENT_HEADER, options.recipientKey);
    const result = await next(request); options.assertCurrent(); return result;
  };
  const transport = createConnectTransport({ baseUrl, endpointPublicKey, httpVersion: "1.1", useBinaryFormat: true, readMaxBytes: 16 * 1024 * 1024, writeMaxBytes: 8 * 1024 * 1024,
    defaultTimeoutMs: 35_000, interceptors: [authorization] });
  return { verify, guest: createClient(contract.ProviderSharingGuestService, transport), native: createClient(contract.HostedAgentService, transport) };
}
function fromModel(row: contract.ModelDescriptor): ProviderModel {
  const number = (value: bigint) => { const result = Number(value); if (!Number.isSafeInteger(result) || result < 0) throw invalid(); return result; };
  if (!row.key?.providerId || !row.key.modelId || !row.displayName || !row.api) throw invalid();
  return { providerId: row.key.providerId, modelId: row.key.modelId, displayName: row.displayName, logicalId: row.logicalId || row.key.modelId,
    api: row.api, contextWindow: number(row.contextWindowTokens), maxOutputTokens: number(row.maximumOutputTokens), supportsImages: row.inputModalities.includes(contract.ModelInputModality.IMAGE),
    thinkingLevels: row.effortLevels.map(level => level.effortId), ...(row.defaultEffort === undefined ? {} : { defaultEffort: row.defaultEffort }), supportsFastMode: row.supportsFastMode,
    supportsUltrafastMode: row.supportsUltrafastMode,
    ...(row.description === undefined ? {} : { description: row.description }),
    ...(row.defaultVisible === undefined ? {} : { defaultVisible: row.defaultVisible }),
    ...(row.displayThinkingLevels.length ? { displayThinkingLevels: [...row.displayThinkingLevels] } : {}),
    ...(row.declaredModalities?.input === undefined ? {} : { declaredInputModalities: [...row.declaredModalities.input.values] }),
    ...(row.declaredModalities?.output === undefined ? {} : { declaredOutputModalities: [...row.declaredModalities.output.values] }),
    ...(row.declaredSupportsImages === undefined ? {} : { declaredSupportsImages: row.declaredSupportsImages }),
    ...(row.declaredSupportsFastMode === undefined ? {} : { declaredSupportsFastMode: row.declaredSupportsFastMode }),
    ...(row.declaredSupportsUltrafastMode === undefined ? {} : { declaredSupportsUltrafastMode: row.declaredSupportsUltrafastMode }),
    ...(row.referenceApi === undefined ? {} : { referenceApi: row.referenceApi }),
    ...(["matching", "compatibility", "unknown"].includes(row.protocolMode ?? "") ? { protocolMode: row.protocolMode as ProviderModel["protocolMode"] } : {}),
    ...(["declared", "estimated"].includes(row.contextWindowSource ?? "") ? { contextWindowSource: row.contextWindowSource as "declared" | "estimated" } : {}),
    ...(row.contextWindowMaxTokens === undefined ? {} : { contextWindowMax: number(row.contextWindowMaxTokens) }),
    ...(["declared", "estimated"].includes(row.maxOutputTokensSource ?? "") ? { maxOutputTokensSource: row.maxOutputTokensSource as "declared" | "estimated" } : {}),
    ...(row.priceSource === contract.ModelPriceSource.UNSPECIFIED ? {} : { pricing: { source: row.priceSource === contract.ModelPriceSource.PROVIDER_REFERENCE ? "providerReference" as const : "upstream" as const,
      currencyCode: row.currencyCode, ...(row.priceUpdatedAt === undefined ? {} : { updatedAt: Number(row.priceUpdatedAt.seconds) * 1000 + row.priceUpdatedAt.nanos / 1_000_000 }),
      ...(row.referenceTariffs === undefined ? {} : { tariffs: row.referenceTariffs.values.map(fromProtoModelReferenceTariff) }) } }),
    cost: fromProtoModelTokenPrices(row) };
}
function safePerson(row: contract.ProviderSharingPerson | undefined): { name: string; avatarUrl?: string } {
  if (!row || !row.name || row.name !== row.name.trim() || row.name.length > 200 || /[\0-\x1f\x7f]/u.test(row.name)) throw invalid();
  if (row.avatarUrl) { const url = new URL(row.avatarUrl); if (url.protocol !== "https:" || url.username || url.password || url.href.length > 2048) throw invalid(); }
  return { name: row.name, ...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}) };
}
function integer(value: bigint): number { const result = Number(value); if (!Number.isSafeInteger(result) || result < 1) throw invalid(); return result; }
function id(value: string): string { if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(value)) throw invalid(); return value; }
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function safeCode(error: unknown): string { return error instanceof ConnectError ? Code[error.code].toUpperCase() : "UNAVAILABLE"; }
function denied(): ConnectError { return new ConnectError("The Provider grant is unavailable or changed.", Code.PermissionDenied); }
function unavailable(): ConnectError { return new ConnectError("The Provider is temporarily unavailable. Check the original request before retrying.", Code.Unavailable); }
function invalid(): ConnectError { return new ConnectError("The Provider sharing record is invalid.", Code.InvalidArgument); }
