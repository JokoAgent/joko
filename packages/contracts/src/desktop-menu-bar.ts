/**
 * macOS menu bar quota panel: settings and the view model main sends to the native helper.
 *
 * The authenticated renderer projects service-owned usage, applies device-local settings
 * and localizes. Main owns persistence and the native process. The helper only renders
 * and formats the
 * few values that change while the panel stays open (relative "updated" time, a running
 * task's clock, chart scrub readouts).
 */

export const MENUBAR_STATUS_TEXT_MODES = ['icon', 'lowest', 'today', 'task'] as const;
export type MenubarStatusTextMode = (typeof MENUBAR_STATUS_TEXT_MODES)[number];

export const MENUBAR_USAGE_SCOPES = ['local', 'all'] as const;
export type MenubarUsageScope = (typeof MENUBAR_USAGE_SCOPES)[number];

/** Effective menu bar settings. Persisted as overrides only; absent keys use the defaults. */
export interface MenubarSettings {
  enabled: boolean;
  /** Source ids in the user's order. Unknown ids are kept so a reconnect restores the slot. */
  order: string[];
  /** Source ids the user turned off. Pay-as-you-go connections start hidden. */
  hidden: string[];
  /** Source ids the user turned back on after being hidden by default. */
  shown: string[];
  statusText: MenubarStatusTextMode;
  lowAlert: boolean;
  privacy: boolean;
  scope: MenubarUsageScope;
  currency?: 'auto' | 'USD' | 'CNY';
}

export const DEFAULT_MENUBAR_SETTINGS: MenubarSettings = {
  enabled: true,
  order: [],
  hidden: [],
  shown: [],
  statusText: 'icon',
  lowAlert: true,
  privacy: false,
  scope: 'all',
  currency: 'auto',
};

export type MenubarSettingsPatch = Partial<MenubarSettings>;

export interface MenubarSourcePreferenceAlias {
  readonly localId: string;
  readonly preferenceId: string;
}

export const menubarSourceLists = ['order', 'hidden', 'shown'] as const;
export function mapMenubarSourceLists<T extends MenubarSettingsPatch>(settings: T,
  aliases: readonly MenubarSourcePreferenceAlias[], direction: 'local' | 'preference'): T {
  const map = new Map(aliases.map(row => direction === 'local' ? [row.preferenceId, row.localId] : [row.localId, row.preferenceId]));
  const result = { ...settings };
  for (const key of menubarSourceLists) {
    if (settings[key]) result[key] = [...new Set(settings[key]!.map(id => map.get(id) ?? id))];
  }
  return result;
}

/** Semantic colors. The helper maps them to dynamic NSColors for Light and Dark. */
export type MenubarColor =
  | 'ink'
  | 'ink2'
  | 'ink3'
  | 'fill'
  | 'warn'
  | 'error'
  | 'claude'
  | 'claude2'
  | 'claude3'
  | 'codex'
  | 'pi';

export type MenubarLevel = 'normal' | 'warn' | 'error';

export type MenubarSourceKind = 'subscription' | 'balance' | 'payg';

export interface MenubarSourceCell {
  id: string;
  kind: MenubarSourceKind;
  /** Complete monochrome SVG, rendered as a template image. */
  logoSvg: string;
  /** Account or brand label under the tube (already masked in privacy mode). */
  name: string;
  /** Number above the tube; null shows `valueLabel` instead (credits, pay-as-you-go). */
  value: string | null;
  valueUnit: string | null;
  valueLabel: string | null;
  level: MenubarLevel;
  /** Liquid height 0...1; null draws the dashed empty tube for pay-as-you-go. */
  fill: number | null;
  /** Diagonal hatch: the window is used up but extra credits keep the account working. */
  reserve: boolean;
  /** Outline the tube: the source with the most room left. */
  emphasized: boolean;
  /** A running task on this computer is drawing on this source; its liquid ripples. */
  active: boolean;
  when: string;
  whenLevel: MenubarLevel;
  accessibilityLabel: string;
}

export interface MenubarRing {
  /** 0...1 remaining. */
  fraction: number;
  color: MenubarColor;
}

export interface MenubarFact {
  detail?: string;
  label: string;
  value: string;
  sub: string;
}

export type MenubarDetailAction =
  | { kind: 'new-task'; providerId: string }
  | { kind: 'open-billing' }
  | { kind: 'open-settings' }
  | { kind: 'open-app' }
  | { kind: 'none' };

export interface MenubarDetail {
  id: string;
  logoSvg: string;
  title: string;
  plan: string;
  rings: MenubarRing[];
  bigValue: string;
  bigUnit: string | null;
  bigColor: MenubarColor | null;
  /** Smaller numerals for multi-ring and balance details. */
  bigCompact: boolean;
  bigCaption: string;
  legend: { label: string; color: MenubarColor }[];
  sayPrimary: string;
  saySecondary: string | null;
  facts: MenubarFact[];
  actionLabel: string;
  action: MenubarDetailAction;
}

export interface MenubarTask {
  sessionId: string;
  title: string;
  harness: 'first' | 'second' | 'other';
  logoSvg: string;
  /** Estimated value today, in the ledger currency. */
  value: number;
  tokens: number;
  running: boolean;
  /** Present while running; the helper ticks the clock. */
  startedAtMs: number | null;
  /** Shown instead of the clock when not running ("5 分钟前"). */
  idleStatus: string;
  /** "GPT-6 Astra · 299M · 上下文 85%"; the helper prefixes the status. */
  meta: string;
}

export interface MenubarTaskActivity {
  sessionId: string;
  title: string;
  phase: 'running' | 'interaction' | 'completed' | 'error';
  status: string;
  preview: string;
  attention: boolean;
  updatedAtMs: number;
}

export interface MenubarModelUsage {
  name: string;
  harness: 'first' | 'second' | 'other';
  money: number;
  tokens: number;
}

export interface MenubarUsageScopeData {
  /** One entry per day, oldest first, aligned with `MenubarUsage.days`. */
  daily: {
    /** Value by the first, second and remaining Backend display groups. */
    money: [number, number, number];
    /** Actually paid (API) part of `money`, summed across harnesses. */
    paid: number;
    tokens: [number, number, number];
  }[];
  /** Model totals for the last 7, 30 and 90 days. */
  models: { '7': MenubarModelUsage[]; '30': MenubarModelUsage[]; '90': MenubarModelUsage[] };
  /** Footnote describing which devices the scope covers. */
  note: string;
}

export interface MenubarPlan {
  sourceId: string;
  name: string;
  label: string;
  value: string;
  sub: string;
  fraction: number;
}

export interface MenubarUsage {
  plans: MenubarPlan[];
  /** ISO dates (YYYY-MM-DD), oldest first, ending today. */
  days: string[];
  scopes: Record<MenubarUsageScope, MenubarUsageScopeData>;
}

export interface MenubarManageRow {
  id: string;
  logoSvg: string;
  title: string;
  subtitle: string;
  value: string;
  hidden: boolean;
}

export interface MenubarStrings {
  [key: string]: string;
}

export interface MenubarView {
  /** BCP 47 locale for dates and numbers. */
  locale: string;
  /** Symbol of the usage ledger currency: "$" on Global, "¥" in mainland China. */
  moneySymbol: string;
  strings: MenubarStrings;
  /** Text after the menu bar icon for each mode; the active one is `settings.statusText`. */
  statusTextByMode: Record<MenubarStatusTextMode, string | null>;
  updatedAtMs: number | null;
  headlinePrimary: string;
  headlineSecondary: string | null;
  /** The second line is about sources running low or resetting, so it carries the warning mark. */
  headlineAlert: boolean;
  sources: MenubarSourceCell[];
  details: Record<string, MenubarDetail>;
  taskSummary: string;
  tasks: MenubarTask[];
  activities?: MenubarTaskActivity[];
  attentionCount?: number;
  usage: MenubarUsage;
  manage: MenubarManageRow[];
  settings: MenubarSettings;
  /**
   * Set until an authenticated node connection is available.
   * The panel then shows only the prompt and the icon carries no text.
   */
  gate?: MenubarGate;
}

export type MenubarGate = 'connection';

/** Messages the helper sends to main. */
export type MenubarHelperMessage =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'panel'; open: boolean }
  | { type: 'refresh' }
  | { type: 'retry-settings' }
  | { type: 'open-app' }
  | { type: 'open-session'; sessionId: string }
  | { type: 'detail-action'; sourceId: string; actionId?: string }
  | { type: 'open-provider-settings' }
  | { type: 'open-devices' }
  | { type: 'settings'; patch: MenubarSettingsPatch };

export interface QuotaTrayFrame {
  readonly revision: number;
  readonly view: MenubarView;
  readonly pinned?: boolean;
}
export type QuotaTrayAction = Exclude<MenubarHelperMessage, { type: "ready" | "panel" | "error" }>
  | { type: "painted"; height: number } | { type: "dismiss" } | { type: "pin" };

export interface MenubarState {
  /** macOS 14 or later; the helper relies on SwiftUI APIs introduced in Sonoma. */
  available: boolean;
  enabled: boolean;
  settings: MenubarSettings;
  /** A bounded native start/restart failed; an explicit enable retries it. */
  error?: 'helper';
}

export interface DesktopMenubarSnapshot {
  readonly ownerId: string;
  readonly revision: string;
  readonly view: MenubarView;
  /** Private presentation aliases from this exact authenticated renderer snapshot. */
  readonly sourcePreferenceAliases?: readonly MenubarSourcePreferenceAlias[];
}

export type DesktopMenubarAction =
  | { readonly type: 'refresh' | 'open-provider-settings' | 'open-devices' | 'low-alert' }
  | { readonly type: 'open-session' | 'new-task'; readonly id: string };

/** Darwin 23 is macOS 14 Sonoma. */
export function isMenubarSupportedPlatform(platform: string, osRelease: string): boolean {
  if (platform !== 'darwin') return false;
  const major = Number.parseInt(osRelease.split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 23;
}
