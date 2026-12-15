import { requireOptionalNativeModule } from "expo";
import { requireNativeViewManager } from "expo-modules-core";
import { useEffect, useRef, useState } from "react";
import { processColor, StyleSheet, type ViewProps } from "react-native";
import { AppState } from "./mobile-app-state";
import { settleMobileHoldToTalk, type MobileHoldToTalkProps } from "./mobile-hold-to-talk";
import { detectMobileSystemLanguageTag } from "./mobile-locale-preference";
import { mobileAccentInk } from "./mobile-surface-style";

interface TargetProps extends ViewProps {
  enabled: boolean;
  locale: string;
  palette: Record<string, ReturnType<typeof processColor>>;
  strings: Record<string, string>;
  onHoldStart(): void;
  onOutcome(event: { nativeEvent: unknown }): void;
}
const native = requireOptionalNativeModule<{ availability(locale: string): Promise<string> }>("JokoHoldToTalk");
const Target = native && requireNativeViewManager<TargetProps>("JokoHoldToTalk");
const availability = new Map<string, Promise<boolean>>();
function available(locale: string): Promise<boolean> {
  if (!native) return Promise.resolve(false);
  const existing = availability.get(locale);
  if (existing) return existing;
  const request = native.availability(locale).then(result => result !== "unsupported").catch(() => {
    availability.delete(locale);
    return false;
  });
  availability.set(locale, request);
  return request;
}

const zhStrings = {
  accessibilityAction: "按住说话", releaseToSend: "松开发送", releaseToCancel: "松开取消", releaseToEdit: "松开编辑",
  secondsLeft: "剩余 {count} 秒", tapToSend: "完成后轻点发送", tapLimitReached: "已达 {count} 秒，轻点发送",
  cancel: "取消", edit: "编辑", send: "发送", listening: "正在聆听", preparing: "正在准备语音识别…"
};
const enStrings = {
  accessibilityAction: "Hold to talk", releaseToSend: "Release to send", releaseToCancel: "Release to cancel",
  releaseToEdit: "Release to edit", secondsLeft: "{count}s left", tapToSend: "Tap Send when done",
  tapLimitReached: "{count}s limit reached. Tap Send", cancel: "Cancel", edit: "Edit", send: "Send",
  listening: "Listening", preparing: "Preparing speech recognition…"
};

export function MobileComposerHoldToTalk(props: MobileHoldToTalkProps) {
  const deviceLocale = detectMobileSystemLanguageTag();
  const locale = props.locale === "en" ? (deviceLocale && /^en(?:-|$)/i.test(deviceLocale) ? deviceLocale : "en-US") : props.locale;
  const [readyLocale, setReadyLocale] = useState("");
  const recordingOwner = useRef<string | undefined>(undefined);
  useEffect(() => { props.onAvailabilityChange(readyLocale === locale); }, [locale, readyLocale, props.onAvailabilityChange]);
  useEffect(() => {
    let active = true;
    void available(locale).then(ready => { if (active) setReadyLocale(ready ? locale : ""); });
    return () => { active = false; recordingOwner.current = undefined; };
  }, [locale, props.ownerKey]);
  if (!Target || readyLocale !== locale) return null;
  const theme = props.theme;
  return <Target enabled={props.enabled} locale={locale} strings={props.locale === "zh-CN" ? zhStrings : enStrings}
    style={StyleSheet.absoluteFill} palette={{
      background: processColor(theme.background), raised: processColor(theme.background), text: processColor(theme.text),
      secondary: processColor(theme.textSecondary), border: processColor(theme.border), accent: processColor(theme.focus),
      onAccent: processColor(mobileAccentInk)
    }}
    onHoldStart={() => { recordingOwner.current = props.enabled ? props.ownerKey : undefined; }}
    onOutcome={({ nativeEvent }) => {
      const owner = recordingOwner.current;
      recordingOwner.current = undefined;
      if (owner !== props.ownerKey) return;
      if (nativeEvent && typeof nativeEvent === "object" && "reason" in nativeEvent && nativeEvent.reason === "unsupported") {
        availability.set(locale, Promise.resolve(false));
        setReadyLocale("");
      }
      settleMobileHoldToTalk(nativeEvent, props, AppState.currentState === "active");
    }} />;
}
