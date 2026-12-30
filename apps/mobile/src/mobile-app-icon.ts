import { Platform } from "react-native";

const names = { default: null, night: "JokoNight", compact: "JokoCompact", portrait: "JokoPortrait" } as const;
export type MobileAppIcon = keyof typeof names;
const choices = Object.keys(names) as MobileAppIcon[];

export interface MobileAppIconBinding {
  read(): Promise<{ readonly current: string | null; readonly available: readonly string[]; readonly dark: boolean }>;
  select(name: string | null): Promise<void>;
}

export interface MobileAppIconState {
  readonly current: MobileAppIcon;
  readonly choices: readonly MobileAppIcon[];
  readonly darkArtwork: boolean;
}

export function mobileAppIconBinding(): MobileAppIconBinding | undefined {
  if (Platform.OS !== "ios") return;
  try {
    const { requireOptionalNativeModule } = require("expo") as typeof import("expo");
    return requireOptionalNativeModule<MobileAppIconBinding>("JokoAppIcon") ?? undefined;
  } catch { return; }
}

export async function readMobileAppIcon(binding: MobileAppIconBinding): Promise<MobileAppIconState | undefined> {
  try {
    const state = await binding.read();
    if (!Array.isArray(state.available)) return;
    const available = choices.filter(key => names[key] === null || state.available.includes(names[key]));
    if (available.length < 2) return;
    const current = available.find(key => names[key] === state.current);
    if (!current) return;
    return { current, choices: available, darkArtwork: state.dark === true };
  } catch { return; }
}

export async function selectMobileAppIcon(binding: MobileAppIconBinding, choice: MobileAppIcon, state: MobileAppIconState) {
  if (!state.choices.includes(choice) || !Object.hasOwn(names, choice)) throw new Error("Unavailable Home Screen icon.");
  if (choice !== state.current) await binding.select(names[choice]);
}
