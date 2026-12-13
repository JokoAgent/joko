import { createHash, randomUUID } from "node:crypto";
import {
  CodeHostProviderRetryableError, CodeHostProviderUnavailableError, CodeHostPullRequestNotFoundError,
  boundedCodeHostChecks, boundedCodeHostHeadBranch, boundedCodeHostPullRequestTitle,
  isSupportedPublicReference, parseCodeHostPullRequestReference,
  type CodeHostProvider, type CodeHostProviderResult, type CodeHostPullRequestReference,
  type CodeHostScriptDetailKind, type CodeHostScriptFact, type CodeHostScriptFields, type CodeHostSessionAuthorizationPort
} from "@joko/code-host";
import { redactSecrets } from "@joko/core";
import { operationBodyHash, scheduleGithubJournalPrefix, type OperationalStore } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import type { ScheduleScriptCapabilityContext } from "./schedule-script-runner.js";
import type { SessionHost } from "./session-host.js";

export const githubMethods = [
  { method: "github.get_pr_status", description: "Read a GitHub pull request without associating or watching it." },
  { method: "github.get_pr_changes", description: "Read observed changes after a cursor. Reads do not acknowledge changes." },
  { method: "github.get_pr_details", description: "Read checks, threads, comments, reviews or branch protection for a GitHub pull request." }
].map(entry => ({ ...entry, capability: "github.read" as const, params: "{pr:{url}|{repo,number},freshness?,kind?,after?,limit?,item?}" }));

interface GithubOptions {
  readonly store: Pick<OperationalStore, "findSession" | "scheduleMatchesSession" | "findSetting" | "transaction">;
  readonly vault?: Pick<CredentialVault, "seal" | "open">;
  readonly host: Pick<SessionHost, "canFollowPullRequestInTask">;
  readonly authorization: CodeHostSessionAuthorizationPort;
  readonly providers: readonly CodeHostProvider[];
  readonly publicProviders: readonly CodeHostProvider[];
  readonly now: () => number;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const kinds = ["checks", "threads", "comments", "reviews", "rules"] as const;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const invalid = (): never => { throw Object.assign(new Error("Invalid GitHub pull request or read options."), { code: "INVALID_ARGS" }); };
const tooLarge = (value: string) => value.length > 2_048 || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value);

function parameters(params: Readonly<Record<string, unknown>>, method: string) {
  const { pr, device, kind, after, freshness, limit = 50, item, view } = params;
  if (Object.keys(params).some(key => !["pr", "device", "kind", "after", "freshness", "limit", "item", "view"].includes(key)) ||
    !record(pr) || device !== undefined && device !== "local" || typeof limit !== "number" || !Number.isInteger(limit) ||
    limit < 1 || limit > 100 || freshness !== undefined && freshness !== "refresh" && freshness !== "cached_or_refresh" ||
    view !== undefined && (view !== "panel" || kind !== "checks" && kind !== "reviews") ||
    after !== undefined && (typeof after !== "string" || tooLarge(after)) ||
    item !== undefined && (typeof item !== "string" || tooLarge(item)) ||
    method === "github.get_pr_details" && kind === undefined || kind !== undefined && !kinds.some(candidate => candidate === kind)) return invalid();
  if (pr.provider !== undefined && pr.provider !== "github" || pr.host !== undefined && pr.host !== "github.com") return invalid();
  const keys = Object.keys(pr).filter(key => key !== "provider" && key !== "host");
  const url = typeof pr.url === "string" && keys.length === 1 ? pr.url
    : typeof pr.repo === "string" && /^[a-z0-9-]+\/[a-z0-9_.-]+$/iu.test(pr.repo) &&
      Number.isSafeInteger(pr.number) && keys.length === 2 ? `https://github.com/${pr.repo}/pull/${pr.number}` : "";
  const reference = parseCodeHostPullRequestReference(url);
  if (!reference || !isSupportedPublicReference(reference) || !/^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/pull\/[1-9]\d*(?:\/(?:files|commits|checks))?\/?(?:[?#].*)?$/iu.test(url)) return invalid();
  return { reference, kind: kind as CodeHostScriptDetailKind | undefined, after, item,
    panel: view === "panel", limit: view === "panel" && method === "github.get_pr_details" ? 300 : limit, refresh: freshness === "refresh" };
}

function cursor(value: unknown): string { return Buffer.from(JSON.stringify(value)).toString("base64url"); }
function decode(input: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(input, "base64url").toString("utf8"));
    return record(value) && cursor(value) === input ? value : {};
  } catch { return {}; }
}

interface Event { sequence: number; event_id: string; kind: string; item_id: string; observed_at: number; fact: CodeHostScriptFact; }
interface Journal {
  readonly generation: string;
  signatures: Map<string, string>;
  sequence: number;
  events: Event[];
}
type Observation = { result: CodeHostProviderResult; at: number; refreshAt: number; provider: CodeHostProvider };
type Cache = { observation?: Observation; retryAt?: number; journal?: Journal; account?: number };
type StoredJournal = Omit<Journal, "signatures"> & { format: 1; observedAt: number; signatures: [string, string][] };
const maxPageBytes = 180 * 1024;
function page<T>(items: readonly T[], limit: number, maximum = maxPageBytes) {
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
    clean[key] = typeof value === "string" ? redactSecrets(value) : typeof value === "object"
      ? value.map(child => Object.fromEntries(Object.entries(child).map(([field, item]) =>
        [field, typeof item === "string" ? redactSecrets(item) : item]))) : value;
  }
  return { ...clean, id: redactSecrets(row.id) };
}

/** Script observations have a separate, bounded cursor history. They never touch task delivery or watcher watermarks. */
export class ScheduleScriptGithub {
  readonly #cache = new Map<string, Cache>();
  readonly #reads = new Map<string, Promise<void>>();
  constructor(private readonly options: GithubOptions) {}

  async read(method: string, params: Readonly<Record<string, unknown>>, context: ScheduleScriptCapabilityContext) {
    const args = parameters(params, method);
    const { reference } = args;
    const { schedule, signal } = context;
    const owner = schedule.sessionMode === "bound" ? schedule.sessionId : undefined;
    const authorize = () => {
      if (!owner) return undefined;
      const task = this.options.store.findSession(owner);
      if (!task || !this.options.host.canFollowPullRequestInTask(task) || !this.options.store.scheduleMatchesSession(schedule, task.descriptor)) return undefined;
      return this.options.authorization.authorize(owner, reference);
    };
    const authorization = authorize();
    const scope = hash([schedule.id, schedule.createdAt, schedule.targetId, schedule.backendId, owner, reference.key,
      authorization?.associationRevision ?? authorization?.ownerRevision ?? null, operationBodyHash(schedule.executionSnapshot)]);
    const guard = () => {
      signal.throwIfAborted();
      context.assertCurrent();
      if (authorization && authorize()?.ownerRevision !== authorization.ownerRevision) throw new Error("The pull request association changed.");
    };
    const read = async () => {
      guard();
      const cache = this.#cache.get(scope) ?? {};
      this.#cache.delete(scope);
      this.#cache.set(scope, cache);
      while (this.#cache.size > 64) this.#cache.delete(this.#cache.keys().next().value!);
      let observation = await this.#observe(cache, reference, authorization?.sessionOwnerId, signal, guard, args.refresh);
      guard();
      if (!observation) return { ok: false, errorCode: "GITHUB_UNAVAILABLE", source_device: "local" };
      const source = observation.result.scriptObservation;
      source?.assertCurrent();
      if (source?.loadDetails && method !== "github.get_pr_status") {
        const details = { ...source.details };
        const requested = method === "github.get_pr_changes" ? kinds.slice(0, 4) : [args.kind!];
        for (const kind of requested) {
          guard();
          const loaded = await source.loadDetails(kind, signal, args.panel && method === "github.get_pr_details", guard);
          guard();
          source.assertCurrent();
          if (loaded) details[kind] = loaded;
          else delete details[kind];
        }
        observation = { ...observation, result: { ...observation.result, scriptObservation: { ...source, details } } };
      }
      if (method === "github.get_pr_changes" && authorization && this.options.vault && source?.journalScope) {
        const key = scheduleGithubJournalPrefix + scope;
        const aad = JSON.stringify([key, source.journalScope()]);
        // Confirm live GitHub access first. Only the local vault can reopen a
        // journal for this exact task, script, association and credential.
        const saved = this.#restore(schedule.id, key, aad, this.options.vault);
        if (saved && saved.observedAt > observation.at) {
          delete cache.observation;
          return { ok: false, errorCode: "GITHUB_OBSERVATION_INCOMPLETE", source_device: "local" };
        }
        const reading: Cache = saved
          ? { journal: { generation: saved.generation, sequence: saved.sequence, signatures: new Map(saved.signatures), events: saved.events } }
          : {};
        const reply = present(method, scope, args, observation, reading, this.options.now());
        guard();
        source.assertCurrent();
        const current = reading.journal;
        if (current && (!saved || saved.generation !== current.generation || saved.sequence !== current.sequence)) {
          const value: StoredJournal = { format: 1, generation: current.generation, sequence: current.sequence,
            signatures: [...current.signatures], events: current.events, observedAt: observation.at };
          const sealed = this.options.vault.seal(JSON.stringify(value), aad);
          this.options.store.transaction(store => {
            store.setSetting("service", schedule.id, key, sealed);
            const previous = store.listSettings("service", schedule.id)
              .filter(entry => entry.key !== key && entry.key.startsWith(scheduleGithubJournalPrefix))
              .sort((left, right) => right.updatedAt - left.updatedAt);
            for (const entry of previous.slice(7)) store.deleteSetting("service", schedule.id, entry.key);
          });
        }
        return reply;
      }
      return present(method, scope, args, observation, cache, this.options.now());
    };
    const operation = (this.#reads.get(scope) ?? Promise.resolve()).then(read);
    const tail = operation.then(() => undefined, () => undefined);
    this.#reads.set(scope, tail);
    try { return await operation; }
    catch {
      guard();
      throw Object.assign(new Error("The GitHub observation is no longer available."), { code: "GITHUB_UNAVAILABLE" });
    } finally { if (this.#reads.get(scope) === tail) this.#reads.delete(scope); }
  }

  #restore(scheduleId: string, key: string, aad: string, vault: Pick<CredentialVault, "open">): StoredJournal | undefined {
    const saved = this.options.store.findSetting<EncryptedCredential>("service", scheduleId, key);
    if (!saved) return undefined;
    try {
      const value = JSON.parse(vault.open(saved.value, aad)) as StoredJournal;
      if (value.format === 1 && Number.isSafeInteger(value.observedAt) && Number.isSafeInteger(value.sequence)
        && typeof value.generation === "string" && Array.isArray(value.signatures) && Array.isArray(value.events)) return value;
    } catch { /* An account change or damaged ciphertext requires a new baseline. */ }
    return undefined;
  }

  async #observe(cache: Cache, reference: CodeHostPullRequestReference, owner: string | undefined,
    signal: AbortSignal, guard: () => void, refresh: boolean): Promise<Observation | undefined> {
    const now = this.options.now();
    const cached = cache.observation;
    if (cached) {
      try {
        cached.result.scriptObservation?.assertCurrent();
        if (now < cached.refreshAt || !refresh && now - cached.at < 60_000) return cached;
      } catch {
        delete cache.journal;
        delete cache.observation;
      }
    }
    if (cache.retryAt && now < cache.retryAt) return undefined;
    const providers = owner ? this.options.providers : this.options.publicProviders;
    for (const provider of providers) {
      if (!provider.supports(reference)) continue;
      guard();
      try {
        const result = await provider.getPullRequest(reference, {
          signal, sessionOwnerId: owner ?? "public-script", purpose: "follow", scriptObservation: true
        });
        guard();
        result.scriptObservation?.assertCurrent();
        const at = this.options.now();
        const generation = result.scriptObservation?.generation ?? 0;
        if (cached?.provider !== provider || cache.account !== generation) delete cache.journal;
        cache.account = generation;
        return cache.observation = { result, at, provider, refreshAt: at + (provider.minimumTimeToLiveMs ?? 0) };
      } catch (error) {
        guard();
        if (error instanceof CodeHostProviderUnavailableError || error instanceof CodeHostPullRequestNotFoundError) continue;
        cache.retryAt = now + Math.max(provider.minimumTimeToLiveMs ?? 0,
          error instanceof CodeHostProviderRetryableError ? error.retryAfterMs ?? 60_000 : 60_000);
        return undefined;
      }
    }
    cache.retryAt = now + 60_000;
    return undefined;
  }
}

function present(method: string, scope: string, args: ReturnType<typeof parameters>, observation: Observation,
  cache: Cache, now: number) {
  const { reference, kind, after, item, limit } = args;
  const { result, at } = observation;
  const activity = result.activity;
  const details = result.scriptObservation?.details;
  const checks = boundedCodeHostChecks(result.checks);
  const title = boundedCodeHostPullRequestTitle(result.title);
  const head = boundedCodeHostHeadBranch(result.headBranch);
  const errors = [...(checks ? [] : ["CHECKS_UNAVAILABLE"]),
    ...(result.unresolvedReviewThreadCount === undefined ? ["THREAD_COUNT_UNAVAILABLE"] : [])];
  const snapshot = {
    pr: { repo: `${reference.repositoryOwner}/${reference.repositoryName}`, number: reference.number, url: reference.webUrl,
      title: title && redactSecrets(title) },
    head_branch: head && redactSecrets(head), state: result.state, draft: result.draft, conflicts: result.hasConflicts ?? null,
    head_sha: activity?.headSha ?? null, base_branch: redactSecrets(result.scriptObservation?.baseBranch ?? "") || null,
    checks: checks ?? null, review: { unresolved_threads: result.unresolvedReviewThreadCount ?? null, decision: activity?.reviewDecision ?? null },
    observed_at: at, revision: hash([activity?.headSha, result.state, checks, result.unresolvedReviewThreadCount, activity?.reviewDecision]),
    source_device: "local", freshness: now - at < 60_000 ? "fresh" : "stale", partial: errors.length > 0, errors
  };
  if (method === "github.get_pr_status") return { ok: true, ...snapshot };
  if (method === "github.get_pr_details" && kind) {
    const source = details?.[kind];
    if (!source) return { ok: false, errorCode: "DETAILS_UNAVAILABLE", kind, snapshot };
    const facts = source.items.map(cleanFact).filter(fact => !item ||
      fact.id === item || String(fact.databaseId ?? "") === item || fact.context === item);
    const revision = hash([scope, cache.account, activity?.headSha, kind, item, args.panel, source.partial, facts]);
    const start = after ? decode(after) : undefined;
    const offset = start ? start["offset"] : 0;
    if (start && start["revision"] !== revision || typeof offset !== "number" || !Number.isSafeInteger(offset) ||
      offset < 0 || offset > facts.length) return { ok: false, errorCode: "RESYNC_REQUIRED", snapshot };
    const items = page(facts.slice(offset), limit), end = offset + items.length;
    return { ok: true, snapshot, kind, items, partial: source.partial, observed_at: at, has_more: end < facts.length,
      source_device: "local", head_sha: activity?.headSha ?? null, errors: source.partial ? ["GITHUB_DETAILS_INCOMPLETE"] : [],
      next_cursor: cursor({ revision, offset: end }) };
  }
  const facts = new Map<string, { kind: string; fact: CodeHostScriptFact }>();
  const add = (kind: string, fact: CodeHostScriptFact) => facts.set(JSON.stringify([kind, fact.id]), { kind, fact });
  if (!activity?.headSha) return { ok: false, errorCode: "GITHUB_OBSERVATION_INCOMPLETE", snapshot };
  add("head", { id: "head", head_sha: activity.headSha });
  add("lifecycle", { id: "lifecycle", state: result.state, draft: result.draft });
  for (const kind of ["checks", "threads", "comments", "reviews"] as const) {
    const source = details?.[kind];
    if (!source || source.partial) return { ok: false, errorCode: "GITHUB_OBSERVATION_INCOMPLETE", snapshot };
    for (const fact of source.items) add(kind, cleanFact(fact));
  }
  const previous = cache.journal;
  const journal: Journal = previous ?? { generation: randomUUID(), sequence: 0, signatures: new Map(), events: [] };
  const emit = (kind: string, fact: CodeHostScriptFact) => {
    const sequence = ++journal.sequence;
    journal.events.push({ kind, item_id: fact.id, fact, sequence, observed_at: at,
      event_id: hash([scope, journal.generation, sequence]) });
  };
  const signatures = new Map<string, string>();
  for (const [key, { kind, fact }] of facts) {
    const signature = hash(fact);
    signatures.set(key, signature);
    if (previous && journal.signatures.get(key) !== signature) emit(kind, fact);
  }
  for (const key of journal.signatures.keys()) if (!facts.has(key)) {
    const [kind, id] = JSON.parse(key) as [string, string];
    emit(kind, { id, deleted: true });
  }
  journal.signatures = signatures;
  // A stale or evicted cursor always requires a new baseline, never a partial replay.
  journal.events = page(journal.events.reverse(), 1_000, 4 * 1024 * 1024).reverse();
  cache.journal = journal;
  const next = (sequence: number) => cursor({ scope, generation: journal.generation, sequence });
  const start = after ? decode(after) : undefined;
  const sequence = start ? start["sequence"] : journal.sequence;
  if (start && (start["scope"] !== scope || start["generation"] !== journal.generation) ||
    typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence > journal.sequence ||
    sequence < (journal.events[0]?.sequence ?? journal.sequence + 1) - 1) {
    return { ok: false, errorCode: "RESYNC_REQUIRED", snapshot, next_cursor: next(journal.sequence) };
  }
  const events = page(journal.events.filter(event => event.sequence > sequence), limit);
  const through = events.at(-1)?.sequence ?? sequence;
  return { ok: true, snapshot, baseline: !after, events, next_cursor: next(through),
    has_more: through < journal.sequence, coverage: "observed_changes" };
}
