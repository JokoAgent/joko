import { bytesToHex } from "@noble/hashes/utils.js";

/** Hash the exact view with Expo's native implementation. Copy before the
 * module load can yield, including when a download is a slice of a buffer. */
export async function mobileBlobSha256(bytes: Uint8Array): Promise<string> {
  const input = new Uint8Array(bytes);
  const { CryptoDigestAlgorithm, digest } = await import("expo-crypto");
  return bytesToHex(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, input)));
}
