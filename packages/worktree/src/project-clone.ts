import { lstatSync, realpathSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";

const cloneTimeoutMs = 60 * 60_000;
const stalledTimeoutMs = 5 * 60_000;

export type ProjectClonePhase = "connecting" | "enumerating" | "counting" | "compressing" | "receiving" | "resolving" | "checkout" | "filtering";
export interface ProjectCloneProgress {
  readonly phase: ProjectClonePhase;
  readonly percent?: number;
  readonly done?: number;
  readonly total?: number;
  readonly bytes?: number;
  readonly bytesPerSecond?: number;
}
export type ProjectCloneFailure = "cancelled" | "directory_not_empty" | "disk_full" | "auth_failed" | "not_found"
  | "network_error" | "git_unavailable" | "timeout" | "stalled_timeout" | "changed" | "unknown";

export class ProjectCloneError extends Error {
  constructor(readonly reason: ProjectCloneFailure, readonly exitUnconfirmed = false) {
    super("Project clone failed (" + reason + ").");
    this.name = "ProjectCloneError";
  }
}

function failure(raw: string): ProjectCloneFailure {
  if (/no space left|enospc|disk full/iu.test(raw)) return "disk_full";
  if (/not an empty directory/iu.test(raw)) return "directory_not_empty";
  if (/authentication failed|permission denied|access denied|terminal prompts disabled|could not read (?:password|username)|host key verification failed|error:\s*40[13]|invalid username/iu.test(raw)) return "auth_failed";
  if (/repository.*not found|does not appear to be a git repository|error:\s*404/iu.test(raw)) return "not_found";
  if (/unable to access|could not resolve|proxy connect|connect.*(?:failed|reset|refused|timed out|closed)|(?:failed|could not) to connect|network is unreachable|unexpected disconnect|early eof|ssl|tls|broken pipe|rpc failed|error:\s*5\d\d/iu.test(raw)) return "network_error";
  return "unknown";
}

const phases: Record<string, ProjectClonePhase> = {
  "Enumerating objects": "enumerating", "Counting objects": "counting", "Compressing objects": "compressing",
  "Receiving objects": "receiving", "Resolving deltas": "resolving", "Updating files": "checkout",
  "Checking out files": "checkout", "Filtering content": "filtering"
};
function quantity(value: string, unit: string): number | undefined {
  const count = Math.round(Number(value) * 1024 ** ["bytes", "KiB", "MiB", "GiB", "TiB"].indexOf(unit));
  return Number.isSafeInteger(count) ? count : undefined;
}

// Only bounded numeric progress is public. Stderr can contain Git helpers'
// diagnostics, credentials and arbitrary remote text.
export function readCloneProgress(line: string): ProjectCloneProgress | undefined {
  const match = /^(?:remote: *)?([A-Za-z ]{1,32}):\s*(\d{1,15})(?:%\s*\((\d{1,15})\/(\d{1,15})\))?(?:,\s*(\d+(?:\.\d+)?) (bytes|KiB|MiB|GiB|TiB)(?:\s*\|\s*(\d+(?:\.\d+)?) (bytes|KiB|MiB|GiB|TiB)\/s)?)?(?:, done\.)?\s*$/u.exec(line.trim());
  if (!match || !Object.hasOwn(phases, match[1]!)) return;
  const phase = phases[match[1]!]!;
  if (match[3] === undefined) return { phase, done: Number(match[2]) };
  const percent = Number(match[2]), done = Number(match[3]), total = Number(match[4]);
  if (percent > 100 || !total || done > total) return;
  const bytes = match[5] ? quantity(match[5], match[6]!) : undefined;
  const rate = match[7] ? quantity(match[7], match[8]!) : undefined;
  return { phase, percent, done, total, ...(bytes !== undefined && { bytes }), ...(rate !== undefined && { bytesPerSecond: rate }) };
}

function cloneEnvironment(directory: string, protocol: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && /^(?:PATH|HOME|USER|USERPROFILE|LOGNAME|TMP|TEMP|TMPDIR|WINDIR|SYSTEMROOT|SYSTEMDRIVE|HOMEDRIVE|HOMEPATH|COMSPEC|PATHEXT|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|APPDATA|LOCALAPPDATA|XDG_(?:CONFIG|RUNTIME|DATA)_HOME|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|SSH_AUTH_SOCK|GH_CONFIG_DIR|(?:NO|HTTP|HTTPS|ALL)_PROXY|SSL_CERT_(?:FILE|DIR))$/iu.test(key)) {
      env[key] = value;
    }
  }
  for (const key of Object.keys(env)) if (key.toLowerCase() === "path") {
    env[key] = env[key]!.split(delimiter).filter(part => isAbsolute(part) && resolve(part) !== directory).join(delimiter);
  }
  return { ...env, LANG: "C", GIT_CEILING_DIRECTORIES: dirname(directory), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
    SSH_ASKPASS_REQUIRE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "", GH_PROMPT_DISABLED: "1",
    GIT_ALLOW_PROTOCOL: protocol, GIT_SSH_VARIANT: "ssh", GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes" };
}

export async function assertEmptyCloneDirectory(directory: string): Promise<void> {
  const handle = await opendir(directory);
  try { if (await handle.read()) throw new ProjectCloneError("directory_not_empty"); }
  finally { await handle.close(); }
}

export interface ProjectCloneRequest {
  readonly url: string;
  readonly directory: string;
  readonly shallow?: boolean;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly progress?: (progress: ProjectCloneProgress) => void;
}

/** Clone into an already reserved empty folder. The caller owns registration
 * and cleanup. Git cannot delete the user's enclosing folder on failure. */
export async function cloneProjectRepository(input: ProjectCloneRequest) {
  const { directory, signal, url } = input;
  const remote = URL.parse(url);
  if (!remote || !["http:", "https:", "ssh:"].includes(remote.protocol) || remote.href !== url || url.length > 4096
    || remote.search || remote.hash || remote.password || !remote.hostname || remote.hostname.startsWith("-") || remote.pathname === "/"
    || remote.username && (remote.protocol !== "ssh:" || !/^[a-z0-9_][\w.-]*$/iu.test(remote.username))
    || !isAbsolute(directory) || resolve(directory) !== directory || dirname(directory) === directory) throw new ProjectCloneError("changed");
  input.assertCurrent();
  const original = lstatSync(directory, { bigint: true });
  const check = () => {
    input.assertCurrent();
    const entry = lstatSync(directory, { bigint: true });
    if (!entry.isDirectory() || !original.ino || entry.ino !== original.ino || entry.dev !== original.dev
      || entry.birthtimeNs !== original.birthtimeNs || realpathSync.native(directory) !== directory) throw new ProjectCloneError("changed");
  };
  check();
  await assertEmptyCloneDirectory(directory);
  check();
  if (signal.aborted) throw new ProjectCloneError("cancelled");
  const retired = new AbortController();
  const active = AbortSignal.any([signal, retired.signal]);
  const guard = setInterval(() => { try { check(); } catch { retired.abort(); } }, 1_000);
  guard.unref();
  let diagnostics = "", partial = "", last: string | undefined;
  const consumeStderr = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    diagnostics = (diagnostics + text).slice(-16_384);
    const lines = (partial + text).split(/[\r\n]/u);
    partial = lines.pop()!.slice(-1024);
    let active = false;
    for (const line of lines) {
      if (line.length > 1024) continue;
      const progress = readCloneProgress(line);
      if (!progress) continue;
      const key = [progress.phase, progress.done, progress.total, progress.bytes, progress.percent].join("/");
      if (key === last) continue;
      last = key;
      active = true;
      input.progress?.(progress);
    }
    return active;
  };
  try {
    input.progress?.({ phase: "connecting" });
    const github = remote.origin === "https://github.com";
    const flags = ["-c", "core.hooksPath=", "-c", "core.fsmonitor=false", "-c", "http.followRedirects=false",
      ...(github ? ["-c", "credential.https://github.com.helper=!gh auth git-credential"] : [])];
    await runGit([...flags, "clone", "--progress", "--no-recurse-submodules", "--template=",
      ...(input.shallow ? ["--depth", "1"] : []), "--", url, "."], directory,
      { signal: active, check, remaining: limit => Math.min(cloneTimeoutMs, limit) },
      { timeoutCapMs: cloneTimeoutMs, idleTimeoutMs: stalledTimeoutMs, inheritEnvironment: false, consumeStderr,
        environment: cloneEnvironment(directory, remote.protocol.slice(0, -1)) });
    check();
    if (active.aborted) throw new ProjectCloneError(retired.signal.aborted ? "changed" : "cancelled");
  } catch (error) {
    const runner = error instanceof WorktreeServiceError ? error : undefined;
    const reason = retired.signal.aborted ? "changed" : signal.aborted ? "cancelled"
      : error instanceof ProjectCloneError ? error.reason
      : runner?.code === "GIT_NOT_FOUND" ? "git_unavailable" : runner?.code === "OPERATION_TIMEOUT"
        ? runner.details?.stalled ? "stalled_timeout" : "timeout" : failure(diagnostics);
    throw new ProjectCloneError(reason, runner?.details?.gitExitUnconfirmed === true);
  } finally { clearInterval(guard); }
}
