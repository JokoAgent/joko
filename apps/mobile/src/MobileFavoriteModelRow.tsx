import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { Alert, Keyboard, Platform, Pressable } from "react-native";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";

/** A normal press always opens the configuration. A quick action may only
 * mutate the original favorite, even if a native menu outlives the row. */
export function MobileFavoriteModelRow({ menu, locale, ...props }: ComponentProps<typeof Pressable> & {
  readonly menu?: { readonly identity: string; readonly saved: boolean; readonly toggle: () => void } | undefined;
  readonly locale: MobileSupportedLocale;
}) {
  const active = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = undefined;
    return () => { active.current = undefined; };
  }, [menu?.identity, menu?.saved, props.disabled]);
  if (!menu || props.disabled) return <Pressable {...props} />;
  const label = mobileMessage(locale, menu.saved ? "controls.removeFavorite" : "controls.addFavorite");
  const open = () => {
    if (active.current) return;
    const request = Symbol();
    active.current = request;
    const release = () => {
      if (active.current !== request) return false;
      active.current = undefined;
      return true;
    };
    if (Platform.OS === "ios") Keyboard.dismiss();
    Alert.alert(props.accessibilityLabel ?? mobileMessage(locale, "common.model"), undefined, [
      { text: mobileMessage(locale, "common.cancel"), style: "cancel", onPress: release },
      { text: label, onPress: () => { if (release()) menu.toggle(); } }
    ], { cancelable: true, onDismiss: release });
  };
  return <Pressable {...props} onLongPress={open}
    accessibilityActions={[{ name: "favorite", label }]}
    onAccessibilityAction={event => { if (event.nativeEvent.actionName === "favorite") open(); }} />;
}
