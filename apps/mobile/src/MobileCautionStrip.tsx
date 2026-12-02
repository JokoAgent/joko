import { StyleSheet, View } from "react-native";

export function MobileCautionStrip({ color }: { readonly color: string }) {
  return <View accessible={false} importantForAccessibility="no-hide-descendants" pointerEvents="none"
    style={[styles.strip, {
      experimental_backgroundImage: `linear-gradient(-45deg, transparent 25%, ${color} 25%, ${color} 50%, transparent 50%, transparent 75%, ${color} 75%)`
    }]} />;
}

const styles = StyleSheet.create({
  strip: { position: "absolute", top: 0, left: 0, right: 0, height: 4,
    experimental_backgroundSize: "16px 16px", experimental_backgroundPosition: "left top", experimental_backgroundRepeat: "repeat-x" }
});
