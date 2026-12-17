import type { RendererAppShortcuts } from "@joko/contracts";
import { APP_SHORTCUT_DEFINITIONS, appShortcutCombosEqual, isAppShortcutAvailableOnPlatform, isAppShortcutId,
  isPartnerShortcutId, normalizeAppShortcutCombo, validateAppShortcutCombo, type AppShortcutOverrides, type AppShortcutPlatform } from "./app-shortcuts.js";

// Run the same ordered merge for the preview and the final preference-store transaction.
// A binding accepted earlier in this batch already occupies its key when checking the next one.
export function mergeSetupAppShortcuts(source: RendererAppShortcuts, platform: AppShortcutPlatform | undefined, current: AppShortcutOverrides) {
  const next = { ...current };
  const accepted: RendererAppShortcuts["entries"][number][] = [];
  const rows = source.entries.map(entry => {
    const { action, combo } = entry;
    if (!isAppShortcutId(action) || platform !== source.platform || !isAppShortcutAvailableOnPlatform(action, platform)
      || !isPartnerShortcutId(action) && !APP_SHORTCUT_DEFINITIONS[action].rebindable) return { entry, status: "unavailable" as const };
    const saved = current[action];
    if (saved !== undefined) {
      const same = saved === null || combo === null ? saved === combo : appShortcutCombosEqual(saved, combo);
      return { entry, saved, status: same ? "same" as const : "keep" as const };
    }
    if (combo && (!normalizeAppShortcutCombo(combo) || validateAppShortcutCombo(action, combo, next, platform))) {
      return { entry, status: "unavailable" as const };
    }
    next[action] = combo;
    accepted.push(entry);
    return { entry, status: "ready" as const };
  });
  return { rows, accepted, next };
}
