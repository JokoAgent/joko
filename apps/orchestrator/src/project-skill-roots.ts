import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

export interface ResolvedPiSkillRoots {
  readonly repositoryRoot: string;
  readonly canonicalWorkingDir: string;
  readonly directories: readonly string[];
}

/** Roots in a private Pi deployment are portable repository paths. A single dot denotes the repository itself. */
export function normalizePiSkillRoots(roots: readonly string[]): string[] {
  const selected = new Set<string>();
  for (const root of roots) {
    const path = root.replaceAll("\\", "/"), parts = path.split("/");
    if (!path.trim() || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/u.test(path) || parts.includes("..")) {
      throw new Error("Choose relative project Skill roots without parent traversal.");
    }
    selected.add(parts.filter(part => part && part !== ".").join("/") || ".");
  }
  return [...selected];
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

function sameResolvedPath(left: string, right: string): boolean {
  const a = resolve(left), b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Resolve explicit Pi project Skill roots against a trusted Git checkout:
 * - `.pi/skills` resolves within the active working directory
 * - `.agents/skills` walks up from the active working directory to the enclosing Git root inclusive
 * - Any other portable path resolves relative to the enclosing Git root (still strictly contained within it)
 */
export async function resolvePiSkillRootDirectories(
  workspaceRoot: string,
  roots: readonly string[]
): Promise<ResolvedPiSkillRoots> {
  const selected = normalizePiSkillRoots(roots);
  if (!selected.length) throw new Error("Enable at least one project Skill root.");
  const canonicalWorkingDir = await realpath(workspaceRoot);
  let repositoryRoot: string;
  try {
    const { GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE, ...environment } = process.env;
    const { stdout } = await promisify(execFile)("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], {
      cwd: canonicalWorkingDir, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true
    });
    repositoryRoot = await realpath(stdout.trimEnd());
  } catch {
    throw new Error("Choose a Git working directory for explicit Pi project Skill roots.");
  }
  if (!inside(repositoryRoot, canonicalWorkingDir)) {
    throw new Error("The project working directory is outside its Git root.");
  }
  const directories: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string): void => {
    const resolved = resolve(candidate);
    if (!inside(repositoryRoot, resolved)) {
      throw new Error("The selected project Skill root escapes the enclosing Git repository.");
    }
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      directories.push(resolved);
    }
  };
  for (const root of selected) {
    if (root === ".pi/skills") {
      add(resolve(canonicalWorkingDir, ".pi", "skills"));
    } else if (root === ".agents/skills") {
      let cursor = canonicalWorkingDir;
      for (;;) {
        add(resolve(cursor, ".agents", "skills"));
        if (sameResolvedPath(cursor, repositoryRoot)) break;
        const parent = dirname(cursor);
        if (sameResolvedPath(parent, cursor)) break;
        cursor = parent;
      }
    } else {
      add(resolve(repositoryRoot, root));
    }
  }
  return { repositoryRoot, canonicalWorkingDir, directories };
}

export async function resolvePiSkillRoots(workspaceRoot: string, roots: readonly string[]): Promise<string[]> {
  const { canonicalWorkingDir, directories } = await resolvePiSkillRootDirectories(workspaceRoot, roots);
  return directories.map((dir) => relative(canonicalWorkingDir, dir).split(sep).join("/") || ".");
}
