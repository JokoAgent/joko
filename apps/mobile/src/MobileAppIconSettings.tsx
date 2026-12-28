import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { SvgXml } from "react-native-svg";
import avatarLight from "@joko/brand-assets/avatar-light.svg";
import avatarDark from "@joko/brand-assets/avatar-dark.svg";
import { mobileConnectionAppIcon } from "./connection-artwork";
import { mobileAppIconBinding, readMobileAppIcon, selectMobileAppIcon, type MobileAppIcon, type MobileAppIconState } from "./mobile-app-icon";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { MobileSettingsColors } from "./MobileSettingsScreen";

export function MobileAppIconSettings({ foreground, colors, language }: {
  readonly foreground: boolean;
  readonly colors: MobileSettingsColors;
  readonly language: MobileSupportedLocale;
}) {
  const binding = useMemo(() => mobileAppIconBinding(), []);
  const [state, setState] = useState<MobileAppIconState>();
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const active = useRef(false);
  const pending = useRef(false);
  const request = useRef(0);

  useEffect(() => {
    if (!foreground || !binding) return;
    active.current = true;
    const id = ++request.current;
    if (!pending.current) void readMobileAppIcon(binding).then(value => {
      if (active.current && request.current === id) setState(value);
    });
    return () => { active.current = false; };
  }, [binding, foreground]);

  if (!binding || !state) return null;
  const title = mobileMessage(language, "settings.appIcon");
  const label = (icon: MobileAppIcon) => mobileMessage(language, `settings.appIcon.${icon}`);
  const select = async (choice: MobileAppIcon) => {
    if (!active.current || pending.current) return;
    setExpanded(false);
    if (choice === state.current) return;
    pending.current = true;
    ++request.current;
    setSaving(true);
    let failed = false;
    try {
      await selectMobileAppIcon(binding, choice, state);
    } catch {
      failed = true;
    }
    // UIKit's acknowledgement can straddle inactive → active. Re-read the owner
    // after that transition without issuing another icon change. A successful
    // callback alone cannot establish what the Home Screen currently displays.
    let confirmed = await readMobileAppIcon(binding);
    for (const delay of [100, 250, 500, 1000]) {
      if (failed || !active.current || (confirmed && confirmed.current !== state.current)) break;
      await new Promise(resolve => setTimeout(resolve, delay));
      if (!active.current) break;
      confirmed = await readMobileAppIcon(binding);
    }
    pending.current = false;
    if (active.current) {
      if (confirmed) setState(confirmed);
      if (failed || !confirmed || confirmed.current === state.current) {
        Alert.alert(title, mobileMessage(language, "settings.appIcon.error"));
      }
    }
    setSaving(false);
  };

  return <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
    <Pressable testID="settings.appIcon.open" disabled={saving} onPress={() => setExpanded(open => !open)}
      accessibilityRole="button" accessibilityLabel={title} accessibilityValue={{ text: label(state.current) }}
      accessibilityState={{ expanded, disabled: saving, busy: saving }} style={styles.row}>
      <Text style={[styles.label, { color: colors.ink }]}>{title}</Text>
      <Text style={{ color: colors.muted }}>{label(state.current)}</Text>
    </Pressable>
    {expanded && <View accessibilityRole="radiogroup" accessibilityLabel={title} style={styles.choices}>
      {state.choices.map(icon => {
        const dark = icon === "night" || state.darkArtwork && colors.dark === true;
        const selected = state.current === icon;
        const xml = icon === "portrait" ? dark ? avatarDark : avatarLight : mobileConnectionAppIcon(dark ? "dark" : "light");
        const size = icon === "compact" ? 36 : 48;
        return <Pressable key={icon} accessibilityRole="radio" accessibilityState={{ checked: selected, selected }}
          accessibilityLabel={label(icon)} onPress={() => void select(icon)} testID={`settings.appIcon.${icon}`} style={styles.option}>
          <View style={[styles.preview, { backgroundColor: dark ? "#0d0d0d" : "#f2f2f2",
            borderColor: selected ? colors.accent : colors.border }]}>
            <SvgXml xml={xml} width={size} height={size} preserveAspectRatio={icon === "portrait" ? "xMidYMax meet" : "xMidYMid meet"} />
          </View>
          <Text style={[styles.name, { color: selected ? colors.ink : colors.muted }]}>{label(icon)}</Text>
        </Pressable>;
      })}
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 4, paddingHorizontal: 12 },
  row: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  label: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingBottom: 12 },
  option: { minWidth: 56, alignItems: "center", gap: 5 },
  preview: { width: 52, height: 52, borderWidth: 2, borderRadius: 4, justifyContent: "center", alignItems: "center" },
  name: { fontSize: 12 }
});
