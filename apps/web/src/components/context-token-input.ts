const powers: Readonly<Record<string, number>> = { k: 3, m: 6, "万": 4, "萬": 4 };

/** Shift the decimal point in text so an incomplete token never rounds into a valid budget. */
export function contextTokens(input: string): number | undefined {
  if (input.length > 32) return undefined;
  const match = /^(\d+)(?:\.(\d+))?\s*(k|m|万|萬|tokens?)?$/iu.exec(input.trim());
  if (!match) return undefined;
  const places = powers[match[3]?.toLowerCase() ?? ""] ?? 0;
  const decimals = match[2] ?? "";
  if (/[1-9]/u.test(decimals.slice(places))) return undefined;
  const count = Number(match[1]! + decimals.slice(0, places).padEnd(places, "0"));
  return count > 0 && Number.isSafeInteger(count) ? count : undefined;
}
