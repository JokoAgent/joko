import { useSyncExternalStore } from "react";
import {
  appShortcutCombosEqual, effectiveAppShortcutCombos,
  type AppShortcutCombo, type AppShortcutOverrides, type AppShortcutPlatform
} from "./app-shortcuts.js";
import { readVoiceInputPreferences, subscribeVoiceInputPreferences } from "./voice-input-preferences.js";

const noSubscription = () => () => undefined;

/** The default can be claimed by Voice Input, including from another window. */
export function useAwayGuardShortcut(
  overrides: AppShortcutOverrides,
  platform: AppShortcutPlatform
): readonly AppShortcutCombo[] {
  const combos = effectiveAppShortcutCombos("away-guard", overrides, platform);
  const candidate = overrides["away-guard"] === undefined ? combos[0] : undefined;
  const reserved = useSyncExternalStore(
    candidate ? subscribeVoiceInputPreferences : noSubscription,
    () => {
      if (!candidate) return false;
      const voice = readVoiceInputPreferences().shortcut;
      return voice !== "disabled" && !voice.fn && appShortcutCombosEqual(candidate, voice);
    },
    () => false
  );
  return reserved ? [] : combos;
}
