// The parent already excludes the keyboard, header, thread controls and safe area.
// Count the space above the picker (attachments, quote, title) and the actual action row.
export function mobileNetworkMentionLayout(
  area: number, above: number, actions: number, inputHeight: number, keyboardVisible: boolean, count: number
) {
  const row = 44;
  const regular = { horizontal: true, height: row, inputMax: 180 };
  if (!count || area <= 0) return regular;
  const available = area - above - actions - 2 * 12 - 12 - 1;
  const inputMax = keyboardVisible && available < row * 4 + 24
    ? Math.max(row, Math.min(180, available - 2 * row - 24)) : 180;
  const remaining = available - Math.min(inputHeight, inputMax);
  const horizontal = keyboardVisible && count > 1 && remaining < 2 * row + 8;
  return { horizontal, inputMax, height: horizontal ? row : Math.max(row, Math.min(5 * row, count * row, remaining - 8)) };
}
