import { execFile } from "node:child_process";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { availableParallelism, freemem, homedir, loadavg, totalmem } from "node:os";
import { isAbsolute, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const offlineCreationScenarios = [
  { test: "testQueueOfflineTask", phases: ["offline-queue", "offline-queued"], frames: ["offline-creation-queued"] },
  { test: "testResumeOfflineTask", phases: ["offline-reopen", "offline-reopened", "offline-sent", "offline-read"],
    frames: ["offline-creation-reopened", "offline-creation-original-input"] }
];

export function offlineCreationVerified({ test, previousPid, pid, summary, testExitSucceeded, blockedAttempts, verified, steps }) {
  const expected = offlineCreationScenarios.find(scenario => scenario.test === test);
  return !!expected && testExitSucceeded === true && summary.result === "Passed" && summary.passedTests === 1
    && summary.failedTests === 0 && summary.skippedTests === 0
    && [pid, previousPid].every(value => Number.isSafeInteger(value) && value > 1) && pid !== previousPid
    && Number.isSafeInteger(blockedAttempts) && blockedAttempts > 0
    && verified.length === expected.phases.length && expected.phases.every((phase, index) => verified[index] === phase)
    && steps.length === expected.frames.length && expected.frames.every((name, index) => steps[index].name === name
      && steps[index].screenshotExported === true && /^[a-f0-9]{64}$/u.test(steps[index].sha256));
}

export const computerPhases = ["prepare", "pair", "catalog-interrupt", "catalog-restore", "catalog-recovered", "catalog-browsed", "view", "prompt", "request", "record", "share",
  "screen-occupied", "screen-released", "shortcut-ready", "shortcut-closed",
  "favorite-prepare", "favorite-cancelled", "favorite-saved", "favorite-removed", "worker-configured", "worker-remembered",
  "branch-prepare", "branch-switched", "branch-restored", "branch-child-default", "branch-root-default", "branch-child-override", "branch-source", "branch-synced", "branch-reset", "checkout-prepare", "checkout-read",
  "automation-prepare", "automation-paired", "automation-original", "automation-returned", "automation-discarded",
  "invitations", "withdrawn", "member-note"];
export const computerScreenshots = ["usage-all", "usage-source", "usage-automatic", "usage-widget-sources",
  "extensions-all", "extensions-unavailable", "extensions-restored", "extensions-market", "extension-source",
  "diagnostics-recording", "diagnostics-shared", "plugin-screen-preview", "plugin-screen-controlled", "shortcut-guide", "shortcut-blue",
  "shortcut-gold", "shortcut-minimized", "shortcut-restored", "group-favorite-menu", "group-favorite-saved", "group-favorite-filter", "group-favorite-removed",
  "worker-configured", "worker-remembered", "branch-switched", "branch-restored", "branch-child-default", "branch-root-default", "branch-child-override", "branch-on-demand", "branch-source", "branch-synced", "checkout-tree", "checkout-notes",
  "automation-original", "automation-returned", "account-invitations", "account-withdrawn", "account-member-note"];

export function computerVerified(observations, widgetUsage, steps) {
  return widgetUsage?.verified === true && observations.verified.length === computerPhases.length
    && computerPhases.every(phase => observations.verified.includes(phase)) && /^[a-f0-9]{64}$/u.test(observations.sha256 ?? "")
    && computerScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export const groupPhotoPhases = ["prepare", "local-set", "local-reset", "network-set", "network-reset"];
export const groupPhotoScreenshots = ["local-group-photo", "network-group-photo"];
export const groupHtmlPhases = ["html-prepare", "html-closed"];
export const groupHtmlScreenshots = ["group-html-inline", "group-html-pasted", "group-html-paged", "group-html-source", "group-html-rendered", "group-html-reopened"];

export const workspaceHtmlPhases = ["guide-prepare", "guide-revise", "guide-website", "guide-closed"];
export const workspaceHtmlScreenshots = ["guide-link", "guide-chapter", "guide-back", "guide-forward", "guide-refreshed",
  "guide-website", "guide-pasted", "guide-returned"];

export function workspaceHtmlVerified(observations, steps) {
  const [original, revised, website, closed] = workspaceHtmlPhases.map(key => observations[key]);
  const digest = value => /^[a-f0-9]{64}$/u.test(value ?? "");
  const large = value => /^[1-9]\d*$/u.test(value ?? "") && Number(value) > 2 * 1024 * 1024 && Number.isSafeInteger(Number(value));
  return workspaceHtmlPhases.every(phase => {
    const read = observations[phase];
    return read?.verified === "true" && read.privateHeaders === "0" && read.digest === original?.digest
      && read.entryBytes === original?.entryBytes && digest(read.chapter) && read.chapter !== read.digest && large(read.chapterBytes)
      && (phase === "guide-closed" ? /^[1-9]\d*$/u.test(read.visits ?? "") : read.visits === "0");
  }) && digest(original.digest) && large(original.entryBytes) && original.chapter !== revised.chapter
    && [website, closed].every(read => read.chapter === revised.chapter && read.chapterBytes === revised.chapterBytes)
    && /^[1-9]\d{0,4}$/u.test(website.port ?? "") && Number(website.port) <= 65535 && website.port === closed.port
    && workspaceHtmlScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export function groupHtmlVerified(observations, steps) {
  const source = observations["html-prepare"], closed = observations["html-closed"];
  const id = observations.prepare?.localId;
  return observations.prepare?.verified === "true" && typeof id === "string" && !!id.trim()
    && groupHtmlPhases.every(phase => {
      const read = observations[phase];
      return read?.verified === "true" && read.groupId === id && read.pixelRequests === "0";
    })
    && ["inline", "paged"].every(key => /^[a-f0-9]{64}$/u.test(source[key] ?? "") && source[key] === closed[key]
      && /^[1-9]\d*$/u.test(source[key + "Bytes"] ?? "") && source[key + "Bytes"] === closed[key + "Bytes"])
    && source.inline !== source.paged && Number(source.inlineBytes) < 1024 * 1024 && Number(source.pagedBytes) > 2 * 1024 * 1024
    && groupHtmlScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export const partnerWallpaperScreenshots = ["partner-wallpaper-dynamic", "partner-wallpaper-independent",
  "partner-wallpaper-reopened", "partner-wallpaper-follow"];

export function partnerWallpaperVerified(owners, steps) {
  return owners?.verified === "true" && typeof owners.asterId === "string" && !!owners.asterId.trim()
    && typeof owners.berylId === "string" && !!owners.berylId.trim() && owners.asterId !== owners.berylId
    && partnerWallpaperScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export function groupPhotoVerified(observations, steps) {
  return groupPhotoPhases.every(phase => observations[phase]?.verified === "true")
    && ["local", "network"].every(kind => {
      const id = observations.prepare[kind + "Id"];
      return typeof id === "string" && id.trim().length > 0
        && /^[a-f0-9]{64}$/u.test(observations[kind + "-set"].digest ?? "");
    })
    && groupPhotoScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export const terminalScreenshots = ["11-device-terminal-original-output", "11-device-terminal-ended"];

export function terminalVerified(requests, steps) {
  const expected = ["CreateDeviceTerminal", "WriteDeviceTerminal", "CloseDeviceTerminal"];
  const changes = requests.filter(row => expected.includes(row.method));
  return changes.length === expected.length * 2 && expected.every((method, index) => {
    const request = changes[index * 2], response = changes[index * 2 + 1];
    return request.method === method && request.status === undefined && response.method === method && response.status === 200;
  }) && requests.some(row => row.method === "WatchDeviceTerminal" && row.status === undefined)
    && requests.some(row => row.method === "ClaimDeviceTerminalView" && row.status === 200)
    && terminalScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export const privateInputPhases = ["start", "checked", "cancelled", "login", "returned"];
export const privateInputScreenshots = ["private-input-open", "private-input-checked", "private-input-cancelled",
  "login-qr-chooser", "login-qr-returned"];

const privateInputFailures = new Set(["missing-check", "unexpected-check", "missing-end", "unexpected-end", "task-count",
  "scope-changed", "request-changed", "invalid-order", "runs-changed", "login-mismatch", "check-timeout", "end-timeout", "fixture-error"]);

export function privateInputReceipt(message) {
  if (message.verified !== true) return { verified: false,
    failure: privateInputFailures.has(message.failure) ? message.failure : "fixture-error" };
  return { verified: true,
    ...(message.phase === "login" && typeof message.digest === "string" && /^[a-f0-9]{64}$/u.test(message.digest)
      ? { digest: message.digest } : {}) };
}

export async function readSharedLoginQr(container, expectedDigest, hashFile) {
  if (!isAbsolute(container) || typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/u.test(expectedDigest)) return undefined;
  const cache = join(container, "Library", "Caches", "joko-input-handoff-qr");
  if (!(await lstat(cache)).isDirectory()) return undefined;
  const files = (await readdir(cache, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^qr-[a-f0-9-]{36}[.]jpg$/iu.test(entry.name));
  if (files.length !== 1) return undefined;
  const name = files[0].name;
  if (!/^qr-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[.]jpg$/iu.test(name)) return undefined;
  const digest = await hashFile(join(cache, name));
  return digest === expectedDigest ? { name, digest } : undefined;
}

export function privateInputVerified(observations, steps) {
  return privateInputPhases.every(phase => observations[phase]?.verified === true)
    && /^[a-f0-9]{64}$/u.test(observations.login.digest) && observations.returned.digest === observations.login.digest
    && privateInputScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export const pairedDraftPhases = ["first", "second", "routes", "clear", "reply", "clear-reply"];
export const pairedDraftScreenshots = ["13-paired-draft-first", "13-paired-draft-second", "13-paired-draft-routes", "13-paired-draft-cleared",
  "13-paired-draft-home", "13-paired-draft-restored", "13-paired-draft-first-tap", "13-paired-draft-reply-cleared"];

export function pairedDraftVerified(observations, steps) {
  return pairedDraftPhases.every(phase => observations[phase]?.verified === true)
    && pairedDraftScreenshots.every(name => steps.some(step => step.name === name && step.screenshotExported));
}

export async function prepareSimulatorService(run, record) {
  const args = ["simctl", "list", "runtimes", "--json"];
  const timeoutMs = 120_000;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = performance.now();
    try {
      run("xcrun", args, { timeout: timeoutMs, stdio: "ignore" });
    } catch (failure) {
      const timedOut = failure?.code === "ETIMEDOUT" && failure.signal === "SIGTERM" && failure.status === null;
      await record({ attempt, result: timedOut ? "timed_out" : "failed", timeoutMs, elapsedMs: Math.round(performance.now() - started),
        exitCode: Number.isInteger(failure?.status) ? failure.status : null,
        errorCode: ["ETIMEDOUT", "ENOENT", "EACCES"].includes(failure?.code) ? failure.code : null,
        signal: ["SIGTERM", "SIGKILL", "SIGINT"].includes(failure?.signal) ? failure.signal : null });
      if (!timedOut || attempt === 2) throw failure;
      continue;
    }
    await record({ attempt, result: "passed", timeoutMs, elapsedMs: Math.round(performance.now() - started) });
    return;
  }
}

export async function stopOwnedMetroGroup(signalGroup, wait = delay) {
  const signal = value => {
    try { signalGroup(value); return "sent"; }
    catch (error) {
      return ["ESRCH", "EPERM", "EACCES", "EINVAL", "EINTR"].includes(error?.code) ? error.code : "unknown";
    }
  };
  const waitForAbsence = async () => {
    let probe = signal(0);
    for (let attempt = 0; attempt < 20 && probe !== "ESRCH"; attempt++) {
      await wait(250);
      probe = signal(0);
    }
    return probe;
  };
  const terminate = signal("SIGTERM");
  const afterTerminate = terminate === "ESRCH" ? terminate : await waitForAbsence();
  if (afterTerminate === "ESRCH") return { terminate, afterTerminate, gone: true };
  const force = signal("SIGKILL");
  const afterForce = force === "ESRCH" ? force : await waitForAbsence();
  return { terminate, afterTerminate, force, afterForce, gone: afterForce === "ESRCH" };
}

export async function stopOwnedPdfFixtureProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return { exitCode: child.exitCode, signal: child.signalCode };
  }
  let force, deadline;
  let observeExit;
  try {
    return await new Promise(resolve => {
      // This fork inherits stderr, and the supervisor deliberately disconnects
      // its IPC channel. The underlying child exit settles the owned process.
      observeExit = (exitCode, signal) => resolve({ exitCode, signal });
      child.once("exit", observeExit);
      if (child.connected) child.disconnect();
      // The owned HTTP server can spend up to ten seconds draining requests.
      force = setTimeout(() => child.kill("SIGKILL"), 15_000);
      deadline = setTimeout(() => resolve(undefined), 20_000);
    });
  } finally {
    clearTimeout(force);
    clearTimeout(deadline);
    if (observeExit) child.off("exit", observeExit);
  }
}

export function requireSimulatorApplicationContainer(value) {
  if (typeof value !== "string" || !posix.isAbsolute(value) || /[\0\r\n]/u.test(value)) {
    throw new Error("The installed Simulator application query did not return an absolute container path.");
  }
  return value;
}

export function isSimulatorStartupTimeout(receipt, step, timeoutMs) {
  return receipt?.step === step && receipt.result === "failed" && receipt.timeoutMs === timeoutMs
    && receipt.elapsedMs >= timeoutMs && receipt.cancelled === false && receipt.killed === true
    && receipt.signal === "SIGTERM" && receipt.exitCode === null && receipt.errorCode === null;
}

export const simulatorProcessLookupLabels = Object.freeze({
  "launch-timeout-recovery": "locate-launched-application-process",
  "pre-ui-build": "locate-pre-ui-build-application-process",
  "post-ui-build": "locate-post-ui-build-application-process",
  "post-ui-test": "locate-ui-tested-application-process"
});

class MissingSimulatorApplicationProcess extends Error {}

export async function locateSimulatorApplicationProcess({ owner, phase, command, getReceipt, assertCurrent, verifyExecutable, onRetry, saveReceipt }) {
  if (!Object.hasOwn(simulatorProcessLookupLabels, phase)) throw new Error("Unknown Simulator application process query.");
  const label = simulatorProcessLookupLabels[phase];
  const args = ["simctl", "spawn", owner.udid, "launchctl", "list"];
  const timeoutMs = 30_000;
  const maximumAttempts = 2;
  let observedNoProcess = false;
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    if (attempt > 1) await onRetry();
    assertCurrent();
    let processes;
    try { processes = await command("xcrun", args, { timeout: timeoutMs, startupLabel: label }); }
    catch (error) {
      if (attempt === maximumAttempts || !isSimulatorStartupTimeout(getReceipt(), label, timeoutMs)) throw error;
      assertCurrent();
      continue;
    }
    const receipt = getReceipt();
    if (receipt?.step !== label || receipt.result !== "passed") throw new Error("The owned application process query has no successful command receipt.");
    const lookup = { phase, attempt, category: "rejected", exactCandidateCount: 0, unique: false, safePid: false, installedExecutableMatches: false };
    receipt.processLookup = lookup;
    try {
      assertCurrent();
      const escaped = owner.bundleId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const exactLabel = new RegExp(`^UIKitApplication:${escaped}(?:\\[[^\\[\\]\\s]+\\])+$`, "u");
      const rows = processes.split(/\r?\n/u).map(line => line.trim().split(/\s+/u))
        .filter(columns => columns.length === 3 && exactLabel.test(columns[2]));
      lookup.exactCandidateCount = rows.length;
      lookup.unique = rows.length === 1;
      if (phase === "launch-timeout-recovery" && rows.length === 0) {
        if (attempt < maximumAttempts) {
          observedNoProcess = true;
          lookup.category = "awaiting-existing-process";
          continue;
        }
        if (observedNoProcess) {
          lookup.category = "no-process-after-recovery";
          throw new MissingSimulatorApplicationProcess("Two successful process queries found no occurrence of the owned application.");
        }
      }
      if (!lookup.unique) throw new Error("The owned application process query did not return one exact application occurrence.");
      const pid = Number(rows[0][0]);
      lookup.safePid = /^[1-9][0-9]*$/u.test(rows[0][0]) && Number.isSafeInteger(pid) && pid > 1;
      if (!lookup.safePid) throw new Error("The owned application process query returned no safe native PID.");
      lookup.installedExecutableMatches = await verifyExecutable(pid);
      assertCurrent();
      if (!lookup.installedExecutableMatches) throw new Error("The queried native process does not own the verified installed Joko executable.");
      lookup.category = phase === "launch-timeout-recovery" ? "recovered-existing-process" : "matched-ui-test-process";
      return pid;
    } finally { saveReceipt(); }
  }
}

export async function recoverSimulatorApplicationLaunch({ locateProcess, assertCurrent, verifyBeforeRetry, launchAgain }) {
  const findRunningProcess = async () => {
    try { return await locateProcess(); }
    catch (error) {
      if (!(error instanceof MissingSimulatorApplicationProcess)) throw error;
      return undefined;
    }
  };
  assertCurrent();
  const existing = await findRunningProcess();
  if (existing !== undefined) return existing;
  assertCurrent();
  await verifyBeforeRetry();
  assertCurrent();
  // The original launch may finish while the simulator verifies the install.
  const late = await findRunningProcess();
  if (late !== undefined) return late;
  assertCurrent();
  return launchAgain();
}

export const simulatorApplicationLookupLabels = Object.freeze({
  "installed": "locate-installed-application",
  "after-install-timeout": "locate-application-after-install-timeout",
  "before-launch-retry": "locate-application-before-launch-retry",
  "pre-ui-build": "locate-pre-ui-build-application",
  "post-ui-build": "locate-post-ui-build-application",
  "post-ui-test": "locate-ui-tested-application"
});

export async function locateInstalledSimulatorApplication({ owner, command, getReceipt, isCurrent, signal, onRetry, phase = "installed" }) {
  const assertOwner = () => {
    signal.throwIfAborted();
    if (!owner.simulatorUdid || !owner.bundleId || !owner.deviceName?.startsWith("joko-ci-") || !isCurrent()) {
      throw new Error("No owned Simulator application is available for the installation query.");
    }
  };
  const args = ["simctl", "get_app_container", owner.simulatorUdid, owner.bundleId, "app"];
  const timeoutMs = 30_000;
  const query = (label, timeout) => command("xcrun", args, { timeout, startupLabel: label });
  if (!Object.hasOwn(simulatorApplicationLookupLabels, phase)) throw new Error("Unknown Simulator application lookup phase.");
  const firstLabel = simulatorApplicationLookupLabels[phase];
  let empty = false;
  try {
    assertOwner();
    const container = await query(firstLabel, timeoutMs);
    assertOwner();
    empty = container === "";
    return requireSimulatorApplicationContainer(container);
  } catch (error) {
    const receipt = getReceipt();
    assertOwner();
    const emptySuccess = empty && receipt?.step === firstLabel && receipt.timeoutMs === timeoutMs
      && receipt.cancelled === false && receipt.result === "passed" && receipt.exitCode === 0
      && receipt.signal === null && receipt.killed === false && receipt.stdoutBytes === 0;
    if (!emptySuccess && !isSimulatorStartupTimeout(receipt, firstLabel, timeoutMs)) throw error;
    // Repeat only this read of the same owned application. Neither an empty
    // successful host reply nor a killed query establishes its installed path.
    onRetry();
    assertOwner();
    const retryTimeout = phase === "before-launch-retry" ? 90_000 : timeoutMs;
    const container = await query(`retry-${firstLabel}`, retryTimeout);
    assertOwner();
    return requireSimulatorApplicationContainer(container);
  }
}

export function isUiRunnerAccessibilityStartupFailure(summary, identityRequests, unexpectedRequests) {
  const failure = summary?.testFailures?.[0];
  return identityRequests === 0 && unexpectedRequests === 0
    && summary?.result === "Failed" && summary.totalTestCount === 1
    && summary.passedTests === 0 && summary.failedTests === 1 && summary.skippedTests === 0
    && Array.isArray(summary.testFailures) && summary.testFailures.length === 1 && failure?.targetName === "JokoCIUITests"
    && /^JokoCIUITests-Runner \(\d+\) encountered an error$/.test(failure.testIdentifierString)
    && failure.failureText === "The test runner failed to initialize for UI testing. (Underlying Error: Timed out waiting for AX loaded notification)";
}
export async function readUiTestSummary(readSummary, executionError) {
  try {
    return JSON.parse(await readSummary());
  } catch (error) {
    if (executionError) {
      throw new Error(`${executionError.message} The xcresult summary was unavailable.`, { cause: error });
    }
    throw error;
  }
}

const processGroups = new Map([
  ["mds", "spotlight"], ["mds_stores", "spotlight"], ["mdworker", "spotlight"], ["mdworker_shared", "spotlight"],
  ["simdiskimaged", "runtimeImages"], ["com.apple.CoreSimulator.CoreSimulatorService", "simulatorService"],
  ["CoreSimulatorService", "simulatorService"], ["launchd_sim", "simulatorLaunchd"], ["Simulator", "simulatorWindow"],
  ["SpringBoard", "springboard"], ["backboardd", "backboard"], ["installd", "installer"],
  ["trustd", "trust"], ["PosterBoard", "wallpaper"], ["WallpaperAgent", "wallpaper"],
  ["swift-frontend", "compiler"], ["swiftc", "compiler"], ["clang", "compiler"], ["xcodebuild", "compiler"],
  ["node", "node"]
]);
const memoryCounters = new Map([
  ["Pages free", "free"], ["Pages active", "active"], ["Pages inactive", "inactive"],
  ["Pages speculative", "speculative"], ["Pages wired down", "wired"], ["Pages purgeable", "purgeable"],
  ["Pages stored in compressor", "storedInCompressor"], ["Pages occupied by compressor", "compressor"],
  ["Pageouts", "pageouts"], ["Swapins", "swapins"], ["Swapouts", "swapouts"]
]);

export function summarizeProcesses(text) {
  const empty = () => ({ count: 0, cpuPercent: 0, rssKiB: 0, running: 0, uninterruptible: 0 });
  const result = { total: empty(), groups: {} };
  for (const line of text.split("\n")) {
    const row = /^\s*(\d+(?:\.\d+)?)\s+(\d+)\s+([A-Z][A-Za-z+<>-]*)\s+(.+)$/u.exec(line);
    if (!row) continue;
    const cpuPercent = Number(row[1]), rssKiB = Number(row[2]);
    if (!Number.isFinite(cpuPercent) || !Number.isSafeInteger(rssKiB)) continue;
    const name = row[4].slice(row[4].lastIndexOf("/") + 1);
    const group = processGroups.get(name) ?? "other";
    result.groups[group] ??= empty();
    for (const values of [result.total, result.groups[group]]) {
      values.count++; values.cpuPercent += cpuPercent; values.rssKiB += rssKiB;
      if (row[3].startsWith("R")) values.running++;
      if (row[3].startsWith("U")) values.uninterruptible++;
    }
  }
  if (!result.total.count) throw new Error("No numeric process observations were available.");
  for (const values of [result.total, ...Object.values(result.groups)]) values.cpuPercent = Math.round(values.cpuPercent * 100) / 100;
  // RSS sums include shared pages; neither names, paths, arguments nor PIDs are retained.
  return result;
}

export function parseVirtualMemory(text) {
  const header = /Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)/u.exec(text);
  const pageSizeBytes = Number(header?.[1]);
  if (!Number.isSafeInteger(pageSizeBytes) || pageSizeBytes <= 0) throw new Error("No virtual-memory page size was available.");
  const counters = {};
  for (const line of text.split("\n")) {
    const row = /^([^:]+):\s+(\d+)\.\s*$/u.exec(line);
    const key = memoryCounters.get(row?.[1]);
    if (key && Number.isSafeInteger(Number(row[2]))) counters[key] = Number(row[2]);
  }
  return { pageSizeBytes, counters };
}

export async function collectHostResources() {
  const result = { host: { architecture: process.arch, logicalCpuCount: availableParallelism(),
    totalMemoryBytes: totalmem(), freeMemoryBytes: freemem(), loadAverage: loadavg(), observerRssBytes: process.memoryUsage().rss } };
  if (process.platform !== "darwin") return result;
  const read = async (binary, args, parse) => {
    try { return parse((await exec(binary, args, { timeout: 5_000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: "C" } })).stdout); }
    catch { return null; }
  };
  [result.processes, result.virtualMemory] = await Promise.all([
    read("/bin/ps", ["-A", "-ww", "-o", "pcpu=,rss=,state=,comm="], summarizeProcesses),
    read("/usr/bin/vm_stat", [], parseVirtualMemory)
  ]);
  return result;
}

const exceptionTypes = new Set(["EXC_BAD_ACCESS", "EXC_BAD_INSTRUCTION", "EXC_ARITHMETIC",
  "EXC_EMULATION", "EXC_SOFTWARE", "EXC_BREAKPOINT", "EXC_CRASH", "EXC_RESOURCE", "EXC_GUARD"]);
const signals = new Set(["SIGABRT", "SIGBUS", "SIGFPE", "SIGILL", "SIGKILL", "SIGSEGV", "SIGTERM", "SIGTRAP"]);
const namespaces = new Set(["SIGNAL", "CODESIGNING", "DYLD", "FRONTBOARD", "RUNNINGBOARD",
  "SPRINGBOARD", "WATCHDOG", "LIBSYSTEM", "GUARD", "TCC", "WEBKIT", "METAL"]);
const known = (values, value) => values.has(value) ? value : null;
const code = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function assertNoNativeModuleError(log) {
  if (log.includes("[expo-notifications] Error reading persisted server registration info:")) {
    throw new Error("Native notification Keychain initialization failed; see metro.log.");
  }
  if (log.includes("`new NativeEventEmitter()` requires a non-null argument.")) {
    throw new Error("Native event emitter initialized without a native module. See metro.log.");
  }
}

export function parseCrashReport(text) {
  // Current IPS reports contain a metadata JSON line followed by the report JSON.
  const boundary = text.indexOf("\n");
  if (boundary < 0) throw new Error("The IPS metadata boundary is missing.");
  JSON.parse(text.slice(0, boundary));
  return JSON.parse(text.slice(boundary + 1));
}

export function projectOwnedCrash(report, owner) {
  if (typeof owner.installedExecutable !== "string" || !owner.installedExecutable
    || typeof owner.bundleId !== "string" || !owner.bundleId
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(owner.simulatorUdid ?? "")
    || report?.bundleInfo?.CFBundleIdentifier !== owner.bundleId
    || typeof report.procPath !== "string" || !Number.isSafeInteger(report.pid) || report.pid <= 1) return undefined;
  const marker = `/${owner.simulatorUdid}/`;
  const start = owner.installedExecutable.indexOf(marker);
  // Apple may redact the home-directory prefix. The exact owned device and
  // installation suffix must still match; redacted ownership is never guessed.
  if (start < 0 || !report.procPath.endsWith(owner.installedExecutable.slice(start))) return undefined;
  return { pid: report.pid,
    exception: { type: known(exceptionTypes, report.exception?.type), signal: known(signals, report.exception?.signal) },
    termination: { namespace: known(namespaces, report.termination?.namespace), code: code(report.termination?.code) } };
}

export function projectIconChanges(records, { installedExecutable, simulatorUdid, start, end }) {
  const pos = installedExecutable?.indexOf("/" + simulatorUdid + "/") ?? -1;
  if (!Array.isArray(records) || !simulatorUdid || pos < 0 || !Number.isFinite(start) || !Number.isFinite(end)) return [];
  const suffix = installedExecutable.slice(pos);
  return records.flatMap(entry => {
    if (entry?.subsystem !== "app.joko.mobile" || entry.category !== "icon-selection"
      || typeof entry.processImagePath !== "string" || !entry.processImagePath.endsWith(suffix)) return [];
    const when = Date.parse(entry.timestamp);
    if (!Number.isFinite(when) || when < start || when > end) return [];
    const hit = /^icon (read|unavailable|unchanged|request|rejected|completed) (-1|[0-3]) (-1|[0-3]) ([0-2]) (-?\d{1,10})$/u.exec(entry.eventMessage);
    if (!hit) return [];
    const icon = key => ["default", "night", "compact", "portrait"][Number(key)] ?? "unknown";
    return [{ phase: hit[1], requested: icon(hit[2]), actual: icon(hit[3]), state: Number(hit[4]), code: Number(hit[5]) }];
  });
}

export function projectOwnedStartupLogs(records, owner) {
  const startup = owner.startup;
  const marker = `/${owner.simulatorUdid}/`, start = owner.installedExecutable?.indexOf(marker) ?? -1;
  if (!Array.isArray(records) || start < 0 || !owner.bundleId
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(owner.simulatorUdid ?? "")
    || !Number.isSafeInteger(startup?.pid) || startup.pid <= 1
    || !Number.isFinite(startup.startedAt) || !Number.isFinite(startup.finishedAt) || startup.finishedAt < startup.startedAt) {
    throw new Error("No exact pre-input application occurrence is available for startup logs.");
  }
  const suffix = owner.installedExecutable.slice(start);
  const events = { launchMessages: 0, launchFailures: 0, processTerminations: 0, unresponsive: 0,
    provisionalLoadFailures: 0, loadFailures: 0, finishedLoads: 0 };
  let ownedRecords = 0, webKitRecords = 0;
  for (const record of records) {
    if (record?.processID !== startup.pid || typeof record.processImagePath !== "string" || !record.processImagePath.endsWith(suffix)) continue;
    const timestamp = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    if (!Number.isFinite(timestamp) || timestamp < startup.startedAt || timestamp > startup.finishedAt) continue;
    ownedRecords++;
    if (record.subsystem !== "com.apple.WebKit" || typeof record.eventMessage !== "string") continue;
    webKitRecords++;
    // Retain only fixed event counters. Native log messages can contain URLs,
    // credentials or page text and must never enter the evidence artifact.
    const message = record.eventMessage;
    if (message.includes("WebProcessProxy::didFinishLaunching:")) events.launchMessages++;
    if (message.includes("WebProcessProxy::didFinishLaunching: Invalid connection identifier")) events.launchFailures++;
    if (message.includes("WebProcessProxy::processDidTerminateOrFailedToLaunch:")) events.processTerminations++;
    if (message.includes("WebProcessProxy::didBecomeUnresponsive:")) events.unresponsive++;
    if (message.includes("WebPageProxy::didFailProvisionalLoadForFrame:")) events.provisionalLoadFailures++;
    if (message.includes("WebPageProxy::didFailLoadForFrame:")) events.loadFailures++;
    if (message.includes("WebPageProxy::didFinishLoadForFrame:")) events.finishedLoads++;
  }
  return { examinedRecords: records.length, ownedRecords, webKitRecords, events };
}

async function collectOwnedStartupLogs(owner) {
  const startup = owner.startup;
  if (!Number.isSafeInteger(startup?.pid) || startup.pid <= 1 || !Number.isFinite(startup.startedAt)
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(owner.simulatorUdid ?? "")
    || !owner.installedExecutable || !owner.bundleId) return undefined;
  const seconds = Math.ceil((Date.now() - startup.startedAt) / 1000);
  if (seconds < 1 || seconds > 600) return { unavailable: true };
  const options = { timeout: 5_000, maxBuffer: 512 * 1024, signal: AbortSignal.timeout(5_000) };
  try {
    const assertOccurrence = async () => {
      const { stdout } = await exec("/bin/ps", ["-ww", "-p", String(startup.pid), "-o", "comm="], options);
      if (await realpath(stdout.trim()) !== owner.installedExecutable) throw new Error("The startup process occurrence changed.");
    };
    await assertOccurrence();
    const { stdout } = await exec("xcrun", ["simctl", "spawn", owner.simulatorUdid, "log", "show", "--style", "json", "--info",
      "--last", `${seconds}s`, "--predicate", `processID == ${startup.pid}`], options);
    await assertOccurrence();
    return { pidVerifiedBeforeAndAfter: true, timeoutMs: 5_000, maximumBytes: 512 * 1024,
      ...projectOwnedStartupLogs(JSON.parse(stdout), { ...owner, startup: { ...startup, finishedAt: Date.now() } }) };
  } catch { return { unavailable: true, timeoutMs: 5_000, maximumBytes: 512 * 1024 }; }
}

export async function collectRuntimeFailureDiagnostics(owner) {
  const result = { ...await collectHostResources(),
    installedApplicationLocated: Boolean(owner.installedExecutable), examinedReports: 0, unreadableReports: 0, ownedCrashes: [] };
  if (!owner.installedExecutable || !owner.executable) return result;
  // The caller supplies startup only before any connection input or XCTest.
  // Query only the verified app PID inside its exact owned Simulator.
  if (process.platform === "darwin" && owner.startup) result.preInputStartupLogs = await collectOwnedStartupLogs(owner);
  const directory = join(homedir(), "Library", "Logs", "DiagnosticReports");
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(`${owner.executable}-`) || !entry.name.endsWith(".ips")) continue;
    const file = join(directory, entry.name);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile() && !info.isSymbolicLink() && info.mtimeMs >= owner.startedAt && info.size <= 2 * 1024 * 1024) {
      candidates.push({ file, modified: info.mtimeMs });
    }
  }
  for (const candidate of candidates.sort((a, b) => b.modified - a.modified).slice(0, 8)) {
    result.examinedReports++;
    try {
      const report = parseCrashReport(await readFile(candidate.file, { encoding: "utf8", signal: AbortSignal.timeout(2_000) }));
      const projected = projectOwnedCrash(report, owner);
      if (projected) result.ownedCrashes.push(projected);
    } catch { result.unreadableReports++; }
  }
  return result;
}
