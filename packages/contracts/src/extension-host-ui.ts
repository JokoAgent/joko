export const EXTENSION_HOST_UI_PERMISSION = "extension-host-ui";
export const EXTENSION_HOST_UI_CONTEXT_PERMISSION = "extension-host-ui-context";
export const EXTENSION_COMPOSER_PET_PERMISSION = "extension-composer-pet";

export const EXTENSION_HOST_UI_POSITIONS = [
  "composer.header",
  "composer.toolbar",
  "session.header",
  "session.menu",
  "window.titlebar",
  "workdir.menu",
  "message.actions",
  "message.menu",
  "turn.footer",
  "message.body",
  "tool.body",
  "settings.section",
  "statusbar",
  "statusbar.trailing",
  "sidebar.navigation",
  "sidebar.section"
] as const;

export type ExtensionHostUiPosition = typeof EXTENSION_HOST_UI_POSITIONS[number];

export type ExtensionHostUiPlacement = { readonly kind: "contribution" | "command" | "page"; readonly id: string }
  | { readonly kind: "composerPet" };

export function isExtensionHostUiPosition(value: unknown): value is ExtensionHostUiPosition {
  return EXTENSION_HOST_UI_POSITIONS.some(position => position === value);
}

export function isExtensionHostUiId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/u.test(value)
    && value !== "constructor" && value !== "prototype";
}
export function isExtensionTaskPageId(value: unknown): value is string {
  return typeof value === "string" && /^plugin-page-[0-9a-f]{64}$/u.test(value);
}

const shortcutModifiers = ["mod", "meta", "ctrl", "alt", "shift"] as const;
type ShortcutModifier = typeof shortcutModifiers[number];

export function parseExtensionHostUiShortcut(value: unknown): { code: string; modifiers: readonly ShortcutModifier[] } | undefined {
  if (typeof value !== "string" || value.length > 128 || /[\r\n]/u.test(value)) return undefined;
  const parts = value.trim().split("+").map(part => part.trim());
  const key = parts.pop() ?? "";
  const modifiers = parts.map(label => shortcutModifiers.find(modifier => modifier === label.toLowerCase()));
  if (modifiers.some(modifier => modifier === undefined) || new Set(modifiers).size !== modifiers.length
    || modifiers.includes("mod") && (modifiers.includes("ctrl") || modifiers.includes("meta"))) return undefined;
  const code = /^[a-z]$/iu.test(key) ? "Key" + key.toUpperCase() : /^\d$/u.test(key) ? "Digit" + key
    : /^(Key[A-Z]|Digit[0-9]|F(?:[1-9]|1\d|2[0-4])|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Enter|Space|Backquote|BracketLeft|BracketRight|Backslash|Quote|Semicolon|Comma|Period|Slash|Minus|Equal)$/u.test(key)
      ? key : undefined;
  if (!code || !modifiers.some(modifier => modifier !== "shift") && !/^F\d+$/u.test(code)) return undefined;
  return { code, modifiers: modifiers as ShortcutModifier[] };
}
