import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import type { DirectoryRequest, DirectoryResult } from "./directory-probe.js";
import { normalizeWorkingDirForStorage } from "./classify.js";
import { decodeDashedPath, dirExistsSync } from "./sources/common.js";

// All filesystem access involving a transcript-supplied working directory runs
// in this disposable process. No shell, Git command or project code is loaded.
function worktree(cwd: string): string | undefined {
  let directory = path.normalize(cwd);
  for (let depth = 0; depth < 12; depth++) {
    const marker = path.join(directory, ".git");
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size > 65_536) return;
      const pointer = /^gitdir:\s*(.+)$/mu.exec(readFileSync(marker, "utf8"))?.[1]?.trim();
      if (!pointer) return;
      const absolute = normalizeWorkingDirForStorage(path.resolve(directory, pointer));
      if (!absolute) return;
      return /^(.*)\/\.git\/worktrees\/[^/]+$/u.exec(absolute)?.[1];
    }
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
  return;
}

function directoryIdentity(canonical: string): string | undefined {
  const ancestors: string[] = [];
  let directory = canonical;
  for (;;) {
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    ancestors.push([info.dev, info.ino, info.birthtimeNs].join(":"));
    const parent = path.dirname(directory);
    if (parent === directory) return ancestors.join("/");
    directory = parent;
  }
}

function inspect(request: DirectoryRequest): DirectoryResult {
  const { value } = request;
  if (!value || value.includes("\0")) return { exists: null };
  if (request.kind === "decode") {
    const decoded = decodeDashedPath(value, dirExistsSync, request.platform);
    return decoded ? { exists: true, path: decoded } : { exists: null };
  }
  if (!path.isAbsolute(value)) return { exists: null };
  let exists: boolean | null;
  try {
    exists = statSync(value).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    exists = code === "ENOENT" || code === "ENOTDIR" ? false : null;
    // On Windows a disconnected share can report the same error as a
    // missing child. Only classify the child when its volume is reachable.
    if (exists === false && process.platform === "win32") {
      try {
        if (!statSync(path.parse(value).root).isDirectory()) exists = null;
      } catch { exists = null; }
    }
  }
  if (request.kind === "resolve") {
    if (!exists) return { exists };
    const canonical = realpathSync(value);
    if (request.captureIdentity) {
      try {
        const identity = directoryIdentity(canonical);
        if (identity && realpathSync(value) === canonical) return { exists, path: canonical, identity };
      } catch { /* A readable directory need not grant access to attachments. */ }
    }
    return { exists, path: canonical };
  }
  process.send?.({ exists, partial: true });
  try {
    const root = worktree(value);
    if (root) return { exists, worktreeRoot: root };
  } catch { /* An inaccessible Git marker cannot invalidate an observed stat. */ }
  return { exists };
}

process.on("message", (request: DirectoryRequest) => {
  try {
    process.send?.(inspect(request));
  } catch {
    process.send?.({ exists: null });
  }
});
process.on("disconnect", () => process.exit(0));
