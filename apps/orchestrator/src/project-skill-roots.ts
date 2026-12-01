import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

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

export async function resolvePiSkillRoots(workspaceRoot: string, roots: readonly string[]): Promise<string[]> {
  const selected = normalizePiSkillRoots(roots);
  if (!selected.length) throw new Error("Enable at least one project Skill root.");
  let repository: string;
  try {
    const { GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE, ...environment } = process.env;
    const { stdout } = await promisify(execFile)("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], {
      cwd: workspaceRoot, env: environment, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true
    });
    repository = await realpath(stdout.trimEnd());
  } catch { throw new Error("Choose a Git working directory for explicit Pi project Skill roots."); }
  if (!inside(repository, workspaceRoot)) throw new Error("The project working directory is outside its Git root.");
  const paths = selected.map(root => {
    const local = root === ".pi/skills" || root === ".agents/skills";
    const path = resolve(local ? workspaceRoot : repository, root);
    if (!inside(workspaceRoot, path)) throw new Error("The selected project Skill root is outside the registered workspace.");
    return relative(workspaceRoot, path).split(sep).join("/") || ".";
  });
  return [...new Set(paths)];
}
