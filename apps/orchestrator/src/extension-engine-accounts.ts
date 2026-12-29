import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ProviderAccountUsageWindow } from "@joko/core";
import type { AcpAccountFailure } from "@joko/adapter-codex";
import type { HostedEngineAccountState } from "@joko/adapter-hosted";
import type { OperationalStore } from "@joko/store";
import type { CredentialManager } from "./credential-manager.js";
import type { ExtensionEngineAccountWorker as Declaration } from "./extension-surface-manifest.js";
import { ExtensionEngineAccountWorker, readEngineQuota, readEngineStatus, type EngineQuota, type EngineStatus } from "./extension-engine-account-worker.js";
import { accountStrategy, eligibleEngineAccount, engineAccountQuota, EngineAccountRouting, engineWindowApplies, labelHasModelScope, providerStrategy, savedEngineProvider, separateProviderId, type EnginePoolLayout } from "./extension-engine-account-routing.js";
import { toProtoTimestamp } from "./proto-mapper.js";
import { finishEngineAccountHandoff, type EngineAccountHandoff } from "./extension-engine-account-handoff.js";
import { EngineAccountIdentities } from "./extension-engine-account-identity.js";
import { belowQuotaReserve, PROVIDER_GROUP_QUOTA_MAX_AGE_MS } from "./provider-group-quota.js";
import { engineCapacityMinutes, toCapacityEstimate, type SubscriptionCapacity } from "./subscription-capacity.js";

const poolKey = "plugin-acp.accounts.v1";
const bindingKey = "plugin-acp.account-binding.v1";
const coolingKey = (id: string) => `plugin-acp.account-cooling.v1.${id}`;
const coolingScopes = z.array(z.strictObject({ model: z.string().max(512), until: z.number().int().positive() })).max(32);
const accountId = z.string().regex(/^(?:default|account-[a-f0-9]{32})$/u);
const storedAccount = z.strictObject({ id: accountId, paused: z.boolean(), limit: z.number().int().min(1).max(16).optional(),
  identity: z.string().max(254).optional(), providerId: separateProviderId.optional(), weight: z.number().int().min(1).max(100).optional() });
export type AccountConfig = z.infer<typeof storedAccount>;
const storedPool = z.strictObject({ format: z.literal(1), accounts: z.array(storedAccount).max(32),
  strategy: accountStrategy.default("expiring"), providers: z.array(savedEngineProvider).max(32).default([]) });
const ORIGINAL: AccountConfig = { id: "default", paused: false };
interface Observation { readonly status?: EngineStatus; readonly quota?: EngineQuota; readonly quotaReadFailed?: true; readonly expires: number }
interface QuotaRead { readonly quota?: EngineQuota; readonly failed?: true }
type AccountViewRead = { readonly kind: "cached" } | { readonly kind: "refreshUsage"; readonly accountId: string };
type AccountChange = "observe" | "usage";
const selectionProbeMs = 2_000;
export class EngineAccountUnavailable extends Error {
  constructor() { super("The requested engine account is unavailable or at capacity."); }
}
export interface EngineAccountLease {
  readonly id: string;
  readonly providerId: string;
  readonly directory?: string;
  assertCurrent(): void;
  startPrompt(modelId: string | undefined, signal: AbortSignal, reservePercent?: number): Promise<void>;
  assertDispatchable(modelId: string | undefined, reservePercent?: number): void;
  idle(): void;
  cool(failure: AcpAccountFailure, modelId?: string): void;
  clearRefusedStart(): boolean;
  release(): void;
}
interface AccountOptions {
  readonly capacity?: SubscriptionCapacity;
  readonly backendId: string;
  readonly harnessId: string;
  readonly authority: string;
  readonly declaration: Declaration;
  readonly directory: string;
  readonly store: OperationalStore;
  readonly credentials: Pick<CredentialManager, "redactText" | "createUploadTicket" | "consumeServiceInput">;
  readonly worker: ExtensionEngineAccountWorker;
  readonly assertCurrent: () => void;
  readonly onProvidersChanged: () => void;
  readonly engineName: string;
}
export interface EngineLoginFlight {
  readonly id: string;
  readonly connectionId: string;
  readonly providerId: string;
  readonly accountId: string;
  readonly controller: AbortController;
  worker?: symbol;
  cancelled: boolean;
  done?: Promise<void>;
}

export function taskEngineAccountBinding(store: OperationalStore, backendId: string, sessionId: string): string | undefined {
  const saved = store.findSetting<{ backendId: string; accountId: string }>("session", sessionId, bindingKey)?.value;
  if (!saved) return undefined;
  if (saved.backendId !== backendId || !accountId.safeParse(saved.accountId).success) throw new Error("The native task's account binding changed.");
  return saved.accountId;
}

export interface EngineProviderInfo {
  readonly reportsUsage: boolean;
  readonly observedAt?: number;
  readonly plan?: string;
  readonly windows?: readonly (ProviderAccountUsageWindow & { readonly scoped: boolean })[];
  readonly balances?: EngineQuota["balances"];
  readonly stale?: boolean;
}

export class ExtensionEngineAccountPool {
  readonly logins = new Map<string, EngineLoginFlight>();
  readonly identities: EngineAccountIdentities;
  private readonly lifetime = new AbortController();
  private readonly observations = new Map<string, Observation>();
  private readonly reads = new Map<string, { readonly result: Promise<Observation>; readonly controller: AbortController;
    readonly login: EngineLoginFlight | undefined; readonly refresh: boolean; replace(result: Promise<Observation>): void }>();
  private readonly quotaReads = new Map<string, { readonly result: Promise<QuotaRead>; readonly controller: AbortController;
    readonly login: EngineLoginFlight | undefined }>();
  private readonly active = new Map<string, Set<symbol>>();
  private readonly routing = new EngineAccountRouting();
  private readonly changeListeners = new Set<(change: AccountChange) => void>();

  constructor(readonly options: AccountOptions) { this.identities = new EngineAccountIdentities(options.store, options.backendId); }

  assertCurrent(): void { this.lifetime.signal.throwIfAborted(); this.options.assertCurrent(); }

  onChanged(listener: (change: AccountChange) => void): () => void {
    this.assertCurrent();
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private changed(change: AccountChange = "observe"): void {
    for (const listener of this.changeListeners) {
      try { listener(change); } catch { /* An observer cannot invalidate a native account operation. */ }
    }
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    this.changed();
    this.changeListeners.clear();
    for (const login of this.logins.values()) login.controller.abort();
    await this.options.worker.close();
    await Promise.allSettled([...this.logins.values()].map(login => login.done));
    this.observations.clear();
  }

  settings() {
    const stored = this.options.store.findSetting<unknown>("backend", this.options.backendId, poolKey);
    const { accounts, strategy, providers } = storedPool.parse(stored?.value ?? { format: 1, accounts: [ORIGINAL] });
    const ids = new Set(providers.map(item => item.id));
    if (ids.size !== providers.length || providers.some(item => !item.id.startsWith(`${this.options.backendId}-`))
      || accounts.some(item => item.providerId && !ids.has(item.providerId)) || new Set(accounts.map(item => item.id)).size !== accounts.length) {
      throw new Error("The engine account pool is invalid.");
    }
    return { accounts, strategy, providers, revision: stored?.revision ?? 0n };
  }

  save(accounts: readonly AccountConfig[], layout: EnginePoolLayout = this.settings()): void {
    this.assertCurrent();
    this.options.store.setSetting("backend", this.options.backendId, poolKey, storedPool.parse({ format: 1,
      strategy: layout.strategy, providers: layout.providers, accounts: accounts.map(({ id, paused, limit, identity, providerId, weight }) => ({ id, paused,
        ...(weight === undefined ? {} : { weight }), ...(providerId === undefined ? {} : { providerId }),
        ...(limit === undefined ? {} : { limit }), ...(identity === undefined ? {} : { identity }) })) }));
    queueMicrotask(this.options.onProvidersChanged);
    this.changed();
  }

  providers() {
    const base = { id: this.options.backendId, label: this.options.engineName };
    if (!this.options.declaration.methods?.length) return [base];
    const { providers, accounts } = this.settings();
    return [base, ...providers.filter(provider => accounts.some(account => account.providerId === provider.id))
      .map(provider => ({ id: provider.id, label: `${this.options.engineName} · ${provider.id.slice(-8)}` }))];
  }

  ownsMergedProvider(sessionId: string, providerId: string): boolean {
    return this.boundProviderPlacement(sessionId, providerId) !== undefined;
  }

  /** A removed provider may still identify one task's live account after a merge. */
  private boundProviderPlacement(sessionId: string, providerId: string): string | undefined {
    this.assertCurrent();
    const backendId = this.options.backendId;
    if (!this.options.declaration.methods?.length || !providerId.startsWith(backendId + "-") || !separateProviderId.safeParse(providerId).success) return undefined;
    const binding = this.options.store.findSetting<{ backendId: string; accountId: string; providerId?: string }>("session", sessionId, bindingKey)?.value;
    if (binding?.backendId !== backendId || binding.providerId !== providerId) return undefined;
    const { accounts } = this.settings();
    if (accounts.some(account => account.providerId === providerId)) return undefined;
    const account = accounts.find(row => row.id === binding.accountId);
    return account ? account.providerId ?? backendId : undefined;
  }

  private taskProviderStrategy(layout: EnginePoolLayout, sessionId: string | undefined, route: string) {
    const backendId = this.options.backendId;
    const retained = sessionId && route !== backendId && !layout.providers.some(provider => provider.id === route)
      ? this.boundProviderPlacement(sessionId, route) : undefined;
    return providerStrategy(layout, backendId, retained ?? route);
  }

  requireAccount(id: string): AccountConfig {
    const account = this.settings().accounts.find(item => item.id === id);
    if (!account) throw new Error("The engine account is unavailable.");
    return account;
  }

  busy(id: string): boolean {
    return !!this.active.get(id)?.size || [...this.logins.values()].some(login => login.accountId === id);
  }

  clearCooling(id: string): void {
    if (this.options.store.deleteSetting("backend", this.options.backendId, coolingKey(id))) this.changed();
  }

  private cooling(id: string, now: number) {
    const stored = this.options.store.findSetting<unknown>("backend", this.options.backendId, coolingKey(id));
    return stored ? coolingScopes.parse(stored.value).filter(row => row.until > now) : [];
  }

  private cool(id: string, failure: AcpAccountFailure, modelId?: string): void {
    const now = Date.now(), scopes = this.cooling(id, now);
    const model = failure.kind === "usage-limit" ? modelId ?? "" : "";
    const until = failure.kind === "usage-limit" ? failure.resetsAt && failure.resetsAt > now ? failure.resetsAt : now + 30 * 60_000 : now + 2 * 60_000;
    const previous = scopes.find(row => row.model === model);
    const next = [...scopes.filter(row => row !== previous), { model, until: Math.max(previous?.until ?? 0, until) }].slice(-32);
    this.options.store.setSetting("backend", this.options.backendId, coolingKey(id), coolingScopes.parse(next));
    if (failure.kind === "auth-required") this.invalidate(id);
    else this.changed();
  }

  async directory(id: string, create = false): Promise<string | undefined> {
    accountId.parse(id);
    if (id === "default") return undefined;
    const backendDirectory = this.options.directory;
    const root = dirname(backendDirectory);
    const directory = join(backendDirectory, id);
    for (const path of [dirname(root), root, backendDirectory, directory]) {
      if (create) {
        await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      }
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || resolve(await realpath(path)) !== resolve(path)) throw new Error("The engine account directory is unavailable.");
    }
    return directory;
  }

  async discardUnaddedDirectory(id: string): Promise<void> {
    if (id === "default" || this.settings().accounts.some(account => account.id === id)) return;
    const directory = await this.directory(id);
    if (directory) await rm(directory, { recursive: true, force: true });
  }

  invalidate(id: string): void {
    this.observations.delete(id);
    const active = this.reads.get(id);
    this.reads.delete(id);
    active?.controller.abort();
    const quota = this.quotaReads.get(id);
    this.quotaReads.delete(id);
    quota?.controller.abort();
    this.changed();
  }

  private readQuota(id: string, login: EngineLoginFlight | undefined, params: { harnessId: string; accountDir?: string },
    redact: (text: string) => string): Promise<QuotaRead> {
    if (!this.options.declaration.reportsUsage) return Promise.resolve({});
    const previous = this.quotaReads.get(id);
    if (previous !== undefined && previous.login === login) return previous.result;
    previous?.controller.abort();
    const controller = new AbortController();
    const lifetime = login ? AbortSignal.any([this.lifetime.signal, login.controller.signal]) : this.lifetime.signal;
    const signal = AbortSignal.any([lifetime, controller.signal]);
    const guard = () => { this.assertCurrent(); signal.throwIfAborted(); };
    const result = this.options.worker.request("usage", params, signal, guard)
      .then(value => ({ quota: readEngineQuota(value, redact) })).catch(() => ({ failed: true as const }))
      .finally(() => { if (this.quotaReads.get(id)?.result === result) this.quotaReads.delete(id); });
    this.quotaReads.set(id, { result, controller, login });
    return result;
  }

  async observe(id: string, refresh = false, secret?: string, caller?: AbortSignal): Promise<Observation> {
    this.assertCurrent();
    if (id !== "default" && !this.options.declaration.methods?.length) throw new EngineAccountUnavailable();
    caller?.throwIfAborted();
    const known = this.observations.get(id);
    const login = [...this.logins.values()].find(flight => flight.accountId === id);
    if (login && caller !== login.controller.signal) return known ?? { expires: 0 };
    if (!refresh && known && known.expires > Date.now()) return known;
    const active = this.reads.get(id);
    if (active && active.login === login && (!refresh || active.refresh)) return waitForObservation(active.result, caller);
    const controller = new AbortController();
    const lifetime = login ? AbortSignal.any([this.lifetime.signal, login.controller.signal]) : this.lifetime.signal;
    const signal = AbortSignal.any([lifetime, controller.signal]);
    const guard = () => { this.assertCurrent(); signal.throwIfAborted(); };
    let replace!: (replacement: Promise<Observation>) => void;
    const superseded = new Promise<{ readonly replacement: Promise<Observation> }>(resolve => {
      replace = replacement => resolve({ replacement });
    });
    const work: Promise<Observation> = Promise.resolve().then(async (): Promise<Observation> => {
      const directory = await this.directory(id);
      guard();
      const params = { harnessId: this.options.harnessId, ...(directory ? { accountDir: directory } : {}) };
      const redact = (value: string) => secret && value.includes(secret) ? "[REDACTED]" : this.options.credentials.redactText(value);
      const readStatus = () => this.options.declaration.methods && this.options.worker.request("accountStatus", params, signal, guard)
        .then(value => readEngineStatus(value, redact)).catch(() => undefined);
      const readQuota = () => this.readQuota(id, login, params, redact);
      let [status, usage] = await Promise.all([readStatus(), readQuota()]);
      guard();
      if (this.reads.get(id)?.result !== read) throw new EngineAccountUnavailable();
      if (known?.status?.verificationUrl && status?.signedIn && !status.verificationUrl && !usage.quota && !usage.failed) usage = await readQuota();
      if (this.options.declaration.reportsUsage && !usage.failed && status?.signedIn && (!known || !!known.quota !== !!usage.quota)
        && !!status.verificationUrl === !!usage.quota) status = await readStatus();
      guard();
      if (this.reads.get(id)?.result !== read) throw new EngineAccountUnavailable();
      const sameAccount = this.options.declaration.methods === undefined || (status?.signedIn && known?.status?.signedIn &&
        (status.fingerprint || known.status.fingerprint ? status.fingerprint === known.status.fingerprint
          : status.identity && status.identity.toLowerCase() === known.status.identity?.toLowerCase()));
      const quota = usage.failed && sameAccount ? known?.quota : usage.quota;
      const complete = (!this.options.declaration.methods || status) && (!this.options.declaration.reportsUsage || usage.quota);
      const observation = { status, quota, ...(usage.failed && { quotaReadFailed: true as const }), expires: Date.now() + (complete ? 60_000 : 5_000) };
      this.observations.set(id, observation);
      if (this.options.declaration.methods?.length) {
        const account = this.settings().accounts.find(row => row.id === id);
        if (account?.identity && !this.identities.read(id).confirmed) this.identities.expectRelogin(id, account.identity);
        if (account && status?.signedIn && status.identity) this.identities.confirm(id, status.identity, !!login);
      }
      if (!isDeepStrictEqual(known?.status, status) || !isDeepStrictEqual(known?.quota, quota)) this.changed();
      return observation;
    });
    const read: Promise<Observation> = Promise.race([work.then(observation => ({ observation })), superseded])
      .then(result => "replacement" in result ? result.replacement : result.observation)
      .finally(() => { if (this.reads.get(id)?.result === read) this.reads.delete(id); });
    this.reads.set(id, { result: read, controller, login, refresh, replace });
    if (active !== undefined && active.login === login) active.replace(read);
    active?.controller.abort();
    return waitForObservation(read, caller);
  }

  private async probeAccounts(ids: readonly string[], signal: AbortSignal, deadline = performance.now() + selectionProbeMs) {
    const pending = new Set<Promise<void>>();
    for (const id of ids) {
      const done = this.observe(id, false, undefined, signal).then(() => undefined, () => undefined).finally(() => pending.delete(done));
      pending.add(done);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); })]);
    } finally { clearTimeout(timer); }
    this.assertCurrent(); signal.throwIfAborted();
    return pending;
  }

  private state(account: AccountConfig, observation?: Observation) {
    const status = observation?.status;
    if (!status) return "unknown";
    if (!status.signedIn) return "signed-out";
    const expected = this.identities.read(account.id).relogin;
    if (expected && expected.toLowerCase() !== status.identity?.toLowerCase()) return "identity-mismatch";
    return status.verificationUrl ? "verification-required" : "signed-in";
  }

  private async refreshVisibleUsage(account: AccountConfig, signal: AbortSignal, assertSelection: () => void): Promise<void> {
    const id = account.id;
    const before = this.observations.get(id), identity = this.identities.read(id);
    const state = this.state(account, before);
    if (!this.options.declaration.reportsUsage || (state !== "signed-in" && (state !== "unknown" || identity.relogin !== undefined))) {
      throw new EngineAccountUnavailable();
    }
    const assertAccount = () => {
      assertSelection();
      if ([...this.logins.values()].some(login => login.accountId === id)
        || !isDeepStrictEqual(this.identities.read(id), identity)
        || !isDeepStrictEqual(this.observations.get(id)?.status, before?.status)) throw new EngineAccountUnavailable();
    };
    assertAccount();
    const directory = await this.directory(id);
    assertAccount();
    const usage = await waitForObservation(this.readQuota(id, undefined, { harnessId: this.options.harnessId,
      ...(directory ? { accountDir: directory } : {}) }, text => this.options.credentials.redactText(text)), signal);
    assertAccount();
    if (usage.failed) throw new EngineAccountUnavailable();
    const current = this.observations.get(id);
    if (isDeepStrictEqual(current?.quota, usage.quota)
      || (current?.quota && usage.quota && current.quota.updatedAt > usage.quota.updatedAt)) return;
    this.observations.set(id, { expires: 0, ...current, quota: usage.quota });
    this.changed("usage");
  }

  private selection(sessionId?: string, requestedProvider?: string) {
    this.assertCurrent();
    const { store, backendId, declaration } = this.options;
    const session = sessionId ? store.getSession(sessionId).descriptor : undefined;
    if (session && session.backendId !== backendId) throw new Error("The task belongs to another Backend.");
    const saved = this.settings();
    const original = declaration.methods?.length ? saved : { ...saved, accounts: [ORIGINAL], providers: [], strategy: "expiring" as const };
    const binding = sessionId ? store.findSetting<{ providerId?: string }>("session", sessionId, bindingKey) : undefined;
    const providerId = requestedProvider ?? binding?.value.providerId ?? backendId;
    if (session && (binding?.value.providerId ?? backendId) !== providerId) throw new Error("The task belongs to another account provider.");
    const strategy = this.taskProviderStrategy(original, sessionId, providerId);
    const boundAccountId = sessionId ? taskEngineAccountBinding(store, backendId, sessionId) ?? (session?.binding.nativeSessionId ? "default" : undefined) : undefined;
    if (!declaration.methods?.length && boundAccountId && boundAccountId !== "default") throw new EngineAccountUnavailable();
    const selected = original.accounts.filter(account => session ? account.id === boundAccountId : (account.providerId ?? backendId) === providerId);
    return { selected, session, providerId, original, strategy, binding, boundAccountId };
  }

  /** Inspection never dispatches a worker, binds a task or advances rotation. */
  peekProviderInfo(providerId: string, modelId?: string, sessionId?: string): EngineProviderInfo {
    const { selected, original } = this.selection(sessionId, providerId);
    const { backendId, authority, declaration } = this.options;
    const base = { reportsUsage: declaration.reportsUsage === true };
    const available = sessionId ? selected : this.members(selected, original.accounts, modelId, Date.now(), false)
      .filter(eligibleEngineAccount);
    if (available.length !== 1) return base;
    const account = selected.find(row => row.id === available[0]!.id);
    if (!account || [...this.logins.values()].some(login => login.accountId === account.id)) return base;
    const observation = this.observations.get(account.id);
    if (!observation) return base;
    const state = this.state(account, observation);
    if (state !== "signed-in" && !(state === "unknown" && account.id === "default" && !declaration.methods)) return base;
    const { status, quota } = observation;
    if (modelId && modelId !== "default" && status?.models && !status.models.includes(modelId)) return base;
    const identity = status?.fingerprint ?? status?.identity ?? this.identities.read(account.id).confirmed;
    const estimates = identity && quota?.windows ? this.options.capacity?.peekEngine({ backendId, providerId,
      accountId: account.id, authority, identity, plan: status?.plan, at: quota.updatedAt, windows: quota.windows }) : undefined;
    return { ...base, plan: status?.plan, observedAt: quota?.updatedAt, balances: quota?.balances, stale: observation.quotaReadFailed,
      windows: quota?.windows?.flatMap((row, index) => !engineWindowApplies(row, modelId) ? [] : [{
        windowMinutes: row.windowMinutes, resetAt: row.resetsAt, usedPercent: 100 - row.remainingPercent,
        scoped: !!row.models || labelHasModelScope(row.label), capacity: estimates?.[index]
      }]) };
  }

  async view(refresh: boolean, sessionId: string | undefined, signal: AbortSignal, requestedProvider?: string, refreshAccountId?: string,
    read?: AccountViewRead) {
    const { store, backendId, authority, declaration } = this.options;
    const { selected, session, providerId, original, strategy, binding, boundAccountId } = this.selection(sessionId, requestedProvider);
    if (refreshAccountId !== undefined && !selected.some(account => account.id === refreshAccountId)) throw new Error("The selected engine account changed.");
    const assertSelection = () => {
      this.assertCurrent(); signal.throwIfAborted();
      if (session) {
        const current = store.getSession(session.id).descriptor;
        if (current.backendId !== backendId || current.binding.generation !== session.binding.generation
          || current.binding.opaqueRef !== session.binding.opaqueRef || current.binding.nativeSessionId !== session.binding.nativeSessionId
          || store.findSetting("session", session.id, bindingKey)?.revision !== binding?.revision) {
          throw new Error("The task's engine account changed while reading it.");
        }
      }
      if (this.settings().revision !== original.revision) throw new Error("The engine accounts changed while reading them.");
    };
    if (read?.kind === "refreshUsage") {
      const account = selected.find(item => item.id === read.accountId);
      if (!account) throw new EngineAccountUnavailable();
      await this.refreshVisibleUsage(account, signal, assertSelection);
    }
    const observations = read === undefined ? await Promise.all(selected.map(account => this.observe(account.id,
      refreshAccountId === undefined ? refresh : account.id === refreshAccountId, undefined, signal).catch(() => undefined)))
      : selected.map(account => this.observations.get(account.id));
    assertSelection();
    const accounts = selected.map((account, index) => {
      const observation = observations[index];
      const { status, quota } = observation ?? {};
      const state = this.state(account, observation);
      const identity = status?.fingerprint ?? status?.identity ?? this.identities.read(account.id).confirmed;
      const estimates = state === "signed-in" && identity && quota?.windows && this.options.capacity?.engine({
        backendId, providerId, accountId: account.id, authority, identity, plan: status?.plan, at: quota.updatedAt,
        windows: quota.windows, running: !!this.active.get(account.id)?.size,
        assertCurrent: () => {
          this.assertCurrent();
          const current = this.observations.get(account.id);
          if (this.settings().revision !== original.revision || this.state(account, current) !== "signed-in"
            || (current?.status?.fingerprint ?? current?.status?.identity ?? this.identities.read(account.id).confirmed) !== identity || current?.status?.plan !== status?.plan)
            throw new EngineAccountUnavailable();
        }
      });
      const limited = this.cooling(account.id, Date.now()).some(row => !row.model) || quota?.windows?.some(window =>
        !window.models && window.remainingPercent === 0 && (window.resetsAt === undefined || window.resetsAt > Date.now()));
      return { id: account.id, original: account.id === "default", state: state === "signed-in" && limited ? "limited" : state,
        statusUnavailable: declaration.methods !== undefined && state === "unknown",
        identity: state === "identity-mismatch" ? this.identities.read(account.id).relogin : status?.identity ?? this.identities.read(account.id).confirmed ?? account.identity ?? "",
        signedInIdentity: state === "identity-mismatch" ? status?.identity : undefined,
        plan: status?.plan, verificationUrl: state === "verification-required" ? status?.verificationUrl : undefined,
        models: status?.models && { ids: [...status.models] }, paused: account.paused, concurrencyLimit: account.limit,
        weight: account.weight ?? 1, running: this.active.get(account.id)?.size ?? 0, quota: quota && { observedAt: toProtoTimestamp(quota.updatedAt),
          windows: quota.windows?.map((window, index) => ({ label: window.label, remainingPercent: window.remainingPercent,
            capacity: estimates ? toCapacityEstimate(estimates[index]) : undefined,
            resetsAt: window.resetsAt === undefined ? undefined : toProtoTimestamp(window.resetsAt),
            windowMinutes: estimates && estimates[index] ? engineCapacityMinutes(window) : window.windowMinutes,
            models: window.models && { ids: window.models } })), balances: quota.balances } };
    });
    return { backendId, providerId, strategy, providers: sessionId ? [] : this.providers(), authority, revision: original.revision, methods: declaration.methods?.map(method => ({
      id: method.id, label: method.label, secret: method.kind === "secret", secretLabel: method.secretLabel })), accounts,
      boundAccountId, canRefreshUsage: declaration.reportsUsage === true };
  }

  /** A stopped task may leave its member only after every account there
   * is blocked. A destination needs positive quota evidence of its own.
   * Cached fallback usage after a failed refresh cannot prove either. */
  async providerGroupModel(providerId: string, modelId: string, signal: AbortSignal) {
    this.assertCurrent(); signal.throwIfAborted();
    const { declaration, backendId } = this.options, pool = this.settings();
    const usesAccounts = !!declaration.methods?.length;
    const accounts = usesAccounts ? pool.accounts : [ORIGINAL];
    const candidates = accounts.filter(account => (account.providerId ?? backendId) === providerId);
    if (!candidates.length || !modelId) return undefined;
    const active = candidates.filter(account => !account.paused);
    await Promise.all(active.map(account => this.observe(account.id, true, undefined, signal)));
    this.assertCurrent(); signal.throwIfAborted();
    if (pool.revision !== this.settings().revision) throw new Error("The engine accounts changed during the group quota check.");
    const now = Date.now();
    let exhausted = true;
    const ready = this.members(active, accounts, modelId, now, false).flatMap((member, index) => {
      const account = active[index]!, facts = this.observations.get(account.id);
      if ([...this.logins.values()].some(login => login.accountId === account.id) || usesAccounts && !facts?.status) {
        exhausted = false; return [];
      }
      if (usesAccounts && this.state(account, facts) !== "signed-in"
        || facts?.status?.models && modelId !== "default" && !facts.status.models.includes(modelId)
        || this.cooling(account.id, now).some(row => !row.model || row.model === modelId)) return [];
      const quota = facts?.quota;
      if (facts?.quotaReadFailed || !quota || now - quota.updatedAt > PROVIDER_GROUP_QUOTA_MAX_AGE_MS || quota.updatedAt - now > 60_000) {
        exhausted = false; return [];
      }
      const scoped = engineAccountQuota(quota, modelId, now, member.running);
      if (scoped.limited) return [];
      exhausted = false;
      return eligibleEngineAccount(member) && scoped.headroom !== undefined ? [scoped] : [];
    }).sort((a, b) => (b.urgency ?? -1) - (a.urgency ?? -1));
    const preferred = ready[0];
    return { usesAccounts, exhausted, fiveHourTight: preferred?.fiveHourTight ?? false,
      ...(preferred && { headroom: preferred.headroom, minWindowLeft: Math.max(...ready.map(item => item.minWindowLeft!)), urgency: preferred.urgency }) };
  }

  async shareableQuotas(providerId: string, signal: AbortSignal, options?: { readonly cachedOnly: boolean }): Promise<readonly (EngineQuota | undefined)[]> {
    this.assertCurrent(); signal.throwIfAborted();
    const { declaration, backendId } = this.options;
    if (!declaration.reportsUsage || providerId !== backendId) return [];
    if (!declaration.methods?.length) {
      if (options?.cachedOnly) return [this.observations.get("default")?.quota];
      const { quota } = await this.observe("default", false, undefined, signal);
      this.assertCurrent(); signal.throwIfAborted(); return [quota];
    }
    const serving = () => this.settings().accounts.filter(account => !account.paused && (account.providerId ?? backendId) === providerId
      && ![...this.logins.values()].some(login => login.accountId === account.id));
    const accounts = serving();
    if (!options?.cachedOnly) await Promise.all(accounts.map(account => this.observe(account.id, false, undefined, signal).catch(() => undefined)));
    this.assertCurrent(); signal.throwIfAborted();
    const current = new Map(serving().map(account => [account.id, account]));
    return accounts.flatMap(({ id }) => {
      const account = current.get(id); if (!account) return [];
      const facts = this.observations.get(id), state = this.state(account, facts);
      return state === "signed-in" || state === "unknown" && id === "default" && !this.identities.read(id).relogin ? [facts?.quota] : [];
    });
  }

  private member(account: AccountConfig, accounts: readonly AccountConfig[], modelId: string | undefined, now: number, resuming: boolean) {
    const facts = this.observations.get(account.id), status = facts?.status;
    const fingerprint = status?.signedIn ? status.fingerprint : undefined;
    const group = accounts.filter(item => item.providerId === account.providerId);
    const aliases = fingerprint ? group.filter(item => {
      const observed = this.observations.get(item.id)?.status;
      return observed?.signedIn && observed.fingerprint === fingerprint;
    }) : [account];
    const running = aliases.reduce((total, item) => total + (this.active.get(item.id)?.size ?? 0), 0);
    const { limited, ...schedule } = engineAccountQuota(facts?.quota, modelId, now, running);
    const state = this.state(account, facts);
    return { id: account.id, fingerprint, paused: account.paused, weight: account.weight ?? 1, running, ...schedule,
      available: ![...this.logins.values()].some(login => login.accountId === account.id)
        && (state === "signed-in" || state === "unknown" && account.id === "default" && !this.identities.read(account.id).relogin)
        && (resuming || (!status?.models || !modelId || modelId === "default" || status.models.includes(modelId))
          && !limited && (group.length < 2 || !this.cooling(account.id, now).some(row => !row.model || row.model === modelId))),
      capacity: Math.min(...aliases.filter(item => !item.paused).map(item => item.limit ?? Infinity)) };
  }

  private members(candidates: readonly AccountConfig[], accounts: readonly AccountConfig[], modelId: string | undefined, now: number, resuming: boolean) {
    const seen = new Set<string>();
    return candidates.map(account => {
      const member = this.member(account, accounts, modelId, now, resuming);
      if (member.fingerprint && member.available && !member.paused) {
        if (seen.has(member.fingerprint)) member.available = false;
        else seen.add(member.fingerprint);
      }
      return member;
    });
  }

  private async handoffChoices(sessionId: string, route: string, model: string, signal: AbortSignal, remote: boolean) {
    this.assertCurrent();
    if (!this.options.declaration.methods?.length) return undefined;
    const { store, backendId } = this.options, pool = this.settings();
    const binding = store.findSetting<{ providerId?: string }>("session", sessionId, bindingKey);
    if ((binding?.value.providerId ?? backendId) !== route || remote && route !== backendId) return undefined;
    const from = taskEngineAccountBinding(store, backendId, sessionId) ?? "default";
    const current = pool.accounts.find(row => row.id === from);
    const placement = current ? current.providerId ?? backendId : route;
    const siblings = pool.accounts.filter(row => (row.providerId ?? backendId) === placement);
    const candidates = siblings.filter(row => row.id !== from && !row.paused);
    const deadline = performance.now() + selectionProbeMs;
    const disabled = !current || current.paused;
    let blocked = false;
    if (current && !current.paused) {
      if (candidates.length) await this.probeAccounts([from], signal, deadline);
      const facts = this.observations.get(from);
      const now = Date.now(), state = this.state(current, facts);
      blocked = engineAccountQuota(facts?.quota, model, now, 0).limited || this.cooling(from, now).some(row => !row.model || row.model === model)
        || ["signed-out", "identity-mismatch", "verification-required"].includes(state);
    }
    // A separated account provider is local to this computer. The original
    // remote route cannot switch a task into it, even when it has capacity.
    const canReplace = (disabled || blocked) && (!remote || placement === route) && candidates.length > 0;
    if (canReplace) await this.probeAccounts(candidates.map(account => account.id), signal, deadline);
    if (pool.revision !== this.settings().revision || store.findSetting("session", sessionId, bindingKey)?.revision !== binding?.revision) {
      throw new Error("The engine accounts changed during selection.");
    }
    this.assertCurrent(); signal.throwIfAborted();
    const now = Date.now();
    const members = canReplace ? this.members(candidates, pool.accounts, model, now, false) : [];
    return { pool, binding, from, placement, members, now, disabled, blocked, number: siblings.findIndex(account => account.id === from) + 1 };
  }

  async readHostedAccountState(sessionId: string, route: string, model: string, signal: AbortSignal): Promise<HostedEngineAccountState | null> {
    const choices = await this.handoffChoices(sessionId, route, model, signal, true);
    if (!choices) return null;
    const { number, disabled, blocked, members } = choices;
    return { number, disabled, blocked, available: members.some(eligibleEngineAccount) };
  }

  async planHandoff(sessionId: string, route: string, model: string, queueItemId: string, generation: number, signal: AbortSignal): Promise<EngineAccountHandoff | undefined> {
    const choices = await this.handoffChoices(sessionId, route, model, signal, false);
    if (!choices || !choices.disabled && !choices.blocked) return undefined;
    const { backendId, authority } = this.options;
    const { pool, binding, from, placement, members, now } = choices;
    const to = members.length ? this.routing.pick(placement, providerStrategy(pool, backendId, placement), members, now) : undefined;
    if (!to) {
      if (choices.disabled) throw new EngineAccountUnavailable();
      return undefined;
    }
    const move = { backendId, authority, from, to, queueItemId, generation, route, placement, bindingRevision: (binding?.revision ?? 0n).toString() };
    this.assertHandoff(sessionId, move);
    return move;
  }

  assertHandoff(sessionId: string, move: EngineAccountHandoff): void {
    this.assertCurrent();
    const { store, backendId, authority } = this.options;
    const binding = store.findSetting<{ providerId?: string }>("session", sessionId, bindingKey);
    const accounts = this.settings().accounts, from = accounts.find(row => row.id === move.from), to = accounts.find(row => row.id === move.to);
    if (move.backendId !== backendId || move.authority !== authority || (binding?.revision ?? 0n).toString() !== move.bindingRevision
      || (binding?.value.providerId ?? backendId) !== move.route || (taskEngineAccountBinding(store, backendId, sessionId) ?? "default") !== move.from
      || (from ? from.providerId ?? backendId : move.route) !== move.placement || !to || to.paused || (to.providerId ?? backendId) !== move.placement
      || [...this.logins.values()].some(login => login.accountId === to.id)) throw new Error("The engine account handoff lost its original authority.");
  }

  adoptHandoff(sessionId: string, move: EngineAccountHandoff): void {
    this.assertHandoff(sessionId, move);
    this.options.store.setSetting("session", sessionId, bindingKey, { backendId: move.backendId, accountId: move.to, providerId: move.route });
    finishEngineAccountHandoff(this.options.store, sessionId);
    this.changed();
  }

  private reserved(accountId: string, model: string | undefined, now: number, percent?: number): boolean {
    if (!percent) return false;
    const facts = this.observations.get(accountId), quota = facts?.quota;
    if (!quota || facts?.quotaReadFailed || now - quota.updatedAt > PROVIDER_GROUP_QUOTA_MAX_AGE_MS || quota.updatedAt - now > 60_000) return false;
    return belowQuotaReserve(engineAccountQuota(quota, model, now, 0), percent);
  }

  async acquire(sessionId: string, modelId: string | undefined, resuming: boolean, signal: AbortSignal, requestedProvider?: string,
    excluded?: ReadonlySet<string>, move?: EngineAccountHandoff, reservePercent?: number): Promise<EngineAccountLease | undefined> {
    const { backendId, store } = this.options;
    if (move) {
      this.assertHandoff(sessionId, move);
      if (resuming || requestedProvider !== move.route) throw new Error("Only the fresh replacement task can use this account.");
    }
    const binding = taskEngineAccountBinding(store, backendId, sessionId);
    if (!this.options.declaration.methods?.length) {
      if (binding && binding !== "default" || move || requestedProvider && requestedProvider !== backendId) throw new EngineAccountUnavailable();
      return undefined;
    }
    const pinned = move?.to ?? binding ?? (resuming ? "default" : undefined);
    const original = this.settings();
    const boundVia = store.findSetting<{ providerId?: string }>("session", sessionId, bindingKey)?.value.providerId;
    const providerId = boundVia ?? requestedProvider ?? backendId;
    if (boundVia && requestedProvider && boundVia !== requestedProvider) throw new Error("The bound engine provider changed.");
    const strategy = this.taskProviderStrategy(original, sessionId, providerId);
    const candidates = original.accounts.filter(account => !account.paused && (pinned ? account.id === pinned : !excluded?.has(account.id)
      && (account.providerId ?? backendId) === providerId));
    const pending = await this.probeAccounts(candidates.map(account => account.id), signal);
    const pick = () => {
      this.assertCurrent(); signal.throwIfAborted();
      if (this.settings().revision !== original.revision) throw new Error("The engine accounts changed during selection.");
      const now = Date.now(), members = this.members(candidates, original.accounts, modelId, now, resuming);
      if (!resuming && reservePercent) for (const member of members) {
        if (this.reserved(member.id, modelId, now, reservePercent)) member.available = false;
      }
      return pinned ? members.find(member => member.id === pinned && member.available && member.running < member.capacity)?.id
        : this.routing.pick(providerId, strategy, members, now);
    };
    let candidate = pick();
    while (!candidate && pending.size) { await Promise.race(pending); candidate = pick(); }
    const id = candidate;
    if (!id) throw new EngineAccountUnavailable();
    const token = Symbol(sessionId);
    let released = false;
    const occupy = () => {
      const active = this.active.get(id) ?? new Set<symbol>();
      this.active.set(id, active); active.add(token);
      this.changed();
    };
    const idle = () => {
      const active = this.active.get(id);
      if (!active?.delete(token)) return;
      if (active.size === 0) this.active.delete(id);
      this.changed();
    };
    const release = () => { released = true; idle(); };
    const assertCurrent = () => {
      this.assertCurrent();
      if (released || !this.settings().accounts.some(account => account.id === id && !account.paused)) throw new Error("The task's engine account changed.");
    };
    const assertDispatchable = (model: string | undefined, percent?: number) => {
      assertCurrent();
      if (this.reserved(id, model, Date.now(), percent)) throw new EngineAccountUnavailable();
      // The pinned native session owns the conversation. Observed quota controls
      // fresh assignments; the original engine decides a turn on its own account.
      const accounts = this.settings().accounts, member = this.member(accounts.find(account => account.id === id)!, accounts, model, Date.now(), true);
      if (member.paused || !member.available || member.running - Number(this.active.get(id)?.has(token) === true) >= member.capacity) {
        throw new Error("The task's engine account is unavailable or at capacity.");
      }
    };
    occupy();
    try {
      const directory = await this.directory(id);
      assertDispatchable(modelId, resuming ? undefined : reservePercent); signal.throwIfAborted();
      const tentative = !binding && !move ? store.setSetting("session", sessionId, bindingKey, { backendId, accountId: id, providerId }) : undefined;
      if (tentative) this.changed();
      return { directory, id, providerId, assertCurrent, assertDispatchable, idle, release,
        clearRefusedStart: () => {
          if (resuming || !tentative || store.findSetting("session", sessionId, bindingKey)?.revision !== tentative.revision) return false;
          const removed = store.deleteSetting("session", sessionId, bindingKey);
          if (removed) this.changed();
          return removed;
        },
        startPrompt: async (model, caller, percent) => {
          await this.probeAccounts([id], caller);
          caller.throwIfAborted(); assertDispatchable(model, percent);
          if (this.active.get(id)?.has(token)) throw new Error("The engine account already reserved this task.");
          occupy();
        },
        cool: (failure, model) => {
          try { assertCurrent(); } catch { return; }
          this.cool(id, failure, model);
        } };
    } catch (error) { release(); throw error; }
  }
}

export function addedEngineAccountId(backendId: string, connectionId: string, operationId: string): string {
  return `account-${createHash("sha256").update(JSON.stringify([backendId, connectionId, operationId])).digest("hex").slice(0, 32)}`;
}

async function waitForObservation<Result>(result: Promise<Result>, caller?: AbortSignal): Promise<Result> {
  if (caller === undefined) return result;
  let cancel!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(caller.reason);
    if (caller.aborted) cancel();
    else caller.addEventListener("abort", cancel, { once: true });
  });
  try { return await Promise.race([result, cancelled]); }
  finally { caller.removeEventListener("abort", cancel); }
}
