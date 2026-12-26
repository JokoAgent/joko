import { useReducer, useState } from "react";
import { FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { SvgXml } from "react-native-svg";
import {
  decodePartnerPortrait, editPartnerPortrait, openPortraitEditor, partnerPinSvg, partnerPortraitMessages, portraitChoices,
  portraitLooks, portraitSwatch, portraitTabs, shufflePortraitEditor, visiblePortraitFields, type PortraitTab
} from "@joko/contracts";
import { MobilePartnerAvatar } from "./MobilePartnerAvatar";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileRadius } from "./mobile-surface-style";

export function MobilePartnerPortraitSheet({ preset, locale, colors, onApply, onCancel }: {
  readonly preset?: string;
  readonly locale: MobileSupportedLocale;
  readonly colors: MobilePartnersColors;
  readonly onApply: (id: string) => void;
  readonly onCancel: () => void;
}) {
  const [state, dispatch] = useReducer(editPartnerPortrait, preset, openPortraitEditor);
  const [zoom, setZoom] = useState<boolean>();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const available = Math.max(100, Math.min(640, width - insets.left - insets.right) - 32);
  const viewHeight = height - insets.top - insets.bottom;
  const size = Math.floor(Math.min((available - 12) / 2, Math.max(72, viewHeight * 0.21), 216));
  const large = Math.floor(Math.min(available, Math.max(size, viewHeight - 108)));
  const m = partnerPortraitMessages(locale);
  const value = decodePartnerPortrait(state.id)!;
  const current = portraitLooks.find(look => look.id === state.id);
  const choose = (id: string) => dispatch({ type: "look", id });
  const close = () => zoom === undefined ? onCancel() : setZoom(undefined);
  const text = { color: colors.ink };
  const button = (selected: boolean) => [styles.button, {
    backgroundColor: selected ? colors.brandBackground : colors.surface,
    borderColor: selected ? colors.accent : colors.border
  }];
  const action = (label: string, press: () => void, selected = false, disabled = false) => (
    <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected, disabled }}
      disabled={disabled} onPress={press} style={[...button(selected), disabled && styles.disabled]}>
      <Text style={text}>{label}</Text>
    </Pressable>
  );
  const previews = <View style={styles.pair}>{[false, true].map(closeUp => {
    const label = closeUp ? m.closeUp : m.portrait;
    return <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} onPress={() => setZoom(closeUp)} style={styles.pose}>
      <MobilePartnerAvatar preset={state.id} colors={colors} size={size} closeUp={closeUp} />
      <Text style={{ color: colors.muted }}>{label}</Text>
    </Pressable>;
  })}</View>;
  return <Modal visible animationType="slide" onRequestClose={close}>
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      {zoom !== undefined ? <Pressable style={styles.large} onPress={close} accessibilityRole="button" accessibilityLabel={m.cancel}>
        <MobilePartnerAvatar preset={state.id} colors={colors} closeUp={zoom} size={large} />
        <Text style={text}>{m.cancel}</Text>
      </Pressable> : <View style={styles.sheet}>
        <View style={styles.spread}>
          {action(m.cancel, onCancel)}
          <Text style={[styles.title, text]} accessibilityRole="header">{m.title}</Text>
          {action(m.apply, () => onApply(state.id), true)}
        </View>
        {viewHeight >= 580 && previews}
        <ScrollView contentContainerStyle={styles.body}>
          {viewHeight < 580 && previews}
          <View style={styles.spread}>
            <Text style={[styles.label, text]}>{current ? m.name(current) : m.custom}</Text>
            {action(m.shuffle, () => choose(shufflePortraitEditor(state)))}
          </View>
          <Text style={{ color: colors.muted }}>{m.looks}</Text>
          <FlatList horizontal initialNumToRender={5} windowSize={3} data={portraitLooks} extraData={state.id}
            keyExtractor={item => item.id} contentContainerStyle={styles.strip}
            renderItem={({ item }) => <Pressable accessibilityRole="button" accessibilityLabel={m.name(item)}
              accessibilityState={{ selected: item.id === state.id }} onPress={() => choose(item.id)} style={button(item.id === state.id)}>
              <MobilePartnerAvatar preset={item.id} colors={colors} size={48} />
              <Text style={text}>{m.name(item)}</Text>
            </Pressable>} />
          <View style={styles.row}>
            {action(m.undo, () => dispatch({ type: "undo" }), false, !state.history.length)}
            {action(m.reset, () => dispatch({ type: "reset" }))}
          </View>
          <View style={styles.row}>{(Object.keys(portraitTabs) as PortraitTab[]).map(tab =>
            action(m.tabs[tab], () => dispatch({ type: "tab", tab }), tab === state.tab))}</View>
          <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{m.note(value)}</Text>
          {visiblePortraitFields(state.tab, value).map(field => {
            const locked = state.locked.has(field);
            const title = m.fields[field];
            return <View key={field} style={[styles.field, { borderColor: colors.border }]}>
              <View style={styles.spread}>
                <Text style={[styles.label, text]}>{title} · {m.choice(field, value[field])}</Text>
                <Pressable accessibilityLabel={m.lock + " " + title} accessibilityRole="button"
                  accessibilityState={{ selected: locked }} onPress={() => dispatch({ type: "lock", field })} style={button(locked)}>
                  <Text style={text}>{locked ? m.locked : m.lock}</Text>
                </Pressable>
              </View>
              <View style={styles.row}>{portraitChoices[field].map(choice => {
                const swatch = portraitSwatch(field, choice);
                const pin = field === "left" || field === "right" ? partnerPinSvg(choice) : undefined;
                const label = m.choice(field, choice);
                const checked = value[field] === choice;
                return <Pressable key={choice} accessibilityRole="radio" accessibilityLabel={title + " · " + label}
                  accessibilityState={{ checked }} onPress={() => dispatch({ type: "choose", field, choice })} style={button(checked)}>
                  {swatch ? <View style={[styles.swatch, { backgroundColor: swatch, borderColor: colors.border }]} />
                    : pin ? <SvgXml xml={pin} width={30} height={30} /> : <Text style={text}>{label}</Text>}
                </Pressable>;
              })}</View>
            </View>;
          })}
        </ScrollView>
      </View>}
    </SafeAreaView>
  </Modal>;
}

const styles = StyleSheet.create({
  safe: { flex: 1, alignItems: "center" },
  sheet: { flex: 1, width: "100%", maxWidth: 640, paddingHorizontal: 16, paddingTop: 8, gap: 12 },
  body: { paddingBottom: 28, gap: 10 },
  spread: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  pair: { flexDirection: "row", justifyContent: "center", gap: 12 },
  pose: { alignItems: "center", gap: 4 },
  large: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16 },
  strip: { gap: 8 },
  title: { flexShrink: 1, fontWeight: "700", fontSize: 16, textAlign: "center" },
  label: { flex: 1, fontWeight: "600", fontSize: 15 },
  field: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10, gap: 6 },
  button: { minWidth: 44, minHeight: 44, borderRadius: mobileRadius.control, borderWidth: 1.5, gap: 4,
    paddingHorizontal: 7, paddingVertical: 6, alignItems: "center", justifyContent: "center" },
  swatch: { width: 26, height: 26, borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control },
  disabled: { opacity: 0.45 }
});
