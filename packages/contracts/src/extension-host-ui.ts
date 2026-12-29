export const EXTENSION_HOST_UI_PERMISSION = "extension-host-ui";
export const EXTENSION_HOST_UI_CONTEXT_PERMISSION = "extension-host-ui-context";
export const EXTENSION_HOST_UI_VISIBILITY_PERMISSION = "extension-host-ui-visibility";
export const EXTENSION_REMOTE_STATUS_PERMISSION = "extension-host-ui-remote-status";
export const EXTENSION_LIVE_STATUS_PERMISSION = "extension-host-ui-live-status";
export interface ExtensionRemoteStatusOwner {
  readonly controllerDeviceId: string;
  readonly targetDeviceId: string;
  readonly relationRevision: string;
  readonly targetDeviceRevision: string;
}
export const EXTENSION_MESSAGE_ACCESS = ["read", "append", "transform"] as const;
export type ExtensionMessagePermission = typeof EXTENSION_MESSAGE_ACCESS[number];
export function extensionMessagePermission(access: ExtensionMessagePermission): string {
  return "extension-message-" + access;
}
export interface ExtensionMessageViewBinding {
  readonly target: { readonly eventId: string; readonly clientId: string; readonly sourceSha256: string };
  readonly viewId: string;
  readonly token: string;
}
export const EXTENSION_APPEARANCE_FIELDS = ["uiFont", "codeFont", "bodyFont", "reading", "wallpaper"] as const;
export type ExtensionAppearanceField = typeof EXTENSION_APPEARANCE_FIELDS[number];
export const EXTENSION_APPEARANCE_MAX_BYTES = { font: 10 * 1024 * 1024, image: 20 * 1024 * 1024, video: 100 * 1024 * 1024 } as const;
export type ExtensionAppearanceResourceKind = keyof typeof EXTENSION_APPEARANCE_MAX_BYTES;
export function isExtensionAppearanceAssetId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/u.test(value);
}
export type ExtensionAppearanceReference =
  | { kind: "asset"; id: string }
  | { kind: "library"; path: string }
  | { kind: "media"; hash: string; uri: string };

export function parseExtensionAppearanceReference(value: unknown): ExtensionAppearanceReference | undefined {
  if (typeof value !== "string" || value.length > 1024) return;
  if (value.startsWith("asset:") && isExtensionAppearanceAssetId(value.slice(6))) return { kind: "asset", id: value.slice(6) };
  const media = /^joko-media:\/\/blobs\/([0-9a-f]{64})\.[a-z0-9]+$/u.exec(value);
  if (media) return { kind: "media", hash: media[1]!, uri: value };
  if (!value.startsWith("library:")) return;
  const path = value.slice(8);
  if (!/[\\\u0000-\u001f\u007f:%?#]/u.test(path)
    && path.split("/").every(part => part && part !== "." && part !== "..")) return { kind: "library", path };
}
export function extensionAppearanceAccepts(field: string, kind: ExtensionAppearanceResourceKind): boolean {
  return kind === "font" ? field === "bodyFont" || field === "uiFont" || field === "codeFont" : field === "wallpaper";
}
export function extensionAppearancePermission(field: ExtensionAppearanceField): string {
  return "extension-appearance-" + field.toLowerCase();
}
export const EXTENSION_COMPOSER_DRAFT_PERMISSION = "extension-composer-draft";
export const EXTENSION_COMPOSER_COMPLETION_PERMISSION = "extension-composer-completion";
export const EXTENSION_COMPOSER_ATTACHMENT_PERMISSION = "extension-composer-attachment";
export const EXTENSION_COMPOSER_PET_PERMISSION = "extension-composer-pet";
export const EXTENSION_SELECTED_TEXT_LIMIT = 128_000;

export function isExtensionSelectedText(value: unknown): value is string {
  return typeof value === "string" && value.length <= EXTENSION_SELECTED_TEXT_LIMIT && !!value.trim()
    && !/[\uD800-\uDFFF]/u.test(value);
}

export const EXTENSION_HOST_UI_POSITIONS = [
  "composer.header",
  "composer.toolbar",
  "composer.completion",
  "composer.attachment",
  "session.header",
  "session.menu",
  "window.titlebar",
  "workdir.menu",
  "message.actions",
  "message.selection",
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

export type ExtensionHostUiPlacement = { readonly kind: "command" | "page"; readonly id: string }
  | { readonly kind: "contribution"; readonly id: string; readonly messageView?: ExtensionMessageViewBinding;
      readonly remoteStatus?: ExtensionRemoteStatusOwner; readonly statusSubscriptionId?: string;
      /** Populated by the service from the authenticated connection. */
      readonly statusConnectionId?: string }
  | { readonly kind: "composerPet" };

export const EXTENSION_COMPOSER_FILE_LIMIT = 64 * 1024 * 1024;
export const EXTENSION_COMPOSER_FILE_COUNT = 4;
export const EXTENSION_COMPOSER_PART_LIMIT = 256 * 1024;
export interface ExtensionComposerAccept {
  readonly extensions?: readonly string[];
  readonly mimeTypes?: readonly string[];
}
export function extensionComposerAccepts(accept: ExtensionComposerAccept, name: string, type: string): boolean {
  const lower = name.toLowerCase(), mime = type.toLowerCase().split(";")[0]!.trim();
  return !!(accept.extensions?.some(ext => lower.endsWith(ext)) || accept.mimeTypes?.some(pattern =>
    pattern === "*/*" || mime === pattern || pattern.endsWith("/*") && mime.startsWith(pattern.slice(0, -1))));
}
export function isExtensionComposerAccept(accept: ExtensionComposerAccept): boolean {
  const valid = (values: readonly string[] | undefined, pattern: RegExp) => values === undefined ||
    Array.isArray(values) && values.length > 0 && values.length <= 64 && values.every(value =>
      typeof value === "string" && value.length <= 256 && pattern.test(value));
  return !!(accept.extensions || accept.mimeTypes)
    && valid(accept.extensions, /^\.[a-z0-9][a-z0-9._+-]{0,31}$/u)
    && valid(accept.mimeTypes, /^(?:\*\/\*|[a-z0-9!#$&^_.+-]+\/(?:\*|[a-z0-9!#$&^_.+-]+))$/u);
}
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
