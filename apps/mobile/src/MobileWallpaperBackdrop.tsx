import { lazy, Suspense, type ComponentType } from "react";
import { Image, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MobileWallpaperScene } from "./MobileWallpaperScene";
import { useReducedMotion } from "./MobileDrawer";
import {
  defaultWallpaperAppearance,
  wallpaperReadingFill,
  wallpaperScrimOpacity,
  type CustomWallpaper,
  type MobileWallpaperPreset,
  type WallpaperAppearance,
} from "./mobile-wallpaper";

const Motion = lazy<ComponentType<{ uri: string }>>(() =>
  import("./MobileWallpaperMotion").catch(() => ({ default: () => null })));

export function MobileWallpaperBackdrop({
  file,
  dynamic,
  fill,
  dark,
  appearance = defaultWallpaperAppearance,
}: {
  file: CustomWallpaper | MobileWallpaperPreset;
  dynamic: boolean;
  fill: string;
  dark: boolean;
  appearance?: WallpaperAppearance;
}) {
  const reduced = useReducedMotion(true);
  const { top } = useSafeAreaInsets();
  const scrimOpacity = wallpaperScrimOpacity(appearance, dark);
  const statusBarFill = wallpaperReadingFill(fill, dark, appearance);
  if (scrimOpacity >= 1) {
    return (
      <View
        testID="wallpaper.scrim"
        pointerEvents="none"
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[StyleSheet.absoluteFill, { backgroundColor: fill }]}
      />
    );
  }
  const blur = appearance.blur > 0 ? appearance.blur : 0;
  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, styles.clip]}
    >
      {typeof file === "string" ? <MobileWallpaperScene preset={file} moving={dynamic && !reduced} blur={blur} /> : <Image
        testID="wallpaper.image"
        source={{ uri: file.imageUri }}
        resizeMode="cover"
        blurRadius={blur > 0 ? blur : undefined}
        style={StyleSheet.absoluteFill}
      />}
      {typeof file !== "string" && dynamic && !reduced && file.videoUri && (
        <View
          testID="wallpaper.video"
          style={[StyleSheet.absoluteFill, blur > 0 ? { filter: [{ blur }] } : null]}
        >
          <Suspense fallback={null}>
            <Motion key={file.videoUri} uri={file.videoUri} />
          </Suspense>
        </View>
      )}
      <View
        testID="wallpaper.scrim"
        style={[StyleSheet.absoluteFill, { backgroundColor: fill, opacity: scrimOpacity }]}
      />
      {top > 0 && (
        <View
          testID="wallpaper.statusBar"
          style={{ position: "absolute", top: 0, left: 0, right: 0, height: top, backgroundColor: statusBarFill }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
});
