import { mkdtemp, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialDecryptCache, MAX_CREDENTIAL_DECRYPT_CACHE_ENTRIES } from "./credential-decrypt-cache.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "joko-cred-cache-"));
  tempDirs.push(dir);
  return dir;
}

async function readOptional(path: string): Promise<Uint8Array | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function deleteOptional(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function fakeEncrypt(plaintext: string): Buffer {
  return Buffer.from(`enc:${plaintext}`, "utf8");
}

function fakeDecrypt(ciphertext: Buffer): string {
  const text = ciphertext.toString("utf8");
  if (!text.startsWith("enc:")) throw new Error("Invalid ciphertext");
  return text.slice(4);
}

describe("CredentialDecryptCache", () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("caches repeated record reads by stat revision and ciphertext digest and re-decrypts on mtime or content change", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "profile-a.bin");
    await writeFile(file, fakeEncrypt("secret-1"));

    const cache = new CredentialDecryptCache();
    const decrypt = vi.fn(fakeDecrypt);

    expect(await cache.readRecord("profile-a", file, readOptional, decrypt)).toBe("secret-1");
    expect(await cache.readRecord("profile-a", file, readOptional, decrypt)).toBe("secret-1");
    expect(decrypt).toHaveBeenCalledTimes(1);

    // Changing file mtime invalidates stat revision and forces a fresh decrypt
    const future = new Date(Date.now() + 10_000);
    await utimes(file, future, future);
    expect(await cache.readRecord("profile-a", file, readOptional, decrypt)).toBe("secret-1");
    expect(decrypt).toHaveBeenCalledTimes(2);

    // External content overwrite invalidates both stat revision and prior ciphertext
    await writeFile(file, fakeEncrypt("secret-2"));
    expect(await cache.readRecord("profile-a", file, readOptional, decrypt)).toBe("secret-2");
    expect(decrypt).toHaveBeenCalledTimes(3);
  });

  it("evicts both in-memory and prior on-disk ciphertexts on write, delete, and ENOENT", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "profile-b.bin");
    const firstCipher = fakeEncrypt("first-secret");
    await writeFile(file, firstCipher);

    const cache = new CredentialDecryptCache();
    const decrypt = vi.fn(fakeDecrypt);

    expect(await cache.readRecord("profile-b", file, readOptional, decrypt)).toBe("first-secret");
    expect(decrypt).toHaveBeenCalledTimes(1);

    // Simulate external disk swap before writeRecord so previousDiskDigest eviction is exercised
    const externalCipher = fakeEncrypt("external-secret");
    expect(cache.decryptBuffer(externalCipher, decrypt)).toBe("external-secret");
    expect(decrypt).toHaveBeenCalledTimes(2);
    await writeFile(file, externalCipher);

    // Overwrite via writeRecord must evict BOTH cached firstCipher and on-disk externalCipher
    const secondCipher = fakeEncrypt("second-secret");
    await cache.writeRecord("profile-b", file, secondCipher, readOptional, async (p, bytes) => {
      await writeFile(p, bytes);
    });
    expect(cache.readCacheSize).toBe(0);
    expect(cache.decryptBuffer(firstCipher, decrypt)).toBe("first-secret");
    expect(cache.decryptBuffer(externalCipher, decrypt)).toBe("external-secret");
    expect(decrypt).toHaveBeenCalledTimes(4);

    // Read new record, then delete via deleteRecord -> evicts cached ciphertext
    expect(await cache.readRecord("profile-b", file, readOptional, decrypt)).toBe("second-secret");
    expect(decrypt).toHaveBeenCalledTimes(5);
    await cache.deleteRecord("profile-b", file, readOptional, deleteOptional);
    expect(cache.readCacheSize).toBe(0);
    expect(cache.decryptBuffer(secondCipher, decrypt)).toBe("second-secret");
    expect(decrypt).toHaveBeenCalledTimes(6);

    // ENOENT on readRecord also evicts cached record and its ciphertext
    const thirdCipher = fakeEncrypt("third-secret");
    await writeFile(file, thirdCipher);
    expect(await cache.readRecord("profile-b", file, readOptional, decrypt)).toBe("third-secret");
    expect(decrypt).toHaveBeenCalledTimes(7);
    await unlink(file);
    expect(await cache.readRecord("profile-b", file, readOptional, decrypt)).toBeUndefined();
    expect(cache.decryptBuffer(thirdCipher, decrypt)).toBe("third-secret");
    expect(decrypt).toHaveBeenCalledTimes(8);
  });

  it.each(["overwrite", "delete", "evict", "clear", "external"] as const)(
    "does not decrypt, return or recache a late credential read after %s", async change => {
      const dir = await makeTempDir(), file = join(dir, "pending.bin");
      await writeFile(file, fakeEncrypt("original"));
      const cache = new CredentialDecryptCache(), decrypt = vi.fn(fakeDecrypt);
      let start!: (bytes: Uint8Array) => void, finish!: () => void;
      const started = new Promise<Uint8Array>(resolve => { start = resolve; });
      const release = new Promise<void>(resolve => { finish = resolve; });
      const pending = cache.readRecord("pending", file, async path => {
        const bytes = await readFile(path);
        start(bytes);
        await release;
        return bytes;
      }, decrypt);
      const original = await started;
      try {
        if (change === "clear") cache.clear();
        if (change === "evict") cache.evictRecord("pending");
        if (change === "delete") await cache.deleteRecord("pending", file, readOptional, deleteOptional);
        if (change === "overwrite") await cache.writeRecord("pending", file, fakeEncrypt("next"), readOptional,
          async (path, bytes) => { await writeFile(path, bytes); });
        if (change === "external") await writeFile(file, fakeEncrypt("other"));
      } finally { finish(); }
      expect(await pending).toBeUndefined();
      expect(original.every(byte => byte === 0)).toBe(true);
      expect(decrypt).not.toHaveBeenCalled();
      expect(cache.readCacheSize).toBe(0);
      expect(cache.decryptCacheSize).toBe(0);
      const next = await cache.readRecord("pending", file, readOptional, decrypt);
      expect(next).toBe(change === "delete" ? undefined : change === "overwrite" ? "next" : change === "external" ? "other" : "original");
    }
  );

  it("enforces bounded LRU eviction at MAX_CREDENTIAL_DECRYPT_CACHE_ENTRIES (256)", () => {
    expect(MAX_CREDENTIAL_DECRYPT_CACHE_ENTRIES).toBe(256);
    const cache = new CredentialDecryptCache();
    const decrypt = vi.fn(fakeDecrypt);

    for (let index = 0; index < MAX_CREDENTIAL_DECRYPT_CACHE_ENTRIES; index++) {
      expect(cache.decryptBuffer(fakeEncrypt(`v-${index}`), decrypt)).toBe(`v-${index}`);
    }
    expect(cache.decryptCacheSize).toBe(256);
    expect(decrypt).toHaveBeenCalledTimes(256);

    // Touch entry 0 so entry 1 becomes the LRU victim
    expect(cache.decryptBuffer(fakeEncrypt("v-0"), decrypt)).toBe("v-0");
    expect(decrypt).toHaveBeenCalledTimes(256);

    // Adding entry 256 evicts entry 1, keeping entry 0 warm
    expect(cache.decryptBuffer(fakeEncrypt("v-256"), decrypt)).toBe("v-256");
    expect(cache.decryptCacheSize).toBe(256);
    expect(decrypt).toHaveBeenCalledTimes(257);

    expect(cache.decryptBuffer(fakeEncrypt("v-0"), decrypt)).toBe("v-0");
    expect(decrypt).toHaveBeenCalledTimes(257);

    expect(cache.decryptBuffer(fakeEncrypt("v-1"), decrypt)).toBe("v-1");
    expect(decrypt).toHaveBeenCalledTimes(258);
  });
});
