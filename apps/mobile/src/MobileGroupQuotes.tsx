import { useLayoutEffect, useRef, useState } from "react";
import { AppState, Pressable, ScrollView, Text, View } from "react-native";
import { clipGroupSelection, groupQuoteCopy, type GroupQuote } from "@joko/contracts";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { MobileQuoteSelectionSheet } from "./MobileQuoteSelectionSheet";

interface Appearance {
  colors: MobilePartnersColors;
  locale: MobileSupportedLocale;
}

export function MobileCopyGroupMessage({ text, colors, locale }: Appearance & { text: string }) {
  const [receipt, setReceipt] = useState<{ text: string; copied: boolean }>();
  const pending = useRef<object | undefined>(undefined);
  useLayoutEffect(() => () => { pending.current = undefined; }, [text]);
  const labels = groupQuoteCopy(locale);
  if (!text.trim()) return null;
  const copy = async () => {
    if (AppState.currentState !== "active") return;
    const request = pending.current = {};
    try {
      const clipboard = await import("expo-clipboard");
      if (pending.current !== request || AppState.currentState !== "active") return;
      const copied = await clipboard.setStringAsync(text);
      if (pending.current === request) setReceipt({ text, copied });
    }
    catch { if (pending.current === request) setReceipt({ text, copied: false }); }
  };
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={labels.copy} onPress={() => { void copy(); }}
      style={{ minHeight: 44, paddingHorizontal: 8, justifyContent: "center" }}>
      <Text style={{ color: colors.muted }}>{labels.copy}</Text>
    </Pressable>
    {receipt?.text === text && <Text accessibilityLiveRegion="polite" style={{ color: receipt.copied ? colors.muted : colors.negative }}>
      {receipt.copied ? labels.copied : labels.copyFailed}
    </Text>}
  </View>;
}

export function MobileGroupQuoteAction({ text, author, colors, locale, onQuote }: Appearance & {
  text: string; author: string; onQuote(quote: GroupQuote): void;
}) {
  const [source, setSource] = useState<GroupQuote>();
  if (!text.trim()) return null;
  const label = groupQuoteCopy(locale).add;
  const current = source && source.text === text && source.author === author;
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => setSource({ text, author })}
      style={{ minHeight: 44, paddingHorizontal: 8, justifyContent: "center" }}>
      <Text style={{ color: colors.muted }}>{label}</Text>
    </Pressable>
    {current && <MobileQuoteSelectionSheet lease={source} colors={colors} locale={locale} busy={false} clipOverflow
      onClose={() => setSource(undefined)} onAdd={({ start, end }) => {
        setSource(undefined);
        if (AppState.currentState !== "active" || Math.min(start, end) < 0 || Math.max(start, end) > text.length) return;
        const selected = clipGroupSelection(text.slice(Math.min(start, end), Math.max(start, end)));
        if (selected.trim()) onQuote({ author, text: selected });
      }} />}
  </>;
}

function Excerpt({ quote, colors, locale, remove, disabled }: Appearance & {
  quote: GroupQuote; remove?: () => void; disabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return <View style={{ flexDirection: "row", alignItems: "flex-start", borderLeftColor: colors.accent,
    borderLeftWidth: 2, paddingHorizontal: 10, backgroundColor: colors.surface }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)}
      style={{ flexShrink: 1, paddingVertical: 6, minHeight: 44 }}>
      <Text numberOfLines={1} style={{ color: colors.muted, fontWeight: "600" }}>{quote.author}</Text>
      <Text numberOfLines={expanded ? undefined : 2} style={{ color: colors.ink }}>{quote.text}</Text>
    </Pressable>
    {remove && <Pressable accessibilityRole="button" disabled={disabled} accessibilityLabel={groupQuoteCopy(locale).remove + " · " + quote.author}
      onPress={remove} style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: colors.ink, fontSize: 20 }}>×</Text>
    </Pressable>}
  </View>;
}

export function MobileGroupQuotes({ quotes, remove, ...appearance }: Appearance & {
  quotes: readonly GroupQuote[]; disabled?: boolean; remove?: (index: number) => void;
}) {
  if (!quotes.length) return null;
  const list = <View style={{ gap: 6, maxWidth: "100%" }}>{quotes.map((quote, index) =>
    <Excerpt key={JSON.stringify([index, quote.author, quote.text])} quote={quote}
      remove={remove && (() => remove(index))} {...appearance} />)}</View>;
  return remove ? <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ maxHeight: 144 }}>{list}</ScrollView> : list;
}
