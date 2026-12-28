import { isSystemReservedShortcut } from "./keyboard-reserved.js";

/**
 * Application shortcut registry for executable Joko Web actions.
 *
 * Defaults and user overrides share one normalized representation based on
 * KeyboardEvent.code so shortcuts remain independent of the active keyboard layout.
 * Missing overrides inherit the registry default; null explicitly disables
 * the action. Server-local OS actions and actions for which the current typed
 * Web contract has no executable operation are deliberately absent.
 */
export const APP_SHORTCUT_IDS = [
  "new-maker",
  "search-tasks",
  "toggle-inbox",
  "session-prev",
  "session-next",
  "session-next-attention",
  "toggle-sidebar",
  "toggle-right-sidebar",
  "cycle-permission-mode",
  "open-model-picker",
  "toggle-plan-mode",
  "toggle-fast-mode",
  "increase-reasoning-effort",
  "decrease-reasoning-effort",
  "close-tab-or-window",
  "session-history-back",
  "session-history-forward",
  "right-tab-prev",
  "right-tab-next",
  "open-terminal",
  "toggle-review-tab",
  "open-file-browser",
  "switch-split-pane",
  "open-browser-tab",
  "archive-or-complete-task",
  "snooze-task",
  "edit-task-tags",
  "delete-task",
  "toggle-task-pin",
  "rename-task",
  "toggle-task-mute",
  "copy-session-link",
  "fork-task",
  "copy-conversation-markdown",
  "open-task-new-window",
  "focus-composer",
  "capture-region",
  "away-guard",
  "open-settings",
  "command-palette",
  "command-palette-commands",
  "shortcut-cheatsheet",
  "find-in-page",
  "search-in-project",
  "save-file",
  "zoom-in",
  "zoom-out",
  "zoom-reset",
  "browser-focus-url",
  "browser-back",
  "browser-forward",
  "browser-reload",
  "switch-session-1",
  "switch-session-2",
  "switch-session-3",
  "switch-session-4",
  "switch-session-5",
  "switch-session-6",
  "switch-session-7",
  "switch-session-8",
  "switch-session-9"
] as const;

export const PARTNER_SHORTCUT_PREFIX = "open-partner:" as const;
export type BuiltInAppShortcutId = (typeof APP_SHORTCUT_IDS)[number];
export type PartnerShortcutId = `${typeof PARTNER_SHORTCUT_PREFIX}${string}`;
const PARTNER_SHORTCUT_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;

export function partnerShortcutId(partnerId: string): PartnerShortcutId {
  return `${PARTNER_SHORTCUT_PREFIX}${partnerId}`;
}

export function isPartnerShortcutId(value: unknown): value is PartnerShortcutId {
  return typeof value === "string"
    && value.startsWith(PARTNER_SHORTCUT_PREFIX)
    && PARTNER_SHORTCUT_ID_PATTERN.test(value.slice(PARTNER_SHORTCUT_PREFIX.length));
}

export function partnerIdFromShortcut(id: PartnerShortcutId): string {
  return id.slice(PARTNER_SHORTCUT_PREFIX.length);
}

export const SWITCH_SESSION_SHORTCUT_IDS = [
  "switch-session-1",
  "switch-session-2",
  "switch-session-3",
  "switch-session-4",
  "switch-session-5",
  "switch-session-6",
  "switch-session-7",
  "switch-session-8",
  "switch-session-9"
] as const satisfies readonly BuiltInAppShortcutId[];

export type AppShortcutId = BuiltInAppShortcutId | PartnerShortcutId;
export type AppShortcutPlatform = "darwin" | "win32" | "linux";
export type AppShortcutScope = "app" | "workdir-doc" | "browser" | "composer";

export interface AppShortcutCombo {
  readonly code: string;
  readonly key?: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}

export type AppShortcutOverrideValue = AppShortcutCombo | null;
export type AppShortcutOverrides = Partial<Record<AppShortcutId, AppShortcutOverrideValue>>;

export interface AppShortcutDefinition {
  readonly id: BuiltInAppShortcutId;
  readonly scope: AppShortcutScope;
  readonly labelKey: `settings.shortcuts.items.${BuiltInAppShortcutId}.label`;
  readonly descriptionKey: `settings.shortcuts.items.${BuiltInAppShortcutId}.description`;
  readonly rebindable: boolean;
  readonly hiddenInSettings?: boolean;
  readonly menuBacked?: boolean;
  /** Convenience defaults yield to an explicit user binding. */
  readonly yieldsToUserBindings?: boolean;
  readonly platforms?: readonly AppShortcutPlatform[];
  readonly defaultCombos: (platform: AppShortcutPlatform) => readonly AppShortcutCombo[];
}

const APP_SHORTCUT_ID_SET = new Set<string>(APP_SHORTCUT_IDS);
const MODIFIER_CODES = new Set([
  "AltLeft",
  "AltRight",
  "ControlLeft",
  "ControlRight",
  "MetaLeft",
  "MetaRight",
  "ShiftLeft",
  "ShiftRight",
  "Fn",
  "FnLock",
  "CapsLock"
]);

const CORE_SHORTCUT_DEFINITIONS: readonly AppShortcutDefinition[] = [
  definition("new-maker", "app", (platform) => [modCombo("KeyN", platform)], { menuBacked: true }),
  definition("search-tasks", "app", () => []),
  definition("toggle-inbox", "app", (platform) => [modCombo("KeyI", platform)], { yieldsToUserBindings: true }),
  definition("session-prev", "app", () => [combo("ArrowUp", { alt: true })], { yieldsToUserBindings: true }),
  definition("session-next", "app", () => [combo("ArrowDown", { alt: true })], { yieldsToUserBindings: true }),
  definition("session-next-attention", "app", (platform) => [modCombo("KeyU", platform)], { yieldsToUserBindings: true }),
  definition("toggle-sidebar", "app", (platform) => [modCombo("KeyB", platform)]),
  definition("toggle-right-sidebar", "app", platform => [modCombo("KeyB", platform, { shift: true })], { yieldsToUserBindings: true }),
  definition("cycle-permission-mode", "composer", () => [combo("Tab", { shift: true })]),
  definition("open-model-picker", "app", (platform) => [modCombo("Period", platform)], { yieldsToUserBindings: true }),
  definition("toggle-plan-mode", "app", () => []),
  definition("toggle-fast-mode", "app", () => []),
  definition("increase-reasoning-effort", "app", () => []),
  definition("decrease-reasoning-effort", "app", () => []),
  definition("close-tab-or-window", "app", (platform) => [modCombo("KeyW", platform)], {
    rebindable: false,
    hiddenInSettings: true
  }),
  definition("session-history-back", "app", (platform) => [modCombo("BracketLeft", platform)]),
  definition("session-history-forward", "app", (platform) => [modCombo("BracketRight", platform)]),
  definition("right-tab-prev", "app", (platform) => platform === "darwin"
    ? [combo("BracketLeft", { meta: true, shift: true }), combo("Tab", { ctrl: true, shift: true })]
    : [combo("PageUp", { ctrl: true }), combo("Tab", { ctrl: true, shift: true })]),
  definition("right-tab-next", "app", (platform) => platform === "darwin"
    ? [combo("BracketRight", { meta: true, shift: true }), combo("Tab", { ctrl: true })]
    : [combo("PageDown", { ctrl: true }), combo("Tab", { ctrl: true })]),
  definition("open-terminal", "app", () => [combo("Backquote", { ctrl: true })]),
  definition("toggle-review-tab", "app", (platform) => [modCombo("KeyD", platform)], { yieldsToUserBindings: true }),
  definition("open-file-browser", "app", (platform) => [modCombo("KeyO", platform)], { yieldsToUserBindings: true }),
  definition("switch-split-pane", "app", () => []),
  definition("open-browser-tab", "app", () => []),
  definition("archive-or-complete-task", "app", (platform) => [modCombo("KeyE", platform)], { yieldsToUserBindings: true }),
  definition("snooze-task", "app", (platform) => [modCombo("KeyH", platform, { shift: true })], { yieldsToUserBindings: true }),
  definition("edit-task-tags", "app", (platform) => [modCombo("KeyT", platform)], { yieldsToUserBindings: true }),
  definition("delete-task", "app", (platform) => [modCombo("Backspace", platform, { shift: true })], { yieldsToUserBindings: true }),
  definition("toggle-task-pin", "app", () => []),
  definition("rename-task", "app", () => []),
  definition("toggle-task-mute", "app", () => []),
  definition("copy-session-link", "app", () => []),
  definition("fork-task", "app", () => []),
  definition("copy-conversation-markdown", "app", () => []),
  definition("open-task-new-window", "app", () => []),
  definition("focus-composer", "app", platform => [modCombo("KeyJ", platform)], { yieldsToUserBindings: true }),
  definition("capture-region", "app", (platform) => [combo("KeyA", platform === "darwin"
    ? { ctrl: true, shift: true } : { alt: true, shift: true })], { menuBacked: true, platforms: ["darwin", "win32", "linux"] }),
  definition("away-guard", "app", () => [combo("KeyL", { ctrl: true, shift: true })], {
    platforms: ["darwin"],
    yieldsToUserBindings: true
  }),
  definition("open-settings", "app", () => [combo("Comma", { meta: true })], {
    hiddenInSettings: true,
    menuBacked: true,
    platforms: ["darwin"]
  }),
  definition("command-palette", "app", platform => [modCombo("KeyK", platform, { shift: true })], { yieldsToUserBindings: true }),
  definition("command-palette-commands", "app", platform => [modCombo("KeyP", platform, { shift: true })], { yieldsToUserBindings: true }),
  definition("shortcut-cheatsheet", "app", (platform) => [modCombo("Slash", platform)], { yieldsToUserBindings: true }),
  definition("find-in-page", "app", (platform) => [modCombo("KeyF", platform)]),
  definition("search-in-project", "workdir-doc", (platform) => [modCombo("KeyF", platform, { shift: true })]),
  definition("save-file", "workdir-doc", (platform) => [modCombo("KeyS", platform)], {
    hiddenInSettings: true
  }),
  // macOS delegates these three defaults to native menu roles. The renderer
  // registry therefore owns them only on Windows and Linux.
  definition("zoom-in", "app", () => [
    combo("Equal", { ctrl: true }),
    combo("Equal", { ctrl: true, shift: true }),
    combo("NumpadAdd", { ctrl: true })
  ], { platforms: ["win32", "linux"] }),
  definition("zoom-out", "app", () => [
    combo("Minus", { ctrl: true }),
    combo("NumpadSubtract", { ctrl: true })
  ], { platforms: ["win32", "linux"] }),
  definition("zoom-reset", "app", () => [
    combo("Digit0", { ctrl: true }),
    combo("Numpad0", { ctrl: true })
  ], { platforms: ["win32", "linux"] }),
  definition("browser-focus-url", "browser", (platform) => [modCombo("KeyL", platform)]),
  definition("browser-back", "browser", () => [combo("ArrowLeft", { alt: true })]),
  definition("browser-forward", "browser", () => [combo("ArrowRight", { alt: true })]),
  definition("browser-reload", "browser", (platform) => [modCombo("KeyR", platform), combo("F5")])
];

const SESSION_SHORTCUT_DEFINITIONS: readonly AppShortcutDefinition[] = SWITCH_SESSION_SHORTCUT_IDS.map(
  (id, index) => definition(id, "app", (platform) => [modCombo(`Digit${index + 1}`, platform)], {
    hiddenInSettings: true,
    yieldsToUserBindings: true
  })
);

/** Settings presentation order, excluding documented actions that cannot execute here. */
export const APP_SHORTCUT_DEFINITION_LIST: readonly AppShortcutDefinition[] = [
  ...CORE_SHORTCUT_DEFINITIONS,
  ...SESSION_SHORTCUT_DEFINITIONS
];

export const APP_SHORTCUT_DEFINITIONS: Readonly<Record<BuiltInAppShortcutId, AppShortcutDefinition>> = Object.fromEntries(
  APP_SHORTCUT_DEFINITION_LIST.map((definitionValue) => [definitionValue.id, definitionValue])
) as Readonly<Record<BuiltInAppShortcutId, AppShortcutDefinition>>;

export function visibleAppShortcutDefinitions(
  platform: AppShortcutPlatform = currentAppShortcutPlatform()
): readonly AppShortcutDefinition[] {
  return APP_SHORTCUT_DEFINITION_LIST.filter((definitionValue) =>
    definitionValue.hiddenInSettings !== true && isAppShortcutAvailableOnPlatform(definitionValue.id, platform));
}

export function isAppShortcutId(value: unknown): value is AppShortcutId {
  return typeof value === "string" && (APP_SHORTCUT_ID_SET.has(value) || isPartnerShortcutId(value));
}

export function isAppShortcutAvailableOnPlatform(id: AppShortcutId, platform: AppShortcutPlatform): boolean {
  if (isPartnerShortcutId(id)) return true;
  if (platform === "linux" && id === "capture-region") {
    return typeof window !== "undefined" && window.jokoDesktop?.platform === "linux" && window.jokoDesktop.regionCapture !== undefined;
  }
  const platforms = APP_SHORTCUT_DEFINITIONS[id].platforms;
  return platforms === undefined || platforms.includes(platform);
}

export function normalizeAppShortcutCombo(value: unknown): AppShortcutCombo | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["code"] !== "string" || candidate["code"].trim() === "" || MODIFIER_CODES.has(candidate["code"])) {
    return undefined;
  }
  return {
    code: candidate["code"],
    ...(typeof candidate["key"] === "string" ? { key: candidate["key"] } : {}),
    meta: Boolean(candidate["meta"]),
    ctrl: Boolean(candidate["ctrl"]),
    alt: Boolean(candidate["alt"]),
    shift: Boolean(candidate["shift"])
  };
}

/** Select only known, structurally valid, rebindable persisted overrides. */
export function normalizeAppShortcutOverrides(
  value: unknown,
  platform: AppShortcutPlatform = currentAppShortcutPlatform()
): AppShortcutOverrides {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const normalized: AppShortcutOverrides = {};
  for (const [id, override] of Object.entries(value as Record<string, unknown>)) {
    if (!isAppShortcutId(id)) continue;
    if (!isPartnerShortcutId(id)) {
      const definitionValue = APP_SHORTCUT_DEFINITIONS[id];
      if (!definitionValue.rebindable || !isAppShortcutAvailableOnPlatform(id, platform)) continue;
    }
    if (override === null) {
      normalized[id] = null;
      continue;
    }
    const normalizedCombo = normalizeAppShortcutCombo(override);
    if (normalizedCombo === undefined || !isAppShortcutComboBindable(normalizedCombo)
      || collidesWithNonRebindableDefault(normalizedCombo, platform)) continue;
    normalized[id] = normalizedCombo;
  }
  return normalized;
}

/** Return a new override map. undefined restores the registry default. */
export function withAppShortcutOverride(
  overrides: AppShortcutOverrides,
  id: AppShortcutId,
  value: AppShortcutOverrideValue | undefined,
  platform: AppShortcutPlatform = currentAppShortcutPlatform()
): AppShortcutOverrides {
  const isPartner = isPartnerShortcutId(id);
  const definitionValue = isPartner ? undefined : APP_SHORTCUT_DEFINITIONS[id];
  if ((!isPartner && !definitionValue!.rebindable) || !isAppShortcutAvailableOnPlatform(id, platform)) {
    throw new Error("The application shortcut cannot be changed on this platform.");
  }
  const next = { ...overrides };
  if (value === undefined) {
    delete next[id];
    return next;
  }
  if (value === null) {
    next[id] = null;
    return next;
  }
  const normalized = normalizeAppShortcutCombo(value);
  if (normalized === undefined || !isAppShortcutComboBindable(normalized)
    || isSystemReservedShortcut(normalized, platform)
    || collidesWithNonRebindableDefault(normalized, platform)) {
    throw new Error("The application shortcut combination is invalid.");
  }
  if (definitionValue?.menuBacked === true && platform === "darwin"
    && comboToElectronAccelerator(normalized, platform) === null) {
    throw new Error("The application shortcut cannot be expressed as a macOS menu accelerator.");
  }
  if (findAppShortcutConflict(id, normalized, overrides, platform) !== null) {
    throw new Error("The application shortcut combination conflicts with another action.");
  }
  next[id] = normalized;
  return next;
}

export function effectiveAppShortcutCombos(
  id: AppShortcutId,
  overrides: AppShortcutOverrides | undefined,
  platform: AppShortcutPlatform = currentAppShortcutPlatform()
): readonly AppShortcutCombo[] {
  if (!isAppShortcutAvailableOnPlatform(id, platform)) return [];
  const override = overrides?.[id];
  if (override === null) return [];
  const x11Capture = id === "capture-region" && platform === "linux";
  if (override !== undefined && !x11Capture) return [override];
  if (isPartnerShortcutId(id)) return [];
  const definitionValue = APP_SHORTCUT_DEFINITIONS[id];
  const defaults = override ? [override] : definitionValue.defaultCombos(platform);
  if (!x11Capture && definitionValue.yieldsToUserBindings !== true) return defaults;
  return defaults.filter((defaultCombo) => {
    for (const otherDefinition of APP_SHORTCUT_DEFINITION_LIST) {
      if (otherDefinition.id === id || !appShortcutScopesOverlap(definitionValue.scope, otherDefinition.scope)
        || !isAppShortcutAvailableOnPlatform(otherDefinition.id, platform)) continue;
      const otherOverride = overrides?.[otherDefinition.id];
      if (otherOverride !== undefined && otherOverride !== null && appShortcutCombosEqual(defaultCombo, otherOverride)) return false;
    }
    if (overrides !== undefined && appShortcutScopesOverlap(definitionValue.scope, "app")) {
      for (const [otherId, otherOverride] of Object.entries(overrides)) {
        if (!isPartnerShortcutId(otherId) || otherOverride === undefined || otherOverride === null) continue;
        if (appShortcutCombosEqual(defaultCombo, otherOverride)) return false;
      }
    }
    return true;
  });
}

export function getAppShortcutDefinition(id: BuiltInAppShortcutId): AppShortcutDefinition {
  return APP_SHORTCUT_DEFINITIONS[id];
}

export function matchesAppShortcutEvent(
  event: Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  comboValue: AppShortcutCombo
): boolean {
  return event.code === comboValue.code
    && event.metaKey === comboValue.meta
    && event.ctrlKey === comboValue.ctrl
    && event.altKey === comboValue.alt
    && event.shiftKey === comboValue.shift;
}

export function eventMatchesAppShortcut(
  id: AppShortcutId,
  event: Pick<KeyboardEvent,
    "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "defaultPrevented"
  >,
  overrides: AppShortcutOverrides | undefined,
  platform: AppShortcutPlatform = currentAppShortcutPlatform()
): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing) return false;
  return effectiveAppShortcutCombos(id, overrides, platform).some((comboValue) => matchesAppShortcutEvent(event, comboValue));
}

export function currentAppShortcutPlatform(platform = desktopOrNavigatorPlatform()): AppShortcutPlatform {
  if (/mac|iphone|ipad|ipod|darwin/iu.test(platform)) return "darwin";
  if (/win/iu.test(platform)) return "win32";
  return "linux";
}

function desktopOrNavigatorPlatform(): string {
  if (typeof window !== "undefined" && typeof window.jokoDesktop?.platform === "string") return window.jokoDesktop.platform;
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

function definition(
  id: BuiltInAppShortcutId,
  scope: AppShortcutScope,
  defaultCombos: AppShortcutDefinition["defaultCombos"],
  options: Partial<Pick<AppShortcutDefinition, "rebindable" | "hiddenInSettings" | "menuBacked" | "yieldsToUserBindings" | "platforms">> = {}
): AppShortcutDefinition {
  return {
    id,
    scope,
    labelKey: `settings.shortcuts.items.${id}.label`,
    descriptionKey: `settings.shortcuts.items.${id}.description`,
    rebindable: true,
    defaultCombos,
    ...options
  };
}

function combo(
  code: string,
  modifiers: Partial<Pick<AppShortcutCombo, "meta" | "ctrl" | "alt" | "shift">> = {}
): AppShortcutCombo {
  return {
    code,
    meta: false,
    ctrl: false,
    alt: false,
    shift: false,
    ...modifiers
  };
}

function modCombo(
  code: string,
  platform: AppShortcutPlatform,
  extra: Partial<Pick<AppShortcutCombo, "meta" | "ctrl" | "alt" | "shift">> = {}
): AppShortcutCombo {
  return combo(code, {
    meta: platform === "darwin",
    ctrl: platform !== "darwin",
    ...extra
  });
}

const DISPLAY_KEY_LABELS: Readonly<Record<string, string>> = {
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  Space: "Space",
  Tab: "Tab",
  Enter: "Enter",
  Escape: "Esc",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PgUp",
  PageDown: "PgDn",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  NumpadAdd: "Num +",
  NumpadSubtract: "Num -",
  Numpad0: "Num 0"
};

const ELECTRON_ACCELERATOR_KEY_BY_CODE: Readonly<Record<string, string>> = {
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  Space: "Space",
  Tab: "Tab",
  Enter: "Enter",
  Escape: "Esc",
  Backspace: "Backspace",
  Delete: "Delete",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right"
};

/** Returns null when a physical-key combo has no safe Electron spelling. */
export function comboToElectronAccelerator(
  comboValue: AppShortcutCombo,
  platform: AppShortcutPlatform
): string | null {
  const letter = comboValue.code.match(/^Key([A-Z])$/)?.[1];
  const digit = comboValue.code.match(/^Digit([0-9])$/)?.[1];
  const key = letter
    ?? digit
    ?? (/^F([1-9]|1[0-9]|2[0-4])$/.test(comboValue.code) ? comboValue.code : undefined)
    ?? ELECTRON_ACCELERATOR_KEY_BY_CODE[comboValue.code];
  if (key === undefined) return null;
  const parts: string[] = [];
  if (comboValue.ctrl) parts.push("Ctrl");
  if (comboValue.alt) parts.push("Alt");
  if (comboValue.shift) parts.push("Shift");
  if (comboValue.meta) parts.push(platform === "darwin" ? "Command" : "Super");
  parts.push(key);
  return parts.join("+");
}

/** Cross-platform label for a physical-key shortcut. */
export interface ShortcutKeyToken {
  readonly id: string;
  readonly label: string;
}

/** Structured physical keycap tokens for rendering individual <kbd> keycaps. */
export function tokenizeAppShortcutCombo(
  comboValue: AppShortcutCombo,
  platform: AppShortcutPlatform
): readonly ShortcutKeyToken[] {
  const keyLabel = displayKeyForCode(comboValue.code, comboValue.key);
  const tokens: ShortcutKeyToken[] = [];
  if (platform === "darwin") {
    if (comboValue.ctrl) tokens.push({ id: "ctrl", label: "⌃" });
    if (comboValue.alt) tokens.push({ id: "alt", label: "⌥" });
    if (comboValue.shift) tokens.push({ id: "shift", label: "⇧" });
    if (comboValue.meta) tokens.push({ id: "meta", label: "⌘" });
  } else {
    if (comboValue.ctrl) tokens.push({ id: "ctrl", label: "Ctrl" });
    if (comboValue.alt) tokens.push({ id: "alt", label: "Alt" });
    if (comboValue.shift) tokens.push({ id: "shift", label: "Shift" });
    if (comboValue.meta) tokens.push({ id: "meta", label: "Meta" });
  }
  tokens.push({ id: comboValue.code, label: keyLabel });
  return tokens;
}

const MODIFIER_SEARCH_ALIASES: Readonly<Record<string, readonly string[]>> = {
  ctrl: ["ctrl", "control", "⌃"],
  alt: ["alt", "opt", "option", "⌥"],
  shift: ["shift", "⇧"],
  meta: ["meta", "cmd", "command", "win", "super", "⌘"]
};

export function matchesAppShortcutComboQuery(
  comboValue: AppShortcutCombo,
  queryTokens: readonly string[],
  platform: AppShortcutPlatform
): boolean {
  if (queryTokens.length === 0) return true;
  const comboTokens = tokenizeAppShortcutCombo(comboValue, platform);
  const searchable = comboTokens.map((token) => {
    const aliases = MODIFIER_SEARCH_ALIASES[token.id];
    if (aliases !== undefined) return aliases;
    return [token.label.toLocaleLowerCase(), token.id.toLocaleLowerCase(), token.id.replace(/^(?:Key|Digit)/u, "").toLocaleLowerCase()];
  });
  return queryTokens.every((term) => searchable.some((candidates) => candidates.some((candidate) => candidate === term || (term.length >= 2 && candidate.includes(term)))));
}

export function matchesAppShortcutSearch(options: {
  readonly label: string;
  readonly description: string;
  readonly combos: readonly AppShortcutCombo[];
  readonly platform: AppShortcutPlatform;
  readonly query: string;
}): boolean {
  const normalized = options.query.trim().toLocaleLowerCase();
  if (normalized.length === 0) return true;
  const haystack = `${options.label} ${options.description}`.toLocaleLowerCase();
  const textTerms = normalized.split(/\s+/u).filter(Boolean);
  if (textTerms.every((term) => haystack.includes(term))) return true;
  const comboTerms = normalized.split(/[\s+/]+/u).filter(Boolean);
  // A trailing slash can itself be the physical key (Ctrl+/ or ⌘/), not a separator.
  if (normalized.endsWith("/")) comboTerms.push("slash");
  return options.combos.some((comboValue) => matchesAppShortcutComboQuery(comboValue, comboTerms, options.platform)
    || formatAppShortcutCombo(comboValue, options.platform).toLocaleLowerCase().includes(normalized));
}

export function formatAppShortcutCombo(comboValue: AppShortcutCombo, platform: AppShortcutPlatform): string {
  const keyLabel = displayKeyForCode(comboValue.code, comboValue.key);
  if (platform === "darwin") {
    const parts: string[] = [];
    if (comboValue.ctrl) parts.push("⌃");
    if (comboValue.alt) parts.push("⌥");
    if (comboValue.shift) parts.push("⇧");
    if (comboValue.meta) parts.push("⌘");
    parts.push(keyLabel);
    return parts.join("");
  }
  const parts: string[] = [];
  if (comboValue.ctrl) parts.push("Ctrl");
  if (comboValue.alt) parts.push("Alt");
  if (comboValue.shift) parts.push("Shift");
  if (comboValue.meta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}

function displayKeyForCode(code: string, key?: string): string {
  const explicit = DISPLAY_KEY_LABELS[code];
  if (explicit !== undefined) return explicit;
  const letter = code.match(/^Key([A-Z])$/)?.[1];
  if (letter !== undefined) return letter;
  const digit = code.match(/^Digit([0-9])$/)?.[1];
  if (digit !== undefined) return digit;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (key !== undefined && key.length === 1 && key !== " ") return key.toUpperCase();
  return key ?? code;
}

/** Pure modifier events keep recording active until a main key is pressed. */
export function createAppShortcutComboFromEvent(event: Pick<KeyboardEvent,
  "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>): AppShortcutCombo | null {
  if (event.code === "" || MODIFIER_CODES.has(event.code)) return null;
  return {
    code: event.code,
    key: event.key,
    meta: event.metaKey,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey
  };
}

const SHIFT_ONLY_ALLOWED_CODES = /^(Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F([1-9]|1[0-9]|2[0-4]))$/;

/** Bare-key bindings are limited to F1-F24 or Shift plus a non-printing key. */
export function isAppShortcutComboBindable(comboValue: AppShortcutCombo): boolean {
  if (comboValue.meta || comboValue.ctrl || comboValue.alt) return true;
  if (comboValue.shift) return SHIFT_ONLY_ALLOWED_CODES.test(comboValue.code);
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(comboValue.code);
}

export function appShortcutCombosEqual(a: AppShortcutCombo, b: AppShortcutCombo): boolean {
  return a.code === b.code
    && a.meta === b.meta
    && a.ctrl === b.ctrl
    && a.alt === b.alt
    && a.shift === b.shift;
}

const OVERLAPPING_SCOPE_PAIRS = new Set(["browser:workdir-doc", "composer:workdir-doc"]);

export function appShortcutScopesOverlap(a: AppShortcutScope, b: AppShortcutScope): boolean {
  if (a === "app" || b === "app" || a === b) return true;
  return OVERLAPPING_SCOPE_PAIRS.has([a, b].sort().join(":"));
}

export function findAppShortcutConflict(
  id: AppShortcutId,
  comboValue: AppShortcutCombo,
  overrides: AppShortcutOverrides,
  platform: AppShortcutPlatform
): AppShortcutId | null {
  const selfScope: AppShortcutScope = isPartnerShortcutId(id) ? "app" : APP_SHORTCUT_DEFINITIONS[id].scope;
  for (const otherDefinition of APP_SHORTCUT_DEFINITION_LIST) {
    if (otherDefinition.id === id || !isAppShortcutAvailableOnPlatform(otherDefinition.id, platform)) continue;
    if (!appShortcutScopesOverlap(selfScope, otherDefinition.scope)) continue;
    if ((otherDefinition.yieldsToUserBindings === true || platform === "linux" && otherDefinition.id === "capture-region")
      && overrides[otherDefinition.id] === undefined) continue;
    if (effectiveAppShortcutCombos(otherDefinition.id, overrides, platform).some((candidate) => appShortcutCombosEqual(candidate, comboValue))) {
      return otherDefinition.id;
    }
  }
  if (appShortcutScopesOverlap(selfScope, "app")) {
    for (const [otherId, otherOverride] of Object.entries(overrides)) {
      if (otherId === id || !isPartnerShortcutId(otherId) || otherOverride === undefined || otherOverride === null) continue;
      if (appShortcutCombosEqual(otherOverride, comboValue)) return otherId;
    }
  }
  return null;
}

export type AppShortcutValidationIssue =
  | { readonly kind: "not-bindable" }
  | { readonly kind: "system-reserved" }
  | { readonly kind: "menu-inexpressible" }
  | { readonly kind: "conflict"; readonly conflictingId: AppShortcutId };

/** Shared preflight used by recording UI; null means the combo may be saved. */
export function validateAppShortcutCombo(
  id: AppShortcutId,
  comboValue: AppShortcutCombo,
  overrides: AppShortcutOverrides,
  platform: AppShortcutPlatform
): AppShortcutValidationIssue | null {
  if (!isAppShortcutComboBindable(comboValue)) return { kind: "not-bindable" };
  if (isSystemReservedShortcut(comboValue, platform)) return { kind: "system-reserved" };
  if (collidesWithNonRebindableDefault(comboValue, platform)) return { kind: "system-reserved" };
  if (!isPartnerShortcutId(id) && APP_SHORTCUT_DEFINITIONS[id].menuBacked === true && platform === "darwin"
    && comboToElectronAccelerator(comboValue, platform) === null) return { kind: "menu-inexpressible" };
  const conflictingId = findAppShortcutConflict(id, comboValue, overrides, platform);
  return conflictingId === null ? null : { kind: "conflict", conflictingId };
}

function collidesWithNonRebindableDefault(comboValue: AppShortcutCombo, platform: AppShortcutPlatform): boolean {
  return APP_SHORTCUT_DEFINITION_LIST.some((definitionValue) =>
    !definitionValue.rebindable
    && isAppShortcutAvailableOnPlatform(definitionValue.id, platform)
    && definitionValue.defaultCombos(platform).some((candidate) => appShortcutCombosEqual(candidate, comboValue)));
}
