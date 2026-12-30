import { useEffect, useState } from "react";
import { Animated, StyleSheet, View } from "react-native";
import { SvgXml } from "react-native-svg";
import type { MobileWallpaperPreset } from "./mobile-wallpaper";

// Both the gallery and the full canvas use these local, resolution-independent layers.
const scenes: Record<MobileWallpaperPreset, readonly [string, string, string, string]> = {
  ember: ["#151515", "#422321", "#ff9800", `
    <ellipse cx="474" cy="856" rx="540" ry="578" fill="url(#light)"/>
    <path d="M-240 1015 L740 530 L740 571 L-240 1056Z" fill="#ffb13b" opacity=".27"/>
    <path d="M-240 1072 L740 588 V1200 H-240Z" fill="#17120a" opacity=".64"/>
    <circle cx="441" cy="577" r="48" fill="#ffb13b"/>`],
  aurora: ["#090909", "#1d3346", "#69c49f", `
    <ellipse cx="186" cy="533" rx="750" ry="285" fill="url(#light)" transform="rotate(-32 186 533)"/>
    <path d="M-300 470 Q88 738 253 466 T980 402 L980 520 Q641 252 348 581 T-300 624Z" fill="#b19add" opacity=".31"/>
    <path d="M-280 714 Q119 402 356 644 T932 530" stroke="#69c49f" stroke-width="8" opacity=".44" fill="none"/>`],
  tide: ["#1d3346", "#69c49f", "#f2f2f2", `
    <circle cx="378" cy="353" r="174" fill="url(#light)"/>
    <path d="M-400 697 Q-2 326 371 616 T960 534 V1200 H-400Z" fill="#79a8d3"/>
    <path d="M-400 754 Q134 344 502 743 T938 600 V1200 H-400Z" fill="#f2f2f2" opacity=".73"/>
    <path d="M-380 824 Q88 356 451 756 T1020 628 V1200 H-380Z" fill="#1d3346"/>`],
  eclipse: ["#302840", "#151515", "#ff9800", `
    <circle cx="348" cy="490" r="336" fill="url(#light)"/>
    <circle cx="348" cy="490" r="163" fill="#ffb13b"/>
    <circle cx="341" cy="484" r="165" fill="#151515"/>
    <path d="M-300 796 L926 507" stroke="#ff9800" stroke-width="1.5" opacity=".54"/>`],
  prism: ["#302840", "#1d3346", "#b19add", `
    <path d="M-400 -80 L565 1200 H1030 V-80Z" fill="#79a8d3" opacity=".45"/>
    <path d="M965 -290 L-293 1200 H850Z" fill="#69c49f" opacity=".53"/>
    <path d="M317 280 L62 753 H564Z" fill="url(#light)" stroke="#f2f2f2" stroke-width="2" opacity=".73"/>
    <path d="M-271 821 L582 465" stroke="#b19add" stroke-width="31" opacity=".52"/>`]
};

export function WallpaperScene({ preset }: { preset: MobileWallpaperPreset }) {
  const [start, end, light, layers] = scenes[preset];
  return <SvgXml width="100%" height="100%" xml={`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 1040" preserveAspectRatio="xMidYMid slice">
    <defs>
      <linearGradient id="sky" x1="0%" y1="0%" x2="65%" y2="100%">
        <stop offset="0" stop-color="${start}"/><stop offset="1" stop-color="${end}"/>
      </linearGradient>
      <radialGradient id="light">
        <stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${light}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="640" height="1040" fill="url(#sky)"/>${layers}
  </svg>`} />;
}

export function MobileWallpaperScene({ preset, moving, blur }: {
  preset: MobileWallpaperPreset; moving: boolean; blur: number;
}) {
  return <View style={[StyleSheet.absoluteFill, blur ? { filter: [{ blur }] } : null]} testID="wallpaper.preset">
    {moving ? <MovingWallpaperScene preset={preset} /> : <WallpaperScene preset={preset} />}
  </View>;
}

function MovingWallpaperScene({ preset }: { preset: MobileWallpaperPreset }) {
  const [motion] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const slide = (toValue: number) => Animated.timing(motion, {
      toValue, duration: 14_000, useNativeDriver: true, isInteraction: false
    });
    const loop = Animated.loop(Animated.sequence([slide(1), slide(0)]));
    loop.start();
    return () => loop.stop();
  }, [motion]);
  return <Animated.View style={[StyleSheet.absoluteFill, { transform: [
    { scale: motion.interpolate({ inputRange: [0, 1], outputRange: [1.12, 1.22] }) },
    { translateX: motion.interpolate({ inputRange: [0, 1], outputRange: [-9, 9] }) }
  ] }]}>
    <WallpaperScene preset={preset} />
  </Animated.View>;
}
