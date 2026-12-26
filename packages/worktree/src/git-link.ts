import fs from "node:fs/promises";
import { join } from "node:path";

const knownCodes = new Set([
  "EACCES", "EBUSY", "EIO", "ELOOP", "EMFILE", "ENAMETOOLONG", "ENFILE",
  "ENOMEM", "ENOTDIR", "EPERM", "ESTALE", "ETIMEDOUT"
]);

/** ENOENT is handled separately by Git's missing-registration and interrupted removal paths. */
export async function inspectGitLink(path: string, onError?: (code: string) => void) {
  try {
    const info = await fs.lstat(join(path, ".git"));
    return !info.isSymbolicLink() && (info.isFile() || info.isDirectory()) ? info : false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    onError?.(typeof code === "string" && knownCodes.has(code) ? code : "UNKNOWN");
    return false;
  }
}
