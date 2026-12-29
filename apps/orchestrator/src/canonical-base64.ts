/** Reject non-canonical padding before allocating the decoded buffer. */
export function canonicalBase64ByteLength(value: string): number | undefined {
  if (value.length === 0 || value.length % 4 !== 0) return undefined;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const contentLength = value.length - padding;
  for (let index = 0; index < contentLength; index += 1) {
    if (base64AlphabetValue(value.charCodeAt(index)) < 0) return undefined;
  }
  for (let index = contentLength; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 0x3d) return undefined;
  }
  if (padding === 2 && (base64AlphabetValue(value.charCodeAt(contentLength - 1)) & 0x0f) !== 0) return undefined;
  if (padding === 1 && (base64AlphabetValue(value.charCodeAt(contentLength - 1)) & 0x03) !== 0) return undefined;
  const byteLength = value.length / 4 * 3 - padding;
  return byteLength > 0 ? byteLength : undefined;
}

function base64AlphabetValue(value: number): number {
  if (value >= 0x41 && value <= 0x5a) return value - 0x41;
  if (value >= 0x61 && value <= 0x7a) return value - 0x61 + 26;
  if (value >= 0x30 && value <= 0x39) return value - 0x30 + 52;
  if (value === 0x2b) return 62;
  if (value === 0x2f) return 63;
  return -1;
}
