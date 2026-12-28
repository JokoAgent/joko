import { spawn, type ChildProcess } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { WorktreeOperationControl } from "./operation.js";

const MAXIMUM_GIT_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_GIT_STEP_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE_MS = 750;
const TERMINATION_SETTLE_MS = 5_000;

export interface GitResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface GitRunOptions {
  readonly timeoutCapMs?: number;
  /** A snapshot may need a larger bounded listing before filtering down to one response page. */
  readonly outputLimitBytes?: number;
  readonly expectedExitCodes?: readonly number[];
  /** For NUL-delimited Git listings, retain only selected paths in the bounded result. */
  readonly selectOutputPath?: (path: string) => boolean;
  /** Optional inactivity budget within the existing whole-operation deadline. */
  readonly idleTimeoutMs?: number;
  readonly environment?: Readonly<Record<string, string>>;
  /** Use only the caller's allowlisted environment for an external transfer. */
  readonly inheritEnvironment?: false;
  /** Consume progress without buffering a long transfer's diagnostic stream.
   * Return true only if this chunk represents activity for the idle timer. */
  readonly consumeStderr?: (chunk: Buffer) => boolean;
  readonly indexFile?: string;
  readonly objectDirectory?: string;
  readonly input?: string;
  /** Already opened by the owner for a bounded, local Git LFS transfer. */
  readonly inputHandle?: FileHandle;
  /** Reports the original ChildProcess close when termination outlives the caller's wait. */
  readonly onUnconfirmedExit?: (closed: Promise<void>) => void;
  readonly refTransaction?: {
    readonly commands: string;
    readonly beforeCommit: () => Promise<void>;
  };
}

export class GitCommandError extends WorktreeServiceError {
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(message: string, stderr: string, exitCode: number | null) {
    super("GIT_FAILED", message, {
      ...(exitCode === null ? {} : { exitCode }),
      hasStderr: stderr.trim().length > 0
    });
    this.name = "GitCommandError";
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export async function runGit(
  args: readonly string[],
  cwd: string | undefined,
  control: Pick<WorktreeOperationControl, "signal" | "check" | "remaining">,
  options: GitRunOptions = {}
): Promise<GitResult> {
  control.check();
  if (!Array.isArray(args) || args.length === 0 || args.length > 128
    || args.some((argument) => typeof argument !== "string" || argument.length > 32_768 || argument.includes("\0"))) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "The Git argument vector is invalid.");
  }
  const outputLimit = options.outputLimitBytes ?? MAXIMUM_GIT_OUTPUT_BYTES;
  if (!Number.isSafeInteger(outputLimit) || outputLimit < 1 || outputLimit > 16 * 1024 * 1024) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "The Git output budget is invalid.");
  }
  const timeoutMs = control.remaining(options.timeoutCapMs ?? DEFAULT_GIT_STEP_TIMEOUT_MS);
  if (options.idleTimeoutMs !== undefined && (!Number.isSafeInteger(options.idleTimeoutMs) || options.idleTimeoutMs < 1)) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "The Git inactivity budget is invalid.");
  }
  const environment: NodeJS.ProcessEnv = {
    ...(options.inheritEnvironment === false ? {} : process.env),
    LC_ALL: "C",
    ...options.environment
  };
  for (const key of [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_WORK_TREE"
  ]) {
    delete environment[key];
  }
  if (options.indexFile !== undefined) {
    if (typeof options.indexFile !== "string" || !isAbsolute(options.indexFile)
      || options.indexFile.includes("\0") || /[\r\n]/u.test(options.indexFile)) {
      throw new WorktreeServiceError("INVALID_ARGUMENT", "The temporary Git index path is invalid.");
    }
    environment.GIT_INDEX_FILE = options.indexFile;
  }
  if (options.objectDirectory !== undefined) {
    if (typeof options.objectDirectory !== "string" || !isAbsolute(options.objectDirectory)
      || options.objectDirectory.includes("\0") || /[\r\n]/u.test(options.objectDirectory)) {
      throw new WorktreeServiceError("INVALID_ARGUMENT", "The temporary Git object directory path is invalid.");
    }
    environment.GIT_OBJECT_DIRECTORY = options.objectDirectory;
  }

  const transaction = options.refTransaction;
  if (transaction !== undefined && options.selectOutputPath !== undefined) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "A Git reference transaction cannot return a path listing.");
  }
  if (transaction !== undefined && options.input !== undefined) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "A Git reference transaction already owns the input stream.");
  }
  const writesInput = transaction !== undefined || options.input !== undefined;
  if (writesInput && options.inputHandle) throw new WorktreeServiceError("INVALID_ARGUMENT", "Git input has two owners.");
  return new Promise<GitResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      // A Windows checkout created with long paths also needs them for status,
      // snapshotting and removal. Otherwise Git reports existing files as deleted.
      const invocation = process.platform === "win32" && args[0] !== "--version"
        ? ["-c", "core.longpaths=true", ...args] : [...args];
      child = spawn("git", invocation, {
        ...(cwd === undefined ? {} : { cwd }),
        env: environment,
        windowsHide: true,
        shell: false,
        detached: process.platform !== "win32",
        stdio: [options.inputHandle?.fd ?? (writesInput ? "pipe" : "ignore"), "pipe", "pipe"]
      });
    } catch (error) {
      reject(spawnError(error));
      return;
    }

    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    const stdinStream = child.stdin;
    if (stdoutStream === null || stderrStream === null || (writesInput && stdinStream === null)) {
      terminateProcessTree(child, "SIGKILL");
      reject(new WorktreeServiceError("GIT_FAILED", "Git process streams were unavailable."));
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let partialPath: Buffer = Buffer.alloc(0);
    let outputBytes = 0;
    let settled = false;
    let terminationError: WorktreeServiceError | undefined;
    let transactionPrepared = false;
    let transactionRejection: { readonly error: unknown } | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let confirmLateExit: (() => void) | undefined;

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      clearTimeout(idleTimer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      control.signal?.removeEventListener("abort", abort);
    };
    const finish = (operation: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      operation();
    };
    const terminate = (error: WorktreeServiceError): void => {
      if (terminationError !== undefined || settled) return;
      terminationError = error;
      terminateProcessTree(child, "SIGTERM");
      forceTimer = setTimeout(() => terminateProcessTree(child, "SIGKILL"), TERMINATION_GRACE_MS);
      forceTimer.unref();
      settleTimer = setTimeout(() => {
        if (options.onUnconfirmedExit !== undefined) {
          options.onUnconfirmedExit(new Promise<void>(resolve => { confirmLateExit = resolve; }));
        }
        finish(() => reject(new WorktreeServiceError(error.code, error.message, { ...error.details, gitExitUnconfirmed: true })));
      }, TERMINATION_SETTLE_MS);
      settleTimer.unref();
    };
    const exceedOutputLimit = (): void => terminate(new WorktreeServiceError(
      "OUTPUT_LIMIT_EXCEEDED", "Git output exceeded its safe limit.", { maximumBytes: outputLimit }
    ));
    const collect = (target: Buffer[], chunk: Buffer): void => {
      resetIdleTimer();
      outputBytes += chunk.byteLength;
      if (outputBytes > outputLimit) return exceedOutputLimit();
      target.push(chunk);
    };
    const abort = (): void => terminate(new WorktreeServiceError("ABORTED", "The worktree operation was aborted."));
    const resetIdleTimer = (): void => {
      if (options.idleTimeoutMs === undefined || settled || terminationError !== undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => terminate(new WorktreeServiceError("OPERATION_TIMEOUT", "Git stopped reporting progress.", { stalled: true })), options.idleTimeoutMs);
      idleTimer.unref();
    };
    const timeoutTimer = setTimeout(() => {
      terminate(new WorktreeServiceError("OPERATION_TIMEOUT", "A Git operation exceeded its deadline."));
    }, timeoutMs);
    timeoutTimer.unref();
    resetIdleTimer();

    const collectPaths = (chunk: Buffer, select: (path: string) => boolean): void => {
      resetIdleTimer();
      const bytes = partialPath.length ? Buffer.concat([partialPath, chunk]) : chunk;
      const selected: Buffer[] = [];
      let start = 0;
      for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
        if (end - start + 1 > outputLimit) return exceedOutputLimit();
        if (select(bytes.toString("utf8", start, end))) {
          selected.push(bytes.subarray(start, end + 1));
        }
        start = end + 1;
      }
      if (bytes.length - start > outputLimit) return exceedOutputLimit();
      // Copy selected records together without retaining discarded parts of this chunk.
      if (selected.length) collect(stdout, Buffer.concat(selected));
      partialPath = Buffer.from(bytes.subarray(start));
    };
    stdoutStream.on("data", (chunk: Buffer) => {
      if (settled || terminationError !== undefined) return;
      if (options.selectOutputPath !== undefined) {
        try { collectPaths(chunk, options.selectOutputPath); }
        catch { terminate(new WorktreeServiceError("GIT_FAILED", "Git path selection failed.")); }
        return;
      }
      collect(stdout, chunk);
      if (transaction === undefined || stdinStream === null || transactionPrepared || terminationError !== undefined
        || !/^prepare: ok\r?$/mu.test(Buffer.concat(stdout).toString("utf8"))) return;
      transactionPrepared = true;
      void (async () => {
        try {
          await transaction.beforeCommit();
          if (settled || terminationError !== undefined) return;
          control.check();
          stdinStream.end("commit\n");
        } catch (error) {
          if (settled || terminationError !== undefined) return;
          transactionRejection = { error };
          stdinStream.end("abort\n");
        }
      })();
    });
    stderrStream.on("data", (chunk: Buffer) => {
      if (settled || terminationError) return;
      if (!options.consumeStderr) { collect(stderr, chunk); return; }
      try { if (options.consumeStderr(chunk)) resetIdleTimer(); }
      catch { terminate(new WorktreeServiceError("GIT_FAILED", "Git progress delivery failed.")); }
    });
    child.once("error", (error) => finish(() => reject(spawnError(error))));
    child.once("close", (code) => {
      if (settled) { confirmLateExit?.(); return; }
      const stdoutText = Buffer.concat(stdout).toString("utf8");
      const stderrText = Buffer.concat(stderr).toString("utf8");
      if (terminationError !== undefined) {
        finish(() => reject(terminationError));
        return;
      }
      if (transactionRejection !== undefined) {
        const { error } = transactionRejection;
        finish(() => reject(error));
        return;
      }
      if (code === null || (code !== 0 && !options.expectedExitCodes?.includes(code))) {
        finish(() => reject(new GitCommandError("Git command failed.", stderrText, code)));
        return;
      }
      if (partialPath.length > 0) {
        finish(() => reject(new GitCommandError("Git returned an incomplete path listing.", stderrText, code)));
        return;
      }
      if (transaction !== undefined && !/^commit: ok\r?$/mu.test(stdoutText)) {
        finish(() => reject(new GitCommandError("Git did not confirm the reference transaction.", stderrText, code)));
        return;
      }
      finish(() => resolve({ stdout: stdoutText, stderr: stderrText, exitCode: code }));
    });
    control.signal?.addEventListener("abort", abort, { once: true });
    if (control.signal?.aborted === true) abort();
    else if (writesInput && stdinStream !== null) {
      stdinStream.on("error", () => { /* Git supplies the command error on exit. */ });
      if (transaction !== undefined) stdinStream.write(transaction.commands);
      else stdinStream.end(options.input);
    }
  });
}

export async function restoreMissingWorktreeBranch(
  repositoryRoot: string,
  input: {
    readonly gitDirectory: string;
    readonly branchRef: string;
    readonly head: string;
    readonly expectedRefs: readonly { readonly ref: string; readonly objectId?: string }[];
  },
  control: WorktreeOperationControl,
  assertVacantCheckout: () => Promise<void>
): Promise<void> {
  const { branchRef, head, expectedRefs } = input;
  const gitDirectory = `--git-dir=${input.gitDirectory}`;
  const missingObjectId = "0".repeat(head.length);
  const commands = [
    "start",
    ...expectedRefs.flatMap(({ ref, objectId }) => ["option no-deref", `verify ${ref} ${objectId ?? missingObjectId}`]),
    "option no-deref", `create ${branchRef} ${head}`, "prepare", ""
  ].join("\n");
  try {
    await runGit([gitDirectory, "update-ref", "--stdin", "-m", "restore archived Joko worktree"], repositoryRoot, control, {
      refTransaction: {
        commands,
        beforeCommit: async () => {
          // File-based Git versions may accept a dangling symbolic ref in an OID comparison.
          // Check the raw refs while Git holds the transaction locks.
          for (const ref of [branchRef, ...expectedRefs.map(({ ref }) => ref)]) {
            const direct = await runGit([gitDirectory, "symbolic-ref", "--quiet", "--no-recurse", ref], repositoryRoot, control).then(
              () => false,
              (error: unknown) => {
                if (error instanceof GitCommandError && error.exitCode === 1) return true;
                throw error;
              }
            );
            if (!direct) throw new WorktreeServiceError("SESSION_CONFLICT", "A symbolic reference occupies the archive or restored branch.");
          }
          await assertVacantCheckout();
        }
      }
    });
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error;
    throw new WorktreeServiceError("SESSION_CONFLICT", "The archived branch could not be reserved at its recorded commit.");
  }
}

let noLazyFetchSupportedPromise: Promise<boolean> | undefined;

export async function supportsNoLazyFetch(control: WorktreeOperationControl): Promise<boolean> {
  if (noLazyFetchSupportedPromise === undefined) {
    noLazyFetchSupportedPromise = runGit(["--version"], undefined, control, { timeoutCapMs: 5_000 })
      .then((result) => {
        const match = /(\d+)\.(\d+)/u.exec(result.stdout);
        if (match === null) return false;
        const major = Number(match[1]);
        const minor = Number(match[2]);
        return major > 2 || (major === 2 && minor >= 45);
      })
      .catch(() => {
        noLazyFetchSupportedPromise = undefined;
        return false;
      });
  }
  return noLazyFetchSupportedPromise;
}

function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill.exe", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        detached: false,
        stdio: "ignore"
      });
      killer.unref();
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* Process already exited. */ }
  }
}

function spawnError(error: unknown): WorktreeServiceError {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code ?? "")
    : "";
  if (code === "ENOENT") return new WorktreeServiceError("GIT_NOT_FOUND", "Git is not installed or is unavailable.");
  return new WorktreeServiceError("GIT_FAILED", "Git could not be started safely.");
}
