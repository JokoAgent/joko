import { randomUUID } from "node:crypto";
import { operationBodyHash } from "./serialization.js";
import { StoreError } from "./errors.js";
import type { OperationalStore } from "./operational-store.js";

const SCOPE = "provider-sharing.host.v1";
export const PROVIDER_SHARING_LINK_TTL = 24 * 60 * 60_000;
export const PROVIDER_SHARING_REQUEST_TTL = 24 * 60 * 60_000;
export interface ProviderSharingPerson { readonly name: string; readonly avatarUrl: string | null; }
export interface ProviderSharingBudget {
  readonly basis: "member-input-output-7d";
  readonly enabled: boolean;
  readonly recommendedModel: string;
  readonly rules: readonly { readonly id: string; readonly modelId: string; readonly maxPercent: number }[];
}
export interface ProviderSharingMemberRecord {
  readonly id: string; readonly generation: number; readonly incarnation: number; readonly homeServerId: string;
  readonly person: ProviderSharingPerson; readonly status: "active" | "paused" | "removed" | "left";
  readonly credentialDigest: string; readonly devices: readonly string[]; readonly joinedAt: number;
  readonly modelIds?: readonly string[];
  readonly budget?: ProviderSharingBudget;
  /** Input and output tokens across all models over the last 30 local days. */
  readonly tokenLimit?: number;
  readonly ownerNote?: { readonly text: string; readonly revision: number };
}
export interface ProviderSharingShareRecord {
  readonly format: 1; readonly id: string; readonly generation: number; readonly backendId: string; readonly providerId: string;
  readonly providerName: string; readonly owner: ProviderSharingPerson; readonly createdAt: number; readonly revision: number;
  readonly members: readonly ProviderSharingMemberRecord[];
  readonly visibility?: { readonly quota: boolean; readonly usage: boolean };
}
export interface ProviderSharingLinkRecord {
  readonly format: 1; readonly digest: string; readonly shareId: string; readonly createdAt: number; readonly expiresAt: number;
  readonly state: "unused" | "pending" | "consumed" | "rejected" | "withdrawn" | "expired"; readonly requestId?: string;
}
export interface ProviderSharingRequestRecord {
  readonly format: 1; readonly id: string; readonly shareId: string; readonly linkDigest: string; readonly homeServerId: string;
  readonly deviceId: string; readonly person: ProviderSharingPerson; readonly requestDigest: string; readonly credentialDigest: string;
  readonly pairingCode: string; readonly createdAt: number; readonly expiresAt: number;
  readonly status: "pending" | "approved" | "rejected" | "withdrawn" | "expired"; readonly memberId?: string;
}
export interface ProviderSharingProof {
  readonly shareId: string; readonly memberId: string; readonly generation: number; readonly credentialDigest: string;
}
export interface ProviderSharingReshareRecord {
  readonly format: 1;
  readonly id: string; readonly shareId: string; readonly memberId: string; readonly incarnation: number; readonly deviceId: string;
  readonly key: string; readonly person: ProviderSharingPerson; readonly state: "pending" | "approved" | "rejected";
  readonly requestedAt: number; readonly decidedAt?: number;
}
export class ProviderSharingStoreError extends StoreError {
  constructor(readonly code: "NOT_FOUND" | "LINK_USED" | "EXPIRED" | "SELF" | "ALREADY_MEMBER" | "STALE" | "DENIED" | "INVALID", message = "The Provider sharing request is unavailable.") { super(message); }
}

/** Independent current-v1 Provider grants. No record here is a Connection or a task guest. */
export class ProviderSharingStore {
  constructor(readonly store: OperationalStore, readonly now: () => number = Date.now) {}
  /** Trusted offline node recovery: retire inbound access without deleting its history. */
  revokeAllAccess(): { readonly members: number; readonly requests: number; readonly invitations: number } {
    return this.store.transaction(() => {
      let members = 0, requests = 0, invitations = 0;
      for (const share of this.list()) for (const member of share.members) {
        if (!["active", "paused"].includes(member.status)) continue;
        this.setMember(share.id, member.id, member.generation, "removed"); members++;
      }
      for (const request of this.requests()) if (request.status === "pending") {
        this.setRequest(request, "rejected"); requests++;
      }
      for (const row of this.store.listSettingsByKeyPrefix("service", SCOPE, "link:")) {
        const link = this.link(row.key.slice("link:".length));
        if (!["unused", "pending"].includes(link.state)) continue;
        this.put(row.key, { ...link, state: "expired" }); invitations++;
      }
      return { members, requests, invitations };
    });
  }
  list(): readonly ProviderSharingShareRecord[] { return this.store.listSettingsByKeyPrefix("service", SCOPE, "share:").map(row => parseShare(row.value)); }
  get(shareId: string): ProviderSharingShareRecord {
    const found = this.store.findSetting("service", SCOPE, `share:${identity(shareId)}`); if (!found) throw new ProviderSharingStoreError("NOT_FOUND"); return parseShare(found.value);
  }
  requests(shareId?: string): readonly ProviderSharingRequestRecord[] {
    return this.store.listSettingsByKeyPrefix("service", SCOPE, "request:").map(row => parseRequest(row.value)).filter(row => shareId === undefined || row.shareId === shareId);
  }
  request(id: string): ProviderSharingRequestRecord {
    const found = this.store.findSetting("service", SCOPE, `request:${identity(id)}`); if (!found) throw new ProviderSharingStoreError("NOT_FOUND"); return parseRequest(found.value);
  }
  link(digest: string): ProviderSharingLinkRecord {
    const found = this.store.findSetting<ProviderSharingLinkRecord>("service", SCOPE, `link:${validatedDigest(digest)}`);
    if (!found || found.value.format !== 1 || found.value.digest !== digest || !["unused", "pending", "consumed", "rejected", "withdrawn", "expired"].includes(found.value.state)) throw new ProviderSharingStoreError("NOT_FOUND");
    return found.value;
  }
  invitations(shareId: string): readonly ProviderSharingLinkRecord[] {
    const now = this.now();
    return this.store.listSettingsByKeyPrefix("service", SCOPE, "link:")
      .map(row => this.link(row.key.slice("link:".length)))
      .filter(row => row.shareId === shareId && row.state === "unused" && row.expiresAt > now);
  }
  revokeLink(shareId: string, digest: string): void {
    this.store.transaction(() => {
      const link = this.link(digest);
      if (link.shareId !== shareId) throw new ProviderSharingStoreError("DENIED");
      if (link.state !== "unused" || link.expiresAt <= this.now()) throw new ProviderSharingStoreError("STALE");
      this.put(`link:${link.digest}`, { ...link, state: "withdrawn" });
    });
  }
  issue(input: { readonly shareId: string; readonly backendId: string; readonly providerId: string; readonly providerName: string;
    readonly owner: ProviderSharingPerson; readonly linkDigest: string }): { share: ProviderSharingShareRecord; link: ProviderSharingLinkRecord } {
    return this.store.transaction(() => {
      let share = this.list().find(row => row.backendId === input.backendId && row.providerId === input.providerId);
      if (!share) share = { format: 1, id: identity(input.shareId), generation: 1, backendId: identity(input.backendId), providerId: identity(input.providerId),
        providerName: text(input.providerName), owner: person(input.owner), createdAt: this.now(), revision: 0, members: [] };
      share = this.save({ ...share, providerName: text(input.providerName), owner: person(input.owner) });
      const createdAt = this.now();
      const link: ProviderSharingLinkRecord = { format: 1, digest: validatedDigest(input.linkDigest), shareId: share.id,
        createdAt, expiresAt: createdAt + PROVIDER_SHARING_LINK_TTL, state: "unused" };
      if (this.store.findSetting("service", SCOPE, `link:${link.digest}`)) throw new ProviderSharingStoreError("INVALID");
      this.put(`link:${link.digest}`, link); return { share, link };
    });
  }
  apply(input: Omit<ProviderSharingRequestRecord, "format" | "shareId" | "createdAt" | "expiresAt" | "status">, hostServerId: string): ProviderSharingRequestRecord {
    return this.store.transaction(() => {
      this.expire(); const link = this.link(input.linkDigest), share = this.get(link.shareId);
      const previous = this.store.findSetting<ProviderSharingRequestRecord>("service", SCOPE, `request:${identity(input.id)}`)?.value;
      if (previous) {
        const { format: _format, shareId: _share, createdAt: _created, expiresAt: _expires, status: _status, memberId: _member, pairingCode: _code, ...original } = parseRequest(previous);
        const { pairingCode: _newCode, ...retry } = input;
        const normalizedRetry = {
          ...retry,
          id: identity(retry.id),
          linkDigest: validatedDigest(retry.linkDigest),
          homeServerId: identity(retry.homeServerId),
          deviceId: identity(retry.deviceId),
          person: person(retry.person),
          requestDigest: validatedDigest(retry.requestDigest),
          credentialDigest: validatedDigest(retry.credentialDigest)
        };
        if (operationBodyHash(original) !== operationBodyHash(normalizedRetry)) throw new ProviderSharingStoreError("DENIED"); return previous;
      }
      if (link.state === "expired") throw new ProviderSharingStoreError("EXPIRED");
      if (link.state !== "unused") throw new ProviderSharingStoreError("LINK_USED");
      if (input.homeServerId === hostServerId) throw new ProviderSharingStoreError("SELF");
      if (share.members.some(row => row.homeServerId === input.homeServerId && ["active", "paused"].includes(row.status))) throw new ProviderSharingStoreError("ALREADY_MEMBER");
      if (!/^\d{4}$/u.test(input.pairingCode)) throw new ProviderSharingStoreError("INVALID");
      const createdAt = this.now();
      if (link.expiresAt <= createdAt) throw new ProviderSharingStoreError("EXPIRED");
      const request: ProviderSharingRequestRecord = { ...input, id: identity(input.id), homeServerId: identity(input.homeServerId), deviceId: identity(input.deviceId),
        person: person(input.person), requestDigest: validatedDigest(input.requestDigest), credentialDigest: validatedDigest(input.credentialDigest), format: 1,
        shareId: share.id, createdAt, expiresAt: createdAt + PROVIDER_SHARING_REQUEST_TTL, status: "pending" };
      this.put(`request:${request.id}`, request); this.put(`link:${link.digest}`, { ...link, state: "pending", requestId: request.id }); return request;
    });
  }
  decide(requestId: string, action: "approve" | "reject", memberId: string): ProviderSharingRequestRecord {
    return this.store.transaction(() => {
      this.expire(); const request = this.request(requestId), share = this.get(request.shareId);
      if (request.status !== "pending") throw new ProviderSharingStoreError(request.status === "expired" ? "EXPIRED" : "STALE");
      if (action === "reject") return this.setRequest(request, "rejected");
      const previous = share.members.findLast(row => row.homeServerId === request.homeServerId);
      if (share.members.some(row => row.homeServerId === request.homeServerId && ["active", "paused"].includes(row.status))) throw new ProviderSharingStoreError("ALREADY_MEMBER");
      const id = identity(memberId);
      if (share.members.some(row => row.id === id)
        || this.store.findSetting("service", SCOPE, `member-index:${request.credentialDigest}`)
        || this.list().some(row => row.members.some(member => member.credentialDigest === request.credentialDigest))) {
        throw new ProviderSharingStoreError("INVALID");
      }
      // A new approval is a new membership. Its onward person key must never
      // adopt an original issuer's decision for a removed membership.
      const member: ProviderSharingMemberRecord = { id, generation: 1,
        incarnation: (previous?.incarnation ?? 0) + 1, homeServerId: request.homeServerId, person: request.person, status: "active",
        credentialDigest: request.credentialDigest, devices: [request.deviceId], joinedAt: this.now() };
      this.save({ ...share, members: [...share.members, member] });
      this.put(`member-index:${member.credentialDigest}`, { format: 1, shareId: share.id, memberId: member.id });
      return this.setRequest({ ...request, memberId: member.id }, "approved");
    });
  }
  withdraw(requestId: string, requestDigest: string): ProviderSharingRequestRecord {
    return this.store.transaction(() => { this.expire(); const request = this.request(requestId);
      if (request.requestDigest !== validatedDigest(requestDigest)) throw new ProviderSharingStoreError("DENIED");
      if (request.status === "withdrawn") return request;
      if (request.status !== "pending") throw new ProviderSharingStoreError("STALE"); return this.setRequest(request, "withdrawn"); });
  }
  lookupCredential(digest: string, allowPaused = false): { share: ProviderSharingShareRecord; member: ProviderSharingMemberRecord } {
    const ref = this.store.findSetting<{ format: 1; shareId: string; memberId: string }>("service", SCOPE, `member-index:${validatedDigest(digest)}`)?.value;
    if (!ref || ref.format !== 1) throw new ProviderSharingStoreError("DENIED");
    const share = this.get(ref.shareId), member = share.members.find(row => row.id === ref.memberId);
    if (!member || member.credentialDigest !== digest || member.status !== "active" && !(allowPaused && member.status === "paused")) throw new ProviderSharingStoreError("DENIED");
    return { share, member };
  }
  authorize(proof: ProviderSharingProof, allowPaused = false) {
    const current = this.lookupCredential(proof.credentialDigest, allowPaused);
    if (current.share.id !== proof.shareId || current.member.id !== proof.memberId || current.member.generation !== proof.generation) throw new ProviderSharingStoreError("STALE"); return current;
  }
  registerDevice(proof: ProviderSharingProof, deviceId: string): ProviderSharingMemberRecord {
    return this.store.transaction(() => {
      const { share, member } = this.authorize(proof); identity(deviceId);
      if (member.devices.includes(deviceId)) return member;
      if (member.devices.length >= 64) throw new ProviderSharingStoreError("DENIED");
      const next = { ...member, devices: [...member.devices, deviceId] }; this.save({ ...share, members: share.members.map(row => row.id === member.id ? next : row) }); return next;
    });
  }
  setMember(shareId: string, memberId: string, generation: number, status: ProviderSharingMemberRecord["status"]): ProviderSharingShareRecord {
    return this.store.transaction(() => {
      const share = this.get(shareId), member = share.members.find(row => row.id === memberId);
      if (!member || member.generation !== generation) throw new ProviderSharingStoreError("STALE");
      if (member.status === status) return share;
      if (["removed", "left"].includes(member.status)) throw new ProviderSharingStoreError("DENIED");
      if (["removed", "left"].includes(status)) {
        this.pruneReshares(share.id, member.id);
        const key = `member-index:${member.credentialDigest}`;
        const index = this.store.findSetting<{ shareId: string; memberId: string }>("service", SCOPE, key)?.value;
        if (index?.shareId === share.id && index.memberId === member.id) this.store.deleteSetting("service", SCOPE, key);
      }
      const { ownerNote: _note, budget: _budget, tokenLimit: _limit, ...retired } = member;
      const next = { ...(["removed", "left"].includes(status) ? retired : member), generation: member.generation + 1, status };
      return this.save({ ...share, members: share.members.map(row => row.id === member.id ? next : row) });
    });
  }
  setMemberNote(shareId: string, memberId: string, generation: number, expectedRevision: number, text: string): ProviderSharingShareRecord {
    return this.store.transaction(() => {
      const share = this.get(shareId), member = share.members.find(row => row.id === memberId);
      if (!member || member.generation !== generation || (member.ownerNote?.revision ?? 0) !== expectedRevision) throw new ProviderSharingStoreError("STALE");
      if (member.status !== "active" && member.status !== "paused") throw new ProviderSharingStoreError("DENIED");
      if ((member.ownerNote?.text ?? "") === text) return share;
      const note = { text, revision: expectedRevision + 1 };
      validateOwnerNote(note);
      // Private annotations are not changes to model access or guest credentials.
      // Keep an empty revision on clear so an older edit cannot restore its text.
      this.put(`share:${share.id}`, { ...share, members: share.members.map(row =>
        row.id === memberId ? { ...row, ownerNote: note } : row) });
      return this.get(share.id);
    });
  }
  reshares(): readonly ProviderSharingReshareRecord[] {
    return this.store.listSettingsByKeyPrefix("service", SCOPE, "reshare:").map(row => parseReshare(row.value));
  }
  setMemberTokenLimit(shareId: string, memberId: string, expectedRevision: number, generation: number, limit: number | null): ProviderSharingShareRecord {
    return this.store.transaction(() => {
      const share = this.get(shareId), member = share.members.find(row => row.id === memberId);
      if (share.revision !== expectedRevision || !member || member.generation !== generation) throw new ProviderSharingStoreError("STALE");
      if (!["active", "paused"].includes(member.status)) throw new ProviderSharingStoreError("DENIED");
      if (limit !== null) validateTokenLimit(limit);
      if ((member.tokenLimit ?? null) === limit) return share;
      if (!Number.isSafeInteger(member.generation + 1)) throw new ProviderSharingStoreError("INVALID");
      const { tokenLimit: _limit, ...base } = member;
      const next = { ...base, generation: generation + 1, ...(limit === null ? {} : { tokenLimit: limit }) };
      return this.save({ ...share, members: share.members.map(row => row.id === memberId ? next : row) });
    });
  }
  setModelAccess(shareId: string, memberId: string, expectedRevision: number, generation: number, modelIds: readonly string[] | undefined,
    policy?: ProviderSharingBudget): ProviderSharingShareRecord {
    return this.store.transaction(() => {
      const share = this.get(shareId), member = share.members.find(row => row.id === memberId);
      if (share.revision !== expectedRevision || !member || member.generation !== generation) throw new ProviderSharingStoreError("STALE");
      if (!["active", "paused"].includes(member.status)) throw new ProviderSharingStoreError("DENIED");
      validateModelIds(modelIds);
      if (policy !== undefined) validateProviderSharingBudget(policy);
      const budget = policy === undefined ? member.budget : policy.enabled || policy.recommendedModel || policy.rules.length ? policy : undefined;
      if (operationBodyHash([member.modelIds ?? null, member.budget ?? null]) === operationBodyHash([modelIds ?? null, budget ?? null])) return share;
      if (!Number.isSafeInteger(member.generation + 1)) throw new ProviderSharingStoreError("INVALID");
      const { modelIds: _old, budget: _previous, ...base } = member;
      const next = { ...base, generation: member.generation + 1, ...(budget ? { budget } : {}), ...(modelIds === undefined ? {} : { modelIds: [...modelIds] }) };
      return this.save({ ...share, members: share.members.map(row => row.id === memberId ? next : row) });
    });
  }
  setVisibility(shareId: string, expectedRevision: number, visibility: { readonly quota: boolean; readonly usage: boolean }): ProviderSharingShareRecord {
    return this.store.transaction(() => {
      const share = this.get(shareId); if (share.revision !== expectedRevision) throw new ProviderSharingStoreError("STALE");
      if (typeof visibility.quota !== "boolean" || typeof visibility.usage !== "boolean") throw new ProviderSharingStoreError("INVALID");
      return this.save({ ...share, visibility: { quota: visibility.quota, usage: visibility.usage } });
    });
  }
  syncReshares(proof: ProviderSharingProof, deviceId: string, entries: readonly { readonly key: string; readonly person: ProviderSharingPerson }[]): readonly ProviderSharingReshareRecord[] {
    return this.store.transaction(() => {
      const { member } = this.authorize(proof), wanted = new Map(entries.map(entry => [opaque(entry.key), person(entry.person)])); identity(deviceId);
      if (wanted.size !== entries.length) throw new ProviderSharingStoreError("INVALID");
      const all = this.reshares(), previous = all.filter(row => row.shareId === proof.shareId && row.memberId === proof.memberId && row.deviceId === deviceId);
      for (const row of previous) {
        const nextPerson = wanted.get(row.key); wanted.delete(row.key);
        if (!nextPerson || row.incarnation !== member.incarnation) this.store.deleteSetting("service", SCOPE, `reshare:${row.id}`);
        else this.put(`reshare:${row.id}`, { ...row, person: nextPerson });
      }
      for (const [key, nextPerson] of wanted) {
        // A withdrawal ends this request even when the same person is proposed again.
        const id = `consent-${randomUUID()}`;
        this.put(`reshare:${id}`, { format: 1, id, shareId: proof.shareId, memberId: proof.memberId, incarnation: member.incarnation, deviceId,
          key, person: nextPerson, state: "pending", requestedAt: this.now() } satisfies ProviderSharingReshareRecord); }
      const result = this.reshares(); if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) throw new ProviderSharingStoreError("INVALID");
      return result.filter(row => row.shareId === proof.shareId && row.memberId === proof.memberId && row.deviceId === deviceId);
    });
  }
  decideReshare(id: string, state: "approved" | "rejected"): ProviderSharingReshareRecord {
    return this.store.transaction(() => { const existing = this.reshares().find(row => row.id === id); if (!existing) throw new ProviderSharingStoreError("NOT_FOUND");
      const share = this.get(existing.shareId), member = share.members.find(row => row.id === existing.memberId);
      if (!member || !["active", "paused"].includes(member.status) || member.incarnation !== existing.incarnation) throw new ProviderSharingStoreError("DENIED");
      const next = { ...existing, state, decidedAt: this.now() }; this.put(`reshare:${identity(id)}`, next); return next; });
  }
  assertReshare(proof: ProviderSharingProof, deviceId: string, key: string): string {
    const { member } = this.authorize(proof);
    const approved = this.reshares().find(row => row.shareId === proof.shareId && row.memberId === proof.memberId && row.incarnation === member.incarnation
      && row.deviceId === deviceId && row.key === opaque(key) && row.state === "approved");
    if (!approved) throw new ProviderSharingStoreError("DENIED");
    return approved.id;
  }
  expire(): void {
    this.store.transaction(() => {
      const now = this.now();
      for (const request of this.requests()) if (request.status === "pending" && request.expiresAt <= now) this.setRequest(request, "expired");
      for (const row of this.store.listSettingsByKeyPrefix("service", SCOPE, "link:")) {
        const link = row.value as ProviderSharingLinkRecord;
        if (link.state === "unused" && link.expiresAt <= now) this.put(`link:${link.digest}`, { ...link, state: "expired" });
        if (!["unused", "pending"].includes(link.state) && link.expiresAt < now - 7 * 24 * 60 * 60_000) this.store.deleteSetting("service", SCOPE, row.key);
      }
      for (const request of this.requests()) if (request.status !== "pending" && request.expiresAt < now - 7 * 24 * 60 * 60_000) this.store.deleteSetting("service", SCOPE, `request:${request.id}`);
    });
  }
  private pruneReshares(shareId: string, memberId: string): void { for (const row of this.reshares()) if (row.shareId === shareId && row.memberId === memberId) this.store.deleteSetting("service", SCOPE, `reshare:${row.id}`); }
  private save(share: ProviderSharingShareRecord): ProviderSharingShareRecord { const next = { ...share, revision: share.revision + 1 }; this.put(`share:${share.id}`, next); return this.get(share.id); }
  private put(key: string, value: unknown): void { this.store.setSetting("service", SCOPE, key, value); }
  private setRequest(request: ProviderSharingRequestRecord, status: ProviderSharingRequestRecord["status"]): ProviderSharingRequestRecord {
    const next = { ...request, status }; this.put(`request:${request.id}`, next);
    const link = this.link(request.linkDigest); this.put(`link:${link.digest}`, { ...link, state: status === "approved" ? "consumed" : status }); return next;
  }
}
function identity(value: string): string { if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(value)) throw new ProviderSharingStoreError("INVALID"); return value; }
function opaque(value: string): string { if (!/^[A-Za-z0-9_-]{16,64}$/u.test(value)) throw new ProviderSharingStoreError("INVALID"); return value; }
function validatedDigest(value: string): string { if (!/^[a-f0-9]{64}$/u.test(value)) throw new ProviderSharingStoreError("INVALID"); return value; }
function text(value: string): string { if (!value || value !== value.trim() || value.length > 200 || /[\0-\x1f\x7f]/u.test(value)) throw new ProviderSharingStoreError("INVALID"); return value; }
function person(value: ProviderSharingPerson): ProviderSharingPerson {
  let avatarUrl: string | null = null;
  if (value.avatarUrl) { try { const url = new URL(value.avatarUrl); if (url.protocol === "https:" && !url.username && !url.password && url.href.length <= 2048) avatarUrl = url.href; } catch {} }
  return { name: text(value.name), avatarUrl };
}
function parseShare(value: unknown): ProviderSharingShareRecord {
  const row = value as ProviderSharingShareRecord;
  if (!row || row.format !== 1 || !Array.isArray(row.members) || !Number.isSafeInteger(row.generation) || row.generation < 1 || !Number.isSafeInteger(row.revision)) throw new ProviderSharingStoreError("INVALID");
  identity(row.id); identity(row.backendId); identity(row.providerId); text(row.providerName); person(row.owner);
  if (row.visibility !== undefined && (!row.visibility || typeof row.visibility.quota !== "boolean" || typeof row.visibility.usage !== "boolean"
    || Object.keys(row.visibility).some(key => !["quota", "usage"].includes(key)))) throw new ProviderSharingStoreError("INVALID");
  for (const member of row.members) { identity(member.id); identity(member.homeServerId); validatedDigest(member.credentialDigest); person(member.person);
    validateModelIds(member.modelIds);
    if (member.budget !== undefined) validateProviderSharingBudget(member.budget);
    if (member.tokenLimit !== undefined) validateTokenLimit(member.tokenLimit);
    if (member.ownerNote !== undefined) validateOwnerNote(member.ownerNote);
    if (!Number.isSafeInteger(member.generation) || member.generation < 1 || !Number.isSafeInteger(member.incarnation) || member.incarnation < 1
      || !["active", "paused", "removed", "left"].includes(member.status) || !Array.isArray(member.devices) || member.devices.length > 64) throw new ProviderSharingStoreError("INVALID"); }
  return row;
}
function validateTokenLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000_000_000) throw new ProviderSharingStoreError("INVALID");
}
export function sharingBudgetModelKey(id: string): string {
  return id.replace(/^(?:chatgpt|xai)\//u, "");
}
export function validateProviderSharingBudget(value: ProviderSharingBudget): void {
  const identifier = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 512 && id.trim() === id && !/[\0\r\n]/u.test(id);
  if (!value || value.basis !== "member-input-output-7d" || typeof value.enabled !== "boolean"
    || value.recommendedModel !== "" && !identifier(value.recommendedModel) || !Array.isArray(value.rules) || value.rules.length > 32
    || Object.keys(value).some(key => !["basis", "enabled", "recommendedModel", "rules"].includes(key))) throw new ProviderSharingStoreError("INVALID");
  const ids = new Set<string>(), models = new Set<string>();
  for (const rule of value.rules) {
    if (!rule || !identifier(rule.id) || ids.has(rule.id) || !identifier(rule.modelId) || !sharingBudgetModelKey(rule.modelId)
      || models.has(sharingBudgetModelKey(rule.modelId)) || !Number.isInteger(rule.maxPercent) || rule.maxPercent < 1 || rule.maxPercent > 100
      || Object.keys(rule).some(key => !["id", "modelId", "maxPercent"].includes(key))) throw new ProviderSharingStoreError("INVALID");
    ids.add(rule.id);
    models.add(sharingBudgetModelKey(rule.modelId));
  }
}
function validateOwnerNote(value: NonNullable<ProviderSharingMemberRecord["ownerNote"]>): void {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 1 || typeof value.text !== "string"
    || value.text.length > 80 || value.text !== value.text.trim() || /[\p{Cc}\u2028\u2029]/u.test(value.text)) throw new ProviderSharingStoreError("INVALID");
}
function validateModelIds(value: readonly string[] | undefined): void {
  if (value !== undefined && (!Array.isArray(value) || value.length > 4096 || new Set(value).size !== value.length
    || value.some(id => typeof id !== "string" || !id || id.length > 512 || /[\0\r\n]/u.test(id)))) throw new ProviderSharingStoreError("INVALID");
}
function parseRequest(value: unknown): ProviderSharingRequestRecord {
  const row = value as ProviderSharingRequestRecord;
  if (!row || row.format !== 1 || !["pending", "approved", "rejected", "withdrawn", "expired"].includes(row.status)
    || !Number.isSafeInteger(row.expiresAt) || !/^\d{4}$/u.test(row.pairingCode)) throw new ProviderSharingStoreError("INVALID");
  identity(row.id); identity(row.shareId); identity(row.homeServerId); identity(row.deviceId); validatedDigest(row.linkDigest); validatedDigest(row.requestDigest); validatedDigest(row.credentialDigest); person(row.person); return row;
}
function parseReshare(value: unknown): ProviderSharingReshareRecord {
  const row = value as ProviderSharingReshareRecord;
  if (!row || row.format !== 1 || !Number.isSafeInteger(row.incarnation) || row.incarnation < 1 || !Number.isSafeInteger(row.requestedAt)
    || row.requestedAt < 0 || row.decidedAt !== undefined && (!Number.isSafeInteger(row.decidedAt) || row.decidedAt < 0)
    || !["pending", "approved", "rejected"].includes(row.state)
    || Object.keys(row).some(key => !["format", "id", "shareId", "memberId", "incarnation", "deviceId", "key", "person", "state", "requestedAt", "decidedAt"].includes(key))) throw new ProviderSharingStoreError("INVALID");
  identity(row.id); identity(row.shareId); identity(row.memberId); identity(row.deviceId); opaque(row.key); person(row.person); return row;
}
