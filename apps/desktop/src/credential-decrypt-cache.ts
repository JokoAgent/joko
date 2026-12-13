import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";

export const MAX_CREDENTIAL_DECRYPT_CACHE_ENTRIES = 256;

interface CachedRecord {
  readonly revision: string;
  readonly ciphertextDigest: string;
  readonly plaintext: string;
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function digestCiphertext(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readFileRevision(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    return null;
  }
}

/**
 * Bounded LRU cache for decrypted OS safeStorage credential records.
 *
 * Avoids repeated synchronous OS keyring / DPAPI / Keychain decrypt calls
 * while validating both file stat revision (`dev:ino:size:mtimeNs:ctimeNs`)
 * and ciphertext SHA-256 digest on reads, and evicting both in-memory and
 * prior on-disk ciphertexts on writes, deletes, or `ENOENT`.
 */
export class CredentialDecryptCache {
  readonly #maxEntries: number;
  readonly #readCache = new Map<string, CachedRecord>();
  readonly #decryptCache = new Map<string, string>();
  readonly #keyCiphertexts = new Map<string, string>();
  readonly #reads = new Map<string, { count: number }>();

  constructor(maxEntries: number = MAX_CREDENTIAL_DECRYPT_CACHE_ENTRIES) {
    this.#maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get decryptCacheSize(): number {
    return this.#decryptCache.size;
  }

  get readCacheSize(): number {
    return this.#readCache.size;
  }

  decryptBuffer(ciphertext: Uint8Array, decrypt: (bytes: Buffer) => string): string {
    const digest = digestCiphertext(ciphertext);
    if (this.#decryptCache.has(digest)) {
      const plaintext = this.#decryptCache.get(digest)!;
      setBoundedLru(this.#decryptCache, digest, plaintext, this.#maxEntries);
      return plaintext;
    }
    const copy = Buffer.from(ciphertext);
    try {
      const plaintext = decrypt(copy);
      setBoundedLru(this.#decryptCache, digest, plaintext, this.#maxEntries);
      return plaintext;
    } finally {
      copy.fill(0);
    }
  }

  async readRecord(
    recordKey: string,
    filePath: string,
    readBytes: (path: string) => Promise<Uint8Array | undefined>,
    decrypt: (bytes: Buffer) => string,
  ): Promise<string | undefined> {
    // Sharing a read generation lets unrelated profiles proceed independently.
    // An eviction retires all earlier reads, even if the same bytes return.
    const reads = this.#reads.get(recordKey) ?? { count: 0 };
    this.#reads.set(recordKey, reads);
    reads.count++;
    let encrypted: Uint8Array | undefined;
    try {
      const before = await readFileRevision(filePath);
      if (this.#reads.get(recordKey) !== reads) return undefined;
      encrypted = await readBytes(filePath);
      const fileRevision = await readFileRevision(filePath);
      if (this.#reads.get(recordKey) !== reads) return undefined;
      if (encrypted === undefined || fileRevision === null || before !== fileRevision) {
        this.evictRecord(recordKey);
        return undefined;
      }
      return this.#decryptRecord(recordKey, fileRevision, encrypted, decrypt);
    } finally {
      encrypted?.fill(0);
      if (--reads.count === 0 && this.#reads.get(recordKey) === reads) this.#reads.delete(recordKey);
    }
  }

  #decryptRecord(recordKey: string, fileRevision: string, encrypted: Uint8Array, decrypt: (bytes: Buffer) => string): string {
    const copy = Buffer.from(encrypted);
    try {
      const ciphertextDigest = digestCiphertext(copy);
      const cached = this.#readCache.get(recordKey);
      if (
        cached !== undefined
        && cached.ciphertextDigest === ciphertextDigest
        && cached.revision === fileRevision
      ) {
        setBoundedLru(this.#readCache, recordKey, cached, this.#maxEntries);
        setBoundedLru(this.#decryptCache, ciphertextDigest, cached.plaintext, this.#maxEntries);
        return cached.plaintext;
      }
      let plaintext: string;
      if (cached !== undefined) {
        plaintext = decrypt(copy);
        if (cached.ciphertextDigest !== ciphertextDigest) {
          this.#decryptCache.delete(cached.ciphertextDigest);
        }
      } else if (this.#decryptCache.has(ciphertextDigest)) {
        plaintext = this.#decryptCache.get(ciphertextDigest)!;
      } else {
        plaintext = decrypt(copy);
      }
      setBoundedLru(this.#readCache, recordKey, { revision: fileRevision, ciphertextDigest, plaintext }, this.#maxEntries);
      setBoundedLru(this.#keyCiphertexts, recordKey, ciphertextDigest, this.#maxEntries);
      setBoundedLru(this.#decryptCache, ciphertextDigest, plaintext, this.#maxEntries);
      return plaintext;
    } finally {
      copy.fill(0);
    }
  }

  async writeRecord(
    recordKey: string,
    filePath: string,
    encrypted: Uint8Array,
    readExistingBytes: (path: string) => Promise<Uint8Array | undefined>,
    writeBytes: (path: string, bytes: Uint8Array) => Promise<void>,
  ): Promise<void> {
    const previousDiskDigest = await this.#readExistingDigestIfNeeded(filePath, readExistingBytes);
    const nextDigest = digestCiphertext(encrypted);
    await writeBytes(filePath, encrypted);
    this.#evictByDigests(recordKey, previousDiskDigest);
    setBoundedLru(this.#keyCiphertexts, recordKey, nextDigest, this.#maxEntries);
  }

  async deleteRecord(
    recordKey: string,
    filePath: string,
    readExistingBytes: (path: string) => Promise<Uint8Array | undefined>,
    deleteBytes: (path: string) => Promise<void>,
  ): Promise<void> {
    const previousDiskDigest = await this.#readExistingDigestIfNeeded(filePath, readExistingBytes);
    await deleteBytes(filePath);
    this.#evictByDigests(recordKey, previousDiskDigest);
  }

  evictRecord(recordKey: string, previousDiskCiphertext?: Uint8Array): void {
    const previousDiskDigest = previousDiskCiphertext !== undefined
      ? digestCiphertext(previousDiskCiphertext)
      : undefined;
    this.#evictByDigests(recordKey, previousDiskDigest);
  }

  clear(): void {
    this.#reads.clear();
    this.#readCache.clear();
    this.#decryptCache.clear();
    this.#keyCiphertexts.clear();
  }

  async #readExistingDigestIfNeeded(
    filePath: string,
    readExistingBytes: (path: string) => Promise<Uint8Array | undefined>,
  ): Promise<string | undefined> {
    if (this.#decryptCache.size === 0) return undefined;
    try {
      const existing = await readExistingBytes(filePath);
      if (existing === undefined) return undefined;
      try {
        return digestCiphertext(existing);
      } finally {
        existing.fill(0);
      }
    } catch {
      return undefined;
    }
  }

  #evictByDigests(recordKey: string, previousDiskDigest?: string): void {
    this.#reads.delete(recordKey);
    const cached = this.#readCache.get(recordKey);
    if (cached !== undefined) {
      this.#readCache.delete(recordKey);
      this.#decryptCache.delete(cached.ciphertextDigest);
    }
    const previousDigest = this.#keyCiphertexts.get(recordKey);
    if (previousDigest !== undefined) {
      this.#keyCiphertexts.delete(recordKey);
      this.#decryptCache.delete(previousDigest);
    }
    if (previousDiskDigest !== undefined) {
      this.#decryptCache.delete(previousDiskDigest);
    }
  }
}
