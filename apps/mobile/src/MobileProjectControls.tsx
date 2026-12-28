import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobileTaskTagColors } from "./MobileTaskTags";

export interface ProjectControls {
  readonly colors: MobileTaskTagColors;
  readonly locale: MobileSupportedLocale;
}

export function projectText(locale: MobileSupportedLocale) {
  return (en: string, zh: string) => locale === "zh-CN" ? zh : en;
}

export function ProjectButton({ colors, label, onPress, children, primary, disabled, selected, wide, warning }: {
  readonly colors: MobileTaskTagColors;
  readonly label: string;
  readonly onPress: () => void;
  readonly children?: ReactNode;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly wide?: boolean;
  readonly warning?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, selected }}
    disabled={disabled} onPress={onPress} style={({ pressed }) => [profileStyles.button, wide && { flexGrow: 1 }, {
      borderColor: selected || primary ? colors.accent : colors.border, opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      backgroundColor: primary ? colors.accent : selected ? colors.brandBackground : colors.surface }]}>
    {children ?? <Text style={{ color: primary ? mobileAccentInk : warning ? colors.negative : colors.ink, fontWeight: "600" }}>{label}</Text>}
  </Pressable>;
}

export const profileStyles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  panel: { padding: 12, borderWidth: 1, borderRadius: mobileRadius.panel, gap: 12 },
  section: { gap: 10 },
  heading: { fontWeight: "600", fontSize: 16 },
  field: { borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 10, paddingVertical: 8, minHeight: 44, fontSize: 16 },
  button: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 10,
    borderWidth: 1, borderRadius: mobileRadius.control, flexShrink: 1 },
  detail: { fontSize: 13, lineHeight: 19 },
  fill: { flex: 1, minWidth: 0 }
});
