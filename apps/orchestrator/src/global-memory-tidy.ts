import { randomUUID } from "node:crypto";
import { JokoError, redactSecrets } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import { parsePartnerNightlyPlan, type PartnerNightlyPlan } from "./partner-nightly-learning-plan.js";

export type TidyCadence = "weekly" | "biweekly" | "monthly" | "off";
export type TidyResult = { readonly outcome: "idle" | "updated" | "skipped" | "error"; readonly summary: string; readonly touchedPartners: string[] };
const failureReasons = ["usage-limited", "timeout", "not-ready", "no-model", "failed"] as const;
export type TidyFailureReason = typeof failureReasons[number];
export class TidyInferenceError extends Error {
  constructor(readonly reason: TidyFailureReason) { super("Memory tidy inference did not complete."); }
}
interface TidyRun {
  readonly trigger: "manual" | "scheduled";
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly outcome: Exclude<TidyResult["outcome"], "skipped">;
  readonly reason?: TidyFailureReason;
}
const historyLimit = 20;
function cleanHistory(value: unknown): TidyRun[] {
  const rows: TidyRun[] = [];
  if (!Array.isArray(value)) return rows;
  const validTime = (time: unknown): time is number => typeof time === "number" && Number.isSafeInteger(time) && time >= 0 && time <= 253402300799999;
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const { trigger, startedAt, finishedAt, outcome, reason } = row;
    if (trigger !== "manual" && trigger !== "scheduled" || outcome !== "idle" && outcome !== "updated" && outcome !== "error"
      || !validTime(startedAt) || !validTime(finishedAt)) continue;
    rows.push({ trigger, startedAt, finishedAt, outcome,
      ...(outcome === "error" ? { reason: failureReasons.find(item => item === reason) ?? "failed" } : {}) });
    if (rows.length === historyLimit) break;
  }
  return rows;
}
function failureReason(error: unknown): TidyFailureReason {
  if (error instanceof TidyInferenceError) return error.reason;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (error instanceof JokoError) {
    if (error.publicError.code === "USAGE_LIMIT") return "usage-limited";
    if (error.publicError.code === "TIMEOUT") return "timeout";
  }
  return "failed";
}
type Changes = Pick<PartnerNightlyPlan, "memories" | "skills">;
interface Watermark { readonly targetId: string; readonly reviewedAt: number; readonly filesSince: number }
interface TidyState {
  readonly cadence?: TidyCadence;
  readonly baselineAt: number;
  readonly homes: Readonly<Record<string, Watermark>>;
  readonly globalSkillsReviewedAt?: number;
  readonly lastRunAt?: number;
  readonly lastErrorAt?: number;
  readonly lastResult?: TidyResult;
  readonly recentRuns?: readonly TidyRun[];
  readonly active?: { readonly id: string; readonly manual: boolean; readonly startedAt?: number; readonly touchedPartners?: string[];
    readonly marks?: Readonly<Record<string, Watermark>> };
}
export interface TidyHome {
  readonly id: string;
  readonly targetId: string;
  readonly name: string;
  readonly memoryEnabled: boolean;
  readonly outline: string;
  readonly humanMessages: number;
  readonly changedMemory: number;
  readonly changedSkills: number;
  readonly coreBytes: number;
  readonly assertCurrent: () => void;
  readonly prepare: () => Promise<{ input: unknown; apply: (id: string, manual: boolean, plan: Changes) => Promise<number> }>;
  readonly concurrentActivity: (through: number) => boolean;
}
export interface GlobalMemoryTidyOptions {
  readonly store: OperationalStore;
  readonly homes: (baseline: number, marks: TidyState["homes"], now: number, signal: AbortSignal, check: () => void) => Promise<TidyHome[]>;
  readonly globalSkills: (signal: AbortSignal) => Promise<readonly { name: string; description: string; updatedAt: number }[]>;
  readonly infer: (prompt: string, signal: AbortSignal, assertCurrent: () => void, timeoutMs: number) => Promise<string>;
  readonly now?: () => number;
}
const setting = "partner.global-memory-tidy.v1";
const day = 86_400_000, backoff = day / 4;
const intervals: Record<TidyCadence, number> = { weekly: 7 * day, biweekly: 14 * day, monthly: 30 * day, off: Infinity };
const skipped = (summary: string): TidyResult => ({ outcome: "skipped", summary, touchedPartners: [] });
const receipt = (result: TidyResult) => ({ accepted: true, resultCase: "globalMemoryTidy" as const, globalMemoryTidy: result });

export class GlobalMemoryTidy {
  #active?: AbortController;
  #flight?: Promise<unknown>;
  #startup?: ReturnType<typeof setTimeout>;
  #periodic?: ReturnType<typeof setInterval>;
  #closed = false;
  constructor(readonly options: GlobalMemoryTidyOptions) {
    const state = this.#read();
    if (state.active) {
      const { store } = options, active = state.active;
      store.transaction(() => {
        const summary = "The node restarted during memory tidy. Committed changes remain in the original Partner histories.";
        if (active.manual) {
          const operation = store.findOperation(active.id);
          if (operation?.kind === "runGlobalMemoryTidy" && operation.status === "started") store.failEffectOperation(active.id, operation.bodyHash, new Error(summary));
        }
        this.#finish({ outcome: "error", summary, touchedPartners: active.touchedPartners ?? [] }, active.marks ?? {}, this.#now());
      });
    }
  }
  #now() { return (this.options.now ?? Date.now)(); }
  #read(): TidyState {
    const state = this.options.store.findSetting<TidyState>("service", "orchestrator", setting)?.value;
    return state ? { ...state, recentRuns: cleanHistory(state.recentRuns) } : { baselineAt: 0, homes: {} };
  }
  #write(state: TidyState) { this.options.store.setSetting("service", "orchestrator", setting, state, this.#now()); }
  status() {
    const current = this.#read(), cadence = current.cadence ?? "weekly";
    return { cadence, customized: current.cadence !== undefined, running: Boolean(this.#active),
      lastRunAt: current.lastRunAt, lastResult: current.lastResult, recentRuns: current.recentRuns ?? [],
      nextEligibleAt: cadence === "off" ? undefined : Math.max(current.lastRunAt === undefined ? this.#now() : current.lastRunAt + intervals[cadence],
        current.lastErrorAt === undefined ? 0 : current.lastErrorAt + backoff) };
  }
  setCadence(cadence: TidyCadence | undefined): void {
    const { cadence: _old, ...rest } = this.#read();
    this.#write(cadence === undefined ? rest : { ...rest, cadence });
  }
  start(): void {
    if (this.#closed || this.#startup || this.#periodic) return;
    this.#startup = setTimeout(() => { this.#startup = undefined; void this.automatic().catch(() => undefined); }, 5 * 60_000);
    this.#periodic = setInterval(() => { void this.automatic().catch(() => undefined); }, backoff);
    this.#startup.unref(); this.#periodic.unref();
  }
  async close(): Promise<void> {
    this.#closed = true; clearTimeout(this.#startup); clearInterval(this.#periodic);
    this.#active?.abort(); await this.#flight?.catch(() => undefined);
  }
  async manual(operationId: string, connection: ConnectionRecord, body: unknown) {
    const { store } = this.options;
    const claim = store.transaction(() => {
      const current = store.claimAuthorizedDeferredEffectOperation<ReturnType<typeof receipt>>(connection.id, connection.authKeyDigest,
        { id: operationId, kind: "runGlobalMemoryTidy", body });
      if (current.claimed) {
        if (this.#active || this.#closed) {
          const execution = store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, operationId,
            current.operation.bodyHash, () => receipt(skipped(this.#closed ? "node-unavailable" : "already-running")));
          return { claimed: false as const, value: execution.value, operation: execution.operation };
        }
        // A crash cannot strand an admitted request before the recovery record.
        this.#write({ ...this.#read(), active: { id: operationId, manual: true } });
      }
      return current;
    });
    if (!claim.claimed) return { replayed: true, value: claim.value, operation: claim.operation };
    const check = () => { store.authorizeConnection(connection.id, connection.authKeyDigest); };
    try {
      return await this.#run(operationId, true, check, result =>
        store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, operationId, claim.operation.bodyHash, () => receipt(result)));
    } catch (error) {
      store.failEffectOperation(operationId, claim.operation.bodyHash, error);
      throw error;
    }
  }
  automatic() { return this.#run(randomUUID(), false, () => {}, result => result); }
  async #run<T>(id: string, manual: boolean, checkCaller: () => void, complete: (result: TidyResult) => T): Promise<T> {
    if (this.#active || this.#closed) return complete(skipped(this.#closed ? "node-unavailable" : "already-running"));
    const started = this.#now(), state = this.#read();
    const baseline = state.baselineAt || Math.max(0, started - 14 * day);
    if (!state.baselineAt) this.#write({ ...state, baselineAt: baseline });
    if (!manual) {
      const cadence = state.cadence ?? "weekly";
      if (cadence === "off") return complete(skipped("cadence-off"));
      if (state.lastRunAt !== undefined && started < state.lastRunAt + intervals[cadence]) return complete(skipped("cadence-not-due"));
      if (state.lastErrorAt !== undefined && started < state.lastErrorAt + backoff) return complete(skipped("error-backoff"));
    }
    const controller = new AbortController();
    this.#write({ ...state, baselineAt: baseline, active: { id, manual } });
    this.#active = controller;
    const check = () => { controller.signal.throwIfAborted(); checkCaller(); };
    const run = async () => {
      const marks: Record<string, Watermark> = {};
      const touched: string[] = [];
      let globalSkillsReviewedAt: number | undefined;
      let result: TidyResult;
      let reason: TidyFailureReason | undefined;
      let failure = "The original local Partner Homes could not be inspected.";
      try {
        check();
        const all = await this.options.homes(baseline, state.homes, started, controller.signal, check);
        check();
        const selected = all.filter(home => {
          const previous = state.homes[home.id], aged = previous?.targetId !== home.targetId || started - previous.reviewedAt >= 14 * day;
          return manual || home.memoryEnabled && (home.humanMessages >= 30 || home.coreBytes > 2048 || home.changedMemory > 0 && aged)
            || home.changedSkills > 0 && aged;
        }).sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).slice(0, 4);
        if (!selected.length) result = skipped(all.length ? "no-backlog" : "no-local-partners");
        else {
          failure = "The selected Homes' memory or Skill snapshots are no longer available.";
          // Other Homes contribute read-only outlines. Recheck their authority
          // even when a change to that Home was never proposed.
          const current = () => { check(); for (const home of all) home.assertCurrent(); };
          const candidates = await Promise.all(selected.map(async home => ({ home, prepared: await home.prepare() })));
          current();
          const globalSkills = await this.options.globalSkills(controller.signal);
          const changedGlobalSkills = globalSkills.filter(skill => skill.updatedAt > (state.globalSkillsReviewedAt ?? 0)).slice(0, 20).map(skill => skill.name);
          current();
          const input = JSON.stringify({ candidates: candidates.map(({ home, prepared }) => ({ id: home.id, name: home.name,
            memoryEnabled: home.memoryEnabled, data: prepared.input })), outlines: all.filter(h => h.outline).map(h => ({ id: h.id, name: h.name, outline: h.outline })).slice(0, 32),
            changedGlobalSkills, globalSkills: globalSkills.slice(0, 25).map(({ name, description }) => ({ name, description })) });
          failure = "The current default model could not finish the memory tidy review.";
          // Admission and inspecting Homes are not executions. Persist the boundary
          // before starting inference so an interrupted execution is counted once.
          const ready = this.#read();
          if (ready.active?.id !== id) throw new Error("Memory tidy ownership changed.");
          this.#write({ ...ready, active: { ...ready.active, startedAt: started } });
          const raw = await this.options.infer(input, controller.signal, current, Math.min(12, Math.max(6, candidates.length * 3)) * 60_000);
          current();
          failure = "The model returned an invalid memory tidy plan.";
          const plan = readPlan(raw, selected.map(home => home.id));
          failure = "The original Home or its saved changes could not be confirmed.";
          for (const { home, prepared } of candidates) {
            current();
            const change = plan.partners.get(home.id);
            if (change && await prepared.apply(id, manual, change)) touched.push(home.name);
            const finished = this.#now();
            marks[home.id] = { targetId: home.targetId, reviewedAt: started,
              filesSince: home.concurrentActivity(finished) ? started : finished };
            const saved = this.#read();
            if (saved.active?.id === id) this.#write({ ...saved, active: { ...saved.active, touchedPartners: touched, marks } });
          }
          current();
          if (manual || changedGlobalSkills.length) globalSkillsReviewedAt = started;
          result = { outcome: touched.length ? "updated" : "idle", summary: plan.summary, touchedPartners: touched };
        }
      } catch (error) {
        // Captured model content and native diagnostic bodies never enter the
        // public operation or settings snapshot.
        reason = failureReason(error);
        result = { outcome: "error", summary: controller.signal.aborted ? "Memory tidy was interrupted." : failure, touchedPartners: touched };
      }
      try {
        return this.options.store.transaction(() => {
          checkCaller();
          this.#finish(result, marks, this.#now(), globalSkillsReviewedAt, reason);
          return complete(result);
        });
      } catch (error) {
        this.#finish({ outcome: "error", summary: "The original memory tidy authority changed.", touchedPartners: touched }, marks, this.#now());
        throw error;
      }
    };
    const flight = run(); this.#flight = flight;
    try { return await flight; } finally { this.#active = undefined; this.#flight = undefined; }
  }
  #finish(result: TidyResult, marks: Readonly<Record<string, Watermark>>, now: number, globalSkillsReviewedAt?: number, reason: TidyFailureReason = "failed"): void {
    const { active, ...current } = this.#read();
    if (result.outcome === "skipped") { this.#write(current); return; }
    if (active?.startedAt !== undefined) {
      const run: TidyRun = { trigger: active.manual ? "manual" : "scheduled", startedAt: active.startedAt, finishedAt: now,
        outcome: result.outcome, ...(result.outcome === "error" ? { reason } : {}) };
      current.recentRuns = [run, ...current.recentRuns ?? []].slice(0, historyLimit);
    }
    if (result.outcome === "error") {
      this.#write({ ...current, homes: { ...current.homes, ...marks }, lastErrorAt: now, lastResult: result });
      return;
    }
    const { lastErrorAt: _error, ...success } = current;
    this.#write({ ...success, homes: { ...current.homes, ...marks }, lastRunAt: now, lastResult: result,
      ...(globalSkillsReviewedAt === undefined ? {} : { globalSkillsReviewedAt }) });
  }
}

function score(home: TidyHome): number {
  return home.humanMessages * 2 + home.changedMemory * 5 + home.changedSkills * 4 + (home.coreBytes > 2048 ? 40 : 0);
}
function readPlan(raw: string, ids: readonly string[]) {
  const partners = new Map<string, Changes>();
  const text = raw.trim();
  if (!text || /^NO_CHANGES\b/iu.test(text)) return { partners, summary: "" };
  if (text.length > 100_000) throw new Error("Oversized memory tidy result.");
  const value = JSON.parse(text);
  if (!value || typeof value.summary !== "string" || value.summary.length > 1_000 || redactSecrets(value.summary) !== value.summary
    || !Array.isArray(value.partners) || value.partners.length > 4) throw new Error("Invalid memory tidy result.");
  for (const item of value.partners) {
    if (!item || !ids.includes(item.id) || partners.has(item.id)) throw new Error("Invalid memory tidy Home.");
    const plan = parsePartnerNightlyPlan(JSON.stringify({ memories: item.memories, skills: item.skills, observations: [], promotions: [] }));
    if (!plan) throw new Error("Invalid memory tidy changes.");
    partners.set(item.id, plan);
  }
  return { partners, summary: value.summary as string };
}
