import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { operationBodyHash } from "@joko/store";
import { defaultExecGit, parsePorcelainWorktreeRecords } from "@joko/worktree";

export interface MemoryRepository {
  readonly key: string;
  current(): boolean;
}

const comparable = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const physical = (path: string) => realpathSync.native(path);
const same = (left: string, right: string) => comparable(left) === comparable(right);
function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}
function identity(path: string) {
  const value = statSync(path, { bigint: true });
  if (!value.ino && !value.birthtimeNs) throw new Error("Unidentifiable repository directory.");
  return [comparable(physical(path)), String(value.dev), String(value.ino), String(value.birthtimeNs)];
}
function marker(path: string): string {
  const value = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!value) return "";
  if (value.isDirectory()) return JSON.stringify(identity(path));
  if (!value.isFile() || value.size > 8192n) throw new Error("Unexpected repository marker.");
  return JSON.stringify([comparable(physical(path)), String(value.ino), String(value.ctimeNs), readFileSync(path, "utf8")]);
}

/** Git supplies the checkout and superproject membership. Filesystem identities fence
 * the result between the asynchronous probes and the synchronous Store operation. */
export async function captureMemoryRepository(workspace: string, signal?: AbortSignal): Promise<MemoryRepository | undefined> {
  const checks: Array<() => boolean> = [];
  const pin = (path: string, read: (path: string) => string) => {
    const previous = read(path);
    checks.push(() => read(path) === previous);
    return previous;
  };
  const pinDirectory = (path: string) => pin(path, value => JSON.stringify(identity(value)));
  const current = () => {
    try { return signal?.aborted !== true && checks.every(check => check()); }
    catch { return false; }
  };
  try {
    if (!isAbsolute(workspace)) return;
    pinDirectory(workspace);
    let cwd = physical(workspace);
    const seen = new Set<string>();
    for (let depth = 0; depth < 16; depth++) {
      if (seen.has(comparable(cwd))) return;
      seen.add(comparable(cwd));
      const options = { readOnly: true, signal, timeoutMs: 2000, maxBuffer: 256 * 1024 };
      const output = await defaultExecGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel",
        "--absolute-git-dir", "--git-common-dir", "--show-superproject-working-tree"], options);
      const parts = output.stdout.trimEnd().split(/\r?\n/u);
      if (parts.length < 3 || parts.length > 4 || parts.some(value => !isAbsolute(value))) return;
      const top = physical(parts[0]!), admin = physical(parts[1]!), common = physical(parts[2]!);
      if (!within(top, cwd)) return;
      for (let dir = cwd; !same(dir, top); dir = dirname(dir)) {
        if (pin(join(dir, ".git"), marker) !== "") return;
      }
      const dot = join(top, ".git");
      pin(dot, marker);
      pinDirectory(top);
      pinDirectory(admin);
      const commonIdentity = pinDirectory(common);
      if (lstatSync(dot).isFile()) {
        const pointer = /^gitdir: (.+)$/u.exec(readFileSync(dot, "utf8").trimEnd());
        if (!pointer || !same(physical(resolve(top, pointer[1]!)), admin)) return;
      } else if (!same(physical(dot), admin)) return;
      if (!same(admin, common)) {
        const back = join(admin, "gitdir"), shared = join(admin, "commondir");
        pin(back, marker); pin(shared, marker);
        if (!same(physical(resolve(admin, readFileSync(back, "utf8").trimEnd())), physical(dot))
          || !same(physical(resolve(admin, readFileSync(shared, "utf8").trimEnd())), common)
          || !same(dirname(admin), join(common, "worktrees"))) return;
      }
      if (parts[3]) {
        const parent = physical(parts[3]);
        if (same(parent, top) || !within(parent, top)) return;
        cwd = parent;
        continue;
      }
      const listed = await defaultExecGit(top, ["worktree", "list", "--porcelain", "-z"], options);
      const records = parsePorcelainWorktreeRecords(listed.stdout);
      if (!records.some(row => !row.prunable && same(resolve(row.rawPath), top))) return;
      const main = records[0];
      if (!main || main.prunable) return;
      // Linked worktrees of a bare or nonstandard common directory keep their own scope.
      const root = basename(common) === ".git" ? physical(main.rawPath) : top;
      if (basename(common) === ".git" && !same(physical(join(root, ".git")), common)) return;
      const key = operationBodyHash([pinDirectory(root), commonIdentity]);
      return current() ? { key, current } : undefined;
    }
  } catch { signal?.throwIfAborted(); }
  return undefined;
}
