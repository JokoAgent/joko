import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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

export function MobilePartnerGroupAvatarSettings({ m, colors, busy, refreshing, avatar, picture, revision, update }: {
  m: ReturnType<typeof partnerGroupMessages>; colors: MobilePartnersColors; busy: boolean; avatar?: string; picture: ReactNode;
  revision: bigint | undefined; refreshing?: boolean;
  update(value: PartnerGroupAvatarSelection["value"], signal: AbortSignal): Promise<void>;
}) {
  const pending = useRef<AbortController | undefined>(undefined);
  const [preparing, setPreparing] = useState(false), [error, setError] = useState(false);
  const [picked, setPicked] = useState<{ controller: AbortController; revision: bigint; jpeg: Uint8Array }>();
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const finish = (controller: AbortController, failed: boolean) => {
    if (pending.current !== controller || controller.signal.aborted) return;
    pending.current = undefined;
    setPreparing(false); setError(failed);
  };
  // The system picker may return before the paired host has reconnected. Only
  // the mounted original group can consume this image, once, at its seen revision.
  useEffect(() => {
    if (!picked || picked.controller.signal.aborted) return;
    const timer = setTimeout(() => {
      setPicked(undefined);
      finish(picked.controller, true);
    }, 20_000);
    return () => clearTimeout(timer);
  }, [picked]);
  useEffect(() => {
    if (!picked || busy || refreshing || picked.controller.signal.aborted || pending.current !== picked.controller) return;
    const { controller, jpeg } = picked;
    setPicked(undefined);
    if (revision !== picked.revision) { finish(controller, true); return; }
    void update({ case: "jpeg", value: jpeg }, controller.signal).then(
      () => finish(controller, false), () => finish(controller, true));
  }, [picked, busy, refreshing, revision, update]);
  const change = async (reset: boolean) => {
    if (busy || pending.current || revision === undefined) return;
    const controller = new AbortController(); pending.current = controller;
    setPreparing(true); setError(false);
    try {
      if (reset) await update({ case: "reset", value: true }, controller.signal);
      else {
        const photo = await pickMobilePartnerPhoto(controller.signal, partnerGroupAvatarPhoto);
        controller.signal.throwIfAborted();
        if (photo) {
          setPicked({ controller, revision, jpeg: base64Decode(photo.base64) });
          return;
        }
      }
      finish(controller, false);
    } catch { finish(controller, true); }
  };
  const disabled = busy || preparing || revision === undefined;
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
