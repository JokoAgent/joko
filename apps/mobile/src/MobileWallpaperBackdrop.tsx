import { lazy, Suspense, type ComponentType } from "react";
import { Image, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useReducedMotion } from "./MobileDrawer";
import {
  defaultWallpaperAppearance,
  wallpaperReadingFill,
  wallpaperScrimOpacity,
  type CustomWallpaper,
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
  file: CustomWallpaper;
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
  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={StyleSheet.absoluteFill}
    >
      <Image
        source={{ uri: file.imageUri }}
        resizeMode="cover"
        blurRadius={appearance.blur > 0 ? appearance.blur : undefined}
        style={StyleSheet.absoluteFill}
      />
      {dynamic && !reduced && file.videoUri && (
        <Suspense fallback={null}>
          <Motion key={file.videoUri} uri={file.videoUri} />
        </Suspense>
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
