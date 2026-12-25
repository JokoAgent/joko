export const EXTENSION_HOST_UI_PERMISSION = "extension-host-ui";
export const EXTENSION_COMPOSER_PET_PERMISSION = "extension-composer-pet";

export const EXTENSION_HOST_UI_POSITIONS = [
  "composer.header",
  "composer.toolbar",
  "session.header",
  "statusbar",
  "statusbar.trailing",
  "sidebar.navigation"
] as const;

export type ExtensionHostUiPosition = typeof EXTENSION_HOST_UI_POSITIONS[number];

export function isExtensionHostUiPosition(value: unknown): value is ExtensionHostUiPosition {
  return EXTENSION_HOST_UI_POSITIONS.some(position => position === value);
}

export function isExtensionHostUiId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/u.test(value)
    && value !== "constructor" && value !== "prototype";
}
