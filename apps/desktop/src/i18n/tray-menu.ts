export interface DesktopTrayMenuLabels {
  readonly open: string;
  readonly quit: string;
}

export function resolveDesktopTrayQuitLabels(locale: string): {
  readonly title: string;
  readonly detail: string;
  readonly cancel: string;
  readonly quit: string;
} {
  const normalized = locale.trim().toLowerCase();
  const labels = normalized === "zh" || normalized.startsWith("zh-cn") || normalized.startsWith("zh-hans")
    ? {
        title: "退出 Joko 和本地 Orchestrator？",
        detail: "退出可能中断正在运行的本机任务。",
        cancel: "取消",
        quit: "退出"
      }
    : {
        title: "Quit Joko and local Orchestrator?",
        detail: "Quitting may interrupt tasks running on this computer.",
        cancel: "Cancel",
        quit: "Quit"
      };
  return normalized !== "en-xa" ? labels : {
    title: pseudoLocalizeTrayLabel(labels.title),
    detail: pseudoLocalizeTrayLabel(labels.detail),
    cancel: pseudoLocalizeTrayLabel(labels.cancel),
    quit: pseudoLocalizeTrayLabel(labels.quit)
  };
}

export interface DesktopRemoteDesktopTrayLabels {
  readonly allow: string;
  readonly viewing: string;
  readonly controlling: string;
  readonly disconnect: string;
}

export function resolveDesktopRemoteDesktopTrayFailureLabels(locale: string): { title: string; message: string; buttons: string[] } {
  const normalized = locale.trim().toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-cn") || normalized.startsWith("zh-hans")) {
    return { title: "远程桌面", message: "Joko 无法更新远程桌面设置。", buttons: ["确定"] };
  }
  const labels = { title: "Remote Desktop", message: "Joko could not update the Remote Desktop setting.", buttons: ["OK"] };
  return normalized === "en-xa" ? {
    title: pseudoLocalizeTrayLabel(labels.title), message: pseudoLocalizeTrayLabel(labels.message), buttons: labels.buttons.map(pseudoLocalizeTrayLabel)
  } : labels;
}

export function resolveDesktopRemoteDesktopTrayLabels(
  locale: string
): DesktopRemoteDesktopTrayLabels {
  const normalized = locale.trim().toLowerCase();
  const labels = normalized === "zh" || normalized.startsWith("zh-cn") || normalized.startsWith("zh-hans")
    ? {
        allow: "允许远程桌面",
        viewing: "远程桌面：正在查看",
        controlling: "远程桌面：正在控制",
        disconnect: "断开远程桌面"
      }
    : {
        allow: "Allow Remote Desktop",
        viewing: "Remote Desktop: Viewing",
        controlling: "Remote Desktop: Controlling",
        disconnect: "Disconnect Remote Desktop"
      };
  return normalized === "en-xa"
    ? {
        allow: pseudoLocalizeTrayLabel(labels.allow),
        viewing: pseudoLocalizeTrayLabel(labels.viewing),
        controlling: pseudoLocalizeTrayLabel(labels.controlling),
        disconnect: pseudoLocalizeTrayLabel(labels.disconnect)
      }
    : labels;
}

export function resolveDesktopTrayMenuLabels(
  locale: string,
  managesLocalOrchestrator: boolean
): DesktopTrayMenuLabels {
  const normalized = locale.trim().toLowerCase();
  const labels = normalized === "zh" || normalized.startsWith("zh-cn") || normalized.startsWith("zh-hans")
    ? {
        open: "打开 Joko",
        quit: managesLocalOrchestrator ? "退出 Joko 和本地 Orchestrator" : "退出 Joko"
      }
    : {
        open: "Open Joko",
        quit: managesLocalOrchestrator ? "Quit Joko and local Orchestrator" : "Quit Joko"
      };
  return normalized === "en-xa"
    ? { open: pseudoLocalizeTrayLabel(labels.open), quit: pseudoLocalizeTrayLabel(labels.quit) }
    : labels;
}

function pseudoLocalizeTrayLabel(value: string): string {
  const accents: Readonly<Record<string, string>> = {
    a: "à", e: "ë", i: "ï", o: "õ", u: "ü",
    A: "Â", E: "Ë", I: "Ï", O: "Ö", U: "Û"
  };
  return `［${[...value].map((character) => accents[character] ?? character).join("")}··］`;
}
