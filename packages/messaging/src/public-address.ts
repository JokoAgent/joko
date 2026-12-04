import { isIP } from "node:net";

/** Ordinary public unicast endpoints accepted by the pinned CDN transports. */
export function isPublicAddress(value: string): boolean {
  const family = isIP(value);
  if (family === 4) {
    const [a, b, c] = value.split(".").map(Number);
    if (a === undefined || b === undefined || c === undefined) return false;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    return a !== 203 || b !== 0 || c !== 113;
  }
  if (family !== 6 || value.includes(".") || value.includes("%")) return false;
  const [first, second] = value.split(":", 2);
  const prefix = Number.parseInt(first ?? "", 16);
  const next = Number.parseInt(second || "0", 16);
  if (!(prefix >= 0x2000 && prefix <= 0x3fff)) return false;
  // Exclude IETF protocol assignments, documentation and relay subnets inside 2000::/3.
  if (prefix === 0x2001 && (next < 0x0200 || next === 0x0db8)) return false;
  if (prefix === 0x2002 || (prefix === 0x3fff && next < 0x1000)) return false;
  return true;
}
