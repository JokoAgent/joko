import { createHash, randomUUID } from "node:crypto";
import type { SessionDescriptor } from "@joko/core";
import type { OperationalStore, PersistedEvent } from "@joko/store";
import { computeSessionContextBreakdown, type SessionContextBreakdown } from "./context-breakdown.js";
import type { ModelNativeContextInfo, ModelRouteTarget, ModelWorkingContextCoordinator } from "./model-working-context.js";

const KEY = "settings.context_budget";
const MAX_BREAKDOWN_EVENTS = 4_000;
const BREAKDOWN_PAGE_SIZE = 1_000;
interface Value { readonly format: 1; readonly tokens?: number; readonly editId: string }
export interface SessionContextBudgetReadOptions {
  readonly reportedContextTokens?: number;
  readonly reportedContextWindow?: number;
  readonly expectedAccountFingerprint?: string;
  readonly includeBreakdown?: boolean;
}
export interface SessionContextBudgetView {
  readonly sessionId: string; readonly generation: number; readonly target?: ModelRouteTarget;
  readonly budgetTokens?: number; readonly defaultWindowTokens?: number; readonly maximumWindowTokens?: number; readonly modelLimitTokens?: number;
  readonly effectiveWindowTokens?: number; readonly revision: bigint; readonly sourceRevision: string; readonly canConfigure: boolean;
  readonly accountFingerprint: string;
  readonly breakdown?: SessionContextBreakdown;
  readonly codexContext?: ModelNativeContextInfo;
}
export interface SessionContextBudgetEdit {
  readonly sessionId: string; readonly generation: number; readonly tokens?: number;
  readonly expectedRevision: bigint; readonly expectedSourceRevision: string;
}
export class SessionContextBudgetError extends Error {
  constructor(readonly reason: "invalid" | "conflict" | "unsupported" | "apply_failed") { super(`Task context budget: ${reason}.`); }
}
/** Preferences belong to the original task. Backend contexts receive a frozen, route-clamped budget. */
export class SessionContextBudgetCoordinator {
  constructor(readonly store: OperationalStore, readonly models: ModelWorkingContextCoordinator,
    readonly refresh: (sessionId: string, target: ModelRouteTarget, check: () => void) => Promise<void>, readonly isReadOnly: (sessionId: string) => boolean,
    readonly readAccountFingerprint?: (session: SessionDescriptor, target: ModelRouteTarget | undefined) => string | undefined,
    readonly peekCodexContext?: (session: SessionDescriptor, desired: { readonly window?: number; readonly threshold?: number }) => Omit<ModelNativeContextInfo, "source"> | undefined) {}
  private value(sessionId: string): Value | undefined {
    const value = this.store.findSetting<unknown>("session", sessionId, KEY)?.value;
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new SessionContextBudgetError("invalid");
    const row = value as Value;
    if (Object.keys(row).some(key => !["format", "tokens", "editId"].includes(key)) || row.format !== 1 || !row.editId || row.tokens !== undefined && !valid(row.tokens)) throw new SessionContextBudgetError("invalid");
    return row;
  }
  private computeAccountFingerprint(session: SessionDescriptor, target: ModelRouteTarget | undefined): string {
    const owner = this.models.options.currentOwner();
    if (!owner) return "";
    const route = target ? this.models.options.resolveRoute(target) : undefined;
    const providerAccount = this.readAccountFingerprint?.(session, target) ?? "";
    return createHash("sha256").update(JSON.stringify([
      owner.ownerId,
      owner.generation,
      target?.backendId ?? session.backendId,
      target?.providerId ?? session.providerId ?? "",
      target?.modelId ?? session.modelId ?? "",
      session.targetId,
      route?.instanceGeneration ?? 0,
      route?.providerRevision?.toString() ?? "",
      providerAccount
    ])).digest("hex");
  }
  private readActiveEvents(sessionId: string): PersistedEvent[] {
    const collected: PersistedEvent[] = [];
    let afterCursor: bigint | undefined;
    while (collected.length < MAX_BREAKDOWN_EVENTS) {
      const remaining = MAX_BREAKDOWN_EVENTS - collected.length;
      const page = this.store.listEvents({
        sessionId,
        activeNativeTimeline: true,
        order: "asc",
        limit: Math.min(BREAKDOWN_PAGE_SIZE, remaining),
        ...(afterCursor === undefined ? {} : { afterCursor })
      });
      if (page.length === 0) break;
      collected.push(...page);
      if (page.length < Math.min(BREAKDOWN_PAGE_SIZE, remaining)) break;
      afterCursor = page[page.length - 1]!.globalCursor;
    }
    return collected;
  }
  resolve(sessionId: string, target: ModelRouteTarget): number | undefined {
    const fallback = this.models.resolve(target), budget = this.value(sessionId)?.tokens;
    if (budget === undefined || !this.models.options.currentOwner()) return fallback;
    const route = this.models.options.resolveRoute(target);
    if (!route?.supported) return fallback;
    const physicalMax = route.model.contextWindowMax
      ?? ((route.model.contextWindowSource !== "estimated" || route.model.defaultWorkingContextTokens !== undefined) && route.model.contextWindow > 0
        ? route.model.contextWindow : undefined);
    const caps = [budget, physicalMax, this.models.configuredLimit(target)].filter((value): value is number => value !== undefined);
    return Math.min(...caps);
  }
  read(sessionId: string, generation: number, options?: SessionContextBudgetReadOptions): SessionContextBudgetView {
    if (!sessionId || !Number.isSafeInteger(generation) || generation < 1) throw new SessionContextBudgetError("invalid");
    const session = this.store.getSession(sessionId).descriptor;
    if (session.binding.generation !== generation || session.deletedAt !== undefined) throw new SessionContextBudgetError("conflict");
    const target = routeTarget(session), route = target ? this.models.options.resolveRoute(target) : undefined;
    const record = this.store.findSetting<unknown>("session", sessionId, KEY), value = this.value(sessionId);
    const modelLimitTokens = target ? this.models.configuredLimit(target) : undefined;
    const maximumWindowTokens = route
      ? route.model.contextWindowMax
        ?? ((route.model.contextWindowSource !== "estimated" || route.model.defaultWorkingContextTokens !== undefined) && route.model.contextWindow > 0
          ? route.model.contextWindow : undefined)
      : undefined;
    const baseDefaultWindow = route ? (route.model.defaultWorkingContextTokens ?? route.model.contextWindow) : 0;
    const defaultWindowTokens = route && baseDefaultWindow > 0
      ? Math.min(baseDefaultWindow, modelLimitTokens ?? Infinity, maximumWindowTokens ?? Infinity) : undefined;
    const modelSource = target ? this.models.options.resolveRoute(target) : undefined;
    const owner = this.models.options.currentOwner();
    const effectiveWindowTokens = target ? this.resolve(sessionId, target) : undefined;
    const beforeFingerprint = this.computeAccountFingerprint(session, target);
    const sourceRevision = createHash("sha256").update(JSON.stringify([sessionId, generation, target, session.archived, this.isReadOnly(sessionId), owner,
      modelSource?.catalogRevision.toString(), modelSource?.instanceGeneration, modelSource?.providerRevision?.toString(), modelSource?.supported,
      modelSource?.available, modelSource?.model.contextWindow, modelSource?.model.contextWindowMax, modelSource?.model.defaultWorkingContextTokens,
      modelSource?.model.contextWindowSource, modelLimitTokens])).digest("hex");

    let breakdown: SessionContextBreakdown | undefined;
    let codexContext: ModelNativeContextInfo | undefined;
    let finalFingerprint = beforeFingerprint;
    if (options?.includeBreakdown !== false && beforeFingerprint) {
      const expected = options?.expectedAccountFingerprint?.trim();
      if (expected === undefined || expected === "" || expected === beforeFingerprint) {
        const events = this.readActiveEvents(sessionId);
        const latestSession = this.store.getSession(sessionId).descriptor;
        const latestTarget = routeTarget(latestSession);
        const afterOwner = this.models.options.currentOwner();
        const afterFingerprint = this.computeAccountFingerprint(latestSession, latestTarget);
        finalFingerprint = afterFingerprint;
        const stillSameSession = latestSession.binding.generation === generation && latestSession.deletedAt === undefined;
        const sameOwner = owner !== undefined && afterOwner !== undefined
          && owner.ownerId === afterOwner.ownerId && owner.generation === afterOwner.generation;
        const sameAccount = beforeFingerprint === afterFingerprint
          && (expected === undefined || expected === "" || expected === afterFingerprint);
        if (stillSameSession && sameOwner && sameAccount) {
          if (target && !latestSession.archived && !this.isReadOnly(sessionId)) {
            const native = this.peekCodexContext?.(latestSession, {
              window: effectiveWindowTokens, threshold: this.models.configuredAutoCompactionThreshold(target)
            });
            if (native) codexContext = { ...native, source: "native_configuration" };
          }
          const reportedContextTokens = typeof options?.reportedContextTokens === "number"
            && Number.isFinite(options.reportedContextTokens) && options.reportedContextTokens > 0
            ? Math.floor(options.reportedContextTokens)
            : 0;
          const reportedContextWindow = typeof options?.reportedContextWindow === "number"
            && Number.isFinite(options.reportedContextWindow) && options.reportedContextWindow > 0
            ? Math.floor(options.reportedContextWindow)
            : (effectiveWindowTokens ?? defaultWindowTokens ?? 200_000);
          breakdown = computeSessionContextBreakdown({
            sessionId,
            accountFingerprint: afterFingerprint,
            reportedContextTokens,
            reportedContextWindow,
            events
          });
        }
      }
    }

    return { sessionId, generation, target, budgetTokens: value?.tokens, defaultWindowTokens, maximumWindowTokens, modelLimitTokens,
      effectiveWindowTokens, revision: record?.revision ?? 0n, sourceRevision,
      canConfigure: !!owner && !!target && route?.supported === true && route.available && !session.archived && !this.isReadOnly(sessionId),
      accountFingerprint: finalFingerprint,
      ...(codexContext === undefined ? {} : { codexContext }),
      ...(breakdown === undefined ? {} : { breakdown }) };
  }
  async set(edit: SessionContextBudgetEdit, assertAuthority: () => void): Promise<void> {
    if (edit.tokens !== undefined && !valid(edit.tokens)) throw new SessionContextBudgetError("invalid");
    const initial = this.read(edit.sessionId, edit.generation, { includeBreakdown: false });
    if (initial.revision !== edit.expectedRevision || initial.sourceRevision !== edit.expectedSourceRevision) throw new SessionContextBudgetError("conflict");
    if (!initial.canConfigure || !initial.target) throw new SessionContextBudgetError("unsupported");
    const before = this.value(edit.sessionId), editId = randomUUID();
    assertAuthority();
    this.store.setSetting("session", edit.sessionId, KEY, { format: 1, ...(edit.tokens === undefined ? {} : { tokens: edit.tokens }), editId } satisfies Value);
    const check = () => {
      assertAuthority(); const current = this.read(edit.sessionId, edit.generation, { includeBreakdown: false });
      if (this.value(edit.sessionId)?.editId !== editId || current.sourceRevision !== initial.sourceRevision) throw new SessionContextBudgetError("conflict");
    };
    try { check(); await this.refresh(edit.sessionId, initial.target, check); check(); }
    catch (error) {
      if (this.value(edit.sessionId)?.editId === editId) {
        this.store.setSetting("session", edit.sessionId, KEY, before ?? { format: 1, editId: randomUUID() });
        try { await this.refresh(edit.sessionId, initial.target, assertAuthority); } catch { /* Keep the original apply failure public. */ }
      }
      throw error instanceof SessionContextBudgetError ? error : new SessionContextBudgetError("apply_failed");
    }
  }
}
function valid(value: number): boolean { return Number.isSafeInteger(value) && value >= 1_000 && value <= 100_000_000; }
function routeTarget(session: SessionDescriptor): ModelRouteTarget | undefined {
  return session.providerId && session.modelId ? { backendId: session.backendId, providerId: session.providerId, modelId: session.modelId } : undefined;
}
