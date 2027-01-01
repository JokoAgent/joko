import { lazy, Suspense, type ComponentType } from "react";
import { Image, Platform, StyleSheet, View } from "react-native";
import { Image as ExpoImage } from "expo-image";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MobileWallpaperScene } from "./MobileWallpaperScene";
import { useReducedMotion } from "./MobileDrawer";
import {
  defaultWallpaperAppearance,
  normalizeWallpaperBlur,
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
  const blur = normalizeWallpaperBlur(appearance.blur);
  const video = typeof file !== "string" && dynamic && !reduced ? file.videoUri : undefined;
  const androidStill = Platform.OS === "android" && typeof file !== "string" && !video;
  // Map the 0–20 control to the Android image transform's 0–25 radius.
  const radius = Math.round(blur * 25 / 20);
  // The original poster is already durable. For a sharp still, decode that
  // file again after a restart instead of a recompressed Glide resource.
  const cachePolicy = radius === 0 ? "memory" : "memory-disk";
  const tint = Math.floor(255 * (blur / 20) * (dark ? 0.69 : 0.78)) / 255;
  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, styles.clip]}
    >
      {typeof file === "string" ? <MobileWallpaperScene preset={file} moving={dynamic && !reduced} blur={blur} /> : androidStill ? <ExpoImage
        testID="wallpaper.image"
        accessible={false}
        source={{ uri: file.imageUri }}
        allowDownscaling
        contentFit="cover"
        contentPosition="center"
        cachePolicy={cachePolicy}
        transition={0}
        blurRadius={radius || undefined}
        style={StyleSheet.absoluteFill}
      /> : <Image
        testID="wallpaper.image"
        source={{ uri: file.imageUri }}
        resizeMode="cover"
        blurRadius={blur > 0 ? blur : undefined}
        style={StyleSheet.absoluteFill}
      />}
      {androidStill && tint > 0 && (
        <View testID="wallpaper.staticBlurTint" style={[StyleSheet.absoluteFill, { backgroundColor: fill, opacity: tint }]} />
      )}
      {video && (
        <View
          testID="wallpaper.video"
          style={[StyleSheet.absoluteFill, blur > 0 ? { filter: [{ blur }] } : null]}
        >
          <Suspense fallback={null}>
            <Motion key={video} uri={video} />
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
