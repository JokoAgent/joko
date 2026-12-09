import { createHash, randomUUID } from "node:crypto";
import { constants as FS_CONSTANTS } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { piError } from "./errors.js";
import { readManagedSubagentRecoveryInventory } from "./managed-subagent-process-inventory.js";

const RUN_FORMAT = 1;
const MAX_STATUS_BYTES = 512 * 1024;
const MAX_CONTROL_BYTES = 64 * 1024;
const RUNNER_HEARTBEAT_STALE_MS = 10_000;
const PRIVATE_FILE_READ_ATTEMPTS = 8;
const PRIVATE_FILE_READ_RETRY_MS = 2;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SESSION_KEY_PATTERN = /^[0-9a-f]{40}$/u;
const TERMINAL_STATES = new Set(["completed", "failed", "aborted"]);
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

interface DurableRunStatus {
  readonly format: number;
  readonly runId: string;
  readonly launchToken: string;
  readonly productSessionId: string;
  readonly taskId: string;
  readonly state: string;
  readonly runnerPid: number;
  readonly runnerInstanceId: string;
  readonly runnerScript: string;
  readonly runnerScriptSha256: string;
  readonly heartbeatAt?: number;
  readonly nativeSessionPath?: string;
  readonly error?: string;
}

interface CorruptDeadRunRecovery {
  readonly statusPath: string;
  readonly corruptBytes: Buffer;
  readonly corruptStat: import("node:fs").Stats;
  readonly failedStatus: DurableRunStatus;
}

interface ValidatedDurableRun {
  readonly directory: string;
  readonly status: DurableRunStatus;
  readonly config: Readonly<Record<string, unknown>>;
  readonly providerId?: string;
  readonly claimPid?: number;
  readonly hasRunnerClaim: boolean;
  /** In-memory proof from this pass's uncached OS inventory; never persisted. */
  readonly processExitVerified?: true;
  readonly pendingCorruptRecovery?: CorruptDeadRunRecovery;
}

export interface ManagedSubagentRecoveryRunInput {
  readonly productSessionId: string;
  readonly runnerProductGeneration: number;
  readonly providerId: string;
  readonly runId: string;
  readonly runnerPid: number;
  readonly runnerInstanceId: string;
  readonly trustedRunnerScriptSha256: string;
  readonly trustedNodeExecutable: string;
  readonly inspectRunnerProcess: (pid: number) => Promise<ManagedSubagentRunnerProcessInspection | undefined>;
  /** Trusted digest from a service-side one-shot launch reservation. */
  readonly runnerPublicKeyDigest?: string;
  /** Exact reservation identifier copied into every durable ownership manifest. */
  readonly runnerReservationId?: string;
  /** The launch key is primary authority; retain exact artifacts without an OS process API. */
  readonly skipProcessInspection?: boolean;
  /** Journal validation only; never authorizes restoration of a dead runner. */
  readonly allowTerminalTransitionSource?: boolean;
}

export interface ManagedSubagentRunnerProcessInspection {
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly processIdentity: string;
}

export interface ManagedSubagentRecoveryRun {
  readonly directory: string;
  readonly runnerPid: number;
  readonly runnerInstanceId: string;
  readonly runnerScriptSha256: string;
  readonly processIdentity: string;
}

export const MANAGED_SUBAGENT_RUN_ROOT_ENV = "JOKO_PI_SUBAGENT_RUN_ROOT";
export const MANAGED_SUBAGENT_NODE_ENV = "JOKO_PI_SUBAGENT_NODE_EXECUTABLE";

export function managedSubagentRunRoot(sessionRoot: string): string {
  if (!isAbsolute(sessionRoot) || resolve(sessionRoot) !== sessionRoot) {
    throw piError("PI_SUBAGENT_ROOT_INVALID", "Managed background run storage requires a normalized absolute Pi Session Root", "provision");
  }
  return join(sessionRoot, "subagent-runs");
}

export function managedSubagentSessionKey(productSessionId: string): string {
  return createHash("sha256").update(productSessionId).digest("hex").slice(0, 40);
}

/**
 * Resolves one live managed runner from the service-owned durable root. Every
 * path component and manifest is joined from the fixed root; request data can
 * select only an exact hashed Session and UUID Run beneath it.
 */
export async function validateManagedSubagentRecoveryRun(
  root: string,
  input: ManagedSubagentRecoveryRunInput
): Promise<ManagedSubagentRecoveryRun> {
  const normalizedRoot = resolve(root);
  if (!isAbsolute(root) || normalizedRoot !== root || input.productSessionId.trim() === ""
      || !Number.isSafeInteger(input.runnerProductGeneration) || input.runnerProductGeneration < 0
      || !UUID_PATTERN.test(input.runId) || !UUID_PATTERN.test(input.runnerInstanceId)
      || !Number.isSafeInteger(input.runnerPid) || input.runnerPid < 1
      || !/^[0-9a-f]{64}$/u.test(input.trustedRunnerScriptSha256)
      || (input.runnerPublicKeyDigest !== undefined && !/^[0-9a-f]{64}$/u.test(input.runnerPublicKeyDigest))
      || (input.runnerReservationId !== undefined && !UUID_PATTERN.test(input.runnerReservationId))
      || (input.runnerPublicKeyDigest === undefined) !== (input.runnerReservationId === undefined)
      || !isAbsolute(input.trustedNodeExecutable) || resolve(input.trustedNodeExecutable) !== input.trustedNodeExecutable
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.providerId)) {
    throw piError("PI_SUBAGENT_RECOVERY_FENCE_INVALID", "Managed background recovery fence is invalid", "provision");
  }
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(root), root)) {
    throw piError("PI_SUBAGENT_ROOT_UNSAFE", "Managed background run storage is not a canonical private directory", "provision");
  }
  const sessionDirectory = join(root, managedSubagentSessionKey(input.productSessionId));
  const directory = join(sessionDirectory, input.runId);
  assertContained(root, sessionDirectory);
  assertContained(sessionDirectory, directory);
  for (const candidate of [sessionDirectory, directory]) {
    const info = await lstat(candidate);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(candidate), candidate)) {
      throw piError("PI_SUBAGENT_RUN_DIRECTORY_UNSAFE", "Managed background recovery path is aliased or unavailable", "provision");
    }
  }

  const [statusValue, configValue, ownerValue, claimValue] = await Promise.all([
    readBoundedJson(join(directory, "status.json")),
    readBoundedJson(join(directory, "config.json")),
    readBoundedJson(join(directory, "owner.json")),
    readBoundedJson(join(directory, "runner.claim.json"))
  ]);
  if (!isDurableRunStatus(statusValue, input.runId, input.productSessionId)) {
    throw piError("PI_SUBAGENT_STATUS_INVALID", "Managed background recovery status failed exact ownership validation", "provision");
  }
  const status = statusValue;
  const statusRecord = statusValue as unknown as Record<string, unknown>;
  const runnerScript = join(directory, "joko-managed-subagent-runner.cjs");
  if (!isRunManifest(configValue, status, runnerScript) || !isRunOwnerManifest(ownerValue, status, runnerScript)
      || (input.allowTerminalTransitionSource === true
        ? status.state !== "running" && !TERMINAL_STATES.has(status.state)
        : status.state !== "running")
      || status.runnerPid !== input.runnerPid
      || status.runnerInstanceId !== input.runnerInstanceId
      || status.runnerScriptSha256 !== input.trustedRunnerScriptSha256
      || !isRunnerClaim(claimValue, status, input.trustedRunnerScriptSha256, ownerValue)) {
    throw piError("PI_SUBAGENT_RUNNER_IDENTITY_INVALID", "Managed background recovery runner fence failed exact validation", "provision");
  }
  const config = configValue as Record<string, unknown>;
  const owner = ownerValue as Record<string, unknown>;
  const claim = claimValue as Record<string, unknown>;
  const route = config["route"];
  if (config["runDir"] !== directory || config["productGeneration"] !== input.runnerProductGeneration
      || config["nativeAuthRequired"] !== true || route === null || typeof route !== "object" || Array.isArray(route)
      || (route as Record<string, unknown>)["provider"] !== input.providerId
      || (input.runnerPublicKeyDigest !== undefined
        && (config["runnerPublicKeyDigest"] !== input.runnerPublicKeyDigest
          || statusRecord["runnerPublicKeyDigest"] !== input.runnerPublicKeyDigest
          || owner["runnerPublicKeyDigest"] !== input.runnerPublicKeyDigest
          || claim["runnerPublicKeyDigest"] !== input.runnerPublicKeyDigest
          || config["nativeAuthReservationId"] !== input.runnerReservationId
          || statusRecord["nativeAuthReservationId"] !== input.runnerReservationId
          || owner["nativeAuthReservationId"] !== input.runnerReservationId
          || claim["nativeAuthReservationId"] !== input.runnerReservationId))) {
    throw piError("PI_SUBAGENT_RECOVERY_LINEAGE_INVALID", "Managed background recovery lineage is stale or mismatched", "provision");
  }
  const runnerBytes = await readBoundedPrivateFile(runnerScript, MAX_STATUS_BYTES, () =>
    piError("PI_SUBAGENT_RUNNER_IDENTITY_INVALID", "Managed background recovery runner content is unavailable", "provision"));
  const runnerScriptSha256 = createHash("sha256").update(runnerBytes).digest("hex");
  if (runnerScriptSha256 !== input.trustedRunnerScriptSha256) {
    throw piError("PI_SUBAGENT_RUNNER_IDENTITY_INVALID", "Managed background recovery runner content changed", "provision");
  }
  const trustedNodeExecutable = await realpath(input.trustedNodeExecutable);
  if (!samePath(trustedNodeExecutable, input.trustedNodeExecutable)) {
    throw piError("PI_SUBAGENT_RUNNER_PROCESS_INVALID", "Managed background recovery Node executable is aliased", "provision");
  }
  if (input.skipProcessInspection === true) {
    if (input.runnerPublicKeyDigest === undefined) {
      throw piError("PI_SUBAGENT_RUNNER_PROCESS_INVALID", "Managed background recovery launch key is unavailable", "provision");
    }
    return {
      directory,
      runnerPid: input.runnerPid,
      runnerInstanceId: input.runnerInstanceId,
      runnerScriptSha256,
      processIdentity: input.runnerPublicKeyDigest
    };
  }
  const inspection = await input.inspectRunnerProcess(input.runnerPid);
  const configPath = join(directory, "config.json");
  if (inspection === undefined || !isAbsolute(inspection.executablePath)
      || !samePath(inspection.executablePath, trustedNodeExecutable)
      || inspection.argv.length !== 3 || !samePath(resolve(inspection.argv[0] ?? ""), trustedNodeExecutable)
      || !samePath(resolve(inspection.argv[1] ?? ""), runnerScript)
      || !samePath(resolve(inspection.argv[2] ?? ""), configPath)
      || !/^[0-9a-f]{64}$/u.test(inspection.processIdentity)) {
    throw piError("PI_SUBAGENT_RUNNER_PROCESS_INVALID", "Managed background recovery runner process command is stale or mismatched", "provision");
  }
  return {
    directory,
    runnerPid: input.runnerPid,
    runnerInstanceId: input.runnerInstanceId,
    runnerScriptSha256,
    processIdentity: inspection.processIdentity
  };
}

/**
 * Startup recovery for detached-run credential homes. A home is removed only
 * after its durable status, owner manifest, runner content hash, and process
 * claim have all validated and no claimed runner process is alive.
 */
export async function reconcileManagedSubagentAuthHomes(root: string): Promise<number> {
  const deadline = Date.now() + 8_000;
  const normalizedRoot = resolve(root);
  if (!isAbsolute(root) || normalizedRoot !== root) {
    throw piError("PI_SUBAGENT_RECOVERY_SCOPE_INVALID", "Managed background recovery scope is invalid", "provision");
  }
  const rootInfo = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rootInfo === undefined) return 0;
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(root), root)) {
    throw piError("PI_SUBAGENT_ROOT_UNSAFE", "Managed background run storage is not a canonical private directory", "provision");
  }
  await validateManagedSubagentAuthRoot(root);
  let removed = 0;
  const sessions = await readdir(root, { withFileTypes: true });
  for (const entry of sessions) {
    if (!SESSION_KEY_PATTERN.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw piError("PI_SUBAGENT_SESSION_ROOT_UNSAFE", "Managed background session storage is not a canonical private directory", "provision");
    }
    const sessionDirectory = join(root, entry.name);
    assertContained(root, sessionDirectory);
    if (!samePath(await realpath(sessionDirectory), sessionDirectory)) {
      throw piError("PI_SUBAGENT_SESSION_ROOT_UNSAFE", "Managed background session storage is not a canonical private directory", "provision");
    }
    const productSessionId = await discoverProductSessionId(sessionDirectory, entry.name);
    if (productSessionId === undefined) continue;
    const runs = await reconcileDeadRunOwners(await readRunStatuses(sessionDirectory, productSessionId, deadline));
    for (const run of runs) {
      if (!TERMINAL_STATES.has(run.status.state) || !run.hasRunnerClaim || ownedRunnerIsAlive(run)) continue;
      if (await removeManagedSubagentAuthRun(root, entry.name, run.status.runId)) removed += 1;
    }
  }
  return removed;
}

/**
 * Explicit parent deletion lifecycle. It never signals a PID read from disk:
 * the independently running owner consumes the authenticated stop mailbox and
 * terminates only the child process handle it created.
 */
export async function stopAndRemoveManagedSubagentRuns(
  root: string,
  productSessionId: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  const normalizedRoot = resolve(root);
  if (!isAbsolute(root) || normalizedRoot !== root || productSessionId.trim() === "") {
    throw piError("PI_SUBAGENT_DELETE_SCOPE_INVALID", "Managed background deletion scope is invalid", "session");
  }
  const rootInfo = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rootInfo === undefined) {
    await removeManagedSubagentAuthSession(root, productSessionId);
    return;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(root), root)) {
    throw piError("PI_SUBAGENT_ROOT_UNSAFE", "Managed background run storage is not a canonical private directory", "session");
  }
  const sessionDirectory = join(root, managedSubagentSessionKey(productSessionId));
  assertContained(root, sessionDirectory);
  const sessionInfo = await lstat(sessionDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (sessionInfo === undefined) {
    await removeManagedSubagentAuthSession(root, productSessionId);
    return;
  }
  if (!sessionInfo.isDirectory() || sessionInfo.isSymbolicLink() || !samePath(await realpath(sessionDirectory), sessionDirectory)) {
    throw piError("PI_SUBAGENT_SESSION_ROOT_UNSAFE", "Managed background session storage is not a canonical private directory", "session");
  }

  const runs = await reconcileDeadRunOwners(await readRunStatuses(sessionDirectory, productSessionId, deadline));
  const active = runs.filter((entry) => !TERMINAL_STATES.has(entry.status.state));
  const requestedAt = Date.now();
  await Promise.all(active.map(async ({ directory, status }, index) => {
    const control = {
      format: RUN_FORMAT,
      seq: requestedAt * 1000 + index,
      requestId: randomUUID(),
      runId: status.runId,
      launchToken: status.launchToken,
      productSessionId,
      taskId: status.taskId,
      action: "stop",
      requestedAt
    };
    await atomicWriteJson(join(directory, "control.json"), control);
  }));

  for (;;) {
    const remaining = await reconcileDeadRunOwners(await readRunStatuses(sessionDirectory, productSessionId, deadline));
    const nonterminal = remaining.filter((entry) => !TERMINAL_STATES.has(entry.status.state));
    const ownersStillExiting = remaining.filter((entry) =>
      TERMINAL_STATES.has(entry.status.state) && ownedRunnerIsAlive(entry));
    if (nonterminal.length === 0 && ownersStillExiting.length === 0) break;
    if (Date.now() >= deadline) {
      throw piError(
        "PI_SUBAGENT_DELETE_STOP_UNCONFIRMED",
        "Parent deletion could not confirm that every owned background child stopped",
        "session",
        {
          retryable: true,
          recovery: "Keep the parent Session intact, inspect the managed runner health, and retry deletion. No disk PID was signalled."
        }
      );
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }

  const canonicalSessionDirectory = await realpath(sessionDirectory);
  assertContained(root, canonicalSessionDirectory);
  if (!samePath(canonicalSessionDirectory, sessionDirectory)) {
    throw piError("PI_SUBAGENT_SESSION_ROOT_ALIAS_DENIED", "Managed background session storage contains a path alias", "session");
  }
  await rm(canonicalSessionDirectory, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
  await removeManagedSubagentAuthSession(root, productSessionId);
}

/**
 * Provider-auth revocation keeps durable run history but synchronously stops
 * every exact local runner which received that Provider route's credential.
 * The authenticated runner mailbox remains the only stop authority; disk PIDs
 * are never signalled directly.
 */
export async function stopManagedSubagentRunsByProvider(
  root: string,
  providerId: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  const normalizedRoot = resolve(root);
  if (!isAbsolute(root) || normalizedRoot !== root
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(providerId)) {
    throw piError("PI_SUBAGENT_AUTH_REVOKE_SCOPE_INVALID", "Managed background auth-revocation scope is invalid", "session");
  }
  const rootInfo = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rootInfo === undefined) return;
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(root), root)) {
    throw piError("PI_SUBAGENT_ROOT_UNSAFE", "Managed background run storage is not a canonical private directory", "session");
  }

  const targets: Array<{ readonly sessionKey: string; readonly productSessionId: string; readonly run: ValidatedDurableRun }> = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!SESSION_KEY_PATTERN.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw piError("PI_SUBAGENT_SESSION_ROOT_UNSAFE", "Managed background session storage is not a canonical private directory", "session");
    }
    const sessionDirectory = join(root, entry.name);
    assertContained(root, sessionDirectory);
    if (!samePath(await realpath(sessionDirectory), sessionDirectory)) {
      throw piError("PI_SUBAGENT_SESSION_ROOT_UNSAFE", "Managed background session storage contains a path alias", "session");
    }
    const productSessionId = await discoverProductSessionId(sessionDirectory, entry.name);
    if (productSessionId === undefined) continue;
    const runs = await reconcileDeadRunOwners(await readRunStatuses(sessionDirectory, productSessionId, deadline));
    for (const run of runs) {
      if ((!TERMINAL_STATES.has(run.status.state) || ownedRunnerIsAlive(run))
          && run.providerId === undefined) {
        throw piError(
          "PI_SUBAGENT_AUTH_REVOKE_ROUTE_UNKNOWN",
          "Managed background Provider ownership could not be proven for a possibly-live child",
          "session",
          {
            retryable: true,
            stateMayHaveChanged: true,
            recovery: "Keep the Provider fenced and repair or quarantine the invalid current-v1 durable child manifest."
          }
        );
      }
      if (run.providerId === providerId) {
        targets.push({ sessionKey: entry.name, productSessionId, run });
      }
    }
  }

  const requestedAt = Date.now();
  await Promise.all(targets.flatMap(({ productSessionId, run }, index) => {
    if (TERMINAL_STATES.has(run.status.state)) return [];
    return [atomicWriteJson(join(run.directory, "control.json"), {
      format: RUN_FORMAT,
      seq: requestedAt * 1000 + index,
      requestId: randomUUID(),
      runId: run.status.runId,
      launchToken: run.status.launchToken,
      productSessionId,
      taskId: run.status.taskId,
      action: "stop",
      requestedAt
    })];
  }));

  for (;;) {
    let pending = false;
    for (const target of targets) {
      const sessionDirectory = join(root, target.sessionKey);
      const current = (await reconcileDeadRunOwners(
        await readRunStatuses(sessionDirectory, target.productSessionId, deadline)
      )).find((entry) => entry.status.runId === target.run.status.runId);
      if (current !== undefined && (!TERMINAL_STATES.has(current.status.state) || ownedRunnerIsAlive(current))) {
        pending = true;
      }
    }
    if (!pending) break;
    if (Date.now() >= deadline) {
      throw piError(
        "PI_SUBAGENT_AUTH_REVOKE_STOP_UNCONFIRMED",
        "Provider revocation could not confirm that every credential-bearing background child stopped",
        "session",
        {
          retryable: true,
          stateMayHaveChanged: true,
          recovery: "Keep the Provider fenced, inspect the managed runner health, and retry revocation. No disk PID was signalled."
        }
      );
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  await Promise.all(targets.map(async ({ sessionKey, run }) => {
    await removeManagedSubagentAuthRun(root, sessionKey, run.status.runId);
  }));
}

async function removeManagedSubagentAuthSession(runRoot: string, productSessionId: string): Promise<void> {
  const authRoot = join(resolve(runRoot, ".."), "subagent-native-auth");
  const authSessionDirectory = join(authRoot, managedSubagentSessionKey(productSessionId));
  assertContained(authRoot, authSessionDirectory);
  const info = await lstat(authSessionDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return;
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(authSessionDirectory), authSessionDirectory)) {
    throw piError("PI_SUBAGENT_AUTH_ROOT_UNSAFE", "Managed native auth runtime storage is unsafe", "session");
  }
  await rm(authSessionDirectory, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
  await rmdir(authRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
  });
}

async function validateManagedSubagentAuthRoot(runRoot: string): Promise<void> {
  const authRoot = join(resolve(runRoot, ".."), "subagent-native-auth");
  const info = await lstat(authRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return;
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(authRoot), authRoot)) {
    throw piError("PI_SUBAGENT_AUTH_ROOT_UNSAFE", "Managed native auth runtime storage is unsafe", "provision");
  }
}

async function discoverProductSessionId(sessionDirectory: string, expectedSessionKey: string): Promise<string | undefined> {
  const entries = await readdir(sessionDirectory, { withFileTypes: true });
  const firstRun = entries.find((entry) => entry.isDirectory() && !entry.isSymbolicLink() && UUID_PATTERN.test(entry.name));
  if (firstRun === undefined) return undefined;
  const runDirectory = join(sessionDirectory, firstRun.name);
  assertContained(sessionDirectory, runDirectory);
  const runInfo = await lstat(runDirectory);
  if (!runInfo.isDirectory() || runInfo.isSymbolicLink() || !samePath(await realpath(runDirectory), runDirectory)) {
    throw piError("PI_SUBAGENT_RUN_DIRECTORY_UNSAFE", "Managed background run storage contains a path alias", "provision");
  }
  const status = await readStatusCandidate(join(runDirectory, "status.json"));
  const source = status !== null && typeof status === "object" && !Array.isArray(status)
    && typeof (status as Record<string, unknown>)["productSessionId"] === "string"
    ? status : await readBoundedJson(join(runDirectory, "config.json"));
  const productSessionId = source !== null && typeof source === "object" && !Array.isArray(source)
    ? (source as Record<string, unknown>)["productSessionId"]
    : undefined;
  if (typeof productSessionId !== "string" || productSessionId.trim() === ""
      || managedSubagentSessionKey(productSessionId) !== expectedSessionKey) {
    throw piError("PI_SUBAGENT_SESSION_IDENTITY_INVALID", "Managed background Session identity failed its storage fence", "provision");
  }
  return productSessionId;
}

async function removeManagedSubagentAuthRun(
  runRoot: string,
  sessionKey: string,
  runId: string
): Promise<boolean> {
  if (!SESSION_KEY_PATTERN.test(sessionKey) || !UUID_PATTERN.test(runId)) {
    throw piError("PI_SUBAGENT_AUTH_SCOPE_INVALID", "Managed native auth cleanup scope is invalid", "provision");
  }
  const authRoot = join(resolve(runRoot, ".."), "subagent-native-auth");
  const authSessionDirectory = join(authRoot, sessionKey);
  const authRunDirectory = join(authSessionDirectory, runId);
  assertContained(authRoot, authSessionDirectory);
  assertContained(authSessionDirectory, authRunDirectory);
  const rootInfo = await lstat(authRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rootInfo === undefined) return false;
  const sessionInfo = await lstat(authSessionDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (sessionInfo === undefined) return false;
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(authRoot), authRoot)
      || !sessionInfo.isDirectory() || sessionInfo.isSymbolicLink()
      || !samePath(await realpath(authSessionDirectory), authSessionDirectory)) {
    throw piError("PI_SUBAGENT_AUTH_ROOT_UNSAFE", "Managed native auth runtime storage is unsafe", "provision");
  }
  const runInfo = await lstat(authRunDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (runInfo === undefined) return false;
  if (!runInfo.isDirectory() || runInfo.isSymbolicLink()
      || !samePath(await realpath(authRunDirectory), authRunDirectory)) {
    throw piError("PI_SUBAGENT_AUTH_ROOT_UNSAFE", "Managed native auth runtime storage is unsafe", "provision");
  }
  await rm(authRunDirectory, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
  await rmdir(authSessionDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
  });
  await rmdir(authRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
  });
  return true;
}

async function readRunStatuses(
  sessionDirectory: string,
  productSessionId: string,
  deadline: number
): Promise<readonly ValidatedDurableRun[]> {
  const entries = await readdir(sessionDirectory, { withFileTypes: true });
  const values: ValidatedDurableRun[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !UUID_PATTERN.test(entry.name)) continue;
    const directory = join(sessionDirectory, entry.name);
    assertContained(sessionDirectory, directory);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(directory), directory)) {
      throw piError("PI_SUBAGENT_RUN_DIRECTORY_UNSAFE", "Managed background run storage contains a path alias", "session");
    }
    const statusPath = join(directory, "status.json");
    const candidate = await readStatusCandidate(statusPath);
    const config = await readBoundedJson(join(directory, "config.json"));
    const owner = await readBoundedJson(join(directory, "owner.json"));
    const claim = await readRunnerClaim(join(directory, "runner.claim.json"));
    const runnerScript = join(directory, "joko-managed-subagent-runner.cjs");
    const recovered = !isDurableRunStatus(candidate, entry.name, productSessionId);
    let pendingCorruptRecovery: CorruptDeadRunRecovery | undefined;
    let status: DurableRunStatus | undefined;
    if (!recovered) {
      status = candidate;
    } else {
      const receiptExists = await lstat(join(directory, "result.json")).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        }
      );
      if (receiptExists) {
        status = await terminalStatusFromReceipt(directory, entry.name, productSessionId, config, owner, claim);
      } else {
        pendingCorruptRecovery = await inspectCorruptDeadRunWithoutReceipt(
          directory,
          statusPath,
          entry.name,
          productSessionId,
          config,
          owner,
          claim
        );
        status = pendingCorruptRecovery?.failedStatus;
      }
    }
    if (status === undefined || !isDurableRunStatus(status, entry.name, productSessionId)) {
      throw invalidTerminalRecovery();
    }
    if (!isRunManifest(config, status, runnerScript) || !isRunOwnerManifest(owner, status, runnerScript)) {
      throw piError("PI_SUBAGENT_OWNER_INVALID", "Managed background owner manifest failed exact run validation", "session", {
        recovery: "Quarantine the corrupt private run directory before retrying parent deletion."
      });
    }
    const runnerBytes = await readBoundedPrivateFile(runnerScript, MAX_STATUS_BYTES, () =>
      piError("PI_SUBAGENT_RUNNER_IDENTITY_INVALID", "Managed background runner identity is unavailable", "session"));
    const runnerScriptSha256 = createHash("sha256").update(runnerBytes).digest("hex");
    if (status.runnerScriptSha256 !== runnerScriptSha256
        || !isRunnerClaim(claim, status, runnerScriptSha256, owner)) {
      throw piError("PI_SUBAGENT_RUNNER_IDENTITY_INVALID", "Managed background runner identity failed its content or process claim", "session");
    }
    const claimPid = claim !== null && typeof claim === "object" && !Array.isArray(claim)
      && Number.isSafeInteger((claim as Record<string, unknown>)["runnerPid"])
      ? Number((claim as Record<string, unknown>)["runnerPid"])
      : undefined;
    if (pendingCorruptRecovery !== undefined) {
      const observedPid = status.runnerPid > 0 ? status.runnerPid : claimPid;
      if (processIsAlive(observedPid ?? 0)) throw invalidTerminalRecovery();
    }
    const configRecord = config as Record<string, unknown>;
    const route = configRecord["route"];
    const providerId = currentProviderId(route);
    values.push({
      directory,
      status,
      config: configRecord,
      ...(providerId === undefined ? {} : { providerId }),
      hasRunnerClaim: claim !== undefined,
      ...(recovered ? { processExitVerified: true as const } : {}),
      ...(pendingCorruptRecovery === undefined ? {} : { pendingCorruptRecovery }),
      ...(claimPid === undefined ? {} : { claimPid })
    });
  }
  const recovered = values.filter(value => value.processExitVerified);
  if (recovered.length) {
    // Read every receipt before the OS inventory. A cached or earlier process
    // table could miss a newly launched child carrying a later receipt's ID.
    const commands = await readManagedSubagentRecoveryInventory(deadline);
    if (commands === undefined || recovered.some(value => {
      const nativeSessionId = typeof value.config["nativeSessionId"] === "string" && value.config["nativeSessionId"].length > 0
        ? value.config["nativeSessionId"].toLowerCase()
        : undefined;
      return commands.some(command => {
        const normalized = command.toLowerCase();
        return normalized.includes(value.status.runId.toLowerCase())
          || (nativeSessionId !== undefined && normalized.includes(nativeSessionId));
      });
    })) throw invalidTerminalRecovery();
    for (const value of recovered) {
      if (value.pendingCorruptRecovery === undefined) continue;
      await settleCorruptDeadRunStatus(value, value.pendingCorruptRecovery);
    }
  }
  return values.map(({ pendingCorruptRecovery: _settled, ...entry }) => entry);
}

async function readStatusCandidate(path: string): Promise<unknown> {
  try { return await readBoundedJson(path); }
  catch (error) {
    // Unsafe aliases, links and oversized files remain blocked. A missing or
    // corrupt regular JSON snapshot can be reconciled using independent proof.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function invalidTerminalRecovery(): Error {
  return piError("PI_SUBAGENT_STATUS_INVALID", "Managed background status has no verified terminal recovery", "session", {
    recovery: "Keep the original run intact until its exact terminal receipt and complete process-exit inventory can be verified. No disk PID was signalled."
  });
}

async function inspectCorruptDeadRunWithoutReceipt(
  directory: string,
  statusPath: string,
  runId: string,
  productSessionId: string,
  configValue: unknown,
  ownerValue: unknown,
  claimValue: unknown
): Promise<CorruptDeadRunRecovery | undefined> {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const config = record(configValue);
  const owner = record(ownerValue);
  if (!config || !owner) return undefined;
  if (config["runDir"] !== undefined && config["runDir"] !== directory) return undefined;
  if (config["nativeSessionId"] !== undefined && !UUID_PATTERN.test(String(config["nativeSessionId"]))) return undefined;
  let corruptStat: import("node:fs").Stats;
  try {
    corruptStat = await lstat(statusPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const corruptBytes = await readBoundedPrivateFile(statusPath, MAX_STATUS_BYTES, () =>
    piError("PI_SUBAGENT_STATUS_UNSAFE", "Managed background status is linked, oversized, or unavailable", "session"));
  const afterStat = await lstat(statusPath).catch(() => undefined);
  if (afterStat === undefined || !sameOpenedFile(corruptStat, afterStat)) return undefined;
  const ownerState = owner["state"];
  const runnerPid = ownerState === "reserved"
    ? 0
    : (Number.isSafeInteger(owner["runnerPid"]) && Number(owner["runnerPid"]) > 0 ? Number(owner["runnerPid"]) : -1);
  if (runnerPid < 0) return undefined;
  const runnerInstanceId = typeof owner["runnerInstanceId"] === "string" && owner["runnerInstanceId"].length > 0
    ? owner["runnerInstanceId"]
    : (typeof config["runnerInstanceId"] === "string" ? config["runnerInstanceId"] : "");
  const now = Date.now();
  const failedStatusCandidate: Record<string, unknown> = {
    format: config["format"],
    runId,
    launchToken: config["launchToken"],
    productSessionId,
    taskId: config["taskId"],
    state: "failed",
    runnerPid,
    runnerInstanceId,
    runnerScript: config["runnerScript"],
    runnerScriptSha256: config["runnerScriptSha256"],
    heartbeatAt: now,
    error: "Managed background status file was damaged after an unexpected interruption and backed up because no matching runner or child process was running.",
    ...(typeof config["runnerPublicKeyDigest"] === "string" ? { runnerPublicKeyDigest: config["runnerPublicKeyDigest"] } : {}),
    ...(typeof config["nativeAuthReservationId"] === "string" ? { nativeAuthReservationId: config["nativeAuthReservationId"] } : {})
  };
  if (!isDurableRunStatus(failedStatusCandidate, runId, productSessionId)
      || !isRunManifest(config, failedStatusCandidate, join(directory, "joko-managed-subagent-runner.cjs"))
      || !isRunOwnerManifest(owner, failedStatusCandidate, failedStatusCandidate.runnerScript)
      || !isRunnerClaim(claimValue, failedStatusCandidate, failedStatusCandidate.runnerScriptSha256, owner)) {
    return undefined;
  }
  return {
    statusPath,
    corruptBytes,
    corruptStat,
    failedStatus: failedStatusCandidate
  };
}

async function settleCorruptDeadRunStatus(entry: ValidatedDurableRun, recovery: CorruptDeadRunRecovery): Promise<void> {
  const verifyCorruptSnapshotUnchanged = async (): Promise<void> => {
    const currentStat = await lstat(recovery.statusPath).catch(() => undefined);
    if (currentStat === undefined || !sameOpenedFile(recovery.corruptStat, currentStat)) {
      throw invalidTerminalRecovery();
    }
    const currentBytes = await readBoundedPrivateFile(recovery.statusPath, MAX_STATUS_BYTES, () => invalidTerminalRecovery());
    if (!currentBytes.equals(recovery.corruptBytes)) {
      throw invalidTerminalRecovery();
    }
  };
  await verifyCorruptSnapshotUnchanged();
  const backupPath = join(entry.directory, `status.json.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`);
  await atomicWriteBytes(backupPath, recovery.corruptBytes, MAX_STATUS_BYTES);
  if (entry.config["childSessionDir"] !== undefined) {
    await removeDeadRunNativeSessions(entry);
  }
  const replacementBytes = Buffer.from(`${JSON.stringify(recovery.failedStatus)}\n`, "utf8");
  await atomicWriteBytes(recovery.statusPath, replacementBytes, MAX_STATUS_BYTES, verifyCorruptSnapshotUnchanged);
}

async function terminalStatusFromReceipt(directory: string, runId: string, productSessionId: string,
  configValue: unknown, ownerValue: unknown, claimValue: unknown): Promise<DurableRunStatus | undefined> {
  try {
    const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
    const config = record(configValue), owner = record(ownerValue), claim = record(claimValue);
    const receipt = record(await readBoundedJson(join(directory, "result.json")));
    if (!config || !owner || !claim || !receipt || config["runDir"] !== directory
      || !UUID_PATTERN.test(String(config["nativeSessionId"] ?? ""))
      || receipt["format"] !== RUN_FORMAT || receipt["runId"] !== runId || receipt["productSessionId"] !== productSessionId
      || receipt["launchToken"] !== config["launchToken"] || receipt["taskId"] !== config["taskId"]
      || receipt["runnerInstanceId"] !== config["runnerInstanceId"] || receipt["runnerInstanceId"] !== owner["runnerInstanceId"]
      || receipt["runnerScriptSha256"] !== config["runnerScriptSha256"]
      || receipt["nativeSessionId"] !== config["nativeSessionId"]
      || !TERMINAL_STATES.has(String(receipt["state"])) || !Number.isSafeInteger(receipt["completedAt"])
      || Number(receipt["completedAt"]) < 0 || !Number.isSafeInteger(receipt["runnerPid"]) || Number(receipt["runnerPid"]) < 1
      || owner["runnerPid"] !== receipt["runnerPid"]) return undefined;
    const status = { ...config, state: receipt["state"], runnerPid: receipt["runnerPid"],
      heartbeatAt: receipt["completedAt"], runnerInstanceId: receipt["runnerInstanceId"] };
    if (!isDurableRunStatus(status, runId, productSessionId)
      || !isRunManifest(config, status, join(directory, "joko-managed-subagent-runner.cjs"))
      || !isRunOwnerManifest(owner, status, status.runnerScript)
      || !isRunnerClaim(claim, status, status.runnerScriptSha256, owner)) return undefined;
    return status;
  } catch { return undefined; }
}

async function reconcileDeadRunOwners(
  runs: readonly ValidatedDurableRun[]
): Promise<readonly ValidatedDurableRun[]> {
  return Promise.all(runs.map(async (entry) => {
    const observedDeadRunner = entry.status.state === "failed" && entry.status.error === "durable runner process is gone; no disk PID was signalled";
    if (TERMINAL_STATES.has(entry.status.state) && !observedDeadRunner) {
      if (entry.hasRunnerClaim) return entry;
      return await claimAbandonedLaunch(entry)
        ? { ...entry, claimPid: 0, hasRunnerClaim: true }
        : entry;
    }
    const heartbeatAt = Number.isSafeInteger(entry.status.heartbeatAt) ? Number(entry.status.heartbeatAt) : 0;
    if (Date.now() - heartbeatAt <= RUNNER_HEARTBEAT_STALE_MS || ownedRunnerIsAlive(entry)) return entry;
    let claimedEntry = entry;
    if (!entry.hasRunnerClaim) {
      const claimed = await claimAbandonedLaunch(entry);
      if (!claimed) return entry;
      claimedEntry = { ...entry, claimPid: 0, hasRunnerClaim: true };
    }
    await removeDeadRunNativeSessions(claimedEntry);
    const { nativeSessionPath: _retiredPath, ...current } = claimedEntry.status;
    const failed: DurableRunStatus = {
      ...current,
      state: "failed",
      heartbeatAt: Date.now(),
      error: "The durable runner exited before publishing a terminal result."
    };
    await atomicWriteJson(join(claimedEntry.directory, "status.json"), failed, MAX_STATUS_BYTES);
    return { ...claimedEntry, status: failed };
  }));
}

function currentProviderId(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const route = value as Record<string, unknown>;
  if (typeof route["provider"] !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(route["provider"])
      || typeof route["model"] !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,499}$/u.test(route["model"])
      || typeof route["effort"] !== "string" || !THINKING_LEVELS.has(route["effort"])) {
    return undefined;
  }
  return route["provider"];
}

async function removeDeadRunNativeSessions(entry: ValidatedDurableRun): Promise<void> {
  try {
    const expectedSessionDirectory = join(entry.directory, "sessions");
    const childSessionDirectory = entry.config["childSessionDir"];
    const nativeSessionId = entry.config["nativeSessionId"];
    if (childSessionDirectory !== expectedSessionDirectory || typeof nativeSessionId !== "string"
        || !UUID_PATTERN.test(nativeSessionId)) {
      throw new Error("current-v1 native child Session ownership is unavailable");
    }
    const resumeSessionPath = entry.config["resumeSessionPath"];
    if (resumeSessionPath !== undefined) {
      if (typeof resumeSessionPath !== "string" || !isAbsolute(resumeSessionPath)) {
        throw new Error("current-v1 native child resume ownership is invalid");
      }
      const resolvedResumePath = resolve(resumeSessionPath);
      const sessionDirectory = dirname(entry.directory);
      const segments = relative(sessionDirectory, resolvedResumePath).split(sep);
      const fileName = segments[2] ?? "";
      if (segments.length !== 3 || !UUID_PATTERN.test(segments[0] ?? "")
          || segments[0] === basename(entry.directory) || segments[1] !== "sessions"
          || (fileName !== `${nativeSessionId}.jsonl` && !fileName.endsWith(`_${nativeSessionId}.jsonl`))) {
        throw new Error("current-v1 native child resume ownership is invalid");
      }
      await removeExactPrivateSessionFile(resolvedResumePath);
    }
    const publishedSessionPath = entry.status as unknown as Record<string, unknown>;
    const nativeSessionPath = publishedSessionPath["nativeSessionPath"];
    if (nativeSessionPath !== undefined) {
      if (typeof nativeSessionPath !== "string" || !isAbsolute(nativeSessionPath)) {
        throw new Error("published native child Session ownership is invalid");
      }
      const resolvedNativePath = resolve(nativeSessionPath);
      const resumePath = typeof resumeSessionPath === "string" ? resolve(resumeSessionPath) : undefined;
      if (!isContained(expectedSessionDirectory, resolvedNativePath)
          && (resumePath === undefined || !samePath(resolvedNativePath, resumePath))) {
        throw new Error("published native child Session escaped private storage");
      }
    }
    await removeExactPrivateSessionDirectory(expectedSessionDirectory);
  } catch (cause) {
    throw piError(
      "PI_SUBAGENT_NATIVE_SESSION_RETIREMENT_UNKNOWN",
      "A dead managed child could not prove removal of its private native Session",
      "session",
      {
        retryable: true,
        stateMayHaveChanged: true,
        recovery: "Keep Provider authentication fenced and repair or quarantine the exact private child Session before retrying.",
        cause
      }
    );
  }
}

async function removeExactPrivateSessionFile(path: string): Promise<void> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !samePath(await realpath(path), path)) {
    throw new Error("private native child Session file is unsafe");
  }
  await rm(path, { force: false });
  const remaining = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (remaining !== undefined) throw new Error("private native child Session removal was not confirmed");
}

async function removeExactPrivateSessionDirectory(path: string): Promise<void> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined) return;
  if (!info.isDirectory() || info.isSymbolicLink() || !samePath(await realpath(path), path)) {
    throw new Error("private native child Session directory is unsafe");
  }
  await assertPrivateSessionTree(path);
  await rm(path, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
  const remaining = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (remaining !== undefined) throw new Error("private native child Session directory removal was not confirmed");
}

async function assertPrivateSessionTree(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const candidate = join(root, entry.name);
    assertContained(root, candidate);
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !samePath(await realpath(candidate), candidate)) {
      throw new Error("private native child Session tree contains an unsafe entry");
    }
    if (info.isDirectory()) await assertPrivateSessionTree(candidate);
    else if (!info.isFile() || info.nlink !== 1) {
      throw new Error("private native child Session tree contains a special entry");
    }
  }
}

async function claimAbandonedLaunch(entry: ValidatedDurableRun): Promise<boolean> {
  if (entry.status.runnerPid !== 0 || entry.hasRunnerClaim) return false;
  const claimPath = join(entry.directory, "runner.claim.json");
  const claim = {
    format: RUN_FORMAT,
    runId: entry.status.runId,
    launchToken: entry.status.launchToken,
    runnerPid: 0,
    runnerInstanceId: `orphan-gc-${entry.status.runId}`,
    runnerScriptSha256: entry.status.runnerScriptSha256,
    claimedAt: Date.now()
  };
  try {
    await writeFile(claimPath, `${JSON.stringify(claim)}\n`, { flag: "wx", mode: 0o600 });
    await chmod(claimPath, 0o600);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function ownedRunnerIsAlive(entry: ValidatedDurableRun): boolean {
  if (entry.processExitVerified) return false;
  const observedPid = entry.status.runnerPid > 0 ? entry.status.runnerPid : entry.claimPid;
  return processIsAlive(observedPid ?? 0);
}

async function readBoundedJson(path: string): Promise<unknown> {
  const bytes = await readBoundedPrivateFile(path, MAX_STATUS_BYTES, () =>
    piError("PI_SUBAGENT_STATUS_UNSAFE", "Managed background status is linked, oversized, or unavailable", "session"));
  return JSON.parse(bytes.toString("utf8"));
}

async function readRunnerClaim(path: string): Promise<unknown> {
  // The exclusive create reserves ownership before the writer finishes the JSON.
  // An existing incomplete claim must not be treated as an unclaimed launch.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readBoundedJson(path);
    } catch (error) {
      if (attempt === 1 && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (!(error instanceof SyntaxError) || attempt >= PRIVATE_FILE_READ_ATTEMPTS) throw error;
    }
    await waitForPrivateFileReplacement();
  }
}

async function readBoundedPrivateFile(path: string, maximum: number, unsafe: () => Error): Promise<Buffer> {
  const flags = FS_CONSTANTS.O_RDONLY | (process.platform === "win32" ? 0 : FS_CONSTANTS.O_NOFOLLOW);
  for (let attempt = 0; attempt < PRIVATE_FILE_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await waitForPrivateFileReplacement();
    // Preserve ENOENT for optional private files such as runner.claim.json;
    // callers use that exact absence to distinguish an unclaimed launch.
    const before = await lstat(path);
    if (privateFileStatIsRetired(before, maximum)) continue;
    if (!privateFileStatIsSafe(before, maximum)) throw unsafe();
    const handle = await open(path, flags).catch(() => undefined);
    if (handle === undefined) continue;
    try {
      const opened = await handle.stat().catch(() => undefined);
      const current = await lstat(path).catch(() => undefined);
      const canonical = await realpath(path).catch(() => undefined);
      if (opened === undefined || current === undefined || canonical === undefined) continue;
      if (!samePath(canonical, path)) throw unsafe();
      if (privateFileStatIsRetired(current, maximum)) continue;
      if (!privateFileStatIsSafe(current, maximum)) throw unsafe();
      // The detached owner publishes heartbeats and sanitizes its launch manifest
      // through atomic replacement. If replacement unlinks the already-open
      // inode, retry the new canonical file while still failing closed on links,
      // aliases, or an unstable final identity.
      if (!privateFileStatIsSafe(opened, maximum) || !sameOpenedFile(current, opened)) continue;
      const bytes = await handle.readFile().catch(() => undefined);
      const after = await handle.stat().catch(() => undefined);
      const finalCurrent = await lstat(path).catch(() => undefined);
      const finalCanonical = await realpath(path).catch(() => undefined);
      if (bytes === undefined || after === undefined || finalCurrent === undefined || finalCanonical === undefined) continue;
      if (!samePath(finalCanonical, path)) throw unsafe();
      if (privateFileStatIsRetired(finalCurrent, maximum)) continue;
      if (!privateFileStatIsSafe(finalCurrent, maximum)) throw unsafe();
      if (!sameOpenedFile(opened, after) || !sameOpenedFile(finalCurrent, after)) continue;
      if (bytes.byteLength !== opened.size || bytes.byteLength > maximum) throw unsafe();
      return bytes;
    } finally {
      await handle.close();
    }
  }
  throw unsafe();
}

async function waitForPrivateFileReplacement(): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, PRIVATE_FILE_READ_RETRY_MS));
}

function privateFileStatIsSafe(value: import("node:fs").Stats, maximum: number): boolean {
  return value.isFile() && !value.isSymbolicLink() && value.nlink === 1 && value.size <= maximum;
}

function privateFileStatIsRetired(value: import("node:fs").Stats, maximum: number): boolean {
  // An atomic replacement can retire an inode during lstat itself. Never use
  // its bytes: retry the canonical file within the same bounded read budget.
  return value.isFile() && !value.isSymbolicLink() && value.nlink === 0 && value.size <= maximum;
}

function sameOpenedFile(left: import("node:fs").Stats, right: import("node:fs").Stats): boolean {
  return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino
    && left.nlink === 1 && right.nlink === 1 && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function isDurableRunStatus(value: unknown, runId: string, productSessionId: string): value is DurableRunStatus {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record["format"] === RUN_FORMAT
    && record["runId"] === runId
    && UUID_PATTERN.test(String(record["launchToken"] ?? ""))
    && record["productSessionId"] === productSessionId
    && typeof record["taskId"] === "string"
    && typeof record["state"] === "string"
    && Number.isSafeInteger(record["runnerPid"])
    && (record["heartbeatAt"] === undefined || Number.isSafeInteger(record["heartbeatAt"])
      && Number(record["heartbeatAt"]) >= 0)
    && typeof record["runnerInstanceId"] === "string"
    && typeof record["runnerScript"] === "string"
    && /^[0-9a-f]{64}$/iu.test(String(record["runnerScriptSha256"] ?? ""));
}

function isRunManifest(value: unknown, status: DurableRunStatus, runnerScript: string): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record["format"] === RUN_FORMAT
    && record["runId"] === status.runId
    && record["launchToken"] === status.launchToken
    && record["productSessionId"] === status.productSessionId
    && record["taskId"] === status.taskId
    && record["runnerScript"] === runnerScript
    && record["runnerScriptSha256"] === status.runnerScriptSha256;
}

function isRunnerClaim(
  value: unknown,
  status: DurableRunStatus,
  runnerScriptSha256: string,
  owner: unknown
): boolean {
  if (owner === null || typeof owner !== "object" || Array.isArray(owner)) return false;
  const ownerRecord = owner as Record<string, unknown>;
  if (ownerRecord["state"] === "reserved" && status.runnerPid === 0) return value === undefined || (
    value !== null && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>)["runId"] === status.runId
    && (value as Record<string, unknown>)["launchToken"] === status.launchToken
    && (value as Record<string, unknown>)["runnerScriptSha256"] === runnerScriptSha256
  );
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const expectedPid = status.runnerPid > 0 ? status.runnerPid : ownerRecord["runnerPid"];
  const expectedInstanceId = status.runnerPid > 0 ? status.runnerInstanceId : ownerRecord["runnerInstanceId"];
  return record["format"] === RUN_FORMAT && record["runId"] === status.runId
    && record["launchToken"] === status.launchToken && record["runnerScriptSha256"] === runnerScriptSha256
    && record["runnerPid"] === expectedPid && record["runnerInstanceId"] === expectedInstanceId;
}

function isRunOwnerManifest(value: unknown, status: DurableRunStatus, runnerScript: string): boolean {
  if (!isRunManifest(value, status, runnerScript)) return false;
  const record = value as Record<string, unknown>;
  if (record["state"] === "reserved") return status.runnerPid === 0;
  return record["state"] === "running"
    && (status.runnerPid === 0 || (
      record["runnerPid"] === status.runnerPid
      && record["runnerInstanceId"] === status.runnerInstanceId
    ));
}

async function fsyncFileHandle(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "ENOSYS" && code !== "EROFS") throw error;
  }
}

async function atomicWriteBytes(
  path: string,
  bytes: Buffer,
  maximumBytes = MAX_CONTROL_BYTES,
  beforePublish?: () => Promise<void>
): Promise<void> {
  const parent = resolve(path, "..");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const canonicalParent = await realpath(parent);
  if (!samePath(canonicalParent, parent)) {
    throw piError("PI_SUBAGENT_CONTROL_PARENT_ALIAS_DENIED", "Managed background control parent contains a path alias", "session");
  }
  if (bytes.byteLength > maximumBytes) {
    throw piError("PI_SUBAGENT_CONTROL_TOO_LARGE", "Managed background control exceeds its private mailbox bound", "session");
  }
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await fsyncFileHandle(handle);
    } finally {
      await handle.close();
    }
    await chmod(temporary, 0o600);
    await beforePublish?.();
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function atomicWriteJson(path: string, value: unknown, maximumBytes = MAX_CONTROL_BYTES): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  await atomicWriteBytes(path, bytes, maximumBytes);
}

function assertContained(root: string, candidate: string): void {
  const suffix = relative(root, candidate);
  if (suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix))) return;
  throw piError("PI_SUBAGENT_PATH_ESCAPE", "Managed background run path escaped its service-owned root", "session");
}

function isContained(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
