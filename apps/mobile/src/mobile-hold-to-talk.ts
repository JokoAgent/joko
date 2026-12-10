import type { MobileComposerDraft } from "./mobile-composer-document";
import type { MobileComposerRichInputTheme } from "./mobile-composer-rich-input-html";
import type { MobileSupportedLocale } from "./mobile-locale-preference";

export type MobileHoldAction = "send" | "edit" | "restore";
export interface MobileHoldToTalkProps {
  readonly ownerKey: string;
  readonly enabled: boolean;
  readonly locale: MobileSupportedLocale;
  readonly theme: MobileComposerRichInputTheme;
  readonly onText: (action: MobileHoldAction, text: string) => void;
  readonly onError: (message: string) => void;
  readonly onAvailabilityChange: (ready: boolean) => void;
}

export function emptyHoldToTalkDraft(draft: MobileComposerDraft): boolean {
  return draft.text.length === 0 && draft.mentions.length === 0 && draft.attachments.length === 0
    && draft.slashCommands.length === 0 && draft.atoms.length === 0;
}

export function settleMobileHoldToTalk(payload: unknown, props: MobileHoldToTalkProps, foreground: boolean): void {
  if (!payload || typeof payload !== "object" || !("kind" in payload)) return;
  const zh = props.locale === "zh-CN";
  switch (payload.kind) {
    case "send":
    case "edit":
    case "interrupted": {
      if (!("text" in payload) || typeof payload.text !== "string" || !payload.text.trim()) return;
      const action = payload.kind === "interrupted" || !props.enabled || !foreground ? "restore" : payload.kind;
      props.onText(action, payload.text.trim());
      break;
    }
    case "empty":
      props.onError(zh ? "没有听清，请再试一次。" : "No speech was recognized. Try again.");
      break;
    case "failed":
      if ("reason" in payload && payload.reason === "micDenied") {
        props.onError(zh ? "请在系统设置中允许 Joko 使用麦克风。" : "Allow Joko to use the microphone in Settings.");
      } else if ("reason" in payload && payload.reason === "unsupported") {
        props.onError(zh ? "此设备不支持当前语言的本地听写。" : "On-device dictation is unavailable for this language.");
      } else {
        props.onError(zh ? "听写失败，请重试。" : "Dictation failed. Try again.");
      }
      break;
  }
}
