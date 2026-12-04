import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function requireStandalonePlatform(): void {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Standalone tasks are available on Linux x64.");
}

export async function readTaskInput(path: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readStandaloneInputBytes(path));
}

export async function readStandaloneInputBytes(path: string, bundleRoot?: string, { exactPath = false } = {}): Promise<Buffer> {
  const root = bundleRoot === undefined ? undefined : await realpath(bundleRoot);
  if (exactPath && bundleRoot !== undefined && root !== resolve(bundleRoot)) {
    throw new Error("The selected bundle directory changed before the input was opened.");
  }
  const canonicalPath = exactPath ? resolve(path) : await realpath(path);
  const expected = exactPath ? await lstat(canonicalPath) : undefined;
  if (expected !== undefined && !expected.isFile()) throw new Error("The standalone input must be a regular file.");
  const handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (root !== undefined) {
      const openedPath = await realpath(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : canonicalPath);
      const local = relative(root, openedPath);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) throw new Error("The resource is outside the selected bundle.");
      if (exactPath && openedPath !== canonicalPath) throw new Error("The standalone input opened at a different path.");
      const observed = await stat(openedPath);
      if (observed.dev !== info.dev || observed.ino !== info.ino) throw new Error("The bundle resource changed while it was opened.");
    }
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error("The standalone input must be a regular file of at most 4 MiB.");
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error("The standalone input changed while it was read.");
    if (expected !== undefined) {
      const current = await lstat(canonicalPath);
      if (!current.isFile() || [expected, current].some(entry =>
        entry.dev !== info.dev || entry.ino !== info.ino || entry.size !== info.size
        || entry.mtimeMs !== info.mtimeMs)) {
        throw new Error("The standalone input changed while it was read.");
      }
    }
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export async function writeStandaloneJson(destination: string, value: unknown, { replace = true }: { replace?: boolean } = {}): Promise<string> {
  const path = resolve(destination);
  const parent = dirname(path);
  const expectedParent = replace ? undefined : await lstat(parent);
  if (expectedParent !== undefined && (!expectedParent.isDirectory() || resolve(await realpath(parent)) !== parent)) {
    throw new Error("The standalone output directory is invalid.");
  }
  const temporary = join(parent, ".joko-standalone-" + randomUUID());
  const body = JSON.stringify(value, null, 2) + "\n";
  const handle = await open(temporary, "wx", 0o600);
  try {
    let written: Stats | undefined;
    try {
      await handle.writeFile(body);
      if (!replace) written = await handle.stat();
    }
    finally { await handle.close(); }
    if (written === undefined || expectedParent === undefined) await rename(temporary, path);
    else {
      const currentParent = await lstat(parent);
      if (!currentParent.isDirectory() || currentParent.dev !== expectedParent.dev || currentParent.ino !== expectedParent.ino
        || resolve(await realpath(parent)) !== parent) throw new Error("The standalone output directory changed.");
      const staged = await lstat(temporary);
      if (!staged.isFile() || staged.dev !== written.dev || staged.ino !== written.ino) {
        throw new Error("The standalone output changed before publication.");
      }
      await link(temporary, path);
      const after = await lstat(path);
      if (!after.isFile() || written.dev !== after.dev || written.ino !== after.ino) {
        throw new Error("The standalone output changed during publication.");
      }
    }
  } finally { await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }
  return body;
}
