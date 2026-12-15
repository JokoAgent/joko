import { useEffect, useRef, useState, type ReactNode } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { base64Decode } from "@bufbuild/protobuf/wire";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { partnerGroupAvatarPhoto, partnerGroupAvatarUri, type PartnerGroupAvatarSelection, type partnerGroupMessages } from "@joko/contracts";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { pickMobilePartnerPhoto } from "./mobile-partner-avatar";
import { mobileRadius } from "./mobile-surface-style";

export function MobilePartnerGroupAvatar({ owner, groupKey, digest, read, fallback, size = 40 }: {
  owner: object | undefined; groupKey: string; digest?: string; read(signal: AbortSignal): Promise<Uint8Array>; fallback?: ReactNode; size?: number;
}) {
  const [loaded, setLoaded] = useState<{ owner: object; key: string; uri: string }>();
  const readRef = useRef(read); readRef.current = read;
  const key = JSON.stringify([groupKey, digest]);
  useEffect(() => {
    if (!owner || !digest) return;
    const controller = new AbortController();
    void readRef.current(controller.signal).then(jpeg => {
      if (!controller.signal.aborted && bytesToHex(sha256(jpeg)) === digest) setLoaded({ owner, key, uri: partnerGroupAvatarUri(jpeg) });
    }).catch(() => undefined);
    return () => controller.abort();
  }, [owner, key, digest]);
  return digest && loaded?.owner === owner && loaded?.key === key
    ? <Image accessible={false} testID="partnerGroups.avatar.photo" source={{ uri: loaded.uri }} resizeMode="cover" style={{ width: size, height: size, borderRadius: size / 2 }} />
    : fallback ?? null;
}

export function MobilePartnerGroupAvatarSettings({ m, colors, busy, avatar, picture, update }: {
  m: ReturnType<typeof partnerGroupMessages>; colors: MobilePartnersColors; busy: boolean; avatar?: string; picture: ReactNode;
  update(value: PartnerGroupAvatarSelection["value"], signal: AbortSignal): Promise<void>;
}) {
  const pending = useRef<AbortController | undefined>(undefined);
  const [preparing, setPreparing] = useState(false), [error, setError] = useState(false);
  useEffect(() => () => pending.current?.abort(), []);
  const change = async (reset: boolean) => {
    if (busy || pending.current) return;
    const controller = new AbortController(); pending.current = controller;
    setPreparing(true); setError(false);
    try {
      if (reset) await update({ case: "reset", value: true }, controller.signal);
      else {
        const photo = await pickMobilePartnerPhoto(controller.signal, partnerGroupAvatarPhoto);
        if (photo) await update({ case: "jpeg", value: base64Decode(photo.base64) }, controller.signal);
      }
    } catch { if (!controller.signal.aborted) setError(true); }
    finally { pending.current = undefined; if (!controller.signal.aborted) setPreparing(false); }
  };
  const disabled = busy || preparing;
  const button = (label: string, reset: boolean) => <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
    onPress={() => void change(reset)} style={[styles.button, { borderColor: colors.border, opacity: disabled ? 0.45 : 1 }]}>
    <Text style={{ color: colors.ink }}>{label}</Text>
  </Pressable>;
  return <View style={styles.section}><Text style={{ color: colors.ink }}>{m.avatar}</Text><View style={styles.row}>
    {picture}{button(m.changeAvatar, false)}{avatar && button(m.resetAvatar, true)}
  </View>{error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{m.avatarFailed}</Text>}</View>;
}

const styles = StyleSheet.create({
  section: { gap: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  button: { minHeight: 44, paddingHorizontal: 12, justifyContent: "center", borderWidth: StyleSheet.hairlineWidth, borderRadius: mobileRadius.control }
});
