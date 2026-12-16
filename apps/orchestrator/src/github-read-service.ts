import { createHash, randomUUID } from "node:crypto";
import {
  CodeHostProviderRetryableError,
  CodeHostProviderUnavailableError,
  CodeHostPullRequestNotFoundError,
  boundedCodeHostChecks,
  boundedCodeHostHeadBranch,
  boundedCodeHostPullRequestTitle,
  isSupportedPublicReference,
  parseCodeHostPullRequestReference,
  type CodeHostProvider,
  type CodeHostProviderResult,
  type CodeHostPullRequestReference,
  type CodeHostScriptDetailKind,
  type CodeHostScriptFact,
  type CodeHostScriptFields,
  type CodeHostSessionAuthorization,
  type CodeHostSessionAuthorizationPort
} from "@joko/code-host";
import { redactSecrets, type SessionDescriptor } from "@joko/core";
import { operationBodyHash, scheduleGithubJournalPrefix, type OperationalStore } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import type { ScheduleScriptCapabilityContext } from "./schedule-script-runner.js";
import type { SessionHost } from "./session-host.js";

export const SESSION_GITHUB_JOURNAL_PREFIX = "session.github-journal.v1.";

export type GithubReadMethod = "get_pr_status" | "get_pr_changes" | "get_pr_details";

export interface GithubReadServiceOptions {
  readonly store: Pick<OperationalStore, "findSession" | "scheduleMatchesSession" | "findSetting" | "transaction">;
  readonly vault?: Pick<CredentialVault, "seal" | "open">;
  readonly host?: Pick<SessionHost, "canFollowPullRequestInTask"> | (() => Pick<SessionHost, "canFollowPullRequestInTask"> | undefined);
  readonly authorization: CodeHostSessionAuthorizationPort;
  readonly providers: readonly CodeHostProvider[];
  readonly publicProviders: readonly CodeHostProvider[];
  readonly now?: () => number;
}

export interface SessionGithubReadContext {
  readonly session: SessionDescriptor;
  readonly signal?: AbortSignal;
  readonly assertCurrent?: () => void;
}

/**
 * Shares one in-flight async operation across multiple concurrent callers.
 * Individual callers can abort their own wait immediately without cancelling
 * the shared work until the final waiter aborts.
 */
export class SharedRead {
  readonly #controller = new AbortController();
  #waiters = 0;

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  wait<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    this.#waiters += 1;
    let done = false;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const cleanup = () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        this.#waiters -= 1;
      };
      const onAbort = () => {
        cleanup();
        if (this.#waiters === 0 && !this.#controller.signal.aborted) {
          this.#controller.abort(signal?.reason);
        }
        rejectPromise(signal?.reason ?? new Error("Aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolvePromise(value);
        },
        (error) => {
          cleanup();
          rejectPromise(error);
        }
      );
    });
  }
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const DETAIL_KINDS = ["checks", "threads", "comments", "reviews", "rules"] as const;
const MAX_PAGE_BYTES = 180 * 1024;
const MAX_JOURNAL_EVENTS = 1_000;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const MAX_STORED_JOURNALS_PER_OWNER = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const invalidArgs = (): never => {
  throw Object.assign(new Error("Invalid GitHub pull request or read options."), { code: "INVALID_ARGS" });
};

const isInvalidTokenString = (value: string) =>
  value.length > 2_048 || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value);

function normalizeMethod(method: string): GithubReadMethod {
  const normalized = method.startsWith("github.") ? method.slice("github.".length) : method;
  if (normalized === "get_pr_status" || normalized === "get_pr_changes" || normalized === "get_pr_details") {
    return normalized;
  }
  return invalidArgs();
}

function parseReadParameters(params: Readonly<Record<string, unknown>>, method: GithubReadMethod) {
  const { pr, device, kind, after, freshness, limit = 50, item, view } = params;
  if (
    Object.keys(params).some(key => !["pr", "device", "kind", "after", "freshness", "limit", "item", "view"].includes(key))
    || !isRecord(pr)
    || (device !== undefined && device !== "local")
    || typeof limit !== "number"
    || !Number.isInteger(limit)
    || limit < 1
    || limit > 100
    || (freshness !== undefined && freshness !== "refresh" && freshness !== "cached_or_refresh")
    || (view !== undefined && (view !== "panel" || (kind !== "checks" && kind !== "reviews")))
    || (after !== undefined && (typeof after !== "string" || isInvalidTokenString(after)))
    || (item !== undefined && (typeof item !== "string" || isInvalidTokenString(item)))
    || (method === "get_pr_details" && kind === undefined)
    || (kind !== undefined && !DETAIL_KINDS.some(candidate => candidate === kind))
  ) {
    return invalidArgs();
  }
  if ((pr["provider"] !== undefined && pr["provider"] !== "github") || (pr["host"] !== undefined && pr["host"] !== "github.com")) {
    return invalidArgs();
  }
  const keys = Object.keys(pr).filter(key => key !== "provider" && key !== "host");
  const url = typeof pr["url"] === "string" && keys.length === 1
    ? pr["url"]
    : typeof pr["repo"] === "string"
      && /^[a-z0-9-]+\/[a-z0-9_.-]+$/iu.test(pr["repo"])
      && Number.isSafeInteger(pr["number"])
      && keys.length === 2
      ? `https://github.com/${pr["repo"]}/pull/${pr["number"]}`
      : "";
  const reference = parseCodeHostPullRequestReference(url);
  if (
    !reference
    || !isSupportedPublicReference(reference)
    || !/^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/pull\/[1-9]\d*(?:\/(?:files|commits|checks))?\/?(?:[?#].*)?$/iu.test(url)
  ) {
    return invalidArgs();
  }
  return {
    reference,
    kind: kind as CodeHostScriptDetailKind | undefined,
    after,
    item,
    panel: view === "panel",
    limit: view === "panel" && method === "get_pr_details" ? 300 : limit,
    refresh: freshness === "refresh"
  };
}

function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeCursor(input: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(input, "base64url").toString("utf8"));
    return isRecord(value) && encodeCursor(value) === input ? value : {};
  } catch {
    return {};
  }
}

interface EventRecord {
  sequence: number;
  event_id: string;
  kind: string;
  item_id: string;
  observed_at: number;
  fact: CodeHostScriptFact;
}

interface Journal {
  readonly generation: string;
  signatures: Map<string, string>;
  sequence: number;
  events: EventRecord[];
}

interface Observation {
  result: CodeHostProviderResult;
  at: number;
  refreshAt: number;
  provider: CodeHostProvider;
}

interface CacheEntry {
  observation?: Observation;
  retryAt?: number;
  journal?: Journal;
  account?: number;
}

type StoredJournal = Omit<Journal, "signatures"> & {
  format: 1;
  observedAt: number;
  signatures: [string, string][];
};

interface JournalStorageDescriptor {
  readonly scopeKind: "service" | "session";
  readonly ownerId: string;
  readonly prefix: string;
}

interface ScopedReadRequest {
  readonly scope: string;
  readonly method: GithubReadMethod;
  readonly args: ReturnType<typeof parseReadParameters>;
  readonly authorization: CodeHostSessionAuthorization | undefined;
  readonly journalStorage: JournalStorageDescriptor;
  readonly signal: AbortSignal;
  readonly guard: () => void;
}

function slicePage<T>(items: readonly T[], limit: number, maximum = MAX_PAGE_BYTES): T[] {
  const output: T[] = [];
  let size = 0;
  for (const item of items) {
    size += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (output.length >= limit || size > maximum) break;
    output.push(item);
  }
  return output;
}

function cleanFact(row: CodeHostScriptFact): CodeHostScriptFact {
  const clean: Record<string, string | number | boolean | readonly CodeHostScriptFields[]> = {};
  for (const [key, value] of Object.entries(row)) {
    clean[key] = typeof value === "string"
      ? redactSecrets(value)
      : typeof value === "object"
        ? value.map(child =>
            Object.fromEntries(
              Object.entries(child).map(([field, item]) => [field, typeof item === "string" ? redactSecrets(item) : item])
            )
          )
        : value;
  }
  return { ...clean, id: redactSecrets(row.id) };
}

/**
 * Shared read-only GitHub PR status, paginated detail, and bounded change-journal
 * service used by both schedule scripts and task helper tools. Reads never create
 * PR associations or start polling watches.
 */
export class GithubReadService {
  readonly #cache = new Map<string, CacheEntry>();
  readonly #reads = new Map<string, Promise<void>>();
  readonly #sharedObservations = new Map<string, { readonly shared: SharedRead; readonly task: Promise<Observation | undefined> }>();
  readonly #now: () => number;

  constructor(private readonly options: GithubReadServiceOptions) {
    this.#now = options.now ?? Date.now;
  }

  async readForSchedule(
    method: string,
    params: Readonly<Record<string, unknown>>,
    context: ScheduleScriptCapabilityContext
  ): Promise<Readonly<Record<string, unknown>>> {
    const normalized = normalizeMethod(method);
    const args = parseReadParameters(params, normalized);
    const { reference } = args;
    const { schedule, signal } = context;
    const owner = schedule.sessionMode === "bound" ? schedule.sessionId : undefined;
    const host = this.#resolveHost();
    const authorize = () => {
      if (!owner) return undefined;
      const task = this.options.store.findSession(owner);
      if (
        !task
        || (host !== undefined && !host.canFollowPullRequestInTask(task))
        || !this.options.store.scheduleMatchesSession(schedule, task.descriptor)
      ) {
        return undefined;
      }
      return this.options.authorization.authorize(owner, reference);
    };
    const authorization = authorize();
    const scope = hash([
      schedule.id,
      schedule.createdAt,
      schedule.targetId,
      schedule.backendId,
      owner,
      reference.key,
      authorization?.associationRevision ?? authorization?.ownerRevision ?? null,
      operationBodyHash(schedule.executionSnapshot)
    ]);
    const guard = () => {
      signal.throwIfAborted();
      context.assertCurrent();
      if (authorization && authorize()?.ownerRevision !== authorization.ownerRevision) {
        throw new Error("The pull request association changed.");
      }
    };
    return this.#executeScoped({
      scope,
      method: normalized,
      args,
      authorization,
      journalStorage: { scopeKind: "service", ownerId: schedule.id, prefix: scheduleGithubJournalPrefix },
      signal,
      guard
    });
  }

  async readForSession(
    method: string,
    params: Readonly<Record<string, unknown>>,
    context: SessionGithubReadContext
  ): Promise<Readonly<Record<string, unknown>>> {
    const normalized = normalizeMethod(method);
    const args = parseReadParameters(params, normalized);
    const { reference } = args;
    const { session } = context;
    const signal = context.signal ?? new AbortController().signal;
    const host = this.#resolveHost();
    const authorize = () => {
      const task = this.options.store.findSession(session.id);
      if (!task || task.descriptor.deletedAt !== undefined) return undefined;
      if (host !== undefined && !host.canFollowPullRequestInTask(task)) return undefined;
      return this.options.authorization.authorize(session.id, reference);
    };
    const authorization = authorize();
    const scope = hash([
      "session-helper",
      session.id,
      session.createdAt,
      session.targetId,
      session.backendId,
      reference.key,
      authorization?.associationRevision ?? authorization?.ownerRevision ?? null
    ]);
    const guard = () => {
      signal.throwIfAborted();
      context.assertCurrent?.();
      if (authorization && authorize()?.ownerRevision !== authorization.ownerRevision) {
        throw new Error("The pull request association changed.");
      }
    };
    return this.#executeScoped({
      scope,
      method: normalized,
      args,
      authorization,
      journalStorage: { scopeKind: "session", ownerId: session.id, prefix: SESSION_GITHUB_JOURNAL_PREFIX },
      signal,
      guard
    });
  }

  #resolveHost(): Pick<SessionHost, "canFollowPullRequestInTask"> | undefined {
    const host = this.options.host;
    return typeof host === "function" ? host() : host;
  }

  async #executeScoped(request: ScopedReadRequest): Promise<Readonly<Record<string, unknown>>> {
    const { scope, method, args, authorization, journalStorage, signal, guard } = request;
    const read = async (): Promise<Readonly<Record<string, unknown>>> => {
      guard();
      const cache = this.#cache.get(scope) ?? {};
      this.#cache.delete(scope);
      this.#cache.set(scope, cache);
      while (this.#cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.#cache.keys().next().value;
        if (oldest === undefined) break;
        this.#cache.delete(oldest);
      }
      let observation = await this.#observeShared(
        scope,
        cache,
        args.reference,
        authorization?.sessionOwnerId,
        signal,
        guard,
        args.refresh
      );
      guard();
      if (!observation) {
        return { ok: false, errorCode: "GITHUB_UNAVAILABLE", source_device: "local" };
      }
      const source = observation.result.scriptObservation;
      source?.assertCurrent();
      if (source?.loadDetails && method !== "get_pr_status") {
        const details = { ...source.details };
        const requested = method === "get_pr_changes" ? DETAIL_KINDS.slice(0, 4) : [args.kind!];
        for (const kind of requested) {
          guard();
          const loaded = await source.loadDetails(kind, signal, args.panel && method === "get_pr_details", guard);
          guard();
          source.assertCurrent();
          if (loaded) details[kind] = loaded;
          else delete details[kind];
        }
        observation = {
          ...observation,
          result: { ...observation.result, scriptObservation: { ...source, details } }
        };
      }
      if (method === "get_pr_changes" && authorization && this.options.vault && source?.journalScope) {
        const key = journalStorage.prefix + scope;
        const aad = JSON.stringify([key, source.journalScope()]);
        const saved = this.#restoreJournal(journalStorage.scopeKind, journalStorage.ownerId, key, aad, this.options.vault);
        if (saved && saved.observedAt > observation.at) {
          delete cache.observation;
          return { ok: false, errorCode: "GITHUB_OBSERVATION_INCOMPLETE", source_device: "local" };
        }
        const reading: CacheEntry = saved
          ? {
              journal: {
                generation: saved.generation,
                sequence: saved.sequence,
                signatures: new Map(saved.signatures),
                events: saved.events
              }
            }
          : {};
        const reply = present(method, scope, args, observation, reading, this.#now());
        guard();
        source.assertCurrent();
        const current = reading.journal;
        if (current && (!saved || saved.generation !== current.generation || saved.sequence !== current.sequence)) {
          const value: StoredJournal = {
            format: 1,
            generation: current.generation,
            sequence: current.sequence,
            signatures: [...current.signatures],
            events: current.events,
            observedAt: observation.at
          };
          const sealed = this.options.vault.seal(JSON.stringify(value), aad);
          this.options.store.transaction(store => {
            store.setSetting(journalStorage.scopeKind, journalStorage.ownerId, key, sealed);
            const previous = store
              .listSettings(journalStorage.scopeKind, journalStorage.ownerId)
              .filter(entry => entry.key !== key && entry.key.startsWith(journalStorage.prefix))
              .sort((left, right) => right.updatedAt - left.updatedAt);
            for (const entry of previous.slice(MAX_STORED_JOURNALS_PER_OWNER - 1)) {
              store.deleteSetting(journalStorage.scopeKind, journalStorage.ownerId, entry.key);
            }
          });
        }
        return reply;
      }
      return present(method, scope, args, observation, cache, this.#now());
    };

    if (method !== "get_pr_changes") {
      try {
        return await read();
      } catch {
        guard();
        throw Object.assign(new Error("The GitHub observation is no longer available."), { code: "GITHUB_UNAVAILABLE" });
      }
    }

    const operation = (this.#reads.get(scope) ?? Promise.resolve()).then(read);
    const tail = operation.then(() => undefined, () => undefined);
    this.#reads.set(scope, tail);
    try {
      return await operation;
    } catch {
      guard();
      throw Object.assign(new Error("The GitHub observation is no longer available."), { code: "GITHUB_UNAVAILABLE" });
    } finally {
      if (this.#reads.get(scope) === tail) this.#reads.delete(scope);
    }
  }

  #restoreJournal(
    scopeKind: "service" | "session",
    ownerId: string,
    key: string,
    aad: string,
    vault: Pick<CredentialVault, "open">
  ): StoredJournal | undefined {
    const saved = this.options.store.findSetting<EncryptedCredential>(scopeKind, ownerId, key);
    if (!saved) return undefined;
    try {
      const value = JSON.parse(vault.open(saved.value, aad)) as StoredJournal;
      if (
        value.format === 1
        && Number.isSafeInteger(value.observedAt)
        && Number.isSafeInteger(value.sequence)
        && typeof value.generation === "string"
        && Array.isArray(value.signatures)
        && Array.isArray(value.events)
      ) {
        return value;
      }
    } catch {
      // An account change or damaged ciphertext requires a fresh baseline.
    }
    return undefined;
  }

  async #observeShared(
    scope: string,
    cache: CacheEntry,
    reference: CodeHostPullRequestReference,
    owner: string | undefined,
    signal: AbortSignal,
    guard: () => void,
    refresh: boolean
  ): Promise<Observation | undefined> {
    const now = this.#now();
    const cached = cache.observation;
    if (cached) {
      try {
        cached.result.scriptObservation?.assertCurrent();
        if (now < cached.refreshAt || (!refresh && now - cached.at < 60_000)) return cached;
      } catch {
        delete cache.journal;
        delete cache.observation;
      }
    }
    if (cache.retryAt && now < cache.retryAt) return undefined;

    const flightKey = hash([scope, owner ?? "public", reference.key, refresh]);
    let pending = this.#sharedObservations.get(flightKey);
    if (!pending || pending.shared.signal.aborted) {
      const shared = new SharedRead();
      const task = this.#observeUncached(cache, reference, owner, shared.signal, now).finally(() => {
        if (this.#sharedObservations.get(flightKey)?.task === task) {
          this.#sharedObservations.delete(flightKey);
        }
      });
      pending = { shared, task };
      this.#sharedObservations.set(flightKey, pending);
    }
    const result = await pending.shared.wait(pending.task, signal);
    guard();
    return result;
  }

  async #observeUncached(
    cache: CacheEntry,
    reference: CodeHostPullRequestReference,
    owner: string | undefined,
    signal: AbortSignal,
    now: number
  ): Promise<Observation | undefined> {
    const cached = cache.observation;
    const providers = owner ? this.options.providers : this.options.publicProviders;
    for (const provider of providers) {
      if (!provider.supports(reference)) continue;
      signal.throwIfAborted();
      try {
        const result = await provider.getPullRequest(reference, {
          signal,
          sessionOwnerId: owner ?? "public-script",
          purpose: "follow",
          scriptObservation: true
        });
        signal.throwIfAborted();
        result.scriptObservation?.assertCurrent();
        const at = this.#now();
        const generation = result.scriptObservation?.generation ?? 0;
        if (cached?.provider !== provider || cache.account !== generation) delete cache.journal;
        cache.account = generation;
        return (cache.observation = {
          result,
          at,
          provider,
          refreshAt: at + (provider.minimumTimeToLiveMs ?? 0)
        });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CodeHostProviderUnavailableError || error instanceof CodeHostPullRequestNotFoundError) {
          continue;
        }
        cache.retryAt = now + Math.max(
          provider.minimumTimeToLiveMs ?? 0,
          error instanceof CodeHostProviderRetryableError ? error.retryAfterMs ?? 60_000 : 60_000
        );
        return undefined;
      }
    }
    cache.retryAt = now + 60_000;
    return undefined;
  }
}

function present(
  method: GithubReadMethod,
  scope: string,
  args: ReturnType<typeof parseReadParameters>,
  observation: Observation,
  cache: CacheEntry,
  now: number
): Readonly<Record<string, unknown>> {
  const { reference, kind, after, item, limit } = args;
  const { result, at } = observation;
  const activity = result.activity;
  const details = result.scriptObservation?.details;
  const checks = boundedCodeHostChecks(result.checks);
  const title = boundedCodeHostPullRequestTitle(result.title);
  const head = boundedCodeHostHeadBranch(result.headBranch);
  const errors = [
    ...(checks ? [] : ["CHECKS_UNAVAILABLE"]),
    ...(result.unresolvedReviewThreadCount === undefined ? ["THREAD_COUNT_UNAVAILABLE"] : [])
  ];
  const snapshot = {
    pr: {
      repo: `${reference.repositoryOwner}/${reference.repositoryName}`,
      number: reference.number,
      url: reference.webUrl,
      title: title && redactSecrets(title)
    },
    head_branch: head && redactSecrets(head),
    state: result.state,
    draft: result.draft,
    conflicts: result.hasConflicts ?? null,
    head_sha: activity?.headSha ?? null,
    base_branch: redactSecrets(result.scriptObservation?.baseBranch ?? "") || null,
    checks: checks ?? null,
    review: {
      unresolved_threads: result.unresolvedReviewThreadCount ?? null,
      decision: activity?.reviewDecision ?? null
    },
    observed_at: at,
    revision: hash([activity?.headSha, result.state, checks, result.unresolvedReviewThreadCount, activity?.reviewDecision]),
    source_device: "local",
    freshness: now - at < 60_000 ? "fresh" : "stale",
    partial: errors.length > 0,
    errors
  };
  if (method === "get_pr_status") {
    return { ok: true, ...snapshot };
  }
  if (method === "get_pr_details" && kind) {
    const source = details?.[kind];
    if (!source) {
      return { ok: false, errorCode: "DETAILS_UNAVAILABLE", kind, snapshot };
    }
    const facts = source.items
      .map(cleanFact)
      .filter(fact => !item || fact.id === item || String(fact.databaseId ?? "") === item || fact.context === item);
    const revision = hash([scope, cache.account, activity?.headSha, kind, item, args.panel, source.partial, facts]);
    const start = after ? decodeCursor(after) : undefined;
    const offset = start ? start["offset"] : 0;
    if (
      (start && start["revision"] !== revision)
      || typeof offset !== "number"
      || !Number.isSafeInteger(offset)
      || offset < 0
      || offset > facts.length
    ) {
      return { ok: false, errorCode: "RESYNC_REQUIRED", snapshot };
    }
    const items = slicePage(facts.slice(offset), limit);
    const end = offset + items.length;
    return {
      ok: true,
      snapshot,
      kind,
      items,
      partial: source.partial,
      observed_at: at,
      has_more: end < facts.length,
      source_device: "local",
      head_sha: activity?.headSha ?? null,
      errors: source.partial ? ["GITHUB_DETAILS_INCOMPLETE"] : [],
      next_cursor: encodeCursor({ revision, offset: end })
    };
  }
  const facts = new Map<string, { kind: string; fact: CodeHostScriptFact }>();
  const add = (factKind: string, fact: CodeHostScriptFact) =>
    facts.set(JSON.stringify([factKind, fact.id]), { kind: factKind, fact });
  if (!activity?.headSha) {
    return { ok: false, errorCode: "GITHUB_OBSERVATION_INCOMPLETE", snapshot };
  }
  add("head", { id: "head", head_sha: activity.headSha });
  add("lifecycle", { id: "lifecycle", state: result.state, draft: result.draft });
  for (const detailKind of ["checks", "threads", "comments", "reviews"] as const) {
    const source = details?.[detailKind];
    if (!source || source.partial) {
      return { ok: false, errorCode: "GITHUB_OBSERVATION_INCOMPLETE", snapshot };
    }
    for (const fact of source.items) {
      add(detailKind, cleanFact(fact));
    }
  }
  const previous = cache.journal;
  const journal: Journal = previous ?? {
    generation: randomUUID(),
    sequence: 0,
    signatures: new Map(),
    events: []
  };
  const emit = (factKind: string, fact: CodeHostScriptFact) => {
    const sequence = ++journal.sequence;
    journal.events.push({
      kind: factKind,
      item_id: fact.id,
      fact,
      sequence,
      observed_at: at,
      event_id: hash([scope, journal.generation, sequence])
    });
  };
  const signatures = new Map<string, string>();
  for (const [key, { kind: factKind, fact }] of facts) {
    const signature = hash(fact);
    signatures.set(key, signature);
    if (previous && journal.signatures.get(key) !== signature) {
      emit(factKind, fact);
    }
  }
  for (const key of journal.signatures.keys()) {
    if (!facts.has(key)) {
      const [factKind, id] = JSON.parse(key) as [string, string];
      emit(factKind, { id, deleted: true });
    }
  }
  journal.signatures = signatures;
  // A stale or evicted cursor always requires a new baseline, never a partial replay.
  journal.events = slicePage(journal.events.reverse(), MAX_JOURNAL_EVENTS, MAX_JOURNAL_BYTES).reverse();
  cache.journal = journal;
  const next = (sequence: number) => encodeCursor({ scope, generation: journal.generation, sequence });
  const start = after ? decodeCursor(after) : undefined;
  const sequence = start ? start["sequence"] : journal.sequence;
  if (
    (start && (start["scope"] !== scope || start["generation"] !== journal.generation))
    || typeof sequence !== "number"
    || !Number.isSafeInteger(sequence)
    || sequence > journal.sequence
    || sequence < (journal.events[0]?.sequence ?? journal.sequence + 1) - 1
  ) {
    return { ok: false, errorCode: "RESYNC_REQUIRED", snapshot, next_cursor: next(journal.sequence) };
  }
  const events = slicePage(journal.events.filter(event => event.sequence > sequence), limit);
  const through = events.at(-1)?.sequence ?? sequence;
  return {
    ok: true,
    snapshot,
    baseline: !after,
    events,
    next_cursor: next(through),
    has_more: through < journal.sequence,
    coverage: "observed_changes"
  };
}
