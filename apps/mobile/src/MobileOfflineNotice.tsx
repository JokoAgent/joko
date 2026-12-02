import { StyleSheet, Text, View } from "react-native";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import { mobileOfflineAgeLabel } from "./mobile-offline-cache";
import { mobileRadius } from "./mobile-surface-style";
import { MobileCautionStrip } from "./MobileCautionStrip";

export interface MobileOfflineNoticeProps {
  readonly cachedAt: number;
  readonly now?: number;
  readonly locale: MobileSupportedLocale;
  readonly colors: {
    readonly surface: string;
    readonly border: string;
    readonly muted: string;
    readonly negative: string;
    readonly warning?: string;
  };
}

export function MobileOfflineNotice({ cachedAt, now = Date.now(), locale, colors }: MobileOfflineNoticeProps) {
  const age = mobileOfflineAgeLabel(cachedAt, now, locale);
  const tone = colors.warning ?? colors.negative;
  return <View accessibilityRole="alert" accessibilityLiveRegion="polite"
    style={[styles.notice, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <MobileCautionStrip color={tone} />
    <View style={[styles.dot, { backgroundColor: tone }]} />
    <Text style={[styles.text, { color: colors.muted }]}>
      {mobileMessage(locale, "offline.taskReadOnly", { age })}
    </Text>
  </View>;
}

const styles = StyleSheet.create({
  notice: {
    borderWidth: 1,
    borderRadius: mobileRadius.panel,
    marginHorizontal: 12,
    marginTop: 8,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingTop: 12,
    paddingBottom: 8,
    overflow: "hidden",
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  dot: { width: 8, height: 8, borderRadius: mobileRadius.pip },
  text: { flex: 1, fontSize: 12, lineHeight: 17 }
});
