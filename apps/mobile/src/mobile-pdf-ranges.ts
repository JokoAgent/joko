// One bridge message must fit the existing WebView command budget even
// after base64 encoding. The final block may be shorter.
export const mobilePdfBlockBytes = 128 * 1024;
export const mobilePdfRangeThreshold = 1024 * 1024;

export interface MobilePdfRangeIndex {
  readonly leaseId: string;
  readonly fileSha256Hex: string;
  readonly hashes: readonly string[];
}

export function validPdfBlockHashes(size: number, hashes: readonly string[] | undefined): boolean {
  return size > mobilePdfRangeThreshold
    ? Array.isArray(hashes) && hashes.length === Math.ceil(size / mobilePdfBlockBytes)
      && Array.from(hashes).every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/u.test(hash))
    : hashes === undefined;
}
