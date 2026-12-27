import { useEffect, useRef, useState } from "react";
import { Pressable, Text } from "react-native";
import type { MobileClient } from "./mobile-client";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";

type Transport = NonNullable<ReturnType<MobileClient["taskPluginContinuationTransport"]>>;
type Offer = NonNullable<Awaited<ReturnType<Transport["read"]>>>;

/** The parent keys this component by the authenticated task and failed input. */
export function MobilePluginGroupContinuation({ transport, disabled, colors, locale }: {
  transport: Transport; disabled: boolean; colors: { ink: string; negative: string }; locale: MobileSupportedLocale;
}) {
  const [offer, setOffer] = useState<Offer>(), [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false), active = useRef<AbortController | undefined>(undefined);
  const { ownerKey } = transport;
  useEffect(() => {
    const request = new AbortController();
    active.current = request;
    void transport.read(request.signal).then(choice => {
      if (!request.signal.aborted) setOffer(choice);
    }).catch(() => undefined);
    return () => { request.abort(); };
  }, [ownerKey]);
  if (failed) return <Text accessibilityRole="alert" style={{ color: colors.negative }}>{mobileMessage(locale, "models.pluginContinueError")}</Text>;
  if (!offer) return null;
  const confirm = async () => {
    const request = active.current;
    if (!request || request.signal.aborted || disabled || busy) return;
    active.current = undefined; setBusy(true);
    const completed = await offer.confirm().catch(() => false);
    if (!request.signal.aborted) { setFailed(!completed); setOffer(undefined); }
  };
  return <Pressable accessibilityRole="button" disabled={disabled || busy} onPress={() => void confirm()}
    style={{ paddingVertical: 10, paddingHorizontal: 12, opacity: disabled || busy ? 0.5 : 1 }}>
    <Text style={{ color: colors.ink }}>{mobileMessage(locale, "models.pluginContinue", { member: offer.label })}</Text>
  </Pressable>;
}
