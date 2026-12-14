import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const MAX_DIRECTORY_ENTRIES = 32_768;
const READ_BYTES = 64 * 1024;

/** Recover the second name of an already-published native history after interrupted cleanup. */
export async function recoverNativeHistoryPublish(
  path: string, expected: Buffer, stagingName: RegExp, assertCurrent?: () => void
): Promise<void> {
  const destination = resolve(path);
  const parent = dirname(destination);
  const before = await statIfPresent(destination);
  if (!before?.isFile() || before.ino === 0n || before.nlink !== 2n || before.size !== BigInt(expected.byteLength)
    || await realpath(destination).catch(ignoreMissing) !== destination) return;

  let scanned = 0;
  for await (const entry of await opendir(parent)) {
    if (++scanned > MAX_DIRECTORY_ENTRIES) return;
    if (!entry.isFile() || !stagingName.test(entry.name)) continue;
    const staged = join(parent, entry.name);
    if (staged === destination || !sameSnapshot(before, await statIfPresent(staged))) continue;
    if (await realpath(staged).catch(ignoreMissing) !== staged) continue;
    const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const handle = await open(destination, flags).catch(ignoreMissing);
    if (!handle) return;
    try {
      if (!sameSnapshot(before, await handle.stat({ bigint: true }))) return;
      const buffer = Buffer.allocUnsafe(Math.min(expected.length, READ_BYTES));
      for (let offset = 0; offset < expected.length;) {
        assertCurrent?.();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expected.length - offset), offset);
        if (bytesRead === 0 || !buffer.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) return;
        offset += bytesRead;
      }
      if (!sameSnapshot(before, await handle.stat({ bigint: true }))) return;
    } finally { await handle.close(); }
    if (!sameSnapshot(before, await statIfPresent(destination)) || !sameSnapshot(before, await statIfPresent(staged))) return;
    assertCurrent?.();
    await unlink(staged).catch(ignoreMissing);
    return;
  }
}

function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch(ignoreMissing);
}

function ignoreMissing(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return undefined;
}

function sameSnapshot(before: BigIntStats, observed: BigIntStats | undefined): boolean {
  return observed?.isFile() === true && before.dev === observed.dev && before.ino === observed.ino
    && before.nlink === observed.nlink && before.size === observed.size && before.mtimeNs === observed.mtimeNs
    && before.ctimeNs === observed.ctimeNs;
}
