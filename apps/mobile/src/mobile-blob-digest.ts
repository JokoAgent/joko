import { bytesToHex } from "@noble/hashes/utils.js";

// Parallel previews share the module load, never the byte snapshot or digest.
let nativeCrypto: Promise<typeof import("expo-crypto")> | undefined;

/** Hash the exact view with Expo's native implementation. Copy before the
 * module load can yield, including when a download is a slice of a buffer. */
export async function mobileBlobSha256(bytes: Uint8Array): Promise<string> {
  const input = new Uint8Array(bytes);
  nativeCrypto ??= import("expo-crypto").catch(error => {
    nativeCrypto = undefined;
    throw error;
  });
  const { CryptoDigestAlgorithm, digest } = await nativeCrypto;
  return bytesToHex(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, input)));
}
