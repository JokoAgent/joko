import { animatedWallpaperPresets, type WallpaperPreset } from "@joko/contracts";

// Self-contained backgrounds keep the selected artwork available offline.
// The same layers are used by the selector and the application canvas.
const layers: Record<WallpaperPreset, readonly string[]> = {
  ember: [
    "radial-gradient(ellipse at 70% 76%, #ff9800 0%, #f09a5580 18%, transparent 52%)",
    "radial-gradient(ellipse at 24% 30%, #b19add66, transparent 56%)",
    "linear-gradient(150deg, #151515 24%, #422321 74%, #17120a)"
  ],
  aurora: [
    "radial-gradient(ellipse 75% 28% at 29% 42%, #69c49f99, transparent)",
    "radial-gradient(ellipse 65% 35% at 88% 62%, #b19addaa, transparent)",
    "linear-gradient(12deg, #090909, #203b31 38%, #1d3346, #090909)"
  ],
  tide: [
    "radial-gradient(ellipse 100% 74% at 68% 129%, #1d3346 99%, transparent 100%)",
    "radial-gradient(ellipse 88% 69% at 15% 115%, #79a8d3 91%, #f2f2f2 99%, transparent 100%)",
    "linear-gradient(158deg, #1d3346, #69c49f, #f2f2f2)"
  ],
  eclipse: [
    "radial-gradient(circle at 62% 48%, #151515 0% 19%, #ffb13b 19.3%, #ff98004d 21%, transparent 32%)",
    "linear-gradient(115deg, #0d0d0d, #302840 68%, #151515)"
  ],
  prism: [
    "linear-gradient(135deg, transparent 43%, #79a8d396 43.1%, transparent 62%)",
    "linear-gradient(55deg, transparent 42%, #b19addbb 42.1%, transparent 61%)",
    "linear-gradient(120deg, #302840, #1d3346 48%, #203b31 48.1%, #69c49f)"
  ],
  launch: [
    "linear-gradient(119deg, transparent 53.8%, #f2f2f2 54%, transparent 54.2%)",
    "radial-gradient(ellipse at 50% 140%, #ff9800 5%, #422321 45%, transparent 70%)",
    "linear-gradient(#090909, #1d3346)"
  ],
  orbits: [
    "radial-gradient(circle at 31% 33%, #f4b84f 0% 5%, transparent 5.2%)",
    "repeating-radial-gradient(ellipse at 70% 74%, transparent 0% 9%, #79a8d363 9.1% 9.2%, transparent 9.3% 12%)",
    "radial-gradient(circle at 70% 74%, #1d3346, #090909)"
  ],
  dunes: [
    "radial-gradient(ellipse 90% 60% at 92% 112%, #3e2c0e 98%, #ffb13b 99%, transparent 100%)",
    "radial-gradient(ellipse 70% 50% at 10% 95%, #ff9800 90%, #f4b84f 99%, transparent 100%)",
    "linear-gradient(175deg, #79a8d3, #f2f2f2 60%, #f4b84f)"
  ],
  horizon: [
    "radial-gradient(ellipse 106% 100% at 40% 160%, #0d0d0d 95%, #76a0ee 99%, transparent 100%)",
    "radial-gradient(circle at 68% 60%, #f2f2f2 1%, #f09a55 8%, transparent 34%)",
    "linear-gradient(#151515, #302840, #b19add)"
  ],
  folds: [
    "repeating-linear-gradient(123deg, #1d334680 0%, #b19add4d 9.8%, transparent 10% 16%)",
    "linear-gradient(55deg, #1d3346, #302840 54%, #aa8bdf)"
  ],
  sphere: [
    "radial-gradient(circle at 65% 46%, #ffb13b 0%, #f09a55 11%, #422321 20%, transparent 20.2%)",
    "linear-gradient(160deg, transparent 59%, #3e2c0e 59.2%, #17120a)",
    "linear-gradient(15deg, #f4b84f, #ffad2e, #f2f2f2)"
  ],
  clouds: [
    "radial-gradient(ellipse 54% 26% at 21% 51%, #f2f2f2 2%, transparent 98%)",
    "radial-gradient(ellipse 57% 23% at 82% 61%, #f2f2f2 12%, transparent 95%)",
    "linear-gradient(#79a8d3, #f2f2f2 67%, #69c49f 67.2%, #1d3346)"
  ],
  quartz: [
    "linear-gradient(37deg, transparent 58%, #f0847d66 58.2%, transparent 73%)",
    "linear-gradient(114deg, transparent 42%, #b19addaa 42.2%, transparent 75%)",
    "linear-gradient(67deg, #f0847d, #f2f2f2, #b19add)"
  ]
};

export function presetBackground(name: WallpaperPreset): string { return layers[name].join(", "); }
export function hasPresetMotion(name?: WallpaperPreset): boolean {
  return animatedWallpaperPresets.some(item => item === name);
}
