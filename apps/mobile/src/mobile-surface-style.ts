export const mobileRadius = {
  control: 2,
  panel: 4,
  sheet: 12,
  pip: 1
} as const;

export const mobileAccentInk = "#17120a";

export function mobileReadingSurface(colors: { readonly canvas?: string; readonly surface: string }) {
  return colors.canvas ? { backgroundColor: colors.surface } : undefined;
}
