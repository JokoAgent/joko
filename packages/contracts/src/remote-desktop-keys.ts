/** Keep the v1 keyboard usable with hosts predating the extended_keys capability. */
const baseKeys = Object.freeze([
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map(key => `Key${key}`),
  ..."0123456789".split("").map(key => `Digit${key}`),
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
  "Enter", "Escape", "Tab", "Space", "Backspace", "Delete", "Insert", "Home", "End",
  "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "ShiftLeft",
  "ControlLeft", "AltLeft", "MetaLeft", "Minus", "Equal", "BracketLeft", "BracketRight",
  "Backslash", "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash"
]);

export const REMOTE_DESKTOP_EXTENDED_KEY_CODES = Object.freeze([
  "ShiftRight", "ControlRight", "AltRight", "MetaRight", "CapsLock"
] as const);

const allKeys = Object.freeze([...baseKeys, ...REMOTE_DESKTOP_EXTENDED_KEY_CODES]);

export function remoteDesktopKeyCodes(extendedKeys = false): readonly string[] {
  return extendedKeys === true ? allKeys : baseKeys;
}
