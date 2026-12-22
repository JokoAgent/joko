import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@joko/connection-transport/node";
import * as contract from "@joko/contracts";
import { networkHash, networkHumanId, networkIdentity } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import { networkDigest, parsePartnerNetworkInvitation, type PartnerNetworkAuthority } from "./partner-network-host.js";
import { isLoopbackHost, isPrivateLanHttpOrigin } from "./config.js";

export interface PartnerNetworkRemote {
  readonly client: Client<typeof contract.PartnerNetworkGuestService>;
  verify(signal: AbortSignal): Promise<void>;
}
export interface PartnerNetworkRemoteOptions {
  readonly origin: string; readonly serverId: string; readonly authorization?: () => string; readonly assertCurrent: () => void;
  readonly endpointPublicKey: string;
  readonly allowInsecureLan?: boolean;
}
interface Joined {
  readonly id: string; readonly operationId: string; readonly fingerprint: string; readonly origin: string; readonly serverId: string;
  readonly endpointPublicKey: string;
  readonly roomId: string; readonly memberId: string; readonly deviceId: string; readonly secret: EncryptedCredential;
  readonly displayName: string; status: "prepared" | "unknown" | "joined" | "left"; room: string;
}
interface HomeDisk { readonly format: 1; readonly serverId: string; readonly joined: readonly Joined[]; }

/** Home retains private membership credentials and a directory, never a second room authority. */
export class PartnerNetworkHome {
  readonly #joined = new Map<string, Joined>();
  readonly #flights = new Map<string, Promise<unknown>>();
  readonly #lifetime = new AbortController();
  #saveFlight = Promise.resolve();
  constructor(readonly options: { readonly directory: string; readonly serverId: string; readonly vault: CredentialVault;
    readonly partner: (id: string) => { id: string; name: string; description: string };
    readonly connect?: (options: PartnerNetworkRemoteOptions) => PartnerNetworkRemote; readonly allowInsecureLan?: boolean }) {}
  async initialize(): Promise<void> {
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 }); let text: string;
    try { text = await readFile(join(this.options.directory, "memberships.json"), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw invalid(); const disk = JSON.parse(text) as HomeDisk;
    if (disk.format !== 1 || disk.serverId !== this.options.serverId || !Array.isArray(disk.joined)) throw invalid();
    for (const row of disk.joined) {
      [row.id, row.operationId, row.serverId, row.roomId, row.memberId, row.deviceId].forEach(networkIdentity); partnerNetworkOrigin(row.origin, this.options.allowInsecureLan);
      contract.taskShareEndpointPublicKey(row.endpointPublicKey);
      if (this.#joined.has(row.id) || !/^[a-f0-9]{64}$/u.test(row.fingerprint) || !["prepared", "unknown", "joined", "left"].includes(row.status)) throw invalid();
      const room = fromJsonString(contract.PartnerNetworkRoomSchema, row.room);
      if (row.status === "joined" && (room.availability === "denied" || room.availability === "unavailable") && room.pendingFailures.length) {
        // Older refreshes changed only availability. Validate the original active
        // snapshot before discarding pointers that now require a fresh read.
        this.#validateRoom({ ...room, availability: "available" }, row);
        row.room = toJsonString(contract.PartnerNetworkRoomSchema, { ...room, pendingFailures: [] });
      } else {
        this.#validateRoom(room, row);
      }
      this.#joined.set(row.id, { ...row, status: row.status === "prepared" ? "unknown" : row.status });
    }
  }
  get signal(): AbortSignal { return this.#lifetime.signal; }
  #check(auth?: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">): void { this.#lifetime.signal.throwIfAborted(); auth?.signal.throwIfAborted(); auth?.assertCurrent(); }
  #reference(row: Pick<Joined, "id" | "serverId" | "roomId" | "memberId" | "origin" | "endpointPublicKey">): string { return `conversation:${this.options.serverId}:${row.id}:${row.serverId}:${row.roomId}:${row.memberId}:${row.origin}:${contract.taskShareEndpointPublicKey(row.endpointPublicKey)}`; }
  #get(joinId: string): Joined { const row = this.#joined.get(networkIdentity(joinId)); if (!row || row.status === "prepared" || row.status === "unknown") throw new ConnectError("Read the original join result before continuing.", Code.FailedPrecondition); return row; }
  #client(row: Joined, auth?: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">, terminal = false): PartnerNetworkRemote {
    const check = () => { this.#check(auth); if (this.#joined.get(row.id) !== row || row.status !== "joined" && !(terminal && row.status === "left")) throw denied(); };
    partnerNetworkOrigin(row.origin, this.options.allowInsecureLan);
    return (this.options.connect ?? createPartnerNetworkRemote)({ origin: row.origin, serverId: row.serverId, endpointPublicKey: contract.taskShareEndpointPublicKey(row.endpointPublicKey), allowInsecureLan: this.options.allowInsecureLan === true,
      assertCurrent: check, authorization: () => { check(); const secret = JSON.parse(this.options.vault.open(row.secret, this.#reference(row))) as { credential: string };
        if (!/^[A-Za-z0-9_-]{43}$/u.test(secret.credential)) throw denied(); return `Bearer joko-conversation-${secret.credential}`; } });
  }
  async preview(invitation: string, auth: PartnerNetworkAuthority): Promise<contract.PreviewPartnerNetworkResponse> {
    this.#check(auth); const parsed = parsePartnerNetworkInvitation(invitation);
    partnerNetworkOrigin(parsed.origin, this.options.allowInsecureLan);
    if (parsed.serverId === this.options.serverId) throw new ConnectError("Open this node's group directly.", Code.FailedPrecondition);
    const remote = (this.options.connect ?? createPartnerNetworkRemote)({ origin: parsed.origin, serverId: parsed.serverId, endpointPublicKey: parsed.endpointPublicKey, allowInsecureLan: this.options.allowInsecureLan === true, assertCurrent: () => this.#check(auth) });
    await remote.verify(auth.signal); this.#check(auth);
    const result = await remote.client.inspectPartnerNetwork({ invitation }, { signal: auth.signal }); this.#check(auth);
    if (!result.room || result.room.hostServerId !== parsed.serverId || !result.link || result.link.roomId !== result.room.id
      || result.room.state !== "active" || result.link.state !== "active" || result.room.joinId || result.room.selfId) throw invalid();
    contract.taskShareOrigin(result.room.hostOrigin);
    const preview = create(contract.PreviewPartnerNetworkResponseSchema, { link: result.link, room: { ...result.room, hostOrigin: parsed.origin } });
    // Only Home can supply a local route. Keep the public preview's limited roster, even on a successful membership read.
    for (const row of this.#joined.values()) {
      if (row.status !== "joined" || row.serverId !== parsed.serverId || row.origin !== parsed.origin || row.endpointPublicKey !== parsed.endpointPublicKey
        || row.roomId !== result.room.id || row.memberId !== networkHumanId(this.options.serverId)) continue;
      let current: contract.PartnerNetworkRoom | undefined;
      try {
        const reply = await this.#client(row, auth).client.getPartnerNetwork({ roomId: row.roomId }, { signal: auth.signal });
        current = reply.snapshot?.room;
      } catch (error) {
        this.#check(auth);
        // A former member can still review a fresh invitation and explicitly rejoin.
        if (error instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(error.code)) continue;
        throw error;
      }
      this.#check(auth);
      if (!current) throw invalid();
      this.#validateRoom(current, row);
      if (row.status !== "joined" || current.selfId !== row.memberId || current.state !== "active" || current.availability !== "available"
        || !current.members.some(actor => actor.id === row.memberId && actor.homeServerId === this.options.serverId && actor.kind === "human" && actor.state === "joined")) throw denied();
      if (current.revision < result.room.revision || current.revision < this.#public(row).revision) throw new ConnectError("Refresh this invitation.", Code.Aborted);
      Object.assign(preview.room!, { joinId: row.id, selfId: row.memberId, availability: current.availability, removedFromList: current.removedFromList,
        name: current.name, revision: current.revision });
      break;
    }
    return preview;
  }
  join(request: contract.JoinPartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.PartnerNetworkRoom> {
    const fingerprint = networkHash([request.invitation, request.displayName, auth.deviceId]), key = networkIdentity(request.operationId);
    return this.#single(key, async () => {
      this.#check(auth); let row = [...this.#joined.values()].find(item => item.operationId === key);
      if (row && row.fingerprint !== fingerprint) throw new ConnectError("This join operation has different input.", Code.AlreadyExists);
      if (row?.status === "joined" || row?.status === "left") return this.#public(row);
      if (!row) {
        const preview = await this.preview(request.invitation, auth); this.#check(auth); const room = preview.room!;
        if (room.joinId) throw new ConnectError("Open the existing group from the invitation preview.", Code.AlreadyExists);
        const id = randomUUID(), memberId = networkHumanId(this.options.serverId), credential = randomBytes(32).toString("base64url");
        const identity = { id, serverId: room.hostServerId, roomId: room.id, memberId, origin: room.hostOrigin, endpointPublicKey: parsePartnerNetworkInvitation(request.invitation).endpointPublicKey };
        row = { ...identity, operationId: key, fingerprint, deviceId: auth.deviceId, origin: room.hostOrigin, displayName: request.displayName,
          endpointPublicKey: parsePartnerNetworkInvitation(request.invitation).endpointPublicKey,
          secret: this.options.vault.seal(JSON.stringify({ credential, invitation: request.invitation }), this.#reference(identity)), status: "prepared", room: toJsonString(contract.PartnerNetworkRoomSchema, room) };
        this.#joined.set(id, row); await this.#save(); this.#check(auth);
      }
      row.status = "unknown"; await this.#save(); this.#check(auth);
      const selected = row;
      const remote = (this.options.connect ?? createPartnerNetworkRemote)({ origin: row.origin, serverId: row.serverId, endpointPublicKey: row.endpointPublicKey, allowInsecureLan: this.options.allowInsecureLan === true, assertCurrent: () => this.#check(auth) });
      await remote.verify(auth.signal); this.#check(auth);
      const secret = JSON.parse(this.options.vault.open(row.secret, this.#reference(row))) as { credential: string; invitation: string };
      const result = await remote.client.acceptPartnerNetwork({ operationId: row.operationId, invitation: secret.invitation, homeServerId: this.options.serverId,
        displayName: row.displayName, credentialSha256: networkDigest(secret.credential) }, { signal: auth.signal }); this.#check(auth);
      if (!result.room || result.memberId !== row.memberId) throw invalid(); this.#validateRoom(result.room, row);
      selected.room = toJsonString(contract.PartnerNetworkRoomSchema, result.room); selected.status = "joined"; await this.#save(); this.#check(auth); return this.#public(selected);
    });
  }
  #public(row: Joined): contract.PartnerNetworkRoom {
    const room = fromJsonString(contract.PartnerNetworkRoomSchema, row.room); return create(contract.PartnerNetworkRoomSchema, { ...room, hostOrigin: row.origin, selfId: row.memberId, joinId: row.id,
      availability: row.status === "joined" ? room.availability : row.status === "left" ? "denied" : "joining" });
  }
  currentRoom(joinId: string, roomId: string) { return this.#public(this.#room(joinId, roomId)); }
  directory(): contract.PartnerNetworkRoom[] {
    return [...this.#joined.values()].map(row => contract.partnerNetworkDirectoryRoom(this.#public(row)));
  }
  async refresh(auth?: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">): Promise<contract.PartnerNetworkRoom[]> {
    this.#check(auth);
    const rows = [...this.#joined.values()].filter((row) => {
      if (row.status !== "joined") return false;
      const cached = fromJsonString(contract.PartnerNetworkRoomSchema, row.room);
      return !["archived", "dissolved", "denied"].includes(cached.state)
        && !["archived", "dissolved", "denied"].includes(cached.availability);
    });
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, async () => {
      for (;;) { const row = rows[next++]; if (!row) break;
        const observed = row.room;
        try { await this.snapshot(create(contract.GetPartnerNetworkRequestSchema, { roomId: row.roomId, joinId: row.id }), auth); }
        catch (error) { this.#check(auth);
          if (row.status !== "joined" || row.room !== observed) continue;
          const room = fromJsonString(contract.PartnerNetworkRoomSchema, row.room);
          const rejected = error instanceof ConnectError && [Code.PermissionDenied, Code.Unauthenticated].includes(error.code);
          row.room = toJsonString(contract.PartnerNetworkRoomSchema, { ...room, pendingFailures: [], availability: rejected ? "denied" : "unavailable" }); }
      }
    }));
    await this.#save(); this.#check(auth); return this.directory();
  }
  async snapshot(request: contract.GetPartnerNetworkRequest, auth?: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">): Promise<contract.PartnerNetworkSnapshot> {
    const row = this.#room(request.joinId, request.roomId), result = await this.#client(row, auth).client.getPartnerNetwork({ ...request, $typeName: undefined }, { signal: auth?.signal ?? this.signal }); this.#check(auth);
    if (!result.snapshot) throw invalid();
    return this.#storeSnapshot(row, result.snapshot, auth);
  }
  async #storeSnapshot(row: Joined, snapshot: contract.PartnerNetworkSnapshot, auth?: Pick<PartnerNetworkAuthority, "signal" | "assertCurrent">): Promise<contract.PartnerNetworkSnapshot> {
    const room = snapshot.room;
    if (!room) throw invalid();
    this.#validateRoom(room, row);
    if (row.status !== "joined") throw denied();
    const current = this.#public(row);
    if (room.revision < current.revision || room.revision === current.revision && room.removedFromList !== current.removedFromList) {
      throw new ConnectError("Refresh this conversation.", Code.Aborted);
    }
    // Keep the messages and the directory at the same authority revision across the asynchronous disk write.
    const stored = toJsonString(contract.PartnerNetworkRoomSchema, room);
    row.room = stored;
    await this.#save(); this.#check(auth);
    if (row.status !== "joined" || row.room !== stored) throw new ConnectError("Refresh this conversation.", Code.Aborted);
    return create(contract.PartnerNetworkSnapshotSchema, { ...snapshot, room: this.#public(row) });
  }
  async failures(request: contract.ReadPartnerNetworkFailuresRequest, auth: PartnerNetworkAuthority): Promise<contract.ReadPartnerNetworkFailuresResponse> {
    if (request.sourceMessageIds.length > 100) throw invalid();
    const row = this.#room(request.joinId, request.roomId), response = await this.#client(row, auth).client.readPartnerNetworkFailures({ ...request, $typeName: undefined }, { signal: auth.signal }); this.#check(auth);
    const selected = new Set(request.sourceMessageIds);
    if (response.executions.some(job => job.roomId !== row.roomId || !selected.has(job.sourceMessageId) || !["failed", "unknown"].includes(job.status)
      || !contract.isPartnerNetworkFailureCode(job.failureCode) && job.failureCode !== "input-unavailable")) throw invalid();
    return create(contract.ReadPartnerNetworkFailuresResponseSchema, { executions: response.executions });
  }
  async send(request: contract.SendPartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.PartnerNetworkMessage> {
    const row = this.#room(request.joinId, request.roomId);
    if (request.mentionAllPartners && !contract.supportsNetworkMentionAudiences(this.#public(row))) throw new ConnectError("This room authority has not advertised companion broadcasts.", Code.FailedPrecondition);
    const response = await this.#client(row, auth).client.sendPartnerNetwork({ ...request, $typeName: undefined }, { signal: auth.signal }); this.#check(auth);
    if (!response.message) throw new ConnectError("The group send receipt is unavailable.", Code.Unavailable);
    return response.message;
  }
  async plan(request: contract.PlanPartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.PlanPartnerNetworkResponse> {
    const row = this.#room(request.joinId, request.roomId), result = await this.#client(row, auth).client.planPartnerNetwork({ ...request, $typeName: undefined }, { signal: auth.signal }); this.#check(auth);
    if (!result.snapshot) throw invalid();
    if (result.plan && result.plan.roomId !== row.roomId) throw invalid();
    const snapshot = await this.#storeSnapshot(row, result.snapshot, auth);
    return create(contract.PlanPartnerNetworkResponseSchema, { ...result, $typeName: undefined, snapshot });
  }
  async invite(request: contract.InvitePartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.InvitePartnerNetworkResponse> {
    const row = this.#room(request.joinId, request.roomId), result = await this.#client(row, auth).client.invitePartnerNetwork({ ...request, $typeName: undefined }, { signal: auth.signal }); this.#check(auth);
    return create(contract.InvitePartnerNetworkResponseSchema, { ...result, $typeName: undefined });
  }
  async manage(request: contract.ManagePartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.PartnerNetworkRoom> {
    const row = this.#room(request.joinId, request.roomId);
    if (request.action === "member-invites" && this.#public(row).allowMemberInvites === undefined
      || request.action === "member-partners" && this.#public(row).allowMemberPartners === undefined) {
      throw new ConnectError("The group has not advertised invitation permissions.", Code.FailedPrecondition);
    }
    if (request.action === "partner-broadcast" && !contract.supportsNetworkMentionAudiences(this.#public(row))) throw new ConnectError("This room authority has not advertised companion broadcasts.", Code.FailedPrecondition);
    if (request.action === "member-avatar" && !this.#public(row).supportsMemberAvatar) throw new ConnectError("Member photos are unavailable in this room.", Code.FailedPrecondition);
    if (request.action === "group-avatar" && !this.#public(row).supportsGroupAvatar) throw new ConnectError("This room authority has not advertised group avatars.", Code.FailedPrecondition);
    let partner: contract.PartnerNetworkActor | undefined;
    if (request.action === "add-partner") { const local = this.options.partner(request.actorId); partner = create(contract.PartnerNetworkActorSchema,
      { partnerId: local.id, name: local.name, description: local.description }); }
    const restoring = request.action === "restore-list";
    if (restoring && (row.status !== "joined" || request.actorId && request.actorId !== row.memberId)) throw denied();
    const result = await this.#client(row, auth, request.action === "remove-list").client.managePartnerNetwork({ ...request, $typeName: undefined, ...(partner ? { partner } : {}) }, { signal: auth.signal }); this.#check(auth);
    if (!result.room) throw invalid(); this.#validateRoom(result.room, row);
    if (restoring) {
      if (row.status !== "joined" || result.room.state !== "active" || result.room.availability !== "available" || result.room.selfId !== row.memberId
        || !result.room.members.some(member => member.id === row.memberId && member.kind === "human" && member.state === "joined")) throw denied();
      const current = this.#public(row);
      if (result.room.removedFromList || result.room.revision !== request.expectedRevision + 1n
        || result.room.revision < current.revision || result.room.revision === current.revision && current.removedFromList) {
        throw new ConnectError("Refresh this conversation before restoring it.", Code.Aborted);
      }
    }
    // A replayed mutation receipt may precede a later list change. Never persist it over the newer directory.
    if (result.room.revision < this.#public(row).revision) return this.#public(row);
    row.room = toJsonString(contract.PartnerNetworkRoomSchema, result.room); if (request.action === "leave") row.status = "left";
    await this.#save(); this.#check(auth); return this.#public(row);
  }
  async readAvatar(request: contract.ReadPartnerNetworkAvatarRequest, auth: PartnerNetworkAuthority): Promise<Uint8Array> {
    const row = this.#room(request.joinId, request.roomId);
    if (request.actorId !== undefined && (!request.actorId || !this.#public(row).supportsMemberAvatar)) throw invalid();
    const result = await this.#client(row, auth).client.readPartnerNetworkAvatar({ roomId: request.roomId, sha256: request.sha256,
      actorId: request.actorId }, { signal: auth.signal });
    this.#check(auth);
    if (request.actorId !== undefined && (result.jpeg.length > contract.partnerGroupAvatarPhoto.maxBytes ||
      createHash("sha256").update(result.jpeg).digest("hex") !== request.sha256)) throw invalid();
    return result.jpeg;
  }
  async react(request: contract.ReactPartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.PartnerNetworkMessage> {
    const row = this.#room(request.joinId, request.roomId), response = await this.#client(row, auth).client.reactPartnerNetwork({ ...request, $typeName: undefined }, { signal: auth.signal }); this.#check(auth);
    if (!response.message) throw invalid(); return response.message;
  }
  async media(request: contract.MediaPartnerNetworkRequest, auth: PartnerNetworkAuthority): Promise<contract.MediaPartnerNetworkResponse> {
    const row = this.#room(request.joinId, request.roomId), response = await this.#client(row, auth).client.mediaPartnerNetwork({ ...request, $typeName: undefined }, { signal: auth.signal }); this.#check(auth);
    return create(contract.MediaPartnerNetworkResponseSchema, { ...response, $typeName: undefined });
  }
  async claim(joinId: string, actorId: string, occupiedExecutionIds: string[] = []): Promise<contract.ClaimPartnerNetworkResponse> {
    const row = this.#get(joinId), result = await this.#client(row).client.claimPartnerNetwork({ roomId: row.roomId, actorId, occupiedExecutionIds }, { signal: this.signal }); this.#check();
    if (result.execution && (result.execution.roomId !== row.roomId || result.execution.actorId !== actorId || !result.snapshot?.room)) throw invalid();
    if (result.snapshot?.room) this.#validateRoom(result.snapshot.room, row); return result;
  }
  async settle(joinId: string, request: contract.SettlePartnerNetworkRequest): Promise<contract.PartnerNetworkExecution> {
    const row = this.#room(joinId, request.roomId), result = await this.#client(row).client.settlePartnerNetwork(request, { signal: this.signal }); this.#check();
    if (!result.execution || result.execution.id !== request.executionId || result.execution.lease !== request.lease) throw invalid(); return result.execution;
  }
  async readExecution(joinId: string, request: contract.GetPartnerNetworkExecutionRequest): Promise<contract.GetPartnerNetworkExecutionResponse> {
    const row = this.#room(joinId, request.roomId), result = await this.#client(row).client.getPartnerNetworkExecution(request, { signal: this.signal }); this.#check();
    if (!result.execution || result.execution.id !== request.executionId || result.execution.lease !== request.lease || !result.snapshot?.room) throw invalid();
    this.#validateRoom(result.snapshot.room, row); return result;
  }
  async publish(joinId: string, request: contract.PublishPartnerNetworkActorRequest): Promise<contract.PartnerNetworkMessage> {
    const row = this.#room(joinId, request.roomId), result = await this.#client(row).client.publishPartnerNetworkActor(request, { signal: this.signal }); this.#check();
    if (!result.message || result.message.authorId !== request.actorId) throw invalid(); return result.message;
  }
  #room(joinId: string, roomId: string): Joined { const row = this.#get(joinId); if (row.roomId !== roomId) throw denied(); return row; }
  #validateRoom(room: contract.PartnerNetworkRoom, row: Pick<Joined, "roomId" | "serverId" | "origin" | "memberId">): void {
    contract.taskShareOrigin(room.hostOrigin);
    if (room.id !== row.roomId || room.hostServerId !== row.serverId || room.revision < 1n
      || room.selfId && room.selfId !== row.memberId || !["active", "archived", "dissolved"].includes(room.state)) throw invalid();
    if (room.avatarSha256 !== undefined && (!room.supportsGroupAvatar || !/^[a-f0-9]{64}$/u.test(room.avatarSha256))) throw invalid();
    if (room.members.some(actor => actor.avatarSha256 !== undefined && (!room.supportsMemberAvatar || room.state === "dissolved"
      || actor.state !== "joined" || !/^[a-f0-9]{64}$/u.test(actor.avatarSha256)))) throw invalid();
    if (room.pendingFailures.length > 50 || new Set(room.pendingFailures.map(row => row.executionId)).size !== room.pendingFailures.length
      || room.pendingFailures.length && (room.selfId !== row.memberId || room.availability !== "available" || room.state !== "active")) throw invalid();
    for (const failure of room.pendingFailures) {
      networkIdentity(failure.executionId); networkIdentity(failure.sourceMessageId);
      if (failure.threadRootId) networkIdentity(failure.threadRootId);
      if (failure.actorId !== undefined) networkIdentity(failure.actorId);
    }
  }
  #single<T>(key: string, task: () => Promise<T>): Promise<T> { const old = this.#flights.get(key); if (old) return old as Promise<T>;
    const pending = task().finally(() => this.#flights.delete(key)); this.#flights.set(key, pending); return pending; }
  #save(): Promise<void> {
    const value: HomeDisk = { format: 1, serverId: this.options.serverId, joined: [...this.#joined.values()].map(row => ({ ...row })) }, bytes = JSON.stringify(value);
    if (Buffer.byteLength(bytes) > 8 * 1024 * 1024) throw invalid();
    const promise = this.#saveFlight.then(async () => { const temporary = join(this.options.directory, `.memberships-${randomUUID()}.tmp`);
      try { const file = await open(temporary, "wx", 0o600); try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
        await rename(temporary, join(this.options.directory, "memberships.json")); } finally { await unlink(temporary).catch(() => {}); } });
    this.#saveFlight = promise.catch(() => {}); return promise;
  }
  async close(): Promise<void> { this.#lifetime.abort(); await this.#saveFlight; }
}
export function createPartnerNetworkRemote(options: PartnerNetworkRemoteOptions): PartnerNetworkRemote {
  const baseUrl = partnerNetworkOrigin(options.origin, options.allowInsecureLan), endpointPublicKey = contract.taskShareEndpointPublicKey(options.endpointPublicKey), identity = createClient(contract.ConnectionService, createConnectTransport({ baseUrl, endpointPublicKey, httpVersion: "1.1", defaultTimeoutMs: 10_000 }));
  const verify = async (signal: AbortSignal) => { options.assertCurrent(); signal.throwIfAborted(); const result = await identity.getServerInfo({}, { signal });
    options.assertCurrent(); signal.throwIfAborted(); if (result.server?.serverId !== options.serverId) throw denied(); };
  const authorization: Interceptor = next => async request => { await verify(request.signal); options.assertCurrent(); const secret = options.authorization?.();
    if (secret) request.header.set("authorization", secret); const result = await next(request); options.assertCurrent(); return result; };
  return { verify, client: createClient(contract.PartnerNetworkGuestService, createConnectTransport({ baseUrl, endpointPublicKey, httpVersion: "1.1", useBinaryFormat: true,
    readMaxBytes: 1024 * 1024, writeMaxBytes: 1024 * 1024, defaultTimeoutMs: 15_000, interceptors: [authorization] })) };
}
export function partnerNetworkOrigin(value: string, allowInsecureLan = false): string {
  const origin = contract.taskShareOrigin(value), parsed = new URL(origin);
  if (parsed.protocol !== "https:" && !isLoopbackHost(parsed.hostname) && !(allowInsecureLan && isPrivateLanHttpOrigin(origin))) throw new ConnectError("Use HTTPS, loopback, or the node's explicitly enabled private LAN transport.", Code.InvalidArgument);
  return origin;
}
function denied(): ConnectError { return new ConnectError("This conversation membership is unavailable or changed.", Code.PermissionDenied); }
function invalid(): ConnectError { return new ConnectError("The conversation response is invalid.", Code.InvalidArgument); }
