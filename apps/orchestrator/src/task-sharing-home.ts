import { createHash, randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { create, fromBinary, fromJsonString, toBinary, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@joko/connection-transport/node";
import * as contract from "@joko/contracts";
import { readSharedTaskProgress } from "./shared-task-progress.js";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import { HOME_RECORD_FIELDS, MAXIMUM_HOME_RECORD_BYTES, readLegacyHomeEntries, TaskSharingHomeReceipts } from "./task-sharing-home-storage.js";

export interface TaskSharingHomeAuthority {
  readonly deviceId: string;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}
export interface TaskSharingHomeRemote {
  readonly guest: Client<typeof contract.TaskSharingGuestService>;
  verify(serverId: string, signal: AbortSignal): Promise<void>;
}
interface JoinIntentIdentity {
  readonly operationId: string;
  readonly requestSha256Hex: string;
  readonly joinId: string;
  errorCode: string;
}
interface PendingJoinIntent extends JoinIntentIdentity {
  readonly hostOrigin: string;
  readonly endpointPublicKey: string;
  readonly hostServerId: string;
  readonly shareId: string;
  readonly shareGeneration: string;
  readonly displayName: string;
  readonly homeDeviceId: string;
  readonly credentialSha256Hex: string;
  readonly sealed: EncryptedCredential;
  status: "prepared" | "sent" | "unknown";
}
interface SettledJoinIntent extends JoinIntentIdentity { readonly status: "joined" | "failed" }
type StoredIntent = PendingJoinIntent | SettledJoinIntent;
interface StoredJoin {
  value: string;
  readonly endpointPublicKey: string;
  readonly credentialReference: string;
  readonly sealed: EncryptedCredential;
}
interface SettledJoin {
  readonly kind: "join";
  readonly original: PendingJoinIntent;
  readonly intent: SettledJoinIntent;
  readonly joined?: StoredJoin;
  readonly assertCurrent: () => void;
}
interface SettledLeave {
  readonly kind: "leave";
  readonly original: contract.TaskSharingActionReceipt | undefined;
  readonly receipt: contract.TaskSharingActionReceipt;
  readonly joinId: string;
  readonly stored: StoredJoin;
  readonly joined?: StoredJoin;
  readonly assertCurrent: () => void;
}
type HomeTransition = SettledJoin | SettledLeave | {
  readonly kind: "admit-join";
  readonly intent: PendingJoinIntent;
  readonly assertCurrent: () => void;
};
interface StoredWrite {
  readonly joinId: string;
  readonly operationId: string;
  readonly requestSha256Hex: string;
  readonly status: "sent" | "unknown" | "complete";
}
interface HomeDisk {
  readonly format: 1;
  readonly serverId: string;
  readonly intents: readonly StoredIntent[];
  readonly joined: readonly StoredJoin[];
  readonly writes: readonly StoredWrite[];
  readonly actions: readonly string[];
}
interface HomeFlight {
  readonly binding: string | undefined;
  readonly controller: AbortController;
  readonly callers: Set<TaskSharingHomeAuthority>;
  readonly pending: Promise<unknown>;
}
const MAXIMUM_HOME_BYTES = 16 * 1024 * 1024;
/** Same-Home directory and sealed foreign credentials, never a second Session store. */
export class TaskSharingHome {
  readonly #intents = new Map<string, StoredIntent>();
  readonly #joined = new Map<string, StoredJoin>();
  readonly #legacyWrites: StoredWrite[] = [];
  readonly #actions = new Map<string, contract.TaskSharingActionReceipt>();
  readonly #flights = new Map<string, HomeFlight>();
  readonly #lifetimes = new Map<string, AbortController>();
  #actionArchive: TaskSharingHomeReceipts | undefined;
  #archiveOpening: Promise<TaskSharingHomeReceipts> | undefined;
  #saveFlight: Promise<void> = Promise.resolve();
  #closed = false;
  #storageUnavailable = false;
  #directoryOffset = 0;
  constructor(readonly options: { readonly directory: string; readonly vault: CredentialVault; readonly serverId: string;
    readonly connect?: (origin: string, endpointPublicKey: string) => TaskSharingHomeRemote; readonly now?: () => number }) {}

  async initialize(): Promise<boolean> {
    try {
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
      this.#actionArchive = await TaskSharingHomeReceipts.open(this.options.directory, this.options.serverId, false);
      const file = join(this.options.directory, "home.json");
      const info = await stat(file).catch(error => { if (!isMissing(error)) throw error; });
      if (!info) return true;
      if (info.size > MAXIMUM_HOME_BYTES) await this.#migrateLegacyHome(file);
      else {
        const text = await readFile(file, "utf8");
        if (Buffer.byteLength(text) > MAXIMUM_HOME_BYTES) await this.#migrateLegacyHome(file);
        else if (this.#restore(JSON.parse(text) as HomeDisk)) await this.#save();
      }
      return true;
    } catch {
      this.#storageUnavailable = true;
      this.#intents.clear(); this.#joined.clear(); this.#legacyWrites.length = 0; this.#actions.clear(); this.#lifetimes.clear();
      return false;
    }
  }
  async #migrateLegacyHome(file: string): Promise<void> {
    const archive = await this.#openActionArchive();
    let compacted = false;
    await archive.importLegacy(async () => {
      let format: unknown;
      let serverId: unknown;
      const intents: StoredIntent[] = [], joined: StoredJoin[] = [], actions: string[] = [];
      const intentIds = new Set<string>(), joinIds = new Set<string>();
      for await (const entry of readLegacyHomeEntries(file)) {
        if (entry.field === "format") { format = entry.value; continue; }
        if (entry.field === "serverId") { serverId = entry.value; continue; }
        if (entry.field === "actions") {
          if (typeof entry.value !== "string") throw unavailable();
          const receipt = readActionReceipt(entry.value);
          if (isSettledLeaveReceipt(receipt)) {
            archive.add(receipt.operationId, toJsonString(contract.TaskSharingActionReceiptSchema, receipt));
            compacted = true;
            continue;
          }
          actions.push(entry.value);
        } else if (entry.field === "writes") {
          const write = validateWriteReceipt(entry.value);
          if (write.status !== "complete" && !archive.findClosedJoin(write.joinId)) {
            archive.restoreWrite(write.joinId, write.operationId, write.requestSha256Hex);
          }
          compacted = true;
        } else if (entry.field === "joined") {
          const stored = entry.value as StoredJoin, membership = this.#readJoined(stored);
          if (joinIds.has(membership.joinId)) throw unavailable();
          joinIds.add(membership.joinId);
          if (isClosedJoin(membership)) {
            this.#archiveClosedJoin(archive, membership.joinId, this.#clearJoinedCredential(stored));
            compacted = true;
            continue;
          }
          joined.push(stored);
        } else {
          const intent = readStoredIntent(entry.value);
          if (intentIds.has(intent.operationId)) throw unavailable();
          intentIds.add(intent.operationId);
          if (isSettledIntent(intent)) {
            archive.addJoinIntent(intent.operationId, JSON.stringify(intent));
            compacted = true;
            continue;
          }
          intents.push(intent);
        }
      }
      if (format !== 1 || serverId !== this.options.serverId) throw unavailable();
      compacted = this.#restore({ format, serverId: this.options.serverId, intents, joined, writes: [], actions }) || compacted;
    });
    if (compacted) await this.#save();
  }
  #restore(value: HomeDisk): boolean {
    if (value.format !== 1 || value.serverId !== this.options.serverId || !Array.isArray(value.intents)
      || !Array.isArray(value.joined) || !Array.isArray(value.writes) || !Array.isArray(value.actions)) throw new Error("The private shared task directory is invalid.");
    let compacted = false;
    for (const entry of value.intents) {
      const item = readStoredIntent(entry);
      if (this.#intents.has(item.operationId)) throw unavailable();
      if (isSettledIntent(item)) compacted = true;
      else if (item.status === "prepared" || item.status === "sent") item.status = "unknown";
      this.#intents.set(item.operationId, item);
    }
    const closedJoins = new Set<string>();
    const joinIds = new Set<string>();
    for (const item of value.joined) {
      const joined = this.#readJoined(item);
      if (joinIds.has(joined.joinId)) throw unavailable();
      joinIds.add(joined.joinId);
      const archived = this.#archivedJoined(joined.joinId);
      if (archived && archived.credentialReference !== item.credentialReference) throw unavailable();
      if (isClosedJoin(joined)) {
        closedJoins.add(joined.joinId);
        this.#joined.set(joined.joinId, this.#clearJoinedCredential(item));
        compacted = true;
      } else if (archived) {
        // A terminal membership can be archived before replacing the previous snapshot.
        closedJoins.add(joined.joinId);
        compacted = true;
      } else {
        this.#joined.set(joined.joinId, item);
        this.#lifetimes.set(joined.joinId, new AbortController());
      }
    }
    for (const stored of value.writes) {
      const item = validateWriteReceipt(stored);
      if (item.status !== "complete" && !closedJoins.has(item.joinId) && !this.#actionArchive?.findClosedJoin(item.joinId)) this.#legacyWrites.push(item);
      compacted = true;
    }
    for (const item of value.actions) {
      const receipt = readActionReceipt(item);
      if (this.#actions.has(receipt.operationId)) throw unavailable();
      if (isSettledLeaveReceipt(receipt)) compacted = true;
      this.#actions.set(receipt.operationId, create(contract.TaskSharingActionReceiptSchema, { ...receipt, status: receipt.status === "sent" ? "unknown" : receipt.status }));
    }
    for (const joinId of closedJoins) this.#forgetWrites(joinId);
    return compacted;
  }
  list(): { readonly joined: contract.JoinedTaskShare[]; readonly intents: contract.TaskShareJoinIntent[] } {
    this.#assertStorage();
    const intents = [...(this.#actionArchive?.joinIntents() ?? [])].map(readArchivedIntent)
      .filter(intent => !this.#intents.has(intent.operationId));
    const joined = new Map<string, contract.JoinedTaskShare>();
    for (const json of this.#actionArchive?.closedJoins() ?? []) {
      const membership = this.#readClosedJoin(JSON.parse(json));
      joined.set(membership.joinId, membership);
    }
    for (const [joinId, item] of this.#joined) joined.set(joinId, fromJsonString(contract.JoinedTaskShareSchema, item.value));
    return { joined: [...joined.values()],
      intents: [...intents, ...this.#intents.values()].map(intent => create(contract.TaskShareJoinIntentSchema,
        { operationId: intent.operationId, status: intent.status, errorCode: intent.errorCode, joined: joined.get(intent.joinId) })) };
  }
  async preview(invitation: string, auth: TaskSharingHomeAuthority): Promise<contract.TaskShare> {
    this.#assertStorage();
    const parsed = contract.parseTaskShareInvitation(invitation); const remote = this.#remote(parsed.hostOrigin, parsed.endpointPublicKey);
    auth.assertCurrent(); await remote.verify(parsed.hostServerId, auth.signal); auth.assertCurrent();
    const response = await remote.guest.inspectTaskShareInvitation({ invitation }, { signal: auth.signal }); auth.assertCurrent();
    return this.#checkInvitationShare(parsed, response.share);
  }
  join(operationId: string, invitation: string, displayName: string, auth: TaskSharingHomeAuthority): Promise<contract.TaskShareJoinIntent> {
    this.#assertStorage();
    contract.taskShareIdentity(operationId); const parsed = contract.parseTaskShareInvitation(invitation);
    if (parsed.hostServerId === this.options.serverId) throw new ConnectError("Open your own task from the owned directory.", Code.FailedPrecondition);
    const name = displayName.trim(); if (!name || name.length > 128) throw new ConnectError("A participant name is required.", Code.InvalidArgument);
    const fingerprint = digest(JSON.stringify([invitation, name, auth.deviceId]));
    const previous = this.#findIntent(operationId);
    if (previous && previous.requestSha256Hex !== fingerprint) throw new ConnectError("The join operation has different input.", Code.AlreadyExists);
    return this.#single(`join:${operationId}`, auth, async shared => {
      const old = this.#findIntent(operationId);
      if (old && old.requestSha256Hex !== fingerprint) throw new ConnectError("The join operation has different input.", Code.AlreadyExists);
      if (old) return isSettledIntent(old) ? this.#intent(old) : this.#recover(old, shared);
      await this.preview(invitation, shared); shared.assertCurrent();
      const secret = randomBytes(32).toString("base64url"), joinId = randomUUID();
      const intent: PendingJoinIntent = { operationId, requestSha256Hex: fingerprint, joinId, hostOrigin: parsed.hostOrigin,
        endpointPublicKey: parsed.endpointPublicKey,
        hostServerId: parsed.hostServerId, shareId: parsed.shareId, shareGeneration: String(parsed.shareGeneration), displayName: name,
        homeDeviceId: auth.deviceId, credentialSha256Hex: digest(secret),
        sealed: this.options.vault.seal(JSON.stringify({ secret }), this.#intentReference(operationId, joinId, parsed.hostServerId, parsed.shareId, parsed.hostOrigin, parsed.endpointPublicKey)),
        status: "prepared", errorCode: "" };
      await this.#save({ kind: "admit-join", intent, assertCurrent: () => shared.assertCurrent() });
      shared.assertCurrent();
      intent.status = "sent"; await this.#save(); shared.assertCurrent();
      let rejected = false;
      try {
        const remote = this.#remote(parsed.hostOrigin, parsed.endpointPublicKey); await remote.verify(parsed.hostServerId, shared.signal); shared.assertCurrent();
        const response = await remote.guest.acceptTaskShareJoin({ intentId: operationId, invitation, credentialSha256Hex: intent.credentialSha256Hex,
          displayName: name, homeServerId: this.options.serverId, homeDeviceId: auth.deviceId }, { signal: shared.signal }).catch((error: unknown) => {
          // The verified Host rejects an invalid invitation before admitting this join.
          rejected = error instanceof ConnectError && error.code === Code.PermissionDenied;
          throw error;
        });
        shared.assertCurrent(); await this.#accept(intent, response.share, response.member, secret, shared);
      } catch (error) {
        if (rejected) await this.#settleJoin(intent, "failed", safeCode(error), shared);
        else { intent.status = "unknown"; intent.errorCode = safeCode(error); await this.#save(); }
      }
      shared.assertCurrent();
      return this.#intent(this.#findIntent(operationId) ?? intent);
    }, fingerprint);
  }
  async lookup(operationId: string, auth: TaskSharingHomeAuthority): Promise<contract.TaskShareJoinIntent> {
    this.#assertStorage();
    auth.assertCurrent();
    const intent = this.#findIntent(contract.taskShareIdentity(operationId));
    if (!intent) throw new ConnectError("The join operation was not found.", Code.NotFound);
    if (isSettledIntent(intent)) return this.#intent(intent);
    const key = `join:${operationId}`, pending = this.#flights.get(key);
    if (pending && auth.deviceId !== intent.homeDeviceId) {
      await awaitHomeCaller(pending.pending.then(() => undefined, () => undefined), auth);
    }
    return this.#single(key, auth, shared => {
      const current = this.#findIntent(operationId) ?? intent;
      return isSettledIntent(current) ? Promise.resolve(this.#intent(current)) : this.#recover(current, shared);
    }, intent.requestSha256Hex);
  }
  async refreshDirectory(auth: TaskSharingHomeAuthority): Promise<void> {
    this.#assertStorage();
    auth.assertCurrent();
    await this.#single("directory-refresh", auth, async shared => {
      const ids = [...this.#joined.keys()], start = this.#directoryOffset % Math.max(1, ids.length);
      const pending = [...ids.slice(start), ...ids.slice(0, start)];
      const signal = AbortSignal.any([shared.signal, AbortSignal.timeout(5_000)]);
      const worker = async () => {
        for (;;) {
          if (signal.aborted) { shared.assertCurrent(); return; }
          const joinId = pending.shift(); if (joinId === undefined) return;
          const bounded: TaskSharingHomeAuthority = { ...shared, signal,
            assertCurrent: () => { shared.assertCurrent(); signal.throwIfAborted(); } };
          const leave = this.#pendingLeave(joinId);
          if (leave) {
            try { await this.lookupAction(leave.operationId, bounded); }
            catch { shared.assertCurrent(); }
          }
          if (this.#leaveInProgress(joinId)) continue;
          const stored = this.#joined.get(joinId); if (!stored) continue;
          const before = fromJsonString(contract.JoinedTaskShareSchema, stored.value);
          if (!["active", "disconnected"].includes(before.status)) continue;
          try {
            const state = await this.snapshot(joinId, bounded); shared.assertCurrent();
            if (this.#joined.get(joinId) !== stored || this.#leaveInProgress(joinId)) continue;
            stored.value = toJsonString(contract.JoinedTaskShareSchema, create(contract.JoinedTaskShareSchema,
              { ...before, share: state.share, member: state.member, status: "active", errorCode: "" }));
          } catch {
            shared.assertCurrent();
            if (this.#joined.get(joinId) !== stored || this.#leaveInProgress(joinId)) continue;
            stored.value = toJsonString(contract.JoinedTaskShareSchema, create(contract.JoinedTaskShareSchema,
              { ...before, status: "disconnected", errorCode: "UNAVAILABLE" }));
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      this.#directoryOffset = (start + ids.length - pending.length) % Math.max(1, ids.length);
      shared.assertCurrent(); await this.#save();
    });
    auth.assertCurrent();
  }

  async progress(link: string, before: string | undefined, auth: Pick<TaskSharingHomeAuthority, "signal" | "assertCurrent">) {
    auth.assertCurrent();
    // Never open an invitation or resolve an origin supplied by the caller.
    if (!/^joko:\/\/task\/[^/?#]+\?server=[^?&#]+$/u.test(link)) {
      throw new ConnectError("Use Copy task link from a joined task.", Code.InvalidArgument);
    }
    const matches = this.list().joined.filter(item => item.share && item.member
      && (item.status === "active" || item.status === "disconnected")
      && contract.joinedTaskLink(item.share.sessionId, item.share.hostServerId) === link);
    if (matches.length !== 1) throw new ConnectError("No unique joined task matches this link.", Code.NotFound);
    return this.#withRemote(matches[0]!.joinId, auth, (remote, scope, options) =>
      readSharedTaskProgress(remote, scope, options, () => { options.signal.throwIfAborted(); auth.assertCurrent(); }, before));
  }

  async snapshot(joinId: string, auth: TaskSharingHomeAuthority): Promise<contract.TaskShareSnapshot> {
    return this.#withRemote(joinId, auth, async (remote, scope, options) => {
      const response = await remote.guest.getSharedTaskSnapshot({ scope }, options);
      if (!response.state?.share || !response.state.member || !response.state.snapshot) throw unavailable();
      contract.assertTaskShareScope(scope, response.state.share, response.state.member.memberId, response.state.member.memberGeneration);
      const snapshot = response.state.snapshot;
      if (snapshot.sessions.length !== 1 || snapshot.sessions[0]?.sessionId !== scope.sessionId) throw unavailable();
      const captured = fromJsonString(contract.JoinedTaskShareSchema, this.#joined.get(joinId)!.value);
      return create(contract.TaskShareSnapshotSchema, { ...response.state, share: { ...response.state.share, hostOrigin: captured.share!.hostOrigin } });
    });
  }
  events(joinId: string, after: contract.EventCursor | undefined, limit: number, auth: TaskSharingHomeAuthority): Promise<contract.TaskShareEventBatch> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new ConnectError("The event batch limit is invalid.", Code.InvalidArgument);
    return this.#withRemote(joinId, auth, async (remote, scope, options) => {
      const response = await remote.guest.readSharedTaskEvents({ scope, after, limit }, options);
      if (!response.batch || response.batch.events.length > limit) throw unavailable();
      if (response.batch.events.some(event => event.identity?.sessionId !== scope.sessionId)) throw unavailable();
      return response.batch;
    });
  }
  invoke(joinId: string, method: contract.TaskShareMethod, requestBytes: Uint8Array, auth: TaskSharingHomeAuthority, traceparent?: string): Promise<Uint8Array> {
    contract.decodeTaskShareRequest(method, requestBytes);
    return this.#withRemote(joinId, auth, async (remote, scope, options) => {
      if (method !== contract.TaskShareMethod.SUBMIT_OPERATION) {
        const { responseBytes } = await remote.guest.invokeSharedTask({ scope, method, requestBytes }, options);
        const archive = this.#actionArchive;
        if (method === contract.TaskShareMethod.GET_OPERATION && archive) {
          const { operationId } = fromBinary(contract.GetOperationRequestSchema, requestBytes);
          const hash = archive.writeDigest(joinId, operationId);
          if (hash !== undefined && fromBinary(contract.GetOperationResponseSchema, responseBytes).operation?.operationId === operationId) {
            auth.assertCurrent();
            options.signal.throwIfAborted();
            archive.settleWrite(joinId, operationId, hash);
          }
        }
        return responseBytes;
      }
      const { operationId } = fromBinary(contract.SubmitOperationRequestSchema, requestBytes);
      contract.taskShareIdentity(operationId);
      const hash = digest(requestBytes), archive = await this.#openActionArchive();
      auth.assertCurrent();
      options.signal.throwIfAborted();
      if (!archive.reserveWrite(joinId, operationId, hash)) {
        if (archive.writeDigest(joinId, operationId) !== hash) {
          throw new ConnectError("The task operation has different input.", Code.AlreadyExists);
        }
        const response = await remote.guest.invokeSharedTask({ scope, method: contract.TaskShareMethod.GET_OPERATION,
          requestBytes: toBinary(contract.GetOperationRequestSchema, create(contract.GetOperationRequestSchema, { operationId })) }, options);
        const receipt = fromBinary(contract.GetOperationResponseSchema, response.responseBytes);
        if (receipt.operation?.operationId !== operationId) throw unavailable();
        auth.assertCurrent();
        options.signal.throwIfAborted();
        archive.settleWrite(joinId, operationId, hash);
        return toBinary(contract.SubmitOperationResponseSchema, create(contract.SubmitOperationResponseSchema, { operation: receipt.operation }));
      }
      const result = await remote.guest.invokeSharedTask({ scope, method, requestBytes }, traceparent
        ? { ...options, headers: { ...options.headers, traceparent } } : options);
      const receipt = fromBinary(contract.SubmitOperationResponseSchema, result.responseBytes);
      if (receipt.operation?.operationId !== operationId) throw unavailable();
      auth.assertCurrent();
      options.signal.throwIfAborted();
      // The Host now owns the exact receipt. A failure before this point keeps the recovery row.
      archive.settleWrite(joinId, operationId, hash);
      return result.responseBytes;
    });
  }
  async leave(operationId: string, joinId: string, auth: TaskSharingHomeAuthority): Promise<contract.JoinedTaskShare> {
    this.#assertStorage();
    contract.taskShareIdentity(operationId);
    return this.#single(`leave:${joinId}`, auth, async shared => {
      const oldReceipt = this.#actionReceipt(operationId);
      if (oldReceipt) {
        if (oldReceipt.kind !== "task_share_leave" || oldReceipt.joined?.joinId !== joinId) throw new ConnectError("The action has different input.", Code.AlreadyExists);
        if (oldReceipt.status === "applied" && oldReceipt.joined) return oldReceipt.joined;
        if (oldReceipt.status === "failed" && oldReceipt.errorCode === "NOT_FOUND") throw new ConnectError("No task leave was admitted with this identity.", Code.NotFound);
        throw new ConnectError("Check the original leave receipt before taking another action.", Code.FailedPrecondition);
      }
      const stored = this.#storedJoined(joinId); if (!stored) throw unavailable();
      const before = fromJsonString(contract.JoinedTaskShareSchema, stored.value);
      if (isClosedJoin(before)) {
        return this.#adoptLeave(operationId, undefined, stored, before, shared);
      }
      if (this.#pendingLeave(joinId)) throw new ConnectError("The leave result is unknown. Check its original receipt.", Code.FailedPrecondition);
      const sent = create(contract.TaskSharingActionReceiptSchema, { operationId, kind: "task_share_leave", status: "sent", joined: before });
      await this.#save({ kind: "leave", original: undefined, receipt: sent, joinId, stored, assertCurrent: () => shared.assertCurrent() });
      shared.assertCurrent(); this.#lifetimes.get(joinId)?.abort();
      try {
        await this.#withRemote(joinId, shared, async (remote, scope, options) => {
          const response = await remote.guest.leaveSharedTask({ scope, operationId }, options); shared.assertCurrent();
          if (!response.share || !response.member || response.share.shareId !== scope.shareId || response.share.sessionId !== scope.sessionId
            || response.share.hostServerId !== scope.hostServerId || response.member.memberId !== scope.memberId
            || response.member.memberGeneration < scope.memberGeneration) throw unavailable();
        }, true);
        const joined = fromJsonString(contract.JoinedTaskShareSchema, stored.value);
        return await this.#adoptLeave(operationId, sent, stored, joined, shared);
      } catch (error) {
        if (this.#actions.get(operationId) === sent) {
          this.#actions.set(operationId, create(contract.TaskSharingActionReceiptSchema, { ...sent, status: "unknown", errorCode: safeCode(error) }));
          await this.#save();
        }
        throw error;
      }
    }, operationId);
  }
  async lookupAction(operationId: string, auth?: TaskSharingHomeAuthority): Promise<contract.TaskSharingActionReceipt | undefined> {
    this.#assertStorage();
    const value = this.#actionReceipt(contract.taskShareIdentity(operationId));
    if (!value) return undefined;
    if (auth && value.kind === "task_share_leave" && ["unknown", "sent"].includes(value.status) && value.joined) {
      const joinId = value.joined.joinId;
      auth.assertCurrent();
      if (!this.#flights.has(`leave:${joinId}`)) {
        return this.#single(`leave-receipt:${operationId}`, auth, shared => this.#recoverLeave(value, joinId, shared));
      }
    }
    return create(contract.TaskSharingActionReceiptSchema, value);
  }
  async #recoverLeave(value: contract.TaskSharingActionReceipt, joinId: string, auth: TaskSharingHomeAuthority): Promise<contract.TaskSharingActionReceipt> {
    const { operationId } = value, stored = this.#storedJoined(joinId);
    if (!stored) return create(contract.TaskSharingActionReceiptSchema, value);
    const joined = fromJsonString(contract.JoinedTaskShareSchema, stored.value);
    auth.assertCurrent();
    if (isClosedJoin(joined)) return create(contract.TaskSharingActionReceiptSchema, value);
    const remote = this.#remote(joined.share!.hostOrigin, stored.endpointPublicKey);
    await remote.verify(joined.share!.hostServerId, auth.signal); auth.assertCurrent();
    const secret = this.options.vault.open(stored.sealed, stored.credentialReference);
    const response = await remote.guest.getSharedTaskLeaveReceipt({ operationId,
      scope: contract.scopeForJoinedTask(value.joined!) }, { signal: auth.signal, headers: { authorization: `TaskShareGuest ${secret}` } })
      .catch((error: unknown) => {
        if (!(error instanceof ConnectError) || error.code !== Code.NotFound) throw error;
        return undefined;
      });
    auth.assertCurrent();
    if (!this.#isCurrentJoined(joinId, stored) || this.#actions.get(operationId) !== value) throw unavailable();
    if (response === undefined) {
      const receipt = create(contract.TaskSharingActionReceiptSchema, { ...value, status: "failed", errorCode: "NOT_FOUND", joined });
      await this.#save({ kind: "leave", original: value, receipt, joinId, stored, assertCurrent: () => auth.assertCurrent() });
    } else if (response.applied) {
      await this.#adoptLeave(operationId, value, stored, joined, auth);
    }
    auth.assertCurrent();
    return create(contract.TaskSharingActionReceiptSchema, this.#actionReceipt(operationId) ?? value);
  }
  async #adoptLeave(operationId: string, original: contract.TaskSharingActionReceipt | undefined, stored: StoredJoin,
    joined: contract.JoinedTaskShare, auth: TaskSharingHomeAuthority): Promise<contract.JoinedTaskShare> {
    const next = create(contract.JoinedTaskShareSchema, { ...joined, status: "left", errorCode: "" });
    const receipt = create(contract.TaskSharingActionReceiptSchema, { operationId, kind: "task_share_leave", status: "applied", joined: next });
    await this.#save({ kind: "leave", original, receipt, joinId: joined.joinId, stored, assertCurrent: () => auth.assertCurrent(),
      joined: { ...stored, value: toJsonString(contract.JoinedTaskShareSchema, next), sealed: this.options.vault.seal("{}", stored.credentialReference) } });
    auth.assertCurrent();
    return next;
  }
  transfer(joinId: string, transfer: contract.TaskShareAttachmentTransfer | undefined, auth: TaskSharingHomeAuthority): Promise<contract.TaskShareAttachmentResult> {
    if (!transfer || transfer.action.case === undefined || transfer.action.case === "write" && transfer.action.value.data.byteLength > contract.TASK_SHARE_ATTACHMENT_CHUNK_BYTES
      || transfer.action.case === "read" && transfer.action.value.maximumBytes > contract.TASK_SHARE_ATTACHMENT_CHUNK_BYTES) throw new ConnectError("The shared task transfer is invalid.", Code.InvalidArgument);
    return this.#withRemote(joinId, auth, async (remote, scope, options) => {
      const response = await remote.guest.transferSharedTaskAttachment({ scope, transfer }, options);
      if (!response.result || response.result.data.byteLength > contract.TASK_SHARE_ATTACHMENT_CHUNK_BYTES) throw unavailable(); return response.result;
    });
  }
  async dispose(): Promise<void> {
    this.#closed = true;
    for (const lifetime of this.#lifetimes.values()) lifetime.abort();
    const pending = [...this.#flights.values()];
    for (const flight of pending) flight.controller.abort();
    await Promise.allSettled(pending.map(flight => flight.pending));
    await this.#saveFlight;
    await this.#archiveOpening?.catch(() => undefined);
    this.#actionArchive?.close();
    this.#actionArchive = undefined;
  }
  async #withRemote<T>(joinId: string, auth: Pick<TaskSharingHomeAuthority, "signal" | "assertCurrent">,
    work: (remote: TaskSharingHomeRemote, scope: contract.TaskShareScope, options: { signal: AbortSignal; headers: { authorization: string } }) => Promise<T>, leaving = false): Promise<T> {
    this.#assertStorage();
    auth.assertCurrent(); const stored = this.#storedJoined(contract.taskShareIdentity(joinId));
    if (!stored || this.#closed) throw unavailable();
    const joined = fromJsonString(contract.JoinedTaskShareSchema, stored.value); this.#validateJoined(joined);
    if (!["active", "disconnected"].includes(joined.status)) throw new ConnectError("The shared task access has ended.", Code.PermissionDenied);
    const lifetime = this.#lifetimes.get(joinId)!;
    const signal = leaving ? auth.signal : AbortSignal.any([auth.signal, lifetime.signal]);
    const current = () => {
      auth.assertCurrent();
      if (this.#closed) throw unavailable();
      if (this.#joined.get(joinId) !== stored) {
        // A concurrent read can confirm revocation and archive the membership
        // before this request observes the lifetime cancellation.
        const latest = this.#storedJoined(joinId);
        if (latest?.credentialReference === stored.credentialReference && isClosedJoin(this.#readJoined(latest))) {
          throw new ConnectError("The shared task access has ended.", Code.PermissionDenied);
        }
        throw unavailable();
      }
      if (!leaving && this.#leaveInProgress(joinId)) {
        throw new ConnectError("The leave result is unknown. Check its original receipt.", Code.FailedPrecondition);
      }
      signal.throwIfAborted();
    };
    current();
    const remote = this.#remote(joined.share!.hostOrigin, stored.endpointPublicKey);
    try { await remote.verify(joined.share!.hostServerId, signal); }
    catch (error) { current(); throw error; }
    current();
    const secret = this.options.vault.open(stored.sealed, stored.credentialReference);
    const scope = create(contract.TaskShareScopeSchema, contract.scopeForJoinedTask(joined));
    let result: T;
    try {
      result = await work(remote, scope, { signal, headers: { authorization: `TaskShareGuest ${secret}` } });
    } catch (error) {
      current();
      let revoked = !leaving && error instanceof ConnectError && error.code === Code.Unauthenticated;
      if (!leaving && error instanceof ConnectError && error.code === Code.PermissionDenied) {
        try {
          const proof = await remote.guest.getSharedTaskSnapshot({ scope }, { signal, headers: { authorization: `TaskShareGuest ${secret}` } });
          if (!proof.state?.share || !proof.state.member) throw unavailable();
          contract.assertTaskShareScope(scope, proof.state.share, proof.state.member.memberId, proof.state.member.memberGeneration);
        } catch (proofError) {
          revoked = proofError instanceof ConnectError && [Code.Unauthenticated, Code.PermissionDenied].includes(proofError.code);
        }
        current();
      }
      if (revoked) {
        const next = create(contract.JoinedTaskShareSchema, { ...joined, status: "revoked", errorCode: "ACCESS_REVOKED" });
        if (this.#joined.get(joinId) === stored) {
          this.#joined.set(joinId, { ...stored, value: toJsonString(contract.JoinedTaskShareSchema, next),
            sealed: this.options.vault.seal("{}", stored.credentialReference) });
          lifetime.abort(); await this.#save();
          this.#forgetWrites(joinId);
        }
      }
      if (error instanceof ConnectError && [Code.InvalidArgument, Code.FailedPrecondition, Code.AlreadyExists, Code.NotFound, Code.OutOfRange, Code.PermissionDenied, Code.Unauthenticated, Code.ResourceExhausted].includes(error.code)) throw new ConnectError("The shared task request could not be completed.", error.code);
      throw unavailable();
    }
    current(); return result;
  }
  #pendingLeave(joinId: string): contract.TaskSharingActionReceipt | undefined {
    return [...this.#actions.values()].find(action => action.kind === "task_share_leave"
      && action.joined?.joinId === joinId && ["sent", "unknown"].includes(action.status));
  }
  #leaveInProgress(joinId: string): boolean {
    return this.#flights.has(`leave:${joinId}`) || this.#pendingLeave(joinId) !== undefined;
  }
  #actionReceipt(operationId: string): contract.TaskSharingActionReceipt | undefined {
    const current = this.#actions.get(operationId);
    if (current) return current;
    const archived = this.#actionArchive?.find(operationId);
    return archived === undefined ? undefined : readActionReceipt(archived);
  }
  async #openActionArchive(): Promise<TaskSharingHomeReceipts> {
    if (this.#closed) throw unavailable();
    if (this.#actionArchive) return this.#actionArchive;
    this.#archiveOpening ??= TaskSharingHomeReceipts.open(this.options.directory, this.options.serverId, true).then(archive => {
      if (!archive) throw unavailable();
      this.#actionArchive = archive;
      return archive;
    }).finally(() => { this.#archiveOpening = undefined; });
    return this.#archiveOpening;
  }
  #forgetWrites(joinId: string): void {
    try { this.#actionArchive?.retireWrites(joinId); }
    catch { /* Startup can retry maintenance for the already closed membership. */ }
  }
  #findIntent(operationId: string): StoredIntent | undefined {
    const current = this.#intents.get(operationId);
    if (current) return current;
    const archived = this.#actionArchive?.findJoinIntent(operationId);
    if (archived === undefined) return undefined;
    const receipt = readArchivedIntent(archived);
    if (receipt.operationId !== operationId) throw unavailable();
    return receipt;
  }
  async #recover(intent: PendingJoinIntent, auth: TaskSharingHomeAuthority): Promise<contract.TaskShareJoinIntent> {
    auth.assertCurrent();
    // Older v1 Home files can have saved the accepted member alongside an
    // unknown join whose tentative credential was already cleared.
    const existing = this.#storedJoined(intent.joinId);
    if (existing && existing.endpointPublicKey === intent.endpointPublicKey) {
      const joined = fromJsonString(contract.JoinedTaskShareSchema, existing.value);
      const share = joined.share;
      if (share?.hostServerId === intent.hostServerId && share.hostOrigin === intent.hostOrigin &&
        share.shareId === intent.shareId && String(share.shareGeneration) === intent.shareGeneration &&
        existing.credentialReference === this.#joinedReference(joined, existing.endpointPublicKey)) {
        const secret = this.options.vault.open(existing.sealed, existing.credentialReference);
        if (digest(secret) === intent.credentialSha256Hex || isClosedJoin(joined) && secret === "{}") {
          await this.#settleJoin(intent, "joined", "", auth);
          auth.assertCurrent();
          return this.#intent(this.#findIntent(intent.operationId) ?? intent);
        }
      }
    }
    const remote = this.#remote(intent.hostOrigin, intent.endpointPublicKey);
    await remote.verify(intent.hostServerId, auth.signal); auth.assertCurrent();
    const sealed = JSON.parse(this.options.vault.open(intent.sealed,
      this.#intentReference(intent.operationId, intent.joinId, intent.hostServerId, intent.shareId, intent.hostOrigin, intent.endpointPublicKey))) as { secret?: string };
    if (typeof sealed.secret !== "string" || digest(sealed.secret) !== intent.credentialSha256Hex) throw unavailable();
    try {
      const result = await remote.guest.getTaskShareJoinReceipt({ intentId: intent.operationId, credentialSha256Hex: intent.credentialSha256Hex },
        { signal: auth.signal, headers: { authorization: `TaskShareGuest ${sealed.secret}` } });
      auth.assertCurrent(); await this.#accept(intent, result.share, result.member, sealed.secret, auth);
    } catch (error) { intent.status = "unknown"; intent.errorCode = safeCode(error); await this.#save(); }
    auth.assertCurrent();
    return this.#intent(this.#findIntent(intent.operationId) ?? intent);
  }
  async #accept(intent: PendingJoinIntent, share: contract.TaskShare | undefined, member: contract.TaskShareMember | undefined, secret: string,
    auth: TaskSharingHomeAuthority): Promise<void> {
    const pinnedShare = this.#checkInvitationShare({ hostOrigin: intent.hostOrigin, hostServerId: intent.hostServerId, shareId: intent.shareId,
      endpointPublicKey: intent.endpointPublicKey, shareGeneration: BigInt(intent.shareGeneration), inviteSecret: "" }, share);
    if (!member?.memberId || member.memberGeneration < 1n || member.status !== "active") throw unavailable();
    const joined = create(contract.JoinedTaskShareSchema, { joinId: intent.joinId, share: pinnedShare, member, status: "active", joinedAtMs: BigInt((this.options.now ?? Date.now)()) });
    const reference = this.#joinedReference(joined, intent.endpointPublicKey);
    await this.#settleJoin(intent, "joined", "", auth, { value: toJsonString(contract.JoinedTaskShareSchema, joined),
      endpointPublicKey: intent.endpointPublicKey, credentialReference: reference, sealed: this.options.vault.seal(secret, reference) });
  }
  #settleJoin(intent: PendingJoinIntent, status: SettledJoinIntent["status"], errorCode: string, auth: TaskSharingHomeAuthority, joined?: StoredJoin): Promise<void> {
    return this.#save({ kind: "join", original: intent,
      intent: settledJoinIntent(intent, status, errorCode),
      assertCurrent: () => auth.assertCurrent(),
      ...(joined ? { joined } : {}) });
  }
  #intent(intent: StoredIntent): contract.TaskShareJoinIntent {
    const stored = this.#storedJoined(intent.joinId);
    return create(contract.TaskShareJoinIntentSchema, { operationId: intent.operationId, status: intent.status, errorCode: intent.errorCode,
      ...(stored ? { joined: fromJsonString(contract.JoinedTaskShareSchema, stored.value) } : {}) });
  }
  #checkInvitationShare(invitation: contract.TaskShareInvitation, share: contract.TaskShare | undefined): contract.TaskShare {
    if (!share || share.shareId !== invitation.shareId || share.hostServerId !== invitation.hostServerId
      || share.shareGeneration !== invitation.shareGeneration || !share.sessionId || share.status !== "active") throw unavailable();
    contract.taskShareOrigin(share.hostOrigin);
    return create(contract.TaskShareSchema, { ...share, hostOrigin: invitation.hostOrigin });
  }
  #validateJoined(joined: contract.JoinedTaskShare): void {
    contract.taskShareIdentity(joined.joinId);
    if (!joined.share || !joined.member || joined.share.shareGeneration < 1n || joined.member.memberGeneration < 1n) throw unavailable();
    contract.taskShareOrigin(joined.share.hostOrigin); contract.taskShareIdentity(joined.share.hostServerId); contract.taskShareIdentity(joined.share.shareId);
  }
  #readJoined(stored: StoredJoin): contract.JoinedTaskShare {
    const joined = fromJsonString(contract.JoinedTaskShareSchema, stored.value);
    contract.taskShareEndpointPublicKey(stored.endpointPublicKey);
    this.#validateJoined(joined);
    if (stored.credentialReference !== this.#joinedReference(joined, stored.endpointPublicKey)) throw unavailable();
    return joined;
  }
  #clearJoinedCredential(stored: StoredJoin): StoredJoin {
    const { value, endpointPublicKey, credentialReference } = stored;
    return { value, endpointPublicKey, credentialReference, sealed: this.options.vault.seal("{}", credentialReference) };
  }
  #readClosedJoin(stored: StoredJoin): contract.JoinedTaskShare {
    const membership = this.#readJoined(stored);
    if (!isClosedJoin(membership)) throw unavailable();
    return membership;
  }
  #archivedJoined(joinId: string): StoredJoin | undefined {
    const json = this.#actionArchive?.findClosedJoin(joinId);
    if (json === undefined) return undefined;
    const stored = JSON.parse(json) as StoredJoin;
    if (this.#readClosedJoin(stored).joinId !== joinId) throw unavailable();
    return stored;
  }
  #storedJoined(joinId: string): StoredJoin | undefined {
    return this.#joined.get(joinId) ?? this.#archivedJoined(joinId);
  }
  #isCurrentJoined(joinId: string, captured: StoredJoin): boolean {
    const current = this.#joined.get(joinId);
    if (current) return current === captured;
    const archived = this.#archivedJoined(joinId);
    return archived !== undefined && archived.credentialReference === captured.credentialReference && archived.value === captured.value;
  }
  #archiveClosedJoin(archive: TaskSharingHomeReceipts, joinId: string, stored: StoredJoin): void {
    const previous = this.#archivedJoined(joinId);
    if (previous && previous.credentialReference !== stored.credentialReference) throw unavailable();
    archive.saveClosedJoin(joinId, JSON.stringify(stored));
    archive.retireWrites(joinId);
  }
  #remote(origin: string, endpointPublicKey: string): TaskSharingHomeRemote {
    return (this.options.connect ?? createTaskSharingHomeRemote)(contract.taskShareOrigin(origin), contract.taskShareEndpointPublicKey(endpointPublicKey));
  }
  #intentReference(operationId: string, joinId: string, serverId: string, shareId: string, origin: string, endpointPublicKey: string): string {
    return `task-sharing-intent:${this.options.serverId}:${operationId}:${joinId}:${serverId}:${shareId}:${contract.taskShareOrigin(origin)}:${contract.taskShareEndpointPublicKey(endpointPublicKey)}`;
  }
  #joinedReference(joined: contract.JoinedTaskShare, endpointPublicKey: string): string {
    const share = joined.share!, member = joined.member!;
    return `task-sharing-guest:${this.options.serverId}:${joined.joinId}:${share.hostServerId}:${share.shareId}:${share.shareGeneration}:${share.sessionId}:${member.memberId}:${member.memberGeneration}:${share.hostOrigin}:${contract.taskShareEndpointPublicKey(endpointPublicKey)}`;
  }
  #single<T>(key: string, caller: TaskSharingHomeAuthority, work: (shared: TaskSharingHomeAuthority) => Promise<T>, binding?: string): Promise<T> {
    caller.assertCurrent();
    if (this.#closed) throw unavailable();
    let flight = this.#flights.get(key);
    if (flight && flight.binding !== binding) throw new ConnectError("A different shared task action is in progress.", Code.AlreadyExists);
    if (flight?.controller.signal.aborted) {
      const retired = flight.pending.then(() => undefined, () => undefined);
      return awaitHomeCaller(retired, caller).then(() => this.#single(key, caller, work, binding));
    }
    if (!flight) {
      const controller = new AbortController(), callers = new Set<TaskSharingHomeAuthority>();
      const signal = controller.signal;
      const shared: TaskSharingHomeAuthority = { deviceId: caller.deviceId, signal, assertCurrent: () => {
        signal.throwIfAborted();
        for (const current of callers) {
          try { current.signal.throwIfAborted(); current.assertCurrent(); return; } catch { /* Continue with another authorized caller. */ }
        }
        controller.abort();
        signal.throwIfAborted();
      } };
      const pending = Promise.resolve().then(() => {
        shared.assertCurrent();
        return work(shared);
      }).finally(() => {
        if (this.#flights.get(key)?.pending === pending) this.#flights.delete(key);
      });
      flight = { binding, controller, callers, pending };
      this.#flights.set(key, flight);
    }
    const currentFlight = flight, auth = { deviceId: caller.deviceId, signal: caller.signal, assertCurrent: () => caller.assertCurrent() };
    currentFlight.callers.add(auth);
    return awaitHomeCaller(currentFlight.pending as Promise<T>, caller).finally(() => {
      currentFlight.callers.delete(auth);
      if (!currentFlight.callers.size) currentFlight.controller.abort();
    });
  }
  #assertStorage(): void {
    if (this.#storageUnavailable) throw new ConnectError("The shared task directory requires storage recovery.", Code.ResourceExhausted);
  }
  #save(transition?: HomeTransition): Promise<void> {
    const admission = transition?.kind === "admit-join" ? transition : undefined;
    const adoption = transition?.kind === "join" ? transition : undefined;
    const departure = transition?.kind === "leave" ? transition : undefined;
    const assertCurrent = () => {
      transition?.assertCurrent();
      if (admission && this.#findIntent(admission.intent.operationId)) throw unavailable();
      if (adoption && this.#intents.get(adoption.intent.operationId) !== adoption.original) throw unavailable();
      if (departure && (this.#actions.get(departure.receipt.operationId) !== departure.original
        || departure.original === undefined && this.#actionArchive?.find(departure.receipt.operationId) !== undefined
        || !this.#isCurrentJoined(departure.joinId, departure.stored))) throw unavailable();
    };
    const save = this.#saveFlight.then(async () => {
      assertCurrent();
      const settled = [...this.#actions.values()].filter(isSettledLeaveReceipt);
      const settledIntents = [...this.#intents.values()].filter(isSettledIntent);
      const closedJoins = new Map([...this.#joined].filter(([, stored]) => stored !== departure?.stored &&
        isClosedJoin(fromJsonString(contract.JoinedTaskShareSchema, stored.value))));
      if (settled.length || settledIntents.length || closedJoins.size || this.#legacyWrites.length) {
        const archive = await this.#openActionArchive();
        archive.transaction(() => {
          for (const receipt of settled) archive.add(receipt.operationId, toJsonString(contract.TaskSharingActionReceiptSchema, receipt));
          for (const intent of settledIntents) archive.addJoinIntent(intent.operationId, JSON.stringify(intent));
          for (const write of this.#legacyWrites) archive.restoreWrite(write.joinId, write.operationId, write.requestSha256Hex);
          for (const [joinId, stored] of closedJoins) this.#archiveClosedJoin(archive, joinId, stored);
        });
        assertCurrent();
      }
      const joined = [...this.#joined.entries()].filter(([joinId, stored]) => closedJoins.get(joinId) !== stored)
        .map(([joinId, value]) => departure?.joined && joinId === departure.joinId ? departure.joined : value);
      if (departure?.joined && !this.#joined.has(departure.joinId)) joined.push(departure.joined);
      if (adoption?.joined) joined.push(adoption.joined);
      const actions = [...this.#actions.values()].filter(value => !isSettledLeaveReceipt(value))
        .map(value => departure && value === departure.original ? departure.receipt : value);
      if (departure && departure.original === undefined) actions.push(departure.receipt);
      const intents = [...this.#intents.values()].filter(value => !isSettledIntent(value))
        .map(value => adoption && value === adoption.original ? adoption.intent : { ...value });
      if (admission) intents.push(admission.intent);
      const snapshot: HomeDisk = { format: 1, serverId: this.options.serverId, intents,
        joined: joined.map(value => ({ ...value })),
        writes: [],
        actions: actions.map(value => toJsonString(contract.TaskSharingActionReceiptSchema, value)) };
      const temporary = join(this.options.directory, `.home-${randomUUID()}.tmp`), destination = join(this.options.directory, "home.json");
      try {
        const file = await open(temporary, "wx", 0o600);
        try {
          const maximumBytes = admission ? MAXIMUM_HOME_BYTES : Infinity;
          for (const chunk of homeSnapshotChunks(snapshot, maximumBytes)) await file.writeFile(chunk);
          await file.sync();
        } finally { await file.close(); }
        assertCurrent();
        await rename(temporary, destination);
        this.#legacyWrites.length = 0;
        for (const receipt of settled) {
          if (this.#actions.get(receipt.operationId) === receipt) this.#actions.delete(receipt.operationId);
        }
        for (const intent of settledIntents) {
          if (this.#intents.get(intent.operationId) === intent) this.#intents.delete(intent.operationId);
        }
        for (const [joinId, stored] of closedJoins) {
          if (this.#joined.get(joinId) === stored) { this.#joined.delete(joinId); this.#lifetimes.delete(joinId); }
        }
        if (admission) this.#intents.set(admission.intent.operationId, admission.intent);
        if (adoption) {
          this.#intents.set(adoption.intent.operationId, adoption.intent);
          if (adoption.joined) {
            const lifetime = new AbortController();
            if (this.#closed) lifetime.abort();
            this.#joined.set(adoption.original.joinId, adoption.joined);
            this.#lifetimes.set(adoption.original.joinId, lifetime);
          }
        }
        if (departure) {
          this.#actions.set(departure.receipt.operationId, departure.receipt);
          if (departure.joined) {
            this.#joined.set(departure.joinId, departure.joined);
            this.#forgetWrites(departure.joinId);
            this.#lifetimes.get(departure.joinId)?.abort();
          } else if (departure.receipt.status === "failed" && !this.#closed && this.#joined.get(departure.joinId) === departure.stored &&
            ["active", "disconnected"].includes(departure.receipt.joined?.status ?? "")) {
            this.#lifetimes.get(departure.joinId)?.abort();
            this.#lifetimes.set(departure.joinId, new AbortController());
          }
        }
      } finally { await unlink(temporary).catch(() => undefined); }
    });
    this.#saveFlight = save.catch(() => undefined); return save;
  }
}
/** Old Homes above the admission limit can still publish changes to existing memberships. */
function* homeSnapshotChunks(snapshot: HomeDisk, maximumBytes: number): Iterable<string> {
  const header = `{"format":1,"serverId":${JSON.stringify(snapshot.serverId)}`;
  const parts = [header];
  let bytes = Buffer.byteLength(header), buffered = bytes;
  for (const field of HOME_RECORD_FIELDS) {
    const prefix = `,"${field}":[`;
    const prefixBytes = Buffer.byteLength(prefix);
    parts.push(prefix);
    bytes += prefixBytes;
    buffered += prefixBytes;
    let separator = "";
    for (const entry of snapshot[field]) {
      const record = JSON.stringify(entry), size = Buffer.byteLength(record);
      if (size > MAXIMUM_HOME_RECORD_BYTES) throw new ConnectError("A shared task directory record exceeds its storage limit.", Code.ResourceExhausted);
      const length = separator.length + size;
      parts.push(separator, record);
      bytes += length;
      buffered += length;
      if (bytes > maximumBytes) throw new ConnectError("The shared task directory has reached its storage limit.", Code.ResourceExhausted);
      if (buffered >= 64 * 1024) { yield parts.join(""); parts.length = 0; buffered = 0; }
      separator = ",";
    }
    parts.push("]");
    bytes++;
    buffered++;
  }
  if (bytes + 1 > maximumBytes) throw new ConnectError("The shared task directory has reached its storage limit.", Code.ResourceExhausted);
  yield parts.join("") + "}";
}
/** Node HTTP transport does not follow redirects; identity is read without auth. */
export function createTaskSharingHomeRemote(origin: string, endpointPublicKey: string): TaskSharingHomeRemote {
  const transport = createConnectTransport({ baseUrl: contract.taskShareOrigin(origin), endpointPublicKey: contract.taskShareEndpointPublicKey(endpointPublicKey), httpVersion: "1.1", useBinaryFormat: true,
    readMaxBytes: 16 * 1024 * 1024, writeMaxBytes: 4 * 1024 * 1024, defaultTimeoutMs: 15_000 });
  const identity = createClient(contract.ConnectionService, transport);
  return { guest: createClient(contract.TaskSharingGuestService, transport), verify: async (serverId, signal) => {
    const response = await identity.getServerInfo({}, { signal });
    if (response.server?.serverId !== serverId) throw new ConnectError("The shared task server identity changed.", Code.PermissionDenied);
  } };
}
async function awaitHomeCaller<T>(pending: Promise<T>, caller: TaskSharingHomeAuthority): Promise<T> {
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const canceled = new Promise<never>((_resolve, reject) => {
    subscription = addAbortListener(caller.signal, () => reject(caller.signal.reason));
  });
  try {
    const result = await Promise.race([pending, canceled]);
    caller.assertCurrent();
    return result;
  } finally {
    subscription?.[Symbol.dispose]();
  }
}
function validateWriteReceipt(value: unknown): StoredWrite {
  const receipt = value as StoredWrite;
  if (!receipt || !/^[a-f0-9]{64}$/u.test(receipt.requestSha256Hex) || !["sent", "unknown", "complete"].includes(receipt.status)) {
    throw new Error("The shared task write receipt is invalid.");
  }
  contract.taskShareIdentity(receipt.joinId);
  contract.taskShareIdentity(receipt.operationId);
  return receipt;
}
function readStoredIntent(value: unknown): StoredIntent {
  const intent = value as (Omit<PendingJoinIntent, "status"> & { readonly status: string }) | undefined;
  if (!intent || typeof intent.operationId !== "string" || typeof intent.joinId !== "string"
    || typeof intent.requestSha256Hex !== "string" || !/^[a-f0-9]{64}$/u.test(intent.requestSha256Hex)
    || typeof intent.errorCode !== "string") throw unavailable();
  contract.taskShareIdentity(intent.operationId);
  contract.taskShareIdentity(intent.joinId);
  const { status } = intent;
  if (status === "joined" || status === "failed") return settledJoinIntent(intent, status, intent.errorCode);
  if (status !== "prepared" && status !== "sent" && status !== "unknown") throw unavailable();
  if (typeof intent.credentialSha256Hex !== "string" || !/^[a-f0-9]{64}$/u.test(intent.credentialSha256Hex)) throw unavailable();
  contract.taskShareOrigin(intent.hostOrigin);
  contract.taskShareEndpointPublicKey(intent.endpointPublicKey);
  return { ...intent, status };
}
function settledJoinIntent(intent: JoinIntentIdentity, status: SettledJoinIntent["status"], errorCode: string): SettledJoinIntent {
  return { operationId: intent.operationId, joinId: intent.joinId, requestSha256Hex: intent.requestSha256Hex, status, errorCode };
}
function isSettledIntent(intent: StoredIntent): intent is SettledJoinIntent {
  return intent.status === "joined" || intent.status === "failed";
}
function isClosedJoin(joined: contract.JoinedTaskShare): boolean {
  return joined.status === "revoked" || joined.status === "ended" || joined.status === "left";
}
function readArchivedIntent(json: string): SettledJoinIntent {
  const intent = readStoredIntent(JSON.parse(json));
  if (!isSettledIntent(intent)) throw unavailable();
  return intent;
}
function readActionReceipt(json: string): contract.TaskSharingActionReceipt {
  const receipt = fromJsonString(contract.TaskSharingActionReceiptSchema, json);
  contract.taskShareIdentity(receipt.operationId);
  return receipt;
}
function isSettledLeaveReceipt(receipt: contract.TaskSharingActionReceipt): boolean {
  return receipt.kind === "task_share_leave" && !!receipt.joined && (receipt.status === "applied" || receipt.status === "failed");
}
function digest(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function safeCode(error: unknown): string {
  const code = error instanceof ConnectError ? Code[error.code] : undefined;
  return code?.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase() ?? "UNAVAILABLE";
}
function unavailable(): ConnectError { return new ConnectError("The shared task is temporarily unavailable. Check the original receipt before retrying.", Code.Unavailable); }
function isMissing(error: unknown): boolean { return error instanceof Error && "code" in error && error.code === "ENOENT"; }
