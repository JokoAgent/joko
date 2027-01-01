import { BellOff } from "lucide-react-native";
import { Text, View } from "react-native";
import { partnerNetworkMessages, type PartnerNetworkIndicator } from "@joko/contracts";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileAccentInk } from "./mobile-surface-style";

export function ordinaryGroupCount(count: bigint | number): PartnerNetworkIndicator | undefined {
  return count > 0 ? { kind: "ordinary", count: BigInt(count) } : undefined;
}

export function groupCountLabel(indicator: PartnerNetworkIndicator | undefined, locale: string) {
  if (!indicator) return;
  const m = partnerNetworkMessages(locale);
  if (indicator.kind === "muted") return indicator.mode === "none" ? m.notifyNone : m.notifyMentions;
  const count = m.unreadMessages.replace("{count}", String(indicator.count));
  return indicator.kind === "mention" ? m.mentionedYou + " · " + count : count;
}

export function MobileGroupCount({ indicator, colors, locale }: {
  indicator: PartnerNetworkIndicator | undefined; colors: MobilePartnersColors; locale: string;
}) {
  if (!indicator) return null;
  const label = groupCountLabel(indicator, locale);
  if (indicator.kind === "muted") return <View accessible accessibilityLabel={label}>
    <BellOff color={colors.muted} size={16} />
  </View>;
  const mention = indicator.kind === "mention";
  return <Text testID={"group.count." + indicator.kind} accessibilityLabel={label}
    style={{ color: mention ? mobileAccentInk : colors.muted, backgroundColor: mention ? colors.accent : colors.background,
      paddingHorizontal: 5, minWidth: 20, textAlign: "center", fontSize: 12, fontWeight: "600", lineHeight: 20 }}>
    {mention && "@"}{indicator.count > 99n ? "99+" : indicator.count.toString()}
  </Text>;
}
