import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitCommandError, type GitCommandOptions, type GitCommandRunner, type GitCommandResult } from "./git-command.js";

const STATIC_ISOLATION_DRIVER_OVERRIDES: readonly (readonly [string, string])[] = [
  ["filter.lfs.clean", ""],
  ["filter.lfs.smudge", ""],
  ["filter.lfs.process", ""],
  ["filter.lfs.required", "false"],
  ["diff.external", ""]
];

const STATIC_ISOLATION_DRIVER_KEYS: ReadonlySet<string> = new Set(
  STATIC_ISOLATION_DRIVER_OVERRIDES.map(([key]) => canonicalGitConfigKey(key))
);

let emptyHooksDirPromise: Promise<string> | undefined;

export class SnapshotGitIsolationError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "SnapshotGitIsolationError";
  }
}

function canonicalGitConfigKey(key: string): string {
  const firstDot = key.indexOf(".");
  if (firstDot === -1) return key.toLowerCase();
  const lastDot = key.lastIndexOf(".");
  if (firstDot === lastDot) return key.toLowerCase();
  return `${key.slice(0, firstDot).toLowerCase()}.${key.slice(firstDot + 1, lastDot)}.${key.slice(lastDot + 1).toLowerCase()}`;
}

function isExecutableDriverKey(key: string): boolean {
  return /^diff\.external$/iu.test(key)
    || /^filter\..*\.(?:clean|smudge|process|required)$/isu.test(key)
    || /^diff\..*\.(?:textconv|command)$/isu.test(key)
    || /^merge\..*\.driver$/isu.test(key);
}

function toGitConfigPath(filePath: string): string {
  return filePath.replace(/\\/gu, "/");
}

async function getEmptyHooksDir(): Promise<string> {
  if (emptyHooksDirPromise !== undefined) {
    const cached = await emptyHooksDirPromise.catch(() => undefined);
    if (cached !== undefined) {
      const exists = await stat(cached).then((info) => info.isDirectory(), () => false);
      if (exists) return cached;
    }
  }
  emptyHooksDirPromise = mkdtemp(join(tmpdir(), "joko-savepoint-hooks-"));
  return emptyHooksDirPromise;
}

export function snapshotGitIsolationArgs(hooksPath: string): readonly string[] {
  return [
    "-c",
    `core.hooksPath=${toGitConfigPath(hooksPath)}`,
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.useBuiltinFSMonitor=false",
    ...STATIC_ISOLATION_DRIVER_OVERRIDES.flatMap(([key, value]) => ["-c", `${key}=${value}`])
  ];
}

export function gitDriverIsolationArgs(stdout: string): readonly string[] {
  const overrides = new Map<string, string>();
  for (const key of stdout.split("\0")) {
    if (key.length === 0 || !isExecutableDriverKey(key)) continue;
    const canonical = canonicalGitConfigKey(key);
    if (/[=\r\n\uFFFD]/u.test(canonical)) {
      throw new SnapshotGitIsolationError(
        "Snapshot git isolation cannot safely override an executable driver key containing '=', line breaks, or non-UTF-8 bytes."
      );
    }
    if (STATIC_ISOLATION_DRIVER_KEYS.has(canonical)) continue;
    overrides.set(canonical, /\.required$/iu.test(canonical) ? "false" : "");
  }
  const args: string[] = [];
  for (const [key, value] of overrides) args.push("-c", `${key}=${value}`);
  return args;
}

function withDisabledExternalDiffHelpers(args: readonly string[]): readonly string[] {
  if (args[0] !== "diff") return args;
  const extra: string[] = [];
  if (!args.includes("--no-textconv")) extra.push("--no-textconv");
  if (!args.includes("--no-ext-diff")) extra.push("--no-ext-diff");
  if (extra.length === 0) return args;
  return ["diff", ...extra, ...args.slice(1)];
}

export async function runNoHooksGit(
  runner: GitCommandRunner,
  repositoryRoot: string,
  args: readonly string[],
  options?: GitCommandOptions
): Promise<GitCommandResult> {
  const hooksPath = await getEmptyHooksDir();
  return runner.run(repositoryRoot, ["-c", `core.hooksPath=${toGitConfigPath(hooksPath)}`, ...args], options);
}

export async function runIsolatedGit(
  runner: GitCommandRunner,
  repositoryRoot: string,
  args: readonly string[],
  options?: GitCommandOptions
): Promise<GitCommandResult> {
  const hooksPath = await getEmptyHooksDir();
  const isolation = snapshotGitIsolationArgs(hooksPath);
  const command = withDisabledExternalDiffHelpers(args);
  if (command[0] === "config") {
    return runner.run(repositoryRoot, [...isolation, ...command], options);
  }
  let configStdout: string;
  try {
    ({ stdout: configStdout } = await runner.run(
      repositoryRoot,
      [...isolation, "config", "--null", "--name-only", "--list"],
      options === undefined ? undefined : {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.deadlineAtMs === undefined ? {} : { deadlineAtMs: options.deadlineAtMs }),
        ...(options.signal === undefined ? {} : { signal: options.signal })
      }
    ));
  } catch (cause) {
    if (options?.signal?.aborted || (cause instanceof GitCommandError && (cause.timedOut || cause.aborted))) {
      throw cause;
    }
    throw new SnapshotGitIsolationError(
      "Snapshot git isolation could not read repository config.",
      { cause }
    );
  }
  const drivers = gitDriverIsolationArgs(configStdout);
  return runner.run(repositoryRoot, [...isolation, ...drivers, ...command], options);
}
