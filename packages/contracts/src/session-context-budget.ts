/** Exact percentage/midpoint tiers from a route's effective ceiling; a default choice keeps inheritance. */
export interface SessionContextBudgetBounds {
  readonly defaultWindow?: number;
  readonly maximumWindow?: number;
  readonly modelLimit?: number;
}

const MIN_TIER_TOKENS = 200_000;

export function contextBudgetCeiling(bounds: SessionContextBudgetBounds): number | undefined {
  const positive = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value > 0;
  const caps = [bounds.maximumWindow, bounds.modelLimit].filter(positive);
  return caps.length ? Math.min(...caps) : positive(bounds.defaultWindow) ? bounds.defaultWindow : undefined;
}

export function contextBudgetOptions(bounds: SessionContextBudgetBounds): readonly { readonly tokens: number; readonly isDefault: boolean }[] {
  const base = contextBudgetCeiling(bounds);
  if (!base) return [];
  const positiveDefault = bounds.defaultWindow !== undefined && Number.isSafeInteger(bounds.defaultWindow) && bounds.defaultWindow > 0
    ? bounds.defaultWindow : undefined;
  const routeDefault = positiveDefault !== undefined ? Math.min(positiveDefault, base) : undefined;
  if (routeDefault !== undefined && routeDefault < base) {
    // Lowered working default (e.g. GPT 272K/1.05M or Claude 400K/1M):
    // anchor on routeDefault and base, picking 50% when well separated (>= 1.5x default)
    // or the midpoint (default + base)/2 when base >= 2x default.
    const half = Math.round((base * 50) / 100);
    const middle = half >= Math.round(routeDefault * 1.5)
      ? half
      : base >= routeDefault * 2
        ? Math.round((routeDefault + base) / 2)
        : undefined;
    const values = [
      routeDefault,
      ...(middle !== undefined && middle >= MIN_TIER_TOKENS && middle > routeDefault && middle < base ? [middle] : []),
      ...(base >= MIN_TIER_TOKENS ? [base] : [])
    ];
    return [...new Set(values)].sort((a, b) => a - b).map(tokens => ({ tokens, isDefault: tokens === routeDefault }));
  }
  const tiers = [25, 50, 100]
    .map(percent => Math.round((base * percent) / 100))
    .filter(tokens => tokens >= MIN_TIER_TOKENS && tokens !== routeDefault)
    .slice(-2);
  return [...new Set([...tiers, ...(routeDefault ? [routeDefault] : [])])]
    .sort((a, b) => a - b)
    .map(tokens => ({ tokens, isDefault: tokens === routeDefault }));
}

export function formatWorkingContextPresetTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/u, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1).replace(/\.0$/u, "")}K`;
  }
  return String(Math.round(tokens));
}

export interface AccountScopedContextBreakdown {
  readonly sessionId: string;
  readonly accountFingerprint: string;
}

/** Retain a breakdown projection only while both session identity and provider account fingerprint match. */
export function reconcileContextBreakdownForAccount<T extends AccountScopedContextBreakdown>(
  breakdown: T | undefined,
  sessionId: string,
  expectedAccountFingerprint: string | undefined
): T | undefined {
  if (breakdown === undefined || !sessionId || breakdown.sessionId !== sessionId) return undefined;
  const observed = breakdown.accountFingerprint.trim();
  const expected = expectedAccountFingerprint?.trim() ?? "";
  if (!observed || !expected || observed !== expected) return undefined;
  return breakdown;
}
