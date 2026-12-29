import { createHash, randomUUID } from "node:crypto";
import { HostedAgentRun, HostedAgentCleanupError, type HostedAgentCall, type HostedAgentRunOptions } from "./hosted-agent-run.js";
import { HostedAgentLimitError } from "./hosted-agent-limits.js";
import { HOSTED_AGENT_UNREAD_LIMIT, type HostedAgentFrame } from "./hosted-agent-exchange.js";
import type { HostedEngineAccountState, HostedNativeOpen, HostedNativeInferenceRequest } from "@joko/adapter-hosted";
import { decodeHostedAgentInference } from "./hosted-agent-wire.js";
import type { HostedNativeProviderGrantOwner, OperationalStore } from "@joko/store";
import type { HostedWorkflowProgressCommand, HostedWorkflowProgressResult } from "./hosted-agent-workflow-progress.js";

/** Captured by the authenticated service, never deserialized from a caller's
 * payload. A shared Provider grant is separate from Device or task access. */
export interface HostedAgentPrincipal {
  readonly id: string;
  readonly deviceId: string;
  readonly trust: "owner" | "guest";
  readonly assertCurrent: () => void;
  /** From the authenticated service-peer channel, independent of any client-supplied scope. */
  readonly pairedControllerNodeId?: string;
  /** In-process group member. The authenticated outer run meters the owner once. */
  readonly meteredByGroup?: true;
  /** Issued only by the loopback application grant registry. */
  readonly localApplication?: true;
  /** Issued by Desktop only after the expanded model scope was reviewed. */
  readonly localApplicationController?: string;
  readonly localApplicationRetired?: () => boolean;
  readonly localApplicationInput?: HostedAgentRunOptions["localApplicationInput"];
  readonly localApplicationMessage?: HostedAgentRunOptions["localApplicationMessage"];
  /** Server-owned Provider capability. Never decoded from an open payload. */
  readonly providerGrant?: HostedAgentProviderGrant;
}
export interface HostedAgentProviderGrant {
  readonly backendId: string; readonly providerId: string; readonly modelIds: readonly string[];
  /** Re-evaluate only on a new dispatch, never while draining a settled turn. */
  readonly assertBudget?: (modelId: string) => void;
  readonly cleanupKey?: string;
  readonly cleanupOwner?: HostedNativeProviderGrantOwner;
  readonly purgeRequested?: () => boolean;
  /** Captured at a trusted member relay; a member must execute directly. */
  readonly groupMember?: true;
  readonly applicationGroup?: true;
  /** Approved onward sharing of this Provider through its original share. */
  readonly reshare?: true;
  readonly recipient?: { readonly shareId: string; readonly memberId: string; readonly generation: number; readonly name: string; readonly avatarUrl: string | null };
  readonly assertCurrent: () => void;
}
export type HostedAgentOpen = HostedNativeOpen & Pick<HostedAgentRunOptions, "localApplicationTools"> & {
  readonly localApplicationRoute?: string;
};
export interface HostedAgentPollCursor { readonly runId: string; readonly after: number; readonly holdsNative?: boolean }
export interface HostedAgentPollRun { readonly runId: string; readonly cursor: number; readonly finished: boolean; readonly frames: readonly HostedAgentFrame[]; readonly idleReclaimed?: boolean }
type AuthorizedRun = Omit<HostedAgentRunOptions, "runId" | "nativeSessionId" | "start" | "source" | "trust" | "backendId" | "providerId" | "modelId" | "name" | "permissionMode" | "fastMode" | "effort" | "workspace" | "onCreated">;
export interface HostedAgentHostOptions {
  readonly readEngineAccount?: (principal: HostedAgentPrincipal, command: Extract<HostedAgentCall, { kind: "engine_account_state" }>, signal: AbortSignal) => Promise<HostedEngineAccountState | null>;
  readonly readWorkflowProgress?: (principal: HostedAgentPrincipal, command: HostedWorkflowProgressCommand, signal: AbortSignal) => Promise<HostedWorkflowProgressResult>;
  readonly manageDerivation?: (principal: HostedAgentPrincipal, command: Extract<HostedAgentCall, { kind: "derivation_lifecycle" }>) => Promise<void>;
  readonly authorizeInference?: (principal: HostedAgentPrincipal, request: HostedNativeInferenceRequest) => () => void;
  readonly infer?: (principal: HostedAgentPrincipal, request: HostedNativeInferenceRequest, signal: AbortSignal) => Promise<string>;
  readonly authorize: (principal: HostedAgentPrincipal, input: HostedAgentOpen) => AuthorizedRun | Promise<AuthorizedRun>;
  readonly store?: OperationalStore;
  readonly processEpoch?: string;
  readonly now?: () => number;
  readonly providerIdleMinutes?: () => number;
  readonly createRun?: (options: HostedAgentRunOptions) => Promise<HostedAgentRun>;
}
interface Entry {
  readonly runId: string;
  readonly principal: HostedAgentPrincipal;
  readonly digest: string;
  readonly opening: Promise<HostedAgentRun>;
  readonly prepared: Promise<HostedAgentRun>;
  run?: HostedAgentRun;
  detach?: () => void;
  touchedAt: number;
  closedAt?: number;
  nativeCloseConfirmed?: true;
  closing?: Promise<void>;
  assertAccess?: () => void;
  purgeRequested?: boolean;
  readonly nativeKey: string;
}
interface CloseReceipt {
  readonly deviceId: string;
  readonly trust: HostedAgentPrincipal["trust"];
  readonly expiresAt: number;
}
const retainedOpenLimit = 65_536;
const retainedOpensPerPrincipal = 8_192;
const RUN_EPOCH_SCOPE = "hosted-agent-run-epochs.v1";
interface StoredRunEpochMarker {
  readonly format: 1;
  readonly epoch: string;
  readonly deviceId: string;
  readonly trust: HostedAgentPrincipal["trust"];
  readonly openedAt: number;
}
export class HostedAgentHostError extends Error {
  constructor(readonly code: "INVALID_REQUEST" | "ACCESS_DENIED" | "CONFLICT" | "UNAVAILABLE" | "RESOURCE_EXHAUSTED") {
    super("The hosted Agent request could not be completed.");
  }
}

/** Provider-computer service owner. All tasks of one authenticated controller
 * share one pending poll. A disconnected controller has three minutes to
 * return; native cleanup owns quota release, including uncertain cleanup. */
export class HostedAgentHost {
  readonly #inferences = new Map<string, { readonly principal: HostedAgentPrincipal; readonly digest: string; readonly expiresAt: number;
    readonly owner: AbortController; readonly promise: Promise<string>; readonly assertAccess: () => void }>();
  readonly #entries = new Map<string, Entry>();
  readonly #expired = new Map<string, CloseReceipt & { readonly principalId: string; readonly nativeCloseConfirmed: boolean }>();
  readonly #retainedByPrincipal = new Map<string, number>();
  readonly #declined = new Map<string, Map<string, CloseReceipt>>();
  readonly #nativeOwners = new Map<string, Entry>();
  readonly #polling = new Set<string>();
  readonly #wake = new Set<() => void>();
  readonly #options: HostedAgentHostOptions;
  readonly #epoch: string;
  readonly #timer: ReturnType<typeof setInterval>;
  #disposed = false;

  constructor(options: HostedAgentHostOptions) {
    this.#options = options;
    this.#epoch = options.processEpoch?.trim() || randomUUID();
    this.#timer = setInterval(() => { void this.sweep().catch(() => {}); }, 5_000); this.#timer.unref();
  }
  async infer(principal: HostedAgentPrincipal, value: HostedNativeInferenceRequest, signal: AbortSignal): Promise<string> {
    this.#assertPrincipal(principal); signal.throwIfAborted();
    const now = this.#now();
    this.#retireInferenceReceipts(now);
    const request = decodeHostedAgentInference(value), key = JSON.stringify([principal.id, principal.deviceId, principal.trust, request.requestId]);
    const digest = createHash("sha256").update(JSON.stringify(request)).digest("hex"), existing = this.#inferences.get(key);
    if (existing) {
      this.#assertPrincipal(existing.principal);
      existing.assertAccess();
      if (existing.digest !== digest) throw new HostedAgentHostError("CONFLICT");
      return existing.promise.then(result => { this.#assertPrincipal(principal); existing.assertAccess(); signal.throwIfAborted(); return result; });
    }
    if (!this.#options.infer) throw new HostedAgentHostError("UNAVAILABLE");
    if (this.#inferences.size >= (principal.trust === "owner" ? 128 : 112) || [...this.#inferences.values()].filter(entry => entry.principal.id === principal.id).length >= 16) {
      throw new HostedAgentHostError("RESOURCE_EXHAUSTED");
    }
    const assertAccess = this.#options.authorizeInference?.(principal, request) ?? (() => this.#assertPrincipal(principal)); assertAccess();
    const owner = new AbortController(), active = AbortSignal.any([owner.signal, signal, AbortSignal.timeout(request.timeoutMs)]);
    const promise = Promise.resolve().then(async () => {
      this.#assertPrincipal(principal); assertAccess(); active.throwIfAborted();
      const text = await this.#options.infer!(principal, request, active);
      this.#assertPrincipal(principal); assertAccess(); active.throwIfAborted();
      if (typeof text !== "string" || text.length > 4_000_000) throw new HostedAgentHostError("UNAVAILABLE");
      return text;
    });
    this.#inferences.set(key, { principal, digest, owner, promise, assertAccess, expiresAt: now + 180_000 });
    void promise.catch(() => {}); return promise;
  }
  retainsRun(principal: HostedAgentPrincipal, runId: string): boolean {
    const key = this.#key(principal, runId);
    return this.#entries.has(key) || this.#expired.has(key);
  }
  open(principal: HostedAgentPrincipal, input: HostedAgentOpen): Promise<HostedAgentRun> {
    this.#assertPrincipal(principal); validateOpen(input);
    if (principal.providerGrant?.applicationGroup && !principal.providerGrant.groupMember
      || input.localApplicationRoute !== undefined || input.localApplicationTools && !principal.localApplication
      && !(principal.trust === "guest" && principal.providerGrant && input.permissionMode === "ask")) throw new HostedAgentHostError("ACCESS_DENIED");
    const key = this.#key(principal, input.runId), digest = createHash("sha256").update(JSON.stringify(input)).digest("hex"), existing = this.#entries.get(key);
    if (existing) {
      this.#assertEntry(principal, existing);
      if (existing.digest !== digest) throw new HostedAgentHostError("CONFLICT");
      existing.touchedAt = this.#now(); return existing.opening;
    }
    const closed = this.#expired.get(key);
    if (closed && closed.expiresAt > this.#now()) throw new HostedAgentHostError("UNAVAILABLE");
    if (closed) { this.#expired.delete(key); this.#releaseIdentity(closed.principalId); }
    const nativeKey = JSON.stringify([principal.id, principal.deviceId, input.sessionId, input.targetId, input.backendId, input.nativeSessionId]);
    if (this.#nativeOwners.has(nativeKey)) throw new HostedAgentHostError("CONFLICT");
    const retained = this.#retainedByPrincipal.get(principal.id) ?? 0;
    const limit = principal.trust === "owner" ? retainedOpenLimit : retainedOpenLimit - retainedOpensPerPrincipal;
    if (retained >= retainedOpensPerPrincipal || this.#entries.size + this.#expired.size >= limit) throw new HostedAgentHostError("RESOURCE_EXHAUSTED");
    // Reserve the operation identity before authorization can await credentials
    // or SDK startup. An uncertain open never creates a second process.
    const snapshot = structuredClone(input);
    let preparedResolve!: (run: HostedAgentRun) => void, preparedReject!: (error: unknown) => void;
    const prepared = new Promise<HostedAgentRun>((resolve, reject) => { preparedResolve = resolve; preparedReject = reject; }); void prepared.catch(() => {});
    const captureRun = (run: HostedAgentRun) => {
      if (entry.run && entry.run !== run) throw new HostedAgentHostError("CONFLICT");
      entry.run = run; entry.detach ??= run.exchange.onOutput(() => this.#notify()); preparedResolve(run); this.#notify();
    };
    const entry: Entry = { principal, runId: input.runId, digest, nativeKey, prepared, touchedAt: this.#now(), opening: Promise.resolve().then(async () => {
      const allowed = await this.#options.authorize(principal, snapshot);
      const assertCurrent = () => { this.#assertEntry(principal, entry); allowed.assertCurrent(); };
      // All awaited catalog/credential work has finished. A withdrawn reshare
      // cannot slip between this synchronous admission and native creation.
      assertCurrent();
      entry.assertAccess = allowed.assertCurrent;
      const run = await (this.#options.createRun ?? HostedAgentRun.create)({ ...allowed, ...snapshot,
        source: { authorityId: principal.id, deviceId: principal.deviceId, sessionId: snapshot.sessionId, targetId: snapshot.targetId, generation: snapshot.generation },
        trust: principal.trust, assertCurrent, onCreated: captureRun,
        ...(principal.localApplication ? { localApplication: true } : {}),
        ...(principal.localApplicationInput ? { localApplicationInput: principal.localApplicationInput } : {}),
        ...(principal.localApplicationMessage ? { localApplicationMessage: principal.localApplicationMessage } : {}),
        ...(principal.providerGrant?.cleanupOwner ? { providerCleanup: principal.providerGrant.cleanupOwner } : {}) });
      captureRun(run);
      try { assertCurrent(); }
      catch (error) { await this.#closeRun(entry, run); run.disposeExchange(); throw error; }
      this.#notify(); return run;
    }).catch(error => {
      preparedReject(error);
      if (error instanceof HostedAgentCleanupError) entry.run = error.run;
      else {
        // A caller can close a positively declined open before trying the next
        // member. It never held a native slot, and may reauthorize the same ID.
        if (!entry.assertAccess || (!entry.run && error instanceof HostedAgentLimitError)) {
          this.#entries.delete(key); this.#releaseIdentity(principal.id);
          this.#deleteRunEpochMarker(principal.id, entry.runId);
          this.#rememberDecline(principal, entry.runId);
        }
        else entry.closedAt ??= this.#now();
        if (this.#nativeOwners.get(nativeKey) === entry) this.#nativeOwners.delete(nativeKey);
      }
      this.#notify(); throw error;
    }) };
    this.#declined.get(principal.id)?.delete(input.runId);
    this.#recordRunEpochMarker(principal, input.runId);
    this.#entries.set(key, entry); this.#retainedByPrincipal.set(principal.id, retained + 1);
    this.#nativeOwners.set(nativeKey, entry); void entry.opening.catch(() => {}); return entry.opening;
  }
  /** Return the authenticated run handle before SDK initialization finishes.
   * Startup native tools can then use the ordinary Source poll/reply path. */
  async begin(principal: HostedAgentPrincipal, input: HostedAgentOpen): Promise<HostedAgentRun> {
    void this.open(principal, input).catch(() => {});
    return this.#entry(principal, input.runId).prepared;
  }
  async call(principal: HostedAgentPrincipal, runId: string, callId: string, command: HostedAgentCall, signal?: AbortSignal): Promise<unknown> {
    this.#assertPrincipal(principal);
    if (command.kind === "engine_account_state") {
      if (principal.trust !== "owner" || principal.localApplication || principal.providerGrant) throw new HostedAgentHostError("ACCESS_DENIED");
      if (!this.#options.readEngineAccount) throw new HostedAgentHostError("UNAVAILABLE");
      const active = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
      const result = await this.#options.readEngineAccount({ ...principal, assertCurrent: () => this.#assertPrincipal(principal) }, command, active);
      this.#assertPrincipal(principal); active.throwIfAborted(); return result;
    }
    if (command.kind === "workflow_progress") {
      if (!this.#options.readWorkflowProgress) throw new HostedAgentHostError("UNAVAILABLE");
      const active = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
      const result = await this.#options.readWorkflowProgress({ ...principal, assertCurrent: () => this.#assertPrincipal(principal) }, command, active);
      this.#assertPrincipal(principal); active.throwIfAborted(); return result;
    }
    if (command.kind === "derivation_lifecycle") {
      if (!this.#options.manageDerivation) throw new HostedAgentHostError("UNAVAILABLE");
      await this.#options.manageDerivation(principal, command); this.#assertPrincipal(principal); return null;
    }
    if (command.kind === "close_status") {
      if (principal.trust !== "owner" || !principal.pairedControllerNodeId || principal.providerGrant) throw new HostedAgentHostError("ACCESS_DENIED");
      return this.#confirmedClosed(principal, runId, true);
    }
    if (command.kind === "idle_release_status" && this.#confirmedClosed(principal, runId)) return "released";
    const entry = this.#entry(principal, runId), run = await entry.opening; this.#assertEntry(principal, entry);
    entry.touchedAt = this.#now(); return run.call(callId, command);
  }
  async reply(principal: HostedAgentPrincipal, runId: string, id: string, result: Parameters<HostedAgentRun["exchange"]["reply"]>[1]): Promise<void> {
    const entry = this.#entry(principal, runId), run = entry.run ?? await entry.opening; this.#assertEntry(principal, entry);
    entry.touchedAt = this.#now(); run.exchange.reply(id, result);
  }
  async readArtifact(principal: HostedAgentPrincipal, runId: string, id: string, offset: number, maximum: number): Promise<{ readonly data: string }> {
    const entry = this.#entry(principal, runId), run = entry.run ?? await entry.opening; this.#assertEntry(principal, entry);
    entry.touchedAt = this.#now(); return run.readArtifact(id, offset, maximum);
  }
  async close(principal: HostedAgentPrincipal, runId: string): Promise<void> {
    this.#assertPrincipal(principal); if (this.#confirmedClosed(principal, runId)) return;
    const decline = this.#declined.get(principal.id)?.get(runId);
    if (decline && decline.expiresAt > this.#now()) {
      if (decline.deviceId !== principal.deviceId || decline.trust !== principal.trust) throw new HostedAgentHostError("ACCESS_DENIED");
      return;
    }
    const entry = this.#entry(principal, runId); await this.#closeEntry(entry);
  }
  activeProviderTurns(backendId: string, providerId: string): number {
    return [...this.#entries.values()].reduce((sum, entry) => sum + (entry.run?.activeProviderTurns(backendId, providerId) ?? 0), 0);
  }
  hasNativeDerivation(sourceKey: string, operationId: string): boolean {
    return [...this.#entries.values()].some(entry => entry.run?.id === sourceKey && entry.run.hasNativeDerivation(operationId));
  }
  /** Internal route owner, usable after that route's captured authority ends. */
  async closePrincipal(principal: HostedAgentPrincipal): Promise<void> {
    for (const entry of this.#inferences.values()) if (entry.principal.id === principal.id && entry.principal.deviceId === principal.deviceId) entry.owner.abort();
    const results = await Promise.allSettled([...this.#entries.values()].filter(entry => entry.principal === principal).map(entry => this.#closeEntry(entry)));
    if (results.some(result => result.status === "rejected")) throw new HostedAgentHostError("UNAVAILABLE");
  }
  /** Terminal cleanup only. A revoked grant can close its exact old run but
   * cannot recover a live principal, read output, or dispatch another call. */
  async closeProviderGrant(credentialDigest: string, runId: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/u.test(credentialDigest) || !validId(runId)) throw new HostedAgentHostError("INVALID_REQUEST");
    const results = await Promise.allSettled([...this.#entries.values()].filter(entry => entry.principal.trust === "guest"
      && entry.principal.providerGrant?.cleanupKey === credentialDigest && entry.runId === runId).map(entry => this.#closeEntry(entry)));
    if (results.some(result => result.status === "rejected")) throw new HostedAgentHostError("UNAVAILABLE");
  }
  /** Private owner-Device relay termination. Never exposed as a live guest
   * authority or as an ordinary native service method. */
  async closeRelayedGuest(principal: HostedAgentPrincipal, runId: string, purge: boolean): Promise<void> {
    if (principal.trust !== "guest" || !validId(runId)) throw new HostedAgentHostError("INVALID_REQUEST");
    const results = await Promise.allSettled([...this.#entries.values()].filter(entry => entry.principal.id === principal.id
      && entry.principal.deviceId === principal.deviceId && entry.principal.trust === "guest" && entry.runId === runId).map(entry => {
      if (purge) entry.purgeRequested = true; return this.#closeEntry(entry);
    }));
    if (results.some(result => result.status === "rejected")) throw new HostedAgentHostError("UNAVAILABLE");
  }
  async poll(principal: HostedAgentPrincipal, cursors: readonly HostedAgentPollCursor[], signal: AbortSignal, waitMs = 30_000): Promise<readonly HostedAgentPollRun[]> {
    this.#assertPrincipal(principal); signal.throwIfAborted();
    if (this.#polling.has(principal.id)) throw new HostedAgentHostError("CONFLICT");
    if (!Array.isArray(cursors) || cursors.length > 1000 || cursors.some(value => value.holdsNative !== undefined && typeof value.holdsNative !== "boolean")
      || new Set(cursors.map(value => value.runId)).size !== cursors.length
      || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 30_000) throw new HostedAgentHostError("INVALID_REQUEST");
    const entries = cursors.map(cursor => ({ cursor, entry: this.#entry(principal, cursor.runId) }));
    this.#polling.add(principal.id);
    let wake!: () => void;
    const changed = new Promise<void>(resolve => { wake = resolve; this.#wake.add(wake); });
    const abort = () => wake(); signal.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const collect = async (): Promise<HostedAgentPollRun[]> => {
      let remaining = HOSTED_AGENT_UNREAD_LIMIT;
      const result: HostedAgentPollRun[] = [];
      for (const { cursor, entry } of entries) {
        this.#assertEntry(principal, entry); entry.touchedAt = this.#now();
        const run = entry.run ?? await entry.opening; this.#assertEntry(principal, entry);
        if (entry.closedAt === undefined && !run.idleReclaiming) run.holdSourceExecution?.(cursor.holdsNative === true);
        if (remaining < 1) break;
        const batch = await run.exchange.poll(cursor.after, signal, 0, remaining);
        remaining -= Buffer.byteLength(JSON.stringify(batch.frames));
        result.push({ runId: cursor.runId, ...batch, ...(batch.finished && run.idleReclaimed ? { idleReclaimed: true } : {}) });
      }
      return result;
    };
    try {
      let result = await collect();
      if (waitMs > 0 && !result.some(value => value.frames.length > 0 || value.finished)) {
        timer = setTimeout(wake, waitMs); timer.unref();
        await changed; this.#assertPrincipal(principal); signal.throwIfAborted(); result = await collect();
      }
      this.#assertPrincipal(principal); signal.throwIfAborted(); return result;
    } finally { clearTimeout(timer); this.#wake.delete(wake); signal.removeEventListener("abort", abort); this.#polling.delete(principal.id); }
  }
  async sweep(): Promise<void> {
    const now = this.#now();
    this.#retireInferenceReceipts(now);
    for (const [key, receipt] of this.#expired) if (receipt.expiresAt <= now) {
      this.#expired.delete(key); this.#releaseIdentity(receipt.principalId);
    }
    for (const [principalId, receipts] of this.#declined) {
      for (const [runId, receipt] of receipts) if (receipt.expiresAt <= now) receipts.delete(runId);
      if (!receipts.size) this.#declined.delete(principalId);
    }
    let idleMinutes: number | undefined;
    // An unreadable setting does not authorize closing an idle native runtime.
    try { idleMinutes = this.#options.providerIdleMinutes?.(); } catch { /* Retry on the next ordinary sweep. */ }
    await Promise.all([...this.#entries].map(async ([key, entry]) => {
      let revoked = this.#disposed;
      try { entry.principal.assertCurrent(); entry.principal.providerGrant?.assertCurrent(); entry.assertAccess?.(); if (entry.closedAt === undefined) entry.run?.checkAuthority(); } catch { revoked = true; }
      if (revoked || entry.closedAt === undefined && (entry.run && !entry.run.ready && !entry.run.initializing && !entry.run.idleReclaiming || now - entry.touchedAt >= 180_000)) await this.#closeEntry(entry).catch(() => {});
      else if (entry.closedAt === undefined && entry.run && !entry.closing && (idleMinutes !== undefined || entry.run.idleReclaiming)) {
        try { if (await entry.run.reclaimIdle(idleMinutes ?? 0)) await this.#closeEntry(entry); }
        catch { /* Unconfirmed native cleanup retains the owner and its slot. */ }
      }
      if (this.#entries.get(key) === entry && entry.closedAt !== undefined && now - entry.closedAt >= (entry.run?.idleReclaimed ? 180_000 : 60_000)) {
        entry.detach?.(); entry.run?.disposeExchange(); this.#entries.delete(key);
        this.#expired.set(key, { principalId: entry.principal.id, deviceId: entry.principal.deviceId, trust: entry.principal.trust, expiresAt: now + 180_000,
          nativeCloseConfirmed: entry.nativeCloseConfirmed === true });
      }
    }));
  }
  async dispose(): Promise<void> {
    for (const entry of this.#inferences.values()) entry.owner.abort();
    if (!this.#disposed) { this.#disposed = true; clearInterval(this.#timer); this.#notify(); }
    const results = await Promise.allSettled([...this.#entries.values()].map(entry => this.#closeEntry(entry)));
    for (const result of results) if (result.status === "rejected") throw new HostedAgentHostError("UNAVAILABLE");
    for (const entry of this.#entries.values()) { entry.detach?.(); entry.run?.disposeExchange(); }
    this.#entries.clear(); this.#expired.clear(); this.#nativeOwners.clear();
    this.#inferences.clear(); this.#retainedByPrincipal.clear(); this.#declined.clear();
  }
  #closeEntry(entry: Entry): Promise<void> {
    return entry.closing ??= (async () => {
      const run = entry.run ?? await entry.opening.catch(() => entry.run);
      if (run) await this.#closeRun(entry, run);
      entry.closedAt ??= this.#now();
      if (this.#nativeOwners.get(entry.nativeKey) === entry) this.#nativeOwners.delete(entry.nativeKey); this.#notify();
    })().finally(() => { entry.closing = undefined; });
  }
  async #closeRun(entry: Entry, run: HostedAgentRun): Promise<void> {
    // A revoked local application can be taken over before the native
    // binding exists. Only this process owner can confirm startup cleanup
    // and purge the exact lease in that state.
    const purge = () => entry.purgeRequested || entry.principal.providerGrant?.purgeRequested?.()
      || (entry.principal.localApplication && entry.principal.localApplicationRetired?.());
    if (purge()) await run.purge();
    else { await run.close(); if (purge()) await run.purge(); }
    entry.nativeCloseConfirmed = true;
    this.#deleteRunEpochMarker(entry.principal.id, entry.runId);
  }
  #entry(principal: HostedAgentPrincipal, runId: string): Entry {
    this.#assertPrincipal(principal); const entry = this.#entries.get(this.#key(principal, runId));
    if (!entry) throw new HostedAgentHostError("UNAVAILABLE"); this.#assertEntry(principal, entry); return entry;
  }
  #assertEntry(principal: HostedAgentPrincipal, entry: Entry): void {
    this.#assertPrincipal(principal);
    if (principal.id !== entry.principal.id || principal.deviceId !== entry.principal.deviceId || principal.trust !== entry.principal.trust) throw new HostedAgentHostError("ACCESS_DENIED");
    try { entry.principal.assertCurrent(); } catch { throw new HostedAgentHostError("ACCESS_DENIED"); }
  }
  #assertPrincipal(principal: HostedAgentPrincipal): void {
    if (this.#disposed) throw new HostedAgentHostError("UNAVAILABLE");
    if (!principal || !validId(principal.id) || !validId(principal.deviceId) || !["owner", "guest"].includes(principal.trust)) throw new HostedAgentHostError("ACCESS_DENIED");
    try { principal.assertCurrent(); principal.providerGrant?.assertCurrent(); } catch { throw new HostedAgentHostError("ACCESS_DENIED"); }
  }
  #key(principal: HostedAgentPrincipal, runId: string): string {
    if (!validId(runId)) throw new HostedAgentHostError("INVALID_REQUEST"); return JSON.stringify([principal.id, runId]);
  }
  #confirmedClosed(principal: HostedAgentPrincipal, runId: string, requireNativeReceipt = false): boolean {
    const key = this.#key(principal, runId), expired = this.#expired.get(key);
    const entry = requireNativeReceipt ? this.#entries.get(key) : undefined;
    const receipt = expired && expired.expiresAt > this.#now() && (!requireNativeReceipt || expired.nativeCloseConfirmed) ? expired : undefined;
    const owner = entry?.nativeCloseConfirmed ? entry.principal : receipt;
    if (owner) {
      if (owner.deviceId !== principal.deviceId || owner.trust !== principal.trust) throw new HostedAgentHostError("ACCESS_DENIED");
      return true;
    }
    if (this.#entries.has(key)) return false;
    return this.#recoverClosedAfterRestart(principal, runId, key);
  }
  #runEpochMarkerKey(principalId: string, runId: string): string {
    return createHash("sha256").update(JSON.stringify([principalId, runId])).digest("hex");
  }
  #recordRunEpochMarker(principal: HostedAgentPrincipal, runId: string): void {
    if (!this.#options.store || principal.trust !== "owner") return;
    try {
      this.#options.store.setSetting("service", RUN_EPOCH_SCOPE, this.#runEpochMarkerKey(principal.id, runId), {
        format: 1,
        epoch: this.#epoch,
        deviceId: principal.deviceId,
        trust: principal.trust,
        openedAt: this.#now()
      } satisfies StoredRunEpochMarker);
    } catch { /* Fail closed if durable marker storage is unavailable. */ }
  }
  #deleteRunEpochMarker(principalId: string, runId: string): void {
    if (!this.#options.store) return;
    try {
      this.#options.store.deleteSetting("service", RUN_EPOCH_SCOPE, this.#runEpochMarkerKey(principalId, runId));
    } catch { /* Ignore cleanup failure on closed store. */ }
  }
  #recoverClosedAfterRestart(principal: HostedAgentPrincipal, runId: string, key: string): boolean {
    if (!this.#options.store || principal.trust !== "owner") return false;
    let stored: StoredRunEpochMarker | undefined;
    try {
      const raw = this.#options.store.findSetting<StoredRunEpochMarker>("service", RUN_EPOCH_SCOPE, this.#runEpochMarkerKey(principal.id, runId))?.value;
      if (raw && raw.format === 1 && typeof raw.epoch === "string" && typeof raw.deviceId === "string"
        && (raw.trust === "owner" || raw.trust === "guest")) {
        stored = raw;
      }
    } catch {
      return false;
    }
    if (!stored) return false;
    if (stored.deviceId !== principal.deviceId || stored.trust !== principal.trust) {
      throw new HostedAgentHostError("ACCESS_DENIED");
    }
    // Only a run opened in a previous provider host process incarnation can be confirmed dead by restart.
    if (stored.epoch === this.#epoch) return false;
    this.#deleteRunEpochMarker(principal.id, runId);
    const retained = this.#retainedByPrincipal.get(principal.id) ?? 0;
    const limit = retainedOpenLimit;
    if (retained < retainedOpensPerPrincipal && this.#entries.size + this.#expired.size < limit) {
      this.#expired.set(key, {
        principalId: principal.id,
        deviceId: principal.deviceId,
        trust: principal.trust,
        expiresAt: this.#now() + 180_000,
        nativeCloseConfirmed: true
      });
      this.#retainedByPrincipal.set(principal.id, retained + 1);
    }
    return true;
  }
  #retireInferenceReceipts(now: number): void {
    for (const [key, entry] of this.#inferences) {
      if (entry.expiresAt > now) continue;
      entry.owner.abort();
      this.#inferences.delete(key);
    }
  }
  #releaseIdentity(principalId: string): void {
    const remaining = this.#retainedByPrincipal.get(principalId)! - 1;
    if (remaining === 0) this.#retainedByPrincipal.delete(principalId);
    else this.#retainedByPrincipal.set(principalId, remaining);
  }
  #rememberDecline(principal: HostedAgentPrincipal, runId: string): void {
    let receipts = this.#declined.get(principal.id);
    if (!receipts) {
      if (this.#declined.size >= 128) this.#declined.delete(this.#declined.keys().next().value!);
      receipts = new Map();
      this.#declined.set(principal.id, receipts);
    }
    if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!);
    receipts.set(runId, { deviceId: principal.deviceId, trust: principal.trust, expiresAt: this.#now() + 180_000 });
  }
  #now(): number { return (this.#options.now ?? Date.now)(); }
  #notify(): void { for (const wake of [...this.#wake]) wake(); }
}
function validId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value); }
function validateOpen(value: HostedAgentOpen): void {
  if (!value || ![value.runId, value.nativeSessionId, value.sessionId, value.targetId, value.backendId, value.providerId, value.modelId].every(validId)
    || !["create", "resume"].includes(value.start)
    || !Number.isSafeInteger(value.generation) || value.generation < 0 || (typeof value.fastMode !== "boolean" && value.fastMode !== "ultrafast")
    || !["ask", "acceptEdits", "auto", "bypassPermissions"].includes(value.permissionMode)
    || value.name !== undefined && (typeof value.name !== "string" || value.name.length > 16_384 || value.name.includes("\0"))
    || value.effort !== undefined && !validId(value.effort) || Buffer.byteLength(JSON.stringify(value)) > 8 * 1024 * 1024) throw new HostedAgentHostError("INVALID_REQUEST");
}
