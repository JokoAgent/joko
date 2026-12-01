import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function requireStandalonePlatform(): void {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Standalone tasks are available on Linux x64.");
}

export async function readTaskInput(path: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readStandaloneInputBytes(path));
}

export async function readStandaloneInputBytes(path: string, bundleRoot?: string): Promise<Buffer> {
  const root = bundleRoot === undefined ? undefined : await realpath(bundleRoot);
  const canonicalPath = await realpath(path);
  const handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (root !== undefined) {
      const openedPath = await realpath(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : canonicalPath);
      const local = relative(root, openedPath);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) throw new Error("The resource is outside the selected bundle.");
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
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export async function writeStandaloneJson(destination: string, value: unknown, { replace = true }: { replace?: boolean } = {}): Promise<void> {
  const path = resolve(destination);
  const temporary = join(dirname(path), ".joko-standalone-" + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); }
    finally { await handle.close(); }
    if (replace) await rename(temporary, path);
    else await link(temporary, path);
  } finally { await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }
}
