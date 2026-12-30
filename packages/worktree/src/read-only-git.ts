import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitCommandError, runGit, supportsNoLazyFetch } from "./git.js";
import type { WorktreeOperationControl } from "./operation.js";

export const READ_ONLY_GIT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "Never",
  LC_ALL: "C",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1"
});

export class ReadOnlyGitUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Read-only Git unavailable: ${reason}`);
    this.name = "ReadOnlyGitUnavailableError";
  }
}

async function configOrAbsent(
  args: readonly string[],
  cwd: string,
  control: WorktreeOperationControl
): Promise<string | undefined> {
  const result = await runGit(["-c", "core.fsmonitor=false", ...args], cwd, control, {
    environment: READ_ONLY_GIT_ENV,
    expectedExitCodes: [1],
    timeoutCapMs: 5_000
  });
  return result.exitCode === 1 ? undefined : result.stdout;
}

async function isPartialClone(cwd: string, control: WorktreeOperationControl): Promise<boolean | "unknown"> {
  try {
    const extension = await configOrAbsent(["config", "--get", "extensions.partialClone"], cwd, control);
    if (extension?.trim()) return true;
    const promisors = await configOrAbsent(["config", "--get-regexp", "^remote\\..*\\.promisor$"], cwd, control);
    return Boolean(promisors?.trim());
  } catch {
    return "unknown";
  }
}

export async function assertReadOnlyGitReady(cwd: string, control: WorktreeOperationControl): Promise<void> {
  if (await supportsNoLazyFetch(control)) return;
  const partial = await isPartialClone(cwd, control);
  if (partial === true) {
    throw new ReadOnlyGitUnavailableError("GIT_NO_LAZY_FETCH is not supported by this Git installation.");
  }
  if (partial === "unknown") {
    throw new ReadOnlyGitUnavailableError("Cannot verify that this repository is not a partial clone.");
  }
}

async function configuredFilterDrivers(
  cwd: string,
  control: WorktreeOperationControl,
  kinds: string
): Promise<Set<string>> {
  const names = await configOrAbsent(
    ["config", "--name-only", "-z", "--get-regexp", `^filter\\..*\\.(${kinds})$`],
    cwd,
    control
  );
  return new Set(
    (names ?? "")
      .split("\0")
      .filter(Boolean)
      .map((name) => name.slice("filter.".length, name.lastIndexOf(".")))
  );
}

async function assertNoPopulatedSubmodule(cwd: string, control: WorktreeOperationControl): Promise<void> {
  const { stdout } = await runGit(["-c", "core.fsmonitor=false", "ls-files", "-z", "--stage"], cwd, control, {
    environment: READ_ONLY_GIT_ENV,
    timeoutCapMs: 5_000
  });
  for (const entry of stdout.split("\0")) {
    if (!entry.startsWith("160000 ")) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const gitlink = entry.slice(tab + 1);
    const populated = await lstat(join(cwd, gitlink, ".git")).then(() => true, () => false);
    if (populated) {
      throw new ReadOnlyGitUnavailableError("A populated submodule may run its own filter drivers.");
    }
  }
}

export async function readOnlyStatusConfig(cwd: string, control: WorktreeOperationControl): Promise<string[]> {
  const drivers = await configuredFilterDrivers(cwd, control, "clean|process");
  await assertNoPopulatedSubmodule(cwd, control);
  const args: string[] = ["-c", "core.fsmonitor=false"];
  for (const driver of drivers) {
    if (!driver || driver.includes("=")) {
      throw new ReadOnlyGitUnavailableError("Configured filter driver name cannot be neutralized via command-line config.");
    }
    args.push(
      "-c", `filter.${driver}.clean=`,
      "-c", `filter.${driver}.process=`,
      "-c", `filter.${driver}.required=false`
    );
  }
  return args;
}

export async function readOnlyStatusArgs(cwd: string, control: WorktreeOperationControl): Promise<string[]> {
  const args = await readOnlyStatusConfig(cwd, control);
  args.push("status", "--ignore-submodules=dirty", "--porcelain", "-z", "--untracked-files=all");
  return args;
}

export async function assertMergeTreeRunsNoProgram(cwd: string, control: WorktreeOperationControl): Promise<void> {
  const drivers = await configOrAbsent(
    ["config", "--name-only", "-z", "--get-regexp", "^merge\\..*\\.driver$"],
    cwd,
    control
  );
  if (drivers?.split("\0").some(Boolean)) {
    throw new ReadOnlyGitUnavailableError("A custom merge driver is configured.");
  }
  const renormalize = await configOrAbsent(
    ["config", "--type=bool", "--get", "merge.renormalize"],
    cwd,
    control
  );
  if (renormalize?.trim() !== "true") return;
  if ((await configuredFilterDrivers(cwd, control, "clean|smudge|process")).size > 0) {
    throw new ReadOnlyGitUnavailableError("merge.renormalize would execute configured filter drivers.");
  }
}

export function isMissingObjectError(error: unknown): boolean {
  if (!(error instanceof GitCommandError)) return false;
  return /missing (?:tree|blob|commit|object)|unable to read tree|promisor|partial clone|bad (?:tree|blob|commit)? ?object/iu
    .test(error.stderr);
}

export async function withTemporaryObjectStore<T>(
  cwd: string,
  control: WorktreeOperationControl,
  run: (objectDirectory: string) => Promise<T>,
  knownCommonDirectory?: string
): Promise<T> {
  const commonDir = knownCommonDirectory ?? (
    await runGit(["-c", "core.fsmonitor=false", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, control, {
      environment: READ_ONLY_GIT_ENV,
      timeoutCapMs: 5_000
    })
  ).stdout.trim();
  if (!commonDir) throw new ReadOnlyGitUnavailableError("Git reported no common directory.");
  const objectsDir = join(commonDir, "objects");
  if (/[\0\r\n]/u.test(objectsDir)) {
    throw new ReadOnlyGitUnavailableError("Git objects directory contains an unsafe delimiter.");
  }
  const temporary = await mkdtemp(join(tmpdir(), "joko-readonly-objects-"));
  const objectDirectory = join(temporary, "objects");
  try {
    await mkdir(join(objectDirectory, "info"), { recursive: true });
    await writeFile(join(objectDirectory, "info", "alternates"), `${objectsDir}\n`, "utf8");
    return await run(objectDirectory);
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
