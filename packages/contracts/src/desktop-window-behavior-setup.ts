import { SetupDesktopWindowCloseSetting_Choice as Choice, type SetupDesktopWindowBehaviorSetting } from "./gen/joko/v1/settings_pb.js";

type CloseBehavior = "quit" | "tray" | "minimize" | null;
export const desktopWindowSetupFields = ["swallowActivationClick", "windowsCloseBehavior", "linuxCloseBehavior"] as const;

export function desktopCloseBehaviorChoice(behavior: CloseBehavior): Choice {
  switch (behavior) {
    case null: return Choice.ASK;
    case "quit": return Choice.QUIT;
    case "tray": return Choice.TRAY;
    case "minimize": return Choice.MINIMIZE;
  }
}

function closeBehavior(choice: Choice | undefined, platform: "win32" | "linux"): CloseBehavior {
  if (choice === Choice.ASK) return null;
  if (choice === Choice.QUIT) return "quit";
  if (choice === Choice.TRAY && platform === "win32") return "tray";
  if (choice === Choice.MINIMIZE && platform === "linux") return "minimize";
  throw new TypeError("The chosen close behavior is unavailable on this platform.");
}

export function desktopWindowSetupPatch(value: SetupDesktopWindowBehaviorSetting) {
  const patch: { swallowActivationClick?: boolean; windowsCloseBehavior?: CloseBehavior; linuxCloseBehavior?: CloseBehavior } = {};
  if (value.swallowActivationClick) {
    if (value.swallowActivationClick.enabled === undefined) throw new TypeError("Choose an explicit activation-click setting.");
    patch.swallowActivationClick = value.swallowActivationClick.enabled;
  }
  if (value.windowsCloseBehavior) patch.windowsCloseBehavior = closeBehavior(value.windowsCloseBehavior.choice, "win32");
  if (value.linuxCloseBehavior) {
    if (value.swallowActivationClick || value.windowsCloseBehavior) throw new TypeError("Choose settings for one destination platform.");
    patch.linuxCloseBehavior = closeBehavior(value.linuxCloseBehavior.choice, "linux");
  }
  if (!Object.keys(patch).length) throw new TypeError("Choose at least one window setting.");
  return patch;
}
