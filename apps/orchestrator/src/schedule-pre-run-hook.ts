import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";

import { scheduleCheckDetails, scheduleCheckSucceeded, type ScheduleCheckDiagnosis, type SchedulePrecheckContext } from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { safeComputerEnvironment } from "@joko/tool-computer";
import type { PiResourceManager } from "./resource-manager.js";

const OUTPUT_CAP_BYTES = 8 * 1024;
const MAX_NEXT_CHECK_DELAY_MS = 24 * 60 * 60_000;
const FORCE_SETTLE_MS = 1_000;
const KILLER_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 2_147_483_647;
const POSIX_SHELL = "/bin/sh";
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;
const NODE_ALIAS = /^joko-node\s+/u;

const directoryProbes = new Map<string, Promise<string | undefined>>();

/** Never mistake a missing working directory for a missing shell or a syntax error. */
export async function probeScheduleWorkingDirectory(directory: string, timeoutMs: number | undefined, signal: AbortSignal | undefined,
  inspect: (path: string) => Promise<{ isDirectory(): boolean }> = stat): Promise<string | undefined> {
  const budget = Math.min(2_000, timeoutMs ?? 2_000);
  if (signal?.aborted || budget <= 0) return undefined;
  const notDirectory = "The pre-run hook working directory is not a directory (ENOTDIR).";
  let probe = directoryProbes.get(directory);
  if (!probe) {
    // A disconnected mount may outlive its caller. Share that outstanding
    // observation, without caching a completed result across occurrences.
    if (directoryProbes.size >= 16) return undefined;
    probe = Promise.resolve().then(() => inspect(directory)).then(
      entry => entry.isDirectory() ? undefined : notDirectory,
      (error: NodeJS.ErrnoException | undefined) => error?.code === "ENOENT"
        ? "The pre-run hook working directory does not exist (ENOENT)." : error?.code === "ENOTDIR" ? notDirectory : undefined
    ).finally(() => directoryProbes.delete(directory));
    directoryProbes.set(directory, probe);
  }
  return new Promise(resolve => {
    const finish = (result?: string) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => finish();
    const timer = setTimeout(cancel, budget);
    signal?.addEventListener("abort", cancel, { once: true });
    void probe.then(finish, cancel);
  });
}

const PR_GATE_NUMBER_OPTIONS = new Set([
  "--max-snapshot-failures", "--max-pass-attempts", "--retry-backoff-minutes", "--min-pass-spacing-minutes", "--max-silence-hours"
]);

/** Only this single-command form can check the watched PR outside a busy worker's workspace. */
export function isIndependentPullRequestGate(command: string, url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pull = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]*\/[a-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/iu.exec(url);
  const absolute = (path: string) => isAbsolute(path) && (process.platform !== "win32" || /^(?:[a-z]:[\\/]|\\\\)/iu.test(path));
  if (!pull || /[\r\n\0`$;&|<>*?()!%^~#{}[\]]/u.test(command) || (process.platform !== "win32" && command.includes("\\"))) return false;
  for (const [name, value] of Object.entries(env)) {
    if (!value?.trim()) continue;
    if (/^(?:PR_SNAPSHOT_SCRIPT|NODE_OPTIONS)$/iu.test(name)) return false;
    if (/^(?:JOKO|CINDY)_PR_STATE_DIR$/iu.test(name) && !absolute(value)) return false;
  }
  const args: string[] = [];
  const token = /(?:"([^"]+)"|'([^']+)'|([^\s"']+))(?:[ \t]+|$)/uy;
  const text = command.trim();
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match || (process.platform === "win32" && match[2] !== undefined)) return false;
    args.push(match[1] ?? match[2] ?? match[3]!);
  }
  const [runner, script] = args;
  if ((runner !== "node" && runner !== "joko-node") || !script || !absolute(script) || /[\\/]$/u.test(script)) return false;
  let index = 2;
  if (basename(script) === "pr-node.cjs") {
    if (args[index++] !== "pr-heartbeat-gate.mjs") return false;
  } else if (basename(script) !== "pr-heartbeat-gate.mjs") return false;
  let target: string | undefined, repo = false;
  while (index < args.length) {
    const arg = args[index++]!;
    if (arg === "--json" || arg === "--triggered" || arg === "--no-pacing") continue;
    if (arg === "--repo") {
      if (repo || args[index++]?.toLowerCase() !== pull[1]!.toLowerCase()) return false;
      repo = true;
    } else if (arg === "--state-dir") {
      if (!absolute(args[index++] ?? "")) return false;
    } else if (arg === "--rule") {
      if (!["default", "author_replies", "final"].includes(args[index++] ?? "")) return false;
    } else if (PR_GATE_NUMBER_OPTIONS.has(arg)) {
      if (!/^[1-9]\d*$/u.test(args[index++] ?? "")) return false;
    } else if (arg.startsWith("-") || target !== undefined) return false;
    else target = arg;
  }
  return target?.replace(/\/$/u, "").toLowerCase() === url.replace(/\/$/u, "").toLowerCase() || (repo && target === pull[2]);
}

export interface SchedulePreRunHookPayload {
  readonly event: "schedule-pre-run";
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly runId: string;
  readonly firedAt: number;
  readonly workingDir?: string;
  readonly lastFinishedAt?: number;
}

export interface SchedulePreRunHookInput {
  readonly command: string;
  /** Missing, non-finite, or non-positive means no timeout. */
  readonly timeoutMs?: number;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  /** Revalidate the original project and occurrence immediately before spawning. */
  readonly assertCurrent?: () => void;
  readonly stdinPayload: SchedulePreRunHookPayload;
  /** Signals to PR pre-run hooks that the PR watcher/listener is healthy and backoff is safe. */
  readonly pullRequestListenerHealthy?: boolean;
  readonly independentPullRequestUrl?: string;
  readonly now?: () => number;
}

/** GUI launches may omit CLI directories. Never use a project-relative path
 * or an overridden HOME to find executables for an independent PR check. */
export function independentGateSearchPath(path: string | undefined, accountHome: string | undefined): string {
  const dirs = new Set((path ?? "").split(delimiter).filter(dir => isAbsolute(dir)));
  if (!process.versions.electron && !process.execPath.includes(delimiter)) dirs.add(dirname(process.execPath));
  if (process.platform !== "win32") {
    dirs.add("/opt/homebrew/bin");
    dirs.add("/usr/local/bin");
    dirs.add("/usr/bin");
    dirs.add("/bin");
    if (accountHome && isAbsolute(accountHome) && accountHome !== "/" && !accountHome.includes(delimiter)
      && resolve(accountHome) === accountHome) {
      for (const suffix of [".volta/bin", ".fnm/current/bin", ".asdf/shims", ".local/share/mise/shims", ".mise/shims", ".local/node/bin", ".local/bin"]) {
        dirs.add(join(accountHome, suffix));
      }
    }
  }
  return [...dirs].join(delimiter);
}

export type SchedulePreRunHookStatus = "passed" | "skipped" | "failed" | "timed_out" | "aborted";
export type SchedulePreRunHookDecision = "run" | "skip" | "block";

export interface SchedulePreRunHookResult extends SchedulePrecheckContext {
  readonly status: SchedulePreRunHookStatus;
  readonly decision: SchedulePreRunHookDecision;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly checkSucceeded?: boolean;
  readonly recheckPending?: true;
  readonly checkDiagnosis?: ScheduleCheckDiagnosis;
  readonly checkPluginName?: string;
  /** Transient gate hint. Only the scheduler can change a due time. */
  readonly nextCheckAt?: number;
  readonly spawnError?: string;
  readonly error?: string;
}

export function resolveSchedulePreRunHookTimeout(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutMs)));
}

/** Resolve a stable runtime alias without persisting the installation-specific executable path. */
export function resolveScheduleHookCommand(command: string): {
  readonly command: string;
  readonly environment: Readonly<Record<string, string>>;
} {
  const trimmed = command.trim();
  if (!NODE_ALIAS.test(trimmed)) return { command, environment: {} };
  return {
    command: `"${process.execPath}" ${trimmed.replace(NODE_ALIAS, "")}`,
    environment: process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" }
  };
}

/**
 * Execute the language-neutral gate protocol. Process failures always become
 * a block result; only an exit code of zero can allow the scheduled run.
 */
export async function executeSchedulePreRunHook(
  input: SchedulePreRunHookInput
): Promise<SchedulePreRunHookResult> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  if (input.signal?.aborted === true) return abortedResult(0);
  const command = boundedCommand(input.command);
  const timeoutMs = resolveSchedulePreRunHookTimeout(input.timeoutMs);
  const stdin = JSON.stringify({ ...input.stdinPayload, recheckPendingSupported: true });
  const independent = input.independentPullRequestUrl !== undefined && isIndependentPullRequestGate(command, input.independentPullRequestUrl);
  // The packaged runtime can also run the recognized standalone Node gate.
  const resolved = resolveScheduleHookCommand(independent && process.versions.electron
    ? command.trim().replace(/^node\s+/u, "joko-node ") : command);
  const cwd = input.cwd?.trim() ? input.cwd : homedir();
  const env: NodeJS.ProcessEnv = {
    ...safeComputerEnvironment(process.env),
    ...resolved.environment,
    ...(input.pullRequestListenerHealthy === true
      ? { JOKO_PR_WEBHOOK_HEALTHY: "1", CINDY_PR_WEBHOOK_HEALTHY: "1" }
      : {})
  };

  if (independent) {
    let accountHome: string | undefined;
    try { accountHome = userInfo().homedir; } catch { /* No user-local fallback without a verified account. */ }
    env["PATH"] = independentGateSearchPath(env["PATH"], accountHome);
  }

  return new Promise<SchedulePreRunHookResult>((resolve) => {
    const stdout = new BoundedText(OUTPUT_CAP_BYTES);
    const recheck = new RecheckMarker(input.stdinPayload.runId);
    const stderr = new BoundedText(OUTPUT_CAP_BYTES);
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let syntaxError: string | undefined;

    const finish = (exitCode: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      input.signal?.removeEventListener("abort", onAbort);
      const status: SchedulePreRunHookStatus = aborted
        ? "aborted"
        : timedOut
          ? "timed_out"
          : spawnError !== undefined
            ? "failed"
            : exitCode === 0
              ? "passed"
              : exitCode === 2
                ? "skipped"
                : "failed";
      const normalizedSpawnError = spawnError === undefined
        ? undefined
        : redactSecrets(spawnError).slice(0, 2_048);
      const output = hookOutput(stdout.text());
      const finishedAt = now();
      const nextCheckAt = status === "skipped" && !stdout.truncated ? parseNextCheckAt(output.text, finishedAt) : undefined;
      const checkSucceeded = status === "passed" || (status === "skipped" && !stdout.truncated && output.healthy);
      const hint = status === "failed" && exitCode !== null && !stdout.truncated && output.diagnosis !== undefined
        ? prCheckFailureHint(output.diagnosis) : undefined;
      const error = normalizedSpawnError ?? syntaxError ?? (
        timedOut
          ? `Pre-run hook timed out after ${timeoutMs ?? 0}ms.`
          : !aborted && exitCode === null
            ? "Pre-run hook exited without a valid result."
            : hint?.message
      );
      resolve({
        status,
        decision: status === "passed" ? "run" : status === "skipped" ? "skip" : "block",
        exitCode,
        durationMs: Math.max(0, finishedAt - startedAt),
        stdout: output.text,
        stderr: hookOutput(stderr.text()).text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        timedOut,
        aborted,
        ...(checkSucceeded ? { checkSucceeded: true } : {}),
        ...(status === "passed" && recheck.accepted() ? { recheckPending: true } : {}),
        ...(hint === undefined ? {} : { checkDiagnosis: hint.kind }),
        ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
        ...(normalizedSpawnError === undefined ? {} : { spawnError: normalizedSpawnError }),
        ...(error === undefined ? {} : { error })
      });
    };

    const terminate = (cause: "timeout" | "abort"): void => {
      if (settled || timedOut || aborted) return;
      timedOut = cause === "timeout";
      aborted = cause === "abort";
      if (timer !== undefined) clearTimeout(timer);
      stopProcessTree(child, () => {
        if (settled) return;
        forceTimer = setTimeout(() => finish(null), FORCE_SETTLE_MS);
        forceTimer.unref?.();
      });
    };
    const onAbort = (): void => terminate("abort");

    const launch = async (): Promise<void> => {
      let remainingTimeoutMs = timeoutMs;
      const checkStartedAt = performance.now();
      const budgetExpired = () => {
        if (input.signal?.aborted) aborted = true;
        if (timeoutMs !== undefined) {
          remainingTimeoutMs = Math.ceil(timeoutMs - (performance.now() - checkStartedAt));
          if (remainingTimeoutMs <= 0 && !aborted) timedOut = true;
        }
        return aborted || timedOut;
      };
      const workingDirectoryError = async (error: unknown) => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR" || budgetExpired()) return undefined;
        return probeScheduleWorkingDirectory(cwd, remainingTimeoutMs, input.signal);
      };
      try {
        input.assertCurrent?.();
        if (input.cwd?.trim()) {
          const issue = await probeScheduleWorkingDirectory(cwd, remainingTimeoutMs, input.signal);
          if (budgetExpired() || issue) {
            finish(null, issue);
            return;
          }
          input.assertCurrent?.();
        }
        if (process.platform !== "win32") {
          const check = await new Promise<{ error: ExecFileException | null; output: string }>(complete => {
            execFile(POSIX_SHELL, ["-n", "-c", resolved.command], {
              cwd, env, encoding: "utf8", maxBuffer: OUTPUT_CAP_BYTES,
              timeout: Math.max(1, Math.min(SYNTAX_CHECK_TIMEOUT_MS, remainingTimeoutMs ?? SYNTAX_CHECK_TIMEOUT_MS)),
              ...(input.signal === undefined ? {} : { signal: input.signal })
            }, (error, _stdout, output) => complete({ error, output }));
          });
          if (budgetExpired()) {
            finish(null);
            return;
          }
          if (check.error !== null) {
            const issue = await workingDirectoryError(check.error);
            if (budgetExpired() || issue) {
              finish(null, issue);
              return;
            }
            stderr.append(check.output);
            syntaxError = typeof check.error.code === "number"
              ? "The pre-run hook command has invalid POSIX shell syntax."
              : "Could not check the pre-run hook command's POSIX shell syntax.";
            finish(null);
            return;
          }
          input.assertCurrent?.();
        }
        if (input.signal?.aborted === true) {
          aborted = true;
          finish(null);
          return;
        }
        child = spawn(resolved.command, {
          shell: process.platform === "win32" ? true : POSIX_SHELL,
          cwd, env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32"
        });
      } catch (error) {
        const issue = await workingDirectoryError(error);
        budgetExpired();
        finish(null, issue ?? (error instanceof Error ? error.message : "Pre-run hook could not start."));
        return;
      }

      if (remainingTimeoutMs !== undefined) {
        timer = setTimeout(() => terminate("timeout"), remainingTimeoutMs);
        timer.unref?.();
      }
      input.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout.append(chunk);
        recheck.append(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => stderr.append(chunk));
      let failedToStart = false;
      child.once("error", (error) => {
        failedToStart = true;
        void workingDirectoryError(error).then(issue => {
          budgetExpired();
          finish(null, issue ?? error.message);
        });
      });
      child.once("close", (exitCode) => { if (!failedToStart) finish(exitCode); });
      child.stdin?.on("error", () => undefined);
      try {
        child.stdin?.end(stdin);
      } catch {
        // A gate that exits immediately may close stdin before the payload write.
      }
    };
    void launch();
  });
}

// A probe can supply untrusted metadata, not display text. Strip its control
// lines even on malformed, truncated or non-failing output and self-test replay.
function hookOutput(raw: string): { text: string; diagnosis: string | undefined; healthy: boolean } {
  const prefix = "JOKO_PR_CHECK_DIAGNOSIS ";
  const markers: string[] = [];
  let healthy = false;
  const text = raw.split("\n").filter(line => {
    if (/^(?:JOKO|CINDY)_RECHECK_PENDING=/u.test(line)) return false;
    if (/^(?:JOKO|CINDY)_PRECHECK_OK\r?$/u.test(line)) {
      healthy = true;
      return false;
    }
    if (!line.startsWith(prefix)) return true;
    markers.push(line.slice(prefix.length));
    return false;
  }).join("\n");
  return { text, diagnosis: markers.length === 1 ? markers[0] : undefined, healthy };
}

function parseNextCheckAt(stdout: string, finishedAt: number): number | undefined {
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^(?:JOKO|CINDY)_NEXT_CHECK_AT=(\d+)$/u.exec(line.trim());
    if (!match) continue;
    const at = Number(match[1]);
    if (!Number.isSafeInteger(at) || at <= finishedAt) continue;
    return Math.min(at, finishedAt + MAX_NEXT_CHECK_DELAY_MS);
  }
  return undefined;
}

function prCheckFailureHint(payload: string): { kind: ScheduleCheckDiagnosis; message: string } | undefined {
  let value: unknown;
  try { value = JSON.parse(payload); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { kind, host, failures, retryAt } = value as Record<string, unknown>;
  if (typeof failures !== "number" || !Number.isSafeInteger(failures) || failures < 1 ||
    typeof retryAt !== "number" || !Number.isSafeInteger(retryAt) || retryAt < 1 || retryAt > 8_640_000_000_000_000) {
    return undefined;
  }
  switch (kind) {
    case "auth": return { kind, message: "The PR check reported an authentication failure. Check the code host sign-in and repository access." };
    case "dns": return typeof host === "string" && /^[A-Za-z0-9.-]{1,253}$/u.test(host)
      ? { kind, message: "The PR check could not resolve the code host. Check DNS on the device running the schedule." } : undefined;
    case "timeout": return { kind, message: "The PR check timed out. Check the connection to the code host." };
    case "rate-limit": return { kind, message: "The PR check reached the code host's rate limit. Wait for it to reset before retrying." };
    default: return undefined;
  }
}

export type ScheduleHookResources = Pick<PiResourceManager, "scheduleHookPluginIssue">;

function precheckScriptName(command: string): string | undefined {
  const parsed = /^(?:(node|joko-node|python3?|bash|(?:powershell|pwsh)\s+-ExecutionPolicy\s+Bypass\s+-File)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/iu.exec(command.trim());
  if (!parsed) return undefined;
  const file = parsed[2] ?? parsed[3] ?? parsed[4]!;
  if (/[\r\n`$;&|<>]/u.test(file)) return undefined;
  const runner = parsed[1]?.toLowerCase();
  const suffix = runner === "node" || runner === "joko-node" ? /\.(?:mjs|js|cjs)$/iu
    : runner?.startsWith("python") ? /\.py$/iu : runner === "bash" ? /\.sh$/iu
      : runner ? /\.ps1$/iu : /\.(?:bat|cmd|exe)$/iu;
  const name = win32.basename(file);
  return suffix.test(name) && redactSecrets(name) === name ? name : undefined;
}

function incompletePrecheck(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 4096) return false;
  try {
    const report: unknown = JSON.parse(value);
    return typeof report === "object" && report !== null && "incomplete" in report && report.incomplete === true
      && "error" in report && !!report.error;
  } catch { return false; }
}

export const PRECHECK_HISTORY_LIMIT = 32;

/** Continuity is established from earlier completed checks of the same schedule, newest first. */
export function withSchedulePrecheckContext(result: SchedulePreRunHookResult, command: string,
  previous: readonly { readonly status: string; readonly detail?: unknown }[]): SchedulePreRunHookResult {
  if (result.decision !== "block" || result.aborted || result.status === "aborted") return result;
  const code = result.timedOut ? "ETIMEDOUT"
    : /\bHTTP [45]\d{2}\b/iu.exec(result.stderr)?.[0].toUpperCase()
      ?? /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError)\b/u.exec(result.stderr)?.[0]
      ?? (result.exitCode === null ? undefined : `exit ${result.exitCode}`);
  let failures: number | undefined = 1;
  for (const { status, detail } of previous.slice(0, PRECHECK_HISTORY_LIMIT)) {
    if (!detail || typeof detail !== "object" || !("preRunHook" in detail)) break;
    const hook = detail.preRunHook;
    if (!hook || typeof hook !== "object") break;
    const prior = hook as Record<string, unknown>;
    if (prior["checkSource"] === "pr-status") continue;
    if (prior["checkSucceeded"] === true || prior["aborted"] === true) break;
    if (status === "failed" && prior["decision"] === "block") {
      const saved = prior["precheckFailures"];
      if (typeof saved === "number" && Number.isSafeInteger(saved) && saved > 0) {
        failures += saved;
        break;
      }
    } else if (status !== "skipped" || prior["decision"] !== "skip" || prior["stdoutTruncated"] === true ||
      !(prior["incompleteCheck"] === true || incompletePrecheck(prior["stdoutSummary"]))) break;
    if (++failures > PRECHECK_HISTORY_LIMIT) {
      failures = undefined;
      break;
    }
  }
  return { ...result, ...scheduleCheckDetails({ ...result, precheckScript: precheckScriptName(command), precheckCode: code,
    precheckFailures: failures }) };
}

/** Call after the original authority has been revalidated. A diagnostic can never change a gate's decision. */
export function withScheduleHookPluginIssue(result: SchedulePreRunHookResult,
  resources: ScheduleHookResources | undefined, input: { backendId: string; targetId: string; command: string }
): SchedulePreRunHookResult {
  if (!resources || result.decision !== "block" || result.aborted || result.status === "aborted") return result;
  try {
    const issue = resources.scheduleHookPluginIssue(input);
    if (!issue) return result;
    const state = issue.checkDiagnosis === "plugin-disabled" ? "disabled" : "uninstalled";
    // Missing-module errors can echo the private package path, environment and command arguments.
    const { spawnError: _spawnError, ...gate } = result;
    return { ...gate, ...issue, stdout: "", stderr: "", error: `The pre-run check references the ${state} plugin ${issue.checkPluginName}.` };
  } catch {
    return result;
  }
}

export function schedulePreRunSkipSummary(result: SchedulePreRunHookResult): string {
  const prefix = `Pre-run hook exit ${result.exitCode ?? "?"} — ${result.durationMs}ms`;
  const line = result.stdout.trim().split(/\r?\n/u, 1)[0] ?? "";
  if (line === "") return prefix;
  return `${prefix} — ${line.length > 200 ? `${line.slice(0, 200)}…` : line}`;
}

export function schedulePreRunFailureSummary(result: SchedulePreRunHookResult): string {
  if (result.status === "timed_out") return result.error ?? "Pre-run hook timed out.";
  if (result.error !== undefined) return `Pre-run hook failed: ${result.error}`;
  return `Pre-run hook failed with exit code ${result.exitCode ?? "unknown"}.`;
}

/** Strip command output before the result crosses a durable persistence boundary. */
export function durableSchedulePreRunHookResult(
  result: SchedulePreRunHookResult
): Omit<SchedulePreRunHookResult, "stdout" | "stderr" | "spawnError" | "nextCheckAt"> & {
  readonly stdoutSummary?: string;
  readonly stderrSummary?: string;
  readonly incompleteCheck?: boolean;
} {
  const stdoutSummary = singleLine(redactHookOutput(result.stdout), 512);
  const stderrSummary = singleLine(redactHookOutput(result.stderr), 512);
  return {
    status: result.status,
    decision: result.decision,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    stdoutTruncated: result.stdoutTruncated,
    stderrTruncated: result.stderrTruncated,
    timedOut: result.timedOut,
    aborted: result.aborted,
    ...(scheduleCheckSucceeded(result) ? { checkSucceeded: true } : {}),
    ...(result.recheckPending && result.decision === "run" && scheduleCheckSucceeded(result) ? { recheckPending: true } : {}),
    ...(result.decision === "skip" && !result.stdoutTruncated && incompletePrecheck(result.stdout) ? { incompleteCheck: true } : {}),
    ...scheduleCheckDetails(result),
    ...(result.error === undefined ? {} : { error: redactHookOutput(result.error).slice(0, 2_048) }),
    ...(stdoutSummary === "" ? {} : { stdoutSummary }),
    ...(stderrSummary === "" ? {} : { stderrSummary })
  };
}

function boundedCommand(value: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 32_768 || value.includes("\0")) {
    throw new TypeError("Pre-run hook command is invalid.");
  }
  return value;
}

function abortedResult(durationMs: number): SchedulePreRunHookResult {
  return {
    status: "aborted",
    decision: "block",
    exitCode: null,
    durationMs,
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: true
  };
}

function stopProcessTree(child: ChildProcess | undefined, complete: () => void): void {
  const pid = child?.pid;
  const stopDirect = (): void => {
    try {
      child?.kill("SIGKILL");
    } catch {
      // A concurrently exiting process needs no further action.
    }
  };
  if (pid === undefined) {
    stopDirect();
    complete();
    return;
  }
  if (process.platform === "win32") {
    let killer: ChildProcess;
    try {
      killer = spawn("taskkill.exe", ["/pid", String(pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore"
      });
    } catch {
      stopDirect();
      complete();
      return;
    }
    let finished = false;
    const finish = (killed: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (!killed) stopDirect();
      complete();
    };
    const deadline = setTimeout(() => {
      try { killer.kill("SIGKILL"); } catch { /* The helper may already have exited. */ }
      finish(false);
    }, KILLER_TIMEOUT_MS);
    deadline.unref();
    killer.once("error", () => finish(false));
    killer.once("close", code => finish(code === 0));
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    stopDirect();
  }
  complete();
}

function singleLine(value: string, maximum: number): string {
  const line = value.replace(/[\r\n\t]+/gu, " ").replace(/\s+/gu, " ").trim();
  return line.length <= maximum ? line : `${line.slice(0, maximum - 1)}…`;
}

function redactHookOutput(value: string): string {
  return redactSecrets(value).replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|passwd|secret|cookie|credentials?)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
    "$1=[REDACTED]"
  );
}

// The display buffer stops at 8 KiB. A second marker anywhere in the stream
// still invalidates the first one. Keep at most a marker and a possible CR.
class RecheckMarker {
  readonly #expected: readonly string[];
  readonly #limit: number;
  #bytes = 0;
  #line: string | undefined = "";
  #found = false;
  #invalid = false;

  constructor(runId: string) {
    this.#expected = ["JOKO", "CINDY"].map(prefix => Buffer.from(prefix + "_RECHECK_PENDING=" + runId).toString("latin1"));
    this.#limit = Math.max(...this.#expected.map(marker => marker.length)) + 1;
  }

  append(chunk: Buffer | string): void {
    if (this.#invalid) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      this.#bytes += end - start;
      this.#line = this.#line !== undefined && this.#line.length + end - start <= this.#limit
        ? this.#line + bytes.toString("latin1", start, end) : undefined;
      if (newline < 0) return;
      this.#bytes++;
      if (this.#line !== undefined && this.#expected.includes(this.#line.replace(/\r$/u, ""))) {
        if (this.#found || this.#bytes > OUTPUT_CAP_BYTES) {
          this.#invalid = true;
          return;
        }
        this.#found = true;
      }
      this.#line = "";
      start = end + 1;
    }
  }

  accepted(): boolean {
    const final = this.#line !== undefined && this.#expected.includes(this.#line);
    return !this.#invalid && (final ? !this.#found && this.#bytes <= OUTPUT_CAP_BYTES : this.#found);
  }
}

class BoundedText {
  readonly #maximumBytes: number;
  readonly #chunks: Buffer[] = [];
  #byteLength = 0;
  truncated = false;

  constructor(maximumBytes: number) {
    this.#maximumBytes = maximumBytes;
  }

  append(value: Buffer | string): void {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
    const remaining = this.#maximumBytes - this.#byteLength;
    if (remaining <= 0) {
      this.truncated = true;
      return;
    }
    if (chunk.byteLength <= remaining) {
      this.#chunks.push(chunk);
      this.#byteLength += chunk.byteLength;
      return;
    }
    this.#chunks.push(chunk.subarray(0, remaining));
    this.#byteLength += remaining;
    this.truncated = true;
  }

  text(): string {
    return Buffer.concat(this.#chunks, this.#byteLength).toString("utf8");
  }
}
